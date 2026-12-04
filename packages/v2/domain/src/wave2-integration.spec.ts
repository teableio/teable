import { createRequire } from 'node:module';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  buildPhaseACreateTablesInput,
  preAllocateDomainIds,
  shouldOmitPhysicalNotNull,
  toBaseFieldInput,
  toConvertFieldPayload,
} from './adapters/v2-shared';
import * as Remote from './remote';
import * as Teable from './index';

const nodeRequire = createRequire(import.meta.url);

function isPlainRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getRecArray(obj: unknown, key: string): ReadonlyArray<Record<string, unknown>> {
  if (!isPlainRec(obj)) return [];
  const val = obj[key];
  return Array.isArray(val) ? val.filter(isPlainRec) : [];
}

function getStr(obj: unknown, key: string): string | undefined {
  if (!isPlainRec(obj)) return undefined;
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function getExportFn(
  mod: Readonly<Record<string, unknown>>,
  name: string
): (...args: ReadonlyArray<unknown>) => unknown {
  const fn = mod[name];
  if (typeof fn !== 'function') {
    throw new Error(`Expected function export ${name}`);
  }
  return (...args: ReadonlyArray<unknown>) => Reflect.apply(fn, undefined, args);
}

function toHeaderRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        out[pair[0]] = pair[1];
      }
    }
    return out;
  }
  if (isPlainRec(headers)) {
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

type BridgeClient = {
  readonly raw: Record<string, unknown>;
  readonly executeQuery: (
    name: string,
    params?: Record<string, unknown>,
    actor?: unknown
  ) => Promise<ReadonlyArray<Record<string, unknown>>>;
  readonly executeCommand: (
    name: string,
    input: Record<string, unknown>,
    actor?: unknown
  ) => Promise<Record<string, unknown>>;
};

function wrapBridgeClient(raw: unknown): BridgeClient {
  if (!isPlainRec(raw)) {
    throw new Error('Expected bridge object from createRemoteTeableBridge');
  }
  const execQuery = raw['executeQuery'];
  const execCmd = raw['executeCommand'];
  if (typeof execQuery !== 'function' || typeof execCmd !== 'function') {
    throw new Error('Bridge object missing executeQuery / executeCommand');
  }
  return {
    raw,
    executeQuery: async (name, params, actor) => {
      const res = await Promise.resolve(Reflect.apply(execQuery, raw, [name, params, actor]));
      return Array.isArray(res) ? res.filter(isPlainRec) : [];
    },
    executeCommand: async (name, input, actor) => {
      const res = await Promise.resolve(Reflect.apply(execCmd, raw, [name, input, actor]));
      return isPlainRec(res) ? res : {};
    },
  };
}

function loadNextGeneratedModules(
  nextFiles: ReadonlyArray<Teable.GeneratedFile>,
  options?: {
    readonly getCookieToken?: () => string | undefined;
    readonly onRedirect?: (url: string) => void;
  }
) {
  const transpileCjs = (path: string): string => {
    const file = nextFiles.find((f) => f.path === path);
    if (!file) {
      throw new Error(`Missing generated Next.js artifact: ${path}`);
    }
    return ts.transpileModule(file.content, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;
  };

  const loadModule = (path: string, mocks: Record<string, unknown>): Record<string, unknown> => {
    const modExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs(path))(
      modExports,
      { exports: modExports },
      (id: string) => {
        if (id in mocks) return mocks[id];
        if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
        return {};
      }
    );
    return modExports;
  };

  const loadOptionalModule = (
    path: string,
    mocks: Record<string, unknown>
  ): Record<string, unknown> =>
    nextFiles.some((f) => f.path === path) ? loadModule(path, mocks) : {};

  const runtimeMod = loadModule('lib/domain/_core/runtime.ts', {});
  const coreBridgeMod = loadOptionalModule('lib/domain/_core/remote-bridge.ts', {
    './runtime': runtimeMod,
  });
  const effectsMod = loadOptionalModule('lib/domain/_core/effects.ts', {
    './runtime': runtimeMod,
  });
  const publicRoutesMod = loadModule('lib/domain/public-routes.ts', {});
  const domainRuntimeMod = loadModule('lib/domain/runtime.ts', {
    './_core/runtime': runtimeMod,
  });

  const authMocks: Record<string, unknown> = {
    react: { cache: (fn: unknown) => fn },
    'next/headers': {
      cookies: async () => ({
        get: (n: string) => {
          const tok = options?.getCookieToken?.();
          return n === 'app_session' && tok ? { name: n, value: tok } : undefined;
        },
      }),
      headers: async () => ({
        get: () => null,
      }),
    },
    'next/navigation': {
      redirect: (url: string) => {
        options?.onRedirect?.(url);
        throw new Error(`NEXT_REDIRECT:${url}`);
      },
    },
    'next/server': { NextRequest: class {}, NextResponse: { json: (b: unknown) => b } },
    './runtime': domainRuntimeMod,
    './public-routes': publicRoutesMod,
  };
  const authMod = loadModule('lib/domain/auth.ts', authMocks);
  const rbMod = loadOptionalModule('lib/domain/remote-bridge.ts', {
    './runtime': domainRuntimeMod,
    './auth': authMod,
    './_core/remote-bridge': coreBridgeMod,
  });
  const runtimeLiveMod = loadOptionalModule('lib/domain/runtime-live.ts', {
    './runtime': domainRuntimeMod,
    './auth': authMod,
    './remote-bridge': rbMod,
  });
  authMocks['./runtime-live'] = runtimeLiveMod;

  return {
    runtimeMod,
    coreBridgeMod,
    effectsMod,
    publicRoutesMod,
    domainRuntimeMod,
    authMod,
    rbMod,
    runtimeLiveMod,
  };
}

describe('Wave 2 core & adapter integration', () => {
  it('compiles extended fields, AI/format annotations, rich views, excludes read-only fields from Commands/Seeds, and provisions via remote HTTP', async () => {
    const Account = Teable.Entity('Account', {
      name: Schema.String.pipe(Teable.label('客户名称')),
      tier: Teable.select(['Enterprise', 'Growth']),
      score: Schema.Number.pipe(Teable.format.decimal({ precision: 1 })),
    });

    const Deal = Teable.Entity(
      'Deal',
      {
        title: Schema.String.pipe(Teable.label('商机名称')),
        account: Teable.ref(Account),
        stage: Teable.select(['New', 'Qualified', 'Won']),
        amount: Schema.Number.pipe(Teable.format.currency({ symbol: '$', precision: 2 })),
        dueDate: Schema.DateFromString.pipe(
          Teable.format.date({ date: 'YYYY-MM-DD', time: 'None' })
        ),
        notes: Schema.optional(Schema.String),
        aiSummary: Schema.optional(Schema.String).pipe(
          Teable.ai.summary('notes', { modelKey: 'openai@gpt-4o-mini', isAutoFill: true })
        ),
        createdAt: Teable.createdTime(),
        updatedAt: Teable.lastModifiedTime({ trackedFields: ['stage', 'amount'] }),
        createdBy: Teable.createdBy(),
        updatedBy: Teable.lastModifiedBy({ trackedFields: ['stage'] }),
        seqNo: Teable.autoNumber(),
        approveBtn: Teable.button({ label: '批准商机', color: 'greenBright', maxCount: 1 }),
      },
      {
        views: {
          Grid: Teable.view.grid({
            filter: [{ field: 'stage', operator: 'isNot', value: 'Won' }],
            sort: [{ field: 'amount', order: 'desc' }],
            hiddenFields: ['notes'],
            rowHeight: 'medium',
          }),
          Pipeline: Teable.view.kanban({
            groupBy: 'stage',
            isEmptyStackHidden: true,
          }),
          Schedule: Teable.view.calendar({
            startDateField: 'dueDate',
            titleField: 'title',
          }),
          Intake: Teable.view.form({
            title: '提交商机',
            share: { enabled: true, requireLogin: false },
          }),
        },
      }
    );

    const AccountWithCond = Account.computed(() => ({
      wonDealTotal: Teable.conditionalRollup(Deal, 'amount', 'sum({values})', {
        filter: [{ field: 'stage', operator: 'is', value: 'Won' }],
      }),
      topDealTitles: Teable.conditionalLookup(Deal, 'title', {
        filter: [{ field: 'stage', operator: 'is', value: 'Won' }],
        sort: { field: 'amount', order: 'desc' },
        limit: 3,
      }),
    }));

    const dealCrud = Teable.Command.crud(Deal);

    const model = Teable.assembleModel('ExtendedCrm', [
      {
        AccountWithCond,
        Deal,
        ...dealCrud,
      },
    ]);
    const compiled = Teable.compileDomainSync(model);

    const dealIr = compiled.entities.find((e) => e.name === 'Deal')!;
    const accountIr = compiled.entities.find((e) => e.name === 'Account')!;

    // Verify all 8 extended field kinds + AI + formatting
    expect(dealIr.fields.find((f) => f.logicalName === 'createdAt')?.readOnlySystemField).toBe(
      true
    );
    expect(dealIr.fields.find((f) => f.logicalName === 'updatedAt')?.type).toBe('lastModifiedTime');
    expect(dealIr.fields.find((f) => f.logicalName === 'createdBy')?.type).toBe('createdBy');
    expect(dealIr.fields.find((f) => f.logicalName === 'updatedBy')?.type).toBe('lastModifiedBy');
    expect(dealIr.fields.find((f) => f.logicalName === 'seqNo')?.type).toBe('autoNumber');
    expect(dealIr.fields.find((f) => f.logicalName === 'approveBtn')?.type).toBe('button');
    expect(dealIr.fields.find((f) => f.logicalName === 'amount')?.formatting).toMatchObject({
      kind: 'currency',
      symbol: '$',
      precision: 2,
    });
    expect(dealIr.fields.find((f) => f.logicalName === 'aiSummary')?.aiConfig).toMatchObject({
      type: 'summary',
      sourceField: 'notes',
    });
    expect(accountIr.fields.find((f) => f.logicalName === 'wonDealTotal')?.type).toBe(
      'conditionalRollup'
    );
    expect(accountIr.fields.find((f) => f.logicalName === 'topDealTitles')?.type).toBe(
      'conditionalLookup'
    );

    // Commands MUST exclude read-only system fields & button fields
    const createCmdIr = compiled.commands.find((c) => c.name === 'createDeal')!;
    const createFieldNames = (createCmdIr.inputFields ?? []).map((f) => f.name);
    expect(createFieldNames).toContain('title');
    expect(createFieldNames).toContain('amount');
    expect(createFieldNames).not.toContain('createdAt');
    expect(createFieldNames).not.toContain('updatedAt');
    expect(createFieldNames).not.toContain('createdBy');
    expect(createFieldNames).not.toContain('updatedBy');
    expect(createFieldNames).not.toContain('seqNo');
    expect(createFieldNames).not.toContain('approveBtn');

    // Provision via remote HTTP mock: verify system/button/formatting/aiConfig & rich view ops
    const calls: Array<{
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (method === 'POST' && url.pathname === '/api/v2/tables/createTables') {
        const tables = getRecArray(body, 'tables');
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              tables: tables.map((t, tIdx) => ({
                id: getStr(t, 'tableId'),
                name: getStr(t, 'name'),
                fields: getRecArray(t, 'fields').map((f) => ({
                  id: getStr(f, 'id'),
                  name: getStr(f, 'name'),
                  type: getStr(f, 'type'),
                })),
                views: getRecArray(t, 'views').map((v, vIdx) => ({
                  id: `viw${String(tIdx * 10 + vIdx).padStart(14, '0')}`,
                  name: getStr(v, 'name'),
                  type: getStr(v, 'type'),
                })),
              })),
            },
          }),
          { status: 200 }
        );
      }

      if (method === 'POST' && /\/api\/table\/[^/]+\/field$/.test(url.pathname)) {
        return new Response(
          JSON.stringify({
            id: getStr(body, 'id'),
            name: getStr(body, 'name'),
            type: getStr(body, 'type'),
          }),
          {
            status: 200,
          }
        );
      }

      if (method === 'PATCH' && url.pathname.endsWith('/options')) {
        return new Response(
          JSON.stringify({ options: isPlainRec(body) ? body.options : undefined }),
          {
            status: 200,
          }
        );
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const provisionRes = await Remote.provisionDomainToRemoteHttp({
      endpoint: 'https://teable.test',
      token: 'tok',
      baseId: 'bseTest00000000001',
      ir: compiled,
      fetch: mockFetch,
    });

    expect(provisionRes.health.ok).toBe(true);
    expect(provisionRes.stats.tablesCreated).toBe(2);

    // Rich view ops were issued for Grid (filter/sort/column-meta/options), Kanban (options), Calendar (options), Form (name + enable-share + share-meta)
    expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/filter'))).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/sort'))).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/column-meta'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/enable-share'))).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/share-meta'))).toBe(true);

    // Phase B conditional fields were either inlined in createTables or posted to /api/table/.../field
    const createTablesCall = calls.find((c) => c.path === '/api/v2/tables/createTables');
    const serialized = JSON.stringify(calls);
    expect(createTablesCall).toBeDefined();
    expect(serialized).toContain('conditionalRollup');
    expect(serialized).toContain('conditionalLookup');
    expect(serialized).toContain('"type":"button"');
    expect(serialized).toContain('"type":"autoNumber"');
    expect(serialized).toContain('"aiConfig"');
  });

  it('guarantees zero TDZ AUTHORITY_TRACE_FAILED regardless of declaration order and compiles nested rowFilter + Folder/Dashboard nodes + extended workflows', () => {
    const Deal = Teable.Entity(
      'Deal',
      {
        title: Schema.String,
        stage: Teable.select(['Open', 'Review', 'Won']),
        owner: Schema.String.pipe(Teable.user()),
        notes: Schema.optional(Schema.String),
        approveBtn: Teable.button({ label: 'Approve' }),
      },
      {
        views: {
          Grid: Teable.view.grid(),
          IntakeForm: Teable.view.form({ title: 'New Deal' }),
        },
      }
    );

    // Intentionally declared BEFORE LateWorkflow, LateFolder, LateDashboard!
    const SalesRole = Teable.Authority.role('SalesRep', {
      departments: ['SalesDept'],
      run: (r) =>
        Effect.gen(function* () {
          yield* r.grant(Deal, {
            access: 'editor',
            views: ['Grid'],
            rowFilter: (f) => r.and(f.owner.eq(r.me), r.or(f.stage.eq('Open'), f.notes.isEmpty())),
          });
          yield* r.allowNode(LateWorkflow);
          yield* r.allowNode(() => LateFolder);
          yield* r.allowNode(() => LateDashboard);
        }),
    });

    const OnApproveClick = Teable.Event.buttonClick('OnApproveClick', Deal, 'approveBtn');
    const OnIntakeForm = Teable.Event.formSubmitted('OnIntakeForm', Deal, 'IntakeForm');
    const OnWebhook = Teable.Event.webhook('DealWebhook', { secret: 'whsec_test' });
    const OnConnector = Teable.Event.connectorEvent('SlackEvent', {
      toolkit: 'slack',
      eventType: 'message.posted',
    });
    const OnEmail = Teable.Event.emailReceived('InboundLead', { mailbox: 'INBOX' });

    const LateWorkflow = Teable.Workflow.on('ApproveDealFlow', OnApproveClick, (ctx) =>
      Effect.gen(function* () {
        const deals = yield* ctx.getRecords(Deal, { where: (f) => [f.stage.eq('Open')] });
        yield* ctx.repeat(deals, (itemCtx) =>
          Effect.gen(function* () {
            yield* ctx.updateRecord(Deal, itemCtx.item.id, { stage: 'Review' });
          })
        );
        yield* ctx.when([ctx.trigger.stage.eq('Open')], {
          then: Effect.gen(function* () {
            yield* ctx.sendEmail({ to: 'ops@example.com', subject: 'Opened' });
          }),
          elseIf: [
            ctx.elseIf(
              [ctx.trigger.stage.eq('Review')],
              Effect.gen(function* () {
                yield* ctx.sendEmail({ to: 'mgr@example.com', subject: 'In Review' });
              })
            ),
          ],
          else: Effect.gen(function* () {
            yield* ctx.sendEmail({ to: 'done@example.com', subject: 'Other' });
          }),
        });
      })
    );

    const FormFlow = Teable.Workflow.on('FormIntakeFlow', OnIntakeForm, (ctx) =>
      Effect.gen(function* () {
        yield* ctx.sendEmail({ to: 'sales@example.com', subject: 'Form submitted' });
      })
    );

    const WebhookFlow = Teable.Workflow.on('WebhookFlow', OnWebhook, (ctx) =>
      Effect.gen(function* () {
        yield* ctx.sendEmail({ to: 'hooks@example.com', subject: 'Hook received' });
      })
    );

    const ConnectorFlow = Teable.Workflow.on('ConnectorFlow', OnConnector, (ctx) =>
      Effect.gen(function* () {
        yield* ctx.sendEmail({ to: 'slack@example.com', subject: 'Slack received' });
      })
    );

    const EmailFlow = Teable.Workflow.on('EmailFlow', OnEmail, (ctx) =>
      Effect.gen(function* () {
        yield* ctx.sendEmail({ to: 'triage@example.com', subject: 'Email received' });
      })
    );

    const LateFolder = Teable.Folder.define('SalesOps', [Deal]);

    const LateDashboard = Teable.Dashboard.define('SalesOverview', {
      widgets: [],
    });

    const AuthMatrix = Teable.Authority.matrix({
      defaultRole: SalesRole,
      roles: [SalesRole],
    });

    const model = Teable.assembleModel('OrderIndependentApp', [
      {
        Deal,
        SalesRole,
        OnApproveClick,
        OnIntakeForm,
        OnWebhook,
        OnConnector,
        OnEmail,
        LateWorkflow,
        FormFlow,
        WebhookFlow,
        ConnectorFlow,
        EmailFlow,
        LateFolder,
        LateDashboard,
        AuthMatrix,
      },
    ]);

    const compiled = Teable.compileDomainSync(model);
    expect(compiled.authority?.roles[0]?.nodes.map((n) => n.nodeType)).toEqual([
      'workflow',
      'folder',
      'dashboard',
    ]);

    const bindings: Teable.DomainBindings = {
      modelName: 'OrderIndependentApp',
      entities: {
        Deal: {
          tableId: 'tblDeal000000000001',
          primaryFieldId: 'fldTitle00000000001',
          writeMode: 'open',
          fields: {
            title: 'fldTitle00000000001',
            stage: 'fldStage00000000002',
            owner: 'fldOwner00000000003',
            notes: 'fldNotes00000000004',
            approveBtn: 'fldBtn0000000000005',
          },
          fieldMeta: {},
          views: { Grid: 'viwGrid000000000001', IntakeForm: 'viwForm000000000002' },
        },
      },
      queries: {},
      workflows: { ApproveDealFlow: 'wflApprove000000001' },
      routines: {},
      folders: {
        SalesOps: {
          nodeId: 'nodFolder0000000001',
          resourceId: 'fldResSalesOps00001',
          name: 'SalesOps',
          parentPath: null,
          hash: 'h1',
          syncedAt: '2026-01-01T00:00:00Z',
        },
      },
      dashboards: {
        SalesOverview: {
          id: 'dsbSales00000000001',
          widgets: {},
          hash: 'h2',
          syncedAt: '2026-01-01T00:00:00Z',
        },
      },
    };

    // Authority plan resolves nested rowFilter, folder/dashboard nodes, and departments
    const authPlan = Remote.emitAuthorityPlan(compiled, bindings, {
      departments: { SalesDept: 'depSales00000000001' },
      includeCanonicalAliases: true,
    })!;
    expect(authPlan.warnings).toEqual([]);
    const roleCfg = authPlan.config.roles[0]!;
    expect(roleCfg.members?.departments).toEqual(['depSales00000000001']);
    expect(roleCfg.memberSyncPayload?.departmentIds).toEqual(['depSales00000000001']);
    expect(roleCfg.permissions[0]?.enabledViewIds).toEqual(['viwGrid000000000001']);
    expect(roleCfg.permissions[0]?.recordFilter).toEqual({
      conjunction: 'and',
      filterSet: [
        { fieldId: 'fldOwner00000000003', operator: 'is', value: 'Me' },
        {
          conjunction: 'or',
          filterSet: [
            { fieldId: 'fldStage00000000002', operator: 'is', value: 'Open' },
            { fieldId: 'fldNotes00000000004', operator: 'isEmpty', value: null },
          ],
        },
      ],
    });
    expect(roleCfg.nodes).toEqual([
      { nodeType: 'workflow', nodeId: 'wflApprove000000001' },
      { nodeType: 'folder', nodeId: 'nodFolder0000000001' },
      { nodeType: 'dashboard', nodeId: 'dsbSales00000000001' },
    ]);

    // Automation plan compiles all 5 extended trigger kinds + repeat + desugared elseIf
    const autoPlan = Remote.emitAutomationPlan(compiled, bindings);
    expect(autoPlan.skippedWorkflows).toEqual([]);
    expect(autoPlan.workflows.map((w) => w.trigger.type)).toEqual([
      'buttonClick',
      'formSubmitted',
      'webhook',
      'connectorEvent',
      'emailReceived',
    ]);
    const approveWf = autoPlan.workflows[0]!;
    expect(approveWf.buttonWorkflowLink).toMatchObject({
      entity: 'Deal',
      buttonField: 'approveBtn',
      fieldId: 'fldBtn0000000000005',
      workflowName: 'ApproveDealFlow',
    });
    expect(approveWf.nodes.some((n) => n.kind === 'repeat')).toBe(true);
    const condNode = approveWf.nodes.find((n) => n.kind === 'condition');
    expect(condNode?.kind).toBe('condition');
    if (condNode?.kind === 'condition') {
      expect(condNode.elseNodes[0]?.kind).toBe('condition');
    }
    expect(autoPlan.workflows[4]?.requiresConnectionBinding).toBe(true);
  });

  it('assembles ExternalEntity + Platform Assets, skips external DDL/seeding, emits Next.js QueryLibrary + DomainContractSummary', async () => {
    const MasterCustomer = Teable.ExternalEntity('MasterCustomer', {
      from: 'master-crm/Customer',
      foreignBaseId: 'bseMaster0000000001',
      foreignTableId: 'tblMasterCust000001',
      fields: {
        name: Schema.String,
        code: Schema.String,
      },
    });

    const Invoice = Teable.Entity('Invoice', {
      number: Schema.String,
      customer: Teable.externalRef(MasterCustomer),
      amount: Schema.Number,
      status: Teable.select(['Draft', 'Paid']),
    });

    const financeKpis = Teable.Query.aggregate('financeKpis', {
      from: Invoice,
      metrics: (f) => ({
        totalRevenue: f.amount.sum(),
        invoiceCount: f.number.count(),
      }),
    });

    const listInvoices = Teable.Query.records('listInvoices', {
      from: Invoice,
      select: (f) => [f.number, f.amount, f.status],
    });

    const markPaid = Teable.Command.update('markPaid', {
      target: Invoice,
      patch: { status: 'Paid' },
    });

    const FinancePage = Teable.Page('FinanceHome', {
      route: '/',
      queries: { financeKpis, listInvoices },
      actions: { markPaid },
    });

    const MonthlyTrend = Teable.QueryLibrary.define('monthly_revenue_trend', {
      summary: 'Monthly paid invoice totals',
      params: { year: Schema.Number },
      definition: (q) => ({
        from: q.table(Invoice),
        select: [{ field: q.field(Invoice, 'amount'), alias: 'amount' }],
      }),
    });

    const ApiKey = Teable.Secret.ref('STRIPE_KEY', { scope: 'app', required: true });
    const SlackBot = Teable.Integration.use('slack', {
      alias: 'SLACK_ALERTS',
      actions: ['send_message'],
    });
    const FinanceFolder = Teable.Folder.define('Finance', [Invoice]);
    const FinanceDashboard = Teable.Dashboard.define('FinanceBoard', { widgets: [] });

    const model = Teable.assembleModel('FinanceApp', [
      {
        MasterCustomer,
        Invoice,
        financeKpis,
        listInvoices,
        markPaid,
        FinancePage,
        MonthlyTrend,
        ApiKey,
        SlackBot,
        FinanceFolder,
        FinanceDashboard,
      },
    ]);

    const compiled = Teable.compileDomainSync(model);
    expect(compiled.queryLibrary?.length).toBe(1);
    expect(compiled.folders?.length).toBe(1);
    expect(compiled.dashboards?.length).toBe(1);
    expect(compiled.secrets?.length).toBe(1);
    expect(compiled.integrations?.length).toBe(1);
    expect(compiled.crossBaseDependencies?.length).toBe(1);
    expect(compiled.entities.find((e) => e.name === 'MasterCustomer')?.ownership).toBe('external');

    // Reconcile ignores external entity
    const prevBindings: Teable.DomainBindings = {
      modelName: 'FinanceApp',
      entities: {
        MasterCustomer: {
          tableId: 'tblMasterCust000001',
          baseId: 'bseMaster0000000001',
          primaryFieldId: 'fldCustName00000001',
          writeMode: 'command-only',
          ownership: 'external',
          fields: { name: 'fldCustName00000001', code: 'fldCustCode00000002' },
          fieldMeta: {},
          views: {},
        },
        Invoice: {
          tableId: 'tblInvoice000000001',
          primaryFieldId: 'fldInvNum0000000001',
          writeMode: 'open',
          fields: {
            number: 'fldInvNum0000000001',
            customer: 'fldInvCust000000002',
            amount: 'fldInvAmt0000000003',
            status: 'fldInvSts0000000004',
          },
          fieldMeta: {},
          views: { Grid: 'viwInvGrid000000001' },
        },
      },
      queries: { financeKpis: 'financeKpis', listInvoices: 'listInvoices' },
      workflows: {},
      routines: {},
      queryLibrary: {
        monthly_revenue_trend: {
          id: 'qryMonthly000000001',
          revision: 2,
          stateVersion: 2,
          sharedRevision: 1,
          hash: 'h-ql',
          syncedAt: '2026-11-25T00:00:00.000Z',
        },
      },
    };

    const plan = Teable.planDomainChanges(compiled, prevBindings);
    expect(plan.items.some((i) => i.entityName === 'MasterCustomer')).toBe(false);

    // Remote provision skips DDL for external entity and passes baseId on cross-base link
    let createdTablesPayload: ReadonlyArray<{
      readonly name: string;
      readonly fields: ReadonlyArray<unknown>;
    }> = [];
    const mockProvisionFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const bodyRaw: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.pathname === '/api/v2/tables/createTables') {
        const tables = getRecArray(bodyRaw, 'tables');
        createdTablesPayload = tables.map((t) => ({
          name: getStr(t, 'name') ?? '',
          fields: getRecArray(t, 'fields'),
        }));
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              tables: tables.map((t) => ({
                id: getStr(t, 'tableId') ?? '',
                name: getStr(t, 'name') ?? '',
                fields: getRecArray(t, 'fields'),
                views: getRecArray(t, 'views').map((v, i) => ({
                  id: `viw0000000000000${i}`,
                  ...v,
                })),
              })),
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const provisionRes = await Remote.provisionDomainToRemoteHttp({
      endpoint: 'https://teable.test',
      token: 'tok',
      baseId: 'bseFinance000000001',
      ir: compiled,
      externalBindings: { MasterCustomer: prevBindings.entities.MasterCustomer! },
      fetch: mockProvisionFetch,
    });
    expect(createdTablesPayload.map((t) => t.name)).toEqual(['Invoice']);
    expect(JSON.stringify(createdTablesPayload)).toContain('"baseId":"bseMaster0000000001"');
    expect(provisionRes.bindings.entities.MasterCustomer?.ownership).toBe('external');

    // Next.js target emits QueryLibrary artifacts when ir.queryLibrary is non-empty
    const nextFiles = Teable.generateTargetArtifacts('nextjs', compiled, {
      bindings: prevBindings,
    });
    const qlFile = nextFiles.find((f) => f.path === 'lib/domain/query-library.ts');
    const qlClientFile = nextFiles.find((f) => f.path === 'lib/domain/query-library.client.ts');
    expect(qlFile?.content).toContain('monthly_revenue_trend');
    expect(qlFile?.content).toContain('qryMonthly000000001');
    expect(qlClientFile?.content).toContain('useMonthlyRevenueTrendLibraryQuery');

    // Contract summary highlights aggregate queries as ARRAY ([0]) and command hooks with exact UseEffectMutationResult keys
    const summary = Teable.emitDomainContractSummary(compiled);
    expect(summary).toContain('loadFinanceHomeData');
    expect(summary).toContain('AGGREGATE ARRAY');
    expect(summary).toContain('data.financeKpis[0]');
    expect(summary).toContain('useMarkPaid()');
    expect(summary).toContain(
      '{ execute(input), mutate(input), mutateAsync(input), isPending, error, data, reset }'
    );
    expect(summary).not.toContain('.run(');
    expect(summary).not.toContain('run(input)');
    expect(summary).toContain('useMonthlyRevenueTrendLibraryQuery');
  });

  it('enforces strict SeedRowInput<E> at TS compile time (TS2741 missing required/user, TS2353 typo, allows omitting read-only/computed/optional/boolean)', () => {
    const checker = Teable.createCachedDomainTypechecker();
    try {
      // 1. Valid seed omitting system/button/computed/optional/boolean fields compiles with 0 TS errors
      const validDiags = checker.checkSource(
        'virtual-seed-valid.ts',
        `
        import * as Schema from 'effect/Schema';
        import * as Teable from '@teable/v2-domain';

        const Account = Teable.Entity('Account', {
          name: Schema.NonEmptyString.pipe(Teable.primary),
          revenue: Schema.Number,
          active: Schema.Boolean,
          owner: Schema.optional(Schema.String.pipe(Teable.user())),
          createdAt: Teable.createdTime(),
          updatedAt: Teable.lastModifiedTime(),
          createdBy: Teable.createdBy(),
          updatedBy: Teable.lastModifiedBy(),
          seq: Teable.autoNumber(),
          triggerBtn: Teable.button({ label: 'Run' }),
        }).computed((f) => ({
          doubled: f.revenue.mul(2),
        }));

        export const seeds = Teable.Seed.dataset([
          Teable.Seed.entity(Account, [
            { $id: 'a1', name: 'Acme', revenue: 1000 },
          ]),
        ]);
      `
      );
      expect(validDiags).toEqual([]);

      // 2. Missing non-optional Teable.user() field -> TS2741
      const missingUserDiags = checker.checkSource(
        'virtual-seed-missing-user.ts',
        `
        import * as Schema from 'effect/Schema';
        import * as Teable from '@teable/v2-domain';

        const Account = Teable.Entity('Account', {
          name: Schema.NonEmptyString.pipe(Teable.primary),
          owner: Schema.String.pipe(Teable.user()),
        });

        export const seeds = Teable.Seed.entity(Account, [
          { $id: 'a1', name: 'Acme' },
        ]);
      `
      );
      expect(missingUserDiags.some((d) => d.code === 'TS2741' && d.message.includes('owner'))).toBe(
        true
      );

      // 3. Missing non-optional scalar field -> TS2741
      const missingScalarDiags = checker.checkSource(
        'virtual-seed-missing-scalar.ts',
        `
        import * as Schema from 'effect/Schema';
        import * as Teable from '@teable/v2-domain';

        const Account = Teable.Entity('Account', {
          name: Schema.NonEmptyString.pipe(Teable.primary),
          revenue: Schema.Number,
        });

        export const seeds = Teable.Seed.entity(Account, [
          { name: 'Acme' },
        ]);
      `
      );
      expect(
        missingScalarDiags.some((d) => d.code === 'TS2741' && d.message.includes('revenue'))
      ).toBe(true);

      // 4. Unknown typo field -> TS2353
      const typoDiags = checker.checkSource(
        'virtual-seed-typo.ts',
        `
        import * as Schema from 'effect/Schema';
        import * as Teable from '@teable/v2-domain';

        const Account = Teable.Entity('Account', {
          name: Schema.NonEmptyString.pipe(Teable.primary),
        });

        export const seeds = Teable.Seed.entity(Account, [
          { name: 'Acme', unknownTypoField: 42 },
        ]);
      `
      );
      expect(
        typoDiags.some((d) => d.code === 'TS2353' && d.message.includes('unknownTypoField'))
      ).toBe(true);
    } finally {
      checker.dispose();
    }
  }, 15_000);

  it('rejects missing notNull seed fields offline in compileDomainSync with SEED_MISSING_REQUIRED_FIELD and user hint', () => {
    const Team = Teable.Entity('Team', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      lead: Schema.String.pipe(Teable.user()),
      budget: Schema.Number,
      active: Schema.Boolean,
      createdAt: Teable.createdTime(),
      approveBtn: Teable.button({ label: 'Approve' }),
    });

    // Plain object Seed.dataset missing both `lead` (user) and `budget` (number)
    const badModel = Teable.Model('BadSeeds', {
      entities: [Team],
      seeds: Teable.Seed.dataset({
        Team: [{ name: 'Core' }],
      }),
    });

    let caught: unknown;
    try {
      Teable.compileDomainSync(badModel);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Teable.DomainCompileError);
    if (!(caught instanceof Teable.DomainCompileError)) throw caught;
    const missingLead = caught.diagnostics.find(
      (d) => d.code === 'SEED_MISSING_REQUIRED_FIELD' && d.path === 'Seeds.Team[0].lead'
    );
    const missingBudget = caught.diagnostics.find(
      (d) => d.code === 'SEED_MISSING_REQUIRED_FIELD' && d.path === 'Seeds.Team[0].budget'
    );
    expect(missingLead).toBeDefined();
    expect(missingLead?.message).toContain(
      "Wrap 'lead' in Schema.optional(Schema.String.pipe(Teable.user())) because workspace user IDs are unknown at seed time."
    );
    expect(missingBudget).toBeDefined();
    // Checkbox, readOnlySystemField, and button must NOT be flagged
    expect(caught.diagnostics.some((d) => d.path.endsWith('.active'))).toBe(false);
    expect(caught.diagnostics.some((d) => d.path.endsWith('.createdAt'))).toBe(false);
    expect(caught.diagnostics.some((d) => d.path.endsWith('.approveBtn'))).toBe(false);
  });

  it('supports PR #4353 nameFieldId and avatarFieldId in Auth.identity + emitAuthManifest and rejects unknown presentation fields', () => {
    const Member = Teable.Entity('Member', {
      email: Schema.String.pipe(Teable.primary),
      displayName: Schema.String,
      avatar: Schema.optional(Schema.String),
      role: Teable.select(['Admin', 'Member']),
    });

    const auth = Teable.Auth.identity({
      providers: ['emailOtp', 'teable'],
      profile: Member,
      emailField: 'email',
      roleField: 'role',
      nameField: Member.f.displayName,
      avatarField: 'avatar',
    });

    const model = Teable.Model('Pr4353LoginConfig', {
      entities: [Member],
      auth,
    });
    const compiled = Teable.compileDomainSync(model);
    expect(compiled.auth?.nameField).toBe('displayName');
    expect(compiled.auth?.avatarField).toBe('avatar');

    const bindings: Teable.DomainBindings = {
      modelName: 'Pr4353LoginConfig',
      entities: {
        Member: {
          tableId: 'tblMemberPr43530001',
          primaryFieldId: 'fldMemEmailPr435301',
          writeMode: 'open',
          fields: {
            email: 'fldMemEmailPr435301',
            displayName: 'fldMemNamePr4353002',
            avatar: 'fldMemAvatarPr43533',
            role: 'fldMemRolePr4353004',
          },
          fieldMeta: {},
          views: { Grid: 'viwMemPr4353000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const manifest = Teable.emitAuthManifest(compiled, bindings);
    expect(manifest.loginConfig).toEqual({
      enabled: true,
      userTableId: 'tblMemberPr43530001',
      emailFieldId: 'fldMemEmailPr435301',
      nameFieldId: 'fldMemNamePr4353002',
      avatarFieldId: 'fldMemAvatarPr43533',
      providers: [{ type: 'email-otp' }, { type: 'teable' }],
    });

    // Unknown nameField / avatarField emits AUTH_MISMATCH diagnostics
    const invalidPresentationAuth: unknown = Reflect.apply(Teable.Auth.identity, undefined, [
      {
        providers: ['emailOtp'],
        profile: Member,
        emailField: 'email',
        nameField: 'nonExistentName',
        avatarField: 'nonExistentAvatar',
      },
    ]);
    const badModelInput: unknown = Reflect.apply(Teable.Model, undefined, [
      'BadPresentationAuth',
      {
        entities: [Member],
        auth: invalidPresentationAuth,
      },
    ]);
    let caught: unknown;
    try {
      Reflect.apply(Teable.compileDomainSync, undefined, [badModelInput]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Teable.DomainCompileError);
    if (!(caught instanceof Teable.DomainCompileError)) throw caught;
    const diags = caught.diagnostics;
    expect(diags.some((d) => d.code === 'AUTH_MISMATCH' && d.message.includes('nameField'))).toBe(
      true
    );
    expect(diags.some((d) => d.code === 'AUTH_MISMATCH' && d.message.includes('avatarField'))).toBe(
      true
    );
  });

  it('supports PR #4353 opaque aps_/apv_ sessions, runtime headers, and anonymous public query fallback in generated Next.js artifacts', async () => {
    const Member = Teable.Entity('Member', {
      email: Schema.String.pipe(Teable.primary),
      displayName: Schema.String,
      role: Teable.select(['Admin', 'Member']),
      department: Schema.String,
    });
    const ListingCategory = Teable.select(['SaaS', 'Hardware']);
    const Listing = Teable.Entity('Listing', {
      title: Schema.String.pipe(Teable.primary),
      category: ListingCategory,
      price: Schema.Number,
      published: Schema.Boolean,
    });

    const AppAuth = Teable.Auth.identity({
      providers: ['emailOtp'],
      profile: Member,
      emailField: 'email',
      roleField: 'role',
      nameField: 'displayName',
    });

    const listPublicListings = Teable.Query.records('listPublicListings', {
      from: Listing,
      auth: Teable.Auth.public(),
      input: Schema.Struct({
        category: Schema.optional(ListingCategory),
      }),
      select: (f) => [f.title, f.category, f.price, f.published],
      where: (f, _e, p) => [f.published.eq(true), f.category.eq(p.category)],
      sort: (f) => [{ field: f.price, order: 'desc' }],
      limit: 2,
    });

    const publicCatalogSummary = Teable.Query.aggregate('publicCatalogSummary', {
      from: Listing,
      auth: Teable.Auth.public(),
      where: (f) => [f.published.eq(true)],
      groupBy: (f) => [f.category],
      metrics: (f) => ({
        totalCount: Teable.count(),
        totalPrice: f.price.sum(),
        avgPrice: f.price.avg(),
        minPrice: f.price.min(),
        maxPrice: f.price.max(),
      }),
    });

    const listPrivateListings = Teable.Query.records('listPrivateListings', {
      from: Listing,
      auth: Teable.Auth.required(AppAuth),
      select: (f) => [f.title, f.price],
    });

    const createListing = Teable.Command.create('createListing', {
      target: Listing,
      auth: Teable.Auth.required(AppAuth),
    });

    const model = Teable.Model('Pr4353Portal', {
      entities: [Member, Listing],
      auth: AppAuth,
      queries: [listPublicListings, publicCatalogSummary, listPrivateListings],
      commands: [createListing],
      pages: [
        Teable.Page('CatalogPage', {
          route: '/',
          auth: Teable.Auth.public(),
          queries: {
            listings: listPublicListings,
            summary: publicCatalogSummary,
          },
        }),
        Teable.Page('AdminPage', {
          route: '/admin',
          auth: Teable.Auth.required(AppAuth),
          queries: {
            privateListings: listPrivateListings,
          },
        }),
      ],
    });

    const compiled = Teable.compileDomainSync(model);
    const bindings: Teable.DomainBindings = {
      modelName: 'Pr4353Portal',
      entities: {
        Member: {
          tableId: 'tblMemberPortal0001',
          primaryFieldId: 'fldMemEmail00000001',
          writeMode: 'open',
          fields: {
            email: 'fldMemEmail00000001',
            displayName: 'fldMemName000000002',
            role: 'fldMemRole000000003',
            department: 'fldMemDept000000004',
          },
          fieldMeta: {
            email: { type: 'singleLineText' },
            displayName: { type: 'singleLineText' },
            role: { type: 'singleSelect' },
            department: { type: 'singleLineText' },
          },
          views: { Grid: 'viwMemPortal0000001' },
        },
        Listing: {
          tableId: 'tblListingPortal001',
          primaryFieldId: 'fldListTitle0000001',
          writeMode: 'open',
          fields: {
            title: 'fldListTitle0000001',
            category: 'fldListCategory0002',
            price: 'fldListPrice0000003',
            published: 'fldListPublished004',
          },
          fieldMeta: {
            title: { type: 'singleLineText' },
            category: { type: 'singleSelect' },
            price: { type: 'number' },
            published: { type: 'checkbox' },
          },
          views: { Grid: 'viwListPortal000001' },
        },
      },
      queries: {
        listPublicListings: 'listPublicListings',
        publicCatalogSummary: 'publicCatalogSummary',
        listPrivateListings: 'listPrivateListings',
      },
      workflows: {},
      routines: {},
    };

    const nextFiles = Teable.generateTargetArtifacts('nextjs', compiled, { bindings });

    let cookieToken: string | undefined;
    const redirectCalls: string[] = [];
    const { coreBridgeMod, domainRuntimeMod, authMod, rbMod } = loadNextGeneratedModules(
      nextFiles,
      {
        getCookieToken: () => cookieToken,
        onRedirect: (url) => {
          redirectCalls.push(url);
        },
      }
    );

    const resolveSession = async (): Promise<Record<string, unknown> | null> => {
      const res = await Promise.resolve(getExportFn(authMod, 'resolveDomainAuthSession')());
      return isPlainRec(res) ? res : null;
    };
    const signToken = async (s: Record<string, unknown>, secret?: string): Promise<string> => {
      const res = await Promise.resolve(getExportFn(authMod, 'signDomainSessionToken')(s, secret));
      return typeof res === 'string' ? res : '';
    };
    const createBridge = (cfg: Record<string, unknown>): BridgeClient =>
      wrapBridgeClient(getExportFn(rbMod, 'createRemoteTeableBridge')(cfg));
    const buildRemoteHeaders = (opts: {
      readonly token?: string;
      readonly sessionToken?: string;
      readonly json?: boolean;
      readonly extraHeaders?: Readonly<Record<string, string>>;
    }): Record<string, string> => {
      const res = getExportFn(coreBridgeMod, 'buildRemoteHeaders')(opts);
      const out: Record<string, string> = {};
      if (isPlainRec(res)) {
        for (const [k, v] of Object.entries(res)) {
          if (typeof v === 'string') out[k] = v;
        }
      }
      return out;
    };

    const prevEnv = { ...process.env };
    const prevFetch = globalThis.fetch;
    try {
      process.env.TEABLE_API_URL = 'https://platform.example.test';
      process.env.TEABLE_BASE_ID = 'bsePr4353';
      process.env.TEABLE_APP_ID = 'appPr4353';
      process.env.TEABLE_APP_TOKEN = 'app_secret_token';
      process.env.NODE_ENV = 'development';
      delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;

      // 1. Opaque aps_ session resolves via /auth/validate-session, sends x-teable-app-environment,
      //    preserves PR #4353 metadata, and hydrates full profile record by session.recordId
      const opaqueToken = `aps_${'a'.repeat(43)}`;
      cookieToken = opaqueToken;
      const authRequests: Array<{ url: string; headers: Record<string, string> }> = [];
      const apsFetch: typeof fetch = async (input, init) => {
        const headers = toHeaderRecord(init?.headers);
        authRequests.push({ url: String(input), headers });
        if (String(input).includes('/auth/validate-session')) {
          return new Response(
            JSON.stringify({
              user: {
                id: 'apu_principal_01',
                email: 'alice@acme.test',
                profile: { name: 'Alice Display', provider: 'email-otp' },
              },
              session: {
                principalId: 'apu_principal_01',
                recordId: 'recMemberAlice01',
                identityId: 'aid_email_01',
                provider: 'email-otp',
                sessionId: 'ses_opaque_01',
                expiresTime: Date.now() + 60_000,
              },
            }),
            { status: 200 }
          );
        }
        if (String(input).includes('/api/table/tblMemberPortal0001/record/recMemberAlice01')) {
          return new Response(
            JSON.stringify({
              id: 'recMemberAlice01',
              fields: {
                fldMemEmail00000001: 'alice@acme.test',
                fldMemName000000002: 'Alice Display',
                fldMemRole000000003: 'Admin',
                fldMemDept000000004: 'Platform',
              },
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      };
      globalThis.fetch = apsFetch;

      const apsSession = await resolveSession();
      expect(apsSession).toEqual({
        userId: 'apu_principal_01',
        email: 'alice@acme.test',
        roles: ['Admin'],
        profile: {
          email: 'alice@acme.test',
          displayName: 'Alice Display',
          role: 'Admin',
          department: 'Platform',
          principalId: 'apu_principal_01',
          recordId: 'recMemberAlice01',
          identityId: 'aid_email_01',
          provider: 'email-otp',
          sessionId: 'ses_opaque_01',
        },
      });
      expect(authRequests[0]?.headers['x-teable-app-environment']).toBe('development');
      expect(authRequests[0]?.headers['x-teable-app-session']).toBeUndefined();
      expect(authRequests[1]?.url).toContain('/record/recMemberAlice01');
      expect(authRequests[1]?.headers['x-teable-app-environment']).toBe('development');
      expect(authRequests[1]?.headers['x-teable-app-session']).toBe(opaqueToken);

      // 2. Preview apv_ token marks isPreview: true and sets sessionId from preview
      cookieToken = `apv_${'p'.repeat(43)}`;
      const previewFetch: typeof fetch = async (input) => {
        if (String(input).includes('/auth/validate-session')) {
          return new Response(
            JSON.stringify({
              user: { id: 'recPreviewUser', email: '' },
              preview: { sessionId: 'prv_01', expiresTime: Date.now() + 60_000 },
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      };
      globalThis.fetch = previewFetch;
      const previewSession = await resolveSession();
      expect(previewSession).toEqual({
        userId: 'recPreviewUser',
        email: '',
        roles: [],
        profile: {
          sessionId: 'prv_01',
          isPreview: true,
        },
      });

      // 3. Offline mode fails closed on opaque aps_ tokens (cannot verify locally)
      process.env.DOMAIN_AUTH_OFFLINE_VERIFY = '1';
      cookieToken = opaqueToken;
      expect(await resolveSession()).toBeNull();
      delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;

      // 4. buildRemoteHeaders preserves Authorization Bearer app token AND forwards Cookie +
      //    X-Teable-App-Session + x-teable-app-environment for opaque aps_/apv_ tokens
      expect(buildRemoteHeaders({ token: 'tok', sessionToken: opaqueToken })).toEqual({
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok',
        Cookie: `teable_app_session=${opaqueToken}`,
        'X-Teable-App-Session': opaqueToken,
        'x-teable-app-environment': 'development',
      });
      expect(buildRemoteHeaders({ token: 'tok' })).toEqual({
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok',
      });
      const legacyJwt = await signToken({ userId: 'recM1', roles: ['Member'] });
      expect(buildRemoteHeaders({ token: 'tok', sessionToken: legacyJwt })).toEqual({
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${legacyJwt}`,
      });

      // 5. Anonymous public query fallback when POST /api/v2/queries/execute returns 401
      const tableRecords = [
        {
          id: 'recL1',
          fields: {
            fldListTitle0000001: 'Alpha SaaS',
            fldListCategory0002: 'SaaS',
            fldListPrice0000003: 100,
            fldListPublished004: true,
          },
        },
        {
          id: 'recL2',
          fields: {
            fldListTitle0000001: 'Beta SaaS',
            fldListCategory0002: 'SaaS',
            fldListPrice0000003: 300,
            fldListPublished004: true,
          },
        },
        {
          id: 'recL3',
          fields: {
            fldListTitle0000001: 'Draft SaaS',
            fldListCategory0002: 'SaaS',
            fldListPrice0000003: 999,
            fldListPublished004: false,
          },
        },
        {
          id: 'recL4',
          fields: {
            fldListTitle0000001: 'Gamma HW',
            fldListCategory0002: 'Hardware',
            fldListPrice0000003: 250,
            fldListPublished004: true,
          },
        },
      ];

      cookieToken = undefined;
      const capturedBridgeCalls: Array<{
        method: string;
        url: string;
        headers: Record<string, string>;
      }> = [];
      const fallbackFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = toHeaderRecord(init?.headers);
        capturedBridgeCalls.push({ method, url, headers });
        if (url.includes('/api/v2/queries/execute')) {
          return new Response(
            JSON.stringify({ code: 'APP_HOST_MISSING_SESSION', message: 'App session required' }),
            { status: 401 }
          );
        }
        if (url.includes('/api/table/tblListingPortal001/record?fieldKeyType=id&take=1000')) {
          return new Response(JSON.stringify({ records: tableRecords }), { status: 200 });
        }
        if (method === 'POST' && url.includes('/api/table/tblListingPortal001/record')) {
          return new Response(
            JSON.stringify({
              records: [
                {
                  id: 'recCreated1',
                  fields: {
                    fldListTitle0000001: 'New Listing',
                    fldListCategory0002: 'SaaS',
                    fldListPrice0000003: 50,
                    fldListPublished004: true,
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response('unexpected', { status: 500 });
      };

      const bridge = createBridge({
        endpoint: 'https://teable.test',
        token: 'tok_app',
        fetch: fallbackFetch,
      });

      // 5a. Public records query with optional param omitted -> filters published=true, sorts price desc, limits to 2
      const topListings = await bridge.executeQuery('listPublicListings', {});
      expect(topListings).toEqual([
        { id: 'recL2', title: 'Beta SaaS', category: 'SaaS', price: 300, published: true },
        { id: 'recL4', title: 'Gamma HW', category: 'Hardware', price: 250, published: true },
      ]);
      expect(capturedBridgeCalls[0]?.headers['Authorization']).toBe('Bearer tok_app');
      expect(capturedBridgeCalls[0]?.headers['X-Teable-App-Session']).toBeUndefined();
      expect(capturedBridgeCalls[1]?.method).toBe('GET');

      // 5b. Public records query with category param provided
      const saasListings = await bridge.executeQuery('listPublicListings', { category: 'SaaS' });
      expect(saasListings).toEqual([
        { id: 'recL2', title: 'Beta SaaS', category: 'SaaS', price: 300, published: true },
        { id: 'recL1', title: 'Alpha SaaS', category: 'SaaS', price: 100, published: true },
      ]);

      // 5c. Public aggregate query with groupBy + count/sum/avg/min/max
      const summaryRows = [...(await bridge.executeQuery('publicCatalogSummary', {}))].sort(
        (a, b) => String(a.category).localeCompare(String(b.category))
      );
      expect(summaryRows).toEqual([
        {
          category: 'Hardware',
          totalCount: 1,
          totalPrice: 250,
          avgPrice: 250,
          minPrice: 250,
          maxPrice: 250,
        },
        {
          category: 'SaaS',
          totalCount: 2,
          totalPrice: 400,
          avgPrice: 200,
          minPrice: 100,
          maxPrice: 300,
        },
      ]);

      // 5d. Protected query does NOT fall back on HTTP 401 (rethrows 401)
      await expect(
        bridge.executeQuery('listPrivateListings', {}, { userId: 'recM1', roles: ['Member'] })
      ).rejects.toMatchObject({ _tag: 'Unauthorized', status: 401, code: 'UNAUTHORIZED' });

      // 5e. Authenticated caller with opaque aps_ session forwards Authorization + X-Teable-App-Session +
      //     x-teable-app-environment and does NOT fall back on 401
      cookieToken = opaqueToken;
      const beforeAuthLen = capturedBridgeCalls.length;
      await expect(bridge.executeQuery('listPublicListings', {})).rejects.toMatchObject({
        _tag: 'Unauthorized',
        status: 401,
        code: 'UNAUTHORIZED',
      });
      expect(capturedBridgeCalls[beforeAuthLen]?.headers['Authorization']).toBe('Bearer tok_app');
      expect(capturedBridgeCalls[beforeAuthLen]?.headers['X-Teable-App-Session']).toBe(opaqueToken);
      expect(capturedBridgeCalls[beforeAuthLen]?.headers['x-teable-app-environment']).toBe(
        'development'
      );
      expect(capturedBridgeCalls).toHaveLength(beforeAuthLen + 1);

      // 5e-cmd. Authenticated executeCommand with opaque aps_ session also keeps Authorization + X-Teable-App-Session
      const beforeCmdLen = capturedBridgeCalls.length;
      await bridge.executeCommand(
        'createListing',
        { title: 'New Listing', category: 'SaaS', price: 50, published: true },
        { userId: 'recM1', roles: ['Member'] }
      );
      expect(capturedBridgeCalls[beforeCmdLen]?.method).toBe('POST');
      expect(capturedBridgeCalls[beforeCmdLen]?.headers['Authorization']).toBe('Bearer tok_app');
      expect(capturedBridgeCalls[beforeCmdLen]?.headers['X-Teable-App-Session']).toBe(opaqueToken);
      expect(capturedBridgeCalls[beforeCmdLen]?.headers['x-teable-app-environment']).toBe(
        'development'
      );

      // 5f. Platform-disabled login (NEXT_PUBLIC_AUTH_PROVIDERS="") bypasses auth, whereas unset or non-empty enforces it
      const isPlatformAuthDisabled = () =>
        getExportFn(domainRuntimeMod, 'isPlatformAuthDisabled')() === true;
      const requirePageAuth = async (pageName: string): Promise<Record<string, unknown> | null> => {
        const res = await Promise.resolve(getExportFn(authMod, 'requirePageAuth')(pageName));
        return isPlainRec(res) ? res : null;
      };
      const requireDomainAccess = async (
        b: unknown,
        g: { readonly mode: string; readonly roles: ReadonlyArray<string> }
      ): Promise<Record<string, unknown> | null> => {
        const res = await Promise.resolve(
          getExportFn(domainRuntimeMod, 'requireDomainAccess')(b, g)
        );
        return isPlainRec(res) ? res : null;
      };

      cookieToken = undefined;
      delete process.env.NEXT_PUBLIC_AUTH_PROVIDERS;
      expect(isPlatformAuthDisabled()).toBe(false);
      await expect(requirePageAuth('AdminPage')).rejects.toThrow(
        'NEXT_REDIRECT:/login?from=%2Fadmin'
      );
      await expect(
        requireDomainAccess(bridge.raw, { mode: 'authenticated', roles: [] })
      ).rejects.toMatchObject({
        _tag: 'Unauthorized',
      });

      process.env.NEXT_PUBLIC_AUTH_PROVIDERS = 'teable';
      expect(isPlatformAuthDisabled()).toBe(false);
      await expect(requirePageAuth('AdminPage')).rejects.toThrow(
        'NEXT_REDIRECT:/login?from=%2Fadmin'
      );

      process.env.NEXT_PUBLIC_AUTH_PROVIDERS = '';
      expect(isPlatformAuthDisabled()).toBe(true);
      const beforeDisabledRedirectCount = redirectCalls.length;
      expect(await requirePageAuth('AdminPage')).toBeNull();
      expect(redirectCalls).toHaveLength(beforeDisabledRedirectCount);
      expect(
        await requireDomainAccess(bridge.raw, { mode: 'authenticated', roles: [] })
      ).toBeNull();
      expect(await bridge.executeQuery('listPrivateListings', {})).toHaveLength(
        tableRecords.length
      );
    } finally {
      globalThis.fetch = prevFetch;
      for (const key of [
        'TEABLE_API_URL',
        'TEABLE_BASE_ID',
        'TEABLE_APP_ID',
        'TEABLE_APP_TOKEN',
        'DOMAIN_AUTH_OFFLINE_VERIFY',
        'NEXT_PUBLIC_AUTH_PROVIDERS',
        'NODE_ENV',
      ]) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
    }
  }, 15_000);

  it('auto-relaxes physical notNull on non-email columns of open/domain Auth.identity profile tables while keeping existing-only and IR intact', async () => {
    const buildModelForMode = (mode?: 'open' | 'domain' | 'existing-only') => {
      const TeamMember = Teable.Entity('TeamMember', {
        email: Schema.NonEmptyString.pipe(Teable.primary),
        name: Schema.NonEmptyString,
        role: Teable.select(['Admin', 'Member']),
        region: Schema.NonEmptyString,
        active: Schema.Boolean,
      });
      const Order = Teable.Entity('Order', {
        code: Schema.NonEmptyString.pipe(Teable.primary),
        title: Schema.NonEmptyString,
      });
      const auth = Teable.Auth.identity({
        providers: ['emailOtp', 'teable'],
        profile: TeamMember,
        emailField: 'email',
        roleField: 'role',
        nameField: 'name',
        ...(mode
          ? {
              access: mode === 'domain' ? { mode: 'domain', domains: ['acme.test'] } : { mode },
            }
          : {}),
      });
      return Teable.compileDomainSync(
        Teable.Model(`AuthRelax_${mode ?? 'default'}`, {
          entities: [TeamMember, Order],
          auth,
        })
      );
    };

    const getTableFields = (ir: Teable.CompiledDomainIR, entityName: string) => {
      const preAlloc = preAllocateDomainIds(ir);
      const tables = buildPhaseACreateTablesInput(ir, preAlloc, undefined, {
        inlineComputed: true,
      });
      const table = tables.find((t) => t.name === entityName)!;
      const entries: Array<[string, Record<string, unknown>]> = [];
      for (const f of table.fields ?? []) {
        if (isPlainRec(f)) {
          entries.push([String(f.name), f]);
        }
      }
      return Object.fromEntries(entries);
    };

    // 1. Default (open) & explicit open & domain access modes omit physical notNull on non-email profile fields
    for (const mode of [undefined, 'open', 'domain'] as const) {
      const ir = buildModelForMode(mode);
      const memberIr = ir.entities.find((e) => e.name === 'TeamMember')!;
      // Domain IR retains logical notNull=true (SeedRowInput & offline validation remain untouched)
      expect(memberIr.fields.find((f) => f.logicalName === 'name')?.notNull).toBe(true);
      expect(memberIr.fields.find((f) => f.logicalName === 'region')?.notNull).toBe(true);
      expect(memberIr.fields.find((f) => f.logicalName === 'role')?.notNull).toBe(true);

      expect(
        shouldOmitPhysicalNotNull(
          memberIr.fields.find((f) => f.logicalName === 'email')!,
          'TeamMember',
          ir.auth
        )
      ).toBe(false);
      expect(
        shouldOmitPhysicalNotNull(
          memberIr.fields.find((f) => f.logicalName === 'name')!,
          'TeamMember',
          ir.auth
        )
      ).toBe(true);

      const memberFields = getTableFields(ir, 'TeamMember');
      expect(memberFields.name?.notNull).toBeUndefined();
      expect(memberFields.role?.notNull).toBeUndefined();
      expect(memberFields.region?.notNull).toBeUndefined();
      expect(memberFields.active?.notNull).toBeUndefined();

      // Non-profile entities (Order) still keep physical notNull: true
      const orderFields = getTableFields(ir, 'Order');
      expect(orderFields.title?.notNull).toBe(true);

      // Single-field & convert helpers respect omitNotNull too
      const regionIr = memberIr.fields.find((f) => f.logicalName === 'region')!;
      const single = toBaseFieldInput(
        regionIr,
        'fldRegion000000001',
        { region: 'fldRegion000000001' },
        new Map(),
        undefined,
        undefined,
        { omitNotNull: shouldOmitPhysicalNotNull(regionIr, 'TeamMember', ir.auth) }
      );
      expect(single ? Reflect.get(single, 'notNull') : undefined).toBeUndefined();

      const converted = toConvertFieldPayload(
        regionIr,
        {
          tableId: 'tblMem000000000001',
          primaryFieldId: 'fldEmail0000000001',
          writeMode: 'open',
          fields: { region: 'fldRegion000000001' },
          fieldMeta: {},
          views: {},
        },
        new Map(),
        { omitNotNull: shouldOmitPhysicalNotNull(regionIr, 'TeamMember', ir.auth) }
      );
      expect(converted.notNull).toBeUndefined();
    }

    // 2. existing-only mode KEEPS physical notNull: true on non-email profile fields
    const existingOnlyIr = buildModelForMode('existing-only');
    const existingMemberFields = getTableFields(existingOnlyIr, 'TeamMember');
    expect(existingMemberFields.name?.notNull).toBe(true);
    expect(existingMemberFields.role?.notNull).toBe(true);
    expect(existingMemberFields.region?.notNull).toBe(true);

    // 3. Non-primary emailField on open profile keeps physical notNull: true while other non-email fields relax
    const CustomEmailMember = Teable.Entity('CustomEmailMember', {
      displayName: Schema.NonEmptyString.pipe(Teable.primary),
      workEmail: Schema.NonEmptyString,
      department: Schema.NonEmptyString,
    });
    const customEmailIr = Teable.compileDomainSync(
      Teable.Model('CustomEmailAuth', {
        entities: [CustomEmailMember],
        auth: Teable.Auth.identity({
          providers: ['teable'],
          profile: CustomEmailMember,
          emailField: 'workEmail',
          nameField: 'displayName',
          access: { mode: 'open' },
        }),
      })
    );
    const customFields = getTableFields(customEmailIr, 'CustomEmailMember');
    expect(customFields.workEmail?.notNull).toBe(true);
    expect(customFields.department?.notNull).toBeUndefined();
  });

  it('hydrates role and boolean active from remote profile table even when validate-session user.profile returns presentation fields', async () => {
    const TeamMember = Teable.Entity('TeamMember', {
      email: Schema.String.pipe(Teable.primary),
      name: Schema.String,
      role: Teable.select(['Admin', 'Member']),
      active: Schema.Boolean,
    });
    const AppAuth = Teable.Auth.identity({
      providers: ['teable'],
      profile: TeamMember,
      emailField: 'email',
      roleField: 'role',
      nameField: 'name',
    });
    const compiled = Teable.compileDomainSync(
      Teable.Model('HydratePresentationTest', {
        entities: [TeamMember],
        auth: AppAuth,
      })
    );
    const bindings: Teable.DomainBindings = {
      modelName: 'HydratePresentationTest',
      entities: {
        TeamMember: {
          tableId: 'tblTeamHydrate0001',
          primaryFieldId: 'fldTeamEmail000001',
          writeMode: 'open',
          fields: {
            email: 'fldTeamEmail000001',
            name: 'fldTeamName0000002',
            role: 'fldTeamRole0000003',
            active: 'fldTeamActive00004',
          },
          fieldMeta: {
            email: { type: 'singleLineText' },
            name: { type: 'singleLineText' },
            role: { type: 'singleSelect' },
            active: { type: 'checkbox' },
          },
          views: { Grid: 'viwTeamHydrate0001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const nextFiles = Teable.generateTargetArtifacts('nextjs', compiled, { bindings });
    let cookieToken: string | undefined;
    const { authMod } = loadNextGeneratedModules(nextFiles, {
      getCookieToken: () => cookieToken,
    });
    const resolveSession = async (): Promise<Record<string, unknown> | null> => {
      const res = await Promise.resolve(getExportFn(authMod, 'resolveDomainAuthSession')());
      return isPlainRec(res) ? res : null;
    };

    const prevEnv = { ...process.env };
    const prevFetch = globalThis.fetch;
    try {
      process.env.TEABLE_API_URL = 'https://platform.example.test';
      process.env.TEABLE_BASE_ID = 'bseHydrate01';
      process.env.TEABLE_APP_ID = 'appHydrate01';
      process.env.TEABLE_APP_TOKEN = 'app_tok_hydrate';
      process.env.NODE_ENV = 'production';
      delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;

      // Case A: PR #4353 opaque aps_ session with session.recordId and presentation-only user.profile
      cookieToken = `aps_${'b'.repeat(43)}`;
      const caseAFetch: typeof fetch = async (input) => {
        if (String(input).includes('/auth/validate-session')) {
          return new Response(
            JSON.stringify({
              user: {
                id: 'apu_principal_teable',
                email: 'alice@acme.test',
                profile: { name: 'Alice', provider: 'teable' },
              },
              session: {
                principalId: 'apu_principal_teable',
                recordId: 'recTeamAlice001',
                identityId: 'aid_teable_01',
                provider: 'teable',
                sessionId: 'ses_teable_01',
                expiresTime: Date.now() + 60_000,
              },
            }),
            { status: 200 }
          );
        }
        if (String(input).includes('/api/table/tblTeamHydrate0001/record/recTeamAlice001')) {
          return new Response(
            JSON.stringify({
              id: 'recTeamAlice001',
              fields: {
                fldTeamEmail000001: 'alice@acme.test',
                fldTeamName0000002: 'Alice',
                fldTeamRole0000003: 'Admin',
                fldTeamActive00004: true,
              },
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      };
      globalThis.fetch = caseAFetch;

      const hydratedByRecordId = await resolveSession();
      expect(hydratedByRecordId).toEqual({
        userId: 'apu_principal_teable',
        email: 'alice@acme.test',
        roles: ['Admin'],
        profile: {
          email: 'alice@acme.test',
          name: 'Alice',
          role: 'Admin',
          active: true,
          principalId: 'apu_principal_teable',
          recordId: 'recTeamAlice001',
          identityId: 'aid_teable_01',
          provider: 'teable',
          sessionId: 'ses_teable_01',
        },
      });

      // Case B: validate-session without session.recordId falls back to session.userId for remote hydration
      const caseBFetch: typeof fetch = async (input) => {
        if (String(input).includes('/auth/validate-session')) {
          return new Response(
            JSON.stringify({
              user: {
                id: 'recTeamAlice001',
                email: 'alice@acme.test',
                profile: { name: 'Alice', provider: 'teable' },
              },
            }),
            { status: 200 }
          );
        }
        if (String(input).includes('/api/table/tblTeamHydrate0001/record/recTeamAlice001')) {
          return new Response(
            JSON.stringify({
              id: 'recTeamAlice001',
              fields: {
                fldTeamEmail000001: 'alice@acme.test',
                fldTeamName0000002: 'Alice',
                fldTeamRole0000003: 'Admin',
                fldTeamActive00004: true,
              },
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      };
      globalThis.fetch = caseBFetch;

      const hydratedByUserId = await resolveSession();
      expect(hydratedByUserId).toEqual({
        userId: 'recTeamAlice001',
        email: 'alice@acme.test',
        roles: ['Admin'],
        profile: {
          email: 'alice@acme.test',
          name: 'Alice',
          role: 'Admin',
          active: true,
        },
      });
    } finally {
      globalThis.fetch = prevFetch;
      for (const key of [
        'TEABLE_API_URL',
        'TEABLE_BASE_ID',
        'TEABLE_APP_ID',
        'TEABLE_APP_TOKEN',
        'DOMAIN_AUTH_OFFLINE_VERIFY',
        'NODE_ENV',
      ]) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
    }
  });

  it('wires Wave B Alchemy-DDD (invariants, Rejection, Command.transition, Policy.on, Saga.define, Story.define) through assembleModel, compileDomainSync, runDomainStories, and Next.js remote-bridge', async () => {
    const InvalidDateRange = Teable.Rejection.define(
      'InvalidDateRange',
      { field: Schema.optional(Schema.String) },
      { httpStatus: 422, message: 'endDate must be on or after startDate' }
    );

    const Sprint = Teable.Entity(
      'Sprint',
      {
        name: Schema.NonEmptyString.pipe(Teable.primary),
        status: Teable.select(['Draft', 'Active', 'Closed']),
        startDate: Schema.String,
        endDate: Schema.String,
      },
      {
        invariants: (f) => [
          Teable.Invariant.compare(f.endDate, 'gte', f.startDate, {
            name: 'valid_date_window',
            rejection: InvalidDateRange,
            message: 'endDate must be on or after startDate',
          }),
        ],
      }
    );

    const SprintIdSchema = Teable.id(Sprint);
    const AuditEntry = Teable.Entity('AuditEntry', {
      summary: Schema.NonEmptyString.pipe(Teable.primary),
      sprintId: SprintIdSchema,
    });

    const createSprint = Teable.Command.create('createSprint', {
      target: Sprint,
      input: Schema.Struct({
        name: Schema.NonEmptyString,
        status: Schema.String,
        startDate: Schema.String,
        endDate: Schema.String,
      }),
      rejects: [InvalidDateRange],
    });

    const activateSprint = Teable.Command.transition('activateSprint', {
      target: Sprint,
      field: 'status',
      from: ['Draft'],
      to: 'Active',
    });

    const createAudit = Teable.Command.create('createAudit', {
      target: AuditEntry,
      input: Schema.Struct({
        summary: Schema.String,
        sprintId: SprintIdSchema,
      }),
    });

    const onSprintActivated = Teable.Event.recordUpdated('SprintActivated', Sprint, {
      watch: (f) => [f.status],
      filter: (f) => [f.status.eq('Active')],
    });

    const auditActivationPolicy = Teable.Policy.on('RecordSprintActivation', {
      event: onSprintActivated,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.dispatch(createAudit, {
            summary: ctx.trigger.name,
            sprintId: ctx.trigger.id,
          });
        }),
    });

    const launchSprintSaga = Teable.Saga.define('launchSprint', {
      input: Schema.Struct({ sprintId: SprintIdSchema }),
      rejects: [InvalidDateRange],
      steps: [
        {
          name: 'activate',
          execute: (_ctx, input) => Effect.succeed({ activatedId: input.sprintId }),
          compensate: () => Effect.void,
        },
      ],
    });

    const listSprints = Teable.Query.records('listSprints', {
      from: Sprint,
      select: (f) => [f.name, f.status, f.startDate, f.endDate],
    });

    const sprintStory = Teable.Story.define('Sprint lifecycle enforces invariants and FSM')
      .given(
        Teable.Seed.dataset([
          Teable.Seed.entity(Sprint, [
            {
              $id: 'spr_1',
              name: 'Sprint 1',
              status: 'Draft',
              startDate: '2026-06-01',
              endDate: '2026-06-14',
            },
          ]),
        ])
      )
      .when(createSprint, {
        name: 'Bad Sprint',
        status: 'Draft',
        startDate: '2026-06-20',
        endDate: '2026-06-10',
      })
      .expectReject('InvalidDateRange')
      .when(activateSprint, { id: '$spr_1' })
      .expectOk()
      .expectRecord(Sprint, (rec) => rec.status === 'Active')
      .when(activateSprint, { id: '$spr_1' })
      .expectReject('InvalidTransition');

    // 1. assembleModel collects invariants, transition, Policy.on, Saga.define, Rejection.define, Story.define
    const model = Teable.assembleModel('AlchemySprintApp', [
      {
        InvalidDateRange,
        Sprint,
        AuditEntry,
        createSprint,
        activateSprint,
        createAudit,
        onSprintActivated,
        auditActivationPolicy,
        launchSprintSaga,
        listSprints,
        sprintStory,
      },
    ]);

    expect(model.policies?.length).toBe(1);
    expect(model.sagas?.length).toBe(1);
    expect(model.rejections?.length).toBe(1);
    expect(model.stories?.length).toBe(1);

    const compiled = Teable.compileDomainSync(model);
    expect(compiled.entities.find((e) => e.name === 'Sprint')?.invariants).toEqual([
      {
        name: 'valid_date_window',
        message: 'endDate must be on or after startDate',
        rejectionTag: 'InvalidDateRange',
        httpStatus: 422,
        fields: ['endDate', 'startDate'],
        compare: { fieldA: 'endDate', op: 'gte', fieldB: 'startDate' },
      },
    ]);
    expect(compiled.commands.find((c) => c.name === 'activateSprint')?.transition).toEqual({
      commandName: 'activateSprint',
      entity: 'Sprint',
      field: 'status',
      from: ['Draft'],
      to: 'Active',
    });
    expect(compiled.rejections?.map((r) => r.tag)).toContain('InvalidDateRange');
    expect(compiled.policies?.map((p) => p.name)).toEqual(['RecordSprintActivation']);
    expect(compiled.workflows.map((w) => w.name)).toContain('RecordSprintActivation');
    expect(compiled.sagas?.map((s) => s.name)).toEqual(['launchSprint']);

    const boundaries = Teable.classifyDomainReadWriteBoundaries(compiled);
    expect(boundaries.policies.map((p) => p.name)).toContain('RecordSprintActivation');

    // 2. Offline seed violating entity invariant emits SEED_INVARIANT_VIOLATION
    const badSeedModel = Teable.Model('BadInvariantSeeds', {
      entities: [Sprint],
      seeds: Teable.Seed.dataset([
        Teable.Seed.entity(Sprint, [
          {
            name: 'Broken Window',
            status: 'Draft',
            startDate: '2026-07-15',
            endDate: '2026-07-01',
          },
        ]),
      ]),
    });
    let seedErr: unknown;
    try {
      Teable.compileDomainSync(badSeedModel);
    } catch (err) {
      seedErr = err;
    }
    expect(seedErr).toBeInstanceOf(Teable.DomainCompileError);
    if (!(seedErr instanceof Teable.DomainCompileError)) throw seedErr;
    expect(
      seedErr.diagnostics.some(
        (d) =>
          d.code === 'SEED_INVARIANT_VIOLATION' &&
          d.path === 'Seeds.Sprint[0].valid_date_window' &&
          d.message.includes('InvalidDateRange')
      )
    ).toBe(true);

    // 3. runDomainStories enforces entity invariants + FSM transitions through top-level Teable exports
    const storyRes = await Teable.runDomainStories(model, [sprintStory]);
    expect(storyRes.passed).toBe(1);
    expect(storyRes.failed).toBe(0);

    // 4. Next.js meta.ts + remote-bridge.ts enforce invariants, transitions, commandId idempotency, and DomainObserver traces
    const bindings: Teable.DomainBindings = {
      modelName: 'AlchemySprintApp',
      entities: {
        Sprint: {
          tableId: 'tblSprintAlchemy001',
          primaryFieldId: 'fldSprName000000001',
          writeMode: 'open',
          fields: {
            name: 'fldSprName000000001',
            status: 'fldSprStatus0000002',
            startDate: 'fldSprStart00000003',
            endDate: 'fldSprEnd0000000004',
          },
          fieldMeta: {
            name: { type: 'singleLineText' },
            status: { type: 'singleSelect', choices: ['Draft', 'Active', 'Closed'] },
            startDate: { type: 'singleLineText' },
            endDate: { type: 'singleLineText' },
          },
          views: { Grid: 'viwSprAlchemy000001' },
        },
        AuditEntry: {
          tableId: 'tblAuditAlchemy0001',
          primaryFieldId: 'fldAudSum0000000001',
          writeMode: 'open',
          fields: {
            summary: 'fldAudSum0000000001',
            sprintId: 'fldAudSprId00000002',
          },
          fieldMeta: {
            summary: { type: 'singleLineText' },
            sprintId: { type: 'singleLineText' },
          },
          views: { Grid: 'viwAudAlchemy000001' },
        },
      },
      queries: { listSprints: 'listSprints' },
      workflows: {},
      routines: {},
    };

    const nextFiles = Teable.generateTargetArtifacts('nextjs', compiled, { bindings });
    const metaTs = nextFiles.find((f) => f.path === 'lib/domain/meta.ts')!.content;
    expect(metaTs).toContain('valid_date_window');
    expect(metaTs).toContain('"from": [');
    expect(metaTs).toContain('"to": "Active"');

    const { coreBridgeMod, effectsMod, domainRuntimeMod, rbMod } =
      loadNextGeneratedModules(nextFiles);

    const traces: Array<Record<string, unknown>> = [];
    const makeObserverLayer = getExportFn(domainRuntimeMod, 'makeDomainObserverLayer');
    const observerLayer = makeObserverLayer([
      {
        onTrace: (ev: unknown) => {
          if (isPlainRec(ev)) traces.push(ev);
        },
      },
    ]);

    let postCount = 0;
    let lastPostBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/v2/queries/execute')) {
        return new Response(
          JSON.stringify({ ok: true, data: { rows: [{ id: 'recS1', name: 'Sprint 1' }] } }),
          { status: 200 }
        );
      }
      if (method === 'POST' && url.includes('/api/table/tblSprintAlchemy001/record')) {
        postCount += 1;
        const parsed: unknown = JSON.parse(String(init?.body));
        lastPostBody = isPlainRec(parsed) ? parsed : undefined;
        return new Response(
          JSON.stringify({
            records: [
              {
                id: `recCreated${postCount}`,
                fields: {
                  fldSprName000000001: 'Sprint Q3',
                  fldSprStatus0000002: 'Draft',
                  fldSprStart00000003: '2026-07-01',
                  fldSprEnd0000000004: '2026-07-15',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (method === 'GET' && url.includes('/record/recClosed')) {
        return new Response(
          JSON.stringify({
            id: 'recClosed',
            fields: {
              fldSprName000000001: 'Old Sprint',
              fldSprStatus0000002: 'Closed',
              fldSprStart00000003: '2026-01-01',
              fldSprEnd0000000004: '2026-01-14',
            },
          }),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const bridge = wrapBridgeClient(
      getExportFn(
        rbMod,
        'createRemoteTeableBridge'
      )({
        endpoint: 'https://teable.test',
        token: 'tok_alchemy',
        fetch: mockFetch,
      })
    );

    // 4a. Invariant enforced before HTTP POST (0 POST calls)
    await expect(
      bridge.executeCommand(
        'createSprint',
        {
          name: 'Invalid',
          status: 'Draft',
          startDate: '2026-08-10',
          endDate: '2026-08-01',
        },
        null
      )
    ).rejects.toMatchObject({ _tag: 'InvalidDateRange' });
    expect(postCount).toBe(0);

    // 4b. Transition enforced before HTTP PATCH (Closed -> Active rejected with InvalidTransition)
    await expect(
      bridge.executeCommand('activateSprint', { id: 'recClosed' }, null)
    ).rejects.toMatchObject({ _tag: 'InvalidTransition' });

    // 4c. Idempotency cache deduplicates commandId execution and keeps HTTP POST free of __commandId
    const idempStore = Teable.createCommandIdempotencyCache();
    const runIdempotentCreate = (commandId: string) =>
      idempStore.runOnce(commandId, 'createSprint', async () => {
        const data = await bridge.executeCommand(
          'createSprint',
          {
            name: 'Sprint Q3',
            status: 'Draft',
            startDate: '2026-07-01',
            endDate: '2026-07-15',
          },
          null
        );
        return Teable.createDomainCommandReceipt({
          commandId: Schema.decodeUnknownSync(Teable.CommandIdSchema)(commandId),
          commandName: 'createSprint',
          targetEntity: Schema.decodeUnknownSync(Teable.EntityNameSchema)('Sprint'),
          data,
        });
      });
    const first = await runIdempotentCreate('idem-sprint-1');
    const second = await runIdempotentCreate('idem-sprint-1');
    expect(postCount).toBe(1);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.receipt.data).toEqual(first.receipt.data);
    expect(JSON.stringify(lastPostBody)).not.toContain('__commandId');

    // 4d. Query + Command effects through makeRemoteTeableAppLayer emit traces to DomainObserverService
    const remoteCfg = isPlainRec(rbMod['REMOTE_BRIDGE_CONFIG'])
      ? rbMod['REMOTE_BRIDGE_CONFIG']
      : {};
    const appLayer = getExportFn(coreBridgeMod, 'makeRemoteTeableAppLayer')(
      {
        ...remoteCfg,
        endpoint: 'https://teable.test',
        token: 'tok_alchemy',
        fetch: mockFetch,
      },
      { observerLayer }
    );
    const createAppRuntime = getExportFn(domainRuntimeMod, 'createDomainAppRuntime');
    const appRuntime = createAppRuntime(appLayer);
    const runDomainEffect = getExportFn(effectsMod, 'runDomainEffect');
    const createQueryEffect = getExportFn(effectsMod, 'createQueryEffect');
    const createCommandEffect = getExportFn(effectsMod, 'createCommandEffect');
    const queryEff = createQueryEffect('listSprints', { mode: 'public', roles: [] }, {});
    const cmdEff = createCommandEffect(
      'createSprint',
      { mode: 'public', roles: [] },
      {
        name: 'Sprint Q4',
        status: 'Draft',
        startDate: '2026-10-01',
        endDate: '2026-10-14',
      },
      []
    );
    await Promise.resolve(runDomainEffect(queryEff, appRuntime));
    await Promise.resolve(runDomainEffect(cmdEff, appRuntime));
    expect(
      traces.some((t) => t.kind === 'query' && t.name === 'listSprints' && t.ok === true)
    ).toBe(true);
    expect(
      traces.some((t) => t.kind === 'command' && t.name === 'createSprint' && t.ok === true)
    ).toBe(true);
  });

  it('supports inline Entity({ computed }), Teable.Formula, views/invariants, chained .computed(), and passes strict TS checking without TS2339', () => {
    const Account = Teable.Entity('Account', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
    });

    const QuoteLine = Teable.Entity(
      'QuoteLine',
      {
        title: Schema.NonEmptyString.pipe(Teable.primary),
        account: Teable.ref(Account),
        stage: Teable.select(['Draft', 'Quoted', 'Approved']),
        qty: Schema.Number,
        unitPrice: Schema.Number,
      },
      {
        computed: (f, e) => ({
          netTotal: Teable.Formula.mul(f.qty, f.unitPrice),
          accountName: Teable.lookup(e.via('account', Account).name),
        }),
        views: (f) => ({
          Board: Teable.view.kanban(f.stage),
        }),
        invariants: (f) => [
          Teable.Invariant.define('non_neg_qty', {
            message: 'Quantity must be non-negative',
            fields: [f.qty],
            check: (r) => Number(r.qty) >= 0,
          }),
        ],
      }
    );

    const QuoteLineWithTax = QuoteLine.computed((f) => ({
      taxedTotal: f.netTotal.mul(1.1),
    }));

    const DiscountLine = Teable.Entity(
      'DiscountLine',
      Schema.Struct({
        label: Schema.NonEmptyString.pipe(Teable.primary),
        amount: Schema.Number,
        discount: Schema.Number,
      }),
      {
        computed: (f) => ({
          finalAmount: f.amount.sub(f.discount),
        }),
      }
    );

    const listQuoteLines = Teable.Query.records('listQuoteLines', {
      from: QuoteLineWithTax,
      select: (f) => [f.title, f.qty, f.unitPrice, f.netTotal, f.accountName, f.taxedTotal],
      where: (f) => [f.netTotal.gt(100)],
    });

    const listDiscounts = Teable.Query.records('listDiscounts', {
      from: DiscountLine,
      select: (f) => [f.label, f.finalAmount],
    });

    const model = Teable.assembleModel(
      'InlineComputedApp',
      Account,
      QuoteLineWithTax,
      DiscountLine,
      listQuoteLines,
      listDiscounts,
      Teable.Seed.entity(Account, [{ $id: 'acc_1', name: 'Acme Corp' }]),
      Teable.Seed.entity(QuoteLineWithTax, [
        { title: 'Seats', account: 'acc_1', stage: 'Quoted', qty: 5, unitPrice: 40 },
      ])
    );

    const compiled = Teable.compileDomainSync(model);
    const qlIr = compiled.entities.find((e) => e.name === 'QuoteLine')!;
    expect(qlIr.fields.find((f) => f.logicalName === 'netTotal')).toMatchObject({
      type: 'formula',
      inferredValueType: 'number',
      formula: { expression: '{qty}*{unitPrice}' },
    });
    expect(qlIr.fields.find((f) => f.logicalName === 'accountName')?.type).toBe('lookup');
    expect(qlIr.fields.find((f) => f.logicalName === 'taxedTotal')).toMatchObject({
      type: 'formula',
      inferredValueType: 'number',
    });
    expect(qlIr.views.some((v) => v.name === 'Board' && v.type === 'kanban')).toBe(true);
    expect(qlIr.invariants?.map((i) => i.name)).toEqual(['non_neg_qty']);

    const dlIr = compiled.entities.find((e) => e.name === 'DiscountLine')!;
    expect(dlIr.fields.find((f) => f.logicalName === 'finalAmount')).toMatchObject({
      type: 'formula',
      inferredValueType: 'number',
      formula: { expression: '{amount}-{discount}' },
    });

    const checker = Teable.createCachedDomainTypechecker();
    try {
      const validDiags = checker.checkSource(
        'virtual-inline-computed-valid.ts',
        `
        import * as Schema from 'effect/Schema';
        import * as Teable from '@teable/v2-domain';

        const Account = Teable.Entity('Account', {
          name: Schema.NonEmptyString.pipe(Teable.primary),
        });

        const QuoteLine = Teable.Entity(
          'QuoteLine',
          {
            title: Schema.NonEmptyString.pipe(Teable.primary),
            account: Teable.ref(Account),
            stage: Teable.select(['Draft', 'Final']),
            qty: Schema.Number,
            unitPrice: Schema.Number,
          },
          {
            computed: (f, e) => ({
              netTotal: Teable.Formula.mul(f.qty, f.unitPrice),
              accountName: Teable.lookup(e.via('account', Account).name),
            }),
            views: (f) => ({
              Board: Teable.view.kanban(f.stage),
            }),
            invariants: (f) => [
              Teable.Invariant.define('positive_qty', {
                message: 'qty >= 0',
                fields: [f.qty],
                check: (r) => Number(r.qty) >= 0,
              }),
            ],
          }
        );

        const QuoteLineExtra = QuoteLine.computed((f) => ({
          withFee: f.netTotal.add(10),
        }));

        const q = Teable.Query.records('q', {
          from: QuoteLine,
          select: (f) => [f.title, f.netTotal, f.accountName],
          where: (f) => [f.netTotal.gt(0)],
        });

        const q2 = Teable.Query.records('q2', {
          from: QuoteLineExtra,
          select: (f) => [f.netTotal, f.withFee],
        });

        export const model = Teable.assembleModel(
          'TypedInlineApp',
          Account,
          QuoteLineExtra,
          q,
          q2,
          Teable.Seed.entity(QuoteLine, [
            { title: 'Line 1', account: 'a1', stage: 'Draft', qty: 2, unitPrice: 50 },
          ])
        );
      `
      );
      expect(validDiags).toEqual([]);

      const badRefDiags = checker.checkSource(
        'virtual-inline-computed-bad.ts',
        `
        import * as Schema from 'effect/Schema';
        import * as Teable from '@teable/v2-domain';

        const BadLine = Teable.Entity(
          'BadLine',
          { qty: Schema.Number },
          {
            computed: (f) => ({
              doubled: f.qty.mul(2),
            }),
          }
        );

        export const badQuery = Teable.Query.records('badQuery', {
          from: BadLine,
          select: (f) => [f.missingProp],
        });
      `
      );
      expect(
        badRefDiags.some((d) => d.code === 'TS2339' && d.message.includes('missingProp'))
      ).toBe(true);
    } finally {
      checker.dispose();
    }
  }, 15_000);

  it('supports all 3 assembleModel call styles, direct _kind/RejectionClass items, multi-module seeds merge, Page UI hints, and Query.all auth/middleware', () => {
    const Member = Teable.Entity('Member', {
      email: Schema.NonEmptyString.pipe(Teable.primary),
      role: Teable.select(['Admin', 'Member']),
    });
    const Account = Teable.Entity('Account', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
    });
    const Deal = Teable.Entity('Deal', {
      title: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
      stage: Teable.select(['New', 'Qualified', 'Won']),
    });

    const AppAuth = Teable.Auth.identity({
      providers: ['emailOtp'],
      profile: Member,
      emailField: 'email',
      roleField: 'role',
    });
    const AdminGuard = Teable.Auth.role(AppAuth, ['Admin']);
    const AuditMw = Teable.Middleware.role('AuditRole', ['Admin']);
    const DealQuotaExceeded = Teable.Rejection.define('DealQuotaExceeded', {
      limit: Schema.Number,
    });

    const queries = Teable.Query.all(
      { accounts: Account, deals: Deal },
      { limit: 120, auth: AdminGuard, middleware: [AuditMw] }
    );
    const dealCrud = Teable.Command.crud(Deal, { auth: AdminGuard });

    const PipelinePage = Teable.Page('Pipeline', {
      route: '/pipeline',
      title: 'Deal Pipeline',
      subtitle: 'Active sales opportunities',
      defaultView: 'kanban',
      primaryEntity: 'Deal',
      auth: AdminGuard,
      queries: { deals: queries.deals },
      actions: { createDeal: dealCrud.create },
    });
    const AccountsPage = Teable.Page('Accounts', {
      route: '/accounts',
      primaryEntity: Account,
      defaultView: 'table',
      auth: Teable.Auth.required(AppAuth),
      queries: { accounts: queries.accounts },
    });
    const MinimalPage = Teable.Page('Minimal', {
      route: '/minimal',
      auth: Teable.Auth.public(),
      queries: { accounts: queries.accounts },
    });

    // Style A: Array of direct _kind items + RejectionClass + Module + namespace
    const modA = Teable.Module('OrgMod', {
      entities: [Member],
      seeds: { Member: [{ email: 'admin@acme.test', role: 'Admin' }] },
    });
    const modelArray = Teable.assembleModel('StyleA', [
      modA,
      Account,
      Deal,
      DealQuotaExceeded,
      queries,
      dealCrud,
      PipelinePage,
      AccountsPage,
      MinimalPage,
      AppAuth,
      Teable.Seed.entity(Account, [{ $id: 'a1', name: 'Acme' }]),
    ]);
    const irArray = Teable.compileDomainSync(modelArray);
    expect(irArray.entities.map((e) => e.name)).toEqual(['Member', 'Account', 'Deal']);
    expect(irArray.rejections?.map((r) => r.tag)).toContain('DealQuotaExceeded');
    expect(irArray.queries.find((q) => q.name === 'deals')).toMatchObject({
      limit: 120,
      auth: { mode: 'role', roles: ['Admin'] },
      middleware: ['AuditRole'],
      middlewareRoles: ['Admin'],
    });
    expect(irArray.pages.find((p) => p.name === 'Pipeline')).toMatchObject({
      name: 'Pipeline',
      route: '/pipeline',
      title: 'Deal Pipeline',
      subtitle: 'Active sales opportunities',
      defaultView: 'kanban',
      primaryEntity: 'Deal',
    });
    expect(irArray.pages.find((p) => p.name === 'Accounts')).toMatchObject({
      name: 'Accounts',
      route: '/accounts',
      defaultView: 'table',
      primaryEntity: 'Account',
    });
    const minimalIr = irArray.pages.find((p) => p.name === 'Minimal')!;
    expect('title' in minimalIr).toBe(false);
    expect('subtitle' in minimalIr).toBe(false);
    expect('defaultView' in minimalIr).toBe(false);
    expect('primaryEntity' in minimalIr).toBe(false);

    // Style B: Single namespace/object
    const modelSingleObj = Teable.assembleModel('StyleB', {
      Member,
      Account,
      Deal,
      AppAuth,
      queries,
      dealCrud,
      PipelinePage,
      seeds: {
        Account: [{ $id: 'a1', name: 'SingleObjCo' }],
      },
    });
    expect(Teable.compileDomainSync(modelSingleObj).entities).toHaveLength(3);
    const singleAccountSeeds = modelSingleObj.seeds
      ? Reflect.get(modelSingleObj.seeds, 'Account')
      : undefined;
    expect(Array.isArray(singleAccountSeeds) ? singleAccountSeeds : []).toHaveLength(1);

    // Style C: Variadic module namespaces + multi-module seeds merge (plain object + Seed.dataset)
    const nsOrg = {
      Member,
      AppAuth,
      seeds: {
        Member: [{ email: 'u1@acme.test', role: 'Admin' }],
        Account: [{ $id: 'a_org', name: 'OrgSeededAccount' }],
      },
      unrelatedConfig: { theme: 'dark', tags: ['a', 'b'] },
    };
    const nsCrm = {
      Account,
      Deal,
      queries,
      seeds: {
        Account: [{ $id: 'a_crm', name: 'CrmSeededAccount' }],
      },
    };
    const nsSales = {
      dealCrud,
      PipelinePage,
      seeds: Teable.Seed.dataset([
        Teable.Seed.entity(Deal, [{ title: 'Seeded Deal', account: 'a_crm', stage: 'New' }]),
      ]),
    };

    const modelVariadic = Teable.assembleModel('StyleC', nsOrg, nsCrm, nsSales);
    const irVariadic = Teable.compileDomainSync(modelVariadic);
    expect(irVariadic.entities.map((e) => e.name)).toEqual(['Member', 'Account', 'Deal']);
    const mergedSeeds = isPlainRec(modelVariadic.seeds) ? modelVariadic.seeds : {};
    expect(Array.isArray(mergedSeeds.Member) ? mergedSeeds.Member : []).toHaveLength(1);
    expect(Array.isArray(mergedSeeds.Account) ? mergedSeeds.Account : []).toHaveLength(2);
    expect(Array.isArray(mergedSeeds.Deal) ? mergedSeeds.Deal : []).toHaveLength(1);
    expect('unrelatedConfig' in mergedSeeds).toBe(false);
  });

  it('compiles a 38-table multi-module domain using inline computed, Query.all(auth), Page hints, and merged module seeds', () => {
    const User = Teable.Entity('User', {
      email: Schema.NonEmptyString.pipe(Teable.primary),
      role: Teable.select(['Admin', 'Sales', 'Support']),
    });
    const OrgUnit = Teable.Entity('OrgUnit', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      parent: Schema.optional(Teable.selfRef()),
    });
    const Team = Teable.Entity('Team', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      orgUnit: Teable.ref(OrgUnit),
    });
    const Territory = Teable.Entity('Territory', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      parent: Schema.optional(Teable.selfRef()),
    });
    const RoleProfile = Teable.Entity('RoleProfile', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
    });
    const PermissionRule = Teable.Entity('PermissionRule', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      roleProfile: Teable.ref(RoleProfile),
    });

    const Account = Teable.Entity('Account', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      territory: Teable.ref(Territory),
      owner: Teable.ref(User),
    });
    const Contact = Teable.Entity('Contact', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
    });
    const Lead = Teable.Entity('Lead', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      territory: Teable.ref(Territory),
      assignedTeam: Teable.ref(Team),
    });
    const LeadSource = Teable.Entity('LeadSource', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
    });
    const Campaign = Teable.Entity('Campaign', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      source: Teable.ref(LeadSource),
    });
    const CampaignMember = Teable.Entity('CampaignMember', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      campaign: Teable.ref(Campaign),
      contact: Teable.ref(Contact),
    });
    const Activity = Teable.Entity('Activity', {
      subject: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
      owner: Teable.ref(User),
    });
    const Note = Teable.Entity('Note', {
      title: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
    });

    const PriceBook = Teable.Entity('PriceBook', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
    });
    const ProductCategory = Teable.Entity('ProductCategory', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      parent: Schema.optional(Teable.selfRef()),
    });
    const Product = Teable.Entity('Product', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      category: Teable.ref(ProductCategory),
      basePrice: Schema.Number,
    });
    const PriceBookEntry = Teable.Entity(
      'PriceBookEntry',
      {
        name: Schema.NonEmptyString.pipe(Teable.primary),
        priceBook: Teable.ref(PriceBook),
        product: Teable.ref(Product),
        listPrice: Schema.Number,
        discountPct: Schema.Number,
      },
      {
        computed: (f) => ({
          effectivePrice: f.listPrice.mul(Teable.Formula.sub(1, f.discountPct)),
        }),
      }
    );
    const DiscountRule = Teable.Entity('DiscountRule', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      priceBook: Teable.ref(PriceBook),
    });
    const Bundle = Teable.Entity('Bundle', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      products: Teable.refMany(Product),
    });

    const Opportunity = Teable.Entity(
      'Opportunity',
      {
        title: Schema.NonEmptyString.pipe(Teable.primary),
        account: Teable.ref(Account),
        stage: Teable.select(['Discovery', 'Proposal', 'Won', 'Lost']),
        amount: Schema.Number,
        probability: Schema.Number,
      },
      {
        computed: (f, e) => ({
          expectedValue: Teable.Formula.mul(f.amount, f.probability),
          accountName: Teable.lookup(e.via('account', Account).name),
        }),
        views: (f) => ({
          PipelineBoard: Teable.view.kanban(f.stage),
        }),
      }
    );
    const OpportunityStageLog = Teable.Entity('OpportunityStageLog', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      opportunity: Teable.ref(Opportunity),
    });
    const Quote = Teable.Entity('Quote', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      opportunity: Teable.ref(Opportunity),
      priceBook: Teable.ref(PriceBook),
    });
    const QuoteLine = Teable.Entity(
      'QuoteLine',
      {
        name: Schema.NonEmptyString.pipe(Teable.primary),
        quote: Teable.ref(Quote),
        product: Teable.ref(Product),
        qty: Schema.Number,
        unitPrice: Schema.Number,
      },
      {
        computed: (f) => ({
          lineTotal: Teable.Formula.mul(f.qty, f.unitPrice),
        }),
      }
    );
    const SalesOrder = Teable.Entity('SalesOrder', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      quote: Teable.ref(Quote),
      account: Teable.ref(Account),
    });
    const OrderLine = Teable.Entity(
      'OrderLine',
      {
        name: Schema.NonEmptyString.pipe(Teable.primary),
        order: Teable.ref(SalesOrder),
        product: Teable.ref(Product),
        qty: Schema.Number,
        unitPrice: Schema.Number,
      },
      {
        computed: (f) => ({
          subtotal: Teable.Formula.mul(f.qty, f.unitPrice),
        }),
      }
    );
    const Contract = Teable.Entity('Contract', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
      order: Teable.ref(SalesOrder),
    });

    const Invoice = Teable.Entity('Invoice', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
      contract: Teable.ref(Contract),
      total: Schema.Number,
    });
    const InvoiceLine = Teable.Entity('InvoiceLine', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      invoice: Teable.ref(Invoice),
      orderLine: Teable.ref(OrderLine),
    });
    const Payment = Teable.Entity('Payment', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      invoice: Teable.ref(Invoice),
      amount: Schema.Number,
    });
    const CreditMemo = Teable.Entity('CreditMemo', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      invoice: Teable.ref(Invoice),
    });
    const TaxRate = Teable.Entity('TaxRate', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      territory: Teable.ref(Territory),
    });

    const SlaPolicy = Teable.Entity('SlaPolicy', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
    });
    const Ticket = Teable.Entity('Ticket', {
      subject: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
      contact: Teable.ref(Contact),
      slaPolicy: Teable.ref(SlaPolicy),
      status: Teable.select(['Open', 'Investigating', 'Resolved']),
      linkedAsset: Teable.ref(() => Asset),
    });
    const TicketComment = Teable.Entity('TicketComment', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      ticket: Teable.ref(Ticket),
      author: Teable.ref(User),
    });
    const KnowledgeArticle = Teable.Entity('KnowledgeArticle', {
      title: Schema.NonEmptyString.pipe(Teable.primary),
      category: Teable.ref(ProductCategory),
    });
    const Asset = Teable.Entity('Asset', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      account: Teable.ref(Account),
      product: Teable.ref(Product),
    });
    const RenewalAlert = Teable.Entity('RenewalAlert', {
      name: Schema.NonEmptyString.pipe(Teable.primary),
      contract: Teable.ref(Contract),
      asset: Teable.ref(Asset),
    });

    const AppAuth = Teable.Auth.identity({
      providers: ['teable', 'emailOtp'],
      profile: User,
      emailField: 'email',
      roleField: 'role',
    });
    const StaffGuard = Teable.Auth.required(AppAuth);

    const orgQueries = Teable.Query.all(
      {
        users: User,
        orgUnits: OrgUnit,
        teams: Team,
        territories: Territory,
        roleProfiles: RoleProfile,
        permissionRules: PermissionRule,
      },
      { auth: StaffGuard }
    );
    const crmQueries = Teable.Query.all(
      {
        accounts: Account,
        contacts: Contact,
        leads: Lead,
        leadSources: LeadSource,
        campaigns: Campaign,
        campaignMembers: CampaignMember,
        activities: Activity,
        notes: Note,
      },
      { auth: StaffGuard }
    );
    const salesQueries = Teable.Query.all(
      {
        opportunities: Opportunity,
        quotes: Quote,
        quoteLines: QuoteLine,
        salesOrders: SalesOrder,
        contracts: Contract,
      },
      { auth: StaffGuard }
    );
    const supportQueries = Teable.Query.all(
      { tickets: Ticket, assets: Asset, renewalAlerts: RenewalAlert },
      { auth: StaffGuard }
    );

    const oppCrud = Teable.Command.crud(Opportunity, { auth: StaffGuard });
    const ticketCrud = Teable.Command.crud(Ticket, { auth: StaffGuard });

    const PipelinePage = Teable.Page('Pipeline', {
      route: '/pipeline',
      title: 'Enterprise Pipeline',
      subtitle: 'Opportunities & quotes',
      defaultView: 'kanban',
      primaryEntity: Opportunity,
      auth: StaffGuard,
      queries: { opportunities: salesQueries.opportunities, accounts: crmQueries.accounts },
      actions: { createOpportunity: oppCrud.create },
    });
    const SupportPage = Teable.Page('Support', {
      route: '/support',
      title: 'Support Desk',
      defaultView: 'table',
      primaryEntity: 'Ticket',
      auth: StaffGuard,
      queries: { tickets: supportQueries.tickets },
      actions: { createTicket: ticketCrud.create },
    });

    const orgNs = {
      User,
      OrgUnit,
      Team,
      Territory,
      RoleProfile,
      PermissionRule,
      AppAuth,
      orgQueries,
      seeds: {
        User: [{ email: 'ceo@enterprise.test', role: 'Admin' }],
        Territory: [{ $id: 'ter_na', name: 'North America' }],
      },
    };
    const crmNs = {
      Account,
      Contact,
      Lead,
      LeadSource,
      Campaign,
      CampaignMember,
      Activity,
      Note,
      crmQueries,
      seeds: {
        Account: [
          {
            $id: 'acc_ent',
            name: 'Global Tech',
            territory: 'ter_na',
            owner: 'ceo@enterprise.test',
          },
        ],
      },
    };
    const catalogNs = {
      PriceBook,
      ProductCategory,
      Product,
      PriceBookEntry,
      DiscountRule,
      Bundle,
      seeds: {
        ProductCategory: [{ $id: 'cat_sw', name: 'Software' }],
        Product: [{ $id: 'prd_1', name: 'Enterprise Seat', category: 'cat_sw', basePrice: 120 }],
      },
    };
    const salesNs = {
      Opportunity,
      OpportunityStageLog,
      Quote,
      QuoteLine,
      SalesOrder,
      OrderLine,
      Contract,
      salesQueries,
      oppCrud,
      PipelinePage,
      seeds: {
        Opportunity: [
          {
            title: 'FY27 Renewal',
            account: 'acc_ent',
            stage: 'Proposal',
            amount: 100000,
            probability: 0.7,
          },
        ],
      },
    };
    const billingNs = {
      Invoice,
      InvoiceLine,
      Payment,
      CreditMemo,
      TaxRate,
      seeds: {
        TaxRate: [{ name: 'US-CA', territory: 'ter_na' }],
      },
    };
    const supportNs = {
      SlaPolicy,
      Ticket,
      TicketComment,
      KnowledgeArticle,
      Asset,
      RenewalAlert,
      supportQueries,
      ticketCrud,
      SupportPage,
      seeds: {
        SlaPolicy: [{ $id: 'sla_gold', name: 'Gold 2h' }],
      },
    };

    const model = Teable.assembleModel(
      'Enterprise38App',
      orgNs,
      crmNs,
      catalogNs,
      salesNs,
      billingNs,
      supportNs
    );
    const compiled = Teable.compileDomainSync(model);

    expect(compiled.entities).toHaveLength(38);
    expect(compiled.creationOrder).toHaveLength(38);
    expect(compiled.creationOrder.indexOf('Account')).toBeLessThan(
      compiled.creationOrder.indexOf('Opportunity')
    );
    expect(compiled.creationOrder.indexOf('Asset')).toBeLessThan(
      compiled.creationOrder.indexOf('Ticket')
    );
    expect(compiled.queries.length).toBe(22);
    expect(compiled.queries.every((q) => q.auth?.mode === 'required')).toBe(true);
    expect(compiled.commands).toHaveLength(6);
    expect(compiled.pages.map((p) => [p.name, p.defaultView, p.primaryEntity])).toEqual([
      ['Pipeline', 'kanban', 'Opportunity'],
      ['Support', 'table', 'Ticket'],
    ]);
    const seedsMap = isPlainRec(model.seeds) ? model.seeds : {};
    expect(Object.keys(seedsMap).sort()).toEqual([
      'Account',
      'Opportunity',
      'Product',
      'ProductCategory',
      'SlaPolicy',
      'TaxRate',
      'Territory',
      'User',
    ]);
  });

  it('accepts specialized EntityDef with computed/optional fields across Auth/Query/Command/Routine/Authority and view field-ref callbacks', () => {
    const Member = Teable.Entity('Member', {
      name: Schema.String.pipe(Teable.primary),
      email: Schema.String,
      role: Schema.optional(Teable.select(['Admin', 'Member'])),
      status: Schema.optional(Teable.select(['Active', 'Disabled'])),
      ownerUser: Schema.optional(Schema.String.pipe(Teable.user())),
    });

    const BillingAccess = Teable.Entity(
      'BillingAccess',
      {
        title: Schema.String.pipe(Teable.primary),
        account: Teable.ref(Member),
        stage: Teable.select(['Draft', 'Sent', 'Paid', 'Cancelled']),
        amount: Schema.Number,
        notes: Schema.optional(Schema.String),
        createdAt: Teable.createdTime(),
        approveBtn: Teable.button({ label: 'Approve' }),
      },
      {
        views: {
          SortedGrid: Teable.view.grid({
            sort: (f) => [{ field: f.amount, order: 'desc' }],
            filter: (f) => [f.stage.neq('Cancelled')],
            group: (f) => [{ field: f.stage, order: 'asc' }],
            hiddenFields: (f) => [f.notes],
          }),
          ActiveBoard: Teable.view.kanban({
            groupBy: 'stage',
            sort: (f) => ({
              sortObjs: [{ field: f.createdAt, order: 'desc' }],
              manualSort: false,
            }),
            filter: (f) => ({
              conjunction: 'and',
              filterSet: [f.amount.gte(100), f.stage.isNotEmpty()],
            }),
          }),
        },
        computed: (f) => ({
          taxedAmount: Teable.Formula.round(f.amount.mul(1.1), 2),
        }),
      }
    );

    const AppAuth = Teable.Auth.identity({
      profile: Member,
      emailField: 'email',
      roleField: 'role',
      providers: ['teable'],
    });

    const AdminOrActive = Teable.Auth.authorize('AdminOrActive', {
      identity: AppAuth,
      target: BillingAccess,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
          yield* ctx.forbidIf(ctx.actor.profile.status.eq('Disabled'), 'Disabled');
          yield* ctx.hideFields(['notes']);
        }),
    });

    const MemberRole = Teable.Authority.role('MemberRole', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(BillingAccess, {
            access: 'viewer',
            where: (f) => f.account.eq(Schema.decodeUnknownSync(Teable.id(Member))('rec_1')),
          });
        }),
    });

    const bulkQueries = Teable.Query.all(
      { billing: BillingAccess, members: Member },
      { auth: AdminOrActive }
    );
    const billingCrud = Teable.Command.crud(BillingAccess, { auth: AdminOrActive });
    const sweepRoutine = Teable.Routine.schedule('SweepOverdueBilling', {
      cron: '0 9 * * *',
      goal: (ctx) =>
        ctx.prompt`Review ${ctx.table(BillingAccess)} (${ctx.field(BillingAccess, 'amount')}) matching ${ctx.filter(BillingAccess, (f) => f.amount.gt(0))}`,
    });

    const compiled = Teable.compileDomainSync(
      Teable.assembleModel('InvarianceAndViewsApp', {
        BillingAccess,
        Member,
        AppAuth,
        AdminOrActive,
        MemberRole,
        bulkQueries,
        billingCrud,
        sweepRoutine,
      })
    );

    const billingEntity = compiled.entities.find((e) => e.name === 'BillingAccess')!;
    const gridView = billingEntity.views?.find((v) => v.name === 'SortedGrid');
    expect(gridView?.sort).toEqual({
      sortObjs: [{ field: 'amount', order: 'desc' }],
    });
    expect(gridView?.filter).toEqual({
      conjunction: 'and',
      filterSet: [{ field: 'stage', operator: 'isNot', value: 'Cancelled' }],
    });
    expect(gridView?.group).toEqual([{ field: 'stage', order: 'asc' }]);
    expect(gridView?.hiddenFields).toEqual(['notes']);

    const boardView = billingEntity.views?.find((v) => v.name === 'ActiveBoard');
    expect(boardView?.sort).toEqual({
      sortObjs: [{ field: 'createdAt', order: 'desc' }],
      manualSort: false,
    });
    expect(boardView?.filter).toEqual({
      conjunction: 'and',
      filterSet: [
        { field: 'amount', operator: 'isGreaterEqual', value: 100 },
        { field: 'stage', operator: 'isNotEmpty', value: null },
      ],
    });
  });

  it('supports single-predicate Query where, FieldRef.in/notIn, formula field-to-field compare, and Workflow updateRecord overloads', () => {
    const Zone = Teable.Entity('Zone', {
      name: Schema.String.pipe(Teable.primary),
      status: Teable.select(['Open', 'Locked', 'Maintenance']),
    });
    const Route = Teable.Entity('Route', {
      code: Schema.String.pipe(Teable.primary),
      zone: Teable.ref(Zone),
      status: Teable.select(['Active', 'NeedsRepair', 'Stripped']),
    });
    const ProductStock = Teable.Entity(
      'ProductStock',
      {
        sku: Schema.String.pipe(Teable.primary),
        stock: Schema.Number,
        threshold: Schema.Number,
        category: Schema.String,
        status: Teable.select(['Stored', 'Claimed', 'Disposed']),
      },
      {
        views: {
          InView: Teable.view.grid({
            filter: (f) => [f.status.in(['Claimed', 'Disposed']), f.category.notIn(['Legacy'])],
          }),
        },
        computed: (f) => ({
          isLowStock: Teable.Formula.if(f.stock.lte(f.threshold), 1, 0),
        }),
      }
    );

    const singleWhereRecords = Teable.Query.records('singleWhereRecords', {
      from: ProductStock,
      where: (f) => f.status.in(['Claimed', 'Disposed']),
    });
    const singleWhereAgg = Teable.Query.aggregate('singleWhereAgg', {
      from: Zone,
      where: (f) => f.status.eq('Open'),
      metrics: () => ({ total: Teable.count() }),
    });

    const severeWf = Teable.Workflow.define('SevereStockOrRoute', {
      on: Teable.Event.recordUpdated('RouteOrStock', Route, {
        watch: (f) => [f.status],
        filter: (f) => f.status.in(['NeedsRepair', 'Stripped']),
      }),
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.updateRecord('FlagRoute', Route, {
            id: ctx.trigger.id,
            fields: { status: 'NeedsRepair' },
          });
          yield* ctx.updateRecord('LockZone', Zone, ctx.trigger.zone, {
            status: 'Locked',
          });
          yield* ctx.when(ctx.trigger.status.notIn(['Stripped']), {
            then: ctx.updateRecord(Route, { status: 'Active' }),
          });
        }),
    });

    const authzPolicy = Teable.Auth.authorize('StockCategoryScope', {
      target: ProductStock,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.requireRecord((f) => f.status.in(['Stored', 'Claimed']));
        }),
    });

    const roleGrant = Teable.Authority.role('Setter', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(ProductStock, {
            access: 'editor',
            where: (f) => f.category.in(['Shoes', 'Chalk']),
          });
        }),
    });

    const compiled = Teable.compileDomainSync(
      Teable.assembleModel('CragFrictionFreeApp', {
        Zone,
        Route,
        ProductStock,
        singleWhereRecords,
        singleWhereAgg,
        severeWf,
        authzPolicy,
        roleGrant,
      })
    );

    const compiledStock = compiled.entities.find((e) => e.name === 'ProductStock')!;
    const lowStockField = compiledStock.fields.find((f) => f.logicalName === 'isLowStock');
    expect(lowStockField?.formula?.expression).toContain('{stock}<={threshold}');

    const recQ = compiled.queries.find((q) => q.name === 'singleWhereRecords')!;
    expect(recQ.where).toEqual([
      {
        entity: 'ProductStock',
        field: 'status',
        operator: 'isAnyOf',
        value: ['Claimed', 'Disposed'],
      },
    ]);
    const aggQ = compiled.queries.find((q) => q.name === 'singleWhereAgg')!;
    expect(aggQ.where).toEqual([
      { entity: 'Zone', field: 'status', operator: 'is', value: 'Open' },
    ]);

    const wfSteps = severeWf.toIR().steps;
    expect(wfSteps[0]).toMatchObject({
      kind: 'updateRecord',
      name: 'FlagRoute',
      targetEntity: 'Route',
      fields: { status: 'NeedsRepair' },
    });
    expect(wfSteps[1]).toMatchObject({
      kind: 'updateRecord',
      name: 'LockZone',
      targetEntity: 'Zone',
      fields: { status: 'Locked' },
    });

    // Direct field-to-field comparison in Query/Event filter emits clear diagnostic instead of runtime failure
    const badFilterQuery = Teable.Query.records('badFilterQuery', {
      from: ProductStock,
      where: (f) => f.stock.lte(f.threshold),
    });
    expect(() =>
      Teable.compileDomainSync(
        Teable.assembleModel('BadFilterCompareApp', { Zone, Route, ProductStock, badFilterQuery })
      )
    ).toThrow(/UNSUPPORTED_FIELD_COMPARISON_IN_FILTER/);
  });
});
