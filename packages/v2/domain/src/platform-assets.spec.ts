import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as Schema from 'effect/Schema';
import { describe, expect, it, vi } from 'vitest';
import {
  OFFICIAL_DASHBOARD_CHART_PLUGIN_ID,
  buildResourceCredentialSlotSpecs,
  compileDashboardAsset,
  compileFolderTreePlan,
  compileQueryLibraryAsset,
  compileSecretsAndIntegrationsPlan,
  emitPlatformAssetsPlan,
  emitQueryLibraryRuntimeSnippet,
  type PlatformAssetBindings,
} from './adapters/platform-assets';

type SyncableQueryLibraryAsset = ReturnType<typeof compileQueryLibraryAsset>;
type SyncableFolderPlan = ReturnType<typeof compileFolderTreePlan>;
type SyncableDashboardAsset = ReturnType<typeof compileDashboardAsset>;
type SyncablePreflightPlan = ReturnType<typeof compileSecretsAndIntegrationsPlan>;

type PlatformSyncAxiosLike = {
  readonly get: (url: string, config?: unknown) => Promise<{ readonly data: unknown }>;
  readonly post: (
    url: string,
    body?: unknown,
    config?: unknown
  ) => Promise<{ readonly data: unknown }>;
  readonly put: (
    url: string,
    body?: unknown,
    config?: unknown
  ) => Promise<{ readonly data: unknown }>;
  readonly patch: (
    url: string,
    body?: unknown,
    config?: unknown
  ) => Promise<{ readonly data: unknown }>;
  readonly delete: (url: string, config?: unknown) => Promise<{ readonly data: unknown }>;
};

type PlatformSyncModule = {
  readonly PlatformPreflightError: new (...args: never[]) => Error;
  readonly syncRemoteQueryLibrary: (params: {
    readonly axios: PlatformSyncAxiosLike;
    readonly baseId: string;
    readonly assets: ReadonlyArray<SyncableQueryLibraryAsset>;
    readonly bindings: PlatformAssetBindings;
    readonly prevBindings?: PlatformAssetBindings;
    readonly skipQueryLibrary?: boolean;
    readonly onPartialBindings?: (bindings: PlatformAssetBindings) => Promise<void>;
  }) => Promise<{
    readonly created: ReadonlyArray<string>;
    readonly updated: ReadonlyArray<string>;
    readonly unchanged: ReadonlyArray<string>;
    readonly queries: Readonly<Record<string, Record<string, unknown>>>;
    readonly bindings: PlatformAssetBindings;
  }>;
  readonly syncRemoteFolders: (params: {
    readonly axios: PlatformSyncAxiosLike;
    readonly baseId: string;
    readonly plan: SyncableFolderPlan;
    readonly bindings: PlatformAssetBindings;
    readonly prevBindings?: PlatformAssetBindings;
    readonly skipFolders?: boolean;
    readonly onPartialBindings?: (bindings: PlatformAssetBindings) => Promise<void>;
  }) => Promise<{
    readonly synced: boolean;
    readonly skippedReason?: string;
    readonly created: ReadonlyArray<string>;
    readonly moved: ReadonlyArray<string>;
    readonly bindings: PlatformAssetBindings;
  }>;
  readonly syncRemoteDashboards: (params: {
    readonly axios: PlatformSyncAxiosLike;
    readonly baseId: string;
    readonly dashboards: ReadonlyArray<SyncableDashboardAsset>;
    readonly bindings: PlatformAssetBindings;
    readonly prevBindings?: PlatformAssetBindings;
    readonly skipDashboards?: boolean;
    readonly onPartialBindings?: (bindings: PlatformAssetBindings) => Promise<void>;
  }) => Promise<{
    readonly created: ReadonlyArray<string>;
    readonly updated: ReadonlyArray<string>;
    readonly unchanged: ReadonlyArray<string>;
    readonly dashboards: Readonly<
      Record<string, { readonly id: string; readonly widgets: Readonly<Record<string, string>> }>
    >;
    readonly bindings: PlatformAssetBindings;
  }>;
  readonly checkRemoteSecretsAndIntegrations: (params: {
    readonly axios: PlatformSyncAxiosLike;
    readonly baseId?: string;
    readonly plan: SyncablePreflightPlan;
    readonly resourceRefs?: Readonly<Record<string, unknown>>;
    readonly skipPreflight?: boolean;
    readonly failOnMissingRequired?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly missingRequired: ReadonlyArray<string>;
    readonly secrets: ReadonlyArray<Record<string, unknown>>;
    readonly integrations: ReadonlyArray<Record<string, unknown>>;
    readonly warnings: ReadonlyArray<string>;
    readonly slotsProvisioned: ReadonlyArray<Record<string, unknown>>;
    readonly credentialRequests: ReadonlyArray<Record<string, unknown>>;
  }>;
};

function isPlatformSyncModule(value: unknown): value is PlatformSyncModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'PlatformPreflightError') === 'function' &&
    typeof Reflect.get(value, 'syncRemoteQueryLibrary') === 'function' &&
    typeof Reflect.get(value, 'syncRemoteFolders') === 'function' &&
    typeof Reflect.get(value, 'syncRemoteDashboards') === 'function' &&
    typeof Reflect.get(value, 'checkRemoteSecretsAndIntegrations') === 'function'
  );
}

async function loadPlatformSyncModule(): Promise<PlatformSyncModule> {
  const absPath = resolve(
    import.meta.dirname,
    '../../../../../packages/ai-tools-cli/src/commands/domain-platform-sync.ts'
  );
  const loaded: unknown = await import(pathToFileURL(absPath).href);
  if (!isPlatformSyncModule(loaded)) {
    throw new Error(`Invalid domain-platform-sync exports at ${absPath}`);
  }
  return loaded;
}

function readBodyRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return Object.fromEntries(Object.entries(body));
}
import { Entity, Event, Routine, Workflow } from './core/dsl';
import {
  Dashboard,
  Folder,
  Integration,
  QueryLibrary,
  Secret,
  compilePlatformAssetsIR,
} from './core/platform-assets-dsl';

// ---------------------------------------------------------------------------
// Shared Fixtures
// ---------------------------------------------------------------------------

const Account = Entity('Account', {
  name: Schema.NonEmptyString,
  region: Schema.String,
});

const Deal = Entity('Deal', {
  title: Schema.NonEmptyString,
  stage: Schema.String,
  amount: Schema.Number,
  account: Schema.String,
});

const DealCreated = Event.recordCreated('DealCreated', Deal);
const NotifySales = Workflow.on('NotifySales', DealCreated, [
  Workflow.sendEmail({ to: 'sales@example.com', subject: 'New Deal' }),
]);
const WeeklyDigest = Routine.schedule('WeeklyDigest', {
  cron: '0 9 * * 1',
  goal: 'Summarize pipeline deals',
});

function createBaseBindings(overrides?: Partial<PlatformAssetBindings>): PlatformAssetBindings {
  return {
    modelName: 'SalesCRM',
    entities: {
      Account: {
        tableId: 'tblAccount000001',
        primaryFieldId: 'fldAccName000001',
        writeMode: 'open',
        fields: {
          name: 'fldAccName000001',
          region: 'fldAccRegion0001',
        },
        fieldMeta: {
          name: { type: 'singleLineText' },
          region: { type: 'singleLineText' },
        },
        views: { Grid: 'viwAccGrid000001' },
      },
      Deal: {
        tableId: 'tblDeal000000001',
        primaryFieldId: 'fldDealTitle0001',
        writeMode: 'open',
        fields: {
          title: 'fldDealTitle0001',
          stage: 'fldDealStage0001',
          amount: 'fldDealAmount001',
          account: 'fldDealAcc000001',
        },
        fieldMeta: {
          title: { type: 'singleLineText' },
          stage: { type: 'singleSelect', choices: ['Lead', 'Proposal', 'Won'] },
          amount: { type: 'number' },
          account: { type: 'link' },
        },
        views: { Grid: 'viwDealGrid00001' },
      },
    },
    queries: {},
    workflows: {
      NotifySales: 'wflNotify0000001',
    },
    routines: {
      WeeklyDigest: 'rtnWeekly0000001',
    },
    ...overrides,
  };
}

type RecordedCall = {
  readonly method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  readonly url: string;
  readonly body?: unknown;
  readonly config?: unknown;
};

function createMockAxios(handler: (call: RecordedCall) => Promise<unknown> | unknown): {
  readonly axios: PlatformSyncAxiosLike;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const invoke = async (call: RecordedCall) => {
    calls.push(call);
    const data = await handler(call);
    return { data };
  };
  const axios: PlatformSyncAxiosLike = {
    get: vi.fn((url: string, config?: unknown) => invoke({ method: 'get', url, config })),
    post: vi.fn((url: string, body?: unknown, config?: unknown) =>
      invoke({ method: 'post', url, body, config })
    ),
    put: vi.fn((url: string, body?: unknown, config?: unknown) =>
      invoke({ method: 'put', url, body, config })
    ),
    patch: vi.fn((url: string, body?: unknown, config?: unknown) =>
      invoke({ method: 'patch', url, body, config })
    ),
    delete: vi.fn((url: string, config?: unknown) => invoke({ method: 'delete', url, config })),
  };

  return { axios, calls };
}

function makeHttpError(
  status: number,
  message = `HTTP ${status}`
): Error & {
  response: { status: number };
} {
  return Object.assign(new Error(message), { response: { status } });
}

// ---------------------------------------------------------------------------
// 1. Query Library DSL -> IR -> Physical Binding & Runtime Codegen
// ---------------------------------------------------------------------------

describe('QueryLibrary DSL, compiler, and runtime codegen', () => {
  it('compiles structured DataQueryDefinitionInput with logical entity/field refs and intact parameters', () => {
    const bindings = createBaseBindings();

    const pipelineByStage = QueryLibrary.define('PipelineByStage', {
      params: Schema.Struct({
        minAmount: Schema.Number,
        region: Schema.optional(Schema.String),
      }),
      summary: 'Active pipeline grouped by stage',
      examples: ['Pipeline deals above 10k in APAC'],
      parameterNotes: {
        minAmount: 'Minimum deal amount threshold',
        region: 'Optional account region filter',
      },
      changeNote: 'Initial release',
      share: true,
      definition: ({ table, field, params }) => ({
        version: 2,
        kind: 'aggregate',
        tableId: table(Deal),
        relations: {
          account: {
            linkFieldId: field(Deal.f.account),
            tableId: table(Account),
            filter: {
              fieldId: field(Account, 'region'),
              operator: 'is',
              value: params.region,
              optional: true,
            },
          },
        },
        filter: {
          conjunction: 'and',
          items: [
            {
              fieldId: field(Deal, 'amount'),
              operator: 'isGreaterEqual',
              value: params.minAmount,
            },
          ],
        },
        groupBy: [{ fieldId: '@field:Deal.stage', alias: 'stage' }],
        aggregates: [{ fieldId: Deal.f.amount, statisticFunc: 'sum', alias: 'totalAmount' }],
      }),
    });

    const compiled = compileQueryLibraryAsset(pipelineByStage, bindings);

    expect(compiled.name).toBe('PipelineByStage');
    expect(compiled.share).toBe(true);
    expect(compiled.params).toEqual([
      { name: 'minAmount', type: 'number', optional: false },
      { name: 'region', type: 'string', optional: true },
    ]);

    // Physical IDs resolved, parameter placeholders kept intact.
    expect(compiled.definition).toEqual({
      version: 2,
      kind: 'aggregate',
      tableId: 'tblDeal000000001',
      parameters: {
        minAmount: { type: 'number' },
        region: { type: 'string' },
      },
      relations: {
        account: {
          linkFieldId: 'fldDealAcc000001',
          tableId: 'tblAccount000001',
          filter: {
            fieldId: 'fldAccRegion0001',
            operator: 'is',
            value: { type: 'parameter', name: 'region' },
            optional: true,
          },
        },
      },
      filter: {
        conjunction: 'and',
        items: [
          {
            fieldId: 'fldDealAmount001',
            operator: 'isGreaterEqual',
            value: { type: 'parameter', name: 'minAmount' },
          },
        ],
      },
      groupBy: [{ fieldId: 'fldDealStage0001', alias: 'stage' }],
      aggregates: [{ fieldId: 'fldDealAmount001', statisticFunc: 'sum', alias: 'totalAmount' }],
    });

    // Matches createQueryLibraryRoSchema & appendQueryLibraryRevisionRoSchema shapes.
    expect(compiled.createPayload).toMatchObject({
      name: 'PipelineByStage',
      summary: 'Active pipeline grouped by stage',
      examples: ['Pipeline deals above 10k in APAC'],
      parameterNotes: {
        minAmount: 'Minimum deal amount threshold',
        region: 'Optional account region filter',
      },
      changeNote: 'Initial release',
      mutationId: 'domain-ql-pipelinebystage',
    });
    expect('expectedStateVersion' in compiled.createPayload).toBe(false);

    const appendPayload = compiled.buildAppendPayload(3, 'custom-mut-4');
    expect(appendPayload.expectedStateVersion).toBe(3);
    expect(appendPayload.mutationId).toBe('custom-mut-4');
  });

  it('compiles DataQueryComposition resolving logical source query bindings', () => {
    const baseQuery = QueryLibrary.define('OpenDeals', {
      definition: {
        version: 1,
        kind: 'records',
        tableId: Deal,
        select: [
          { fieldId: Deal.f.title, alias: 'title' },
          { fieldId: Deal.f.amount, alias: 'amount' },
        ],
      },
    });

    const summaryComposition = QueryLibrary.define('OpenDealsSummary', {
      params: { minAmount: Schema.Number },
      definition: ({ source, params }) => ({
        kind: 'composition',
        source: source(baseQuery),
        filter: [{ alias: 'amount', operator: 'gte', value: params.minAmount }],
        metrics: [{ alias: 'total', statistic: 'sum', input: 'amount' }],
      }),
    });

    const bindings = createBaseBindings({
      queryLibrary: {
        OpenDeals: {
          id: 'qlb0123456789abcdef',
          revision: 2,
          stateVersion: 4,
          sharedRevision: 2,
          hash: 'abc',
          syncedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });

    const compiled = compileQueryLibraryAsset(summaryComposition, bindings);
    expect(compiled.dependsOnQueryLibraries).toEqual(['OpenDeals']);
    expect(compiled.definition.source).toEqual({
      id: 'qlb0123456789abcdef',
      revision: 2,
    });
    expect(compiled.definition.filter).toEqual([
      { alias: 'amount', operator: 'gte', value: { type: 'parameter', name: 'minAmount' } },
    ]);
  });

  it('throws clear error when logical entity or field binding is missing', () => {
    const badQuery = QueryLibrary.define('BrokenQuery', {
      definition: {
        version: 1,
        kind: 'records',
        tableId: '@entity:NonExistent',
      },
    });
    expect(() => compileQueryLibraryAsset(badQuery, createBaseBindings())).toThrow(
      /Unknown bound entity 'NonExistent'/
    );
  });

  it('emits strongly typed runtime codegen hitting /api/base/.../query-library/.../run', () => {
    const q = QueryLibrary.define('PipelineByStage', {
      params: Schema.Struct({
        minAmount: Schema.Number,
        region: Schema.optional(Schema.String),
      }),
      summary: 'Pipeline totals',
      share: true,
      definition: { version: 1, kind: 'records', tableId: Deal },
    });

    const snippet = emitQueryLibraryRuntimeSnippet([q], {
      proxyPath: '/api/domain/query-library',
    });

    expect(snippet).toContain('export const PipelineByStageParamsSchema = Schema.Struct({');
    expect(snippet).toContain('minAmount: Schema.Finite,');
    expect(snippet).toContain('region: Schema.optional(Schema.String),');
    expect(snippet).toContain(
      'export type PipelineByStageParams = Schema.Schema.Type<typeof PipelineByStageParamsSchema>;'
    );
    expect(snippet).toContain('export function createQueryLibraryClient');
    expect(snippet).toContain('pipelineByStage<TRow = Record<string, unknown>>(');
    expect(snippet).toContain(
      '/api/base/${encodeURIComponent(config.baseId)}/query-library/${encodeURIComponent(binding.id)}/revisions/${binding.revision}/run'
    );
    expect(snippet).toContain('"/api/domain/query-library"');
  });
});

// ---------------------------------------------------------------------------
// 2. Base Folders DSL -> Hierarchical Tree & Move Ordering
// ---------------------------------------------------------------------------

describe('Folder DSL and hierarchical move compiler', () => {
  it('compiles nested folders in parent-before-child order with deterministic resource moves', () => {
    const execDashboard = Dashboard.define('ExecutiveOverview', { widgets: [] });
    const reportsFolder = Folder.define('Reports', [execDashboard, WeeklyDigest], {
      icon: 'chart',
    });
    const salesFolder = Folder.define('Sales', [Account, Deal, NotifySales, reportsFolder], {
      icon: 'briefcase',
    });

    const bindings = createBaseBindings({
      dashboards: {
        ExecutiveOverview: {
          id: 'dsbExec000000001',
          widgets: {},
          hash: 'h1',
          syncedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });

    const plan = compileFolderTreePlan([salesFolder], bindings);

    expect(plan.warnings).toEqual([]);
    expect(
      plan.folders.map((f) => ({ path: f.path, parentPath: f.parentPath, depth: f.depth }))
    ).toEqual([
      { path: 'Sales', parentPath: null, depth: 0 },
      { path: 'Sales/Reports', parentPath: 'Sales', depth: 1 },
    ]);
    expect(plan.folders[0]!.createPayload).toEqual({
      resourceType: 'folder',
      name: 'Sales',
    });

    expect(
      plan.moves.map((m) => ({
        target: m.targetFolderPath,
        kind: m.itemKind,
        name: m.itemName,
        resourceId: m.resourceId,
        orderIndex: m.orderIndex,
      }))
    ).toEqual([
      {
        target: 'Sales',
        kind: 'entity',
        name: 'Account',
        resourceId: 'tblAccount000001',
        orderIndex: 0,
      },
      {
        target: 'Sales',
        kind: 'entity',
        name: 'Deal',
        resourceId: 'tblDeal000000001',
        orderIndex: 1,
      },
      {
        target: 'Sales',
        kind: 'workflow',
        name: 'NotifySales',
        resourceId: 'wflNotify0000001',
        orderIndex: 2,
      },
      { target: 'Sales', kind: 'folder', name: 'Reports', resourceId: undefined, orderIndex: 3 },
      {
        target: 'Sales/Reports',
        kind: 'dashboard',
        name: 'ExecutiveOverview',
        resourceId: 'dsbExec000000001',
        orderIndex: 0,
      },
      {
        target: 'Sales/Reports',
        kind: 'routine',
        name: 'WeeklyDigest',
        resourceId: 'rtnWeekly0000001',
        orderIndex: 1,
      },
    ]);
  });

  it('rejects duplicate folder paths cleanly', () => {
    const dupA = Folder.define('Ops', [Account]);
    const dupB = Folder.define('Ops', [Deal]);
    expect(() => compileFolderTreePlan([dupA, dupB], createBaseBindings())).toThrow(
      /Duplicate folder path 'Ops'/
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Native Dashboards DSL -> Widget Storage & Layout Compilation
// ---------------------------------------------------------------------------

describe('Dashboard DSL and widget/layout compiler', () => {
  it('compiles chart, metric, and table widgets with physical IDs and grid layout', () => {
    const salesDash = Dashboard.define('SalesDashboard', {
      widgets: [
        Dashboard.chart('DealsByStage', {
          entity: Deal,
          chartType: 'bar',
          xAxis: Deal.f.stage,
          yAxis: Deal.f.amount,
          groupBy: [Deal.f.stage],
          filter: (f) => f.amount.gte(1000),
          layout: { x: 0, y: 0, w: 8, h: 6 },
        }),
        Dashboard.metric('TotalPipeline', {
          entity: Deal,
          metric: { field: Deal.f.amount, func: 'sum', alias: 'pipeline_sum', label: 'Pipeline' },
          layout: { x: 8, y: 0, w: 4, h: 6 },
        }),
        Dashboard.table('TopDeals', {
          entity: Deal,
          columns: [Deal.f.title, Deal.f.stage, Deal.f.amount],
          sort: [{ field: Deal.f.amount, order: 'desc' }],
          limit: 20,
        }),
      ],
    });

    const compiled = compileDashboardAsset(salesDash, createBaseBindings());
    expect(compiled.createPayload).toEqual({ name: 'SalesDashboard' });
    expect(compiled.widgets).toHaveLength(3);

    const chart = compiled.widgets[0]!;
    expect(chart.installPayload).toEqual({
      name: 'DealsByStage',
      pluginId: OFFICIAL_DASHBOARD_CHART_PLUGIN_ID,
    });
    expect(chart.storage).toEqual({
      config: {
        type: 'bar',
        xAxis: [{ column: 'stage', display: { type: 'bar', position: 'auto' } }],
        yAxis: [{ column: 'amount', display: { type: 'bar', position: 'auto' } }],
      },
      query: {
        from: 'tblDeal000000001',
        select: [
          { column: 'fldDealStage0001', alias: 'stage', type: 'field' },
          { column: 'fldDealAmount001', alias: 'amount', type: 'field' },
        ],
        groupBy: [{ column: 'fldDealStage0001', type: 'field' }],
        where: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldDealAmount001', operator: 'isGreaterEqual', value: 1000 }],
        },
      },
    });

    const metric = compiled.widgets[1]!;
    expect(metric.storage.query).toEqual({
      from: 'tblDeal000000001',
      select: [
        {
          column: 'fldDealAmount001',
          alias: 'pipeline_sum',
          type: 'aggregation',
          statisticFunc: 'sum',
        },
      ],
    });

    // Auto-flow layout places table widget on a full 12-col row.
    const tableWidget = compiled.widgets[2]!;
    expect(tableWidget.layout).toEqual({ x: 0, y: 0, w: 12, h: 6 });

    const layoutPayload = compiled.buildLayoutPayload({
      DealsByStage: 'pliChart1',
      TotalPipeline: 'pliMetric1',
      TopDeals: 'pliTable1',
    });
    expect(layoutPayload).toEqual([
      { pluginInstallId: 'pliChart1', x: 0, y: 0, w: 8, h: 6 },
      { pluginInstallId: 'pliMetric1', x: 8, y: 0, w: 4, h: 6 },
      { pluginInstallId: 'pliTable1', x: 0, y: 0, w: 12, h: 6 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 4. Declarative Secrets & Integrations (Zero Plaintext)
// ---------------------------------------------------------------------------

describe('Secret.ref and Integration.use DSL & preflight compiler', () => {
  it('enforces zero plaintext secrets and valid alias format', () => {
    expect(() => Secret.ref('bad-lowercase')).toThrow(/Invalid Secret\.ref alias/);
    const invalidSecretOpts: Record<string, unknown> = {
      description: 'Stripe key',
      value: 'sk_live_never_allow',
    };
    expect(() =>
      Reflect.apply(Secret.ref, undefined, ['STRIPE_API_KEY', invalidSecretOpts])
    ).toThrow(/forbids plaintext secret field 'value'/);
  });

  it('compiles required/optional secrets and integrations with deduplication', () => {
    const stripeKey = Secret.ref('STRIPE_API_KEY', {
      description: 'Stripe billing key',
      required: true,
      scope: 'app',
    });
    const sentryDsn = Secret.ref('SENTRY_DSN', {
      description: 'Optional error reporting',
      required: false,
    });
    const slack = Integration.use('slack', {
      actions: ['SLACK_SEND_MESSAGE'],
      events: ['SLACK_MESSAGE_RECEIVED'],
      required: true,
    });
    const hubspot = Integration.use('hubspot', {
      actions: ['HUBSPOT_CREATE_CONTACT'],
      required: false,
    });

    const bundle = compilePlatformAssetsIR({
      secrets: [stripeKey, sentryDsn],
      integrations: [slack, hubspot],
    });
    const plan = compileSecretsAndIntegrationsPlan(bundle);

    expect(plan.containsPlaintextSecrets).toBe(false);
    expect(plan.requiredSecrets).toEqual(['STRIPE_API_KEY']);
    expect(plan.optionalSecrets).toEqual(['SENTRY_DSN']);
    expect(plan.requiredIntegrations).toEqual(['slack']);
    expect(plan.optionalIntegrations).toEqual(['hubspot']);
    expect(plan.endpoints.resourceSlots).toBe(
      '/credential/resource/{resourceType}/{resourceId}/slots'
    );
    expect(plan.integrations[0]).toMatchObject({
      toolkit: 'slack',
      normalizedToolkit: 'slack',
      alias: 'SLACK',
      actions: ['SLACK_SEND_MESSAGE'],
      events: ['SLACK_MESSAGE_RECEIVED'],
      required: true,
    });

    expect(buildResourceCredentialSlotSpecs(plan)).toEqual([
      { alias: 'STRIPE_API_KEY', credentialType: 'secret', scope: 'app' },
      { alias: 'SLACK', credentialType: 'connection', scope: 'app', provider: 'slack' },
      { alias: 'HUBSPOT', credentialType: 'connection', scope: 'app', provider: 'hubspot' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 5. CLI Sync Module Mocked HTTP Idempotency & Preflight
// ---------------------------------------------------------------------------

describe('CLI platform sync module (mocked HTTP)', () => {
  it('syncRemoteQueryLibrary is idempotent across create, no-op, share toggle, and revision append', async () => {
    const { syncRemoteQueryLibrary } = await loadPlatformSyncModule();
    const baseId = 'bseSales00000001';
    const bindings = createBaseBindings();

    const makeQuery = (minFilter: number, share: boolean) =>
      compileQueryLibraryAsset(
        QueryLibrary.define('HighValueDeals', {
          share,
          summary: `Deals >= ${minFilter}`,
          definition: {
            version: 1,
            kind: 'records',
            tableId: Deal,
            filter: {
              conjunction: 'and',
              items: [{ fieldId: Deal.f.amount, operator: 'isGreaterEqual', value: minFilter }],
            },
          },
        }),
        bindings
      );

    let remoteState: {
      id: string;
      revision: number;
      stateVersion: number;
      sharedRevision: number | null;
      archived: boolean;
    } = {
      id: 'qlb0000000000000001',
      revision: 0,
      stateVersion: 0,
      sharedRevision: null,
      archived: false,
    };

    const { axios, calls } = createMockAxios((call) => {
      if (call.method === 'post' && call.url === `/base/${baseId}/query-library`) {
        remoteState = {
          ...remoteState,
          revision: 1,
          stateVersion: 1,
          sharedRevision: null,
        };
        return {
          id: remoteState.id,
          revision: remoteState.revision,
          stateVersion: remoteState.stateVersion,
          visibility: 'private',
        };
      }
      if (call.method === 'get' && call.url === `/base/${baseId}/query-library/${remoteState.id}`) {
        return { ...remoteState };
      }
      if (
        call.method === 'post' &&
        call.url === `/base/${baseId}/query-library/${remoteState.id}/revisions`
      ) {
        const body = readBodyRecord(call.body);
        expect(body.expectedStateVersion).toBe(remoteState.stateVersion);
        remoteState = {
          ...remoteState,
          revision: remoteState.revision + 1,
          stateVersion: remoteState.stateVersion + 1,
        };
        return {
          id: remoteState.id,
          revision: remoteState.revision,
          stateVersion: remoteState.stateVersion,
          visibility: 'private',
        };
      }
      if (
        call.method === 'put' &&
        call.url === `/base/${baseId}/query-library/${remoteState.id}/share`
      ) {
        const body = readBodyRecord(call.body);
        expect(body.expectedStateVersion).toBe(remoteState.stateVersion);
        remoteState = {
          ...remoteState,
          stateVersion: remoteState.stateVersion + 1,
          sharedRevision: typeof body.revision === 'number' ? body.revision : null,
        };
        return {
          id: remoteState.id,
          stateVersion: remoteState.stateVersion,
          sharedRevision: remoteState.sharedRevision,
          archived: false,
        };
      }
      if (
        call.method === 'delete' &&
        call.url === `/base/${baseId}/query-library/${remoteState.id}/share`
      ) {
        remoteState = {
          ...remoteState,
          stateVersion: remoteState.stateVersion + 1,
          sharedRevision: null,
        };
        return {
          id: remoteState.id,
          stateVersion: remoteState.stateVersion,
          sharedRevision: null,
          archived: false,
        };
      }
      throw new Error(`Unexpected HTTP call: ${call.method} ${call.url}`);
    });

    const checkpoints: PlatformAssetBindings[] = [];

    // 1) Initial sync -> creates + shares + checkpoints.
    const r1 = await syncRemoteQueryLibrary({
      axios,
      baseId,
      assets: [makeQuery(1000, true)],
      bindings,
      onPartialBindings: async (b) => {
        checkpoints.push(b);
      },
    });
    expect(r1.created).toEqual(['HighValueDeals']);
    expect(r1.queries.HighValueDeals).toEqual({
      id: 'qlb0000000000000001',
      revision: 1,
      stateVersion: 2,
      sharedRevision: 1,
      status: 'created',
    });
    expect(checkpoints).toHaveLength(1);

    // 2) Second sync with identical definition -> 0 HTTP calls.
    const callsBeforeR2 = calls.length;
    const r2 = await syncRemoteQueryLibrary({
      axios,
      baseId,
      assets: [makeQuery(1000, true)],
      bindings: r1.bindings,
    });
    expect(r2.unchanged).toEqual(['HighValueDeals']);
    expect(calls.length).toBe(callsBeforeR2);

    // 3) Toggle share=false without changing definition -> unshares without appending revision.
    const r3 = await syncRemoteQueryLibrary({
      axios,
      baseId,
      assets: [makeQuery(1000, false)],
      bindings: r2.bindings,
    });
    expect(r3.updated).toEqual(['HighValueDeals']);
    expect(r3.queries.HighValueDeals?.revision).toBe(1);
    expect(r3.queries.HighValueDeals?.sharedRevision).toBeNull();

    // 4) Modify definition + share=true -> appends revision 2 and shares revision 2.
    const r4 = await syncRemoteQueryLibrary({
      axios,
      baseId,
      assets: [makeQuery(5000, true)],
      bindings: r3.bindings,
    });
    expect(r4.updated).toEqual(['HighValueDeals']);
    expect(r4.queries.HighValueDeals).toMatchObject({
      id: 'qlb0000000000000001',
      revision: 2,
      sharedRevision: 2,
      status: 'updated',
    });
  });

  it('syncRemoteFolders creates hierarchy top-down, moves nodes, and is idempotent on re-run', async () => {
    const { syncRemoteFolders } = await loadPlatformSyncModule();
    const baseId = 'bseSales00000001';
    const bindings = createBaseBindings();

    const subFolder = Folder.define('Pipelines', [Deal]);
    const rootFolder = Folder.define('Sales', [Account, subFolder], { icon: 'folder' });
    const plan = compileFolderTreePlan([rootFolder], bindings);

    let seq = 1;
    const nodes: Array<{
      id: string;
      parentId: string | null;
      resourceId: string;
      resourceType: string;
      resourceMeta: { name: string };
    }> = [
      {
        id: 'nodAcc001',
        parentId: null,
        resourceId: 'tblAccount000001',
        resourceType: 'table',
        resourceMeta: { name: 'Account' },
      },
      {
        id: 'nodDeal001',
        parentId: null,
        resourceId: 'tblDeal000000001',
        resourceType: 'table',
        resourceMeta: { name: 'Deal' },
      },
    ];

    const { axios, calls } = createMockAxios((call) => {
      if (call.method === 'get' && call.url === `/base/${baseId}/node/tree`) {
        return { nodes: nodes.map((n) => ({ ...n })), maxFolderDepth: 3 };
      }
      if (call.method === 'post' && call.url === `/base/${baseId}/node`) {
        const body = readBodyRecord(call.body);
        const createdNode = {
          id: `nodFld00${seq}`,
          parentId: typeof body.parentId === 'string' ? body.parentId : null,
          resourceId: `fldRes00${seq}`,
          resourceType: String(body.resourceType ?? ''),
          resourceMeta: { name: String(body.name ?? '') },
        };
        seq += 1;
        nodes.push(createdNode);
        return createdNode;
      }
      if (call.method === 'put' && call.url.endsWith('/move')) {
        const nodeId = call.url.split('/').slice(-2, -1)[0]!;
        const body = readBodyRecord(call.body);
        const target = nodes.find((n) => n.id === nodeId);
        if (!target) throw makeHttpError(404);
        target.parentId = typeof body.parentId === 'string' ? body.parentId : null;
        return { ...target };
      }
      throw new Error(`Unexpected HTTP call: ${call.method} ${call.url}`);
    });

    const r1 = await syncRemoteFolders({
      axios,
      baseId,
      plan,
      bindings,
    });

    expect(r1.synced).toBe(true);
    expect(r1.created).toEqual(['Sales', 'Sales/Pipelines']);
    expect(r1.moved).toEqual(['Sales/Account', 'Sales/Pipelines/Deal']);

    // Verify parent folder was created before child folder and child received parentId.
    const postCalls = calls.filter((c) => c.method === 'post');
    expect(postCalls).toHaveLength(2);
    expect(postCalls[0]!.body).toEqual({ resourceType: 'folder', name: 'Sales' });
    expect(postCalls[1]!.body).toEqual({
      resourceType: 'folder',
      name: 'Pipelines',
      parentId: 'nodFld001',
    });

    // Second run with persisted bindings -> 0 HTTP calls.
    const callsBeforeR2 = calls.length;
    const r2 = await syncRemoteFolders({
      axios,
      baseId,
      plan,
      bindings: r1.bindings,
    });
    expect(r2.skippedReason).toBe('unchanged');
    expect(calls.length).toBe(callsBeforeR2);
  });

  it('syncRemoteDashboards creates, updates, prunes stale widgets, and stays idempotent', async () => {
    const { syncRemoteDashboards } = await loadPlatformSyncModule();
    const baseId = 'bseSales00000001';
    const bindings = createBaseBindings();

    const dashV1 = compileDashboardAsset(
      Dashboard.define('SalesHome', {
        widgets: [
          Dashboard.chart('RevenueByStage', {
            entity: Deal,
            xAxis: Deal.f.stage,
            yAxis: Deal.f.amount,
            layout: { x: 0, y: 0, w: 6, h: 6 },
          }),
          Dashboard.metric('DealCount', {
            entity: Deal,
            metric: { func: 'count', alias: 'deal_count' },
            layout: { x: 6, y: 0, w: 6, h: 6 },
          }),
        ],
      }),
      bindings
    );

    const dashV2 = compileDashboardAsset(
      Dashboard.define('SalesHome', {
        widgets: [
          Dashboard.chart('RevenueByStage', {
            entity: Deal,
            chartType: 'line',
            xAxis: Deal.f.stage,
            yAxis: Deal.f.amount,
            layout: { x: 0, y: 0, w: 12, h: 6 },
          }),
        ],
      }),
      bindings
    );

    let installSeq = 1;
    const remoteDashboard: {
      id: string;
      name: string;
      pluginMap: Record<string, { id: string; pluginInstallId: string; name: string }>;
      layout: unknown[];
      storages: Record<string, unknown>;
    } = {
      id: 'dsb0000000001',
      name: 'SalesHome',
      pluginMap: {},
      layout: [],
      storages: {},
    };

    const { axios, calls } = createMockAxios((call) => {
      if (call.method === 'post' && call.url === `/base/${baseId}/dashboard`) {
        const body = readBodyRecord(call.body);
        remoteDashboard.name = String(body.name ?? '');
        return { id: remoteDashboard.id, name: remoteDashboard.name };
      }
      if (call.method === 'get' && call.url === `/base/${baseId}/dashboard/${remoteDashboard.id}`) {
        return {
          id: remoteDashboard.id,
          name: remoteDashboard.name,
          pluginMap: { ...remoteDashboard.pluginMap },
          layout: [...remoteDashboard.layout],
        };
      }
      if (
        call.method === 'post' &&
        call.url === `/base/${baseId}/dashboard/${remoteDashboard.id}/plugin`
      ) {
        const body = readBodyRecord(call.body);
        const pluginId = String(body.pluginId ?? '');
        const pluginName = String(body.name ?? '');
        const pluginInstallId = `pli00${installSeq}`;
        installSeq += 1;
        remoteDashboard.pluginMap[pluginInstallId] = {
          id: pluginId,
          pluginInstallId,
          name: pluginName,
        };
        return { id: pluginId, pluginId, pluginInstallId, name: pluginName };
      }
      if (call.method === 'patch' && call.url.endsWith('/update-storage')) {
        const pluginInstallId = call.url.split('/').slice(-2, -1)[0]!;
        const body = readBodyRecord(call.body);
        remoteDashboard.storages[pluginInstallId] = body.storage;
        return { baseId, dashboardId: remoteDashboard.id, pluginInstallId };
      }
      if (call.method === 'patch' && call.url.endsWith('/layout')) {
        const body = readBodyRecord(call.body);
        remoteDashboard.layout = Array.isArray(body.layout) ? body.layout : [];
        return { id: remoteDashboard.id, layout: remoteDashboard.layout };
      }
      if (
        call.method === 'delete' &&
        call.url.startsWith(`/base/${baseId}/dashboard/${remoteDashboard.id}/plugin/`)
      ) {
        const pluginInstallId = call.url.split('/').pop()!;
        delete remoteDashboard.pluginMap[pluginInstallId];
        return {};
      }
      throw new Error(`Unexpected HTTP call: ${call.method} ${call.url}`);
    });

    // 1) Initial create
    const r1 = await syncRemoteDashboards({
      axios,
      baseId,
      dashboards: [dashV1],
      bindings,
    });
    expect(r1.created).toEqual(['SalesHome']);
    expect(r1.dashboards.SalesHome?.widgets).toEqual({
      RevenueByStage: 'pli001',
      DealCount: 'pli002',
    });

    // 2) Re-run unchanged -> 0 HTTP calls
    const callsBeforeR2 = calls.length;
    const r2 = await syncRemoteDashboards({
      axios,
      baseId,
      dashboards: [dashV1],
      bindings: r1.bindings,
    });
    expect(r2.unchanged).toEqual(['SalesHome']);
    expect(calls.length).toBe(callsBeforeR2);

    // 3) Update dashboard: reuses pli001 and removes orphaned pli002
    const r3 = await syncRemoteDashboards({
      axios,
      baseId,
      dashboards: [dashV2],
      bindings: r2.bindings,
    });
    expect(r3.updated).toEqual(['SalesHome']);
    expect(r3.dashboards.SalesHome?.widgets).toEqual({ RevenueByStage: 'pli001' });
    expect(Object.keys(remoteDashboard.pluginMap)).toEqual(['pli001']);
    expect(remoteDashboard.layout).toEqual([
      { pluginInstallId: 'pli001', x: 0, y: 0, w: 12, h: 6 },
    ]);
  });

  it('checkRemoteSecretsAndIntegrations warns on optional missing deps and fails clearly on required missing deps', async () => {
    const { checkRemoteSecretsAndIntegrations, PlatformPreflightError } =
      await loadPlatformSyncModule();
    const plan = compileSecretsAndIntegrationsPlan({
      secrets: [
        Secret.ref('STRIPE_API_KEY', { required: true, scope: 'app' }),
        Secret.ref('OPTIONAL_WEBHOOK_SECRET', { required: false, scope: 'user' }),
      ],
      integrations: [
        Integration.use('slack', { required: true }),
        Integration.use('googleSheet', { required: true }),
        Integration.use('notion', { required: false }),
      ],
    });

    // Case A: All required granted on appSales001 (secret + composio slack + native googleSheet), optional missing -> passes with warnings.
    const { axios: okAxios } = createMockAxios((call) => {
      if (call.url === '/credential') {
        return { secrets: [], connections: [] };
      }
      if (call.method === 'get' && call.url === '/credential/resource/app/appSales001') {
        return {
          grants: [
            {
              alias: 'STRIPE_API_KEY',
              credentialType: 'secret',
              credential: { key: 'STRIPE_API_KEY', missing: false },
            },
            {
              alias: 'SLACK',
              credentialType: 'connection',
              credential: { source: 'composio', provider: 'slack', missing: false },
            },
            {
              alias: 'GOOGLE_SHEET',
              credentialType: 'connection',
              credential: { source: 'native', provider: 'googleSheet', missing: false },
            },
          ],
          slots: [],
        };
      }
      if (call.method === 'post' && call.url === '/credential/resource/app/appSales001/slots') {
        const body = readBodyRecord(call.body);
        const slots = Array.isArray(body.slots) ? body.slots : [];
        return {
          created: slots.map((s, idx) => ({
            id: `cgrSlot00${idx + 1}`,
            alias: readBodyRecord(s).alias,
            credentialType: readBodyRecord(s).credentialType,
            provider: readBodyRecord(s).provider ?? null,
            createdTime: '2026-11-26T00:00:00.000Z',
          })),
          existing: [],
        };
      }
      if (call.url === '/user-integrations/composio/toolkits') {
        return {
          toolkits: [
            { toolkit: 'slack', isConnected: true },
            { toolkit: 'notion', isConnected: false },
          ],
        };
      }
      if (call.url === '/user-integrations') {
        return {
          integrations: [{ id: 'int001', provider: 'googleSheet' }],
        };
      }
      throw new Error(`Unexpected HTTP call: ${call.method} ${call.url}`);
    });

    const okResult = await checkRemoteSecretsAndIntegrations({
      axios: okAxios,
      plan,
      resourceRefs: { appId: 'appSales001' },
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.missingRequired).toEqual([]);
    expect(okResult.secrets).toEqual([
      {
        alias: 'STRIPE_API_KEY',
        scope: 'app',
        required: true,
        status: 'present',
        grantStatus: 'granted',
        resourceType: 'app',
        resourceId: 'appSales001',
      },
      {
        alias: 'OPTIONAL_WEBHOOK_SECRET',
        scope: 'user',
        required: false,
        status: 'missing',
        grantStatus: 'missing',
        resourceType: 'user',
      },
    ]);
    expect(okResult.integrations).toMatchObject([
      {
        toolkit: 'slack',
        status: 'present',
        grantStatus: 'granted',
        matchedSource: 'composio',
        resourceId: 'appSales001',
      },
      {
        toolkit: 'googleSheet',
        status: 'present',
        grantStatus: 'granted',
        matchedSource: 'native',
        resourceId: 'appSales001',
      },
      {
        toolkit: 'notion',
        status: 'missing',
        grantStatus: 'missing',
        resourceId: 'appSales001',
      },
    ]);
    expect(okResult.slotsProvisioned).toEqual([
      {
        resourceType: 'app',
        resourceId: 'appSales001',
        alias: 'NOTION',
        credentialType: 'connection',
        provider: 'notion',
        status: 'created',
        id: 'cgrSlot001',
      },
    ]);
    expect(okResult.warnings).toHaveLength(2);

    // Case B: Missing required secret & required integration (older server returns 404 on /slots) -> throws PlatformPreflightError without crashing.
    const { axios: missingAxios } = createMockAxios((call) => {
      if (call.url === '/credential') return { secrets: [], connections: [] };
      if (call.url === '/credential/resource/app/appSales001') return { grants: [] };
      if (call.url === '/user-integrations/composio/toolkits') return { toolkits: [] };
      if (call.url === '/user-integrations') return { integrations: [] };
      throw makeHttpError(404);
    });

    await expect(
      checkRemoteSecretsAndIntegrations({
        axios: missingAxios,
        plan,
        resourceRefs: { appId: 'appSales001' },
      })
    ).rejects.toThrow(PlatformPreflightError);

    const nonThrowing = await checkRemoteSecretsAndIntegrations({
      axios: missingAxios,
      plan,
      resourceRefs: { appId: 'appSales001' },
      failOnMissingRequired: false,
    });
    expect(nonThrowing.ok).toBe(false);
    expect(nonThrowing.missingRequired).toEqual([
      'secret:STRIPE_API_KEY',
      'integration:slack',
      'integration:googleSheet',
    ]);
    expect(nonThrowing.slotsProvisioned).toEqual([]);
    expect(nonThrowing.warnings.some((w) => w.includes('HTTP 404'))).toBe(true);
    expect(nonThrowing.credentialRequests).toHaveLength(5);

    // Case C: Personal secret + personal Slack connection exist, NOT granted to appSales001 -> fails with personal_only_ungranted & connected_ungranted, provisions unbound slots.
    const slotPostBodies: unknown[] = [];
    const { axios: ungrantedAxios } = createMockAxios((call) => {
      if (call.url === '/credential') {
        return {
          secrets: [{ id: 'secPers01', key: 'STRIPE_API_KEY' }],
          connections: [{ id: 'conPers01', source: 'composio', provider: 'slack' }],
        };
      }
      if (call.method === 'get' && call.url === '/credential/resource/app/appSales001') {
        return {
          grants: [],
          slots: [{ alias: 'GOOGLE_SHEET', credentialType: 'connection', provider: 'googleSheet' }],
        };
      }
      if (call.method === 'post' && call.url === '/credential/resource/app/appSales001/slots') {
        slotPostBodies.push(call.body);
        const body = readBodyRecord(call.body);
        const slots = Array.isArray(body.slots) ? body.slots : [];
        return {
          created: slots.map((s, idx) => ({
            id: `cgrNew00${idx + 1}`,
            alias: readBodyRecord(s).alias,
            credentialType: readBodyRecord(s).credentialType,
            provider: readBodyRecord(s).provider ?? null,
            createdTime: '2026-11-26T00:00:00.000Z',
          })),
          existing: [],
        };
      }
      if (call.url === '/user-integrations/composio/toolkits') {
        return { toolkits: [{ toolkit: 'slack', isConnected: true }] };
      }
      if (call.url === '/user-integrations') {
        return { integrations: [] };
      }
      throw new Error(`Unexpected HTTP call: ${call.method} ${call.url}`);
    });

    const ungranted = await checkRemoteSecretsAndIntegrations({
      axios: ungrantedAxios,
      plan,
      resourceRefs: { appId: 'appSales001' },
      failOnMissingRequired: false,
    });
    expect(ungranted.ok).toBe(false);
    expect(ungranted.secrets[0]).toMatchObject({
      alias: 'STRIPE_API_KEY',
      status: 'missing',
      grantStatus: 'personal_only_ungranted',
    });
    expect(ungranted.integrations).toMatchObject([
      { toolkit: 'slack', status: 'missing', grantStatus: 'connected_ungranted' },
      { toolkit: 'googleSheet', status: 'missing', grantStatus: 'unbound_slot' },
      { toolkit: 'notion', status: 'missing', grantStatus: 'missing' },
    ]);
    // GOOGLE_SHEET already existed in slots so only STRIPE_API_KEY, SLACK, NOTION are posted.
    expect(slotPostBodies).toEqual([
      {
        slots: [
          { alias: 'STRIPE_API_KEY', credentialType: 'secret', provider: null },
          { alias: 'SLACK', credentialType: 'connection', provider: 'slack' },
          { alias: 'NOTION', credentialType: 'connection', provider: 'notion' },
        ],
      },
    ]);
    expect(ungranted.slotsProvisioned).toHaveLength(3);
    const stripeReq = ungranted.credentialRequests.find((r) => r.alias === 'STRIPE_API_KEY');
    expect(stripeReq).toMatchObject({
      kind: 'secret',
      alias: 'STRIPE_API_KEY',
      status: 'personal_only_ungranted',
      resourceType: 'app',
      resourceId: 'appSales001',
      slotProvisioned: true,
      requestCredentialToolParams: {
        credentialType: 'secret',
        alias: 'STRIPE_API_KEY',
        resourceType: 'app',
        resourceId: 'appSales001',
      },
      cliCommand:
        'teable secret grant --type secret --id secPers01 --resource app:appSales001 --alias STRIPE_API_KEY',
    });
    const slackReq = ungranted.credentialRequests.find((r) => r.alias === 'SLACK');
    expect(slackReq).toMatchObject({
      kind: 'connection',
      alias: 'SLACK',
      status: 'connected_ungranted',
      resourceType: 'app',
      resourceId: 'appSales001',
      provider: 'slack',
      source: 'composio',
      slotProvisioned: true,
      requestCredentialToolParams: {
        credentialType: 'connection',
        alias: 'SLACK',
        resourceType: 'app',
        resourceId: 'appSales001',
        provider: 'slack',
      },
      cliCommand:
        'teable secret grant --type connection --id conPers01 --resource app:appSales001 --alias SLACK',
    });
  });

  it('emitPlatformAssetsPlan compiles all 4 asset families together', () => {
    const bindings = createBaseBindings();
    const assetsIr = compilePlatformAssetsIR({
      queryLibraries: [
        QueryLibrary.define('AllDeals', {
          definition: { version: 1, kind: 'records', tableId: Deal },
        }),
      ],
      folders: [Folder.define('CRM', [Account, Deal])],
      dashboards: [
        Dashboard.define('Overview', {
          widgets: [Dashboard.metric('Total', { entity: Deal, metric: { func: 'count' } })],
        }),
      ],
      secrets: [Secret.ref('API_TOKEN', { required: false })],
      integrations: [Integration.use('github', { required: false })],
    });

    const plan = emitPlatformAssetsPlan(assetsIr, bindings);
    expect(plan.queryLibraries).toHaveLength(1);
    expect(plan.folderPlan.folders).toHaveLength(1);
    expect(plan.dashboards).toHaveLength(1);
    expect(plan.preflight.optionalSecrets).toEqual(['API_TOKEN']);
    expect(plan.preflight.optionalIntegrations).toEqual(['github']);
  });
});
