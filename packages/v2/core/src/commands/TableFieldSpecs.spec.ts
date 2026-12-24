import { tableI18nKeys } from '@teable/i18n-keys';
import { describe, expect, it } from 'vitest';

import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { ConditionalLookupField } from '../domain/table/fields/types/ConditionalLookupField';
import type { LinkField } from '../domain/table/fields/types/LinkField';
import { UserField } from '../domain/table/fields/types/UserField';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { IExecutionContext } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import {
  collectForeignTableReferences,
  parseTableFieldSpec,
  resolveTableFieldInputName,
  resolveTableFieldInputs,
} from './TableFieldSpecs';

type FieldInput = Parameters<typeof resolveTableFieldInputs>[0][number];

const createContextWithSelectOptionLimit = (maxChoicesPerField: number): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
  config: {
    tableLimits: {
      fieldOptions: {
        maxSelectChoices: maxChoicesPerField,
      },
    },
  },
});

const parseSpec = (field: FieldInput, executionContext?: IExecutionContext) => {
  return resolveTableFieldInputs([field], []).andThen((resolved) =>
    parseTableFieldSpec(resolved[0]!, { isPrimary: false, executionContext })
  );
};

describe('TableFieldSpecs', () => {
  it('gives fields that share a name the next free one', () => {
    const large = 'Total 9007199254740992';
    const names = ['Name', ' Name ', 'Name', undefined, 'Label', large, large];

    const resolved = resolveTableFieldInputs(
      names.map((name) => ({ type: 'singleLineText' as const, name })),
      ['Name']
    )._unsafeUnwrap();

    expect(resolved.map(({ name }) => name)).toEqual([
      'Name 2',
      'Name 3',
      'Name 4',
      'Label',
      'Label 2',
      large,
      `${large} 2`,
    ]);
  });

  it('generates unique default names', () => {
    const resolved = resolveTableFieldInputName({ type: 'number' }, ['Number'])._unsafeUnwrap();
    expect(resolved.name).toBe('Number 2');
  });

  it('uses $t for default names when provided', () => {
    const t: NonNullable<IExecutionContext['$t']> = (key, options) =>
      options ? `${key}:${JSON.stringify(options)}` : key;

    const selectName = resolveTableFieldInputName({ type: 'singleSelect' }, [], {
      t,
    })._unsafeUnwrap().name;
    expect(selectName).toBe(tableI18nKeys.field.default.singleSelect.title);

    const autoNumberName = resolveTableFieldInputName({ type: 'autoNumber' }, [], {
      t,
    })._unsafeUnwrap().name;
    expect(autoNumberName).toBe(tableI18nKeys.field.default.autoNumber.title);
  });

  it('uses $t and foreign table data for derived default names when available', () => {
    const t: NonNullable<IExecutionContext['$t']> = (key, options) =>
      options ? `${key}:${JSON.stringify(options)}` : key;

    const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
    const hostTableId = TableId.create(`tbl${'h'.repeat(16)}`)._unsafeUnwrap();
    const foreignTableId = TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap();
    const linkFieldId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
    const lookupFieldId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();

    const foreignTable = (() => {
      const builder = Table.builder()
        .withBaseId(baseId)
        .withId(foreignTableId)
        .withName(TableName.create('Projects')._unsafeUnwrap());
      builder
        .field()
        .singleLineText()
        .withId(lookupFieldId)
        .withName(FieldName.create('Project Name')._unsafeUnwrap())
        .primary()
        .done();
      builder.view().defaultGrid().done();
      return builder.build()._unsafeUnwrap();
    })();

    const hostTable = (() => {
      const builder = Table.builder()
        .withBaseId(baseId)
        .withId(hostTableId)
        .withName(TableName.create('Host')._unsafeUnwrap());
      builder
        .field()
        .singleLineText()
        .withId(linkFieldId)
        .withName(FieldName.create('My Link')._unsafeUnwrap())
        .primary()
        .done();
      builder.view().defaultGrid().done();
      return builder.build()._unsafeUnwrap();
    })();

    const lookupName = resolveTableFieldInputName(
      {
        type: 'lookup',
        options: {
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: lookupFieldId.toString(),
          linkFieldId: linkFieldId.toString(),
        },
      },
      [],
      { t, hostTable, foreignTables: [foreignTable] }
    )._unsafeUnwrap().name;
    expect(lookupName).toBe(
      `${tableI18nKeys.field.default.lookup.title}:${JSON.stringify({
        lookupFieldName: 'Project Name',
        linkFieldName: 'My Link',
      })}`
    );

    const rollupName = resolveTableFieldInputName(
      {
        type: 'rollup',
        options: { expression: 'count({values})' },
        config: {
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: lookupFieldId.toString(),
          linkFieldId: linkFieldId.toString(),
        },
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      [],
      { t, hostTable, foreignTables: [foreignTable] }
    )._unsafeUnwrap().name;
    expect(rollupName).toBe(
      `${tableI18nKeys.field.default.rollup.title}:${JSON.stringify({
        lookupFieldName: 'Project Name',
        linkFieldName: 'My Link',
      })}`
    );

    const conditionalLookupName = resolveTableFieldInputName(
      {
        type: 'conditionalLookup',
        options: {
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: lookupFieldId.toString(),
          condition: { filter: { conjunction: 'and', filterSet: [] } },
        },
      },
      [],
      { t, hostTable, foreignTables: [foreignTable] }
    )._unsafeUnwrap().name;
    expect(conditionalLookupName).toBe(
      `${tableI18nKeys.field.default.conditionalLookup.title}:${JSON.stringify({
        lookupFieldName: 'Project Name',
        tableName: 'Projects',
      })}`
    );

    const conditionalRollupName = resolveTableFieldInputName(
      {
        type: 'conditionalRollup',
        options: { expression: 'sum({values})' },
        config: {
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: lookupFieldId.toString(),
          condition: { filter: { conjunction: 'and', filterSet: [] } },
        },
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      [],
      { t, hostTable, foreignTables: [foreignTable] }
    )._unsafeUnwrap().name;
    expect(conditionalRollupName).toBe(
      `${tableI18nKeys.field.default.conditionalRollup.title}:${JSON.stringify({
        lookupFieldName: 'Project Name',
        tableName: 'Projects',
      })}`
    );

    const linkName = resolveTableFieldInputName(
      {
        type: 'link',
        options: {
          relationship: 'oneMany',
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: lookupFieldId.toString(),
        },
      },
      [],
      { t, hostTable, foreignTables: [foreignTable] }
    )._unsafeUnwrap().name;
    expect(linkName).toBe('Projects');
  });

  it('parses field specs across types', () => {
    const primaryFieldId = `fld${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;

    const cases: FieldInput[] = [
      { type: 'singleLineText', name: 'Text' },
      { type: 'longText', name: 'Notes' },
      { type: 'number', name: 'Amount' },
      { type: 'rating', name: 'Rating' },
      { type: 'formula', name: 'Calc', options: { expression: '1+1' } },
      {
        type: 'rollup',
        name: 'Rollup',
        options: { expression: 'count({values})' },
        config: {
          linkFieldId: primaryFieldId,
          foreignTableId,
          lookupFieldId: primaryFieldId,
        },
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      { type: 'singleSelect', name: 'Status', options: ['Todo', 'Done'] },
      { type: 'multipleSelect', name: 'Tags', options: ['A', 'B'] },
      { type: 'checkbox', name: 'Flag' },
      { type: 'attachment', name: 'Files' },
      { type: 'date', name: 'Date' },
      { type: 'createdTime', name: 'Created' },
      { type: 'lastModifiedTime', name: 'Updated' },
      { type: 'user', name: 'Owner', options: { isMultiple: true } },
      { type: 'createdBy', name: 'Creator' },
      { type: 'lastModifiedBy', name: 'Editor' },
      { type: 'autoNumber', name: 'Auto' },
      { type: 'button', name: 'Action', options: { label: 'Run' } },
      {
        type: 'link',
        name: 'Link',
        options: {
          relationship: 'oneMany',
          foreignTableId,
          lookupFieldId: primaryFieldId,
        },
      },
      {
        type: 'lookup',
        name: 'Lookup',
        options: {
          linkFieldId: primaryFieldId,
          foreignTableId,
          lookupFieldId: primaryFieldId,
        },
      },
      {
        type: 'conditionalLookup',
        name: 'Conditional Lookup',
        options: {
          foreignTableId,
          lookupFieldId: primaryFieldId,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: primaryFieldId, operator: 'is', value: 'x' }],
            },
          },
        },
      },
      {
        type: 'conditionalRollup',
        name: 'Conditional Rollup',
        options: { expression: 'sum({values})' },
        config: {
          foreignTableId,
          lookupFieldId: primaryFieldId,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: primaryFieldId, operator: 'is', value: 'x' }],
            },
          },
        },
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];

    for (const input of cases) {
      const specResult = parseSpec(input);
      if (specResult.isErr()) {
        throw new Error(`Failed to parse field type ${input.type}: ${specResult.error.message}`);
      }
      const spec = specResult.value;
      const builder = Table.builder()
        .withBaseId(BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap())
        .withName(TableName.create('Spec')._unsafeUnwrap());
      builder
        .field()
        .singleLineText()
        .withName(FieldName.create('Title')._unsafeUnwrap())
        .primary()
        .done();
      builder.view().defaultGrid().done();
      spec.applyTo(builder);
      expect(builder.build().isOk()).toBe(true);
    }
  });

  it('defaults an omitted user shouldNotify to false and keeps an explicit true T7864', () => {
    const omittedResult = parseSpec({ type: 'user', name: '负责人' });
    if (omittedResult.isErr()) throw new Error(JSON.stringify(omittedResult.error));
    const omitted = omittedResult.value;
    const omittedFieldResult = omitted.createField();
    if (omittedFieldResult.isErr()) throw new Error(JSON.stringify(omittedFieldResult.error));
    const omittedField = omittedFieldResult.value;
    expect(omittedField).toBeInstanceOf(UserField);
    expect((omittedField as UserField).notification().toBoolean()).toBe(false);

    const builder = Table.builder()
      .withBaseId(BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap())
      .withName(TableName.create('Notify')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();
    omitted.applyTo(builder);
    const builtResult = builder.build();
    if (builtResult.isErr()) throw new Error(`build ${JSON.stringify(builtResult.error)}`);
    const built = builtResult.value
      .getFields()
      .find((field) => field.name().toString() === '负责人');
    expect(built).toBeInstanceOf(UserField);
    expect((built as UserField).notification().toBoolean()).toBe(false);

    const explicitResult = parseSpec({
      type: 'user',
      name: '负责人',
      options: { shouldNotify: true },
    });
    if (explicitResult.isErr()) throw new Error(`explicit ${JSON.stringify(explicitResult.error)}`);
    const explicitFieldResult = explicitResult.value.createField();
    if (explicitFieldResult.isErr())
      throw new Error(`explicit field ${JSON.stringify(explicitFieldResult.error)}`);
    expect((explicitFieldResult.value as UserField).notification().toBoolean()).toBe(true);
  });

  it('preserves conditional lookup inner options patch in create spec', () => {
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const lookupFieldId = `fld${'a'.repeat(16)}`;

    const specResult = parseSpec({
      type: 'conditionalLookup',
      name: 'Conditional Currency',
      options: {
        foreignTableId,
        lookupFieldId,
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: lookupFieldId, operator: 'is', value: 'active' }],
          },
        },
      },
      innerOptions: {
        formatting: {
          type: 'currency',
          precision: 1,
          symbol: '¥',
        },
      },
    });

    expect(specResult.isOk()).toBe(true);
    const fieldResult = specResult._unsafeUnwrap().createField();
    expect(fieldResult.isOk()).toBe(true);
    const field = fieldResult._unsafeUnwrap();
    expect(field).toBeInstanceOf(ConditionalLookupField);
    expect((field as ConditionalLookupField).innerOptionsPatch()).toEqual({
      formatting: {
        type: 'currency',
        precision: 1,
        symbol: '¥',
      },
    });
  });

  it('collects foreign table references from specs', () => {
    const linkSpec = parseSpec({
      type: 'link',
      name: 'Link',
      options: {
        relationship: 'oneMany',
        foreignTableId: `tbl${'d'.repeat(16)}`,
        lookupFieldId: `fld${'e'.repeat(16)}`,
      },
    })._unsafeUnwrap();
    const lookupSpec = parseSpec({
      type: 'lookup',
      name: 'Lookup',
      options: {
        linkFieldId: `fld${'f'.repeat(16)}`,
        foreignTableId: `tbl${'d'.repeat(16)}`,
        lookupFieldId: `fld${'e'.repeat(16)}`,
      },
    })._unsafeUnwrap();

    const references = collectForeignTableReferences([linkSpec, lookupSpec])._unsafeUnwrap();
    expect(references).toHaveLength(1);
    expect(references[0]?.foreignTableId.toString()).toBe(`tbl${'d'.repeat(16)}`);
  });

  it('creates new field ids when missing', () => {
    const spec = parseSpec({ type: 'singleLineText', name: 'New Field' })._unsafeUnwrap();
    const field = spec.createField()._unsafeUnwrap();
    expect(field.id()).toBeInstanceOf(FieldId);
  });

  it('preserves dbFieldName when creating field from spec', () => {
    const spec = parseSpec({
      type: 'singleLineText',
      name: 'Custom Column',
      dbFieldName: 'custom_column',
    })._unsafeUnwrap();

    const field = spec.createField()._unsafeUnwrap();

    expect(
      field
        .dbFieldName()
        .andThen((dbFieldName) => dbFieldName.value())
        ._unsafeUnwrap()
    ).toBe('custom_column');
  });

  it('rejects manual select field creation when options exceed configured max', () => {
    const specResult = parseSpec(
      {
        type: 'singleSelect',
        name: 'Status',
        options: ['Todo', 'Doing', 'Done'],
      },
      createContextWithSelectOptionLimit(2)
    );

    expect(specResult.isErr()).toBe(true);
    expect(specResult._unsafeUnwrapErr().code).toBe('validation.field.select_options_limit');
  });

  it('applies aiConfig when creating field from spec', () => {
    const aiConfig = {
      type: 'summary',
      modelKey: 'openai@gpt-4o@gpt',
      sourceFieldId: `fld${'z'.repeat(16)}`,
    };

    const spec = parseSpec({
      type: 'singleLineText',
      name: 'AI Text',
      aiConfig,
    })._unsafeUnwrap();

    const field = spec
      .createField({
        baseId: BaseId.create(`bse${'e'.repeat(16)}`)._unsafeUnwrap(),
        tableId: TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap(),
      })
      ._unsafeUnwrap();

    expect(field.aiConfig()).toEqual(aiConfig);
  });

  it('rejects aiConfig on field types that do not support it', () => {
    const specResult = parseSpec({
      type: 'checkbox',
      name: 'Done',
      aiConfig: {
        type: 'summary',
        modelKey: 'openai@gpt-4o@gpt',
        sourceFieldId: `fld${'z'.repeat(16)}`,
      },
    });

    expect(specResult.isErr()).toBe(true);
    expect(specResult._unsafeUnwrapErr().message).toMatch(/aiConfig/);
  });

  it('rejects aiConfig whose action type does not match the field type', () => {
    const specResult = parseSpec({
      type: 'attachment',
      name: 'Images',
      aiConfig: {
        type: 'summary',
        modelKey: 'openai@gpt-4o@gpt',
        sourceFieldId: `fld${'z'.repeat(16)}`,
      },
    });

    expect(specResult.isErr()).toBe(true);
    expect(specResult._unsafeUnwrapErr().message).toMatch(/aiConfig/i);
  });

  it('rehydrates legacy aiConfig only through the explicit trusted mode', () => {
    const input = {
      type: 'checkbox' as const,
      name: 'Legacy AI Drift',
      aiConfig: {
        type: 'summary',
        modelKey: 'openai@gpt-4o@gpt',
        sourceFieldId: `fld${'z'.repeat(16)}`,
      },
    };
    const resolved = resolveTableFieldInputs([input], [])._unsafeUnwrap()[0]!;

    expect(parseTableFieldSpec(resolved, { isPrimary: false }).isErr()).toBe(true);

    const trustedSpec = parseTableFieldSpec(resolved, {
      isPrimary: false,
      aiConfigMode: 'trustedRehydrate',
    })._unsafeUnwrap();
    const field = trustedSpec
      .createField({
        baseId: BaseId.create(`bse${'e'.repeat(16)}`)._unsafeUnwrap(),
        tableId: TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap(),
      })
      ._unsafeUnwrap();

    expect(field.aiConfig()).toEqual(input.aiConfig);
  });

  describe('link storage names', () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'b'.repeat(16)}`;
    const foreignTableId = `tbl${'c'.repeat(16)}`;
    const fieldId = `fld${'d'.repeat(16)}`;
    const symmetricFieldId = `fld${'e'.repeat(16)}`;
    const fromInput = {
      fkHostTableName: `${baseId}.from_input`,
      selfKeyName: 'self_from_input',
      foreignKeyName: 'foreign_from_input',
    };

    const storageOf = (
      options: { relationship: 'manyMany' | 'manyOne' | 'oneMany' | 'oneOne'; isOneWay?: boolean },
      parseOptions: Partial<Parameters<typeof parseTableFieldSpec>[1]> = {}
    ) => {
      const input: FieldInput = {
        type: 'link',
        id: fieldId,
        name: 'Link',
        options: {
          ...options,
          foreignTableId,
          lookupFieldId: `fld${'f'.repeat(16)}`,
          symmetricFieldId,
          ...fromInput,
        },
      };
      const resolved = resolveTableFieldInputs([input], [])._unsafeUnwrap()[0]!;
      const field = parseTableFieldSpec(resolved, { isPrimary: false, ...parseOptions })
        ._unsafeUnwrap()
        .createField({
          baseId: BaseId.create(baseId)._unsafeUnwrap(),
          tableId: TableId.create(tableId)._unsafeUnwrap(),
        })
        ._unsafeUnwrap() as LinkField;
      return {
        fkHostTableName: field.fkHostTableNameString()._unsafeUnwrap(),
        selfKeyName: field.selfKeyNameString()._unsafeUnwrap(),
        foreignKeyName: field.foreignKeyNameString()._unsafeUnwrap(),
      };
    };
    const junction = {
      fkHostTableName: `${baseId}.junction_${fieldId}_${symmetricFieldId}`,
      selfKeyName: `__fk_${symmetricFieldId}`,
      foreignKeyName: `__fk_${fieldId}`,
    };
    const ownColumn = {
      fkHostTableName: `${baseId}.${tableId}`,
      selfKeyName: '__id',
      foreignKeyName: `__fk_${fieldId}`,
    };
    const foreignColumn = {
      fkHostTableName: `${baseId}.${foreignTableId}`,
      selfKeyName: `__fk_${symmetricFieldId}`,
      foreignKeyName: '__id',
    };

    it.each([
      [{ relationship: 'manyMany' }, junction],
      [{ relationship: 'manyMany', isOneWay: true }, junction],
      [{ relationship: 'oneMany', isOneWay: true }, junction],
      [{ relationship: 'oneMany' }, foreignColumn],
      [{ relationship: 'manyOne' }, ownColumn],
      [{ relationship: 'oneOne' }, ownColumn],
      [{ relationship: 'oneOne', isOneWay: true }, ownColumn],
    ] as const)('works them out for %o and ignores the input', (options, expected) => {
      expect(storageOf(options)).toEqual(expected);
    });

    it('keeps the ones of a stored snapshot', () => {
      const link = { relationship: 'manyMany' } as const;
      expect(storageOf(link, { linkStorageMode: 'trustedRehydrate' })).toEqual(fromInput);
      for (const mode of ['undo', 'redo'] as const) {
        const executionContext = { ...createContextWithSelectOptionLimit(10), undoRedo: { mode } };
        expect(storageOf(link, { executionContext })).toEqual(fromInput);
      }
      const executionContext: IExecutionContext = {
        ...createContextWithSelectOptionLimit(10),
        undoRedo: { mode: 'normal' },
      };
      expect(storageOf(link, { executionContext })).toEqual(junction);
    });
  });
});
