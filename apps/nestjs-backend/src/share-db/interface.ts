import type { IFieldVo, ISnapshotBase, IOtOperation } from '@teable/core';
import type { CreateOp, DB, DeleteOp, EditOp } from 'sharedb';

export const SHAREDB_NATIVE_FIELD_SNAPSHOT_READER = Symbol('SHAREDB_NATIVE_FIELD_SNAPSHOT_READER');

export interface IShareDbNativeFieldSnapshotReader {
  getSnapshotBulk(tableId: string, ids: string[]): Promise<ISnapshotBase<IFieldVo>[]>;
}

export interface IReadonlyAdapterService {
  getSnapshotBulk(
    collectionId: string,
    ids: string[],
    projection?: { [fieldNameOrId: string]: boolean },
    extra?: unknown
  ): Promise<ISnapshotBase<unknown>[]>;

  getDocIdsByQuery(
    collectionId: string,
    query: unknown
  ): Promise<{ ids: string[]; extra?: unknown }>;
}

export interface IShareDbReadonlyAdapterService extends IReadonlyAdapterService {
  // get current version and type of the document
  getVersionAndType(
    collectionId: string,
    docId: string
  ): Promise<{ version: number; type: RawOpType }>;

  getVersionAndTypeMap(
    collectionId: string,
    docIds: string[]
  ): Promise<Record<string, { version: number; type: RawOpType }>>;
}

/** What a caller is not shown of the records of a table it may read. */
export interface IRecordReadLimits {
  /** Every field of the table, and whether it is shown at all. */
  fields: Record<string, boolean>;
  /** The fields that decide what is shown of a record, when that is not the same for each. */
  decidedBy: string[];
}

export interface IRecordReadLimitsVo {
  /** Left out when the caller is shown the records as they are. */
  limits?: IRecordReadLimits;
}

export interface IAdapterService {
  create(collectionId: string, snapshot: unknown): Promise<void>;

  del(version: number, collectionId: string, docId: string): Promise<void>;

  update(
    version: number,
    collectionId: string,
    docId: string,
    opContexts: unknown[]
  ): Promise<void>;
}

export interface IShareDbConfig {
  db: DB;
}

export enum RawOpType {
  Create = 'create',
  Del = 'del',
  Edit = 'edit',
}

export type IEditOp = Omit<EditOp, 'c' | 'd' | 'create' | 'del'>;
export type IDeleteOp = Omit<DeleteOp, 'c' | 'd' | 'create' | 'op'>;
export type ICreateOp = Omit<CreateOp, 'c' | 'd' | 'op' | 'del'>;

export type IRawOp = ICreateOp | IDeleteOp | IEditOp;

export interface IRawOpMap {
  [collection: string]: {
    [docId: string]: IRawOp;
  };
}

/**
 * Per-subscription-type policy deciding whether an op can possibly affect a
 * query subscription's results; see query-poll-skip.ts for the dispatch.
 */
export interface IQueryPollSkipStrategy {
  /** return true when polling can be safely skipped for this op */
  shouldSkip(collection: string, id: string, ops: IOtOperation[], query: unknown): boolean;
}
