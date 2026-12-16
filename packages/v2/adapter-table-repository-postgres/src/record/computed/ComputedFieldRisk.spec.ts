import {
  BaseId,
  ConditionalLookupField,
  ConditionalLookupOptions,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  FormulaExpression,
  TableId,
  createDateField,
  createFormulaField,
  createSingleLineTextField,
  type Field,
  type Table,
} from '@teable/v2-core';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { createPGliteDb } from '../../schema/visitors/__tests__/helpers/createPGliteDb';
import {
  assessFieldComputationRisk,
  computationRiskLevel,
  countFieldRiskRowsUpTo,
  estimateFieldRiskRowCount,
  readFieldRiskIndexCoverage,
  readFrequentFieldWrites,
} from './ComputedFieldRisk';

const tableId = TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap();
const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
const fieldId = (suffix: string) => FieldId.create(`fld${suffix.repeat(16)}`)._unsafeUnwrap();
const name = (value: string) => FieldName.create(value)._unsafeUnwrap();
const label = createSingleLineTextField({ id: fieldId('a'), name: name('Label') })._unsafeUnwrap();
label.setDbFieldName(DbFieldName.rehydrate('label')._unsafeUnwrap())._unsafeUnwrap();
const key = createFormulaField({
  id: fieldId('b'),
  name: name('Key'),
  expression: FormulaExpression.create(`{${label.id()}}`)._unsafeUnwrap(),
})._unsafeUnwrap();
const makeTable = (fields: readonly Field[]) =>
  ({
    id: () => tableId,
    baseId: () => baseId,
    dbTableName: () => ok(DbTableName.rehydrate('public.risk_fixture')._unsafeUnwrap()),
    getFields: () => fields,
  }) as unknown as Table;

const makeLookup = (useFormula: boolean, sortedRange = false) => {
  const field = (useFormula ? key : label).id().toString();
  const host = label.id().toString();
  const items = [{ fieldId: host, operator: 'is', value: { type: 'field', fieldId: field } }];
  if (sortedRange)
    items.push({ fieldId: host, operator: 'isLess', value: { type: 'field', fieldId: host } });
  return ConditionalLookupField.createPending({
    id: fieldId('c'),
    name: name('Lookup'),
    conditionalLookupOptions: ConditionalLookupOptions.create({
      foreignTableId: tableId.toString(),
      lookupFieldId: host,
      condition: {
        filter: { conjunction: 'and', filterSet: items },
        ...(sortedRange ? { sort: { fieldId: host, order: 'desc' }, limit: 1 } : {}),
      },
    })._unsafeUnwrap(),
  })._unsafeUnwrap();
};

const assess = (table: Table, field: Field, rowCount?: number, indexed?: boolean, busy = false) =>
  assessFieldComputationRisk({
    table,
    field,
    strategy: 'bounded',
    estimateRowCount: async () => rowCount,
    readIndexCoverage: async () => indexed,
    readFrequentWrites: async () => busy,
  });

describe('computed field risk', () => {
  const table = makeTable([label, key]);

  it('requires observed size or affected-key write frequency before warning about a formula match', async () => {
    const lookup = makeLookup(true);
    await expect(assess(table, lookup)).resolves.toBeUndefined();
    await expect(assess(table, lookup, 13, false)).resolves.toBeUndefined();
    await expect(assess(table, lookup, 1_100)).resolves.toEqual({
      reasons: ['largeSelfLookup', 'formulaKey'],
      rowCount: 1_100,
      strategy: 'bounded',
    });
    await expect(assess(table, lookup, 300, undefined, true)).resolves.toMatchObject({
      reasons: ['formulaKey', 'frequentWrites'],
    });
  });

  it('reports structural lookup risk when write history is unavailable', async () => {
    const risk = await assessFieldComputationRisk({
      table,
      field: makeLookup(true),
      strategy: 'standard',
      estimateRowCount: async () => 100_000,
      readIndexCoverage: async () => undefined,
    });
    expect(risk).toEqual({
      reasons: ['largeSelfLookup', 'formulaKey'],
      rowCount: 100_000,
      strategy: 'standard',
    });
    expect(risk && computationRiskLevel(risk)).toBe('critical');
  });

  it('keeps a small indexed lookup quiet and preserves self-match and sorted-range warnings', async () => {
    await expect(assess(table, makeLookup(false), 1_100, true)).resolves.toBeUndefined();
    await expect(assess(table, makeLookup(false), 1_100, undefined)).resolves.toBeUndefined();
    await expect(assess(table, makeLookup(false), 10_000, true)).resolves.toMatchObject({
      reasons: ['largeBackfill'],
    });
    await expect(assess(table, makeLookup(false), 1_100, false)).resolves.toMatchObject({
      reasons: ['largeSelfLookup', 'missingIndex'],
    });
    await expect(assess(table, makeLookup(false), 100_000, true)).resolves.toMatchObject({
      reasons: ['largeSelfLookup'],
    });
    await expect(assess(table, makeLookup(false, true), 1_100, true)).resolves.toMatchObject({
      reasons: ['largeSelfLookup', 'sortedRange'],
    });
  });

  describe('sorted date ranges', () => {
    const day = createDateField({ id: fieldId('d'), name: name('Order day') })._unsafeUnwrap();
    const dayId = day.id().toString();
    const dateTable = makeTable([label, day]);
    const lookup = (operator: string, limit?: number, correlated = true) =>
      ConditionalLookupField.createPending({
        id: fieldId('c'),
        name: name('Adjacent order'),
        conditionalLookupOptions: ConditionalLookupOptions.create({
          foreignTableId: tableId.toString(),
          lookupFieldId: label.id().toString(),
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: dayId,
                  operator,
                  isSymbol: correlated,
                  value: correlated ? dayId : '2025-01-01T00:00:00.000Z',
                },
              ],
            },
            sort: { fieldId: dayId, order: 'desc' },
            ...(limit === undefined ? {} : { limit }),
          },
        })._unsafeUnwrap(),
      })._unsafeUnwrap();

    it.each([
      ['isBefore', 1],
      ['isAfter', 1],
      ['isOnOrBefore', 1],
      ['isOnOrAfter', 1],
      ['isBefore', 2],
      ['isBefore', undefined],
    ] as const)('warns for a correlated %s range with limit %s', async (operator, limit) => {
      await expect(assess(dateTable, lookup(operator, limit), 1_100)).resolves.toMatchObject({
        reasons: ['largeSelfLookup', 'sortedRange'],
      });
    });

    it('keeps a correlated range below the large-table threshold quiet', async () => {
      await expect(assess(dateTable, lookup('isBefore', 2), 999)).resolves.toBeUndefined();
    });

    it('keeps a literal range on a large table quiet', async () => {
      await expect(
        assess(dateTable, lookup('isBefore', undefined, false), 1_100)
      ).resolves.toBeUndefined();
    });
  });

  it('uses the proposed dependencies to identify proven cycles and gates deep chains by row count', async () => {
    const formula = (id: FieldId, dependency: FieldId) =>
      createFormulaField({
        id,
        name: name(id.toString()),
        expression: FormulaExpression.create(`{${dependency}}`)._unsafeUnwrap(),
      })._unsafeUnwrap();
    const cycle = await assess(table, formula(label.id(), key.id()));
    expect(cycle).toEqual({
      reasons: ['dependencyCycle'],
      strategy: 'bounded',
    });
    expect(cycle && computationRiskLevel(cycle)).toBe('critical');
    const chain: Field[] = [label];
    for (const suffix of ['d', 'e', 'f', 'g', 'h', 'i']) {
      chain.push(formula(fieldId(suffix), chain.at(-1)!.id()));
    }
    const root = chain.pop()!;
    await expect(assess(makeTable(chain), root, 20)).resolves.toBeUndefined();
    await expect(assess(makeTable(chain), root, 2_000)).resolves.toMatchObject({
      reasons: ['deepDependency'],
    });
  });

  it.each([undefined, 0, 9_999])(
    'keeps an ordinary formula quiet with %s estimated rows and skips index and activity reads',
    async (rowCount) => {
      const readIndexCoverage = vi.fn();
      const readFrequentWrites = vi.fn();
      await expect(
        assessFieldComputationRisk({
          table,
          field: key,
          estimateRowCount: async () => rowCount,
          readIndexCoverage,
          readFrequentWrites,
          strategy: 'bounded',
        })
      ).resolves.toBeUndefined();
      expect(readIndexCoverage).not.toHaveBeenCalled();
      expect(readFrequentWrites).not.toHaveBeenCalled();
    }
  );

  it.each([
    [10_000, 'medium'],
    [99_999, 'medium'],
    [100_000, 'critical'],
  ] as const)(
    'classifies an ordinary formula with %s estimated rows as %s',
    async (rowCount, level) => {
      const risk = await assess(table, key, rowCount);
      expect(risk).toEqual({ reasons: ['largeBackfill'], rowCount, strategy: 'bounded' });
      expect(risk && computationRiskLevel(risk)).toBe(level);
    }
  );

  it.each([
    [1_200, 'high'],
    [10_000, 'high'],
    [99_999, 'high'],
    [100_000, 'critical'],
  ] as const)(
    'classifies a formula key self-lookup with %s estimated rows as %s',
    async (rowCount, level) => {
      const risk = await assess(table, makeLookup(true), rowCount);
      expect(risk?.reasons).toEqual(['largeSelfLookup', 'formulaKey']);
      expect(risk && computationRiskLevel(risk)).toBe(level);
    }
  );

  it('reads at most the cutoff from an unanalyzed or stale-empty table', async () => {
    const { db, pglite } = await createPGliteDb();
    try {
      await pglite.exec('CREATE TABLE risk_fixture (id int)');
      await expect(estimateFieldRiskRowCount(db, table)).resolves.toBeUndefined();
      await expect(countFieldRiskRowsUpTo(db, table, 2)).resolves.toBe(0);
      await pglite.exec('ANALYZE risk_fixture');
      await expect(estimateFieldRiskRowCount(db, table)).resolves.toBe(0);
      await pglite.exec('INSERT INTO risk_fixture SELECT generate_series(1, 3)');
      await expect(countFieldRiskRowsUpTo(db, table, 2)).resolves.toBe(2);
      await expect(countFieldRiskRowsUpTo(db, table, 4)).resolves.toBe(3);
    } finally {
      await db.destroy();
    }
  });

  it('checks both write and completion times in the Node wall clock across session zones', async () => {
    const { db, pglite } = await createPGliteDb();
    try {
      await pglite.exec(`
        SET TIME ZONE INTERVAL '+14:00' HOUR TO MINUTE;
        CREATE TABLE computed_update_outbox (next_run_at timestamp(3));
        CREATE TABLE computed_update_run_history (
          base_id text, seed_table_id text, run_id text, source_changed_at timestamp(3),
          source_field_ids text[], seed_record_count integer, change_type text, completed_at timestamp(3)
        );
      `);
      // pg sends local date components for Date parameters. Reproduce those components
      // explicitly so the fixture does not depend on PGlite's Date serialization.
      const now = new Date();
      const wallTime = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
      const required = new Set([label.id().toString()]);
      await pglite.query(
        `INSERT INTO computed_update_run_history
         SELECT $1, $2, i::text, $4::timestamp - interval '4 minutes',
           ARRAY[$3::text], 1, 'seed', $4::timestamp - interval '4 minutes'
         FROM generate_series(1, 10) i`,
        [baseId.toString(), tableId.toString(), label.id().toString(), wallTime]
      );
      await expect(readFrequentFieldWrites(db, table, required)).resolves.toBe(true);
      await pglite.exec(`
        SET TIME ZONE INTERVAL '-12:00' HOUR TO MINUTE;
        UPDATE computed_update_run_history SET source_changed_at = source_changed_at - interval '2 minutes';
      `);
      await expect(readFrequentFieldWrites(db, table, required)).resolves.toBe(false);
      await pglite.exec(`
        UPDATE computed_update_run_history
        SET source_changed_at = completed_at, completed_at = source_changed_at;
      `);
      await expect(readFrequentFieldWrites(db, table, required)).resolves.toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('recognizes leading index coverage and counts distinct recent runs for matching upstream fields', async () => {
    const { db, pglite } = await createPGliteDb();
    try {
      await pglite.exec(`
        CREATE TABLE risk_fixture (label text, other text);
        CREATE INDEX risk_second_key ON risk_fixture (other, label);
        CREATE INDEX risk_unrelated_partial ON risk_fixture (other) WHERE other IS NOT NULL;
        CREATE TABLE computed_update_outbox (next_run_at timestamptz);
        CREATE TABLE computed_update_run_history (
          base_id text, seed_table_id text, run_id text, source_changed_at timestamptz,
          source_field_ids text[], seed_record_count integer, change_type text, completed_at timestamptz
        );
        CREATE INDEX ON computed_update_run_history (base_id, completed_at);
      `);
      await expect(readFieldRiskIndexCoverage(db, table, ['label'])).resolves.toBe(false);
      await pglite.exec(
        'CREATE INDEX risk_partial_label ON risk_fixture (label) WHERE other IS NOT NULL'
      );
      await expect(readFieldRiskIndexCoverage(db, table, ['label'])).resolves.toBeUndefined();
      await pglite.exec('CREATE INDEX risk_label ON risk_fixture (label)');
      await expect(readFieldRiskIndexCoverage(db, table, ['label'])).resolves.toBe(true);
      const insertRuns = async (field: FieldId, count: number, distinct: boolean) => {
        await pglite.query(
          `
          INSERT INTO computed_update_run_history
          SELECT $1, $2, CASE WHEN $3 THEN $4 || i::text ELSE $4 END,
            statement_timestamp(), ARRAY[$4::text], 1, 'seed', statement_timestamp()
          FROM generate_series(1, $5::int) i
        `,
          [baseId.toString(), tableId.toString(), distinct, field.toString(), count]
        );
      };
      const required = new Set([label.id().toString()]);
      await insertRuns(key.id(), 15, true);
      await insertRuns(label.id(), 15, false);
      await expect(readFrequentFieldWrites(db, table, required)).resolves.toBe(false);
      await insertRuns(label.id(), 10, true);
      await expect(readFrequentFieldWrites(db, table, required)).resolves.toBe(true);
    } finally {
      await db.destroy();
    }
  });
});
