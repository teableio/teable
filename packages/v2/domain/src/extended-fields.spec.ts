import {
  CreateViewCommand,
  TableId,
  tableFieldInputSchema,
  validateFieldAiConfig,
} from '@teable/v2-core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  applyFieldFormattingToPayload,
  attachAiConfigToFieldPayload,
  buildButtonFieldInput,
  buildButtonFieldOptions,
  buildConditionalLookupFieldInput,
  buildConditionalRollupFieldInput,
  buildFormattingDto,
  buildRestCreateViewPayload,
  buildSystemFieldInput,
  buildV2CreateViewCommandInput,
  buildViewColumnMetaMap,
  buildViewColumnMetaPatchPayload,
  buildViewFilterPayload,
  buildViewGroupPayload,
  buildViewHttpOperations,
  buildViewOptionsPayload,
  buildViewShareMetaPayload,
  buildViewSortPayload,
  mergeFieldFormatting,
  resolveConditionalLookupOptions,
  resolveConditionalRollupConfig,
  resolveFieldAiConfig,
  resolveRollupFilter,
  rewriteAiPromptFieldRefs,
} from './adapters/extended-fields-http';
import { provisionDomainToRemoteHttp } from './adapters/v2-http';
import {
  buildCreateTablesRelationFieldInput,
  buildFieldMetaEntry,
  orderPhaseBComputedFields,
  preAllocateDomainIds,
} from './adapters/v2-shared';
import { label, longText, primary, rating, ref, rollup, select } from './core/annotations';
import { compileDomainSync } from './core/compiler';
import { assembleModel, Entity, Model, Query, Seed } from './core/dsl';
import { matchesFilterOperator } from './shared/authz-eval';
import { planDomainChanges } from './core/reconcile';
import { createCachedDomainTypechecker } from './typecheck';
import {
  aiPrompt,
  autoNumber,
  button,
  conditionalLookup,
  conditionalRollup,
  createdBy,
  createdTime,
  extractLogicalFilterFieldNames,
  filterWritableFields,
  getButtonFieldConfig,
  getSystemFieldKind,
  hostFieldRef,
  isButtonFieldSchema,
  isComputedConditionalLookupDef,
  isComputedConditionalRollupDef,
  isLogicalFieldValueRef,
  isNonWritableFieldKind,
  isReadOnlySystemFieldIR,
  isReadOnlySystemFieldSchema,
  isRichViewDef,
  isSystemFieldKind,
  isWritableFieldIR,
  lastModifiedBy,
  lastModifiedTime,
  normalizeLogicalFilter,
  readExtendedFieldAnnotation,
  richView,
  TeableAi,
  TeableFormat,
} from './core/extended-fields-dsl';
import { expr, fn } from './core/formula';
import { createDomainModelEngine, createInMemoryDomainLayer } from './core/runtime-engine';
import type { DomainBindings, EntityBinding } from './core/types';

it('assembles views attached after computed and evaluates interpolated subtraction', () => {
  const Base = Entity('Budget', {
    name: Schema.String.pipe(primary),
    budget: Schema.Number,
    spent: Schema.Number,
  });
  const Budget = Base.computed((f) => ({ remaining: f.budget.sub(f.spent) }), {
    views: { Review: richView.grid({ sort: [{ field: 'remaining', order: 'desc' }] }) },
  });
  const ir = compileDomainSync(assembleModel('Audit', [{ Base, Budget }]));
  expect(ir.entities[0]?.views.map((v) => v.name)).toContain('Review');
  expect(expr`${Base.f.budget} - ${Base.f.spent}`.evaluate?.({ budget: 100, spent: 40 })).toBe(60);
});

function makeCustomerOrderBindings(): DomainBindings {
  const customerBinding: EntityBinding = {
    tableId: 'tblCustomer00000001',
    primaryFieldId: 'fldCustName00000001',
    writeMode: 'open',
    fields: {
      name: 'fldCustName00000001',
      tier: 'fldCustTier00000001',
      notes: 'fldCustNote00000001',
      summary: 'fldCustSumm00000001',
      tags: 'fldCustTags00000001',
      score: 'fldCustScor00000001',
      avatar: 'fldCustAvtr00000001',
      dueDate: 'fldCustDate00000001',
      endDate: 'fldCustEndD00000001',
      stage: 'fldCustStag00000001',
      revenue: 'fldCustRev000000001',
      owner: 'fldCustOwnr00000001',
    },
    fieldMeta: {},
    views: {},
  };

  const orderBinding: EntityBinding = {
    tableId: 'tblOrder00000000001',
    primaryFieldId: 'fldOrdTitle00000001',
    writeMode: 'open',
    fields: {
      title: 'fldOrdTitle00000001',
      customer: 'fldOrdCust000000001',
      status: 'fldOrdStat000000001',
      amount: 'fldOrdAmnt000000001',
      createdAt: 'fldOrdCrtA000000001',
      region: 'fldOrdRegn000000001',
    },
    fieldMeta: {},
    views: {},
  };

  return {
    modelName: 'Sales',
    entities: {
      Customer: customerBinding,
      Order: orderBinding,
    },
    queries: {},
    workflows: {
      approveDeal: 'wflApproveDeal00001',
    },
    routines: {},
  };
}

describe('extended-fields-dsl & extended-fields-http', () => {
  describe('1. System read-only fields', () => {
    it('annotates all five system fields with readOnlySystemField metadata and predicates', () => {
      const createdAtSchema = createdTime({
        formatting: { date: 'YYYY/MM/DD', time: 'HH:mm', timeZone: 'Asia/Shanghai' },
      }).pipe(label('Created At'));
      const updatedAtSchema = lastModifiedTime({
        formatting: { date: 'YYYY-MM-DD', time: 'hh:mm A', timeZone: 'UTC' },
        trackedFields: ['name', 'stage'],
      });
      const creatorSchema = createdBy();
      const editorSchema = lastModifiedBy({ trackedFields: ['notes'] });
      const seqSchema = autoNumber();
      const optionalSeqSchema = Schema.optional(autoNumber());
      const regularSchema = Schema.String;

      expect(isReadOnlySystemFieldSchema(createdAtSchema)).toBe(true);
      expect(getSystemFieldKind(createdAtSchema)).toBe('createdTime');
      expect(readExtendedFieldAnnotation(createdAtSchema)?.systemOptions?.formatting).toEqual({
        kind: 'date',
        date: 'YYYY/MM/DD',
        time: 'HH:mm',
        timeZone: 'Asia/Shanghai',
      });

      expect(getSystemFieldKind(updatedAtSchema)).toBe('lastModifiedTime');
      expect(readExtendedFieldAnnotation(updatedAtSchema)?.systemOptions?.trackedFields).toEqual([
        'name',
        'stage',
      ]);

      expect(getSystemFieldKind(creatorSchema)).toBe('createdBy');
      expect(getSystemFieldKind(editorSchema)).toBe('lastModifiedBy');
      expect(readExtendedFieldAnnotation(editorSchema)?.systemOptions?.trackedFields).toEqual([
        'notes',
      ]);
      expect(getSystemFieldKind(seqSchema)).toBe('autoNumber');
      expect(isReadOnlySystemFieldSchema(optionalSeqSchema)).toBe(true);
      expect(getSystemFieldKind(optionalSeqSchema)).toBe('autoNumber');

      expect(isReadOnlySystemFieldSchema(regularSchema)).toBe(false);
      expect(getSystemFieldKind(regularSchema)).toBeUndefined();
    });

    it('filters non-writable system and computed fields out of command/seed write sets', () => {
      const fields = [
        { logicalName: 'name', type: 'singleLineText' },
        { logicalName: 'amount', type: 'number' },
        { logicalName: 'createdAt', type: 'createdTime', readOnlySystemField: true },
        { logicalName: 'updatedAt', type: 'lastModifiedTime' },
        { logicalName: 'creator', type: 'createdBy' },
        { logicalName: 'editor', type: 'lastModifiedBy' },
        { logicalName: 'seq', type: 'autoNumber' },
        { logicalName: 'approveBtn', type: 'button' },
        { logicalName: 'total', type: 'formula' },
        { logicalName: 'orderSum', type: 'conditionalRollup' },
        { logicalName: 'recentOrders', type: 'conditionalLookup' },
      ];

      expect(isSystemFieldKind('createdTime')).toBe(true);
      expect(isSystemFieldKind('button')).toBe(false);
      expect(isNonWritableFieldKind('autoNumber')).toBe(true);
      expect(isNonWritableFieldKind('button')).toBe(true);
      expect(isNonWritableFieldKind('singleLineText')).toBe(false);
      expect(isReadOnlySystemFieldIR(fields[2]!)).toBe(true);
      expect(isWritableFieldIR(fields[0]!)).toBe(true);
      expect(isWritableFieldIR(fields[6]!)).toBe(false);

      expect(filterWritableFields(fields).map((f) => f.logicalName)).toEqual(['name', 'amount']);
    });

    it('builds v2-core valid field inputs for all five system field types', () => {
      const bindings = makeCustomerOrderBindings();
      const custFields = bindings.entities.Customer!.fields;

      const createdAtInput = buildSystemFieldInput({
        id: 'fldSysCreated000001',
        name: 'Created At',
        kind: 'createdTime',
        options: readExtendedFieldAnnotation(
          createdTime({ formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'UTC' } })
        )?.systemOptions,
      });
      expect(tableFieldInputSchema.safeParse(createdAtInput).success).toBe(true);
      expect(createdAtInput).toEqual({
        id: 'fldSysCreated000001',
        name: 'Created At',
        type: 'createdTime',
        options: { formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'UTC' } },
      });

      const updatedAtInput = buildSystemFieldInput({
        name: 'Updated At',
        kind: 'lastModifiedTime',
        options: readExtendedFieldAnnotation(lastModifiedTime({ trackedFields: ['name', 'stage'] }))
          ?.systemOptions,
        entityFields: custFields,
      });
      expect(tableFieldInputSchema.safeParse(updatedAtInput).success).toBe(true);
      expect(updatedAtInput).toEqual({
        name: 'Updated At',
        type: 'lastModifiedTime',
        options: {
          trackedFieldIds: ['fldCustName00000001', 'fldCustStag00000001'],
        },
      });

      const createdByInput = buildSystemFieldInput({ name: 'Creator', kind: 'createdBy' });
      const modifiedByInput = buildSystemFieldInput({
        name: 'Editor',
        kind: 'lastModifiedBy',
        options: { trackedFields: ['notes'] },
        entityFields: custFields,
      });
      const autoNumInput = buildSystemFieldInput({ name: 'Row #', kind: 'autoNumber' });

      expect(tableFieldInputSchema.safeParse(createdByInput).success).toBe(true);
      expect(tableFieldInputSchema.safeParse(modifiedByInput).success).toBe(true);
      expect(tableFieldInputSchema.safeParse(autoNumInput).success).toBe(true);
      expect(modifiedByInput).toEqual({
        name: 'Editor',
        type: 'lastModifiedBy',
        options: { trackedFieldIds: ['fldCustNote00000001'] },
      });
    });

    it('rejects unknown trackedFields or missing entity bindings on lastModifiedTime', () => {
      expect(() =>
        buildSystemFieldInput({
          name: 'Updated At',
          kind: 'lastModifiedTime',
          options: { trackedFields: ['missingField'] },
          entityFields: { name: 'fldCustName00000001' },
        })
      ).toThrow(/Unknown logical field 'missingField'/);

      expect(() =>
        buildSystemFieldInput({
          name: 'Updated At',
          kind: 'lastModifiedTime',
          options: { trackedFields: ['name'] },
        })
      ).toThrow(/Entity field bindings are required/);
    });
  });

  describe('2. Button field', () => {
    it('annotates and compiles button field options matching dto.ts / tableFieldInputSchema', () => {
      const bindings = makeCustomerOrderBindings();
      const approveSchema = button({
        label: 'Approve Deal',
        color: 'teal',
        maxCount: 3,
        resetCount: true,
        workflow: { name: 'approveDeal', isActive: true },
        confirm: {
          title: 'Confirm Approval',
          description: 'This will notify finance.',
          confirmText: 'Approve',
        },
      });

      expect(isButtonFieldSchema(approveSchema)).toBe(true);
      const btnCfg = getButtonFieldConfig(approveSchema)!;
      expect(btnCfg.label).toBe('Approve Deal');

      const input = buildButtonFieldInput({
        id: 'fldBtnApprove000001',
        name: 'Approve',
        button: btnCfg,
        workflowBindings: bindings.workflows,
      });

      expect(tableFieldInputSchema.safeParse(input).success).toBe(true);
      expect(input).toEqual({
        id: 'fldBtnApprove000001',
        name: 'Approve',
        type: 'button',
        options: {
          label: 'Approve Deal',
          color: 'teal',
          maxCount: 3,
          resetCount: true,
          workflow: {
            id: 'wflApproveDeal00001',
            name: 'approveDeal',
            isActive: true,
          },
          confirm: {
            title: 'Confirm Approval',
            description: 'This will notify finance.',
            confirmText: 'Approve',
          },
        },
      });
    });

    it('validates button label, maxCount, and color', () => {
      expect(() => button({ label: '   ' })).toThrow(/non-empty label/);
      expect(() => button({ label: 'Go', maxCount: -1 })).toThrow(/non-negative/);
      expect(() =>
        Reflect.apply(buildButtonFieldOptions, undefined, [{ label: 'Go', color: 'notAColor' }])
      ).toThrow(/Invalid button color/);
    });
  });

  describe('3. Conditional rollup & conditional lookup', () => {
    const Customer = Entity('Customer', {
      name: Schema.String,
      tier: select(['SMB', 'Enterprise']),
    });
    const Order = Entity('Order', {
      title: Schema.String,
      customer: Schema.String,
      status: select(['Draft', 'Paid', 'Cancelled']),
      amount: Schema.Number,
      createdAt: Schema.String,
      region: Schema.String,
    });

    it('compiles conditionalRollup logical IR and resolves to physical v2-core schema', () => {
      const bindings = makeCustomerOrderBindings();
      const paidTotal = conditionalRollup(Order, Order.f.amount, 'sum', {
        filter: {
          conjunction: 'and',
          filterSet: [
            Order.f.status.eq('Paid'),
            {
              conjunction: 'or',
              filterSet: [
                { field: 'region', operator: 'is', value: 'US' },
                { field: 'region', operator: 'is', value: 'EU' },
              ],
            },
            { field: Order.f.customer, operator: 'is', value: hostFieldRef(Customer.f.name) },
          ],
        },
        sort: { field: Order.f.createdAt, order: 'desc' },
        limit: 50,
      })
        .label('Paid Order Total')
        .pipe(TeableFormat.currency({ symbol: '$', precision: 2 }));

      expect(isComputedConditionalRollupDef(paidTotal)).toBe(true);
      expect(paidTotal.expression).toBe('sum({values})');
      expect(extractLogicalFilterFieldNames(paidTotal.condition.filter)).toEqual([
        'status',
        'region',
        'customer',
      ]);

      const config = resolveConditionalRollupConfig(paidTotal, bindings, 'Customer');
      expect(config).toEqual({
        foreignTableId: 'tblOrder00000000001',
        lookupFieldId: 'fldOrdAmnt000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [
              { fieldId: 'fldOrdStat000000001', operator: 'is', value: 'Paid' },
              {
                conjunction: 'or',
                filterSet: [
                  { fieldId: 'fldOrdRegn000000001', operator: 'is', value: 'US' },
                  { fieldId: 'fldOrdRegn000000001', operator: 'is', value: 'EU' },
                ],
              },
              {
                fieldId: 'fldOrdCust000000001',
                operator: 'is',
                value: {
                  type: 'field',
                  fieldId: 'fldCustName00000001',
                  tableId: 'tblCustomer00000001',
                },
              },
            ],
          },
          sort: { fieldId: 'fldOrdCrtA000000001', order: 'desc' },
          limit: 50,
        },
      });

      const fieldInput = buildConditionalRollupFieldInput({
        id: 'fldCondRollup000001',
        name: 'paidTotal',
        spec: paidTotal,
        bindings,
        hostEntityName: 'Customer',
      });
      expect(tableFieldInputSchema.safeParse(fieldInput).success).toBe(true);
      expect(fieldInput).toMatchObject({
        id: 'fldCondRollup000001',
        name: 'Paid Order Total',
        type: 'conditionalRollup',
        options: {
          expression: 'sum({values})',
          formatting: { type: 'currency', symbol: '$', precision: 2 },
        },
        config,
      });
    });

    it('compiles conditionalLookup logical IR and resolves to physical v2-core schema', () => {
      const bindings = makeCustomerOrderBindings();
      const latestOrders = conditionalLookup('Order', 'title', {
        filter: [Order.f.status.eq('Paid'), Order.f.amount.gte(1000)],
        sort: { field: 'createdAt', order: 'desc' },
        limit: 5,
        isUnique: true,
      }).label('Top Paid Orders');

      expect(isComputedConditionalLookupDef(latestOrders)).toBe(true);

      const options = resolveConditionalLookupOptions(latestOrders, bindings, 'Customer');
      expect(options).toEqual({
        isUnique: true,
        foreignTableId: 'tblOrder00000000001',
        lookupFieldId: 'fldOrdTitle00000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [
              { fieldId: 'fldOrdStat000000001', operator: 'is', value: 'Paid' },
              { fieldId: 'fldOrdAmnt000000001', operator: 'isGreaterEqual', value: 1000 },
            ],
          },
          sort: { fieldId: 'fldOrdCrtA000000001', order: 'desc' },
          limit: 5,
        },
      });

      const fieldInput = buildConditionalLookupFieldInput({
        id: 'fldCondLookup000001',
        name: 'latestOrders',
        spec: latestOrders,
        bindings,
        hostEntityName: 'Customer',
      });
      expect(tableFieldInputSchema.safeParse(fieldInput).success).toBe(true);
    });

    it('normalizes avg shorthand and rejects empty filters or missing bindings', () => {
      const bindings = makeCustomerOrderBindings();
      const avgDef = conditionalRollup('Order', 'amount', 'avg', {
        filter: Order.f.status.eq('Paid'),
      });
      expect(avgDef.expression).toBe('average({values})');

      expect(() =>
        conditionalRollup('Order', 'amount', 'sum', {
          filter: { conjunction: 'and', filterSet: [] },
        })
      ).toThrow(/at least one filter item/);

      expect(() =>
        conditionalLookup('Order', 'title', {
          filter: Order.f.status.eq('Paid'),
          limit: 0,
        })
      ).toThrow(/positive integer/);

      const unknownTarget = conditionalLookup('MissingEntity', 'title', {
        filter: [{ field: 'status', operator: 'is', value: 'Paid' }],
      });
      expect(() => resolveConditionalLookupOptions(unknownTarget, bindings)).toThrow(
        /Unknown entity 'MissingEntity'/
      );

      const unknownFilterField = conditionalLookup('Order', 'title', {
        filter: [{ field: 'ghost', operator: 'is', value: 'x' }],
      });
      expect(() => resolveConditionalLookupOptions(unknownFilterField, bindings)).toThrow(
        /Unknown logical field 'ghost'/
      );
    });
  });

  describe('4. AI auto-fill decorators (TeableAi)', () => {
    it('supports all nine TeableAi actions and validates resolved configs against v2-core', () => {
      const custFields = makeCustomerOrderBindings().entities.Customer!.fields;
      const modelKey = 'openai@gpt-4o';

      const summarySchema = Schema.String.pipe(
        longText,
        TeableAi.summary({ source: 'notes', modelKey, isAutoFill: true })
      );
      const classifySchema = select(['SMB', 'Enterprise']).pipe(
        TeableAi.classify('notes', { modelKey, attachPrompt: 'Use {name} context' })
      );
      const tagSchema = Schema.Array(select(['VIP', 'AtRisk'])).pipe(
        TeableAi.tag({ source: 'notes', modelKey })
      );
      const extractSchema = Schema.String.pipe(TeableAi.extract({ source: 'notes', modelKey }));
      const translateSchema = Schema.String.pipe(
        TeableAi.translate({ source: 'notes', modelKey, targetLanguage: 'English' })
      );
      const improveSchema = Schema.String.pipe(TeableAi.improve({ source: 'notes', modelKey }));
      const rateSchema = Schema.Number.pipe(
        rating(5),
        TeableAi.rate({ source: 'notes', modelKey })
      );
      const imageGenSchema = Schema.String.pipe(
        TeableAi.imageGen({
          source: 'notes',
          modelKey: 'openai@gpt-image-1',
          n: 2,
          size: '1024x1024',
          quality: 'high',
          aspectRatio: '16:9',
          resolution: '2K',
        })
      );
      const customCallbackSchema = Schema.String.pipe(
        TeableAi.custom({
          modelKey,
          prompt: (f) => `Draft pitch for ${f.name} (${f.tier}) based on ${f.notes}`,
          onlyAllowConfiguredOptions: true,
        })
      );

      const cases: ReadonlyArray<{
        readonly fieldType: string;
        readonly schema: Schema.Top;
        readonly expectedType: string;
      }> = [
        { fieldType: 'longText', schema: summarySchema, expectedType: 'summary' },
        { fieldType: 'singleSelect', schema: classifySchema, expectedType: 'classification' },
        { fieldType: 'multipleSelect', schema: tagSchema, expectedType: 'tag' },
        { fieldType: 'date', schema: extractSchema, expectedType: 'extraction' },
        { fieldType: 'singleLineText', schema: translateSchema, expectedType: 'translation' },
        { fieldType: 'longText', schema: improveSchema, expectedType: 'improvement' },
        { fieldType: 'rating', schema: rateSchema, expectedType: 'rating' },
        { fieldType: 'attachment', schema: imageGenSchema, expectedType: 'imageGeneration' },
        { fieldType: 'singleSelect', schema: customCallbackSchema, expectedType: 'customization' },
      ];

      for (const item of cases) {
        const logical = readExtendedFieldAnnotation(item.schema)?.aiConfig;
        expect(logical).toBeDefined();
        const physical = resolveFieldAiConfig(logical!, custFields, {
          entityName: 'Customer',
          fieldType: item.fieldType,
        });
        expect(physical.type).toBe(item.expectedType);
        expect(validateFieldAiConfig(item.fieldType, physical)).toEqual({ valid: true });
      }

      const classifyResolved = resolveFieldAiConfig(
        readExtendedFieldAnnotation(classifySchema)!.aiConfig!,
        custFields
      );
      expect(classifyResolved).toEqual({
        type: 'classification',
        modelKey,
        sourceFieldId: 'fldCustNote00000001',
        attachPrompt: 'Use {fldCustName00000001} context',
      });

      const customResolved = resolveFieldAiConfig(
        readExtendedFieldAnnotation(customCallbackSchema)!.aiConfig!,
        custFields
      );
      expect(customResolved).toEqual({
        type: 'customization',
        modelKey,
        prompt:
          'Draft pitch for {fldCustName00000001} ({fldCustTier00000001}) based on {fldCustNote00000001}',
        onlyAllowConfiguredOptions: true,
      });
    });

    it('supports tagged aiPrompt templates, imageCustomization, payload attachment, and strict errors', () => {
      const custFields = makeCustomerOrderBindings().entities.Customer!.fields;
      const Customer = Entity('Customer', { name: Schema.String, notes: Schema.String });

      const tpl = aiPrompt`Generate banner for ${Customer.f.name}: ${Customer.f.notes}`;
      expect(tpl).toBe('Generate banner for {name}: {notes}');

      const imgCustom = Schema.String.pipe(
        TeableAi.imageGen({
          prompt: tpl,
          modelKey: 'google@imagen-3',
          aspectRatio: '16:9',
          resolution: '4K',
        })
      );
      const attached = attachAiConfigToFieldPayload(
        { id: 'fldCustAvtr00000001', name: 'Banner', type: 'attachment' },
        readExtendedFieldAnnotation(imgCustom)?.aiConfig,
        custFields,
        { entityName: 'Customer' }
      );
      expect(Reflect.get(attached, 'aiConfig')).toEqual({
        type: 'imageCustomization',
        modelKey: 'google@imagen-3',
        aspectRatio: '16:9',
        resolution: '4K',
        prompt: 'Generate banner for {fldCustName00000001}: {fldCustNote00000001}',
      });
      expect(tableFieldInputSchema.safeParse(attached).success).toBe(true);

      // Already-physical field IDs pass through untouched
      expect(rewriteAiPromptFieldRefs('Use {fldCustName00000001} and {tier}', custFields)).toBe(
        'Use {fldCustName00000001} and {fldCustTier00000001}'
      );

      // Unknown logical field throws when strict (default), preserved when strict: false
      expect(() => rewriteAiPromptFieldRefs('Use {nonExistent}', custFields)).toThrow(
        /Unknown logical field '\{nonExistent\}'/
      );
      expect(rewriteAiPromptFieldRefs('Use {nonExistent}', custFields, { strict: false })).toBe(
        'Use {nonExistent}'
      );

      // Incompatible action for fieldType fails validation
      expect(() =>
        resolveFieldAiConfig(
          readExtendedFieldAnnotation(
            Schema.String.pipe(TeableAi.tag({ source: 'notes', modelKey: 'openai@gpt-4o' }))
          )!.aiConfig!,
          custFields,
          { fieldType: 'singleLineText' }
        )
      ).toThrow(/Invalid aiConfig for field type singleLineText/);
    });
  });

  describe('5. Field formatting decorators (TeableFormat)', () => {
    it('annotates schemas and merges formatting into field options payloads', () => {
      const priceSchema = Schema.Number.pipe(TeableFormat.currency({ symbol: '¥', precision: 2 }));
      const rateSchema = Schema.Number.pipe(TeableFormat.percent({ precision: 1 }));
      const qtySchema = Schema.Number.pipe(TeableFormat.decimal({ precision: 0 }));
      const dateSchema = Schema.String.pipe(
        TeableFormat.date({ date: 'YYYY/MM/DD', time: 'HH:mm', timeZone: 'Asia/Shanghai' })
      );

      expect(buildFormattingDto(readExtendedFieldAnnotation(priceSchema)!.formatting!)).toEqual({
        type: 'currency',
        symbol: '¥',
        precision: 2,
      });
      expect(buildFormattingDto(readExtendedFieldAnnotation(rateSchema)!.formatting!)).toEqual({
        type: 'percent',
        precision: 1,
      });
      expect(buildFormattingDto(readExtendedFieldAnnotation(qtySchema)!.formatting!)).toEqual({
        type: 'decimal',
        precision: 0,
      });
      expect(buildFormattingDto(readExtendedFieldAnnotation(dateSchema)!.formatting!)).toEqual({
        date: 'YYYY/MM/DD',
        time: 'HH:mm',
        timeZone: 'Asia/Shanghai',
      });

      const formulaPayload = applyFieldFormattingToPayload(
        {
          id: 'fldForm000000000001',
          name: 'Revenue',
          type: 'formula',
          options: { expression: '{fldCustRev000000001}*1.1' },
        },
        readExtendedFieldAnnotation(priceSchema)!.formatting
      );
      expect(tableFieldInputSchema.safeParse(formulaPayload).success).toBe(true);
      expect(formulaPayload.options).toEqual({
        expression: '{fldCustRev000000001}*1.1',
        formatting: { type: 'currency', symbol: '¥', precision: 2 },
      });

      const datePayload = applyFieldFormattingToPayload(
        {
          id: 'fldDate000000000001',
          name: 'Due Date',
          type: 'date',
          options: { defaultValue: 'now' },
        },
        readExtendedFieldAnnotation(dateSchema)!.formatting
      );
      expect(tableFieldInputSchema.safeParse(datePayload).success).toBe(true);
      expect(datePayload.options).toEqual({
        defaultValue: 'now',
        formatting: { date: 'YYYY/MM/DD', time: 'HH:mm', timeZone: 'Asia/Shanghai' },
      });
    });

    it('rejects out-of-range precision and incompatible field/formatting pairings', () => {
      expect(() => TeableFormat.decimal({ precision: 6 })).toThrow(/between 0 and 5/);
      expect(() => TeableFormat.currency({ symbol: '' })).toThrow(/non-empty/);
      expect(() =>
        mergeFieldFormatting('date', undefined, { kind: 'currency', symbol: '$', precision: 2 })
      ).toThrow(/Number formatting 'currency' is not supported on field type 'date'/);
      expect(() =>
        mergeFieldFormatting('number', undefined, {
          kind: 'date',
          date: 'YYYY-MM-DD',
          time: 'None',
          timeZone: 'UTC',
        })
      ).toThrow(/Date formatting is not supported on field type 'number'/);
    });
  });

  describe('6. Rich View DSL helpers & HTTP payload builders', () => {
    it('builds grid, kanban, calendar, gallery, and form views with filter/sort/group/columnMeta/share', () => {
      const bindings = makeCustomerOrderBindings();
      const customerBinding = bindings.entities.Customer!;
      const tableId = TableId.generate()._unsafeUnwrap().toString();
      const viewId = 'viwTestView00000001';

      // Grid view with filter, sort, group, hiddenFields, frozenField
      const gridDef = richView.grid({
        description: 'Active Enterprise Accounts',
        rowHeight: 'medium',
        fieldNameDisplayLines: 2,
        frozenField: 'name',
        filter: {
          conjunction: 'and',
          filterSet: [
            { field: 'tier', operator: 'is', value: 'Enterprise' },
            { field: 'revenue', operator: 'isGreaterEqual', value: 50000 },
          ],
        },
        sort: {
          sortObjs: [{ field: 'revenue', order: 'desc' }],
          manualSort: false,
        },
        group: [{ field: 'stage', order: 'asc' }],
        hiddenFields: ['notes', 'avatar'],
      });
      expect(isRichViewDef(gridDef)).toBe(true);

      const gridV2Cmd = buildV2CreateViewCommandInput(
        tableId,
        'Enterprise Grid',
        gridDef,
        customerBinding,
        'Customer'
      );
      expect(CreateViewCommand.create(gridV2Cmd).isOk()).toBe(true);
      expect(gridV2Cmd.view.options).toEqual({
        rowHeight: 'medium',
        fieldNameDisplayLines: 2,
        frozenFieldId: 'fldCustName00000001',
      });
      expect(gridV2Cmd.view.columnMeta).toEqual({
        fldCustNote00000001: { hidden: true },
        fldCustAvtr00000001: { hidden: true },
      });

      // Kanban view using stackField/coverField + non-grid visible: false columnMeta
      const kanbanDef = richView.kanban('stage', {
        coverField: 'avatar',
        isCoverFit: true,
        isEmptyStackHidden: true,
        hiddenFields: ['notes'],
      });
      expect(buildViewOptionsPayload(kanbanDef, customerBinding.fields, 'Customer')).toEqual({
        stackFieldId: 'fldCustStag00000001',
        coverFieldId: 'fldCustAvtr00000001',
        isCoverFit: true,
        isEmptyStackHidden: true,
      });
      expect(buildViewColumnMetaPatchPayload('kanban', ['notes'], customerBinding.fields)).toEqual([
        { fieldId: 'fldCustNote00000001', columnMeta: { visible: false } },
      ]);

      // Calendar view with startDateField, endDateField, titleField, colorConfig
      const calendarDef = richView.calendar({
        startDateField: 'dueDate',
        endDateField: 'endDate',
        titleField: 'name',
        colorConfig: { type: 'field', field: 'stage' },
        hiddenFields: ['owner'],
      });
      const calV2Cmd = buildV2CreateViewCommandInput(
        tableId,
        'Schedule',
        calendarDef,
        customerBinding,
        'Customer'
      );
      expect(CreateViewCommand.create(calV2Cmd).isOk()).toBe(true);
      expect(calV2Cmd.view.options).toEqual({
        startDateFieldId: 'fldCustDate00000001',
        endDateFieldId: 'fldCustEndD00000001',
        titleFieldId: 'fldCustName00000001',
        colorConfig: { type: 'field', fieldId: 'fldCustStag00000001' },
      });
      expect(buildViewColumnMetaMap('calendar', ['owner'], customerBinding.fields)).toEqual({
        fldCustOwnr00000001: { visible: false },
      });

      // Gallery view with coverField
      const galleryDef = richView.gallery({
        coverField: 'avatar',
        isCoverFit: true,
        isFieldNameHidden: false,
        sort: [{ field: 'name', order: 'asc' }],
      });
      const galleryRest = buildRestCreateViewPayload(
        'Directory',
        galleryDef,
        customerBinding,
        'Customer'
      );
      expect(galleryRest).toEqual({
        name: 'Directory',
        type: 'gallery',
        options: {
          coverFieldId: 'fldCustAvtr00000001',
          isCoverFit: true,
          isFieldNameHidden: false,
        },
        sort: {
          sortObjs: [{ fieldId: 'fldCustName00000001', order: 'asc' }],
        },
      });

      // Form view with title, description, submitLabel, hiddenFields, share enabled + requireLogin
      const formDef = richView.form({
        title: 'Customer Intake Form',
        description: 'Submit new customer leads',
        submitLabel: 'Submit Lead',
        hiddenFields: ['score', 'revenue'],
        share: {
          enabled: true,
          allowCopy: false,
          requireLogin: true,
        },
      });
      const formV2Cmd = buildV2CreateViewCommandInput(
        tableId,
        'Intake',
        formDef,
        customerBinding,
        'Customer'
      );
      expect(CreateViewCommand.create(formV2Cmd).isOk()).toBe(true);
      expect(formV2Cmd.view).toMatchObject({
        name: 'Customer Intake Form',
        type: 'form',
        description: 'Submit new customer leads',
        options: { submitLabel: 'Submit Lead' },
        columnMeta: {
          fldCustScor00000001: { visible: false },
          fldCustRev000000001: { visible: false },
        },
        enableShare: true,
        shareMeta: {
          allowCopy: false,
          submit: { requireLogin: true },
        },
      });

      // Ordered HTTP operations for patching an existing view
      const ops = buildViewHttpOperations({
        tableId,
        viewId,
        viewDef: formDef,
        entityBinding: customerBinding,
        entityName: 'Customer',
        viewName: 'Intake',
      });
      expect(ops).toEqual([
        {
          method: 'PUT',
          path: `/api/table/${tableId}/view/${viewId}/name`,
          body: { name: 'Customer Intake Form' },
        },
        {
          method: 'PUT',
          path: `/api/table/${tableId}/view/${viewId}/description`,
          body: { description: 'Submit new customer leads' },
        },
        {
          method: 'PATCH',
          path: `/api/table/${tableId}/view/${viewId}/options`,
          body: { options: { submitLabel: 'Submit Lead' } },
        },
        {
          method: 'PUT',
          path: `/api/table/${tableId}/view/${viewId}/column-meta`,
          body: [
            { fieldId: 'fldCustScor00000001', columnMeta: { visible: false } },
            { fieldId: 'fldCustRev000000001', columnMeta: { visible: false } },
          ],
        },
        {
          method: 'POST',
          path: `/api/table/${tableId}/view/${viewId}/enable-share`,
        },
        {
          method: 'PUT',
          path: `/api/table/${tableId}/view/${viewId}/share-meta`,
          body: { allowCopy: false, submit: { requireLogin: true } },
        },
      ]);
    });

    it('handles disable-share, individual filter/sort/group builders, and unknown field errors', () => {
      const customerBinding = makeCustomerOrderBindings().entities.Customer!;

      expect(buildViewShareMetaPayload({ enabled: true })).toBeUndefined();
      expect(
        buildViewHttpOperations({
          tableId: 'tbl1',
          viewId: 'viw1',
          viewDef: richView.form({ share: { enabled: false } }),
          entityBinding: customerBinding,
        })
      ).toEqual([{ method: 'POST', path: '/api/table/tbl1/view/viw1/disable-share' }]);

      expect(
        buildViewFilterPayload(
          { conjunction: 'or', filterSet: [{ field: 'tier', operator: 'is', value: 'SMB' }] },
          customerBinding.fields
        )
      ).toEqual({
        filter: {
          conjunction: 'or',
          filterSet: [{ fieldId: 'fldCustTier00000001', operator: 'is', value: 'SMB' }],
        },
      });

      expect(
        buildViewSortPayload(
          { sortObjs: [{ field: 'name', order: 'asc', collation: 'zh-pinyin' }] },
          customerBinding.fields
        )
      ).toEqual({
        sort: {
          sortObjs: [{ fieldId: 'fldCustName00000001', order: 'asc', collation: 'zh-pinyin' }],
        },
      });

      expect(
        buildViewGroupPayload([{ field: 'stage', order: 'desc' }], customerBinding.fields)
      ).toEqual({
        group: [{ fieldId: 'fldCustStag00000001', order: 'desc' }],
      });

      expect(() =>
        buildViewOptionsPayload(
          richView.calendar({ startDateField: 'missingDate' }),
          customerBinding.fields,
          'Customer'
        )
      ).toThrow(/Unknown logical field 'missingDate'/);

      expect(() => richView.form({ share: { enabled: true, password: 'ab' } })).toThrow(
        /at least 3 characters/
      );
    });
  });

  describe('7. Filtered link rollups & FieldRef hostFieldRef normalization', () => {
    it('compiles Teable.rollup(..., { filter }), emits config.filter (v2-db) and lookupOptions.filter (HTTP), and preserves filter through formatting pipes', () => {
      const Account = Entity('Account', {
        name: Schema.NonEmptyString.pipe(primary),
      });
      const Deal = Entity('Deal', {
        title: Schema.NonEmptyString.pipe(primary),
        account: ref(Account),
        stage: select(['Open', 'Won', 'Lost']),
        amount: Schema.Number,
      });
      const AccountWithRollup = Account.computed((_f, e) => ({
        wonRevenue: rollup(e.from(Deal, 'account').amount, 'sum', {
          filter: [{ field: 'stage', operator: 'is', value: 'Won' }],
        })
          .label('Won Revenue')
          .pipe(TeableFormat.currency({ symbol: '$', precision: 0 })),
      }));

      const model = Model('FilteredRollupModel', {
        entities: [AccountWithRollup, Deal],
      });
      const ir = compileDomainSync(model);
      const accountIr = ir.entities.find((e) => e.name === 'Account')!;
      const wonRevenueIr = accountIr.fields.find((f) => f.logicalName === 'wonRevenue')!;
      expect(wonRevenueIr.type).toBe('rollup');
      expect(wonRevenueIr.rollup?.filter).toEqual({
        conjunction: 'and',
        filterSet: [{ field: 'stage', operator: 'is', value: 'Won' }],
      });

      const preAlloc = preAllocateDomainIds(ir);
      const accountAlloc = preAlloc.get('Account')!;
      const dealAlloc = preAlloc.get('Deal')!;
      const v2Input = buildCreateTablesRelationFieldInput(
        accountIr,
        wonRevenueIr,
        accountAlloc.fieldIds.wonRevenue!,
        ir,
        preAlloc
      );
      expect(tableFieldInputSchema.safeParse(v2Input).success).toBe(true);
      expect(v2Input).toMatchObject({
        type: 'rollup',
        options: {
          expression: 'sum({values})',
          formatting: { type: 'currency', symbol: '$', precision: 0 },
        },
        config: {
          foreignTableId: dealAlloc.tableId,
          lookupFieldId: dealAlloc.fieldIds.amount,
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: dealAlloc.fieldIds.stage, operator: 'is', value: 'Won' }],
          },
        },
      });

      expect(() => rollup(Account.from(Deal, 'account').amount, 'sum', { filter: [] })).toThrow(
        /at least one filter item/
      );
    });

    it('emits lookupOptions.filter in v2-http provisionDomainToRemoteHttp', async () => {
      const Account = Entity('Account', {
        name: Schema.NonEmptyString.pipe(primary),
      });
      const Deal = Entity('Deal', {
        title: Schema.NonEmptyString.pipe(primary),
        account: ref(Account),
        stage: select(['Open', 'Won', 'Lost']),
        amount: Schema.Number,
      });
      const AccountWithRollup = Account.computed((_f, e) => ({
        wonRevenue: rollup(e.from(Deal, 'account').amount, 'sum', {
          filter: [{ field: 'stage', operator: 'is', value: 'Won' }],
        }),
      }));

      const ir = compileDomainSync(
        Model('RemoteFilteredRollup', { entities: [AccountWithRollup, Deal] })
      );

      const isPlainRec = (val: unknown): val is Record<string, unknown> =>
        typeof val === 'object' && val !== null && !Array.isArray(val);
      const toRecArray = (val: unknown): Array<Record<string, unknown>> =>
        Array.isArray(val) ? val.filter(isPlainRec) : [];

      const tableMeta = new Map<
        string,
        {
          readonly id: string;
          readonly name: string;
          readonly fields: Array<Record<string, unknown>>;
          readonly views: Array<Record<string, unknown>>;
        }
      >();
      const postFieldBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const parsedUrl = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        );
        const path = parsedUrl.pathname;
        const method = init?.method ?? 'GET';
        const parsedBody: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
        const body = isPlainRec(parsedBody) ? parsedBody : undefined;

        if (method === 'POST' && path === '/api/v2/tables/createTables') {
          return new Response(JSON.stringify({ message: 'Not implemented' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (method === 'POST' && path === '/api/v2/tables/create') {
          const tableId = String(body?.tableId);
          const fields = toRecArray(body?.fields);
          const views = toRecArray(body?.views).map((v, idx) => ({
            id: `viw_${idx}`,
            name: v.name,
            type: v.type,
          }));
          const tableObj = { id: tableId, name: String(body?.name ?? tableId), fields, views };
          tableMeta.set(tableId, tableObj);
          for (const f of fields) {
            if (f.type === 'link' && isPlainRec(f.options)) {
              const foreignTableId = String(f.options.foreignTableId);
              const foreign = tableMeta.get(foreignTableId);
              foreign?.fields.push({
                id: `fldSym_${String(f.id)}`,
                name: tableObj.name,
                type: 'link',
                options: {
                  foreignTableId: tableId,
                  symmetricFieldId: String(f.id),
                },
              });
            }
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: { table: tableObj },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (method === 'GET' && path === '/api/v2/tables/get') {
          const tableId = parsedUrl.searchParams.get('tableId') ?? '';
          const t = tableMeta.get(tableId);
          if (!t) {
            return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
          }
          return new Response(JSON.stringify({ ok: true, data: { table: t } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const createFieldMatch = path.match(/^\/api\/table\/([^/]+)\/field$/);
        if (method === 'POST' && createFieldMatch && body) {
          const tableId = createFieldMatch[1]!;
          postFieldBodies.push(body);
          const existing = tableMeta.get(tableId)?.fields ?? [];
          existing.push(body);
          if (body.type === 'link' && isPlainRec(body.options)) {
            const foreignTableId = String(body.options.foreignTableId);
            const foreign = tableMeta.get(foreignTableId)?.fields ?? [];
            foreign.push({
              id: `fldSym_${String(body.id)}`,
              name: String(body.name),
              type: 'link',
              options: {
                foreignTableId: tableId,
                symmetricFieldId: String(body.id),
              },
            });
          }
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (method === 'GET' && path.startsWith('/api/table/')) {
          const tableId = path.split('/')[3]!;
          return new Response(JSON.stringify(tableMeta.get(tableId)?.fields ?? []), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const prov = await provisionDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseRemoteFiltered01',
        ir,
        fetch: mockFetch,
      });

      const rollupBody = postFieldBodies.find(
        (b) => b.type === 'rollup' && b.name === 'wonRevenue'
      );
      expect(rollupBody).toMatchObject({
        type: 'rollup',
        options: { expression: 'sum({values})' },
        lookupOptions: {
          foreignTableId: prov.bindings.entities.Deal!.tableId,
          lookupFieldId: prov.bindings.entities.Deal!.fields.amount,
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: prov.bindings.entities.Deal!.fields.stage,
                operator: 'is',
                value: 'Won',
              },
            ],
          },
        },
      });
    });

    it('auto-normalizes raw FieldRef values into hostFieldRef and evaluates filtered rollups & host-scoped conditionals in runtime-engine', async () => {
      const Product = Entity('Product', {
        name: Schema.NonEmptyString.pipe(primary),
      });
      const OrderLine = Entity('OrderLine', {
        title: Schema.NonEmptyString.pipe(primary),
        productName: Schema.String,
        status: select(['Approved', 'Draft']),
        qty: Schema.Number,
      });
      const Account = Entity('Account', {
        name: Schema.NonEmptyString.pipe(primary),
      });
      const Deal = Entity('Deal', {
        title: Schema.NonEmptyString.pipe(primary),
        account: ref(Account),
        stage: select(['Open', 'Won', 'Lost']),
        amount: Schema.Number,
      });

      // Verify normalizeFilterEntry converts raw FieldRef to LogicalFieldValueRef
      const normalized = normalizeLogicalFilter([
        { field: 'productName', operator: 'is', value: Product.f.name },
        OrderLine.f.status.eq('Approved'),
      ]);
      const firstEntry = normalized.filterSet[0]!;
      expect('field' in firstEntry && isLogicalFieldValueRef(firstEntry.value)).toBe(true);
      expect('field' in firstEntry ? firstEntry.value : undefined).toEqual({
        _kind: 'LogicalFieldValueRef',
        field: 'name',
      });

      // Verify predicate IR also auto-wraps FieldRef value
      const predNormalized = normalizeLogicalFilter([OrderLine.f.productName.eq(Product.f.name)]);
      const predEntry = predNormalized.filterSet[0]!;
      expect('field' in predEntry ? predEntry.value : undefined).toEqual({
        _kind: 'LogicalFieldValueRef',
        field: 'name',
      });

      // Verify resolveRollupFilter handles hostFieldRef when present
      const bindings = makeCustomerOrderBindings();
      const resolvedRollupFilter = resolveRollupFilter({
        filter: normalizeLogicalFilter([{ field: 'status', operator: 'is', value: 'Paid' }]),
        foreignEntityName: 'Order',
        hostEntityName: 'Customer',
        bindings,
      });
      expect(resolvedRollupFilter).toEqual({
        conjunction: 'and',
        filterSet: [{ fieldId: 'fldOrdStat000000001', operator: 'is', value: 'Paid' }],
      });

      const ProductComputed = Product.computed((f) => ({
        approvedQty: conditionalRollup(OrderLine, 'qty', 'sum', {
          filter: [
            { field: 'productName', operator: 'is', value: f.name },
            { field: 'status', operator: 'is', value: 'Approved' },
          ],
        }),
        approvedTitles: conditionalLookup(OrderLine, 'title', {
          filter: [
            { field: 'productName', operator: 'is', value: hostFieldRef(f.name) },
            { field: 'status', operator: 'is', value: 'Approved' },
          ],
        }),
      }));
      const AccountComputed = Account.computed((_f, e) => ({
        wonRevenue: rollup(e.from(Deal, 'account').amount, 'sum', {
          filter: [{ field: 'stage', operator: 'is', value: 'Won' }],
        }),
        totalPipeline: rollup(e.from(Deal, 'account').amount, 'sum'),
      }));

      const listProducts = Query.records('listProducts', { from: ProductComputed });
      const listAccounts = Query.records('listAccounts', { from: AccountComputed });
      const seeds = Seed.dataset([
        Seed.entity(Product, [
          { $id: 'p1', name: 'Widget' },
          { $id: 'p2', name: 'Gadget' },
        ]),
        Seed.entity(OrderLine, [
          { $id: 'ol1', title: 'OL-1', productName: 'Widget', status: 'Approved', qty: 3 },
          { $id: 'ol2', title: 'OL-2', productName: 'Widget', status: 'Draft', qty: 10 },
          { $id: 'ol3', title: 'OL-3', productName: 'Gadget', status: 'Approved', qty: 7 },
        ]),
        Seed.entity(Account, [
          { $id: 'a1', name: 'Acme' },
          { $id: 'a2', name: 'Globex' },
        ]),
        Seed.entity(Deal, [
          { $id: 'd1', title: 'D1', account: Seed.ref('a1'), stage: 'Won', amount: 100 },
          { $id: 'd2', title: 'D2', account: Seed.ref('a1'), stage: 'Open', amount: 500 },
          { $id: 'd3', title: 'D3', account: Seed.ref('a2'), stage: 'Won', amount: 250 },
          { $id: 'd4', title: 'D4', account: Seed.ref('a2'), stage: 'Lost', amount: 900 },
        ]),
      ]);

      const model = assembleModel('EvalRollupScope', [
        { ProductComputed, OrderLine, AccountComputed, Deal, listProducts, listAccounts, seeds },
      ]);
      const engine = createDomainModelEngine(model);
      const layer = createInMemoryDomainLayer(model);

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const products = yield* engine.executeQuery(listProducts, {});
          const accounts = yield* engine.executeQuery(listAccounts, {});
          return { products: products.rows, accounts: accounts.rows };
        }).pipe(Effect.provide(layer))
      );

      const widget = result.products.find((r) => r.name === 'Widget');
      const gadget = result.products.find((r) => r.name === 'Gadget');
      expect(widget?.approvedQty).toBe(3);
      expect(widget?.approvedTitles).toBe('OL-1');
      expect(gadget?.approvedQty).toBe(7);
      expect(gadget?.approvedTitles).toBe('OL-3');

      const acme = result.accounts.find((r) => r.name === 'Acme');
      const globex = result.accounts.find((r) => r.name === 'Globex');
      expect(acme?.wonRevenue).toBe(100);
      expect(acme?.totalPipeline).toBe(600);
      expect(globex?.wonRevenue).toBe(250);
      expect(globex?.totalPipeline).toBe(1150);
    });

    it('supports two-stage child entities (DealBase -> Deal.computed) with filtered rollup, Day-2 filter reconcile, Phase B formatting, and filter validation', async () => {
      const AccountBase = Entity('Account', {
        name: Schema.NonEmptyString.pipe(primary),
      });
      const DealBase = Entity('Deal', {
        title: Schema.NonEmptyString.pipe(primary),
        account: ref(AccountBase),
        stage: select(['Discovery', 'Proposal', 'ClosedWon', 'ClosedLost']),
        amount: Schema.Number,
      });
      const Deal = DealBase.computed((f) => ({
        weightedAmount: fn.if(f.stage.eq('ClosedWon'), f.amount, f.amount.mul(0.5)),
      }));
      const Account = AccountBase.computed((_f, e) => ({
        wonRevenue: rollup(e.from(DealBase, 'account').amount, 'sum', {
          filter: [{ field: 'stage', operator: 'is', value: 'ClosedWon' }],
        }).pipe(TeableFormat.currency({ symbol: '$', precision: 2 })),
        pipelineTotal: rollup(e.from(Deal, 'account').amount, 'sum'),
      }));

      const listAccounts = Query.records('listAccounts', { from: Account });
      const seeds = Seed.dataset([
        Seed.entity(Account, [
          { $id: 'a1', name: 'Acme' },
          { $id: 'a2', name: 'Globex' },
        ]),
        Seed.entity(Deal, [
          { $id: 'd1', title: 'D1', account: Seed.ref('a1'), stage: 'ClosedWon', amount: 40000 },
          { $id: 'd2', title: 'D2', account: Seed.ref('a1'), stage: 'ClosedWon', amount: 35000 },
          { $id: 'd3', title: 'D3', account: Seed.ref('a1'), stage: 'Proposal', amount: 60000 },
          { $id: 'd4', title: 'D4', account: Seed.ref('a2'), stage: 'ClosedWon', amount: 28000 },
          { $id: 'd5', title: 'D5', account: Seed.ref('a2'), stage: 'ClosedLost', amount: 12000 },
        ]),
      ]);

      const model = assembleModel('TwoStageFilteredRollup', [
        { Account, Deal, listAccounts, seeds },
      ]);
      const ir = compileDomainSync(model);
      const accountIr = ir.entities.find((e) => e.name === 'Account')!;
      const wonField = accountIr.fields.find((f) => f.logicalName === 'wonRevenue')!;
      expect(wonField.rollup?.filter).toEqual({
        conjunction: 'and',
        filterSet: [{ field: 'stage', operator: 'is', value: 'ClosedWon' }],
      });

      const meta = buildFieldMetaEntry(wonField);
      expect(meta.rollupFilter).toBe(JSON.stringify(wonField.rollup?.filter));

      // Phase B ordering waits for child computed fields referenced inside rollup.filter
      const DealComputedFilter = DealBase.computed((f) => ({
        isWonFlag: fn.if(f.stage.eq('ClosedWon'), 1, 0),
      }));
      const AccountComputedFilter = AccountBase.computed((_f, e) => ({
        wonRevenue: rollup(e.from(DealBase, 'account').amount, 'sum', {
          filter: [{ field: 'isWonFlag', operator: 'is', value: 1 }],
        }),
      }));
      const computedFilterIr = compileDomainSync(
        Model('PhaseBFilterOrder', { entities: [AccountComputedFilter, DealComputedFilter] })
      );
      const phaseBOrdered = orderPhaseBComputedFields({
        ir: computedFilterIr,
        orderedEntities: computedFilterIr.entities,
        deferredByEntity: new Map([
          ['Deal', new Set(['isWonFlag'])],
          ['Account', new Set(['wonRevenue'])],
        ]),
        existingFieldsByEntity: new Map([
          ['Deal', new Set(['title', 'account', 'stage', 'amount'])],
          ['Account', new Set(['name'])],
        ]),
      });
      expect(phaseBOrdered.map((p) => `${p.entity.name}.${p.field.logicalName}`)).toEqual([
        'Deal.isWonFlag',
        'Account.wonRevenue',
      ]);

      // Phase B HTTP fallback preserves formatting + filter on two-stage rollup
      const fallbackPostBodies: Array<Record<string, unknown>> = [];
      const fallbackTables = new Map<
        string,
        {
          id: string;
          name: string;
          fields: Array<Record<string, unknown>>;
          views: Array<Record<string, unknown>>;
        }
      >();
      const isRecord = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null && !Array.isArray(v);
      const toRecordArray = (v: unknown): Array<Record<string, unknown>> =>
        Array.isArray(v) ? v.filter(isRecord) : [];
      const fallbackFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const path = url.pathname;
        const method = (init?.method ?? 'GET').toUpperCase();
        const parsedBody: unknown =
          typeof init?.body === 'string' && init.body.length > 0
            ? JSON.parse(init.body)
            : undefined;
        const body = isRecord(parsedBody) ? parsedBody : undefined;
        if (method === 'POST' && path === '/api/v2/tables/createTables') {
          return new Response(JSON.stringify({ message: 'Not implemented' }), { status: 501 });
        }
        if (method === 'POST' && path === '/api/v2/tables/create' && body) {
          const tableId = String(body.tableId);
          const fields = toRecordArray(body.fields);
          const tbl = {
            id: tableId,
            name: String(body.name ?? tableId),
            fields,
            views: toRecordArray(body.views),
          };
          fallbackTables.set(tableId, tbl);
          for (const f of fields) {
            if (f.type === 'link' && isRecord(f.options)) {
              const foreignId = String(f.options.foreignTableId);
              fallbackTables.get(foreignId)?.fields.push({
                id: `fldSym_${String(f.id)}`,
                name: tbl.name,
                type: 'link',
                options: { foreignTableId: tableId, symmetricFieldId: String(f.id) },
              });
            }
          }
          return new Response(JSON.stringify({ ok: true, data: { table: tbl } }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && path === '/api/v2/tables/get') {
          const tableId = url.searchParams.get('tableId') ?? '';
          const tbl = fallbackTables.get(tableId);
          return new Response(
            JSON.stringify(tbl ? { ok: true, data: { table: tbl } } : { message: 'Not found' }),
            { status: tbl ? 200 : 404, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const postFldMatch = path.match(/^\/api\/table\/([^/]+)\/field$/);
        if (method === 'POST' && postFldMatch && body) {
          fallbackPostBodies.push(body);
          const tbl = fallbackTables.get(postFldMatch[1]!);
          tbl?.fields.push(body);
          if (body.type === 'link' && isRecord(body.options)) {
            const foreignId = String(body.options.foreignTableId);
            fallbackTables.get(foreignId)?.fields.push({
              id: `fldSym_${String(body.id)}`,
              name: tbl?.name ?? 'Link',
              type: 'link',
              options: { foreignTableId: postFldMatch[1]!, symmetricFieldId: String(body.id) },
            });
          }
          return new Response(JSON.stringify(body), { status: 200 });
        }
        if (method === 'GET' && path.startsWith('/api/table/')) {
          const tableId = path.split('/')[3]!;
          const tbl = fallbackTables.get(tableId);
          return new Response(
            JSON.stringify(path.endsWith('/view') ? (tbl?.views ?? []) : (tbl?.fields ?? [])),
            {
              status: 200,
            }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };
      const fbProv = await provisionDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseTwoStageFb01',
        ir,
        fetch: fallbackFetch,
      });
      const fbWonBody = fallbackPostBodies.find((b) => b.name === 'wonRevenue');
      expect(fbWonBody).toMatchObject({
        type: 'rollup',
        options: {
          expression: 'sum({values})',
          formatting: { type: 'currency', symbol: '$', precision: 2 },
        },
        lookupOptions: {
          foreignTableId: fbProv.bindings.entities.Deal!.tableId,
          lookupFieldId: fbProv.bindings.entities.Deal!.fields.amount,
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: fbProv.bindings.entities.Deal!.fields.stage,
                operator: 'is',
                value: 'ClosedWon',
              },
            ],
          },
        },
      });

      const planFromUnfiltered = planDomainChanges(ir, {
        modelName: 'TwoStageFilteredRollup',
        entities: {
          Account: {
            tableId: 'tblAcc01',
            primaryFieldId: 'fldAccName',
            writeMode: 'open',
            fields: { name: 'fldAccName', wonRevenue: 'fldWonRev', pipelineTotal: 'fldPipeTot' },
            fieldMeta: {
              name: { type: 'singleLineText', displayName: 'name' },
              wonRevenue: {
                type: 'rollup',
                displayName: 'wonRevenue',
                rollupExpression: 'sum({values})',
              },
              pipelineTotal: {
                type: 'rollup',
                displayName: 'pipelineTotal',
                rollupExpression: 'sum({values})',
              },
            },
            views: {},
          },
          Deal: {
            tableId: 'tblDeal01',
            primaryFieldId: 'fldDealTitle',
            writeMode: 'open',
            fields: {
              title: 'fldDealTitle',
              account: 'fldDealAcc',
              stage: 'fldDealStage',
              amount: 'fldDealAmt',
              weightedAmount: 'fldDealWeighted',
            },
            fieldMeta: {},
            views: {},
          },
        },
        queries: {},
        workflows: {},
        routines: {},
      });
      expect(
        planFromUnfiltered.items.some(
          (i) => i.action === 'update' && i.target === 'Account.wonRevenue'
        )
      ).toBe(true);

      const engine = createDomainModelEngine(model);
      const layer = createInMemoryDomainLayer(model);
      const res = await Effect.runPromise(
        engine.executeQuery(listAccounts, {}).pipe(Effect.provide(layer))
      );
      expect(res.rows.find((r) => r.name === 'Acme')?.wonRevenue).toBe(75000);
      expect(res.rows.find((r) => r.name === 'Globex')?.wonRevenue).toBe(28000);

      // Unknown rollup filter field and invalid choice fail fast during compilation
      const BadFieldAcc = AccountBase.computed((_f, e) => ({
        wonRevenue: rollup(e.from(DealBase, 'account').amount, 'sum', {
          filter: [{ field: 'nonexistentStage', operator: 'is', value: 'ClosedWon' }],
        }),
      }));
      expect(() =>
        compileDomainSync(Model('BadFilterField', { entities: [BadFieldAcc, Deal] }))
      ).toThrow(/UNKNOWN_ROLLUP_FILTER_FIELD/);

      const BadChoiceAcc = AccountBase.computed((_f, e) => ({
        wonRevenue: rollup(e.from(DealBase, 'account').amount, 'sum', {
          filter: [{ field: 'stage', operator: 'is', value: 'InvalidStage' }],
        }),
      }));
      expect(() =>
        compileDomainSync(Model('BadFilterChoice', { entities: [BadChoiceAcc, Deal] }))
      ).toThrow(/INVALID_SELECT_VALUE/);
    });

    it('supports nested AND/OR view filters with hasAnyOf callbacks, evaluates isNotExactly, and emits TS2339 weak-model hints', () => {
      const Task = Entity(
        'Task',
        {
          Title: Schema.NonEmptyString.pipe(primary),
          Status: select(['Todo', 'Doing', 'Done']),
          Priority: select(['Low', 'Medium', 'High']),
          Tags: Schema.Array(Schema.Literals(['Urgent', 'Backend', 'UI'])),
          Points: Schema.Number,
        },
        {
          views: {
            ObjNested: richView.grid({
              filter: {
                conjunction: 'and',
                filterSet: [
                  { field: 'Status', operator: 'isNot', value: 'Done' },
                  {
                    conjunction: 'or',
                    filterSet: [
                      { field: 'Tags', operator: 'hasAnyOf', value: ['Urgent'] },
                      { field: 'Priority', operator: 'is', value: 'High' },
                    ],
                  },
                ],
              },
              sort: [{ field: 'Points', order: 'desc' }],
            }),
            CbNested: richView.grid({
              filter: (f) => ({
                conjunction: 'and',
                filterSet: [
                  f.Status.neq('Done'),
                  {
                    conjunction: 'or',
                    filterSet: [f.Tags.hasAnyOf(['Urgent']), f.Priority.eq('High')],
                  },
                ],
              }),
              sort: [{ field: 'Points', order: 'desc' }],
            }),
          },
        }
      );
      const ir = compileDomainSync(Model('NestedViewFilterModel', { entities: [Task] }));
      const taskIr = ir.entities[0]!;
      const objView = taskIr.views.find((v) => v.name === 'ObjNested')!;
      const cbView = taskIr.views.find((v) => v.name === 'CbNested')!;
      expect(cbView.filter).toEqual(objView.filter);

      const binding = {
        fields: {
          Title: 'fldTtl',
          Status: 'fldSts',
          Priority: 'fldPri',
          Tags: 'fldTag',
          Points: 'fldPts',
        },
      };
      const v2Input = buildV2CreateViewCommandInput(
        'tblTasks01',
        'CbNested',
        { _kind: 'RichView', type: 'grid', filter: cbView.filter, sort: cbView.sort },
        binding,
        'Task'
      );
      expect(v2Input.view.sourceFilter).toEqual({
        conjunction: 'and',
        filterSet: [
          { fieldId: 'fldSts', operator: 'isNot', value: 'Done' },
          {
            conjunction: 'or',
            filterSet: [
              { fieldId: 'fldTag', operator: 'hasAnyOf', value: ['Urgent'] },
              { fieldId: 'fldPri', operator: 'is', value: 'High' },
            ],
          },
        ],
      });

      expect(matchesFilterOperator(['Urgent', 'UI'], 'isNotExactly', ['Urgent'])).toBe(true);
      expect(matchesFilterOperator(['Urgent'], 'isNotExactly', ['Urgent'])).toBe(false);

      const checker = createCachedDomainTypechecker();
      const tmpPath = `${process.cwd()}/.__weak_hints_test__.ts`;
      try {
        const diags = checker.checkSource(
          tmpPath,
          `import { Schema } from 'effect';
import * as Teable from '@teable/v2-domain/core';
const Item = Teable.Entity('Item', {
  title: Schema.NonEmptyString.pipe(Teable.primary),
  status: Teable.select(['Open', 'Done']),
  startAt: Schema.Date,
  endAt: Schema.Date,
}).computed((f) => ({
  badFormulaMethod: Teable.Formula.dateDiff(f.endAt, f.startAt, 'day'),
  badFieldMethod: f.endAt.dateDiff(f.startAt, 'day'),
}));
export const q1 = Teable.Query.records('q1', {
  from: Item,
  where: (f) => [f.status.is('Open')],
});
export const q2 = Teable.Query.records('q2', {
  from: Item,
  where: (f) => [f.status.neq('Done').and(f.title.eq('A'))],
});
`
        );
        expect(diags.some((d) => d.code === 'TS2339' && d.message.includes('.eq(...)'))).toBe(true);
        expect(
          diags.some((d) => d.code === 'TS2339' && d.message.includes('QueryPredicateIR'))
        ).toBe(true);
        expect(
          diags.some(
            (d) =>
              d.code === 'TS2339' &&
              d.message.includes('Teable.Formula.dateDiff') &&
              d.message.includes('DATETIME_DIFF')
          )
        ).toBe(true);
        expect(
          diags.some(
            (d) =>
              d.code === 'TS2339' &&
              d.message.includes("FieldRef has no 'dateDiff' method") &&
              d.message.includes('DATETIME_DIFF')
          )
        ).toBe(true);
      } finally {
        checker.evictFiles([tmpPath]);
        checker.dispose();
      }
    });
  });
});
