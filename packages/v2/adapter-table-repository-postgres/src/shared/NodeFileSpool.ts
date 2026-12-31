import type { FileHandle, mkdtemp, open, rm } from 'node:fs/promises';
import type { tmpdir } from 'node:os';
import type { join } from 'node:path';
import type { deserialize, serialize } from 'node:v8';

/** The subset of Node builtins this spool uses; type-only, erased from the bundle. */
type NodeBuiltins = {
  fsPromises: { mkdtemp: typeof mkdtemp; open: typeof open; rm: typeof rm };
  os: { tmpdir: typeof tmpdir };
  path: { join: typeof join };
  v8: { serialize: typeof serialize; deserialize: typeof deserialize };
};

let loadedNodeBuiltins: NodeBuiltins | undefined;

/**
 * Resolved on first use through `process.getBuiltinModule` so the adapter barrel
 * stays importable by a browser bundle. The spool itself is Node-only.
 */
const nodeBuiltins = (): NodeBuiltins => {
  if (loadedNodeBuiltins) return loadedNodeBuiltins;
  if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') {
    throw new Error('NodeFileSpool requires a Node host');
  }
  loadedNodeBuiltins = {
    fsPromises: process.getBuiltinModule('node:fs/promises'),
    os: process.getBuiltinModule('node:os'),
    path: process.getBuiltinModule('node:path'),
    v8: process.getBuiltinModule('node:v8'),
  };
  return loadedNodeBuiltins;
};

/**
 * Pages in a temporary file, for what can be larger than the memory. They keep every value a
 * structured clone does, `undefined` and dates too. Only the user of the process can open the file.
 */
export class NodeFileSpool<T> {
  private written = 0;

  private constructor(
    private readonly directory: string,
    private readonly file: FileHandle
  ) {}

  get byteLength(): number {
    return this.written;
  }

  /** In a new directory whose name starts with `prefix`, removed by {@link dispose}. */
  static async create<T>(prefix: string, rootDirectory?: string): Promise<NodeFileSpool<T>> {
    const { fsPromises, os, path } = nodeBuiltins();
    const directory = await fsPromises.mkdtemp(path.join(rootDirectory ?? os.tmpdir(), prefix));
    try {
      const file = await fsPromises.open(path.join(directory, 'snapshots'), 'wx+', 0o600);
      return new NodeFileSpool<T>(directory, file);
    } catch (error) {
      await fsPromises.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async append(page: T): Promise<void> {
    const bytes = nodeBuiltins().v8.serialize(page);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, bytes.length, true);
    await this.file.writeFile(header);
    await this.file.writeFile(bytes);
    this.written += header.length + bytes.length;
  }

  /** In the order they were appended, from the first one each time it is called. */
  async *read(): AsyncGenerator<T> {
    let position = 0;
    while (position < this.byteLength) {
      const header = await this.readBytes(position, 4);
      position += header.length;
      const bytes = await this.readBytes(position, new DataView(header.buffer).getUint32(0, true));
      position += bytes.length;
      yield nodeBuiltins().v8.deserialize(bytes) as T;
    }
  }

  private async readBytes(position: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    if (length > this.byteLength - position) throw new Error('Incomplete page in the spool');
    const buffer = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await this.file.read(
        buffer,
        offset,
        length - offset,
        position + offset
      );
      if (bytesRead === 0) throw new Error('Unexpected end of the spool');
      offset += bytesRead;
    }
    return buffer;
  }

  async dispose(): Promise<void> {
    try {
      await this.file.close();
    } finally {
      await nodeBuiltins().fsPromises.rm(this.directory, { recursive: true, force: true });
    }
  }
}
