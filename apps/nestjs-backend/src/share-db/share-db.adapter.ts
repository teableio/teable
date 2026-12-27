import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type {
  ICustomHttpExceptionData,
  IFieldVo,
  IFilter,
  ILocalization,
  IOtOperation,
  IRecord,
  IShareViewMeta,
  ISnapshotBase,
} from '@teable/core';
import { FieldType, getRandomString, IdPrefix, RecordOpBuilder } from '@teable/core';
import { PrismaService, type Field as StoredField } from '@teable/db-main-prisma';
import type { ITableVo } from '@teable/openapi';
import { isSearchAccelerationRequiredError, SEARCH_REQUIRES_ACCELERATION } from '@teable/openapi';
import { isTableProvisionPendingError, TABLE_PROVISION_PENDING_CODE } from '@teable/v2-core';
// Cancellation classification only; this import does not make HTTP requests.
// eslint-disable-next-line no-restricted-imports
import { isCancel } from 'axios';
import { chunk, difference, omit } from 'lodash';
import { ClsService } from 'nestjs-cls';
import { I18nService } from 'nestjs-i18n';
import type { CreateOp, DeleteOp, EditOp } from 'sharedb';
import ShareDb from 'sharedb';
import type { SnapshotMeta } from 'sharedb/lib/sharedb';
import { TableSnapshotReadService } from '../features/table/table-snapshot-read.service';
import type { IClsStore } from '../types/cls';
import type { I18nTranslations } from '../types/i18n.generated';
import { exceptionParse } from '../utils/exception-parse';
import { isRefusal, RETRY_MS } from './access-ended';
import { INTERNAL_SHAREDB_CONNECTION } from './auth.middleware';
import {
  RawOpType,
  SHAREDB_NATIVE_FIELD_SNAPSHOT_READER,
  type IShareDbNativeFieldSnapshotReader,
  type ICreateOp,
  type IEditOp,
  type IRecordReadLimits,
  type IShareDbReadonlyAdapterService,
} from './interface';
import { asShownBySnapshot, setWholeRecord, shownFieldIds } from './limited-record-ops.middleware';
import { getQueryCancellationSignal, ShareDbQueryCancelledError } from './query-cancellation';
import { shouldSkipQueryPoll } from './query-poll-skip';
import { FieldReadonlyServiceAdapter } from './readonly/field-readonly.service';
import { RecordReadonlyServiceAdapter } from './readonly/record-readonly.service';
import { TableReadonlyServiceAdapter } from './readonly/table-readonly.service';
import { ViewReadonlyServiceAdapter } from './readonly/view-readonly.service';

export interface ICollectionSnapshot {
  type: string;
  v: number;
  data: IRecord;
}

// Trusted in-process ShareDB submits need field metadata before any request actor
// exists. Keep this bounded to the exact requested table and field ids.
const serializeInternalFieldSnapshot = (field: StoredField): ISnapshotBase<IFieldVo> => {
  let options = field.options && JSON.parse(field.options as string);
  if (field.isLookup && options == null) options = {};
  if (field.type === FieldType.Link && options?.isOneWay === true) delete options.symmetricFieldId;
  return {
    id: field.id,
    v: field.version,
    type: 'json0',
    data: {
      id: field.id,
      dbFieldName: field.dbFieldName,
      name: field.name,
      type: field.type as IFieldVo['type'],
      description: field.description || undefined,
      options,
      aiConfig: field.aiConfig ? JSON.parse(field.aiConfig as string) : undefined,
      notNull: field.notNull || undefined,
      unique: field.unique ?? false,
      isComputed: field.isComputed || undefined,
      isPrimary: field.isPrimary || undefined,
      isPending: field.isPending || undefined,
      isLookup: field.isLookup || undefined,
      isConditionalLookup: field.isConditionalLookup || undefined,
      hasError: field.hasError || undefined,
      lookupOptions: field.lookupOptions ? JSON.parse(field.lookupOptions as string) : undefined,
      cellValueType: field.cellValueType as IFieldVo['cellValueType'],
      isMultipleCellValue: field.isMultipleCellValue ?? undefined,
      dbFieldType: field.dbFieldType as IFieldVo['dbFieldType'],
    } as IFieldVo,
  };
};

type IProjection = { [fieldNameOrId: string]: boolean };

/** What a connection may read of a collection: the documents listed, or every one. */
type IReadableDocs = ReadonlySet<string> | 'all';

/** That, and what it is not shown inside the documents, which only records have. */
type IReadAccess = { docs: IReadableDocs; limits?: IRecordReadLimits };

/** The answer for a collection, when it was asked for, and when that turned out to have failed. */
type IAskedAccess = { at: number; readable: Promise<IReadAccess | undefined>; failedAt?: number };

// Per connection, on `agent.custom`: what it was allowed to read of which collection, and when.
const COLLECTION_READ_ACCESS = Symbol('collection read access');
// A role change reaches a connection's live ops and its catch-up within this time; the next REST
// read shows it at once.
const COLLECTION_ACCESS_TTL_MS = 60_000;
// A field the answer does not know may have been created since, so it is asked again, but at most
// once in this time.
const FIELD_REFRESH_GAP_MS = 1_000;

const ACCESS_UNCHECKED = 'Could not check access to this collection';

const includesRecords = (shareMeta: string | null): boolean =>
  Boolean(shareMeta && (JSON.parse(shareMeta) as IShareViewMeta | null)?.includeRecords);

const showsEveryRow = (filter: string | null): boolean =>
  !(filter && (JSON.parse(filter) as IFilter)?.filterSet?.length);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readsRowsOfViewShare = (collection: string, custom: any): boolean =>
  collection.startsWith(`${IdPrefix.Record}_`) &&
  Boolean(custom?.shareId && !custom.baseShareId) &&
  custom[INTERNAL_SHAREDB_CONNECTION] !== true;

// What one record query may ask for.
const RECORD_IDS_PER_QUERY = 1000;

const getLocalization = (data: unknown): ILocalization | undefined => {
  if (!data || typeof data !== 'object' || !('localization' in data)) return;
  const localization = (data as ICustomHttpExceptionData).localization;
  return localization?.i18nKey ? localization : undefined;
};

const getLocaleFromCookie = (cookie: unknown): string | undefined => {
  if (typeof cookie !== 'string') return;
  const match = /(?:^|;\s*)NEXT_LOCALE=([^;]+)/.exec(cookie);
  return match ? decodeURIComponent(match[1]) : undefined;
};

// Accept-Language tags in preference order (q-weighted), e.g. "ja,zh-CN;q=0.8" -> ["ja", "zh-CN"].
const getAcceptLanguages = (header: unknown): string[] => {
  if (typeof header !== 'string') return [];
  return header
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map((p) => /^\s*q=([\d.]+)/.exec(p)?.[1]).find(Boolean);
      return { tag: tag.trim(), q: q ? Number(q) : 1, index };
    })
    .filter(({ tag, q }) => tag && tag !== '*' && q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
    .map(({ tag }) => tag);
};

/**
 * Runs a callback-style ShareDB method that is implemented with async/await. ShareDB expects
 * these methods to return void, so the promise is settled here and an unexpected rejection is
 * forwarded to the trailing callback instead of becoming an unhandled rejection.
 */
const settle = (promise: Promise<unknown>, args: readonly unknown[]): void => {
  promise.catch((error) => {
    const callback = args[args.length - 1];
    if (typeof callback === 'function') callback(error);
  });
};

@Injectable()
export class ShareDbAdapter extends ShareDb.DB {
  private readonly logger = new Logger(ShareDbAdapter.name);

  // Read by sharedb QueryEmitter (lib/query-emitter.js): ops arriving while a
  // poll is in flight or within this window are coalesced into a single
  // trailing poll, instead of one poll per op.
  pollDebounce = Number(process.env.SHAREDB_QUERY_POLL_DEBOUNCE_MS ?? 200);

  closed: boolean;

  constructor(
    private readonly cls: ClsService<IClsStore>,
    private readonly tableService: TableReadonlyServiceAdapter,
    private readonly recordService: RecordReadonlyServiceAdapter,
    private readonly fieldService: FieldReadonlyServiceAdapter,
    private readonly viewService: ViewReadonlyServiceAdapter,
    private readonly tableServiceInner: TableSnapshotReadService,
    @Optional() private readonly i18n?: I18nService<I18nTranslations>,
    @Optional() private readonly prismaService?: PrismaService,
    @Optional() private readonly moduleRef?: ModuleRef
  ) {
    super();
    this.closed = false;
  }

  getReadonlyService(type: IdPrefix): IShareDbReadonlyAdapterService {
    switch (type) {
      case IdPrefix.View:
        return this.viewService;
      case IdPrefix.Field:
        return this.fieldService;
      case IdPrefix.Record:
        return this.recordService;
      case IdPrefix.Table:
        return this.tableService;
    }
    throw new Error(`QueryType: ${type} has no readonly adapter service implementation`);
  }

  // Translate the query's field-id projection (string[]) into the snapshot
  // projection shape ({ [fieldId]: true }). Returns undefined when the query
  // carries no projection, leaving the ShareDB native projection in place.
  private queryProjection(query: unknown): IProjection | undefined {
    const projection = (query as { projection?: string[] } | undefined)?.projection;
    if (!Array.isArray(projection) || projection.length === 0) {
      return undefined;
    }
    return projection.reduce<IProjection>((acc, fieldId) => {
      acc[fieldId] = true;
      return acc;
    }, {});
  }

  query = (
    collection: string,
    query: unknown,
    projection: IProjection,
    options: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    callback: (err: any, snapshots: Snapshot[], extra?: any) => void
  ) => {
    const signal = getQueryCancellationSignal(options);
    this.queryPoll(collection, query, options, (error, results, extra) => {
      if (error) {
        if (signal?.aborted && error instanceof ShareDbQueryCancelledError) {
          return callback(null, [], undefined);
        }
        return callback(error, []);
      }
      if (signal?.aborted) return callback(null, [], undefined);
      if (!results.length) {
        return callback(undefined, [], extra);
      }

      this.getSnapshotBulk(
        collection,
        results as string[],
        // ShareDB's native projection arg is only populated for registered
        // projection collections (we register none), so it is always empty.
        // The field selection the client cares about rides inside the query
        // (e.g. a view's visible field ids) — forward it so the bulk snapshot
        // only carries those fields.
        this.queryProjection(query) ?? projection,
        options,
        (error, snapshots) => {
          if (error) {
            if (signal?.aborted && error instanceof ShareDbQueryCancelledError) {
              return callback(null, [], undefined);
            }
            return callback(error, []);
          }
          if (signal?.aborted) return callback(null, [], undefined);
          callback(
            error,
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            results.map((id) => snapshots![id]),
            extra
          );
        }
      );
    });
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private toShareDbError(error: Error, options?: any) {
    const exception = exceptionParse(error);
    const data = 'data' in error ? error.data : undefined;
    // ShareDB transports code/message only. Preserve this exact structured HTTP denial
    // so the grid can render its own search status without a duplicate global error.
    if (isSearchAccelerationRequiredError(error)) {
      exception.code = SEARCH_REQUIRES_ACCELERATION;
      exception.message = 'Search requires acceleration';
      return exception;
    }
    // ShareDB serializes only code/message, so the client cannot translate
    // data.localization itself; send the message in the requester's language.
    const localized = this.translateLocalization(data, options);
    if (localized) {
      exception.message = localized;
    }
    // ShareDB serializes only code/message. Preserve the pending identity there,
    // before HTTP normalization discards the domain metadata.
    if (
      data &&
      typeof data === 'object' &&
      'domainCode' in data &&
      isTableProvisionPendingError({ code: data.domainCode })
    ) {
      exception.code = TABLE_PROVISION_PENDING_CODE;
    }
    return exception;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private translateLocalization(data: unknown, options?: any): string | undefined {
    const localization = getLocalization(data);
    if (!this.i18n || !localization) return;
    try {
      const message = this.i18n.t(`sdk.${localization.i18nKey}` as never, {
        lang: this.getRequesterLang(options),
        args: localization.context,
      });
      return typeof message === 'string' && message ? message : undefined;
    } catch (e) {
      this.logger.warn(`Failed to localize ShareDB error ${localization.i18nKey}: ${e}`);
      return;
    }
  }

  // Same order the page picks its language: the page's own (sent on the socket URL),
  // then the NEXT_LOCALE cookie, then Accept-Language, then English.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getRequesterLang(options?: any): string {
    const pick = (key: string) => options?.[key] || options?.agentCustom?.[key];
    const supported = this.i18n?.getSupportedLanguages() ?? [];
    const candidates = [
      pick('lang'),
      getLocaleFromCookie(pick('cookie')),
      ...getAcceptLanguages(pick('acceptLanguage')),
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate) continue;
      const tag = candidate.toLowerCase();
      const match =
        supported.find((lang) => lang.toLowerCase() === tag) ??
        supported.find((lang) => lang.toLowerCase() === tag.split('-')[0]);
      if (match) return match;
    }
    return 'en';
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getAuthHeaders(options: any) {
    const cookie = options?.cookie || options?.agentCustom?.cookie;
    const shareId = options?.shareId || options?.agentCustom?.shareId;
    const baseShareId = options?.baseShareId || options?.agentCustom?.baseShareId;
    const templateHeader = options?.templateHeader || options?.agentCustom?.templateHeader;
    if (!cookie && !shareId && !baseShareId && !templateHeader) {
      this.logger.error(`No cookie found in options agentCustom: ${JSON.stringify(options)}`);
      throw new UnauthorizedException('Unauthorized request not authorized');
    }
    return { cookie, shareViewId: shareId, baseShareId, templateHeader };
  }

  /**
   * Ops catch-up (`getOps`, `getOpsBulk`) answers a client that names a document and a
   * version: a subscribe or fetch that already holds a copy. It reads the row's version
   * directly, and when the client is up to date it never reaches the authorized snapshot
   * read, after which ShareDB streams the document's live ops to it. So the right to read
   * the collection is settled here, before anything is read, and answers with the documents
   * that right covers.
   *
   * Only connection-originated calls carry `agentCustom`; the submit pipeline calls
   * `getOps` without one and is not a read by a client.
   *
   * Every edit a connection hears asks this, and so does every catch-up, so after nobody could
   * tell it fails at once for a while, whoever asks.
   */
  private async assertCollectionReadable(
    collection: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any
  ): Promise<IReadAccess & { kept: boolean; askedAt: number }> {
    const custom = options?.agentCustom;
    const now = Date.now();
    if (!custom || custom[INTERNAL_SHAREDB_CONNECTION] === true) {
      return { docs: 'all', kept: false, askedAt: now };
    }
    // Presence of a credential, as everywhere in this adapter; whether it is worth
    // anything is what the probe below decides.
    const authHeaders = this.getAuthHeaders(options);
    const cache: Map<string, IAskedAccess> = (custom[COLLECTION_READ_ACCESS] ??= new Map());
    const hit = cache.get(collection);
    if (hit?.failedAt && now - hit.failedAt < RETRY_MS) {
      throw new ServiceUnavailableException(ACCESS_UNCHECKED);
    }
    const kept = Boolean(hit && !hit.failedAt && now - hit.at < COLLECTION_ACCESS_TTL_MS);
    const asked: IAskedAccess =
      hit && kept ? hit : { at: now, readable: this.readAccess(collection, authHeaders) };
    if (!kept) {
      cache.set(collection, asked);
    }
    let failed = false;
    const access = await asked.readable.catch(() => {
      failed = true;
      return undefined;
    });
    if (access) {
      return { ...access, kept, askedAt: asked.at };
    }
    // Neither is kept for the whole TTL: a transient failure of the probe must not lock a
    // legitimate client out that long. After a failure the next attempts wait, see above; after
    // a refusal the next one asks again.
    if (failed) {
      asked.failedAt ??= Date.now();
      throw new ServiceUnavailableException(ACCESS_UNCHECKED);
    }
    if (cache.get(collection) === asked) {
      cache.delete(collection);
    }
    throw new ForbiddenException('Not allowed to read this collection');
  }

  /**
   * Those of `ids` the connection may not read, although it may read the collection: a share of
   * one table, or a role limited to some, reads the project's tables and is shown only its own.
   * An answer kept from before may be older than the document, so it is asked again then.
   * The records of a table are answered for as a whole.
   */
  private async unreadableDocIds(
    collection: string,
    ids: string[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any
  ): Promise<ReadonlySet<string>> {
    const missingFrom = (docs: IReadableDocs) =>
      docs === 'all' ? [] : ids.filter((id) => !docs.has(id));
    const { docs, kept } = await this.assertCollectionReadable(collection, options);
    const missing = missingFrom(docs);
    if (!missing.length || !kept) return new Set(missing);
    options.agentCustom[COLLECTION_READ_ACCESS].delete(collection);
    return new Set(missingFrom((await this.assertCollectionReadable(collection, options)).docs));
  }

  /**
   * Refuses a connection that names a document it may not read. The error says whether the read is
   * not allowed or could not be checked.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async assertDocsReadable(agent: any, collection: string, ids: string[]): Promise<void> {
    const options = { agentCustom: agent.custom };
    await this.refuseAny(this.unreadableDocIds(collection, ids, options), options);
  }

  /** Those it may not read, row by row for a view share, which shows only the rows of its view. */
  private async hiddenDocIds(
    collection: string,
    ids: string[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any
  ): Promise<ReadonlySet<string>> {
    const unreadable = await this.unreadableDocIds(collection, ids, options);
    if (!readsRowsOfViewShare(collection, options?.agentCustom)) return unreadable;
    const tableId = collection.slice(IdPrefix.Record.length + 1);
    const rows = await this.listReadableRecordIds(options.agentCustom, tableId, ids);
    return new Set(rows === 'all' ? [] : difference(ids, rows));
  }

  /**
   * What the connection is not shown of the records it catches up on, as answered when the
   * collection was checked just before. Other documents have nothing of the kind.
   */
  private async catchUpLimits(
    collection: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any
  ): Promise<IRecordReadLimits | undefined> {
    if (!collection.startsWith(`${IdPrefix.Record}_`)) return undefined;
    return (await this.assertCollectionReadable(collection, options)).limits;
  }

  /**
   * Refuses as well a connection that names a row the view of its share does not show. That is
   * about this row at this moment, while `assertDocsReadable` answers for the table's other rows
   * too.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async assertDocsShown(agent: any, collection: string, ids: string[]): Promise<void> {
    const options = { agentCustom: agent.custom };
    await this.refuseAny(this.hiddenDocIds(collection, ids, options), options);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async refuseAny(refused: Promise<ReadonlySet<string>>, options: any): Promise<void> {
    try {
      if ((await refused).size) throw new ForbiddenException('Not allowed to read this document');
    } catch (error) {
      throw this.toShareDbError(error as Error, options);
    }
  }

  /**
   * Asks, as the connection itself, the same authorized route a query on this collection
   * goes through (session, access rules, authority matrix, base share, template, view
   * share), so the answer is the one REST gives. A view share is served by a route that
   * knows its own table and ignores the one named here, so the collection is bound to
   * that table first. Records are readable or not as a table, so of them the route is asked that
   * tells what is not shown inside, or for a view share the query for one of them; the other
   * queries answer with every document the connection may read. Answers nothing when the read is
   * refused, and fails when that could not be found out.
   */
  private async readAccess(
    collection: string,
    authHeaders: ReturnType<ShareDbAdapter['getAuthHeaders']>
  ): Promise<IReadAccess | undefined> {
    try {
      const [docType, collectionId] = collection.split('_');
      const readonlyService = this.getReadonlyService(docType as IdPrefix);
      const throughViewShare =
        docType !== IdPrefix.Table && authHeaders.shareViewId && !authHeaders.baseShareId;
      if (throughViewShare) {
        const sharedView = await this.prismaService?.txClient().view.findFirst({
          where: { shareId: authHeaders.shareViewId, enableShare: true, deletedTime: null },
          select: { tableId: true, shareMeta: true },
        });
        if (sharedView?.tableId !== collectionId) {
          return undefined;
        }
        // Without records in the share its queries answer with no ids, which reads as allowed.
        if (docType === IdPrefix.Record && !includesRecords(sharedView.shareMeta)) {
          return undefined;
        }
      }
      if (docType === IdPrefix.Record && !throughViewShare) {
        const limits = await this.readAs(authHeaders, () =>
          this.recordService.getReadLimits(collectionId)
        );
        return { docs: 'all', limits };
      }
      const { ids } = await this.readAs(authHeaders, () =>
        readonlyService.getDocIdsByQuery(
          collectionId,
          docType === IdPrefix.Record ? { take: 1 } : {}
        )
      );
      return { docs: docType === IdPrefix.Record ? 'all' : new Set(ids) };
    } catch (error) {
      if (isRefusal(error)) {
        this.logger.debug(`collection read probe refused ${collection}: ${error}`);
        return undefined;
      }
      this.logger.warn(`collection read probe failed for ${collection}: ${error}`);
      throw error;
    }
  }

  /**
   * Reads as the connection, for an edit it is about to hear. That may happen while one of its
   * queries is polled, and does not end with that query.
   */
  private readAs<T>(
    authHeaders: ReturnType<ShareDbAdapter['getAuthHeaders']>,
    read: () => Promise<T>
  ): Promise<T> {
    return this.cls.runWith(
      { ...this.cls.get(), ...authHeaders, interactiveQueryAbort: undefined },
      read
    );
  }

  /**
   * What a connection is not shown of the records of a table. An answer kept from before does not
   * know a field created since, so it is asked again for one of those, which may take a moment:
   * whoever asks is never given an answer older than the question that lacks the field.
   */
  async recordReadLimits(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: any,
    collection: string,
    fieldIds: string[]
  ): Promise<IRecordReadLimits | undefined> {
    const options = { agentCustom: agent.custom };
    const { limits, askedAt } = await this.assertCollectionReadable(collection, options);
    if (!limits || fieldIds.every((id) => id in limits.fields)) return limits;
    const early = askedAt + FIELD_REFRESH_GAP_MS - Date.now();
    if (early > 0) await new Promise((resolve) => setTimeout(resolve, early));
    agent.custom[COLLECTION_READ_ACCESS].delete(collection);
    return (await this.assertCollectionReadable(collection, options)).limits;
  }

  /** Records of a table by id, as the route that serves the connection's snapshots shows them. */
  async readRecordsAs(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: any,
    collection: string,
    ids: string[],
    fieldIds?: string[]
  ): Promise<Map<string, IRecord>> {
    const tableId = collection.split('_')[1];
    const projection = fieldIds && Object.fromEntries(fieldIds.map((id) => [id, true]));
    const snapshots: ISnapshotBase<IRecord>[] = await this.readAs(
      this.getAuthHeaders(agent.custom),
      () => this.recordService.getSnapshotBulk(tableId, ids, projection)
    );
    return new Map(snapshots.map(({ id, data }) => [id, data]));
  }

  /**
   * The fields or views of a table a connection may read, from the same route that serves its
   * own queries. Answers nothing when the read is refused, and fails when that could not be
   * found out.
   */
  async listReadableDocIds(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: any,
    docType: IdPrefix.Field | IdPrefix.View,
    tableId: string
  ): Promise<string[] | undefined> {
    const authHeaders = this.getAuthHeaders(agent?.custom);
    try {
      const { ids } = await this.readAs(authHeaders, () =>
        this.getReadonlyService(docType).getDocIdsByQuery(tableId, {})
      );
      return ids;
    } catch (error) {
      if (isRefusal(error)) return undefined;
      throw error;
    }
  }

  /**
   * Those of `ids` the visitor of a view share may read, from the same route that serves its own
   * queries, or 'all' when the view leaves no row out.
   */
  async listReadableRecordIds(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    custom: any,
    tableId: string,
    ids: string[]
  ): Promise<string[] | 'all'> {
    const authHeaders = this.getAuthHeaders(custom);
    const sharedView = await this.prismaService?.txClient().view.findFirst({
      where: { shareId: authHeaders.shareViewId, enableShare: true, deletedTime: null },
      select: { tableId: true, filter: true, shareMeta: true },
    });
    if (
      sharedView?.tableId === tableId &&
      includesRecords(sharedView.shareMeta) &&
      showsEveryRow(sharedView.filter)
    ) {
      return 'all';
    }
    const answers = await this.readAs(authHeaders, () =>
      Promise.all(
        chunk(ids, RECORD_IDS_PER_QUERY).map((selectedRecordIds) =>
          this.recordService.getDocIdsByQuery(tableId, {
            selectedRecordIds,
            take: selectedRecordIds.length,
          })
        )
      )
    );
    return answers.flatMap((answer) => answer.ids);
  }

  queryPoll(...args: Parameters<ShareDbAdapter['queryPollAsync']>): void {
    settle(this.queryPollAsync(...args), args);
  }

  async queryPollAsync(
    collection: string,
    query: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    callback: (error: any, ids: string[], extra?: any) => void
  ) {
    const signal = getQueryCancellationSignal(options);
    try {
      if (signal?.aborted) throw new ShareDbQueryCancelledError();
      const authHeaders = this.getAuthHeaders(options);
      await this.cls.runWith(
        {
          ...this.cls.get(),
          ...authHeaders,
          interactiveQueryAbort: signal,
        },
        async () => {
          const [docType, collectionId] = collection.split('_');
          const queryResult = await this.getReadonlyService(docType as IdPrefix).getDocIdsByQuery(
            collectionId,
            query
          );
          if (signal?.aborted) throw new ShareDbQueryCancelledError();
          callback(null, queryResult.ids, queryResult.extra);
        }
      );
    } catch (e) {
      if (signal?.aborted && (e instanceof ShareDbQueryCancelledError || isCancel(e))) {
        return callback(new ShareDbQueryCancelledError(), []);
      }
      this.logger.error(e);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      callback(this.toShareDbError(e as Error, options), []);
    }
  }

  // Return true to avoid polling if there is no possibility that an op could
  // affect a query's results; the decision logic lives in query-poll-skip/
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  skipPoll(
    collection: string,
    _id: string,
    op: CreateOp | DeleteOp | EditOp,
    query: unknown
  ): boolean {
    // decision counts are observed via otel metrics inside query-poll-skip;
    // per-event logging is debug-only — this fires hundreds of thousands of
    // times a day in production
    const isShouldSkipQueryPoll = shouldSkipQueryPoll(collection, _id, op, query);
    if (isShouldSkipQueryPoll) {
      this.logger.debug(
        `skipping poll for op on ${collection} ${_id} because modified fields do not affect the query`
      );
    }
    return isShouldSkipQueryPoll;
  }

  close(callback: () => void) {
    this.closed = true;

    if (callback) callback();
  }

  commit() {
    throw new Error('Method not implemented.');
  }

  private snapshots2Map<T>(snapshots: ({ id: string } & T)[]): Record<string, T> {
    return snapshots.reduce<Record<string, T>>((pre, cur) => {
      pre[cur.id] = cur;
      return pre;
    }, {});
  }

  private snapshots2MapWithMissing(
    ids: string[],
    snapshotData: ISnapshotBase<unknown>[]
  ): Record<string, Snapshot> {
    const snapshotDataMap = new Map(snapshotData.map((snapshot) => [snapshot.id, snapshot]));
    const snapshots = ids.map((id) => {
      const snapshot = snapshotDataMap.get(id);
      if (!snapshot) {
        return new Snapshot(id, 0, null, undefined, null);
      }
      return new Snapshot(snapshot.id, snapshot.v, snapshot.type, snapshot.data, null);
    });
    return this.snapshots2Map(snapshots);
  }

  // Get the named document from the database. The callback is called with (err,
  // snapshot). A snapshot with a version of zero is returned if the document
  // has never been created in the database.
  getSnapshotBulk(...args: Parameters<ShareDbAdapter['getSnapshotBulkAsync']>): void {
    settle(this.getSnapshotBulkAsync(...args), args);
  }

  async getSnapshotBulkAsync(
    collection: string,
    ids: string[],
    projection: IProjection | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any,
    callback: (err: unknown, data?: Record<string, Snapshot>) => void
  ) {
    // QueryEmitter's inserted-snapshot path only passes agentCustom. Its callback
    // runs in queryPoll's CLS child, which still owns this subscription's signal.
    const signal = collection.startsWith(`${IdPrefix.Record}_`)
      ? (getQueryCancellationSignal(options) ?? this.cls.get('interactiveQueryAbort'))
      : undefined;
    try {
      if (signal?.aborted) throw new ShareDbQueryCancelledError();
      const [docType, collectionId] = collection.split('_');
      let authHeaders;
      try {
        authHeaders = this.getAuthHeaders(options);
      } catch {
        if (
          docType !== IdPrefix.Field ||
          options?.agentCustom?.[INTERNAL_SHAREDB_CONNECTION] !== true
        ) {
          throw new UnauthorizedException('Unauthorized request not authorized');
        }
        let snapshotData: ISnapshotBase<IFieldVo>[];
        if (this.cls.get('user.id')) {
          if (!this.moduleRef) throw new UnauthorizedException('Internal field reader unavailable');
          const fieldReader = this.moduleRef.get<IShareDbNativeFieldSnapshotReader>(
            SHAREDB_NATIVE_FIELD_SNAPSHOT_READER,
            { strict: false }
          );
          snapshotData = await fieldReader.getSnapshotBulk(collectionId, ids);
        } else {
          if (!this.prismaService)
            throw new UnauthorizedException('Internal field metadata reader unavailable');
          const fields = await this.prismaService.txClient().field.findMany({
            where: { tableId: collectionId, id: { in: ids } },
          });
          snapshotData = fields
            .map(serializeInternalFieldSnapshot)
            .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
        }
        callback(null, this.snapshots2MapWithMissing(ids, snapshotData));
        return;
      }
      const snapshotData = await this.cls.runWith(
        {
          ...this.cls.get(),
          ...authHeaders,
          interactiveQueryAbort: signal,
        },
        () =>
          this.getReadonlyService(docType as IdPrefix).getSnapshotBulk(
            collectionId,
            ids,
            projection && projection['$submit'] ? undefined : projection
          )
      );
      if (signal?.aborted) throw new ShareDbQueryCancelledError();
      callback(null, this.snapshots2MapWithMissing(ids, snapshotData));
    } catch (err) {
      if (signal?.aborted && (err instanceof ShareDbQueryCancelledError || isCancel(err))) {
        return callback(new ShareDbQueryCancelledError());
      }
      this.logger.error(err);
      callback(this.toShareDbError(err as Error, options));
    }
  }

  getSnapshot(...args: Parameters<ShareDbAdapter['getSnapshotAsync']>): void {
    settle(this.getSnapshotAsync(...args), args);
  }

  async getSnapshotAsync(
    collection: string,
    id: string,
    projection: IProjection | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any,
    callback: (err: unknown, data?: Snapshot) => void
  ) {
    await this.getSnapshotBulk(collection, [id], projection, options, (err, data) => {
      if (err) {
        callback(err);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        callback(null, data![id]);
      }
    });
  }

  private async getSnapshotData(
    docType: string,
    collectionId: string,
    ids: string[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any
  ) {
    if (ids.length === 0) {
      return [];
    }
    if (docType === IdPrefix.Table) {
      return await this.tableServiceInner.getSnapshotBulk(collectionId, ids, {
        ignoreDefaultViewId: true,
      });
    }
    const authHeaders = this.getAuthHeaders(options);
    const snapshots = await this.cls.runWith(
      {
        ...this.cls.get(),
        ...authHeaders,
      },
      () => this.getReadonlyService(docType as IdPrefix).getSnapshotBulk(collectionId, ids)
    );

    // Filter out meta field for Field type to prevent it from being sent to frontend
    if (docType === IdPrefix.Field) {
      return snapshots.map((snapshot) => ({
        ...snapshot,
        data: omit(snapshot.data as object, ['meta']),
      }));
    }

    return snapshots;
  }

  private hasGapVersion({
    opType,
    currentVersion,
    fromVersion,
  }: {
    opType: RawOpType;
    currentVersion: number;
    fromVersion: number;
  }) {
    if (opType === RawOpType.Del) {
      return false;
    }

    if (fromVersion > currentVersion) {
      return false;
    }
    return true;
  }

  private getIdsWithGapVersion(
    fromMap: Record<string, number>,
    versionAndTypeMap: Record<string, { version: number; type: RawOpType }>
  ): string[] {
    const ids: string[] = [];
    for (const [id, from] of Object.entries(fromMap)) {
      const versionAndType = versionAndTypeMap[id];
      if (!versionAndType) continue;
      if (
        this.hasGapVersion({
          opType: versionAndType.type,
          currentVersion: versionAndType.version,
          fromVersion: from,
        })
      ) {
        ids.push(id);
      }
    }
    return ids;
  }

  async internalGetOps(
    collection: string,
    id: string,
    from: number,
    to: number | null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any,
    callback: (error: unknown, data?: unknown) => void,
    dataFunctions: {
      getVersionAndType: (
        collectionId: string,
        id: string
      ) => Promise<{ version: number; type: RawOpType }>;
      getSnapshotData: (
        docType: IdPrefix,
        collectionId: string,
        ids: string[],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        options: any
      ) => Promise<ISnapshotBase<unknown>[]>;
    },
    limits?: IRecordReadLimits
  ) {
    const { getVersionAndType, getSnapshotData } = dataFunctions;
    try {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const [docType, collectionId] = collection.split('_');
      // A record is read as the connection, so its ops hold what the connection is shown already
      const shown = <T extends object>(op: T): T =>
        docType === IdPrefix.Record ? asShownBySnapshot(op) : op;

      const { version, type } = await getVersionAndType(collectionId, id);

      if (!this.hasGapVersion({ opType: type, currentVersion: version, fromVersion: from })) {
        callback(null, []);
        return;
      }

      const snapshotData = await getSnapshotData(docType as IdPrefix, collectionId, [id], options);

      if (!snapshotData.length) {
        throw new NotFoundException(`docType: ${docType}, id: ${id} not found`);
      }

      const { data } = snapshotData[0];
      const baseRaw = {
        src: getRandomString(21),
        seq: 1,
        v: version,
      };
      if (type === RawOpType.Create) {
        callback(null, [
          shown({
            ...baseRaw,
            create: {
              type: 'json0',
              data,
            },
          } as ICreateOp),
        ]);
        return;
      }

      const editOp = this.getOpsFromSnapshot(docType as IdPrefix, data, limits);
      const gapVersion = Math.max((to || baseRaw.v + 1) - from, 0);
      const editOps = new Array(gapVersion).fill(0).map((_, i) => {
        return shown({
          ...baseRaw,
          src: getRandomString(21),
          v: from + i,
        } as IEditOp);
      });
      if (gapVersion > 0) {
        editOps[gapVersion - 1].op = editOp;
      }
      callback(null, editOps);
    } catch (err) {
      this.logger.error(err);
      callback(this.toShareDbError(err as Error, options));
    }
  }

  // Get operations between [from, to) non-inclusively. (Ie, the range should
  // contain start but not end).
  //
  // If end is null, this function should return all operations from start onwards.
  //
  // The operations that getOps returns don't need to have a version: field.
  // The version will be inferred from the parameters if it is missing.
  //
  // Callback should be called as callback(error, [list of ops]);
  getOps(...args: Parameters<ShareDbAdapter['getOpsAsync']>): void {
    settle(this.getOpsAsync(...args), args);
  }

  async getOpsAsync(
    collection: string,
    id: string,
    from: number,
    to: number | null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any,
    callback: (error: unknown, data?: unknown) => void
  ) {
    try {
      const [docType] = collection.split('_');
      const readonlyService = this.getReadonlyService(docType as IdPrefix);
      if ((await this.hiddenDocIds(collection, [id], options)).size) {
        return callback(null, []);
      }
      const limits = await this.catchUpLimits(collection, options);
      await this.internalGetOps(
        collection,
        id,
        from,
        to,
        options,
        callback,
        {
          getVersionAndType: async (...args) => await readonlyService.getVersionAndType(...args),
          getSnapshotData: async (...args) => await this.getSnapshotData(...args),
        },
        limits
      );
    } catch (err) {
      this.logger.error(err);
      callback(this.toShareDbError(err as Error, options));
    }
  }

  getOpsBulk(...args: Parameters<ShareDbAdapter['getOpsBulkAsync']>): void {
    settle(this.getOpsBulkAsync(...args), args);
  }

  async getOpsBulkAsync(
    collection: string,
    fromMap: Record<string, number>,
    toMap: Record<string, number | null> | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: any,
    callback: (error: unknown, data?: unknown) => void
  ) {
    try {
      const [docType, collectionId] = collection.split('_');
      const hidden = await this.hiddenDocIds(collection, Object.keys(fromMap), options);
      const limits = await this.catchUpLimits(collection, options);
      const versionAndTypeMap = await this.getReadonlyService(
        docType as IdPrefix
      ).getVersionAndTypeMap(
        collectionId,
        Object.keys(fromMap).filter((id) => !hidden.has(id))
      );
      const needGetSnapshotDataIds = this.getIdsWithGapVersion(fromMap, versionAndTypeMap);

      const snapshots = await this.getSnapshotData(
        docType,
        collectionId,
        needGetSnapshotDataIds,
        options
      );
      const snapshotDataMap = snapshots.reduce(
        (acc, snapshot) => {
          acc[snapshot.id] = snapshot;
          return acc;
        },
        {} as Record<string, ISnapshotBase<unknown>>
      );
      const result: Record<string, unknown> = {};
      for (const [id, from] of Object.entries(fromMap)) {
        let resultError: unknown = null;
        await this.internalGetOps(
          collection,
          id,
          from,
          toMap?.[id] ?? null,
          options,
          (err, data) => {
            if (err) {
              resultError = err;
            }
            result[id] = data;
          },
          {
            getVersionAndType: async (_collectionId, id) =>
              versionAndTypeMap[id] ?? { version: 0, type: RawOpType.Del },
            getSnapshotData: async (...args) => {
              const ids = args[2];
              return ids.map((id) => snapshotDataMap[id]).filter(Boolean);
            },
          },
          limits
        );
        if (resultError) {
          callback(resultError);
          return;
        }
      }
      callback(null, result);
    } catch (err) {
      this.logger.error(err);
      callback(this.toShareDbError(err as Error, options));
    }
  }

  private getOpsFromSnapshot(
    docType: string,
    snapshot: unknown,
    limits?: IRecordReadLimits
  ): IOtOperation[] {
    switch (docType) {
      case IdPrefix.Record:
        // A role shows less of some records than of others, and the copy that is caught up may
        // be from when this one showed more or less: it is set as a whole, like a live edit
        // that changes what the record shows.
        if (limits) {
          const record = snapshot as IRecord;
          const fieldIds = new Set([...shownFieldIds(limits), ...Object.keys(record.fields)]);
          return setWholeRecord(record, fieldIds);
        }
        return [
          ...Object.entries((snapshot as IRecord).fields).map(([fieldId, fieldValue]) =>
            RecordOpBuilder.editor.setRecord.build({
              fieldId,
              newCellValue: fieldValue,
              oldCellValue: undefined,
            })
          ),
          ...(
            [
              'createdByActorType',
              'createdByActorId',
              'lastModifiedByActorType',
              'lastModifiedByActorId',
            ] as const
          ).map((key) => ({ p: [key], oi: (snapshot as IRecord)[key] ?? null })),
        ];
      case IdPrefix.Field:
      case IdPrefix.Table:
        return Object.entries(snapshot as IFieldVo | ITableVo)
          .filter(([key]) => key !== 'id')
          .map(([key, value]) => {
            // Snapshot recovery rebuilds the client document from the database
            // row, and a json0 component without an instruction (`{ p }`) is
            // dropped to a no-op on the wire and then crashes ot-json0 with
            // "invalid / missing instruction in op" on every client applying
            // it. The field/table property builders emit exactly that shape —
            // they omit `oi` when the value is nullish — so empty columns are
            // written as an explicit null here, which also clears the stale
            // value the client still holds.
            return { p: [key], oi: value ?? null };
          });
      default:
        return [];
    }
  }
}

class Snapshot implements ShareDb.Snapshot {
  constructor(
    public id: string,
    public v: number,
    public type: string | null,
    public data: unknown,
    public m: SnapshotMeta | null
  ) {}
}
