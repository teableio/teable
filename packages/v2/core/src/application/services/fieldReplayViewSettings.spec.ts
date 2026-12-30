import { describe, expect, it } from 'vitest';

import { BaseId } from '../../domain/base/BaseId';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldName } from '../../domain/table/fields/FieldName';
import { ConditionalLookupOptions } from '../../domain/table/fields/types/ConditionalLookupOptions';
import { DateField } from '../../domain/table/fields/types/DateField';
import { DateTimeFormatting } from '../../domain/table/fields/types/DateTimeFormatting';
import { getFieldConditionKinds } from '../../domain/table/records/specs/FieldConditionSpecBuilder';
import { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import { ViewQueryDefaults } from '../../domain/table/views/ViewQueryDefaults';
import type {
  RecordFilter,
  RecordFilterCondition,
  RecordFilterNode,
} from '../../queries/RecordFilterDto';
import {
  fieldsAfterReplay,
  viewColumnMetaAfterReplay,
  viewQueryAfterReplay,
} from './fieldReplayViewSettings';

/** `day` and `time` are dates without and with a time, `days` and `times` lookups of those. */
type FieldKind = 'text' | 'number' | 'rating' | 'checkbox' | 'day' | 'time' | 'days' | 'times';
type Kinds = Partial<Record<'amount' | 'other' | 'shown' | 'price', FieldKind>>;

const idOf = (key: string) => FieldId.create(`fld${key[0]!.repeat(16)}`)._unsafeUnwrap();
const nameOf = (key: string) => FieldName.create(key)._unsafeUnwrap();

const formattingOf = (kind: FieldKind) =>
  DateTimeFormatting.create({
    date: 'YYYY-MM-DD',
    time: kind.startsWith('day') ? 'None' : 'HH:mm',
    timeZone: 'utc',
  })._unsafeUnwrap();
const foreignFieldId = FieldId.create(`fld${'f'.repeat(16)}`)._unsafeUnwrap();
const lookupOptions = ConditionalLookupOptions.create({
  foreignTableId: `tbl${'f'.repeat(16)}`,
  lookupFieldId: foreignFieldId.toString(),
  condition: {
    filter: {
      conjunction: 'and',
      filterSet: [{ fieldId: foreignFieldId.toString(), operator: 'isNotEmpty' }],
    },
  },
})._unsafeUnwrap();

/** The same table each time, with the fields it has at some moment and their types then. */
const tableWith = (kinds: Kinds): Table => {
  const builder = Table.builder()
    .withId(TableId.create(`tbl${'r'.repeat(16)}`)._unsafeUnwrap())
    .withBaseId(BaseId.create(`bse${'r'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Replayed')._unsafeUnwrap());
  builder.field().singleLineText().withId(idOf('title')).withName(nameOf('title')).primary().done();
  for (const [key, kind] of Object.entries(kinds)) {
    const date = () => builder.field().date().withFormatting(formattingOf(kind));
    const lookup = () =>
      builder
        .field()
        .conditionalLookup()
        .withConditionalLookupOptions(lookupOptions)
        .withInnerField(
          DateField.create({
            id: foreignFieldId,
            name: nameOf('Foreign'),
            formatting: formattingOf(kind),
          })._unsafeUnwrap()
        );
    const field = {
      text: () => builder.field().singleLineText(),
      number: () => builder.field().number(),
      rating: () => builder.field().rating(),
      checkbox: () => builder.field().checkbox(),
      day: date,
      time: date,
      days: lookup,
      times: lookup,
    }[kind]();
    field.withId(idOf(key)).withName(nameOf(key)).done();
  }
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const condition = (
  key: string,
  operator: RecordFilterCondition['operator'],
  value: unknown = null
) => ({ fieldId: idOf(key).toString(), operator, value }) as RecordFilterCondition;
const field = (key: string) => ({ type: 'field', fieldId: idOf(key).toString() });
const all = (...items: RecordFilterNode[]) => ({ conjunction: 'and' as const, items });

describe('the view settings after a replay', () => {
  /** What a view filters by once `replayed` is back, `saved` with the types the fields had then. */
  const filterAfter = (input: {
    replayed: string;
    before: Kinds;
    after: Kinds;
    now?: RecordFilter;
    /** Missing for a view another window made since. */
    saved?: RecordFilter | null;
    /** Missing in an entry from before the types were kept. */
    savedOn?: Kinds;
  }) => {
    const { now = null, saved, savedOn } = input;
    const [before, after] = [tableWith(input.before), tableWith(input.after)];
    const kinds = savedOn && getFieldConditionKinds(tableWith(savedOn).getFields());
    return viewQueryAfterReplay(
      after,
      fieldsAfterReplay(before, after, idOf(input.replayed), kinds),
      ViewQueryDefaults.create({ filter: now })._unsafeUnwrap(),
      saved === undefined ? undefined : { viewId: 'viw', query: { filter: saved } }
    )
      ._unsafeUnwrap()
      .filter();
  };
  const unrelated = condition('price', 'isGreater', 1);

  describe('with conditions that compare with a field it changed', () => {
    // Other was a text, a number for a while, and is a text again.
    const converted = {
      replayed: 'other',
      before: { amount: 'number', other: 'number', price: 'number' },
      after: { amount: 'number', other: 'text', price: 'number' },
      savedOn: { amount: 'number', other: 'text', price: 'number' },
    } satisfies Partial<Parameters<typeof filterAfter>[0]>;

    it.each(['is', 'isNot', 'isGreater'] as const)(
      'drops one that cannot be evaluated any more, and nothing else: %s',
      (operator) => {
        const now = all(condition('amount', operator, field('other')), unrelated);
        expect(filterAfter({ ...converted, now, saved: null })).toEqual(all(unrelated));
        // A view that was not there to be saved can compare with it as well.
        expect(filterAfter({ ...converted, now })).toEqual(all(unrelated));
      }
    );

    it('keeps one between types that still compare', () => {
      const now = all(condition('amount', 'is', field('other')));
      const after = { ...converted.after, other: 'rating' as const };
      expect(filterAfter({ ...converted, after, now, saved: null })).toEqual(now);
      // The other way around, a text can be the same as a number.
      const reversed = all(condition('other', 'is', field('amount')));
      expect(filterAfter({ ...converted, now: null, saved: reversed })).toEqual(reversed);
    });

    it('keeps one that was saved like that, and one on fields it did not touch', () => {
      const broken = all(condition('amount', 'is', field('other')));
      expect(filterAfter({ ...converted, now: broken, saved: broken })).toEqual(broken);
      // Broken by another window, not by this.
      const apart = all(condition('amount', 'is', field('title')));
      expect(filterAfter({ ...converted, now: apart, saved: null })).toEqual(apart);
      expect(filterAfter({ ...converted, now: apart })).toEqual(apart);
    });
  });

  describe('with dates that have a time or none', () => {
    const withTimes: Kinds = { shown: 'times', other: 'time', price: 'time' };
    const several = condition('shown', 'isNot', field('other'));
    const single = condition('price', 'is', field('other'));
    // The second is nothing the check knows as a date, though PostgreSQL does.
    const valued = ['2026-01-02', '2026-1-2'].map((value) => condition('shown', 'is', value));

    it.each<[string, string, Kinds, RecordFilterCondition[], RecordFilterCondition[]]>([
      [
        'a single date',
        'other',
        { ...withTimes, other: 'day' },
        [several],
        [condition('shown', 'isBefore', field('other')), single],
      ],
      [
        'several dates, computed from it',
        'price',
        { ...withTimes, shown: 'days', price: 'day' },
        [several, condition('other', 'is', field('shown'))],
        [condition('shown', 'isBefore', field('other'))],
      ],
    ])(
      'drops the comparisons with several that have no day to compare: %s lost the time',
      (_what, replayed, after, broken, compared) => {
        const now = all(...broken, ...compared, ...valued);
        const undone = { replayed, before: withTimes, after, now };
        const left = all(...compared, ...valued);
        expect(filterAfter({ ...undone, saved: null, savedOn: after })).toEqual(left);
        expect(filterAfter(undone)).toEqual(left);
        // With a time on both sides again, they compare.
        expect(filterAfter({ replayed, before: after, after: withTimes, now })).toEqual(now);
      }
    );

    it('keeps them when it changed neither of the two', () => {
      const dates: Kinds = { ...withTimes, other: 'day' };
      const renamed = { replayed: 'price', before: dates, after: dates, now: all(several) };
      expect(filterAfter({ ...renamed, saved: null, savedOn: dates })).toEqual(all(several));
      expect(filterAfter(renamed)).toEqual(all(several));
    });

    it('brings back one of them only when the other date still is as it was saved', () => {
      const saved = all(several, ...valued, single);
      const restored = (savedOn: Kinds) =>
        filterAfter({
          replayed: 'shown',
          before: { other: 'day', price: 'time' },
          after: { ...withTimes, other: 'day' },
          now: all(single),
          saved,
          savedOn,
        });
      expect(restored(withTimes)).toEqual(all(...valued, single));
      expect(restored({ ...withTimes, other: 'day' })).toEqual(saved);
    });

    it('brings back the ones with a value on dates that have lost their time since', () => {
      const saved = all(...valued);
      const restored = { replayed: 'shown', before: {}, after: { shown: 'days' }, saved } as const;
      expect(filterAfter({ ...restored, savedOn: { shown: 'times' } })).toEqual(saved);
    });
  });

  it('drops a comparison it brings back when the other field has changed since', () => {
    const saved = all(condition('amount', 'is', field('other')), unrelated);
    const deleted = { replayed: 'amount', saved, savedOn: { amount: 'number', other: 'number' } };
    const after = { amount: 'number', price: 'number' } as const;
    const filtered = (other: FieldKind) =>
      filterAfter({
        ...deleted,
        before: { price: 'number', other },
        after: { ...after, other },
        now: all(unrelated),
      } as Parameters<typeof filterAfter>[0]);
    expect(filtered('text')).toEqual(all(unrelated));
    expect(filtered('rating')).toEqual(saved);
    expect(filtered('number')).toEqual(saved);
  });

  it('keeps a comparison while the other field is missing, and drops it when that does not fit', () => {
    const now = all(condition('amount', 'is', field('other')));
    const before: Kinds = { amount: 'number' };
    const savedOn: Kinds = { amount: 'number', other: 'number', shown: 'text' };
    const filtered = (replayed: string, after: Kinds) =>
      filterAfter({ replayed, before, after, now, saved: now, savedOn });
    expect(filtered('shown', { ...before, shown: 'text' })).toEqual(now);
    expect(filtered('other', { ...before, other: 'number' })).toEqual(now);
    // A formula, of another type since its source was converted.
    expect(filtered('other', { ...before, other: 'text' })).toBeNull();
  });

  describe('from an entry that does not say which types the fields had', () => {
    const restored = (shown: FieldKind, saved: RecordFilter, other: FieldKind = 'number') =>
      filterAfter({
        replayed: 'shown',
        before: { other, price: 'number' },
        after: { shown, other, price: 'number' },
        now: all(unrelated),
        saved,
      });

    it.each<[string, RecordFilterCondition[]]>([
      ['a value', [condition('shown', 'isNot', 'old')]],
      [
        'a value that fits too',
        [condition('shown', 'isNot', 'old'), condition('shown', 'is', '5')],
      ],
      ['an operator', [condition('shown', 'contains', '5'), condition('shown', 'isNotEmpty')]],
      ['the only comparison', [condition('shown', 'contains', field('title'))]],
    ])('drops the conditions on a field of another type now, told by %s', (_by, conditions) => {
      const saved = all(...conditions, unrelated);
      expect(restored('text', saved)).toEqual(saved);
      expect(restored('number', saved)).toEqual(all(unrelated));
    });

    it('keeps the ones on a field of the same type, whatever happened to another', () => {
      const compared = condition('shown', 'isGreater', field('other'));
      const saved = all(condition('shown', 'isGreater', 1), compared, unrelated);
      expect(restored('number', saved)).toEqual(saved);
      expect(restored('number', saved, 'text')).toEqual(
        all(condition('shown', 'isGreater', 1), unrelated)
      );
    });

    it('keeps the ones with a number that is written as text, unless it cannot be read', () => {
      const written = all(
        condition('shown', 'isGreater', '1e3'),
        condition('shown', 'isLessEqual', ' 2500 '),
        condition('shown', 'isNot', '1.5e3'),
        unrelated
      );
      expect(restored('number', written)).toEqual(written);
      const tooLarge = all(condition('shown', 'isLess', '1e400'), unrelated);
      expect(restored('number', tooLarge)).toEqual(all(unrelated));
    });

    it('keeps the ones that fit when nothing tells the types apart', () => {
      const saved = all(condition('shown', 'isNotEmpty'), condition('shown', 'is', '5'));
      expect(restored('number', saved)).toEqual(all(unrelated, ...saved.items));
    });
  });

  describe('for a column statistic', () => {
    const statisticAfter = (shown: FieldKind, statisticFunc: string | null, savedOn?: Kinds) => {
      const after = tableWith({ shown });
      const kinds = savedOn && getFieldConditionKinds(tableWith(savedOn).getFields());
      const fields = fieldsAfterReplay(tableWith({}), after, idOf('shown'), kinds);
      return viewColumnMetaAfterReplay(after, fields, idOf('shown'), {
        width: 200,
        ...(statisticFunc === null ? {} : { statisticFunc }),
      } as never);
    };

    it('leaves out one its field does not have any more', () => {
      expect(statisticAfter('text', 'sum', { shown: 'number' })).toEqual({ width: 200 });
      expect(statisticAfter('text', 'sum')).toEqual({ width: 200 });
    });

    it('keeps one that fits, or that was like that', () => {
      const filled = { width: 200, statisticFunc: 'percentFilled' };
      expect(statisticAfter('text', 'percentFilled', { shown: 'number' })).toEqual(filled);
      expect(statisticAfter('text', 'percentFilled')).toEqual(filled);
      const sum = { width: 200, statisticFunc: 'sum' };
      expect(statisticAfter('number', 'sum', { shown: 'number' })).toEqual(sum);
      expect(statisticAfter('text', 'sum', { shown: 'text' })).toEqual(sum);
      expect(statisticAfter('text', null)).toEqual({ width: 200 });
    });
  });
});
