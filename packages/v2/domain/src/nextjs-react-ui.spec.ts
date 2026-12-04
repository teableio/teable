import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AMBIENT_NEXTJS_APP_DTS } from './__test-helpers__/ambient-framework-shims';
import { NEXTJS_RUNTIME_TEMPLATES } from './generated/nextjs-runtime-templates';

const nodeRequire = createRequire(import.meta.url);

type VNode = {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVNode(value: unknown): value is VNode {
  return isPlainRecord(value) && 'type' in value && isPlainRecord(value['props']);
}

function callUnknownFn(fn: unknown, ...args: ReadonlyArray<unknown>): unknown {
  if (typeof fn !== 'function') {
    throw new Error('Expected callable function');
  }
  return Reflect.apply(fn, undefined, args);
}

function triggerNodeProp(
  node: VNode | undefined,
  propName: string,
  ...args: ReadonlyArray<unknown>
): void {
  if (!node) throw new Error(`Expected VNode for ${propName}`);
  const fn = node.props[propName];
  if (typeof fn !== 'function') {
    throw new Error(`Expected VNode.props.${propName} to be a function`);
  }
  Reflect.apply(fn, undefined, args);
}

const mockState = vi.hoisted(() => {
  const states = new Map<string, unknown>();
  const memos = new Map<
    string,
    { readonly deps: ReadonlyArray<unknown>; readonly value: unknown }
  >();
  const callbacks = new Map<
    string,
    { readonly deps: ReadonlyArray<unknown>; readonly value: unknown }
  >();
  const refs = new Map<string, { current: unknown }>();
  const contexts = new Map<unknown, unknown[]>();
  const queryClients: Array<{
    readonly config: unknown;
    clearedCount: number;
    readonly invalidatedKeys: unknown[];
  }> = [];
  const useQueryCalls: Array<Record<string, unknown>> = [];
  let scope = 'root';
  let hookIndex = 0;
  let activeQueryClient: unknown = null;
  let effectCalls = 0;
  let hasDeferredOverride = false;
  let deferredOverride: unknown = undefined;

  const depsEqual = (a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): boolean =>
    a.length === b.length && a.every((item, idx) => Object.is(item, b[idx]));

  const jsxMock = (type: unknown, props: Record<string, unknown> | null): VNode => ({
    type,
    props: props ?? {},
  });

  const FragmentSym = Symbol('Fragment');

  const reset = () => {
    states.clear();
    memos.clear();
    callbacks.clear();
    refs.clear();
    contexts.clear();
    queryClients.length = 0;
    useQueryCalls.length = 0;
    scope = 'root';
    hookIndex = 0;
    activeQueryClient = null;
    effectCalls = 0;
    hasDeferredOverride = false;
    deferredOverride = undefined;
  };

  const withScope = <T>(nextScope: string, fn: () => T): T => {
    const prevScope = scope;
    const prevHook = hookIndex;
    scope = nextScope;
    hookIndex = 0;
    try {
      return fn();
    } finally {
      scope = prevScope;
      hookIndex = prevHook;
    }
  };

  return {
    states,
    memos,
    callbacks,
    refs,
    contexts,
    queryClients,
    useQueryCalls,
    FragmentSym,
    jsxMock,
    depsEqual,
    reset,
    withScope,
    getScope: () => scope,
    nextHookIndex: () => hookIndex++,
    getActiveQueryClient: () => activeQueryClient,
    setActiveQueryClient: (client: unknown) => {
      activeQueryClient = client;
    },
    incEffectCalls: () => {
      effectCalls += 1;
    },
    getEffectCalls: () => effectCalls,
    resetEffectCalls: () => {
      effectCalls = 0;
    },
    setDeferredOverride: (val: unknown) => {
      hasDeferredOverride = true;
      deferredOverride = val;
    },
    clearDeferredOverride: () => {
      hasDeferredOverride = false;
      deferredOverride = undefined;
    },
    resolveDeferred: (val: unknown): unknown => (hasDeferredOverride ? deferredOverride : val),
  };
});

class MockQueryClient {
  readonly config: unknown;
  clearedCount = 0;
  readonly invalidatedKeys: unknown[] = [];

  constructor(config?: unknown) {
    this.config = config;
    mockState.queryClients.push(this);
  }

  clear(): void {
    this.clearedCount += 1;
  }

  invalidateQueries(filters: { readonly queryKey: ReadonlyArray<unknown> }): Promise<void> {
    this.invalidatedKeys.push(filters.queryKey);
    return Promise.resolve();
  }

  ensureQueryData(): Promise<unknown> {
    return Promise.resolve(undefined);
  }

  getQueryData(): unknown {
    return undefined;
  }

  setQueryData(_key: ReadonlyArray<unknown>, updater: unknown): unknown {
    return typeof updater === 'function' ? Reflect.apply(updater, undefined, [undefined]) : updater;
  }
}

function createReactMock() {
  return {
    Fragment: mockState.FragmentSym,
    createContext: (defaultValue: unknown) => {
      const ctx: { _default: unknown; Provider: unknown } = {
        _default: defaultValue,
        Provider: undefined,
      };
      ctx.Provider = ({
        value,
        children,
      }: {
        readonly value: unknown;
        readonly children?: unknown;
      }) => mockState.jsxMock('__ctx_provider__', { ctx, value, children });
      return ctx;
    },
    useContext: (ctx: { readonly _default: unknown }) => {
      const stack = mockState.contexts.get(ctx);
      return stack && stack.length > 0 ? stack[stack.length - 1] : ctx._default;
    },
    useState: (init: unknown) => {
      const key = `${mockState.getScope()}#state#${mockState.nextHookIndex()}`;
      if (!mockState.states.has(key)) {
        mockState.states.set(
          key,
          typeof init === 'function' ? Reflect.apply(init, undefined, []) : init
        );
      }
      const setState = (next: unknown) => {
        const prev = mockState.states.get(key);
        mockState.states.set(
          key,
          typeof next === 'function' ? Reflect.apply(next, undefined, [prev]) : next
        );
      };
      return [mockState.states.get(key), setState];
    },
    useRef: (init: unknown) => {
      const key = `${mockState.getScope()}#ref#${mockState.nextHookIndex()}`;
      if (!mockState.refs.has(key)) {
        mockState.refs.set(key, { current: init });
      }
      return mockState.refs.get(key)!;
    },
    useMemo: (factory: () => unknown, deps: ReadonlyArray<unknown>) => {
      const key = `${mockState.getScope()}#memo#${mockState.nextHookIndex()}`;
      const prev = mockState.memos.get(key);
      if (prev && mockState.depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      const value = factory();
      mockState.memos.set(key, { deps: [...deps], value });
      return value;
    },
    useCallback: (cb: unknown, deps: ReadonlyArray<unknown>) => {
      const key = `${mockState.getScope()}#cb#${mockState.nextHookIndex()}`;
      const prev = mockState.callbacks.get(key);
      if (prev && mockState.depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      mockState.callbacks.set(key, { deps: [...deps], value: cb });
      return cb;
    },
    useEffect: () => {
      mockState.incEffectCalls();
    },
    useDeferredValue: (value: unknown) => mockState.resolveDeferred(value),
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) =>
      mockState.jsxMock(type, {
        ...props,
        children: children.length <= 1 ? children[0] : children,
      }),
  };
}

function createTanstackQueryMock() {
  return {
    QueryClient: MockQueryClient,
    QueryClientProvider: ({
      client,
      children,
    }: {
      readonly client: unknown;
      readonly children?: unknown;
    }) => {
      mockState.setActiveQueryClient(client);
      return mockState.jsxMock('QueryClientProvider', { client, children });
    },
    useQueryClient: () => {
      const active = mockState.getActiveQueryClient();
      if (active) return active;
      const fallback = new MockQueryClient();
      mockState.setActiveQueryClient(fallback);
      return fallback;
    },
    queryOptions: (opts: unknown) => opts,
    useQuery: (opts: Record<string, unknown>) => {
      mockState.useQueryCalls.push(opts);
      return {
        data: opts.initialData,
        isFetching: false,
        refetch: async () => undefined,
      };
    },
    useMutation: () => ({
      mutate: () => {},
      mutateAsync: async () => undefined,
      isPending: false,
      reset: () => {},
    }),
  };
}

function loadReactRuntimeModule(): {
  readonly createUseDomainSnapshot: (keys: ReadonlyArray<string>) => (init: unknown) => {
    readonly data: unknown;
    readonly isFetching: boolean;
    readonly refetchAll: unknown;
  };
  readonly DomainQueryProvider: (props: { readonly children?: unknown }) => unknown;
  readonly getDomainQueryClient: () => unknown;
  readonly resetBrowserDomainQueryClient: () => void;
} {
  const reactTpl = NEXTJS_RUNTIME_TEMPLATES['react.ts'];
  const runtimeTpl = NEXTJS_RUNTIME_TEMPLATES['runtime.ts'];
  const loadCjs = (source: string, mocks: Record<string, unknown>): Record<string, unknown> => {
    const js = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const modExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', js)(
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
  const runtimeExports = loadCjs(runtimeTpl, {});
  const reactExports = loadCjs(reactTpl, {
    react: createReactMock(),
    'react/jsx-runtime': {
      jsx: mockState.jsxMock,
      jsxs: mockState.jsxMock,
      Fragment: mockState.FragmentSym,
    },
    '@tanstack/react-query': createTanstackQueryMock(),
    './runtime': runtimeExports,
  });
  return {
    createUseDomainSnapshot: (keys) => {
      const snapHook = callUnknownFn(reactExports['createUseDomainSnapshot'], keys);
      return (init) => {
        const res = callUnknownFn(snapHook, init);
        const rec = isPlainRecord(res) ? res : {};
        return {
          data: rec.data,
          isFetching: rec.isFetching === true,
          refetchAll: rec.refetchAll,
        };
      };
    },
    DomainQueryProvider: (props) => callUnknownFn(reactExports['DomainQueryProvider'], props),
    getDomainQueryClient: () => callUnknownFn(reactExports['getDomainQueryClient']),
    resetBrowserDomainQueryClient: () => {
      callUnknownFn(reactExports['resetBrowserDomainQueryClient']);
    },
  };
}

const {
  createUseDomainSnapshot,
  DomainQueryProvider,
  getDomainQueryClient,
  resetBrowserDomainQueryClient,
} = loadReactRuntimeModule();

const TEMPLATES_DIR = resolve(import.meta.dirname, '../runtime-templates/nextjs');
const REACT_TS_PATH = resolve(TEMPLATES_DIR, 'react.ts');
const UI_TSX_PATH = resolve(TEMPLATES_DIR, 'ui.tsx');

function typecheckTemplates(extraOptions: Partial<ts.CompilerOptions> = {}): ReadonlyArray<string> {
  const pkgRoot = resolve(import.meta.dirname, '..');
  const ambientPath = resolve(pkgRoot, '__virtual_templates__/ambient.d.ts');
  const runtimeVirtual = resolve(pkgRoot, '__virtual_templates__/runtime.ts');
  const reactVirtual = resolve(pkgRoot, '__virtual_templates__/react.ts');
  const uiVirtual = resolve(pkgRoot, '__virtual_templates__/ui.tsx');

  const virtualMap = new Map<string, string>([
    [ambientPath, AMBIENT_NEXTJS_APP_DTS],
    [runtimeVirtual, NEXTJS_RUNTIME_TEMPLATES['runtime.ts']],
    [reactVirtual, readFileSync(REACT_TS_PATH, 'utf8')],
    [uiVirtual, readFileSync(UI_TSX_PATH, 'utf8')],
  ]);

  const effectDistDtsDir = resolve(pkgRoot, 'node_modules/effect/dist/dts');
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
    paths: {
      effect: [resolve(effectDistDtsDir, 'index.d.ts')],
      'effect/*': [resolve(effectDistDtsDir, '*.d.ts')],
    },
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

  const program = ts.createProgram(
    [ambientPath, runtimeVirtual, reactVirtual, uiVirtual],
    options,
    host
  );
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || virtualMap.has(resolve(d.file.fileName)))
    .map((d) => {
      const pos =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      return `${d.file?.fileName ?? 'global'}:${(pos?.line ?? 0) + 1}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
}

function loadUiModule(
  overrides: {
    readonly pathname?: string;
    readonly onRouterRefresh?: () => void;
  } = {}
) {
  const uiSource = readFileSync(UI_TSX_PATH, 'utf8');
  const transpiled = ts.transpileModule(uiSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const mockReact = createReactMock();

  const stableRouter = {
    push: () => {},
    replace: () => {},
    back: () => {},
    refresh: () => overrides.onRouterRefresh?.(),
  };

  const exportsObj: Record<string, unknown> = {};
  new Function('exports', 'module', 'require', transpiled)(
    exportsObj,
    { exports: exportsObj },
    (id: string) => {
      if (id === 'react') return mockReact;
      if (id === 'react/jsx-runtime') {
        return {
          jsx: mockState.jsxMock,
          jsxs: mockState.jsxMock,
          Fragment: mockState.FragmentSym,
        };
      }
      throw new Error(`Unexpected import in ui.tsx test: ${id}`);
    }
  );
  const navigation = {
    Link: (props: Record<string, unknown>) => mockState.jsxMock('a', props),
    usePathname: () => overrides.pathname ?? '/deals',
    useRefresh: () => stableRouter.refresh,
  };
  return {
    createDomainUi: (config: Record<string, unknown>): Record<string, unknown> => {
      const res = callUnknownFn(exportsObj['createDomainUi'], { navigation, ...config });
      return isPlainRecord(res) ? res : {};
    },
  };
}

function expandTree(node: unknown, path = 'root'): unknown {
  if (node === null || node === undefined || typeof node === 'boolean') return null;
  if (Array.isArray(node)) {
    return node.map((child, idx) => expandTree(child, `${path}.${idx}`));
  }
  if (!isVNode(node)) return node;
  const vnode = node;
  if (vnode.type === '__ctx_provider__') {
    const ctx = vnode.props.ctx;
    const stack = mockState.contexts.get(ctx) ?? [];
    stack.push(vnode.props.value);
    mockState.contexts.set(ctx, stack);
    try {
      return expandTree(vnode.props.children, `${path}.prov`);
    } finally {
      stack.pop();
    }
  }
  if (vnode.type === mockState.FragmentSym) {
    return expandTree(vnode.props.children, `${path}.frag`);
  }
  if (typeof vnode.type === 'function') {
    const fnType = vnode.type;
    const fnName = fnType.name || 'fn';
    const child = mockState.withScope(`${path}:${fnName}`, () =>
      Reflect.apply(fnType, undefined, [vnode.props])
    );
    return expandTree(child, `${path}.c`);
  }
  return {
    type: vnode.type,
    props: {
      ...vnode.props,
      children: expandTree(vnode.props.children, `${path}.ch`),
    },
  };
}

function collectNodes(node: unknown, pred: (n: VNode) => boolean, acc: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, pred, acc);
    return acc;
  }
  if (!isVNode(node)) return acc;
  if (pred(node)) acc.push(node);
  collectNodes(node.props.children, pred, acc);
  return acc;
}

describe('Next.js runtime react.ts & ui.tsx performance & best-practice fixes', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  beforeEach(() => {
    mockState.reset();
    resetBrowserDomainQueryClient();
  });

  afterEach(() => {
    resetBrowserDomainQueryClient();
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, 'window');
    }
    vi.restoreAllMocks();
    mockState.reset();
  });

  it('returns distinct QueryClient instances in SSR mode (typeof window === "undefined")', () => {
    Reflect.deleteProperty(globalThis, 'window');
    expect(typeof window).toBe('undefined');

    const a = getDomainQueryClient();
    const b = getDomainQueryClient();
    expect(a).not.toBe(b);

    const renderedA = mockState.withScope('ssr-a', () => DomainQueryProvider({ children: 'a' }));
    const renderedB = mockState.withScope('ssr-b', () => DomainQueryProvider({ children: 'b' }));
    expect(isVNode(renderedA) ? renderedA.props.client : undefined).not.toBe(
      isVNode(renderedB) ? renderedB.props.client : undefined
    );

    const clientInfo = mockState.queryClients[0];
    expect(clientInfo?.config).toEqual({
      defaultOptions: {
        queries: {
          staleTime: 30_000,
          gcTime: 5 * 60_000,
          refetchOnWindowFocus: false,
        },
      },
    });
  });

  it('reuses a browser singleton QueryClient across DomainQueryProvider mounts and resets cleanly', () => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });

    const a = getDomainQueryClient();
    const b = getDomainQueryClient();
    expect(a).toBe(b);

    // Simulates route A unmounting DomainWorkspaceLocalProvider and route B mounting a new one
    const pageOne = mockState.withScope('page-1', () => DomainQueryProvider({ children: 'one' }));
    const pageTwo = mockState.withScope('page-2', () => DomainQueryProvider({ children: 'two' }));
    expect(isVNode(pageOne) ? pageOne.props.client : undefined).toBe(a);
    expect(isVNode(pageTwo) ? pageTwo.props.client : undefined).toBe(a);

    resetBrowserDomainQueryClient();
    expect(mockState.queryClients[0]?.clearedCount).toBe(1);

    const afterReset = getDomainQueryClient();
    expect(afterReset).not.toBe(a);
  });

  it('passes stable initialDataUpdatedAt and memoized refetchAll in createUseDomainSnapshot', async () => {
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const useSnapshot = createUseDomainSnapshot(['deals']);
    const initialDeals = [{ id: 'd1' }];

    const first = mockState.withScope('snap-comp', () => useSnapshot({ deals: initialDeals }));
    fakeNow = 1_700_000_012_000;
    const second = mockState.withScope('snap-comp', () => useSnapshot({ deals: initialDeals }));

    expect(mockState.useQueryCalls).toHaveLength(2);
    expect(mockState.useQueryCalls[0]).toMatchObject({
      queryKey: ['domain', 'query', 'deals'],
      initialData: initialDeals,
      initialDataUpdatedAt: 1_700_000_000_000,
    });
    expect(mockState.useQueryCalls[1]?.initialDataUpdatedAt).toBe(1_700_000_000_000);
    expect(second.refetchAll).toBe(first.refetchAll);

    await Promise.resolve(callUnknownFn(first.refetchAll));
    const activeClient = mockState.getActiveQueryClient();
    expect(isPlainRecord(activeClient) ? activeClient.invalidatedKeys : undefined).toEqual([
      ['domain'],
    ]);
  });

  it('verifies ui.tsx source is framework-agnostic and uses navigation adapter, useDeferredValue, useMemo, and useCallback without window.location effect', () => {
    const uiSrc = readFileSync(UI_TSX_PATH, 'utf8');

    expect(uiSrc).not.toContain('next/link');
    expect(uiSrc).not.toContain('next/navigation');
    expect(uiSrc).toContain('useCallback');
    expect(uiSrc).toContain('useDeferredValue');
    expect(uiSrc).not.toContain('window.location');
    expect(uiSrc).not.toContain('setPathname');

    expect(uiSrc).toContain('const navPathname = useNavPathname();');
    expect(uiSrc).toContain('const deferredSearch = useDeferredValue(activeSearch);');
    expect(uiSrc).toMatch(/const vm = useMemo\(\s*\(\)\s*=>\s*buildWorkspacePageViewModel\(/);
    expect(uiSrc).toMatch(/const kpiCards = useMemo\([\s\S]*?renderWorkspaceKpiCards\(/);
    expect(uiSrc).toMatch(/const handleMutationSuccess = useCallback\(/);
    expect(uiSrc).toMatch(
      /const localSnapshot = useMemo\(\s*\(\)\s*=>\s*buildLocalWorkspaceSnapshot\(/
    );
    expect(uiSrc).toMatch(/const linkOptionsMap = useMemo\(/);
  });

  it('typechecks react.ts and ui.tsx cleanly under strict and non-strict TypeScript options', () => {
    expect(typecheckTemplates()).toEqual([]);
    expect(
      typecheckTemplates({
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
  }, 30_000);

  it('executes DomainWorkspacePage, DomainEntityTable, and DomainCommandForm with memoization and deferred search', () => {
    const receivedCommandOnSuccess: Array<unknown> = [];
    const { createDomainUi } = loadUiModule({ pathname: '/custom-deals' });

    let accountGetterHits = 0;
    const accountRows = [{ id: 'acc_1', name: 'Acme Corp' }];
    const snapshotData: Record<string, unknown> = {};
    Object.defineProperty(snapshotData, 'listAccounts', {
      enumerable: true,
      get: () => {
        accountGetterHits += 1;
        return accountRows;
      },
    });

    const stableRefetchAll = async () => {};
    const ui = createDomainUi({
      meta: {
        Account: {
          name: 'Account',
          displayName: 'Account',
          primaryField: 'name',
          views: [],
          fields: {
            name: { name: 'name', label: 'Name', type: 'singleLineText' },
          },
        },
        Deal: {
          name: 'Deal',
          displayName: 'Deal',
          primaryField: 'title',
          views: [],
          fields: {
            title: { name: 'title', label: 'Title', type: 'singleLineText' },
            account: {
              name: 'account',
              label: 'Account',
              type: 'link',
              relationTarget: 'Account',
            },
          },
        },
      },
      commandMeta: {
        createDeal: {
          name: 'createDeal',
          kind: 'create',
          targetEntity: 'Deal',
          fields: [
            { name: 'title', label: 'Title', type: 'singleLineText', optional: false },
            {
              name: 'account',
              label: 'Account',
              type: 'link',
              optional: true,
              relationTarget: 'Account',
            },
          ],
        },
      },
      queryMeta: {
        listAccounts: {
          name: 'listAccounts',
          kind: 'records',
          fromEntity: 'Account',
          inSnapshot: true,
          hasWhere: false,
        },
        listDeals: {
          name: 'listDeals',
          kind: 'records',
          fromEntity: 'Deal',
          inSnapshot: false,
          hasWhere: false,
        },
      },
      pageMeta: {
        DealsWorkspace: {
          name: 'DealsWorkspace',
          route: '/deals',
          title: 'Deals',
          primaryEntity: 'Deal',
          queries: [{ alias: 'deals', queryName: 'listDeals' }],
          actions: [{ alias: 'create', commandName: 'createDeal' }],
        },
      },
      useSnapshot: (s: unknown) => ({
        data: s,
        isFetching: false,
        refetchAll: stableRefetchAll,
      }),
      useCommand: (_cmd: string, opts?: { readonly onSuccess?: (d: unknown) => void }) => {
        receivedCommandOnSuccess.push(opts?.onSuccess);
        return {
          isPending: false,
          error: null,
          execute: async () => ({ ok: true }),
        };
      },
    });

    const DomainAppProvider = ui.DomainAppProvider;
    const DomainWorkspacePage = ui.DomainWorkspacePage;
    const DomainEntityTable = ui.DomainEntityTable;
    const DomainCommandForm = ui.DomainCommandForm;

    // 1. DomainWorkspacePage uses usePathname() synchronously without a post-mount useEffect and keeps handleMutationSuccess stable
    mockState.resetEffectCalls();
    const initialData = {
      deals: [
        { id: 'd1', title: 'Alpha Deal', account: 'acc_1', accountLabel: 'Acme Corp' },
        { id: 'd2', title: 'Beta Deal', account: 'acc_1', accountLabel: 'Acme Corp' },
      ],
    };
    expandTree(
      mockState.jsxMock(DomainWorkspacePage, {
        page: 'DealsWorkspace',
        initialData,
      }),
      'ws'
    );
    expect(mockState.getEffectCalls()).toBe(0);

    expandTree(
      mockState.jsxMock(DomainWorkspacePage, {
        page: 'DealsWorkspace',
        initialData,
      }),
      'ws'
    );
    expect(receivedCommandOnSuccess).toHaveLength(2);
    expect(receivedCommandOnSuccess[1]).toBe(receivedCommandOnSuccess[0]);

    // 2. DomainEntityTable keeps search input immediate while filtering via deferredSearch
    const rows = initialData.deals;
    const renderTable = () =>
      expandTree(mockState.jsxMock(DomainEntityTable, { entity: 'Deal', rows }), 'tbl');

    const tableInit = renderTable();
    const searchInput = collectNodes(
      tableInit,
      (n) => n.type === 'input' && n.props.type === 'search'
    )[0];
    triggerNodeProp(searchInput, 'onChange', {
      target: { value: 'Beta' },
    });

    // Simulate deferred value lagging behind immediate input state
    mockState.setDeferredOverride('');
    const tableLagging = renderTable();
    const laggingInput = collectNodes(
      tableLagging,
      (n) => n.type === 'input' && n.props.type === 'search'
    )[0]!;
    expect(laggingInput.props.value).toBe('Beta');
    expect(collectNodes(tableLagging, (n) => n.type === 'tbody')[0]?.props.children).toHaveLength(
      2
    );

    // Commit deferred value -> table filters down to Beta Deal
    mockState.clearDeferredOverride();
    const tableCommitted = renderTable();
    const committedRows = collectNodes(
      collectNodes(tableCommitted, (n) => n.type === 'tbody')[0],
      (n) => n.type === 'tr'
    );
    expect(committedRows).toHaveLength(1);

    // 3. DomainCommandForm memoizes linkOptionsMap across typing keystrokes
    const renderForm = () =>
      expandTree(
        mockState.jsxMock(DomainAppProvider, {
          initialSnapshot: snapshotData,
          children: mockState.jsxMock(DomainCommandForm, { command: 'createDeal' }),
        }),
        'form'
      );

    const formTree1 = renderForm();
    const hitsAfterMount = accountGetterHits;
    expect(hitsAfterMount).toBeGreaterThanOrEqual(1);

    const titleInput = collectNodes(
      formTree1,
      (n) => n.type === 'input' && n.props.id === 'cmd-createDeal-title'
    )[0];
    triggerNodeProp(titleInput, 'onChange', {
      target: { value: 'New Deal Title' },
    });

    renderForm();
    expect(accountGetterHits).toBe(hitsAfterMount);

    // 4. DomainWorkspacePage handles accessError transition without Rules-of-Hooks violations and resolves activeHref via usePathname fallback
    const deniedTree = expandTree(
      mockState.jsxMock(DomainWorkspacePage, {
        page: 'DealsWorkspace',
        initialData,
        accessError: 'Forbidden',
      }),
      'ws'
    );
    expect(
      collectNodes(deniedTree, (n) => n.props['data-domain-access-denied'] === 'true')
    ).toHaveLength(1);

    const fallbackRouteTree = expandTree(
      mockState.jsxMock(DomainWorkspacePage, {
        page: 'UnknownFallbackPage',
        initialData: {},
      }),
      'ws-fallback'
    );
    const linksWithFallback = collectNodes(fallbackRouteTree, (n) => n.type === 'a');
    expect(linksWithFallback[0]?.props.href).toBe('/deals');

    // 5. DomainWorkspacePage supports hideShell composition & DomainEntityTable supports server search + pagination
    const headlessTree = expandTree(
      mockState.jsxMock(DomainWorkspacePage, {
        page: 'DealsWorkspace',
        initialData,
        hideShell: true,
      }),
      'ws-headless'
    );
    expect(collectNodes(headlessTree, (n) => n.type === 'nav')).toHaveLength(0);
    expect(collectNodes(headlessTree, (n) => n.type === 'h1')).toHaveLength(0);

    const searchQueries: string[] = [];
    const pageRequests: number[] = [];
    const paginatedTable = expandTree(
      mockState.jsxMock(DomainEntityTable, {
        entity: 'Deal',
        rows,
        searchValue: 'zzz',
        onSearchChange: (val: string) => searchQueries.push(val),
        pagination: {
          page: 2,
          pageSize: 2,
          totalCount: 10,
          onPageChange: (next: number) => pageRequests.push(next),
        },
      }),
      'tbl-server'
    );
    // Server search skips local filtering on provided rows
    expect(
      collectNodes(
        collectNodes(paginatedTable, (n) => n.type === 'tbody')[0],
        (n) => n.type === 'tr'
      )
    ).toHaveLength(2);
    const nextBtn = collectNodes(
      paginatedTable,
      (n) => n.type === 'button' && n.props.children === 'Next'
    )[0];
    triggerNodeProp(nextBtn, 'onClick');
    expect(pageRequests).toEqual([3]);
  });
});
