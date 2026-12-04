import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AMBIENT_ALL_FRAMEWORKS_DTS,
  AMBIENT_MINIMAL_FETCH_DTS,
} from './__test-helpers__/ambient-framework-shims';
import * as TeableDomainModule from './index';
import {
  Auth,
  Command,
  compileDomainSync,
  emitDomainContractSummary,
  emitDomainHandoff,
  Entity,
  generateTargetArtifacts,
  id,
  Middleware,
  Model,
  Page,
  primary,
  Query,
  Rejection,
  Saga,
  select,
  type GeneratedFile,
} from './index';
import { runOxlintDomainCheck } from './core/domain-lint';

const nodeRequire = createRequire(import.meta.url);
const PKG_ROOT = resolve(import.meta.dirname, '..');
const cachedCompilerSfs = new Map<string, ts.SourceFile>();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getExportFn(
  obj: Readonly<Record<string, unknown>>,
  name: string
): (...args: unknown[]) => unknown {
  const fnVal = obj[name];
  if (typeof fnVal !== 'function') {
    throw new Error(`Expected exported function '${name}'`);
  }
  return (...args: unknown[]) => Reflect.apply(fnVal, obj, args);
}

function typecheckVirtualTargetFiles(options: {
  readonly tag: string;
  readonly files: ReadonlyArray<GeneratedFile>;
  readonly prefix?: string;
  readonly types?: string[];
  readonly ambientDts?: string | null;
}): ReadonlyArray<string> {
  const virtualRoot = resolve(PKG_ROOT, `.virtual-saga-l2-${options.tag}`);
  const virtualMap = new Map<string, string>();
  const rootNames: string[] = [];

  if (options.ambientDts !== null) {
    const ambientPath = resolve(virtualRoot, 'ambient-framework.d.ts');
    virtualMap.set(ambientPath, options.ambientDts ?? AMBIENT_ALL_FRAMEWORKS_DTS);
    rootNames.push(ambientPath);
  }

  for (const file of options.files) {
    if (!file.path.endsWith('.ts') && !file.path.endsWith('.tsx') && !file.path.endsWith('.d.ts')) {
      continue;
    }
    if (options.prefix && !file.path.startsWith(options.prefix)) continue;
    const abs = resolve(virtualRoot, file.path);
    virtualMap.set(abs, file.content);
    rootNames.push(abs);
  }

  const tsOpts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    ...(options.types !== undefined ? { types: options.types } : {}),
    paths: {
      '@teable/v2-domain': [resolve(PKG_ROOT, 'src/index.ts')],
    },
  };

  const dirs = new Set<string>();
  for (const abs of virtualMap.keys()) {
    let cur = dirname(abs);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const host = ts.createCompilerHost(tsOpts, true);
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  const origDirExists = host.directoryExists?.bind(host);

  host.getSourceFile = (fileName, lang, onErr) => {
    const resolvedName = resolve(fileName);
    const v = virtualMap.get(resolvedName);
    if (v !== undefined) {
      return ts.createSourceFile(
        fileName,
        v,
        lang,
        undefined,
        fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      );
    }
    const cached = cachedCompilerSfs.get(resolvedName);
    if (cached !== undefined) return cached;
    const sf = origGet(fileName, lang, onErr);
    if (sf && resolvedName.includes('/node_modules/')) {
      cachedCompilerSfs.set(resolvedName, sf);
    }
    return sf;
  };
  host.fileExists = (fileName) => virtualMap.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => virtualMap.get(resolve(fileName)) ?? origRead(fileName);
  host.directoryExists = (dirName) =>
    dirs.has(resolve(dirName)) || Boolean(origDirExists?.(dirName));

  const program = ts.createProgram(rootNames, tsOpts, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || virtualMap.has(resolve(d.file.fileName)))
    .filter((d) => !d.file || !resolve(d.file.fileName).endsWith('.d.ts'))
    .map((d) => {
      const pos =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      const loc = d.file ? `${d.file.fileName}:${(pos?.line ?? 0) + 1}` : 'global';
      return `${loc}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
}

function buildSagaL2Domain(traceLog: string[] = []) {
  const Order = Entity('Order', {
    title: Schema.NonEmptyString.pipe(primary),
    status: select(['Pending', 'Fulfilled', 'Cancelled']),
    amount: Schema.Number,
  });
  const OrderIdSchema = id(Order);

  const InventoryShortage = Rejection.define(
    'InventoryShortage',
    { sku: Schema.String },
    { httpStatus: 409, message: 'Inventory shortage' }
  );
  const PaymentDeclined = Rejection.define(
    'PaymentDeclined',
    { reason: Schema.String },
    { httpStatus: 402, message: 'Payment declined' }
  );

  const AppAuth = Auth.identity({
    providers: ['email-otp'],
  });
  const OperatorRole = Middleware.role('operatorRole', ['Operator', 'Admin']);

  const listOrders = Query.records('listOrders', {
    from: Order,
    auth: Auth.public(),
    select: (f) => [f.title, f.status, f.amount],
  });

  const createOrder = Command.create('createOrder', {
    target: Order,
    auth: Auth.required(AppAuth),
    input: Schema.Struct({
      title: Schema.NonEmptyString,
      status: select(['Pending', 'Fulfilled', 'Cancelled']),
      amount: Schema.Number,
    }),
  });

  const fulfillOrder = Saga.define('fulfillOrder', {
    input: Schema.Struct({
      orderId: OrderIdSchema,
      shouldFailStep3: Schema.optional(Schema.Boolean),
    }),
    auth: Auth.role(AppAuth, ['Operator', 'Admin']),
    middleware: [OperatorRole],
    rejects: [InventoryShortage, PaymentDeclined],
    steps: [
      {
        name: 'reserveStock',
        execute: (_ctx, input) =>
          Effect.sync(() => {
            traceLog.push(`exec:reserveStock:${input.orderId}`);
            return { reservationId: `res_${input.orderId}` };
          }),
        compensate: (_ctx, res) =>
          Effect.sync(() => {
            const r = isPlainRecord(res) ? res['reservationId'] : '';
            traceLog.push(`comp:reserveStock:${String(r)}`);
          }),
      },
      {
        name: 'capturePayment',
        execute: (_ctx, input) =>
          Effect.sync(() => {
            traceLog.push(`exec:capturePayment:${input.orderId}`);
            return { chargeId: `chg_${input.orderId}` };
          }),
        compensate: (_ctx, res) =>
          Effect.sync(() => {
            const c = isPlainRecord(res) ? res['chargeId'] : '';
            traceLog.push(`comp:capturePayment:${String(c)}`);
          }),
      },
      {
        name: 'dispatchCarrier',
        execute: (_ctx, input) =>
          input.shouldFailStep3
            ? Effect.fail(new PaymentDeclined({ reason: 'Carrier booking rejected' }))
            : Effect.sync(() => {
                traceLog.push(`exec:dispatchCarrier:${input.orderId}`);
                return { trackingNo: `trk_${input.orderId}` };
              }),
      },
    ],
  });

  const auditRefundSaga = Saga.define('auditRefundSaga', {
    auth: Auth.public(),
    run: (ctx) =>
      Effect.gen(function* () {
        const res = yield* ctx.step(
          'recordAudit',
          Effect.sync(() => ({ audited: true }))
        );
        return res;
      }),
  });

  const OrdersPage = Page('Orders', {
    route: '/orders',
    auth: Auth.public(),
    queries: { orders: listOrders },
  });

  const model = Model('FulfillmentApp', {
    entities: [Order],
    auth: AppAuth,
    queries: [listOrders],
    commands: [createOrder],
    sagas: [fulfillOrder, auditRefundSaga],
    pages: [OrdersPage],
  });
  const ir = compileDomainSync(model);
  return { model, ir, OrderIdSchema };
}

function loadVirtualModules(
  files: ReadonlyArray<GeneratedFile>,
  overrides: Readonly<Record<string, string>>,
  mocks: Readonly<Record<string, unknown>>
) {
  const filesByPath = new Map(files.map((f) => [f.path, f.content] as const));
  for (const [k, v] of Object.entries(overrides)) {
    filesByPath.set(k, v);
  }
  const cache = new Map<string, Record<string, unknown>>();

  const load = (entryPath: string): Record<string, unknown> => {
    const cached = cache.get(entryPath);
    if (cached) return cached;
    const source = filesByPath.get(entryPath);
    if (source === undefined) {
      throw new Error(`Missing generated module '${entryPath}'`);
    }
    const js = ts.transpileModule(source, {
      fileName: entryPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;

    const modExports: Record<string, unknown> = {};
    cache.set(entryPath, modExports);
    const dirParts = entryPath.split('/').slice(0, -1);

    const resolveRel = (spec: string): string => {
      const base = [...dirParts];
      for (const seg of spec.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') base.pop();
        else base.push(seg);
      }
      const joined = base.join('/');
      for (const cand of [joined, `${joined}.ts`, `${joined}.tsx`]) {
        if (filesByPath.has(cand)) return cand;
      }
      throw new Error(`Cannot resolve '${spec}' from '${entryPath}'`);
    };

    new Function('exports', 'module', 'require', js)(
      modExports,
      { exports: modExports },
      (id: string) => {
        if (id in mocks) return mocks[id];
        if (id === '@teable/v2-domain') return TeableDomainModule;
        if (id === 'effect' || id.startsWith('effect/') || id.startsWith('node:')) {
          return nodeRequire(id);
        }
        if (id.startsWith('.')) return load(resolveRel(id));
        throw new Error(`Unexpected import '${id}' required by '${entryPath}'`);
      }
    );
    return modExports;
  };

  return { load, filesByPath };
}

describe('Saga L2 codegen, contract summary, handoff & live execution', () => {
  it('documents Sagas in emitDomainContractSummary and accurately updates emitDomainHandoff', () => {
    const { ir } = buildSagaL2Domain();

    const summary = emitDomainContractSummary(ir, {
      handoff: { target: 'nextjs', hasDomainImportPath: true },
    });
    expect(summary).toContain('## Sagas');
    expect(summary).toContain('fulfillOrder');
    expect(summary).toContain('useFulfillOrderSaga()');
    expect(summary).toContain('fulfillOrderSagaAction(input)');
    expect(summary).toContain('fulfillOrderSagaEffect(input)');
    expect(summary).toContain('POST /api/domain/saga/fulfillOrder');
    expect(summary).toContain(
      'reserveStock(compensate) -> capturePayment(compensate) -> dispatchCarrier'
    );
    expect(summary).toContain('auditRefundSaga');
    expect(summary).toContain('useAuditRefundSaga()');

    const wiredHandoff = emitDomainHandoff(ir, {
      target: 'nextjs',
      hasDomainImportPath: true,
    });
    const wiredSagaClaim = wiredHandoff.report.claimed.find((c) => c.area === 'sagas');
    expect(wiredSagaClaim?.tier).toBe('L2_target_codegen');
    expect(wiredSagaClaim?.count).toBe(2);
    expect(wiredSagaClaim?.artifacts).toContain('lib/domain/sagas-custom.ts');
    const wiredOb = wiredHandoff.report.obligations.find((o) => o.id === 'saga:fulfillOrder');
    expect(wiredOb?.severity).toBe('recommended');
    expect(wiredOb?.reason).toContain('generated L2 endpoints/hooks');
    expect(wiredOb?.reason).toContain('POST /api/domain/saga/fulfillOrder');
    expect(wiredOb?.reason).not.toContain('does not auto-generate Saga HTTP/Server Action');

    const selfContainedHandoff = emitDomainHandoff(ir, {
      target: 'standalone',
      hasDomainImportPath: false,
    });
    const selfContainedOb = selfContainedHandoff.report.obligations.find(
      (o) => o.id === 'saga:fulfillOrder'
    );
    expect(selfContainedOb?.severity).toBe('required');
    expect(selfContainedOb?.targetFiles).toContain('server/sagas-custom.ts');
    expect(selfContainedOb?.prompt).toContain('executeDomainSagaSteps');
  });

  it('generates strict typecheck-clean and oxlint-clean L2 Saga artifacts across nextjs, tanstack, and standalone (with and without domainImportPath)', () => {
    const { ir } = buildSagaL2Domain();
    const diskDir = makeTempDir('teable-saga-l2-');

    const checkTarget = (
      target: 'nextjs' | 'tanstack' | 'standalone',
      domainImportPath: string | undefined,
      tagSuffix: string
    ) => {
      const files = generateTargetArtifacts(target, ir, {
        ...(domainImportPath ? { domainImportPath } : {}),
        includePageStubs: true,
      });
      const prefix =
        target === 'nextjs' ? 'lib/domain/' : target === 'tanstack' ? 'src/domain/' : 'server/';

      const sagasCustom = files.find((f) => f.path === `${prefix}sagas-custom.ts`);
      expect(sagasCustom?.content.startsWith('// @teable-domain-starter-sagas')).toBe(true);
      expect(sagasCustom?.content).toContain(
        'export function getCustomDomainSagaHandlers(): DomainSagaRegistry'
      );
      expect(sagasCustom?.content).toContain('reserveStock(execute+compensate)');

      const authFile = files.find((f) => f.path === `${prefix}auth.ts`);
      expect(authFile?.content).toContain('DOMAIN_SAGA_AUTH_GUARDS');

      const metaFile = files.find((f) => f.path === `${prefix}meta.ts`);
      expect(metaFile?.content).toContain('DOMAIN_SAGA_META');
      expect(metaFile?.content).toContain('"fulfillOrder"');

      const typesFile = files.find((f) => f.path === `${prefix}types.ts`);
      expect(typesFile?.content).toContain('export const FulfillOrderSagaInputSchema');
      expect(typesFile?.content).toContain('export const FulfillOrderSagaErrorTagSchema');
      expect(typesFile?.content).toContain('export const AuditRefundSagaInputSchema');

      const effectsFile = files.find((f) => f.path === `${prefix}effects.ts`);
      expect(effectsFile?.content).toContain('export function fulfillOrderSagaEffect');
      expect(effectsFile?.content).toContain('export const domainSagaEffects');

      const actionsFile = files.find((f) => f.path === `${prefix}actions.ts`);
      expect(actionsFile?.content).toContain('export async function fulfillOrderSagaAction');
      expect(actionsFile?.content).toContain('export async function dispatchDomainSagaAction');

      if (target !== 'standalone') {
        const reactFile = files.find((f) => f.path === `${prefix}react.ts`);
        expect(reactFile?.content).toContain('export type DomainSagaName');
        expect(reactFile?.content).toContain('export async function dispatchUiSaga');
        expect(reactFile?.content).toContain('export function useDomainUiSaga');
        expect(reactFile?.content).toContain('export function useDomainSaga');
        expect(reactFile?.content).toContain('export function useFulfillOrderSaga');
        expect(reactFile?.content).toContain('export function useAuditRefundSaga');
      }
      if (target === 'tanstack') {
        const serverFns = files.find((f) => f.path === 'src/domain/server-fns.ts');
        expect(serverFns?.content).toContain('export const fulfillOrderSagaServerFn');
        expect(serverFns?.content).toContain('export const auditRefundSagaServerFn');
      }

      // Run oxlint domain-strict on emitted TS/TSX
      const lintDir = join(diskDir, `${target}-${tagSuffix}`);
      const lintPaths: string[] = [];
      for (const f of files) {
        if (!f.path.endsWith('.ts') && !f.path.endsWith('.tsx')) continue;
        const abs = join(lintDir, f.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, f.content, 'utf8');
        lintPaths.push(abs);
      }
      const oxlintRes = runOxlintDomainCheck(lintPaths);
      expect({ target, tagSuffix, ok: oxlintRes.ok, diagnostics: oxlintRes.diagnostics }).toEqual({
        target,
        tagSuffix,
        ok: true,
        diagnostics: [],
      });

      const stubFiles: GeneratedFile[] = [
        ...files,
        ...(domainImportPath
          ? [
              {
                path: `${prefix}domain-model.ts`,
                content: [
                  "import { Model } from '@teable/v2-domain';",
                  "export const FulfillmentApp = Model('FulfillmentApp', { entities: [] });",
                ].join('\n'),
              },
            ]
          : []),
      ];
      if (target === 'standalone') {
        expect(
          typecheckVirtualTargetFiles({
            tag: `${target}-${tagSuffix}-server`,
            files: stubFiles,
            prefix: 'server/',
            types: ['node'],
            ambientDts: null,
          })
        ).toEqual([]);
        expect(
          typecheckVirtualTargetFiles({
            tag: `${target}-${tagSuffix}-client`,
            files: stubFiles,
            prefix: 'client/',
            types: [],
            ambientDts: AMBIENT_MINIMAL_FETCH_DTS,
          })
        ).toEqual([]);
      } else {
        expect(
          typecheckVirtualTargetFiles({ tag: `${target}-${tagSuffix}`, files: stubFiles })
        ).toEqual([]);
      }
    };

    for (const target of ['nextjs', 'tanstack', 'standalone'] as const) {
      checkTarget(target, './domain-model', 'modeA');
      checkTarget(target, undefined, 'modeB');
    }
  }, 120_000);

  it('supports Saga-only domain models (zero entities/queries/commands) across targets', () => {
    const pingSaga = Saga.define('pingSaga', {
      input: Schema.Struct({ target: Schema.String }),
      steps: [{ name: 'ping', execute: (_ctx, input) => Effect.succeed({ ok: input.target }) }],
    });
    const ir = compileDomainSync(Model('SagaOnly', { entities: [], sagas: [pingSaga] }));

    for (const target of ['nextjs', 'tanstack', 'standalone'] as const) {
      const files = generateTargetArtifacts(target, ir);
      if (target === 'standalone') {
        expect(
          typecheckVirtualTargetFiles({
            tag: `saga-only-${target}-server`,
            files,
            prefix: 'server/',
            types: ['node'],
            ambientDts: null,
          })
        ).toEqual([]);
        expect(
          typecheckVirtualTargetFiles({
            tag: `saga-only-${target}-client`,
            files,
            prefix: 'client/',
            types: [],
            ambientDts: AMBIENT_MINIMAL_FETCH_DTS,
          })
        ).toEqual([]);
      } else {
        expect(typecheckVirtualTargetFiles({ tag: `saga-only-${target}`, files })).toEqual([]);
      }
    }
  }, 60_000);

  it('executes Mode B self-contained sagas-custom.ts + executeDomainSagaSteps over HTTP with auth guard, happy path, and strict LIFO rollback', async () => {
    const { ir } = buildSagaL2Domain();
    const files = generateTargetArtifacts('standalone', ir);

    const customSagasTs = `
import * as Effect from 'effect/Effect';
import {
  DomainOperationError,
  executeDomainSagaSteps,
  type DomainSagaRegistry,
} from './runtime';

export const customExecutionLog: string[] = [];

export function getCustomDomainSagaHandlers(): DomainSagaRegistry {
  return {
    fulfillOrder: (ctx) =>
      executeDomainSagaSteps({
        context: ctx,
        input: ctx.input,
        steps: [
          {
            name: 'reserveStock',
            execute: (_c, input) =>
              Effect.sync(() => {
                customExecutionLog.push('exec:reserveStock:' + String(input['orderId']));
                return { reservationId: 'res_' + String(input['orderId']) };
              }),
            compensate: (_c, res) =>
              Effect.sync(() => {
                const rid = typeof res === 'object' && res !== null ? Reflect.get(res, 'reservationId') : '';
                customExecutionLog.push('comp:reserveStock:' + String(rid));
              }),
          },
          {
            name: 'capturePayment',
            execute: (_c, input) =>
              Effect.sync(() => {
                customExecutionLog.push('exec:capturePayment:' + String(input['orderId']));
                return { chargeId: 'chg_' + String(input['orderId']) };
              }),
            compensate: (_c, res) =>
              Effect.sync(() => {
                const cid = typeof res === 'object' && res !== null ? Reflect.get(res, 'chargeId') : '';
                customExecutionLog.push('comp:capturePayment:' + String(cid));
              }),
          },
          {
            name: 'dispatchCarrier',
            execute: (_c, input) =>
              input['shouldFailStep3'] === true
                ? Effect.fail(
                    new DomainOperationError({
                      tag: 'PaymentDeclined',
                      message: 'Carrier booking rejected',
                      httpStatus: 409,
                    })
                  )
                : Effect.sync(() => {
                    customExecutionLog.push('exec:dispatchCarrier:' + String(input['orderId']));
                    return { trackingNo: 'trk_' + String(input['orderId']) };
                  }),
          },
        ],
      }),
  };
}
`;

    let currentSession: {
      readonly userId: string;
      readonly roles: ReadonlyArray<string>;
      readonly email?: string;
    } | null = null;

    const { load } = loadVirtualModules(
      files,
      { 'server/sagas-custom.ts': customSagasTs },
      {
        'node:async_hooks': nodeRequire('node:async_hooks'),
        'node:http': nodeRequire('node:http'),
      }
    );

    const runtimeExports = load('server/runtime.ts');
    const runtimeLiveExports = load('server/runtime-live.ts');
    const handlerExports = load('server/handler.ts');
    const sagasCustomExports = load('server/sagas-custom.ts');
    const customLog = sagasCustomExports['customExecutionLog'];
    if (!Array.isArray(customLog)) throw new Error('Expected customExecutionLog array');

    const runtime = runtimeLiveExports['domainRuntime'];
    const makeDomainAuthLayer = getExportFn(runtimeExports, 'makeDomainAuthLayer');
    const makeConfiguredDomainAppLayer = getExportFn(
      runtimeLiveExports,
      'makeConfiguredDomainAppLayer'
    );
    const createDomainAppRuntime = getExportFn(runtimeExports, 'createDomainAppRuntime');
    const createDomainFetchHandler = getExportFn(handlerExports, 'createDomainFetchHandler');

    // Swap runtime auth layer by mutating runtime? No singletons: test auth via verified session header or test direct runtime + handler!
    // In standalone auth, setting process.env.APP_SESSION_SECRET lets signDomainSessionToken sign JWTs that resolveSession verifies offline.
    const prevSecret = process.env['APP_SESSION_SECRET'];
    const prevOffline = process.env['DOMAIN_AUTH_OFFLINE_VERIFY'];
    const prevDisabled = process.env['TEABLE_DISABLE_AUTH'];
    process.env['APP_SESSION_SECRET'] = 'test-saga-l2-secret-0123456789abcdef';
    process.env['DOMAIN_AUTH_OFFLINE_VERIFY'] = '1';
    delete process.env['TEABLE_DISABLE_AUTH'];

    try {
      const authExports = load('server/auth.ts');
      const signDomainSessionToken = getExportFn(authExports, 'signDomainSessionToken');
      const operatorToken = await Promise.resolve(
        signDomainSessionToken({
          userId: 'usr_op1',
          roles: ['Operator'],
          email: 'op@teable.test',
        })
      );
      const viewerToken = await Promise.resolve(
        signDomainSessionToken({
          userId: 'usr_vw1',
          roles: ['Viewer'],
          email: 'viewer@teable.test',
        })
      );
      const rawHandler = createDomainFetchHandler();
      if (typeof rawHandler !== 'function') {
        throw new Error('Expected fetch handler function');
      }
      const fetchHandler = (req: Request): Promise<Response> =>
        Promise.resolve(Reflect.apply(rawHandler, undefined, [req]));

      // 1. Unauthenticated -> 401
      const res401 = await fetchHandler(
        new Request('https://saga.test/api/domain/saga/fulfillOrder', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ orderId: 'ord_1' }),
        })
      );
      expect(res401.status).toBe(401);
      expect(customLog).toEqual([]);

      // 2. Wrong role -> 403
      const res403 = await fetchHandler(
        new Request('https://saga.test/api/domain/saga/fulfillOrder', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(viewerToken)}`,
          },
          body: JSON.stringify({ orderId: 'ord_1' }),
        })
      );
      expect(res403.status).toBe(403);
      expect(customLog).toEqual([]);

      // 3. Invalid input -> 400 ValidationError
      const res400 = await fetchHandler(
        new Request('https://saga.test/api/domain/saga/fulfillOrder', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(operatorToken)}`,
          },
          body: JSON.stringify({ wrongField: 123 }),
        })
      );
      expect(res400.status).toBe(400);
      expect(await res400.json()).toMatchObject({
        ok: false,
        error: { _tag: 'ValidationError' },
      });

      // 4. Unknown saga -> 404
      const res404 = await fetchHandler(
        new Request('https://saga.test/api/domain/saga/missingSaga', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(operatorToken)}`,
          },
          body: JSON.stringify({}),
        })
      );
      expect(res404.status).toBe(404);

      // 5. Happy path -> HTTP 200 with DomainSagaExecutionResult
      customLog.length = 0;
      const resOk = await fetchHandler(
        new Request('https://saga.test/api/domain/saga/fulfillOrder', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(operatorToken)}`,
          },
          body: JSON.stringify({ orderId: 'ord_happy', shouldFailStep3: false }),
        })
      );
      expect(resOk.status).toBe(200);
      expect(await resOk.json()).toMatchObject({
        ok: true,
        data: {
          ok: true,
          output: { trackingNo: 'trk_ord_happy' },
          completedSteps: ['reserveStock', 'capturePayment', 'dispatchCarrier'],
        },
      });
      expect(customLog).toEqual([
        'exec:reserveStock:ord_happy',
        'exec:capturePayment:ord_happy',
        'exec:dispatchCarrier:ord_happy',
      ]);

      // 6. Step 3 failure -> HTTP 200 with { ok: true, data: { ok: false, compensatedSteps: ['capturePayment', 'reserveStock'] } }
      customLog.length = 0;
      const resFail = await fetchHandler(
        new Request('https://saga.test/api/domain/saga/fulfillOrder', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(operatorToken)}`,
          },
          body: JSON.stringify({ orderId: 'ord_fail', shouldFailStep3: true }),
        })
      );
      expect(resFail.status).toBe(200);
      expect(await resFail.json()).toMatchObject({
        ok: true,
        data: {
          ok: false,
          failedStep: 'dispatchCarrier',
          errorTag: 'PaymentDeclined',
          errorMessage: 'Carrier booking rejected',
          completedSteps: ['reserveStock', 'capturePayment'],
          compensatedSteps: ['capturePayment', 'reserveStock'],
          compensationErrors: [],
        },
      });
      expect(customLog).toEqual([
        'exec:reserveStock:ord_fail',
        'exec:capturePayment:ord_fail',
        'comp:capturePayment:chg_ord_fail',
        'comp:reserveStock:res_ord_fail',
      ]);

      // Also verify custom runtime via makeConfiguredDomainAppLayer + fulfillOrderSagaEffect
      const effectsExports = load('server/effects.ts');
      const fulfillOrderSagaEffect = getExportFn(effectsExports, 'fulfillOrderSagaEffect');
      const runDomainAction = getExportFn(effectsExports, 'runDomainAction');
      currentSession = { userId: 'usr_custom', roles: ['Admin'], email: 'admin@teable.test' };
      const customRuntime = createDomainAppRuntime(
        makeConfiguredDomainAppLayer({
          authLayer: makeDomainAuthLayer({
            getSession: async () => currentSession,
            isCustomResolver: true,
          }),
        })
      );
      customLog.length = 0;
      const effectRes = await Promise.resolve(
        runDomainAction(
          customRuntime,
          fulfillOrderSagaEffect({ orderId: 'ord_eff', shouldFailStep3: true })
        )
      );
      expect(effectRes).toMatchObject({
        ok: true,
        data: {
          ok: false,
          failedStep: 'dispatchCarrier',
          compensatedSteps: ['capturePayment', 'reserveStock'],
        },
      });
      void runtime;
    } finally {
      if (prevSecret === undefined) delete process.env['APP_SESSION_SECRET'];
      else process.env['APP_SESSION_SECRET'] = prevSecret;
      if (prevOffline === undefined) delete process.env['DOMAIN_AUTH_OFFLINE_VERIFY'];
      else process.env['DOMAIN_AUTH_OFFLINE_VERIFY'] = prevOffline;
      if (prevDisabled === undefined) delete process.env['TEABLE_DISABLE_AUTH'];
      else process.env['TEABLE_DISABLE_AUTH'] = prevDisabled;
    }
  });

  it('executes Mode A domainImportPath via buildDomainModelHooksLayer runSaga (happy path, LIFO rollback, and sagas-custom.ts override precedence)', async () => {
    const traceLog: string[] = [];
    const { model, ir, OrderIdSchema } = buildSagaL2Domain(traceLog);
    const files = generateTargetArtifacts('nextjs', ir, {
      domainImportPath: './domain-model',
    });

    const nextCacheCalls: string[] = [];
    const { load } = loadVirtualModules(
      files,
      {},
      {
        './domain-model': { FulfillmentApp: model },
        'next/cache': {
          revalidateTag: (tag: string) => nextCacheCalls.push(tag),
          unstable_cache: (fn: unknown) => fn,
        },
        'next/headers': {
          cookies: async () => ({ get: () => undefined }),
          headers: async () => ({ get: () => null }),
        },
        'next/navigation': { redirect: () => {} },
        'next/server': {
          NextRequest: class {},
          NextResponse: {
            json: (body: unknown, init?: { readonly status?: number }) => ({
              status: init?.status ?? 200,
              body,
              json: async () => body,
            }),
          },
        },
        react: { cache: (fn: unknown) => fn },
      }
    );

    const runtimeExports = load('lib/domain/runtime.ts');
    const runtimeLiveExports = load('lib/domain/runtime-live.ts');
    const effectsExports = load('lib/domain/effects.ts');

    const makeStaticDomainAuthLayer = getExportFn(runtimeExports, 'makeStaticDomainAuthLayer');
    const makeConfiguredDomainAppLayer = getExportFn(
      runtimeLiveExports,
      'makeConfiguredDomainAppLayer'
    );
    const createDomainAppRuntime = getExportFn(runtimeExports, 'createDomainAppRuntime');
    const fulfillOrderSagaEffect = getExportFn(effectsExports, 'fulfillOrderSagaEffect');
    const auditRefundSagaEffect = getExportFn(effectsExports, 'auditRefundSagaEffect');
    const runDomainAction = getExportFn(effectsExports, 'runDomainAction');
    const decodeUserId = getExportFn(runtimeExports, 'decodeUserId');

    const opRuntime = createDomainAppRuntime(
      makeConfiguredDomainAppLayer({
        authLayer: makeStaticDomainAuthLayer({
          userId: decodeUserId('usr_op_mode_a'),
          roles: ['Operator'],
        }),
      })
    );

    const orderId = Schema.decodeUnknownSync(OrderIdSchema)('ord_mode_a');

    // 1. Happy path through domain model's Teable.Saga.define
    traceLog.length = 0;
    const okRes = await Promise.resolve(
      runDomainAction(opRuntime, fulfillOrderSagaEffect({ orderId, shouldFailStep3: false }))
    );
    expect(okRes).toMatchObject({
      ok: true,
      data: {
        ok: true,
        output: { trackingNo: 'trk_ord_mode_a' },
        completedSteps: ['reserveStock', 'capturePayment', 'dispatchCarrier'],
      },
    });
    expect(traceLog).toEqual([
      'exec:reserveStock:ord_mode_a',
      'exec:capturePayment:ord_mode_a',
      'exec:dispatchCarrier:ord_mode_a',
    ]);

    // 2. Step 3 failure -> strict LIFO compensation through domain model's Teable.Saga.define
    traceLog.length = 0;
    const failRes = await Promise.resolve(
      runDomainAction(opRuntime, fulfillOrderSagaEffect({ orderId, shouldFailStep3: true }))
    );
    expect(failRes).toMatchObject({
      ok: true,
      data: {
        ok: false,
        failedStep: 'dispatchCarrier',
        errorTag: 'PaymentDeclined',
        completedSteps: ['reserveStock', 'capturePayment'],
        compensatedSteps: ['capturePayment', 'reserveStock'],
        compensationErrors: [],
      },
    });
    expect(traceLog).toEqual([
      'exec:reserveStock:ord_mode_a',
      'exec:capturePayment:ord_mode_a',
      'comp:capturePayment:chg_ord_mode_a',
      'comp:reserveStock:res_ord_mode_a',
    ]);

    // 3. Mode 'run' Saga (auditRefundSaga) executes through engine.executeSaga
    const auditRes = await Promise.resolve(runDomainAction(opRuntime, auditRefundSagaEffect({})));
    expect(auditRes).toMatchObject({
      ok: true,
      data: {
        ok: true,
        output: { audited: true },
        completedSteps: ['recordAudit'],
      },
    });

    // 4. Custom sagas-custom.ts handler overrides domain model for that saga while preserving fallback for others
    const overrideModule = loadVirtualModules(
      files,
      {
        'lib/domain/sagas-custom.ts': `
import * as Effect from 'effect/Effect';
import type { DomainSagaRegistry } from './runtime';
export function getCustomDomainSagaHandlers(): DomainSagaRegistry {
  return {
    auditRefundSaga: () =>
      Effect.succeed({
        ok: true,
        output: { overridden: true },
        completedSteps: ['customOverride'],
        receipts: [],
      }),
  };
}
`,
      },
      {
        './domain-model': { FulfillmentApp: model },
        'next/cache': {
          revalidateTag: (tag: string) => nextCacheCalls.push(tag),
          unstable_cache: (fn: unknown) => fn,
        },
        'next/headers': {
          cookies: async () => ({ get: () => undefined }),
          headers: async () => ({ get: () => null }),
        },
        'next/navigation': { redirect: () => {} },
        'next/server': {
          NextRequest: class {},
          NextResponse: {
            json: (body: unknown, init?: { readonly status?: number }) => ({
              status: init?.status ?? 200,
              body,
              json: async () => body,
            }),
          },
        },
        react: { cache: (fn: unknown) => fn },
      }
    );
    const ovRuntimeExports = overrideModule.load('lib/domain/runtime.ts');
    const ovRuntimeLive = overrideModule.load('lib/domain/runtime-live.ts');
    const ovEffects = overrideModule.load('lib/domain/effects.ts');
    const ovRuntime = getExportFn(
      ovRuntimeExports,
      'createDomainAppRuntime'
    )(
      getExportFn(
        ovRuntimeLive,
        'makeConfiguredDomainAppLayer'
      )({
        authLayer: getExportFn(
          ovRuntimeExports,
          'makeStaticDomainAuthLayer'
        )({
          userId: getExportFn(ovRuntimeExports, 'decodeUserId')('usr_ov'),
          roles: ['Operator'],
        }),
      })
    );
    const ovAudit = await Promise.resolve(
      getExportFn(ovEffects, 'runDomainAction')(
        ovRuntime,
        getExportFn(ovEffects, 'auditRefundSagaEffect')({})
      )
    );
    expect(ovAudit).toMatchObject({
      ok: true,
      data: { ok: true, output: { overridden: true }, completedSteps: ['customOverride'] },
    });
    traceLog.length = 0;
    const ovFulfill = await Promise.resolve(
      getExportFn(ovEffects, 'runDomainAction')(
        ovRuntime,
        getExportFn(ovEffects, 'fulfillOrderSagaEffect')({ orderId })
      )
    );
    expect(ovFulfill).toMatchObject({
      ok: true,
      data: { ok: true, output: { trackingNo: 'trk_ord_mode_a' } },
    });
    expect(traceLog).toHaveLength(3);
  });
});
