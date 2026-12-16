import { describe, expect, it } from 'vitest';
import { searchOptions } from './searchOptions';

const search = (labels: string[], term: string) =>
  searchOptions(
    labels.map((label) => ({ label, value: label })),
    term
  ).map(({ label }) => label);

describe('searchOptions', () => {
  it('puts the label that starts with the search above one that only contains it', () => {
    expect(search(['Female', 'Male', 'Other'], 'ma')).toEqual(['Male', 'Female']);
  });

  it('puts the whole label first, in the typed case before any other', () => {
    expect(search(['10', '21', '1'], '1')).toEqual(['1', '10', '21']);
    expect(search(['Done', 'done', 'Done later'], 'done')).toEqual(['done', 'Done', 'Done later']);
  });

  it('keeps the order of equally close options, and of all of them without a search', () => {
    expect(search(['Task B', 'Sub task', 'Task A'], 'task')).toEqual([
      'Task B',
      'Task A',
      'Sub task',
    ]);
    expect(search(['b', 'a'], '')).toEqual(['b', 'a']);
  });
});
