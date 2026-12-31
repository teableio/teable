import type {
  DomainError,
  FieldId,
  ISpecification,
  ITableSpecVisitor,
  TableAddFieldSpec,
  TableAddFieldsSpec,
  TableAddViewSpec,
  TableEnsureViewRowOrderSpec,
  TableRemoveViewSpec,
  TableRenameViewSpec,
  TableUpdateViewDescriptionSpec,
  TableUpdateViewLockedSpec,
  TableUpdateViewOrderSpec,
  TableUpdateViewOptionsSpec,
  TableUpdateViewShareIdSpec,
  TableUpdateViewShareMetaSpec,
  TableUpdateViewShareStateSpec,
  TableAddSelectOptionsSpec,
  TableByBaseIdSpec,
  TableByIdSpec,
  TableByViewIdSpec,
  TableWithViewIdsSpec,
  TableWithPrimaryFieldSpec,
  TableWithFieldIdsSpec,
  TableByIncomingReferenceToTableSpec,
  TableByIdsSpec,
  TableByNameLikeSpec,
  TableByNameSpec,
  TableDuplicateFieldSpec,
  TableRemoveFieldSpec,
  TableUpdateViewColumnMetaSpec,
  TableUpdateViewQueryDefaultsSpec,
  TableRenameSpec,
  TableUpdatePropertiesSpec,
  // Common field update specs
  TableUpdateFieldNameSpec,
  TableUpdateFieldTypeSpec,
  TableUpdateFieldConstraintsSpec,
  TableUpdateFieldDbFieldNameSpec,
  TableUpdateFieldAiConfigSpec,
  TableUpdateFieldDescriptionSpec,
  TableUpdateFieldHasErrorSpec,
  // Field-type-specific update specs
  UpdateSingleLineTextShowAsSpec,
  UpdateSingleLineTextDefaultValueSpec,
  UpdateLongTextDefaultValueSpec,
  UpdateLongTextShowAsSpec,
  UpdateNumberFormattingSpec,
  UpdateNumberShowAsSpec,
  UpdateNumberDefaultValueSpec,
  UpdateDateFormattingSpec,
  UpdateDateDefaultValueSpec,
  UpdateCheckboxDefaultValueSpec,
  UpdateRatingMaxSpec,
  UpdateRatingIconSpec,
  UpdateRatingColorSpec,
  UpdateUserMultiplicitySpec,
  UpdateAttachmentPublicAccessSpec,
  UpdateUserNotificationSpec,
  UpdateUserDefaultValueSpec,
  UpdateButtonLabelSpec,
  UpdateButtonColorSpec,
  UpdateButtonMaxCountSpec,
  UpdateButtonResetCountSpec,
  UpdateButtonWorkflowSpec,
  UpdateSingleSelectOptionsSpec,
  UpdateSingleSelectDefaultValueSpec,
  UpdateSingleSelectAutoNewOptionsSpec,
  UpdateMultipleSelectOptionsSpec,
  UpdateMultipleSelectDefaultValueSpec,
  UpdateMultipleSelectAutoNewOptionsSpec,
  UpdateFormulaExpressionSpec,
  UpdateFormulaFormattingSpec,
  UpdateFormulaShowAsSpec,
  UpdateFormulaTimeZoneSpec,
  UpdateLinkConfigSpec,
  UpdateLinkRelationshipSpec,
  UpdateLookupOptionsSpec,
  UpdateRollupConfigSpec,
  UpdateRollupExpressionSpec,
  UpdateRollupFormattingSpec,
  UpdateRollupShowAsSpec,
  UpdateRollupTimeZoneSpec,
  RemoveSymmetricLinkFieldSpec,
} from '@teable/v2-core';
import { FieldValueTypeVisitor } from '@teable/v2-core';
import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

/**
 * Visitor that collects field IDs whose stored values change during schema updates.
 *
 * Two categories:
 * - **selfBackfillFieldIds**: Computed fields whose definition changed and need own recomputation
 * - **valueChangedFieldIds**: Fields whose stored values were changed by SQL (dependents need cascade)
 */
export type FieldValueChangeCollectorOptions = {
  /**
   * True while an undo/redo snapshot replay owns the field's stored error state.
   * Only a replay may turn a rebuilt field's hasError into a recompute signal.
   */
  undoRedoReplay?: boolean;
};

export class FieldValueChangeCollectorVisitor implements ITableSpecVisitor<void> {
  constructor(private readonly options: FieldValueChangeCollectorOptions = {}) {}

  private readonly selfBackfillFieldIdSet = new Map<string, FieldId>();
  private readonly valueChangedFieldIdSet = new Map<string, FieldId>();
  private readonly deferredBackfillFieldIdSet = new Map<string, FieldId>();
  private readonly removedFieldIdSet = new Map<string, FieldId>();
  private readonly preservedStoredFieldIdSet = new Map<string, FieldId>();
  private dbStorageTypeChanged = false;

  selfBackfillFields(): ReadonlyArray<FieldId> {
    return [...this.selfBackfillFieldIdSet.values()];
  }

  valueChangedFields(): ReadonlyArray<FieldId> {
    return [...this.valueChangedFieldIdSet.values()];
  }

  deferredBackfillFields(): ReadonlyArray<FieldId> {
    return [...this.deferredBackfillFieldIdSet.values()];
  }

  preservedStoredFields(): ReadonlyArray<FieldId> {
    return [...this.preservedStoredFieldIdSet.values()];
  }

  /**
   * Fields this mutation removes (including symmetric link fields removed as a
   * side effect). Their physical columns are dropped with them, so pending
   * backfill work that targets them cannot make progress any more.
   */
  removedFields(): ReadonlyArray<FieldId> {
    return [...this.removedFieldIdSet.values()];
  }

  /**
   * Whether backfill must avoid DISTINCT comparisons across possible type changes.
   * Lookup retargeting sets this conservatively even when its result type is unchanged.
   * It must not suppress dependency recomputation; deferredBackfillFields controls
   * ordering when actual type conversions require updated dependent metadata first.
   */
  hasDbStorageTypeChange(): boolean {
    return this.dbStorageTypeChanged;
  }

  private addSelfBackfill(fieldId: FieldId): void {
    this.selfBackfillFieldIdSet.set(fieldId.toString(), fieldId);
  }

  private addValueChanged(fieldId: FieldId): void {
    this.valueChangedFieldIdSet.set(fieldId.toString(), fieldId);
  }

  private addDeferredBackfill(fieldId: FieldId): void {
    this.deferredBackfillFieldIdSet.set(fieldId.toString(), fieldId);
  }

  private addRemovedField(fieldId: FieldId): void {
    this.removedFieldIdSet.set(fieldId.toString(), fieldId);
  }

  visit(_: ISpecification): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableRename(_spec: TableRenameSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateProperties(_spec: TableUpdatePropertiesSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableAddField(_spec: TableAddFieldSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableAddFields(_spec: TableAddFieldsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableAddView(_spec: TableAddViewSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableEnsureViewRowOrder(_spec: TableEnsureViewRowOrderSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableRemoveView(_spec: TableRemoveViewSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableRenameView(_spec: TableRenameViewSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewDescription(
    _spec: TableUpdateViewDescriptionSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewLocked(_spec: TableUpdateViewLockedSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewOrder(_spec: TableUpdateViewOrderSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableAddSelectOptions(_spec: TableAddSelectOptionsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableDuplicateField(spec: TableDuplicateFieldSpec): Result<void, DomainError> {
    if (spec.newField().computed().toBoolean()) {
      this.addSelfBackfill(spec.newField().id());
    }
    return ok(undefined);
  }

  visitTableRemoveField(spec: TableRemoveFieldSpec): Result<void, DomainError> {
    this.addRemovedField(spec.field().id());
    return ok(undefined);
  }

  visitTableUpdateViewColumnMeta(_spec: TableUpdateViewColumnMetaSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewOptions(_spec: TableUpdateViewOptionsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewShareMeta(_spec: TableUpdateViewShareMetaSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewShareId(_spec: TableUpdateViewShareIdSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewShareState(_spec: TableUpdateViewShareStateSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateViewQueryDefaults(
    _spec: TableUpdateViewQueryDefaultsSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableByBaseId(_spec: TableByBaseIdSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableById(_spec: TableByIdSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableByViewId(_spec: TableByViewIdSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableWithViewIds(_spec: TableWithViewIdsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableWithPrimaryField(_spec: TableWithPrimaryFieldSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableWithFieldIds(_spec: TableWithFieldIdsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableByIncomingReferenceToTable(
    _spec: TableByIncomingReferenceToTableSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableByIds(_spec: TableByIdsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableByName(_spec: TableByNameSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableByNameLike(_spec: TableByNameLikeSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Common Field Update specs ============

  visitTableUpdateFieldName(_spec: TableUpdateFieldNameSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateFieldDbFieldName(
    _spec: TableUpdateFieldDbFieldNameSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateFieldType(spec: TableUpdateFieldTypeSpec): Result<void, DomainError> {
    if (spec.isTypeConversion()) {
      // singleSelect → text/longText keeps the column and every cell. There is
      // no SQL rewrite, so treating it as a value change would still run the
      // computed planner/cascade over the whole table.
      if (spec.isValuePreservingConversion()) {
        return ok(undefined);
      }

      const fieldId = spec.newField().id();
      const newIsComputed = spec.newField().computed().toBoolean();
      // Type conversion rewrites stored values (or value shape), so dependents
      // must be cascaded after schema statements are applied.
      this.addValueChanged(fieldId);

      // If the new field is computed, it also needs self-backfill.
      if (newIsComputed) {
        this.addSelfBackfill(fieldId);
      }

      const vtVisitor = new FieldValueTypeVisitor();
      const oldVt = spec.oldField().accept(vtVisitor);
      const newVt = spec.newField().accept(vtVisitor);
      if (
        oldVt.isOk() &&
        newVt.isOk() &&
        (!oldVt.value.cellValueType.equals(newVt.value.cellValueType) ||
          !oldVt.value.isMultipleCellValue.equals(newVt.value.isMultipleCellValue))
      ) {
        this.dbStorageTypeChanged = true;
        // Revisit the dependency closure after field-update side effects have
        // brought every computed field's metadata and physical column up to date.
        this.addDeferredBackfill(fieldId);
      }
    } else if (spec.newField().computed().toBoolean()) {
      const fieldType = spec.newField().type().toString();
      if (fieldType === 'lastModifiedTime' || fieldType === 'lastModifiedBy') {
        // Tracking configuration controls future writes, not historical stamps.
        // Keep stored values for undo while still refreshing dependents.
        this.addValueChanged(spec.newField().id());
        this.preservedStoredFieldIdSet.set(spec.newField().id().toString(), spec.newField().id());
        return ok(undefined);
      }

      const oldField = spec.oldField() as {
        type(): { toString(): string };
        hasError(): { isError(): boolean };
        conditionalLookupOptions?: () => { equals(other: unknown): boolean };
      };
      const newField = spec.newField() as {
        type(): { toString(): string };
        hasError(): { isError(): boolean };
        conditionalLookupOptions?: () => { equals(other: unknown): boolean };
      };
      const isConditionalLookupOptionsOnlyUpdate =
        oldField.type().toString() === 'conditionalLookup' &&
        newField.type().toString() === 'conditionalLookup' &&
        typeof oldField.conditionalLookupOptions === 'function' &&
        typeof newField.conditionalLookupOptions === 'function' &&
        oldField.conditionalLookupOptions().equals(newField.conditionalLookupOptions());
      // Rebuilding a field from its definition also drops a stored hasError. On an
      // undo/redo replay that drop is the only signal that a failed conditionalLookup
      // recovered: the replay restored the missing dependency first, so the values
      // written while it was gone must be recomputed (T8887). Ordinary updates keep
      // the options-only skip; a lookup whose referenced fields are still missing
      // must not backfill without its predicate.
      const replayClearsError =
        this.options.undoRedoReplay === true &&
        oldField.hasError().isError() &&
        !newField.hasError().isError();
      if (isConditionalLookupOptionsOnlyUpdate && !replayClearsError) {
        return ok(undefined);
      }

      // Same-type update to a computed field (e.g., conditionalLookup options or
      // conditionalRollup config/expression changed). The computed definition
      // changed, so self-backfill is needed to recompute values.
      this.addSelfBackfill(spec.newField().id());
    }
    return ok(undefined);
  }

  visitTableUpdateFieldConstraints(
    _spec: TableUpdateFieldConstraintsSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateFieldAiConfig(_spec: TableUpdateFieldAiConfigSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateFieldDescription(
    _spec: TableUpdateFieldDescriptionSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitTableUpdateFieldHasError(spec: TableUpdateFieldHasErrorSpec): Result<void, DomainError> {
    if (spec.isSettingError()) {
      this.addValueChanged(spec.fieldId());
    } else {
      this.addSelfBackfill(spec.fieldId());
    }
    return ok(undefined);
  }

  // ============ SingleLineText Update specs ============

  visitUpdateSingleLineTextShowAs(
    _spec: UpdateSingleLineTextShowAsSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateSingleLineTextDefaultValue(
    _spec: UpdateSingleLineTextDefaultValueSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ LongText Update specs ============

  visitUpdateLongTextShowAs(_spec: UpdateLongTextShowAsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateLongTextDefaultValue(
    _spec: UpdateLongTextDefaultValueSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Number Update specs ============

  visitUpdateNumberFormatting(_spec: UpdateNumberFormattingSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateNumberShowAs(_spec: UpdateNumberShowAsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateNumberDefaultValue(_spec: UpdateNumberDefaultValueSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Date Update specs ============

  visitUpdateDateFormatting(_spec: UpdateDateFormattingSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateDateDefaultValue(_spec: UpdateDateDefaultValueSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Checkbox Update specs ============

  visitUpdateCheckboxDefaultValue(
    _spec: UpdateCheckboxDefaultValueSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Rating Update specs ============

  visitUpdateRatingMax(spec: UpdateRatingMaxSpec): Result<void, DomainError> {
    if (spec.isMaxReducing()) {
      this.addValueChanged(spec.fieldId());
    }
    return ok(undefined);
  }

  visitUpdateRatingIcon(_spec: UpdateRatingIconSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateRatingColor(_spec: UpdateRatingColorSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ User Update specs ============

  visitUpdateUserMultiplicity(spec: UpdateUserMultiplicitySpec): Result<void, DomainError> {
    this.addValueChanged(spec.fieldId());
    return ok(undefined);
  }

  visitUpdateAttachmentPublicAccess(
    _spec: UpdateAttachmentPublicAccessSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateUserNotification(_spec: UpdateUserNotificationSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateUserDefaultValue(_spec: UpdateUserDefaultValueSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Button Update specs ============

  visitUpdateButtonLabel(_spec: UpdateButtonLabelSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateButtonColor(_spec: UpdateButtonColorSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateButtonMaxCount(_spec: UpdateButtonMaxCountSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateButtonResetCount(_spec: UpdateButtonResetCountSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateButtonWorkflow(spec: UpdateButtonWorkflowSpec): Result<void, DomainError> {
    if (spec.previousWorkflow()?.toDto().id !== spec.nextWorkflow()?.toDto().id) {
      this.addValueChanged(spec.fieldId());
    }
    return ok(undefined);
  }

  // ============ SingleSelect Update specs ============

  visitUpdateSingleSelectOptions(spec: UpdateSingleSelectOptionsSpec): Result<void, DomainError> {
    if (spec.renamedOptions().length > 0 || spec.removedOptions().length > 0) {
      this.addValueChanged(spec.fieldId());
    }
    return ok(undefined);
  }

  visitUpdateSingleSelectDefaultValue(
    _spec: UpdateSingleSelectDefaultValueSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateSingleSelectAutoNewOptions(
    _spec: UpdateSingleSelectAutoNewOptionsSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ MultipleSelect Update specs ============

  visitUpdateMultipleSelectOptions(
    spec: UpdateMultipleSelectOptionsSpec
  ): Result<void, DomainError> {
    if (spec.renamedOptions().length > 0 || spec.removedOptions().length > 0) {
      this.addValueChanged(spec.fieldId());
    }
    return ok(undefined);
  }

  visitUpdateMultipleSelectDefaultValue(
    _spec: UpdateMultipleSelectDefaultValueSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateMultipleSelectAutoNewOptions(
    _spec: UpdateMultipleSelectAutoNewOptionsSpec
  ): Result<void, DomainError> {
    return ok(undefined);
  }

  // ============ Formula Update specs ============

  visitUpdateFormulaExpression(spec: UpdateFormulaExpressionSpec): Result<void, DomainError> {
    this.addSelfBackfill(spec.fieldId());
    this.addValueChanged(spec.fieldId());
    if (spec.hasDbStorageTypeChange()) {
      // Formula expression changes may alter the result DB type (e.g. number -> text).
      // Skip DISTINCT filtering during backfill to avoid cross-type comparison errors.
      this.dbStorageTypeChanged = true;
      this.addDeferredBackfill(spec.fieldId());
    }
    return ok(undefined);
  }

  visitUpdateFormulaFormatting(_spec: UpdateFormulaFormattingSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateFormulaShowAs(_spec: UpdateFormulaShowAsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateFormulaTimeZone(_spec: UpdateFormulaTimeZoneSpec): Result<void, DomainError> {
    this.addSelfBackfill(_spec.fieldId());
    return ok(undefined);
  }

  // ============ Link Update specs ============

  visitUpdateLinkConfig(spec: UpdateLinkConfigSpec): Result<void, DomainError> {
    if (!spec.previousConfig().lookupFieldId().equals(spec.nextConfig().lookupFieldId())) {
      this.addSelfBackfill(spec.fieldId());
    }
    return ok(undefined);
  }

  visitUpdateLinkRelationship(spec: UpdateLinkRelationshipSpec): Result<void, DomainError> {
    this.addDeferredBackfill(spec.fieldId());
    return ok(undefined);
  }

  // ============ Lookup Update specs ============

  visitUpdateLookupOptions(spec: UpdateLookupOptionsSpec): Result<void, DomainError> {
    if (spec.displayOnly) {
      // Link titles and text formulas store formatted text. Keep the raw lookup cells.
      this.addValueChanged(spec.fieldId());
      this.preservedStoredFieldIdSet.set(spec.fieldId().toString(), spec.fieldId());
      return ok(undefined);
    }
    this.addSelfBackfill(spec.fieldId());
    // When the lookupFieldId changes, the inner field type may change
    // (e.g. text → number), which alters the DB column type.
    // Skip the DISTINCT filter to avoid type-mismatch errors during backfill.
    if (!spec.previousOptions().lookupFieldId().equals(spec.nextOptions().lookupFieldId())) {
      this.dbStorageTypeChanged = true;
    }
    return ok(undefined);
  }

  // ============ Rollup Update specs ============

  visitUpdateRollupConfig(spec: UpdateRollupConfigSpec): Result<void, DomainError> {
    this.addSelfBackfill(spec.fieldId());
    return ok(undefined);
  }

  visitUpdateRollupExpression(spec: UpdateRollupExpressionSpec): Result<void, DomainError> {
    this.addSelfBackfill(spec.fieldId());
    return ok(undefined);
  }

  visitUpdateRollupFormatting(_spec: UpdateRollupFormattingSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateRollupShowAs(_spec: UpdateRollupShowAsSpec): Result<void, DomainError> {
    return ok(undefined);
  }

  visitUpdateRollupTimeZone(_spec: UpdateRollupTimeZoneSpec): Result<void, DomainError> {
    this.addSelfBackfill(_spec.fieldId());
    return ok(undefined);
  }

  // RemoveSymmetricLinkField
  visitRemoveSymmetricLinkField(spec: RemoveSymmetricLinkFieldSpec): Result<void, DomainError> {
    // The symmetric field's JSONB column is dropped with it even though the
    // junction table survives the twoWay → oneWay conversion.
    this.addRemovedField(spec.fieldId());
    return ok(undefined);
  }
}
