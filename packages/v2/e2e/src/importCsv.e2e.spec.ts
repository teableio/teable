/* eslint-disable @typescript-eslint/naming-convention */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createV2HttpClient } from '@teable/v2-contract-http-client';
import { domainError, v2CoreTokens, type ITableRepository } from '@teable/v2-core';
import { sql } from 'kysely';
import { err } from 'neverthrow';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

const startChunkedCsvServer = async (
  chunks: string[]
): Promise<{ url: string; close: () => Promise<void> }> => {
  const server = createServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
    for (const chunk of chunks) {
      res.write(chunk);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/import.csv`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
};

describe('v2 http importCsv (e2e)', () => {
  let ctx: SharedTestContext;

  // 模拟 CSV 数据
  const simpleCsv = `Name,Age,City
Alice,25,Beijing
Bob,30,Shanghai
Charlie,35,Guangzhou`;

  const csvWithSpecialChars = `Name,Description,Price
"Product A","A great product, with features",100
"Product ""B""","Contains ""quotes""",200
"Product C","Has
newlines",300`;

  const csvWithEmptyFields = `Name,Email,Phone
John,john@example.com,
Jane,,555-1234
,bob@example.com,555-5678`;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  it('imports simple CSV via fetch', async () => {
    const result = await ctx.importCsv({
      baseId: ctx.baseId,
      csvData: simpleCsv,
      tableName: 'Simple Import',
    });

    // 验证表结构
    expect(result.table.name).toBe('Simple Import');
    expect(result.table.baseId).toBe(ctx.baseId);
    expect(result.table.fields).toHaveLength(3);
    expect(result.table.fields.map((f) => f.name)).toEqual(['Name', 'Age', 'City']);
    expect(result.table.fields.map((f) => f.type)).toEqual([
      'singleLineText',
      'number',
      'singleLineText',
    ]);

    // 验证导入的记录数
    expect(result.totalImported).toBe(3);
    expect(result.diagnostics).toBeUndefined();

    // 验证事件
    expect(result.events.some((e) => e.name === 'TableCreated')).toBe(true);
  });

  it('T16761 preserves scientific notation across CSV import, paste and API typecast', async () => {
    const { table } = await ctx.importCsv({
      baseId: ctx.baseId,
      csvData: 'Sample,Reading\nS1,1.5E+06\nS2,2.5E-03\nS3,-1E5\nS4,42',
      tableName: 'Scientific readings',
    });
    const reading = table.fields[1];
    expect(reading).toMatchObject({ name: 'Reading', type: 'number' });
    const readValues = async () => {
      const records = await ctx.listRecords(table.id);
      return records.map((record) => record.fields[reading.id]);
    };
    expect(await readValues()).toEqual([1500000, 0.0025, -100000, 42]);

    await ctx.paste({
      tableId: table.id,
      viewId: table.views[0].id,
      ranges: [
        [1, 0],
        [1, 3],
      ],
      content: [['1E3'], ['-1E5'], ['2.5e-03'], ['1.5E+06']],
      typecast: true,
    });
    const pasted = [1000, -100000, 0.0025, 1500000];
    expect(await readValues()).toEqual(pasted);

    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });
    const result = await client.tables.createRecords({
      tableId: table.id,
      typecast: true,
      records: ['1.5E+06', '2.5E-03', '-1E5', '42', '1e+', '1e999'].map((value) => ({
        fields: { [reading.id]: value },
      })),
    });
    expect(result.ok).toBe(true);
    expect(await readValues()).toEqual([...pasted, 1500000, 0.0025, -100000, 42, null, null]);
  });

  it('T16761 keeps quantities with separated units when pasting over populated numbers', async () => {
    const inputs = [
      ['10 e-bikes', 10],
      ['10 e\u2011bikes', 10],
      ['10 e bikes', 10],
      ['3 e mails', 3],
      ['1 e+', 1],
      ['1.5 E+06', null],
      ['1E 3', null],
      ['1.5E+06 kg', null],
      ['3 e-mails', 3],
      ['123 e-books', 123],
      ['116.4 E', 116.4],
      ['12e', null],
      ['1e+', null],
      ['1e2e3', null],
      ['1e309', null],
      ['1,00e2', null],
      ['1ee3', null],
      ['1EE+3', null],
      ['1ee-2', null],
      ['1,000e2', 100000],
    ] as const;
    const { table } = await ctx.importCsv({
      baseId: ctx.baseId,
      csvData: ['Sample,Quantity', ...inputs.map((_, i) => `S${i},71`)].join('\n'),
      tableName: 'Quantity overwrite',
    });
    const quantity = table.fields[1];
    expect(quantity.type).toBe('number');
    const readValues = async () =>
      (await ctx.listRecords(table.id)).map((record) => record.fields[quantity.id]);
    expect(await readValues()).toEqual(inputs.map(() => 71));
    await ctx.paste({
      tableId: table.id,
      viewId: table.views[0].id,
      ranges: [
        [1, 0],
        [1, inputs.length - 1],
      ],
      content: inputs.map(([input]) => [input]),
      typecast: true,
    });
    expect(await readValues()).toEqual(inputs.map(([, expected]) => expected));
  });

  it('rolls back the CSV rows when publication fails inside the shared transaction', async () => {
    const repository = ctx.testContainer.container.resolve<ITableRepository>(
      v2CoreTokens.tableRepository
    );
    const setState = repository.setProvisionState!.bind(repository);
    const fault = vi.spyOn(repository, 'setProvisionState');
    const tableName = 'T8768 publication rollback';
    let tableId: string | undefined;
    fault.mockImplementation((context, table, state, operation) => {
      if (table.name().toString() === tableName && state === 'ready') {
        tableId = table.id().toString();
        return Promise.resolve(err(domainError.infrastructure({ message: 'publication failed' })));
      }
      return setState(context, table, state, operation);
    });
    try {
      await expect(
        ctx.importCsv({ baseId: ctx.baseId, csvData: simpleCsv, tableName })
      ).rejects.toThrow('publication failed');
    } finally {
      fault.mockRestore();
    }
    expect(tableId).toBeDefined();
    const { rows } = await sql<{ relation: string | null }>`
      SELECT to_regclass(format('%I.%I', ${ctx.baseId}::text, ${tableId}::text))::text AS relation
    `.execute(ctx.testContainer.db);
    expect(rows[0]?.relation).toBeNull();
    expect((await ctx.listTables({ q: tableName })).map((table) => table.id)).not.toContain(
      tableId
    );
  });

  it('imports CSV via orpc client', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: simpleCsv,
      tableName: 'Client Import',
      batchSize: 100,
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.name).toBe('Client Import');
    expect(body.data.table.fields).toHaveLength(3);
    expect(body.data.totalImported).toBe(3);
  });

  it('imports CSV with special characters (quotes, commas)', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: csvWithSpecialChars,
      tableName: 'Special Chars Import',
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.name).toBe('Special Chars Import');
    expect(body.data.table.fields).toHaveLength(3);
    expect(body.data.table.fields.map((f) => f.name)).toEqual(['Name', 'Description', 'Price']);
    expect(body.data.totalImported).toBe(3);
  });

  it('imports CSV with empty fields', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: csvWithEmptyFields,
      tableName: 'Empty Fields Import',
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.name).toBe('Empty Fields Import');
    expect(body.data.table.fields).toHaveLength(3);
    expect(body.data.totalImported).toBe(3);
  });

  it('T5412 imports the first CSV row as data when first-row headers are disabled', async () => {
    const body = await ctx.importCsv({
      baseId: ctx.baseId,
      csvData: [
        '数据首列A,12,true,2024-04-01,"这行不是表头"',
        '数据首列B,15,false,2024-04-02,关闭第一行为表头时应保留第一行',
        '数据首列C,,true,,空数字和空日期',
      ].join('\n'),
      tableName: 'T5412 No Header Import',
      useFirstRowAsHeader: false,
      columns: [
        { name: 'Field 1', sourceColumnIndex: 0, type: 'singleLineText' },
        { name: 'Field 2', sourceColumnIndex: 1, type: 'number' },
        { name: 'Field 3', sourceColumnIndex: 2, type: 'checkbox' },
        { name: 'Field 4', sourceColumnIndex: 3, type: 'date' },
        { name: 'Field 5', sourceColumnIndex: 4, type: 'singleLineText' },
      ],
    });

    expect(body.table.fields.map((field) => field.name)).toEqual([
      'Field 1',
      'Field 2',
      'Field 3',
      'Field 4',
      'Field 5',
    ]);
    expect(body.totalImported).toBe(3);

    const field1Id = body.table.fields.find((field) => field.name === 'Field 1')!.id;
    const records = await ctx.listRecords(body.table.id, { limit: 10 });

    expect(records.map((record) => record.fields[field1Id])).toEqual([
      '数据首列A',
      '数据首列B',
      '数据首列C',
    ]);
  });
  it.each([true, false])(
    'reports bad dates in a new table with headers=%s and retains the tail',
    async (useFirstRowAsHeader) => {
      const rows = Array.from(
        { length: 605 },
        (_, index) =>
          `event ${index},${index < 104 || index === 500 ? '+010000-01-01T00:00:00.000Z' : '2025-04-01'}`
      );
      const result = await ctx.importCsv({
        baseId: ctx.baseId,
        tableName: `New table invalid dates ${useFirstRowAsHeader}`,
        csvData: (useFirstRowAsHeader ? ['Event,Date', ...rows] : rows).join('\n'),
        useFirstRowAsHeader,
        batchSize: 500,
        columns: [
          { name: 'Event', sourceColumnIndex: 0, type: 'singleLineText' },
          { name: 'Date', sourceColumnIndex: 1, type: 'date' },
        ],
      });
      expect(result.totalImported).toBe(605);
      expect(result.diagnostics).toMatchObject({ invalidDateCells: 105, skippedRows: 0 });
      expect(result.diagnostics!.samples).toHaveLength(100);
      expect(result.diagnostics!.samples[0]).toMatchObject({
        rowNumber: useFirstRowAsHeader ? 2 : 1,
        reason: 'invalidDate',
      });
      const eventFieldId = result.table.fields.find((field) => field.name === 'Event')!.id;
      const dateFieldId = result.table.fields.find((field) => field.name === 'Date')!.id;
      const records = await ctx.listRecords(result.table.id, { limit: 1000 });
      expect(records).toHaveLength(605);
      expect(
        records.find((record) => record.fields[eventFieldId] === 'event 0')!.fields[dateFieldId] ??
          null
      ).toBeNull();
      expect(
        records.find((record) => record.fields[eventFieldId] === 'event 604')!.fields[dateFieldId]
      ).toBe('2025-04-01T00:00:00.000Z');
    }
  );

  it('auto-generates table name when not provided', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: simpleCsv,
      // tableName is optional
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    // 应该自动生成一个表名 (Import_YYYYMMDDHHMMSS 格式)
    expect(body.data.table.name).toMatch(/^Import_\d{8}T\d{6}$/);
    expect(body.data.totalImported).toBe(3);
  });

  it('imports large CSV with batching', async () => {
    // 生成 1000 行的 CSV
    const headers = 'ID,Name,Value';
    const rows = Array.from({ length: 1000 }, (_, i) => `${i + 1},Item ${i + 1},${i * 10}`);
    const largeCsv = [headers, ...rows].join('\n');

    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: largeCsv,
      tableName: 'Large Import',
      batchSize: 100, // 每批 100 条
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.name).toBe('Large Import');
    expect(body.data.table.fields).toHaveLength(3);
    expect(body.data.totalImported).toBe(1000);
  });

  it('imports chunked CSV URL data without treating later rows as headers', async () => {
    const headers =
      'Title,Description,Status,Priority,Tags,Amount,Quantity,Start Date,Due Date,Active,Score,Owner Text,Notes,Category,Labels,External ID,Source,Percent,Approved,Comment';
    const statuses = ['T', 'D', 'N'];
    const tagPairs = ['A, B', 'B, C', 'C, D', 'D, A'];
    const rows = Array.from({ length: 1000 }, (_, i) => {
      const rowNumber = i + 1;
      const startDate = new Date(Date.UTC(2026, 0, rowNumber)).toISOString().slice(0, 10);
      return [
        `R${rowNumber}`,
        '',
        statuses[i % statuses.length],
        '',
        `"${tagPairs[i % tagPairs.length]}"`,
        String(rowNumber % 10),
        '',
        startDate,
        '',
        rowNumber % 2 ? 'true' : '',
        String((i % 5) + 1),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ].join(',');
    });
    const chunks = [
      `${headers}\n${rows.slice(0, 363).join('\n')}\n`,
      `${rows.slice(363, 700).join('\n')}\n`,
      rows.slice(700).join('\n'),
    ];
    const csvServer = await startChunkedCsvServer(chunks);

    try {
      const body = await ctx.importCsv({
        baseId: ctx.baseId,
        csvUrl: csvServer.url,
        tableName: 'Chunked URL Import',
        batchSize: 100,
      });

      expect(body.table.name).toBe('Chunked URL Import');
      expect(body.table.fields).toHaveLength(20);
      expect(body.totalImported).toBe(1000);

      const titleFieldId = body.table.fields.find((field) => field.name === 'Title')!.id;
      const tagsFieldId = body.table.fields.find((field) => field.name === 'Tags')!.id;
      const amountFieldId = body.table.fields.find((field) => field.name === 'Amount')!.id;
      const records = await ctx.listRecords(body.table.id, { limit: 1000 });
      const recordsByTitle = new Map(
        records.map((record) => [record.fields[titleFieldId], record])
      );

      expect(records).toHaveLength(1000);
      expect(recordsByTitle.size).toBe(1000);
      expect(recordsByTitle.get('R1')?.fields[amountFieldId]).toBe(1);
      expect(recordsByTitle.get('R364')?.fields[tagsFieldId]).toBe('D, A');
      expect(recordsByTitle.get('R1000')?.fields[amountFieldId]).toBe(0);
    } finally {
      await csvServer.close();
    }
  });

  it('returns 504 for a cut create-table CSV source without leaving a table', async () => {
    const tableName = 'Cut URL Import';
    const payload = `Title,Note\n${Array.from(
      { length: 25_000 },
      (_, index) => `row-${index},${'x'.repeat(40)}`
    ).join('\n')}\n`;
    const delivered = payload.slice(0, 1_200_000);
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
      res.write(delivered, () => {
        setTimeout(() => res.destroy(new Error('source cut')), 10);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`${ctx.baseUrl}/tables/importCsv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          csvUrl: `http://127.0.0.1:${port}/import.csv`,
          tableName,
        }),
      });

      expect(response.status).toBe(504);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: {
          code: 'csv.source_interrupted',
          details: { retryable: true, maxBytes: 512 * 1024 * 1024 },
        },
      });
      expect(
        (await ctx.listTables({ q: tableName })).some((table) => table.name === tableName)
      ).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 60_000);

  it('returns 400 for empty CSV', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    try {
      await client.tables.importCsv({
        baseId: ctx.baseId,
        csvData: '',
        tableName: 'Empty CSV',
      });
      expect.fail('Should have thrown an error');
    } catch (error) {
      expect(error).toBeDefined();
    }
  });

  it('returns 400 for CSV with only headers', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    try {
      await client.tables.importCsv({
        baseId: ctx.baseId,
        csvData: 'Name,Age,City',
        tableName: 'Headers Only',
      });
      // 如果没有抛出错误，测试失败
      expect.fail('Should have thrown an error');
    } catch (error) {
      // 预期会抛出错误
      expect(error).toBeDefined();
    }
  });

  it('creates first column as primary field', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: simpleCsv,
      tableName: 'Primary Field Test',
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    const primaryField = body.data.table.fields.find((f) => f.isPrimary);
    expect(primaryField).toBeDefined();
    expect(primaryField?.name).toBe('Name'); // 第一列应该是主键
  });

  it('creates default grid view', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.importCsv({
      baseId: ctx.baseId,
      csvData: simpleCsv,
      tableName: 'View Test',
    });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.views.length).toBeGreaterThan(0);
    expect(body.data.table.views[0].type).toBe('grid');
  });

  it('T6720 T6711 closes cleaned-up CSV import schema operations as dead instead of leaving them pending', async () => {
    const tableName = 'T6720 Csv Import Cleanup';
    await expect(
      ctx.importCsv({
        baseId: ctx.baseId,
        csvData: 'Name,Age\nAlice,25\nBob,30',
        tableName,
        maxRowCount: 1,
      })
    ).rejects.toThrow(/Failed to import csv/);

    const tables = await ctx.listTables({ q: tableName });
    expect(tables.some((table) => table.name === tableName)).toBe(false);

    const operations = await sql<{
      status: string;
      last_error: string | null;
      payload: { source?: string } | null;
    }>`
      SELECT status, last_error, payload
      FROM schema_operation
      WHERE base_id = ${ctx.baseId}
        AND type = 'table.import'
        AND last_error LIKE 'Exceed max row limit:%'
      ORDER BY created_time DESC
      LIMIT 5
    `.execute(ctx.testContainer.db);

    expect(operations.rows.length).toBeGreaterThan(0);
    expect(operations.rows.every((row) => row.status === 'dead')).toBe(true);
    expect(operations.rows.every((row) => row.payload?.source === 'csv')).toBe(true);
    expect(operations.rows.every((row) => row.status !== 'pending' && row.status !== 'error')).toBe(
      true
    );
  });
});
