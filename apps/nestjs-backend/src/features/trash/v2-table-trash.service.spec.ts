import { ResourceType } from '@teable/openapi';
import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  ActorId,
  BaseId,
  type IExecutionContext,
  RecordId,
  RecordsDeleted,
  TableId,
  TableName,
  TableRestored,
  TableTrashed,
  startOperationAttribution,
} from '@teable/v2-core';
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@teable/db-main-prisma', () => ({
  PrismaModule: class PrismaModule {},
  DataPrismaModule: class DataPrismaModule {},
  PrismaService: class PrismaService {},
  MetaPrismaService: class MetaPrismaService {},
  PgPoolRegistry: class PgPoolRegistry {},
  DataPrismaService: class DataPrismaService {},
}));

import type { IDeleteRecordsPayload } from '../../event-emitter/events/delete-records-payload';
import { V2RecordTrashService } from './v2-record-trash.service';
import {
  V2FieldTrashRepository,
  V2RecordsDeletedAttachmentProjection,
  V2RecordsDeletedTableTrashProjection,
  V2TableRestoredProjection,
  V2TableTrashedProjection,
} from './v2-table-trash.service';

class FakeSpan {
  end = () => undefined;
  recordError = (_message: string) => undefined;
  setAttribute = (_key: string, _value: string | number | boolean) => undefined;
  setAttributes = (_attributes: Record<string, string | number | boolean>) => undefined;
}

class FakeTracer {
  readonly spans: Array<{ name: string; attributes?: Record<string, string | number | boolean> }> =
    [];

  startSpan(name: string, attributes?: Record<string, string | number | boolean>) {
    this.spans.push({ name, attributes });
    return new FakeSpan();
  }

  async withSpan<T>(_span: FakeSpan, callback: () => Promise<T>): Promise<T> {
    return callback();
  }

  getActiveSpan() {
    return undefined;
  }
}

const createV2ContainerService = () => {
  const deleteQuery = {
    where: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue(undefined),
  };
  const insertQuery = {
    values: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue(undefined),
  };
  const selectQuery = {
    where: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn().mockResolvedValue({
      base_id: 'bseaaaaaaaaaaaaaaaa',
      deleted_time: new Date('2026-03-12T00:00:00.000Z'),
    }),
  };
  const trashSelectQuery = {
    where: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn().mockResolvedValue(undefined),
  };
  const db = {
    deleteFrom: vi.fn().mockReturnValue(deleteQuery),
    insertInto: vi.fn().mockReturnValue(insertQuery),
    selectFrom: vi.fn((table: string) => (table === 'trash' ? trashSelectQuery : selectQuery)),
  };
  const dataDb = {
    deleteFrom: vi.fn().mockReturnValue(deleteQuery),
    insertInto: vi.fn().mockReturnValue(insertQuery),
    transaction: vi.fn(() => ({
      execute: vi.fn(async () => undefined),
    })),
  };
  const container = {
    resolve: vi.fn((token: symbol) => {
      if (token === v2MetaDbTokens.db) {
        return db;
      }
      if (token === v2DataDbTokens.db) {
        return dataDb;
      }
      throw new Error(`Unexpected token ${String(token)}`);
    }),
  };

  return {
    db,
    dataDb,
    deleteQuery,
    insertQuery,
    selectQuery,
    trashSelectQuery,
    service: {
      getContainer: vi.fn().mockResolvedValue(container),
      getContainerForTable: vi.fn().mockResolvedValue(container),
    },
  };
};

describe('V2FieldTrashRepository', () => {
  const legacySnapshot = { fields: [{ id: 'fldLegacyField' }] };

  it.each([JSON.stringify(legacySnapshot), legacySnapshot])(
    'reads the generation, snapshot and fields from a historical snapshot without records',
    async (snapshot) => {
      const { db, selectQuery } = createV2ContainerService();
      selectQuery.executeTakeFirst.mockResolvedValueOnce({
        id: 'oprLegacyFieldTrash',
        table_id: 'tblLegacyTable',
        resource_type: ResourceType.Field,
        snapshot,
        generation: '1234/(0,3)',
      });
      const repository = new V2FieldTrashRepository(db as never, db as never);

      const result = await repository.getFieldTrash(
        {
          actorId: ActorId.create('usrTestActor')._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        },
        'tblLegacyTable',
        'oprLegacyFieldTrash'
      );

      expect(result._unsafeUnwrap()).toEqual({
        trashId: 'oprLegacyFieldTrash',
        tableId: 'tblLegacyTable',
        snapshot: typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot),
        generation: '1234/(0,3)',
        fields: legacySnapshot.fields,
        records: [],
      });
    }
  );
});

describe('V2TableTrashedProjection', () => {
  it('writes a table trash entry for soft-deleted tables', async () => {
    const deletedTime = new Date('2026-03-12T00:00:00.000Z');
    const {
      db,
      dataDb,
      insertQuery,
      selectQuery,
      service: v2ContainerService,
    } = createV2ContainerService();
    const projection = new V2TableTrashedProjection(v2ContainerService as never);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('usrTestUserId')._unsafeUnwrap(),
    };
    const event = TableTrashed.create({
      tableId: TableId.create('tblaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      baseId: BaseId.create('bseaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      tableName: TableName.create('Trash Me')._unsafeUnwrap(),
      fieldIds: [],
      viewIds: [],
    });

    const result = await projection.handle(context, event);

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(db.selectFrom).toHaveBeenCalledWith('table_meta');
    expect(selectQuery.where).toHaveBeenCalledWith('id', '=', 'tblaaaaaaaaaaaaaaaa');
    expect(selectQuery.select).toHaveBeenCalledWith(['base_id', 'deleted_time']);
    expect(db.selectFrom).toHaveBeenCalledWith('trash');
    expect(db.deleteFrom).not.toHaveBeenCalledWith('trash');
    expect(db.insertInto).toHaveBeenCalledWith('trash');
    expect(insertQuery.values).toHaveBeenCalledWith({
      id: expect.any(String),
      resource_id: 'tblaaaaaaaaaaaaaaaa',
      resource_type: ResourceType.Table,
      parent_id: 'bseaaaaaaaaaaaaaaaa',
      deleted_time: deletedTime,
      deleted_by: 'usrTestUserId',
    });
    expect(v2ContainerService.getContainerForTable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(dataDb.deleteFrom).toHaveBeenCalledWith('table_trash');
    expect(dataDb.insertInto).toHaveBeenCalledWith('table_trash');
    expect(insertQuery.values).toHaveBeenCalledWith({
      id: expect.any(String),
      table_id: 'tblaaaaaaaaaaaaaaaa',
      resource_type: ResourceType.Table,
      snapshot: JSON.stringify({
        tableId: 'tblaaaaaaaaaaaaaaaa',
        baseId: 'bseaaaaaaaaaaaaaaaa',
        name: 'Trash Me',
        fieldIds: [],
        viewIds: [],
      }),
      created_by: 'usrTestUserId',
      created_time: deletedTime,
    });
  });

  it('keeps a trash row already written by the delete transaction', async () => {
    const {
      db,
      trashSelectQuery,
      insertQuery,
      service: v2ContainerService,
    } = createV2ContainerService();
    trashSelectQuery.executeTakeFirst.mockResolvedValue({ id: 'trhAlreadyWritten' });
    const projection = new V2TableTrashedProjection(v2ContainerService as never);
    const event = TableTrashed.create({
      tableId: TableId.create('tblaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      baseId: BaseId.create('bseaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      tableName: TableName.create('Trash Me')._unsafeUnwrap(),
      fieldIds: [],
      viewIds: [],
    });

    const result = await projection.handle(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('usrTestUserId')._unsafeUnwrap(),
      },
      event
    );

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(db.selectFrom).toHaveBeenCalledWith('trash');
    expect(db.insertInto).not.toHaveBeenCalledWith('trash');
    expect(insertQuery.values).toHaveBeenCalledWith(
      expect.objectContaining({ table_id: 'tblaaaaaaaaaaaaaaaa' })
    );
  });
});

describe('V2TableRestoredProjection', () => {
  it('removes a table trash entry after restore', async () => {
    const { db, dataDb, deleteQuery, service: v2ContainerService } = createV2ContainerService();
    const projection = new V2TableRestoredProjection(v2ContainerService as never);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('usrTestUserId')._unsafeUnwrap(),
    };
    const event = TableRestored.create({
      tableId: TableId.create('tblaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      baseId: BaseId.create('bseaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      tableName: TableName.create('Restore Me')._unsafeUnwrap(),
      fieldIds: [],
      viewIds: [],
    });

    const result = await projection.handle(context, event);

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(db.deleteFrom).toHaveBeenCalledWith('trash');
    expect(deleteQuery.where).toHaveBeenNthCalledWith(1, 'resource_id', '=', 'tblaaaaaaaaaaaaaaaa');
    expect(deleteQuery.where).toHaveBeenNthCalledWith(2, 'resource_type', '=', ResourceType.Table);
    expect(v2ContainerService.getContainerForTable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(dataDb.deleteFrom).toHaveBeenCalledWith('table_trash');
  });
});

describe('V2RecordTrashService', () => {
  it('persists deleted records through the v2 Kysely db transaction', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    const tracer = new FakeTracer();
    const payload: IDeleteRecordsPayload = {
      operationId: 'oprTestTrashPersist',
      tableId: 'tblaaaaaaaaaaaaaaaa',
      userId: 'usrTestUserId',
      records: [
        {
          id: 'recFirstRecordId01',
          fields: { fldText: 'A' },
        },
        {
          id: 'recSecondRecordId2',
          fields: { fldText: 'B' },
        },
      ],
    };

    await service.persistDeletedRecords(payload, {
      actorId: ActorId.create(payload.userId)._unsafeUnwrap(),
      operationAttribution: startOperationAttribution(),
      tracer,
    });

    expect(v2ContainerService.getContainerForTable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(executed).toHaveLength(2);

    const tableTrashInsert = executed[0]!;
    expect(tableTrashInsert.sql).toContain('insert into "table_trash"');
    expect(tableTrashInsert.parameters).toContain('oprTestTrashPersist');
    expect(tableTrashInsert.parameters).toContain(
      JSON.stringify(['recFirstRecordId01', 'recSecondRecordId2'])
    );

    const recordTrashInsert = executed[1]!;
    // The insert target must stay on the query-builder AST (quoted identifier)
    // so BYODB internal-schema rewriting still applies to it.
    expect(recordTrashInsert.sql).toContain('insert into "record_trash"');
    expect(recordTrashInsert.sql).toContain('unnest');
    expect(recordTrashInsert.sql).not.toContain('jsonb');
    expect(recordTrashInsert.parameters).toContain('tblaaaaaaaaaaaaaaaa');
    expect(recordTrashInsert.parameters).toContain('usrTestUserId');
    expect(recordTrashInsert.parameters).toContain('oprTestTrashPersist');
    const [ids, recordIds, ...metadata] = recordTrashInsert.parameters.filter(Array.isArray);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id: string) => /^rtr[a-zA-Z0-9]{16}$/.test(id))).toBe(true);
    expect(ids[0].slice(0, 6)).toBe(ids[1].slice(0, 6));
    expect(recordIds).toEqual(['recFirstRecordId01', 'recSecondRecordId2']);
    expect(recordTrashInsert.parameters).toContain(
      payload.records.map((record) => JSON.stringify(record)).join('\n')
    );
    expect(metadata).toEqual(Array.from({ length: 4 }, () => [null, null]));
    expect(tracer.spans.map((span) => span.name)).toContain(
      'teable.V2RecordTrashService.persistDeletedRecords'
    );
  });

  it('rejects a transactional projection without a live data transaction', async () => {
    const { service } = createV2ContainerService();
    const trash = new V2RecordTrashService(service as never);
    const context: IExecutionContext = {
      actorId: ActorId.create('usrTestUserId')._unsafeUnwrap(),
      operationAttribution: startOperationAttribution(),
      sameTxProjection: { eventId: 'delete', tables: new Map() },
    };
    await expect(
      trash.persistDeletedRecords(
        {
          operationId: 'oprTestTrashPersist',
          tableId: 'tblaaaaaaaaaaaaaaaa',
          userId: context.actorId.toString(),
          records: [{ id: 'recFirstRecordId01', fields: { fldText: 'A' } }],
        },
        context
      )
    ).rejects.toThrow('Record trash requires the active data transaction');
    expect(service.getContainerForTable).not.toHaveBeenCalled();
  });

  it('fills existing marker snapshots instead of inserting record_trash rows', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (
          compiledQuery.sql.includes('from "record_trash"') &&
          compiledQuery.sql.startsWith('select')
        ) {
          return {
            rows: [{ record_id: 'recFirstRecordId01' }] as R[],
          };
        }
        if (compiledQuery.sql.includes('update "record_trash"')) {
          return {
            rows: [{ record_id: 'recFirstRecordId01' }, { record_id: 'recSecondRecordId2' }] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    const payload: IDeleteRecordsPayload = {
      operationId: 'oprTestTrashFill',
      tableId: 'tblaaaaaaaaaaaaaaaa',
      userId: 'usrTestUserId',
      records: [
        { id: 'recFirstRecordId01', fields: { fldText: 'A' } },
        { id: 'recSecondRecordId2', fields: { fldText: 'B' } },
      ],
    };

    await service.persistDeletedRecords(payload, undefined, { fillExistingMarkers: true });

    const updateQuery = executed.find((query) => query.sql.includes('update "record_trash"'));
    expect(updateQuery?.sql).toContain('returning "record_id"');
    expect(executed.some((query) => query.sql.includes('insert into "table_trash"'))).toBe(true);
    expect(executed.some((query) => query.sql.includes('insert into "record_trash"'))).toBe(false);
  });

  it('merges subsequent chunks into the existing table_trash row when operationId matches', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('select "record_id" from "record_trash"')) {
          return { rows: [{ record_id: 'recChunkTwoRecord01' }] as R[] };
        }
        if (compiledQuery.sql.includes('update "record_trash"')) {
          return { rows: [{ record_id: 'recChunkTwoRecord01' }] as R[] };
        }
        if (compiledQuery.sql.includes('from "table_trash"')) {
          return {
            rows: [
              {
                id: 'oprStreamDelete001',
                snapshot: JSON.stringify(['recChunkOneRecord01', 'recChunkOneRecord02']),
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    await service.persistDeletedRecords(
      {
        operationId: 'oprStreamDelete001',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [{ id: 'recChunkTwoRecord01', fields: { fldText: 'C' } }],
      },
      undefined,
      { fillExistingMarkers: true }
    );

    const tableTrashUpdate = executed.find((query) => query.sql.includes('update "table_trash"'));
    expect(tableTrashUpdate).toBeDefined();
    expect(tableTrashUpdate?.parameters).toContain(
      JSON.stringify(['recChunkOneRecord01', 'recChunkOneRecord02', 'recChunkTwoRecord01'])
    );
    expect(executed.some((query) => query.sql.includes('insert into "table_trash"'))).toBe(false);
  });

  it('skips snapshot insert when fillExistingMarkers finds no markers or table_trash index', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    const payload: IDeleteRecordsPayload = {
      operationId: 'oprTestTrashSkip',
      tableId: 'tblaaaaaaaaaaaaaaaa',
      userId: 'usrTestUserId',
      records: [{ id: 'recFirstRecordId01', fields: { fldText: 'A' } }],
    };

    await service.persistDeletedRecords(payload, undefined, { fillExistingMarkers: true });

    expect(
      executed.some((query) => query.sql.includes('select "record_id" from "record_trash"'))
    ).toBe(true);
    expect(executed.some((query) => query.sql.includes('update "record_trash"'))).toBe(false);
    expect(executed.some((query) => query.sql.includes('insert into "table_trash"'))).toBe(false);
    expect(executed.some((query) => query.sql.includes('insert into "record_trash"'))).toBe(false);
  });

  it('inserts record_trash snapshots when fillExistingMarkers finds a table_trash index', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('select') && compiledQuery.sql.includes('"table_trash"')) {
          return {
            rows: [
              {
                id: 'oprExistingIndex01',
                snapshot: JSON.stringify(['recFirstRecordId01']),
                created_time: '2024-01-02T03:04:05.000Z',
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    const payload: IDeleteRecordsPayload = {
      operationId: 'oprTestTrashIndex',
      tableId: 'tblaaaaaaaaaaaaaaaa',
      userId: 'usrTestUserId',
      records: [{ id: 'recFirstRecordId01', fields: { fldText: 'A' } }],
    };

    await service.persistDeletedRecords(payload, undefined, { fillExistingMarkers: true });

    expect(
      executed.some((query) => query.sql.includes('select "record_id" from "record_trash"'))
    ).toBe(true);
    expect(executed.some((query) => query.sql.includes('update "record_trash"'))).toBe(false);
    expect(
      executed.some((query) => query.sql.includes('select') && query.sql.includes('"table_trash"'))
    ).toBe(true);
    expect(executed.some((query) => query.sql.includes('insert into "record_trash"'))).toBe(true);
    expect(executed.some((query) => query.sql.includes('insert into "table_trash"'))).toBe(false);
    expect(
      executed.some(
        (query) =>
          query.sql.includes('insert into "record_trash"') &&
          query.parameters.includes('2024-01-02T03:04:05.000Z')
      )
    ).toBe(true);
  });

  it('inserts record_trash snapshots when table_trash snapshot is already parsed', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('select') && compiledQuery.sql.includes('"table_trash"')) {
          return {
            rows: [
              {
                id: 'oprExistingIndex01',
                snapshot: ['recFirstRecordId01'],
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    const payload: IDeleteRecordsPayload = {
      operationId: 'oprTestTrashParsed',
      tableId: 'tblaaaaaaaaaaaaaaaa',
      userId: 'usrTestUserId',
      records: [{ id: 'recFirstRecordId01', fields: { fldText: 'A' } }],
    };

    await service.persistDeletedRecords(payload, undefined, { fillExistingMarkers: true });

    expect(executed.some((query) => query.sql.includes('insert into "record_trash"'))).toBe(true);
  });

  it('splits multi-MB record_trash inserts, sanitizes NUL bytes, and preserves BYODB schema qualification', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('from "teable_schema"."table_trash"')) {
          return {
            rows: [
              {
                id: 'oprIndex',
                snapshot: JSON.stringify(['recLarge0', 'recLarge1', 'recLarge2']),
                created_time: '2024-01-02T03:04:05.000Z',
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }).withSchema('teable_schema');
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);
    const largeValue = `${'x'.repeat(600_000)}\u0000tail`;
    const payload: IDeleteRecordsPayload = {
      operationId: 'oprLargeBatch',
      tableId: 'tblaaaaaaaaaaaaaaaa',
      userId: 'usrTestUserId',
      records: [
        { id: 'recLarge0', fields: { fldText: largeValue } },
        { id: 'recLarge0', fields: { fldText: largeValue } },
        { id: 'recLarge1', fields: { fldText: largeValue } },
        { id: 'recLarge2', fields: { fldText: largeValue } },
      ],
    };

    await service.persistDeletedRecords(payload, undefined, { fillExistingMarkers: true });

    const inserts = executed.filter((query) =>
      query.sql.includes('insert into "teable_schema"."record_trash"')
    );
    // Each pair of deduplicated records would exceed the 1 MiB budget.
    expect(inserts).toHaveLength(3);
    for (const [index, query] of inserts.entries()) {
      expect(query.sql.match(/unnest/g) ?? []).toHaveLength(1);
      const [, recordIds] = query.parameters.filter(Array.isArray);
      expect(recordIds).toEqual([`recLarge${index}`]);
      const snapshot = query.parameters.find(
        (value): value is string => typeof value === 'string' && value.startsWith('{')
      );
      expect(JSON.parse(snapshot!)).toEqual({
        id: `recLarge${index}`,
        fields: { fldText: largeValue.replaceAll('\u0000', '') },
      });
    }
    const tableTrashSelects = executed.filter((query) =>
      query.sql.includes('from "teable_schema"."table_trash"')
    );
    expect(tableTrashSelects.length).toBeGreaterThanOrEqual(1);
    expect(tableTrashSelects[0]?.sql).not.toContain('::jsonb');
  });

  it('fills existing record_trash markers in BYODB schema and inserts any unmatched records', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('select "record_id" from "teable_schema"."record_trash"')) {
          return { rows: [{ record_id: 'recMarker0' }] as R[] };
        }
        if (compiledQuery.sql.includes('update "teable_schema"."record_trash"')) {
          return { rows: [{ record_id: 'recMarker0' }] as R[] };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }).withSchema('teable_schema');
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);

    await service.persistDeletedRecords(
      {
        operationId: 'oprMarkerTest',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [
          { id: 'recMarker0', fields: { fldText: 'M0' } },
          { id: 'recMissing1', fields: { fldText: 'M1' } },
        ],
      },
      undefined,
      { fillExistingMarkers: true }
    );

    const updates = executed.filter((query) =>
      query.sql.includes('update "teable_schema"."record_trash"')
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.sql.match(/jsonb_array_elements/g) ?? []).toHaveLength(1);
    expect(
      executed.some((query) => query.sql.includes('insert into "teable_schema"."table_trash"'))
    ).toBe(true);
    const fallbackInserts = executed.filter((query) =>
      query.sql.includes('insert into "teable_schema"."record_trash"')
    );
    expect(fallbackInserts).toHaveLength(1);
    expect(JSON.stringify(fallbackInserts[0]?.parameters)).toContain('recMissing1');
    expect(JSON.stringify(fallbackInserts[0]?.parameters)).not.toContain('recMarker0');
  });

  it('locks the matching table_trash row FOR UPDATE by operationId and inserts only surviving snapshot ids', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (
          compiledQuery.sql.includes('from "table_trash"') &&
          compiledQuery.parameters.includes('oprStreamDelete001') &&
          compiledQuery.parameters.includes('tblaaaaaaaaaaaaaaaa')
        ) {
          return {
            rows: [
              {
                id: 'oprStreamDelete001',
                snapshot: JSON.stringify(['recSurviving00001']),
                created_time: '2024-01-02T03:04:05.000Z',
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);

    await service.persistDeletedRecords(
      {
        operationId: 'oprStreamDelete001',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [
          { id: 'recAlreadyRestored', fields: { fldText: 'Restored' } },
          { id: 'recSurviving00001', fields: { fldText: 'StillTrashed' } },
        ],
      },
      undefined,
      { fillExistingMarkers: true, matchOperationIdOnly: true }
    );

    const tableTrashLockQuery = executed.find((query) => query.sql.includes('from "table_trash"'));
    expect(tableTrashLockQuery?.sql.toLowerCase()).toContain('for update');
    expect(tableTrashLockQuery?.parameters).toContain('oprStreamDelete001');

    const recordTrashInserts = executed.filter((query) =>
      query.sql.includes('insert into "record_trash"')
    );
    expect(recordTrashInserts).toHaveLength(1);
    expect(JSON.stringify(recordTrashInserts[0]?.parameters)).toContain('recSurviving00001');
    expect(JSON.stringify(recordTrashInserts[0]?.parameters)).not.toContain('recAlreadyRestored');
  });

  it('skips record_trash insert when the locked table_trash row no longer contains any chunk records', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('from "table_trash"')) {
          return {
            rows: [
              {
                id: 'oprStreamDelete002',
                snapshot: JSON.stringify(['recOtherChunkStillTrashed']),
                created_time: '2024-01-02T03:04:05.000Z',
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);

    await service.persistDeletedRecords(
      {
        operationId: 'oprStreamDelete002',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [
          { id: 'recAlreadyRestored1', fields: { fldText: 'A' } },
          { id: 'recAlreadyRestored2', fields: { fldText: 'B' } },
        ],
      },
      undefined,
      { fillExistingMarkers: true }
    );

    expect(executed.some((query) => query.sql.includes('insert into "record_trash"'))).toBe(false);
  });

  it('re-locks fallback-matched table_trash row FOR UPDATE and filters against the locked snapshot', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('from "table_trash"')) {
          if (compiledQuery.parameters.includes('oprDifferentOp0001')) {
            return { rows: [] };
          }
          if (compiledQuery.parameters.includes('oprActualIndex0001')) {
            return {
              rows: [
                {
                  id: 'oprActualIndex0001',
                  snapshot: JSON.stringify(['recFallbackSurvive']),
                  created_time: '2024-01-02T03:04:05.000Z',
                },
              ] as R[],
            };
          }
          return {
            rows: [
              {
                id: 'oprActualIndex0001',
                snapshot: JSON.stringify(['recFallbackSurvive', 'recFallbackGone01']),
                created_time: '2024-01-02T03:04:05.000Z',
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);

    await service.persistDeletedRecords(
      {
        operationId: 'oprDifferentOp0001',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [
          { id: 'recFallbackSurvive', fields: { fldText: 'Keep' } },
          { id: 'recFallbackGone01', fields: { fldText: 'Gone' } },
        ],
      },
      undefined,
      { fillExistingMarkers: true }
    );

    const relockQuery = executed.find(
      (query) =>
        query.sql.includes('from "table_trash"') &&
        query.sql.toLowerCase().includes('for update') &&
        query.parameters.includes('oprActualIndex0001')
    );
    expect(relockQuery).toBeDefined();

    const recordTrashInserts = executed.filter((query) =>
      query.sql.includes('insert into "record_trash"')
    );
    expect(recordTrashInserts).toHaveLength(1);
    expect(JSON.stringify(recordTrashInserts[0]?.parameters)).toContain('recFallbackSurvive');
    expect(JSON.stringify(recordTrashInserts[0]?.parameters)).not.toContain('recFallbackGone01');
  });

  it('does not fall back to another table_trash row when matchOperationIdOnly is true', async () => {
    const executed: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        executed.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters });
        if (compiledQuery.sql.includes('from "table_trash"')) {
          if (compiledQuery.parameters.includes('oprStaleDelete0001')) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                id: 'oprNewerDelete0002',
                snapshot: JSON.stringify(['recReDeleted00001']),
                created_time: '2024-01-02T03:05:00.000Z',
              },
            ] as R[],
          };
        }
        return { rows: [] };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error('not implemented');
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token !== v2DataDbTokens.db) {
          throw new Error(`Unexpected token ${String(token)}`);
        }
        return db;
      }),
    };
    const v2ContainerService = {
      getContainerForTable: vi.fn().mockResolvedValue(container),
    };
    const service = new V2RecordTrashService(v2ContainerService as never);

    await service.persistDeletedRecords(
      {
        operationId: 'oprStaleDelete0001',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [{ id: 'recReDeleted00001', fields: { fldText: 'StaleSnapshot' } }],
      },
      undefined,
      { fillExistingMarkers: true, matchOperationIdOnly: true }
    );

    const tableTrashSelects = executed.filter((query) => query.sql.includes('from "table_trash"'));
    expect(tableTrashSelects).toHaveLength(1);
    expect(tableTrashSelects[0]?.parameters).toContain('oprStaleDelete0001');
    expect(executed.some((query) => query.sql.includes('insert into "record_trash"'))).toBe(false);
  });
});

describe('V2RecordsDeletedTableTrashProjection', () => {
  it('uses display names carried by delete events without loading table metadata', async () => {
    const v2RecordTrashService = {
      persistDeletedRecords: vi.fn().mockResolvedValue(undefined),
    };
    const projection = new V2RecordsDeletedTableTrashProjection(v2RecordTrashService as never);
    const tracer = new FakeTracer();
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('usrTestUserId')._unsafeUnwrap(),
      windowId: 'winTestWindowId',
      tracer,
    };
    const event = RecordsDeleted.create({
      tableId: TableId.create('tblaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      baseId: BaseId.create('bseaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      recordIds: [RecordId.create(`rec${'a'.repeat(16)}`)._unsafeUnwrap()],
      recordSnapshots: [
        {
          id: 'recFirstRecordId01',
          fields: { fldText: 'A' },
          version: 7,
          displayName: 'Record A',
        },
      ],
      orchestration: {
        operationId: 'reqDeleteOperation01',
        totalRecordCount: 1,
        totalChunkCount: 1,
        chunkIndex: 0,
        scope: 'operation',
      },
    });

    const result = await projection.handle(context, event);

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(v2RecordTrashService.persistDeletedRecords).toHaveBeenCalledWith(
      {
        operationId: 'oprreqDeleteOperation01',
        windowId: 'winTestWindowId',
        tableId: 'tblaaaaaaaaaaaaaaaa',
        userId: 'usrTestUserId',
        records: [
          {
            id: 'recFirstRecordId01',
            fields: { fldText: 'A' },
            version: 7,
            name: 'Record A',
          },
        ],
      },
      context,
      { fillExistingMarkers: true, matchOperationIdOnly: true }
    );
    expect(tracer.spans.map((span) => span.name)).toEqual(
      expect.arrayContaining([
        'teable.V2RecordsDeletedTableTrashProjection.buildTrashPayload',
        'teable.V2RecordsDeletedTableTrashProjection.persistDeletedRecords',
      ])
    );
  });
});

describe('V2RecordsDeletedAttachmentProjection', () => {
  it('deletes attachment rows for deleted records through the v2 db container', async () => {
    const { db, dataDb, deleteQuery, service: v2ContainerService } = createV2ContainerService();
    const projection = new V2RecordsDeletedAttachmentProjection(v2ContainerService as never);
    const event = RecordsDeleted.create({
      tableId: TableId.create('tblaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      baseId: BaseId.create('bseaaaaaaaaaaaaaaaa')._unsafeUnwrap(),
      recordIds: [
        RecordId.create(`rec${'a'.repeat(16)}`)._unsafeUnwrap(),
        RecordId.create(`rec${'b'.repeat(16)}`)._unsafeUnwrap(),
      ],
      recordSnapshots: [],
      orchestration: {
        operationId: 'reqDeleteOperation02',
        totalRecordCount: 2,
        totalChunkCount: 1,
        chunkIndex: 0,
        scope: 'operation',
      },
    });

    const result = await projection.handle({} as never, event);

    expect(result._unsafeUnwrap()).toBeUndefined();
    // BYODB attachment rows live in the table's data db: the meta-fallback
    // container would resolve data and meta to the same handle and only clear meta.
    expect(v2ContainerService.getContainerForTable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(v2ContainerService.getContainer).not.toHaveBeenCalled();
    expect(dataDb.deleteFrom).toHaveBeenCalledWith('attachments_table');
    expect(db.deleteFrom).toHaveBeenCalledWith('attachments_table');
    expect(deleteQuery.where).toHaveBeenNthCalledWith(1, 'table_id', '=', 'tblaaaaaaaaaaaaaaaa');
    expect(deleteQuery.where).toHaveBeenNthCalledWith(2, 'record_id', 'in', [
      `rec${'a'.repeat(16)}`,
      `rec${'b'.repeat(16)}`,
    ]);
    expect(deleteQuery.execute).toHaveBeenCalled();
  });
});
