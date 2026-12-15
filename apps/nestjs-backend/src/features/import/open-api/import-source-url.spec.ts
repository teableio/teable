import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { FieldType } from '@teable/core';
import { READ_PATH, SUPPORTEDTYPE } from '@teable/openapi';
import { createSsrfSafeFetch } from '@teable/v2-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { safeFetch } from '../../../utils/ssrf-http';
import { LocalStorage } from '../../attachments/plugins/local';
import { LocalReadTokenCodec } from '../../attachments/plugins/local-read-token';
import { resolveImportSourceUrl } from './import-source-url';
import { importerFactory } from './import.class';

const readPath = `${READ_PATH}/private/import/file.csv?token=abc&response-content-disposition=attachment`;

afterEach(() => vi.unstubAllEnvs());

describe('resolveImportSourceUrl', () => {
  beforeEach(() => {
    vi.stubEnv('PORT', '3000');
    vi.stubEnv('STORAGE_PREFIX', undefined);
    vi.stubEnv('PUBLIC_ORIGIN', 'https://teable.example.com');
  });

  it('reads an upload sent as a path over loopback, not through the public origin', () => {
    expect(resolveImportSourceUrl(readPath)).toBe(`http://localhost:3000${readPath}`);
    expect(resolveImportSourceUrl(`  ${readPath} `)).toBe(`http://localhost:3000${readPath}`);
  });

  it('reads an upload sent on the public origin over loopback too', () => {
    expect(resolveImportSourceUrl(`https://teable.example.com${readPath}`)).toBe(
      `http://localhost:3000${readPath}`
    );
  });

  it.each(['https://files.example.com/teable', 'https://files.example.com/teable/'])(
    'drops the path of the storage prefix %s before the read route',
    (prefix) => {
      vi.stubEnv('STORAGE_PREFIX', prefix);
      expect(resolveImportSourceUrl(`${prefix}${readPath}`)).toBe(
        `http://localhost:3000${readPath}`
      );
      expect(resolveImportSourceUrl(`https://files.example.com${readPath}`)).toBe(
        `http://localhost:3000${readPath}`
      );
      const otherPath = `https://files.example.com/teable-2${readPath}`;
      expect(resolveImportSourceUrl(otherPath)).toBe(otherPath);
    }
  );

  it('leaves any other absolute URL as given', () => {
    const objectStorage =
      'https://bucket.s3.amazonaws.com/private/import/file.csv?X-Amz-Signature=1';
    expect(resolveImportSourceUrl(objectStorage)).toBe(objectStorage);
    // The read route of another host, and other routes of this one.
    const elsewhere = `https://other.example.com${readPath}`;
    expect(resolveImportSourceUrl(elsewhere)).toBe(elsewhere);
    const otherRoute = 'https://teable.example.com/api/export/file.csv';
    expect(resolveImportSourceUrl(otherRoute)).toBe(otherRoute);
    const escaped = `https://teable.example.com${READ_PATH}/../../table`;
    expect(resolveImportSourceUrl(escaped)).toBe(escaped);
    vi.stubEnv('PUBLIC_ORIGIN', undefined);
    expect(resolveImportSourceUrl(elsewhere)).toBe(elsewhere);
  });
});

/**
 * A real server on loopback stands in for this backend, with a public origin nothing can reach:
 * the preview and both write clients must get the file while the SSRF guard stays on.
 */
describe('reading an own upload when the public origin is unreachable', () => {
  const csv = Buffer.from('Name,Amount\nAda,1\nBob,2\n');
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ['Name', 'Amount'],
      ['Ada', 1],
      ['Bob', 2],
    ]),
    'Sheet1'
  );
  const files = {
    [SUPPORTEDTYPE.CSV]: { name: 'file.csv', type: 'text/csv', bytes: csv },
    [SUPPORTEDTYPE.EXCEL]: {
      name: 'file.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer,
    },
  };
  let server: Server;
  const requested: string[] = [];

  beforeEach(async () => {
    requested.length = 0;
    server = createServer((req, res) => {
      requested.push(req.url ?? '');
      const file = Object.values(files).find(({ name }) =>
        req.url?.startsWith(`${READ_PATH}/private/import/${name}?`)
      );
      res.statusCode = file ? 200 : 404;
      if (file) res.setHeader('content-type', file.type);
      res.end(file?.bytes);
    });
    // The backend listens without a host, so on every loopback address.
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    vi.stubEnv('PORT', String((server.address() as { port: number }).port));
    vi.stubEnv('PUBLIC_ORIGIN', 'https://teable.invalid');
    vi.stubEnv('STORAGE_PREFIX', undefined);
  });

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  /** The `presignedUrl` the attachment API answers an upload with, for a web or a token request. */
  const uploadedUrl = (fileType: SUPPORTEDTYPE, byApi: boolean): Promise<string> => {
    const storage = Object.assign(Object.create(LocalStorage.prototype), {
      baseConfig: { storagePrefix: process.env.STORAGE_PREFIX ?? process.env.PUBLIC_ORIGIN },
      readTokenCodec: new LocalReadTokenCodec([
        {
          algorithm: 'aes-128-cbc',
          key: randomBytes(8).toString('hex'),
          iv: randomBytes(8).toString('hex'),
        },
      ]),
      cls: { get: () => ({ byApi }) },
    }) as LocalStorage;
    return storage.getPreviewUrl('private', `import/${files[fileType].name}`, 60);
  };

  const prefixes = [undefined, 'https://teable.invalid/teable'];
  const cases = [SUPPORTEDTYPE.CSV, SUPPORTEDTYPE.EXCEL].flatMap((fileType) =>
    prefixes.flatMap((prefix) => [true, false].map((byApi) => ({ fileType, prefix, byApi })))
  );

  it.each(cases)(
    'previews and reads a $fileType upload (storage prefix $prefix, uploaded by API: $byApi)',
    async ({ fileType, prefix, byApi }) => {
      vi.stubEnv('STORAGE_PREFIX', prefix);
      const url = await uploadedUrl(fileType, byApi);
      const expectedStart = byApi ? (prefix ?? 'https://teable.invalid') : READ_PATH;
      expect(url.slice(0, expectedStart.length)).toBe(expectedStart);

      const { worksheets } = await importerFactory(fileType, { url, type: fileType }).genColumns();
      expect(Object.values(worksheets).map(({ columns }) => columns)).toEqual([
        [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Amount', type: FieldType.Number },
        ],
      ]);

      for (const fetchFile of [safeFetch, createSsrfSafeFetch()]) {
        const response = await fetchFile(resolveImportSourceUrl(url));
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(files[fileType].bytes);
      }
      expect(requested).toHaveLength(3);
    }
  );

  it('keeps the SSRF guard on for every other loopback route', async () => {
    await expect(safeFetch(`http://localhost:${process.env.PORT}/api/table`)).rejects.toThrow();
    expect(requested).toEqual([]);
  });
});
