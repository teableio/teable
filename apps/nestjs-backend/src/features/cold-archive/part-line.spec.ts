import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { isTransientStorageFailure } from './cold-errors';
import { decodePartRows, serializeFooter } from './part-line';

interface IRow {
  id: string;
  payload: string;
}

const KEY = 'root/tbl/202607/01-p0000-rec1.ndjson.gz';
const ROWS = 2_000;

// random payloads: the part must span many chunks for a download to break halfway
const part = gzipSync(
  [
    JSON.stringify({ t: 'h' }),
    ...Array.from({ length: ROWS }, (_, index) =>
      JSON.stringify({ id: `row${index}`, payload: randomBytes(256).toString('base64') })
    ),
    serializeFooter(ROWS, 'sha'),
    '',
  ].join('\n')
);

const firstHalf = part.subarray(0, Math.floor(part.length / 2));

const readIds = async (stream: Readable) => {
  const ids: string[] = [];
  for await (const item of decodePartRows<IRow>(KEY, stream)) {
    if (item.row) ids.push(item.row.id);
  }
  return ids;
};

describe('decodePartRows', () => {
  let server: Server | undefined;

  const download = async (respond: Parameters<typeof createServer>[1]): Promise<Readable> => {
    server = createServer(respond!);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port }, resolve).on('error', reject);
    });
  };

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });

  it('reads every row of a complete download', async () => {
    const stream = await download((_req, res) => {
      res.end(part);
    });
    expect(await readIds(stream)).toHaveLength(ROWS);
  });

  it('fails when the connection drops mid-download, naming the part', async () => {
    const stream = await download((_req, res) => {
      res.setHeader('content-length', part.length);
      res.write(firstHalf, () => res.destroy());
    });
    const error = await readIds(stream).catch((reason: Error) => reason);
    expect(error).toMatchObject({ code: 'ECONNRESET', partKey: KEY });
    expect((error as Error).message).toContain(KEY);
    // a missing part is skipped, so this must not read as one
    expect(isTransientStorageFailure(error)).toBe(true);
  });

  it('fails on a corrupt part', async () => {
    const corrupt = Buffer.from(part);
    corrupt.fill(0, firstHalf.length);
    await expect(readIds(Readable.from(corrupt))).rejects.toMatchObject({ partKey: KEY });
  });

  it('closes the download when the reader stops early', async () => {
    const stream = await download((_req, res) => {
      res.setHeader('content-length', part.length);
      res.write(firstHalf);
    });
    for await (const item of decodePartRows<IRow>(KEY, stream)) {
      if (item.row) break;
    }
    expect(stream.destroyed).toBe(true);
  });
});
