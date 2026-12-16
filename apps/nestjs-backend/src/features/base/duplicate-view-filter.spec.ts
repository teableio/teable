import type { ITableFieldPersistenceDTO, ITableViewPersistenceDTO } from '@teable/v2-core';
import { ViewQueryDefaults, ViewSourceFilter } from '@teable/v2-core';
import { describe, expect, it } from 'vitest';
import {
  copiedFieldConditions,
  rewriteCopiedViewFilter,
  type CopiedFieldConditions,
} from './duplicate-view-filter';

const field = (overrides: Record<string, unknown>) =>
  ({ id: 'fld', name: 'Field', ...overrides }) as unknown as ITableFieldPersistenceDTO;

// A view as the source table repository reads it: the stored filter and its canonical form.
const view = (sourceFilter: unknown): ITableViewPersistenceDTO => ({
  id: 'viwOrders',
  name: 'Orders view',
  type: 'grid',
  columnMeta: {},
  sourceFilter,
  query: { filter: ViewSourceFilter.create(sourceFilter)._unsafeUnwrap().toCanonical() },
});

const fields = new Map<string, CopiedFieldConditions>([
  ['fldCount', { kind: 'keep' }],
  ['fldIsLate', { kind: 'boolean', uncheckedMatchesEmpty: false }],
  ['fldDone', { kind: 'boolean', uncheckedMatchesEmpty: true }],
  ['fldLabel', { kind: 'text', operators: new Set(['is', 'isNot', 'contains', 'isEmpty']) }],
  ['fldArchive', { kind: 'remove' }],
]);

const and = (...filterSet: unknown[]) => ({ conjunction: 'and', filterSet });
const or = (...filterSet: unknown[]) => ({ conjunction: 'or', filterSet });
const condition = (fieldId: string, operator: string, value: unknown = null) => ({
  fieldId,
  operator,
  value,
});

const rewrite = (sourceFilter: unknown) => {
  const copied = rewriteCopiedViewFilter(view(sourceFilter), fields);
  // Both forms still describe one filter: the stored one reads back as the canonical one.
  const { sourceFilter: storedFilter, query } = copied.view;
  const canonical = storedFilter == null ? null : ViewSourceFilter.create(storedFilter);
  expect(canonical?._unsafeUnwrap().toCanonical() ?? null).toEqual(query?.filter);
  expect(ViewQueryDefaults.create({ filter: query?.filter ?? null }).isOk()).toBe(true);
  return copied;
};

describe('copiedFieldConditions', () => {
  it('keeps the conditions of a single number or date', () => {
    const rollup = field({ type: 'rollup', dbFieldType: 'REAL' });
    expect(copiedFieldConditions(rollup, field({ type: 'number' }))).toEqual({ kind: 'keep' });
    expect(copiedFieldConditions(rollup, field({ type: 'date' }))).toEqual({ kind: 'keep' });
  });

  it('matches an empty cell as unchecked only where the source was a checkbox', () => {
    const text = field({ type: 'singleLineText' });
    expect(copiedFieldConditions(field({ type: 'formula', dbFieldType: 'BOOLEAN' }), text)).toEqual(
      { kind: 'boolean', uncheckedMatchesEmpty: false }
    );
    expect(
      copiedFieldConditions(
        field({ type: 'checkbox', isLookup: true, dbFieldType: 'BOOLEAN' }),
        text
      )
    ).toEqual({ kind: 'boolean', uncheckedMatchesEmpty: true });
  });

  it('keeps only the operators a single string shares with text', () => {
    const text = field({ type: 'singleLineText' });
    const operators = (source: Record<string, unknown>) => {
      const rule = copiedFieldConditions(field({ dbFieldType: 'TEXT', ...source }), text);
      return rule.kind === 'text' && [...rule.operators];
    };
    expect(operators({ type: 'formula' })).toEqual([
      'is',
      'isNot',
      'contains',
      'doesNotContain',
      'isEmpty',
      'isNotEmpty',
    ]);
    expect(operators({ type: 'rollup' })).toEqual(operators({ type: 'formula' }));
    // A lookup's "is" ignores case, unlike text's.
    for (const lookup of [
      { type: 'singleLineText', isLookup: true },
      { type: 'singleSelect', isLookup: true },
      { type: 'singleLineText', isConditionalLookup: true },
    ]) {
      expect(operators(lookup)).toEqual(['contains', 'doesNotContain', 'isEmpty', 'isNotEmpty']);
    }
  });

  it('removes the conditions of a link or a list', () => {
    const text = field({ type: 'singleLineText' });
    expect(copiedFieldConditions(field({ type: 'link', dbFieldType: 'JSON' }), text)).toEqual({
      kind: 'remove',
    });
    expect(
      copiedFieldConditions(field({ type: 'number', isLookup: true, dbFieldType: 'JSON' }), text)
    ).toEqual({ kind: 'remove' });
  });
});

describe('rewriteCopiedViewFilter', () => {
  it('leaves a view alone when its conditions still compare as before', () => {
    const source = view(
      and(condition('fldCount', 'isGreater', 0), condition('fldTitle', 'contains', 'O-'))
    );

    const copied = rewriteCopiedViewFilter(source, fields);

    expect(copied).toEqual({ view: source, removedConditions: false });
    expect(copied.view).toBe(source);
  });

  it("compares a boolean's text as the source compared the boolean", () => {
    const copied = rewrite(
      and(
        condition('fldIsLate', 'is', true),
        condition('fldIsLate', 'is', false),
        // As in v1: "is" without a value is unchecked, "isNot" without one is checked.
        condition('fldIsLate', 'is', null),
        condition('fldIsLate', 'isNot', null),
        { ...condition('fldIsLate', '=', true), isSymbol: true }
      )
    );

    expect(copied.removedConditions).toBe(false);
    expect(copied.view.sourceFilter).toEqual(
      and(
        condition('fldIsLate', 'is', 'true'),
        condition('fldIsLate', 'is', 'false'),
        condition('fldIsLate', 'is', 'false'),
        condition('fldIsLate', 'is', 'true'),
        condition('fldIsLate', 'is', 'true')
      )
    );
  });

  it("matches an empty cell where the source's unchecked did", () => {
    const copied = rewrite(
      and(condition('fldDone', 'is', false), condition('fldDone', 'is', true))
    );

    expect(copied.removedConditions).toBe(false);
    expect(copied.view.sourceFilter).toEqual(
      and(
        or(condition('fldDone', 'is', 'false'), condition('fldDone', 'isEmpty')),
        condition('fldDone', 'is', 'true')
      )
    );
  });

  it('keeps the text conditions a single string shares and removes the rest', () => {
    const copied = rewrite(
      or(
        condition('fldLabel', 'contains', 'rush'),
        condition('fldLabel', 'isEmpty'),
        condition('fldLabel', 'isAnyOf', ['a', 'b']),
        condition('fldLabel', 'is', 5)
      )
    );

    expect(copied.removedConditions).toBe(true);
    expect(copied.view.sourceFilter).toEqual(
      or(condition('fldLabel', 'contains', 'rush'), condition('fldLabel', 'isEmpty'))
    );
  });

  it('removes the conditions on a link or a list, and a group they leave empty', () => {
    const copied = rewrite(
      and(
        condition('fldCount', 'isGreater', 0),
        or(condition('fldArchive', 'isNotEmpty'), condition('fldArchive', 'contains', 'A'))
      )
    );

    expect(copied.removedConditions).toBe(true);
    expect(copied.view.sourceFilter).toEqual(and(condition('fldCount', 'isGreater', 0)));
  });

  it('stores no filter once every condition is removed', () => {
    const copied = rewrite(and(condition('fldArchive', 'isEmpty')));

    expect(copied.removedConditions).toBe(true);
    expect(copied.view).not.toHaveProperty('sourceFilter');
    expect(copied.view.query?.filter).toBeNull();
  });

  it('removes a comparison with a field whose values no longer compare as before', () => {
    const copied = rewrite(
      and(
        condition('fldTitle', 'is', { type: 'field', fieldId: 'fldArchive' }),
        condition('fldTitle', 'is', { type: 'field', fieldId: 'fldCount' })
      )
    );

    expect(copied.removedConditions).toBe(true);
    expect(copied.view.sourceFilter).toEqual(
      and(condition('fldTitle', 'is', { type: 'field', fieldId: 'fldCount' }))
    );
  });
});
