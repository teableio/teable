import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { BaseId } from '../../../base/BaseId';
import { domainError, type DomainError } from '../../../shared/DomainError';
import { composeAndSpecsOrUndefined } from '../../../shared/specification/composeAndSpecs';
import type { ISpecification } from '../../../shared/specification/ISpecification';
import { ForeignTable } from '../../ForeignTable';
import type {
  FieldDeletionContext,
  FieldDeletionReaction,
  OnTeableFieldDeleted,
} from '../../OnTeableFieldDeleted';
import type {
  OnTeableTableDeleted,
  TableDeletionContext,
  TableDeletionReaction,
} from '../../OnTeableTableDeleted';
import type { ITableSpecVisitor } from '../../specs/ITableSpecVisitor';
import { TableUpdateFieldHasErrorSpec } from '../../specs/TableUpdateFieldHasErrorSpec';
import { TableUpdateFieldTypeSpec } from '../../specs/TableUpdateFieldTypeSpec';
import type { Table } from '../../Table';
import type { TableId } from '../../TableId';
import type { DbFieldName } from '../DbFieldName';
import { Field } from '../Field';
import type { FieldDuplicateParams } from '../Field';
import type { FieldId } from '../FieldId';
import type { FieldName } from '../FieldName';
import { FieldType } from '../FieldType';
import {
  buildFieldFilterSyncPlan,
  hasFieldSelectOptionChanges,
  hasFieldReferenceInFilter,
  hasSelectOptionValueChanges,
  isEquivalentFilter,
  syncFilterByFieldChanges,
} from '../filter-sync';
import { validateForeignTableCondition } from '../foreignTableConditionValidation';
import type {
  ForeignTableRelatedField,
  ForeignTableValidationContext,
} from '../ForeignTableRelatedField';
import {
  capStoredLookupDisplayOptionsPatch,
  checkLookupDisplayOptionsPatch,
  inferLookupDisplayOptionsPatch,
} from '../lookupFormulaOptions';
import type { FieldUpdateContext, OnTeableFieldUpdated } from '../OnTeableFieldUpdated';
import { FieldOptionsDtoVisitor } from '../visitors/FieldOptionsDtoVisitor';
import { FieldValueTypeVisitor, type FieldValueType } from '../visitors/FieldValueTypeVisitor';
import type { IFieldVisitor } from '../visitors/IFieldVisitor';
import type { CellValueMultiplicity } from './CellValueMultiplicity';
import { CellValueType } from './CellValueType';
import {
  ConditionalLookupOptions,
  type ConditionalLookupOptionsValue,
} from './ConditionalLookupOptions';
import { FieldComputed } from './FieldComputed';
import { MultipleSelectField } from './MultipleSelectField';
import { SingleSelectField } from './SingleSelectField';

/**
 * ConditionalLookupField is a wrapper field that retrieves values from a foreign table
 * based on a condition (filter/sort/limit), rather than through a link field.
 *
 * Unlike regular LookupField which uses a LinkField to determine related records,
 * ConditionalLookupField uses a FieldCondition to query records from the foreign table.
 *
 * Like LookupField, it wraps another field type (the "inner field") which determines
 * the value type and formatting options.
 *
 * Key differences from LookupField:
 * - No linkFieldId - uses condition instead
 * - Queries foreign table directly based on condition
 * - Supports filter, sort, and limit in the condition
 *
 * Key characteristics (same as LookupField):
 * - Computed field (values are derived, not directly editable)
 * - Can be single or multiple cell values depending on configuration
 * - The inner field determines cellValueType, formatting, showAs, etc.
 */
export class ConditionalLookupField
  extends Field
  implements
    ForeignTableRelatedField,
    OnTeableFieldUpdated,
    OnTeableFieldDeleted,
    OnTeableTableDeleted
{
  private innerFieldValue: Field | undefined;
  private innerOptionsPatchValue: Readonly<Record<string, unknown>> | undefined;
  /**
   * Override for isMultipleCellValue. When set, this value is used instead of
   * defaulting to multiple. This is important for compatibility with v1.
   */
  private readonly isMultipleCellValueOverride: boolean | undefined;

  private constructor(
    id: FieldId,
    name: FieldName,
    innerField: Field | undefined,
    private readonly conditionalLookupOptionsValue: ConditionalLookupOptions,
    dbFieldName?: DbFieldName,
    dependencies?: ReadonlyArray<FieldId>,
    isMultipleCellValue?: boolean,
    innerOptionsPatch?: Readonly<Record<string, unknown>>
  ) {
    super(
      id,
      name,
      FieldType.conditionalLookup(),
      dbFieldName,
      dependencies ?? [],
      FieldComputed.computed()
    );
    this.innerFieldValue = innerField;
    this.isMultipleCellValueOverride = isMultipleCellValue;
    this.innerOptionsPatchValue = innerOptionsPatch ? { ...innerOptionsPatch } : undefined;
  }

  /**
   * Creates a ConditionalLookupField with a known inner field.
   */
  static create(params: {
    id: FieldId;
    name: FieldName;
    innerField: Field;
    conditionalLookupOptions: ConditionalLookupOptions;
    dbFieldName?: DbFieldName;
    dependencies?: ReadonlyArray<FieldId>;
    isMultipleCellValue?: boolean;
    innerOptionsPatch?: Readonly<Record<string, unknown>>;
  }): Result<ConditionalLookupField, DomainError> {
    return checkLookupDisplayOptionsPatch(params.innerOptionsPatch).map(
      () =>
        new ConditionalLookupField(
          params.id,
          params.name,
          params.innerField,
          params.conditionalLookupOptions,
          params.dbFieldName,
          params.dependencies,
          params.isMultipleCellValue,
          params.innerOptionsPatch
        )
    );
  }

  /**
   * Creates a pending ConditionalLookupField without the inner field resolved.
   * The inner field will be resolved during foreign table validation.
   */
  static createPending(params: {
    id: FieldId;
    name: FieldName;
    conditionalLookupOptions: ConditionalLookupOptions;
    dbFieldName?: DbFieldName;
    dependencies?: ReadonlyArray<FieldId>;
    isMultipleCellValue?: boolean;
    innerOptionsPatch?: Readonly<Record<string, unknown>>;
  }): Result<ConditionalLookupField, DomainError> {
    return checkLookupDisplayOptionsPatch(params.innerOptionsPatch).map(
      () =>
        new ConditionalLookupField(
          params.id,
          params.name,
          undefined, // Inner field will be resolved during validation
          params.conditionalLookupOptions,
          params.dbFieldName,
          params.dependencies,
          params.isMultipleCellValue,
          params.innerOptionsPatch
        )
    );
  }

  /**
   * Rehydrates a ConditionalLookupField from persistence with the inner field already resolved.
   */
  static rehydrate(params: {
    id: FieldId;
    name: FieldName;
    innerField: Field;
    conditionalLookupOptions: ConditionalLookupOptions;
    dbFieldName?: DbFieldName;
    dependencies?: ReadonlyArray<FieldId>;
    isMultipleCellValue?: boolean;
    innerOptionsPatch?: Readonly<Record<string, unknown>>;
  }): Result<ConditionalLookupField, DomainError> {
    return ConditionalLookupField.create({
      ...params,
      innerOptionsPatch: capStoredLookupDisplayOptionsPatch(params.innerOptionsPatch),
    });
  }

  /**
   * Whether this conditional lookup field is in a pending state (inner field not yet resolved).
   */
  isPending(): boolean {
    return this.innerFieldValue === undefined;
  }

  /**
   * The wrapped field that determines the value type and options.
   * This field exists only to define the lookup's data characteristics,
   * not as an actual field in any table.
   * Returns error if the field is still pending (not resolved).
   */
  innerField(): Result<Field, DomainError> {
    if (!this.innerFieldValue) {
      return err(
        domainError.unexpected({ message: 'ConditionalLookupField inner field not yet resolved' })
      );
    }
    return ok(this.innerFieldValue);
  }

  /**
   * The type of the wrapped field (e.g., number, singleLineText, etc.)
   * Returns error if the field is still pending.
   */
  innerFieldType(): Result<FieldType, DomainError> {
    return this.innerField().map((f) => f.type());
  }

  /**
   * The conditional lookup configuration (foreignTableId, lookupFieldId, condition).
   */
  conditionalLookupOptions(): ConditionalLookupOptions {
    return this.conditionalLookupOptionsValue;
  }

  conditionalLookupOptionsDto(): ConditionalLookupOptionsValue {
    return this.conditionalLookupOptionsValue.toDto();
  }

  innerOptionsPatch(): Readonly<Record<string, unknown>> | undefined {
    return this.innerOptionsPatchValue;
  }

  /**
   * The ID of the field being looked up in the foreign table.
   */
  lookupFieldId(): FieldId {
    return this.conditionalLookupOptionsValue.lookupFieldId();
  }

  /**
   * The ID of the foreign table containing the lookup field.
   */
  foreignTableId(): TableId {
    return this.conditionalLookupOptionsValue.foreignTableId();
  }

  /**
   * Whether every field this lookup reads still exists on the host and foreign
   * tables. A replay that clears hasError must not backfill while a referenced
   * field is gone: the computed SQL drops the unresolved predicate and would
   * write values the filter excluded (T8887).
   */
  hasResolvableReferences(hostTable: Table, foreignTable: Table): boolean {
    const foreignFieldIds = new Set(foreignTable.getFields().map((field) => field.id().toString()));
    if (!foreignFieldIds.has(this.lookupFieldId().toString())) {
      return false;
    }

    const condition = this.conditionalLookupOptionsValue.condition();
    const sortFieldId = condition.sort()?.fieldId();
    if (sortFieldId && !foreignFieldIds.has(sortFieldId.toString())) {
      return false;
    }

    // Resolve the predicate exactly as the computed SQL does: left-hand fields
    // come from the foreign table, value references from the host table. A
    // host-only left-hand field or a missing reference fails here instead of
    // letting the builder drop the predicate later.
    return condition.toRecordConditionSpec(foreignTable, hostTable).isOk();
  }

  baseId(): BaseId | undefined {
    return this.conditionalLookupOptionsValue.baseId();
  }

  /**
   * Get the lookup target field from the foreign table.
   */
  lookupField(foreignTable: ForeignTable): Result<Field, DomainError> {
    return this.ensureForeignTable(foreignTable).andThen(() =>
      foreignTable.fieldById(this.lookupFieldId())
    );
  }

  /**
   * Get the cell value type based on the inner field.
   * If pending (inner field not resolved), returns string as default.
   */
  cellValueType(): Result<CellValueType, DomainError> {
    if (!this.innerFieldValue) {
      // Default to string for pending lookup fields
      return ok(CellValueType.string());
    }
    return this.innerFieldValue.accept(new FieldValueTypeVisitor()).map((vt) => vt.cellValueType);
  }

  /**
   * Get whether this is a multiple cell value field.
   * Uses the override value if set (from v1 persistence). When the override is
   * unset, an unambiguously scalar persisted dbFieldType implies single;
   * ambiguous JSON storage and absent storage default to multiple.
   */
  isMultipleCellValue(): Result<CellValueMultiplicity, DomainError> {
    return ok(this.multiplicityFromOverrideOrPersistedStorage(this.isMultipleCellValueOverride));
  }

  /**
   * Get the field value type (cellValueType + multiplicity).
   */
  fieldValueType(): Result<FieldValueType, DomainError> {
    return this.isMultipleCellValue().andThen((isMultipleCellValue) =>
      this.cellValueType().map((cellValueType) => ({
        cellValueType,
        isMultipleCellValue,
      }))
    );
  }

  validateForeignTables(context: ForeignTableValidationContext): Result<void, DomainError> {
    // Unlike regular LookupField, ConditionalLookupField does not have a linkFieldId
    // It directly references a foreign table and applies conditions

    // 1. Find the foreign table
    const foreignTable = context.foreignTables.find((candidate) =>
      candidate.id().equals(this.foreignTableId())
    );
    if (!foreignTable) {
      return err(
        domainError.invariant({ message: 'ConditionalLookupField foreign table not loaded' })
      );
    }

    // 2. Validate lookup field exists in foreign table and resolve inner field
    const ft = ForeignTable.from(foreignTable);
    const lookupFieldResult = ft.fieldById(this.lookupFieldId());
    if (lookupFieldResult.isErr()) {
      return err(
        domainError.notFound({
          message: 'ConditionalLookupField lookup field not found in foreign table',
        })
      );
    }

    const resolvedInnerField = lookupFieldResult.value;
    if (resolvedInnerField.type().equals(FieldType.button())) {
      return err(
        domainError.validation({ message: 'Button fields cannot be used as a lookup source' })
      );
    }
    // Keep explicit inner type/options (for example conditional lookup -> formula convert).
    // Only backfill from lookup target when the field is still pending.
    if (!this.innerFieldValue) {
      this.innerFieldValue = resolvedInnerField;
      this.normalizeInnerOptionsPatch(resolvedInnerField);
    }

    // The filter is user input resolved against the foreign and host tables at
    // execution time. A buildable-looking filter with an operator the target
    // field's value shape rejects must fail here as a request-validation error
    // instead of being persisted and killing the computed backfill later.
    const conditionValidation = validateForeignTableCondition(
      this.conditionalLookupOptionsValue.condition(),
      context,
      foreignTable
    );
    if (conditionValidation.isErr()) return err(conditionValidation.error);

    // 4. Set dependencies to host fields referenced by condition value expressions.
    // Foreign-table predicate fields are not same-table dependencies.
    const hostFieldIds = new Set(
      context.hostTable.getFields().map((field) => field.id().toString())
    );
    const conditionFieldIds = this.conditionalLookupOptionsValue
      .condition()
      .referencedFieldIds()
      .filter((fieldId) => hostFieldIds.has(fieldId.toString()));
    return this.ensureDependencies(conditionFieldIds);
  }

  private ensureDependencies(nextDependencies: ReadonlyArray<FieldId>): Result<void, DomainError> {
    const deduped = nextDependencies.filter(
      (fieldId, index, array) => array.findIndex((candidate) => candidate.equals(fieldId)) === index
    );
    const current = this.dependencies();

    if (current.length === 0) {
      return this.setDependencies(deduped);
    }

    const isSameSet =
      current.length === deduped.length &&
      current.every((fieldId) => deduped.some((candidate) => candidate.equals(fieldId)));
    if (isSameSet) {
      return ok(undefined);
    }

    return err(
      domainError.invariant({
        message:
          'ConditionalLookupField dependencies conflict with resolved foreign-table dependencies',
      })
    );
  }

  duplicate(params: FieldDuplicateParams): Result<Field, DomainError> {
    const isMultipleResult = this.isMultipleCellValue();
    const isMultipleCellValue = isMultipleResult.isOk()
      ? isMultipleResult.value.isMultiple()
      : undefined;
    const duplicateInnerField = this.resolveDuplicateInnerField(params.foreignTables);
    const innerOptionsPatch =
      duplicateInnerField && this.shouldMirrorTargetSelectOptions(duplicateInnerField)
        ? undefined
        : this.innerOptionsPatchValue;

    if (duplicateInnerField ?? this.innerFieldValue) {
      return ConditionalLookupField.create({
        id: params.newId,
        name: params.newName,
        innerField: duplicateInnerField ?? this.innerFieldValue!,
        conditionalLookupOptions: this.conditionalLookupOptions(),
        isMultipleCellValue,
        dependencies: this.dependencies(),
        innerOptionsPatch,
      });
    }

    return ConditionalLookupField.createPending({
      id: params.newId,
      name: params.newName,
      conditionalLookupOptions: this.conditionalLookupOptions(),
      isMultipleCellValue,
      dependencies: this.dependencies(),
      innerOptionsPatch,
    });
  }

  private resolveDuplicateInnerField(foreignTables?: ReadonlyArray<Table>): Field | undefined {
    if (!foreignTables || foreignTables.length === 0) {
      return this.innerFieldValue;
    }

    const foreignTable = foreignTables.find((candidate) =>
      candidate.id().equals(this.foreignTableId())
    );
    if (!foreignTable) {
      return this.innerFieldValue;
    }

    const targetFieldResult = foreignTable.getField((field) =>
      field.id().equals(this.lookupFieldId())
    );
    if (targetFieldResult.isErr()) {
      return this.innerFieldValue;
    }

    const targetField = targetFieldResult.value;
    if (
      this.innerFieldValue &&
      this.shouldMirrorTargetSelectOptions(this.innerFieldValue) &&
      this.shouldMirrorTargetSelectOptions(targetField)
    ) {
      return targetField;
    }

    return this.innerFieldValue;
  }

  private normalizeInnerOptionsPatch(resolvedTargetField: Field): void {
    if (this.shouldMirrorTargetSelectOptions(resolvedTargetField)) {
      this.innerOptionsPatchValue = undefined;
      return;
    }

    const sourceOptionsResult = resolvedTargetField.accept(new FieldOptionsDtoVisitor());
    if (sourceOptionsResult.isErr()) return;
    this.innerOptionsPatchValue = inferLookupDisplayOptionsPatch(
      this.innerOptionsPatchValue,
      sourceOptionsResult.value
    );
  }

  private shouldMirrorTargetSelectOptions(field: Field): boolean {
    return field instanceof SingleSelectField || field instanceof MultipleSelectField;
  }

  accept<T = void>(visitor: IFieldVisitor<T>): Result<T, DomainError> {
    return visitor.visitConditionalLookupField(this);
  }

  /**
   * Respond to updates of fields referenced by this conditional lookup filter.
   *
   * When a referenced field is type-converted, filter semantics may become invalid
   * (for example, user-field comparison converted to text). Mark the lookup as errored.
   */
  onDependencyUpdated(
    updatedField: Field,
    updateSpecs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>,
    context: FieldUpdateContext
  ): Result<ISpecification<Table, ITableSpecVisitor> | undefined, DomainError> {
    const specs: ISpecification<Table, ITableSpecVisitor>[] = [];
    let currentField: ConditionalLookupField = this; // NOSONAR typescript:S7740 -- reassigned below; it is not a plain alias of `this`

    const isLookupTargetUpdated = updatedField.id().equals(this.lookupFieldId());
    const hasLookupTargetSelectOptionChanges = hasFieldSelectOptionChanges(
      updatedField,
      updateSpecs
    );
    const hasTypeConversion = updateSpecs.some(
      (spec) => spec instanceof TableUpdateFieldTypeSpec && spec.isTypeConversion()
    );

    if (isLookupTargetUpdated && (hasTypeConversion || hasLookupTargetSelectOptionChanges)) {
      let nextInnerField: Field = updatedField;
      const foreignTable = context.foreignTables.find((candidate) =>
        candidate.id().equals(this.foreignTableId())
      );
      if (foreignTable) {
        const foreignTableResult = ForeignTable.from(foreignTable).fieldById(this.lookupFieldId());
        if (foreignTableResult.isOk()) {
          nextInnerField = foreignTableResult.value;
        }
      }

      const multiplicityResult = this.isMultipleCellValue();
      if (multiplicityResult.isErr()) {
        return err(multiplicityResult.error);
      }

      const nextFieldResult = ConditionalLookupField.create({
        id: this.id(),
        name: this.name(),
        innerField: nextInnerField,
        conditionalLookupOptions: this.conditionalLookupOptionsValue,
        isMultipleCellValue: multiplicityResult.value.isMultiple(),
        dependencies: this.dependencies(),
        innerOptionsPatch: hasTypeConversion ? undefined : this.innerOptionsPatchValue,
      });
      if (nextFieldResult.isErr()) {
        return err(nextFieldResult.error);
      }

      currentField = nextFieldResult.value;
      specs.push(TableUpdateFieldTypeSpec.create(this, currentField));
      if (hasTypeConversion) {
        return ok(composeAndSpecsOrUndefined(specs));
      }
    }

    const condition = this.conditionalLookupOptionsValue.condition();
    const referencesUpdatedField = condition.referencesField(updatedField.id());
    if (!referencesUpdatedField) {
      return ok(composeAndSpecsOrUndefined(specs));
    }

    const plan = buildFieldFilterSyncPlan(updatedField, updateSpecs);
    if (hasTypeConversion && !this.hasError().isError()) {
      specs.push(TableUpdateFieldHasErrorSpec.setError(this.id(), this.hasError()));
      return ok(composeAndSpecsOrUndefined(specs));
    }

    if (!hasSelectOptionValueChanges(plan)) {
      return ok(composeAndSpecsOrUndefined(specs));
    }

    const optionsDto = this.conditionalLookupOptionsValue.toDto();
    const conditionDto = optionsDto.condition;
    const currentFilter = conditionDto.filter;
    if (currentFilter == null) {
      return ok(composeAndSpecsOrUndefined(specs));
    }

    if (!hasFieldReferenceInFilter(currentFilter, updatedField.id())) {
      return ok(composeAndSpecsOrUndefined(specs));
    }

    const nextFilter = syncFilterByFieldChanges(currentFilter, updatedField.id(), plan);
    if (isEquivalentFilter(currentFilter, nextFilter)) {
      return ok(composeAndSpecsOrUndefined(specs));
    }

    if (nextFilter == null) {
      if (!this.hasError().isError()) {
        specs.push(TableUpdateFieldHasErrorSpec.setError(this.id(), this.hasError()));
      }
      return ok(composeAndSpecsOrUndefined(specs));
    }

    const currentOptions = currentField.conditionalLookupOptions();
    const currentOptionsDto = currentOptions.toDto();
    const nextOptionsResult = ConditionalLookupOptions.create({
      ...currentOptionsDto,
      condition: {
        ...currentOptionsDto.condition,
        filter: nextFilter,
      },
    });
    if (nextOptionsResult.isErr()) {
      return err(nextOptionsResult.error);
    }

    const multiplicityResult = currentField.isMultipleCellValue();
    if (multiplicityResult.isErr()) {
      return err(multiplicityResult.error);
    }

    const nextFieldResult = currentField
      .innerField()
      .andThen((innerField) =>
        ConditionalLookupField.create({
          id: currentField.id(),
          name: currentField.name(),
          innerField,
          conditionalLookupOptions: nextOptionsResult.value,
          isMultipleCellValue: multiplicityResult.value.isMultiple(),
          dependencies: currentField.dependencies(),
          innerOptionsPatch: currentField.innerOptionsPatch(),
        })
      )
      .orElse(() =>
        ConditionalLookupField.createPending({
          id: currentField.id(),
          name: currentField.name(),
          conditionalLookupOptions: nextOptionsResult.value,
          isMultipleCellValue: multiplicityResult.value.isMultiple(),
          dependencies: currentField.dependencies(),
          innerOptionsPatch: currentField.innerOptionsPatch(),
        })
      );
    if (nextFieldResult.isErr()) {
      return err(nextFieldResult.error);
    }

    specs.push(TableUpdateFieldTypeSpec.create(currentField, nextFieldResult.value));
    return ok(composeAndSpecsOrUndefined(specs));
  }

  onFieldDeleted(
    deletedField: Field,
    context: FieldDeletionContext
  ): Result<FieldDeletionReaction | undefined, DomainError> {
    const deletedFromHostTable = context.sourceTable.id().equals(context.table.id());
    const deletedFromForeignTable = context.sourceTable.id().equals(this.foreignTableId());
    const optionsDto = this.conditionalLookupOptionsValue.toDto();
    const condition = this.conditionalLookupOptionsValue.condition();
    const conditionReferencesDeletedField = condition.referencesField(deletedField.id());
    const deletedSortField =
      deletedFromForeignTable && condition.sort()?.fieldId().equals(deletedField.id());

    if (deletedSortField && !deletedField.id().equals(this.lookupFieldId())) {
      const nextOptionsResult = ConditionalLookupOptions.create({
        ...optionsDto,
        condition: {
          ...optionsDto.condition,
          sort: undefined,
        },
      });
      if (nextOptionsResult.isErr()) {
        return err(nextOptionsResult.error);
      }

      const multiplicityResult = this.isMultipleCellValue();
      if (multiplicityResult.isErr()) {
        return err(multiplicityResult.error);
      }

      const nextFieldResult = this.innerField()
        .andThen((innerField) =>
          ConditionalLookupField.create({
            id: this.id(),
            name: this.name(),
            innerField,
            conditionalLookupOptions: nextOptionsResult.value,
            isMultipleCellValue: multiplicityResult.value.isMultiple(),
            dependencies: this.dependencies(),
            innerOptionsPatch: this.innerOptionsPatchValue,
          })
        )
        .orElse(() =>
          ConditionalLookupField.createPending({
            id: this.id(),
            name: this.name(),
            conditionalLookupOptions: nextOptionsResult.value,
            isMultipleCellValue: multiplicityResult.value.isMultiple(),
            dependencies: this.dependencies(),
            innerOptionsPatch: this.innerOptionsPatchValue,
          })
        );
      if (nextFieldResult.isErr()) {
        return err(nextFieldResult.error);
      }

      const specs: Array<ISpecification<Table, ITableSpecVisitor>> = [
        TableUpdateFieldTypeSpec.create(this, nextFieldResult.value),
      ];
      if (this.hasError().isError()) {
        specs.push(TableUpdateFieldHasErrorSpec.setError(this.id(), this.hasError()));
      }

      const spec = composeAndSpecsOrUndefined(specs);
      if (!spec) {
        return ok(undefined);
      }

      return ok({
        spec,
        relatedFieldIds: [this.id()],
      });
    }

    const shouldSetError =
      (deletedFromHostTable && conditionReferencesDeletedField) ||
      (deletedFromForeignTable &&
        (deletedField.id().equals(this.lookupFieldId()) || conditionReferencesDeletedField));

    if (!shouldSetError || this.hasError().isError()) {
      return ok(undefined);
    }

    return ok({
      spec: TableUpdateFieldHasErrorSpec.setError(this.id(), this.hasError()),
      relatedFieldIds: [this.id()],
    });
  }

  onTableDeleted(
    deletedTable: Table,
    _context: TableDeletionContext
  ): Result<TableDeletionReaction | undefined, DomainError> {
    if (!deletedTable.id().equals(this.foreignTableId()) || this.hasError().isError()) {
      return ok(undefined);
    }

    return ok({
      spec: TableUpdateFieldHasErrorSpec.setError(this.id(), this.hasError()),
    });
  }

  private ensureForeignTable(foreignTable: ForeignTable): Result<void, DomainError> {
    if (!foreignTable.id().equals(this.foreignTableId())) {
      return err(
        domainError.unexpected({
          message: 'ForeignTable does not match ConditionalLookupField foreign table',
        })
      );
    }
    return ok(undefined);
  }
}
