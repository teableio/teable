/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type {
  IFieldRo,
  IFieldVo,
  IFilter,
  ILinkFieldOptionsRo,
  ILookupOptionsRo,
  ISelectFieldOptionsRo,
} from '@teable/core';
import {
  DateFormattingPreset,
  DbFieldType,
  FieldKeyType,
  FieldType,
  is as FilterOperatorIs,
  NumberFormattingType,
  Relationship,
  TimeFormatting,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo } from '@teable/openapi';
import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';
import {
  createField,
  createRecords,
  createTable,
  getField,
  getRecord,
  getRecords,
  initApp,
  permanentDeleteTable,
  updateRecord,
  updateRecordByApi,
} from './utils/init-app';

dayjs.extend(utc);
dayjs.extend(timezone);

describe('V2 formula and computed regressions (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('computed orchestrator regressions', () => {
    it('persists datetime + blank guard formulas without timestamptz jsonb casts', async () => {
      const table = await createTable(baseId, {
        name: 'Formula_Datetime_Blank',
        fields: [
          { name: 'Status', type: FieldType.SingleLineText } as IFieldRo,
          { name: 'Due Date', type: FieldType.Date } as IFieldRo,
        ],
        records: [{ fields: {} }],
      });

      try {
        const statusField = table.fields.find((f) => f.name === 'Status')!;
        const dueField = table.fields.find((f) => f.name === 'Due Date')!;

        const expression =
          `IF({${statusField.id}}=BLANK(),"未分配",` +
          `IF(AND({${statusField.id}}="进行中",` +
          `DATETIME_DIFF(TODAY(),{${dueField.id}},"day")>=1),"🔴超时","🔵正常"))`;
        const formulaField = await createField(table.id, {
          name: 'Status Summary',
          type: FieldType.Formula,
          options: {
            expression,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const recordId = table.records[0].id;
        const overdueDate = dayjs().tz('Asia/Shanghai').subtract(2, 'day').format('YYYY-MM-DD');

        // Allow async computed persistence to populate the initial formula value
        await new Promise((resolve) => setTimeout(resolve, 50));

        const initial = await getRecord(table.id, recordId);
        expect(initial.fields?.[formulaField.id]).toEqual('未分配');

        await updateRecord(table.id, recordId, {
          record: {
            fields: {
              [statusField.id]: '进行中',
              [dueField.id]: overdueDate,
            },
          },
          fieldKeyType: FieldKeyType.Id,
          typecast: true,
        });

        const overdueRecord = await getRecord(table.id, recordId);
        expect(overdueRecord.fields?.[formulaField.id]).toEqual('🔴超时');

        await updateRecord(table.id, recordId, {
          record: {
            fields: {
              [statusField.id]: null,
            },
          },
          fieldKeyType: FieldKeyType.Id,
          typecast: true,
        });

        const resetRecord = await getRecord(table.id, recordId);
        expect(resetRecord.fields?.[formulaField.id]).toEqual('未分配');
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('evaluates equality filter comparing link titles to host text', async () => {
      const tags = await createTable(baseId, {
        name: 'RefLookup_LinkTitle_Tags',
        fields: [{ name: 'Name', type: FieldType.SingleLineText } as IFieldRo],
        records: [{ fields: { Name: 'TagA' } }, { fields: { Name: 'TagB' } }],
      });
      let foreign: ITableFullVo | undefined;
      let host: ITableFullVo | undefined;

      try {
        const tagARecordId = tags.records.find((r) => r.fields.Name === 'TagA')!.id;
        const tagBRecordId = tags.records.find((r) => r.fields.Name === 'TagB')!.id;

        foreign = await createTable(baseId, {
          name: 'RefLookup_LinkTitle_Foreign',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
            {
              name: 'Tags',
              type: FieldType.Link,
              options: {
                relationship: Relationship.ManyMany,
                foreignTableId: tags.id,
              } as ILinkFieldOptionsRo,
            } as IFieldRo,
            { name: 'Amount', type: FieldType.Number } as IFieldRo,
          ],
          records: [
            { fields: { Title: 'r1', Amount: 10 } },
            { fields: { Title: 'r2', Amount: 20 } },
            { fields: { Title: 'r3', Amount: 5 } },
          ],
        });
        const foreignTagsId = foreign.fields.find((f) => f.name === 'Tags')!.id;
        const foreignAmountId = foreign.fields.find((f) => f.name === 'Amount')!.id;

        await updateRecordByApi(foreign.id, foreign.records[0].id, foreignTagsId, [
          { id: tagARecordId },
        ]);
        await updateRecordByApi(foreign.id, foreign.records[1].id, foreignTagsId, [
          { id: tagBRecordId },
        ]);
        await updateRecordByApi(foreign.id, foreign.records[2].id, foreignTagsId, [
          { id: tagARecordId },
          { id: tagBRecordId },
        ]);

        host = await createTable(baseId, {
          name: 'RefLookup_LinkTitle_Host',
          fields: [{ name: 'TagName', type: FieldType.SingleLineText } as IFieldRo],
          records: [
            { fields: { TagName: 'TagA' } },
            { fields: { TagName: 'TagB' } },
            { fields: { TagName: 'TagC' } },
          ],
        });
        const hostTagNameId = host.fields.find((f) => f.name === 'TagName')!.id;
        const hostAId = host.records[0].id;
        const hostBId = host.records[1].id;
        const hostCId = host.records[2].id;

        const filter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: foreignTagsId,
              operator: FilterOperatorIs.value,
              value: { type: 'field', fieldId: hostTagNameId },
            },
          ],
        };

        const rollupField = await createField(host.id, {
          name: 'Sum By Tag Title',
          type: FieldType.ConditionalRollup,
          options: {
            foreignTableId: foreign.id,
            lookupFieldId: foreignAmountId,
            expression: 'sum({values})',
            filter,
          },
        } as IFieldRo);

        const hostRecords = await getRecords(host.id, { fieldKeyType: FieldKeyType.Id });
        const sumsById = new Map(
          hostRecords.records.map((record) => [record.id, record.fields?.[rollupField.id]])
        );
        expect(sumsById.get(hostAId)).toEqual(15);
        expect(sumsById.get(hostBId)).toEqual(25);
        expect(sumsById.get(hostCId)).toEqual(0);
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        if (foreign) {
          await permanentDeleteTable(baseId, foreign.id);
        }
        await permanentDeleteTable(baseId, tags.id);
      }
    });

    it('handles self-table filters comparing multiple host fields without overflowing the stack', async () => {
      const table = await createTable(baseId, {
        name: 'RefLookup_Self_FieldRefs',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
          { name: 'Category', type: FieldType.SingleLineText } as IFieldRo,
        ],
        records: [
          { fields: { Title: 'Alpha', Category: 'A' } },
          { fields: { Title: 'Alpha', Category: 'A' } },
          { fields: { Title: 'Alpha', Category: 'B' } },
          { fields: { Title: 'Beta', Category: 'A' } },
        ],
      });

      try {
        const titleId = table.fields.find((f) => f.name === 'Title')!.id;
        const categoryId = table.fields.find((f) => f.name === 'Category')!.id;
        const firstAlphaId = table.records[0].id;
        const secondAlphaId = table.records[1].id;
        const alphaBId = table.records[2].id;
        const betaId = table.records[3].id;

        const duplicateFieldFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: titleId,
              operator: FilterOperatorIs.value,
              value: { type: 'field', fieldId: titleId, tableId: table.id },
            },
            {
              fieldId: categoryId,
              operator: FilterOperatorIs.value,
              value: { type: 'field', fieldId: categoryId, tableId: table.id },
            },
          ],
        };

        const rollupField = await createField(table.id, {
          name: 'Self Scoped Count',
          type: FieldType.ConditionalRollup,
          options: {
            foreignTableId: table.id,
            lookupFieldId: titleId,
            expression: 'countall({values})',
            filter: duplicateFieldFilter,
          },
        } as IFieldRo);

        const references = await prisma.reference.findMany({
          where: { toFieldId: rollupField.id },
          select: { fromFieldId: true },
        });
        expect(references.map((ref) => ref.fromFieldId)).toEqual(
          expect.arrayContaining([titleId, categoryId])
        );

        const tableRecords = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
        const countsById = new Map(
          tableRecords.records.map((record) => [record.id, record.fields?.[rollupField.id]])
        );
        expect(countsById.get(firstAlphaId)).toEqual(2);
        expect(countsById.get(secondAlphaId)).toEqual(2);
        expect(countsById.get(alphaBId)).toEqual(1);
        expect(countsById.get(betaId)).toEqual(1);

        await updateRecordByApi(table.id, firstAlphaId, categoryId, 'B');

        const updated = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
        const updatedCounts = new Map(
          updated.records.map((record) => [record.id, record.fields?.[rollupField.id]])
        );
        expect(updatedCounts.get(firstAlphaId)).toEqual(2);
        expect(updatedCounts.get(secondAlphaId)).toEqual(1);
        expect(updatedCounts.get(alphaBId)).toEqual(2);
        expect(updatedCounts.get(betaId)).toEqual(1);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });
  });

  describe('formula evaluation regressions', () => {
    it('should safely update numeric formulas that add multi-value fields', async () => {
      const foreign = await createTable(baseId, {
        name: 'lookup-multi-number-foreign',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
          {
            name: 'Effort',
            type: FieldType.Number,
            options: { formatting: { type: NumberFormattingType.Decimal, precision: 0 } },
          } as IFieldRo,
        ],
        records: [
          { fields: { Title: 'Task A', Effort: 3 } },
          { fields: { Title: 'Task B', Effort: 7 } },
        ],
      });
      let host: ITableFullVo | undefined;

      try {
        const effortField = foreign.fields.find((field) => field.name === 'Effort')!;
        host = await createTable(baseId, {
          name: 'lookup-multi-number-host',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Amount', type: FieldType.Number } as IFieldRo,
          ],
        });
        const amountField = host.fields.find((field) => field.name === 'Amount')!;

        const linkField = await createField(host.id, {
          name: 'linked-tasks',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreign.id,
          } as ILinkFieldOptionsRo,
        } as IFieldRo);

        const lookupField = await createField(host.id, {
          name: 'linked-effort',
          type: FieldType.Number,
          isLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: effortField.id,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
        } as IFieldRo);

        const numericFormulaField = await createField(host.id, {
          name: 'lookup-plus-number',
          type: FieldType.Formula,
          options: {
            expression: `{${lookupField.id}} + {${amountField.id}}`,
          },
        });

        const numericFormulaMeta = await getField(host.id, numericFormulaField.id);
        expect(numericFormulaMeta.dbFieldType).toBe(DbFieldType.Real);

        const { records } = await createRecords(host.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [amountField.id]: 5,
              },
            },
          ],
        });
        const recordId = records[0].id;

        await updateRecordByApi(
          host.id,
          recordId,
          linkField.id,
          foreign.records.map((record) => ({ id: record.id }))
        );

        const updatedRecord = await updateRecord(host.id, recordId, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [amountField.id]: 9,
            },
          },
        });

        expect(updatedRecord.fields[amountField.id]).toEqual(9);
        expect(updatedRecord.fields[numericFormulaField.id]).not.toBeUndefined();
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('applies timezone-aware formatting before slicing datetime values', async () => {
      const foreign = await createTable(baseId, {
        name: 'formula-datetime-slice-foreign',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
          {
            name: 'Approval Date',
            type: FieldType.Date,
            options: {
              formatting: {
                date: DateFormattingPreset.ISO,
                time: TimeFormatting.None,
                timeZone: 'Asia/Shanghai',
              },
            },
          } as IFieldRo,
        ],
        records: [
          { fields: { Title: 'Milestone', 'Approval Date': '2023-02-25T16:00:00.000Z' } },
        ],
      });
      let host: ITableFullVo | undefined;

      try {
        const approvalFieldId = foreign.fields.find((field) => field.name === 'Approval Date')!.id;

        const directLeftField = await createField(foreign.id, {
          name: 'Approval Left',
          type: FieldType.Formula,
          options: {
            expression: `LEFT({${approvalFieldId}}, 4)`,
            timeZone: 'Asia/Shanghai',
          },
        });

        const directMidField = await createField(foreign.id, {
          name: 'Approval Mid',
          type: FieldType.Formula,
          options: {
            expression: `MID({${approvalFieldId}}, 6, 2)`,
            timeZone: 'Asia/Shanghai',
          },
        });

        const directSearchField = await createField(foreign.id, {
          name: 'Approval Search',
          type: FieldType.Formula,
          options: {
            expression: `SEARCH("02", {${approvalFieldId}})`,
            timeZone: 'Asia/Shanghai',
          },
        });

        const directSliceField = await createField(foreign.id, {
          name: 'Approval Day Tail',
          type: FieldType.Formula,
          options: {
            expression: `RIGHT({${approvalFieldId}}, 2)`,
            timeZone: 'Asia/Shanghai',
          },
        });

        const directRecord = await getRecord(foreign.id, foreign.records[0].id);
        expect(directRecord.fields[directSliceField.id]).toBe('26');
        expect(directRecord.fields[directLeftField.id]).toBe('2023');
        expect(directRecord.fields[directMidField.id]).toBe('02');
        expect(directRecord.fields[directSearchField.id]).toBeGreaterThan(0);

        host = await createTable(baseId, {
          name: 'formula-datetime-slice-host',
          fields: [{ name: 'Project', type: FieldType.SingleLineText } as IFieldRo],
          records: [{ fields: { Project: 'Lookup slice' } }],
        });

        const linkField = await createField(host.id, {
          name: 'Related Approval',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreign.id,
          } as ILinkFieldOptionsRo,
        } as IFieldRo);

        const lookupField = await createField(host.id, {
          name: 'Approval Lookup',
          type: FieldType.Date,
          isLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: approvalFieldId,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        } as IFieldRo);

        const lookupLeftField = await createField(host.id, {
          name: 'Approval Lookup Left',
          type: FieldType.Formula,
          options: {
            expression: `LEFT({${lookupField.id}}, 4)`,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const lookupMidField = await createField(host.id, {
          name: 'Approval Lookup Mid',
          type: FieldType.Formula,
          options: {
            expression: `MID({${lookupField.id}}, 6, 2)`,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const lookupSearchField = await createField(host.id, {
          name: 'Approval Lookup Search',
          type: FieldType.Formula,
          options: {
            expression: `SEARCH("02", {${lookupField.id}})`,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const lookupSliceField = await createField(host.id, {
          name: 'Approval Lookup Day Tail',
          type: FieldType.Formula,
          options: {
            expression: `RIGHT({${lookupField.id}}, 2)`,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const hostRecordId = host.records[0].id;
        await updateRecordByApi(host.id, hostRecordId, linkField.id, [
          { id: foreign.records[0].id },
        ]);

        const lookupRecord = await getRecord(host.id, hostRecordId);
        expect(lookupRecord.fields[lookupSliceField.id]).toBe('26');
        expect(lookupRecord.fields[lookupLeftField.id]).toBe('2023');
        expect(lookupRecord.fields[lookupMidField.id]).toBe('02');
        expect(lookupRecord.fields[lookupSearchField.id]).toBeGreaterThan(0);
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('applies timezone-aware slicing on multi-value lookup datetimes', async () => {
      const foreign = await createTable(baseId, {
        name: 'formula-datetime-slice-multi-foreign',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
          {
            name: 'Milestone',
            type: FieldType.Date,
            options: {
              formatting: {
                date: DateFormattingPreset.ISO,
                time: TimeFormatting.None,
                timeZone: 'Asia/Shanghai',
              },
            },
          } as IFieldRo,
        ],
        records: [
          { fields: { Title: 'A', Milestone: '2023-02-25T16:00:00.000Z' } },
          { fields: { Title: 'B', Milestone: '2023-03-01T16:00:00.000Z' } },
        ],
      });
      let host: ITableFullVo | undefined;

      try {
        const milestoneFieldId = foreign.fields.find((field) => field.name === 'Milestone')!.id;

        host = await createTable(baseId, {
          name: 'formula-datetime-slice-multi-host',
          fields: [{ name: 'Project', type: FieldType.SingleLineText } as IFieldRo],
          records: [{ fields: { Project: 'Lookup slice multi' } }],
        });

        const linkField = await createField(host.id, {
          name: 'Related Milestones',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreign.id,
          } as ILinkFieldOptionsRo,
        } as IFieldRo);

        const lookupField = await createField(host.id, {
          name: 'Milestone Dates Lookup',
          type: FieldType.Date,
          isLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: milestoneFieldId,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        } as IFieldRo);

        const sliceField = await createField(host.id, {
          name: 'Milestone Slice',
          type: FieldType.Formula,
          options: {
            expression: `MID({${lookupField.id}}, 3, 4)`,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const hostRecordId = host.records[0].id;
        await updateRecordByApi(host.id, hostRecordId, linkField.id, [
          { id: foreign.records[0].id },
          { id: foreign.records[1].id },
        ]);

        const lookupRecord = await getRecord(host.id, hostRecordId);
        expect(lookupRecord.fields[sliceField.id]).toBe('23-0');
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('should apply DATE_ADD to the first value when lookup returns multiple dates', async () => {
      const foreign = await createTable(baseId, {
        name: 'formula-date-add-lookup-foreign',
        fields: [
          { name: 'Order', type: FieldType.SingleLineText } as IFieldRo,
          { name: 'Signup Date', type: FieldType.Date } as IFieldRo,
        ],
        records: [
          { fields: { Order: 'A', 'Signup Date': '2024-05-01T00:00:00.000Z' } },
          { fields: { Order: 'B', 'Signup Date': '2024-05-03T12:00:00.000Z' } },
        ],
      });
      let host: ITableFullVo | undefined;

      try {
        host = await createTable(baseId, {
          name: 'formula-date-add-lookup-host',
          fields: [{ name: 'Name', type: FieldType.SingleLineText } as IFieldRo],
          records: [{ fields: { Name: 'Host row' } }],
        });

        const linkField = await createField(host.id, {
          name: 'Related Orders',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreign.id,
          } as ILinkFieldOptionsRo,
        } as IFieldRo);

        const signupDateFieldId = foreign.fields.find((field) => field.name === 'Signup Date')!.id;
        const lookupField = await createField(host.id, {
          name: 'Signup Dates',
          type: FieldType.Date,
          isLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: signupDateFieldId,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'UTC',
            },
          },
        } as IFieldRo);

        const dateAddField = await createField(host.id, {
          name: 'Signup Date +14d',
          type: FieldType.Formula,
          options: {
            expression: `DATE_ADD({${lookupField.id}}, 14, 'day')`,
          },
        } as IFieldRo);

        const hostRecordId = host.records[0].id;
        await updateRecordByApi(
          host.id,
          hostRecordId,
          linkField.id,
          foreign.records.map((record) => ({ id: record.id }))
        );

        const recordAfter = await getRecord(host.id, hostRecordId);
        expect(recordAfter.fields[lookupField.id]).toEqual([
          '2024-05-01T00:00:00.000Z',
          '2024-05-03T12:00:00.000Z',
        ]);
        expect(recordAfter.fields[dateAddField.id]).toBe('2024-05-15T00:00:00.000Z');
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('should evaluate DATETIME_DIFF when referencing string formula fields using "+"', async () => {
      let table: ITableFullVo | undefined;

      try {
        table = await createTable(baseId, {
          name: 'datetime-diff-from-text-formulas',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText } as IFieldRo,
            {
              name: 'shift-date-only',
              type: FieldType.Date,
              options: {
                formatting: {
                  date: DateFormattingPreset.ISO,
                  time: TimeFormatting.None,
                  timeZone: 'Etc/GMT-8',
                },
              },
            } as IFieldRo,
            { name: 'shift-start-time', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'shift-end-time', type: FieldType.SingleLineText } as IFieldRo,
          ],
          records: [
            {
              fields: {
                Name: 'row',
                'shift-date-only': '2025-10-31T16:00:00.000Z',
                'shift-start-time': '8:40',
                'shift-end-time': '8:57',
              },
            },
          ],
        });

        const dateField = table.fields.find((f) => f.name === 'shift-date-only')!;
        const startTimeField = table.fields.find((f) => f.name === 'shift-start-time')!;
        const endTimeField = table.fields.find((f) => f.name === 'shift-end-time')!;
        const recordId = table.records[0].id;

        const startDatetimeText = await createField(table.id, {
          name: 'shift-start-datetime-text',
          type: FieldType.Formula,
          options: {
            expression:
              `DATESTR({${dateField.id}}) + " " + ` +
              `DATETIME_FORMAT(DATESTR({${dateField.id}}) + " " + ` +
              `{${startTimeField.id}}, "HH:mm:ss")`,
            timeZone: 'Asia/Shanghai',
          },
        } as IFieldRo);

        const endDatetimeText = await createField(table.id, {
          name: 'shift-end-datetime-text',
          type: FieldType.Formula,
          options: {
            expression:
              `DATESTR({${dateField.id}}) + " " + ` +
              `DATETIME_FORMAT(DATESTR({${dateField.id}}) + " " + ` +
              `{${endTimeField.id}}, "HH:mm:ss")`,
            timeZone: 'Etc/GMT-8',
          },
        } as IFieldRo);

        const diffExpr =
          `DATETIME_DIFF({${endDatetimeText.id}}, ` +
          `{${startDatetimeText.id}}, "minute")`;
        const durationMinutes = await createField(table.id, {
          name: 'shift-duration-minutes-from-text',
          type: FieldType.Formula,
          options: {
            expression: diffExpr,
            timeZone: 'Etc/GMT-8',
          },
        } as IFieldRo);

        const recordAfterFormula = await getRecord(table.id, recordId);
        const rawDuration = recordAfterFormula.fields[durationMinutes.id];
        const duration = typeof rawDuration === 'number' ? rawDuration : Number(rawDuration);
        expect(duration).toBeCloseTo(17, 6);
      } finally {
        if (table) {
          await permanentDeleteTable(baseId, table.id);
        }
      }
    });

    it('should treat boolean comparisons on single select fields as numeric inside SUM', async () => {
      const table = await createTable(baseId, {
        name: 'formula-sum-select-boolean',
        fields: [{ name: 'Title', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        // Create sequentially: v2 schema writes use OCC on the view version.
        const selectFields: IFieldVo[] = [];
        for (let index = 0; index < 3; index++) {
          selectFields.push(
            await createField(table.id, {
              name: `sum-select-${index + 1}`,
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { id: `select-${index + 1}-nb`, name: 'NB' },
                  { id: `select-${index + 1}-other`, name: 'WB' },
                ],
              } as ISelectFieldOptionsRo,
            })
          );
        }

        const equalityExpressions = selectFields.map((field) => `{${field.id}} = "NB"`);

        const formulaField = await createField(table.id, {
          name: 'sum-select-boolean-coercion',
          type: FieldType.Formula,
          options: {
            expression: `SUM(${equalityExpressions.join(', ')})`,
          },
        });

        const { records } = await createRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [selectFields[0].id]: 'NB',
                [selectFields[1].id]: 'NB',
                [selectFields[2].id]: 'WB',
              },
            },
          ],
        });
        const recordId = records[0].id;

        const readSumValue = async () => {
          const record = await getRecord(table.id, recordId);
          return record.fields[formulaField.id] as number;
        };

        let sumValue = await readSumValue();
        expect(typeof sumValue).toBe('number');
        expect(sumValue).toBe(2);

        await updateRecord(table.id, recordId, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [selectFields[0].id]: 'NB',
              [selectFields[1].id]: 'NB',
              [selectFields[2].id]: 'NB',
            },
          },
        });

        sumValue = await readSumValue();
        expect(sumValue).toBe(3);

        await updateRecord(table.id, recordId, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [selectFields[0].id]: 'WB',
              [selectFields[1].id]: 'WB',
              [selectFields[2].id]: 'WB',
            },
          },
        });

        sumValue = await readSumValue();
        expect(sumValue).toBe(0);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('should bypass DATETIME_PARSE guard for direct date field references', async () => {
      const table = await createTable(baseId, {
        name: 'formula-datetime-parse-passthrough',
        fields: [{ name: 'Title', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        const dateField = await createField(table.id, {
          name: 'source-date-field',
          type: FieldType.Date,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'UTC',
            },
          },
        });

        const formulaField = await createField(table.id, {
          name: 'date-passthrough',
          type: FieldType.Formula,
          options: {
            expression: `DATETIME_PARSE({${dateField.id}})`,
          },
        });

        const sourceIso = '2024-05-20T09:30:00.000Z';
        const { records } = await createRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [dateField.id]: sourceIso,
              },
            },
          ],
        });

        const recordAfterFormula = await getRecord(table.id, records[0].id);
        const value = recordAfterFormula.fields[formulaField.id];
        expect(value).toBe(sourceIso);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('should allow DATETIME_PARSE to consume DATE_ADD output with literal time fragments', async () => {
      const table = await createTable(baseId, {
        name: 'formula-datetime-parse-date-add',
        fields: [{ name: 'Title', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        const dateField = await createField(table.id, {
          name: 'month-end',
          type: FieldType.Date,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.Hour24,
              timeZone: 'UTC',
            },
          },
        });

        const formulaField = await createField(table.id, {
          name: 'month-start',
          type: FieldType.Formula,
          options: {
            expression:
              `DATETIME_PARSE(DATE_ADD({${dateField.id}}, 1 - DAY({${dateField.id}}), 'day'), ` +
              `'YYYY-MM-DD 00:00')`,
            timeZone: 'UTC',
          },
        });

        const sourceIso = '2025-11-19T00:00:00.000Z';
        const expectedIso = '2025-11-01T00:00:00.000Z';
        const { records } = await createRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [dateField.id]: sourceIso,
              },
            },
          ],
        });

        const recordAfterFormula = await getRecord(table.id, records[0].id);
        const value = recordAfterFormula.fields?.[formulaField.id] ?? null;
        expect(value).toBe(expectedIso);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('should coerce blank IF branch to null for datetime results', async () => {
      const table = await createTable(baseId, {
        name: 'formula-datetime-if-blank',
        fields: [{ name: 'Title', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        const dateField = await createField(table.id, {
          name: 'source-date',
          type: FieldType.Date,
          options: {
            formatting: {
              date: DateFormattingPreset.ISO,
              time: TimeFormatting.None,
              timeZone: 'Asia/Shanghai',
            },
          },
        });

        const datetimeFormulaField = await createField(table.id, {
          name: 'nullable-datetime-formula',
          type: FieldType.Formula,
          options: {
            expression: `IF(YEAR({${dateField.id}}) < 2020, '', {${dateField.id}})`,
          },
        });

        const initialIso = '2019-05-01T00:00:00.000Z';
        const { records: createdRecords } = await createRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [dateField.id]: initialIso,
              },
            },
          ],
        });

        const createdRecord = createdRecords[0];
        const recordAfterCreate = await getRecord(table.id, createdRecord.id);
        const createdFormulaValue = recordAfterCreate.fields?.[datetimeFormulaField.id] ?? null;
        expect(createdFormulaValue).toBeNull();

        const updatedIso = '2024-05-01T12:00:00.000Z';
        const updatedRecord = await updateRecord(table.id, createdRecord.id, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [dateField.id]: updatedIso,
            },
          },
        });

        const updatedValue = updatedRecord.fields?.[datetimeFormulaField.id] as string | null;
        expect(updatedValue).not.toBeNull();
        expect(typeof updatedValue).toBe('string');
        expect(updatedValue).toContain('2024');

        const recordAfterUpdate = await getRecord(table.id, createdRecord.id);
        const persistedValue = recordAfterUpdate.fields?.[datetimeFormulaField.id] as
          | string
          | null;
        expect(persistedValue).not.toBeNull();
        expect(typeof persistedValue).toBe('string');
        expect(persistedValue).toContain('2024');
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });

    it('should evaluate link equality formula comparing link title and concatenated text', async () => {
      const foreign = await createTable(baseId, {
        name: 'link-equality-foreign',
        fields: [{ name: 'Title', type: FieldType.SingleLineText } as IFieldRo],
        records: [{ fields: { Title: 'AlphaSet1' } }],
      });
      let host: ITableFullVo | undefined;

      try {
        host = await createTable(baseId, {
          name: 'link-equality-host',
          fields: [
            { name: 'Ad', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Adset', type: FieldType.SingleLineText } as IFieldRo,
          ],
          records: [{ fields: { Ad: 'Alpha', Adset: 'Set1' } }],
        });

        const adField = host.fields.find((field) => field.name === 'Ad')!;
        const adsetField = host.fields.find((field) => field.name === 'Adset')!;

        const concatenatedField = await createField(host.id, {
          name: 'Ad & Adset',
          type: FieldType.Formula,
          options: {
            expression: `{${adField.id}} & {${adsetField.id}}`,
          },
        });

        const linkField = await createField(host.id, {
          name: 'Related Campaign',
          type: FieldType.Link,
          options: {
            foreignTableId: foreign.id,
            relationship: Relationship.ManyOne,
          } as ILinkFieldOptionsRo,
        } as IFieldRo);

        const equalityField = await createField(host.id, {
          name: 'Link Matches Text',
          type: FieldType.Formula,
          options: {
            expression: `{${linkField.id}} = {${concatenatedField.id}}`,
          },
        });

        const recordId = host.records[0].id;
        await updateRecordByApi(host.id, recordId, linkField.id, { id: foreign.records[0].id });

        let record = await getRecord(host.id, recordId);
        expect(record.fields[concatenatedField.id]).toBe('AlphaSet1');
        expect(record.fields[equalityField.id]).toBe(true);

        await updateRecord(host.id, recordId, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [adField.id]: 'Beta',
            },
          },
        });

        record = await getRecord(host.id, recordId);
        expect(record.fields[concatenatedField.id]).toBe('BetaSet1');
        expect(record.fields[equalityField.id]).toBe(false);
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        await permanentDeleteTable(baseId, foreign.id);
      }
    });
  });
});
