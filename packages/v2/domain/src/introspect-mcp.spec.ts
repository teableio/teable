import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { emitDomainToolsManifest } from './adapters/domain-tools';
import {
  introspectBaseToDomainSource,
  toCamelCase,
  toPascalCase,
  type IntrospectBaseInput,
} from './adapters/introspect';
import {
  adoptLiveChangesIntoSource,
  planBidirectionalChanges,
  type EnrichedLiveTableSnapshot,
} from './adapters/reconcile-bidir';
import {
  applyMountsToBindings,
  ExternalEntity,
  externalRef,
  externalRefMany,
  ExternalRefStub,
  isExternalEntity,
  parseMountFlags,
  validateCrossBaseCompatibility,
} from './core/external-entity';
import { validateDomainTablesWithV2Core } from './remote';
import * as Teable from './index';
import {
  Api,
  Authority,
  Command,
  compileDomainSync,
  count,
  createCachedDomainTypechecker,
  Entity,
  label,
  Middleware,
  Model,
  planDomainChanges,
  primary,
  Query,
  select,
  validateDomainDataQueries,
  type DomainBindings,
  type DomainModelDef,
  type EntityDef,
} from './index';

type DomainMcpToolsModule = {
  readonly buildDynamicDomainMcpTools: (
    manifest: unknown,
    callerContext: Record<string, unknown>
  ) => ReadonlyArray<{
    readonly name: string;
    readonly annotations: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
    readonly jsonSchema: { readonly properties: Record<string, unknown> };
    readonly rejects: ReadonlyArray<string>;
    readonly hiddenFields: ReadonlyArray<string>;
    readonly execute: (input: Record<string, unknown>) => Promise<unknown>;
  }>;
  readonly validateDomainToolInput: (
    schema: unknown,
    input: unknown
  ) => { readonly ok: boolean; readonly errors: ReadonlyArray<string> };
};

function isDomainMcpToolsModule(value: unknown): value is DomainMcpToolsModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'buildDynamicDomainMcpTools') === 'function' &&
    typeof Reflect.get(value, 'validateDomainToolInput') === 'function'
  );
}

function isEntityDefLike(value: unknown): value is EntityDef {
  return typeof value === 'object' && value !== null && Reflect.get(value, '_kind') === 'Entity';
}

function isDomainModelDef(value: unknown): value is DomainModelDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'name') === 'string' &&
    Array.isArray(Reflect.get(value, 'entities')) &&
    Array.isArray(Reflect.get(value, 'commands'))
  );
}

async function loadBackendDomainMcpTools(): Promise<DomainMcpToolsModule> {
  const here = fileURLToPath(import.meta.url);
  const absPath = resolve(
    here,
    '../../../../../../enterprise/backend-ee/src/features/mcp/domain-mcp-tools.ts'
  );
  const loaded: unknown = await import(pathToFileURL(absPath).href);
  if (!isDomainMcpToolsModule(loaded)) {
    throw new Error(`Invalid domain-mcp-tools module exports at ${absPath}`);
  }
  return loaded;
}

function evaluateGeneratedDomainModule(
  source: string,
  extraModules: Record<string, unknown> = {}
): Record<string, unknown> {
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };
  const fakeRequire = (specifier: string): unknown => {
    if (specifier === 'effect/Effect') return Effect;
    if (specifier === 'effect/Schema') return Schema;
    if (specifier === '@teable/v2-domain') {
      return {
        ...Teable,
        ExternalEntity,
        ExternalRefStub,
        externalRef,
        externalRefMany,
      };
    }
    if (specifier in extraModules) return extraModules[specifier];
    throw new Error(`Unexpected require in evaluated domain module: ${specifier}`);
  };
  const fn = new Function('require', 'module', 'exports', transpiled.outputText);
  fn(fakeRequire, moduleObj, exportsObj);
  if (typeof moduleObj.exports !== 'object' || moduleObj.exports === null) {
    throw new Error('Expected module.exports object from evaluated domain module');
  }
  return Object.fromEntries(Object.entries(moduleObj.exports));
}

describe('Cross-Base ExternalEntity, Mount Flags & Compatibility', () => {
  it('creates ExternalEntity with ownership=external and blocks downstream .computed()', () => {
    const MasterCustomer = ExternalEntity('MasterCustomer', {
      from: '@space/master-data',
      displayName: '主数据客户',
      fields: {
        name: Schema.NonEmptyString.pipe(primary, label('客户名称')),
        tier: select(['Enterprise', 'Growth', 'SMB']).pipe(label('客户等级')),
      },
    });

    expect(isExternalEntity(MasterCustomer)).toBe(true);
    expect(MasterCustomer.ownership).toBe('external');
    expect(MasterCustomer.externalSource.modelName).toBe('master-data');
    expect(MasterCustomer.options.writeMode).toBe('command-only');
    expect(MasterCustomer.options.removalPolicy).toBe('retain');
    expect(() =>
      MasterCustomer.computed(() => ({
        bad: Teable.expr`1`,
      }))
    ).toThrow(/EXTERNAL_ENTITY_COMPUTED_FORBIDDEN/);
  });

  it('defaults externalRef to isOneWay: true and blocks accidental two-way cross-base links', () => {
    const MasterCustomer = ExternalEntity('MasterCustomer', {
      from: '@space/master-data',
      fields: { name: Schema.NonEmptyString.pipe(primary) },
    });

    expect(() => externalRef(() => MasterCustomer, { isOneWay: false })).toThrow(
      /RECIPROCAL_CROSS_BASE_FORBIDDEN/
    );
    expect(() => externalRefMany(() => MasterCustomer, { isOneWay: false })).toThrow(
      /RECIPROCAL_CROSS_BASE_FORBIDDEN/
    );

    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      customer: externalRef(() => MasterCustomer),
      partners: externalRefMany(() => MasterCustomer),
    });

    const ir = compileDomainSync(Model('CrmWithExt', { entities: [MasterCustomer, Deal] }));
    const dealIr = ir.entities.find((e) => e.name === 'Deal')!;
    expect(dealIr.fields.find((f) => f.logicalName === 'customer')?.link?.isOneWay).toBe(true);
    expect(dealIr.fields.find((f) => f.logicalName === 'partners')?.link?.isOneWay).toBe(true);

    const ReciprocalDeal = Entity('ReciprocalDeal', {
      title: Schema.NonEmptyString.pipe(primary),
      customer: externalRef(() => MasterCustomer, {
        isOneWay: false,
        allowReciprocalCrossBase: true,
      }),
    });
    const recIr = compileDomainSync(
      Model('CrmReciprocal', { entities: [MasterCustomer, ReciprocalDeal] })
    );
    expect(
      recIr.entities
        .find((e) => e.name === 'ReciprocalDeal')!
        .fields.find((f) => f.logicalName === 'customer')?.link?.isOneWay
    ).toBe(false);
  });

  it('parses --mount Entity=bseId:tblId flags and validates malformed inputs', () => {
    const parsed = parseMountFlags([
      '--mount',
      'Customer=bseMaster000000001:tblCust00000000001',
      '--mount=Product=bseMaster000000001:tblProd00000000001',
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.mounts.Customer).toEqual({
      entityName: 'Customer',
      baseId: 'bseMaster000000001',
      tableId: 'tblCust00000000001',
    });

    const bad = parseMountFlags([
      'BadNoEquals',
      'Customer=invalidBase:tblCust00000000001',
      'Customer=bseMaster000000001:badTable',
      '123Bad=bseMaster000000001:tblCust00000000001',
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.map((d) => d.code)).toEqual([
      'INVALID_MOUNT_FORMAT',
      'INVALID_MOUNT_BASE_ID',
      'INVALID_MOUNT_TABLE_ID',
      'INVALID_MOUNT_ENTITY',
    ]);
  });

  it('detects EXTERNAL_ENTITY_MISSING and EXTERNAL_SCHEMA_DRIFT via validateCrossBaseCompatibility', () => {
    const Customer = ExternalEntity('Customer', {
      from: '@space/master-data',
      fields: {
        name: Schema.NonEmptyString.pipe(primary),
        tier: select(['Enterprise', 'Growth']),
      },
    });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      customer: externalRef(() => Customer),
    });
    const ir = compileDomainSync(Model('Crm', { entities: [Customer, Deal] }));

    const baseBindings: DomainBindings = {
      modelName: 'Crm',
      entities: {
        Deal: {
          tableId: 'tblDeal00000000001',
          primaryFieldId: 'fldDealTitle000001',
          writeMode: 'open',
          fields: { title: 'fldDealTitle000001', customer: 'fldDealCust0000001' },
          fieldMeta: {
            title: { type: 'singleLineText' },
            customer: { type: 'link' },
          },
          views: { Grid: 'viwDealGrid0000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const missingRes = validateCrossBaseCompatibility({
      ir,
      bindings: baseBindings,
      liveSnapshotsByTableId: {},
      hostBaseId: 'bseCrm000000000001',
      externalEntityNames: new Set(['Customer']),
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.diagnostics.some((d) => d.code === 'EXTERNAL_ENTITY_MISSING')).toBe(true);

    const mounts = parseMountFlags('Customer=bseMaster000000001:tblCust00000000001').mounts;
    const liveGood = {
      tblCust00000000001: {
        tableId: 'tblCust00000000001',
        baseId: 'bseMaster000000001',
        name: 'Customer',
        fields: [
          { fieldId: 'fldCustName0000001', name: 'name', type: 'singleLineText' },
          {
            fieldId: 'fldCustTier0000001',
            name: 'tier',
            type: 'singleSelect',
            choices: ['Enterprise', 'Growth', 'SMB'],
          },
        ],
      },
    };
    const mountedBindings = applyMountsToBindings(baseBindings, mounts, liveGood);
    const okRes = validateCrossBaseCompatibility({
      ir,
      bindings: mountedBindings,
      liveSnapshotsByTableId: liveGood,
      hostBaseId: 'bseCrm000000000001',
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.dependencies).toHaveLength(1);
    expect(okRes.dependencies[0]).toMatchObject({
      hostEntity: 'Deal',
      hostField: 'customer',
      foreignBaseId: 'bseMaster000000001',
      foreignTableId: 'tblCust00000000001',
      isOneWay: true,
    });

    const driftRes = validateCrossBaseCompatibility({
      ir,
      bindings: mountedBindings,
      liveSnapshotsByTableId: {
        tblCust00000000001: {
          tableId: 'tblCust00000000001',
          baseId: 'bseMaster000000001',
          name: 'Customer',
          fields: [
            { fieldId: 'fldCustName0000001', name: 'name', type: 'singleLineText' },
            { fieldId: 'fldCustTier0000001', name: 'tier', type: 'number' },
          ],
        },
      },
      hostBaseId: 'bseCrm000000000001',
    });
    expect(driftRes.ok).toBe(false);
    expect(driftRes.diagnostics.some((d) => d.code === 'EXTERNAL_SCHEMA_DRIFT')).toBe(true);
  });
});

describe('Layer 1 Deterministic Introspection (0 LLM)', () => {
  const crmFixture: IntrospectBaseInput = {
    baseId: 'bseCrm000000000001',
    modelName: 'SalesCRM',
    tables: [
      {
        id: 'tbl0000000000000001',
        name: 'Deals',
        fields: [
          {
            id: 'fld0000000000000001',
            name: '商机名称',
            type: 'singleLineText',
            isPrimary: true,
            notNull: true,
          },
          {
            id: 'fld0000000000000002',
            name: 'Stage',
            type: 'singleSelect',
            notNull: true,
            options: {
              choices: [{ name: 'Lead' }, { name: 'Proposal' }, { name: 'Won' }, { name: 'Lost' }],
            },
          },
          {
            id: 'fld0000000000000003',
            name: 'Tags',
            type: 'multipleSelect',
            options: { choices: [{ name: 'VIP' }, { name: 'Renewal' }] },
          },
          {
            id: 'fld0000000000000004',
            name: 'Amount',
            type: 'number',
            notNull: true,
            options: { formatting: { precision: 2 } },
          },
          {
            id: 'fld0000000000000005',
            name: 'Seats',
            type: 'number',
            options: { formatting: { precision: 0 } },
          },
          { id: 'fld0000000000000006', name: 'Confidence', type: 'rating', options: { max: 5 } },
          { id: 'fld0000000000000007', name: 'Close Date', type: 'date' },
          { id: 'fld0000000000000008', name: 'Is Active', type: 'checkbox' },
          {
            id: 'fld0000000000000009',
            name: 'Owner',
            type: 'user',
            options: { isMultiple: false },
          },
          { id: 'fld0000000000000010', name: 'Proposal Files', type: 'attachment' },
          {
            id: 'fld0000000000000011',
            name: 'Notes',
            type: 'longText',
            aiConfig: { type: 'summary', modelKey: 'gpt-4o-mini' },
          },
          {
            id: 'fld0000000000000012',
            name: 'Parent Deal',
            type: 'link',
            options: {
              foreignTableId: 'tbl0000000000000001',
              relationship: 'manyOne',
              isOneWay: true,
            },
          },
          {
            id: 'fld0000000000000013',
            name: 'Account',
            type: 'link',
            options: {
              foreignTableId: 'tbl0000000000000002',
              relationship: 'manyOne',
              isOneWay: false,
              symmetricFieldId: 'fld0000000000000023',
            },
          },
          {
            id: 'fld0000000000000014',
            name: 'Weighted Amount',
            type: 'formula',
            options: {
              expression:
                "IF({fld0000000000000002}='Won',{fld0000000000000004},{fld0000000000000004}*0.5)",
            },
          },
          {
            id: 'fld0000000000000015',
            name: 'Account Tier',
            type: 'singleSelect',
            isLookup: true,
            lookupOptions: {
              linkFieldId: 'fld0000000000000013',
              foreignTableId: 'tbl0000000000000002',
              lookupFieldId: 'fld0000000000000022',
            },
          },
          { id: 'fld0000000000000016', name: 'Created Time', type: 'createdTime' },
          { id: 'fld0000000000000017', name: 'Send Proposal', type: 'button' },
        ],
      },
      {
        id: 'tbl0000000000000002',
        name: 'Accounts',
        fields: [
          {
            id: 'fld0000000000000021',
            name: 'Account Name',
            type: 'singleLineText',
            isPrimary: true,
            notNull: true,
            unique: true,
          },
          {
            id: 'fld0000000000000022',
            name: 'Tier',
            type: 'singleSelect',
            notNull: true,
            options: { choices: [{ name: 'Enterprise' }, { name: 'SMB' }] },
          },
          {
            id: 'fld0000000000000023',
            name: 'Deals',
            type: 'link',
            options: {
              foreignTableId: 'tbl0000000000000001',
              relationship: 'oneMany',
              isOneWay: false,
              symmetricFieldId: 'fld0000000000000013',
            },
          },
          {
            id: 'fld0000000000000024',
            name: 'Total Weighted Pipeline',
            type: 'rollup',
            options: { expression: 'sum({values})' },
            lookupOptions: {
              linkFieldId: 'fld0000000000000023',
              foreignTableId: 'tbl0000000000000001',
              lookupFieldId: 'fld0000000000000014',
            },
          },
          {
            id: 'fld0000000000000025',
            name: 'Partner Bonus',
            type: 'formula',
            options: { expression: '{fld0000000000000024}*0.1' },
          },
          {
            id: 'fld0000000000000026',
            name: 'Won Count',
            type: 'conditionalRollup',
            options: { expression: 'countall({values})' },
          },
        ],
      },
    ],
    viewsByTable: {
      tbl0000000000000001: [
        { id: 'viw0000000000000001', name: 'Grid', type: 'grid' },
        {
          id: 'viw0000000000000002',
          name: 'Pipeline Board',
          type: 'kanban',
          options: { stackFieldId: 'fld0000000000000002' },
        },
      ],
      tbl0000000000000002: [{ id: 'viw0000000000000003', name: 'Grid', type: 'grid' }],
    },
    workflows: [
      {
        id: 'wflWonEmail',
        name: 'NotifyDealWon',
        isActive: true,
        trigger: {
          type: 'recordMatchesConditions',
          config: {
            tableId: 'tbl0000000000000001',
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: 'fld0000000000000002', operator: 'is', value: 'Won' }],
            },
          },
        },
        actions: [
          {
            type: 'sendEmail',
            config: {
              to: { resolvable: true, type: 'literal', value: 'sales@acme.com' },
              subject: { resolvable: true, type: 'literal', value: 'Deal Won' },
            },
          },
        ],
      },
      {
        id: 'wflRichAi',
        name: 'AiEnrichDeal',
        isActive: true,
        trigger: { type: 'recordCreated', config: { tableId: 'tbl0000000000000001' } },
        actions: [{ type: 'aiGenerate', config: { prompt: 'Summarize deal' } }],
      },
    ],
    authorityMatrix: {
      enabled: true,
      defaultRole: 'Viewer',
      roles: [
        {
          id: 'roleSales',
          name: 'SalesRep',
          tables: [
            {
              tableId: 'tbl0000000000000001',
              access: 'editor',
              enabledViewIds: ['viw0000000000000002'],
            },
          ],
        },
        {
          id: 'roleViewer',
          name: 'Viewer',
          tables: [
            {
              tableId: 'tbl0000000000000001',
              access: 'viewer',
              disabledActions: ['record|create', 'record|update', 'record|delete'],
            },
          ],
        },
      ],
    },
  };

  it('normalizes ASCII and Chinese identifiers deterministically', () => {
    expect(toPascalCase('Customer Orders')).toBe('CustomerOrders');
    expect(toCamelCase('deal_stage')).toBe('dealStage');
    const zh1 = toCamelCase('商机名称');
    const zh2 = toCamelCase('商机名称');
    expect(zh1).toBe(zh2);
    expect(/^[a-z][a-z0-9_]*$/.test(zh1)).toBe(true);
  });

  it('round-trips multi-table CRM + computed DAG + views + workflows + authority with 0 TS errors and 0-diff reconcile', () => {
    const result = introspectBaseToDomainSource(crmFixture);

    expect(result.entityOrder.indexOf('Accounts')).toBeLessThan(
      result.entityOrder.indexOf('Deals')
    );
    expect(result.source).toContain('Teable.label("商机名称")');
    expect(result.source).toContain('Teable.view.kanban(f.stage)');
    expect(result.source).toContain('Teable.selfRef(');
    expect(result.source).toContain(
      'Teable.rollup(e.from(DealsComputed1, "account").weightedAmount'
    );
    expect(result.source).toContain('Teable.lookup(e.via("account", AccountsBase).tier)');
    expect(result.source).toContain('@teable-ai-config notes:');
    expect(result.preservedWorkflows).toHaveLength(1);
    expect(result.preservedWorkflows[0]?.name).toBe('AiEnrichDeal');
    expect(result.diagnostics.some((d) => d.code === 'INTROSPECT_UNMANAGED_FIELD_KIND')).toBe(true);
    expect(result.diagnostics.some((d) => d.code === 'INTROSPECT_AI_CONFIG_PRESERVED')).toBe(true);

    // Real TypeScript check (0 errors, no TS7022 circular inference!)
    const checker = createCachedDomainTypechecker();
    try {
      const tsDiags = checker.checkSource('__introspect_crm_roundtrip__.ts', result.source);
      expect(tsDiags).toEqual([]);
    } finally {
      checker.dispose();
    }

    // Evaluate & compile generated module + v2-core & DataQuery dry validation
    const mod = evaluateGeneratedDomainModule(result.source);
    if (!isDomainModelDef(mod.model)) {
      throw new Error('Expected compiled model export');
    }
    const ir = compileDomainSync(mod.model);
    expect(validateDomainTablesWithV2Core(ir)).toEqual([]);
    expect(validateDomainDataQueries(ir)).toEqual([]);

    // Round-trip 0-diff reconcile against both core planDomainChanges and planBidirectionalChanges
    const liveSnapshots: Record<string, EnrichedLiveTableSnapshot> = {};
    for (const t of crmFixture.tables) {
      liveSnapshots[t.id] = {
        tableId: t.id,
        tableName: t.name,
        name: t.name,
        fields: t.fields
          .filter(
            (f) =>
              !['createdTime', 'button', 'conditionalRollup'].includes(f.type) &&
              !(f.type === 'link' && f.options?.relationship === 'oneMany')
          )
          .map((f) => ({
            fieldId: f.id,
            name: f.name,
            type: f.isLookup ? 'lookup' : f.type,
            isPrimary: f.isPrimary,
            notNull: f.type === 'checkbox' ? false : Boolean(f.notNull || f.isPrimary),
            unique: Boolean(f.unique),
            choices: Array.isArray(f.options?.choices)
              ? f.options.choices.flatMap((c) => {
                  const name =
                    typeof c === 'object' && c !== null ? Reflect.get(c, 'name') : undefined;
                  return typeof name === 'string' ? [name] : [];
                })
              : undefined,
            formulaExpression:
              f.type === 'formula' ? String(f.options?.expression ?? '') : undefined,
          })),
        views: (crmFixture.viewsByTable?.[t.id] ?? []).map((v) => ({
          viewId: v.id,
          name: v.name,
          type: v.type,
          stackFieldId:
            typeof v.options?.stackFieldId === 'string' ? v.options.stackFieldId : undefined,
        })),
      };
    }

    const corePlan = planDomainChanges(ir, result.bindings, liveSnapshots);
    const coreMutations = corePlan.items.filter(
      (i) => i.level !== 'L0' && i.action !== 'preserve' && i.action !== 'noop'
    );
    expect(coreMutations).toEqual([]);
    expect(corePlan.hasBreaking).toBe(false);
    expect(corePlan.hasConflicts).toBe(false);

    const bidirPlan = planBidirectionalChanges(ir, result.bindings, liveSnapshots);
    expect(bidirPlan.hasConflicts).toBe(false);
    expect(bidirPlan.hasBreaking).toBe(false);
    expect(bidirPlan.domainAheadCount).toBe(0);
    expect(bidirPlan.uiAheadCount).toBe(0);
    expect(bidirPlan.syncState).toBe('synced');
  }, 30_000);

  it('gracefully degrades unreadable cross-base links to ExternalRefStub without failing', () => {
    const res = introspectBaseToDomainSource({
      baseId: 'bseCrm000000000001',
      modelName: 'CrossBaseCRM',
      tables: [
        {
          id: 'tbl0000000000000010',
          name: 'Orders',
          fields: [
            {
              id: 'fld0000000000000101',
              name: 'Order No',
              type: 'singleLineText',
              isPrimary: true,
              notNull: true,
            },
            {
              id: 'fld0000000000000102',
              name: 'Customer',
              type: 'link',
              options: {
                baseId: 'bseSecretMaster001',
                foreignTableId: 'tblSecretCust000001',
                relationship: 'manyOne',
                isOneWay: true,
              },
            },
          ],
        },
      ],
      foreignTables: {
        tblSecretCust000001: {
          baseId: 'bseSecretMaster001',
          tableId: 'tblSecretCust000001',
          name: 'SecretCustomers',
          readable: false,
        },
      },
    });

    expect(res.diagnostics.some((d) => d.code === 'CROSS_BASE_LINK_UNREADABLE')).toBe(true);
    expect(res.externalStubs).toHaveLength(1);
    expect(res.externalStubs[0]?.unreadableForeignBase).toBe(true);
    expect(res.source).toContain('ExternalRefStub(');
    expect(res.source).toContain('unreadableForeignBase: true');
    expect(res.source).toContain('externalRef(');

    const mod = evaluateGeneratedDomainModule(res.source);
    if (!isDomainModelDef(mod.model)) {
      throw new Error('Expected compiled model export');
    }
    const ir = compileDomainSync(mod.model);
    expect(ir.entities.map((e) => e.name)).toContain('Orders');
  });
});

describe('Bidirectional L1-L3 Reconcile & Formatting-Safe Adopt', () => {
  it('detects L3 conflicts and adopts live UI columns/choices/formulas without wiping custom commands, stories, comments, or labels', () => {
    const initialSource = `import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Teable from '@teable/v2-domain';

// Hand-authored CRM header comment (MUST survive adopt!)
export const DealBase = Teable.Entity(
  'Deal',
  {
    title: Schema.NonEmptyString.pipe(Teable.primary, Teable.label('商机标题')),
    stage: Teable.select(['Lead', 'Proposal', 'Won']).pipe(Teable.label('阶段')),
    amount: Schema.Number.pipe(Teable.label('金额')),
  }
);

export const Deal = DealBase.computed((f) => ({
  // Custom formula comment
  weighted: Teable.expr\`\${f.amount}*0.5\`.label('加权金额'),
}));

export const ApproveDeal = Teable.Command.custom('approveDeal', {
  target: Deal,
  decide: (ctx, input) => Effect.succeed({ ok: true, input, actor: ctx.actor.userId }),
});

// Hand-written story invariant
export const stories = [{ name: 'approve-deal-preserves-history' }];
`;

    const mod = evaluateGeneratedDomainModule(initialSource);
    const dealEntity: EntityDef | undefined = isEntityDefLike(mod.Deal) ? mod.Deal : undefined;
    if (!dealEntity) {
      throw new Error('Expected Deal EntityDef export');
    }
    const ir = compileDomainSync(Model('BidirCRM', { entities: [dealEntity] }));

    const prevBindings: DomainBindings = {
      modelName: 'BidirCRM',
      entities: {
        Deal: {
          tableId: 'tbl0000000000000100',
          displayName: 'Deal',
          primaryFieldId: 'fld0000000000001001',
          writeMode: 'open',
          fields: {
            title: 'fld0000000000001001',
            stage: 'fld0000000000001002',
            amount: 'fld0000000000001003',
            weighted: 'fld0000000000001004',
          },
          fieldMeta: {
            title: { type: 'singleLineText', displayName: '商机标题' },
            stage: {
              type: 'singleSelect',
              choices: ['Lead', 'Proposal', 'Won'],
              displayName: '阶段',
            },
            amount: { type: 'number', displayName: '金额' },
            weighted: {
              type: 'formula',
              formulaExpression: '{amount}*0.5',
              displayName: '加权金额',
            },
          },
          views: { Grid: 'viw0000000000001001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const liveSnapshots: Record<string, EnrichedLiveTableSnapshot> = {
      tbl0000000000000100: {
        tableId: 'tbl0000000000000100',
        tableName: 'Deal',
        name: 'Deal',
        fields: [
          {
            fieldId: 'fld0000000000001001',
            name: '商机标题',
            type: 'singleLineText',
            isPrimary: true,
            notNull: true,
            unique: false,
          },
          {
            fieldId: 'fld0000000000001002',
            name: '阶段',
            type: 'singleSelect',
            notNull: true,
            unique: false,
            choices: ['Lead', 'Proposal', 'Negotiation', 'Won'],
          },
          {
            fieldId: 'fld0000000000001003',
            name: '金额',
            type: 'number',
            notNull: true,
            unique: false,
          },
          {
            fieldId: 'fld0000000000001004',
            name: '加权金额',
            type: 'formula',
            formulaExpression: '{fld0000000000001003}*0.75',
          },
          {
            fieldId: 'fld0000000000001005',
            name: 'Deal Notes',
            type: 'longText',
            notNull: false,
          },
        ],
        views: [{ viewId: 'viw0000000000001001', name: 'Grid', type: 'grid' }],
      },
    };

    const plan = planBidirectionalChanges(ir, prevBindings, liveSnapshots);
    expect(plan.syncState).toBe('conflict');
    expect(plan.hasConflicts).toBe(true);
    expect(plan.items.some((i) => i.conflictKind === 'choices')).toBe(true);
    expect(plan.items.some((i) => i.conflictKind === 'formula')).toBe(true);
    expect(plan.items.some((i) => i.action === 'preserve' && i.fieldName === 'Deal Notes')).toBe(
      true
    );

    const adopted = adoptLiveChangesIntoSource(initialSource, plan, liveSnapshots, {
      bindings: prevBindings,
    });
    expect(adopted.ok).toBe(true);
    expect(adopted.appliedEdits.length).toBeGreaterThanOrEqual(3);

    expect(adopted.source).toContain('// Hand-authored CRM header comment (MUST survive adopt!)');
    expect(adopted.source).toContain("Teable.Command.custom('approveDeal'");
    expect(adopted.source).toContain(
      "export const stories = [{ name: 'approve-deal-preserves-history' }];"
    );
    expect(adopted.source).toContain("Teable.label('商机标题')");
    expect(adopted.source).toContain("Teable.label('阶段')");

    expect(adopted.source).toContain(
      'dealNotes: Schema.optional(Schema.String.pipe(Teable.longText'
    );
    expect(adopted.source).toContain('"Negotiation"');
    expect(adopted.source).toContain('${f.amount}*0.75');

    const adoptedMod = evaluateGeneratedDomainModule(adopted.source);
    const adoptedEntity: EntityDef | undefined = isEntityDefLike(adoptedMod.Deal)
      ? adoptedMod.Deal
      : undefined;
    if (!adoptedEntity) {
      throw new Error('Expected adopted Deal EntityDef export');
    }
    const adoptedIr = compileDomainSync(Model('BidirCRM', { entities: [adoptedEntity] }));
    const afterPlan = planBidirectionalChanges(adoptedIr, adopted.updatedBindings, liveSnapshots);
    expect(afterPlan.hasConflicts).toBe(false);
    expect(afterPlan.syncState).toBe('synced');
  });

  it('detects missing live table, missing live field, notNull/unique/type/link conflicts', () => {
    const Account = Entity('Account', { name: Schema.NonEmptyString.pipe(primary) });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      code: Schema.NonEmptyString.pipe(Teable.unique),
      account: Schema.optional(Teable.ref(() => Account)),
    });
    const ir = compileDomainSync(Model('DriftTest', { entities: [Account, Deal] }));

    const prevBindings: DomainBindings = {
      modelName: 'DriftTest',
      entities: {
        Account: {
          tableId: 'tbl0000000000000998',
          primaryFieldId: 'fld0000000000009981',
          writeMode: 'open',
          fields: { name: 'fld0000000000009981' },
          fieldMeta: { name: { type: 'singleLineText' } },
          views: { Grid: 'viw0000000000009981' },
        },
        Deal: {
          tableId: 'tbl0000000000000999',
          primaryFieldId: 'fld0000000000009991',
          writeMode: 'open',
          fields: {
            title: 'fld0000000000009991',
            code: 'fld0000000000009992',
            account: 'fld0000000000009993',
          },
          fieldMeta: {
            title: { type: 'singleLineText' },
            code: { type: 'singleLineText' },
            account: { type: 'link' },
          },
          views: { Grid: 'viw0000000000009991' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const plan = planBidirectionalChanges(ir, prevBindings, {
      tbl0000000000000999: {
        tableId: 'tbl0000000000000999',
        tableName: 'Deal',
        name: 'Deal',
        fields: [
          {
            fieldId: 'fld0000000000009991',
            name: 'title',
            type: 'singleLineText',
            notNull: false,
            unique: false,
          },
          {
            fieldId: 'fld0000000000009993',
            name: 'account',
            type: 'link',
            link: { foreignTableId: 'tbl0000000000000777', isOneWay: false },
          },
        ],
      },
    });

    expect(plan.syncState).toBe('conflict');
    const kinds = new Set(plan.items.map((i) => i.conflictKind).filter(Boolean));
    expect(kinds.has('missingLiveTable')).toBe(true);
    expect(kinds.has('notNull')).toBe(true);
    expect(kinds.has('missingLiveField')).toBe(true);
    expect(kinds.has('link')).toBe(true);
  });
});

describe('Zero-Discovery AI Tooling & Dynamic MCP Server ToolSet', () => {
  it('emits domain.tools.json + DOMAIN_TOOLS.md with Chinese labels, enums, rejects, and ZERO physical IDs in LLM-facing schemas', async () => {
    const DealStage = select(['线索', '方案报价', '赢单', '丢单']);

    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary, label('商机名称')),
        stage: DealStage.pipe(label('商机阶段')),
        amount: Schema.Number.pipe(label('商机金额')),
        margin: Schema.optional(Schema.Number.pipe(label('毛利率'))),
      },
      { displayName: '商机' }
    );

    const SalesRole = Authority.role('SalesRep', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'editor',
            deny: ['record|delete'],
            fields: { margin: 'read-only' },
          });
        }),
    });
    const ViewerRole = Authority.role('Viewer', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'viewer',
            fields: { margin: 'hidden' },
          });
        }),
    });

    const RequireSales = Middleware.role('RequireSales', [SalesRole]);

    const DealsByStage = Query.records('dealsByStage', {
      from: Deal,
      input: Schema.Struct({
        stage: DealStage,
        minAmount: Schema.optional(Schema.Number),
      }),
      where: (f, _e, p) => [f.stage.eq(p.stage), f.amount.gte(p.minAmount)],
    });

    const PipelineSummary = Query.aggregate('pipelineSummary', {
      from: Deal,
      groupBy: (f) => [f.stage],
      metrics: (f) => ({ totalAmount: f.amount.sum(), dealCount: count() }),
    });

    class InvalidStageTransition extends Schema.TaggedError<InvalidStageTransition>()(
      'InvalidStageTransition',
      { current: DealStage }
    ) {}

    const DealIdSchema = Schema.String.pipe(Schema.brand('DealId'));
    const MarkWon = Command.update('markDealWon', {
      target: Deal,
      input: Schema.Struct({
        id: DealIdSchema,
        stage: DealStage,
        margin: Schema.optional(Schema.Number),
      }),
      middleware: [RequireSales],
      guard: (f) => f.stage.eq('方案报价'),
      rejects: [InvalidStageTransition],
      patch: { stage: '赢单' },
    });

    const DeleteDeal = Command.delete('deleteDeal', {
      target: Deal,
      middleware: [RequireSales],
    });

    const model = Model('CrmZeroDisc', {
      entities: [Deal],
      queries: [DealsByStage, PipelineSummary],
      commands: [MarkWon, DeleteDeal],
      authority: Authority.matrix({
        enabled: true,
        defaultRole: ViewerRole,
        roles: [SalesRole, ViewerRole],
      }),
      api: Api('CrmApi', {
        queries: [DealsByStage, PipelineSummary],
        commands: [MarkWon, DeleteDeal],
      }),
    });

    const ir = compileDomainSync(model);
    const bindings: DomainBindings = {
      modelName: 'CrmZeroDisc',
      entities: {
        Deal: {
          tableId: 'tbl0000000000000099',
          displayName: '商机',
          primaryFieldId: 'fld0000000000000991',
          writeMode: 'open',
          fields: {
            title: 'fld0000000000000991',
            stage: 'fld0000000000000992',
            amount: 'fld0000000000000993',
            margin: 'fld0000000000000994',
          },
          fieldMeta: {
            title: { type: 'singleLineText', displayName: '商机名称' },
            stage: {
              type: 'singleSelect',
              choices: ['线索', '方案报价', '赢单', '丢单'],
              displayName: '商机阶段',
            },
            amount: { type: 'number', displayName: '商机金额' },
            margin: { type: 'number', displayName: '毛利率' },
          },
          views: { Grid: 'viw0000000000000991' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const emitted = emitDomainToolsManifest(ir, bindings, {
      baseId: 'bse0000000000000099',
      version: 2,
    });

    // 1. ZERO physical IDs in LLM-facing prompt card, dtsCard, descriptions, or inputSchemas
    const physicalIdRegex = /\b(?:tbl|fld|viw|bse|spc)[A-Za-z0-9]{6,}\b/;
    expect(physicalIdRegex.test(emitted.toolsMarkdown)).toBe(false);
    expect(physicalIdRegex.test(emitted.dtsCard)).toBe(false);
    for (const tool of emitted.manifest.tools) {
      expect(physicalIdRegex.test(tool.name)).toBe(false);
      expect(physicalIdRegex.test(tool.title)).toBe(false);
      expect(physicalIdRegex.test(tool.description)).toBe(false);
      expect(physicalIdRegex.test(JSON.stringify(tool.inputSchema))).toBe(false);
    }

    // 2. Semantic enrichment checks: Chinese labels, exact enum choices, rejects tags, pre-bound DataQueryDefinitionInput
    expect(emitted.toolsMarkdown).toContain('商机');
    expect(emitted.toolsMarkdown).toContain('商机阶段');
    expect(emitted.toolsMarkdown).toContain('线索 | 方案报价 | 赢单 | 丢单');
    expect(emitted.toolsMarkdown).toContain('InvalidStageTransition');

    const queryTool = emitted.manifest.tools.find((t) => t.name === 'CrmApi_dealsByStage_query')!;
    expect(queryTool.inputSchema.properties.stage?.enum).toEqual([
      '线索',
      '方案报价',
      '赢单',
      '丢单',
    ]);
    expect(queryTool.execution.kind).toBe('dataQuery');
    if (queryTool.execution.kind === 'dataQuery') {
      expect(queryTool.execution.tableId).toBe('tbl0000000000000099');
      expect(queryTool.execution.definition.tableId).toBe('tbl0000000000000099');
    }

    // 3. Dynamic MCP ToolSet role & AuthorityMatrix filtering + JSON Schema validation + pre-bound dispatch
    const { buildDynamicDomainMcpTools, validateDomainToolInput } =
      await loadBackendDomainMcpTools();
    const parsedManifest: unknown = JSON.parse(emitted.toolsJson);
    const executeQuerySpy = vi.fn(async () => ({ rows: [{ title: 'Acme', stage: '赢单' }] }));
    const executeCommandSpy = vi.fn(async () => ({ ok: true }));

    // 3a. Viewer role: read queries only, margin hidden
    const viewerTools = buildDynamicDomainMcpTools(parsedManifest, {
      permissionLevel: 'readonly',
      roles: ['Viewer'],
      isAuthenticated: true,
      executor: { executeQuery: executeQuerySpy, executeCommand: executeCommandSpy },
    });
    expect(viewerTools.map((t) => t.name)).toEqual([
      'CrmApi_dealsByStage_query',
      'CrmApi_pipelineSummary_query',
    ]);
    expect(viewerTools[0]?.hiddenFields).toEqual(['margin']);
    expect(viewerTools[0]?.annotations.readOnlyHint).toBe(true);

    // 3b. SalesRep role: read + update allowed, delete denied, read-only 'margin' stripped from inputSchema
    const salesTools = buildDynamicDomainMcpTools(parsedManifest, {
      permissionLevel: 'record',
      roles: ['SalesRep'],
      isAuthenticated: true,
      executor: { executeQuery: executeQuerySpy, executeCommand: executeCommandSpy },
    });
    expect(salesTools.map((t) => t.name)).toEqual([
      'CrmApi_dealsByStage_query',
      'CrmApi_pipelineSummary_query',
      'CrmApi_markDealWon_send',
    ]);
    const markWonTool = salesTools.find((t) => t.name === 'CrmApi_markDealWon_send')!;
    expect(markWonTool.rejects).toEqual(['InvalidStageTransition']);
    expect(markWonTool.jsonSchema.properties.margin).toBeUndefined();
    expect(markWonTool.annotations.destructiveHint).toBe(true);

    // 3c. Admin sees all tools including deleteDeal
    const adminTools = buildDynamicDomainMcpTools(parsedManifest, {
      permissionLevel: 'record',
      isAdmin: true,
      isAuthenticated: true,
    });
    expect(adminTools.map((t) => t.name)).toContain('CrmApi_deleteDeal_send');

    // 3d. Strict JSON Schema validation rejects invalid enum & extra keys; valid call dispatches pre-bound target
    const badValidation = validateDomainToolInput(viewerTools[0]!.jsonSchema, {
      stage: '不存在的阶段',
      tableId: 'tblShouldNotBeAllowed',
    });
    expect(badValidation.ok).toBe(false);
    expect(badValidation.errors.length).toBeGreaterThanOrEqual(2);

    await expect(viewerTools[0]!.execute({ stage: '不存在的阶段' })).rejects.toThrow(
      /Invalid arguments/
    );

    const queryRes = await viewerTools[0]!.execute({ stage: '赢单' });
    expect(queryRes).toEqual({ rows: [{ title: 'Acme', stage: '赢单' }] });
    expect(executeQuerySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'dataQuery',
        tableId: 'tbl0000000000000099',
        queryName: 'dealsByStage',
      }),
      { stage: '赢单' }
    );

    await markWonTool.execute({ id: 'rec001', stage: '赢单' });
    expect(executeCommandSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'command',
        commandKind: 'update',
        tableId: 'tbl0000000000000099',
      }),
      { id: 'rec001', stage: '赢单' }
    );
  }, 30_000);
});
