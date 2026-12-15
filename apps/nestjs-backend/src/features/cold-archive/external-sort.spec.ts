import { readdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IColdRowCodec } from './external-sort';
import { ColdRowSorter } from './external-sort';

interface IRow {
  id: string;
}

// distinct per process: other workers may spill into the same tmpdir
const codecFor = (name: string): IColdRowCodec<IRow> => ({
  compare: (a, b) => Number(a.id > b.id) - Number(a.id < b.id),
  sizeOf: () => 16,
  tmpPrefix: `external-sort-spec-${name}-${process.pid}`,
});

const spilledFiles = async (codec: IColdRowCodec<IRow>) =>
  (await readdir(tmpdir())).filter((name) => name.startsWith(codec.tmpPrefix));

const spillEach = async (codec: IColdRowCodec<IRow>, ids: string[], mergeFanIn?: number) => {
  const sorter = new ColdRowSorter(codec, 1, undefined, mergeFanIn);
  for (const id of ids) await sorter.add({ id });
  return sorter;
};

describe('ColdRowSorter run files', () => {
  it('merges the spilled runs in order and removes their files', async () => {
    const codec = codecFor('merge');
    const sorter = await spillEach(codec, ['c', 'a', 'b', 'a', 'd']);
    const ids: string[] = [];
    await sorter.drainTo(async (row) => {
      ids.push(row.id);
    });
    expect(ids).toEqual(['a', 'b', 'c', 'd']);
    expect(await spilledFiles(codec)).toEqual([]);
  });

  it.each([
    { pass: 'final', mergeFanIn: undefined },
    { pass: 'intermediate', mergeFanIn: 2 },
  ])('fails the $pass merge pass when a run file is gone', async ({ pass, mergeFanIn }) => {
    const codec = codecFor(pass);
    const sorter = await spillEach(codec, ['a', 'b', 'c'], mergeFanIn);
    const [file] = await spilledFiles(codec);
    await unlink(join(tmpdir(), file));

    await expect(sorter.drainTo(async () => undefined)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await spilledFiles(codec)).toEqual([]);
  });

  it('stops cleanly when the consumer fails halfway through a merge', async () => {
    const codec = codecFor('consumer');
    const sorter = await spillEach(codec, ['a', 'b', 'c']);
    const failure = new Error('upload failed');
    await expect(
      sorter.drainTo(async (row) => {
        if (row.id === 'b') throw failure;
      })
    ).rejects.toBe(failure);
    expect(await spilledFiles(codec)).toEqual([]);
  });
});
