/* eslint-disable sonarjs/no-duplicate-string */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Action } from '@teable/core';
import { HttpErrorCode } from '@teable/core';
import type { DataPrismaService } from '@teable/db-data-prisma';
import type {
  IRedoVo,
  IUndoRedoStreamErrorEvent,
  IUndoRedoStreamEvent,
  IUndoVo,
} from '@teable/openapi';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  interruptedUndoResult,
  runOrderedTrashAction,
  trashRestoreCounts,
  trashRelations,
  TrashTargetChanged,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  ActorId,
  domainError,
  flattenUndoRedoCommands,
  TableId,
  toUndoRedoStackReplayContext,
  v2CoreTokens,
} from '@teable/v2-core';
import type {
  DomainError,
  IUndoRedoStore,
  UndoEntry,
  UndoRedoCommandData,
  UndoRedoReplayMode,
  UndoRedoReplayProgress,
  UndoRedoReplayResult,
  UndoRedoStackService as V2UndoRedoStackService,
} from '@teable/v2-core';
import { sql, type Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { CustomHttpException } from '../../../custom.exception';
import { DataDbClientManager } from '../../../global/data-db-client-manager.service';
import type { IClsStore } from '../../../types/cls';
import { PermissionService } from '../../auth/permission.service';
import {
  USER_ORGANIZATION_RESOLVER,
  type IUserOrganizationResolver,
} from '../../auth/user-organization-resolver';
import { RecordRemovalTombstoneService } from '../../record-removal-cold/record-removal-tombstone.service';
import { SpaceDataDbMigrationGuardService } from '../../space/space-data-db-migration-guard.service';
import { TrashService } from '../../trash/trash.service';
import { V2ContainerService } from '../../v2/v2-container.service';
import { V2ExecutionContextFactory } from '../../v2/v2-execution-context.factory';
import { getErrorLocalization } from '../../v2/v2-http-error';
import {
  getV2UndoRedoRequiredActions,
  IUndoRedoPermissionResolver,
  UNDO_REDO_PERMISSION_RESOLVER,
} from '../undo-redo-permission';
import { finishReadyUndo } from './finish-ready-undo';

export const X_TEABLE_UNDO_REDO_ENGINE_HEADER = 'x-teable-undo-redo-engine';

// Record ids a v2 undo restores back to the table: replaying RestoreRecords
// (undo of a delete) or RestoreArchivedRecords (undo of an archive) deletes the
// matching record_trash rows inside the engine, so these are the ids whose cold
// copies need suppression.
const collectV2RestoredRecordIds = (command: UndoRedoCommandData, legacyOnly = false): string[] => {
  const leaves = flattenUndoRedoCommands(command);
  const recordIds = new Set<string>();
  for (const leaf of leaves) {
    if (
      (leaf.type === 'RestoreRecords' && (!legacyOnly || !leaf.payload.deletionOperationId)) ||
      leaf.type === 'RestoreArchivedRecords'
    ) {
      leaf.payload.records.forEach((record) => recordIds.add(record.recordId));
    }
  }
  return [...recordIds];
};

const describeV2Entry = (entry: UndoEntry, mode: UndoRedoReplayMode): string => {
  const command = mode === 'undo' ? entry.undoCommand : entry.redoCommand;
  return flattenUndoRedoCommands(command)
    .map((leaf) => leaf.type)
    .join('+');
};

const notAllowedOperationI18nKey = 'httpErrors.permission.notAllowedOperation';

export type IUndoRedoEngine = 'v2';

type IUndoRedoResponse<T extends IUndoVo | IRedoVo> = {
  body: T;
  engine: IUndoRedoEngine;
};

type IUndoRedoMode = 'undo' | 'redo';

type IV2Replay = {
  result: Result<UndoRedoReplayResult | null, DomainError>;
  interruption?: IUndoVo['interruption'];
  recordRestore?: IUndoVo['recordRestore'];
  // The host exception raised by the permission gate, carried out of the
  // Result-only engine so the caller can rethrow it (403) instead of
  // reporting a `failed` replay.
  gateError?: unknown;
};

function undoTerminal(
  recordRestore: IUndoVo['recordRestore'],
  interruption?: IUndoVo['interruption']
): Pick<IUndoVo, 'status' | 'recordRestore' | 'interruption'> & {
  status: 'fulfilled' | 'partial' | 'unavailable';
} {
  if (interruption)
    return {
      status: recordRestore?.restored ? 'partial' : 'unavailable',
      recordRestore,
      interruption,
    };
  if (!recordRestore) return { status: 'fulfilled' };
  const status =
    recordRestore.restored === recordRestore.requested
      ? 'fulfilled'
      : recordRestore.restored
        ? 'partial'
        : 'unavailable';
  return { status, recordRestore };
}

class UndoRedoStreamQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly resolvers: Array<(value: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T) {
    if (this.closed) {
      return;
    }
    const resolver = this.resolvers.shift();
    if (resolver) {
      resolver({ value, done: false });
      return;
    }
    this.values.push(value);
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.resolvers.length) {
      this.resolvers.shift()?.({ value: undefined as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        const value = this.values.shift();
        if (value) {
          return { value, done: false };
        }
        if (this.closed) {
          return { value: undefined as T, done: true };
        }
        return await new Promise<IteratorResult<T>>((resolve) => {
          this.resolvers.push(resolve);
        });
      },
      return: async () => {
        this.close();
        return { value: undefined as T, done: true };
      },
    };
  }
}

@Injectable()
export class UndoRedoService {
  logger = new Logger(UndoRedoService.name);
  @Optional()
  @Inject(USER_ORGANIZATION_RESOLVER)
  private readonly userOrganization?: IUserOrganizationResolver;
  @Optional()
  @Inject(TrashService)
  private readonly trashService?: TrashService;
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly v2ContextFactory: V2ExecutionContextFactory,
    private readonly cls: ClsService<IClsStore>,
    private readonly dataDbClientManager: DataDbClientManager,
    private readonly recordRemovalTombstoneService: RecordRemovalTombstoneService,
    private readonly permissionService: PermissionService,
    @Optional()
    private readonly spaceDataDbMigrationGuard?: SpaceDataDbMigrationGuardService,
    // Enterprise-only: provided by the EE UndoRedoAuthorityModule (@Global).
    @Optional()
    @Inject(UNDO_REDO_PERMISSION_RESOLVER)
    private readonly permissionResolver?: IUndoRedoPermissionResolver
  ) {}

  // Cold-copy suppression after a fulfilled v2 undo or redo. The row restoration happens
  // inside the v2 engine (package boundary — the tombstone service is out of
  // reach there), so the marker is written here once the replay committed.
  // Failure is logged, never rethrown: the replay itself succeeded, and failing
  // the response would invite a retry that pops ANOTHER stack entry.
  private async markV2RestoredTombstones(tableId: string, command: UndoRedoCommandData) {
    try {
      const recordIds = collectV2RestoredRecordIds(command, true);
      if (recordIds.length === 0) {
        return;
      }
      const dataPrisma = (await this.dataDbClientManager.dataPrismaForTable(tableId, {
        useTransaction: true,
      })) as DataPrismaService;
      await this.recordRemovalTombstoneService.markRestored(
        (dataPrisma.txClient?.() ?? dataPrisma) as DataPrismaService,
        tableId,
        recordIds
      );
    } catch (error) {
      this.logger.error(
        `tombstone marking failed after v2 undo/redo on ${tableId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  async undo(tableId: string, windowId: string): Promise<IUndoRedoResponse<IUndoVo>> {
    await this.assertTableWritable(tableId);
    return this.executeV2UndoRedo(tableId, windowId, 'undo');
  }

  async redo(tableId: string, windowId: string): Promise<IUndoRedoResponse<IRedoVo>> {
    await this.assertTableWritable(tableId);
    return this.executeV2UndoRedo(tableId, windowId, 'redo');
  }

  async *undoStream(tableId: string, windowId: string): AsyncIterable<IUndoRedoStreamEvent> {
    await this.assertTableWritable(tableId);
    yield* this.executeV2UndoRedoStream(tableId, windowId, 'undo');
  }

  async *redoStream(tableId: string, windowId: string): AsyncIterable<IUndoRedoStreamEvent> {
    await this.assertTableWritable(tableId);
    yield* this.executeV2UndoRedoStream(tableId, windowId, 'redo');
  }

  private async assertTableWritable(tableId: string) {
    await this.spaceDataDbMigrationGuard?.assertTableWritable(tableId);
  }

  private toV2FailedBody(error: {
    message: string;
    code?: string;
    localization?: IUndoVo['errorLocalization'];
  }): IUndoVo {
    return {
      status: 'failed',
      errorMessage: error.message,
      ...(error.code ? { errorCode: error.code } : {}),
      ...(error.localization ? { errorLocalization: error.localization } : {}),
    };
  }

  private toFailedBody(error: Error): IUndoVo {
    const localization = getErrorLocalization(error);
    return {
      status: 'failed',
      errorMessage: error.message,
      ...(localization ? { errorLocalization: localization } : {}),
    };
  }

  // The engine preflights the reserved group one entry at a time before replay.
  // A veto aborts the reservation without consuming any entry.
  private async replayV2(
    tableId: string,
    windowId: string,
    mode: IUndoRedoMode,
    onProgress?: (progress: UndoRedoReplayProgress) => void
  ): Promise<IV2Replay> {
    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) {
      return { result: err(tableIdResult.error) };
    }

    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const stackService = container.resolve<V2UndoRedoStackService>(v2CoreTokens.undoRedoService);
    const context = await this.v2ContextFactory.createContext(container);
    context.windowId = windowId;

    let gateError: unknown;
    const requiredActions = new Set<Action>();
    const beforeReplay = async (
      entry: UndoEntry,
      replayMode: UndoRedoReplayMode
    ): Promise<Result<void, DomainError>> => {
      try {
        const actions = getV2UndoRedoRequiredActions(entry, replayMode);
        for (const action of actions ?? []) requiredActions.add(action);
        await this.assertReplayPermitted(
          tableId,
          replayMode,
          actions,
          describeV2Entry(entry, replayMode)
        );
        return ok(undefined);
      } catch (error: unknown) {
        // The engine is Result-only: a thrown error would skip its abort and
        // leave the reservation in flight until the lease expires.
        gateError = error;
        return err(
          error instanceof CustomHttpException
            ? domainError.forbidden({
                code: 'undo_redo.permission_denied',
                message: error.message,
              })
            : domainError.fromUnknown(error)
        );
      }
    };

    const replayContext = toUndoRedoStackReplayContext(context);
    const options = {
      onProgress,
      beforeReplay,
      onEntryReplayed: async (entry: UndoEntry, replayMode: UndoRedoReplayMode) => {
        await this.markV2RestoredTombstones(
          tableId,
          replayMode === 'undo' ? entry.undoCommand : entry.redoCommand
        );
      },
    };
    if (mode === 'redo') {
      const result = await stackService.applyRedo(
        replayContext,
        tableIdResult.value,
        windowId,
        options
      );
      return { result, gateError };
    }
    const db = container.resolve<Kysely<Record<string, never>>>(v2DataDbTokens.db);
    try {
      const store = container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
      const scope = { actorId: context.actorId, tableId: tableIdResult.value, windowId };
      const observed = store.readHistoryVersion
        ? await store.readHistoryVersion(scope)
        : (await store.readRevision?.(scope))?.map((revision) => ({ revision, generation: null }));
      if (observed?.isErr()) return { result: err(observed.error) };
      const tokenId = this.cls.get('accessTokenId');
      const actorId = context.actorId.toString();
      const fingerprint = tokenId
        ? await this.permissionService.undoCredentialFingerprint(actorId, tokenId)
        : null;
      if (tokenId && !fingerprint)
        throw new CustomHttpException('Undo credential expired', HttpErrorCode.UNAUTHORIZED);
      const completed = await runOrderedTrashAction(
        db,
        {
          id: this.cls.get('trashActionId') ?? randomUUID(),
          tableId,
          windowId,
          kind: 'undo',
          waitSignal: this.cls.get('requestAbortSignal'),
          actorId: context.actorId.toString(),
          revision: observed?.isOk() ? observed.value.revision : undefined,
          generation: observed?.isOk() ? observed.value.generation : undefined,
          credential: tokenId && fingerprint ? { tokenId, fingerprint } : undefined,
          schema: container.resolve<{ pg: { schema?: string } }>(v2DataDbTokens.config).pg.schema,
        },
        async (fence) => {
          const relations = trashRelations(fence.schema);
          const checkpoint = await sql<{
            revision: number | null;
            generation: string | null;
            ready: number | null;
            reservation: string | null;
            requested: number | null;
            credential: { tokenId: string; fingerprint: string } | null;
          }>`
            SELECT (result->>'revision')::int AS revision, (result->>'ready')::int AS ready,
              result->>'generation' AS generation,
              result->>'reservation' AS reservation,
              (result->>'requested')::int AS requested, result->'credential' AS credential
            FROM ${relations.actions} WHERE table_id = ${tableId} AND id = ${fence.id} AND fence = ${fence.token}`.execute(
            db
          );
          const target = checkpoint.rows[0];
          if (!target) throw new Error('Undo ownership changed');
          let requested = target.requested ?? 0;
          const issuer = target.credential;
          const authorized = async () =>
            !issuer ||
            (await this.permissionService.undoCredentialFingerprint(actorId, issuer.tokenId)) ===
              issuer.fingerprint;
          if (target.ready != null) {
            await finishReadyUndo(store, scope, target.revision, target.reservation, target.ready);
            return {
              value: { entryCount: target.ready },
              recordRestore: await trashRestoreCounts(db, fence),
            };
          }
          if (issuer && !(await authorized())) {
            return interruptedUndoResult(db, fence, requested);
          }
          if (issuer && (issuer.tokenId !== tokenId || issuer.fingerprint !== fingerprint)) {
            throw new Error('Resume undo using the original credential');
          }
          const current = await store.readRevision?.(scope);
          if (current?.isErr()) throw current.error;
          if (
            target.revision != null &&
            target.revision !== (current?.isOk() ? current.value : undefined)
          ) {
            if (requested)
              return interruptedUndoResult(db, fence, requested, 'history_unavailable');
            throw new TrashTargetChanged('Undo target changed while waiting');
          }
          const authorizeWrite = async (): Promise<Result<void, DomainError>> => {
            if (!(await authorized()))
              return err(domainError.unauthorized({ message: 'Undo credential expired' }));
            try {
              const check = () =>
                this.assertReplayPermitted(tableId, mode, [...requiredActions], 'undo write');
              if (this.userOrganization && !this.isShareScopedRequest()) {
                const organization = await this.userOrganization.getUserOrganization(actorId, true);
                await this.cls.runWith(
                  {
                    ...this.cls.get(),
                    organization: organization ?? undefined,
                    dataLoaderCache: undefined,
                  },
                  check
                );
              } else await check();
              return ok(undefined);
            } catch (error) {
              return err(
                error instanceof CustomHttpException && [401, 403].includes(error.getStatus())
                  ? domainError.forbidden({ message: error.message })
                  : domainError.fromUnknown(error)
              );
            }
          };
          const result = await stackService.applyUndo(
            { ...replayContext, recordTrashAction: { ...fence, authorizeWrite } },
            tableIdResult.value,
            windowId,
            {
              ...options,
              expectedRevision: target.revision ?? undefined,
              expectedGeneration: target.generation,
              beforeRecordReplay: async (count) => {
                requested = count;
                const saved =
                  await sql`UPDATE ${relations.actions} SET result = result || jsonb_build_object('requested', ${count}::int, 'required', ${JSON.stringify([...requiredActions])}::jsonb)
                  WHERE table_id = ${tableId} AND id = ${fence.id} AND fence = ${fence.token} RETURNING id`.execute(
                    db
                  );
                if (!saved.rows.length) throw new Error('Undo ownership changed before replay');
              },
              authorizeEntryWrite: async (entry, replayMode) => {
                if (!(await authorized()))
                  return err(
                    domainError.unauthorized({
                      message: 'Original undo credential is no longer valid',
                    })
                  );
                return beforeReplay(entry, replayMode);
              },
              restoredForRedo: async (command) => {
                const ids = collectV2RestoredRecordIds(command);
                const rows = await sql<{
                  record_id: string;
                }>`SELECT record_id FROM ${relations.receipts}
                  WHERE table_id = ${tableId} AND action_id = ${fence.id} AND outcome = 'restored'
                    AND record_id = ANY(${ids}::text[])`.execute(db);
                return new Set(rows.rows.map((r) => r.record_id));
              },
              beforeCursorCommit: async (count, reservation) => {
                const update =
                  await sql`UPDATE ${relations.actions} SET result = result || jsonb_build_object('ready', ${count}::int, 'reservation', ${reservation}::text)
                  WHERE table_id = ${tableId} AND id = ${fence.id} AND fence = ${fence.token} RETURNING id`.execute(
                    db
                  );
                if (!update.rows.length)
                  throw new Error('Undo ownership changed before cursor commit');
              },
            }
          );
          if (result.isErr()) {
            const permissionDenied =
              gateError instanceof CustomHttpException
                ? [401, 403].includes(gateError.getStatus())
                : !gateError &&
                  (result.error.tags.includes('unauthorized') ||
                    result.error.tags.includes('forbidden'));
            if (requested && permissionDenied) {
              const interrupted = await interruptedUndoResult(db, fence, requested);
              if (interrupted.recordRestore.restored > 0) return interrupted;
            }
            if (
              requested &&
              (result.error.code === 'undo_redo.revision_conflict' ||
                result.error.code === 'undo_redo.entry_missing')
            )
              return interruptedUndoResult(db, fence, requested, 'history_unavailable');
            if (gateError || result.error.code === 'undo_redo.revision_conflict')
              throw new TrashTargetChanged(result.error.message);
            throw result.error;
          }
          if (requested && !result.value)
            return interruptedUndoResult(db, fence, requested, 'history_unavailable');
          return { value: result.value, recordRestore: await trashRestoreCounts(db, fence) };
        },
        undefined,
        this.trashService
          ? (revoked) => this.trashService!.finishConsumedResetPages(revoked)
          : undefined,
        (actor, previousWindow, revision, reservation, count) =>
          finishReadyUndo(
            store,
            {
              actorId: ActorId.create(actor)._unsafeUnwrap(),
              tableId: tableIdResult.value,
              windowId: previousWindow,
            },
            revision,
            reservation,
            count
          )
      );
      return {
        result: ok(completed.value),
        recordRestore: completed.recordRestore,
        interruption: 'interruption' in completed ? completed.interruption : undefined,
      };
    } catch (error) {
      const httpError = error instanceof CustomHttpException ? error : undefined;
      return {
        result: err(
          domainError.fromUnknown(
            error,
            httpError
              ? { code: httpError.code, localization: getErrorLocalization(httpError) }
              : undefined
          )
        ),
        gateError,
      };
    }
  }

  private async executeV2UndoRedo(
    tableId: string,
    windowId: string,
    mode: IUndoRedoMode
  ): Promise<IUndoRedoResponse<IUndoVo | IRedoVo>> {
    let replay: IV2Replay;
    try {
      replay = await this.replayV2(tableId, windowId, mode);
    } catch (error: unknown) {
      if (error instanceof Error) {
        this.logger.error(error.message, error.stack);
        return {
          body: this.toFailedBody(error),
          engine: 'v2',
        };
      }

      this.logger.error('An unknown error occurred');
      return {
        body: {
          status: 'failed',
          errorMessage: 'An unknown error occurred',
        },
        engine: 'v2',
      };
    }

    // A vetoed replay is a 403, not a `failed` replay: nothing was consumed.
    if (replay.gateError) {
      throw replay.gateError;
    }

    if (replay.result.isErr()) {
      return {
        body: this.toV2FailedBody(replay.result.error),
        engine: 'v2',
      };
    }

    if (!replay.result.value) {
      return {
        body: {
          status: 'empty',
        },
        engine: 'v2',
      };
    }

    return {
      body: undoTerminal(replay.recordRestore, replay.interruption),
      engine: 'v2',
    };
  }

  private executeV2UndoRedoStream(
    tableId: string,
    windowId: string,
    mode: IUndoRedoMode
  ): AsyncIterable<IUndoRedoStreamEvent> {
    const queue = new UndoRedoStreamQueue<IUndoRedoStreamEvent>();

    void (async () => {
      try {
        const {
          result: replayResult,
          gateError,
          recordRestore,
          interruption,
        } = await this.replayV2(tableId, windowId, mode, (progress) =>
          queue.push({
            id: 'progress',
            mode,
            engine: 'v2',
            ...progress,
          })
        );
        if (gateError) {
          // A preflight veto reaches SSE as an error frame before any commands replay.
          queue.push(this.toStreamReplayException(mode, gateError));
          return;
        }

        if (replayResult.isErr()) {
          queue.push({
            id: 'error',
            mode,
            engine: 'v2',
            message: replayResult.error.message,
            code: replayResult.error.code,
            localization: replayResult.error.localization,
          });
          return;
        }

        queue.push({
          id: 'done',
          mode,
          engine: 'v2',
          ...(replayResult.value
            ? undoTerminal(recordRestore, interruption)
            : { status: 'empty' as const }),
        });
      } catch (error: unknown) {
        queue.push(this.toStreamReplayException(mode, error, 'v2'));
      } finally {
        queue.close();
      }
    })();

    return queue;
  }

  private toStreamReplayException(
    mode: IUndoRedoMode,
    error: unknown,
    engine?: IUndoRedoEngine
  ): IUndoRedoStreamErrorEvent {
    const message = error instanceof Error ? error.message : 'An unknown error occurred';
    if (error instanceof Error) {
      this.logger.error(message, error.stack);
    } else {
      this.logger.error(message);
    }
    return {
      id: 'error',
      mode,
      ...(engine ? { engine } : {}),
      message,
      ...(error instanceof CustomHttpException ? { code: error.code } : {}),
      localization: getErrorLocalization(error),
    };
  }

  // Gate a replay by what it writes. Share-view, base-share and template
  // principals never resolve through a base role, so for them the permission
  // set the guard narrowed into cls is the only source of truth. Tables whose
  // writes an edition-specific model governs (enterprise authority matrix)
  // are checked against the set that model resolves — the route guard here
  // only saw the base role, which for matrix members is not what decides their
  // writes. Everybody else is re-resolved against their current base role and
  // token scope, exactly as the route guard would for a direct write.
  private async assertReplayPermitted(
    tableId: string,
    mode: IUndoRedoMode,
    actions: Action[] | null,
    entryDescription: string
  ) {
    if (!actions) {
      this.logger.warn(
        `${mode} on ${tableId} refused: no permission mapping for ${entryDescription}`
      );
      throw new CustomHttpException(
        `not allowed to ${mode} ${entryDescription} on ${tableId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: notAllowedOperationI18nKey } }
      );
    }
    if (!actions.length) {
      return;
    }

    if (this.isShareScopedRequest()) {
      this.assertActionsOwned(tableId, actions, this.cls.get('permissions') ?? []);
      return;
    }

    const resolved = await this.permissionResolver?.resolveTableActions(tableId);
    if (resolved) {
      this.assertActionsOwned(tableId, actions, resolved);
      return;
    }

    await this.permissionService.validPermissions(tableId, actions, this.cls.get('accessTokenId'));
  }

  private assertActionsOwned(tableId: string, actions: Action[], owned: Action[]) {
    const missing = actions.filter((action) => !owned.includes(action));
    if (missing.length) {
      throw new CustomHttpException(
        `not allowed to operate ${missing.join(', ')} on ${tableId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: notAllowedOperationI18nKey } }
      );
    }
  }

  private isShareScopedRequest() {
    return Boolean(
      this.cls.get('shareViewId') || this.cls.get('baseShare') || this.cls.get('template')
    );
  }
}
