import {
  BaseId,
  CellValueMultiplicity,
  CellValueType,
  FieldId,
  FieldName,
  FormulaExpression,
  TableId,
  createFormulaField,
  createSingleLineTextField,
  type Field,
  type Table,
} from '@teable/v2-core';
import { ok } from 'neverthrow';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  createPGliteDb,
  type PGliteTestDb,
} from '../../schema/visitors/__tests__/helpers/createPGliteDb';
import { computedFieldFingerprint } from './ComputedFieldFingerprint';
import { readFieldDuration } from './FieldDurationEstimate';

const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
const tableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
const fieldId = FieldId.create(`fld${'c'.repeat(16)}`)._unsafeUnwrap();
const formula = (expression: string) =>
  createFormulaField({
    id: fieldId,
    name: FieldName.create('Total')._unsafeUnwrap(),
    expression: FormulaExpression.create(expression)._unsafeUnwrap(),
    resultType: {
      cellValueType: CellValueType.number(),
      isMultipleCellValue: CellValueMultiplicity.single(),
    },
  })._unsafeUnwrap();
const field = formula('1 + 1');
const calculationFingerprint = computedFieldFingerprint(field);
const makeTable = (fields: readonly Field[]) =>
  ({
    baseId: () => baseId,
    id: () => tableId,
    getField: (predicate: (item: Field) => boolean) => ok(fields.find(predicate)),
  }) as unknown as Table;
const table = makeTable([field]);

const batch = (computed: number, elapsedMs: number) => ({
  fieldId: fieldId.toString(),
  computed,
  elapsedMs,
  fullScan: true,
  changed: null,
  requeued: 0,
  calculationFingerprint,
});

describe('field backfill duration', () => {
  let setup: PGliteTestDb;

  beforeAll(async () => {
    setup = await createPGliteDb();
    await setup.pglite.exec(`
      CREATE SCHEMA routed;
      CREATE SCHEMA routed_meta;
      CREATE TABLE routed.base (id text PRIMARY KEY, space_id text);
      CREATE TABLE routed_meta.base (id text PRIMARY KEY, space_id text);
      INSERT INTO routed.base VALUES ('${baseId.toString()}', 'host-space');
      CREATE TABLE routed.computed_update_outbox (
        base_id text, seed_table_id text, status text, next_run_at timestamp(3)
      );
      CREATE INDEX ON routed.computed_update_outbox (base_id, seed_table_id);
      CREATE TABLE routed.computed_update_pause_scope (
        scope_type text, scope_id text, resume_at timestamp(3)
      );
      CREATE TABLE routed.computed_update_run_history (
        base_id text, seed_table_id text, change_type text, outcome text, attempts integer,
        affected_table_ids text[], affected_field_ids text[], steps jsonb, edges jsonb,
        started_at timestamp(3), completed_at timestamp(3)
      );
      CREATE INDEX ON routed.computed_update_run_history (base_id, completed_at);
      SET TIME ZONE INTERVAL '+14:00' HOUR TO MINUTE;
    `);
  });

  beforeEach(async () => {
    await setup.pglite.exec(`
      TRUNCATE routed.computed_update_outbox, routed.computed_update_run_history,
        routed.computed_update_pause_scope, routed_meta.base;
    `);
  });

  afterAll(async () => {
    await setup?.db.destroy();
  });

  const read = (rows = 1_001, target = table, metaDb?: PGliteTestDb['db']) =>
    readFieldDuration(setup.db.withSchema('routed'), target, field, rows, metaDb);

  const addBatches = (
    costs: readonly unknown[],
    options: {
      base?: string;
      table?: string;
      field?: string;
      changeType?: string;
      minutesAgo?: number;
    } = {}
  ) => {
    const targetTable = options.table ?? tableId.toString();
    const targetField = options.field ?? fieldId.toString();
    const steps = costs.map((cost) => [
      { tableId: targetTable, fieldIds: [targetField], level: 0, cost: [cost] },
    ]);
    return setup.pglite.query(
      `INSERT INTO routed.computed_update_run_history
       SELECT $1, $2, $3, 'succeeded', 0, ARRAY[$2::text], ARRAY[$4::text], sample.steps, '[]'::jsonb,
         clock.completed_at - interval '1 second', clock.completed_at
       FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS sample(steps, ordinal)
       CROSS JOIN LATERAL (SELECT (statement_timestamp() AT TIME ZONE 'UTC')
         - $6::int * interval '1 minute' - sample.ordinal * interval '1 second' AS completed_at
       ) AS clock`,
      [
        options.base ?? baseId.toString(),
        targetTable,
        options.changeType ?? 'field-backfill',
        targetField,
        JSON.stringify(steps),
        options.minutesAgo ?? 1,
      ]
    );
  };

  const addMeasuredBatches = () => addBatches([batch(500, 125), batch(500, 250), batch(500, 100)]);

  it('projects measured host recalculation time from singleton batches in the routed database', async () => {
    await addMeasuredBatches();
    await addBatches([batch(500, 800)], { minutesAgo: 2 * 24 * 60 });
    await addBatches([batch(500, 800)], { minutesAgo: -5 });
    await addBatches([batch(500, 800)], { base: 'other-base' });
    await addBatches([batch(500, 800)], { table: 'other-table' });
    await addBatches([batch(500, 800)], { field: 'other-field' });
    await addBatches([batch(500, 800)], { changeType: 'update' });
    await expect(read()).resolves.toEqual({ min: 200, max: 501 });
  });

  it('requires enough current-definition samples and ignores old and mismatched evidence', async () => {
    const previousField = formula('1 + 2');
    await addBatches([
      batch(500, 125),
      batch(500, 250),
      { ...batch(500, 900), calculationFingerprint: computedFieldFingerprint(previousField) },
      { ...batch(500, 900), calculationFingerprint: undefined },
    ]);
    await expect(read()).resolves.toBeUndefined();
    await addBatches([batch(500, 900)], { minutesAgo: 2 * 24 * 60 });
    await expect(read()).resolves.toBeUndefined();
    await addBatches([batch(500, 100)]);
    await expect(read()).resolves.toEqual({ min: 200, max: 501 });
  });

  it('requires enough measured batches and a field belonging to the table', async () => {
    await expect(read()).resolves.toBeUndefined();
    await addBatches([batch(500, 125), batch(500, 250)]);
    await expect(read()).resolves.toBeUndefined();
    await addBatches([batch(500, 100)]);
    await expect(read(1_001, makeTable([]))).resolves.toBeUndefined();
  });

  it('omits duration when the field identifier belongs to a different field type', async () => {
    const otherType = createSingleLineTextField({
      id: fieldId,
      name: field.name(),
    })._unsafeUnwrap();
    await addMeasuredBatches();
    await expect(read(1_001, makeTable([otherType]))).resolves.toBeUndefined();
  });

  it.each([
    { ...batch(500, 100), elapsedMs: null },
    batch(500, 0),
    batch(499.5, 100),
    { ...batch(500, 100), fullScan: false },
    { ...batch(500, 100), fieldId: 'other-field' },
  ])('omits duration when recent measurements are incomplete or invalid (%o)', async (cost) => {
    await addBatches([batch(500, 125), batch(500, 250), cost]);
    await expect(read()).resolves.toBeUndefined();
  });

  it('omits duration for a measurement with no attempt start', async () => {
    await addMeasuredBatches();
    await setup.pglite.exec('UPDATE routed.computed_update_run_history SET started_at = NULL');
    await expect(read()).resolves.toBeUndefined();
  });

  it('rejects cost apportioned across multiple fields', async () => {
    await addMeasuredBatches();
    await setup.pglite.query(
      `UPDATE routed.computed_update_run_history
       SET affected_field_ids = affected_field_ids || ARRAY['other-field'],
           steps = jsonb_set(steps, '{0,fieldIds}', (steps #> '{0,fieldIds}') || '["other-field"]')`
    );
    await expect(read()).resolves.toBeUndefined();
  });

  it.each(['pending', 'processing'])(
    'omits duration while the base has %s work',
    async (status) => {
      await addMeasuredBatches();
      await setup.pglite.query(
        `INSERT INTO routed.computed_update_outbox (base_id, seed_table_id, status)
       VALUES ('other-base', 'other-table', $1)`,
        [status]
      );
      await expect(read()).resolves.toEqual({ min: 200, max: 501 });
      await setup.pglite.query(
        `INSERT INTO routed.computed_update_outbox (base_id, seed_table_id, status)
       VALUES ($1, 'other-table', $2)`,
        [baseId.toString(), status]
      );
      await expect(read()).resolves.toBeUndefined();
    }
  );

  it.each([
    ['field', fieldId.toString()],
    ['table', tableId.toString()],
    ['base', baseId.toString()],
    ['space', 'host-space'],
  ])('omits duration while the %s scope is paused', async (scope, id) => {
    await addMeasuredBatches();
    await setup.pglite.query(
      `INSERT INTO routed.computed_update_pause_scope (scope_type, scope_id, resume_at)
       VALUES ($1, $2, (statement_timestamp() AT TIME ZONE 'UTC') + interval '1 hour')`,
      [scope, id]
    );
    await expect(read()).resolves.toBeUndefined();
    await setup.pglite.exec('UPDATE routed.computed_update_pause_scope SET resume_at = NULL');
    await expect(read()).resolves.toBeUndefined();
    await setup.pglite.exec(
      `UPDATE routed.computed_update_pause_scope
       SET resume_at = (statement_timestamp() AT TIME ZONE 'UTC') - interval '1 hour'`
    );
    await expect(read()).resolves.toEqual({ min: 200, max: 501 });
  });

  it('keeps the estimate when only unrelated scopes are paused', async () => {
    await addMeasuredBatches();
    await setup.pglite.exec(`
      INSERT INTO routed.computed_update_pause_scope (scope_type, scope_id)
      VALUES ('field', 'other-field'), ('table', 'other-table'), ('base', 'other-base'),
        ('space', 'other-space')
    `);
    await expect(read()).resolves.toEqual({ min: 200, max: 501 });
  });

  it('uses the routed metadata to check space pauses and omits unknown pause status', async () => {
    await addMeasuredBatches();
    const metaDb = setup.db.withSchema('routed_meta');
    await setup.pglite.query('INSERT INTO routed_meta.base VALUES ($1, $2)', [
      baseId.toString(),
      'routed-space',
    ]);
    await setup.pglite.exec(`
      INSERT INTO routed.computed_update_pause_scope (scope_type, scope_id)
      VALUES ('space', 'other-space')
    `);
    await expect(read(1_001, table, metaDb)).resolves.toEqual({ min: 200, max: 501 });
    await setup.pglite.exec(
      `UPDATE routed.computed_update_pause_scope SET scope_id = 'routed-space'`
    );
    await expect(read()).resolves.toEqual({ min: 200, max: 501 });
    await expect(read(1_001, table, metaDb)).resolves.toBeUndefined();
    await setup.pglite.exec(
      `UPDATE routed.computed_update_pause_scope SET scope_id = 'other-space'`
    );
    await setup.pglite.exec('TRUNCATE routed_meta.base');
    await expect(read(1_001, table, metaDb)).resolves.toBeUndefined();
    await setup.pglite.exec('TRUNCATE routed.computed_update_pause_scope');
    await expect(read(1_001, table, metaDb)).resolves.toEqual({ min: 200, max: 501 });
  });

  it('omits duration when newer base activity crowds the matching batches out of the sample', async () => {
    await addBatches([batch(500, 125), batch(500, 250), batch(500, 100)], { minutesAgo: 10 });
    await addBatches(
      Array.from({ length: 256 }, () => batch(500, 100)),
      { table: 'other-table' }
    );
    await expect(read()).resolves.toBeUndefined();
  });

  it('omits ranges beyond safe integer precision', async () => {
    await addBatches([batch(1, 2), batch(1, 3), batch(1, 4)]);
    await expect(read(Number.MAX_SAFE_INTEGER)).resolves.toBeUndefined();
  });
});
