import {
  ActorId,
  ConditionalLookupField,
  ConditionalLookupOptions,
  DbFieldName,
  FieldId,
  FieldName,
  FormulaExpression,
  LinkFieldConfig,
  LookupField,
  LookupOptions,
  RatingMax,
  RollupExpression,
  RollupFieldConfig,
  FieldHasError,
  RemoveSymmetricLinkFieldSpec,
  SelectOption,
  TableRemoveFieldSpec,
  TableUpdateFieldHasErrorSpec,
  TableUpdateFieldNameSpec,
  TableUpdateFieldTypeSpec,
  UpdateFormulaExpressionSpec,
  UpdateLinkConfigSpec,
  UpdateLinkRelationshipSpec,
  UpdateLookupOptionsSpec,
  UpdateMultipleSelectOptionsSpec,
  UpdateRatingMaxSpec,
  UpdateRollupConfigSpec,
  UpdateRollupExpressionSpec,
  UpdateSingleSelectOptionsSpec,
  UpdateUserMultiplicitySpec,
  UserMultiplicity,
  buildUpdateFieldSpecs,
  createFormulaField,
  createLongTextField,
  fieldUpdateSpecRequiresDataRewrite,
  startOperationAttribution,
} from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import { FieldValueChangeCollectorVisitor } from '../FieldValueChangeCollectorVisitor';
import {
  createNumField,
  createSingleSelField,
  createTextField,
  createValidFieldId,
} from './helpers/fieldFactories';

const mkFieldId = (seed: string) => FieldId.create(createValidFieldId(seed))._unsafeUnwrap();
const mkDbFieldName = (name: string) => DbFieldName.rehydrate(name)._unsafeUnwrap();
const mkFieldName = (name: string) => FieldName.create(name)._unsafeUnwrap();
const mkLinkConfig = (params: {
  relationship: string;
  foreignTableId: string;
  lookupFieldId: string;
  isOneWay?: boolean;
  symmetricFieldId?: string;
  fkHostTableName?: string;
  selfKeyName?: string;
  foreignKeyName?: string;
  filter?: unknown;
}) => LinkFieldConfig.create(params)._unsafeUnwrap();

describe('FieldValueChangeCollectorVisitor', () => {
  describe('visitTableUpdateFieldHasError', () => {
    it('self-backfills the field when clearing an error', () => {
      const fieldId = mkFieldId('clearError');
      const spec = TableUpdateFieldHasErrorSpec.clearError(fieldId, FieldHasError.error());
      const visitor = new FieldValueChangeCollectorVisitor();

      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });

    it('propagates dependents when setting an error', () => {
      const fieldId = mkFieldId('setError');
      const spec = TableUpdateFieldHasErrorSpec.setError(fieldId, FieldHasError.ok());
      const visitor = new FieldValueChangeCollectorVisitor();

      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });
  });

  // ============ TableUpdateFieldTypeSpec ============

  describe('visitTableUpdateFieldType', () => {
    it('should collect valueChangedFieldIds for non-computed type conversion', () => {
      const oldField = createTextField('textA', 'Text', 'text_col')._unsafeUnwrap();
      const newField = createNumField('textA', 'Number', 'text_col')._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([
        newField.id().toString(),
      ]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });

    it('should not collect valueChangedFieldIds for value-preserving singleSelect → text', () => {
      const oldField = createSingleSelField('selPres', 'Status', 'status_col')._unsafeUnwrap();
      const newField = createTextField('selPres', 'Status', 'status_col')._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(spec.isValuePreservingConversion()).toBe(true);
      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
      expect(visitor.hasDbStorageTypeChange()).toBe(false);
    });

    it('should collect both valueChanged and selfBackfill when new field is computed', () => {
      const oldField = createTextField('textB', 'Text', 'text_col')._unsafeUnwrap();
      const expression = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const newField = createFormulaField({
        id: mkFieldId('textB'),
        name: mkFieldName('Formula'),
        expression,
      })._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      const fieldIdStr = newField.id().toString();
      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldIdStr]);
      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldIdStr]);
    });

    it('should not collect anything when types are the same and non-computed', () => {
      const oldField = createTextField('textC', 'Text', 'text_col')._unsafeUnwrap();
      const newField = createTextField('textC', 'Text Renamed', 'text_col')._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });

    it('should collect selfBackfill for same-type computed field definition change', () => {
      const expr1 = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const expr2 = FormulaExpression.create('2 + 2')._unsafeUnwrap();
      const oldField = createFormulaField({
        id: mkFieldId('fmlST'),
        name: mkFieldName('Formula'),
        expression: expr1,
      })._unsafeUnwrap();
      const newField = createFormulaField({
        id: mkFieldId('fmlST'),
        name: mkFieldName('Formula'),
        expression: expr2,
      })._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      const fieldIdStr = newField.id().toString();
      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldIdStr]);
      // Not a type conversion, so no valueChanged
      expect(visitor.valueChangedFields()).toEqual([]);
    });

    it('skips self-backfill for a conditionalLookup whose options did not change', () => {
      const conditionalLookupId = mkFieldId('condLookupNoop');
      const buildConditionalLookup = () =>
        ConditionalLookupField.create({
          id: conditionalLookupId,
          name: mkFieldName('Conditional Lookup'),
          innerField: createTextField('condInner', 'Inner', 'inner_col')._unsafeUnwrap(),
          conditionalLookupOptions: ConditionalLookupOptions.create({
            foreignTableId: `tbl${'c'.repeat(16)}`,
            lookupFieldId: createValidFieldId('condSource'),
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [
                  { fieldId: createValidFieldId('condFilter'), operator: 'is', value: 'x' },
                ],
              },
            },
          })._unsafeUnwrap(),
        })._unsafeUnwrap();

      const spec = TableUpdateFieldTypeSpec.create(
        buildConditionalLookup(),
        buildConditionalLookup()
      );
      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });

    it('self-backfills a conditionalLookup whose stored error cleared without an options change (T8887)', () => {
      const conditionalLookupId = mkFieldId('condLookupRecovered');
      const buildConditionalLookup = () =>
        ConditionalLookupField.create({
          id: conditionalLookupId,
          name: mkFieldName('Conditional Lookup'),
          innerField: createTextField('condInner2', 'Inner', 'inner_col2')._unsafeUnwrap(),
          conditionalLookupOptions: ConditionalLookupOptions.create({
            foreignTableId: `tbl${'d'.repeat(16)}`,
            lookupFieldId: createValidFieldId('condSource2'),
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [
                  { fieldId: createValidFieldId('condFilter2'), operator: 'is', value: 'x' },
                ],
              },
            },
          })._unsafeUnwrap(),
        })._unsafeUnwrap();

      const oldField = buildConditionalLookup();
      oldField.setHasError(FieldHasError.error());
      const newField = buildConditionalLookup();

      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);
      const visitor = new FieldValueChangeCollectorVisitor({ undoRedoReplay: true });
      spec.accept(visitor);

      // The replay rebuilds the field without hasError; the options compare equal,
      // so the collected self-backfill is the only recompute signal.
      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([
        conditionalLookupId.toString(),
      ]);
      expect(visitor.valueChangedFields()).toEqual([]);

      // A normal update keeps the options-only skip: the lookup can still be
      // broken here, and backfilling it would drop an unresolvable predicate.
      const ordinaryVisitor = new FieldValueChangeCollectorVisitor();
      spec.accept(ordinaryVisitor);
      expect(ordinaryVisitor.selfBackfillFields()).toEqual([]);
    });

    it('should detect hasDbStorageTypeChange when cellValueType changes (text -> number)', () => {
      const oldField = createTextField('typeChg', 'Text', 'text_col')._unsafeUnwrap();
      const newField = createNumField('typeChg', 'Number', 'text_col')._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      // text -> number changes cellValueType from 'string' to 'number'
      // which means the DB column type changes from text to double precision
      expect(visitor.hasDbStorageTypeChange()).toBe(true);
      expect(visitor.deferredBackfillFields()).toEqual([newField.id()]);
    });

    it('should not detect hasDbStorageTypeChange when cellValueType stays the same', () => {
      const oldField = createTextField('typeNoChg', 'Text A', 'text_col')._unsafeUnwrap();
      const newField = createTextField('typeNoChg', 'Text B', 'text_col')._unsafeUnwrap();
      const spec = TableUpdateFieldTypeSpec.create(oldField, newField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      // text -> text, no type conversion at all
      expect(visitor.hasDbStorageTypeChange()).toBe(false);
    });
    it('keeps DISTINCT filtering for text-to-longText without deferring unchanged storage', () => {
      const oldField = createTextField('textKind', 'Text', 'text_col')._unsafeUnwrap();
      const newField = createLongTextField({
        id: oldField.id(),
        name: oldField.name(),
      })._unsafeUnwrap();
      const visitor = new FieldValueChangeCollectorVisitor();
      TableUpdateFieldTypeSpec.create(oldField, newField).accept(visitor)._unsafeUnwrap();

      expect(visitor.valueChangedFields()).toEqual([newField.id()]);
      expect(visitor.hasDbStorageTypeChange()).toBe(false);
      expect(visitor.deferredBackfillFields()).toEqual([]);
    });
  });

  // ============ UpdateRatingMaxSpec ============

  describe('visitUpdateRatingMax', () => {
    it('should collect valueChangedFieldIds when max is reducing', () => {
      const fieldId = mkFieldId('ratA');
      const dbFieldName = mkDbFieldName('rat_col');
      const spec = UpdateRatingMaxSpec.create(
        fieldId,
        dbFieldName,
        RatingMax.create(5)._unsafeUnwrap(),
        RatingMax.create(3)._unsafeUnwrap()
      );

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });

    it('should not collect anything when max is increasing', () => {
      const fieldId = mkFieldId('ratB');
      const dbFieldName = mkDbFieldName('rat_col');
      const spec = UpdateRatingMaxSpec.create(
        fieldId,
        dbFieldName,
        RatingMax.create(3)._unsafeUnwrap(),
        RatingMax.create(5)._unsafeUnwrap()
      );

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });
  });

  // ============ UpdateSingleSelectOptionsSpec ============

  describe('visitUpdateSingleSelectOptions', () => {
    it('should collect valueChangedFieldIds when options are renamed', () => {
      const fieldId = mkFieldId('selA');
      const dbFieldName = mkDbFieldName('sel_col');
      const optA = SelectOption.create({
        id: 'choAAAAAAAA',
        name: 'Red',
        color: 'red',
      })._unsafeUnwrap();
      const optARenamed = SelectOption.create({
        id: 'choAAAAAAAA',
        name: 'Crimson',
        color: 'red',
      })._unsafeUnwrap();

      const spec = UpdateSingleSelectOptionsSpec.create(
        fieldId,
        dbFieldName,
        [optA],
        [optARenamed]
      );

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });

    it('should collect valueChangedFieldIds when options are removed', () => {
      const fieldId = mkFieldId('selB');
      const dbFieldName = mkDbFieldName('sel_col');
      const optA = SelectOption.create({
        id: 'choBBBBBBBB',
        name: 'Green',
        color: 'green',
      })._unsafeUnwrap();

      const spec = UpdateSingleSelectOptionsSpec.create(fieldId, dbFieldName, [optA], []);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });

    it('should not collect anything when only options are added', () => {
      const fieldId = mkFieldId('selC');
      const dbFieldName = mkDbFieldName('sel_col');
      const optA = SelectOption.create({
        id: 'choCCCCCCCC',
        name: 'Blue',
        color: 'blue',
      })._unsafeUnwrap();
      const optB = SelectOption.create({ name: 'Yellow', color: 'yellow' })._unsafeUnwrap();

      const spec = UpdateSingleSelectOptionsSpec.create(fieldId, dbFieldName, [optA], [optA, optB]);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });
  });

  // ============ UpdateMultipleSelectOptionsSpec ============

  describe('visitUpdateMultipleSelectOptions', () => {
    it('should collect valueChangedFieldIds when options are renamed', () => {
      const fieldId = mkFieldId('mselA');
      const dbFieldName = mkDbFieldName('msel_col');
      const optA = SelectOption.create({
        id: 'choDDDDDDDD',
        name: 'Alpha',
        color: 'red',
      })._unsafeUnwrap();
      const optARenamed = SelectOption.create({
        id: 'choDDDDDDDD',
        name: 'Beta',
        color: 'red',
      })._unsafeUnwrap();

      const spec = UpdateMultipleSelectOptionsSpec.create(
        fieldId,
        dbFieldName,
        [optA],
        [optARenamed]
      );

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });

    it('should collect valueChangedFieldIds when options are removed', () => {
      const fieldId = mkFieldId('mselB');
      const dbFieldName = mkDbFieldName('msel_col');
      const optA = SelectOption.create({
        id: 'choEEEEEEEE',
        name: 'One',
        color: 'blue',
      })._unsafeUnwrap();

      const spec = UpdateMultipleSelectOptionsSpec.create(fieldId, dbFieldName, [optA], []);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });
  });

  // ============ UpdateFormulaExpressionSpec ============

  describe('visitUpdateFormulaExpression', () => {
    it('should collect selfBackfillFieldIds and valueChangedFieldIds', () => {
      const fieldId = mkFieldId('fmlA');
      const prev = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const next = FormulaExpression.create('2 + 2')._unsafeUnwrap();
      const spec = UpdateFormulaExpressionSpec.create(fieldId, prev, next);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });

    it('should conservatively detect storage type changes until schema visitor marks otherwise', () => {
      const fieldId = mkFieldId('fmlB');
      const prev = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const next = FormulaExpression.create('2 + 2')._unsafeUnwrap();
      const spec = UpdateFormulaExpressionSpec.create(fieldId, prev, next);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.hasDbStorageTypeChange()).toBe(true);
    });

    it('should not detect storage type changes when formula expressions keep the same storage type', () => {
      const fieldId = mkFieldId('fmlC');
      const prev = FormulaExpression.create('CONCATENATE("A", "-", "B")')._unsafeUnwrap();
      const next = FormulaExpression.create('CONCATENATE("A", "--", "B")')._unsafeUnwrap();
      const spec = UpdateFormulaExpressionSpec.create(fieldId, prev, next);
      spec.markDbStorageTypeChanged(false);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.hasDbStorageTypeChange()).toBe(false);
    });
  });

  // ============ Link Update specs ============

  describe('visitUpdateLinkConfig', () => {
    it('should collect selfBackfillFieldIds when lookupFieldId changes', () => {
      const fieldId = mkFieldId('lnkCfgA');
      const previousConfig = mkLinkConfig({
        relationship: 'oneOne',
        foreignTableId: `tbl${'a'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookA'),
      });
      const nextConfig = mkLinkConfig({
        relationship: 'oneOne',
        foreignTableId: `tbl${'a'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookB'),
      });
      const spec = UpdateLinkConfigSpec.create(fieldId, previousConfig, nextConfig);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
    });

    it('should not collect valueChangedFieldIds for filter-only changes', () => {
      const fieldId = mkFieldId('lnkCfgB');
      const previousConfig = mkLinkConfig({
        relationship: 'manyMany',
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookC'),
        symmetricFieldId: createValidFieldId('symAA'),
      });
      const nextConfig = mkLinkConfig({
        relationship: 'manyMany',
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookC'),
        symmetricFieldId: createValidFieldId('symAA'),
        filter: {
          conjunction: 'and',
          filterSet: [],
        },
      });
      const spec = UpdateLinkConfigSpec.create(fieldId, previousConfig, nextConfig);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });

    it('should not collect valueChangedFieldIds when relationship changes', () => {
      const fieldId = mkFieldId('lnkCfgRel');
      const previousConfig = mkLinkConfig({
        relationship: 'manyMany',
        foreignTableId: `tbl${'i'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookRel'),
        isOneWay: false,
        symmetricFieldId: createValidFieldId('symRel'),
      });
      const nextConfig = mkLinkConfig({
        relationship: 'oneMany',
        foreignTableId: `tbl${'i'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookRel'),
        isOneWay: false,
        symmetricFieldId: createValidFieldId('symRel'),
      });
      const spec = UpdateLinkConfigSpec.create(fieldId, previousConfig, nextConfig);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
    });

    it('should not collect valueChangedFieldIds when oneWay changes', () => {
      const fieldId = mkFieldId('lnkCfgOneWay');
      const previousConfig = mkLinkConfig({
        relationship: 'oneMany',
        foreignTableId: `tbl${'j'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookOneWay'),
        isOneWay: true,
        symmetricFieldId: createValidFieldId('symOneWay'),
      });
      const nextConfig = mkLinkConfig({
        relationship: 'oneMany',
        foreignTableId: `tbl${'j'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookOneWay'),
        isOneWay: false,
        symmetricFieldId: createValidFieldId('symOneWay'),
      });
      const spec = UpdateLinkConfigSpec.create(fieldId, previousConfig, nextConfig);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
    });
  });

  describe('visitUpdateLinkRelationship', () => {
    it('should not collect valueChangedFieldIds for relationship type conversion', () => {
      const fieldId = mkFieldId('lnkRelA');
      const dbFieldName = mkDbFieldName('link_col');
      const symmetricFieldId = mkFieldId('symBB');
      const previousConfig = mkLinkConfig({
        relationship: 'manyMany',
        foreignTableId: `tbl${'c'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookD'),
        isOneWay: false,
        symmetricFieldId: symmetricFieldId.toString(),
        fkHostTableName: `bse${'d'.repeat(16)}.junction_${createValidFieldId('srcAA')}`,
        selfKeyName: `__fk_${createValidFieldId('symBB')}`,
        foreignKeyName: `__fk_${createValidFieldId('srcAA')}`,
      });
      const nextConfig = mkLinkConfig({
        relationship: 'manyOne',
        foreignTableId: `tbl${'c'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookD'),
        isOneWay: false,
        symmetricFieldId: symmetricFieldId.toString(),
        fkHostTableName: `bse${'d'.repeat(16)}.tbl${'e'.repeat(16)}`,
        selfKeyName: '__id',
        foreignKeyName: `__fk_${createValidFieldId('srcAA')}`,
      });
      const spec = UpdateLinkRelationshipSpec.create({
        fieldId,
        dbFieldName,
        previousConfig,
        nextConfig,
      });

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
      expect(visitor.deferredBackfillFields().map((id) => id.toString())).toEqual([
        fieldId.toString(),
      ]);
    });

    it('should not collect valueChangedFieldIds for one-way to two-way conversion', () => {
      const fieldId = mkFieldId('lnkRelOwTw');
      const dbFieldName = mkDbFieldName('link_col');
      const symmetricFieldId = mkFieldId('symOwTw');
      const previousConfig = mkLinkConfig({
        relationship: 'oneMany',
        foreignTableId: `tbl${'f'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookOwTw'),
        isOneWay: true,
        symmetricFieldId: symmetricFieldId.toString(),
        fkHostTableName: `bse${'g'.repeat(16)}.junction_${createValidFieldId('srcOwTw')}`,
        selfKeyName: `__fk_${createValidFieldId('symOwTw')}`,
        foreignKeyName: `__fk_${createValidFieldId('srcOwTw')}`,
      });
      const nextConfig = mkLinkConfig({
        relationship: 'oneMany',
        foreignTableId: `tbl${'f'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookOwTw'),
        isOneWay: false,
        symmetricFieldId: symmetricFieldId.toString(),
        fkHostTableName: `bse${'g'.repeat(16)}.tbl${'h'.repeat(16)}`,
        selfKeyName: `__fk_${createValidFieldId('symOwTw')}`,
        foreignKeyName: '__id',
      });
      const spec = UpdateLinkRelationshipSpec.create({
        fieldId,
        dbFieldName,
        previousConfig,
        nextConfig,
      });

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
      expect(visitor.deferredBackfillFields().map((id) => id.toString())).toEqual([
        fieldId.toString(),
      ]);
    });
  });

  // ============ UpdateLookupOptionsSpec ============

  describe('visitUpdateLookupOptions', () => {
    it('replays lookup display edits without rewriting values or backfilling a rename', () => {
      const options = {
        linkFieldId: createValidFieldId('link'),
        lookupFieldId: createValidFieldId('amount'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      };
      const innerOptions = { formatting: { type: 'decimal', precision: 1 } };
      const lookup = LookupField.create({
        id: mkFieldId('lookup'),
        name: mkFieldName('Amount'),
        innerField: createNumField('amount', 'Amount', 'amount')._unsafeUnwrap(),
        lookupOptions: LookupOptions.create(options)._unsafeUnwrap(),
        innerOptionsPatch: innerOptions,
      })._unsafeUnwrap();
      const context = {
        executionContext: {
          actorId: ActorId.create('system')._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
          undoRedo: { mode: 'undo' as const },
        },
      };
      const snapshot = { type: 'lookup', updateMode: 'full' as const, options, innerOptions };
      const rename = buildUpdateFieldSpecs(
        lookup,
        { ...snapshot, name: 'Previous' },
        context
      )._unsafeUnwrap();
      expect(rename).toEqual([expect.any(TableUpdateFieldNameSpec)]);

      const edits = buildUpdateFieldSpecs(
        lookup,
        { ...snapshot, innerOptions: { formatting: { type: 'decimal', precision: 4 } } },
        context
      )._unsafeUnwrap();
      expect(edits).toEqual([expect.any(UpdateLookupOptionsSpec)]);
      expect(edits.some(fieldUpdateSpecRequiresDataRewrite)).toBe(false);
      const visitor = new FieldValueChangeCollectorVisitor({ undoRedoReplay: true });
      for (const spec of edits) spec.accept(visitor)._unsafeUnwrap();
      expect(visitor.selfBackfillFields()).toEqual([]);
      expect(visitor.valueChangedFields()).toEqual([lookup.id()]);
      expect(visitor.preservedStoredFields()).toEqual([lookup.id()]);
    });

    it('backfills a replay that changes just a nested filter conjunction', () => {
      const fieldId = mkFieldId('filtered');
      const options = {
        linkFieldId: createValidFieldId('link'),
        lookupFieldId: createValidFieldId('amount'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      };
      const filterSet = ['a', 'b'].map((value) => ({
        fieldId: createValidFieldId('tag'),
        operator: 'is',
        value,
      }));
      const innerOptions = { formatting: { type: 'decimal', precision: 1 } };
      const lookup = LookupField.create({
        id: fieldId,
        name: mkFieldName('Filtered'),
        innerField: createNumField('amount', 'Amount', 'amount')._unsafeUnwrap(),
        lookupOptions: LookupOptions.create({
          ...options,
          filter: { conjunction: 'and', filterSet: [{ conjunction: 'or', filterSet }] },
        })._unsafeUnwrap(),
        innerOptionsPatch: innerOptions,
      })._unsafeUnwrap();
      const specs = buildUpdateFieldSpecs(
        lookup,
        {
          type: 'lookup',
          updateMode: 'full',
          options: {
            ...options,
            filter: { conjunction: 'and', filterSet: [{ conjunction: 'and', filterSet }] },
          },
          innerOptions,
        },
        {
          executionContext: {
            actorId: ActorId.create('system')._unsafeUnwrap(),
            operationAttribution: startOperationAttribution(),
            undoRedo: { mode: 'redo' },
          },
        }
      )._unsafeUnwrap();
      expect(specs.some(fieldUpdateSpecRequiresDataRewrite)).toBe(true);
      const visitor = new FieldValueChangeCollectorVisitor({ undoRedoReplay: true });
      for (const spec of specs) spec.accept(visitor)._unsafeUnwrap();
      expect(visitor.selfBackfillFields()).toEqual([fieldId]);
    });

    it('should collect selfBackfillFieldIds and detect dbStorageTypeChange when lookupFieldId changes', () => {
      const fieldId = mkFieldId('lkpA');
      const prevOptions = LookupOptions.create({
        linkFieldId: createValidFieldId('linkA'),
        lookupFieldId: createValidFieldId('lookA'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      })._unsafeUnwrap();
      const nextOptions = LookupOptions.create({
        linkFieldId: createValidFieldId('linkA'),
        lookupFieldId: createValidFieldId('lookB'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      })._unsafeUnwrap();
      const spec = UpdateLookupOptionsSpec.create(fieldId, prevOptions, nextOptions);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.hasDbStorageTypeChange()).toBe(true);
    });

    it('should not detect dbStorageTypeChange when only filter changes', () => {
      const fieldId = mkFieldId('lkpB');
      const prevOptions = LookupOptions.create({
        linkFieldId: createValidFieldId('linkA'),
        lookupFieldId: createValidFieldId('lookA'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      })._unsafeUnwrap();
      const nextOptions = LookupOptions.create({
        linkFieldId: createValidFieldId('linkA'),
        lookupFieldId: createValidFieldId('lookA'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
        filter: { conjunction: 'and', filterSet: [] },
      })._unsafeUnwrap();
      const spec = UpdateLookupOptionsSpec.create(fieldId, prevOptions, nextOptions);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.hasDbStorageTypeChange()).toBe(false);
    });
  });

  // ============ UpdateRollupConfigSpec ============

  describe('visitUpdateRollupConfig', () => {
    it('should collect selfBackfillFieldIds', () => {
      const fieldId = mkFieldId('rlpA');
      const prevConfig = RollupFieldConfig.create({
        linkFieldId: createValidFieldId('linkA'),
        lookupFieldId: createValidFieldId('lookA'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      })._unsafeUnwrap();
      const nextConfig = RollupFieldConfig.create({
        linkFieldId: createValidFieldId('linkA'),
        lookupFieldId: createValidFieldId('lookB'),
        foreignTableId: `tbl${'a'.repeat(16)}`,
      })._unsafeUnwrap();
      const spec = UpdateRollupConfigSpec.create(fieldId, prevConfig, nextConfig);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.valueChangedFields()).toEqual([]);
    });
  });

  // ============ UpdateRollupExpressionSpec ============

  describe('visitUpdateRollupExpression', () => {
    it('should collect selfBackfillFieldIds', () => {
      const fieldId = mkFieldId('rlpB');
      const prev = RollupExpression.create('sum({values})')._unsafeUnwrap();
      const next = RollupExpression.create('average({values})')._unsafeUnwrap();
      const spec = UpdateRollupExpressionSpec.create(fieldId, prev, next);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.selfBackfillFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.valueChangedFields()).toEqual([]);
    });
  });

  // ============ UpdateUserMultiplicitySpec ============

  describe('visitUpdateUserMultiplicity', () => {
    it('should collect valueChangedFieldIds', () => {
      const fieldId = mkFieldId('usrA');
      const dbFieldName = mkDbFieldName('usr_col');
      const spec = UpdateUserMultiplicitySpec.create(
        fieldId,
        dbFieldName,
        UserMultiplicity.single(),
        UserMultiplicity.multiple()
      );

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields().map((id) => id.toString())).toEqual([fieldId.toString()]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });
  });

  // ============ Non-value-changing spec ============

  describe('visitTableUpdateFieldName', () => {
    it('should not collect anything', () => {
      const fieldId = mkFieldId('nameA');
      const spec = TableUpdateFieldNameSpec.create(fieldId, mkFieldName('Old'), mkFieldName('New'));

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.selfBackfillFields()).toEqual([]);
    });
  });

  // ============ Removed fields ============

  describe('visitTableRemoveField', () => {
    it('should collect removed field ids and leave backfill sets untouched', () => {
      const removedField = createTextField('goneA', 'Gone', 'gone_col')._unsafeUnwrap();
      const spec = TableRemoveFieldSpec.create(removedField);

      const visitor = new FieldValueChangeCollectorVisitor();
      spec.accept(visitor);

      expect(visitor.removedFields().map((id) => id.toString())).toEqual([
        removedField.id().toString(),
      ]);
      expect(visitor.selfBackfillFields()).toEqual([]);
      expect(visitor.valueChangedFields()).toEqual([]);
      expect(visitor.deferredBackfillFields()).toEqual([]);
    });

    it('should collect the symmetric link field dropped by a twoWay to oneWay conversion', () => {
      const symmetricField = createTextField(
        'symGone',
        'Symmetric link',
        'sym_gone_col'
      )._unsafeUnwrap();

      const visitor = new FieldValueChangeCollectorVisitor();
      RemoveSymmetricLinkFieldSpec.create(symmetricField).accept(visitor);

      expect(visitor.removedFields().map((id) => id.toString())).toEqual([
        symmetricField.id().toString(),
      ]);
      expect(visitor.selfBackfillFields()).toEqual([]);
      expect(visitor.valueChangedFields()).toEqual([]);
    });

    it('should deduplicate removed field ids and collect symmetric removals', () => {
      const removedField = createTextField('goneB', 'Gone', 'gone_col_b')._unsafeUnwrap();
      const symmetricField = createTextField('goneC', 'Gone link', 'gone_col_c')._unsafeUnwrap();

      const visitor = new FieldValueChangeCollectorVisitor();
      TableRemoveFieldSpec.create(removedField).accept(visitor);
      TableRemoveFieldSpec.create(symmetricField).accept(visitor);
      TableRemoveFieldSpec.create(removedField).accept(visitor);

      expect(visitor.removedFields().map((id) => id.toString())).toEqual([
        removedField.id().toString(),
        symmetricField.id().toString(),
      ]);
    });
  });

  // ============ Deduplication ============

  describe('deduplication', () => {
    it('should deduplicate field IDs across multiple specs', () => {
      const fieldId = mkFieldId('dedupA');
      const prev = FormulaExpression.create('1')._unsafeUnwrap();
      const next = FormulaExpression.create('2')._unsafeUnwrap();

      const visitor = new FieldValueChangeCollectorVisitor();

      // Accept the same field twice via two different formula expression specs
      const spec1 = UpdateFormulaExpressionSpec.create(fieldId, prev, next);
      spec1.accept(visitor);

      const spec2 = UpdateFormulaExpressionSpec.create(fieldId, next, prev);
      spec2.accept(visitor);

      // Should only appear once
      expect(visitor.selfBackfillFields()).toHaveLength(1);
      expect(visitor.selfBackfillFields()[0].toString()).toBe(fieldId.toString());
    });
  });
});
