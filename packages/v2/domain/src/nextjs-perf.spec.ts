import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AMBIENT_NEXTJS_APP_DTS } from './__test-helpers__/ambient-framework-shims';
import { NEXTJS_RUNTIME_TEMPLATES } from './generated/nextjs-runtime-templates';
import {
  Auth,
  Command,
  compileDomainSync,
  count,
  Entity,
  generateTargetArtifacts,
  Model,
  Page,
  primary,
  Query,
  select,
  type DomainBindings,
  type GeneratedFile,
} from './index';

const nodeRequire = createRequire(import.meta.url);
const decodePerfUserId = Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand('UserId')));

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getModFn(
  mod: Readonly<Record<string, unknown>>,
  name: string
): (...args: unknown[]) => unknown {
  const fn = mod[name];
  if (typeof fn !== 'function') {
    throw new Error(`Expected function export '${name}'`);
  }
  return (...args: unknown[]) => Reflect.apply(fn, undefined, args);
}

function loadRealCoreTemplates(): Readonly<Record<string, string>> {
  return {
    'lib/domain/_core/runtime.ts': NEXTJS_RUNTIME_TEMPLATES['runtime.ts'],
    'lib/domain/_core/remote-bridge.ts': NEXTJS_RUNTIME_TEMPLATES['remote-bridge.ts'],
    'lib/domain/_core/effects.ts': NEXTJS_RUNTIME_TEMPLATES['effects.ts'],
    'lib/domain/_core/react.ts': NEXTJS_RUNTIME_TEMPLATES['react.ts'],
    'lib/domain/_core/ui.tsx': NEXTJS_RUNTIME_TEMPLATES['ui.tsx'],
    'lib/domain/_core/client.ts': NEXTJS_RUNTIME_TEMPLATES['client.ts'],
  };
}

function typecheckWithRealTemplates(
  files: ReadonlyArray<GeneratedFile>,
  extraOptions: Partial<ts.CompilerOptions> = {}
): ReadonlyArray<string> {
  const realTpls = loadRealCoreTemplates();
  const patchedFiles = files.map((f) =>
    f.path in realTpls ? { ...f, content: realTpls[f.path]! } : f
  );
  const pkgRoot = resolve(import.meta.dirname, '..');
  const stubPath = resolve(pkgRoot, '__virtual_nextjs_perf__/ambient.d.ts');
  const virtualMap = new Map<string, string>([[stubPath, AMBIENT_NEXTJS_APP_DTS]]);
  const rootNames: string[] = [stubPath];

  for (const f of patchedFiles) {
    const abs = resolve(pkgRoot, '__virtual_nextjs_perf__', f.path);
    virtualMap.set(abs, f.content.replace(/^\/\/ @ts-nocheck\r?\n/m, ''));
    if (f.path.endsWith('.ts') || f.path.endsWith('.tsx') || f.path.endsWith('.d.ts')) {
      rootNames.push(abs);
    }
  }

  const options: ts.CompilerOptions = {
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
    ...extraOptions,
  };

  const host = ts.createCompilerHost(options);
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  const origDirExists = host.directoryExists?.bind(host);

  const hasVirtualDir = (dirName: string): boolean => {
    const norm = resolve(dirName);
    const prefix = norm.endsWith('/') ? norm : `${norm}/`;
    for (const key of virtualMap.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  host.getSourceFile = (fileName, lang, onErr) => {
    const norm = resolve(fileName);
    const v = virtualMap.get(norm);
    return v !== undefined
      ? ts.createSourceFile(
          fileName,
          v,
          lang,
          undefined,
          fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : undefined
        )
      : origGet(fileName, lang, onErr);
  };
  host.fileExists = (fileName) => virtualMap.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => virtualMap.get(resolve(fileName)) ?? origRead(fileName);
  host.directoryExists = (dirName) => hasVirtualDir(dirName) || Boolean(origDirExists?.(dirName));

  const program = ts.createProgram(rootNames, options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || virtualMap.has(resolve(d.file.fileName)))
    .map((d) => {
      const pos =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      const loc = d.file ? `${d.file.fileName}:${(pos?.line ?? 0) + 1}` : 'global';
      return `${loc}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
}

function transpileAndLoadCjs(
  source: string,
  mocks: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const stripped = source.replace(/^\s*\/\/\s*@ts-nocheck\s*\n/m, '');
  const { outputText } = ts.transpileModule(stripped, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const modExports: Record<string, unknown> = {};
  new Function('exports', 'module', 'require', outputText)(
    modExports,
    { exports: modExports },
    (id: string) => {
      if (id in mocks) return mocks[id];
      if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
      return {};
    }
  );
  return modExports;
}

const CORE_PERF_RUNTIME_MOD = transpileAndLoadCjs(NEXTJS_RUNTIME_TEMPLATES['runtime.ts'], {});
const CORE_PERF_BRIDGE_MOD = transpileAndLoadCjs(NEXTJS_RUNTIME_TEMPLATES['remote-bridge.ts'], {
  './runtime': CORE_PERF_RUNTIME_MOD,
});

function clearAnonymousV2QueryFallbackCache(): void {
  getModFn(CORE_PERF_BRIDGE_MOD, 'clearAnonymousV2QueryFallbackCache')();
}

function createTeableRemoteBridge(config: Readonly<Record<string, unknown>>): {
  readonly executeQuery: (
    name: string,
    input?: Record<string, unknown>,
    actor?: unknown
  ) => Promise<unknown>;
  readonly executeCommand: (
    name: string,
    input: Record<string, unknown>,
    actor?: unknown
  ) => Promise<unknown>;
} {
  const bridge = getModFn(CORE_PERF_BRIDGE_MOD, 'createTeableRemoteBridge')(config);
  if (
    !isPlainRecord(bridge) ||
    typeof bridge.executeQuery !== 'function' ||
    typeof bridge.executeCommand !== 'function'
  ) {
    throw new Error('Expected bridge from createTeableRemoteBridge');
  }
  const eq = bridge.executeQuery;
  const ec = bridge.executeCommand;
  return {
    executeQuery: (name, input, actor) =>
      Promise.resolve(Reflect.apply(eq, bridge, [name, input, actor])),
    executeCommand: (name, input, actor) =>
      Promise.resolve(Reflect.apply(ec, bridge, [name, input, actor])),
  };
}

function requireDomainAccess(
  authOrRuntime: unknown,
  guard: Readonly<Record<string, unknown>>,
  options?: Readonly<Record<string, unknown>>
): Promise<unknown> {
  return Promise.resolve(
    getModFn(CORE_PERF_RUNTIME_MOD, 'requireDomainAccess')(authOrRuntime, guard, options)
  );
}

function makePerfAppRuntime(
  runtimeMod: Readonly<Record<string, unknown>>,
  opts: {
    readonly executeQuery?: (name: string, input?: unknown, actor?: unknown) => Promise<unknown>;
    readonly authLayer?: unknown;
    readonly getSession?: () => Promise<unknown>;
  }
): unknown {
  const repositoryLayer = getModFn(
    runtimeMod,
    'makePromiseDomainRepositoryLayer'
  )({
    executeQuery: opts.executeQuery ?? (async () => []),
    executeCommand: async () => ({}),
  });
  const authLayer =
    opts.authLayer ??
    getModFn(
      runtimeMod,
      'makeDomainAuthLayer'
    )({
      getSession: opts.getSession ?? (async () => null),
      isCustomResolver: Boolean(opts.getSession),
    });
  const appLayer = getModFn(
    runtimeMod,
    'makeDomainAppLayer'
  )({
    repositoryLayer,
    authLayer,
  });
  return getModFn(runtimeMod, 'createDomainAppRuntime')(appLayer);
}

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signForwardedHeader(
  sessionToken: string,
  payload: unknown,
  secret: string,
  expMs = Date.now() + 15_000
): Promise<string> {
  const encoder = new TextEncoder();
  const expStr = String(expMs);
  const payloadB64 = encodeBase64UrlBytes(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    new Uint8Array(encoder.encode(`${sessionToken}.${expStr}.${payloadB64}`))
  );
  const sigB64 = encodeBase64UrlBytes(new Uint8Array(sigBuf));
  return `${expStr}.${payloadB64}.${sigB64}`;
}

function buildMultiPageDomain() {
  const Member = Entity('Member', {
    email: Schema.NonEmptyString.pipe(primary),
    name: Schema.NonEmptyString,
    phone: Schema.optional(Schema.String),
    department: Schema.String,
    status: select(['Active', 'Disabled']),
    role: select(['Admin', 'SalesRep']),
  });
  const Deal = Entity('Deal', {
    title: Schema.NonEmptyString.pipe(primary),
    ownerEmail: Schema.String,
    amount: Schema.Number,
    stage: select(['Open', 'Won']),
  });
  const Note = Entity('Note', {
    body: Schema.NonEmptyString.pipe(primary),
  });

  const appAuth = Auth.identity({
    profile: Member,
    emailField: 'email',
    roleField: 'role',
    providers: ['teable'],
  });

  const ActiveOnly = Auth.authorize('ActiveOnly', {
    identity: appAuth,
    target: Deal,
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.forbidIf(ctx.actor.profile.status.eq('Disabled'), 'Disabled staff member');
        yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
        yield* ctx.requireActor(ctx.actor.email.isNotEmpty());
        yield* ctx.requireRecord((f) => f.ownerEmail.eq(ctx.actor.email));
      }),
  });

  const listDeals = Query.records('listDeals', { from: Deal, auth: ActiveOnly });
  const dealSummary = Query.aggregate('dealSummary', {
    from: Deal,
    auth: ActiveOnly,
    metrics: () => ({ total: count() }),
  });
  const listPublicNotes = Query.records('listPublicNotes', { from: Note, auth: Auth.public() });
  const listActiveNotes = Query.records('listActiveNotes', { from: Note, auth: ActiveOnly });

  const createDeal = Command.create('createDeal', { target: Deal, auth: ActiveOnly });
  const updateDeal = Command.update('updateDeal', { target: Deal, auth: ActiveOnly });
  const deleteDeal = Command.delete('deleteDeal', { target: Deal, auth: ActiveOnly });

  const HomePage = Page('Home', {
    route: '/',
    queries: { notes: listPublicNotes },
  });
  const DealsPage = Page('Deals', {
    route: '/deals',
    auth: ActiveOnly,
    queries: { deals: listDeals, summary: dealSummary },
  });
  const PipelinePage = Page('Pipeline', {
    route: '/pipeline',
    auth: ActiveOnly,
    queries: { deals: listDeals },
  });
  const MixedPublicPage = Page('MixedPublic', {
    route: '/mixed',
    auth: Auth.public(),
    queries: { activeNotes: listActiveNotes, publicNotes: listPublicNotes },
  });

  const model = Model('PerfPortal', {
    entities: [Member, Deal, Note],
    auth: appAuth,
    queries: [listDeals, dealSummary, listPublicNotes, listActiveNotes],
    commands: [createDeal, updateDeal, deleteDeal],
    pages: [HomePage, DealsPage, PipelinePage, MixedPublicPage],
  });
  const ir = compileDomainSync(model);
  const bindings: DomainBindings = {
    modelName: ir.modelName,
    entities: {
      Member: {
        tableId: 'tblMemPerf000000001',
        primaryFieldId: 'fldMemEmail00000001',
        writeMode: 'open',
        fields: {
          email: 'fldMemEmail00000001',
          name: 'fldMemName000000002',
          phone: 'fldMemPhone00000003',
          department: 'fldMemDept000000004',
          status: 'fldMemStatus0000005',
          role: 'fldMemRole000000006',
        },
        fieldMeta: {},
        views: {},
      },
      Deal: {
        tableId: 'tblDealPerf00000001',
        primaryFieldId: 'fldDealTitle0000001',
        writeMode: 'open',
        fields: {
          title: 'fldDealTitle0000001',
          ownerEmail: 'fldDealOwner0000002',
          amount: 'fldDealAmount000003',
          stage: 'fldDealStage0000004',
        },
        fieldMeta: {},
        views: {},
      },
      Note: {
        tableId: 'tblNotePerf00000001',
        primaryFieldId: 'fldNoteBody00000001',
        writeMode: 'open',
        fields: { body: 'fldNoteBody00000001' },
        fieldMeta: {},
        views: {},
      },
    },
    queries: {
      listDeals: 'listDeals',
      dealSummary: 'dealSummary',
      listPublicNotes: 'listPublicNotes',
      listActiveNotes: 'listActiveNotes',
    },
    workflows: {},
    routines: {},
  };

  return { ir, bindings };
}

describe('Next.js performance, auth deduplication, and security contracts', () => {
  afterEach(() => {
    clearAnonymousV2QueryFallbackCache();
    vi.restoreAllMocks();
  });

  it('requireDomainAccess skips getSession for public guards, respects options.actor, and enforces AuthN/AuthZ', async () => {
    let getSessionCalls = 0;
    const activeActor = {
      userId: decodePerfUserId('usr_1'),
      email: 'alice@acme.test',
      roles: ['SalesRep'],
      profile: { status: 'Active' },
    };
    const disabledActor = {
      userId: decodePerfUserId('usr_2'),
      email: 'bob@acme.test',
      roles: ['SalesRep'],
      profile: { status: 'Disabled' },
    };
    let currentSession: typeof activeActor | null = activeActor;
    const bridge = {
      getSession: async () => {
        getSessionCalls += 1;
        return currentSession;
      },
      executeQuery: async () => [],
      executeCommand: async () => ({}),
    };

    const publicGuard = { mode: 'public', roles: [] };
    expect(await requireDomainAccess(bridge, publicGuard)).toBeNull();
    expect(getSessionCalls).toBe(0);

    expect(await requireDomainAccess(bridge, publicGuard, { resolvePublicSession: true })).toEqual(
      activeActor
    );
    expect(getSessionCalls).toBe(1);

    expect(await requireDomainAccess(bridge, publicGuard, { actor: activeActor })).toEqual(
      activeActor
    );
    expect(getSessionCalls).toBe(1);

    const activePolicyGuard = {
      mode: 'required',
      roles: [],
      policies: [
        {
          name: 'ActiveOnly',
          rules: [
            {
              kind: 'forbidIf',
              conditions: [
                {
                  kind: 'actorField',
                  source: 'profileField',
                  field: 'status',
                  operator: 'is',
                  value: 'Disabled',
                },
              ],
              message: 'Disabled staff',
            },
          ],
        },
      ],
    };

    // Explicit actor bypasses getSession() while still enforcing AuthN + AuthZ
    expect(await requireDomainAccess(bridge, activePolicyGuard, { actor: activeActor })).toEqual(
      activeActor
    );
    expect(getSessionCalls).toBe(1);

    await expect(
      requireDomainAccess(bridge, activePolicyGuard, { actor: null })
    ).rejects.toMatchObject({ _tag: 'Unauthorized' });
    await expect(
      requireDomainAccess(bridge, activePolicyGuard, { actor: disabledActor })
    ).rejects.toMatchObject({ _tag: 'Forbidden', message: 'Disabled staff' });
    expect(getSessionCalls).toBe(1);

    // Revoked / disabled session without actor calls getSession() and rejects immediately
    currentSession = null;
    await expect(requireDomainAccess(bridge, activePolicyGuard)).rejects.toMatchObject({
      _tag: 'Unauthorized',
    });
    currentSession = disabledActor;
    await expect(requireDomainAccess(bridge, activePolicyGuard)).rejects.toMatchObject({
      _tag: 'Forbidden',
    });
    expect(getSessionCalls).toBe(3);

    // enforceAuthz: false preserves AuthN (rejects null) while skipping AuthZ
    expect(await requireDomainAccess(bridge, activePolicyGuard, { enforceAuthz: false })).toEqual(
      disabledActor
    );
  });

  it('deduplicates guards/policies, emits React.cache + HMAC verification + requiredFields, omits global loading UI, and passes strict TS', () => {
    const { ir, bindings } = buildMultiPageDomain();
    const files = generateTargetArtifacts('nextjs', ir, { bindings, includePageStubs: true });

    expect(typecheckWithRealTemplates(files)).toEqual([]);
    expect(typecheckWithRealTemplates(files, { strict: false, strictNullChecks: false })).toEqual(
      []
    );

    const authTs = files.find((f) => f.path === 'lib/domain/auth.ts')!.content;
    const queriesTs = files.find((f) => f.path === 'lib/domain/queries.ts')!.content;
    const actionsTs = files.find((f) => f.path === 'lib/domain/actions.ts')!.content;
    const pagesTs = files.find((f) => f.path === 'lib/domain/pages.ts')!.content;
    const effectsTs = files.find((f) => f.path === 'lib/domain/effects.ts')!.content;
    const remoteBridgeTs = files.find((f) => f.path === 'lib/domain/remote-bridge.ts')!.content;

    // 1. auth.ts: React.cache, headers, verifyForwardedSessionHeader, requiredFields, deduplicated guards
    expect(authTs).toContain("import * as React from 'react';");
    expect(authTs).toContain("import { cookies, headers } from 'next/headers';");
    expect(authTs).toContain('memoizePerRequest');
    expect(authTs).toContain('resolveAppSessionCookieTokenCached');
    expect(authTs).toContain('resolveDomainAuthSessionCached');
    expect(authTs).toContain('export function makeAppDomainAuthLayer(');
    expect(authTs).toContain('isCustomResolver');
    expect(authTs).toContain('verifyForwardedSessionHeader');
    expect(authTs).toContain('x-teable-verified-session');
    expect(authTs).toContain('"requiredFields": [\n    "role",\n    "status"\n  ]');
    expect(authTs).not.toContain('Object.keys(cfg.fields)');
    expect(authTs).toContain('const AUTH_POLICY_0: ReadonlyArray<AuthzPolicyMeta> =');
    expect(authTs).toContain('const AUTH_GUARD_0: AuthGuardMeta =');
    // The policy string appears ONLY once inside AUTH_POLICY_0 rather than repeated across every query/command/page
    expect(authTs.match(/Disabled staff member/g)).toHaveLength(1);
    expect(authTs).toContain(
      'if (!guard || (guard.mode === "public" && !guard.policies?.length)) {\n    return null;'
    );
    expect(authTs).toContain('{ resolvePublicSession: false }');

    // No circular runtime imports from auth.ts
    for (const forbidden of ['./queries', './actions', './pages', './effects', './remote-bridge']) {
      expect(authTs).not.toContain(forbidden);
    }

    // 2. queries.ts / actions.ts / pages.ts / effects.ts / remote-bridge.ts reuse guards without inline dumps
    expect(queriesTs).toContain("from './effects'");
    expect(queriesTs).toContain('actorOverride?: DomainSession | null');
    expect(queriesTs).not.toContain('Disabled staff member');

    expect(actionsTs).toContain("from './effects'");
    expect(actionsTs).not.toContain('Disabled staff member');

    expect(effectsTs).toContain('DOMAIN_QUERY_AUTH_GUARDS["listDeals"]!');
    expect(effectsTs).toContain('DOMAIN_COMMAND_AUTH_GUARDS["createDeal"]!');

    expect(pagesTs).toContain("import { DOMAIN_PAGE_AUTH_GUARDS } from './auth';");
    expect(pagesTs).toContain(
      'const actor = await domainRuntime.runPromise(requireDomainAccessEffect(DOMAIN_PAGE_AUTH_GUARDS["Deals"]!, { resolvePublicSession: true }));'
    );
    expect(pagesTs).toContain('queryListDeals(undefined, actor)');
    expect(pagesTs).toContain('queryDealSummary(undefined, actor)');
    expect(pagesTs).toContain('queryListActiveNotes(undefined, actor ?? undefined)');
    expect(pagesTs).toContain('queryListPublicNotes(undefined, actor)');
    expect(pagesTs).not.toContain('Disabled staff member');

    expect(effectsTs).toContain(
      "import { DOMAIN_COMMAND_AUTH_GUARDS, DOMAIN_QUERY_AUTH_GUARDS } from './auth';"
    );
    expect(effectsTs).not.toContain('Disabled staff member');

    expect(remoteBridgeTs).toContain('DOMAIN_COMMAND_AUTH_GUARDS');
    expect(remoteBridgeTs).toContain('commandGuards: DOMAIN_COMMAND_AUTH_GUARDS,');
    expect(remoteBridgeTs).not.toContain('authzGuard');
    expect(remoteBridgeTs).not.toContain('Disabled staff member');

    // 3. No global app/loading.tsx emitted (transition UI belongs to the app author)
    expect(files.find((f) => f.path === 'app/loading.tsx')).toBeUndefined();
  });

  it('verifies x-teable-verified-session HMAC contract, UTF-8 names, requiredFields fast-path, React.cache, and security rejections', async () => {
    const { ir, bindings } = buildMultiPageDomain();
    const files = generateTargetArtifacts('nextjs', ir, { bindings });
    const realTpls = loadRealCoreTemplates();

    const coreRuntimeMod = transpileAndLoadCjs(realTpls['lib/domain/_core/runtime.ts']!, {});
    const runtimeMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/runtime.ts')!.content,
      { './_core/runtime': coreRuntimeMod }
    );
    const publicRoutesMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/public-routes.ts')!.content,
      {}
    );

    let cookieToken: string | undefined;
    let forwardedHeader: string | null = null;
    let cookieReadCount = 0;
    let requestCacheMap = new Map<unknown, unknown>();
    const redirects: string[] = [];

    const mockReactWithCache = {
      cache:
        (fn: (...args: unknown[]) => unknown) =>
        (...args: unknown[]): unknown => {
          if (requestCacheMap.has(fn)) return requestCacheMap.get(fn);
          const result = fn(...args);
          requestCacheMap.set(fn, result);
          return result;
        },
    };

    let authModRef: Record<string, unknown> = {};
    const authMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/auth.ts')!.content,
      {
        react: mockReactWithCache,
        'next/headers': {
          cookies: async () => {
            cookieReadCount += 1;
            return {
              get: (name: string) =>
                name === 'app_session' && cookieToken ? { name, value: cookieToken } : undefined,
            };
          },
          headers: async () => ({
            get: (name: string) =>
              name.toLowerCase() === 'x-teable-verified-session' ? forwardedHeader : null,
          }),
        },
        'next/navigation': {
          redirect: (url: string) => {
            redirects.push(url);
            throw new Error(`NEXT_REDIRECT:${url}`);
          },
        },
        'next/server': {
          NextRequest: class {},
          NextResponse: { json: (b: unknown, init?: { status?: number }) => ({ b, init }) },
        },
        './runtime': runtimeMod,
        './public-routes': publicRoutesMod,
        './runtime-live': {
          get domainRuntime() {
            return makePerfAppRuntime(runtimeMod, { authLayer: authModRef.domainAuthLayer });
          },
        },
      }
    );
    authModRef = authMod;

    const resolveSession = (): Promise<unknown> =>
      Promise.resolve(getModFn(authMod, 'resolveDomainAuthSession')());
    const resolveCookie = (): Promise<unknown> =>
      Promise.resolve(getModFn(authMod, 'resolveAppSessionCookieToken')());
    const requirePageAuth = (pageName: string): Promise<unknown> =>
      Promise.resolve(getModFn(authMod, 'requirePageAuth')(pageName));

    const prevEnv = { ...process.env };
    const prevFetch = globalThis.fetch;
    try {
      process.env.TEABLE_API_URL = 'https://platform.example.test';
      process.env.TEABLE_BASE_ID = 'bsePerf01';
      process.env.TEABLE_APP_ID = 'appPerf01';
      process.env.TEABLE_APP_TOKEN = 'hmac-shared-secret';
      process.env.NODE_ENV = 'production';
      delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;
      delete process.env.NEXT_PUBLIC_AUTH_PROVIDERS;

      const fetchCalls: string[] = [];
      let validateSessionResponse = () =>
        new Response(JSON.stringify({ user: null }), { status: 200 });
      const mockGlobalFetch: typeof fetch = async (input) => {
        const url = String(input);
        fetchCalls.push(url);
        if (url.includes('/auth/validate-session')) {
          return validateSessionResponse();
        }
        if (url.includes('/record/recMemAlice')) {
          return new Response(
            JSON.stringify({
              id: 'recMemAlice',
              fields: {
                fldMemEmail00000001: 'alice@acme.test',
                fldMemName000000002: '张伟',
                fldMemRole000000006: 'SalesRep',
                fldMemStatus0000005: 'Disabled',
              },
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      };
      globalThis.fetch = mockGlobalFetch;

      // 1. Public page skips resolveDomainAuthSession & cookies completely
      cookieToken = `aps_${'a'.repeat(43)}`;
      expect(await requirePageAuth('Home')).toBeNull();
      expect(cookieReadCount).toBe(0);
      expect(fetchCalls).toHaveLength(0);

      // 2. Valid signed x-teable-verified-session with UTF-8 multi-byte name & requiredFields ('role', 'status')
      //    -> 0 /auth/validate-session fetches, 0 remote profile record fetches, memoized per request via React.cache
      forwardedHeader = await signForwardedHeader(
        cookieToken,
        {
          user: {
            id: 'apu_alice',
            email: 'alice@acme.test',
            profile: { name: '张伟', role: 'Admin', status: 'Active' },
          },
          session: {
            principalId: 'apu_alice',
            recordId: 'recMemAlice',
            sessionId: 'ses_1',
          },
        },
        'hmac-shared-secret'
      );

      const s1 = await resolveSession();
      const s2 = await resolveSession();
      const c1 = await resolveCookie();
      expect(s1).toEqual({
        userId: 'apu_alice',
        email: 'alice@acme.test',
        roles: ['Admin'],
        profile: {
          principalId: 'apu_alice',
          recordId: 'recMemAlice',
          sessionId: 'ses_1',
          name: '张伟',
          role: 'Admin',
          status: 'Active',
        },
      });
      expect(s2).toEqual(s1);
      expect(c1).toBe(cookieToken);
      expect(fetchCalls).toHaveLength(0);
      expect(cookieReadCount).toBe(1);

      // 3. New request (fresh React.cache): signed header missing requiredFields ('role', 'status')
      //    -> still skips /auth/validate-session, fetches remote profile once, and Disabled enforces Forbidden!
      requestCacheMap = new Map();
      forwardedHeader = await signForwardedHeader(
        cookieToken,
        {
          user: { id: 'apu_alice', email: 'alice@acme.test', profile: { name: '张伟' } },
          session: { principalId: 'apu_alice', recordId: 'recMemAlice' },
        },
        'hmac-shared-secret'
      );
      await expect(requirePageAuth('Deals')).rejects.toMatchObject({
        _tag: 'Forbidden',
        message: 'Disabled staff member',
      });
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]).toContain('/api/table/tblMemPerf000000001/record/recMemAlice');

      // 4. Security rejections -> all ignore header and fall back to live validatePlatformSessionToken (revoked -> null)
      const validPayload = {
        user: {
          id: 'apu_alice',
          email: 'alice@acme.test',
          profile: { role: 'Admin', status: 'Active' },
        },
      };
      const goodHeader = await signForwardedHeader(cookieToken, validPayload, 'hmac-shared-secret');
      const [, payloadPart, sigPart] = goodHeader.split('.');
      const tamperedPayload = `${Date.now() + 15_000}.${encodeBase64UrlBytes(
        new TextEncoder().encode(
          JSON.stringify({
            user: {
              id: 'apu_evil',
              email: 'evil@acme.test',
              profile: { role: 'Admin', status: 'Active' },
            },
          })
        )
      )}.${sigPart}`;

      const invalidHeaders: ReadonlyArray<string> = [
        // Expired timestamp
        await signForwardedHeader(cookieToken, validPayload, 'hmac-shared-secret', Date.now() - 1),
        // Far-future TTL > 60_000ms
        await signForwardedHeader(
          cookieToken,
          validPayload,
          'hmac-shared-secret',
          Date.now() + 120_000
        ),
        // Non-digit exp
        `123abc.${payloadPart}.${sigPart}`,
        // Tampered payload
        tamperedPayload,
        // Wrong cookie token bound to signature
        await signForwardedHeader(`aps_${'b'.repeat(43)}`, validPayload, 'hmac-shared-secret'),
        // Missing user.id
        await signForwardedHeader(
          cookieToken,
          { user: { id: '', email: 'alice@acme.test' } },
          'hmac-shared-secret'
        ),
      ];

      validateSessionResponse = () => new Response(JSON.stringify({ user: null }), { status: 200 });
      for (const bad of invalidHeaders) {
        requestCacheMap = new Map();
        forwardedHeader = bad;
        const prevCalls = fetchCalls.length;
        expect(await resolveSession()).toBeNull();
        expect(fetchCalls).toHaveLength(prevCalls + 1);
        expect(fetchCalls[prevCalls]).toContain('/auth/validate-session');
      }

      // Missing secret -> never trusts forwarded header (falls back to validatePlatformSessionToken -> null env -> null)
      requestCacheMap = new Map();
      forwardedHeader = goodHeader;
      delete process.env.TEABLE_APP_TOKEN;
      delete process.env.TEABLE_API_TOKEN;
      expect(await resolveSession()).toBeNull();
    } finally {
      globalThis.fetch = prevFetch;
      for (const key of [
        'TEABLE_API_URL',
        'TEABLE_BASE_ID',
        'TEABLE_APP_ID',
        'TEABLE_APP_TOKEN',
        'TEABLE_API_TOKEN',
        'DOMAIN_AUTH_OFFLINE_VERIFY',
        'NEXT_PUBLIC_AUTH_PROVIDERS',
        'NODE_ENV',
      ]) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
    }
  });

  it('caches anonymous public query 401 fallback in remote-bridge for 5m without affecting authed/protected queries, and enforces commandGuards', async () => {
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      fetchCalls.push({ url, method });
      if (url.includes('/api/v2/queries/execute')) {
        return new Response(
          JSON.stringify({ code: 'APP_HOST_MISSING_SESSION', message: 'App session required' }),
          { status: 401 }
        );
      }
      if (url.includes('/api/table/tblNote01/record?fieldKeyType=id&take=1000')) {
        return new Response(
          JSON.stringify({
            records: [{ id: 'recN1', fields: { fldBody01: 'Public note' } }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/table/tblDeal01/record/recOther')) {
        return new Response(
          JSON.stringify({
            id: 'recOther',
            fields: { fldTitle01: 'Other', fldOwner02: 'bob@acme.test' },
          }),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    let sessionToken: string | undefined;
    const baseCfg = {
      endpoint: 'https://cache-test.teable.test',
      token: 'tok_cache_123456789012',
      fetch: mockFetch,
      getSessionToken: async () => sessionToken,
      getSession: async () => ({
        userId: decodePerfUserId('u1'),
        email: 'alice@acme.test',
        roles: ['SalesRep'],
      }),
      entities: {
        Note: { tableId: 'tblNote01', fields: { body: 'fldBody01' } },
        Deal: { tableId: 'tblDeal01', fields: { title: 'fldTitle01', ownerEmail: 'fldOwner02' } },
      },
      queryDefinitions: {
        publicNotes: {
          tableId: 'tblNote01',
          kind: 'records',
          select: [{ fieldId: 'fldBody01', alias: 'body' }],
        },
        privateNotes: {
          tableId: 'tblNote01',
          kind: 'records',
          select: [{ fieldId: 'fldBody01', alias: 'body' }],
        },
      },
      queryGuards: {
        publicNotes: { mode: 'public', roles: [] },
        privateNotes: { mode: 'required', roles: [] },
      },
      commands: {
        updateDeal: { kind: 'update', targetEntity: 'Deal' },
      },
      commandGuards: {
        updateDeal: {
          mode: 'required',
          roles: [],
          policies: [
            {
              name: 'OwnDeal',
              rules: [
                {
                  kind: 'requireRecord',
                  predicates: [
                    {
                      entity: 'Deal',
                      field: 'ownerEmail',
                      operator: 'is',
                      value: { _kind: 'AuthActorValueRef', source: 'email' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    };

    const bridge = createTeableRemoteBridge(baseCfg);

    // 1st anonymous public query hits /api/v2/queries/execute (401) + fallback GET = 2 fetches
    expect(await bridge.executeQuery('publicNotes')).toEqual([{ body: 'Public note' }]);
    expect(fetchCalls.map((c) => c.url)).toEqual([
      'https://cache-test.teable.test/api/v2/queries/execute',
      'https://cache-test.teable.test/api/table/tblNote01/record?fieldKeyType=id&take=1000',
    ]);

    // 2nd anonymous public query skips wasted 401 RTT -> 1 fetch only!
    fetchCalls.length = 0;
    expect(await bridge.executeQuery('publicNotes')).toEqual([{ body: 'Public note' }]);
    expect(fetchCalls.map((c) => c.url)).toEqual([
      'https://cache-test.teable.test/api/table/tblNote01/record?fieldKeyType=id&take=1000',
    ]);

    // After 5-minute TTL expiry, anonymous public query tries /api/v2/queries/execute again
    const baseNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => baseNow + 5 * 60 * 1000 + 1);
    fetchCalls.length = 0;
    expect(await bridge.executeQuery('publicNotes')).toEqual([{ body: 'Public note' }]);
    expect(fetchCalls.map((c) => c.url)).toEqual([
      'https://cache-test.teable.test/api/v2/queries/execute',
      'https://cache-test.teable.test/api/table/tblNote01/record?fieldKeyType=id&take=1000',
    ]);
    vi.restoreAllMocks();

    // Protected query NEVER uses anonymous cache -> hits /api/v2/queries/execute and throws 401
    fetchCalls.length = 0;
    await expect(bridge.executeQuery('privateNotes')).rejects.toMatchObject({
      _tag: 'Unauthorized',
      status: 401,
    });
    expect(fetchCalls.map((c) => c.url)).toEqual([
      'https://cache-test.teable.test/api/v2/queries/execute',
    ]);

    // Authenticated query (aps_...) NEVER uses anonymous cache -> hits /api/v2/queries/execute and throws 401
    fetchCalls.length = 0;
    sessionToken = `aps_${'z'.repeat(43)}`;
    await expect(bridge.executeQuery('publicNotes')).rejects.toMatchObject({
      _tag: 'Unauthorized',
      status: 401,
    });
    expect(fetchCalls.map((c) => c.url)).toEqual([
      'https://cache-test.teable.test/api/v2/queries/execute',
    ]);

    // Command guard derived via config.commandGuards (without meta.authzGuard) enforces Forbidden
    sessionToken = undefined;
    await expect(
      bridge.executeCommand(
        'updateDeal',
        { id: 'recOther', title: 'X' },
        {
          userId: decodePerfUserId('u1'),
          email: 'alice@acme.test',
          roles: ['SalesRep'],
        }
      )
    ).rejects.toMatchObject({ _tag: 'Forbidden' });
  });

  it('propagates actor once from pages.ts to queries.ts without extra getSession calls and preserves public/mixed page AuthN', async () => {
    const { ir, bindings } = buildMultiPageDomain();
    const files = generateTargetArtifacts('nextjs', ir, { bindings });
    const realTpls = loadRealCoreTemplates();

    let sessionCalls = 0;
    let currentSession: {
      readonly userId: ReturnType<typeof decodePerfUserId>;
      readonly email: string;
      readonly roles: ReadonlyArray<string>;
      readonly profile: { readonly status: string };
    } | null = {
      userId: decodePerfUserId('usr_1'),
      email: 'alice@acme.test',
      roles: ['Admin'],
      profile: { status: 'Active' },
    };

    const coreRuntimeMod = transpileAndLoadCjs(realTpls['lib/domain/_core/runtime.ts']!, {});
    const runtimeMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/runtime.ts')!.content,
      { './_core/runtime': coreRuntimeMod }
    );
    const coreEffectsMod = transpileAndLoadCjs(realTpls['lib/domain/_core/effects.ts']!, {
      './runtime': coreRuntimeMod,
    });
    const publicRoutesMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/public-routes.ts')!.content,
      {}
    );
    const typesMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/types.ts')!.content,
      {}
    );
    const authMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/auth.ts')!.content,
      {
        react: {},
        'next/headers': {
          cookies: async () => ({ get: () => undefined }),
          headers: async () => ({ get: () => null }),
        },
        'next/navigation': { redirect: () => {} },
        'next/server': { NextRequest: class {}, NextResponse: { json: () => ({}) } },
        './runtime': runtimeMod,
        './public-routes': publicRoutesMod,
      }
    );
    const effectsMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/effects.ts')!.content,
      {
        './_core/effects': coreEffectsMod,
        './auth': authMod,
        './runtime': runtimeMod,
        './types': typesMod,
      }
    );
    const makeTypedQueryResult = (name: string): ReadonlyArray<Record<string, unknown>> => {
      if (name === 'dealSummary') return [{ total: 1 }];
      if (name === 'listDeals') {
        return [
          {
            id: `row_${name}`,
            title: `Deal ${name}`,
            ownerEmail: 'alice@acme.test',
            amount: 100,
            stage: 'Open',
          },
        ];
      }
      return [{ id: `row_${name}`, body: `Body ${name}` }];
    };

    const runtimeLiveMod = {
      domainRuntime: makePerfAppRuntime(runtimeMod, {
        getSession: async () => {
          sessionCalls += 1;
          return currentSession;
        },
        executeQuery: async (name) => makeTypedQueryResult(name),
      }),
    };
    const queriesMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/queries.ts')!.content,
      {
        './auth': authMod,
        './effects': effectsMod,
        './runtime': runtimeMod,
        './runtime-live': runtimeLiveMod,
        './types': typesMod,
      }
    );
    const pagesMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/pages.ts')!.content,
      {
        './auth': authMod,
        './runtime': runtimeMod,
        './runtime-live': runtimeLiveMod,
        './queries': queriesMod,
        './types': typesMod,
      }
    );

    // Public Home page (1 public query) -> 0 getSession calls (loadHomeData passes actor = null directly)
    const homeData = await Promise.resolve(getModFn(pagesMod, 'loadHomeData')());
    expect(homeData).toEqual({ notes: makeTypedQueryResult('listPublicNotes') });
    expect(sessionCalls).toBe(0);

    // Protected Deals page (2 queries) -> 1 getSession call total!
    const dealsData = await Promise.resolve(getModFn(pagesMod, 'loadDealsData')());
    expect(dealsData).toEqual({
      deals: makeTypedQueryResult('listDeals'),
      summary: makeTypedQueryResult('dealSummary'),
    });
    expect(sessionCalls).toBe(1);

    // loadDomainSnapshot across 4 queries (3 protected + 1 public) -> 1 additional getSession call total!
    const snapData = await Promise.resolve(getModFn(pagesMod, 'loadDomainSnapshot')());
    expect(snapData).toEqual({
      listDeals: makeTypedQueryResult('listDeals'),
      dealSummary: makeTypedQueryResult('dealSummary'),
      listPublicNotes: makeTypedQueryResult('listPublicNotes'),
      listActiveNotes: makeTypedQueryResult('listActiveNotes'),
    });
    expect(sessionCalls).toBe(2);

    // Mixed public page with protected query still works for authed users & rejects anonymous
    const mixedData = await Promise.resolve(getModFn(pagesMod, 'loadMixedPublicData')());
    expect(mixedData).toEqual({
      activeNotes: makeTypedQueryResult('listActiveNotes'),
      publicNotes: makeTypedQueryResult('listPublicNotes'),
    });
    expect(sessionCalls).toBe(3);

    currentSession = null;
    await expect(
      Promise.resolve(getModFn(pagesMod, 'loadMixedPublicData')())
    ).rejects.toMatchObject({ _tag: 'DomainQueryError', code: 'UNAUTHORIZED', httpStatus: 401 });
  });

  it('caches public non-policy queries with unstable_cache tags when enableNextCache=true, never caches protected/policy queries, and supports records limit/offset/search overrides', async () => {
    const { ir, bindings } = buildMultiPageDomain();
    const files = generateTargetArtifacts('nextjs', ir, { bindings, enableNextCache: true });
    const queriesCode = files.find((f) => f.path === 'lib/domain/queries.ts')!.content;

    const unstableCalls: Array<{
      readonly keys: ReadonlyArray<string>;
      readonly options: {
        readonly revalidate?: number | false;
        readonly tags?: ReadonlyArray<string>;
      };
    }> = [];
    const coreRuntimeMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/_core/runtime.ts')!.content,
      {}
    );
    const runtimeMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/runtime.ts')!.content,
      { './_core/runtime': coreRuntimeMod }
    );
    const coreEffectsMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/_core/effects.ts')!.content,
      { './runtime': coreRuntimeMod }
    );
    const typesMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/types.ts')!.content,
      {}
    );
    const authMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/auth.ts')!.content,
      {
        react: {},
        'next/headers': {},
        'next/navigation': {},
        'next/server': {},
        './public-routes': transpileAndLoadCjs(
          files.find((f) => f.path === 'lib/domain/public-routes.ts')!.content,
          {}
        ),
        './runtime': runtimeMod,
      }
    );
    const effectsMod = transpileAndLoadCjs(
      files.find((f) => f.path === 'lib/domain/effects.ts')!.content,
      {
        './_core/effects': coreEffectsMod,
        './auth': authMod,
        './runtime': runtimeMod,
        './types': typesMod,
      }
    );
    let cacheActor: {
      readonly userId: ReturnType<typeof decodePerfUserId>;
      readonly email: string;
      readonly roles: ReadonlyArray<string>;
      readonly profile: { readonly status: string };
    } | null = null;
    const runtimeLiveMod = {
      domainRuntime: makePerfAppRuntime(runtimeMod, {
        getSession: async () => cacheActor,
        executeQuery: async (name) => {
          if (name === 'listDeals') {
            return [
              {
                id: `r_${name}`,
                title: `Deal ${name}`,
                ownerEmail: 'alice@acme.test',
                amount: 100,
                stage: 'Open',
              },
            ];
          }
          return [{ id: `r_${name}`, body: `Body ${name}` }];
        },
      }),
    };
    const queriesMod = transpileAndLoadCjs(queriesCode, {
      'next/cache': {
        unstable_cache: (
          fn: () => Promise<unknown>,
          keys: ReadonlyArray<string>,
          options: { readonly revalidate?: number | false; readonly tags?: ReadonlyArray<string> }
        ) => {
          unstableCalls.push({ keys, options });
          return fn;
        },
      },
      './auth': authMod,
      './effects': effectsMod,
      './runtime': runtimeMod,
      './runtime-live': runtimeLiveMod,
      './types': typesMod,
    });

    // Anonymous public non-policy query uses unstable_cache with entity + query tags
    await Promise.resolve(getModFn(queriesMod, 'queryListPublicNotes')());
    expect(unstableCalls).toHaveLength(1);
    expect(unstableCalls[0]).toMatchObject({
      keys: ['domain-query', 'listPublicNotes', '{}'],
      options: { tags: ['domain:listPublicNotes', 'domain:Note'], revalidate: 60 },
    });

    cacheActor = {
      userId: decodePerfUserId('usr_1'),
      email: 'alice@acme.test',
      roles: ['Admin'],
      profile: { status: 'Active' },
    };

    // Public-mode query WITH ActiveStaffPolicy NEVER uses unstable_cache
    await Promise.resolve(getModFn(queriesMod, 'queryListActiveNotes')());
    expect(unstableCalls).toHaveLength(1);

    // Role-protected query NEVER uses unstable_cache
    await Promise.resolve(getModFn(queriesMod, 'queryListDeals')());
    expect(unstableCalls).toHaveLength(1);

    // Remote-bridge supports optional limit/offset/search overrides cleanly without mutating base definition
    const receivedBodies: Array<Record<string, unknown>> = [];
    const overrideFetch: typeof fetch = async (_url, init) => {
      if (typeof init?.body === 'string') {
        const parsed: unknown = JSON.parse(init.body);
        if (isPlainRecord(parsed)) receivedBodies.push(parsed);
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            rows: [
              { id: 'r1', body: 'Alpha Lead' },
              { id: 'r2', body: 'Beta Climb' },
            ],
          },
        }),
        { status: 200 }
      );
    };
    const bridge = createTeableRemoteBridge({
      endpoint: 'https://override.teable.test',
      token: 'pat_override_123456',
      fetch: overrideFetch,
      entities: { Note: { tableId: 'tblNote01', fields: { body: 'fldBody01' } } },
      queryDefinitions: {
        listNotes: {
          tableId: 'tblNote01',
          kind: 'records',
          select: [{ fieldId: 'fldBody01', alias: 'body' }],
          page: { limit: 50 },
        },
      },
      commands: {},
    });

    const filtered = await bridge.executeQuery('listNotes', {
      limit: 10,
      offset: 20,
      search: 'climb',
    });
    expect(filtered).toEqual([{ id: 'r2', body: 'Beta Climb' }]);
    expect(receivedBodies[0]).toMatchObject({
      definition: { page: { limit: 10, offset: 20 } },
    });
    expect(receivedBodies[0]?.parameters).toBeUndefined();
  });

  it('disables Next.js unstable_cache by default so external Teable writes render live immediately on /', () => {
    const { ir, bindings } = buildMultiPageDomain();
    const files = generateTargetArtifacts('nextjs', ir, { bindings });
    const queriesCode = files.find((f) => f.path === 'lib/domain/queries.ts')!.content;

    expect(queriesCode).not.toContain('unstable_cache');
    expect(queriesCode).not.toContain('runTaggedPublicQuery');
    expect(queriesCode).not.toContain('revalidate: 60');
  });
});
