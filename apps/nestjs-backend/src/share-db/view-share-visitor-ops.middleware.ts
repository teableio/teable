import { Logger } from '@nestjs/common';
import { IdPrefix, type IOtOperation } from '@teable/core';
import type ShareDBClass from 'sharedb';

/** A ShareDB op as middleware sees it: its version, source and the like beside the edits. */
export type ILiveOp = {
  op?: IOtOperation[];
  create?: { type?: string; data?: unknown };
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

class ViewShareVisitorOps {
  private readonly readable = new Map<string, IReadableIds>();
  private last: Promise<void> = Promise.resolve();

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private readonly agent: any,
    private readonly listReadable: IListReadableDocIds
  ) {}

  /** One op at a time, so an op that has to ask first is not overtaken by the next one. */
  run(context: IOpMiddlewareContext): Promise<void> {
    const done = this.last.then(() => this.filter(context));
    this.last = done.catch(() => undefined);
    return done;
  }

  private async filter({ collection, id, op }: IOpMiddlewareContext): Promise<void> {
    const [docType, tableId] = collection.split('_');
    if (docType === IdPrefix.Record) {
      const touched = touchedFieldIds(op);
      if (!touched.length) return;
      const visible = await this.readableIds(IdPrefix.Field, tableId, touched);
      if (touched.some((fieldId) => !visible.has(fieldId))) {
        Object.assign(op, keepVisibleFields(op, visible));
      }
      return;
    }
    if (docType === IdPrefix.Field || docType === IdPrefix.View) {
      // The view says which columns are hidden, and whether it is shared at all.
      if (docType === IdPrefix.View) this.readable.clear();
      const readable = await this.readableIds(docType, tableId, [id]);
      if (!readable.has(id)) Object.assign(op, withoutContent(op));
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
 * edits to the visible fields, and nothing of the fields and views the share does not expose.
 * It covers live ops and catch-up alike, since ShareDB passes both through `op` middleware.
 *
 * Members, project shares and templates read whole tables through this channel and are left alone.
 */
export const createViewShareVisitorOpsFilter =
  (listReadable: IListReadableDocIds) =>
  (context: IOpMiddlewareContext, next: (err?: unknown) => void) => {
    const { agent, op } = context;
    const custom = agent?.custom;
    if (!op || !custom?.shareId || custom.baseShareId) {
      return next();
    }
    const visitor: ViewShareVisitorOps = (custom[VISITOR_OPS] ??= new ViewShareVisitorOps(
      agent,
      listReadable
    ));
    visitor.run(context).then(() => next(), next);
  };

export const registerViewShareVisitorOpsFilter = (
  shareDB: ShareDBClass,
  listReadable: IListReadableDocIds
) => {
  shareDB.use('op', createViewShareVisitorOpsFilter(listReadable) as never);
};
