/* eslint-disable @typescript-eslint/naming-convention */
import { v2PostgresDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { createV2NodeTestContainer } from '@teable/v2-container-node-test';
import {
  ActorId,
  CreateFieldCommand,
  CreateRecordCommand,
  CreateRecordsCommand,
  CreateTableCommand,
  DeleteRecordsCommand,
  DeleteTableCommand,
  DuplicateTableCommand,
  FieldId,
  TableId,
  TableRecord,
  TableRecordCellValue,
  type CreateFieldResult,
  type CreateRecordResult,
  type CreateRecordsResult,
  type CreateTableResult,
  type DeleteRecordsResult,
  type DeleteTableResult,
  type DomainError,
  type DuplicateTableResult,
  type ICommandBus,
  type IDurableSubscriptionCatalog,
  type ITableRecordRepository,
  type ITransactionalProjectionMessageJournal,
  type IUnitOfWork,
  v2CoreTokens,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { ok, type Result } from 'neverthrow';
import { beforeEach, describe, expect, it } from 'vitest';

import { PostgresBaseDataBulkCopier } from '../../duplicate/PostgresBaseDataBulkCopier';
import type { DynamicDB } from '../../record/query-builder';
import { allocateAutoNumbers, normalizeAutoNumberCounterKey } from '../../shared/autoNumberCounter';
import { toQualifiedIdentifierLiteral } from '../../shared/sqlIdentifiers';
import { getV2NodeTestContainer, setV2NodeTestContainer } from '../testkit/v2NodeTestContainer';

type DynamicDb = V1TeableDatabase & Record<string, Record<string, unknown>>;

const createContext = () => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
});

const advanceUnderlyingSequence = async (
  db: Kysely<DynamicDb>,
  dbTableName: string,
  targetValue: number
): Promise<void> => {
  const qualified = toQualifiedIdentifierLiteral(dbTableName);
  const seqResult = await sql<{ seq_name: string | null }>`
    SELECT pg_get_serial_sequence(${qualified}, '__auto_number') AS seq_name
  `.execute(db);
  const seqName = seqResult.rows[0]?.seq_name;
  expect(seqName).toBeTruthy();
  await sql`SELECT setval(${seqName!}, ${targetValue}::bigint, true)`.execute(db);
};

const resolvedDatabaseUrl =
  process.env.TEABLE_V2_TEST_DATABASE_URL ??
  process.env.PRISMA_DATABASE_URL ??
  process.env.DATABASE_URL ??
  '';
const hasRealPostgres =
  resolvedDatabaseUrl !== 'memory://' && !resolvedDatabaseUrl.startsWith('pglite://');

const waitForBlockedByPid = async (
  db: Kysely<DynamicDb>,
  blockerPid: number,
  timeoutMs = 10_000
): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await sql<{ pid: number }>`
      SELECT pid
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
      LIMIT 1
    `.execute(db);
    const blockedPid = result.rows[0]?.pid;
    if (blockedPid !== undefined) {
      return Number(blockedPid);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for a backend blocked by pid ${blockerPid}`);
};

describe('AutoNumber durable counter allocation (db, T8850)', () => {
  beforeEach(async () => {
    setV2NodeTestContainer(await createV2NodeTestContainer());
  });

  it('allocates contiguous auto numbers across single and batch creates even when PG sequence jumps by 32', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const autoNumberFieldId = FieldId.generate()._unsafeUnwrap().toString();
    const formulaFieldId = FieldId.generate()._unsafeUnwrap().toString();

    const { table } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Numbered Items',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'autoNumber', id: autoNumberFieldId, name: 'AutoNumber' },
            {
              type: 'formula',
              id: formulaFieldId,
              name: 'ItemCode',
              options: {
                expression: `CONCATENATE("ID", {${autoNumberFieldId}} + 1000)`,
              },
            },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tableId = table.id().toString();
    const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
    const autoNumberField = table.getFields().find((f) => f.id().toString() === autoNumberFieldId)!;
    const formulaField = table.getFields().find((f) => f.id().toString() === formulaFieldId)!;
    const autoCol = autoNumberField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
    const formulaCol = formulaField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();

    const createOne = async (label: string) =>
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: label },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

    await createOne('Item 1');
    await createOne('Item 2');

    // Simulate Aurora PostgreSQL buffer eviction losing SEQ_LOG_VALS=32 pre-logged values.
    await advanceUnderlyingSequence(db, dbTableName, 34);
    await createOne('Item 3');

    // Simulate a second sequence page eviction before single and batch inserts.
    await advanceUnderlyingSequence(db, dbTableName, 66);
    await createOne('Item 4');

    (
      await commandBus.execute<CreateRecordsCommand, CreateRecordsResult>(
        createContext(),
        CreateRecordsCommand.create({
          tableId,
          records: [
            { fields: { [titleField.id().toString()]: 'Item 5' } },
            { fields: { [titleField.id().toString()]: 'Item 6' } },
            { fields: { [titleField.id().toString()]: 'Item 7' } },
          ],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const qualified = toQualifiedIdentifierLiteral(dbTableName);
    const rows = await sql<{
      auto_number: number;
      auto_field: number;
      item_code: string;
    }>`
      SELECT
        "__auto_number" AS auto_number,
        ${sql.id(autoCol)} AS auto_field,
        ${sql.id(formulaCol)} AS item_code
      FROM ${sql.raw(qualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);

    expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.rows.map((r) => Number(r.auto_field))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.rows.map((r) => r.item_code)).toEqual([
      'ID1001',
      'ID1002',
      'ID1003',
      'ID1004',
      'ID1005',
      'ID1006',
      'ID1007',
    ]);
  });

  it('seeds uninitialized legacy tables from MAX(__auto_number) rather than an already-jumped sequence', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const autoNumberFieldId = FieldId.generate()._unsafeUnwrap().toString();
    const { table } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Legacy Table',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'autoNumber', id: autoNumberFieldId, name: 'AutoNumber' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tableId = table.id().toString();
    const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
    const titleCol = titleField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
    const qualified = toQualifiedIdentifierLiteral(dbTableName);

    // Seed a legacy row at 3598 with the sequence already 32 ahead (3630) and no counter row.
    await sql`
      INSERT INTO ${sql.raw(qualified)} ("__id", "__auto_number", "__created_by", "__version", ${sql.id(titleCol)})
      VALUES ('recLegacy00000001', 3598, 'system', 1, 'Existing')
    `.execute(db);
    await advanceUnderlyingSequence(db, dbTableName, 3630);
    await sql`
      DELETE FROM "__auto_number_counter"
      WHERE "table_name" = ${normalizeAutoNumberCounterKey(dbTableName)}
    `.execute(db);

    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId,
          fields: { [titleField.id().toString()]: 'Next 1' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();
    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId,
          fields: { [titleField.id().toString()]: 'Next 2' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const rows = await sql<{ auto_number: number }>`
      SELECT "__auto_number" AS auto_number
      FROM ${sql.raw(qualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);

    expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([3598, 3599, 3600]);
  });

  it('does not reuse deleted tail numbers and keeps counter monotonic across explicit restores', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const recordRepository = container.resolve<ITableRecordRepository>(
      v2CoreTokens.tableRecordRepository
    );
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const { table } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Delete Restore Table',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'autoNumber', name: 'AutoNumber' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tableId = table.id().toString();
    const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
    const qualified = toQualifiedIdentifierLiteral(dbTableName);

    const created = (
      await commandBus.execute<CreateRecordsCommand, CreateRecordsResult>(
        createContext(),
        CreateRecordsCommand.create({
          tableId,
          records: [
            { fields: { [titleField.id().toString()]: 'Row 1' } },
            { fields: { [titleField.id().toString()]: 'Row 2' } },
            { fields: { [titleField.id().toString()]: 'Row 3' } },
          ],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tailRecordId = created.records[2]!.id().toString();
    (
      await commandBus.execute<DeleteRecordsCommand, DeleteRecordsResult>(
        createContext(),
        DeleteRecordsCommand.create({
          tableId,
          recordIds: [tailRecordId],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    // New record after deleting #3 must receive #4 (never reusing #3).
    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId,
          fields: { [titleField.id().toString()]: 'Row 4' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    // Restore deleted #3 with its original autoNumber: must succeed without PK collision.
    const restoredRecord = TableRecord.create({
      id: created.records[2]!.id(),
      tableId: table.id(),
      fieldValues: [
        {
          fieldId: titleField.id(),
          value: TableRecordCellValue.create('Row 3 Restored')._unsafeUnwrap(),
        },
      ],
    })._unsafeUnwrap();
    (
      await recordRepository.insert(createContext(), table, restoredRecord, {
        restoreRecordsById: new Map([[tailRecordId, { autoNumber: 3 }]]),
      })
    )._unsafeUnwrap();

    // Next create continues from watermark #4 -> #5.
    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId,
          fields: { [titleField.id().toString()]: 'Row 5' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    // Restoring an explicit higher number (#12) advances the counter so the next create gets #13.
    const highRestored = table
      .createRecord(new Map([[titleField.id().toString(), 'Row 12 Restored']]))
      ._unsafeUnwrap().record;
    (
      await recordRepository.insert(createContext(), table, highRestored, {
        restoreRecordsById: new Map([[highRestored.id().toString(), { autoNumber: 12 }]]),
      })
    )._unsafeUnwrap();

    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId,
          fields: { [titleField.id().toString()]: 'Row 13' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const rows = await sql<{ auto_number: number }>`
      SELECT "__auto_number" AS auto_number
      FROM ${sql.raw(qualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);

    expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3, 4, 5, 12, 13]);
  });

  it('keeps numbers contiguous for tables without AutoNumber field when AutoNumber is added later', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const { table } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Plain Then AutoNumber',
          fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tableId = table.id().toString();
    const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;

    const createOne = async (label: string) =>
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: label },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

    await createOne('First');
    await advanceUnderlyingSequence(db, dbTableName, 33);
    await createOne('Second');
    await advanceUnderlyingSequence(db, dbTableName, 65);
    await createOne('Third');

    const addedAutoNumberFieldId = FieldId.generate()._unsafeUnwrap().toString();
    const updatedTable = (
      await commandBus.execute<CreateFieldCommand, CreateFieldResult>(
        createContext(),
        CreateFieldCommand.create({
          baseId: baseId.toString(),
          tableId,
          field: {
            type: 'autoNumber',
            id: addedAutoNumberFieldId,
            name: 'Later AutoNumber',
          },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap().table;

    await createOne('Fourth');

    const autoField = updatedTable
      .getFields()
      .find((f) => f.id().toString() === addedAutoNumberFieldId)!;
    const autoCol = autoField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
    const qualified = toQualifiedIdentifierLiteral(dbTableName);
    const rows = await sql<{ auto_field: number }>`
      SELECT ${sql.id(autoCol)} AS auto_field
      FROM ${sql.raw(qualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);

    expect(rows.rows.map((r) => Number(r.auto_field))).toEqual([1, 2, 3, 4]);
  });

  it('assigns contiguous auto numbers and syncs counter during multi-batch PostgresBaseDataBulkCopier copy', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);
    const realJournal = container.resolve<ITransactionalProjectionMessageJournal>(
      v2CoreTokens.projectionMessageJournal
    );
    const schema = baseId.toString();
    const srcName = `${schema}.bulk_autonum_src`;
    const dstName = `${schema}.bulk_autonum_dst`;
    const srcQualified = toQualifiedIdentifierLiteral(srcName);
    const dstQualified = toQualifiedIdentifierLiteral(dstName);

    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(schema)}`.execute(db);
    for (const q of [srcQualified, dstQualified]) {
      await sql`
        CREATE TABLE ${sql.raw(q)} (
          "__id" text NOT NULL UNIQUE,
          "__auto_number" serial PRIMARY KEY,
          "__created_time" timestamptz NOT NULL DEFAULT now(),
          "__last_modified_time" timestamptz,
          "__created_by" text NOT NULL DEFAULT 'system',
          "__last_modified_by" text,
          "__version" integer NOT NULL DEFAULT 1,
          "title" text
        )
      `.execute(db);
    }

    await sql`
      INSERT INTO ${sql.raw(srcQualified)} ("__id", "__auto_number", "title")
      VALUES
        ('recCopy0000000001', 10, 'A'),
        ('recCopy0000000002', 42, 'B'),
        ('recCopy0000000003', 75, 'C'),
        ('recCopy0000000004', 108, 'D')
    `.execute(db);
    await advanceUnderlyingSequence(db, dstName, 50);

    const catalog: IDurableSubscriptionCatalog = {
      snapshot: () =>
        ok({
          generation: 1,
          resolve: () =>
            ok({
              messageName: 'table.records.batch-created.v1',
              durableMode: 'off',
              sameTxTargets: [],
              directTargets: [],
              durableTargets: [],
            }),
        }),
    };
    const copier = new PostgresBaseDataBulkCopier(db, catalog, realJournal);
    const targetTableId = TableId.generate()._unsafeUnwrap().toString();
    const copyResult = await copier.copyBaseData(
      createContext(),
      {
        targetBaseId: schema,
        batchSize: 2,
        viewIdMap: {},
        fieldIdMap: {},
        tables: [
          {
            sourceTableId: TableId.generate()._unsafeUnwrap().toString(),
            targetTableId,
            targetTableName: 'Copied',
            sourceDbTableName: srcName,
            targetDbTableName: dstName,
            excludedTargetColumns: [],
            linkValueColumns: [],
          },
        ],
        junctions: [],
      },
      () => undefined
    );
    copyResult._unsafeUnwrap();

    const copiedRows = await sql<{ auto_number: number; title: string }>`
      SELECT "__auto_number" AS auto_number, "title"
      FROM ${sql.raw(dstQualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);
    expect(copiedRows.rows).toEqual([
      { auto_number: 1, title: 'A' },
      { auto_number: 2, title: 'B' },
      { auto_number: 3, title: 'C' },
      { auto_number: 4, title: 'D' },
    ]);

    const dynamicDb = db as unknown as Kysely<DynamicDB>;
    const nextRange = await allocateAutoNumbers(dynamicDb, dynamicDb, dstName, 1);
    expect(nextRange).toEqual({ start: 5, end: 5 });
  });

  it('handles concurrent CreateRecordCommand inserts without PK collisions and stays contiguous', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const { table } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Concurrent Creates',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'autoNumber', name: 'AutoNumber' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tableId = table.id().toString();
    const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        commandBus
          .execute<CreateRecordCommand, CreateRecordResult>(
            createContext(),
            CreateRecordCommand.create({
              tableId,
              fields: { [titleField.id().toString()]: `Concurrent ${idx + 1}` },
            })._unsafeUnwrap()
          )
          .then((res) => res._unsafeUnwrap())
      )
    );

    const qualified = toQualifiedIdentifierLiteral(dbTableName);
    const rows = await sql<{ auto_number: number }>`
      SELECT "__auto_number" AS auto_number
      FROM ${sql.raw(qualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);

    expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('interoperates bidirectionally with raw SQL DEFAULT nextval inserts and mixed batch restores', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const recordRepository = container.resolve<ITableRecordRepository>(
      v2CoreTokens.tableRecordRepository
    );
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const { table } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Mixed Writers Table',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'autoNumber', name: 'AutoNumber' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const tableId = table.id().toString();
    const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
    const titleCol = titleField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
    const qualified = toQualifiedIdentifierLiteral(dbTableName);

    // 1. V2 creates rows 1 & 2 (advances both counter and underlying sequence floor to 2).
    (
      await commandBus.execute<CreateRecordsCommand, CreateRecordsResult>(
        createContext(),
        CreateRecordsCommand.create({
          tableId,
          records: [
            { fields: { [titleField.id().toString()]: 'V2 Row 1' } },
            { fields: { [titleField.id().toString()]: 'V2 Row 2' } },
          ],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    // 2. Raw SQL / legacy writer omitting __auto_number uses DEFAULT nextval -> gets 3 & 4 (no 23505!).
    await sql`
      INSERT INTO ${sql.raw(qualified)} ("__id", "__created_by", "__version", ${sql.id(titleCol)})
      VALUES ('recRaw00000000001', 'system', 1, 'Raw 3'), ('recRaw00000000002', 'system', 1, 'Raw 4')
    `.execute(db);

    // 3. V2 create sees tableMax = 4 -> allocates 5 (no delayed 23505!).
    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId,
          fields: { [titleField.id().toString()]: 'V2 Row 5' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    // 4. Mixed batch insertMany: explicit restore (#6, which would collide with 23505
    // if pre-sync regressed) + two unnumbered records -> gets 6, 7, 8.
    const explicitRec = table
      .createRecord(new Map([[titleField.id().toString(), 'Explicit 6']]))
      ._unsafeUnwrap().record;
    const autoRecA = table
      .createRecord(new Map([[titleField.id().toString(), 'Auto 7']]))
      ._unsafeUnwrap().record;
    const autoRecB = table
      .createRecord(new Map([[titleField.id().toString(), 'Auto 8']]))
      ._unsafeUnwrap().record;
    (
      await recordRepository.insertMany(createContext(), table, [explicitRec, autoRecA, autoRecB], {
        restoreRecordsById: new Map([[explicitRec.id().toString(), { autoNumber: 6 }]]),
      })
    )._unsafeUnwrap();

    const rows = await sql<{ auto_number: number }>`
      SELECT "__auto_number" AS auto_number
      FROM ${sql.raw(qualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);

    expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('seeds counter on DuplicateTableCommand physical duplication so deleted tail numbers are not reused', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

    const { table: sourceTable } = (
      await commandBus.execute<CreateTableCommand, CreateTableResult>(
        createContext(),
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Dup Source',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'autoNumber', name: 'AutoNumber' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const srcTitle = sourceTable.getFields().find((f) => f.name().toString() === 'Name')!;
    (
      await commandBus.execute<CreateRecordsCommand, CreateRecordsResult>(
        createContext(),
        CreateRecordsCommand.create({
          tableId: sourceTable.id().toString(),
          records: [
            { fields: { [srcTitle.id().toString()]: 'S1' } },
            { fields: { [srcTitle.id().toString()]: 'S2' } },
            { fields: { [srcTitle.id().toString()]: 'S3' } },
          ],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const duplicated = (
      await commandBus.execute<DuplicateTableCommand, DuplicateTableResult>(
        createContext(),
        DuplicateTableCommand.create({
          baseId: baseId.toString(),
          tableId: sourceTable.id().toString(),
          name: 'Dup Target',
          includeRecords: true,
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap().table;

    const dupDbTableName = duplicated.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const dupQualified = toQualifiedIdentifierLiteral(dupDbTableName);
    const dupTitle = duplicated.getFields().find((f) => f.name().toString() === 'Name')!;

    const dupRowsBefore = await sql<{ id: string; auto_number: number }>`
      SELECT "__id" AS id, "__auto_number" AS auto_number
      FROM ${sql.raw(dupQualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);
    expect(dupRowsBefore.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3]);

    // Delete duplicated tail record #3 and insert a new record -> must receive #4 (never #3).
    (
      await commandBus.execute<DeleteRecordsCommand, DeleteRecordsResult>(
        createContext(),
        DeleteRecordsCommand.create({
          tableId: duplicated.id().toString(),
          recordIds: [dupRowsBefore.rows[2]!.id],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    (
      await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        createContext(),
        CreateRecordCommand.create({
          tableId: duplicated.id().toString(),
          fields: { [dupTitle.id().toString()]: 'After Tail Delete' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const dupRowsAfter = await sql<{ auto_number: number }>`
      SELECT "__auto_number" AS auto_number
      FROM ${sql.raw(dupQualified)}
      ORDER BY "__auto_number" ASC
    `.execute(db);
    expect(dupRowsAfter.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 4]);

    // Permanent delete removes the counter row so dropped physical names never leave orphans.
    (
      await commandBus.execute<DeleteTableCommand, DeleteTableResult>(
        createContext(),
        DeleteTableCommand.create({
          baseId: baseId.toString(),
          tableId: duplicated.id().toString(),
          mode: 'permanent',
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();
    const remaining = await sql<{ count: string }>`
      SELECT COUNT(*)::text AS count
      FROM "__auto_number_counter"
      WHERE "table_name" = ${normalizeAutoNumberCounterKey(dupDbTableName)}
    `.execute(db);
    expect(remaining.rows[0]?.count).toBe('0');
  });

  it.runIf(hasRealPostgres)(
    'succeeds without client retry when a concurrent DEFAULT insert commits while CreateRecordCommand waits on the counter lock (Y7338)',
    async () => {
      const { container, baseId } = getV2NodeTestContainer();
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

      const autoNumberFieldId = FieldId.generate()._unsafeUnwrap().toString();
      const { table } = (
        await commandBus.execute<CreateTableCommand, CreateTableResult>(
          createContext(),
          CreateTableCommand.create({
            baseId: baseId.toString(),
            name: 'Rolling Deploy Interleaving',
            fields: [
              { type: 'singleLineText', name: 'Name', isPrimary: true },
              { type: 'autoNumber', id: autoNumberFieldId, name: 'AutoNumber' },
            ],
            views: [{ type: 'grid' }],
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      const tableId = table.id().toString();
      const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
      const counterKey = normalizeAutoNumberCounterKey(dbTableName);
      const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
      const autoNumberField = table
        .getFields()
        .find((f) => f.id().toString() === autoNumberFieldId)!;
      const titleCol = titleField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
      const autoCol = autoNumberField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
      const qualified = toQualifiedIdentifierLiteral(dbTableName);

      // 1. Start with one row, counter and sequence all at 1.
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'Initial 1' },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      // 2. Hold the table's counter row with FOR UPDATE in a separate transaction.
      let releaseHolder!: () => void;
      let notifyHolderLocked!: (pid: number) => void;
      const holderLocked = new Promise<number>((resolve) => {
        notifyHolderLocked = resolve;
      });
      const holderDone = db.transaction().execute(async (holderTrx) => {
        const pidRes = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(
          holderTrx
        );
        await sql`
          SELECT "last_value"
          FROM "__auto_number_counter"
          WHERE "table_name" = ${counterKey}
          FOR UPDATE
        `.execute(holderTrx);
        notifyHolderLocked(Number(pidRes.rows[0]!.pid));
        await new Promise<void>((done) => {
          releaseHolder = done;
        });
      });

      const holderPid = await holderLocked;
      let v2CreateResult: Result<CreateRecordResult, DomainError>;

      try {
        // 3. Start V2 CreateRecordCommand and wait until pg_blocking_pids confirms it is blocked on the counter row.
        const v2Promise = commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'V2 After Lock' },
          })._unsafeUnwrap()
        );

        await waitForBlockedByPid(db, holderPid);

        // 4. Commit a legacy DEFAULT insert on a separate connection -> receives 2.
        const legacyRow = await sql<{ auto_number: number }>`
          INSERT INTO ${sql.raw(qualified)} ("__id", "__created_by", "__version", ${sql.id(titleCol)})
          VALUES ('recLegacyInterl01', 'system', 1, 'Legacy Default 2')
          RETURNING "__auto_number" AS auto_number
        `.execute(db);
        expect(Number(legacyRow.rows[0]?.auto_number)).toBe(2);

        // 5. Release the counter lock -> V2 create must succeed on first attempt without client retry.
        releaseHolder();
        await holderDone;
        v2CreateResult = await v2Promise;
      } finally {
        releaseHolder?.();
        await holderDone.catch(() => undefined);
      }

      expect(v2CreateResult.isOk()).toBe(true);
      const v2Record = v2CreateResult._unsafeUnwrap().record;

      const rows = await sql<{ id: string; auto_number: number; auto_field: number }>`
        SELECT
          "__id" AS id,
          "__auto_number" AS auto_number,
          ${sql.id(autoCol)} AS auto_field
        FROM ${sql.raw(qualified)}
        ORDER BY "__auto_number" ASC
      `.execute(db);

      expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3]);
      expect(rows.rows.map((r) => Number(r.auto_field))).toEqual([1, 2, 3]);
      expect(rows.rows[2]?.id).toBe(v2Record.id().toString());

      // Deleting tail #3 still allocates #4 (never reuses #3), and +32 sequence jump still allocates #5.
      (
        await commandBus.execute<DeleteRecordsCommand, DeleteRecordsResult>(
          createContext(),
          DeleteRecordsCommand.create({
            tableId,
            recordIds: [v2Record.id().toString()],
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'After Tail Delete 4' },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();
      await advanceUnderlyingSequence(db, dbTableName, 36);
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'After Sequence Jump 5' },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      const finalRows = await sql<{ auto_number: number }>`
        SELECT "__auto_number" AS auto_number
        FROM ${sql.raw(qualified)}
        ORDER BY "__auto_number" ASC
      `.execute(db);
      expect(finalRows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 4, 5]);
    }
  );

  it.runIf(hasRealPostgres)(
    'recovers via savepoint retry when an uncommitted in-flight DEFAULT insert commits with the same __auto_number (Y7338)',
    async () => {
      const { container, baseId } = getV2NodeTestContainer();
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

      const autoNumberFieldId = FieldId.generate()._unsafeUnwrap().toString();
      const { table } = (
        await commandBus.execute<CreateTableCommand, CreateTableResult>(
          createContext(),
          CreateTableCommand.create({
            baseId: baseId.toString(),
            name: 'In-Flight DEFAULT Interleaving',
            fields: [
              { type: 'singleLineText', name: 'Name', isPrimary: true },
              { type: 'autoNumber', id: autoNumberFieldId, name: 'AutoNumber' },
            ],
            views: [{ type: 'grid' }],
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      const tableId = table.id().toString();
      const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
      const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
      const autoNumberField = table
        .getFields()
        .find((f) => f.id().toString() === autoNumberFieldId)!;
      const titleCol = titleField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
      const autoCol = autoNumberField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
      const qualified = toQualifiedIdentifierLiteral(dbTableName);

      // 1. Seed row #1 so table, counter, and sequence all sit at 1.
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'Initial 1' },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      // 2. Start an uncommitted legacy DEFAULT insert -> sequence immediately advances to 2,
      //    while row #2 remains uncommitted and invisible to MVCC snapshots.
      let commitLegacy!: () => void;
      let notifyLegacyInserted!: (pid: number) => void;
      const legacyInserted = new Promise<number>((resolve) => {
        notifyLegacyInserted = resolve;
      });
      const legacyDone = db.transaction().execute(async (legacyTrx) => {
        const pidRes = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(
          legacyTrx
        );
        const inserted = await sql<{ auto_number: number }>`
          INSERT INTO ${sql.raw(qualified)} ("__id", "__created_by", "__version", ${sql.id(titleCol)})
          VALUES ('recLegacyFlight01', 'system', 1, 'Legacy In-Flight 2')
          RETURNING "__auto_number" AS auto_number
        `.execute(legacyTrx);
        expect(Number(inserted.rows[0]?.auto_number)).toBe(2);
        notifyLegacyInserted(Number(pidRes.rows[0]!.pid));
        await new Promise<void>((done) => {
          commitLegacy = done;
        });
      });

      const legacyPid = await legacyInserted;
      let v2CreateResult: Result<CreateRecordResult, DomainError>;

      try {
        // 3. Start V2 CreateRecordCommand: allocator sees tableMax=1 and sequenceConflictUpperBound=2,
        //    so INSERT runs inside a savepoint and blocks on legacy's uncommitted PK entry #2.
        const v2Promise = commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'V2 After In-Flight' },
          })._unsafeUnwrap()
        );

        await waitForBlockedByPid(db, legacyPid);

        // 4. Commit legacy tx -> V2 receives 23505 on __auto_number, rolls back to savepoint,
        //    re-allocates #3, and succeeds on the first attempt without client retry.
        commitLegacy();
        await legacyDone;
        v2CreateResult = await v2Promise;
      } finally {
        commitLegacy?.();
        await legacyDone.catch(() => undefined);
      }

      expect(v2CreateResult.isOk()).toBe(true);
      const v2Record = v2CreateResult._unsafeUnwrap().record;

      const rows = await sql<{ id: string; auto_number: number; auto_field: number }>`
        SELECT
          "__id" AS id,
          "__auto_number" AS auto_number,
          ${sql.id(autoCol)} AS auto_field
        FROM ${sql.raw(qualified)}
        ORDER BY "__auto_number" ASC
      `.execute(db);

      expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3]);
      expect(rows.rows.map((r) => Number(r.auto_field))).toEqual([1, 2, 3]);
      expect(rows.rows[2]?.id).toBe(v2Record.id().toString());
    }
  );

  it.runIf(hasRealPostgres)(
    'recovers CreateRecordsCommand (insertMany) via savepoint retry on in-flight DEFAULT collision without burning counter on explicit restore conflicts (Y7338)',
    async () => {
      const { container, baseId } = getV2NodeTestContainer();
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const recordRepository = container.resolve<ITableRecordRepository>(
        v2CoreTokens.tableRecordRepository
      );
      const unitOfWork = container.resolve<IUnitOfWork>(v2CoreTokens.unitOfWork);
      const db = container.resolve<Kysely<DynamicDb>>(v2PostgresDbTokens.db);

      const autoNumberFieldId = FieldId.generate()._unsafeUnwrap().toString();
      const { table } = (
        await commandBus.execute<CreateTableCommand, CreateTableResult>(
          createContext(),
          CreateTableCommand.create({
            baseId: baseId.toString(),
            name: 'Batch In-Flight Interleaving',
            fields: [
              { type: 'singleLineText', name: 'Name', isPrimary: true },
              { type: 'autoNumber', id: autoNumberFieldId, name: 'AutoNumber' },
            ],
            views: [{ type: 'grid' }],
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      const tableId = table.id().toString();
      const dbTableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
      const counterKey = normalizeAutoNumberCounterKey(dbTableName);
      const titleField = table.getFields().find((f) => f.name().toString() === 'Name')!;
      const autoNumberField = table
        .getFields()
        .find((f) => f.id().toString() === autoNumberFieldId)!;
      const titleCol = titleField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
      const autoCol = autoNumberField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
      const qualified = toQualifiedIdentifierLiteral(dbTableName);

      // 1. Seed row #1 so table, counter, and sequence sit at 1.
      (
        await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
          createContext(),
          CreateRecordCommand.create({
            tableId,
            fields: { [titleField.id().toString()]: 'Initial 1' },
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      // 2. Start an uncommitted legacy DEFAULT insert -> sequence advances to 2 while row #2 is in flight.
      let commitLegacy!: () => void;
      let notifyLegacyInserted!: (pid: number) => void;
      const legacyInserted = new Promise<number>((resolve) => {
        notifyLegacyInserted = resolve;
      });
      const legacyDone = db.transaction().execute(async (legacyTrx) => {
        const pidRes = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(
          legacyTrx
        );
        const inserted = await sql<{ auto_number: number }>`
          INSERT INTO ${sql.raw(qualified)} ("__id", "__created_by", "__version", ${sql.id(titleCol)})
          VALUES ('recBatchFlight001', 'system', 1, 'Legacy In-Flight 2')
          RETURNING "__auto_number" AS auto_number
        `.execute(legacyTrx);
        expect(Number(inserted.rows[0]?.auto_number)).toBe(2);
        notifyLegacyInserted(Number(pidRes.rows[0]!.pid));
        await new Promise<void>((done) => {
          commitLegacy = done;
        });
      });

      const legacyPid = await legacyInserted;
      let batchResult: Result<CreateRecordsResult, DomainError>;

      try {
        // 3. Start CreateRecordsCommand (insertMany) with 2 records -> blocks on uncommitted PK #2.
        const batchPromise = commandBus.execute<CreateRecordsCommand, CreateRecordsResult>(
          createContext(),
          CreateRecordsCommand.create({
            tableId,
            records: [
              { fields: { [titleField.id().toString()]: 'Batch A' } },
              { fields: { [titleField.id().toString()]: 'Batch B' } },
            ],
          })._unsafeUnwrap()
        );

        await waitForBlockedByPid(db, legacyPid);

        // 4. Commit legacy tx -> CreateRecordsCommand recovers via savepoint retry without client retry.
        commitLegacy();
        await legacyDone;
        batchResult = await batchPromise;
      } finally {
        commitLegacy?.();
        await legacyDone.catch(() => undefined);
      }

      expect(batchResult.isOk()).toBe(true);

      const rows = await sql<{ auto_number: number; auto_field: number }>`
        SELECT "__auto_number" AS auto_number, ${sql.id(autoCol)} AS auto_field
        FROM ${sql.raw(qualified)}
        ORDER BY "__auto_number" ASC
      `.execute(db);
      // Attempt 1 committed counter=3 for [2..3] before colliding on uncommitted #2;
      // savepoint retry reallocates a fresh contiguous [4..5] pair without client retry.
      expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 4, 5]);
      expect(rows.rows.map((r) => Number(r.auto_field))).toEqual([1, 2, 4, 5]);

      // 5. Mixed explicit-restore + auto-allocated insertMany colliding on explicit #1 (even with
      //    sequence jumped ahead by +32 so savepoint guard is active) must fail immediately without
      //    retrying 8x or burning extra counter values.
      await advanceUnderlyingSequence(db, dbTableName, 36);
      const counterBefore = await sql<{ last_value: string }>`
        SELECT "last_value"::text AS last_value
        FROM "__auto_number_counter"
        WHERE "table_name" = ${counterKey}
      `.execute(db);
      const beforeVal = Number(counterBefore.rows[0]!.last_value);

      const collidingExplicit = table
        .createRecord(new Map([[titleField.id().toString(), 'Explicit Collision 1']]))
        ._unsafeUnwrap().record;
      const autoRowA = table
        .createRecord(new Map([[titleField.id().toString(), 'Auto A']]))
        ._unsafeUnwrap().record;
      const autoRowB = table
        .createRecord(new Map([[titleField.id().toString(), 'Auto B']]))
        ._unsafeUnwrap().record;

      const failedMixed = await unitOfWork.withTransaction(createContext(), (txContext) =>
        recordRepository.insertMany(txContext, table, [collidingExplicit, autoRowA, autoRowB], {
          restoreRecordsById: new Map([[collidingExplicit.id().toString(), { autoNumber: 1 }]]),
        })
      );
      expect(failedMixed.isErr()).toBe(true);

      const counterAfter = await sql<{ last_value: string }>`
        SELECT "last_value"::text AS last_value
        FROM "__auto_number_counter"
        WHERE "table_name" = ${counterKey}
      `.execute(db);
      // Only the initial 2 auto-allocated rows were drawn (not 2 + 8*2 = 18 from futile retries).
      expect(Number(counterAfter.rows[0]!.last_value)).toBe(beforeVal + 2);
    }
  );
});
