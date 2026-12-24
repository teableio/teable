import type { INestApplication } from '@nestjs/common';
import type { IFieldRo, ILinkFieldOptions } from '@teable/core';
import { FieldKeyType, FieldType, Relationship } from '@teable/core';
import type { ITableFullVo } from '@teable/openapi';
import { axios } from '@teable/openapi';
import {
  convertField,
  createField,
  createRecords,
  createTable,
  deleteField,
  getFields,
  getRecords,
  initApp,
  permanentDeleteTable,
} from './utils/init-app';

/** A link works out where it is stored; names sent with the request make no difference. */
describe('Link storage names (e2e)', () => {
  const baseId = globalThis.testConfig.baseId;
  let app: INestApplication;
  let host: ITableFullVo;
  let foreign: ITableFullVo;
  let other: ITableFullVo;

  beforeAll(async () => {
    app = (await initApp()).app;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const newTable = (name: string) =>
      createTable(baseId, {
        name,
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Note', type: FieldType.SingleLineText, dbFieldName: 'note' },
        ],
        records: [{ fields: { Name: `${name} row`, Note: `${name} note` } }],
      });
    host = await newTable('host');
    foreign = await newTable('foreign');
    other = await newTable('other');
  });

  afterEach(async () => {
    for (const table of [host, foreign, other]) await permanentDeleteTable(baseId, table.id);
  });

  const linkOptions = (relationship: Relationship, isOneWay: boolean) => ({
    relationship,
    isOneWay,
    foreignTableId: foreign.id,
    lookupFieldId: foreign.fields[0].id,
    fkHostTableName: other.dbTableName,
    selfKeyName: 'note',
    foreignKeyName: '__id',
  });

  const expectOwnStorage = (options: ILinkFieldOptions) => {
    expect(options.fkHostTableName).not.toBe(other.dbTableName);
    for (const name of [options.selfKeyName, options.foreignKeyName]) {
      expect(name).toMatch(/^(__id|__fk_fld\w+|__fk_rad\w+)$/);
    }
  };

  const expectOtherUntouched = async () => {
    const { records } = await getRecords(other.id, { fieldKeyType: FieldKeyType.Name });
    expect(records.map((record) => record.fields)).toEqual([
      { Name: 'other row', Note: 'other note' },
    ]);
    expect(await getFields(other.id)).toHaveLength(2);
  };

  const expectLinkWorks = async (tableId: string, fieldId: string, isMultiple: boolean) => {
    const target = { id: foreign.records[0].id };
    const { records } = await createRecords(tableId, {
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [fieldId]: isMultiple ? [target] : target } }],
    });
    const linked = { ...target, title: 'foreign row' };
    expect(records[0].fields[fieldId]).toEqual(isMultiple ? [linked] : linked);
  };

  it.each([
    [Relationship.ManyMany, false],
    [Relationship.ManyMany, true],
    [Relationship.OneMany, false],
    [Relationship.OneMany, true],
    [Relationship.ManyOne, false],
    [Relationship.OneOne, true],
  ])('creates a %s link (one-way: %s) in its own storage', async (relationship, isOneWay) => {
    const link = await createField(host.id, {
      type: FieldType.Link,
      name: 'Link',
      options: linkOptions(relationship, isOneWay),
    } as IFieldRo);

    expectOwnStorage(link.options as ILinkFieldOptions);
    await expectLinkWorks(host.id, link.id, link.isMultipleCellValue === true);
    await deleteField(host.id, link.id);
    await expectOtherUntouched();
  });

  it('creates and converts links in their own storage', async () => {
    const options = linkOptions(Relationship.ManyMany, true);
    const table = await createTable(baseId, {
      name: 'with link',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Link', type: FieldType.Link, options } as IFieldRo,
      ],
      records: [],
    });
    expectOwnStorage(table.fields[1].options as ILinkFieldOptions);
    await expectLinkWorks(table.id, table.fields[1].id, true);
    await permanentDeleteTable(baseId, table.id);

    const converted = await convertField(host.id, host.fields[1].id, {
      type: FieldType.Link,
      options,
    } as IFieldRo);
    expectOwnStorage(converted.options as ILinkFieldOptions);
    await expectLinkWorks(host.id, converted.id, true);
    await deleteField(host.id, converted.id);
    await expectOtherUntouched();
  });

  it('creates links in their own storage through the v2 routes', async () => {
    const field = {
      type: 'link',
      name: 'Link',
      options: linkOptions(Relationship.ManyMany, true),
    };
    const created = await axios.post('/v2/tables/createField', {
      baseId,
      tableId: host.id,
      field,
    });
    expect(created.status).toBeLessThan(300);
    const link = (await getFields(host.id)).find(({ type }) => type === FieldType.Link)!;
    expectOwnStorage(link.options as ILinkFieldOptions);

    const withLink = await axios.post('/v2/tables/create', {
      baseId,
      name: 'v2 with link',
      fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }, field],
    });
    const tableId = withLink.data.data.table.id as string;
    const tableLink = (await getFields(tableId)).find(({ type }) => type === FieldType.Link)!;
    expectOwnStorage(tableLink.options as ILinkFieldOptions);
    await permanentDeleteTable(baseId, tableId);
    await deleteField(host.id, link.id);
    await expectOtherUntouched();
  });
});
