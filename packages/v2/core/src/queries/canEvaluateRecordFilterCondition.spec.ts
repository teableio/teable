import { describe, expect, it } from 'vitest';

import { BaseId } from '../domain/base/BaseId';
import type { Field } from '../domain/table/fields/Field';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { DateField } from '../domain/table/fields/types/DateField';
import { DateTimeFormatting } from '../domain/table/fields/types/DateTimeFormatting';
import { LinkFieldConfig } from '../domain/table/fields/types/LinkFieldConfig';
import { LinkRelationship } from '../domain/table/fields/types/LinkRelationship';
import { LookupOptions } from '../domain/table/fields/types/LookupOptions';
import { NumberField } from '../domain/table/fields/types/NumberField';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import { canEvaluateRecordFilterCondition } from './canEvaluateRecordFilterCondition';
import type { RecordFilterCondition } from './RecordFilterDto';

const letters = {
  title: 't',
  amount: 'a',
  done: 'd',
  day: 'y',
  time: 'm',
  owner: 'o',
  link: 'l',
  amounts: 'b',
  days: 'z',
  times: 'n',
  gone: 'g',
};
type FieldKey = keyof typeof letters;
const idOf = (key: FieldKey) => FieldId.create(`fld${letters[key].repeat(16)}`)._unsafeUnwrap();
const nameOf = (key: string) => FieldName.create(key)._unsafeUnwrap();

/** The lookups have several values. */
const buildTable = (): Table => {
  const foreignTableId = TableId.create(`tbl${'f'.repeat(16)}`)
    ._unsafeUnwrap()
    .toString();
  const foreignFieldId = FieldId.create(`fld${'f'.repeat(16)}`)._unsafeUnwrap();
  const dates = (time: string) =>
    DateTimeFormatting.create({ date: 'YYYY-MM-DD', time, timeZone: 'utc' })._unsafeUnwrap();
  const foreignDate = (time: string) =>
    DateField.create({ id: foreignFieldId, name: nameOf('Foreign'), formatting: dates(time) });

  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Conditions')._unsafeUnwrap());
  const fields = builder.field.bind(builder);
  fields().singleLineText().withId(idOf('title')).withName(nameOf('title')).primary().done();
  fields().number().withId(idOf('amount')).withName(nameOf('amount')).done();
  fields().checkbox().withId(idOf('done')).withName(nameOf('done')).done();
  for (const [key, time] of [
    ['day', 'None'],
    ['time', 'HH:mm'],
  ] as const) {
    fields().date().withId(idOf(key)).withName(nameOf(key)).withFormatting(dates(time)).done();
  }
  fields().user().withId(idOf('owner')).withName(nameOf('owner')).done();
  const from = { foreignTableId, lookupFieldId: foreignFieldId.toString() };
  const config = { relationship: LinkRelationship.manyMany().toString(), isOneWay: true, ...from };
  fields()
    .link()
    .withId(idOf('link'))
    .withName(nameOf('link'))
    .withConfig(LinkFieldConfig.create(config)._unsafeUnwrap())
    .done();
  const lookups: Array<[FieldKey, Field]> = [
    [
      'amounts',
      NumberField.create({ id: foreignFieldId, name: nameOf('Foreign') })._unsafeUnwrap(),
    ],
    ['days', foreignDate('None')._unsafeUnwrap()],
    ['times', foreignDate('HH:mm')._unsafeUnwrap()],
  ];
  for (const [key, innerField] of lookups) {
    const options = { linkFieldId: idOf('link').toString(), ...from };
    fields()
      .lookup()
      .withId(idOf(key))
      .withName(nameOf(key))
      .withInnerField(innerField)
      .withLookupOptions(LookupOptions.create(options)._unsafeUnwrap())
      .withIsMultipleCellValue(true)
      .done();
  }
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const today = { mode: 'today', timeZone: 'utc' };
const field = (key: FieldKey) => ({ type: 'field', fieldId: idOf(key).toString() });

// The adapter holds this against PostgreSQL for all the types: RecordFilterConditionFit.
describe('canEvaluateRecordFilterCondition', () => {
  const table = buildTable();

  it.each<[boolean, FieldKey, RecordFilterCondition['operator'], unknown]>([
    [true, 'title', 'is', 'old'],
    [true, 'title', 'is', 5],
    [false, 'title', 'is', true],
    [false, 'title', 'is', today],
    [true, 'title', 'contains', '5'],
    [false, 'title', 'contains', 5],
    [true, 'amount', 'isNot', 5],
    [true, 'amount', 'isNot', '-5.5'],
    [false, 'amount', 'isNot', 'old'],
    [false, 'amount', 'isNot', ' '],
    [false, 'amount', 'isNot', '0b11'],
    [false, 'amount', 'is', true],
    // As PostgreSQL reads a number from text, and as it is read before for more or less than one.
    [true, 'amount', 'is', '1e3'],
    [true, 'amount', 'is', '-2.5E-3'],
    [true, 'amount', 'is', '0e-400'],
    [false, 'amount', 'is', '1e400'],
    [false, 'amount', 'is', '5e-400'],
    [true, 'amount', 'isGreater', '1e3'],
    [true, 'amount', 'isLessEqual', ' 1000 '],
    [true, 'amount', 'isGreater', '0b11'],
    [true, 'amount', 'isGreater', '5e-400'],
    [false, 'amount', 'isGreater', '1e400'],
    [false, 'amount', 'isGreater', ' '],
    [false, 'amount', 'isGreater', 'old'],
    [false, 'amount', 'isGreater', true],
    [true, 'amounts', 'isGreater', 5],
    [true, 'done', 'is', true],
    [false, 'done', 'is', 'old'],
    [true, 'day', 'is', today],
    [true, 'day', 'is', '2026-01-02'],
    [true, 'day', 'is', '2026-01-02T03:04:05.678Z'],
    [false, 'day', 'is', '2026-02-30'],
    [false, 'day', 'is', '5'],
    [false, 'day', 'is', 5],
    [true, 'day', 'isBefore', today],
    [false, 'day', 'isBefore', '2026-01-02'],
    [true, 'owner', 'isAnyOf', ['usrA', 'usrB']],
    [false, 'owner', 'isAnyOf', ['usrA', true]],
  ])('is %s for a value: %s %s %j', (expected, key, operator, value) => {
    const condition = { fieldId: idOf(key).toString(), operator, value } as RecordFilterCondition;
    expect(canEvaluateRecordFilterCondition(table, condition)).toBe(expected);
  });

  it.each<[boolean, FieldKey, RecordFilterCondition['operator'], FieldKey]>([
    [true, 'amount', 'is', 'amount'],
    [false, 'amount', 'is', 'title'],
    [false, 'amount', 'isGreater', 'title'],
    [true, 'title', 'is', 'amount'],
    [true, 'title', 'is', 'done'],
    [false, 'title', 'is', 'day'],
    [false, 'title', 'is', 'owner'],
    [true, 'owner', 'is', 'title'],
    [true, 'owner', 'isAnyOf', 'title'],
    [true, 'link', 'is', 'title'],
    // Several values are the same as one, or as several, but not more or less than several.
    [true, 'amount', 'is', 'amounts'],
    [true, 'amounts', 'isGreater', 'amount'],
    [false, 'amount', 'isGreater', 'amounts'],
    // By the day when one of them has no time.
    [true, 'day', 'is', 'time'],
    [true, 'time', 'is', 'times'],
    [false, 'day', 'is', 'times'],
    [false, 'times', 'is', 'days'],
    [true, 'times', 'isBefore', 'day'],
    [false, 'day', 'isBefore', 'days'],
    [false, 'day', 'isWithIn', 'time'],
  ])('is %s for a field: %s %s %s', (expected, key, operator, other) => {
    const condition = { fieldId: idOf(key).toString(), operator, value: field(other) };
    expect(canEvaluateRecordFilterCondition(table, condition as RecordFilterCondition)).toBe(
      expected
    );
  });

  it.each<[boolean, string, FieldKey, RecordFilterCondition['operator'], unknown]>([
    [true, 'its field is missing', 'gone', 'is', 'old'],
    [true, 'the field it compares with is missing', 'amount', 'is', field('gone')],
    [true, 'it needs no value', 'amount', 'isEmpty', null],
    [true, 'its value is still to be chosen', 'amount', 'isGreater', null],
    [false, 'its field does not take the operator', 'title', 'isGreater', 5],
  ])('is %s when %s', (expected, _when, key, operator, value) => {
    const condition = { fieldId: idOf(key).toString(), operator, value } as RecordFilterCondition;
    expect(canEvaluateRecordFilterCondition(table, condition)).toBe(expected);
  });
});
