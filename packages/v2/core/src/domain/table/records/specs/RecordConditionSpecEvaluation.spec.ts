import { describe, expect, it, vi } from 'vitest';

import type { Field } from '../../fields/Field';
import { FieldId } from '../../fields/FieldId';
import { FieldName } from '../../fields/FieldName';
import { CheckboxField } from '../../fields/types/CheckboxField';
import { ConditionalLookupField } from '../../fields/types/ConditionalLookupField';
import { ConditionalLookupOptions } from '../../fields/types/ConditionalLookupOptions';
import { DateField } from '../../fields/types/DateField';
import { DateTimeFormatting } from '../../fields/types/DateTimeFormatting';
import { LookupField } from '../../fields/types/LookupField';
import { LookupOptions } from '../../fields/types/LookupOptions';
import { MultipleSelectField } from '../../fields/types/MultipleSelectField';
import { NumberField } from '../../fields/types/NumberField';
import { SelectOption } from '../../fields/types/SelectOption';
import { SingleLineTextField } from '../../fields/types/SingleLineTextField';
import { SingleSelectField } from '../../fields/types/SingleSelectField';
import { UserField } from '../../fields/types/UserField';
import { UserMultiplicity } from '../../fields/types/UserMultiplicity';
import { TableId } from '../../TableId';
import { RecordId } from '../RecordId';
import { TableRecord } from '../TableRecord';
import { TableRecordCellValue } from '../TableRecordFields';
import { CheckboxConditionSpec } from './CheckboxConditionSpec';
import { ConditionalLookupConditionSpec } from './ConditionalLookupConditionSpec';
import { DateConditionSpec } from './DateConditionSpec';
import { FormulaConditionSpec } from './FormulaConditionSpec';
import { MultipleSelectConditionSpec } from './MultipleSelectConditionSpec';
import { NumberConditionSpec } from './NumberConditionSpec';
import type { DateConditionOperator } from './RecordConditionOperators';
import {
  RecordConditionDateValue,
  RecordConditionFieldReferenceValue,
  RecordConditionLiteralListValue,
  RecordConditionLiteralValue,
} from './RecordConditionValues';
import { SingleLineTextConditionSpec } from './SingleLineTextConditionSpec';
import { SingleSelectConditionSpec } from './SingleSelectConditionSpec';
import { UserConditionSpec } from './UserConditionSpec';

const fieldId = (seed: string) => FieldId.create(`fld${seed.repeat(16)}`)._unsafeUnwrap();
const fieldName = (name: string) => FieldName.create(name)._unsafeUnwrap();
const tableId = (seed: string) => TableId.create(`tbl${seed.repeat(16)}`)._unsafeUnwrap();
const recordId = (seed: string) => RecordId.create(`rec${seed.repeat(16)}`)._unsafeUnwrap();
const cell = (value: unknown) => TableRecordCellValue.create(value)._unsafeUnwrap();

const buildSelectOption = (name: string) =>
  SelectOption.create({ name, color: 'blue' })._unsafeUnwrap();

const buildLookupField = (innerField: Field, seed: string, isMultipleCellValue = true) =>
  LookupField.create({
    id: fieldId(seed),
    name: fieldName(`${innerField.name().toString()} Lookup`),
    innerField,
    lookupOptions: LookupOptions.create({
      linkFieldId: fieldId('r').toString(),
      lookupFieldId: innerField.id().toString(),
      foreignTableId: tableId(seed).toString(),
    })._unsafeUnwrap(),
    isMultipleCellValue,
  })._unsafeUnwrap();

const buildBaseRecord = () => {
  const textField = SingleLineTextField.create({
    id: fieldId('a'),
    name: fieldName('Text'),
  })._unsafeUnwrap();
  const numberField = NumberField.create({
    id: fieldId('b'),
    name: fieldName('Number'),
  })._unsafeUnwrap();
  const dateField = DateField.create({
    id: fieldId('c'),
    name: fieldName('Date'),
  })._unsafeUnwrap();
  const singleSelectField = SingleSelectField.create({
    id: fieldId('d'),
    name: fieldName('Status'),
    options: [buildSelectOption('Open')],
  })._unsafeUnwrap();
  const multipleSelectField = MultipleSelectField.create({
    id: fieldId('e'),
    name: fieldName('Tags'),
    options: [buildSelectOption('Alpha'), buildSelectOption('Beta')],
  })._unsafeUnwrap();
  const emptyStringField = SingleLineTextField.create({
    id: fieldId('f'),
    name: fieldName('EmptyText'),
  })._unsafeUnwrap();
  const emptyArrayField = MultipleSelectField.create({
    id: fieldId('g'),
    name: fieldName('EmptyList'),
    options: [buildSelectOption('X')],
  })._unsafeUnwrap();
  const objectField = SingleLineTextField.create({
    id: fieldId('h'),
    name: fieldName('Object'),
  })._unsafeUnwrap();
  const referenceField = SingleLineTextField.create({
    id: fieldId('i'),
    name: fieldName('Ref'),
  })._unsafeUnwrap();
  const referenceTargetField = SingleLineTextField.create({
    id: fieldId('j'),
    name: fieldName('RefTarget'),
  })._unsafeUnwrap();
  const referenceListField = MultipleSelectField.create({
    id: fieldId('k'),
    name: fieldName('RefList'),
    options: [buildSelectOption('Alpha')],
  })._unsafeUnwrap();
  const checkboxField = CheckboxField.create({
    id: fieldId('l'),
    name: fieldName('Flag'),
  })._unsafeUnwrap();
  const ownerField = UserField.create({
    id: fieldId('m'),
    name: fieldName('Owner'),
    isMultiple: UserMultiplicity.single(),
  })._unsafeUnwrap();
  const assigneesField = UserField.create({
    id: fieldId('n'),
    name: fieldName('Assignees'),
    isMultiple: UserMultiplicity.multiple(),
  })._unsafeUnwrap();
  const manyAssigneesField = UserField.create({
    id: fieldId('o'),
    name: fieldName('ManyAssignees'),
    isMultiple: UserMultiplicity.multiple(),
  })._unsafeUnwrap();
  const otherOwnerField = UserField.create({
    id: fieldId('p'),
    name: fieldName('OtherOwner'),
    isMultiple: UserMultiplicity.single(),
  })._unsafeUnwrap();

  const alice = { id: 'usrAlice', title: 'Alice' };
  const bob = { id: 'usrBob', title: 'Bob' };

  const record = TableRecord.create({
    id: recordId('a'),
    tableId: tableId('a'),
    fieldValues: [
      { fieldId: textField.id(), value: cell('hello world') },
      { fieldId: numberField.id(), value: cell(10) },
      { fieldId: dateField.id(), value: cell('2024-01-02T00:00:00.000Z') },
      { fieldId: singleSelectField.id(), value: cell('Open') },
      { fieldId: multipleSelectField.id(), value: cell(['Alpha', 'Beta']) },
      { fieldId: emptyStringField.id(), value: cell('') },
      { fieldId: emptyArrayField.id(), value: cell([]) },
      { fieldId: objectField.id(), value: cell({ value: 1 }) },
      { fieldId: referenceField.id(), value: cell('match') },
      { fieldId: referenceTargetField.id(), value: cell('match') },
      { fieldId: referenceListField.id(), value: cell(['Alpha', 'Beta']) },
      { fieldId: checkboxField.id(), value: cell(true) },
      { fieldId: ownerField.id(), value: cell(alice) },
      { fieldId: assigneesField.id(), value: cell([alice]) },
      { fieldId: manyAssigneesField.id(), value: cell([alice, bob]) },
      { fieldId: otherOwnerField.id(), value: cell(bob) },
    ],
  })._unsafeUnwrap();

  return {
    record,
    textField,
    numberField,
    dateField,
    singleSelectField,
    multipleSelectField,
    emptyStringField,
    emptyArrayField,
    objectField,
    referenceField,
    referenceTargetField,
    referenceListField,
    checkboxField,
    ownerField,
    assigneesField,
    manyAssigneesField,
    otherOwnerField,
  };
};

describe('RecordConditionSpec evaluation', () => {
  it('evaluates string and number operators', () => {
    const { record, textField, numberField } = buildBaseRecord();
    const contains = SingleLineTextConditionSpec.create(
      textField,
      'contains',
      RecordConditionLiteralValue.create('hello')._unsafeUnwrap()
    );
    const doesNotContain = SingleLineTextConditionSpec.create(
      textField,
      'doesNotContain',
      RecordConditionLiteralValue.create('nope')._unsafeUnwrap()
    );
    const isNot = SingleLineTextConditionSpec.create(
      textField,
      'isNot',
      RecordConditionLiteralValue.create('nope')._unsafeUnwrap()
    );
    const isGreater = NumberConditionSpec.create(
      numberField,
      'isGreater',
      RecordConditionLiteralValue.create(5)._unsafeUnwrap()
    );
    const isLessEqual = NumberConditionSpec.create(
      numberField,
      'isLessEqual',
      RecordConditionLiteralValue.create(10)._unsafeUnwrap()
    );

    expect(contains.isSatisfiedBy(record)).toBe(true);
    expect(doesNotContain.isSatisfiedBy(record)).toBe(true);
    expect(isNot.isSatisfiedBy(record)).toBe(true);
    expect(isGreater.isSatisfiedBy(record)).toBe(true);
    expect(isLessEqual.isSatisfiedBy(record)).toBe(true);

    const badRecord = TableRecord.create({
      id: recordId('b'),
      tableId: tableId('a'),
      fieldValues: [{ fieldId: numberField.id(), value: cell('ten') }],
    })._unsafeUnwrap();
    expect(isGreater.isSatisfiedBy(badRecord)).toBe(false);
  });

  it('evaluates scalar operators against multi-valued stored lookup values', () => {
    const { record, textField, numberField, dateField } = buildBaseRecord();
    const lookupRecord = TableRecord.create({
      id: record.id(),
      tableId: record.tableId(),
      fieldValues: [
        { fieldId: textField.id(), value: cell(['Allowed foreign', 'Other foreign']) },
        { fieldId: numberField.id(), value: cell([3, 10]) },
        {
          fieldId: dateField.id(),
          value: cell(['2024-01-02T00:00:00.000Z', '2024-01-05T00:00:00.000Z']),
        },
      ],
    })._unsafeUnwrap();
    const is = SingleLineTextConditionSpec.create(
      textField,
      'is',
      RecordConditionLiteralValue.create('Allowed foreign')._unsafeUnwrap()
    );
    const isNot = SingleLineTextConditionSpec.create(
      textField,
      'isNot',
      RecordConditionLiteralValue.create('Blocked foreign')._unsafeUnwrap()
    );
    const contains = SingleLineTextConditionSpec.create(
      textField,
      'contains',
      RecordConditionLiteralValue.create('foreign')._unsafeUnwrap()
    );
    const numberGreater = NumberConditionSpec.create(
      numberField,
      'isGreater',
      RecordConditionLiteralValue.create(5)._unsafeUnwrap()
    );
    const dateBefore = DateConditionSpec.create(
      dateField,
      'isBefore',
      RecordConditionLiteralValue.create('2024-01-03T00:00:00.000Z')._unsafeUnwrap()
    );

    expect(is.isSatisfiedBy(lookupRecord)).toBe(true);
    expect(isNot.isSatisfiedBy(lookupRecord)).toBe(true);
    expect(contains.isSatisfiedBy(lookupRecord)).toBe(true);
    expect(numberGreater.isSatisfiedBy(lookupRecord)).toBe(true);
    expect(dateBefore.isSatisfiedBy(lookupRecord)).toBe(true);
  });

  it('evaluates date operators with literal and date values', () => {
    const { record, dateField } = buildBaseRecord();
    const before = DateConditionSpec.create(
      dateField,
      'isBefore',
      RecordConditionLiteralValue.create('2024-01-03T00:00:00.000Z')._unsafeUnwrap()
    );
    const exactDate = RecordConditionDateValue.create({
      mode: 'exactDate',
      exactDate: '2024-01-02T00:00:00.000Z',
      timeZone: 'utc',
    })._unsafeUnwrap();
    const exact = DateConditionSpec.create(dateField, 'is', exactDate);

    expect(before.isSatisfiedBy(record)).toBe(true);
    expect(exact.isSatisfiedBy(record)).toBe(true);

    const badRecord = TableRecord.create({
      id: recordId('c'),
      tableId: tableId('a'),
      fieldValues: [{ fieldId: dateField.id(), value: cell('not-a-date') }],
    })._unsafeUnwrap();
    expect(before.isSatisfiedBy(badRecord)).toBe(false);
  });

  it('resolves relative date modes to the same day boundaries as SQL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T02:00:00.000Z')); // 10:00 in Asia/Shanghai
    try {
      const { dateField } = buildBaseRecord();
      const timeZone = 'Asia/Shanghai';

      const dateValue = (config: Record<string, unknown>) =>
        RecordConditionDateValue.create({ timeZone, ...config })._unsafeUnwrap();
      const spec = (operator: DateConditionOperator, config: Record<string, unknown>) =>
        DateConditionSpec.create(dateField, operator, dateValue(config));
      const recordAt = (iso: string) =>
        TableRecord.create({
          id: recordId('e'),
          tableId: tableId('a'),
          fieldValues: [{ fieldId: dateField.id(), value: cell(iso) }],
        })._unsafeUnwrap();

      const isToday = spec('is', { mode: 'today' });
      expect(isToday.isSatisfiedBy(recordAt('2026-12-07T15:30:00.000Z'))).toBe(true); // 23:30 local
      expect(isToday.isSatisfiedBy(recordAt('2026-12-07T16:30:00.000Z'))).toBe(false); // next day
      expect(isToday.isSatisfiedBy(recordAt('2026-12-06T15:59:00.000Z'))).toBe(false); // prior day

      const isAfterToday = spec('isAfter', { mode: 'today' });
      expect(isAfterToday.isSatisfiedBy(recordAt('2026-12-07T16:30:00.000Z'))).toBe(true);
      expect(isAfterToday.isSatisfiedBy(recordAt('2026-12-07T15:30:00.000Z'))).toBe(false);

      const isBeforeToday = spec('isBefore', { mode: 'today' });
      expect(isBeforeToday.isSatisfiedBy(recordAt('2026-12-06T15:30:00.000Z'))).toBe(true);
      expect(isBeforeToday.isSatisfiedBy(recordAt('2026-12-07T00:00:00.000Z'))).toBe(false);
      // The Shanghai day starts at 16:00Z; isBefore must exclude the boundary.
      expect(isBeforeToday.isSatisfiedBy(recordAt('2026-12-06T16:00:00.000Z'))).toBe(false);

      const isOnOrBeforeToday = spec('isOnOrBefore', { mode: 'today' });
      expect(isOnOrBeforeToday.isSatisfiedBy(recordAt('2026-12-07T15:59:59.999Z'))).toBe(true);
      expect(isOnOrBeforeToday.isSatisfiedBy(recordAt('2026-12-07T16:00:00.000Z'))).toBe(false);

      const isOnOrAfterToday = spec('isOnOrAfter', { mode: 'today' });
      expect(isOnOrAfterToday.isSatisfiedBy(recordAt('2026-12-06T16:00:00.000Z'))).toBe(true);
      expect(isOnOrAfterToday.isSatisfiedBy(recordAt('2026-12-06T15:59:59.999Z'))).toBe(false);

      const yesterdayOnly = spec('isWithIn', { mode: 'yesterday' });
      expect(yesterdayOnly.isSatisfiedBy(recordAt('2026-12-06T15:30:00.000Z'))).toBe(true);
      expect(yesterdayOnly.isSatisfiedBy(recordAt('2026-12-07T00:00:00.000Z'))).toBe(false);

      const threeDaysAgo = spec('is', { mode: 'daysAgo', numberOfDays: 3 });
      expect(threeDaysAgo.isSatisfiedBy(recordAt('2026-12-04T10:00:00.000Z'))).toBe(true);
      expect(threeDaysAgo.isSatisfiedBy(recordAt('2026-12-05T10:00:00.000Z'))).toBe(false);

      const exactShanghaiDay = spec('is', {
        mode: 'exactDate',
        exactDate: '2026-12-07T00:00:00.000Z',
      });
      expect(exactShanghaiDay.isSatisfiedBy(recordAt('2026-12-06T20:00:00.000Z'))).toBe(true);
      expect(exactShanghaiDay.isSatisfiedBy(recordAt('2026-12-07T16:30:00.000Z'))).toBe(false);

      const december = spec('is', {
        mode: 'dateRange',
        exactDate: '2026-12-01T00:00:00.000Z',
        exactDateEnd: '2026-12-31T00:00:00.000Z',
      });
      expect(december.isSatisfiedBy(recordAt('2026-12-20T00:00:00.000Z'))).toBe(true);
      expect(december.isSatisfiedBy(recordAt('2027-01-05T00:00:00.000Z'))).toBe(false);

      const recordWithoutDate = TableRecord.create({
        id: recordId('g'),
        tableId: tableId('a'),
        fieldValues: [],
      })._unsafeUnwrap();
      expect(isToday.isSatisfiedBy(recordWithoutDate)).toBe(false);
      expect(isAfterToday.isSatisfiedBy(recordWithoutDate)).toBe(false);
      expect(spec('isNot', { mode: 'today' }).isSatisfiedBy(recordWithoutDate)).toBe(true);

      const invertedRange = spec('is', {
        mode: 'dateRange',
        exactDate: '2026-12-31T00:00:00.000Z',
        exactDateEnd: '2026-12-01T00:00:00.000Z',
      });
      expect(invertedRange.isSatisfiedBy(recordWithoutDate)).toBe(true);
      expect(invertedRange.isSatisfiedBy(recordAt('2027-06-01T00:00:00.000Z'))).toBe(true);
      expect(
        spec('isNot', {
          mode: 'dateRange',
          exactDate: '2026-12-01T00:00:00.000Z',
          exactDateEnd: '2026-12-31T00:00:00.000Z',
        }).isSatisfiedBy(recordWithoutDate)
      ).toBe(true);

      const arrayRecord = (values: unknown[]) =>
        TableRecord.create({
          id: recordId('h'),
          tableId: tableId('a'),
          fieldValues: [{ fieldId: dateField.id(), value: cell(values) }],
        })._unsafeUnwrap();

      expect(isAfterToday.isSatisfiedBy(arrayRecord(['2026-12-09T00:00:00.000Z']))).toBe(true);
      expect(isAfterToday.isSatisfiedBy(arrayRecord(['2026-12-05T00:00:00.000Z']))).toBe(false);
      expect(isToday.isSatisfiedBy(arrayRecord(['2026-12-06T20:00:00.000Z']))).toBe(true);
      expect(
        isBeforeToday.isSatisfiedBy(
          arrayRecord(['2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z'])
        )
      ).toBe(true);
      expect(
        spec('isNot', { mode: 'today' }).isSatisfiedBy(arrayRecord(['2026-12-09T00:00:00.000Z']))
      ).toBe(true);
      expect(
        spec('isNot', { mode: 'today' }).isSatisfiedBy(arrayRecord(['2026-12-07T00:00:00.000Z']))
      ).toBe(false);
      expect(spec('isNot', { mode: 'today' }).isSatisfiedBy(arrayRecord([]))).toBe(true);
      expect(spec('isNot', { mode: 'today' }).isSatisfiedBy(arrayRecord([null]))).toBe(true);

      const microsecondSpec = spec('is', {
        mode: 'exactDateTime',
        exactDate: '2026-12-07T00:00:00.000Z',
      });
      expect(microsecondSpec.isSatisfiedBy(recordAt('2026-12-07T00:00:00.000Z'))).toBe(true);
      expect(microsecondSpec.isSatisfiedBy(recordAt('2026-12-07T00:00:00.0005Z'))).toBe(false);
      expect(
        spec('isAfter', {
          mode: 'exactDateTime',
          exactDate: '2026-12-07T00:00:00.000Z',
        }).isSatisfiedBy(recordAt('2026-12-07T00:00:00.0005Z'))
      ).toBe(true);

      const instantLiteral = DateConditionSpec.create(
        dateField,
        'is',
        RecordConditionLiteralValue.create('2026-12-07T00:00:00+00:00')._unsafeUnwrap()
      );
      expect(instantLiteral.isSatisfiedBy(recordAt('2026-12-07T00:00:00.000Z'))).toBe(true);
      expect(
        DateConditionSpec.create(
          dateField,
          'isNot',
          RecordConditionLiteralValue.create('2026-12-07T00:00:00+00:00')._unsafeUnwrap()
        ).isSatisfiedBy(recordAt('2026-12-07T00:00:00.000Z'))
      ).toBe(false);

      const fractionalLiteral = DateConditionSpec.create(
        dateField,
        'isBefore',
        RecordConditionLiteralValue.create(1796601600000.5)._unsafeUnwrap()
      );
      expect(fractionalLiteral.isSatisfiedBy(recordAt('2026-12-07T00:00:00.000Z'))).toBe(true);

      expect(
        isBeforeToday.isSatisfiedBy(
          arrayRecord(['2026-12-20T00:00:00.000Z', '2026-12-01T00:00:00.000Z'])
        )
      ).toBe(true);

      const conditionalDateField = ConditionalLookupField.create({
        id: fieldId('r'),
        name: fieldName('ConditionalDate'),
        innerField: dateField,
        conditionalLookupOptions: ConditionalLookupOptions.create({
          foreignTableId: tableId('r').toString(),
          lookupFieldId: dateField.id().toString(),
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: dateField.id().toString(), operator: 'isNotEmpty' }],
            },
          },
        })._unsafeUnwrap(),
        isMultipleCellValue: true,
      })._unsafeUnwrap();
      const dateList = buildLookupField(dateField, 't');
      const invalidComparison = conditionalDateField.spec().create({
        operator: 'isAfter',
        value: RecordConditionFieldReferenceValue.create(dateList)._unsafeUnwrap(),
      });
      expect(invalidComparison._unsafeUnwrapErr().tags).toContain('validation');
      const scalarDate = buildLookupField(dateField, 'u', false);
      const afterScalar = conditionalDateField
        .spec()
        .create({
          operator: 'isAfter',
          value: RecordConditionFieldReferenceValue.create(scalarDate)._unsafeUnwrap(),
        })
        ._unsafeUnwrap();
      const compareTo = (threshold: string) =>
        afterScalar.isSatisfiedBy(
          TableRecord.create({
            id: recordId('j'),
            tableId: tableId('a'),
            fieldValues: [
              { fieldId: conditionalDateField.id(), value: cell(['2026-12-09T00:00:00.000Z']) },
              { fieldId: scalarDate.id(), value: cell(threshold) },
            ],
          })._unsafeUnwrap()
        );
      expect(compareTo('2026-12-08T00:00:00.000Z')).toBe(true);
      expect(compareTo('2026-12-10T00:00:00.000Z')).toBe(false);
      const conditionalSpec = ConditionalLookupConditionSpec.create(
        conditionalDateField,
        'isAfter',
        dateValue({ mode: 'today' })
      );
      const conditionalRecord = (values: unknown[]) =>
        TableRecord.create({
          id: recordId('i'),
          tableId: tableId('a'),
          fieldValues: [{ fieldId: conditionalDateField.id(), value: cell(values) }],
        })._unsafeUnwrap();
      expect(
        conditionalSpec.isSatisfiedBy(
          conditionalRecord(['2026-12-05T00:00:00.000Z', '2026-12-09T00:00:00.000Z'])
        )
      ).toBe(true);
      expect(conditionalSpec.isSatisfiedBy(conditionalRecord(['2026-12-05T00:00:00.000Z']))).toBe(
        false
      );
      expect(conditionalSpec.isSatisfiedBy(conditionalRecord([]))).toBe(false);

      const monthField = DateField.create({
        id: fieldId('q'),
        name: fieldName('Month'),
        formatting: DateTimeFormatting.create({
          date: 'YYYY-MM',
          time: 'None',
          timeZone,
        })._unsafeUnwrap(),
      })._unsafeUnwrap();
      const decemberMonth = DateConditionSpec.create(
        monthField,
        'is',
        dateValue({ mode: 'exactFormatDate', exactDate: '2026-12-07T00:00:00.000Z' })
      );
      const monthRecord = (iso: string) =>
        TableRecord.create({
          id: recordId('f'),
          tableId: tableId('a'),
          fieldValues: [{ fieldId: monthField.id(), value: cell(iso) }],
        })._unsafeUnwrap();
      expect(decemberMonth.isSatisfiedBy(monthRecord('2026-12-20T00:00:00.000Z'))).toBe(true);
      expect(decemberMonth.isSatisfiedBy(monthRecord('2027-01-05T00:00:00.000Z'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evaluates array operators with list and scalar values', () => {
    const { record, multipleSelectField, singleSelectField } = buildBaseRecord();
    const hasAny = MultipleSelectConditionSpec.create(
      multipleSelectField,
      'hasAnyOf',
      RecordConditionLiteralListValue.create(['Beta', 'Gamma'])._unsafeUnwrap()
    );
    const hasAll = MultipleSelectConditionSpec.create(
      multipleSelectField,
      'hasAllOf',
      RecordConditionLiteralListValue.create(['Alpha', 'Beta'])._unsafeUnwrap()
    );
    const isExactly = MultipleSelectConditionSpec.create(
      multipleSelectField,
      'isExactly',
      RecordConditionLiteralListValue.create(['Beta', 'Alpha'])._unsafeUnwrap()
    );
    const isNotExactly = MultipleSelectConditionSpec.create(
      multipleSelectField,
      'isNotExactly',
      RecordConditionLiteralListValue.create(['Alpha'])._unsafeUnwrap()
    );
    const hasNone = MultipleSelectConditionSpec.create(
      multipleSelectField,
      'hasNoneOf',
      RecordConditionLiteralListValue.create(['Gamma'])._unsafeUnwrap()
    );

    expect(hasAny.isSatisfiedBy(record)).toBe(true);
    expect(hasAll.isSatisfiedBy(record)).toBe(true);
    expect(isExactly.isSatisfiedBy(record)).toBe(true);
    expect(isNotExactly.isSatisfiedBy(record)).toBe(true);
    expect(hasNone.isSatisfiedBy(record)).toBe(true);

    const isAnyOf = SingleSelectConditionSpec.create(
      singleSelectField,
      'isAnyOf',
      RecordConditionLiteralListValue.create(['Open', 'Closed'])._unsafeUnwrap()
    );
    const isNoneOf = SingleSelectConditionSpec.create(
      singleSelectField,
      'isNoneOf',
      RecordConditionLiteralListValue.create(['Closed'])._unsafeUnwrap()
    );
    expect(isAnyOf.isSatisfiedBy(record)).toBe(true);
    expect(isNoneOf.isSatisfiedBy(record)).toBe(true);

    const badRecord = TableRecord.create({
      id: recordId('d'),
      tableId: tableId('a'),
      fieldValues: [{ fieldId: multipleSelectField.id(), value: cell({ value: 1 }) }],
    })._unsafeUnwrap();
    expect(hasAny.isSatisfiedBy(badRecord)).toBe(false);
  });

  it('handles empty operators and missing values', () => {
    const { record, emptyStringField, emptyArrayField } = buildBaseRecord();
    const missingField = SingleLineTextField.create({
      id: fieldId('z'),
      name: fieldName('Missing'),
    })._unsafeUnwrap();

    const emptyText = SingleLineTextConditionSpec.create(emptyStringField, 'isEmpty');
    const notEmptyText = SingleLineTextConditionSpec.create(emptyStringField, 'isNotEmpty');
    const emptyList = MultipleSelectConditionSpec.create(emptyArrayField, 'isEmpty');
    const missingEmpty = SingleLineTextConditionSpec.create(missingField, 'isEmpty');
    const missingNotEmpty = SingleLineTextConditionSpec.create(missingField, 'isNotEmpty');

    expect(emptyText.isSatisfiedBy(record)).toBe(true);
    expect(notEmptyText.isSatisfiedBy(record)).toBe(false);
    expect(emptyList.isSatisfiedBy(record)).toBe(true);
    expect(missingEmpty.isSatisfiedBy(record)).toBe(true);
    expect(missingNotEmpty.isSatisfiedBy(record)).toBe(false);

    const requiresValue = SingleLineTextConditionSpec.create(emptyStringField, 'contains');
    expect(requiresValue.isSatisfiedBy(record)).toBe(false);
  });

  it('resolves field reference values', () => {
    const {
      record,
      referenceField,
      referenceTargetField,
      multipleSelectField,
      referenceListField,
      objectField,
    } = buildBaseRecord();
    const referenceValue =
      RecordConditionFieldReferenceValue.create(referenceTargetField)._unsafeUnwrap();
    const referenceSpec = SingleLineTextConditionSpec.create(referenceField, 'is', referenceValue);
    expect(referenceSpec.isSatisfiedBy(record)).toBe(true);

    const listReference =
      RecordConditionFieldReferenceValue.create(referenceListField)._unsafeUnwrap();
    const listSpec = MultipleSelectConditionSpec.create(
      multipleSelectField,
      'isExactly',
      listReference
    );
    expect(listSpec.isSatisfiedBy(record)).toBe(true);

    const invalidReference = RecordConditionFieldReferenceValue.create(objectField)._unsafeUnwrap();
    const invalidSpec = SingleLineTextConditionSpec.create(referenceField, 'is', invalidReference);
    expect(invalidSpec.isSatisfiedBy(record)).toBe(false);
  });

  it('matches user field references across single and multiple values', () => {
    const { record, ownerField, assigneesField, manyAssigneesField, otherOwnerField } =
      buildBaseRecord();

    const singleToMulti = UserConditionSpec.create(
      ownerField,
      'is',
      RecordConditionFieldReferenceValue.create(assigneesField)._unsafeUnwrap()
    );
    const multiToSingle = UserConditionSpec.create(
      assigneesField,
      'is',
      RecordConditionFieldReferenceValue.create(ownerField)._unsafeUnwrap()
    );
    const multiToSingleMismatch = UserConditionSpec.create(
      manyAssigneesField,
      'is',
      RecordConditionFieldReferenceValue.create(ownerField)._unsafeUnwrap()
    );
    const multiToOtherSingle = UserConditionSpec.create(
      assigneesField,
      'is',
      RecordConditionFieldReferenceValue.create(otherOwnerField)._unsafeUnwrap()
    );
    const singleToMultiIsNot = UserConditionSpec.create(
      otherOwnerField,
      'isNot',
      RecordConditionFieldReferenceValue.create(assigneesField)._unsafeUnwrap()
    );
    const multiToSingleIsNot = UserConditionSpec.create(
      manyAssigneesField,
      'isNot',
      RecordConditionFieldReferenceValue.create(ownerField)._unsafeUnwrap()
    );

    expect(singleToMulti.isSatisfiedBy(record)).toBe(true);
    expect(multiToSingle.isSatisfiedBy(record)).toBe(true);
    expect(multiToSingleMismatch.isSatisfiedBy(record)).toBe(false);
    expect(multiToOtherSingle.isSatisfiedBy(record)).toBe(false);
    expect(singleToMultiIsNot.isSatisfiedBy(record)).toBe(true);
    expect(multiToSingleIsNot.isSatisfiedBy(record)).toBe(true);
  });

  it('matches user operators against lookup fields with user inner fields', () => {
    const { ownerField } = buildBaseRecord();
    const lookupField = buildLookupField(ownerField, 'q');
    const alice = { id: 'usrAlice', title: 'Alice' };

    const record = TableRecord.create({
      id: recordId('q'),
      tableId: tableId('q'),
      fieldValues: [{ fieldId: lookupField.id(), value: cell([alice]) }],
    })._unsafeUnwrap();

    const hasAny = UserConditionSpec.create(
      lookupField,
      'hasAnyOf',
      RecordConditionLiteralListValue.create(['usrAlice'])._unsafeUnwrap()
    );
    const is = UserConditionSpec.create(
      lookupField,
      'is',
      RecordConditionLiteralValue.create('usrAlice')._unsafeUnwrap()
    );
    const mismatch = UserConditionSpec.create(
      lookupField,
      'hasAnyOf',
      RecordConditionLiteralListValue.create(['usrBob'])._unsafeUnwrap()
    );

    expect(hasAny.isSatisfiedBy(record)).toBe(true);
    expect(is.isSatisfiedBy(record)).toBe(true);
    expect(mismatch.isSatisfiedBy(record)).toBe(false);
  });

  it('evaluates checkbox is true/false consistently for null and lookup/conditionalLookup arrays', () => {
    const { checkboxField } = buildBaseRecord();
    const lookupCheckbox = buildLookupField(checkboxField, 's');
    const conditionalCheckbox = ConditionalLookupField.create({
      id: fieldId('t'),
      name: fieldName('Conditional Flag'),
      innerField: checkboxField,
      conditionalLookupOptions: ConditionalLookupOptions.create({
        foreignTableId: tableId('u').toString(),
        lookupFieldId: checkboxField.id().toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: checkboxField.id().toString(), operator: 'isNotEmpty' }],
          },
        },
      })._unsafeUnwrap(),
      isMultipleCellValue: true,
    })._unsafeUnwrap();
    const trueLit = RecordConditionLiteralValue.create(true)._unsafeUnwrap();
    const falseLit = RecordConditionLiteralValue.create(false)._unsafeUnwrap();

    const makeRec = (field: Field, rawValue: unknown) =>
      TableRecord.create({
        id: recordId('z'),
        tableId: tableId('z'),
        fieldValues: rawValue === undefined ? [] : [{ fieldId: field.id(), value: cell(rawValue) }],
      })._unsafeUnwrap();

    const scalarFalseSpec = CheckboxConditionSpec.create(checkboxField, 'is', falseLit);
    const scalarTrueSpec = CheckboxConditionSpec.create(checkboxField, 'is', trueLit);
    expect(scalarFalseSpec.isSatisfiedBy(makeRec(checkboxField, false))).toBe(true);
    expect(scalarFalseSpec.isSatisfiedBy(makeRec(checkboxField, null))).toBe(true);
    expect(scalarFalseSpec.isSatisfiedBy(makeRec(checkboxField, undefined))).toBe(true);
    expect(scalarFalseSpec.isSatisfiedBy(makeRec(checkboxField, true))).toBe(false);
    expect(scalarTrueSpec.isSatisfiedBy(makeRec(checkboxField, true))).toBe(true);
    expect(scalarTrueSpec.isSatisfiedBy(makeRec(checkboxField, null))).toBe(false);

    for (const [specFalse, specTrue, field] of [
      [
        CheckboxConditionSpec.create(lookupCheckbox, 'is', falseLit),
        CheckboxConditionSpec.create(lookupCheckbox, 'is', trueLit),
        lookupCheckbox,
      ],
      [
        ConditionalLookupConditionSpec.create(conditionalCheckbox, 'is', falseLit),
        ConditionalLookupConditionSpec.create(conditionalCheckbox, 'is', trueLit),
        conditionalCheckbox,
      ],
    ] as const) {
      expect(specFalse.isSatisfiedBy(makeRec(field, null))).toBe(true);
      expect(specFalse.isSatisfiedBy(makeRec(field, []))).toBe(true);
      expect(specFalse.isSatisfiedBy(makeRec(field, [null]))).toBe(true);
      expect(specFalse.isSatisfiedBy(makeRec(field, [false]))).toBe(true);
      expect(specFalse.isSatisfiedBy(makeRec(field, [false, null]))).toBe(true);
      expect(specFalse.isSatisfiedBy(makeRec(field, [true]))).toBe(false);
      expect(specFalse.isSatisfiedBy(makeRec(field, [null, true]))).toBe(false);
      expect(specFalse.isSatisfiedBy(makeRec(field, [false, true]))).toBe(false);

      expect(specTrue.isSatisfiedBy(makeRec(field, [true]))).toBe(true);
      expect(specTrue.isSatisfiedBy(makeRec(field, [false, true]))).toBe(true);
      expect(specTrue.isSatisfiedBy(makeRec(field, [false]))).toBe(false);
      expect(specTrue.isSatisfiedBy(makeRec(field, null))).toBe(false);
    }
  });

  it('returns false for unsupported operators and still mutates ok', () => {
    const { record, checkboxField } = buildBaseRecord();
    const spec = FormulaConditionSpec.create(
      checkboxField,
      'isWithIn',
      RecordConditionLiteralValue.create(true)._unsafeUnwrap()
    );
    expect(spec.isSatisfiedBy(record)).toBe(false);
    expect(spec.mutate(record).isOk()).toBe(true);
  });
});
