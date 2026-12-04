import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { AMBIENT_TANSTACK_APP_DTS } from './__test-helpers__/ambient-framework-shims';
import {
  Auth,
  Authority,
  Command,
  compileDomainSync,
  count,
  Entity,
  Event,
  generateTargetArtifacts,
  Model,
  Page,
  primary,
  Query,
  QueryLibrary,
  select,
  type DomainBindings,
  type GeneratedFile,
} from './index';

const nodeRequire = createRequire(import.meta.url);

function isRecObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type VNode = {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
};

function isVNode(value: unknown): value is VNode {
  return isRecObj(value) && 'type' in value && isRecObj(value.props);
}

function callUnknownFn(fn: unknown, ...args: ReadonlyArray<unknown>): unknown {
  if (typeof fn !== 'function') {
    throw new Error('Expected callable function');
  }
  return Reflect.apply(fn, undefined, args);
}

function createFakeReactRuntime(
  rendersOut?: Array<{ type: unknown; props: Record<string, unknown> }>
) {
  const Fragment = Symbol('Fragment');
  const statesByPath = new Map<string, Map<number, unknown>>();
  let activePath = 'root';
  let hookIdx = 0;

  const getComponentStates = () => {
    let map = statesByPath.get(activePath);
    if (!map) {
      map = new Map<number, unknown>();
      statesByPath.set(activePath, map);
    }
    return map;
  };

  const createElement = (
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): VNode => {
    const mergedProps: Record<string, unknown> = { ...props };
    if (children.length === 1) mergedProps.children = children[0];
    else if (children.length > 1) mergedProps.children = children;
    return { type, props: mergedProps };
  };
  const jsx = (type: unknown, props: Record<string, unknown> | null): VNode => ({
    type,
    props: props ?? {},
  });

  const renderNode = (node: unknown, path = 'root'): string => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node))
      return node.map((child, idx) => renderNode(child, `${path}[${idx}]`)).join('');
    if (isVNode(node)) {
      const vnode = node;
      rendersOut?.push({ type: vnode.type, props: vnode.props });
      if (vnode.type === Fragment) return renderNode(vnode.props.children, `${path}.f`);
      if (typeof vnode.type === 'function') {
        const prevPath = activePath;
        const prevHookIdx = hookIdx;
        activePath = `${path}:${vnode.type.name || 'fn'}`;
        hookIdx = 0;
        try {
          const out = Reflect.apply(vnode.type, undefined, [vnode.props]);
          return renderNode(out, activePath);
        } finally {
          activePath = prevPath;
          hookIdx = prevHookIdx;
        }
      }
      if (typeof vnode.type === 'string') {
        const attrs = Object.entries(vnode.props)
          .filter(
            ([k, v]) =>
              k !== 'children' && v != null && typeof v !== 'function' && typeof v !== 'object'
          )
          .map(([k, v]) => ` ${k}="${String(v)}"`)
          .join('');
        return `<${vnode.type}${attrs}>${renderNode(vnode.props.children, `${path}.${vnode.type}`)}</${vnode.type}>`;
      }
    }
    return '';
  };

  const react = {
    Fragment,
    createElement,
    createContext: (defaultValue: unknown) => {
      const ctx = {
        _value: defaultValue,
        Provider: ({ value, children }: { value: unknown; children?: unknown }) => {
          ctx._value = value;
          return children;
        },
      };
      return ctx;
    },
    useContext: (ctx: { _value: unknown }) => ctx._value,
    useState: (init: unknown): [unknown, (v: unknown) => void] => {
      const states = getComponentStates();
      const idx = hookIdx++;
      if (!states.has(idx)) {
        const initial: unknown =
          typeof init === 'function' ? Reflect.apply(init, undefined, []) : init;
        states.set(idx, initial);
      }
      return [
        states.get(idx),
        (next) => {
          const prev = states.get(idx);
          const computed: unknown =
            typeof next === 'function' ? Reflect.apply(next, undefined, [prev]) : next;
          states.set(idx, computed);
        },
      ];
    },
    useEffect: () => {},
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useRef: (init: unknown) => ({ current: init }),
    useTransition: () => [false, (fn: () => void) => fn()] as const,
    useDeferredValue: (v: unknown) => v,
  };

  return {
    react,
    jsxRuntime: { Fragment, jsx, jsxs: jsx },
    renderNode,
  };
}

function stripTsNoCheck(content: string): string {
  return content.replace(/^\/\/ @ts-nocheck\r?\n/m, '');
}

function typecheckTanstackFiles(
  tag: string,
  files: ReadonlyArray<GeneratedFile>,
  extraOptions: Partial<ts.CompilerOptions> = {}
): ReadonlyArray<string> {
  const pkgRoot = resolve(import.meta.dirname, '..');
  const stubPath = resolve(pkgRoot, `__virtual_ts_${tag}__/ambient.d.ts`);
  const virtualMap = new Map<string, string>([[stubPath, AMBIENT_TANSTACK_APP_DTS]]);
  const rootNames: string[] = [stubPath];

  for (const f of files) {
    const abs = resolve(pkgRoot, `__virtual_ts_${tag}__`, f.path);
    virtualMap.set(abs, stripTsNoCheck(f.content));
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
    const prefix = resolve(dirName).endsWith('/') ? resolve(dirName) : `${resolve(dirName)}/`;
    for (const key of virtualMap.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  host.getSourceFile = (fileName, lang, onErr) => {
    const v = virtualMap.get(resolve(fileName));
    return v !== undefined
      ? ts.createSourceFile(
          fileName,
          v,
          lang,
          undefined,
          fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        )
      : origGet(fileName, lang, onErr);
  };
  host.fileExists = (fileName) => virtualMap.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => virtualMap.get(resolve(fileName)) ?? origRead(fileName);
  host.directoryExists = (dirName) => hasVirtualDir(dirName) || Boolean(origDirExists?.(dirName));

  const program = ts.createProgram(rootNames, options, host);
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || virtualMap.has(resolve(d.file.fileName)));
  return diagnostics.map((d) => {
    const pos =
      d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
    const loc = pos ? `${d.file!.fileName}:${pos.line + 1}:${pos.character + 1}` : 'global';
    return `${loc} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
}

function transpileAndLoad(
  filesByPath: ReadonlyMap<string, GeneratedFile>,
  entryPath: string,
  mocks: Record<string, unknown>,
  cache = new Map<string, Record<string, unknown>>()
): Record<string, unknown> {
  const cached = cache.get(entryPath);
  if (cached) return cached;
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing generated file: ${entryPath}`);

  const js = ts.transpileModule(stripTsNoCheck(file.content), {
    fileName: entryPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  cache.set(entryPath, exportsObj);
  const dirParts = entryPath.split('/').slice(0, -1);

  const resolveRel = (specifier: string): string => {
    const base = [...dirParts];
    for (const seg of specifier.split('/')) {
      if (seg === '.' || !seg) continue;
      if (seg === '..') base.pop();
      else base.push(seg);
    }
    const joined = base.join('/');
    for (const cand of [joined, `${joined}.ts`, `${joined}.tsx`]) {
      if (filesByPath.has(cand)) return cand;
    }
    throw new Error(`Cannot resolve '${specifier}' from '${entryPath}'`);
  };

  new Function('exports', 'module', 'require', js)(
    exportsObj,
    { exports: exportsObj },
    (id: string) => {
      if (id in mocks) return mocks[id];
      if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
      if (id.startsWith('.')) return transpileAndLoad(filesByPath, resolveRel(id), mocks, cache);
      throw new Error(`Unmocked import '${id}' required by '${entryPath}'`);
    }
  );
  return exportsObj;
}

function buildTanstackTestModel() {
  const Staff = Entity('Staff', {
    email: Schema.NonEmptyString.pipe(primary),
    name: Schema.NonEmptyString,
    status: select(['Active', 'Disabled']),
    role: select(['Admin', 'Coach']),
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
  const EscEvent = Event.recordCreated('DealCreated', Deal);

  const appAuth = Auth.identity({
    profile: Staff,
    emailField: 'email',
    roleField: 'role',
    providers: ['teable'],
  });
  const ActiveStaff = Auth.authorize('ActiveStaff', {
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
  const listDeals = Query.records('listDeals', { from: Deal, auth: ActiveStaff });
  const dealSummary = Query.aggregate('dealSummary', {
    from: Deal,
    auth: ActiveStaff,
    metrics: () => ({ total: count() }),
  });
  const listPublicNotes = Query.records('listPublicNotes', { from: Note, auth: Auth.public() });
  const createDeal = Command.create('createDeal', {
    target: Deal,
    auth: ActiveStaff,
    emits: [EscEvent],
  });
  const weeklyReport = QueryLibrary.define('weeklyReport', {
    definition: {
      version: 1,
      kind: 'records',
      tableId: Deal,
      select: [{ fieldId: Deal.f.title, alias: 'title' }],
    },
  });

  const HomePage = Page('Home', {
    route: '/',
    queries: { notes: listPublicNotes },
  });
  const DealsPage = Page('Deals', {
    route: '/deals',
    auth: ActiveStaff,
    queries: { deals: listDeals, summary: dealSummary },
    subscriptions: {
      dealCreated: {
        on: EscEvent,
        transport: 'sse',
        invalidates: [listDeals],
      },
    },
  });

  const adminRole = Authority.role('Admin', {
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.grant(Deal, { access: 'editor' });
        yield* ctx.allowNode('app');
      }),
  });
  const coachRole = Authority.role('Coach', {
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.grant(Deal, { access: 'editor' });
        yield* ctx.allowNode('app');
      }),
  });

  const authority = Authority.matrix({
    enabled: true,
    roles: [adminRole, coachRole],
    defaultRole: coachRole,
  });

  const ir = compileDomainSync(
    Model('TanstackFullParity', {
      entities: [Staff, Deal, Note],
      auth: appAuth,
      authority,
      events: [EscEvent],
      queries: [listDeals, dealSummary, listPublicNotes],
      commands: [createDeal],
      queryLibraries: [weeklyReport],
      pages: [HomePage, DealsPage],
    })
  );

  const bindings: DomainBindings = {
    modelName: ir.modelName,
    entities: {
      Staff: {
        tableId: 'tblStaff00000000001',
        primaryFieldId: 'fldStaffEmail000001',
        writeMode: 'open',
        fields: {
          email: 'fldStaffEmail000001',
          name: 'fldStaffName0000002',
          status: 'fldStaffStat0000003',
          role: 'fldStaffRole0000004',
        },
        fieldMeta: {},
        views: {},
      },
      Deal: {
        tableId: 'tblDeal000000000001',
        primaryFieldId: 'fldDealTitle0000001',
        writeMode: 'open',
        fields: {
          title: 'fldDealTitle0000001',
          ownerEmail: 'fldDealOwner0000002',
          amount: 'fldDealAmt000000003',
          stage: 'fldDealStg000000004',
        },
        fieldMeta: {},
        views: {},
      },
      Note: {
        tableId: 'tblNote000000000001',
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
    },
    queryLibrary: {
      weeklyReport: {
        id: 'qlibWeekly01',
        revision: 1,
        stateVersion: 1,
        hash: 'hash_weekly_01',
        sharedRevision: 1,
        syncedAt: '2026-11-24T00:00:00Z',
      },
    },
    workflows: {},
    routines: {},
  };

  return { ir, bindings };
}

describe('@teable/v2-domain tanstackTargetAdapter (zero-Next full parity)', () => {
  it('emits full parity artifacts with zero Next.js imports, zero use-client/server directives, zero client-bundle server leaks, and clean strict TS', () => {
    const { ir, bindings } = buildTanstackTestModel();
    const files = generateTargetArtifacts('tanstack', ir, { bindings, includePageStubs: true });
    const byPath = new Map(files.map((f) => [f.path, f] as const));

    expect(Array.from(byPath.keys())).toEqual(
      expect.arrayContaining([
        'src/domain/_core/runtime.ts',
        'src/domain/_core/remote-bridge.ts',
        'src/domain/_core/effects.ts',
        'src/domain/_core/react.ts',
        'src/domain/_core/ui.tsx',
        'src/domain/_core/realtime.ts',
        'src/domain/types.ts',
        'src/domain/meta.ts',
        'src/domain/runtime.ts',
        'src/domain/public-routes.ts',
        'src/domain/auth-meta.ts',
        'src/domain/auth-server.ts',
        'src/domain/auth.ts',
        'src/domain/remote-bridge.ts',
        'src/domain/queries.ts',
        'src/domain/actions.ts',
        'src/domain/pages.ts',
        'src/domain/server-fns.ts',
        'src/domain/query-options.ts',
        'src/domain/effects.ts',
        'src/domain/react.ts',
        'src/domain/ui.tsx',
        'src/domain/realtime.ts',
        'src/domain/query-library.ts',
        'src/domain/query-library.client.ts',
        'src/routes/api/domain/$.ts',
        'src/routes/api/domain/events/$channel.ts',
        'src/routes/index.tsx',
        'src/routes/deals.tsx',
      ])
    );

    for (const file of files) {
      expect(file.content, `Next import leaked in ${file.path}`).not.toMatch(
        /from\s+['"]next(?:\/[^'"]*)?['"]/
      );
      expect(file.content, `'use client' leaked in ${file.path}`).not.toMatch(
        /^\s*['"]use client['"]/m
      );
      expect(file.content, `'use server' leaked in ${file.path}`).not.toMatch(
        /^\s*['"]use server['"]/m
      );
    }

    const clientPaths = [
      'src/domain/auth.ts',
      'src/domain/server-fns.ts',
      'src/domain/query-options.ts',
      'src/domain/effects.ts',
      'src/domain/react.ts',
      'src/domain/ui.tsx',
      'src/routes/index.tsx',
      'src/routes/deals.tsx',
    ];
    for (const cp of clientPaths) {
      const content = byPath.get(cp)!.content;
      const staticLines = content
        .split('\n')
        .filter((l) => /^\s*import\s+(?!type\s)/.test(l))
        .join('\n');
      expect(staticLines, `${cp} statically imports server modules`).not.toMatch(
        /@tanstack\/react-start\/server|['"]\.\/auth-server['"]|['"]\.\/remote-bridge['"]|['"]\.\/queries['"]|['"]\.\/actions['"]|['"]\.\/pages['"]/
      );
    }

    const hideShellConsumer: GeneratedFile = {
      path: 'src/components/custom-shell.tsx',
      content: [
        "import { DomainWorkspacePage } from '../domain/ui';",
        'export function CustomDealsView({ initialData }: { readonly initialData: Record<string, unknown> }) {',
        '  return <DomainWorkspacePage page="Deals" initialData={initialData as never} hideShell />;',
        '}',
      ].join('\n'),
    };

    expect(typecheckTanstackFiles('parity-strict', [...files, hideShellConsumer])).toEqual([]);
    expect(
      typecheckTanstackFiles('parity-nonstrict', [...files, hideShellConsumer], {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
  }, 30_000);

  it('deduplicates session validation per Web Request, enforces immediate revocation & Disabled 403, protects /api/domain/$, and renders hideShell with Link preload="intent"', async () => {
    const { ir, bindings } = buildTanstackTestModel();
    const files = generateTargetArtifacts('tanstack', ir, { bindings, includePageStubs: true });
    const byPath = new Map(files.map((f) => [f.path, f] as const));

    const currentCookie = 'aps_valid_session_token_12345678901234567890';
    let currentRequest = new Request('https://app.test/deals');
    let validateCalls = 0;
    let sessionValid = true;
    let staffStatus = 'Active';

    const origFetch = globalThis.fetch;
    const mockTanFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/validate-session')) {
        validateCalls += 1;
        if (!sessionValid) return new Response(JSON.stringify({ user: null }), { status: 401 });
        return new Response(
          JSON.stringify({
            user: { id: 'usr_1', email: 'lin@crag.test' },
            session: { recordId: 'recStaff1' },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/record/recStaff1')) {
        return new Response(
          JSON.stringify({
            id: 'recStaff1',
            fields: {
              fldStaffEmail000001: 'lin@crag.test',
              fldStaffName0000002: 'Lin Yan',
              fldStaffStat0000003: staffStatus,
              fldStaffRole0000004: 'Admin',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v2/queries/execute')) {
        const bodyRaw: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const def =
          isRecObj(bodyRaw) && isRecObj(bodyRaw.definition) ? bodyRaw.definition : undefined;
        if (def?.kind === 'aggregate') {
          return new Response(JSON.stringify({ ok: true, data: { rows: [{ total: 1 }] } }), {
            status: 200,
          });
        }
        if (def?.tableId === 'tblDeal000000000001') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                rows: [
                  {
                    id: 'recDeal1',
                    title: 'MoonBoard',
                    ownerEmail: 'lin@crag.test',
                    amount: 5000,
                    stage: 'Open',
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: { rows: [{ id: 'recNote1', body: 'Public note' }] },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/record') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            records: [{ id: 'recDeal2', fields: { fldDealTitle0000001: 'Kilter' } }],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    };
    globalThis.fetch = mockTanFetch;

    const origEnv = {
      TEABLE_API_URL: process.env.TEABLE_API_URL,
      TEABLE_API_TOKEN: process.env.TEABLE_API_TOKEN,
      TEABLE_APP_ID: process.env.TEABLE_APP_ID,
      TEABLE_BASE_ID: process.env.TEABLE_BASE_ID,
      DOMAIN_AUTH_OFFLINE_VERIFY: process.env.DOMAIN_AUTH_OFFLINE_VERIFY,
    };
    process.env.TEABLE_API_URL = 'https://teable.test';
    process.env.TEABLE_API_TOKEN = 'pat_test_secret_123456';
    process.env.TEABLE_APP_ID = 'appTest01';
    process.env.TEABLE_BASE_ID = 'bseTest01';
    delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;

    try {
      const renderedLinks: Array<{ to: string; preload?: unknown }> = [];
      let invalidateCalls = 0;
      const { react, jsxRuntime, renderNode } = createFakeReactRuntime();
      const TanstackRouterMock = {
        redirect: (opts: Record<string, unknown>) =>
          Object.assign(new Error(`REDIRECT:${String(opts.to ?? opts.href)}`), {
            __redirect: opts,
          }),
        isRedirect: (err: unknown) =>
          Boolean(err && typeof err === 'object' && '__redirect' in err),
        Link: (props: { to: string; preload?: unknown; children?: unknown }) => {
          renderedLinks.push({ to: props.to, preload: props.preload });
          return react.createElement(
            'a',
            { href: props.to, 'data-preload': props.preload },
            props.children
          );
        },
        useLocation: (opts?: { select?: (loc: { pathname: string; href: string }) => unknown }) =>
          opts?.select
            ? opts.select({ pathname: '/deals', href: '/deals' })
            : { pathname: '/deals', href: '/deals' },
        useRouter: () => ({
          invalidate: async () => {
            invalidateCalls += 1;
          },
        }),
        createFileRoute: (_path: string) => (config: Record<string, unknown>) =>
          Object.assign(config, { useLoaderData: () => ({}) }),
      };

      const mocks: Record<string, unknown> = {
        react,
        'react/jsx-runtime': jsxRuntime,
        '@tanstack/react-router': TanstackRouterMock,
        '@tanstack/react-query': {
          QueryClient: class {},
          QueryClientProvider: ({ children }: { children?: unknown }) => children,
          useQueryClient: () => undefined,
          useQuery: () => ({ data: undefined, isFetching: false }),
          useMutation: () => ({ mutateAsync: async () => ({}), isPending: false }),
          queryOptions: (o: unknown) => o,
        },
        '@tanstack/react-start': {
          createServerFn: () => {
            let v: ((x: unknown) => unknown) | undefined;
            const b = {
              validator: (fn: (x: unknown) => unknown) => {
                v = fn;
                return b;
              },
              handler:
                (fn: (ctx: { data: unknown }) => Promise<unknown>) => (arg?: { data?: unknown }) =>
                  fn({ data: v ? v(arg?.data) : arg?.data }),
            };
            return b;
          },
          createMiddleware: () => ({ server: (fn: unknown) => fn }),
        },
        '@tanstack/react-start/server': {
          getCookie: (name: string) => (name === 'app_session' ? currentCookie : undefined),
          getRequest: () => currentRequest,
          getRequestHeader: () => undefined,
        },
        'effect/Effect': Effect,
        'effect/Cause': await import('effect/Cause'),
        'effect/Context': await import('effect/Context'),
        'effect/Data': await import('effect/Data'),
        'effect/Duration': await import('effect/Duration'),
        'effect/Exit': await import('effect/Exit'),
        'effect/Fiber': await import('effect/Fiber'),
        'effect/Layer': await import('effect/Layer'),
        'effect/Option': await import('effect/Option'),
        'effect/Schedule': await import('effect/Schedule'),
      };

      const moduleCache = new Map<string, Record<string, unknown>>();
      const pagesMod = transpileAndLoad(byPath, 'src/domain/pages.ts', mocks, moduleCache);
      const authMod = transpileAndLoad(byPath, 'src/domain/auth.ts', mocks, moduleCache);
      const serverFnsMod = transpileAndLoad(byPath, 'src/domain/server-fns.ts', mocks, moduleCache);
      const apiMod = transpileAndLoad(byPath, 'src/routes/api/domain/$.ts', mocks, moduleCache);
      const uiMod = transpileAndLoad(byPath, 'src/domain/ui.tsx', mocks, moduleCache);

      // 1. Request #1 loads Deals (2 queries) + beforeLoad guard -> WeakMap dedupes to 1 validate-session call!
      const rawGuard: unknown = callUnknownFn(authMod.createDomainRouteAuthGuard, 'Deals');
      const routeGuard = (ctx: { location: { href: string } }): Promise<unknown> =>
        Promise.resolve(callUnknownFn(rawGuard, ctx));
      await routeGuard({ location: { href: '/deals' } });
      await Promise.resolve(callUnknownFn(pagesMod.loadDealsData));
      expect(validateCalls).toBe(1);

      // 2. Request #2 after immediate session revoke -> must immediately reject without stale cache
      currentRequest = new Request('https://app.test/deals');
      sessionValid = false;
      await expect(routeGuard({ location: { href: '/deals' } })).rejects.toThrow('REDIRECT:/login');
      await expect(Promise.resolve(callUnknownFn(serverFnsMod.loadDealsDataFn))).rejects.toThrow(
        'REDIRECT:/login'
      );
      expect(validateCalls).toBe(2);

      // 3. Request #3 with valid session but Disabled staff -> immediately blocked with Forbidden / 403
      currentRequest = new Request('https://app.test/deals');
      sessionValid = true;
      staffStatus = 'Disabled';
      await expect(routeGuard({ location: { href: '/deals' } })).rejects.toThrow(/Disabled staff/);

      const apiRouteRaw = isRecObj(apiMod.Route) ? apiMod.Route : undefined;
      const serverObj =
        apiRouteRaw && isRecObj(apiRouteRaw.server) ? apiRouteRaw.server : undefined;
      const handlersObj =
        serverObj && isRecObj(serverObj.handlers) ? serverObj.handlers : undefined;
      if (
        !handlersObj ||
        typeof handlersObj.GET !== 'function' ||
        typeof handlersObj.POST !== 'function'
      ) {
        throw new Error('Expected TanStack Route server.handlers GET/POST');
      }
      const callRouteHandler = async (
        name: 'GET' | 'POST',
        ctx: { request: Request; params: Record<string, string> }
      ): Promise<Response> => {
        const handler = handlersObj[name];
        if (typeof handler !== 'function') {
          throw new Error(`Expected TanStack Route handler ${name}`);
        }
        const res = await Promise.resolve(Reflect.apply(handler, handlersObj, [ctx]));
        if (!(res instanceof Response)) throw new Error('Expected Response');
        return res;
      };
      const forbiddenApiRes = await callRouteHandler('GET', {
        request: new Request('https://app.test/api/domain/query/listDeals'),
        params: { _splat: 'query/listDeals' },
      });
      expect(forbiddenApiRes.status).toBe(403);

      // 4. Request #4 with Active staff -> /api/domain/$ GET & POST succeed!
      currentRequest = new Request('https://app.test/api/domain/command/createDeal');
      staffStatus = 'Active';
      const createRes = await callRouteHandler('POST', {
        request: new Request('https://app.test/api/domain/command/createDeal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Kilter',
            ownerEmail: 'lin@crag.test',
            amount: 1200,
            stage: 'Open',
          }),
        }),
        params: { _splat: 'command/createDeal' },
      });
      expect(createRes.status).toBe(200);

      // 5. Render <DomainWorkspacePage hideShell /> and verify shell/header hidden + preload="intent" on normal shell
      const DomainWorkspacePage = uiMod.DomainWorkspacePage;
      const htmlNormal = renderNode(
        jsxRuntime.jsx(DomainWorkspacePage, {
          page: 'Deals',
          initialData: { deals: [{ id: 'd1', title: 'MoonBoard', amount: 5000, stage: 'Open' }] },
        })
      );
      expect(htmlNormal).toContain('aria-label="Workspace views"');
      expect(renderedLinks.some((l) => l.preload === 'intent')).toBe(true);

      const htmlHideShell = renderNode(
        jsxRuntime.jsx(DomainWorkspacePage, {
          page: 'Deals',
          initialData: { deals: [{ id: 'd1', title: 'MoonBoard', amount: 5000, stage: 'Open' }] },
          hideShell: true,
        })
      );
      expect(htmlHideShell).not.toContain('aria-label="Workspace views"');
      expect(htmlHideShell).toContain('MoonBoard');
      expect(invalidateCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
