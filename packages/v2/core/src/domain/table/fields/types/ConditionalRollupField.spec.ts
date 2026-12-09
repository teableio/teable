import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { BaseId } from '../../../base/BaseId';
import { UpdateSingleSelectOptionsSpec } from '../../specs/field-updates/UpdateSingleSelectOptionsSpec';
import { TableUpdateFieldHasErrorSpec } from '../../specs/TableUpdateFieldHasErrorSpec';
import { TableUpdateFieldTypeSpec } from '../../specs/TableUpdateFieldTypeSpec';
import { Table } from '../../Table';
import { TableId } from '../../TableId';
import { TableName } from '../../TableName';
import { DbFieldName } from '../DbFieldName';
import { FieldId } from '../FieldId';
import { FieldName } from '../FieldName';
import { CellValueMultiplicity } from './CellValueMultiplicity';
import { CellValueType } from './CellValueType';
import { ConditionalRollupConfig } from './ConditionalRollupConfig';
import { ConditionalRollupField } from './ConditionalRollupField';
import { FieldHasError } from './FieldHasError';
import { LongTextField } from './LongTextField';
import { NumberField } from './NumberField';
import { RollupExpression } from './RollupExpression';
import { SelectOption } from './SelectOption';
import { SingleLineTextField } from './SingleLineTextField';
import { SingleSelectField } from './SingleSelectField';

const createFieldId = (seed: string) => FieldId.create(`fld${seed.repeat(16)}`)._unsafeUnwrap();
const createTableId = (seed: string) => TableId.create(`tbl${seed.repeat(16)}`)._unsafeUnwrap();
const createBaseId = (seed: string) => BaseId.create(`bse${seed.repeat(16)}`)._unsafeUnwrap();

const createConditionalRollupField = (statusFieldId: FieldId) => {
  const config = ConditionalRollupConfig.create({
    foreignTableId: createTableId('a').toString(),
    lookupFieldId: createFieldId('b').toString(),
    condition: {
      filter: {
        conjunction: 'and',
        filterSet: [{ fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' }],
      },
    },
  })._unsafeUnwrap();

  return ConditionalRollupField.createPending({
    id: createFieldId('c'),
    name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
    config,
    expression: RollupExpression.default(),
    resultType: {
      cellValueType: CellValueType.number(),
      isMultipleCellValue: CellValueMultiplicity.single(),
    },
  })._unsafeUnwrap();
};

describe('ConditionalRollupConfig.create', () => {
  it('accepts config with a valid filter', () => {
    const result = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: createFieldId('b').toString(),
      condition: {
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: createFieldId('f').toString(), operator: 'is', value: 'Active' }],
        },
      },
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().condition().hasFilter()).toBe(true);
  });

  it('accepts config without a filter (V1 compatibility)', () => {
    const result = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: createFieldId('b').toString(),
      condition: {
        filter: null,
      },
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().condition().hasFilter()).toBe(false);
  });

  it('accepts config with undefined filter (V1 DB deserialization)', () => {
    const result = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: createFieldId('b').toString(),
      condition: {
        filter: undefined,
      },
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().condition().hasFilter()).toBe(false);
  });

  it('accepts config with empty condition object', () => {
    const result = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: createFieldId('b').toString(),
      condition: {},
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().condition().hasFilter()).toBe(false);
  });

  it('rejects config with missing foreignTableId', () => {
    const result = ConditionalRollupConfig.create({
      foreignTableId: '',
      lookupFieldId: createFieldId('b').toString(),
      condition: { filter: null },
    });
    expect(result.isErr()).toBe(true);
  });

  it('rejects config with missing lookupFieldId', () => {
    const result = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: '',
      condition: { filter: null },
    });
    expect(result.isErr()).toBe(true);
  });

  it('round-trips optional cross-base id (T7064)', () => {
    const baseId = createBaseId('x').toString();
    const result = ConditionalRollupConfig.create({
      baseId,
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: createFieldId('b').toString(),
      condition: { filter: null },
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().toDto().baseId).toBe(baseId);
    expect(result._unsafeUnwrap().baseId()?.toString()).toBe(baseId);
  });
});

describe('ConditionalRollupField ordering normalization', () => {
  it.each([
    ['sum({values})', false],
    ['average({values})', false],
    ['countall({values})', false],
    ['min({values})', false],
    ['max({values})', false],
    ['array_compact({values})', true],
    ['array_unique({values})', true],
    ['array_join({values})', true],
    ['concatenate({values})', true],
  ] as const)('normalizes ordering for %s on both creation paths', (rawExpression, ordered) => {
    const valuesField = NumberField.create({
      id: createFieldId('v'),
      name: FieldName.create('Amount')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const config = ConditionalRollupConfig.create({
      baseId: createBaseId('x').toString(),
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: valuesField.id().toString(),
      condition: {
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: valuesField.id().toString(), operator: 'isGreater', value: 0 }],
        },
        sort: { fieldId: valuesField.id().toString(), order: 'desc' },
        limit: 1,
      },
    })._unsafeUnwrap();
    const params = {
      id: createFieldId('r'),
      name: FieldName.create('Total')._unsafeUnwrap(),
      expression: RollupExpression.create(rawExpression)._unsafeUnwrap(),
      config,
    };
    const fields = [
      ConditionalRollupField.create({ ...params, valuesField })._unsafeUnwrap(),
      ConditionalRollupField.createPending(params)._unsafeUnwrap(),
    ];
    for (const field of fields) {
      expect(field.configDto()).toEqual({
        ...config.toDto(),
        condition: ordered
          ? config.condition().toDto()
          : { filter: config.condition().toDto().filter },
      });
    }
    expect(config.condition().hasSort()).toBe(true);
    expect(config.condition().limit()).toBe(1);
  });
});

describe('ConditionalRollupField without filter', () => {
  it('creates a pending field with no-filter config', () => {
    const config = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: createFieldId('b').toString(),
      condition: { filter: null },
    })._unsafeUnwrap();

    const result = ConditionalRollupField.createPending({
      id: createFieldId('g'),
      name: FieldName.create('No Filter Rollup')._unsafeUnwrap(),
      config,
      expression: RollupExpression.default(),
    });
    expect(result.isOk()).toBe(true);
    const field = result._unsafeUnwrap();
    expect(field.type().toString()).toBe('conditionalRollup');
    expect(field.config().condition().hasFilter()).toBe(false);
    expect(field.lookupFieldId().toString()).toBe(createFieldId('b').toString());
  });
});

describe('ConditionalRollupField.onDependencyUpdated', () => {
  it('emits field type update when lookup target is type-converted compatibly', () => {
    const lookupFieldId = createFieldId('f');
    const statusFieldId = createFieldId('g');
    const valuesField = SingleLineTextField.create({
      id: lookupFieldId,
      name: FieldName.create('Task')._unsafeUnwrap(),
    })._unsafeUnwrap();

    const conditionalRollup = ConditionalRollupField.create({
      id: createFieldId('h'),
      name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
      config: ConditionalRollupConfig.create({
        foreignTableId: createTableId('i').toString(),
        lookupFieldId: lookupFieldId.toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' }],
          },
        },
      })._unsafeUnwrap(),
      expression: RollupExpression.create('countall({values})')._unsafeUnwrap(),
      valuesField,
    })._unsafeUnwrap();

    const convertedField = LongTextField.create({
      id: lookupFieldId,
      name: FieldName.create('Task')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const typeSpec = TableUpdateFieldTypeSpec.create(valuesField, convertedField);

    const result = conditionalRollup.onDependencyUpdated(convertedField, [typeSpec], {
      table: {} as never,
      foreignTables: [],
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toBeInstanceOf(TableUpdateFieldTypeSpec);

    const spec = result._unsafeUnwrap() as TableUpdateFieldTypeSpec;
    const nextField = spec.newField() as ConditionalRollupField;
    expect(nextField.hasError().isError()).toBe(false);
    expect(nextField.cellValueType()._unsafeUnwrap().toString()).toBe('number');
  });

  it('marks hasError when lookup target type-conversion makes aggregation invalid', () => {
    const lookupFieldId = createFieldId('j');
    const statusFieldId = createFieldId('k');
    const valuesField = NumberField.create({
      id: lookupFieldId,
      name: FieldName.create('Amount')._unsafeUnwrap(),
    })._unsafeUnwrap();

    const conditionalRollup = ConditionalRollupField.create({
      id: createFieldId('l'),
      name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
      config: ConditionalRollupConfig.create({
        foreignTableId: createTableId('m').toString(),
        lookupFieldId: lookupFieldId.toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' }],
          },
        },
      })._unsafeUnwrap(),
      expression: RollupExpression.create('sum({values})')._unsafeUnwrap(),
      valuesField,
    })._unsafeUnwrap();

    const convertedField = LongTextField.create({
      id: lookupFieldId,
      name: FieldName.create('Amount')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const typeSpec = TableUpdateFieldTypeSpec.create(valuesField, convertedField);

    const result = conditionalRollup.onDependencyUpdated(convertedField, [typeSpec], {
      table: {} as never,
      foreignTables: [],
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toBeInstanceOf(TableUpdateFieldHasErrorSpec);
  });

  it('marks hasError when referenced field is type-converted', () => {
    const statusFieldId = createFieldId('d');
    const conditionalRollup = createConditionalRollupField(statusFieldId);
    const updatedField = SingleSelectField.create({
      id: statusFieldId,
      name: FieldName.create('Status')._unsafeUnwrap(),
      options: [
        SelectOption.create({ id: 'cho_a', name: 'Active', color: 'green' })._unsafeUnwrap(),
      ],
    })._unsafeUnwrap();
    const convertedField = SingleLineTextField.create({
      id: statusFieldId,
      name: FieldName.create('Status')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const typeSpec = TableUpdateFieldTypeSpec.create(updatedField, convertedField);

    const result = conditionalRollup.onDependencyUpdated(updatedField, [typeSpec], {} as never);
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toBeInstanceOf(TableUpdateFieldHasErrorSpec);
  });

  it('emits field type update when referenced select option name changes', () => {
    const statusFieldId = createFieldId('e');
    const conditionalRollup = createConditionalRollupField(statusFieldId);
    const statusField = SingleSelectField.create({
      id: statusFieldId,
      name: FieldName.create('Status')._unsafeUnwrap(),
      options: [
        SelectOption.create({ id: 'cho_active', name: 'Active', color: 'green' })._unsafeUnwrap(),
        SelectOption.create({ id: 'cho_closed', name: 'Closed', color: 'red' })._unsafeUnwrap(),
      ],
    })._unsafeUnwrap();

    const optionsSpec = UpdateSingleSelectOptionsSpec.create(
      statusFieldId,
      DbFieldName.rehydrate('status')._unsafeUnwrap(),
      statusField.selectOptions(),
      [
        SelectOption.create({
          id: 'cho_active',
          name: 'Active Plus',
          color: 'green',
        })._unsafeUnwrap(),
        SelectOption.create({ id: 'cho_closed', name: 'Closed', color: 'red' })._unsafeUnwrap(),
      ]
    );

    const result = conditionalRollup.onDependencyUpdated(statusField, [optionsSpec], {} as never);
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toBeInstanceOf(TableUpdateFieldTypeSpec);

    const spec = result._unsafeUnwrap() as TableUpdateFieldTypeSpec;
    const nextField = spec.newField() as ConditionalRollupField;
    const nextFilter = nextField.config().condition().toDto().filter as {
      filterSet: Array<{ value?: unknown }>;
    };
    expect(nextFilter.filterSet[0]?.value).toBe('Active Plus');
  });
});

describe('ConditionalRollupField.onFieldDeleted', () => {
  it('removes sort but preserves filter and limit when the foreign sort field is deleted', () => {
    const lookupFieldId = createFieldId('l');
    const sortFieldId = createFieldId('s');
    const config = ConditionalRollupConfig.create({
      foreignTableId: createTableId('a').toString(),
      lookupFieldId: lookupFieldId.toString(),
      condition: {
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: lookupFieldId.toString(), operator: 'is', value: 'Active' }],
        },
        sort: { fieldId: sortFieldId.toString(), order: 'asc' },
        limit: 1,
      },
    })._unsafeUnwrap();

    const field = ConditionalRollupField.createPending({
      id: createFieldId('r'),
      name: FieldName.create('Conditional Rollup Sorted')._unsafeUnwrap(),
      config,
      expression: RollupExpression.create('array_join({values})')._unsafeUnwrap(),
      resultType: {
        cellValueType: CellValueType.string(),
        isMultipleCellValue: CellValueMultiplicity.single(),
      },
    })._unsafeUnwrap();

    const deletedSortField = SingleLineTextField.create({
      id: sortFieldId,
      name: FieldName.create('Score')._unsafeUnwrap(),
    })._unsafeUnwrap();

    const result = field.onFieldDeleted(deletedSortField, {
      table: { id: () => createTableId('h') } as never,
      sourceTable: { id: () => createTableId('a') } as never,
      previousSourceTable: { id: () => createTableId('a') } as never,
    });

    expect(result.isOk()).toBe(true);
    const reaction = result._unsafeUnwrap();
    expect(reaction?.spec).toBeInstanceOf(TableUpdateFieldTypeSpec);
    expect(reaction?.relatedFieldIds.map((id) => id.toString())).toEqual([field.id().toString()]);

    const spec = reaction?.spec as TableUpdateFieldTypeSpec;
    const nextField = spec.newField() as ConditionalRollupField;
    const nextCondition = nextField.config().condition().toDto();
    expect(nextCondition.filter).toEqual({
      conjunction: 'and',
      filterSet: [{ fieldId: lookupFieldId.toString(), operator: 'is', value: 'Active' }],
    });
    expect(nextCondition.sort).toBeUndefined();
    expect(nextCondition.limit).toBe(1);
  });

  it('preserves existing error when the foreign sort field is deleted', () => {
    const foreignTableId = createTableId('d');
    const lookupFieldId = createFieldId('e');
    const sortFieldId = createFieldId('f');
    const hostPrimaryFieldId = createFieldId('g');
    const conditionalRollupFieldId = createFieldId('h');
    const conditionalRollup = ConditionalRollupField.createPending({
      id: conditionalRollupFieldId,
      name: FieldName.create('Conditional Rollup Sorted')._unsafeUnwrap(),
      config: ConditionalRollupConfig.create({
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: lookupFieldId.toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: lookupFieldId.toString(), operator: 'is', value: 'Active' }],
          },
          sort: { fieldId: sortFieldId.toString(), order: 'asc' },
          limit: 1,
        },
      })._unsafeUnwrap(),
      expression: RollupExpression.create('array_join({values})')._unsafeUnwrap(),
      resultType: {
        cellValueType: CellValueType.string(),
        isMultipleCellValue: CellValueMultiplicity.single(),
      },
    })._unsafeUnwrap();

    const hostTableBuilder = Table.builder()
      .withId(createTableId('i'))
      .withBaseId(createBaseId('j'))
      .withName(TableName.create('Host')._unsafeUnwrap());
    hostTableBuilder
      .field()
      .singleLineText()
      .withId(hostPrimaryFieldId)
      .withName(FieldName.create('Host Primary')._unsafeUnwrap())
      .primary()
      .done();
    hostTableBuilder.view().defaultGrid().done();
    const hostTable = hostTableBuilder.build()._unsafeUnwrap();

    const foreignTableBuilder = Table.builder()
      .withId(foreignTableId)
      .withBaseId(createBaseId('j'))
      .withName(TableName.create('Foreign')._unsafeUnwrap());
    foreignTableBuilder
      .field()
      .singleLineText()
      .withId(lookupFieldId)
      .withName(FieldName.create('Lookup')._unsafeUnwrap())
      .primary()
      .done();
    foreignTableBuilder
      .field()
      .number()
      .withId(sortFieldId)
      .withName(FieldName.create('Score')._unsafeUnwrap())
      .done();
    foreignTableBuilder.view().defaultGrid().done();
    const foreignTable = foreignTableBuilder.build()._unsafeUnwrap();

    const hostWithConditionalRollup = hostTable
      .addField(conditionalRollup, { foreignTables: [foreignTable] })
      ._unsafeUnwrap();
    const fieldInHost = hostWithConditionalRollup
      .getField((field) => field.id().equals(conditionalRollupFieldId))
      ._unsafeUnwrap() as ConditionalRollupField;
    fieldInHost.setHasError(FieldHasError.error());

    const deletedField = foreignTable.getFields().find((field) => field.id().equals(sortFieldId));
    expect(deletedField).toBeDefined();
    if (!deletedField) return;

    const result = fieldInHost.onFieldDeleted(deletedField, {
      table: hostWithConditionalRollup,
      sourceTable: foreignTable,
      previousSourceTable: foreignTable,
    });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()?.relatedFieldIds.map((id) => id.toString())).toEqual([
      conditionalRollupFieldId.toString(),
    ]);

    const updatedTable = result._unsafeUnwrap()?.spec.mutate(hostWithConditionalRollup);
    expect(updatedTable?.isOk()).toBe(true);
    const updatedField = updatedTable
      ?._unsafeUnwrap()
      .getField((field) => field.id().equals(conditionalRollupFieldId));
    expect(updatedField?.isOk()).toBe(true);

    const nextField = updatedField?._unsafeUnwrap() as ConditionalRollupField;
    expect(nextField.hasError().isError()).toBe(true);
    expect(nextField.config().condition().toDto().sort).toBeUndefined();
  });

  it('sets hasError when the foreign table is deleted', () => {
    const foreignTableId = createTableId('k');
    const lookupFieldId = createFieldId('l');
    const sortFieldId = createFieldId('m');

    const conditionalRollup = ConditionalRollupField.create({
      id: createFieldId('n'),
      name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
      config: ConditionalRollupConfig.create({
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: lookupFieldId.toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: lookupFieldId.toString(), operator: 'is', value: 'Active' }],
          },
          sort: { fieldId: sortFieldId.toString(), order: 'asc' },
          limit: 1,
        },
      })._unsafeUnwrap(),
      expression: RollupExpression.create('sum({values})')._unsafeUnwrap(),
      valuesField: NumberField.create({
        id: lookupFieldId,
        name: FieldName.create('Amount')._unsafeUnwrap(),
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const result = conditionalRollup.onTableDeleted({ id: () => foreignTableId } as never, {
      table: {} as never,
      hooks: {
        createFieldUpdateAfterPersistHook: () => async () =>
          ok({
            events: [],
            table: {} as never,
          }),
      },
    });

    expect(result.isOk()).toBe(true);
    const reaction = result._unsafeUnwrap();
    expect(reaction?.spec).toBeInstanceOf(TableUpdateFieldHasErrorSpec);
    expect(reaction?.afterPersist).toBeUndefined();
  });
});

describe('ConditionalRollupField filter validation', () => {
  const baseId = createBaseId('v');
  const hostTableId = createTableId('w');
  const foreignTableId = createTableId('x');
  const hostKeyFieldId = createFieldId('y');
  const foreignKeyFieldId = createFieldId('z');
  const foreignTagsFieldId = createFieldId('m');
  const missingFieldId = createFieldId('n');

  const hostBuilder = Table.builder()
    .withId(hostTableId)
    .withBaseId(baseId)
    .withName(TableName.create('Host')._unsafeUnwrap());
  hostBuilder
    .field()
    .singleLineText()
    .withId(hostKeyFieldId)
    .withName(FieldName.create('Key')._unsafeUnwrap())
    .primary()
    .done();
  hostBuilder.view().defaultGrid().done();
  const hostTable = hostBuilder.build()._unsafeUnwrap();

  const foreignBuilder = Table.builder()
    .withId(foreignTableId)
    .withBaseId(baseId)
    .withName(TableName.create('Foreign')._unsafeUnwrap());
  foreignBuilder
    .field()
    .singleLineText()
    .withId(foreignKeyFieldId)
    .withName(FieldName.create('Key')._unsafeUnwrap())
    .primary()
    .done();
  foreignBuilder
    .field()
    .multipleSelect()
    .withId(foreignTagsFieldId)
    .withName(FieldName.create('Tags')._unsafeUnwrap())
    .done();
  foreignBuilder.view().defaultGrid().done();
  const foreignTable = foreignBuilder.build()._unsafeUnwrap();

  const createField = (filterSet: unknown[]) => {
    const config = ConditionalRollupConfig.create({
      foreignTableId: foreignTableId.toString(),
      lookupFieldId: foreignKeyFieldId.toString(),
      condition: { filter: { conjunction: 'and', filterSet } },
    })._unsafeUnwrap();
    return ConditionalRollupField.createPending({
      id: createFieldId('q'),
      name: FieldName.create('Rollup')._unsafeUnwrap(),
      config,
      expression: RollupExpression.create('countall({values})')._unsafeUnwrap(),
    })._unsafeUnwrap();
  };

  it('rejects an invalid operator even when another predicate field is missing', () => {
    const field = createField([
      { fieldId: foreignTagsFieldId.toString(), operator: 'is', value: 'A' },
      { fieldId: missingFieldId.toString(), operator: 'is', value: 'x' },
    ]);

    const result = field.validateForeignTables({ hostTable, foreignTables: [foreignTable] });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.code).toBe('field.condition.invalid_operator_for_field');
    }
  });

  it('tolerates a missing predicate field when resolvable predicates are valid', () => {
    const field = createField([
      { fieldId: foreignKeyFieldId.toString(), operator: 'is', value: 'x' },
      { fieldId: missingFieldId.toString(), operator: 'is', value: 'x' },
    ]);

    expect(field.validateForeignTables({ hostTable, foreignTables: [foreignTable] }).isOk()).toBe(
      true
    );
  });

  it('rejects a malformed value shape for a resolvable predicate', () => {
    const field = createField([
      { fieldId: foreignKeyFieldId.toString(), operator: 'is', value: ['a', 'b'] },
    ]);

    const result = field.validateForeignTables({ hostTable, foreignTables: [foreignTable] });

    expect(result.isErr()).toBe(true);
  });

  it('rejects an invalid operator on the record-id predicate', () => {
    const field = createField([{ fieldId: '__id', operator: 'isGreater', value: 'x' }]);

    expect(field.validateForeignTables({ hostTable, foreignTables: [foreignTable] }).isErr()).toBe(
      true
    );
  });

  it('rejects an incomplete value the runtime would drop', () => {
    const field = createField([{ fieldId: foreignKeyFieldId.toString(), operator: 'is' }]);

    const result = field.validateForeignTables({ hostTable, foreignTables: [foreignTable] });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.code).toBe('field.condition.invalid_value');
    }
  });

  it('validates record-id value references', () => {
    const field = createField([
      {
        fieldId: foreignKeyFieldId.toString(),
        operator: 'isEmpty',
        value: { type: 'field', fieldId: '__id' },
      },
    ]);

    expect(field.validateForeignTables({ hostTable, foreignTables: [foreignTable] }).isErr()).toBe(
      true
    );
  });
});

describe('ConditionalRollupField.hasResolvableReferences', () => {
  const buildTable = (seed: string, fields: ReadonlyArray<{ id: FieldId; name: string }>) => {
    const builder = Table.builder()
      .withId(createTableId(seed))
      .withBaseId(createBaseId(seed))
      .withName(TableName.create(`Table ${seed}`)._unsafeUnwrap());
    fields.forEach((field, index) => {
      const fieldBuilder = builder
        .field()
        .singleLineText()
        .withId(field.id)
        .withName(FieldName.create(field.name)._unsafeUnwrap());
      if (index === 0) {
        fieldBuilder.primary().done();
      } else {
        fieldBuilder.done();
      }
    });
    builder.view().defaultGrid().done();
    return builder.build()._unsafeUnwrap();
  };

  const buildRollup = (params: {
    foreignTableId: TableId;
    lookupFieldId: FieldId;
    filterFieldId: FieldId;
    filterValue?: unknown;
    isSymbol?: boolean;
    sortFieldId?: FieldId;
    orderSensitive?: boolean;
  }) =>
    ConditionalRollupField.createPending({
      id: createFieldId('q'),
      name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
      config: ConditionalRollupConfig.create({
        foreignTableId: params.foreignTableId.toString(),
        lookupFieldId: params.lookupFieldId.toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: params.filterFieldId.toString(),
                operator: 'is',
                value: params.filterValue ?? 'included',
                ...(params.isSymbol ? { isSymbol: true } : {}),
              },
            ],
          },
          ...(params.sortFieldId
            ? { sort: { fieldId: params.sortFieldId.toString(), order: 'asc' as const } }
            : {}),
        },
      })._unsafeUnwrap(),
      // A non-order-sensitive function drops the configured sort in
      // normalizeConfig, which would make the sort-resolution cases vacuous.
      expression: params.orderSensitive
        ? RollupExpression.create('array_join({values})')._unsafeUnwrap()
        : RollupExpression.default(),
      resultType: params.orderSensitive
        ? {
            cellValueType: CellValueType.string(),
            isMultipleCellValue: CellValueMultiplicity.single(),
          }
        : {
            cellValueType: CellValueType.number(),
            isMultipleCellValue: CellValueMultiplicity.single(),
          },
    })._unsafeUnwrap();

  const hostLabelFieldId = createFieldId('a');
  const hostExtraFieldId = createFieldId('f');
  const host = buildTable('r', [
    { id: hostLabelFieldId, name: 'Host Label' },
    { id: hostExtraFieldId, name: 'Host Extra' },
  ]);
  const tagFieldId = createFieldId('b');
  const amountFieldId = createFieldId('c');
  const rankFieldId = createFieldId('g');
  const foreign = buildTable('s', [
    { id: tagFieldId, name: 'Tag' },
    { id: amountFieldId, name: 'Amount' },
    { id: rankFieldId, name: 'Rank' },
  ]);

  it('accepts a rollup whose target, predicate and sort references all exist', () => {
    const rollup = buildRollup({
      foreignTableId: foreign.id(),
      lookupFieldId: amountFieldId,
      filterFieldId: tagFieldId,
      sortFieldId: rankFieldId,
      orderSensitive: true,
    });

    expect(rollup.hasResolvableReferences(host, foreign)).toBe(true);
  });

  it('accepts a host field used as a predicate value', () => {
    const rollup = buildRollup({
      foreignTableId: foreign.id(),
      lookupFieldId: amountFieldId,
      filterFieldId: tagFieldId,
      filterValue: hostLabelFieldId.toString(),
      isSymbol: true,
    });

    expect(rollup.hasResolvableReferences(host, foreign)).toBe(true);
  });

  it('rejects a predicate whose left-hand field only exists on the host table', () => {
    const rollup = buildRollup({
      foreignTableId: foreign.id(),
      lookupFieldId: amountFieldId,
      filterFieldId: hostExtraFieldId,
      filterValue: 'x',
    });

    expect(rollup.hasResolvableReferences(host, foreign)).toBe(false);
  });

  it('rejects a rollup whose predicate field is gone', () => {
    const rollup = buildRollup({
      foreignTableId: foreign.id(),
      lookupFieldId: amountFieldId,
      filterFieldId: createFieldId('d'),
    });

    expect(rollup.hasResolvableReferences(host, foreign)).toBe(false);
  });

  it('rejects a rollup whose target field is gone', () => {
    const rollup = buildRollup({
      foreignTableId: foreign.id(),
      lookupFieldId: createFieldId('e'),
      filterFieldId: tagFieldId,
    });

    expect(rollup.hasResolvableReferences(host, foreign)).toBe(false);
  });

  it('rejects a rollup whose sort field is gone', () => {
    const rollup = buildRollup({
      foreignTableId: foreign.id(),
      lookupFieldId: amountFieldId,
      filterFieldId: tagFieldId,
      sortFieldId: createFieldId('h'),
      orderSensitive: true,
    });

    expect(rollup.hasResolvableReferences(host, foreign)).toBe(false);
  });

  it('reports an unsupported expression for the current source type', () => {
    const rollup = ConditionalRollupField.createPending({
      id: createFieldId('i'),
      name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
      config: ConditionalRollupConfig.create({
        foreignTableId: foreign.id().toString(),
        lookupFieldId: tagFieldId.toString(),
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: tagFieldId.toString(), operator: 'is', value: 'included' }],
          },
        },
      })._unsafeUnwrap(),
      expression: RollupExpression.create('sum({values})')._unsafeUnwrap(),
      resultType: {
        cellValueType: CellValueType.number(),
        isMultipleCellValue: CellValueMultiplicity.single(),
      },
    })._unsafeUnwrap();

    // The references resolve; only the expression/source-type pair is invalid.
    expect(rollup.hasResolvableReferences(host, foreign)).toBe(true);
    expect(rollup.hasSupportedSourceType(foreign)).toBe(false);
  });
});
