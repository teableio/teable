import type { INestApplication } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type {
  CellFormat,
  IDatetimeFormatting,
  IFieldRo,
  IFieldVo,
  ILinkFieldOptions,
  ILinkFieldOptionsRo,
  ILookupOptionsRo,
} from '@teable/core';
import {
  Colors,
  DateFormattingPreset,
  FieldKeyType,
  FieldAIActionType,
  FieldType,
  generateFieldId,
  NumberFormattingType,
  Relationship,
  SingleLineTextFieldCore,
  SingleNumberDisplayType,
  TimeFormatting,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo } from '@teable/openapi';
import { axios } from '@teable/openapi';
import type { Knex } from 'knex';
import type { FieldCreateEvent } from '../src/event-emitter/events';
import { Events } from '../src/event-emitter/events';
import { DatabaseRouter } from '../src/global/database-router.service';
import {
  createField,
  createTable,
  convertField,
  deleteField,
  permanentDeleteTable,
  getField,
  getFields,
  getRecord,
  initApp,
  updateField,
  updateRecordByApi,
  createRecords,
  getRecords,
} from './utils/init-app';

const withForceV2All = async <T>(callback: () => Promise<T>) => {
  const previousForceV2All = process.env.FORCE_V2_ALL;
  process.env.FORCE_V2_ALL = 'true';
  try {
    return await callback();
  } finally {
    if (previousForceV2All == null) {
      delete process.env.FORCE_V2_ALL;
    } else {
      process.env.FORCE_V2_ALL = previousForceV2All;
    }
  }
};

describe('OpenAPI FieldController (e2e)', () => {
  let app: INestApplication;
  let databaseRouter: DatabaseRouter;
  const baseId = globalThis.testConfig.baseId;
  let event: EventEmitter2;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    databaseRouter = app.get(DatabaseRouter);
    event = app.get(EventEmitter2);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('CRUD', () => {
    let table1: ITableFullVo;

    beforeAll(async () => {
      table1 = await createTable(baseId, { name: 'table1' });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table1.id);
    });

    it('/api/table/{tableId}/field (GET)', async () => {
      const fields: IFieldVo[] = await getFields(table1.id);

      expect(fields).toHaveLength(3);
    });

    it('/api/table/{tableId}/field (GET) with projection', async () => {
      const firstFieldId = table1.fields[0].id;
      const firstViewId = table1.views[0].id;

      const fields: IFieldVo[] = await getFields(table1.id, undefined, undefined, [firstFieldId]);
      const viewFields: IFieldVo[] = await getFields(table1.id, firstViewId, undefined, [
        firstFieldId,
      ]);

      expect(fields).toHaveLength(1);
      expect(fields[0].id).toEqual(firstFieldId);

      expect(viewFields).toHaveLength(1);
      expect(viewFields[0].id).toEqual(firstFieldId);
    });

    it('/api/table/{tableId}/field (POST)', async () => {
      event.once(Events.TABLE_FIELD_CREATE, async (payload: FieldCreateEvent) => {
        expect(payload).toBeDefined();
        expect(payload?.payload).toBeDefined();
        expect(payload?.payload?.tableId).toBeDefined();
        expect(payload?.payload?.field).toBeDefined();
      });

      const fieldRo: IFieldRo = {
        name: 'New field',
        description: 'the new field',
        type: FieldType.SingleLineText,
        options: SingleLineTextFieldCore.defaultOptions(),
      };

      await createField(table1.id, fieldRo);

      const fields: IFieldVo[] = await getFields(table1.id);
      expect(fields).toHaveLength(4);
    });

    it('appends a v2-created field after legacy fields missing view metadata', async () => {
      await withForceV2All(async () => {
        const table = await createTable(baseId, {
          name: 'sparse-view-field-order',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            { name: 'Legacy A', type: FieldType.SingleLineText },
            { name: 'Legacy B', type: FieldType.SingleLineText },
          ],
        });
        try {
          const viewId = table.views[0].id;
          const prisma = app.get(PrismaService);
          await prisma.view.update({
            where: { id: viewId },
            data: {
              columnMeta: JSON.stringify({
                [table.fields[0].id]: { order: 0 },
              }),
            },
          });

          const createdField = await createField(table.id, {
            name: 'Added Number',
            type: FieldType.Number,
            viewId,
            options: {
              formatting: { type: NumberFormattingType.Decimal, precision: 2 },
              showAs: {
                type: SingleNumberDisplayType.Ring,
                color: Colors.TealBright,
                showValue: true,
                maxValue: 100,
              },
            },
          });
          const fields = await getFields(table.id, viewId);
          const view = await prisma.view.findUniqueOrThrow({ where: { id: viewId } });
          const columnMeta = JSON.parse(view.columnMeta ?? '{}') as Record<
            string,
            { order?: number }
          >;

          expect(fields.map((field) => field.name)).toEqual([
            'Title',
            'Legacy A',
            'Legacy B',
            'Added Number',
          ]);
          expect(columnMeta[table.fields[1].id]?.order).toBe(1);
          expect(columnMeta[table.fields[2].id]?.order).toBe(2);
          expect(columnMeta[createdField.id]?.order).toBe(3);
        } finally {
          await permanentDeleteTable(baseId, table.id);
        }
      });
    });

    it('creates Date field with custom formatting and timezone without cast errors', async () => {
      // Create a few records to ensure computed orchestrator runs updateFromSelect
      await createRecords(table1.id, { records: [{ fields: {} }, { fields: {} }, { fields: {} }] });

      const fieldRo: IFieldRo = {
        name: '日期',
        type: FieldType.Date,
        options: {
          formatting: {
            date: 'YYYY-MM-DD',
            time: 'None',
            timeZone: 'Asia/Shanghai',
          } as IDatetimeFormatting,
        },
      };

      const field = await createField(table1.id, fieldRo, 201);
      expect(field).toBeDefined();
      expect(field.type).toBe(FieldType.Date);
    });

    it('preserves symmetric link field when PATCH only renames a v2 link field', async () => {
      await withForceV2All(async () => {
        const linkedTable = await createTable(baseId, { name: 'patch-rename-linked' });
        try {
          const linkField = await createField(table1.id, {
            name: 'Linked table',
            type: FieldType.Link,
            options: {
              foreignTableId: linkedTable.id,
              relationship: Relationship.ManyMany,
              isOneWay: false,
            } as ILinkFieldOptionsRo,
          });
          const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId;
          expect(symmetricFieldId).toBeDefined();
          const symmetricFieldBeforeUpdate = await getField(linkedTable.id, symmetricFieldId!);
          expect(symmetricFieldBeforeUpdate.id).toBe(symmetricFieldId);

          await updateField(table1.id, linkField.id, {
            name: 'Renamed linked table',
          });
          const updatedField = await getField(table1.id, linkField.id);

          expect(updatedField.name).toBe('Renamed linked table');
          const symmetricField = await getField(linkedTable.id, symmetricFieldId!);
          expect(symmetricField.id).toBe(symmetricFieldId);
          expect(symmetricField.type).toBe(FieldType.Link);
          expect((updatedField.options as ILinkFieldOptions).symmetricFieldId).toBe(
            symmetricFieldId
          );
        } finally {
          await permanentDeleteTable(baseId, linkedTable.id);
        }
      });
    });
    it('updates a formula expression through PATCH in the v2 route', async () => {
      await withForceV2All(async () => {
        const table = await createTable(baseId, { name: 'patch-formula-expression' });
        try {
          const numberField = await createField(table.id, {
            name: 'Amount',
            type: FieldType.Number,
          });
          const formulaField = await createField(table.id, {
            name: 'Double',
            type: FieldType.Formula,
            options: {
              expression: `{${numberField.id}} * 2`,
              formatting: { type: NumberFormattingType.Decimal, precision: 0 },
              showAs: {
                type: SingleNumberDisplayType.Ring,
                color: Colors.Blue,
                showValue: true,
                maxValue: 100,
              },
              timeZone: 'Asia/Shanghai',
            },
          });

          const expression = `"x"&{${numberField.id}}`;
          await updateField(table.id, formulaField.id, {
            options: { expression },
          });
          const updatedField = await getField(table.id, formulaField.id);

          expect(updatedField.options).toMatchObject({ expression, timeZone: 'Asia/Shanghai' });
          expect(updatedField.cellValueType).toBe('string');
          expect(updatedField.options).not.toHaveProperty('formatting');
          expect(updatedField.options).not.toHaveProperty('showAs');
        } finally {
          await permanentDeleteTable(baseId, table.id);
        }
      });
    });

    it("should not take over another table's field by naming its id", async () => {
      await withForceV2All(async () => {
        const victim = await createTable(baseId, { name: 'field-id-victim' });
        const own = await createTable(baseId, { name: 'field-id-own' });
        try {
          const before = await getFields(victim.id);
          const { id } = before[1];

          const attempt = createField(own.id, { id, name: 'Taken', type: FieldType.Number });
          await expect(attempt).rejects.toMatchObject({ status: 400 });

          expect(await getFields(victim.id)).toEqual(before);
          expect((await getFields(own.id)).map((field) => field.id)).not.toContain(id);
        } finally {
          await permanentDeleteTable(baseId, victim.id);
          await permanentDeleteTable(baseId, own.id);
        }
      });
    });

    it('rejects occupied symmetric field IDs through both create APIs (T16485)', async () => {
      await withForceV2All(async () => {
        const host = await createTable(baseId, { name: 'link-host' });
        const target = await createTable(baseId, { name: 'link-target' });
        try {
          const text = await createField(target.id, {
            name: 'Notes',
            type: FieldType.SingleLineText,
          });
          const recordId = target.records[0].id;
          await updateRecordByApi(target.id, recordId, text.id, 'keep me');
          const options = {
            relationship: Relationship.ManyMany,
            foreignTableId: target.id,
            lookupFieldId: target.fields[0].id,
            isOneWay: false,
          };
          const reverseId = generateFieldId();
          const link = await createField(host.id, {
            name: 'Original',
            type: FieldType.Link,
            options: { ...options, symmetricFieldId: reverseId },
          });
          expect((await getField(target.id, reverseId)).options).toMatchObject({
            foreignTableId: host.id,
            symmetricFieldId: link.id,
          });
          const beforeHost = await getFields(host.id);
          const beforeTarget = await getFields(target.id);
          const conflict = { status: 400, data: { domainCode: 'table.id_conflict' } };
          for (const symmetricFieldId of [text.id, reverseId]) {
            const field = {
              name: 'Conflicting link',
              type: FieldType.Link,
              options: { ...options, symmetricFieldId },
            };
            await expect(createField(host.id, field)).rejects.toMatchObject(conflict);
            await expect(
              axios.post('/v2/tables/createField', { baseId, tableId: host.id, field })
            ).rejects.toMatchObject({ status: 400, code: 'table.id_conflict' });
          }
          expect(await getFields(host.id)).toEqual(beforeHost);
          expect(await getFields(target.id)).toEqual(beforeTarget);

          await convertField(host.id, link.id, {
            type: FieldType.Link,
            options: { ...options, isOneWay: true },
          });
          expect((await getFields(target.id)).map(({ id }) => id)).not.toContain(reverseId);
          expect((await getRecord(target.id, recordId)).fields[text.id]).toBe('keep me');
        } finally {
          await permanentDeleteTable(baseId, host.id);
          await permanentDeleteTable(baseId, target.id);
        }
      });
    });

    it('protects the foreign key of a different link during conversion and deletion', async () => {
      await withForceV2All(async () => {
        const host = await createTable(baseId, { name: 'link-source' });
        const target = await createTable(baseId, { name: 'link-destination' });
        const prisma = app.get(PrismaService);
        try {
          const options = { relationship: Relationship.OneMany, foreignTableId: target.id };
          const original = await createField(host.id, {
            type: FieldType.Link,
            name: 'Original',
            options,
          });
          const reverseId = (original.options as ILinkFieldOptions).symmetricFieldId!;
          const recordId = target.records[0].id;
          const first = { id: host.records[0].id };
          await updateRecordByApi(target.id, recordId, reverseId, first);
          const link = await createField(host.id, {
            type: FieldType.Link,
            name: 'Second',
            options: { ...options, relationship: Relationship.ManyMany },
          });
          const conflict = { status: 400, data: { domainCode: 'table.id_conflict' } };
          for (const relationship of [Relationship.ManyMany, Relationship.OneMany]) {
            await expect(
              convertField(host.id, link.id, {
                type: FieldType.Link,
                options: { ...options, relationship, symmetricFieldId: reverseId },
              })
            ).rejects.toMatchObject(conflict);
          }

          // A legacy oneMany link that claimed the original's reverse ID also shares its FK.
          const where = { id: link.id };
          const saved = await prisma.field.findUniqueOrThrow({ where, select: { options: true } });
          const owner = await prisma.field.findUniqueOrThrow({
            where: { id: original.id },
            select: { options: true },
          });
          const ownerOptions = JSON.parse(owner.options!) as ILinkFieldOptions;
          const deleted = await createField(target.id, {
            name: 'Deleted notes',
            type: FieldType.SingleLineText,
          });
          await deleteField(target.id, deleted.id);
          try {
            // The stored FK can outlive both an ID-only edit and deletion of the new target.
            for (const symmetricFieldId of [reverseId, target.fields[0].id, deleted.id]) {
              await prisma.field.update({
                where,
                data: { options: JSON.stringify({ ...ownerOptions, symmetricFieldId }) },
              });
              for (const relationship of [Relationship.ManyMany, Relationship.ManyOne]) {
                await expect(
                  convertField(host.id, link.id, {
                    type: FieldType.Link,
                    options: { ...options, relationship, isOneWay: false },
                  })
                ).rejects.toMatchObject(conflict);
              }
              await expect(
                convertField(host.id, link.id, { type: FieldType.SingleLineText })
              ).rejects.toMatchObject(conflict);
              await expect(
                convertField(host.id, link.id, {
                  type: FieldType.Link,
                  options: { ...options, isOneWay: true },
                })
              ).rejects.toMatchObject(conflict);
              await expect(deleteField(host.id, link.id)).rejects.toMatchObject(conflict);
            }
          } finally {
            await prisma.field.update({ where, data: saved });
          }
          expect((await getRecord(target.id, recordId)).fields[reverseId]).toMatchObject(first);
          const second = { id: host.records[1].id };
          await updateRecordByApi(target.id, recordId, reverseId, second);
          expect((await getRecord(target.id, recordId)).fields[reverseId]).toMatchObject(second);
        } finally {
          await permanentDeleteTable(baseId, host.id);
          await permanentDeleteTable(baseId, target.id);
        }
      });
    });

    it('should not take the removed symmetric field of a link into another table', async () => {
      await withForceV2All(async () => {
        const host = await createTable(baseId, { name: 'symmetric-host' });
        const victim = await createTable(baseId, { name: 'symmetric-victim' });
        const own = await createTable(baseId, { name: 'symmetric-own' });
        try {
          const link = await createField(host.id, {
            name: 'Victim',
            type: FieldType.Link,
            options: { relationship: Relationship.ManyMany, foreignTableId: victim.id },
          });
          const symmetricId = (link.options as ILinkFieldOptions).symmetricFieldId!;
          // pointing the link one way removes its symmetric field into the victim's trash
          await convertField(host.id, link.id, {
            type: FieldType.Link,
            options: {
              relationship: Relationship.ManyMany,
              foreignTableId: victim.id,
              isOneWay: true,
            },
          });
          const prisma = app.get(PrismaService);
          const symmetricRow = () =>
            prisma.field.findUniqueOrThrow({
              where: { id: symmetricId },
              select: { tableId: true, deletedTime: true },
            });
          const trashed = await symmetricRow();
          expect(trashed).toMatchObject({ tableId: victim.id, deletedTime: expect.any(Date) });

          // the options of the very link it was the other side of, from a caller adding a field
          const field = {
            id: symmetricId,
            name: 'Taken',
            type: FieldType.Link,
            options: {
              relationship: Relationship.OneMany,
              foreignTableId: host.id,
              isOneWay: true,
              symmetricFieldId: link.id,
            },
          };
          await expect(createField(own.id, field)).rejects.toMatchObject({ status: 400 });
          await expect(
            axios.post('/v2/tables/createField', { baseId, tableId: own.id, field })
          ).rejects.toMatchObject({ status: 400 });

          expect(await symmetricRow()).toEqual(trashed);
          expect((await getFields(own.id)).map(({ id }) => id)).not.toContain(symmetricId);
        } finally {
          for (const table of [host, victim, own]) {
            await permanentDeleteTable(baseId, table.id);
          }
        }
      });
    });

    describe.each([Relationship.ManyOne, Relationship.ManyMany])(
      'a %s link pointed at another table while one-way',
      (relationship) => {
        // [foreign table, isOneWay] after the link is made two-way to table B
        const workflows: Array<[string, Array<['b' | 'c', boolean]>, boolean]> = [
          [
            'twoWay(B) -> oneWay(B) -> twoWay(C)',
            [
              ['b', true],
              ['c', false],
            ],
            false,
          ],
          [
            'twoWay(B) -> oneWay(B) -> oneWay(C) -> twoWay(C)',
            [
              ['b', true],
              ['c', true],
              ['c', false],
            ],
            false,
          ],
          // a one-way link that kept the symmetric field ID of B, as links did before
          [
            'oneWay(C) carrying the ID of B -> twoWay(C)',
            [
              ['b', true],
              ['c', true],
              ['c', false],
            ],
            true,
          ],
        ];

        it.each(workflows)(
          'should get a new symmetric field: %s',
          async (_name, steps, carriesIdOfB) => {
            await withForceV2All(async () => {
              const host = await createTable(baseId, { name: 'pivot-host' });
              const tableB = await createTable(baseId, { name: 'pivot-b' });
              const tableC = await createTable(baseId, { name: 'pivot-c' });
              const prisma = app.get(PrismaService);
              try {
                const link = await createField(host.id, {
                  name: 'Link',
                  type: FieldType.Link,
                  options: { relationship, foreignTableId: tableB.id },
                });
                const symmetricId = (link.options as ILinkFieldOptions).symmetricFieldId!;
                for (const [index, [table, isOneWay]] of steps.entries()) {
                  const foreignTableId = table === 'b' ? tableB.id : tableC.id;
                  if (carriesIdOfB && index === steps.length - 1) {
                    const row = await prisma.field.findUniqueOrThrow({
                      where: { id: link.id },
                      select: { options: true },
                    });
                    const options = JSON.parse(row.options!);
                    await prisma.field.update({
                      where: { id: link.id },
                      data: {
                        options: JSON.stringify({ ...options, symmetricFieldId: symmetricId }),
                      },
                    });
                  }
                  await convertField(host.id, link.id, {
                    type: FieldType.Link,
                    options: { relationship, foreignTableId, isOneWay },
                  });
                }

                const nextSymmetricId = (
                  (await getField(host.id, link.id)).options as ILinkFieldOptions
                ).symmetricFieldId;
                expect(nextSymmetricId).toBeDefined();
                expect(nextSymmetricId).not.toBe(symmetricId);
                expect((await getFields(tableC.id)).map(({ id }) => id)).toContain(nextSymmetricId);
                expect(
                  await prisma.field.findUniqueOrThrow({
                    where: { id: symmetricId },
                    select: { tableId: true, deletedTime: true },
                  })
                ).toMatchObject({ tableId: tableB.id, deletedTime: expect.any(Date) });

                const hostRecordId = host.records[0].id;
                const target = { id: tableC.records[0].id };
                await updateRecordByApi(
                  host.id,
                  hostRecordId,
                  link.id,
                  relationship === Relationship.ManyOne ? target : [target]
                );
                const linked = await getRecord(tableC.id, target.id);
                expect(linked.fields[nextSymmetricId!]).toEqual([
                  expect.objectContaining({ id: hostRecordId }),
                ]);
              } finally {
                for (const table of [host, tableB, tableC]) {
                  await permanentDeleteTable(baseId, table.id);
                }
              }
            });
          }
        );
      }
    );
  });

  describe('should generate default name and options for field', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;

    beforeAll(async () => {
      table1 = await createTable(baseId, { name: 'table1' });
      table2 = await createTable(baseId, { name: 'table2' });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table1.id);
      await permanentDeleteTable(baseId, table2.id);
    });

    async function createFieldByType(
      type: FieldType,
      options?: IFieldRo['options']
    ): Promise<IFieldVo> {
      const fieldRo: IFieldRo = {
        type,
        options,
      };

      return await createField(table1.id, fieldRo);
    }
    it('basic field', async () => {
      const textField = await createFieldByType(FieldType.SingleLineText);
      expect(textField.name).toEqual('Label');
      expect(textField.options).toEqual({});

      const numberField = await createFieldByType(FieldType.Number);
      expect(numberField.name).toEqual('Number');
      expect(numberField.options).toEqual({
        formatting: { type: NumberFormattingType.Decimal, precision: 2 },
      });

      // Test number field with empty options object (AI tool scenario)
      // When AI passes options: {} without formatting, server should provide defaults
      const numberFieldWithEmptyOptions = await createFieldByType(FieldType.Number, {});
      expect(numberFieldWithEmptyOptions.options).toEqual({
        formatting: { type: NumberFormattingType.Decimal, precision: 2 },
      });

      // Test number field with partial options (only showAs, no formatting)
      const numberFieldWithPartialOptions = await createFieldByType(FieldType.Number, {
        showAs: undefined,
      } as IFieldRo['options']);
      expect((numberFieldWithPartialOptions.options as { formatting: unknown }).formatting).toEqual(
        {
          type: NumberFormattingType.Decimal,
          precision: 2,
        }
      );

      const selectField = await createFieldByType(FieldType.SingleSelect);
      expect(selectField.name).toEqual('Select');
      expect(selectField.options).toEqual({
        choices: [],
      });

      const datetimeField = await createFieldByType(FieldType.Date);
      expect(datetimeField.name).toEqual('Date');
      expect(datetimeField.options).toEqual({
        formatting: {
          date: DateFormattingPreset.ISO,
          time: TimeFormatting.None,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      });

      const checkboxField = await createFieldByType(FieldType.Checkbox);
      expect(checkboxField.name).toEqual('Done');
      expect(checkboxField.options).toEqual({});

      const attachmentField = await createFieldByType(FieldType.Attachment);
      expect(attachmentField.name).toEqual('Attachments');
      expect(attachmentField.options).toEqual({});

      const buttonField = await createFieldByType(FieldType.Button);
      expect(buttonField.name).toEqual('Button');
      expect(buttonField.options).toEqual({
        label: 'Button',
        color: Colors.Teal,
      });
      const autoNumberField = await createFieldByType(FieldType.AutoNumber);
      expect(autoNumberField.name).toEqual('ID');
      expect(autoNumberField.options).toEqual({
        expression: 'AUTO_NUMBER()',
      });
    });

    it('formula field', async () => {
      const defaultTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const stringFormulaField = await createFieldByType(FieldType.Formula, {
        expression: '"A"',
      });
      expect(stringFormulaField.name).toEqual('Calculation');
      expect(stringFormulaField.options).toEqual({
        expression: '"A"',
        timeZone: defaultTimeZone,
      });

      const numberFormulaField = await createFieldByType(FieldType.Formula, {
        expression: '1 + 1',
      });
      expect(numberFormulaField.options).toEqual({
        expression: '1 + 1',
        formatting: { type: NumberFormattingType.Decimal, precision: 2 },
        timeZone: defaultTimeZone,
      });

      const booleanFormulaField = await createFieldByType(FieldType.Formula, {
        expression: 'true',
      });
      expect(booleanFormulaField.options).toEqual({
        expression: 'true',
        timeZone: defaultTimeZone,
      });

      const datetimeField = await createFieldByType(FieldType.Date);
      const datetimeFormulaField = await createFieldByType(FieldType.Formula, {
        expression: `{${datetimeField.id}}`,
      });
      expect(datetimeFormulaField.options).toEqual({
        expression: `{${datetimeField.id}}`,
        formatting: {
          date: DateFormattingPreset.ISO,
          time: TimeFormatting.None,
          timeZone: defaultTimeZone,
        },
        timeZone: defaultTimeZone,
      });
    });

    describe('relational field', () => {
      it('should generate semantic field name for link and lookup and rollup field ', async () => {
        const linkField = await createField(table1.id, {
          type: FieldType.Link,
          options: {
            foreignTableId: table2.id,
            relationship: Relationship.OneMany,
          } as ILinkFieldOptionsRo,
        });

        expect(linkField.name).toEqual(`${table2.name}`);
        table2.fields = await getFields(table2.id);
        const symmetricalLinkField = table2.fields.find((f) => f.type === FieldType.Link);

        expect(symmetricalLinkField?.name).toEqual(table1.name);
        const lookupField = await createField(table1.id, {
          type: FieldType.SingleLineText,
          lookupOptions: {
            foreignTableId: table2.id,
            lookupFieldId: table2.fields[0].id,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
          isLookup: true,
        });

        expect(lookupField.name).toEqual(`${table2.fields[0].name} (from ${table2.name})`);
        expect(lookupField.options).toEqual({});

        const rollupField = await createField(table1.id, {
          type: FieldType.Rollup,
          options: {
            expression: 'countall({values})',
          },
          lookupOptions: {
            foreignTableId: table2.id,
            lookupFieldId: table2.fields[0].id,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
        });

        expect(rollupField.name).toEqual(`${table2.fields[0].name} Rollup (from ${table2.name})`);
        expect(rollupField.options).toEqual({
          expression: 'countall({values})',
          formatting: { type: NumberFormattingType.Decimal, precision: 2 },
        });
      });
    });
  });

  describe('v2 lookup option sync', () => {
    it('ignores API-supplied choices for lookup-backed single select fields', async () => {
      let hostTable: ITableFullVo | undefined;
      let foreignTable: ITableFullVo | undefined;

      try {
        await withForceV2All(async () => {
          foreignTable = await createTable(baseId, {
            name: 'lookup-option-sync-foreign',
            fields: [
              { name: 'Title', type: FieldType.SingleLineText },
              {
                name: 'Importance',
                type: FieldType.SingleSelect,
                options: {
                  choices: [
                    { id: 'choLookupCore', name: '核心', color: Colors.Blue },
                    { id: 'choLookupImportant', name: '重要', color: Colors.Green },
                    { id: 'choLookupReference', name: '参考', color: Colors.Orange },
                  ],
                },
              },
            ],
          });
          hostTable = await createTable(baseId, {
            name: 'lookup-option-sync-host',
            fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          });

          const foreignImportanceField = foreignTable.fields.find(
            (field) => field.name === 'Importance'
          )!;
          const expectedChoices = (
            foreignImportanceField.options as {
              choices: Array<{ id: string; name: string; color: string }>;
            }
          ).choices;

          const linkField = await createField(hostTable.id, {
            name: 'Related',
            type: FieldType.Link,
            options: {
              relationship: Relationship.ManyMany,
              foreignTableId: foreignTable.id,
            } as ILinkFieldOptionsRo,
          });

          const createdLookupField = await createField(hostTable.id, {
            name: '章节重要程度',
            type: FieldType.SingleSelect,
            isLookup: true,
            lookupOptions: {
              foreignTableId: foreignTable.id,
              lookupFieldId: foreignImportanceField.id,
              linkFieldId: linkField.id,
            } as ILookupOptionsRo,
            options: {
              choices: [
                { id: 'choBroken1', name: 'Option 1', color: Colors.Blue },
                { id: 'choBroken2', name: 'Option 2', color: Colors.Green },
              ],
            },
          });

          expect(createdLookupField.options).toEqual({
            choices: expectedChoices,
          });

          const persistedLookupField = (await getFields(hostTable.id)).find(
            (field) => field.id === createdLookupField.id
          );
          expect(persistedLookupField?.options).toEqual({
            choices: expectedChoices,
          });
        });
      } finally {
        if (hostTable) {
          await permanentDeleteTable(baseId, hostTable.id);
        }
        if (foreignTable) {
          await permanentDeleteTable(baseId, foreignTable.id);
        }
      }
    });

    it('ignores API-supplied choices for conditional lookup-backed single select fields', async () => {
      let hostTable: ITableFullVo | undefined;
      let foreignTable: ITableFullVo | undefined;

      try {
        await withForceV2All(async () => {
          foreignTable = await createTable(baseId, {
            name: 'conditional-lookup-option-sync-foreign',
            fields: [
              { name: 'Title', type: FieldType.SingleLineText },
              { name: 'Category', type: FieldType.SingleLineText },
              {
                name: 'Importance',
                type: FieldType.SingleSelect,
                options: {
                  choices: [
                    { id: 'choCondCore', name: '核心', color: Colors.Blue },
                    { id: 'choCondImportant', name: '重要', color: Colors.Green },
                    { id: 'choCondReference', name: '参考', color: Colors.Orange },
                  ],
                },
              },
            ],
          });
          hostTable = await createTable(baseId, {
            name: 'conditional-lookup-option-sync-host',
            fields: [
              { name: 'Name', type: FieldType.SingleLineText },
              { name: 'Category Filter', type: FieldType.SingleLineText },
            ],
          });

          const foreignCategoryField = foreignTable.fields.find(
            (field) => field.name === 'Category'
          )!;
          const foreignImportanceField = foreignTable.fields.find(
            (field) => field.name === 'Importance'
          )!;
          const hostCategoryField = hostTable.fields.find(
            (field) => field.name === 'Category Filter'
          )!;
          const expectedChoices = (
            foreignImportanceField.options as {
              choices: Array<{ id: string; name: string; color: string }>;
            }
          ).choices;

          const createdConditionalLookupField = await createField(hostTable.id, {
            name: '条件重要程度',
            type: FieldType.SingleSelect,
            isLookup: true,
            isConditionalLookup: true,
            lookupOptions: {
              foreignTableId: foreignTable.id,
              lookupFieldId: foreignImportanceField.id,
              filter: {
                conjunction: 'and',
                filterSet: [
                  {
                    fieldId: foreignCategoryField.id,
                    operator: 'is',
                    value: { type: 'field', fieldId: hostCategoryField.id },
                  },
                ],
              },
            } as ILookupOptionsRo,
            options: {
              choices: [
                { id: 'choCondBroken1', name: 'Option 1', color: Colors.Blue },
                { id: 'choCondBroken2', name: 'Option 2', color: Colors.Green },
              ],
            },
          });

          expect(createdConditionalLookupField.options).toEqual({
            choices: expectedChoices,
          });

          const persistedConditionalLookupField = (await getFields(hostTable.id)).find(
            (field) => field.id === createdConditionalLookupField.id
          );
          expect(persistedConditionalLookupField?.options).toEqual({
            choices: expectedChoices,
          });
        });
      } finally {
        if (hostTable) {
          await permanentDeleteTable(baseId, hostTable.id);
        }
        if (foreignTable) {
          await permanentDeleteTable(baseId, foreignTable.id);
        }
      }
    });
  });

  describe('should decide whether to create field validation rules based on the field type', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;

    beforeAll(async () => {
      table1 = await createTable(baseId, { name: 'table1' });
      table2 = await createTable(baseId, { name: 'table2' });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table1.id);
      await permanentDeleteTable(baseId, table2.id);
    });

    async function createFieldWithUnique(
      type: FieldType,
      options?: IFieldRo['options'],
      expectStatus = 201
    ): Promise<IFieldVo> {
      const fieldRo: IFieldRo = {
        type,
        unique: true,
        options,
      };

      return await createField(table1.id, fieldRo, expectStatus);
    }

    async function createFieldWithNotNull(
      type: FieldType,
      options?: IFieldRo['options'],
      expectStatus = 201
    ): Promise<IFieldVo> {
      const fieldRo: IFieldRo = {
        type,
        notNull: true,
        options,
      };

      return await createField(table1.id, fieldRo, expectStatus);
    }

    it('should create successfully for field ai config', async () => {
      const baseField = await createField(table1.id, { type: FieldType.SingleLineText }, 201);
      const fieldRo: IFieldRo = {
        type: FieldType.SingleLineText,
        aiConfig: {
          type: FieldAIActionType.Summary,
          modelKey: 'openai@gpt-4o@gpt',
          sourceFieldId: baseField.id,
        },
      };
      const aiField = await createField(table1.id, fieldRo, 201);
      expect(aiField.aiConfig).toEqual({
        type: FieldAIActionType.Summary,
        modelKey: 'openai@gpt-4o@gpt',
        sourceFieldId: baseField.id,
      });
    });

    it('should create fail for user field with ai config', async () => {
      const baseField = await createField(table1.id, { type: FieldType.SingleLineText }, 201);
      const fieldRo: IFieldRo = {
        type: FieldType.Attachment,
        aiConfig: {
          type: FieldAIActionType.Summary,
          modelKey: 'openai@gpt-4o@GPT',
          sourceFieldId: baseField.id,
        },
      };
      await createField(table1.id, fieldRo, 400);
    });

    it('should create successfully for a unique validation field with valid field types', async () => {
      const textField = await createFieldWithUnique(FieldType.SingleLineText);
      expect(textField.unique).toEqual(true);

      const longTextField = await createFieldWithUnique(FieldType.LongText);
      expect(longTextField.unique).toEqual(true);

      const numberField = await createFieldWithUnique(FieldType.Number);
      expect(numberField.unique).toEqual(true);

      const datetimeField = await createFieldWithUnique(FieldType.Date);
      expect(datetimeField.unique).toEqual(true);
    });

    it('should create fail for a unique validation field with invalid field types', async () => {
      await createFieldWithUnique(FieldType.Attachment, undefined, 400);

      await createFieldWithUnique(FieldType.User, undefined, 400);

      await createFieldWithUnique(FieldType.Checkbox, undefined, 400);

      await createFieldWithUnique(FieldType.SingleSelect, undefined, 400);

      await createFieldWithUnique(FieldType.MultipleSelect, undefined, 400);

      await createFieldWithUnique(FieldType.Rating, undefined, 400);

      await createFieldWithUnique(
        FieldType.Formula,
        {
          expression: '1 + 1',
        },
        400
      );

      await createFieldWithUnique(
        FieldType.Link,
        {
          foreignTableId: table2.id,
          relationship: Relationship.ManyOne,
        },
        400
      );

      const linkField = await createField(table1.id, {
        type: FieldType.Link,
        options: {
          foreignTableId: table2.id,
          relationship: Relationship.ManyOne,
        } as ILinkFieldOptionsRo,
      });

      const rollupFieldRo: IFieldRo = {
        type: FieldType.Rollup,
        options: {
          expression: 'SUM({values})',
        },
        lookupOptions: {
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          linkFieldId: linkField.id,
        } as ILookupOptionsRo,
        unique: true,
      };

      await createField(table1.id, rollupFieldRo, 400);

      await createFieldWithUnique(FieldType.CreatedTime, undefined, 400);

      await createFieldWithUnique(FieldType.LastModifiedTime, undefined, 400);

      await createFieldWithUnique(FieldType.AutoNumber, undefined, 400);
    });

    it('should create fail for a not null validation field with all field types', async () => {
      // v1 rejects notNull on create for every field type. v2 deliberately
      // supports it for the non-computed types listed in
      // v2-core FieldValidation.notNullValidationFieldTypes (singleLineText,
      // longText, number, singleSelect, multipleSelect, user, date, rating,
      // attachment, link): the schema layer backfills defaults and applies the
      // NOT NULL constraint physically (DefaultValueBackfillRule +
      // NotNullConstraintRule). Computed/unsupported types still 400.
      // Use a dedicated empty table: v2 rejects notNull creation when existing
      // records contain empty values (required_existing_values), and the shared
      // table1's record state depends on test order.
      const isForceV2 = process.env.FORCE_V2_ALL === 'true';
      const notNullCreatableStatus = isForceV2 ? 201 : 400;
      const emptyTable = await createTable(baseId, {
        name: 'not-null-validation-empty',
        records: [],
      });

      try {
        const createNotNullField = (
          type: FieldType,
          options?: IFieldRo['options'],
          expectStatus = 201
        ): Promise<IFieldVo> =>
          createField(emptyTable.id, { type, notNull: true, options } as IFieldRo, expectStatus);

        await createNotNullField(FieldType.SingleLineText, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.LongText, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.Number, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.Date, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.User, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.Checkbox, undefined, 400);

        await createNotNullField(FieldType.SingleSelect, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.MultipleSelect, undefined, notNullCreatableStatus);

        await createNotNullField(FieldType.Rating, undefined, notNullCreatableStatus);

        await createNotNullField(
          FieldType.Formula,
          {
            expression: '1 + 1',
          },
          400
        );

        await createNotNullField(
          FieldType.Link,
          {
            foreignTableId: table2.id,
            relationship: Relationship.ManyOne,
          },
          notNullCreatableStatus
        );

        const linkField = await createField(emptyTable.id, {
          type: FieldType.Link,
          options: {
            foreignTableId: table2.id,
            relationship: Relationship.ManyOne,
          } as ILinkFieldOptionsRo,
        });

        const rollupFieldRo: IFieldRo = {
          type: FieldType.Rollup,
          options: {
            expression: 'SUM({values})',
          },
          lookupOptions: {
            foreignTableId: table2.id,
            lookupFieldId: table2.fields[0].id,
            linkFieldId: linkField.id,
          } as ILookupOptionsRo,
          notNull: true,
        };

        await createField(emptyTable.id, rollupFieldRo, 400);

        await createFieldWithNotNull(FieldType.CreatedTime, undefined, 400);

        await createFieldWithNotNull(FieldType.LastModifiedTime, undefined, 400);

        await createFieldWithNotNull(FieldType.AutoNumber, undefined, 400);
      } finally {
        await permanentDeleteTable(baseId, emptyTable.id);
      }
    });
  });

  describe('should safe delete field', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;

    beforeAll(async () => {
      table1 = await createTable(baseId, { name: 'table1' });
      table2 = await createTable(baseId, { name: 'table2' });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table1.id);
      await permanentDeleteTable(baseId, table2.id);
    });

    let prisma: PrismaService;
    let knex: Knex;

    beforeAll(async () => {
      prisma = app.get(PrismaService);
      knex = app.get('CUSTOM_KNEX');
    });

    it('should delete a simple field', async () => {
      const fieldRo: IFieldRo = {
        name: 'New field',
        description: 'the new field',
        type: FieldType.SingleLineText,
        options: SingleLineTextFieldCore.defaultOptions(),
      };
      const field = await createField(table1.id, fieldRo);
      await deleteField(table1.id, field.id);
      const fieldRaw = await prisma.field.findUnique({
        where: { id: field.id },
      });
      expect(fieldRaw?.deletedTime).toBeTruthy();
    });

    it('should forbid to delete a primary field', async () => {
      const fields = await prisma.field.findMany({
        where: { tableId: table1.id },
      });

      const primaryFieldId = fields.find((f) => f.isPrimary)?.id as string;
      const fn = async () => await deleteField(table1.id, primaryFieldId);
      await expect(fn()).rejects.toMatchObject({
        status: 403,
      });
    });

    it('should delete a formula dependency field, a -> b delete a', async () => {
      const textFieldRo: IFieldRo = {
        type: FieldType.SingleLineText,
        options: SingleLineTextFieldCore.defaultOptions(),
      };
      const textField = await createField(table1.id, textFieldRo);
      const formulaFieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${textField.id}}`,
        },
      };
      const formulaField = await createField(table1.id, formulaFieldRo);

      const referenceBefore = await prisma.reference.findMany({
        where: { fromFieldId: textField.id },
      });
      expect(referenceBefore.length).toBe(1);
      expect(referenceBefore[0].toFieldId).toBe(formulaField.id);

      await deleteField(table1.id, textField.id);
      // reference should be deleted
      const referenceAfter = await prisma.reference.findFirst({
        where: { fromFieldId: textField.id },
      });
      expect(referenceAfter).toBeFalsy();

      // text field should be deleted
      const fieldRaw = await prisma.field.findUnique({
        where: { id: textField.id },
      });
      expect(fieldRaw?.deletedTime).toBeTruthy();
    });

    it('should delete a formula field, a -> b delete b', async () => {
      const textFieldRo: IFieldRo = {
        type: FieldType.SingleLineText,
        options: SingleLineTextFieldCore.defaultOptions(),
      };
      const textField = await createField(table1.id, textFieldRo);
      const formulaFieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${textField.id}}`,
        },
      };
      const formulaField = await createField(table1.id, formulaFieldRo);

      const referenceBefore = await prisma.reference.findMany({
        where: { toFieldId: formulaField.id },
      });
      expect(referenceBefore.length).toBe(1);
      expect(referenceBefore[0].fromFieldId).toBe(textField.id);

      await deleteField(table1.id, formulaField.id);
      // reference should be deleted
      const referenceAfter = await prisma.reference.findFirst({
        where: { fromFieldId: textField.id },
      });
      expect(referenceAfter).toBeFalsy();

      // formula field should be deleted
      const fieldRaw = await prisma.field.findUnique({
        where: { id: formulaField.id },
      });
      expect(fieldRaw?.deletedTime).toBeTruthy();
    });

    it('should delete a middle formula field, a -> b -> c delete b', async () => {
      const textFieldRo: IFieldRo = {
        type: FieldType.SingleLineText,
        options: SingleLineTextFieldCore.defaultOptions(),
      };
      const textField = await createField(table1.id, textFieldRo);
      const formula1FieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${textField.id}}`,
        },
      };
      const formula1Field = await createField(table1.id, formula1FieldRo);
      const formula2FieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${formula1Field.id}}`,
        },
      };
      await createField(table1.id, formula2FieldRo);

      const referenceBefore = await prisma.reference.findMany({
        where: { OR: [{ toFieldId: formula1Field.id }, { fromFieldId: formula1Field.id }] },
      });
      expect(referenceBefore.length).toBe(2);

      await deleteField(table1.id, formula1Field.id);

      // reference should be deleted
      const referenceAfter = await prisma.reference.findFirst({
        where: { OR: [{ toFieldId: formula1Field.id }, { fromFieldId: formula1Field.id }] },
      });
      expect(referenceAfter).toBeFalsy();

      // formula field should be deleted
      const fieldRaw = await prisma.field.findUnique({
        where: { id: formula1Field.id },
      });
      expect(fieldRaw?.deletedTime).toBeTruthy();
    });

    it('should delete a link field', async () => {
      const table2PrimaryField = table2.fields[0];
      const linkFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          foreignTableId: table2.id,
          relationship: Relationship.ManyOne,
        } as ILinkFieldOptionsRo,
      };

      const linkField = await createField(table1.id, linkFieldRo);
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId;

      await updateRecordByApi(table1.id, table1.records[0].id, linkField.id, {
        id: table2.records[0].id,
      });

      const referenceBefore = await prisma.reference.findMany({
        where: { toFieldId: linkField.id },
      });
      expect(referenceBefore.length).toBe(1);
      expect(referenceBefore[0].fromFieldId).toBe(table2PrimaryField.id);

      // foreignKey should be created
      const { fkHostTableName, foreignKeyName } = linkField.options as ILinkFieldOptions;
      const linkedRecords = await prisma.$queryRawUnsafe<{ __id: string }[]>(
        knex(fkHostTableName).select('*').where(foreignKeyName, table2.records[0].id).toQuery()
      );
      expect(linkedRecords.length).toBe(1);

      await deleteField(table1.id, linkField.id);

      // reference should be deleted
      const referenceAfter = await prisma.reference.findFirst({
        where: { fromFieldId: table2PrimaryField.id },
      });
      expect(referenceAfter).toBeFalsy();
      const linkReferenceAfter = await prisma.reference.findFirst({
        where: { OR: [{ fromFieldId: linkField.id }, { toFieldId: linkField.id }] },
      });
      expect(linkReferenceAfter).toBeFalsy();
      const symLinkReferenceAfter = await prisma.reference.findFirst({
        where: { OR: [{ fromFieldId: symmetricFieldId }, { toFieldId: symmetricFieldId }] },
      });
      expect(symLinkReferenceAfter).toBeFalsy();

      // foreignKey should be removed
      expect(
        prisma.$queryRawUnsafe(
          knex(fkHostTableName).select('*').whereNotNull(foreignKeyName).toQuery()
        )
      ).rejects.toThrow();

      expect(
        prisma.$queryRawUnsafe<{ __id: string }[]>(
          knex(fkHostTableName).select('*').whereNotNull(linkField.dbFieldName).toQuery()
        )
      ).rejects.toThrow();

      // formula field should be marked as deleted
      const fieldRaw = await prisma.field.findUnique({
        where: { id: linkField.id },
      });
      expect(fieldRaw?.deletedTime).toBeTruthy();
      const symmetricalFieldRaw = await prisma.field.findUnique({
        where: { id: symmetricFieldId },
      });
      expect(symmetricalFieldRaw?.deletedTime).toBeTruthy();
    });

    it('should delete a link with lookup field and a referenced formula', async () => {
      const table1PrimaryField = table1.fields[0];
      const table2PrimaryField = table2.fields[0];
      const linkFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          foreignTableId: table2.id,
          relationship: Relationship.ManyOne,
        } as ILinkFieldOptionsRo,
      };
      const linkField = await createField(table1.id, linkFieldRo);
      const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId;

      const lookupFieldRo: IFieldRo = {
        type: table2PrimaryField.type,
        isLookup: true,
        lookupOptions: {
          foreignTableId: table2.id,
          lookupFieldId: table2PrimaryField.id,
          linkFieldId: linkField.id,
        } as ILookupOptionsRo,
      };
      const lookupField = await createField(table1.id, lookupFieldRo);
      const symLookupFieldRo: IFieldRo = {
        type: table1PrimaryField.type,
        isLookup: true,
        lookupOptions: {
          foreignTableId: table1.id,
          lookupFieldId: table1PrimaryField.id,
          linkFieldId: symmetricFieldId,
        } as ILookupOptionsRo,
      };
      const symLookupField = await createField(table2.id, symLookupFieldRo);

      const formulaFieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${lookupField.id}} & {${table1.fields[0].id}}`,
        },
      };
      const formulaField = await createField(table1.id, formulaFieldRo);

      await updateRecordByApi(table2.id, table2.records[0].id, table2PrimaryField.id, 'text');
      await updateRecordByApi(table1.id, table1.records[0].id, table1.fields[0].id, 'formula');
      await updateRecordByApi(table1.id, table1.records[0].id, linkField.id, {
        id: table2.records[0].id,
      });

      const referenceBefore = await prisma.reference.findMany({
        where: { fromFieldId: table2PrimaryField.id },
      });
      expect(referenceBefore.length).toBe(2);

      // lookup cell and formula cell should be updated
      const record = await getRecord(table1.id, table1.records[0].id);
      expect(record.fields[lookupField.id]).toBe('text');
      expect(record.fields[formulaField.id]).toBe('textformula');

      await deleteField(table1.id, linkField.id);

      // link reference and all relational lookup reference should be deleted
      const referenceAfter = await prisma.reference.findMany({
        where: { fromFieldId: table2PrimaryField.id },
      });
      expect(referenceAfter.length).toBe(0);

      // lookup cell and formula cell should be keep
      const recordAfter = await getRecord(table1.id, table1.records[0].id);
      expect(recordAfter.fields[lookupField.id]).toBeUndefined();
      expect(recordAfter.fields[formulaField.id]).toBeUndefined();

      // lookup field should be marked as error
      const fieldRaw = await prisma.field.findUnique({
        where: { id: lookupField.id },
      });
      expect(fieldRaw?.hasError).toBeTruthy();

      const fieldRaw2 = await prisma.field.findUnique({
        where: { id: symLookupField.id },
      });
      expect(fieldRaw2?.hasError).toBeTruthy();
    });
  });

  describe('AutoNumber field functionality', () => {
    let table1: ITableFullVo;

    beforeAll(async () => {
      table1 = await createTable(baseId, { name: 'AutoNumberTest' });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table1.id);
    });

    it('should create AutoNumber field successfully', async () => {
      const autoNumberFieldRo: IFieldRo = {
        type: FieldType.AutoNumber,
        name: 'Auto ID',
      };

      const autoNumberField = await createField(table1.id, autoNumberFieldRo);

      expect(autoNumberField.type).toEqual(FieldType.AutoNumber);
      expect(autoNumberField.name).toEqual('Auto ID');
      expect(autoNumberField.options).toEqual({
        expression: 'AUTO_NUMBER()',
      });
      expect(autoNumberField.isComputed).toBe(true);
      expect(autoNumberField.cellValueType).toEqual('number');
      expect(autoNumberField.dbFieldType).toEqual('INTEGER');
    });

    it('should generate auto-incrementing numbers for new records', async () => {
      // Create AutoNumber field
      const autoNumberFieldRo: IFieldRo = {
        type: FieldType.AutoNumber,
        name: 'Auto ID',
      };
      const autoNumberField = await createField(table1.id, autoNumberFieldRo);

      // Create multiple records and verify auto-incrementing behavior
      const record1 = await createRecords(table1.id, {
        records: [{ fields: {} }],
      });
      const record2 = await createRecords(table1.id, {
        records: [{ fields: {} }],
      });
      const record3 = await createRecords(table1.id, {
        records: [{ fields: {} }],
      });

      // Get the records to check their AutoNumber values
      const fetchedRecord1 = await getRecord(table1.id, record1.records[0].id);
      const fetchedRecord2 = await getRecord(table1.id, record2.records[0].id);
      const fetchedRecord3 = await getRecord(table1.id, record3.records[0].id);

      // Verify that AutoNumber values are auto-incrementing integers
      const autoNum1 = fetchedRecord1.fields[autoNumberField.id] as number;
      const autoNum2 = fetchedRecord2.fields[autoNumberField.id] as number;
      const autoNum3 = fetchedRecord3.fields[autoNumberField.id] as number;

      expect(typeof autoNum1).toBe('number');
      expect(typeof autoNum2).toBe('number');
      expect(typeof autoNum3).toBe('number');

      // Verify auto-incrementing behavior
      expect(autoNum2).toBeGreaterThan(autoNum1);
      expect(autoNum3).toBeGreaterThan(autoNum2);

      // Verify they are consecutive (assuming no other records were created)
      expect(autoNum2 - autoNum1).toBe(1);
      expect(autoNum3 - autoNum2).toBe(1);
    });

    it('should maintain auto-number sequence even with existing records', async () => {
      // Get existing records count to understand the current sequence
      const existingRecords = await getRecords(table1.id);
      const existingCount = existingRecords.records.length;

      // Create AutoNumber field on table with existing records
      const autoNumberFieldRo: IFieldRo = {
        type: FieldType.AutoNumber,
        name: 'Sequential ID',
      };
      const autoNumberField = await createField(table1.id, autoNumberFieldRo);

      // Create a new record
      const newRecord = await createRecords(table1.id, {
        records: [{ fields: {} }],
      });

      // Get the new record to check its AutoNumber value
      const fetchedNewRecord = await getRecord(table1.id, newRecord.records[0].id);
      const autoNumValue = fetchedNewRecord.fields[autoNumberField.id] as number;

      // The new record should have an auto number that continues the sequence
      expect(typeof autoNumValue).toBe('number');
      expect(autoNumValue).toBeGreaterThan(existingCount);
    });
  });

  describe('formula formatting regression', () => {
    let table: ITableFullVo;

    beforeAll(async () => {
      table = await createTable(baseId, {
        name: 'formula-formatting-regression',
        records: [{ fields: {} }],
      });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, table.id);
    });

    it('keeps numeric formula expression and text value when converting formatting to percent', async () => {
      const formulaField = await createField(table.id, {
        name: 'Percent Formula',
        type: FieldType.Formula,
        options: {
          expression: '1+1',
        },
      });

      const recordId = table.records[0].id;

      const recordBefore = await getRecord(table.id, recordId, 'text' as CellFormat);
      expect(recordBefore.fields[formulaField.id]).toBe('2.00');

      const updatedField = await convertField(table.id, formulaField.id, {
        type: FieldType.Formula,
        options: {
          expression: '1+1',
          formatting: {
            type: NumberFormattingType.Percent,
            precision: 2,
          },
        },
      });

      expect(updatedField.options).toMatchObject({
        expression: '1+1',
        formatting: {
          type: NumberFormattingType.Percent,
          precision: 2,
        },
      });
      expect(updatedField.id).toBe(formulaField.id);

      const recordAfter = await getRecord(table.id, recordId, 'text' as CellFormat);
      expect(recordAfter.fields[formulaField.id]).toBe('200.00%');
    });
  });

  describe('computed field metadata regression', () => {
    let hostTable: ITableFullVo;
    let foreignTable: ITableFullVo;

    beforeAll(async () => {
      foreignTable = await createTable(baseId, {
        name: 'sanitized-computed-source',
        fields: [{ name: 'Amount', type: FieldType.Number }],
      });
      hostTable = await createTable(baseId, {
        name: 'sanitized-computed-host',
        records: [{ fields: {} }],
      });
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, hostTable.id);
      await permanentDeleteTable(baseId, foreignTable.id);
    });

    it('does not backfill a computed field when only its name and description change', async () => {
      const linkField = await createField(hostTable.id, {
        name: 'Source link',
        type: FieldType.Link,
        options: {
          foreignTableId: foreignTable.id,
          relationship: Relationship.ManyOne,
        } as ILinkFieldOptionsRo,
      });
      const amountField = foreignTable.fields.find((field) => field.name === 'Amount')!;
      const rollupField = await createField(hostTable.id, {
        name: 'Computed reference',
        type: FieldType.Rollup,
        options: {
          expression: 'sum({values})',
        },
        lookupOptions: {
          foreignTableId: foreignTable.id,
          lookupFieldId: amountField.id,
          linkFieldId: linkField.id,
        } as ILookupOptionsRo,
      });
      const beforeDetail = await getField(hostTable.id, rollupField.id);
      const recordId = hostTable.records[0].id;
      const valueBefore = (await getRecord(hostTable.id, recordId)).fields[rollupField.id];

      // Recreate the persisted shape reported in T6250 without retaining customer data:
      // a scalar computed field whose historical physical column is still JSONB.
      await databaseRouter.withDataKnexConnectionForTable(hostTable.id, (dataKnex, connection) =>
        dataKnex
          .raw('ALTER TABLE ?? ALTER COLUMN ?? TYPE jsonb USING to_jsonb(??)', [
            hostTable.dbTableName,
            rollupField.dbFieldName,
            rollupField.dbFieldName,
          ])
          .connection(connection)
      );

      const updatedField = await convertField(hostTable.id, rollupField.id, {
        name: 'Computed reference renamed',
        description: 'Metadata only',
        type: FieldType.Rollup,
        options: beforeDetail.options,
        lookupOptions: beforeDetail.lookupOptions,
      });

      expect(updatedField.name).toBe('Computed reference renamed');
      expect(updatedField.description).toBe('Metadata only');
      expect((await getRecord(hostTable.id, recordId)).fields[rollupField.id]).toEqual(valueBefore);
    });
  });
  describe('rollup conversion keeps values (T8831)', () => {
    let peerTable: ITableFullVo;
    let hostTable: ITableFullVo;

    beforeAll(async () => {
      peerTable = await createTable(baseId, {
        name: 't8831 peer',
        records: [],
        fields: [
          { name: 'Name', type: FieldType.SingleLineText, isPrimary: true },
          { name: 'Score', type: FieldType.Number },
        ],
      });
      hostTable = await createTable(baseId, {
        name: 't8831 host',
        records: [],
        fields: [{ name: 'Host', type: FieldType.SingleLineText, isPrimary: true }],
      });
    });

    afterAll(async () => {
      if (hostTable?.id) await permanentDeleteTable(baseId, hostTable.id).catch(() => undefined);
      if (peerTable?.id) await permanentDeleteTable(baseId, peerTable.id).catch(() => undefined);
    });

    it('keeps sum and concatenate rollup cells when converted through the field API', async () => {
      const [peerNameField, peerScoreField] = peerTable.fields;
      const peerRecord = (
        await createRecords(peerTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [peerNameField.id]: 'seed', [peerScoreField.id]: 30 } }],
        })
      ).records[0];

      const linkField = await createField(hostTable.id, {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: peerTable.id,
        },
      });
      const hostRecord = (
        await createRecords(hostTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [hostTable.fields[0].id]: 'row-1',
                [linkField.id]: { id: peerRecord.id },
              },
            },
          ],
        })
      ).records[0];

      const sumField = await createField(hostTable.id, {
        name: 'Sum',
        type: FieldType.Rollup,
        options: { expression: 'sum({values})' },
        lookupOptions: {
          foreignTableId: peerTable.id,
          lookupFieldId: peerScoreField.id,
          linkFieldId: linkField.id,
        },
      });
      const concatField = await createField(hostTable.id, {
        name: 'Concat',
        type: FieldType.Rollup,
        options: { expression: 'concatenate({values})' },
        lookupOptions: {
          foreignTableId: peerTable.id,
          lookupFieldId: peerNameField.id,
          linkFieldId: linkField.id,
        },
      });

      let records = await getRecords(hostTable.id, { fieldKeyType: FieldKeyType.Id });
      expect(records.records[0].fields[sumField.id]).toBe(30);
      expect(records.records[0].fields[concatField.id]).toBe('seed');

      const convertedSum = await convertField(hostTable.id, sumField.id, {
        type: FieldType.Number,
      });
      expect(convertedSum.type).toBe(FieldType.Number);
      const convertedConcat = await convertField(hostTable.id, concatField.id, {
        type: FieldType.SingleLineText,
      });
      expect(convertedConcat.type).toBe(FieldType.SingleLineText);

      records = await getRecords(hostTable.id, { fieldKeyType: FieldKeyType.Id });
      expect(records.records[0].fields[sumField.id]).toBe(30);
      expect(records.records[0].fields[concatField.id]).toBe('seed');
      expect((await getRecord(hostTable.id, hostRecord.id)).fields[sumField.id]).toBe(30);
    });
  });
});
