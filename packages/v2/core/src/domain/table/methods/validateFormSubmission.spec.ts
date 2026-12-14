import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { BaseId } from '../../base/BaseId';
import { FieldId } from '../fields/FieldId';
import { FieldName } from '../fields/FieldName';
import { Table } from '../Table';
import { TableId } from '../TableId';
import { TableName } from '../TableName';
import { ViewColumnMeta } from '../views/ViewColumnMeta';
import { ViewProperties, type ViewPropertiesValue } from '../views/ViewProperties';
import { ViewType } from '../views/ViewType';
import { CloneViewVisitor } from '../views/visitors/CloneViewVisitor';

const createTestTable = () => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Form Validation Table')._unsafeUnwrap();
  const textFieldId = FieldId.create(`fld${'c'.repeat(16)}`)._unsafeUnwrap();
  const hiddenFieldId = FieldId.create(`fld${'d'.repeat(16)}`)._unsafeUnwrap();
  const computedFieldId = FieldId.create(`fld${'e'.repeat(16)}`)._unsafeUnwrap();

  const builder = Table.builder().withBaseId(baseId).withId(tableId).withName(tableName);
  builder
    .field()
    .singleLineText()
    .withId(textFieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .button()
    .withId(hiddenFieldId)
    .withName(FieldName.create('Hidden Button')._unsafeUnwrap())
    .done();
  builder
    .field()
    .createdBy()
    .withId(computedFieldId)
    .withName(FieldName.create('Creator')._unsafeUnwrap())
    .done();
  builder.view().defaultGrid().done();
  builder.view().form().defaultName().done();

  const table = builder.build()._unsafeUnwrap();
  const gridView = table.views().find((view) => view.type().equals(ViewType.grid()));
  const formView = table.views().find((view) => view.type().equals(ViewType.form()));

  if (!gridView || !formView) {
    throw new Error('Expected both grid and form views');
  }

  return {
    table,
    textFieldId: textFieldId.toString(),
    hiddenFieldId: hiddenFieldId.toString(),
    computedFieldId: computedFieldId.toString(),
    gridViewId: gridView.id().toString(),
    formViewId: formView.id().toString(),
  };
};

const withFormRequiredFields = (
  table: Table,
  formViewId: string,
  requiredFieldIds: ReadonlyArray<string>
): Table => {
  const nextViews = table.views().map((view) => {
    const clone = view.accept(new CloneViewVisitor())._unsafeUnwrap();
    const columnMeta = view.columnMeta()._unsafeUnwrap().toDto();

    if (view.id().toString() === formViewId) {
      for (const fieldId of requiredFieldIds) {
        const previous = columnMeta[fieldId] ?? {};
        columnMeta[fieldId] = {
          ...previous,
          visible: true,
          required: true,
        };
      }
    }

    clone.setColumnMeta(ViewColumnMeta.create(columnMeta)._unsafeUnwrap())._unsafeUnwrap();
    clone.setQueryDefaults(view.queryDefaults()._unsafeUnwrap())._unsafeUnwrap();
    return clone;
  });

  return Table.rehydrate({
    id: table.id(),
    baseId: table.baseId(),
    name: table.name(),
    fields: table.getFields(),
    views: nextViews,
    primaryFieldId: table.primaryFieldId(),
  })._unsafeUnwrap();
};

const withSharedForm = (
  table: Table,
  formViewId: string,
  properties: ViewPropertiesValue,
  columnMeta: Record<string, { visible?: boolean; required?: boolean }> = {}
): Table => {
  const views = table.views().map((view) => {
    if (view.id().toString() !== formViewId) return view;
    const clone = view
      .accept(
        new CloneViewVisitor({ properties: ViewProperties.create(properties)._unsafeUnwrap() })
      )
      ._unsafeUnwrap();
    clone
      .setColumnMeta(
        ViewColumnMeta.create({
          ...view.columnMeta()._unsafeUnwrap().toDto(),
          ...columnMeta,
        })._unsafeUnwrap()
      )
      ._unsafeUnwrap();
    clone.setQueryDefaults(view.queryDefaults()._unsafeUnwrap())._unsafeUnwrap();
    return clone;
  });
  return Table.rehydrate({
    id: table.id(),
    baseId: table.baseId(),
    name: table.name(),
    fields: table.getFields(),
    views,
    primaryFieldId: table.primaryFieldId(),
  })._unsafeUnwrap();
};

describe('Table.validateFormSubmission', () => {
  it('accepts hidden fields only for the matching enabled share with stored permission', () => {
    const { table, formViewId, hiddenFieldId } = createTestTable();
    const shareId = randomUUID();
    const shared = withSharedForm(table, formViewId, {
      enableShare: true,
      shareId,
      shareMeta: { includeHiddenField: true },
    });
    const fields = new Map([[hiddenFieldId, 'shared input']]);

    expect(shared.validateFormSubmission(formViewId, fields, shareId).isOk()).toBe(true);
    expect(shared.validateFormSubmission(formViewId, fields)._unsafeUnwrapErr().code).toBe(
      'view.hidden_fields_submission_not_allowed'
    );
    expect(
      shared.validateFormSubmission(formViewId, fields, randomUUID())._unsafeUnwrapErr().code
    ).toBe('view.hidden_fields_submission_not_allowed');
  });

  it.each([
    { enableShare: false, shareMeta: { includeHiddenField: true } },
    { shareMeta: { includeHiddenField: true } },
    { enableShare: true, shareMeta: { includeHiddenField: false } },
    { enableShare: true, shareMeta: {} },
    { enableShare: true },
  ])('does not expand hidden access for share state %j', (properties) => {
    const { table, formViewId, hiddenFieldId } = createTestTable();
    const shareId = randomUUID();
    const shared = withSharedForm(table, formViewId, { ...properties, shareId });

    const result = shared.validateFormSubmission(
      formViewId,
      new Map([[hiddenFieldId, 'blocked']]),
      shareId
    );

    expect(result._unsafeUnwrapErr().code).toBe('view.hidden_fields_submission_not_allowed');
  });

  it('rejects hidden input when the persisted share identity is missing', () => {
    const { table, formViewId, hiddenFieldId } = createTestTable();
    const shared = withSharedForm(table, formViewId, {
      enableShare: true,
      shareMeta: { includeHiddenField: true },
    });

    const result = shared.validateFormSubmission(
      formViewId,
      new Map([[hiddenFieldId, 'blocked']]),
      randomUUID()
    );

    expect(result._unsafeUnwrapErr().code).toBe('view.hidden_fields_submission_not_allowed');
  });

  it('rejects unknown field IDs even for an authorized share', () => {
    const { table, formViewId } = createTestTable();
    const shareId = randomUUID();
    const shared = withSharedForm(table, formViewId, {
      enableShare: true,
      shareId,
      shareMeta: { includeHiddenField: true },
    });

    const result = shared.validateFormSubmission(
      formViewId,
      new Map([[`fld${'z'.repeat(16)}`, 'unknown']]),
      shareId
    );

    expect(result._unsafeUnwrapErr().code).toBe('view.hidden_fields_submission_not_allowed');
  });

  it('keeps required validation visible-only when hidden fields are authorized', () => {
    const { table, formViewId, textFieldId, hiddenFieldId } = createTestTable();
    const shareId = randomUUID();
    const required = withFormRequiredFields(table, formViewId, [textFieldId]);
    const shared = withSharedForm(
      required,
      formViewId,
      { enableShare: true, shareId, shareMeta: { includeHiddenField: true } },
      { [hiddenFieldId]: { visible: false, required: true } }
    );

    expect(
      shared
        .validateFormSubmission(formViewId, new Map([[textFieldId, 'provided']]), shareId)
        .isOk()
    ).toBe(true);
    expect(
      shared.validateFormSubmission(formViewId, new Map(), shareId)._unsafeUnwrapErr().details
    ).toEqual({ missingFieldIds: [textFieldId] });
  });

  it('passes for form view with visible fields only', () => {
    const { table, textFieldId, formViewId } = createTestTable();

    const result = table.validateFormSubmission(
      formViewId,
      new Map([[textFieldId, 'submitted from form']])
    );

    expect(result.isOk()).toBe(true);
  });

  it('fails when view is not form type', () => {
    const { table, textFieldId, gridViewId } = createTestTable();

    const result = table.validateFormSubmission(gridViewId, new Map([[textFieldId, 'invalid']]));
    const error = result._unsafeUnwrapErr();

    expect(error.tags).toContain('forbidden');
    expect(error.code).toBe('view.type_not_form');
  });

  it('fails when submitted field is hidden in form view', () => {
    const { table, hiddenFieldId, formViewId } = createTestTable();

    const result = table.validateFormSubmission(formViewId, new Map([[hiddenFieldId, 'hidden']]));
    const error = result._unsafeUnwrapErr();

    expect(error.tags).toContain('forbidden');
    expect(error.code).toBe('view.hidden_fields_submission_not_allowed');
  });

  it('fails when required form field is missing', () => {
    const { table, textFieldId, formViewId } = createTestTable();
    const tableWithRequiredField = withFormRequiredFields(table, formViewId, [textFieldId]);

    const result = tableWithRequiredField.validateFormSubmission(formViewId, new Map());
    const error = result._unsafeUnwrapErr();

    expect(error.tags).toContain('validation');
    expect(error.code).toBe('view.required_fields_missing');
    expect(error.details).toEqual({
      missingFieldIds: [textFieldId],
    });
  });

  it('passes when required form field is provided', () => {
    const { table, textFieldId, formViewId } = createTestTable();
    const tableWithRequiredField = withFormRequiredFields(table, formViewId, [textFieldId]);

    const result = tableWithRequiredField.validateFormSubmission(
      formViewId,
      new Map([[textFieldId, 'provided']])
    );

    expect(result.isOk()).toBe(true);
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['only spaces', ' \n\t '],
    ['an empty list', []],
  ])('fails when a required form field is submitted as %s', (_label, cleared) => {
    const { table, textFieldId, formViewId } = createTestTable();
    const tableWithRequiredField = withFormRequiredFields(table, formViewId, [textFieldId]);

    const error = tableWithRequiredField
      .validateFormSubmission(formViewId, new Map<string, unknown>([[textFieldId, cleared]]))
      ._unsafeUnwrapErr();

    expect(error.code).toBe('view.required_fields_missing');
    expect(error.details).toEqual({ missingFieldIds: [textFieldId] });
  });

  it.each([
    ['zero', 0],
    ['false', false],
    ['a list with an item', ['item']],
    ['a text with surrounding spaces', ' text '],
  ])('takes %s as an answer to a required form field', (_label, value) => {
    const { table, textFieldId, formViewId } = createTestTable();
    const tableWithRequiredField = withFormRequiredFields(table, formViewId, [textFieldId]);

    const result = tableWithRequiredField.validateFormSubmission(
      formViewId,
      new Map<string, unknown>([[textFieldId, value]])
    );

    expect(result.isOk()).toBe(true);
  });

  it('passes when a stale required form field is computed', () => {
    const { table, computedFieldId, formViewId } = createTestTable();
    const tableWithRequiredComputedField = withFormRequiredFields(table, formViewId, [
      computedFieldId,
    ]);

    const result = tableWithRequiredComputedField.validateFormSubmission(formViewId, new Map());

    expect(result.isOk()).toBe(true);
  });
});
