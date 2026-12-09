import type { INestApplication } from '@nestjs/common';
import type { IAttachmentCellValue, IFieldRo } from '@teable/core';
import { Colors, DbFieldType, FieldType, Relationship } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo } from '@teable/openapi';
import { uploadAttachment } from '@teable/openapi';
import {
  convertField,
  createField,
  createTable,
  getField,
  getRecord,
  initApp,
  permanentDeleteTable,
  updateRecordByApi,
} from './utils/init-app';

describe('manyOne lookup of a multi-value target (T8940)', () => {
  let app: INestApplication;
  let source: ITableFullVo;
  let fileIds: string[];
  const baseId = globalThis.testConfig.baseId;
  const tags = ['Red', 'Blue'];
  const attachmentIds = (cell: unknown) => (cell as IAttachmentCellValue).map((file) => file.id);

  beforeAll(async () => {
    ({ app } = await initApp());
    source = await createTable(baseId, {
      name: 'Lookup source',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Files', type: FieldType.Attachment },
        {
          name: 'Tags',
          type: FieldType.MultipleSelect,
          options: { choices: tags.map((name) => ({ name, color: Colors.Blue })) },
        },
      ],
      records: [{ fields: { Name: 'Source', Tags: tags } }],
    });
    const files = source.fields[1].id;
    for (const filename of ['one.txt', 'two.txt', 'three.txt']) {
      await uploadAttachment(source.id, source.records[0].id, files, Buffer.from(filename), {
        filename,
      });
    }
    const record = await getRecord(source.id, source.records[0].id);
    fileIds = attachmentIds(record.fields[files]);
    expect(new Set(fileIds).size).toBe(3);
    expect(record.fields[source.fields[2].id]).toEqual(tags);
  });

  afterAll(async () => {
    if (source) await permanentDeleteTable(baseId, source.id);
    await app?.close();
  });

  it.each(['direct creation', 'field conversion', 'manyMany narrowing'])(
    'preserves all attachment IDs, tags and source values after %s',
    async (operation) => {
      const host = await createTable(baseId, {
        name: `Lookup ${operation}`,
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Host' } }],
      });
      try {
        const narrowing = operation === 'manyMany narrowing';
        const linkOptions = { foreignTableId: source.id, isOneWay: true };
        const link = await createField(host.id, {
          type: FieldType.Link,
          options: {
            ...linkOptions,
            relationship: narrowing ? Relationship.ManyMany : Relationship.ManyOne,
          },
        });
        const ref = { id: source.records[0].id };
        await updateRecordByApi(host.id, host.records[0].id, link.id, narrowing ? [ref] : ref);

        const addLookup = async (type: FieldType, targetId: string) => {
          const definition: IFieldRo = {
            type,
            isLookup: true,
            lookupOptions: {
              foreignTableId: source.id,
              linkFieldId: link.id,
              lookupFieldId: targetId,
            },
          };
          if (operation === 'field conversion') {
            const plain = await createField(host.id, { type: FieldType.SingleLineText });
            return convertField(host.id, plain.id, definition);
          }
          return createField(host.id, definition);
        };
        const files = await addLookup(FieldType.Attachment, source.fields[1].id);
        const choices = await addLookup(FieldType.MultipleSelect, source.fields[2].id);
        const checkValues = async () => {
          const [hostRecord, sourceRecord, fileField, choiceField] = await Promise.all([
            getRecord(host.id, host.records[0].id),
            getRecord(source.id, source.records[0].id),
            getField(host.id, files.id),
            getField(host.id, choices.id),
          ]);
          expect(attachmentIds(sourceRecord.fields[source.fields[1].id])).toEqual(fileIds);
          expect(sourceRecord.fields[source.fields[2].id]).toEqual(tags);
          expect.soft(attachmentIds(hostRecord.fields[files.id])).toEqual(fileIds);
          expect.soft(hostRecord.fields[choices.id]).toEqual(tags);
          expect.soft(fileField.isMultipleCellValue).toBe(true);
          expect.soft(choiceField.isMultipleCellValue).toBe(true);
        };
        if (narrowing) {
          await checkValues();
          await convertField(host.id, link.id, {
            type: FieldType.Link,
            options: { ...linkOptions, relationship: Relationship.ManyOne },
          });
        }
        await checkValues();
      } finally {
        await permanentDeleteTable(baseId, host.id);
      }
    }
  );

  describe.each([
    { from: Relationship.ManyMany, to: Relationship.ManyOne },
    { from: Relationship.OneMany, to: Relationship.OneOne },
  ])('sibling lookups on a shared $from link narrowed to $to', ({ from, to }) => {
    it.each(['scalar first', 'multi-value first'])(
      'preserves sibling values and field health with %s',
      async (order) => {
        const host = await createTable(baseId, {
          name: `Siblings ${from} ${order}`,
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Host' } }],
        });
        try {
          const linkOptions = { foreignTableId: source.id, isOneWay: true };
          const link = await createField(host.id, {
            type: FieldType.Link,
            options: { ...linkOptions, relationship: from },
          });
          const row = host.records[0].id;
          const sourceRow = source.records[0].id;
          await updateRecordByApi(host.id, row, link.id, [{ id: sourceRow }]);

          const [nameTarget, filesTarget, tagsTarget] = source.fields;
          const addLookup = (target: typeof nameTarget) =>
            createField(host.id, {
              type: target.type,
              isLookup: true,
              lookupOptions: {
                foreignTableId: source.id,
                linkFieldId: link.id,
                lookupFieldId: target.id,
              },
            });
          const first = order === 'scalar first' ? await addLookup(nameTarget) : undefined;
          const files = await addLookup(filesTarget);
          const choices = await addLookup(tagsTarget);
          const name = first ?? (await addLookup(nameTarget));

          const before = await getRecord(host.id, row);
          expect(before.fields[name.id]).toEqual(['Source']);
          expect(attachmentIds(before.fields[files.id])).toEqual(fileIds);
          expect(before.fields[choices.id]).toEqual(tags);
          const narrowed = await convertField(host.id, link.id, {
            type: FieldType.Link,
            options: { ...linkOptions, relationship: to },
          });
          expect(narrowed.options).toMatchObject({ relationship: to });

          const original = await getRecord(source.id, sourceRow);
          expect(original.fields[nameTarget.id]).toBe('Source');
          expect(attachmentIds(original.fields[filesTarget.id])).toEqual(fileIds);
          expect(original.fields[tagsTarget.id]).toEqual(tags);
          const metadata = await app.get(PrismaService).field.findMany({
            where: { id: { in: [name.id, files.id, choices.id] } },
            select: { id: true, hasError: true, dbFieldType: true, isMultipleCellValue: true },
          });
          expect(metadata).toHaveLength(3);
          for (const field of metadata) {
            expect.soft(field.hasError, field.id).not.toBe(true);
            expect.soft(field.isMultipleCellValue, field.id).toBe(field.id !== name.id);
            expect
              .soft(field.dbFieldType, field.id)
              .toBe(field.id === name.id ? DbFieldType.Text : DbFieldType.Json);
          }
          const after = await getRecord(host.id, row);
          expect(after.fields[name.id]).toBe('Source');
          expect(after.fields[choices.id]).toEqual(tags);
          expect(attachmentIds(after.fields[files.id])).toEqual(fileIds);
        } finally {
          await permanentDeleteTable(baseId, host.id);
        }
      }
    );
  });

  describe('narrowing lookups of persisted computed targets', () => {
    let details: ITableFullVo;
    let targets: Record<'formula' | 'rollup' | 'nested lookup', string>;

    beforeAll(async () => {
      details = await createTable(baseId, {
        name: 'Details',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Amount', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'Alpha', Amount: 10 } },
          { fields: { Name: 'Beta', Amount: 20 } },
        ],
      });
      const detailLink = await createField(source.id, {
        type: FieldType.Link,
        options: {
          foreignTableId: details.id,
          relationship: Relationship.ManyMany,
          isOneWay: true,
        },
      });
      await updateRecordByApi(
        source.id,
        source.records[0].id,
        detailLink.id,
        details.records.map(({ id }) => ({ id }))
      );
      const sourceOptions = { foreignTableId: details.id, linkFieldId: detailLink.id };
      const formula = await createField(source.id, {
        type: FieldType.Formula,
        options: { expression: `{${source.fields[0].id}} & '-ok'` },
      });
      const rollup = await createField(source.id, {
        type: FieldType.Rollup,
        options: { expression: 'sum({values})' },
        lookupOptions: { ...sourceOptions, lookupFieldId: details.fields[1].id },
      });
      const nested = await createField(source.id, {
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions: { ...sourceOptions, lookupFieldId: details.fields[0].id },
      });
      targets = { formula: formula.id, rollup: rollup.id, 'nested lookup': nested.id };
    });

    afterAll(async () => {
      if (details) await permanentDeleteTable(baseId, details.id);
    });

    it.each([
      { kind: 'formula', type: FieldType.Formula, value: 'Source-ok', storage: DbFieldType.Text },
      { kind: 'rollup', type: FieldType.Rollup, value: 30, storage: DbFieldType.Real },
      {
        kind: 'nested lookup',
        type: FieldType.SingleLineText,
        value: ['Alpha', 'Beta'],
        storage: DbFieldType.Json,
      },
    ] as const)(
      'uses the $kind target multiplicity after manyMany → manyOne',
      async ({ kind, type, value, storage }) => {
        const host = await createTable(baseId, {
          name: `Narrow ${kind}`,
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Host' } }],
        });
        try {
          const linkOptions = { foreignTableId: source.id, isOneWay: true };
          const link = await createField(host.id, {
            type: FieldType.Link,
            options: { ...linkOptions, relationship: Relationship.ManyMany },
          });
          await updateRecordByApi(host.id, host.records[0].id, link.id, [
            { id: source.records[0].id },
          ]);
          const lookup = await createField(host.id, {
            type,
            isLookup: true,
            lookupOptions: {
              foreignTableId: source.id,
              linkFieldId: link.id,
              lookupFieldId: targets[kind],
            },
          });
          const before = await getRecord(host.id, host.records[0].id);
          expect(before.fields[lookup.id]).toEqual(Array.isArray(value) ? value : [value]);

          await convertField(host.id, link.id, {
            type: FieldType.Link,
            options: { ...linkOptions, relationship: Relationship.ManyOne },
          });
          const after = await getRecord(host.id, host.records[0].id);
          expect(after.fields[lookup.id]).toEqual(value);
          const metadata = await app.get(PrismaService).field.findUniqueOrThrow({
            where: { id: lookup.id },
            select: { dbFieldType: true, isMultipleCellValue: true },
          });
          expect(metadata).toEqual({
            dbFieldType: storage,
            isMultipleCellValue: Array.isArray(value),
          });
          const original = await getRecord(source.id, source.records[0].id);
          expect(original.fields[targets[kind]]).toEqual(value);
        } finally {
          await permanentDeleteTable(baseId, host.id);
        }
      }
    );
  });
});
