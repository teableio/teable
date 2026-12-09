import { describe, expect, it } from 'vitest';

import { BaseId } from '../../base/BaseId';
import { FieldId } from '../fields/FieldId';
import { FieldName } from '../fields/FieldName';
import { CreatedTimeField } from '../fields/types/CreatedTimeField';
import { DateField } from '../fields/types/DateField';
import {
  DateFormattingPreset,
  DateTimeFormatting,
  TimeFormatting,
} from '../fields/types/DateTimeFormatting';
import { LinkFieldConfig } from '../fields/types/LinkFieldConfig';
import { LinkRelationship } from '../fields/types/LinkRelationship';
import { LookupOptions } from '../fields/types/LookupOptions';
import { MultipleSelectField } from '../fields/types/MultipleSelectField';
import { SelectOption } from '../fields/types/SelectOption';
import { Table } from '../Table';
import { TableId } from '../TableId';
import { TableName } from '../TableName';

const hash = (value: string) => {
  let result = 5381;
  let index = value.length;
  while (index) result = (result * 33) ^ value.charCodeAt(--index);
  return result >>> 0;
};

const createLookupTable = () => {
  const foreignTableId = TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap();
  const primaryId = FieldId.create(`fld${'p'.repeat(16)}`)._unsafeUnwrap();
  const tagsId = FieldId.create(`fld${'t'.repeat(16)}`)._unsafeUnwrap();
  const linkId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();
  const lookupId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
  const tags = MultipleSelectField.create({
    id: tagsId,
    name: FieldName.create('Tags')._unsafeUnwrap(),
    options: ['x', 'y'].map((name) => SelectOption.create({ name, color: 'blue' })._unsafeUnwrap()),
  })._unsafeUnwrap();
  const lookupOptions = LookupOptions.create({
    linkFieldId: linkId.toString(),
    foreignTableId: foreignTableId.toString(),
    lookupFieldId: tagsId.toString(),
  })._unsafeUnwrap();
  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap())
    .withId(TableId.create(`tbl${'c'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Collapsed lookup group')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(primaryId)
    .withName(FieldName.create('Name')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .link()
    .withId(linkId)
    .withName(FieldName.create('Link')._unsafeUnwrap())
    .withConfig(
      LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: tagsId.toString(),
      })._unsafeUnwrap()
    )
    .done();
  builder
    .field()
    .lookup()
    .withId(lookupId)
    .withName(FieldName.create('Tags lookup')._unsafeUnwrap())
    .withInnerField(tags)
    .withLookupOptions(lookupOptions)
    .withIsMultipleCellValue(true)
    .done();
  builder.view().defaultGrid().done();
  return { table: builder.build()._unsafeUnwrap(), lookupId };
};

const createLookupDateTable = () => {
  const foreignTableId = TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap();
  const primaryId = FieldId.create(`fld${'p'.repeat(16)}`)._unsafeUnwrap();
  const dateId = FieldId.create(`fld${'d'.repeat(16)}`)._unsafeUnwrap();
  const linkId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();
  const lookupId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
  const dueDate = DateField.create({
    id: dateId,
    name: FieldName.create('Due')._unsafeUnwrap(),
    formatting: DateTimeFormatting.create({
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.None,
      timeZone: 'Asia/Shanghai',
    })._unsafeUnwrap(),
  })._unsafeUnwrap();
  const lookupOptions = LookupOptions.create({
    linkFieldId: linkId.toString(),
    foreignTableId: foreignTableId.toString(),
    lookupFieldId: dateId.toString(),
  })._unsafeUnwrap();
  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap())
    .withId(TableId.create(`tbl${'c'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Collapsed lookup date group')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(primaryId)
    .withName(FieldName.create('Name')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .link()
    .withId(linkId)
    .withName(FieldName.create('Link')._unsafeUnwrap())
    .withConfig(
      LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: dateId.toString(),
      })._unsafeUnwrap()
    )
    .done();
  builder
    .field()
    .lookup()
    .withId(lookupId)
    .withName(FieldName.create('Due lookup')._unsafeUnwrap())
    .withInnerField(dueDate)
    .withLookupOptions(lookupOptions)
    .withIsMultipleCellValue(false)
    .done();
  builder.view().defaultGrid().done();
  return { table: builder.build()._unsafeUnwrap(), lookupId };
};

describe('createCollapsedGroupExclusionFilter', () => {
  it('uses the lookup inner type for a multiple-select group', () => {
    const { table, lookupId } = createLookupTable();
    const groupId = String(hash(`${lookupId.toString()}_${JSON.stringify(['x'])}`));

    expect(
      table
        .createCollapsedGroupExclusionFilter(
          [{ fieldId: lookupId.toString(), order: 'asc' }],
          [{ groupValues: [['x']] }],
          new Set([groupId])
        )
        ._unsafeUnwrap()
    ).toEqual({
      conjunction: 'and',
      items: [
        {
          conjunction: 'or',
          items: [
            {
              fieldId: lookupId.toString(),
              operator: 'isNotExactly',
              value: ['x'],
            },
          ],
        },
      ],
    });
  });

  it('expands a lookup date group to its formatting bucket', () => {
    const { table, lookupId } = createLookupDateTable();
    const groupValue = '2026-11-12T16:00:00.000Z';
    const groupId = String(hash(`${lookupId.toString()}_${groupValue}`));

    expect(
      table
        .createCollapsedGroupExclusionFilter(
          [{ fieldId: lookupId.toString(), order: 'asc' }],
          [{ groupValues: [groupValue] }],
          new Set([groupId])
        )
        ._unsafeUnwrap()
    ).toEqual({
      conjunction: 'and',
      items: [
        {
          conjunction: 'or',
          items: [
            {
              fieldId: lookupId.toString(),
              operator: 'isNot',
              value: {
                mode: 'exactFormatDate',
                exactDate: groupValue,
                timeZone: 'Asia/Shanghai',
              },
            },
          ],
        },
      ],
    });
  });

  it('expands createdTime, lastModifiedTime, and lookup(createdTime) groups to formatting buckets', () => {
    const foreignTableId = TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap();
    const primaryId = FieldId.create(`fld${'p'.repeat(16)}`)._unsafeUnwrap();
    const createdId = FieldId.create(`fld${'a'.repeat(16)}`)._unsafeUnwrap();
    const modifiedId = FieldId.create(`fld${'m'.repeat(16)}`)._unsafeUnwrap();
    const foreignCreatedId = FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap();
    const linkId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();
    const lookupCreatedId = FieldId.create(`fld${'r'.repeat(16)}`)._unsafeUnwrap();

    const shanghaiFormatting = DateTimeFormatting.create({
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.None,
      timeZone: 'Asia/Shanghai',
    })._unsafeUnwrap();
    const nyFormatting = DateTimeFormatting.create({
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.None,
      timeZone: 'America/New_York',
    })._unsafeUnwrap();
    const innerCreated = CreatedTimeField.create({
      id: foreignCreatedId,
      name: FieldName.create('Foreign Created')._unsafeUnwrap(),
      formatting: shanghaiFormatting,
    })._unsafeUnwrap();
    const lookupOptions = LookupOptions.create({
      linkFieldId: linkId.toString(),
      foreignTableId: foreignTableId.toString(),
      lookupFieldId: foreignCreatedId.toString(),
    })._unsafeUnwrap();

    const builder = Table.builder()
      .withBaseId(BaseId.create(`bse${'s'.repeat(16)}`)._unsafeUnwrap())
      .withId(TableId.create(`tbl${'s'.repeat(16)}`)._unsafeUnwrap())
      .withName(TableName.create('System date groups')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(primaryId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .createdTime()
      .withId(createdId)
      .withName(FieldName.create('Created')._unsafeUnwrap())
      .withFormatting(shanghaiFormatting)
      .done();
    builder
      .field()
      .lastModifiedTime()
      .withId(modifiedId)
      .withName(FieldName.create('Modified')._unsafeUnwrap())
      .withFormatting(nyFormatting)
      .done();
    builder
      .field()
      .link()
      .withId(linkId)
      .withName(FieldName.create('Link')._unsafeUnwrap())
      .withConfig(
        LinkFieldConfig.create({
          relationship: LinkRelationship.manyOne().toString(),
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: foreignCreatedId.toString(),
        })._unsafeUnwrap()
      )
      .done();
    builder
      .field()
      .lookup()
      .withId(lookupCreatedId)
      .withName(FieldName.create('Created lookup')._unsafeUnwrap())
      .withInnerField(innerCreated)
      .withLookupOptions(lookupOptions)
      .withIsMultipleCellValue(false)
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();

    const shanghaiValue = '2026-11-12T16:00:00.000Z';
    const nyValue = '2026-03-08T05:00:00.000Z';
    for (const [fieldId, groupValue, timeZone] of [
      [createdId.toString(), shanghaiValue, 'Asia/Shanghai'],
      [modifiedId.toString(), nyValue, 'America/New_York'],
      [lookupCreatedId.toString(), shanghaiValue, 'Asia/Shanghai'],
    ] as const) {
      const groupId = String(hash(`${fieldId}_${groupValue}`));
      expect(
        table
          .createCollapsedGroupExclusionFilter(
            [{ fieldId, order: 'asc' }],
            [{ groupValues: [groupValue] }],
            new Set([groupId])
          )
          ._unsafeUnwrap()
      ).toEqual({
        conjunction: 'and',
        items: [
          {
            conjunction: 'or',
            items: [
              {
                fieldId,
                operator: 'isNot',
                value: {
                  mode: 'exactFormatDate',
                  exactDate: groupValue,
                  timeZone,
                },
              },
            ],
          },
        ],
      });
    }
  });
});
