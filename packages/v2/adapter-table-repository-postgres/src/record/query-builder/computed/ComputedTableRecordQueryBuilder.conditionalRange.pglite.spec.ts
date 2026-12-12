import {
  BaseId,
  ConditionalLookupOptions,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  FormulaExpression,
  RecordByIdsSpec,
  RecordId,
  Table,
  TableId,
  TableName,
  createSingleLineTextField,
  type IFilterItemDTO,
} from '@teable/v2-core';
import { Pg16TypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPGliteDb } from '../../../schema/visitors/__tests__/helpers/createPGliteDb';
import { UpdateFromSelectBuilder } from '../../computed/UpdateFromSelectBuilder';
import type { DynamicDB } from '../ITableRecordQueryBuilder';
import { ComputedTableRecordQueryBuilder } from './ComputedTableRecordQueryBuilder';

const tableId = TableId.create(`tbl${'s'.repeat(16)}`)._unsafeUnwrap();
const fieldId = (suffix: string) => FieldId.create(`fld${suffix.repeat(16)}`)._unsafeUnwrap();
const valueId = fieldId('v');
const keyId = fieldId('k');
const dayId = fieldId('d');
const sortId = fieldId('s');
const lookupId = fieldId('l');
const recordId = (n: number) => `rec${String(n).padStart(16, '0')}`;

const selfRef = (id: FieldId, operator: string) => ({
  fieldId: id.toString(),
  operator,
  value: { type: 'field', tableId: tableId.toString(), fieldId: id.toString() },
});
const filters = [
  { fieldId: keyId.toString(), operator: 'isNotEmpty', value: null },
  selfRef(keyId, 'is'),
  selfRef(dayId, 'isGreater'),
];

const makeTable = (filterSet: IFilterItemDTO[] = filters, limit = 1, sorted = true) => {
  const builder = Table.builder()
    .withId(tableId)
    .withBaseId(BaseId.create(`bse${'b'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Events')._unsafeUnwrap())
    .withDbTableName(DbTableName.rehydrate('public.events')._unsafeUnwrap());
  const value = createSingleLineTextField({
    id: valueId,
    name: FieldName.create('Label')._unsafeUnwrap(),
  })._unsafeUnwrap();
  builder.field().singleLineText().withId(valueId).withName(value.name()).primary().done();
  // Use stored formula columns so the key comparison follows the JSON-safe path.
  for (const [id, column, expression] of [
    [keyId, 'group_key', 'LOWER("example")'],
    [dayId, 'day_key', '1 + 1'],
    [sortId, 'sort_key', '2 + 2'],
  ] as const) {
    builder
      .field()
      .formula()
      .withId(id)
      .withName(FieldName.create(column)._unsafeUnwrap())
      .withExpression(FormulaExpression.create(expression)._unsafeUnwrap())
      .done();
  }
  const options = ConditionalLookupOptions.create({
    foreignTableId: tableId.toString(),
    lookupFieldId: valueId.toString(),
    condition: {
      filter: { conjunction: 'and', filterSet },
      sort: sorted ? { fieldId: sortId.toString(), order: 'desc' } : undefined,
      limit,
    },
  })._unsafeUnwrap();
  builder
    .field()
    .conditionalLookup()
    .withId(lookupId)
    .withName(FieldName.create('Next label')._unsafeUnwrap())
    .withConditionalLookupOptions(options)
    .withInnerField(value)
    .done();
  builder.view().defaultGrid().done();
  const table = builder.build({ includeSelf: true })._unsafeUnwrap();
  const names = ['label', 'group_key', 'day_key', 'sort_key', 'next_label'];
  table.getFields().forEach((field, index) => {
    field.setDbFieldName(DbFieldName.rehydrate(names[index]!)._unsafeUnwrap())._unsafeUnwrap();
  });
  return table;
};

describe('sorted self lookup with an equality key and a range', () => {
  let fixture: Awaited<ReturnType<typeof createPGliteDb>>;
  let db: Kysely<DynamicDB>;
  beforeAll(async () => {
    fixture = await createPGliteDb();
    db = fixture.db as unknown as Kysely<DynamicDB>;
    await fixture.pglite.exec(`
      CREATE TABLE events (
        __id text PRIMARY KEY, __auto_number integer, __version integer DEFAULT 1,
        label text, group_key text, day_key double precision, sort_key double precision, next_label jsonb
      );
      INSERT INTO events (__id, __auto_number, label, group_key, day_key, sort_key) VALUES
        ('${recordId(1)}', 1, 'old', 'a', 1, 99),
        ('${recordId(2)}', 2, 'same day', 'a', 1, 100),
        ('${recordId(3)}', 4, 'second tie', 'a', 2, 5),
        ('${recordId(4)}', 3, 'first tie', 'a', 2, 5),
        ('${recordId(5)}', 5, 'latest', 'a', 3, 4),
        ('${recordId(6)}', 6, 'other', 'b', 4, 101),
        ('${recordId(7)}', 7, 'empty', '', 1, 0),
        ('${recordId(8)}', 8, 'empty too', '', 2, 10),
        ('${recordId(9)}', 9, 'unknown', 'a', NULL, 102),
        ('${recordId(10)}', 10, NULL, 'b', 5, 9),
        ('${recordId(11)}', 11, 'lower rank', 'b', 6, 1);
      CREATE TEMP TABLE tmp_computed_dirty (table_id text, record_id text);
      INSERT INTO tmp_computed_dirty VALUES
        ('${tableId}', '${recordId(1)}'), ('${tableId}', '${recordId(3)}'), ('${tableId}', '${recordId(5)}');
    `);
  });
  afterAll(async () => db.destroy());

  const queryFor = (table: Table) =>
    new ComputedTableRecordQueryBuilder(db, {
      typeValidationStrategy: new Pg16TypeValidationStrategy(),
      foreignTables: new Map([[tableId.toString(), table]]),
    })
      .from(table)
      .select([lookupId]);

  it('ranks only the dirty hosts but matches against all candidates and writes the winning value', async () => {
    const table = makeTable();
    const builder = queryFor(table).withDirtyFilter({
      tableId: tableId.toString(),
      recordIds: [recordId(1), recordId(3)],
    });
    const selectQuery = builder.build()._unsafeUnwrap();
    const { sql } = selectQuery.compile();
    expect(sql).not.toContain('join lateral');
    expect(sql).toContain(
      'partition by "h"."__id" order by "f"."sort_key" desc, "f"."__auto_number" asc'
    );
    expect(sql).toContain('to_jsonb("f"."group_key") = to_jsonb("h"."group_key")');
    expect(sql).toContain('"__cond_dirty"."record_id" = ANY');
    expect(builder.canExecuteUnchunkedDirtySet()).toBe(false);
    const update = new UpdateFromSelectBuilder(db)
      .build({ table, fieldIds: [lookupId], selectQuery })
      ._unsafeUnwrap();
    await db.executeQuery(update);
    const result = await fixture.pglite.query(
      'SELECT next_label FROM events WHERE __version > 1 ORDER BY __auto_number'
    );
    expect(result.rows).toEqual([{ next_label: ['first tie'] }, { next_label: ['latest'] }]);
  });

  it('preserves empty groups, NULL dates and a NULL winning value on a backfill slice', async () => {
    const ids = [5, 6, 7, 9].map((n) => RecordId.create(recordId(n))._unsafeUnwrap());
    const query = queryFor(makeTable()).where(RecordByIdsSpec.create(ids)).build()._unsafeUnwrap();
    expect(query.compile().sql).toContain('"h"."__id" = ANY');
    const rows = await query.execute();
    expect(rows).toHaveLength(ids.length);
    for (const row of rows) expect(row).toMatchObject({ next_label: null });
  });

  it('keeps a symbolic upper bound even when it precedes the equality key', async () => {
    const day = dayId.toString();
    const table = makeTable([
      { fieldId: day, operator: 'isLess', value: day, isSymbol: true },
      selfRef(keyId, 'is'),
    ]);
    const query = queryFor(table).orderBy('__auto_number', 'asc').build()._unsafeUnwrap();
    expect(query.compile().sql).not.toContain('join lateral');
    expect((await query.execute()).slice(0, 3)).toMatchObject([
      { next_label: null },
      { next_label: null },
      { next_label: ['same day'] },
    ]);
  });

  it('keeps the correlated fallback outside sorted single-result self ranges', () => {
    for (const table of [
      makeTable([selfRef(dayId, 'isGreater')]),
      makeTable(filters, 2),
      makeTable(filters, 1, false),
      makeTable([
        selfRef(keyId, 'is'),
        { ...selfRef(dayId, 'isGreater'), fieldId: sortId.toString() },
      ]),
    ]) {
      expect(queryFor(table).build()._unsafeUnwrap().compile().sql).toContain('join lateral');
    }
  });
});
