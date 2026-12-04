/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable sonarjs/no-duplicate-string */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type {
  IAttachmentCellValue,
  IConditionalLookupOptions,
  IConditionalRollupFieldOptions,
  IFieldRo,
  IFieldVo,
  IFilter,
  ILinkFieldOptions,
  ILookupLinkOptions,
  ILookupOptionsRo,
} from '@teable/core';
import { Colors, FieldKeyType, FieldType, Relationship, SortFunc } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo } from '@teable/openapi';
import { uploadAttachment } from '@teable/openapi';
import {
  convertField,
  createField,
  createTable,
  getField,
  getRecord,
  getRecords,
  initApp,
  permanentDeleteTable,
  updateRecordByApi,
} from './utils/init-app';

describe('V2 link and conditional regressions (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const baseId = globalThis.testConfig.baseId;

  const expectHasOrderColumn = async (fieldId: string, expected: boolean) => {
    const fieldRaw = await prisma.field.findUniqueOrThrow({
      where: { id: fieldId },
      select: { meta: true },
    });
    const meta = fieldRaw.meta ? (JSON.parse(fieldRaw.meta) as { hasOrderColumn?: boolean }) : null;
    expect(meta?.hasOrderColumn ?? false).toBe(expected);
  };

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('filter option synchronization', () => {
    const statusChoices = [
      { id: 'cho_active', name: 'Active', color: Colors.Green },
      { id: 'cho_closed', name: 'Closed', color: Colors.Gray },
    ];

    it('updates conditional lookup filters when select option names change', async () => {
      const foreign = await createTable(baseId, {
        name: 'CL_FilterSync_Foreign',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: { choices: statusChoices },
          } as IFieldRo,
        ],
      });
      const host = await createTable(baseId, {
        name: 'CL_FilterSync_Host',
        fields: [{ name: 'Label', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        const titleId = foreign.fields.find((field) => field.name === 'Title')!.id;
        const statusId = foreign.fields.find((field) => field.name === 'Status')!.id;
        const filter: IFilter = {
          conjunction: 'and',
          filterSet: [{ fieldId: statusId, operator: 'is', value: 'Active' }],
        };
        const lookupField = await createField(host.id, {
          name: 'Active Titles',
          type: FieldType.SingleLineText,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: titleId,
            filter,
          } as ILookupOptionsRo,
        } as IFieldRo);

        await convertField(foreign.id, statusId, {
          name: 'Status',
          type: FieldType.SingleSelect,
          options: {
            choices: [{ ...statusChoices[0], name: 'Active Plus' }, statusChoices[1]],
          },
        } as IFieldRo);

        const refreshed = await getField(host.id, lookupField.id);
        const updatedLookup = refreshed.lookupOptions as IConditionalLookupOptions | undefined;
        const filterItem = updatedLookup?.filter?.filterSet?.[0] as { value?: unknown } | undefined;
        expect(filterItem?.value).toBe('Active Plus');
      } finally {
        await permanentDeleteTable(baseId, host.id);
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('updates conditional rollup filters when select option names change', async () => {
      const foreign = await createTable(baseId, {
        name: 'CR_FilterSync_Foreign',
        fields: [
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: { choices: statusChoices },
          } as IFieldRo,
          { name: 'Amount', type: FieldType.Number } as IFieldRo,
        ],
      });
      const host = await createTable(baseId, {
        name: 'CR_FilterSync_Host',
        fields: [{ name: 'Label', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        const statusId = foreign.fields.find((field) => field.name === 'Status')!.id;
        const amountId = foreign.fields.find((field) => field.name === 'Amount')!.id;
        const filter: IFilter = {
          conjunction: 'and',
          filterSet: [{ fieldId: statusId, operator: 'is', value: 'Active' }],
        };
        const rollupField = await createField(host.id, {
          name: 'Active Amount Sum',
          type: FieldType.ConditionalRollup,
          options: {
            foreignTableId: foreign.id,
            lookupFieldId: amountId,
            expression: 'sum({values})',
            filter,
          },
        } as IFieldRo);

        await convertField(foreign.id, statusId, {
          name: 'Status',
          type: FieldType.SingleSelect,
          options: {
            choices: [{ ...statusChoices[0], name: 'Active Plus' }, statusChoices[1]],
          },
        } as IFieldRo);

        const refreshed = await getField(host.id, rollupField.id);
        const options = refreshed.options as IConditionalRollupFieldOptions;
        const filterItem = options.filter?.filterSet?.[0] as { value?: unknown } | undefined;
        expect(filterItem?.value).toBe('Active Plus');
      } finally {
        await permanentDeleteTable(baseId, host.id);
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('syncs lookup filter option values when referenced select option names change', async () => {
      const foreign = await createTable(baseId, {
        name: 'Lookup_FilterSync_Foreign',
        fields: [{ name: 'Name', type: FieldType.SingleLineText } as IFieldRo],
      });
      const host = await createTable(baseId, {
        name: 'Lookup_FilterSync_Host',
        fields: [{ name: 'Name', type: FieldType.SingleLineText } as IFieldRo],
      });

      try {
        const statusField = await createField(foreign.id, {
          name: 'Status',
          type: FieldType.SingleSelect,
          options: { choices: statusChoices },
        });
        const linkField = await createField(host.id, {
          type: FieldType.Link,
          options: {
            relationship: Relationship.OneMany,
            foreignTableId: foreign.id,
          },
        });
        const lookupField = await createField(host.id, {
          name: 'Filtered Lookup',
          type: FieldType.SingleLineText,
          isLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            linkFieldId: linkField.id,
            lookupFieldId: foreign.fields[0].id,
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: statusField.id, operator: 'is', value: 'Active' }],
            },
          },
        });

        await convertField(foreign.id, statusField.id, {
          type: FieldType.SingleSelect,
          options: {
            choices: [{ ...statusChoices[0], name: 'Active Plus' }, statusChoices[1]],
          },
        });

        const refreshed = await getField(host.id, lookupField.id);
        const filter = (refreshed.lookupOptions as ILookupLinkOptions | undefined)?.filter as
          | { filterSet?: Array<{ value?: unknown }> }
          | undefined;
        expect(filter?.filterSet?.[0]?.value).toBe('Active Plus');
      } finally {
        await permanentDeleteTable(baseId, host.id);
        await permanentDeleteTable(baseId, foreign.id);
      }
    });
  });

  describe('CONDITIONAL_QUERY_MAX_LIMIT enforcement', () => {
    const limitCap = Number(process.env.CONDITIONAL_QUERY_MAX_LIMIT ?? '5000');

    describe('conditional lookup limit enforcement', () => {
      const totalActive = limitCap + 2;
      const activeTitles = Array.from({ length: totalActive }, (_, idx) => `Active ${idx + 1}`);
      let foreign: ITableFullVo;
      let host: ITableFullVo;
      let titleId: string;
      let statusId: string;
      let statusFilterId: string;

      beforeAll(async () => {
        foreign = await createTable(baseId, {
          name: 'ConditionalLookup_Limit_Foreign',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText, options: {} } as IFieldRo,
            { name: 'Status', type: FieldType.SingleLineText, options: {} } as IFieldRo,
          ],
          records: [
            ...activeTitles.map((title) => ({ fields: { Title: title, Status: 'Active' } })),
            { fields: { Title: 'Closed Item', Status: 'Closed' } },
          ],
        });
        titleId = foreign.fields.find((field) => field.name === 'Title')!.id;
        statusId = foreign.fields.find((field) => field.name === 'Status')!.id;

        host = await createTable(baseId, {
          name: 'ConditionalLookup_Limit_Host',
          fields: [
            { name: 'StatusFilter', type: FieldType.SingleLineText, options: {} } as IFieldRo,
          ],
          records: [{ fields: { StatusFilter: 'Active' } }],
        });
        statusFilterId = host.fields.find((field) => field.name === 'StatusFilter')!.id;
      });

      afterAll(async () => {
        await permanentDeleteTable(baseId, host.id);
        await permanentDeleteTable(baseId, foreign.id);
      });

      it('rejects creating a conditional lookup with limit beyond configured maximum', async () => {
        const statusMatchFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusId,
              operator: 'is',
              value: { type: 'field', fieldId: statusFilterId },
            },
          ],
        };

        await createField(
          host.id,
          {
            name: 'TooManyRecords',
            type: FieldType.SingleLineText,
            isLookup: true,
            isConditionalLookup: true,
            lookupOptions: {
              foreignTableId: foreign.id,
              lookupFieldId: titleId,
              filter: statusMatchFilter,
              limit: limitCap + 1,
            } as ILookupOptionsRo,
          } as IFieldRo,
          400
        );
      });

      it('caps resolved lookup results to the maximum limit when limit is omitted', async () => {
        const statusMatchFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusId,
              operator: 'is',
              value: { type: 'field', fieldId: statusFilterId },
            },
          ],
        };

        const lookupField = await createField(host.id, {
          name: 'Limited Titles',
          type: FieldType.SingleLineText,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: titleId,
            filter: statusMatchFilter,
          } as ILookupOptionsRo,
        } as IFieldRo);

        const record = await getRecord(host.id, host.records[0].id);
        const values = record.fields[lookupField.id] as string[];
        expect(Array.isArray(values)).toBe(true);
        expect(values.length).toBe(limitCap);
        expect(values).toEqual(activeTitles.slice(0, limitCap));
        expect(values).not.toContain(activeTitles[limitCap]);
      });
    });

    describe('conditional rollup limit enforcement', () => {
      const totalActive = limitCap + 3;
      const activeTitles = Array.from({ length: totalActive }, (_, idx) => `Score ${idx + 1}`);
      let foreign: ITableFullVo;
      let host: ITableFullVo;
      let titleId: string;
      let statusId: string;
      let scoreId: string;
      let statusFilterId: string;

      beforeAll(async () => {
        foreign = await createTable(baseId, {
          name: 'ConditionalRollup_Limit_Foreign',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Status', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Score', type: FieldType.Number } as IFieldRo,
          ],
          records: [
            ...activeTitles.map((title, idx) => ({
              fields: { Title: title, Status: 'Active', Score: idx + 1 },
            })),
            { fields: { Title: 'Closed Item', Status: 'Closed', Score: 999 } },
          ],
        });
        titleId = foreign.fields.find((field) => field.name === 'Title')!.id;
        statusId = foreign.fields.find((field) => field.name === 'Status')!.id;
        scoreId = foreign.fields.find((field) => field.name === 'Score')!.id;

        host = await createTable(baseId, {
          name: 'ConditionalRollup_Limit_Host',
          fields: [{ name: 'StatusFilter', type: FieldType.SingleLineText } as IFieldRo],
          records: [{ fields: { StatusFilter: 'Active' } }],
        });
        statusFilterId = host.fields.find((field) => field.name === 'StatusFilter')!.id;
      });

      afterAll(async () => {
        await permanentDeleteTable(baseId, host.id);
        await permanentDeleteTable(baseId, foreign.id);
      });

      it('rejects creating conditional rollups with limit above the configured cap', async () => {
        const statusMatchFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusId,
              operator: 'is',
              value: { type: 'field', fieldId: statusFilterId },
            },
          ],
        };

        await createField(
          host.id,
          {
            name: 'TooManyRollupValues',
            type: FieldType.ConditionalRollup,
            options: {
              foreignTableId: foreign.id,
              lookupFieldId: titleId,
              expression: 'array_compact({values})',
              filter: statusMatchFilter,
              sort: { fieldId: scoreId, order: SortFunc.Asc },
              limit: limitCap + 1,
            } as IConditionalRollupFieldOptions,
          } as IFieldRo,
          400
        );
      });

      it('caps array aggregation results to the configured maximum when limit is omitted', async () => {
        const statusMatchFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusId,
              operator: 'is',
              value: { type: 'field', fieldId: statusFilterId },
            },
          ],
        };

        const rollupField = await createField(host.id, {
          name: 'Limited Titles Rollup',
          type: FieldType.ConditionalRollup,
          options: {
            foreignTableId: foreign.id,
            lookupFieldId: titleId,
            expression: 'array_compact({values})',
            filter: statusMatchFilter,
            sort: { fieldId: scoreId, order: SortFunc.Asc },
          } as IConditionalRollupFieldOptions,
        } as IFieldRo);

        const record = await getRecord(host.id, host.records[0].id);
        const values = record.fields[rollupField.id] as string[];
        expect(Array.isArray(values)).toBe(true);
        expect(values.length).toBe(limitCap);
        expect(values).toEqual(activeTitles.slice(0, limitCap));
        expect(values).not.toContain(activeTitles[limitCap]);
      });
    });
  });

  describe('conditionalLookup circular dependency and multi-value flattening', () => {
    it('rejects converting a conditional lookup that would introduce a cycle', async () => {
      let alpha: ITableFullVo | undefined;
      let beta: ITableFullVo | undefined;

      try {
        alpha = await createTable(baseId, {
          name: 'ConditionalLookup_Cycle_Alpha',
          fields: [
            { name: 'Alpha Key', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Alpha Value', type: FieldType.Number } as IFieldRo,
          ],
          records: [
            { fields: { 'Alpha Key': 'A', 'Alpha Value': 10 } },
            { fields: { 'Alpha Key': 'B', 'Alpha Value': 20 } },
          ],
        });
        const alphaKeyId = alpha.fields.find((field) => field.name === 'Alpha Key')!.id;
        const alphaValueId = alpha.fields.find((field) => field.name === 'Alpha Value')!.id;

        beta = await createTable(baseId, {
          name: 'ConditionalLookup_Cycle_Beta',
          fields: [
            { name: 'Beta Key', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Beta Quantity', type: FieldType.Number } as IFieldRo,
          ],
          records: [
            { fields: { 'Beta Key': 'A', 'Beta Quantity': 1 } },
            { fields: { 'Beta Key': 'B', 'Beta Quantity': 2 } },
          ],
        });
        const betaKeyId = beta.fields.find((field) => field.name === 'Beta Key')!.id;

        const matchFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: alphaKeyId,
              operator: 'is',
              value: { type: 'field', fieldId: betaKeyId },
            },
          ],
        };

        const betaLookup = await createField(beta.id, {
          name: 'Alpha Values Lookup',
          type: FieldType.Number,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: alpha.id,
            lookupFieldId: alphaValueId,
            filter: matchFilter,
          } as ILookupOptionsRo,
        } as IFieldRo);

        const rollupFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: betaKeyId,
              operator: 'is',
              value: { type: 'field', fieldId: alphaKeyId },
            },
          ],
        };

        const alphaRollup = await createField(alpha.id, {
          name: 'Beta Lookup Count',
          type: FieldType.ConditionalRollup,
          options: {
            foreignTableId: beta.id,
            lookupFieldId: betaLookup.id,
            expression: 'count({values})',
            filter: rollupFilter,
          },
        } as IFieldRo);

        await convertField(
          beta.id,
          betaLookup.id,
          {
            name: 'Alpha Values Lookup',
            type: FieldType.ConditionalRollup,
            isLookup: true,
            isConditionalLookup: true,
            lookupOptions: {
              foreignTableId: alpha.id,
              lookupFieldId: alphaRollup.id,
              filter: matchFilter,
            } as ILookupOptionsRo,
          } as IFieldRo,
          400
        );

        const lookupAfterFailure = await getField(beta.id, betaLookup.id);
        expect((lookupAfterFailure.lookupOptions as ILookupOptionsRo).lookupFieldId).toBe(
          alphaValueId
        );
      } finally {
        if (beta) {
          await permanentDeleteTable(baseId, beta.id);
        }
        if (alpha) {
          await permanentDeleteTable(baseId, alpha.id);
        }
      }
    });

    it('flattens attachment conditional lookup values before persisting', async () => {
      let foreign: ITableFullVo | undefined;
      let host: ITableFullVo | undefined;
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-attach-'));
      const filePath = path.join(tempDir, 'conditional-lookup-attachment.txt');
      fs.writeFileSync(filePath, 'conditional lookup attachment payload');

      try {
        foreign = await createTable(baseId, {
          name: 'ConditionalLookup_Attachment_Foreign',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Status', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Files', type: FieldType.Attachment } as IFieldRo,
          ],
          records: [
            { fields: { Title: 'Alpha', Status: 'Keep' } },
            { fields: { Title: 'Beta', Status: 'Keep' } },
            { fields: { Title: 'Gamma', Status: 'Skip' } },
          ],
        });
        const titleId = foreign.fields.find((field) => field.name === 'Title')!.id;
        const statusId = foreign.fields.find((field) => field.name === 'Status')!.id;
        const filesFieldId = foreign.fields.find((field) => field.name === 'Files')!.id;

        const uploadFile = async (recordId: string, filename: string) => {
          const res = await uploadAttachment(
            foreign!.id,
            recordId,
            filesFieldId,
            fs.createReadStream(filePath),
            { filename }
          );
          expect(res.status).toBe(201);
        };
        await uploadFile(foreign.records[0].id, 'alpha.txt');
        await uploadFile(foreign.records[1].id, 'beta.txt');

        host = await createTable(baseId, {
          name: 'ConditionalLookup_Attachment_Host',
          fields: [{ name: 'StatusFilter', type: FieldType.SingleLineText } as IFieldRo],
          records: [{ fields: { StatusFilter: 'Keep' } }],
        });
        const statusFilterId = host.fields.find((field) => field.name === 'StatusFilter')!.id;

        const statusMatchFilter: IFilter = {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusId,
              operator: 'is',
              value: { type: 'field', fieldId: statusFilterId },
            },
          ],
        };

        const lookupField = await createField(host.id, {
          name: 'Matched Files',
          type: FieldType.Attachment,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: filesFieldId,
            filter: statusMatchFilter,
            sort: { fieldId: titleId, order: SortFunc.Asc },
          } as ILookupOptionsRo,
          options: {},
        } as IFieldRo);

        const record = await getRecord(host.id, host.records[0].id);
        const attachments = record.fields[lookupField.id] as IAttachmentCellValue;
        expect(Array.isArray(attachments)).toBe(true);
        expect(attachments).toHaveLength(2);
        expect(attachments.some((item) => Array.isArray(item))).toBe(false);
        expect(attachments.map((item) => item.name)).toEqual(['alpha.txt', 'beta.txt']);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        if (foreign) {
          await permanentDeleteTable(baseId, foreign.id);
        }
      }
    });

    it('flattens multi-select conditional lookup values before persisting', async () => {
      let foreign: ITableFullVo | undefined;
      let host: ITableFullVo | undefined;
      const tagChoices = [
        { id: 'tag-red', name: 'Red', color: Colors.Red },
        { id: 'tag-blue', name: 'Blue', color: Colors.Blue },
        { id: 'tag-green', name: 'Green', color: Colors.Green },
      ];

      try {
        foreign = await createTable(baseId, {
          name: 'ConditionalLookup_MultiSelect_Foreign',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText } as IFieldRo,
            { name: 'Bucket', type: FieldType.SingleLineText } as IFieldRo,
            {
              name: 'Tags',
              type: FieldType.MultipleSelect,
              options: { choices: tagChoices },
            } as IFieldRo,
          ],
          records: [
            { fields: { Title: 'Red Row', Bucket: 'A', Tags: ['Red'] } },
            { fields: { Title: 'Blue Row', Bucket: 'A', Tags: ['Blue'] } },
            { fields: { Title: 'Green Row', Bucket: 'B', Tags: ['Green'] } },
          ],
        });

        const titleFieldId = foreign.fields.find((field) => field.name === 'Title')!.id;
        const bucketFieldId = foreign.fields.find((field) => field.name === 'Bucket')!.id;
        const tagsFieldId = foreign.fields.find((field) => field.name === 'Tags')!.id;

        host = await createTable(baseId, {
          name: 'ConditionalLookup_MultiSelect_Host',
          fields: [{ name: 'BucketFilter', type: FieldType.SingleLineText } as IFieldRo],
          records: [{ fields: { BucketFilter: 'A' } }],
        });
        const bucketFilterId = host.fields.find((field) => field.name === 'BucketFilter')!.id;

        const lookupField = await createField(host.id, {
          name: 'Filtered Tags',
          type: FieldType.MultipleSelect,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: foreign.id,
            lookupFieldId: tagsFieldId,
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: bucketFieldId,
                  operator: 'is',
                  value: { type: 'field', fieldId: bucketFilterId },
                },
              ],
            },
            sort: { fieldId: titleFieldId, order: SortFunc.Asc },
          } as ILookupOptionsRo,
          options: { choices: tagChoices },
        } as IFieldRo);

        const hostRecord = await getRecord(host.id, host.records[0].id);
        const tags = hostRecord.fields[lookupField.id] as string[];
        expect(Array.isArray(tags)).toBe(true);
        expect(tags.every((tag) => typeof tag === 'string')).toBe(true);
        expect(tags).toEqual(['Blue', 'Red']);
      } finally {
        if (host) {
          await permanentDeleteTable(baseId, host.id);
        }
        if (foreign) {
          await permanentDeleteTable(baseId, foreign.id);
        }
      }
    });
  });

  describe('target-side link field conversions', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;

    beforeEach(async () => {
      table1 = await createTable(baseId, {
        name: 'Users_TargetConvert',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [
          { fields: { Name: 'Alice' } },
          { fields: { Name: 'Bob' } },
          { fields: { Name: 'Charlie' } },
        ],
      });
      table2 = await createTable(baseId, {
        name: 'Projects_TargetConvert',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Project A' } }, { fields: { Name: 'Project B' } }],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table1.id);
      await permanentDeleteTable(baseId, table2.id);
    });

    it('should convert bidirectional link created in table2 to unidirectional in table1', async () => {
      const linkField = await createField(table2.id, {
        name: 'Assignees',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table1.id,
          isOneWay: false,
        },
      });
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

      await updateRecordByApi(table2.id, table2.records[0].id, linkField.id, {
        id: table1.records[0].id,
      });
      await updateRecordByApi(table2.id, table2.records[1].id, linkField.id, {
        id: table1.records[1].id,
      });

      const symmetricField = await getField(table1.id, symmetricFieldId);
      const convertedField = await convertField(table1.id, symmetricFieldId, {
        name: symmetricField.name,
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          isOneWay: true,
        },
      });

      expect(convertedField.options).toMatchObject({
        relationship: Relationship.OneMany,
        foreignTableId: table2.id,
        isOneWay: true,
      });
      expect((convertedField.options as ILinkFieldOptions).symmetricFieldId).toBeUndefined();

      const table1Records = await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id });
      const alice = table1Records.records.find((r) => r.name === 'Alice');
      const bob = table1Records.records.find((r) => r.name === 'Bob');
      expect(alice?.fields[convertedField.id]).toHaveLength(1);
      expect(bob?.fields[convertedField.id]).toHaveLength(1);
    });

    it('should convert OneMany TwoWay to OneWay (convert from target table)', async () => {
      const linkField = await createField(table1.id, {
        name: 'OneMany_TwoWay_Link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          isOneWay: false,
        },
      });
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;
      const symmetricField = await getField(table2.id, symmetricFieldId);

      const convertedField = await convertField(table2.id, symmetricFieldId, {
        name: symmetricField.name,
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table1.id,
          isOneWay: true,
        },
      });
      expect((convertedField.options as ILinkFieldOptions).isOneWay).toBe(true);
      expect((convertedField.options as ILinkFieldOptions).symmetricFieldId).toBeUndefined();

      await expectHasOrderColumn(symmetricFieldId, true);
    });

    it('should convert ManyMany TwoWay to OneWay (convert from target table)', async () => {
      const linkField = await createField(table1.id, {
        name: 'ManyMany_TwoWay_Link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table2.id,
          isOneWay: false,
        },
      });
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;
      const symmetricField = await getField(table2.id, symmetricFieldId);

      const convertedField = await convertField(table2.id, symmetricFieldId, {
        name: symmetricField.name,
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table1.id,
          isOneWay: true,
        },
      });
      expect((convertedField.options as ILinkFieldOptions).isOneWay).toBe(true);
      expect((convertedField.options as ILinkFieldOptions).symmetricFieldId).toBeUndefined();
    });

    it('should convert OneMany TwoWay to ManyMany TwoWay (target table)', async () => {
      const linkField = await createField(table1.id, {
        name: 'OneMany_TwoWay_Link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          isOneWay: false,
        },
      });
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

      const convertedField = await convertField(table2.id, symmetricFieldId, {
        name: 'Converted_ManyMany_TwoWay',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table1.id,
          isOneWay: false,
        },
      });
      expect((convertedField.options as ILinkFieldOptions).relationship).toBe(
        Relationship.ManyMany
      );
      expect((convertedField.options as ILinkFieldOptions).isOneWay).toBe(false);
      expect((convertedField.options as ILinkFieldOptions).symmetricFieldId).toBeDefined();

      const updatedOriginalField = await getField(table1.id, linkField.id);
      expect((updatedOriginalField.options as ILinkFieldOptions).relationship).toBe(
        Relationship.ManyMany
      );
    });

    it('should convert ManyMany TwoWay created in table2 to OneWay in table1', async () => {
      const linkField = await createField(table2.id, {
        name: 'Contributors',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table1.id,
          isOneWay: false,
        },
      });
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

      await updateRecordByApi(table2.id, table2.records[0].id, linkField.id, [
        { id: table1.records[0].id },
        { id: table1.records[1].id },
      ]);
      await updateRecordByApi(table2.id, table2.records[1].id, linkField.id, [
        { id: table1.records[1].id },
        { id: table1.records[2].id },
      ]);

      const symmetricField = await getField(table1.id, symmetricFieldId);
      const convertedField = await convertField(table1.id, symmetricFieldId, {
        name: symmetricField.name,
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table2.id,
          isOneWay: true,
        },
      });

      expect(convertedField.options).toMatchObject({
        relationship: Relationship.ManyMany,
        foreignTableId: table2.id,
        isOneWay: true,
      });
      expect((convertedField.options as ILinkFieldOptions).symmetricFieldId).toBeUndefined();

      const table1Records = await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id });
      const alice = table1Records.records.find((r) => r.name === 'Alice');
      const bob = table1Records.records.find((r) => r.name === 'Bob');
      const charlie = table1Records.records.find((r) => r.name === 'Charlie');

      expect(alice?.fields[convertedField.id]).toHaveLength(1);
      expect(bob?.fields[convertedField.id]).toHaveLength(2);
      expect(charlie?.fields[convertedField.id]).toHaveLength(1);
    });
  });

  describe('User primary field link relationships', () => {
    const OWNER_FIELD_NAME = 'Owner';
    const LABEL_FIELD_NAME = 'Label';
    const defaultUserTitle = globalThis.testConfig.userName || 'Test User';
    const secondaryUserTitle = 'test';

    const defaultUserFactory = () => ({
      id: globalThis.testConfig.userId,
      title: defaultUserTitle,
      email: globalThis.testConfig.email,
    });

    const secondaryUserFactory = () => ({
      id: 'usrTestUserId',
      title: secondaryUserTitle,
    });

    const buildUserPrimaryTable = async (
      name: string,
      firstUserFactory: () => Record<string, unknown>,
      secondUserFactory: () => Record<string, unknown>
    ) => {
      return createTable(baseId, {
        name,
        fields: [
          { name: OWNER_FIELD_NAME, type: FieldType.User } as IFieldRo,
          { name: LABEL_FIELD_NAME, type: FieldType.SingleLineText } as IFieldRo,
        ],
        records: [
          {
            fields: {
              [OWNER_FIELD_NAME]: firstUserFactory(),
              [LABEL_FIELD_NAME]: `${name}-1`,
            },
          },
          {
            fields: {
              [OWNER_FIELD_NAME]: secondUserFactory(),
              [LABEL_FIELD_NAME]: `${name}-2`,
            },
          },
        ],
      });
    };

    const expectLinkValueHasTitle = (value: unknown) => {
      const extractTitle = (input: unknown): string | undefined => {
        if (input == null) return undefined;
        if (typeof input === 'string') return input;
        if (Array.isArray(input)) {
          for (const item of input) {
            const title = extractTitle(item);
            if (title) return title;
          }
          return undefined;
        }
        if (typeof input === 'object') {
          const record = input as Record<string, unknown>;
          return extractTitle(record.title) ?? extractTitle(record.name);
        }
        return undefined;
      };

      const title = extractTitle(value);
      expect(typeof title).toBe('string');
      expect(title?.length).toBeGreaterThan(0);
    };

    it('supports ManyMany linking when both tables use user primary fields', async () => {
      const sourceTable = await buildUserPrimaryTable(
        'user-mm-src',
        defaultUserFactory,
        secondaryUserFactory
      );
      const targetTable = await buildUserPrimaryTable(
        'user-mm-target',
        secondaryUserFactory,
        defaultUserFactory
      );

      try {
        const linkField = await createField(sourceTable.id, {
          name: 'Partners',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: targetTable.id,
          },
        });
        const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

        await updateRecordByApi(sourceTable.id, sourceTable.records[0].id, linkField.id, [
          { id: targetTable.records[0].id },
        ]);

        const sourceRecord = await getRecord(sourceTable.id, sourceTable.records[0].id);
        expectLinkValueHasTitle(sourceRecord.fields[linkField.id]);

        const targetRecord = await getRecord(targetTable.id, targetTable.records[0].id);
        expectLinkValueHasTitle(targetRecord.fields[symmetricFieldId]);
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
        await permanentDeleteTable(baseId, targetTable.id);
      }
    });

    it('supports ManyOne linking when both tables use user primary fields', async () => {
      const sourceTable = await buildUserPrimaryTable(
        'user-mn-src',
        defaultUserFactory,
        secondaryUserFactory
      );
      const targetTable = await buildUserPrimaryTable(
        'user-mn-target',
        secondaryUserFactory,
        defaultUserFactory
      );

      try {
        const linkField = await createField(sourceTable.id, {
          name: 'OwnerProject',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyOne,
            foreignTableId: targetTable.id,
          },
        });
        const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

        await updateRecordByApi(sourceTable.id, sourceTable.records[0].id, linkField.id, {
          id: targetTable.records[0].id,
        });

        const sourceRecord = await getRecord(sourceTable.id, sourceTable.records[0].id);
        expectLinkValueHasTitle(sourceRecord.fields[linkField.id]);

        const targetRecord = await getRecord(targetTable.id, targetTable.records[0].id);
        expectLinkValueHasTitle(targetRecord.fields[symmetricFieldId]);
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
        await permanentDeleteTable(baseId, targetTable.id);
      }
    });

    it('supports OneMany linking when both tables use user primary fields', async () => {
      const sourceTable = await buildUserPrimaryTable(
        'user-om-src',
        defaultUserFactory,
        secondaryUserFactory
      );
      const targetTable = await buildUserPrimaryTable(
        'user-om-target',
        secondaryUserFactory,
        defaultUserFactory
      );

      try {
        const linkField = await createField(sourceTable.id, {
          name: 'TeamMembers',
          type: FieldType.Link,
          options: {
            relationship: Relationship.OneMany,
            foreignTableId: targetTable.id,
          },
        });
        const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

        await updateRecordByApi(sourceTable.id, sourceTable.records[0].id, linkField.id, [
          { id: targetTable.records[0].id },
        ]);

        const sourceRecord = await getRecord(sourceTable.id, sourceTable.records[0].id);
        expectLinkValueHasTitle(sourceRecord.fields[linkField.id]);

        const targetRecord = await getRecord(targetTable.id, targetTable.records[0].id);
        expectLinkValueHasTitle(targetRecord.fields[symmetricFieldId]);
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
        await permanentDeleteTable(baseId, targetTable.id);
      }
    });

    it('supports OneOne linking when both tables use user primary fields', async () => {
      const sourceTable = await buildUserPrimaryTable(
        'user-oo-src',
        defaultUserFactory,
        secondaryUserFactory
      );
      const targetTable = await buildUserPrimaryTable(
        'user-oo-target',
        secondaryUserFactory,
        defaultUserFactory
      );

      try {
        const linkField = await createField(sourceTable.id, {
          name: 'ProfileOwner',
          type: FieldType.Link,
          options: {
            relationship: Relationship.OneOne,
            foreignTableId: targetTable.id,
          },
        });
        const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId!;

        await updateRecordByApi(sourceTable.id, sourceTable.records[0].id, linkField.id, {
          id: targetTable.records[0].id,
        });

        const sourceRecord = await getRecord(sourceTable.id, sourceTable.records[0].id);
        expectLinkValueHasTitle(sourceRecord.fields[linkField.id]);

        const targetRecord = await getRecord(targetTable.id, targetTable.records[0].id);
        expectLinkValueHasTitle(targetRecord.fields[symmetricFieldId]);
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
        await permanentDeleteTable(baseId, targetTable.id);
      }
    });
  });
});
