import { beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

let nextId = 0;

const createFieldId = () => {
  nextId += 1;
  return `fldreqempty${nextId.toString(36).padStart(8, '0')}`;
};

describe('v2 http form submit required field with an empty answer (e2e)', () => {
  let ctx: SharedTestContext;
  let tableId: string;
  let formId: string;

  const titleFieldId = createFieldId();
  const notesFieldId = createFieldId();
  const tagsFieldId = createFieldId();
  const agreedFieldId = createFieldId();
  const amountFieldId = createFieldId();

  const filled = (): Record<string, unknown> => ({
    [titleFieldId]: 'Title',
    [notesFieldId]: 'Notes',
    [tagsFieldId]: ['Red'],
    [agreedFieldId]: true,
    [amountFieldId]: 0,
  });

  const submit = async (fields: Record<string, unknown>) => {
    const response = await fetch(`${ctx.baseUrl}/tables/submitRecord`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tableId, formId, fields }),
    });
    return { status: response.status, body: await response.json() };
  };

  beforeAll(async () => {
    ctx = await getSharedTestContext();

    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'form-required-empty',
      fields: [
        { id: titleFieldId, type: 'singleLineText', name: 'Title', isPrimary: true },
        { id: notesFieldId, type: 'longText', name: 'Notes' },
        { id: tagsFieldId, type: 'multipleSelect', name: 'Tags', options: ['Red', 'Blue'] },
        { id: agreedFieldId, type: 'checkbox', name: 'Agreed' },
        { id: amountFieldId, type: 'number', name: 'Amount' },
      ],
      views: [
        { type: 'grid', name: 'Grid' },
        { type: 'form', name: 'Form' },
      ],
    });
    const formView = table.views.find((view) => view.type === 'form');
    if (!formView) throw new Error('Missing form view');
    tableId = table.id;
    formId = formView.id;

    const fieldIds = [titleFieldId, notesFieldId, tagsFieldId, agreedFieldId, amountFieldId];
    await ctx.testContainer.db
      .updateTable('view')
      .set({
        column_meta: JSON.stringify(
          Object.fromEntries(
            fieldIds.map((fieldId, order) => [fieldId, { order, visible: true, required: true }])
          )
        ),
      })
      .where('id', '=', formId)
      .execute();
  }, 30000);

  it.each([
    ['a multiple select that was cleared', () => tagsFieldId, []],
    ['an empty text', () => titleFieldId, ''],
    ['a long text of only spaces', () => notesFieldId, '   '],
  ] as const)('rejects %s and stores no record', async (_label, fieldId, value) => {
    const { status, body } = await submit({ ...filled(), [fieldId()]: value });

    expect(status).toBe(400);
    expect(body.error.code).toBe('view.required_fields_missing');
    expect(body.error.details).toEqual({ missingFieldIds: [fieldId()] });
    expect(await ctx.listRecords(tableId, { limit: 10 })).toHaveLength(0);
  });

  it('accepts zero and false as answers to required fields', async () => {
    const { status } = await submit({ ...filled(), [agreedFieldId]: false });

    expect(status).toBe(201);
    const records = await ctx.listRecords(tableId, { limit: 10 });
    expect(records).toHaveLength(1);
    expect(records[0]?.fields[amountFieldId]).toBe(0);
    expect(records[0]?.fields[titleFieldId]).toBe('Title');
  });
});
