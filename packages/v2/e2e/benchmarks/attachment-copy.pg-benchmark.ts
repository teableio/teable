import { appendFileSync } from 'node:fs';
import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { getSharedTestContext } from '../src/shared/globalTestContext';

it('measures v2 copies of 100,000 records containing 300,000 attachment items', async () => {
  const ctx = await getSharedTestContext({ dbMode: 'postgres' });
  const table = await ctx.createTable({
    baseId: ctx.baseId,
    name: 'Attachment scale',
    fields: [
      { type: 'singleLineText', name: 'Title', isPrimary: true },
      { type: 'attachment', name: 'Files' },
    ],
  });
  const files = table.fields.find((field) => field.name === 'Files')!.id;
  const db = ctx.testContainer.dataDb;
  const storage = await sql<{ name: string; column: string }>`
    select t.db_table_name as name, f.db_field_name as column from table_meta t
    join field f on f.table_id = t.id where t.id = ${table.id} and f.id = ${files}
  `.execute(ctx.testContainer.metaDb);
  const target = sql.table(storage.rows[0]!.name);
  const column = sql.id(storage.rows[0]!.column);
  await sql`
    insert into ${target} (__id, __created_by, __version, ${column})
    select 'rec' || lpad(n::text,16,'0'), ${ctx.testUser.id}, 1,
           (select jsonb_agg(jsonb_build_object('id','act' || lpad((3*n+j)::text,16,'0'),
                   'token','tok' || (3*n+j), 'name','test.txt', 'mimetype','text/plain', 'size',1))
            from generate_series(1,3) as j)
    from generate_series(1,100000) as n
  `.execute(db);
  await sql`
    insert into attachments_table (id,attachment_id,token,name,table_id,record_id,field_id,created_by)
    select 'attt' || (item->>'id'), item->>'id', item->>'token', item->>'name',
           ${table.id}, __id, ${files}, ${ctx.testUser.id}
    from ${target} cross join lateral jsonb_array_elements(${column}) as item
  `.execute(db);
  const count = async (tableId: string, fieldId: string) =>
    (
      await sql<{ n: number }>`select count(*)::int as n from attachments_table
      where table_id = ${tableId} and field_id = ${fieldId}`.execute(db)
    ).rows[0]!.n;
  expect(await count(table.id, files)).toBe(300000);
  const started = performance.now();
  const tableCopy = await ctx.duplicateTable({
    baseId: ctx.baseId,
    tableId: table.id,
    name: 'Table copy',
    includeRecords: true,
  });
  const tableMs = performance.now() - started;
  const fieldStarted = performance.now();
  const response = await fetch(`${ctx.baseUrl}/tables/duplicateField`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseId: ctx.baseId,
      tableId: table.id,
      fieldId: files,
      includeRecordValues: true,
    }),
  });
  const fieldCopy = await response.json();
  const fieldMs = performance.now() - fieldStarted;
  expect(response.status).toBe(200);
  expect(fieldCopy.ok).toBe(true);
  const fieldRefs = await count(table.id, fieldCopy.data.newFieldId);
  const tableRefs = await count(tableCopy.table.id, tableCopy.fieldIdMap[files]!);
  const summary = `field ${fieldMs.toFixed(0)} ms (${fieldRefs} refs), table ${tableMs.toFixed(0)} ms (${tableRefs} refs)`;
  console.info(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n\n`);
  if (process.env.ATTACHMENT_COPY_REVISION === 'candidate') {
    expect([fieldRefs, tableRefs]).toEqual([300000, 300000]);
  }
}, 300000);
