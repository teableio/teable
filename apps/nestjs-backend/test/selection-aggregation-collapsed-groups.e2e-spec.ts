import type { INestApplication } from '@nestjs/common';
import type { IFieldVo, IGroup } from '@teable/core';
import {
  DateFormattingPreset,
  FieldKeyType,
  FieldType,
  Relationship,
  SortFunc,
  StatisticsFunc,
  TimeFormatting,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { IGroupHeaderPoint, ITableFullVo } from '@teable/openapi';
import { getSelectionAggregation, GroupPointType } from '@teable/openapi';
import type { Knex } from 'knex';
import {
  createField,
  createTable,
  getRecords,
  initApp,
  permanentDeleteTable,
  updateRecordByApi,
} from './utils/init-app';

describe('collapsed stored date and checkbox groups on v2', () => {
  const previousForceV2All = process.env.FORCE_V2_ALL;
  const baseId = globalThis.testConfig.baseId;
  let app: INestApplication;
  let prisma: PrismaService;
  let knex: Knex;
  let table: ITableFullVo;
  let foreignDateTable: ITableFullVo;
  let lookupDateField: IFieldVo;
  let lookupCreatedTimeField: IFieldVo;

  const backdateSystemTimestamps = async (
    tableId: string,
    updates: ReadonlyArray<{ id: string; timestamp: string }>
  ) => {
    const { dbTableName } = await prisma.tableMeta.findUniqueOrThrow({
      where: { id: tableId },
      select: { dbTableName: true },
    });
    for (const { id, timestamp } of updates) {
      await prisma.$executeRawUnsafe(
        knex(dbTableName)
          .where('__id', id)
          .update({ __created_time: timestamp, __last_modified_time: timestamp })
          .toQuery()
      );
    }
  };

  beforeAll(async () => {
    process.env.FORCE_V2_ALL = 'true';
    ({ app } = await initApp());
    prisma = app.get(PrismaService);
    knex = app.get<Knex>('CUSTOM_KNEX');
    foreignDateTable = await createTable(baseId, {
      name: 'selection_aggregation_lookup_dates',
      fields: [
        {
          name: 'linkedDate',
          type: FieldType.Date,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
        {
          name: 'linkedCreatedTime',
          type: FieldType.CreatedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
      ],
      records: [
        { fields: { linkedDate: '2026-11-12T16:30:00.000Z' } },
        { fields: { linkedDate: '2026-11-13T16:30:00.000Z' } },
      ],
    });
    await backdateSystemTimestamps(foreignDateTable.id, [
      { id: foreignDateTable.records[0].id, timestamp: '2026-11-12T16:30:00.000Z' },
      { id: foreignDateTable.records[1].id, timestamp: '2026-11-13T16:30:00.000Z' },
    ]);
    table = await createTable(baseId, {
      name: 'selection_aggregation_collapsed_fields',
      fields: [
        { name: 'title', type: FieldType.SingleLineText },
        { name: 'amount', type: FieldType.Number },
        { name: 'check', type: FieldType.Checkbox },
        ...[
          { name: 'shanghaiDate', timeZone: 'Asia/Shanghai' },
          { name: 'newYorkDate', timeZone: 'America/New_York' },
        ].map(({ name, timeZone }) => ({
          name,
          type: FieldType.Date as const,
          options: {
            formatting: { date: DateFormattingPreset.ISO, time: TimeFormatting.None, timeZone },
          },
        })),
        {
          name: 'createdTime',
          type: FieldType.CreatedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
        {
          name: 'lastModifiedTime',
          type: FieldType.LastModifiedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
      ],
      records: [
        {
          fields: {
            title: 'a1',
            amount: 1,
            check: true,
            shanghaiDate: '2026-11-12T16:30:00.000Z',
            newYorkDate: '2026-03-08T06:30:00.000Z',
          },
        },
        {
          fields: {
            title: 'a2',
            amount: 2,
            check: false,
            shanghaiDate: '2026-11-13T15:30:00.000Z',
            newYorkDate: '2026-03-09T03:30:00.000Z',
          },
        },
        {
          fields: {
            title: 'b1',
            amount: 4,
            check: true,
            shanghaiDate: '2026-11-13T16:30:00.000Z',
            newYorkDate: '2026-03-09T04:30:00.000Z',
          },
        },
        { fields: { title: 'b2', amount: 8 } },
        {
          fields: {
            title: 'c1',
            amount: 16,
            check: false,
            shanghaiDate: '2026-11-14T16:30:00.000Z',
            newYorkDate: '2026-03-10T04:30:00.000Z',
          },
        },
      ],
    });

    const foreignDateField = foreignDateTable.fields.find((field) => field.name === 'linkedDate')!;
    const foreignCreatedTimeField = foreignDateTable.fields.find(
      (field) => field.name === 'linkedCreatedTime'
    )!;
    const linkField = await createField(table.id, {
      name: 'linkedDateRef',
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyOne,
        foreignTableId: foreignDateTable.id,
      },
    });
    lookupDateField = await createField(table.id, {
      name: 'shanghaiLookupDate',
      type: FieldType.Date,
      isLookup: true,
      options: {
        formatting: {
          date: DateFormattingPreset.ISO,
          time: TimeFormatting.None,
          timeZone: 'Asia/Shanghai',
        },
      },
      lookupOptions: {
        foreignTableId: foreignDateTable.id,
        linkFieldId: linkField.id,
        lookupFieldId: foreignDateField.id,
      },
    });
    lookupCreatedTimeField = await createField(table.id, {
      name: 'shanghaiLookupCreatedTime',
      type: FieldType.CreatedTime,
      isLookup: true,
      options: {
        formatting: {
          date: DateFormattingPreset.ISO,
          time: TimeFormatting.None,
          timeZone: 'Asia/Shanghai',
        },
      },
      lookupOptions: {
        foreignTableId: foreignDateTable.id,
        linkFieldId: linkField.id,
        lookupFieldId: foreignCreatedTimeField.id,
      },
    });

    const created = await getRecords(table.id, { fieldKeyType: FieldKeyType.Name });
    const recordIdByTitle = new Map(
      created.records.map((record) => [record.fields.title as string, record.id])
    );
    for (const title of ['a1', 'a2']) {
      await updateRecordByApi(table.id, recordIdByTitle.get(title)!, linkField.id, {
        id: foreignDateTable.records[0].id,
      });
    }
    await updateRecordByApi(table.id, recordIdByTitle.get('b1')!, linkField.id, {
      id: foreignDateTable.records[1].id,
    });
    await backdateSystemTimestamps(table.id, [
      { id: recordIdByTitle.get('a1')!, timestamp: '2026-11-12T16:30:00.000Z' },
      { id: recordIdByTitle.get('a2')!, timestamp: '2026-11-13T15:30:00.000Z' },
      { id: recordIdByTitle.get('b1')!, timestamp: '2026-11-13T16:30:00.000Z' },
      { id: recordIdByTitle.get('b2')!, timestamp: '2026-11-14T01:30:00.000Z' },
      { id: recordIdByTitle.get('c1')!, timestamp: '2026-11-14T16:30:00.000Z' },
    ]);
  });

  afterAll(async () => {
    try {
      if (table) await permanentDeleteTable(baseId, table.id);
      if (foreignDateTable) await permanentDeleteTable(baseId, foreignDateTable.id);
    } finally {
      if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
      else process.env.FORCE_V2_ALL = previousForceV2All;
      await app?.close();
    }
  });

  it.each([
    {
      fieldName: 'shanghaiDate',
      value: '2026-11-12T16:00:00.000Z',
      titles: ['b1', 'b2', 'c1'],
      sum: 28,
    },
    {
      fieldName: 'newYorkDate',
      value: '2026-03-08T05:00:00.000Z',
      titles: ['b1', 'b2', 'c1'],
      sum: 28,
    },
    { fieldName: 'shanghaiDate', value: null, titles: ['a1', 'a2', 'b1', 'c1'], sum: 23 },
    { fieldName: 'check', value: null, titles: ['a1', 'b1'], sum: 5 },
    { fieldName: 'check', value: true, titles: ['a2', 'b2', 'c1'], sum: 26 },
  ])('matches visible rows after collapsing $fieldName = $value', async (testCase) => {
    const groupField = table.fields.find((field) => field.name === testCase.fieldName)!;
    const amountField = table.fields.find((field) => field.name === 'amount')!;
    const viewId = table.views[0].id;
    const groupBy: IGroup = [{ fieldId: groupField.id, order: SortFunc.Asc }];
    const grouped = await getRecords(table.id, { viewId, groupBy });
    const header = grouped.extra?.groupPoints?.find(
      (point): point is IGroupHeaderPoint =>
        point.type === GroupPointType.Header && point.value === testCase.value
    );
    expect(header).toBeDefined();

    const selection = { viewId, groupBy, collapsedGroupIds: [header!.id], skip: 0, take: 5 };
    const visible = await getRecords(table.id, { ...selection, fieldKeyType: FieldKeyType.Name });
    expect(visible.records.map((record) => record.fields.title).sort()).toEqual(testCase.titles);

    const { data } = await getSelectionAggregation(table.id, {
      ...selection,
      field: {
        [StatisticsFunc.Sum]: [amountField.id],
        [StatisticsFunc.Filled]: [amountField.id],
      },
    });
    expect(data.aggregations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldId: amountField.id,
          total: { aggFunc: StatisticsFunc.Sum, value: testCase.sum },
        }),
        expect.objectContaining({
          fieldId: amountField.id,
          total: { aggFunc: StatisticsFunc.Filled, value: testCase.titles.length },
        }),
      ])
    );
  });

  it.each([
    { label: 'lookupDate', getFieldId: () => lookupDateField.id },
    {
      label: 'createdTime',
      getFieldId: () => table.fields.find((f) => f.name === 'createdTime')!.id,
    },
    {
      label: 'lastModifiedTime',
      getFieldId: () => table.fields.find((f) => f.name === 'lastModifiedTime')!.id,
    },
    { label: 'lookupCreatedTime', getFieldId: () => lookupCreatedTimeField.id },
  ])('matches visible rows after collapsing a $label group', async ({ getFieldId }) => {
    const amountField = table.fields.find((field) => field.name === 'amount')!;
    const viewId = table.views[0].id;
    const groupBy: IGroup = [{ fieldId: getFieldId(), order: SortFunc.Asc }];
    const grouped = await getRecords(table.id, { viewId, groupBy });
    // Stored/lookup system dates keep display formatting, so match the local day.
    const dayOf = (value: unknown) => {
      const date = new Date(value as string);
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        })
          .formatToParts(date)
          .map((part) => [part.type, part.value])
      );
      return `${parts.year}-${parts.month}-${parts.day}`;
    };
    const header = grouped.extra?.groupPoints?.find(
      (point): point is IGroupHeaderPoint =>
        point.type === GroupPointType.Header &&
        point.value != null &&
        dayOf(point.value) === '2026-11-13'
    );
    expect(header).toBeDefined();

    const selection = { viewId, groupBy, collapsedGroupIds: [header!.id], skip: 0, take: 5 };
    const visible = await getRecords(table.id, { ...selection, fieldKeyType: FieldKeyType.Name });
    expect(visible.records.map((record) => record.fields.title).sort()).toEqual(['b1', 'b2', 'c1']);

    const { data } = await getSelectionAggregation(table.id, {
      ...selection,
      field: {
        [StatisticsFunc.Sum]: [amountField.id],
        [StatisticsFunc.Filled]: [amountField.id],
      },
    });
    expect(data.aggregations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldId: amountField.id,
          total: { aggFunc: StatisticsFunc.Sum, value: 28 },
        }),
        expect.objectContaining({
          fieldId: amountField.id,
          total: { aggFunc: StatisticsFunc.Filled, value: 3 },
        }),
      ])
    );
  });

  it('matches visible rows and selection statistics for YYYY-MM and HH:mm system date groups', async () => {
    const granularityTable = await createTable(baseId, {
      name: 'selection_aggregation_collapsed_system_granularities',
      fields: [
        { name: 'title', type: FieldType.SingleLineText },
        { name: 'amount', type: FieldType.Number },
        {
          name: 'createdMonth',
          type: FieldType.CreatedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.YM,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
        {
          name: 'modifiedMonth',
          type: FieldType.LastModifiedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.YM,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
        {
          name: 'createdMinute',
          type: FieldType.CreatedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.Hour24,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
        {
          name: 'modifiedMinute',
          type: FieldType.LastModifiedTime,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.Hour24,
              timeZone: 'Asia/Shanghai',
            },
          },
        },
      ],
      records: [
        { fields: { title: 'a1', amount: 1 } },
        { fields: { title: 'a2', amount: 2 } },
        { fields: { title: 'b1', amount: 4 } },
        { fields: { title: 'b2', amount: 8 } },
        { fields: { title: 'c1', amount: 16 } },
      ],
    });

    try {
      const amountField = granularityTable.fields.find((field) => field.name === 'amount')!;
      const viewId = granularityTable.views[0].id;
      const created = await getRecords(granularityTable.id, { fieldKeyType: FieldKeyType.Name });
      const recordIdByTitle = new Map(
        created.records.map((record) => [record.fields.title as string, record.id])
      );

      const verifyCollapsedSystemGranularity = async (
        fieldName: string,
        predicate: (value: unknown) => boolean
      ) => {
        const groupField = granularityTable.fields.find((field) => field.name === fieldName)!;
        const groupBy: IGroup = [{ fieldId: groupField.id, order: SortFunc.Asc }];
        const grouped = await getRecords(granularityTable.id, { viewId, groupBy });
        const header = grouped.extra?.groupPoints?.find(
          (point): point is IGroupHeaderPoint =>
            point.type === GroupPointType.Header && point.value != null && predicate(point.value)
        );
        expect(header).toBeDefined();

        const selection = { viewId, groupBy, collapsedGroupIds: [header!.id], skip: 0, take: 5 };
        const visible = await getRecords(granularityTable.id, {
          ...selection,
          fieldKeyType: FieldKeyType.Name,
        });
        expect(visible.records.map((record) => record.fields.title).sort()).toEqual([
          'b1',
          'b2',
          'c1',
        ]);

        const { data } = await getSelectionAggregation(granularityTable.id, {
          ...selection,
          field: {
            [StatisticsFunc.Sum]: [amountField.id],
            [StatisticsFunc.Filled]: [amountField.id],
          },
        });
        expect(data.aggregations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              fieldId: amountField.id,
              total: { aggFunc: StatisticsFunc.Sum, value: 28 },
            }),
            expect.objectContaining({
              fieldId: amountField.id,
              total: { aggFunc: StatisticsFunc.Filled, value: 3 },
            }),
          ])
        );
      };

      const shanghaiPart = (
        value: unknown,
        options: Pick<Intl.DateTimeFormatOptions, 'year' | 'month' | 'day' | 'hour' | 'minute'>
      ) =>
        Object.fromEntries(
          new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Shanghai',
            hourCycle: 'h23',
            ...options,
          })
            .formatToParts(new Date(value as string))
            .map((part) => [part.type, part.value])
        );

      await backdateSystemTimestamps(granularityTable.id, [
        { id: recordIdByTitle.get('a1')!, timestamp: '2026-04-30T16:30:00.000Z' },
        { id: recordIdByTitle.get('a2')!, timestamp: '2026-05-15T04:00:00.000Z' },
        { id: recordIdByTitle.get('b1')!, timestamp: '2026-05-31T16:30:00.000Z' },
        { id: recordIdByTitle.get('b2')!, timestamp: '2026-06-15T04:00:00.000Z' },
        { id: recordIdByTitle.get('c1')!, timestamp: '2026-06-30T16:30:00.000Z' },
      ]);
      const isMay2026 = (value: unknown) => {
        const parts = shanghaiPart(value, { year: 'numeric', month: '2-digit' });
        return `${parts.year}-${parts.month}` === '2026-05';
      };
      await verifyCollapsedSystemGranularity('createdMonth', isMay2026);
      await verifyCollapsedSystemGranularity('modifiedMonth', isMay2026);

      await backdateSystemTimestamps(granularityTable.id, [
        { id: recordIdByTitle.get('a1')!, timestamp: '2026-11-12T16:30:05.000Z' },
        { id: recordIdByTitle.get('a2')!, timestamp: '2026-11-12T16:30:45.000Z' },
        { id: recordIdByTitle.get('b1')!, timestamp: '2026-11-12T16:31:05.000Z' },
        { id: recordIdByTitle.get('b2')!, timestamp: '2026-11-12T16:31:45.000Z' },
        { id: recordIdByTitle.get('c1')!, timestamp: '2026-11-13T16:30:05.000Z' },
      ]);
      const isNov13Midnight30 = (value: unknown) => {
        const parts = shanghaiPart(value, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
        return (
          `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}` ===
          '2026-11-13 00:30'
        );
      };
      await verifyCollapsedSystemGranularity('createdMinute', isNov13Midnight30);
      await verifyCollapsedSystemGranularity('modifiedMinute', isNov13Midnight30);
    } finally {
      await permanentDeleteTable(baseId, granularityTable.id);
    }
  });
});
