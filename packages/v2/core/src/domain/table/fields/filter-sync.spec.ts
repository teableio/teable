import { describe, expect, it } from 'vitest';

import type { RecordFilter } from '../../../queries/RecordFilterDto';
import { UpdateSingleSelectOptionsSpec } from '../specs/field-updates/UpdateSingleSelectOptionsSpec';
import { UpdateUserMultiplicitySpec } from '../specs/field-updates/UpdateUserMultiplicitySpec';
import { TableUpdateFieldTypeSpec } from '../specs/TableUpdateFieldTypeSpec';
import { TableId } from '../TableId';
import { DbFieldName } from './DbFieldName';
import { FieldId } from './FieldId';
import { FieldName } from './FieldName';
import {
  buildFieldFilterSyncPlan,
  hasFieldReferenceInRecordFilter,
  hasFieldFilterSyncPlanChanges,
  hasFieldSelectOptionChanges,
  hasFieldReferenceInFilter,
  hasSelectOptionValueChanges,
  isEquivalentRecordFilter,
  syncRecordFilterByFieldChanges,
  syncFilterByFieldChanges,
} from './filter-sync';
import { ConditionalLookupField } from './types/ConditionalLookupField';
import { ConditionalLookupOptions } from './types/ConditionalLookupOptions';
import { SelectOption } from './types/SelectOption';
import { SingleLineTextField } from './types/SingleLineTextField';
import { SingleSelectField } from './types/SingleSelectField';
import { UserField } from './types/UserField';
import { UserMultiplicity } from './types/UserMultiplicity';

const createFieldId = (seed: string) => FieldId.create(`fld${seed.repeat(16)}`)._unsafeUnwrap();
const createTableId = (seed: string) => TableId.create(`tbl${seed.repeat(16)}`)._unsafeUnwrap();

describe('filter-sync', () => {
  it('builds sync plan from select option update and type conversion specs', () => {
    const statusFieldId = createFieldId('a');
    const statusName = FieldName.create('Status')._unsafeUnwrap();
    const oldActive = SelectOption.create({
      id: 'cho_active',
      name: 'Active',
      color: 'green',
    })._unsafeUnwrap();
    const oldClosed = SelectOption.create({
      id: 'cho_closed',
      name: 'Closed',
      color: 'red',
    })._unsafeUnwrap();
    const renamedActive = SelectOption.create({
      id: 'cho_active',
      name: 'Active Plus',
      color: 'green',
    })._unsafeUnwrap();

    const oldField = SingleSelectField.create({
      id: statusFieldId,
      name: statusName,
      options: [oldActive, oldClosed],
    })._unsafeUnwrap();
    const convertedField = SingleLineTextField.create({
      id: statusFieldId,
      name: statusName,
    })._unsafeUnwrap();

    const updateOptionsSpec = UpdateSingleSelectOptionsSpec.create(
      statusFieldId,
      DbFieldName.rehydrate('status')._unsafeUnwrap(),
      [oldActive, oldClosed],
      [renamedActive]
    );
    const conversionSpec = TableUpdateFieldTypeSpec.create(oldField, convertedField);

    const plan = buildFieldFilterSyncPlan(oldField, [updateOptionsSpec, conversionSpec]);
    expect(plan.removeReferencedFilterItems).toBe(true);
    expect(plan.renamedSelectOptionValues.get('Active')).toBe('Active Plus');
    expect(plan.removedSelectOptionValues.has('Closed')).toBe(true);
    expect(hasFieldFilterSyncPlanChanges(plan)).toBe(true);
    expect(hasSelectOptionValueChanges(plan)).toBe(true);
  });

  it('syncs filter item values for renamed and removed select options', () => {
    const statusFieldId = createFieldId('b');
    const otherFieldId = createFieldId('c');

    const next = syncFilterByFieldChanges(
      {
        conjunction: 'and',
        filterSet: [
          { fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' },
          {
            fieldId: statusFieldId.toString(),
            operator: 'isAnyOf',
            value: ['Pending', 'Active'],
          },
          { fieldId: otherFieldId.toString(), operator: 'is', value: 'Keep' },
        ],
      },
      statusFieldId,
      {
        removeReferencedFilterItems: false,
        renamedSelectOptionValues: new Map([['Active', 'Active Plus']]),
        removedSelectOptionValues: new Set(['Pending']),
      }
    ) as {
      filterSet: Array<{ fieldId: string; value?: unknown }>;
    };

    expect(next.filterSet[0]?.value).toBe('Active Plus');
    expect(next.filterSet[1]?.value).toEqual(['Active Plus']);
    expect(next.filterSet[2]?.value).toBe('Keep');
    expect(hasFieldReferenceInFilter(next, statusFieldId)).toBe(true);
  });

  it('derives select option changes from a select-backed field type update spec', () => {
    const lookupTargetId = createFieldId('f');
    const hostStatusId = createFieldId('g');
    const conditionalLookupId = createFieldId('h');
    const foreignTableId = createTableId('i');

    const previousTargetField = SingleSelectField.create({
      id: lookupTargetId,
      name: FieldName.create('Status')._unsafeUnwrap(),
      options: [
        SelectOption.create({ id: 'cho_active', name: 'Active', color: 'green' })._unsafeUnwrap(),
        SelectOption.create({ id: 'cho_closed', name: 'Closed', color: 'red' })._unsafeUnwrap(),
      ],
    })._unsafeUnwrap();

    const nextTargetField = SingleSelectField.create({
      id: lookupTargetId,
      name: FieldName.create('Status')._unsafeUnwrap(),
      options: [
        SelectOption.create({
          id: 'cho_active',
          name: 'Active Plus',
          color: 'green',
        })._unsafeUnwrap(),
      ],
    })._unsafeUnwrap();

    const lookupOptions = ConditionalLookupOptions.create({
      foreignTableId: foreignTableId.toString(),
      lookupFieldId: lookupTargetId.toString(),
      condition: {
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: hostStatusId.toString(), operator: 'isNotEmpty' }],
        },
      },
    })._unsafeUnwrap();

    const previousField = ConditionalLookupField.create({
      id: conditionalLookupId,
      name: FieldName.create('Conditional Lookup')._unsafeUnwrap(),
      innerField: previousTargetField,
      conditionalLookupOptions: lookupOptions,
    })._unsafeUnwrap();

    const nextField = ConditionalLookupField.create({
      id: conditionalLookupId,
      name: FieldName.create('Conditional Lookup')._unsafeUnwrap(),
      innerField: nextTargetField,
      conditionalLookupOptions: lookupOptions,
    })._unsafeUnwrap();

    const typeSpec = TableUpdateFieldTypeSpec.create(previousField, nextField);
    const plan = buildFieldFilterSyncPlan(nextField, [typeSpec]);

    expect(plan.removeReferencedFilterItems).toBe(false);
    expect(plan.renamedSelectOptionValues.get('Active')).toBe('Active Plus');
    expect(plan.removedSelectOptionValues.has('Closed')).toBe(true);
    expect(hasFieldSelectOptionChanges(nextField, [typeSpec])).toBe(true);
  });

  it('removes referenced filter items when dependency is type converted', () => {
    const statusFieldId = createFieldId('d');
    const titleFieldId = createFieldId('e');
    const filter = {
      conjunction: 'and',
      filterSet: [
        { fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' },
        { fieldId: titleFieldId.toString(), operator: 'isNotEmpty' },
      ],
    };

    const next = syncFilterByFieldChanges(filter, statusFieldId, {
      removeReferencedFilterItems: true,
      renamedSelectOptionValues: new Map(),
      removedSelectOptionValues: new Set(),
    }) as { filterSet: Array<{ fieldId: string }> };

    expect(next.filterSet).toHaveLength(1);
    expect(next.filterSet[0]?.fieldId).toBe(titleFieldId.toString());

    const allRemoved = syncFilterByFieldChanges(
      {
        conjunction: 'and',
        filterSet: [{ fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' }],
      },
      statusFieldId,
      {
        removeReferencedFilterItems: true,
        renamedSelectOptionValues: new Map(),
        removedSelectOptionValues: new Set(),
      }
    );
    expect(allRemoved).toBeNull();
  });

  it('syncs record filter values for renamed and removed select options', () => {
    const statusFieldId = createFieldId('i');
    const otherFieldId = createFieldId('j');
    const originalFilter: RecordFilter = {
      conjunction: 'and',
      items: [
        { fieldId: statusFieldId.toString(), operator: 'is', value: 'Active' },
        {
          not: {
            fieldId: statusFieldId.toString(),
            operator: 'isAnyOf',
            value: ['Pending', 'Active'],
          },
        },
        { fieldId: otherFieldId.toString(), operator: 'isNotEmpty', value: null },
      ],
    };

    const nextFilter = syncRecordFilterByFieldChanges(originalFilter, statusFieldId.toString(), {
      removeReferencedFilterItems: false,
      renamedSelectOptionValues: new Map([['Active', 'Active Plus']]),
      removedSelectOptionValues: new Set(['Pending']),
    });

    expect(isEquivalentRecordFilter(originalFilter, nextFilter)).toBe(false);
    expect(hasFieldReferenceInRecordFilter(nextFilter, statusFieldId.toString())).toBe(true);
    expect(nextFilter).toEqual({
      conjunction: 'and',
      items: [
        { fieldId: statusFieldId.toString(), operator: 'is', value: 'Active Plus' },
        {
          not: {
            fieldId: statusFieldId.toString(),
            operator: 'isAnyOf',
            value: ['Active Plus'],
          },
        },
        { fieldId: otherFieldId.toString(), operator: 'isNotEmpty', value: null },
      ],
    });
  });

  it('remaps user filter operators when multiplicity changes from single to multiple', () => {
    const ownerFieldId = createFieldId('k');
    const ownerField = UserField.create({
      id: ownerFieldId,
      name: FieldName.create('Owner')._unsafeUnwrap(),
      isMultiple: UserMultiplicity.single(),
    })._unsafeUnwrap();
    const plan = buildFieldFilterSyncPlan(ownerField, [
      UpdateUserMultiplicitySpec.create(
        ownerFieldId,
        DbFieldName.rehydrate('owner')._unsafeUnwrap(),
        UserMultiplicity.single(),
        UserMultiplicity.multiple()
      ),
    ]);

    expect(hasFieldFilterSyncPlanChanges(plan)).toBe(true);
    expect(plan.userMultiplicityChange).toBe('singleToMultiple');

    const next = syncFilterByFieldChanges(
      {
        conjunction: 'and',
        filterSet: [
          { fieldId: ownerFieldId.toString(), operator: 'is', value: 'usr1' },
          { fieldId: ownerFieldId.toString(), operator: 'isAnyOf', value: ['usr1', 'usr2'] },
          { fieldId: ownerFieldId.toString(), operator: 'isNoneOf', value: ['usr1'] },
          { fieldId: ownerFieldId.toString(), operator: 'isEmpty' },
        ],
      },
      ownerFieldId,
      plan
    );

    expect(next).toEqual({
      conjunction: 'and',
      filterSet: [
        { fieldId: ownerFieldId.toString(), operator: 'isExactly', value: ['usr1'] },
        { fieldId: ownerFieldId.toString(), operator: 'hasAnyOf', value: ['usr1', 'usr2'] },
        { fieldId: ownerFieldId.toString(), operator: 'hasNoneOf', value: ['usr1'] },
        { fieldId: ownerFieldId.toString(), operator: 'isEmpty' },
      ],
    });
  });

  it('removes a negated comparison only when its field operand is deleted', () => {
    const fieldId = createFieldId('r').toString();
    const comparison = {
      fieldId: createFieldId('a').toString(),
      operator: 'hasAnyOf' as const,
      value: { type: 'field' as const, fieldId },
    };
    const kept = {
      ...comparison,
      value: { type: 'field' as const, fieldId: createFieldId('b').toString() },
    };
    const filter = { conjunction: 'and' as const, items: [{ not: comparison }, kept] };
    const conversion = {
      removeReferencedFilterItems: true,
      renamedSelectOptionValues: new Map<string, string>(),
      removedSelectOptionValues: new Set<string>(),
    };
    const deletion = { ...conversion, removeFieldOperands: true };
    expect(hasFieldReferenceInRecordFilter(filter, fieldId, deletion)).toBe(true);
    expect(syncRecordFilterByFieldChanges(filter, fieldId, conversion)).toEqual(filter);
    expect(syncRecordFilterByFieldChanges(filter, fieldId, deletion)).toEqual({
      conjunction: 'and',
      items: [kept],
    });
  });

  it('remaps user filter operators when multiplicity changes from multiple to single', () => {
    const ownerFieldId = createFieldId('l');
    const ownerField = UserField.create({
      id: ownerFieldId,
      name: FieldName.create('Owner')._unsafeUnwrap(),
      isMultiple: UserMultiplicity.multiple(),
    })._unsafeUnwrap();
    const plan = buildFieldFilterSyncPlan(ownerField, [
      UpdateUserMultiplicitySpec.create(
        ownerFieldId,
        DbFieldName.rehydrate('owner')._unsafeUnwrap(),
        UserMultiplicity.multiple(),
        UserMultiplicity.single()
      ),
    ]);

    expect(plan.userMultiplicityChange).toBe('multipleToSingle');

    const nextFilter = syncRecordFilterByFieldChanges(
      {
        conjunction: 'or',
        items: [
          { fieldId: ownerFieldId.toString(), operator: 'hasAnyOf', value: ['Me'] },
          { fieldId: ownerFieldId.toString(), operator: 'hasNoneOf', value: ['usr1', 'usr2'] },
          { fieldId: ownerFieldId.toString(), operator: 'isExactly', value: ['usr1'] },
          { fieldId: ownerFieldId.toString(), operator: 'hasAllOf', value: ['usr1', 'usr2'] },
        ],
      },
      ownerFieldId.toString(),
      plan
    );

    expect(nextFilter).toEqual({
      conjunction: 'or',
      items: [
        { fieldId: ownerFieldId.toString(), operator: 'isAnyOf', value: ['Me'] },
        { fieldId: ownerFieldId.toString(), operator: 'isNoneOf', value: ['usr1', 'usr2'] },
        { fieldId: ownerFieldId.toString(), operator: 'is', value: 'usr1' },
      ],
    });
  });
});
