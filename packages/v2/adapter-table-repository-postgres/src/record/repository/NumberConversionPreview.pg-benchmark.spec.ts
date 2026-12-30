import { createV2PostgresDb } from '@teable/v2-adapter-db-postgres-pg';
import { NumberFormatting } from '@teable/v2-core';
import { sql } from 'kysely';
import { expect, it } from 'vitest';

import { textToNumberSql } from '../../schema/visitors/FieldTypeConversionVisitor';
import type { DynamicDB } from '../query-builder';

it('measures number preview parsing by cardinality on native PostgreSQL', async () => {
  const connectionString = process.env.FORMULA_PLAN_DATABASE_URL;
  if (!connectionString) throw new Error('FORMULA_PLAN_DATABASE_URL is required');
  const db = await createV2PostgresDb<DynamicDB>({ pg: { connectionString, pool: { max: 1 } } });
  const converted = sql.raw(textToNumberSql('original', NumberFormatting.default()));
  const preview = sql<{ cleared: string }>`
    SELECT sum(n) FILTER (WHERE original <> '' AND (${converted}) IS NULL) AS cleared
    FROM (SELECT original, count(*) AS n FROM amounts GROUP BY original) AS inputs`;
  try {
    await sql`CREATE TEMP TABLE amounts (original text NOT NULL)`.execute(db);
    const measure = async (
      distinct: number,
      invalid: number,
      shape = 'plain',
      value = sql`amount`
    ) => {
      const validKinds = Math.min(distinct - 1, 20000 - invalid);
      await sql`TRUNCATE pg_temp.amounts`.execute(db);
      await sql`INSERT INTO amounts SELECT CASE
        WHEN ${invalid} = 20000 THEN repeat('not an amount ', 20) || i::text
        WHEN i > ${20000 - invalid} THEN (i % ${distinct - validKinds})::text || 'abc'
        ELSE ${value} END
        FROM (SELECT i, to_char(1001 + i % ${Math.max(1, validKinds)}, 'FM99,999.00') AS amount
          FROM generate_series(1, 20000) i) AS inputs`.execute(db);
      await sql`ANALYZE amounts`.execute(db);
      const samples = [];
      for (let run = 0; run < 4; run++) {
        const start = performance.now();
        const { rows } = await preview.execute(db);
        if (run) samples.push(performance.now() - start);
        expect(Number(rows[0]!.cleared)).toBe(invalid);
      }
      const { rows } = await sql<{ cardinality: string; lost: string }>`
        SELECT count(DISTINCT original) AS cardinality,
          count(*) FILTER (WHERE (${converted}) IS NULL) AS lost FROM amounts`.execute(db);
      expect(Number(rows[0]!.lost)).toBe(invalid);
      expect(Number(rows[0]!.cardinality)).toBe(distinct);
      const medianMs = samples.sort((a, b) => a - b)[1]!;
      console.info({ distinct, invalid, shape, medianMs });
      return medianMs;
    };
    for (const distinct of [2, 1100, 20000]) {
      const plain = await measure(distinct, 100);
      await measure(distinct, 18000);
      if (distinct !== 20000) continue;
      await measure(distinct, 20000, 'long text');
      // Compare like-for-like on the same runner. Capture replacement took over 10x plain.
      for (const [shape, value] of [
        ['prefix', sql`'$' || amount`],
        ['suffix', sql`amount || ' USD'`],
        ['signed', sql`'-$' || amount`],
        ['percent', sql`amount || '%'`],
        ['mixed', sql`CASE WHEN i % 2 = 0 THEN '$' || amount ELSE amount END`],
      ] as const) {
        expect(await measure(distinct, 100, shape, value), shape).toBeLessThan(plain * 6);
      }
    }
  } finally {
    await db.destroy();
  }
});
