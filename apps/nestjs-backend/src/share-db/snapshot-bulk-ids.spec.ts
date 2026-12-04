import { snapshotBulkIdsSchema } from './snapshot-bulk-ids';

describe('snapshotBulkIdsSchema', () => {
  it.each([
    ['an array', ['viwA', 'viwB'], ['viwA', 'viwB']],
    ['a bare string', 'viwA', ['viwA']],
    ['a missing value', undefined, []],
  ])('parses %s to an array', (_, input, expected) => {
    expect(snapshotBulkIdsSchema.parse(input)).toEqual(expected);
  });

  it.each([
    ['null', null],
    ['an operator object', { not: 'viwA' }],
    ['an array-like object', { length: 1 }],
    ['a non-string id', [{ not: 'viwA' }]],
  ])('rejects %s', (_, input) => {
    expect(snapshotBulkIdsSchema.safeParse(input).success).toBe(false);
  });
});
