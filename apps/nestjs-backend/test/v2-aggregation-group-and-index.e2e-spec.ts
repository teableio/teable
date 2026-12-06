/* eslint-disable @typescript-eslint/naming-convention */
import type { INestApplication } from '@nestjs/common';
import type { IFieldRo, IFilter, IGroup } from '@teable/core';
import {
  Colors,
  DateFormattingPreset,
  FieldKeyType,
  FieldType,
  is,
  isGreaterEqual,
  isNot,
  SortFunc,
  StatisticsFunc,
  TimeFormatting,
  ViewType,
} from '@teable/core';
import type { IGroupHeaderPoint, ITableFullVo } from '@teable/openapi';
import {
  getAggregation,
  getGroupPoints,
  getRecordIndex,
  getRowCount,
  getSelectionAggregation,
  GroupPointType,
  updateViewSort,
} from '@teable/openapi';
import { x_20 } from './data-helpers/20x';
import {
  createField,
  createRecords,
  createTable,
  createView,
  getRecords,
  initApp,
  permanentDeleteTable,
} from './utils/init-app';

describe('OpenAPI Aggregation group points, date/user stats, and record-index (e2e)', () => {
  let app: INestApplication;
  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
  });

  afterAll(async () => {
    await app.close();
  });

  async function getViewAggregations(
    tableId: string,
    viewId: string,
    funcs: StatisticsFunc,
    fieldId: string[],
    groupBy?: IGroup
  ) {
    return (
      await getAggregation(tableId, {
        viewId,
        field: { [funcs]: fieldId },
        groupBy,
      })
    ).data;
  }

  describe('get record index', () => {
    let indexTable: ITableFullVo;
    let viewId: string;
    let numberFieldId: string;
    const previousForceV2All = process.env.FORCE_V2_ALL;

    beforeAll(async () => {
      process.env.FORCE_V2_ALL = 'true';
      indexTable = await createTable(baseId, {
        name: 'agg_record_index',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Number', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'Alice', Number: 30 } },
          { fields: { Name: 'Bob', Number: 10 } },
          { fields: { Name: 'Charlie', Number: 20 } },
        ],
      });

      numberFieldId = indexTable.fields.find((f) => f.name === 'Number')!.id;

      const view = await createView(indexTable.id, {
        name: 'Sorted by Number',
        type: ViewType.Grid,
      });
      viewId = view.id;

      await updateViewSort(indexTable.id, viewId, {
        sort: { sortObjs: [{ fieldId: numberFieldId, order: SortFunc.Asc }] },
      });
    });

    afterAll(async () => {
      try {
        await permanentDeleteTable(baseId, indexTable.id);
      } finally {
        if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
        else process.env.FORCE_V2_ALL = previousForceV2All;
      }
    });

    it('should return correct index with view sort', async () => {
      const { records } = await getRecords(indexTable.id, { fieldKeyType: FieldKeyType.Id });
      const nameFieldId = indexTable.fields.find((f) => f.name === 'Name')!.id;

      const alice = records.find((r) => r.fields[nameFieldId] === 'Alice')!;
      const bob = records.find((r) => r.fields[nameFieldId] === 'Bob')!;

      // Sorted by Number ASC: Bob(10)=0, Charlie(20)=1, Alice(30)=2
      const bobResult = await getRecordIndex(indexTable.id, { recordId: bob.id, viewId });
      const aliceResult = await getRecordIndex(indexTable.id, { recordId: alice.id, viewId });
      expect(bobResult.data).toEqual({ index: 0 });
      expect(aliceResult.data).toEqual({ index: 2 });
    });

    it('numbers the native filtered and searched sequence before locating the target', async () => {
      const nameFieldId = indexTable.fields.find((field) => field.name === 'Name')!.id;
      const alice = indexTable.records[0];
      const matched = await getRecordIndex(indexTable.id, {
        recordId: alice.id,
        viewId,
        search: ['li', nameFieldId, true],
      });
      const highlighted = await getRecordIndex(indexTable.id, {
        recordId: alice.id,
        viewId,
        search: ['li', nameFieldId, false],
      });
      const filtered = await getRecordIndex(indexTable.id, {
        recordId: alice.id,
        viewId,
        search: ['li', nameFieldId, true],
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: numberFieldId, operator: isGreaterEqual.value, value: 25 }],
        },
      });

      expect(matched.headers['x-teable-v2']).toBe('true');
      expect(highlighted.headers['x-teable-v2']).toBe('true');
      expect(filtered.headers['x-teable-v2']).toBe('true');
      expect(matched.data).toEqual({ index: 1 });
      expect(highlighted.data).toEqual({ index: 2 });
      expect(filtered.data).toEqual({ index: 0 });
    });

    it('returns no native index when a target is outside the selected record scope', async () => {
      const recordId = indexTable.records[0].id;
      const excluded = await getRecordIndex(indexTable.id, {
        recordId,
        viewId,
        selectedRecordIds: [indexTable.records[1].id],
      });
      const filtered = await getRecordIndex(indexTable.id, {
        recordId,
        viewId,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: numberFieldId, operator: isGreaterEqual.value, value: 100 }],
        },
      });

      expect(filtered.headers['x-teable-v2']).toBe('true');
      expect(excluded.headers['x-teable-v2']).toBe('true');
      expect(filtered.data || null).toBeNull();
      expect(excluded.data || null).toBeNull();
    });

    it('combines explicit filters with collapsed groups before locating a record', async () => {
      const nameFieldId = indexTable.fields.find((field) => field.name === 'Name')!.id;
      const groupBy = [{ fieldId: nameFieldId, order: SortFunc.Asc }];
      const grouped = await getRecords(indexTable.id, { viewId, groupBy });
      const aliceHeader = grouped.extra?.groupPoints?.find(
        (point) => point.type === GroupPointType.Header && point.value === 'Alice'
      );
      expect(aliceHeader?.type).toBe(GroupPointType.Header);
      if (aliceHeader?.type !== GroupPointType.Header) throw new Error('Missing Alice group');
      const query = {
        viewId,
        groupBy,
        collapsedGroupIds: [aliceHeader.id],
        filter: {
          conjunction: 'and' as const,
          filterSet: [{ fieldId: numberFieldId, operator: isGreaterEqual.value, value: 20 }],
        },
      };
      const visible = await getRecordIndex(indexTable.id, {
        ...query,
        recordId: indexTable.records[2].id,
      });
      const collapsed = await getRecordIndex(indexTable.id, {
        ...query,
        recordId: indexTable.records[0].id,
      });
      expect(visible.headers['x-teable-v2']).toBe('true');
      expect(visible.data).toEqual({ index: 0 });
      expect(collapsed.data || null).toBeNull();
    });

    it('should return correct index for newly created record in sorted view', async () => {
      // Number=15 should land between Bob(10) and Charlie(20)
      const { records: newRecords } = await createRecords(indexTable.id, {
        records: [{ fields: { [numberFieldId]: 15 } }],
        fieldKeyType: FieldKeyType.Id,
      });

      const result = await getRecordIndex(indexTable.id, {
        recordId: newRecords[0].id,
        viewId,
      });
      // Bob(10)=0, NewRec(15)=1, Charlie(20)=2, Alice(30)=3
      expect(result.data).toEqual({ index: 1 });
    });

    it('should return falsy for non-existent record', async () => {
      const result = await getRecordIndex(indexTable.id, { recordId: 'recNonExistent' });
      expect(result.data).toBeFalsy();
    });
  });

  describe('get group point by group', () => {
    let table: ITableFullVo;
    beforeAll(async () => {
      table = await createTable(baseId, {
        name: 'agg_x_20',
        fields: x_20.fields,
        records: x_20.records,
      });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table.id);
    });

    it('should get group points with collapsed group IDs', async () => {
      const singleSelectField = table.fields[2];
      const groupBy = [
        {
          fieldId: singleSelectField.id,
          order: SortFunc.Asc,
        },
      ];
      const groupPoints = (await getGroupPoints(table.id, { groupBy })).data!;
      expect(groupPoints.length).toEqual(8);

      const firstGroupHeader = groupPoints.find(
        ({ type }) => type === GroupPointType.Header
      ) as IGroupHeaderPoint;

      const collapsedGroupPoints = (
        await getGroupPoints(table.id, { groupBy, collapsedGroupIds: [firstGroupHeader.id] })
      ).data!;

      expect(collapsedGroupPoints.length).toEqual(7);
    });

    it('should get group header refs with collapsed group IDs', async () => {
      const singleSelectField = table.fields[2];
      const groupBy = [
        {
          fieldId: singleSelectField.id,
          order: SortFunc.Asc,
        },
      ];
      const originalResult = await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        groupBy,
      });
      expect(originalResult.extra?.allGroupHeaderRefs?.length).toEqual(4);

      const firstGroupHeaderId = originalResult.extra!.allGroupHeaderRefs![0].id;

      const result = await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        groupBy,
        collapsedGroupIds: [firstGroupHeaderId],
      });

      expect(result.extra?.allGroupHeaderRefs?.length).toEqual(4);
    });

    it('should keep single select group order', async () => {
      const singleSelectField = table.fields[2];
      const groupBy = [
        {
          fieldId: singleSelectField.id,
          order: SortFunc.Asc,
        },
      ];

      const groupPoints = (await getGroupPoints(table.id, { groupBy })).data!;
      const headerValues = groupPoints
        .filter((point): point is IGroupHeaderPoint => point.type === GroupPointType.Header)
        .filter(({ depth }) => depth === 0)
        .map(({ value }) => value);

      const expectedOptions = ['x', 'y', 'z'];
      const startIndex = headerValues[0] == null ? 1 : 0;
      expect(headerValues.slice(startIndex, startIndex + expectedOptions.length)).toEqual(
        expectedOptions
      );

      const tailValues = headerValues.slice(startIndex + expectedOptions.length);
      expect(tailValues.length <= 1).toBe(true);
      if (tailValues.length === 1) {
        expect(tailValues[0]).toBe('Unknown');
      }
    });

    it('should get group points by user field', async () => {
      const userField = table.fields[5];
      const multipleUserField = table.fields[7];

      await createRecords(table.id, {
        records: [
          {
            fields: {
              [userField.id]: {
                id: 'usrTestUserId',
                title: 'test',
                avatarUrl: 'https://test.com',
              },
              [multipleUserField.id]: [{ id: 'usrTestUserId_1', title: 'test' }],
            },
          },
          {
            fields: {
              [userField.id]: {
                id: 'usrTestUserId',
                title: 'test',
                avatarUrl: 'https://test.com',
              },
              [multipleUserField.id]: [
                {
                  id: 'usrTestUserId_1',
                  title: 'test',
                  avatarUrl: 'https://test1.com',
                },
              ],
            },
          },
        ],
      });

      const groupByUserField = [
        {
          fieldId: userField.id,
          order: SortFunc.Asc,
        },
      ];

      const groupByMultipleUserField = [
        {
          fieldId: multipleUserField.id,
          order: SortFunc.Asc,
        },
      ];
      const groupPoints = (await getGroupPoints(table.id, { groupBy: groupByUserField })).data!;
      expect(groupPoints.length).toEqual(4);

      const groupPointsForMultiple = (
        await getGroupPoints(table.id, { groupBy: groupByMultipleUserField })
      ).data!;
      expect(groupPointsForMultiple.length).toEqual(6);
    });

    it('should order user group headers by display title', async () => {
      const groupedTable = await createTable(baseId, {
        fields: [
          {
            name: 'Assignee',
            type: FieldType.User,
          },
        ],
      });

      const userField = groupedTable.fields.find((field) => field.name === 'Assignee')!;

      await createRecords(groupedTable.id, {
        records: [
          {
            fields: {
              [userField.id]: {
                id: 'usrTestUserId',
                title: 'Alpha',
              },
            },
          },
          {
            fields: {
              [userField.id]: {
                id: 'usrTestUserId_1',
                title: 'Beta',
              },
            },
          },
        ],
      });

      try {
        const groupBy = [
          {
            fieldId: userField.id,
            order: SortFunc.Asc,
          },
        ];

        const groupPoints = (await getGroupPoints(groupedTable.id, { groupBy })).data!;

        const headerTitles = groupPoints
          .filter((point): point is IGroupHeaderPoint => point.type === GroupPointType.Header)
          .filter(({ depth, value }) => depth === 0 && value != null)
          .map(({ value }) => {
            if (typeof value === 'object' && value !== null && 'title' in value) {
              return (value as { title?: string }).title ?? null;
            }
            return typeof value === 'string' ? value : null;
          })
          .filter((title): title is string => Boolean(title));

        const sortedTitles = [...headerTitles].sort((a, b) => a.localeCompare(b, 'en'));

        expect(headerTitles).toEqual(sortedTitles);
      } finally {
        await permanentDeleteTable(baseId, groupedTable.id);
      }
    });

    it('should filter single select values case-sensitively (TM3D vs TM3d)', async () => {
      const categoryFieldDef = {
        name: 'Category',
        type: FieldType.SingleSelect,
        options: {
          choices: [
            { id: 'choTM3D', name: 'TM3D', color: Colors.CyanBright },
            { id: 'choTM3d', name: 'TM3d', color: Colors.BlueBright },
          ],
        },
      } as IFieldRo;

      const groupedTable = await createTable(baseId, {
        name: 'agg_group_collapse_case_sensitive',
        fields: [categoryFieldDef],
        records: [
          { fields: { [categoryFieldDef.name!]: 'TM3D' } },
          { fields: { [categoryFieldDef.name!]: 'TM3D' } },
          { fields: { [categoryFieldDef.name!]: 'TM3d' } },
        ],
      });

      try {
        const categoryFieldId = groupedTable.fields.find(
          (field) => field.name === categoryFieldDef.name
        )!.id;

        const rowCountIs = (
          await getRowCount(groupedTable.id, {
            viewId: groupedTable.views[0].id,
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: categoryFieldId,
                  operator: is.value,
                  value: 'TM3D',
                },
              ],
            } as IFilter,
          })
        ).data.rowCount;

        expect(rowCountIs).toBe(2);

        const rowCountIsNot = (
          await getRowCount(groupedTable.id, {
            viewId: groupedTable.views[0].id,
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: categoryFieldId,
                  operator: isNot.value,
                  value: 'TM3D',
                },
              ],
            } as IFilter,
          })
        ).data.rowCount;

        // Only TM3d should remain.
        expect(rowCountIsNot).toBe(1);
      } finally {
        await permanentDeleteTable(baseId, groupedTable.id);
      }
    });
  });

  describe('row count with search projection', () => {
    let table: ITableFullVo;

    beforeAll(async () => {
      table = await createTable(baseId, {
        name: 'agg_row_count_projection',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Note', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Title: 'apple', Note: 'banana' } },
          { fields: { Title: 'banana', Note: 'cherry' } },
        ],
      });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table.id);
    });

    it('should exclude search hits on fields outside the projection', async () => {
      const viewId = table.views[0].id;
      const search: [string, string?, boolean?] = ['banana', '', true];

      const { rowCount: withoutProjection } = (await getRowCount(table.id, { viewId, search }))
        .data;
      expect(withoutProjection).toEqual(2);

      // simulate a personal view that hides the Note field: only Title is searched
      const { rowCount } = (
        await getRowCount(table.id, {
          viewId,
          ignoreViewQuery: true,
          search,
          projection: [table.fields[0].id],
        })
      ).data;
      expect(rowCount).toEqual(1);
    });
  });

  describe('date group header statistics', () => {
    const previousForceV2All = process.env.FORCE_V2_ALL;

    beforeAll(() => {
      process.env.FORCE_V2_ALL = 'true';
    });

    afterAll(() => {
      if (previousForceV2All == null) {
        delete process.env.FORCE_V2_ALL;
      } else {
        process.env.FORCE_V2_ALL = previousForceV2All;
      }
    });

    it('sums every record that shares a date-only calendar day', async () => {
      const table = await createTable(baseId, {
        name: 'agg_date_day_groups',
        fields: [
          { name: 'title', type: FieldType.SingleLineText },
          { name: 'amount', type: FieldType.Number },
          {
            name: 'day',
            type: FieldType.Date,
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
          { fields: { title: 'morning', amount: 10, day: '2026-08-06T02:00:00.000Z' } },
          { fields: { title: 'evening', amount: 20, day: '2026-08-06T10:00:00.000Z' } },
          { fields: { title: 'next-day', amount: 5, day: '2026-08-07T02:00:00.000Z' } },
        ],
      });

      try {
        const amountField = table.fields.find((field) => field.name === 'amount')!;
        const dayField = table.fields.find((field) => field.name === 'day')!;
        const groupBy: IGroup = [{ fieldId: dayField.id, order: SortFunc.Asc }];

        const grouped = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          groupBy,
        });
        const headers = (grouped.extra?.groupPoints ?? []).filter(
          (point): point is IGroupHeaderPoint =>
            point.type === GroupPointType.Header && point.depth === 0
        );
        expect(headers).toHaveLength(2);

        const result = await getViewAggregations(
          table.id,
          table.views[0].id,
          StatisticsFunc.Sum,
          [amountField.id],
          groupBy
        );
        const aggregation = result.aggregations?.find((item) => item.fieldId === amountField.id);
        expect(aggregation?.total?.value).toBe(35);

        const groupedSums = headers.map((header) => aggregation?.group?.[header.id]?.value);
        expect(groupedSums.sort((left, right) => Number(left) - Number(right))).toEqual([5, 30]);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('sums every record that shares a YYYY-MM calendar month', async () => {
      const table = await createTable(baseId, {
        name: 'agg_date_month_groups',
        fields: [
          { name: 'title', type: FieldType.SingleLineText },
          { name: 'amount', type: FieldType.Number },
          {
            name: 'month',
            type: FieldType.Date,
            options: {
              formatting: {
                date: DateFormattingPreset.YM,
                time: TimeFormatting.None,
                timeZone: 'Asia/Shanghai',
              },
            },
          },
        ],
        records: [
          { fields: { title: 'early', amount: 100, month: '2025-04-01T16:00:00.000Z' } },
          { fields: { title: 'mid', amount: 100, month: '2025-04-15T16:00:00.000Z' } },
          { fields: { title: 'next-month', amount: 50, month: '2025-05-01T16:00:00.000Z' } },
        ],
      });

      try {
        const amountField = table.fields.find((field) => field.name === 'amount')!;
        const monthField = table.fields.find((field) => field.name === 'month')!;
        const groupBy: IGroup = [{ fieldId: monthField.id, order: SortFunc.Asc }];

        const grouped = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          groupBy,
        });
        const headers = (grouped.extra?.groupPoints ?? []).filter(
          (point): point is IGroupHeaderPoint =>
            point.type === GroupPointType.Header && point.depth === 0
        );
        expect(headers).toHaveLength(2);

        const result = await getViewAggregations(
          table.id,
          table.views[0].id,
          StatisticsFunc.Sum,
          [amountField.id],
          groupBy
        );
        const aggregation = result.aggregations?.find((item) => item.fieldId === amountField.id);
        expect(aggregation?.total?.value).toBe(250);

        const groupedSums = headers.map((header) => aggregation?.group?.[header.id]?.value);
        expect(groupedSums.sort((left, right) => Number(left) - Number(right))).toEqual([50, 200]);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('attaches nested YYYY-MM date group statistics including empty second-level groups', async () => {
      const table = await createTable(baseId, {
        name: 'agg_nested_date_month_groups',
        fields: [
          { name: 'title', type: FieldType.SingleLineText },
          { name: 'amount', type: FieldType.Number },
          {
            name: 'subject',
            type: FieldType.SingleSelect,
            options: { choices: [{ name: 'alpha', color: Colors.Blue }] },
          },
          {
            name: 'month',
            type: FieldType.Date,
            options: {
              formatting: {
                date: DateFormattingPreset.YM,
                time: TimeFormatting.None,
                timeZone: 'Asia/Shanghai',
              },
            },
          },
        ],
        records: [
          { fields: { title: 'april-start', amount: 100, month: '2025-03-31T16:00:00.000Z' } },
          { fields: { title: 'april-later', amount: 100, month: '2025-04-01T03:24:09.000Z' } },
          {
            fields: {
              title: 'april-alpha',
              amount: 40,
              subject: 'alpha',
              month: '2025-04-10T02:00:00.000Z',
            },
          },
          { fields: { title: 'june-later', amount: 70, month: '2025-06-01T03:25:50.000Z' } },
        ],
      });

      try {
        const monthField = table.fields.find((field) => field.name === 'month')!;
        const amountField = table.fields.find((field) => field.name === 'amount')!;
        const subjectField = table.fields.find((field) => field.name === 'subject')!;
        const groupBy: IGroup = [
          { fieldId: monthField.id, order: SortFunc.Desc },
          { fieldId: subjectField.id, order: SortFunc.Asc },
        ];
        const grouped = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          groupBy,
          ignoreViewQuery: true,
        });
        const headers = (grouped.extra?.groupPoints ?? []).filter(
          (point): point is IGroupHeaderPoint => point.type === GroupPointType.Header
        );
        const result = (
          await getAggregation(table.id, {
            viewId: table.views[0].id,
            field: { [StatisticsFunc.Sum]: [amountField.id] },
            groupBy,
            ignoreViewQuery: true,
          })
        ).data;
        const aggregation = result.aggregations?.find((item) => item.fieldId === amountField.id);
        const sums = headers.map((header) => ({
          depth: header.depth,
          value: header.value ?? null,
          sum: aggregation?.group?.[header.id]?.value ?? null,
        }));
        expect(aggregation?.total?.value).toBe(310);
        expect(sums.filter((header) => header.depth === 0).map((header) => header.sum)).toEqual([
          70, 240,
        ]);
        expect(
          sums
            .filter((header) => header.depth === 1 && header.value == null)
            .map((header) => header.sum)
        ).toEqual([70, 200]);
        expect(
          sums
            .filter((header) => header.depth === 1 && header.value === 'alpha')
            .map((header) => header.sum)
        ).toEqual([40]);
        expect(sums.every((header) => header.sum != null)).toBe(true);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('attaches nested YYYY-MM formula date group statistics to every header', async () => {
      const table = await createTable(baseId, {
        name: 'agg_nested_formula_date_groups',
        fields: [
          { name: 'title', type: FieldType.SingleLineText },
          { name: 'amount', type: FieldType.Number },
          {
            name: 'subject',
            type: FieldType.SingleSelect,
            options: { choices: [{ name: 'alpha', color: Colors.Blue }] },
          },
          {
            name: 'month',
            type: FieldType.Date,
            options: {
              formatting: {
                date: DateFormattingPreset.YM,
                time: TimeFormatting.None,
                timeZone: 'Asia/Shanghai',
              },
            },
          },
        ],
        records: [
          { fields: { title: 'april-start', amount: 100, month: '2025-03-31T16:00:00.000Z' } },
          { fields: { title: 'april-later', amount: 100, month: '2025-04-01T03:24:09.000Z' } },
          {
            fields: {
              title: 'april-alpha',
              amount: 40,
              subject: 'alpha',
              month: '2025-04-10T02:00:00.000Z',
            },
          },
          { fields: { title: 'june-later', amount: 70, month: '2025-06-01T03:25:50.000Z' } },
        ],
      });

      try {
        const monthField = table.fields.find((field) => field.name === 'month')!;
        const amountField = table.fields.find((field) => field.name === 'amount')!;
        const subjectField = table.fields.find((field) => field.name === 'subject')!;
        const formulaField = await createField(table.id, {
          name: 'monthCopy',
          type: FieldType.Formula,
          options: {
            expression: `{${monthField.id}}`,
            timeZone: 'Asia/Shanghai',
            formatting: {
              date: DateFormattingPreset.YM,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        });
        const groupBy: IGroup = [
          { fieldId: formulaField.id, order: SortFunc.Desc },
          { fieldId: subjectField.id, order: SortFunc.Asc },
        ];
        const grouped = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          groupBy,
          ignoreViewQuery: true,
        });
        const headers = (grouped.extra?.groupPoints ?? []).filter(
          (point): point is IGroupHeaderPoint => point.type === GroupPointType.Header
        );
        const result = (
          await getAggregation(table.id, {
            viewId: table.views[0].id,
            field: { [StatisticsFunc.Sum]: [amountField.id] },
            groupBy,
            ignoreViewQuery: true,
          })
        ).data;
        const aggregation = result.aggregations?.find((item) => item.fieldId === amountField.id);
        const sums = headers.map((header) => ({
          depth: header.depth,
          value: header.value ?? null,
          sum: aggregation?.group?.[header.id]?.value ?? null,
        }));
        // Pre-fix, v2 list headers stay on raw timestamps while aggregation buckets
        // the display month, so non-bucket-start headers have no group statistic
        // while the footer total still loads.
        expect(aggregation?.total?.value).toBe(310);
        expect(sums.filter((header) => header.depth === 0).map((header) => header.sum)).toEqual([
          70, 240,
        ]);
        expect(
          sums
            .filter((header) => header.depth === 1 && header.value == null)
            .map((header) => header.sum)
        ).toEqual([70, 200]);
        expect(
          sums
            .filter((header) => header.depth === 1 && header.value === 'alpha')
            .map((header) => header.sum)
        ).toEqual([40]);
        expect(sums.every((header) => header.sum != null)).toBe(true);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it.each([
      {
        date: DateFormattingPreset.YM,
        time: TimeFormatting.None,
        timeZone: 'Asia/Shanghai',
        start: '2025-03-31T16:00:00.000Z',
        later: '2025-04-10T02:00:00.000Z',
        next: '2025-04-30T16:00:00.000Z',
      },
      {
        date: DateFormattingPreset.Y,
        time: TimeFormatting.None,
        timeZone: 'Asia/Shanghai',
        start: '2024-12-31T16:00:00.000Z',
        later: '2025-04-10T02:00:00.000Z',
        next: '2025-12-31T16:00:00.000Z',
      },
      {
        date: DateFormattingPreset.ISO,
        time: TimeFormatting.Hour24,
        timeZone: 'Asia/Shanghai',
        start: '2025-04-10T02:00:00.000Z',
        later: '2025-04-10T02:00:30.000Z',
        next: '2025-04-10T02:01:00.000Z',
      },
      {
        date: DateFormattingPreset.YM,
        time: TimeFormatting.None,
        timeZone: 'Europe/London',
        start: '2025-03-01T00:00:00.000Z',
        later: '2025-03-15T02:00:00.000Z',
        next: '2025-03-31T23:00:00.000Z',
      },
    ])(
      'excludes an entire collapsed $date $time $timeZone formula date bucket from selection statistics',
      async ({ date, time, timeZone, start, later, next }) => {
        const table = await createTable(baseId, {
          name: 'agg_collapsed_formula_date_groups',
          fields: [
            { name: 'title', type: FieldType.SingleLineText },
            { name: 'amount', type: FieldType.Number },
            { name: 'sourceDate', type: FieldType.Date },
          ],
          records: [
            { fields: { title: 'bucket-start', amount: 100, sourceDate: start } },
            { fields: { title: 'bucket-later', amount: 200, sourceDate: later } },
            { fields: { title: 'next-bucket', amount: 70, sourceDate: next } },
            { fields: { title: 'empty-date', amount: 7 } },
          ],
        });

        try {
          const sourceField = table.fields.find((field) => field.name === 'sourceDate')!;
          const amountField = table.fields.find((field) => field.name === 'amount')!;
          const formulaField = await createField(table.id, {
            name: 'groupDate',
            type: FieldType.Formula,
            options: {
              expression: `{${sourceField.id}}`,
              timeZone: 'UTC',
              formatting: { date, time, timeZone },
            },
          });
          const viewId = table.views[0].id;
          const groupBy: IGroup = [{ fieldId: formulaField.id, order: SortFunc.Asc }];
          const grouped = await getRecords(table.id, {
            viewId,
            fieldKeyType: FieldKeyType.Id,
            groupBy,
          });
          const header = grouped.extra?.groupPoints?.find(
            (point): point is IGroupHeaderPoint =>
              point.type === GroupPointType.Header && point.value === start
          );
          expect(header).toBeDefined();

          const { data } = await getSelectionAggregation(table.id, {
            viewId,
            groupBy,
            collapsedGroupIds: [header!.id],
            skip: 0,
            take: table.records.length,
            field: {
              [StatisticsFunc.Sum]: [amountField.id],
              [StatisticsFunc.Filled]: [amountField.id],
            },
          });
          const totals = Object.fromEntries(
            data.aggregations!.map((item) => [item.total!.aggFunc, item.total!.value])
          );
          expect(totals).toEqual({ sum: 77, filled: 2 });
          const visible = await getRecords(table.id, {
            viewId,
            fieldKeyType: FieldKeyType.Name,
            groupBy,
            collapsedGroupIds: [header!.id],
          });
          expect(visible.records.map((record) => record.fields.title).sort()).toEqual([
            'empty-date',
            'next-bucket',
          ]);
        } finally {
          await permanentDeleteTable(baseId, table.id);
        }
      }
    );
  });

  describe('native user group statistics', () => {
    const previousForceV2All = process.env.FORCE_V2_ALL;

    beforeAll(() => {
      process.env.FORCE_V2_ALL = 'true';
    });

    afterAll(() => {
      if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
      else process.env.FORCE_V2_ALL = previousForceV2All;
    });

    it.each([
      { isMultiple: false, ignoreViewQuery: false },
      { isMultiple: false, ignoreViewQuery: true },
      { isMultiple: true, ignoreViewQuery: true },
    ])(
      'matches every three-level user header: $isMultiple / $ignoreViewQuery',
      async ({ isMultiple, ignoreViewQuery }) => {
        const owner = {
          id: globalThis.testConfig.userId,
          title: globalThis.testConfig.userName,
          email: globalThis.testConfig.email,
          avatarUrl: '/api/attachments/read/public/avatar/test',
        };
        const table = await createTable(baseId, {
          name: 'nested_user_statistics',
          fields: [
            { name: 'title', type: FieldType.SingleLineText },
            {
              name: 'status',
              type: FieldType.SingleSelect,
              options: { choices: [{ name: 'open', color: Colors.Blue }] },
            },
            {
              name: 'priority',
              type: FieldType.SingleSelect,
              options: { choices: [{ name: 'high', color: Colors.Red }] },
            },
            { name: 'owner', type: FieldType.User, options: { isMultiple } },
            { name: 'amount', type: FieldType.Number },
          ],
          records: [
            {
              fields: {
                title: 'assigned',
                status: 'open',
                priority: 'high',
                owner: isMultiple ? [owner] : owner,
                amount: 10,
              },
            },
            { fields: { title: 'unassigned', status: 'open', priority: 'high', amount: 20 } },
            { fields: { title: 'empty-parents', owner: isMultiple ? [owner] : owner, amount: 40 } },
            { fields: { title: 'all-empty', amount: 80 } },
          ],
        });
        try {
          const amount = table.fields.find((field) => field.name === 'amount')!;
          const groupBy: IGroup = ['status', 'priority', 'owner'].map((name) => ({
            fieldId: table.fields.find((field) => field.name === name)!.id,
            order: SortFunc.Asc,
          }));
          const query = { viewId: table.views[0].id, groupBy, ignoreViewQuery };
          const records = await getRecords(table.id, { ...query, fieldKeyType: FieldKeyType.Id });
          const headers = records.extra!.groupPoints!.filter(
            (point): point is IGroupHeaderPoint => point.type === GroupPointType.Header
          );
          const response = await getAggregation(table.id, {
            ...query,
            field: { [StatisticsFunc.Sum]: [amount.id] },
          });
          expect(response.headers['x-teable-v2']).toBe('true');
          const aggregation = response.data.aggregations!.find(
            (item) => item.fieldId === amount.id
          )!;
          expect(aggregation.total?.value).toBe(150);
          expect(
            headers
              .filter((header) => header.depth === 2)
              .map((header) => aggregation.group?.[header.id]?.value)
              .sort((a, b) => Number(a) - Number(b))
          ).toEqual([10, 20, 40, 80]);
          expect(
            headers
              .filter((header) => header.depth === 0)
              .map((header) => aggregation.group?.[header.id]?.value)
              .sort((a, b) => Number(a) - Number(b))
          ).toEqual([30, 120]);
          expect(
            headers
              .filter((header) => header.depth === 1)
              .map((header) => aggregation.group?.[header.id]?.value)
              .sort((a, b) => Number(a) - Number(b))
          ).toEqual([30, 120]);
        } finally {
          await permanentDeleteTable(baseId, table.id);
        }
      }
    );
  });
});
