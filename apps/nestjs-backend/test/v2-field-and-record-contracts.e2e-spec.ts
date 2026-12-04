/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type {
  IConditionalRollupFieldOptions,
  IFieldRo,
  IFieldVo,
  IFilter,
  IHttpError,
  ILookupOptionsRo,
  ISelectFieldOptions,
} from '@teable/core';
import {
  Colors,
  FieldKeyType,
  FieldType,
  NumberFormattingType,
  Relationship,
  Role,
} from '@teable/core';
import type { ITableFullVo, IUserMeVo } from '@teable/openapi';
import {
  axios,
  CONVERT_FIELD,
  CREATE_RECORD,
  emailBaseInvitation,
  updateRecords,
  urlBuilder,
  USER_ME,
} from '@teable/openapi';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import {
  convertField,
  createBase,
  createField,
  createRecords,
  createSpace,
  createTable,
  deleteRecords,
  getField,
  getFields,
  getRecords,
  initApp,
  permanentDeleteBase,
  permanentDeleteSpace,
  permanentDeleteTable,
} from './utils/init-app';

describe('V2 field and record HTTP contracts (e2e)', () => {
  let app: INestApplication;
  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('conditional lookup across bases (T7064)', () => {
    let foreignBaseId: string;
    let foreign: ITableFullVo;
    let host: ITableFullVo;
    let crossBaseLookupField: IFieldVo;
    let hardwareRecordId: string;
    let softwareRecordId: string;

    beforeAll(async () => {
      const spaceId = globalThis.testConfig.spaceId;
      const createdBase = await createBase({ spaceId, name: 'Conditional Lookup Cross Base' });
      foreignBaseId = createdBase.id;

      foreign = await createTable(foreignBaseId, {
        name: 'ConditionalLookup_CrossBase_Foreign',
        fields: [
          { name: 'Category', type: FieldType.SingleLineText } as IFieldRo,
          { name: 'Amount', type: FieldType.Number } as IFieldRo,
        ],
        records: [
          { fields: { Category: 'Hardware', Amount: 100 } },
          { fields: { Category: 'Hardware', Amount: 50 } },
          { fields: { Category: 'Software', Amount: 70 } },
        ],
      });
      const foreignCategoryId = foreign.fields.find((f) => f.name === 'Category')!.id;
      const foreignAmountId = foreign.fields.find((f) => f.name === 'Amount')!.id;

      host = await createTable(baseId, {
        name: 'ConditionalLookup_CrossBase_Host',
        fields: [{ name: 'CategoryMatch', type: FieldType.SingleLineText } as IFieldRo],
        records: [
          { fields: { CategoryMatch: 'Hardware' } },
          { fields: { CategoryMatch: 'Software' } },
        ],
      });
      const hostCategoryId = host.fields.find((f) => f.name === 'CategoryMatch')!.id;
      hardwareRecordId = host.records[0].id;
      softwareRecordId = host.records[1].id;

      const categoryFilter: IFilter = {
        conjunction: 'and',
        filterSet: [
          {
            fieldId: foreignCategoryId,
            operator: 'is',
            value: { type: 'field', fieldId: hostCategoryId },
          },
        ],
      };

      crossBaseLookupField = await createField(host.id, {
        name: 'Cross Base Amounts',
        type: FieldType.Number,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          baseId: foreignBaseId,
          foreignTableId: foreign.id,
          lookupFieldId: foreignAmountId,
          filter: categoryFilter,
        } as ILookupOptionsRo,
      } as IFieldRo);
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, host.id);
      await permanentDeleteTable(foreignBaseId, foreign.id);
      await permanentDeleteBase(foreignBaseId);
    });

    it('aggregates values when referencing a foreign base', async () => {
      const records = await getRecords(host.id, { fieldKeyType: FieldKeyType.Id });
      const hardwareRecord = records.records.find((record) => record.id === hardwareRecordId)!;
      const softwareRecord = records.records.find((record) => record.id === softwareRecordId)!;

      expect(hardwareRecord.fields[crossBaseLookupField.id]).toEqual([100, 50]);
      expect(softwareRecord.fields[crossBaseLookupField.id]).toEqual([70]);
    });

    it('returns the foreign base id so field settings can reopen the table (T7064)', async () => {
      const fields = await getFields(host.id);
      const field = fields.find((candidate) => candidate.id === crossBaseLookupField.id);
      expect(field?.lookupOptions).toMatchObject({ baseId: foreignBaseId });
    });
  });

  describe('conditional rollup across bases (T7064)', () => {
    let foreignBaseId: string;
    let foreign: ITableFullVo;
    let host: ITableFullVo;
    let crossBaseRollup: IFieldVo;
    let hardwareRecordId: string;
    let softwareRecordId: string;

    beforeAll(async () => {
      const spaceId = globalThis.testConfig.spaceId;
      const createdBase = await createBase({ spaceId, name: 'Conditional Rollup Cross Base' });
      foreignBaseId = createdBase.id;

      foreign = await createTable(foreignBaseId, {
        name: 'CrossBase_Foreign',
        fields: [
          { name: 'Category', type: FieldType.SingleLineText, options: {} } as IFieldRo,
          {
            name: 'Amount',
            type: FieldType.Number,
            options: {
              formatting: {
                type: NumberFormattingType.Decimal,
                precision: 2,
              },
            },
          } as IFieldRo,
        ],
        records: [
          { fields: { Category: 'Hardware', Amount: 100 } },
          { fields: { Category: 'Hardware', Amount: 50 } },
          { fields: { Category: 'Software', Amount: 70 } },
        ],
      });
      const foreignCategoryId = foreign.fields.find((f) => f.name === 'Category')!.id;
      const foreignAmountId = foreign.fields.find((f) => f.name === 'Amount')!.id;

      host = await createTable(baseId, {
        name: 'CrossBase_Host',
        fields: [{ name: 'CategoryMatch', type: FieldType.SingleLineText } as IFieldRo],
        records: [
          { fields: { CategoryMatch: 'Hardware' } },
          { fields: { CategoryMatch: 'Software' } },
        ],
      });
      const hostCategoryId = host.fields.find((f) => f.name === 'CategoryMatch')!.id;
      hardwareRecordId = host.records[0].id;
      softwareRecordId = host.records[1].id;

      const categoryFilter: IFilter = {
        conjunction: 'and',
        filterSet: [
          {
            fieldId: foreignCategoryId,
            operator: 'is',
            value: { type: 'field', fieldId: hostCategoryId },
          },
        ],
      };

      crossBaseRollup = await createField(host.id, {
        name: 'Cross Base Amount Total',
        type: FieldType.ConditionalRollup,
        options: {
          baseId: foreignBaseId,
          foreignTableId: foreign.id,
          lookupFieldId: foreignAmountId,
          expression: 'sum({values})',
          filter: categoryFilter,
        },
      } as IFieldRo);
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, host.id);
      await permanentDeleteTable(foreignBaseId, foreign.id);
      await permanentDeleteBase(foreignBaseId);
    });

    it('aggregates values when referencing a foreign base', async () => {
      const records = await getRecords(host.id, { fieldKeyType: FieldKeyType.Id });
      const hardwareRecord = records.records.find((record) => record.id === hardwareRecordId)!;
      const softwareRecord = records.records.find((record) => record.id === softwareRecordId)!;

      expect(hardwareRecord.fields[crossBaseRollup.id]).toEqual(150);
      expect(softwareRecord.fields[crossBaseRollup.id]).toEqual(70);
    });

    it('returns the foreign base id so field settings can reopen the table (T7064)', async () => {
      const fields = await getFields(host.id);
      const field = fields.find((candidate) => candidate.id === crossBaseRollup.id);
      expect(field?.options).toMatchObject({ baseId: foreignBaseId });
    });
  });

  describe('conditional rollup circular dependency HTTP localization (T7735)', () => {
    it('localizes a v2 conditional rollup filter cycle without changing the field', async () => {
      let foreign: ITableFullVo | undefined;
      let host: ITableFullVo | undefined;

      try {
        foreign = await createTable(baseId, {
          name: 'FilterCycle_Source',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Amount', type: FieldType.Number },
          ],
          records: [{ fields: { Name: 'Sample', Amount: 10 } }],
        });
        host = await createTable(baseId, {
          name: 'FilterCycle_Host',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Threshold', type: FieldType.Number },
          ],
          records: [{ fields: { Name: 'Sample', Threshold: 0 } }],
        });
        const amountId = foreign.fields.find((field) => field.name === 'Amount')!.id;
        const thresholdId = host.fields.find((field) => field.name === 'Threshold')!.id;
        const options: IConditionalRollupFieldOptions = {
          foreignTableId: foreign.id,
          lookupFieldId: amountId,
          expression: 'sum({values})',
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: amountId,
                operator: 'isGreaterEqual',
                value: { type: 'field', fieldId: thresholdId },
              },
            ],
          },
        };
        const rollup = await createField(host.id, {
          name: 'Total',
          type: FieldType.ConditionalRollup,
          options,
        });
        const formula = await createField(host.id, {
          name: 'Derived',
          type: FieldType.Formula,
          options: { expression: `{${rollup.id}} + 1` },
        });
        const before = await getField(host.id, rollup.id);

        const response = await axios.put<IHttpError>(
          urlBuilder(CONVERT_FIELD, { tableId: host.id, fieldId: rollup.id }),
          {
            type: FieldType.ConditionalRollup,
            options: {
              ...options,
              filter: {
                conjunction: 'and',
                filterSet: [
                  {
                    fieldId: amountId,
                    operator: 'isGreaterEqual',
                    value: { type: 'field', fieldId: formula.id },
                  },
                ],
              },
            },
          },
          { validateStatus: () => true }
        );

        expect(response.status).toBe(400);
        expect(response.headers['x-teable-v2']).toBe('true');
        expect(response.data).toMatchObject({
          code: 'validation_error',
          data: {
            localization: { i18nKey: 'httpErrors.field.cycleDetectedCreateFieldGeneric' },
          },
        });
        expect(await getField(host.id, rollup.id)).toEqual(before);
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

  describe('select lookup choices preserved on lookupOptions update (T6208)', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;

    beforeEach(async () => {
      table1 = await createTable(baseId, {
        name: `t6208_source_${Date.now()}`,
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      });
      table2 = await createTable(baseId, {
        name: `t6208_target_${Date.now()}`,
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table2.id);
      await permanentDeleteTable(baseId, table1.id);
    });

    // T6208: updating lookupOptions (e.g. filter) must not wipe select choices
    it('preserves select lookup choices when only lookupOptions filter is updated', async () => {
      const selectField = await createField(table1.id, {
        name: 'LanguageSource',
        type: FieldType.SingleSelect,
        options: {
          choices: [
            { name: 'Arabic', color: Colors.OrangeDark1 },
            { name: 'English', color: Colors.BlueLight1 },
          ],
        },
      });

      const linkField = await createField(table2.id, {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table1.id,
        },
      });

      const lookupField = await createField(table2.id, {
        name: 'LanguageLookup',
        type: FieldType.SingleSelect,
        isLookup: true,
        lookupOptions: {
          foreignTableId: table1.id,
          lookupFieldId: selectField.id,
          linkFieldId: linkField.id,
        },
      });

      expect((lookupField.options as ISelectFieldOptions).choices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Arabic' }),
          expect.objectContaining({ name: 'English' }),
        ])
      );

      // Client often re-saves with only lookupOptions / type, omitting options (or null).
      const updated = await convertField(table2.id, lookupField.id, {
        type: FieldType.SingleSelect,
        isLookup: true,
        options: null,
        lookupOptions: {
          foreignTableId: table1.id,
          lookupFieldId: selectField.id,
          linkFieldId: linkField.id,
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: selectField.id, operator: 'is', value: 'Arabic' }],
          },
        },
      });

      expect((updated.options as ISelectFieldOptions).choices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Arabic' }),
          expect.objectContaining({ name: 'English' }),
        ])
      );
      expect((updated.lookupOptions as ILookupOptionsRo).filter).toBeDefined();

      // Clear filter again still without sending choices — must re-mirror from source.
      const updatedAgain = await convertField(table2.id, lookupField.id, {
        type: FieldType.SingleSelect,
        isLookup: true,
        lookupOptions: {
          foreignTableId: table1.id,
          lookupFieldId: selectField.id,
          linkFieldId: linkField.id,
        },
      });

      expect((updatedAgain.options as ISelectFieldOptions).choices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Arabic' }),
          expect.objectContaining({ name: 'English' }),
        ])
      );

      const persisted = await getField(table2.id, lookupField.id);
      expect((persisted.options as ISelectFieldOptions).choices?.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('not-null validation and defaultValue application', () => {
    describe('reject missing values for not-null fields', () => {
      let table: ITableFullVo;
      const fieldIds: Record<string, string> = {};

      beforeEach(async () => {
        table = await createTable(baseId, { name: `not-null-${Date.now()}` });
        const existing = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
        if (existing.records.length) {
          await deleteRecords(
            table.id,
            existing.records.map((r) => r.id)
          );
        }
        const text = await createField(table.id, {
          name: 'Text',
          type: FieldType.SingleLineText,
        });
        const num = await createField(table.id, {
          name: 'Number',
          type: FieldType.Number,
        });
        const date = await createField(table.id, {
          name: 'Date',
          type: FieldType.Date,
        });
        const rating = await createField(table.id, {
          name: 'Rating',
          type: FieldType.Rating,
        });
        const select = await createField(table.id, {
          name: 'Select',
          type: FieldType.SingleSelect,
          options: {
            choices: [{ id: 'optA', name: 'A' }],
          },
        });

        const updatedText = await convertField(table.id, text.id, { ...text, notNull: true });
        const updatedNum = await convertField(table.id, num.id, { ...num, notNull: true });
        const updatedDate = await convertField(table.id, date.id, { ...date, notNull: true });
        const updatedRating = await convertField(table.id, rating.id, { ...rating, notNull: true });
        const updatedSelect = await convertField(table.id, select.id, {
          ...select,
          notNull: true,
          options: {
            ...select.options,
            choices: [{ id: 'optA', name: 'A' }],
          } as ISelectFieldOptions,
        });

        fieldIds.text = updatedText.id;
        fieldIds.num = updatedNum.id;
        fieldIds.date = updatedDate.id;
        fieldIds.rating = updatedRating.id;
        fieldIds.select = updatedSelect.id;
      });

      afterEach(async () => {
        await permanentDeleteTable(baseId, table.id);
      });

      it('should return validation error when required fields are missing', async () => {
        await createRecords(
          table.id,
          {
            fieldKeyType: FieldKeyType.Id,
            records: [{ fields: {} }],
          },
          400
        );
      });

      it('should succeed when all required fields are provided', async () => {
        const { records } = await createRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [fieldIds.text]: 'hello',
                [fieldIds.num]: 123,
                [fieldIds.date]: new Date().toISOString(),
                [fieldIds.rating]: 3,
                [fieldIds.select]: 'A',
              },
            },
          ],
        });

        expect(records).toHaveLength(1);
        expect(records[0].fields[fieldIds.text]).toBe('hello');
      });
    });

    describe('apply defaults before not-null validation', () => {
      let table: ITableFullVo;
      let nameFieldId: string;
      let statusFieldId: string;

      beforeEach(async () => {
        table = await createTable(baseId, {
          name: `not-null-default-${Date.now()}`,
          fields: [{ name: 'Topic', type: FieldType.SingleLineText }],
          records: [],
        });

        nameFieldId = table.fields.find((field) => field.name === 'Topic')!.id;

        const status = await createField(table.id, {
          name: 'Status',
          type: FieldType.SingleSelect,
          options: {
            choices: [{ id: 'optIdea', name: 'Idea' }],
            defaultValue: 'Idea',
          } as ISelectFieldOptions,
        });

        const requiredStatus = await convertField(table.id, status.id, {
          ...status,
          notNull: true,
          options: status.options as ISelectFieldOptions,
        });
        statusFieldId = requiredStatus.id;
      });

      afterEach(async () => {
        await permanentDeleteTable(baseId, table.id);
      });

      it('should use a required single select default when the field is omitted', async () => {
        const created = await createRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [nameFieldId]: 'created-with-default',
              },
            },
          ],
        });

        expect(created.records).toHaveLength(1);
        expect(created.records[0].fields[statusFieldId]).toBe('Idea');

        const persisted = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
        expect(persisted.records[0].fields[statusFieldId]).toBe('Idea');
      });

      it('rejects explicit null for a required single select default field', async () => {
        await createRecords(
          table.id,
          {
            fieldKeyType: FieldKeyType.Id,
            records: [
              {
                fields: {
                  [nameFieldId]: 'created-with-null',
                  [statusFieldId]: null,
                },
              },
            ],
          },
          400
        );
      });
    });
  });

  describe('user identity objects over record HTTP (T8238)', () => {
    const cases = [false, true].flatMap((isMultiple) =>
      [false, true].map((typecast) => ({ isMultiple, typecast }))
    );
    let isolatedSpaceId: string;
    let contractBaseId: string;
    let outsider: IUserMeVo;
    let secondCollaborator: IUserMeVo;

    beforeAll(async () => {
      const space = await createSpace({ name: `t8238-space-${Date.now()}` });
      isolatedSpaceId = space.id;
      const contractBase = await createBase({
        name: 'user identity HTTP routing',
        spaceId: isolatedSpaceId,
      });
      contractBaseId = contractBase.id;

      const outsiderClient = await createNewUserAxios({
        email: `t8238-outsider-${Date.now()}@test.com`,
        password: '12345678',
      });
      outsider = (await outsiderClient.get<IUserMeVo>(USER_ME)).data;

      const collaboratorClient = await createNewUserAxios({
        email: `t8238-collaborator-${Date.now()}@test.com`,
        password: '12345678',
      });
      secondCollaborator = (await collaboratorClient.get<IUserMeVo>(USER_ME)).data;
      await emailBaseInvitation({
        baseId: contractBaseId,
        emailBaseInvitationRo: { emails: [secondCollaborator.email], role: Role.Editor },
      });
    });

    afterAll(async () => {
      await permanentDeleteBase(contractBaseId);
      await permanentDeleteSpace(isolatedSpaceId);
    });

    it('validates every single-user array collaborator independent of other rows', async () => {
      const table = await createTable(contractBaseId, {
        name: 'single-user-array-v2',
        fields: [
          { name: 'title', type: FieldType.SingleLineText },
          {
            name: 'user',
            type: FieldType.User,
            options: { isMultiple: false, shouldNotify: false },
          },
        ],
        records: [],
      });

      try {
        const userFieldId = table.fields[1].id;
        const response = await axios.post(
          urlBuilder(CREATE_RECORD, { tableId: table.id }),
          {
            fieldKeyType: FieldKeyType.Id,
            typecast: true,
            records: [
              {
                fields: {
                  [userFieldId]: [
                    { id: globalThis.testConfig.userId },
                    { id: secondCollaborator.id },
                  ],
                },
              },
            ],
          },
          { validateStatus: () => true }
        );
        expect(response.headers['x-teable-v2']).toBe('true');
        expect(response.status, JSON.stringify(response.data)).toBe(201);

        const { records } = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
        expect(records[0].fields[userFieldId]).toMatchObject({
          id: globalThis.testConfig.userId,
        });

        const rejected = await axios.post(
          urlBuilder(CREATE_RECORD, { tableId: table.id }),
          {
            fieldKeyType: FieldKeyType.Id,
            typecast: true,
            records: [
              {
                fields: {
                  [userFieldId]: [{ id: globalThis.testConfig.userId }, { id: outsider.id }],
                },
              },
              { fields: { [userFieldId]: { id: outsider.id, email: outsider.email } } },
            ],
          },
          { validateStatus: () => true }
        );
        expect(rejected.headers['x-teable-v2']).toBe('true');
        expect(rejected.status).toBe(400);
        expect((await getRecords(table.id)).records).toHaveLength(1);
      } finally {
        await permanentDeleteTable(contractBaseId, table.id);
      }
    });

    it.each(cases)(
      'accepts complete outsider identity and rejects ambiguous identities (multiple=$isMultiple, typecast=$typecast)',
      async ({ isMultiple, typecast }) => {
        const table = await createTable(contractBaseId, {
          name: `user-identity-${isMultiple}-${typecast}`,
          fields: [
            { name: 'title', type: FieldType.SingleLineText },
            {
              name: 'user',
              type: FieldType.User,
              options: { isMultiple, shouldNotify: false },
            },
          ],
          records: [],
        });
        const userFieldId = table.fields[1].id;
        const asCellValue = (value: unknown) => (isMultiple ? [value] : value);
        const postRecord = async (value: unknown) => {
          const response = await axios.post(
            urlBuilder(CREATE_RECORD, { tableId: table.id }),
            {
              fieldKeyType: FieldKeyType.Id,
              typecast,
              records: [{ fields: { [userFieldId]: asCellValue(value) } }],
            },
            { validateStatus: () => true }
          );
          expect(response.headers['x-teable-v2']).toBe('true');
          return response;
        };

        try {
          const accepted = await postRecord({ id: outsider.id, email: outsider.email });
          expect(accepted.status, JSON.stringify(accepted.data)).toBe(201);

          const mismatched = await postRecord({
            id: globalThis.testConfig.userId,
            email: outsider.email,
          });
          expect(mismatched.status, JSON.stringify(mismatched.data)).toBe(400);
          expect(mismatched.data).toMatchObject({
            data: { localization: { i18nKey: 'httpErrors.user.notFound' } },
          });

          const idOnly = await postRecord({ id: outsider.id });
          expect(idOnly.status, JSON.stringify(idOnly.data)).toBe(400);
          expect(idOnly.data).toMatchObject({
            data: { localization: { i18nKey: 'httpErrors.user.notFound' } },
          });

          const wrongCase = await postRecord({
            id: outsider.id,
            email: outsider.email.toUpperCase(),
          });
          expect(wrongCase.status).toBe(400);

          if (isMultiple) {
            const mixed = await axios.post(
              urlBuilder(CREATE_RECORD, { tableId: table.id }),
              {
                fieldKeyType: FieldKeyType.Id,
                typecast,
                records: [
                  {
                    fields: {
                      [userFieldId]: [
                        { id: outsider.id, email: outsider.email },
                        { id: outsider.id, email: 'incorrect@example.invalid' },
                      ],
                    },
                  },
                ],
              },
              { validateStatus: () => true }
            );
            expect(mixed.headers['x-teable-v2']).toBe('true');
            expect(mixed.status).toBe(400);
          }

          const { records } = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
          expect(records).toHaveLength(1);
          const stored = records[0].fields[userFieldId];
          const storedOutsider = isMultiple ? (stored as unknown[])[0] : stored;
          expect(storedOutsider).toMatchObject({ id: outsider.id, email: outsider.email });
        } finally {
          await permanentDeleteTable(contractBaseId, table.id);
        }
      }
    );
  });

  describe('filter record with special characters (#3794)', () => {
    const QUOTED_TITLE = `O'Reilly "quoted" (v1.0)`;
    let foreignTable: ITableFullVo;
    let hostTable: ITableFullVo;
    let linkFieldId: string;
    let lookupFieldId: string;

    beforeAll(async () => {
      foreignTable = await createTable(baseId, {
        name: 'special_chars_foreign',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [
          { fields: { Name: 'notepad++' } },
          { fields: { Name: 'notepad++@' } },
          { fields: { Name: QUOTED_TITLE } },
          { fields: { Name: 'plain' } },
        ],
      });
      const foreignNameId = foreignTable.fields[0].id;
      const [rPlus, rPlusAt, rQuoted] = foreignTable.records;

      hostTable = await createTable(baseId, {
        name: 'special_chars_host',
        fields: [{ name: 'Label', type: FieldType.SingleLineText }],
        records: [
          { fields: { Label: 'row-plus' } },
          { fields: { Label: 'row-plus-at' } },
          { fields: { Label: 'row-quoted-1' } },
          { fields: { Label: 'row-quoted-2' } },
          { fields: { Label: 'row-empty' } },
        ],
      });

      const linkField = await createField(hostTable.id, {
        name: 'Ref',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: foreignTable.id,
        },
      });
      linkFieldId = linkField.id;

      const lookupField = await createField(hostTable.id, {
        name: 'RefNameLookup',
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions: {
          foreignTableId: foreignTable.id,
          lookupFieldId: foreignNameId,
          linkFieldId: linkField.id,
        },
      });
      lookupFieldId = lookupField.id;

      await updateRecords(hostTable.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [
          { id: hostTable.records[0].id, fields: { [linkFieldId]: { id: rPlus.id } } },
          { id: hostTable.records[1].id, fields: { [linkFieldId]: { id: rPlusAt.id } } },
          { id: hostTable.records[2].id, fields: { [linkFieldId]: { id: rQuoted.id } } },
          { id: hostTable.records[3].id, fields: { [linkFieldId]: { id: rQuoted.id } } },
        ],
      });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, hostTable.id);
      await permanentDeleteTable(baseId, foreignTable.id);
    });

    it('should filter link values containing special characters literally', async () => {
      const { records } = await getRecords(hostTable.id, {
        viewId: hostTable.views[0].id,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: linkFieldId, value: 'notepad++', operator: 'contains' }],
        },
      });
      expect(records).toHaveLength(2);
    });

    it('should treat quotes in link and lookup contains filters as data', async () => {
      const viewId = hostTable.views[0].id;
      const { records: linked } = await getRecords(hostTable.id, {
        viewId,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: linkFieldId, value: QUOTED_TITLE, operator: 'contains' }],
        },
      });
      expect(linked).toHaveLength(2);

      const { records: notLinked } = await getRecords(hostTable.id, {
        viewId,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: linkFieldId, value: `O'Reilly`, operator: 'doesNotContain' }],
        },
      });
      expect(notLinked).toHaveLength(3);

      const { records: lookedUp } = await getRecords(hostTable.id, {
        viewId,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: lookupFieldId, value: `O'Reilly "q`, operator: 'contains' }],
        },
      });
      expect(lookedUp).toHaveLength(2);
    });

    it('should not let a link contains filter break out of the query', async () => {
      const { records } = await getRecords(hostTable.id, {
        viewId: hostTable.views[0].id,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: linkFieldId, value: `zzz") ' OR 1=1 --`, operator: 'contains' }],
        },
      });
      expect(records).toHaveLength(0);
    });
  });
});
