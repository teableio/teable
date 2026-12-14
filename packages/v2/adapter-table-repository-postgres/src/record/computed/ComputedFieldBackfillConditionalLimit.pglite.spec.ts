import {
  ActorId,
  BaseId,
  ConditionalLookupOptions,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  Table,
  TableId,
  TableName,
  startOperationAttribution,
} from '@teable/v2-core';
import { Pg16TypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { createPGliteDb } from '../../schema/visitors/__tests__/helpers/createPGliteDb';
import { TableRecordQueryBuilderManager } from '../query-builder';
import { ComputedFieldBackfillService } from './ComputedFieldBackfillService';

const LIMIT = 2;

const makeTables = () => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const sourceTableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
  const valueFieldId = FieldId.create(`fld${'c'.repeat(16)}`)._unsafeUnwrap();
  const sourceGroupFieldId = FieldId.create(`fld${'d'.repeat(16)}`)._unsafeUnwrap();
  const hostGroupFieldId = FieldId.create(`fld${'e'.repeat(16)}`)._unsafeUnwrap();
  const lookupFieldId = FieldId.create(`fld${'f'.repeat(16)}`)._unsafeUnwrap();

  const sourceBuilder = Table.builder()
    .withId(sourceTableId)
    .withBaseId(baseId)
    .withName(TableName.create('Source')._unsafeUnwrap())
    .withDbTableName(DbTableName.rehydrate('public.source')._unsafeUnwrap());
  sourceBuilder
    .field()
    .singleLineText()
    .withId(valueFieldId)
    .withName(FieldName.create('Value')._unsafeUnwrap())
    .primary()
    .done();
  sourceBuilder
    .field()
    .singleLineText()
    .withId(sourceGroupFieldId)
    .withName(FieldName.create('Group')._unsafeUnwrap())
    .done();
  sourceBuilder.view().defaultGrid().done();
  const source = sourceBuilder.build()._unsafeUnwrap();

  const hostBuilder = Table.builder()
    .withId(TableId.create(`tbl${'g'.repeat(16)}`)._unsafeUnwrap())
    .withBaseId(baseId)
    .withName(TableName.create('Host')._unsafeUnwrap())
    .withDbTableName(DbTableName.rehydrate('public.host')._unsafeUnwrap());
  hostBuilder
    .field()
    .singleLineText()
    .withId(hostGroupFieldId)
    .withName(FieldName.create('Group')._unsafeUnwrap())
    .primary()
    .done();
  hostBuilder
    .field()
    .conditionalLookup()
    .withId(lookupFieldId)
    .withName(FieldName.create('Values')._unsafeUnwrap())
    .withConditionalLookupOptions(
      ConditionalLookupOptions.create({
        foreignTableId: sourceTableId.toString(),
        lookupFieldId: valueFieldId.toString(),
        // No limit of its own: the configured default decides.
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: sourceGroupFieldId.toString(),
                operator: 'is',
                value: hostGroupFieldId.toString(),
                isSymbol: true,
              },
            ],
          },
        },
      })._unsafeUnwrap()
    )
    .withInnerField(source.getField((field) => field.id().equals(valueFieldId))._unsafeUnwrap())
    .done();
  hostBuilder.view().defaultGrid().done();
  const host = hostBuilder.build({ foreignTables: [source] })._unsafeUnwrap();

  for (const [table, columns] of [
    [source, ['col_value', 'col_group']],
    [host, ['col_group', 'col_values']],
  ] as const) {
    table
      .getFields()
      .forEach((field, index) =>
        field.setDbFieldName(DbFieldName.rehydrate(columns[index]!)._unsafeUnwrap())._unsafeUnwrap()
      );
  }
  return {
    source,
    host,
    lookup: host.getField((f) => f.id().equals(lookupFieldId))._unsafeUnwrap(),
  };
};

describe('configured conditional query limit', () => {
  it('caps field backfills and computed reads, not only incremental updates', async () => {
    const { db, pglite } = await createPGliteDb();
    try {
      const { source, host, lookup } = makeTables();
      await pglite.exec(`
        CREATE TABLE source (__id text PRIMARY KEY, __auto_number serial, __version integer, col_value text, col_group text);
        CREATE TABLE host (__id text PRIMARY KEY, __auto_number serial, __version integer, col_group text, col_values jsonb);
        INSERT INTO source (__id, __version, col_value, col_group)
          SELECT 'rec' || n, 1, 'v' || n, 'a' FROM generate_series(1, ${LIMIT + 2}) AS n;
        INSERT INTO host (__id, __version, col_group) VALUES ('recHost', 1, 'a');
      `);
      const tableRepository = {
        findOne: vi.fn(async () => ok(source)),
        find: vi.fn(async () => ok([source])),
      } as never;
      const typeValidation = new Pg16TypeValidationStrategy();
      const runtime = { conditionalQuery: { maxLimit: LIMIT, defaultLimit: LIMIT } };
      const service = new ComputedFieldBackfillService(
        tableRepository,
        { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
        {} as never,
        db,
        {} as never,
        {} as never,
        { mode: 'sync', hybridThreshold: 10000 },
        typeValidation,
        undefined,
        undefined,
        runtime
      );
      const context = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
      };
      const stored = async () =>
        (await pglite.query<{ col_values: unknown[] }>('SELECT col_values FROM host')).rows[0]!
          .col_values;

      (await service.executeSync(context, { table: host, field: lookup }))._unsafeUnwrap();
      expect(await stored()).toHaveLength(LIMIT);

      await pglite.exec('UPDATE host SET col_values = NULL');
      (await service.executeSyncMany(context, { table: host, fields: [lookup] }))._unsafeUnwrap();
      expect(await stored()).toHaveLength(LIMIT);

      const manager = new TableRecordQueryBuilderManager(
        db,
        tableRepository,
        typeValidation,
        runtime
      );
      const builder = (
        await manager.createBuilder(context, host, { mode: 'computed' })
      )._unsafeUnwrap();
      const rows = await builder.select([lookup.id()]).build()._unsafeUnwrap().execute();
      expect((rows[0] as { col_values: unknown[] }).col_values).toHaveLength(LIMIT);
    } finally {
      await db.destroy();
    }
  });
});
