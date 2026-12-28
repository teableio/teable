import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { groupSyncUpdates, planRecordSync } from './record-sync-plan';

const row = (fields: Record<string, unknown>) => ({ fields });
const stored = (id: string, fields: Record<string, unknown>) => ({ id, fields });

describe('groupSyncUpdates', () => {
  it('rejects excessively deep chains before taking a write lock', () => {
    const chain = (count: number) => {
      const original = Array.from({ length: count }, (_, i) => stored(String(i), { code: i }));
      const updates = original.map(({ id }, i) => stored(id, { code: i + 1 }));
      return groupSyncUpdates(original, updates, ['code']);
    };
    expect(
      chain(32)
        .flat()
        .map(({ id }) => id)
    ).toEqual(Array.from({ length: 32 }, (_, i) => String(31 - i)));
    expect(() => chain(33)).toThrow(BadRequestException);
  });

  it('releases a unique value before claiming it regardless of part order', () => {
    const original = [stored('a', { code: 'x' }), stored('b', { code: 'y' })];
    const claim = stored('a', { code: 'y' });
    const release = stored('b', { code: 'z' });
    for (const order of [
      [claim, release],
      [release, claim],
    ]) {
      expect(groupSyncUpdates(original, order, ['code'])).toEqual([[release], [claim]]);
    }
    expect(() => groupSyncUpdates(original, [claim, stored('b', { code: 'x' })], ['code'])).toThrow(
      BadRequestException
    );
  });
});

describe('planRecordSync', () => {
  it('matches canonical text keys but patches noncanonical stored text in place', () => {
    const result = planRecordSync(
      [stored('old', { sku: 'A\tB', name: 'C\tD' })],
      [row({ sku: 'A B', name: 'C D' })],
      ['sku'],
      [],
      (_, value) => String(value).replaceAll('\t', ' ')
    );
    expect(result.updates).toEqual([stored('old', { sku: 'A B', name: 'C D' })]);
    expect(result.deleteIds).toEqual([]);
  });

  it('matches typed tuples without delimiter collisions and patches only submitted changes', () => {
    const existing = [
      stored('a', { left: 'x|y', right: 'z', amount: 1, note: 'keep' }),
      stored('b', { left: 'x', right: 'y|z', amount: 2 }),
      stored('c', { left: false, right: 0, amount: 3 }),
    ];
    const incoming = [
      row({ left: 'x', right: 'y|z', amount: 2 }),
      row({ left: 'x|y', right: 'z', amount: null }),
      row({ left: 'false', right: 0 }),
    ];
    expect(planRecordSync(existing, incoming, ['left', 'right'], [])).toEqual({
      unchanged: 1,
      updates: [stored('a', { amount: null })],
      creates: [row({ left: 'false', right: 0 })],
      deleteIds: ['c'],
      suggestions: [],
    });
  });

  it('rejects empty and duplicate keys even if the other side has no rows', () => {
    const keys = ['group', 'code'];
    const fields = { group: false, code: 0 };
    for (const code of [undefined, null, '', '  ', [], {}]) {
      const invalid = { group: false, code };
      expect(() => planRecordSync([], [row(invalid)], keys, [])).toThrow(BadRequestException);
      expect(() => planRecordSync([stored('a', invalid)], [], keys, [])).toThrow(
        BadRequestException
      );
    }
    expect(() => planRecordSync([], [row(fields), row(fields)], keys, [])).toThrow(
      BadRequestException
    );
    expect(() => planRecordSync([stored('a', fields), stored('b', fields)], [], keys, [])).toThrow(
      BadRequestException
    );
    expect(() => planRecordSync([], [], ['group', 'group'], [])).toThrow(BadRequestException);
  });

  it('skips exact duplicates one at a time, ignoring unsent cells and object property order', () => {
    const fields = { value: [{ a: 1, b: false }] };
    const existing = [stored('b', fields), stored('a', { ...fields, note: 'keep' })];
    const incoming = [row({ empty: null, value: [{ b: false, a: 1 }] })];
    expect(planRecordSync(existing, incoming, [], [])).toEqual({
      unchanged: 1,
      updates: [],
      creates: [],
      deleteIds: ['b'],
      suggestions: [],
    });
    const extra = planRecordSync(existing, [...incoming, ...incoming, ...incoming], [], []);
    expect(extra.unchanged).toBe(2);
    expect(extra.suggestions).toEqual([{ index: 2, recordId: null }]);
  });

  it('reserves exact matches before suggesting rare shared values and never writes suggestions', () => {
    const existing = [
      stored('a', { name: 'A', status: 'open', amount: 1 }),
      stored('b', { name: 'B', status: 'open', amount: 2 }),
      stored('c', { name: 'C', status: 'open', amount: 3 }),
    ];
    const incoming = [
      row({ name: 'B', status: 'open', amount: 4 }),
      row({ name: 'A', status: 'open', amount: 1 }),
      row({ name: 'D', status: 'closed', amount: 5 }),
    ];
    const preview = planRecordSync(existing, incoming, [], []);
    expect(preview.suggestions).toEqual([
      { index: 0, recordId: 'b' },
      { index: 2, recordId: null },
    ]);
    expect(preview.updates).toEqual([]);
    expect(preview.creates).toEqual([]);
    const resolved = planRecordSync(
      existing,
      incoming,
      [],
      [
        { index: 0, recordId: 'b' },
        { index: 2, recordId: null },
      ]
    );
    expect(resolved).toEqual({
      unchanged: 1,
      updates: [stored('b', { amount: 4 })],
      creates: [incoming[2]],
      deleteIds: ['c'],
      suggestions: [],
    });
  });

  it('does not suggest a record on empty cells or reuse a target reserved by a later decision', () => {
    const existing = [stored('a', { name: 'A' }), stored('b', { name: 'B' })];
    const incoming = [row({ name: 'A', note: 'first' }), row({ name: 'C', note: null })];
    expect(
      planRecordSync(existing, incoming, [], [{ index: 1, recordId: 'a' }]).suggestions
    ).toEqual([{ index: 0, recordId: null }]);
    expect(planRecordSync(existing, incoming, [], []).suggestions).toEqual([
      { index: 0, recordId: 'a' },
      { index: 1, recordId: null },
    ]);
  });

  it('suggests each candidate at most once even when every row shares a common value', () => {
    const existing = [
      stored('b', { group: 'same', value: 1 }),
      stored('a', { group: 'same', value: 2 }),
    ];
    const incoming = [3, 4, 5].map((value) => row({ group: 'same', value }));
    expect(planRecordSync(existing, incoming, [], []).suggestions).toEqual([
      { index: 0, recordId: 'a' },
      { index: 1, recordId: 'b' },
      { index: 2, recordId: null },
    ]);
  });

  it('rejects decisions for exact rows, reused targets, missing targets and invalid indices', () => {
    const existing = [stored('a', { value: 1 }), stored('b', { value: 2 })];
    const incoming = [row({ value: 1 }), row({ value: 3 }), row({ value: 4 })];
    for (const decisions of [
      [{ index: 0, recordId: null }],
      [{ index: 1, recordId: 'a' }],
      [{ index: 1, recordId: 'missing' }],
      [
        { index: 1, recordId: 'b' },
        { index: 2, recordId: 'b' },
      ],
      [
        { index: 1, recordId: null },
        { index: 1, recordId: 'b' },
      ],
      [{ index: -1, recordId: null }],
      [{ index: 3, recordId: null }],
      [{ index: 1.5, recordId: null }],
    ]) {
      expect(() => planRecordSync(existing, incoming, [], decisions)).toThrow(BadRequestException);
    }
    expect(() =>
      planRecordSync(existing, incoming, ['value'], [{ index: 1, recordId: null }])
    ).toThrow(BadRequestException);
  });

  it('rejects ambiguous unkeyed projections, but permits an empty snapshot', () => {
    expect(() => planRecordSync([], [row({ value: 1 }), row({ other: 2 })], [], [])).toThrow(
      BadRequestException
    );
    expect(() => planRecordSync([], [row({})], [], [])).toThrow(BadRequestException);
    expect(planRecordSync([stored('a', { value: 1 })], [], [], []).deleteIds).toEqual(['a']);
  });
});
