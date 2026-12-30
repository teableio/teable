import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { createV2PostgresPgliteDb } from '@teable/v2-adapter-db-postgres-pglite';
import { v2CoreTokens } from '@teable/v2-core';
import { sql } from 'kysely';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./v2-container.service', () => ({
  V2ContainerService: class V2ContainerService {},
}));

import { FIELD_TRASH_UNDO_READS_START } from '../trash/field-trash-record';
import {
  V2FieldDeleteCompatCompletion,
  V2FieldDeleteSnapshotSink,
  V2FieldDeleteCompatService,
} from './v2-field-delete-compat.service';

const createInsertDb = () => {
  const query = {
    values: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue(undefined),
  };
  const db = {
    insertInto: vi.fn().mockReturnValue(query),
  };

  return { db, query };
};

/* eslint-disable @typescript-eslint/naming-convention */
type ReferenceRowInput = { from_field_id: string; to_field_id: string };
/* eslint-enable @typescript-eslint/naming-convention */

const createReferenceDb = (references: ReadonlyArray<ReferenceRowInput> = []) => {
  const query = {
    select: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue(references),
  };
  const db = {
    selectFrom: vi.fn().mockReturnValue(query),
  };

  return { db, query };
};

const createV2ContainerService = (db: unknown, tableMapper: unknown) => ({
  getContainerForTable: vi.fn().mockResolvedValue({
    resolve: vi.fn((token: symbol) => {
      if (token === v2DataDbTokens.db) {
        return db;
      }

      if (token === v2CoreTokens.tableMapper) {
        return tableMapper;
      }

      throw new Error(`Unexpected token ${String(token)}`);
    }),
  }),
});

const createRegistrationContainer = (input: {
  tableMapper: unknown;
  metaDb: unknown;
  dataDb: unknown;
}) => ({
  resolve: vi.fn((token: symbol) => {
    if (token === v2CoreTokens.tableMapper) {
      return input.tableMapper;
    }
    if (token === v2MetaDbTokens.db) {
      return input.metaDb;
    }
    if (token === v2DataDbTokens.db) {
      return input.dataDb;
    }
    throw new Error(`Unexpected token ${String(token)}`);
  }),
  registerInstance: vi.fn(),
});

const createTableMapper = () => ({
  toDTO: vi.fn().mockReturnValue(
    ok({
      id: 'tblCompatTable0001',
      baseId: 'bseCompatBase00001',
      name: 'Compat Table',
      primaryFieldId: 'fldCompatA00000001',
      fields: [
        {
          id: 'fldCompatA00000001',
          name: 'Text Field',
          type: 'singleLineText',
          dbFieldName: 'text_field',
          dbFieldType: 'text',
          isComputed: false,
        },
        {
          id: 'fldCompatB00000001',
          name: 'Number Field',
          type: 'number',
          dbFieldName: 'number_field',
          dbFieldType: 'number',
          isComputed: false,
        },
      ],
      views: [
        {
          id: 'viwCompat000000001',
          name: 'Grid',
          type: 'grid',
          options: { frozenFieldId: 'fldCompatA00000001' },
          columnMeta: {
            fldCompatA00000001: { order: 2, hidden: false },
            fldCompatB00000001: { order: 1, hidden: false },
          },
        },
      ],
    })
  ),
});

const createConditionalLookupTableMapper = () => ({
  toDTO: vi.fn().mockReturnValue(
    ok({
      id: 'tblCompatTable0001',
      baseId: 'bseCompatBase00001',
      name: 'Compat Table',
      primaryFieldId: 'fldPrimary000000001',
      fields: [
        {
          id: 'fldCondLookup000001',
          name: 'Conditional Lookup',
          type: 'conditionalLookup',
          dbFieldName: 'cond_lookup',
          dbFieldType: 'json',
          isComputed: true,
          isMultipleCellValue: true,
          innerType: 'number',
          innerOptions: { formatting: { type: 'decimal', precision: 2 } },
          options: {
            isUnique: true,
            foreignTableId: 'tblForeign00000001',
            lookupFieldId: 'fldForeign00000001',
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
              },
              sort: { fieldId: 'fldScore0000000001', order: 'desc' },
              limit: 5,
            },
          },
        },
      ],
      views: [
        {
          id: 'viwCompat000000001',
          name: 'Grid',
          type: 'grid',
          options: {},
          columnMeta: {
            fldCondLookup000001: { order: 1, hidden: false },
          },
        },
      ],
    })
  ),
});

/** A domain table whose fields keep their values in the columns of `dbTableName`. */
const createDomainTable = (dbTableName: string) => {
  const fields = Object.entries({
    fldCompatA00000001: 'text_field',
    fldCompatB00000001: 'number_field',
  }).map(([id, column]) => ({
    id: () => ({ toString: () => id }),
    computed: () => ({ toBoolean: () => false }),
    dbFieldName: () => ok({ value: () => ok(column) }),
  }));
  return {
    dbTableName: () => ok({ value: () => ok(dbTableName) }),
    getField: (predicate: (field: unknown) => boolean) => ok(fields.find(predicate)),
  };
};

const createSnapshotItem = (fieldId: string, table: unknown = { kind: 'domainTable' }) => ({
  table,
  snapshot: {
    field: {
      id: fieldId,
      name: fieldId === 'fldCompatA00000001' ? 'Text Field' : 'Number Field',
      type: fieldId === 'fldCompatA00000001' ? 'singleLineText' : 'number',
      isPrimary: fieldId === 'fldCompatA00000001',
    },
    views: [
      {
        viewId: 'viwCompat000000001',
        columnMeta:
          fieldId === 'fldCompatA00000001'
            ? { order: 2, hidden: false }
            : { order: 1, hidden: false },
      },
    ],
    records: [{ recordId: 'recCompat000000001', value: `${fieldId}:value` }],
  },
});

describe('V2FieldDeleteSnapshotSink', () => {
  it('prepares an explicit completion with v2 delete snapshots and references', async () => {
    const tableMapper = createTableMapper();
    const { db, query } = createReferenceDb([
      {
        from_field_id: 'fldCompatA00000001',
        to_field_id: 'fldDependent0000001',
      },
    ]);
    const sink = new V2FieldDeleteSnapshotSink(
      db as never,
      createV2ContainerService(createInsertDb().db, tableMapper) as never
    );
    const context = {
      actorId: { toString: () => 'usrCompatWriter00001' },
    };

    const result = await sink.prepare(context as never, {
      baseId: 'bseCompatBase00001',
      tableId: 'tblCompatTable0001',
      fieldIds: ['fldCompatA00000001', 'fldCompatB00000001'],
      snapshots: [
        createSnapshotItem('fldCompatA00000001'),
        createSnapshotItem('fldCompatB00000001'),
      ] as never,
    });

    expect(result._unsafeUnwrap()).toBeInstanceOf(V2FieldDeleteCompatCompletion);
    expect(db.selectFrom).toHaveBeenCalledWith('reference');
    expect(query.where).toHaveBeenCalledWith('from_field_id', 'in', [
      'fldCompatA00000001',
      'fldCompatB00000001',
    ]);
  });

  it.each([
    ['a first delete', undefined, 3900],
    ['a redo whose first delete had a longer one', 86700, 86700],
    ['a redo whose first delete had a shorter one', 600, 3900],
  ])(
    'records the hold configured now, or for %s the one it carries',
    async (_name, carried, held) => {
      const sink = new V2FieldDeleteSnapshotSink(
        createReferenceDb().db as never,
        createV2ContainerService(createInsertDb().db, createTableMapper()) as never,
        3900
      );
      const completion = await sink.prepare(
        {
          actorId: { toString: () => 'usrCompatWriter00001' },
          undoRedo: { mode: 'redo', operationId: 'redo-operation' },
        } as never,
        {
          baseId: 'bseCompatBase00001',
          tableId: 'tblCompatTable0001',
          fieldIds: ['fldCompatA00000001'],
          ...(carried ? { trashId: 'opCompatDelete000001', undoHoldSeconds: carried } : {}),
          snapshots: [createSnapshotItem('fldCompatA00000001')] as never,
        }
      );
      expect(completion._unsafeUnwrap()?.undoHoldSeconds).toBe(held);
    }
  );

  it.each([
    [undefined, 86700, false],
    ['false', 86700, false],
    ['true', 86700, true],
    // The undo history never expires: nothing would tell when the values can go.
    ['true', 0, false],
  ])('copies values only once writes are enabled (%s, held %s s)', (flag, held, copies) => {
    const sink = new V2FieldDeleteSnapshotSink({} as never, {} as never, held);
    vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', flag);
    try {
      expect(sink.storesRecordValues).toBe(copies);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('V2FieldDeleteCompatService', () => {
  it('registers the delete snapshot sink with the meta DB for reference reads', () => {
    const tableMapper = createTableMapper();
    const metaDb = createReferenceDb().db;
    const dataDb = createReferenceDb().db;
    const container = createRegistrationContainer({ tableMapper, metaDb, dataDb });
    const service = new V2FieldDeleteCompatService(
      {} as never,
      { undoExpirationTime: 86400 } as never
    );

    service.registerProjections(container as never);

    expect(container.resolve).toHaveBeenCalledWith(v2MetaDbTokens.db);
    expect(container.resolve).not.toHaveBeenCalledWith(v2DataDbTokens.db);
    expect(container.registerInstance).toHaveBeenCalledWith(
      v2CoreTokens.fieldDeleteSnapshotSink,
      expect.any(V2FieldDeleteSnapshotSink)
    );
  });
});

describe('V2FieldDeleteCompatCompletion', () => {
  it('keeps compat writes deferred until completion runs', () => {
    const { db, query } = createInsertDb();
    const tableMapper = createTableMapper();
    const v2ContainerService = createV2ContainerService(db, tableMapper);
    const completion = new V2FieldDeleteCompatCompletion(v2ContainerService as never, {
      tableId: 'tblCompatTable0001',
      userId: 'usrCompatWriter00001',
      operationId: 'opCompatDelete000001',
      snapshots: [createSnapshotItem('fldCompatA00000001')],
      referencesByFieldId: new Map([['fldCompatA00000001', ['fldDependent0000001']]]),
    });

    expect(completion).toBeDefined();
    expect(v2ContainerService.getContainerForTable).not.toHaveBeenCalled();
    expect(db.insertInto).not.toHaveBeenCalled();
    expect(query.values).not.toHaveBeenCalled();
  });

  it('writes v2 deletion snapshots to table_trash when completion runs', async () => {
    const { db, query } = createInsertDb();
    const tableMapper = createTableMapper();
    const completion = new V2FieldDeleteCompatCompletion(
      createV2ContainerService(db, tableMapper) as never,
      {
        tableId: 'tblCompatTable0001',
        userId: 'usrCompatWriter00001',
        operationId: 'opCompatDelete000001',
        snapshots: [createSnapshotItem('fldCompatA00000001')],
        referencesByFieldId: new Map([['fldCompatA00000001', ['fldDependent0000001']]]),
      }
    );

    const executionContext = {} as never;

    const result = await completion.complete(executionContext);

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(db.insertInto).toHaveBeenCalledWith('table_trash');
    expect(query.values).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'opCompatDelete000001',
        table_id: 'tblCompatTable0001',
        created_by: 'usrCompatWriter00001',
        resource_type: 'field',
      })
    );
    const insertPayload = query.values.mock.calls[0]?.[0] as { snapshot: string };
    expect(JSON.parse(insertPayload.snapshot)).toEqual({
      fields: [
        expect.objectContaining({
          id: 'fldCompatA00000001',
          name: 'Text Field',
          type: 'singleLineText',
          references: ['fldCompatA00000001', 'fldDependent0000001'],
          columnMeta: {
            viwCompat000000001: { order: 2, hidden: false },
          },
        }),
      ],
      records: [
        {
          id: 'recCompat000000001',
          fields: {
            fldCompatA00000001: 'fldCompatA00000001:value',
          },
        },
      ],
    });
    expect(query.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps the committed values and timestamp when the same replay tries to write empty values', async () => {
    const db = await createV2PostgresPgliteDb({ pg: { connectionString: 'memory://' } });
    try {
      await sql`
        create table table_trash (
          id text primary key,
          table_id text not null,
          created_by text not null,
          created_time timestamptz not null default now(),
          resource_type text not null,
          snapshot text not null
        )
      `.execute(db);
      const tableId = 'tblCompatTable0001';
      const trashId = 'opCompatDelete000001';
      const fieldId = 'fldCompatA00000001';
      const container = createV2ContainerService(db, createTableMapper());
      const sink = new V2FieldDeleteSnapshotSink(
        createReferenceDb().db as never,
        container as never
      );
      const context = { undoRedo: { mode: 'redo', operationId: 'same-replay' } };
      // The committed replay dropped the column: no table here has it.
      const snapshotItem = createSnapshotItem(fieldId, createDomainTable('bseGone.tbl_gone'));
      const complete = (table: string, replayOperationId: string, includeRecords: boolean) =>
        db.transaction().execute((trx) =>
          new V2FieldDeleteCompatCompletion(container as never, {
            tableId: table,
            userId: 'usrCompatWriter00001',
            operationId: trashId,
            replayOperationId,
            snapshots: includeRecords
              ? [snapshotItem]
              : [{ ...snapshotItem, snapshot: { ...snapshotItem.snapshot, records: [] } }],
            referencesByFieldId: new Map(),
          }).complete({
            transactions: { data: { kind: 'unitOfWorkTransaction', scope: 'data', db: trx } },
          } as never)
        );
      const snapshotQuery = sql<{ snapshot: string; created_time: Date }>`
        select snapshot, created_time from table_trash where id = ${trashId}
      `;

      (await complete(tableId, 'previous-replay', false))._unsafeUnwrap();
      expect(
        (await sink.hasCompletedReplay(context as never, tableId, trashId))._unsafeUnwrap()
      ).toBe(false);
      (await complete(tableId, 'same-replay', true))._unsafeUnwrap();
      const [committed] = (await snapshotQuery.execute(db)).rows;
      expect(committed).toBeDefined();
      expect(JSON.parse(committed!.snapshot)).toMatchObject({
        replayOperationId: 'same-replay',
        records: [{ id: 'recCompat000000001', fields: { [fieldId]: `${fieldId}:value` } }],
      });

      expect(
        (await sink.hasCompletedReplay(context as never, tableId, trashId))._unsafeUnwrap()
      ).toBe(true);
      (await complete(tableId, 'same-replay', false))._unsafeUnwrap();
      expect(
        (await complete('tblUnrelated000001', 'same-replay', false))._unsafeUnwrapErr().message
      ).toBe('Field trash replay id is already in use');
      expect((await snapshotQuery.execute(db)).rows).toEqual([committed]);
    } finally {
      await db.destroy();
    }
  }, 30_000);

  describe('values in the trash table', () => {
    const tableId = 'tblCompatTable0001';
    const trashId = 'opCompatDelete000001';
    const textId = 'fldCompatA00000001';
    const numberId = 'fldCompatB00000001';
    const first = 'recCompat000000001';
    const second = 'recCompat000000002';

    const createHarness = async (options: { trashRecordTable: boolean }) => {
      const db = await createV2PostgresPgliteDb({ pg: { connectionString: 'memory://' } });
      await sql`
        create table table_trash (
          id text primary key,
          table_id text not null,
          created_by text not null,
          created_time timestamptz not null default now(),
          resource_type text not null,
          snapshot text not null
        )
      `.execute(db);
      if (options.trashRecordTable) {
        await sql`
          create table field_trash_record (
            trash_id text not null references table_trash(id) on delete cascade on update cascade,
            record_id text not null,
            table_id text not null,
            fields jsonb not null,
            created_time timestamp(3) not null default current_timestamp,
            primary key (trash_id, record_id)
          )
        `.execute(db);
      }
      await sql`create schema "bseCompatBase00001"`.execute(db);
      await sql`
        create table "bseCompatBase00001"."tbl_compat" (
          __id text primary key,
          text_field text,
          number_field double precision
        )
      `.execute(db);
      await sql`
        insert into "bseCompatBase00001"."tbl_compat" values (${first}, 'a', 1), (${second}, null, 2)
      `.execute(db);

      const table = createDomainTable('bseCompatBase00001.tbl_compat');
      const container = createV2ContainerService(db, createTableMapper());
      return {
        db,
        container,
        // What the delete handler passes on either side of the write flag.
        complete: async (
          copyRecordValues: boolean,
          replayOperationId?: string,
          fieldIds = [textId, numberId],
          undoReadsTrash = copyRecordValues,
          options: {
            undoHoldSeconds?: number;
            earlierUndoHoldSeconds?: number;
            inlineValue?: (fieldId: string) => string | undefined;
          } = {}
        ) => {
          const snapshots = fieldIds.map((fieldId) => {
            const { records, ...withoutRecords } = createSnapshotItem(fieldId).snapshot;
            const { inlineValue } = options;
            // No value: the record has an empty cell, which a snapshot leaves out.
            const inline = inlineValue
              ? records.flatMap((record) => {
                  const value = inlineValue(fieldId);
                  return value === undefined ? [] : [{ ...record, value }];
                })
              : records;
            return {
              table,
              snapshot: copyRecordValues ? withoutRecords : { ...withoutRecords, records: inline },
            };
          });
          const result = await db.transaction().execute((trx) =>
            new V2FieldDeleteCompatCompletion(
              container as never,
              {
                tableId,
                userId: 'usrCompatWriter00001',
                operationId: trashId,
                ...(replayOperationId ? { replayOperationId } : {}),
                copyRecordValues,
                undoReadsTrash,
                ...(options.undoHoldSeconds ? { undoHoldSeconds: options.undoHoldSeconds } : {}),
                snapshots,
                referencesByFieldId: new Map(),
              } as never
            ).complete(
              {
                transactions: { data: { kind: 'unitOfWorkTransaction', scope: 'data', db: trx } },
              } as never,
              options.earlierUndoHoldSeconds
            )
          );
          result._unsafeUnwrap();
        },
        snapshot: async () => {
          const { rows } = await sql<{ snapshot: string }>`
            select snapshot from table_trash where id = ${trashId}
          `.execute(db);
          return JSON.parse(rows[0]!.snapshot) as {
            records?: unknown;
            recordValues?: string;
            undoReadsValues?: boolean;
            undoHoldSeconds?: number;
          };
        },
        /** Seconds since the entry was written, after moving it back by some. */
        age: async (olderBySeconds = 0) => {
          const { rows } = await sql<{ age: number }>`
            update table_trash
            set created_time = created_time - ${olderBySeconds}::int * interval '1 second'
            where id = ${trashId}
            returning extract(epoch from now() - created_time)::float8 as age
          `.execute(db);
          return rows[0]!.age;
        },
        copied: async () =>
          (
            await sql<{ recordId: string; fields: Record<string, unknown> }>`
              select record_id as "recordId", fields from field_trash_record
              where trash_id = ${trashId} order by record_id
            `.execute(db)
          ).rows,
      };
    };

    const inlineRecords = [
      { id: first, fields: { [textId]: `${textId}:value`, [numberId]: `${numberId}:value` } },
    ];

    it('copies the values of fields whose snapshot left them out, and replaces them on redo', async () => {
      const { db, complete, snapshot, copied } = await createHarness({ trashRecordTable: true });
      try {
        await complete(true);
        const stored = await snapshot();
        expect(stored.recordValues).toBe('field_trash_record');
        expect(stored.records).toBeUndefined();
        expect(await copied()).toEqual([
          { recordId: first, fields: { [textId]: 'a', [numberId]: 1 } },
          { recordId: second, fields: { [numberId]: 2 } },
        ]);

        // A redo deletes the fields an undo brought back and replaces the original row.
        await sql`
          update "bseCompatBase00001"."tbl_compat"
          set text_field = null, number_field = null where __id = ${first}
        `.execute(db);
        await complete(true, 'redo-operation');
        expect(await copied()).toEqual([{ recordId: second, fields: { [numberId]: 2 } }]);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it('keeps the values inline, where the table may not exist, while writes are disabled', async () => {
      const { db, complete, snapshot } = await createHarness({ trashRecordTable: false });
      try {
        for (const replayOperationId of [undefined, 'redo-operation']) {
          await complete(false, replayOperationId);
          const stored = await snapshot();
          expect(stored.recordValues).toBeUndefined();
          expect(stored.records).toEqual(inlineRecords);
        }
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it('replaces copied values with inline ones when a redo runs after writes were disabled', async () => {
      const { db, complete, snapshot, copied } = await createHarness({ trashRecordTable: true });
      try {
        await complete(true);
        await complete(false, 'redo-operation');
        const stored = await snapshot();
        expect(stored.recordValues).toBeUndefined();
        expect(stored.records).toEqual(inlineRecords);
        expect(await copied()).toEqual([]);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it('replaces inline values with copied ones when a redo runs after writes were enabled', async () => {
      const { db, complete, snapshot, copied } = await createHarness({ trashRecordTable: true });
      try {
        await complete(false);
        await complete(true, 'redo-operation');
        const stored = await snapshot();
        expect(stored.recordValues).toBe('field_trash_record');
        expect(stored.records).toBeUndefined();
        expect(await copied()).toHaveLength(2);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it('notes that the undo reads the entry, whichever way a redo writes the values', async () => {
      const { db, complete, snapshot } = await createHarness({ trashRecordTable: true });
      try {
        await complete(true);
        expect((await snapshot()).undoReadsValues).toBe(true);
        await complete(false, 'redo-operation', [textId], true);
        expect(await snapshot()).toMatchObject({ undoReadsValues: true, records: [{ id: first }] });
        await complete(true, 'next-redo-operation', [numberId], false);
        expect((await snapshot()).undoReadsValues).toBe(true);
      } finally {
        await db.destroy();
      }

      const inline = await createHarness({ trashRecordTable: true });
      try {
        await inline.complete(false);
        expect(await inline.snapshot()).not.toHaveProperty('undoReadsValues');
        await inline.complete(true, 'redo-operation', [textId], false);
        expect(await inline.snapshot()).not.toHaveProperty('undoReadsValues');
      } finally {
        await inline.db.destroy();
      }
    }, 30_000);

    it('dates an entry that a redo takes over from the redo, not from each of its deletes', async () => {
      const { db, complete, age } = await createHarness({ trashRecordTable: true });
      try {
        await complete(true);
        expect(await age(3600)).toBeGreaterThanOrEqual(3600);
        await complete(true, 'redo-operation', [textId]);
        expect(await age(600)).toBeLessThan(1200);
        await complete(true, 'redo-operation', [numberId]);
        expect(await age()).toBeGreaterThanOrEqual(600);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it.each([
      ['enabled', false, true],
      ['disabled', true, false],
    ])(
      'keeps both fields of one redo when writes are %s between them',
      async (_name, firstCopies, secondCopies) => {
        const { db, complete, snapshot, copied } = await createHarness({ trashRecordTable: true });
        try {
          await complete(firstCopies, 'redo-operation', [textId]);
          await complete(secondCopies, 'redo-operation', [numberId]);
          const [copiedId, inlineId] = firstCopies ? [textId, numberId] : [numberId, textId];
          const stored = await snapshot();
          expect(stored.recordValues).toBe('field_trash_record');
          expect(stored.records).toEqual([
            { id: first, fields: { [inlineId]: `${inlineId}:value` } },
          ]);
          expect((await copied()).flatMap((row) => Object.keys(row.fields))).toContain(copiedId);
        } finally {
          await db.destroy();
        }
      },
      30_000
    );

    it('records the hold of the undo with the entry, and a redo keeps the longer one', async () => {
      const { db, complete, snapshot } = await createHarness({ trashRecordTable: true });
      try {
        await complete(false);
        expect(await snapshot()).not.toHaveProperty('undoHoldSeconds');
        await complete(true, 'redo-operation', undefined, true, { undoHoldSeconds: 86700 });
        expect((await snapshot()).undoHoldSeconds).toBe(86700);
        await complete(true, 'next-redo', undefined, true, { undoHoldSeconds: 3900 });
        expect((await snapshot()).undoHoldSeconds).toBe(86700);
        await complete(true, 'next-redo', [textId], true, { undoHoldSeconds: 3900 });
        expect((await snapshot()).undoHoldSeconds).toBe(86700);
        await complete(false, 'last-redo', undefined, false, { undoHoldSeconds: 90000 });
        expect((await snapshot()).undoHoldSeconds).toBe(90000);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it('keeps an entry without an undo of its own for as long as an earlier undo reads it', async () => {
      const { db, complete, snapshot } = await createHarness({ trashRecordTable: true });
      const read = async () => {
        const { undoReadsValues, undoHoldSeconds } = await snapshot();
        return [undoReadsValues, undoHoldSeconds];
      };
      const earlier = { earlierUndoHoldSeconds: 86700 };
      try {
        // Copied or inline, and the longer of the two holds.
        await complete(true, undefined, [textId], false, earlier);
        expect(await read()).toEqual([true, 86700]);
        await sql`delete from table_trash`.execute(db);
        await complete(false, undefined, [textId], false, { ...earlier, undoHoldSeconds: 90000 });
        expect(await read()).toEqual([true, 90000]);
        const { rows } = await sql<{ start: string }>`
          select left(snapshot, 19) as start from table_trash
        `.execute(db);
        // It is looked for there, and nowhere behind the values.
        expect(rows).toEqual([{ start: FIELD_TRASH_UNDO_READS_START }]);

        // A redo of several fields writes them one by one, and one of them is enough.
        await complete(false, 'redo-operation', [textId], false);
        expect(await read()).toEqual([undefined, 90000]);
        await complete(false, 'redo-operation', [numberId], false, earlier);
        expect(await read()).toEqual([true, 90000]);
        await complete(false, 'redo-operation', [textId], false);
        expect(await read()).toEqual([true, 90000]);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    // The same replay deletes a field again that was brought back since its first write.
    it('replaces the values of a field the same replay deletes again, and keeps the others', async () => {
      const { db, complete, snapshot, copied } = await createHarness({ trashRecordTable: true });
      try {
        await complete(true, 'redo-operation');
        await sql`alter table "bseCompatBase00001"."tbl_compat" drop column number_field`.execute(
          db
        );
        await sql`
          update "bseCompatBase00001"."tbl_compat"
          set text_field = case __id when ${first} then null else 'new' end
        `.execute(db);
        await complete(true, 'redo-operation', [textId]);
        expect(await copied()).toEqual([
          { recordId: first, fields: { [numberId]: 1 } },
          { recordId: second, fields: { [textId]: 'new', [numberId]: 2 } },
        ]);

        await complete(false, 'inline-redo', [textId, numberId], false, {
          inlineValue: (fieldId) => `${fieldId}:old`,
        });
        await complete(false, 'inline-redo', [textId], false, { inlineValue: () => undefined });
        expect((await snapshot()).records).toEqual([
          { id: first, fields: { [numberId]: `${numberId}:old` } },
        ]);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    it('takes a replay as not done again once one of its fields has its column back', async () => {
      const { db, container, complete } = await createHarness({ trashRecordTable: true });
      try {
        await complete(true, 'redo-operation');
        const context = { undoRedo: { mode: 'redo', operationId: 'redo-operation' } };
        const done = (live: ReadonlyArray<{ column: string; dbTableName: string }>) =>
          new V2FieldDeleteSnapshotSink(
            createReferenceDb(live as never).db as never,
            container as never
          )
            .hasCompletedReplay(context as never, tableId, trashId)
            .then((result) => result._unsafeUnwrap());
        const live = { column: 'text_field', dbTableName: 'bseCompatBase00001.tbl_compat' };

        expect(await done([])).toBe(true);
        expect(await done([live])).toBe(false);
        await sql`alter table "bseCompatBase00001"."tbl_compat" drop column text_field`.execute(db);
        expect(await done([live])).toBe(true);
      } finally {
        await db.destroy();
      }
    }, 30_000);
  });

  it('reuses the table DTO while building legacy payloads for bulk field deletes', async () => {
    const { db, query } = createInsertDb();
    const tableMapper = createTableMapper();
    const table = { kind: 'domainTable' };
    const completion = new V2FieldDeleteCompatCompletion(
      createV2ContainerService(db, tableMapper) as never,
      {
        tableId: 'tblCompatTable0001',
        userId: 'usrCompatWriter00001',
        operationId: 'opCompatDelete000002',
        snapshots: [
          createSnapshotItem('fldCompatA00000001', table),
          createSnapshotItem('fldCompatB00000001', table),
        ],
        referencesByFieldId: new Map<string, ReadonlyArray<string>>(),
      }
    );

    const result = await completion.complete({} as never);

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(tableMapper.toDTO).toHaveBeenCalledTimes(1);

    const insertPayload = query.values.mock.calls[0]?.[0] as { snapshot: string };
    const snapshot = JSON.parse(insertPayload.snapshot);
    expect(snapshot.fields).toHaveLength(2);
    expect(snapshot.records).toEqual([
      {
        id: 'recCompat000000001',
        fields: {
          fldCompatA00000001: 'fldCompatA00000001:value',
          fldCompatB00000001: 'fldCompatB00000001:value',
        },
      },
    ]);
  });

  it('writes conditional lookup snapshots in the legacy field shape', async () => {
    const { db, query } = createInsertDb();
    const tableMapper = createConditionalLookupTableMapper();
    const completion = new V2FieldDeleteCompatCompletion(
      createV2ContainerService(db, tableMapper) as never,
      {
        tableId: 'tblCompatTable0001',
        userId: 'usrCompatWriter00001',
        operationId: 'opCompatDelete000002',
        snapshots: [
          {
            table: { kind: 'domainTable' },
            snapshot: {
              field: {
                id: 'fldCondLookup000001',
                name: 'Conditional Lookup',
                type: 'conditionalLookup',
              },
              views: [
                {
                  viewId: 'viwCompat000000001',
                  columnMeta: { order: 1, hidden: false },
                },
              ],
            },
          },
        ] as never,
        referencesByFieldId: new Map<string, ReadonlyArray<string>>(),
      }
    );

    const executionContext = {} as never;

    const result = await completion.complete(executionContext);

    expect(result._unsafeUnwrap()).toBeUndefined();
    const insertPayload = query.values.mock.calls[0]?.[0] as { snapshot: string };
    const snapshot = JSON.parse(insertPayload.snapshot);
    expect(snapshot.fields[0]).toMatchObject({
      id: 'fldCondLookup000001',
      type: 'number',
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        isUnique: true,
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldForeign00000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
        sort: { fieldId: 'fldScore0000000001', order: 'desc' },
        limit: 5,
      },
      options: { formatting: { type: 'decimal', precision: 2 } },
    });
  });

  it('preserves isLookup on lookup snapshots and config on rollup and conditionalRollup snapshots', async () => {
    const { db, query } = createInsertDb();
    const tableMapper = {
      toDTO: vi.fn().mockReturnValue(
        ok({
          id: 'tblCompatTable0001',
          baseId: 'bseCompatBase00001',
          name: 'Compat Table',
          primaryFieldId: 'fldPrimary000000001',
          fields: [
            {
              id: 'fldLookup0000000001',
              name: 'Foreign Title',
              type: 'singleLineText',
              dbFieldName: 'foreign_title',
              dbFieldType: 'json',
              isComputed: true,
              isLookup: true,
              isMultipleCellValue: true,
              lookupOptions: {
                linkFieldId: 'fldLink000000000001',
                foreignTableId: 'tblForeign00000001',
                lookupFieldId: 'fldForeignTitle0001',
              },
              options: {},
            },
            {
              id: 'fldRollup0000000001',
              name: 'Amount Sum',
              type: 'rollup',
              dbFieldName: 'amount_sum',
              dbFieldType: 'real',
              isComputed: true,
              cellValueType: 'number',
              isMultipleCellValue: false,
              options: {
                expression: 'sum({values})',
                formatting: { type: 'decimal', precision: 2 },
              },
              config: {
                linkFieldId: 'fldLink000000000001',
                foreignTableId: 'tblForeign00000001',
                lookupFieldId: 'fldForeignAmt000001',
              },
            },
            {
              id: 'fldCondRollup000001',
              name: 'Active Sum',
              type: 'conditionalRollup',
              dbFieldName: 'active_sum',
              dbFieldType: 'real',
              isComputed: true,
              cellValueType: 'number',
              isMultipleCellValue: false,
              options: {
                expression: 'sum({values})',
              },
              config: {
                baseId: 'bseForeign00000001',
                foreignTableId: 'tblForeign00000001',
                lookupFieldId: 'fldForeignAmt000001',
                condition: {
                  filter: {
                    conjunction: 'and',
                    filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
                  },
                  sort: { fieldId: 'fldForeignAmt000001', order: 'desc' },
                  limit: 10,
                },
              },
            },
          ],
          views: [
            {
              id: 'viwCompat000000001',
              name: 'Grid',
              type: 'grid',
              options: {},
              columnMeta: {
                fldLookup0000000001: { order: 1, hidden: false },
                fldRollup0000000001: { order: 2, hidden: false },
                fldCondRollup000001: { order: 3, hidden: false },
              },
            },
          ],
        })
      ),
    };

    const completion = new V2FieldDeleteCompatCompletion(
      createV2ContainerService(db, tableMapper) as never,
      {
        tableId: 'tblCompatTable0001',
        userId: 'usrCompatWriter00001',
        operationId: 'opCompatDelete000003',
        snapshots: [
          {
            table: { kind: 'domainTable' },
            snapshot: {
              field: { id: 'fldLookup0000000001', name: 'Foreign Title', type: 'singleLineText' },
              views: [{ viewId: 'viwCompat000000001', columnMeta: { order: 1, hidden: false } }],
            },
          },
          {
            table: { kind: 'domainTable' },
            snapshot: {
              field: { id: 'fldRollup0000000001', name: 'Amount Sum', type: 'rollup' },
              views: [{ viewId: 'viwCompat000000001', columnMeta: { order: 2, hidden: false } }],
            },
          },
          {
            table: { kind: 'domainTable' },
            snapshot: {
              field: { id: 'fldCondRollup000001', name: 'Active Sum', type: 'conditionalRollup' },
              views: [{ viewId: 'viwCompat000000001', columnMeta: { order: 3, hidden: false } }],
            },
          },
        ] as never,
        referencesByFieldId: new Map<string, ReadonlyArray<string>>(),
      }
    );

    const result = await completion.complete({} as never);
    expect(result._unsafeUnwrap()).toBeUndefined();

    const insertPayload = query.values.mock.calls[0]?.[0] as { snapshot: string };
    const snapshot = JSON.parse(insertPayload.snapshot) as { fields: Record<string, unknown>[] };
    expect(snapshot.fields).toHaveLength(3);

    expect(snapshot.fields[0]).toMatchObject({
      id: 'fldLookup0000000001',
      type: 'singleLineText',
      isLookup: true,
      lookupOptions: {
        linkFieldId: 'fldLink000000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldForeignTitle0001',
      },
    });

    expect(snapshot.fields[1]).toMatchObject({
      id: 'fldRollup0000000001',
      type: 'rollup',
      config: {
        linkFieldId: 'fldLink000000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldForeignAmt000001',
      },
      lookupOptions: {
        linkFieldId: 'fldLink000000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldForeignAmt000001',
      },
    });

    expect(snapshot.fields[2]).toMatchObject({
      id: 'fldCondRollup000001',
      type: 'conditionalRollup',
      config: {
        baseId: 'bseForeign00000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldForeignAmt000001',
      },
      options: {
        expression: 'sum({values})',
        baseId: 'bseForeign00000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldForeignAmt000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
        sort: { fieldId: 'fldForeignAmt000001', order: 'desc' },
        limit: 10,
      },
    });
  });
});
