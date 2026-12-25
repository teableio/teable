import { Logger } from '@nestjs/common';
import { IdPrefix, type IOtOperation, type IRecord } from '@teable/core';
import { partition } from 'lodash';
import type ShareDBClass from 'sharedb';
import { ACCESS_ENDED, isRefusal } from './access-ended';
import { INTERNAL_SHAREDB_CONNECTION } from './auth.middleware';
import type { IRecordReadLimits } from './interface';
import {
  isViewShareVisitorOp,
  keepVisibleFields,
  touchedFieldIds,
  type ILiveOp,
} from './view-share-visitor-ops.middleware';

type IOpMiddlewareContext = {
  collection: string;
  id: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any;
  op: ILiveOp;
};

/** Reads of a record collection, made as the connection itself. */
export interface IRecordReader {
  /** What the connection is not shown of the records. `fieldIds` are the fields it is asked for. */
  limits(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: any,
    collection: string,
    fieldIds: string[]
  ): Promise<IRecordReadLimits | undefined>;
  /** The records as they are shown to it, with all their fields or with the given ones. */
  read(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: any,
    collection: string,
    ids: string[],
    fieldIds?: string[]
  ): Promise<ReadonlyMap<string, IRecord>>;
}

type IWaitingOp = {
  id: string;
  op: ILiveOp;
  touched: string[];
  send: () => void;
  drop: (reason: unknown) => void;
};

const logger = new Logger('LimitedRecordOps');

// The records one read asks for at most; edits beyond that wait for the next one.
const MAX_BATCH = 500;

const setField = (fieldId: string, record: IRecord): IOtOperation => ({
  p: ['fields', fieldId],
  oi: record.fields[fieldId] ?? null,
});

/** The fields a role shows at all. */
export const shownFieldIds = (limits: IRecordReadLimits): Set<string> =>
  new Set(Object.keys(limits.fields).filter((id) => limits.fields[id]));

/**
 * Everything the record shows, for an edit after which more or less of it may be shown: the
 * fields it leaves out are emptied, and what may be done with it comes along.
 */
export const setWholeRecord = (record: IRecord, readable: ReadonlySet<string>): IOtOperation[] => [
  ...[...readable].map((fieldId) => setField(fieldId, record)),
  ...Object.entries(record)
    .filter(([key]) => key !== 'id' && key !== 'fields')
    .map(([key, value]) => ({ p: [key], oi: value ?? null })),
];

const SHOWN_BY_OWN_SNAPSHOT = new WeakSet<object>();

/**
 * Marks an op that was made from a snapshot the connection itself was served, as the catch-up
 * ops are. It holds nothing the connection is not shown, so it is sent as it is, without reading
 * the record again and without waiting for the edits that are being read for.
 */
export const asShownBySnapshot = <T extends object>(op: T): T => {
  SHOWN_BY_OWN_SNAPSHOT.add(op);
  return op;
};

const hideFields = ({ op, touched }: IWaitingOp, readable: ReadonlySet<string>) => {
  if (touched.every((fieldId) => readable.has(fieldId))) return;
  Object.assign(op, keepVisibleFields(op, readable));
};

/** Has the op carry what the record shows now, of the fields it edits or as a whole. */
const showRecord = (
  { op, touched }: IWaitingOp,
  record: IRecord,
  readable: ReadonlySet<string>,
  whole: boolean
) => {
  if (op.create) op.create = { ...op.create, data: record };
  if (!op.op) return;
  op.op = whole
    ? setWholeRecord(record, readable)
    : [
        ...op.op.filter(({ p }) => p[0] !== 'fields'),
        ...touched.filter((id) => readable.has(id)).map((id) => setField(id, record)),
      ];
};

/** The edits one connection hears of one table's records, cut down to what it may read. */
class LimitedRecordOps {
  private waiting: IWaitingOp[] = [];
  private busy = false;
  private known?: { limits?: IRecordReadLimits };

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private readonly agent: any,
    private readonly collection: string,
    private readonly reader: IRecordReader
  ) {}

  /** In the order of arrival. What arrives while others are looked up is looked up together. */
  run(id: string, op: ILiveOp): Promise<void> {
    return new Promise((send, drop) => {
      this.waiting.push({ id, op, touched: touchedFieldIds(op), send, drop });
      if (!this.busy) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.busy = true;
    while (this.waiting.length) {
      const batch = this.waiting.splice(0, MAX_BATCH);
      try {
        await this.cut(batch);
      } catch (reason) {
        batch.forEach(({ drop }) => drop(reason));
      }
    }
    this.busy = false;
  }

  private async cut(arrived: IWaitingOp[]): Promise<void> {
    const { limits, current } = await this.limits([
      ...new Set(arrived.flatMap(({ touched }) => touched)),
    ]);
    if (!limits) return arrived.forEach(({ send }) => send());

    // An old answer does not tell whether a field created since is shown. Taking its value out
    // would leave the client without it for good, as the version goes on.
    const [batch, unsure] = partition(
      arrived,
      ({ touched }) => current || touched.every((id) => id in limits.fields)
    );
    unsure.forEach(({ drop }) => drop(ACCESS_ENDED));

    const readable = shownFieldIds(limits);
    const deciding = new Set(limits.decidedBy);
    const decides = ({ op, touched }: IWaitingOp) =>
      deciding.size > 0 && (Boolean(op.create) || touched.some((id) => deciding.has(id)));
    // What the edit itself carries does not tell whether this record shows it
    const asks = (waiting: IWaitingOp) =>
      decides(waiting) || (deciding.size > 0 && waiting.touched.some((id) => readable.has(id)));

    const records = await this.read(batch.filter(asks), readable, batch.some(decides));
    for (const waiting of batch) {
      const record = records.get(waiting.id);
      if (!asks(waiting)) {
        hideFields(waiting, readable);
      } else if (record) {
        showRecord(waiting, record, readable, decides(waiting));
      } else {
        waiting.drop(ACCESS_ENDED);
        continue;
      }
      waiting.send();
    }
  }

  /** What was known last still holds when nobody can tell, but not once the read is refused. */
  private async limits(
    fieldIds: string[]
  ): Promise<{ limits?: IRecordReadLimits; current: boolean }> {
    try {
      this.known = { limits: await this.reader.limits(this.agent, this.collection, fieldIds) };
      return { ...this.known, current: true };
    } catch (error) {
      if (isRefusal(error)) this.known = undefined;
      if (!this.known) throw ACCESS_ENDED;
      return { ...this.known, current: false };
    }
  }

  private async read(
    asking: IWaitingOp[],
    readable: ReadonlySet<string>,
    whole: boolean
  ): Promise<ReadonlyMap<string, IRecord>> {
    if (!asking.length || this.agent.closed) return new Map();
    const ids = [...new Set(asking.map(({ id }) => id))];
    const touched = new Set(asking.flatMap(({ touched }) => touched));
    const fieldIds = whole ? undefined : [...touched].filter((id) => readable.has(id));
    try {
      return await this.reader.read(this.agent, this.collection, ids, fieldIds);
    } catch (error) {
      logger.warn(`Could not read ${ids.length} edited records of ${this.collection}: ${error}`);
      return new Map();
    }
  }
}

const LIMITED_RECORD_OPS = Symbol('limited record ops');

/**
 * A member's role may hide fields, rows, or cells by their row, and the snapshots a connection is
 * served leave those out. But ShareDB publishes an edit once and streams it to every subscriber as
 * it is, old values included, so what a limited member hears is cut down here to what a snapshot
 * would show them. Where that is the same for every record, the hidden fields are taken out of the
 * edit. Where it depends on the record, the edited values are read again as the connection, and
 * all of them when the edit may have changed what the record shows.
 *
 * An edit that is dropped leaves the client's copy behind, and the client fetches what it missed
 * with the next one. What it is answered then was made from its own snapshot and is left alone.
 *
 * View share visitors have a filter of their own.
 */
export const createLimitedRecordOpsFilter =
  (reader: IRecordReader) => (context: IOpMiddlewareContext, next: (err?: unknown) => void) => {
    const { agent, collection, id, op } = context;
    const custom = agent?.custom;
    if (!op || !custom || custom[INTERNAL_SHAREDB_CONNECTION] === true) return next();
    if (SHOWN_BY_OWN_SNAPSHOT.has(op)) return next();
    if (!collection.startsWith(`${IdPrefix.Record}_`) || isViewShareVisitorOp(agent, collection)) {
      return next();
    }
    const byCollection: Map<string, LimitedRecordOps> = (custom[LIMITED_RECORD_OPS] ??= new Map());
    let ops = byCollection.get(collection);
    if (!ops) {
      ops = new LimitedRecordOps(agent, collection, reader);
      byCollection.set(collection, ops);
    }
    ops.run(id, op).then(() => next(), next);
  };

export const registerLimitedRecordOpsFilter = (shareDB: ShareDBClass, reader: IRecordReader) => {
  shareDB.use('op', createLimitedRecordOpsFilter(reader) as never);
};
