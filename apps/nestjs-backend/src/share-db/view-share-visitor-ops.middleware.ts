import { Logger } from '@nestjs/common';
import { IdPrefix, type IOtOperation } from '@teable/core';
import type ShareDBClass from 'sharedb';

/** A ShareDB op as middleware sees it: its version, source and the like beside the edits. */
export type ILiveOp = {
  op?: IOtOperation[];
  create?: { type?: string; data?: unknown };
  del?: boolean;
  [key: string]: unknown;
};

type IOpMiddlewareContext = {
  collection: string;
  id: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any;
  op: ILiveOp;
};

/** The ids this connection may read in a table: its fields or its views. */
export type IListReadableDocIds = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any,
  docType: IdPrefix.Field | IdPrefix.View,
  tableId: string
) => Promise<string[]>;

/** Those of the named records this connection may read, or 'all' when the share shows every row. */
export type IListReadableRecordIds = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any,
  tableId: string,
  ids: string[]
) => Promise<string[] | 'all'>;

type IReadableRows = {
  answeredAt: number;
  /** The last op that had arrived when this was asked: it tells nothing about later ones. */
  upTo: number;
  asked: ReadonlySet<string>;
  readable: ReadonlySet<string> | 'all';
};

type IReadableIds = {
  answeredAt: number;
  ids: ReadonlySet<string>;
  /** Asked about, and not among them. */
  refused: ReadonlySet<string>;
};

const logger = new Logger('ViewShareVisitorOps');

// How long an answer to what a visitor may read is used. The share page also subscribes to its
// view, and a change of the view that reaches the connection ends it at once.
const READABLE_TTL_MS = 10_000;
// A field the answer does not cover may have been created since, so it is asked about, but at
// most once in this time.
const REFRESH_GAP_MS = 1_000;

// How many rows are asked about at a time when many ops wait.
const ROWS_PER_QUESTION = 1_000;

const NOTHING: ReadonlySet<string> = new Set();

/** The record fields an op carries values of. */
const touchedFieldIds = ({ op, create }: ILiveOp): string[] => {
  const created = (create?.data as { fields?: object } | undefined)?.fields;
  return [
    ...Object.keys(created ?? {}),
    ...(op ?? []).flatMap(({ p }) => (p[0] === 'fields' ? [String(p[1])] : [])),
  ];
};

/**
 * The op without the fields outside `visible`. Only the edits go: the op keeps its version, so
 * the visitor's copy of the document stays in step. Returns new objects, because ShareDB hands
 * every subscriber a shallow copy of the same op.
 */
export const keepVisibleFields = (op: ILiveOp, visible: ReadonlySet<string>): ILiveOp => {
  const next: ILiveOp = { ...op };
  if (op.op) {
    next.op = op.op.filter(({ p }) => p[0] !== 'fields' || visible.has(String(p[1])));
  }
  const data = op.create?.data as { fields?: Record<string, unknown> } | undefined;
  if (data?.fields) {
    const fields = Object.fromEntries(
      Object.entries(data.fields).filter(([fieldId]) => visible.has(fieldId))
    );
    next.create = { ...op.create, data: { ...data, fields } };
  }
  return next;
};

const withoutContent = (op: ILiveOp): ILiveOp => ({
  ...op,
  ...(op.op ? { op: [] } : {}),
  ...(op.create ? { create: { ...op.create, data: {} } } : {}),
});

/**
 * The op of a row the view does not show, sent as an old one, which a client skips. Its copy of the
 * row stays behind, so that it fetches the row as it then is once the view shows it again.
 */
const withheld = (op: ILiveOp): ILiveOp => ({ ...withoutContent(op), v: -1 });

/** What a cell held before may be from when the view did not show the row. */
const withoutOldValues = (op: ILiveOp): ILiveOp => ({
  ...op,
  ...(op.op ? { op: op.op.map((part) => ('od' in part ? { ...part, od: null } : part)) } : {}),
});

class ViewShareVisitorOps {
  private readonly readable = new Map<string, IReadableIds>();
  private readonly rows = new Map<string, IReadableRows>();
  /** The ops that wait for their turn, oldest first, numbered as they arrive. */
  private readonly waiting: { arrival: number; collection: string; id: string }[] = [];
  private arrivals = 0;
  private last: Promise<void> = Promise.resolve();

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private readonly agent: any,
    private readonly listReadable: IListReadableDocIds,
    private readonly listReadableRecords: IListReadableRecordIds
  ) {}

  /** One op at a time, so an op that has to ask first is not overtaken by the next one. */
  run(context: IOpMiddlewareContext): Promise<void> {
    const { collection, id } = context;
    const arrival = ++this.arrivals;
    this.waiting.push({ arrival, collection, id });
    const done = this.last
      .then(() => this.filter(context, arrival))
      .finally(() => this.waiting.shift());
    this.last = done.catch(() => undefined);
    return done;
  }

  private async filter(context: IOpMiddlewareContext, arrival: number): Promise<void> {
    const { collection, id, op } = context;
    const [docType, tableId] = collection.split('_');
    if (docType === IdPrefix.Record) {
      return this.filterRecordOp(context, tableId, arrival);
    }
    if (docType === IdPrefix.Field || docType === IdPrefix.View) {
      // The view says which rows and columns are shown, and whether it is shared at all.
      if (docType === IdPrefix.View) {
        this.readable.clear();
        this.rows.clear();
      }
      const readable = await this.readableIds(docType, tableId, [id]);
      if (!readable.has(id)) Object.assign(op, withoutContent(op));
    }
  }

  private async filterRecordOp(
    { collection, id, op }: IOpMiddlewareContext,
    tableId: string,
    arrival: number
  ): Promise<void> {
    if (op.del) return;
    const rows = await this.readableRows(collection, tableId, id, arrival);
    if (rows !== 'all') {
      const isReadable = rows.has(id);
      Object.assign(op, isReadable ? withoutOldValues(op) : withheld(op));
      if (!isReadable) return;
    }
    const touched = touchedFieldIds(op);
    if (!touched.length) return;
    const visible = await this.readableIds(IdPrefix.Field, tableId, touched);
    if (touched.some((fieldId) => !visible.has(fieldId))) {
      Object.assign(op, keepVisibleFields(op, visible));
    }
  }

  /**
   * The rows the share shows as they are after the op to `id`. An edit can take a row out of the
   * view, so an answer from before the op arrived does not do, unless the view leaves no row out.
   * The rows of all the ops that wait by then are asked about together.
   */
  private async readableRows(
    collection: string,
    tableId: string,
    id: string,
    arrival: number
  ): Promise<IReadableRows['readable']> {
    const kept = this.rows.get(tableId);
    const isCurrent =
      kept?.readable === 'all'
        ? Date.now() - kept.answeredAt < READABLE_TTL_MS
        : kept && kept.upTo >= arrival && kept.asked.has(id);
    if (kept && isCurrent) return kept.readable;
    const waiting = this.waiting.filter((op) => op.collection === collection).map((op) => op.id);
    const asked = new Set([id, ...waiting].slice(0, ROWS_PER_QUESTION));
    const answer = await this.askRows(tableId, asked);
    this.rows.set(tableId, answer);
    return answer.readable;
  }

  private async askRows(tableId: string, asked: ReadonlySet<string>): Promise<IReadableRows> {
    const upTo = this.arrivals;
    try {
      const ids = await this.listReadableRecords(this.agent, tableId, [...asked]);
      const readable = ids === 'all' ? ids : new Set(ids);
      return { answeredAt: Date.now(), upTo, asked, readable };
    } catch (error) {
      logger.warn(`Could not tell which rows of ${tableId} a share visitor may read: ${error}`);
      return { answeredAt: Date.now(), upTo, asked, readable: NOTHING };
    }
  }

  private async readableIds(
    docType: IdPrefix.Field | IdPrefix.View,
    tableId: string,
    needed: string[]
  ): Promise<ReadonlySet<string>> {
    const key = `${docType}_${tableId}`;
    const kept = this.readable.get(key);
    const age = kept ? Date.now() - kept.answeredAt : Infinity;
    const covers = (id: string) => kept?.ids.has(id) || kept?.refused.has(id);
    if (kept && age < READABLE_TTL_MS && (age < REFRESH_GAP_MS || needed.every(covers))) {
      return kept.ids;
    }
    const answer = await this.ask(docType, tableId, needed);
    this.readable.set(key, answer);
    return answer.ids;
  }

  private async ask(
    docType: IdPrefix.Field | IdPrefix.View,
    tableId: string,
    needed: string[]
  ): Promise<IReadableIds> {
    try {
      const ids = new Set(await this.listReadable(this.agent, docType, tableId));
      const refused = new Set(needed.filter((id) => !ids.has(id)));
      return { answeredAt: Date.now(), ids, refused };
    } catch (error) {
      logger.warn(
        `Could not tell what a share visitor may read in ${docType}_${tableId}: ${error}`
      );
      return { answeredAt: Date.now(), ids: NOTHING, refused: NOTHING };
    }
  }
}

const VISITOR_OPS = Symbol('view share visitor ops');

/**
 * A view share projects the snapshots it serves to the columns its view shows, but ShareDB
 * publishes an edit once and streams it to every subscriber of the document as it is. So what a
 * share visitor hears afterwards is cut down here to what the snapshot would give them: record
 * edits to the visible fields of the rows its view shows, and nothing of the other rows, or of the
 * fields and views the share does not expose.
 * It covers live ops and catch-up alike, since ShareDB passes both through `op` middleware.
 *
 * Members, project shares and templates read whole tables through this channel and are left alone.
 */
export const createViewShareVisitorOpsFilter =
  (listReadable: IListReadableDocIds, listReadableRecords: IListReadableRecordIds) =>
  (context: IOpMiddlewareContext, next: (err?: unknown) => void) => {
    const { agent, op } = context;
    const custom = agent?.custom;
    if (!op || !custom?.shareId || custom.baseShareId) {
      return next();
    }
    const visitor: ViewShareVisitorOps = (custom[VISITOR_OPS] ??= new ViewShareVisitorOps(
      agent,
      listReadable,
      listReadableRecords
    ));
    visitor.run(context).then(() => next(), next);
  };

export const registerViewShareVisitorOpsFilter = (
  shareDB: ShareDBClass,
  listReadable: IListReadableDocIds,
  listReadableRecords: IListReadableRecordIds
) => {
  shareDB.use('op', createViewShareVisitorOpsFilter(listReadable, listReadableRecords) as never);
};
