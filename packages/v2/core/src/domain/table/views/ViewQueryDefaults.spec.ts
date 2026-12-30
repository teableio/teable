import { describe, expect, it } from 'vitest';

import type {
  RecordFilter,
  RecordFilterCondition,
  RecordFilterNode,
} from '../../../queries/RecordFilterDto';
import { ViewQueryDefaults, type ViewQueryDefaultsDTO } from './ViewQueryDefaults';

describe('ViewQueryDefaults', () => {
  it('merges default and query filters with AND', () => {
    const defaultFilter: RecordFilter = {
      fieldId: 'fldDefault',
      operator: 'is',
      value: 'A',
    };
    const queryFilter: RecordFilter = {
      fieldId: 'fldExtra',
      operator: 'isNot',
      value: 'B',
    };

    const defaults = ViewQueryDefaults.create({ filter: defaultFilter })._unsafeUnwrap();
    const merged = defaults.merge({ filter: queryFilter });

    expect(merged.filter()).toEqual({
      conjunction: 'and',
      items: [defaultFilter, queryFilter],
    });
  });

  it('uses default filter when query filter is undefined', () => {
    const defaultFilter: RecordFilter = {
      fieldId: 'fldDefault',
      operator: 'contains',
      value: 'A',
    };

    const defaults = ViewQueryDefaults.create({ filter: defaultFilter })._unsafeUnwrap();
    const merged = defaults.merge({});

    expect(merged.filter()).toEqual(defaultFilter);
  });

  it('clears filter when query filter is null', () => {
    const defaultFilter: RecordFilter = {
      fieldId: 'fldDefault',
      operator: 'contains',
      value: 'A',
    };

    const defaults = ViewQueryDefaults.create({ filter: defaultFilter })._unsafeUnwrap();
    const merged = defaults.merge({ filter: null });

    expect(merged.filter()).toBeNull();
  });

  it('keeps the lossless source filter separate from the canonical filter', () => {
    const canonicalFilter: RecordFilter = {
      fieldId: 'fldDefault',
      operator: 'isAnyOf',
      value: ['A'],
    };
    const sourceFilter = {
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldDefault', operator: 'IN', isSymbol: true, value: 'A' }],
    };

    const defaults = ViewQueryDefaults.create(
      { filter: canonicalFilter },
      { sourceFilter }
    )._unsafeUnwrap();

    const derivedCanonicalFilter = {
      conjunction: 'and' as const,
      items: [canonicalFilter],
    };
    expect(defaults.filter()).toEqual(derivedCanonicalFilter);
    expect(defaults.sourceFilter()).toEqual(sourceFilter);
    expect(defaults.toDto()).toEqual({ filter: derivedCanonicalFilter });
  });

  it('owns immutable copies of the source filter', () => {
    const sourceFilter = {
      conjunction: 'and' as const,
      filterSet: [
        {
          fieldId: 'fldDefault',
          operator: 'IN' as const,
          isSymbol: true as const,
          value: 'A',
        },
      ],
    };
    const defaults = ViewQueryDefaults.create({}, { sourceFilter })._unsafeUnwrap();

    sourceFilter.filterSet[0]!.value = 'mutated input';
    expect(defaults.sourceFilter()).toEqual({
      conjunction: 'and',
      filterSet: [
        {
          fieldId: 'fldDefault',
          operator: 'IN',
          isSymbol: true,
          value: 'A',
        },
      ],
    });

    const returned = defaults.sourceFilter();
    if (returned) {
      (returned.filterSet[0] as { value: string }).value = 'mutated output';
    }
    expect(defaults.sourceFilter()).toEqual({
      conjunction: 'and',
      filterSet: [
        {
          fieldId: 'fldDefault',
          operator: 'IN',
          isSymbol: true,
          value: 'A',
        },
      ],
    });
  });

  it('rejects an arbitrary source filter payload', () => {
    const result = ViewQueryDefaults.create(
      {},
      {
        sourceFilter: {
          conjunction: 'and',
          filterSet: [{ arbitraryMetadata: 'must not persist' }],
        },
      }
    );

    expect(result.isErr()).toBe(true);
  });

  it('rejects source-filter operators and incomplete date values outside the public contract', () => {
    const unsupportedOperator = ViewQueryDefaults.create(
      {},
      {
        sourceFilter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: 'fldDate',
              operator: 'BETWEEN',
              isSymbol: true,
              value: [1, 2],
            },
          ],
        },
      }
    );
    const incompleteDateRange = ViewQueryDefaults.create(
      {},
      {
        sourceFilter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: 'fldDate',
              operator: 'is',
              value: {
                mode: 'dateRange',
                exactDate: '2026-01-01T00:00:00Z',
                timeZone: 'UTC',
              },
            },
          ],
        },
      }
    );
    const unexpectedArray = ViewQueryDefaults.create(
      {},
      {
        sourceFilter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: 'fldNumber',
              operator: 'isGreater',
              value: [1, 2],
            },
          ],
        },
      }
    );

    expect(unsupportedOperator.isErr()).toBe(true);
    expect(incompleteDateRange.isErr()).toBe(true);
    expect(unexpectedArray.isErr()).toBe(true);
  });

  it('derives date-range canonical conditions from the public source filter', () => {
    const defaults = ViewQueryDefaults.create(
      {},
      {
        sourceFilter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: 'fldDate',
              operator: '=',
              isSymbol: true,
              value: {
                mode: 'dateRange',
                exactDate: '2026-01-01T00:00:00Z',
                exactDateEnd: '2026-01-31T23:59:59Z',
                timeZone: 'UTC',
              },
            },
          ],
        },
      }
    )._unsafeUnwrap();

    expect(defaults.filter()).toEqual({
      conjunction: 'and',
      items: [
        {
          fieldId: 'fldDate',
          operator: 'is',
          value: {
            mode: 'dateRange',
            exactDate: '2026-01-01T00:00:00Z',
            exactDateEnd: '2026-01-31T23:59:59Z',
            timeZone: 'UTC',
          },
        },
      ],
    });
  });

  it('merges sort with query taking precedence', () => {
    const defaults = ViewQueryDefaults.create({
      sort: [
        { fieldId: 'fldA', order: 'asc' },
        { fieldId: 'fldB', order: 'desc' },
      ],
    })._unsafeUnwrap();

    const merged = defaults.merge({
      sort: [
        { fieldId: 'fldB', order: 'asc' },
        { fieldId: 'fldC', order: 'desc' },
      ],
    });

    expect(merged.sort()).toEqual([
      { fieldId: 'fldB', order: 'asc' },
      { fieldId: 'fldC', order: 'desc' },
      { fieldId: 'fldA', order: 'asc' },
    ]);
  });

  it('returns empty sort when manualSort is true with no query sort', () => {
    const defaults = ViewQueryDefaults.create({
      sort: [{ fieldId: 'fldA', order: 'asc' }],
      manualSort: true,
    })._unsafeUnwrap();

    const merged = defaults.merge({});

    expect(merged.sort()).toEqual([]);
  });

  it('names every field it filters, compares, sorts or groups by', () => {
    const query = ViewQueryDefaults.create({
      filter: {
        conjunction: 'and',
        items: [
          { not: { fieldId: 'fldA', operator: 'isEmpty', value: null } },
          { fieldId: 'fldB', operator: 'is', value: { type: 'field', fieldId: 'fldC' } },
        ],
      },
      sort: [{ fieldId: 'fldD', order: 'asc' }],
      group: [{ fieldId: 'fldE', order: 'asc' }],
    })._unsafeUnwrap();

    expect([...query.fieldIds()]).toEqual(['fldA', 'fldB', 'fldC', 'fldD', 'fldE']);
    expect(ViewQueryDefaults.empty().fieldIds().size).toBe(0);
  });

  it('keeps what does not filter, sort or group by a field that is gone', () => {
    const isEmpty = (fieldId: string) => ({ fieldId, operator: 'isEmpty' as const, value: null });
    const compared: RecordFilter = {
      fieldId: 'fldLeft',
      operator: 'is',
      value: { type: 'field', fieldId: 'fldGone' },
    };
    const query = ViewQueryDefaults.create({
      filter: {
        conjunction: 'and',
        items: [
          { conjunction: 'or', items: [isEmpty('fldGone'), isEmpty('fldLeft')] },
          { conjunction: 'or', items: [isEmpty('fldGone'), { not: isEmpty('fldGone') }] },
          { not: isEmpty('fldLeft') },
          compared,
        ],
      },
      sort: [
        { fieldId: 'fldGone', order: 'asc' },
        { fieldId: 'fldLeft', order: 'desc' },
      ],
      group: [{ fieldId: 'fldGone', order: 'asc' }],
    })._unsafeUnwrap();

    expect(
      query
        .withoutFields((id) => id === 'fldGone')
        ._unsafeUnwrap()
        .toDto()
    ).toStrictEqual({
      filter: {
        conjunction: 'and',
        items: [
          { conjunction: 'or', items: [isEmpty('fldLeft')] },
          { not: isEmpty('fldLeft') },
          compared,
        ],
      },
      sort: [{ fieldId: 'fldLeft', order: 'desc' }],
      manualSort: false,
    });
    expect(
      query
        .withoutFields(() => true)
        ._unsafeUnwrap()
        .toDto()
    ).toStrictEqual({ filter: null });
  });

  it('drops single conditions of its filter, and is itself when it has none of them', () => {
    const is = (fieldId: string, value: string) => ({ fieldId, operator: 'is' as const, value });
    const sort = [{ fieldId: 'fldA', order: 'asc' as const }];
    const query = ViewQueryDefaults.create({
      filter: {
        conjunction: 'and',
        items: [
          is('fldA', 'kept'),
          { not: { conjunction: 'or', items: [is('fldA', 'gone'), is('fldB', 'gone')] } },
        ],
      },
      sort,
      manualSort: false,
    })._unsafeUnwrap();

    expect(query.conditions()).toEqual([
      is('fldA', 'kept'),
      is('fldA', 'gone'),
      is('fldB', 'gone'),
    ]);
    expect(ViewQueryDefaults.empty().conditions()).toEqual([]);
    expect(query.withoutConditions(({ value }) => value === 'other')._unsafeUnwrap()).toBe(query);
    expect(
      query
        .withoutConditions(({ value }) => value === 'gone')
        ._unsafeUnwrap()
        .toDto()
    ).toStrictEqual({
      filter: { conjunction: 'and', items: [is('fldA', 'kept')] },
      sort,
      manualSort: false,
    });
  });

  it('keeps the source filter only while no condition goes', () => {
    const sourceFilter = {
      conjunction: 'and' as const,
      filterSet: [{ fieldId: 'fldLeft', operator: 'is' as const, value: 'A' }],
    };
    const query = ViewQueryDefaults.create(
      { sort: [{ fieldId: 'fldGone', order: 'asc' }] },
      { sourceFilter }
    )._unsafeUnwrap();

    const left = query.withoutFields((id) => id === 'fldGone')._unsafeUnwrap();
    expect(left.sort()).toBeUndefined();
    expect(left.sourceFilter()).toEqual(sourceFilter);
    expect(
      query
        .withoutFields(() => true)
        ._unsafeUnwrap()
        .sourceFilter()
    ).toBeUndefined();
  });

  describe('with what a saved query says about fields that are back', () => {
    const isEmpty = (fieldId: string) => ({ fieldId, operator: 'isEmpty' as const, value: null });
    const by = (fieldId: string, order: 'asc' | 'desc' = 'asc') => ({ fieldId, order });
    const all = (...items: RecordFilterNode[]): RecordFilterNode => ({ conjunction: 'and', items });
    const any = (...items: RecordFilterNode[]): RecordFilterNode => ({ conjunction: 'or', items });
    const [back, too, kept, added] = ['fldBack', 'fldBackToo', 'fldKept', 'fldAdded'];
    const withSaved = (
      now: ViewQueryDefaultsDTO,
      saved: ViewQueryDefaultsDTO,
      changedSince: string[] = []
    ) =>
      ViewQueryDefaults.create(now)
        ._unsafeUnwrap()
        .withSaved(
          ViewQueryDefaults.create(saved)._unsafeUnwrap(),
          (id) => id === back || id === too,
          (id) => !changedSince.includes(id)
        )
        ._unsafeUnwrap()
        .toDto();

    it.each<[string, ViewQueryDefaultsDTO]>([
      ['nothing', {}],
      ['only what is back', { filter: isEmpty(back), sort: [by(back)], manualSort: true }],
      [
        'more than what is back, without saying whether the sort is manual',
        {
          filter: all(any(isEmpty(back), isEmpty(kept)), { not: isEmpty(too) }, isEmpty(kept)),
          sort: [by(too), by(kept, 'desc'), by(back)],
          group: [by(back), by(kept)],
        },
      ],
      ['nothing of what is back', { filter: null, sort: [by(kept)], group: [], manualSort: false }],
    ])('is as saved when the rest is as the delete left it: %s', (_name, saved) => {
      const left = ViewQueryDefaults.create(saved)
        ._unsafeUnwrap()
        .withoutFields((id) => id === back || id === too)
        ._unsafeUnwrap()
        .toDto();
      expect(withSaved(left, saved)).toStrictEqual(saved);
      expect(withSaved(saved, saved)).toStrictEqual(saved);
    });

    it.each<[string, RecordFilter | undefined, RecordFilter | undefined, RecordFilter | undefined]>(
      [
        [
          'another condition',
          all(isEmpty(added)),
          all(isEmpty(back), isEmpty(kept)),
          all(isEmpty(added), isEmpty(back)),
        ],
        [
          'a condition added',
          any(isEmpty(kept), isEmpty(added)),
          any(isEmpty(back), isEmpty(kept)),
          any(isEmpty(back), isEmpty(kept), isEmpty(added)),
        ],
        ['the filter cleared', null, any(isEmpty(back), isEmpty(kept)), any(isEmpty(back))],
        [
          'the conjunction changed',
          any(isEmpty(kept), isEmpty(added)),
          all(isEmpty(back), isEmpty(kept)),
          all(any(isEmpty(kept), isEmpty(added)), isEmpty(back)),
        ],
        [
          'a condition added beside a group',
          all(any(isEmpty(kept)), isEmpty(added)),
          all(any(isEmpty(back), isEmpty(kept))),
          all(any(isEmpty(back), isEmpty(kept)), isEmpty(added)),
        ],
        [
          'a condition added in the group',
          all(any(isEmpty(kept), isEmpty(added))),
          all(any(isEmpty(back), isEmpty(kept))),
          all(any(isEmpty(back), isEmpty(kept), isEmpty(added))),
        ],
        ['single conditions', isEmpty(added), isEmpty(back), all(isEmpty(added), isEmpty(back))],
        ['a filter when none was saved', all(isEmpty(added)), undefined, all(isEmpty(added))],
        [
          'nothing of what is back saved',
          all(isEmpty(added)),
          all(isEmpty(kept)),
          all(isEmpty(added)),
        ],
        [
          'a condition on what is back, set before that came back',
          all(isEmpty(back), isEmpty(added)),
          all(isEmpty(kept)),
          all(isEmpty(added)),
        ],
      ]
    )('keeps a filter changed since: %s', (_name, now, saved, expected) => {
      const query = (filter: RecordFilter | undefined) => (filter === undefined ? {} : { filter });
      expect(withSaved(query(now), query(saved))).toStrictEqual(query(expected));
    });

    const other = 'fldOther';
    it.each<[string, RecordFilterNode, RecordFilterNode, RecordFilterNode]>([
      [
        'that lost another condition',
        all(isEmpty(added), any(isEmpty(kept))),
        all(isEmpty(added), any(isEmpty(back), isEmpty(other), isEmpty(kept))),
        all(isEmpty(added), any(isEmpty(back), isEmpty(kept))),
      ],
      [
        'within another',
        all(any(isEmpty(added), all(isEmpty(kept)))),
        all(any(isEmpty(added), isEmpty(other), all(isEmpty(kept), isEmpty(back)))),
        all(any(isEmpty(added), all(isEmpty(kept), isEmpty(back)))),
      ],
      [
        'left as a single condition',
        all(isEmpty(added), isEmpty(kept)),
        all(isEmpty(added), any(isEmpty(back), isEmpty(kept))),
        all(isEmpty(added), any(isEmpty(back), isEmpty(kept))),
      ],
      [
        'that was made to match all',
        any(isEmpty(added), any(isEmpty(kept), isEmpty(other))),
        any(isEmpty(added), all(isEmpty(back), isEmpty(kept))),
        any(isEmpty(added), all(any(isEmpty(kept), isEmpty(other)), isEmpty(back))),
      ],
      [
        'under a not',
        all({ not: any(isEmpty(kept)) }),
        all({ not: any(isEmpty(back), isEmpty(other), isEmpty(kept)) }),
        all({ not: any(isEmpty(back), isEmpty(kept)) }),
      ],
      [
        'that has the most in common with it',
        all(any(isEmpty(kept), isEmpty('fldNew')), any(isEmpty(kept), isEmpty(added))),
        all(
          any(isEmpty(kept), isEmpty(other)),
          any(isEmpty(back), isEmpty(kept), isEmpty(added), isEmpty(other))
        ),
        all(
          any(isEmpty(kept), isEmpty('fldNew')),
          any(isEmpty(back), isEmpty(kept), isEmpty(added))
        ),
      ],
      [
        'that is not the one of a group without it',
        all(any(isEmpty(kept), isEmpty(added))),
        all(any(isEmpty(back), isEmpty(kept)), any(isEmpty(kept), isEmpty(added))),
        all(any(isEmpty(back)), any(isEmpty(kept), isEmpty(added))),
      ],
    ])('puts a condition back in its group, one %s', (_name, now, filter, expected) => {
      expect(withSaved({ filter: now }, { filter })).toStrictEqual({ filter: expected });
    });

    const is = (fieldId: string, value: number) => ({ fieldId, operator: 'is' as const, value });
    const isNot = (fieldId: string, value: number) => ({
      fieldId,
      operator: 'isNot' as const,
      value,
    });
    it.each<[string, RecordFilterNode, RecordFilterNode, RecordFilterNode]>([
      [
        'to another value',
        all(is(added, 1), any(is(kept, 2))),
        all(is(added, 1), any(is(back, 1), is(kept, 1))),
        all(is(added, 1), any(is(back, 1), is(kept, 2))),
      ],
      [
        'to another value, matching all within any',
        any(is(added, 1), all(is(kept, 2))),
        any(is(added, 1), all(is(back, 1), is(kept, 1))),
        any(is(added, 1), all(is(back, 1), is(kept, 2))),
      ],
      [
        'to another operator',
        all(is(added, 1), any(isNot(kept, 1))),
        all(is(added, 1), any(is(back, 1), is(kept, 1))),
        all(is(added, 1), any(is(back, 1), isNot(kept, 1))),
      ],
      [
        'to another field, with one more added',
        all(is(added, 1), any(is(other, 1), is(added, 2))),
        all(is(added, 1), any(is(back, 1), is(kept, 1))),
        all(is(added, 1), any(is(other, 1), is(added, 2), is(back, 1))),
      ],
      [
        'as was one on the same field beside the group',
        all(is(kept, 3), any(is(kept, 4))),
        all(is(kept, 1), any(is(back, 1), is(kept, 2))),
        all(is(kept, 3), any(is(back, 1), is(kept, 4))),
      ],
      [
        'as was the one of a group like it',
        all(any(is(kept, 3)), is(added, 1), any(is(kept, 4))),
        all(any(is(back, 1), is(kept, 1)), is(added, 1), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 3)), is(added, 1), any(is(back, 2), is(kept, 4))),
      ],
      [
        'when the group like it is gone',
        all(is(added, 1), any(is(kept, 4))),
        all(any(is(back, 1), is(kept, 1)), is(added, 1), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1)), is(added, 1), any(is(back, 2), is(kept, 4))),
      ],
      [
        'to what the one of a group after it is',
        all(any(is(kept, 2)), is(added, 1), any(is(kept, 2))),
        all(any(is(back, 1), is(kept, 1)), is(added, 1), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), is(added, 1), any(is(back, 2), is(kept, 2))),
      ],
      [
        'to what the one of a group after it was, that changed too',
        all(any(is(kept, 2)), is(added, 1), any(is(kept, 3))),
        all(any(is(back, 1), is(kept, 1)), is(added, 1), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), is(added, 1), any(is(back, 2), is(kept, 3))),
      ],
      [
        'to what the one of the group before it is, with nothing beside them',
        all(any(is(kept, 1)), any(is(kept, 1))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 1))),
      ],
      [
        'to what the one of the group after it is, with nothing beside them',
        all(any(is(kept, 2)), any(is(kept, 2))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), any(is(back, 2), is(kept, 2))),
      ],
      [
        'to what the one of the group after it was, that changed too, with nothing between them',
        all(any(is(kept, 2)), any(is(kept, 3))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), any(is(back, 2), is(kept, 3))),
      ],
      [
        'to what the one of the group before it was, that changed too, with nothing between them',
        all(any(is(kept, 0)), any(is(kept, 1))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 0)), any(is(back, 2), is(kept, 1))),
      ],
      [
        'in three groups, each to what the next one was',
        all(any(is(kept, 2)), any(is(kept, 3)), any(is(kept, 4))),
        all(
          any(is(back, 1), is(kept, 1)),
          any(is(back, 2), is(kept, 2)),
          any(is(back, 3), is(kept, 3))
        ),
        all(
          any(is(back, 1), is(kept, 2)),
          any(is(back, 2), is(kept, 3)),
          any(is(back, 3), is(kept, 4))
        ),
      ],
      [
        'in both groups, with a condition added after them',
        all(any(is(kept, 2)), any(is(kept, 3)), is(added, 1)),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), any(is(back, 2), is(kept, 3)), is(added, 1)),
      ],
      [
        'to what the one of the group after it was, that got another operator too',
        all(any(is(kept, 2)), any(isNot(kept, 3))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), any(is(back, 2), isNot(kept, 3))),
      ],
      [
        'the same way, with a condition added after them',
        all(any(is(kept, 2)), any(isNot(kept, 3)), is(added, 1)),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), any(is(back, 2), isNot(kept, 3)), is(added, 1)),
      ],
      [
        'the same way, with a condition added to the group after it',
        all(any(is(kept, 2)), any(isNot(kept, 3), is(added, 1))),
        all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2))),
        all(any(is(back, 1), is(kept, 2)), any(is(back, 2), isNot(kept, 3), is(added, 1))),
      ],
      [
        'in three groups, each to what the next one was, that got other operators too',
        all(any(is(kept, 2)), any(isNot(kept, 3)), any(isNot(kept, 4))),
        all(
          any(is(back, 1), is(kept, 1)),
          any(is(back, 2), is(kept, 2)),
          any(is(back, 3), is(kept, 3))
        ),
        all(
          any(is(back, 1), is(kept, 2)),
          any(is(back, 2), isNot(kept, 3)),
          any(is(back, 3), isNot(kept, 4))
        ),
      ],
      [
        'in both groups within another',
        any(is(added, 1), all(any(is(kept, 2)), any(is(kept, 3)))),
        any(is(added, 1), all(any(is(back, 1), is(kept, 1)), any(is(back, 2), is(kept, 2)))),
        any(is(added, 1), all(any(is(back, 1), is(kept, 2)), any(is(back, 2), is(kept, 3)))),
      ],
      [
        'where the group before it is gone, that shared a condition with it',
        all(is(added, 1), any(is(kept, 4), is(other, 1))),
        all(
          any(is(back, 1), is(kept, 1), is(other, 1)),
          is(added, 1),
          any(is(back, 2), is(kept, 2), is(other, 1))
        ),
        all(any(is(back, 1)), is(added, 1), any(is(back, 2), is(kept, 4), is(other, 1))),
      ],
      [
        'under a not',
        all(is(added, 1), { not: all(is(kept, 2)) }),
        all(is(added, 1), { not: all(is(back, 1), is(kept, 1)) }),
        all(is(added, 1), { not: all(is(back, 1), is(kept, 2)) }),
      ],
    ])(
      'puts a condition back in its group, the other one changed %s',
      (_n, now, filter, expected) => {
        expect(withSaved({ filter: now }, { filter })).toStrictEqual({ filter: expected });
      }
    );

    // Every group there is now was there before, or every one from before still is: none of them
    // was changed, whatever place it stands in.
    it.each<[string, number[], Array<[now: number | undefined, saved?: number]>]>([
      [
        'the first one gone',
        [2],
        [
          [undefined, 1],
          [2, 2],
        ],
      ],
      [
        'the last one gone',
        [1],
        [
          [1, 1],
          [undefined, 2],
        ],
      ],
      ['one added before them', [9, 1, 2], [[9], [1, 1], [2, 2]]],
      ['one added between them', [1, 9, 2], [[1, 1], [9], [2, 2]]],
      ['one added after them', [1, 2, 9], [[1, 1], [2, 2], [9]]],
      [
        'their places changed',
        [2, 1],
        [
          [2, 2],
          [1, 1],
        ],
      ],
    ])('puts a condition back in its group among some alike, with %s', (_name, now, expected) => {
      const group = (value: number | undefined, saved?: number) =>
        any(
          ...(saved === undefined ? [] : [is(back, saved)]),
          ...(value === undefined ? [] : [is(kept, value)])
        );
      expect(
        withSaved(
          { filter: all(...now.map((value) => group(value))) },
          { filter: all(group(1, 1), group(2, 2)) }
        )
      ).toStrictEqual({ filter: all(...expected.map(([value, saved]) => group(value, saved))) });
    });

    it.each<[string, RecordFilterNode, RecordFilterNode, RecordFilterNode]>([
      [
        'the saved filter',
        all(isEmpty(kept)),
        all({ not: any(isEmpty(back), isEmpty(kept)) }),
        all(isEmpty(kept), { not: any(isEmpty(back)) }),
      ],
      [
        'the saved filter, all of it',
        isEmpty(kept),
        { not: any(isEmpty(back), isEmpty(kept)) },
        all(isEmpty(kept), { not: any(isEmpty(back)) }),
      ],
      [
        'the filter there is now',
        all({ not: isEmpty(kept) }),
        all(any(isEmpty(back), isEmpty(kept))),
        all(any({ not: isEmpty(kept) }, isEmpty(back))),
      ],
      [
        'the filter there is now, all of it',
        { not: isEmpty(kept) },
        any(isEmpty(back), isEmpty(kept)),
        any({ not: isEmpty(kept) }, isEmpty(back)),
      ],
    ])('puts a condition back when only one has a NOT: %s', (_name, now, filter, expected) => {
      expect(withSaved({ filter: now }, { filter })).toStrictEqual({ filter: expected });
    });

    /** The same numbers in every run (MINSTD). */
    const randomNumbers = () => {
      let seed = 5152;
      return (below: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % below;
      };
    };

    it.each([
      ['whatever the filter is', 0],
      ['with conditions that are alike', 3],
    ])('keeps a change to a condition where that stands, %s', (_name, alike) => {
      const random = randomNumbers();
      const change = (
        node: RecordFilterNode,
        value: number,
        to: Partial<RecordFilterCondition>
      ): RecordFilterNode => {
        if ('fieldId' in node) return node.value === value ? { ...node, ...to } : node;
        if ('not' in node) return { not: change(node.not, value, to) };
        return { ...node, items: node.items.map((item) => change(item, value, to)) };
      };
      /** The same filter, its numbered conditions with only as many values as `alike`. */
      const likened = (node: RecordFilterNode): RecordFilterNode => {
        if (!alike) return node;
        if ('fieldId' in node) return { ...node, value: Number(node.value) % alike };
        if ('not' in node) return { not: likened(node.not) };
        return { ...node, items: node.items.map(likened) };
      };

      for (let round = 0; round < 2000; round++) {
        let conditions = 0;
        const node = (depth: number): RecordFilterNode => {
          if (!depth || !random(3)) return is([back, kept, other][random(3)]!, ++conditions);
          const items = Array.from({ length: 1 + random(3) }, () => node(depth - 1));
          return random(2) ? all(...items) : any(...items);
        };
        const numbered = node(3);
        const saved = likened(numbered);
        const value = 100 + random(9);
        const to = random(2) ? { value } : { operator: 'isNot' as const, value };
        const target = 1 + random(conditions);
        const expected = likened(change(numbered, target, to));
        const now = ViewQueryDefaults.create({ filter: expected })
          ._unsafeUnwrap()
          .withoutFields((id) => id === back)
          ._unsafeUnwrap()
          .toDto();
        // A change to one that comes back went with it.
        const isBack = JSON.stringify(numbered).includes(
          JSON.stringify({ fieldId: back, operator: 'is', value: target })
        );
        const changed = isBack ? saved : expected;
        expect(withSaved(now, { filter: saved })).toStrictEqual({ filter: changed });
      }
    });

    it.each([
      ['the value of a later one', () => 'is' as const],
      [
        'that and maybe another operator',
        (random: (below: number) => number) => (random(2) ? 'is' : 'isNot'),
      ],
    ] as const)('keeps every condition where it stands when each has got %s', (_name, operator) => {
      const random = randomNumbers();
      const node = (depth: number): RecordFilterNode => {
        if (!depth || !random(3)) return is([back, kept, other][random(3)]!, random(3));
        const items = Array.from({ length: 1 + random(3) }, () => node(depth - 1));
        if (!random(6)) return { not: items[0]! };
        return random(2) ? all(...items) : any(...items);
      };
      const next = (each: RecordFilterNode): RecordFilterNode => {
        if ('fieldId' in each) {
          if (each.fieldId === back) return each;
          return { ...is(each.fieldId, Number(each.value) + 1), operator: operator(random) };
        }
        if ('not' in each) return { not: next(each.not) };
        return { ...each, items: each.items.map(next) };
      };

      for (let round = 0; round < 2000; round++) {
        const saved = node(3);
        const changed = next(saved);
        const now = ViewQueryDefaults.create({ filter: changed })
          ._unsafeUnwrap()
          .withoutFields((id) => id === back)
          ._unsafeUnwrap()
          .toDto();
        expect(withSaved(now, { filter: saved })).toStrictEqual({ filter: changed });
      }
    });

    it('brings back the conditions that fit, and no others, whatever the filters are', () => {
      const random = randomNumbers();
      const node = (depth: number): RecordFilterNode => {
        const kind = depth ? random(5) : 0;
        if (kind < 2) {
          const fieldId = [back, too, kept, other][random(4)]!;
          return { fieldId, operator: random(2) ? 'isEmpty' : 'isNotEmpty', value: null };
        }
        if (kind === 2) return { not: node(depth - 1) };
        const items = Array.from({ length: 1 + random(3) }, () => node(depth - 1));
        return random(2) ? all(...items) : any(...items);
      };
      /** A filter with much in common with another, at other places and with other NOTs. */
      const changed = (from: RecordFilterNode): RecordFilterNode => {
        const kind = random(10);
        if (kind === 0) return node(2);
        if (kind === 1) return { not: from };
        if ('fieldId' in from) return from;
        if ('not' in from) return kind < 4 ? changed(from.not) : { not: changed(from.not) };
        const items = from.items.filter(() => random(6)).map(changed);
        if (kind === 2) items.push(node(1));
        if (!items.length) return node(0);
        return from.conjunction === 'and' && kind !== 3 ? all(...items) : any(...items);
      };
      const conditions = (filter: RecordFilter | undefined) =>
        ViewQueryDefaults.create({ filter })._unsafeUnwrap().conditions();
      const sorted = (of: ReadonlyArray<unknown>) => of.map((each) => JSON.stringify(each)).sort();

      for (let round = 0; round < 2000; round++) {
        const saved = node(4);
        const now = random(4) ? changed(saved) : node(4);
        const changedSince = [too, other].filter(() => random(2));
        const fits = ({ fieldId }: { fieldId: string }) =>
          [back, too].includes(fieldId) && !changedSince.includes(fieldId);

        const { filter } = withSaved({ filter: now }, { filter: saved }, changedSince);
        expect(sorted(conditions(filter))).toEqual(
          sorted([
            ...conditions(now).filter((each) => !fits(each)),
            ...conditions(saved).filter(fits),
          ])
        );
      }
    });

    it('puts a condition back in the group another undo has put back since', () => {
      const saved = all(any(isEmpty(too)), isEmpty(kept), any(isEmpty(back)));
      // The other field came back after this was saved, and its group stands in the same place.
      const now = all(isEmpty(kept), any(isEmpty(other)));
      expect(withSaved({ filter: now }, { filter: saved }, [other])).toStrictEqual({
        filter: all(any(isEmpty(too)), isEmpty(kept), any(isEmpty(other), isEmpty(back))),
      });
      // A group on a field that was there is one another window added.
      expect(withSaved({ filter: now }, { filter: saved })).toStrictEqual({
        filter: all(any(isEmpty(too)), isEmpty(kept), any(isEmpty(other)), any(isEmpty(back))),
      });
    });

    it('keeps apart two groups that were each of one field alone', () => {
      const [first, second] = [any(is(other, 1), is(other, 2)), any(is(back, 1), is(back, 2))];
      expect(withSaved({ filter: all(first) }, { filter: all(second) }, [other])).toStrictEqual({
        filter: all(first, second),
      });
    });

    it('leaves out the saved conditions on a field whose values are of another type now', () => {
      const saved = {
        filter: all(isEmpty(back), any(isEmpty(too), isEmpty(kept))),
        sort: [by(back)],
        group: [by(back)],
        manualSort: false,
      };
      expect(withSaved({ filter: all(any(isEmpty(kept))) }, saved, [back])).toStrictEqual({
        ...saved,
        filter: all(any(isEmpty(too), isEmpty(kept))),
      });
      // One it got since fits it.
      const now = { filter: { fieldId: back, operator: 'isGreater' as const, value: 1 } };
      expect(withSaved(now, saved, [back, too])).toStrictEqual({ ...saved, ...now });
    });

    it.each<[string, string[], string[], string[]]>([
      ['before the one it stood before', [added, kept], [back, kept], [added, back, kept]],
      ['last, when that is gone', [added], [back, kept], [added, back]],
      ['in their order', [added, kept], [back, too, kept], [added, back, too, kept]],
      ['last, when it was', [kept, added], [kept, back], [kept, added, back]],
      ['nowhere, when it was not there', [added], [kept], [added]],
      ['from where it is now', [back, added], [kept, back, added], [back, added]],
    ])('keeps a sort and a group changed since, with what is back %s', (_name, now, saved, ids) => {
      const items = (fieldIds: string[]) => fieldIds.map((id) => by(id));
      const query = (fieldIds: string[], manualSort: boolean) => ({
        sort: items(fieldIds),
        group: items(fieldIds),
        manualSort,
      });
      const next = withSaved(query(now, false), query(saved, true));
      expect(next).toStrictEqual(query(ids, false));
    });

    const [up, down] = [by(kept), by(kept, 'desc')];
    it.each<[string, Array<typeof up>, Array<typeof up>]>([
      ['between the two when both are left', [up, down], [up, by(back), down]],
      ['before the later one when that is left', [down], [by(back), down]],
      ['after the earlier one when that is left', [up], [up, by(back)]],
      ['between the two when they were swapped', [down, up], [down, by(back), up]],
      ['last when neither is left', [by(added)], [by(added), by(back)]],
    ])('puts one that stood between two items of a field back %s', (_where, now, items) => {
      const query = (each: Array<typeof up>) => ({ sort: each, group: each, manualSort: false });
      const next = withSaved(query(now), query([up, by(back), down]));
      expect(next).toStrictEqual(query(items));
    });

    it('puts a sort and a group back as they were, with fields in them more than once', () => {
      const random = randomNumbers();
      for (let round = 0; round < 2000; round++) {
        const items = Array.from({ length: 1 + random(6) }, () =>
          by([back, too, kept, other][random(4)]!, random(2) ? 'asc' : 'desc')
        );
        const saved = { sort: items, group: items, manualSort: false };
        const now = ViewQueryDefaults.create(saved)
          ._unsafeUnwrap()
          .withoutFields((id) => id === back)
          ._unsafeUnwrap()
          .toDto();
        expect(withSaved(now, saved)).toStrictEqual(saved);
      }
    });

    it('drops a sort and a group set on it since, and keeps the rest of the sort as it is now', () => {
      expect(
        withSaved(
          { sort: [by(back)], group: [by(back)], manualSort: false },
          { sort: [by(kept)], manualSort: true }
        )
      ).toStrictEqual({});
      expect(
        withSaved(
          { sort: [by(kept, 'desc')], manualSort: true },
          { sort: [by(back), by(kept)], manualSort: false }
        )
      ).toStrictEqual({ sort: [by(back), by(kept, 'desc')], manualSort: true });
    });

    it('keeps the source filter only while the filter is the same', () => {
      const filterSet = [{ fieldId: kept, operator: 'is' as const, value: 'A' }];
      const query = ViewQueryDefaults.create(
        {},
        { sourceFilter: { conjunction: 'and', filterSet } }
      )._unsafeUnwrap();
      const saved = (dto: ViewQueryDefaultsDTO) =>
        query
          .withSaved(ViewQueryDefaults.create(dto)._unsafeUnwrap(), (id) => id === back)
          ._unsafeUnwrap()
          .sourceFilter();
      expect(saved({ sort: [by(back)] })).toEqual({ conjunction: 'and', filterSet });
      expect(saved({ filter: isEmpty(back) })).toBeUndefined();
    });
  });
});
