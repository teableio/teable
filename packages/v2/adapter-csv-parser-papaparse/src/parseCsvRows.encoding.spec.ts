import { expect, it, vi } from 'vitest';
import { parseCsvRows } from './parseCsvRows';

const readStagedRows = async (body: string | Uint8Array<ArrayBuffer>) => {
  const rows = [];
  for await (const row of parseCsvRows(
    { type: 'url', url: 'https://example.com/sample.csv' },
    { fetchFn: vi.fn().mockResolvedValue(new Response(body)) }
  )) {
    rows.push(row);
  }
  return rows;
};

it.each([
  {
    description: 'its first multibyte character crosses the sample boundary',
    asciiLength: 64 * 1024 - 1,
    suffix: 'é',
  },
  { description: 'its only non-ASCII character is an emoji', asciiLength: 100, suffix: '😀' },
])('preserves UTF-8 without a BOM when $description', async ({ asciiLength, suffix }) => {
  const prefix = 'Name,Note\nAlice,';
  const note = `${'a'.repeat(asciiLength - prefix.length)}${suffix}`;
  expect(await readStagedRows(`${prefix}${note}\n`)).toEqual([
    ['Name', 'Note'],
    ['Alice', note],
  ]);
});

it.each(['', '\n'])(
  'preserves a Windows-1252 character at the sample boundary with trailing bytes %j',
  async (trailer) => {
    const prefix = 'Name,Note\nAlice,';
    const padding = 'a'.repeat(64 * 1024 - prefix.length - 1);
    const file = Buffer.from(`${prefix}${padding}é${trailer}`, 'latin1');
    expect(await readStagedRows(file)).toEqual([
      ['Name', 'Note'],
      ['Alice', `${padding}é`],
    ]);
  }
);

it('preserves a GB2312 character split at the end of the encoding sample', async () => {
  const fixture = Buffer.from(
    'z9/Ct8P7s8Ys1MvQ0Mv+usUstdjQzg0K0Om5ubzXz98sMDAxLMa9tdgNCtDpubnS0s/fLDAwMizH8MHqDQo=',
    'base64'
  );
  const prefix = Buffer.concat([fixture, Buffer.from('C,003,')]);
  const padding = 'a'.repeat(64 * 1024 - prefix.length - 1);
  const suffix = Buffer.from('c7f00d0a', 'hex'); // 丘 followed by CRLF
  expect(await readStagedRows(Buffer.concat([prefix, Buffer.from(padding), suffix]))).toEqual([
    ['线路名称', '运行塔号', '地形'],
    ['虚构甲线', '001', '平地'],
    ['虚构乙线', '002', '丘陵'],
    ['C', '003', `${padding}丘`],
  ]);
});
