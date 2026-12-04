import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { AMBIENT_REACT_AND_TANSTACK_FRAMEWORK_DTS } from './__test-helpers__/ambient-framework-shims';
import {
  computeCommandAffectedEntities,
  computeCommandAffectedQueries,
} from './adapters/target-shared';
import * as TeableDomainModule from './index';
import { loadDomainModule } from './cli';
import type { CompiledCommandIR, CompiledDomainIR, DomainBindings } from './core/types';
import {
  assembleModel,
  Auth,
  Authority,
  callTeableConnection,
  Command,
  compileDomainSync,
  count,
  DomainClockService,
  DomainCredentialsService,
  DomainEmailService,
  emitAuthManifest,
  emitAuthorityPlan,
  emitAutomationPlan,
  emitDomainContractSummary,
  emitDomainHandoff,
  Entity,
  Event,
  ExternalService,
  fn,
  generateTargetArtifacts,
  getTeableConnectionToken,
  id,
  Integration,
  Invariant,
  invokeTeableIntegrationAction,
  label,
  listDomainTargetAdapters,
  lookup,
  mergeLiveDomainServicesOverrides,
  Middleware,
  Model,
  Page,
  Policy,
  primary,
  Projection,
  Query,
  readOptionalDomainSecret,
  readRequiredDomainSecret,
  ref,
  registerDomainTargetAdapter,
  rollup,
  Routine,
  Saga,
  Secret,
  select,
  substituteWorkflowFactPlaceholders,
  user,
  view,
  Workflow,
  type GeneratedFile,
} from './index';
import { buildLiveDomainServicesLayer, DomainAiService, DomainHttpService } from './index';

const nodeRequire = createRequire(import.meta.url);
const decodeTestUserId = Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand('UserId')));
const TS_NOCHECK_PREFIX = ['// @ts-', 'nocheck'].join('');

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getSpecFn(
  obj: Readonly<Record<string, unknown>>,
  name: string
): (...args: unknown[]) => unknown {
  const fnVal = obj[name];
  if (typeof fnVal !== 'function') {
    throw new Error(`Expected function '${name}'`);
  }
  return (...args: unknown[]) => Reflect.apply(fnVal, obj, args);
}

function makeTestAppRuntime(
  runtimeExports: Readonly<Record<string, unknown>>,
  opts: {
    readonly executeQuery?: (name: string, input?: unknown, actor?: unknown) => Promise<unknown>;
    readonly executeCommand?: (name: string, input: unknown, actor?: unknown) => Promise<unknown>;
    readonly getSession?: () => Promise<unknown>;
    readonly authLayer?: unknown;
  }
): unknown {
  const repositoryLayer = getSpecFn(
    runtimeExports,
    'makePromiseDomainRepositoryLayer'
  )({
    executeQuery: opts.executeQuery ?? (async () => []),
    executeCommand: opts.executeCommand ?? (async () => ({})),
  });
  const authLayer =
    opts.authLayer ??
    (opts.getSession
      ? getSpecFn(
          runtimeExports,
          'makeDomainAuthLayer'
        )({
          getSession: opts.getSession,
          isCustomResolver: true,
        })
      : runtimeExports.AnonymousDomainAuthLayer);
  const appLayer = getSpecFn(
    runtimeExports,
    'makeDomainAppLayer'
  )({
    repositoryLayer,
    authLayer,
  });
  return getSpecFn(runtimeExports, 'createDomainAppRuntime')(appLayer);
}

const LINEAR_DOMAIN_PATH = resolve(import.meta.dirname, './__fixtures__/linear.domain.ts');

function stripTsNoCheck(content: string): string {
  return content.replace(/^\/\/ @ts-nocheck\r?\n/m, '');
}

function typecheckGeneratedTargetFiles(
  target: string,
  files: ReadonlyArray<GeneratedFile>,
  extraOptions: Partial<ts.CompilerOptions> = {},
  preserveTsNoCheck = false
): ReadonlyArray<string> {
  const pkgRoot = resolve(import.meta.dirname, '..');
  const stubPath = resolve(pkgRoot, `__virtual_${target}__/ambient.d.ts`);
  const virtualMap = new Map<string, string>([
    [stubPath, AMBIENT_REACT_AND_TANSTACK_FRAMEWORK_DTS],
  ]);
  const rootNames: string[] = [stubPath];

  for (const f of files) {
    const abs = resolve(pkgRoot, `__virtual_${target}__`, f.path);
    virtualMap.set(abs, preserveTsNoCheck ? f.content : stripTsNoCheck(f.content));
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

describe('@teable/v2-domain target adapters (Next.js & TanStack IoC)', () => {
  it('generates strict typecheck-clean Next.js App Router & SSE artifacts from LinearOS', async () => {
    const { model: LinearModel } = await loadDomainModule(LINEAR_DOMAIN_PATH);
    const ir = compileDomainSync(LinearModel);
    expect(ir.pages.map((p) => p.name)).toEqual(['IssuesBoard', 'ActiveCycle']);
    expect(ir.workflows.find((w) => w.name === 'NotifySev1Incident')?.async).toBe(true);

    const files = generateTargetArtifacts('nextjs', ir, { includePageStubs: true });
    const paths = files.map((f) => f.path);
    expect(paths).toContain('lib/domain/types.ts');
    expect(paths).toContain('lib/domain/meta.ts');
    expect(paths).toContain('lib/domain/runtime.ts');
    expect(paths).toContain('lib/domain/queries.ts');
    expect(paths).toContain('lib/domain/actions.ts');
    expect(paths).toContain('lib/domain/client.ts');
    expect(paths).toContain('lib/domain/pages.ts');
    expect(paths).toContain('lib/domain/effects.ts');
    expect(paths).toContain('lib/domain/react.ts');
    expect(paths).toContain('lib/domain/ui.tsx');
    expect(paths).toContain('app/api/domain/[...op]/route.ts');
    expect(paths).toContain('app/api/domain/events/[channel]/route.ts');
    expect(paths).toContain('lib/domain/realtime.client.ts');
    expect(paths).toContain('app/issues/page.tsx');
    expect(paths).toContain('app/cycles/[teamKey]/page.tsx');

    const optOutFiles = generateTargetArtifacts('nextjs', ir, { effectRuntime: false });
    expect(optOutFiles.map((f) => f.path)).not.toContain('lib/domain/effects.ts');
    expect(optOutFiles.map((f) => f.path)).not.toContain('lib/domain/react.ts');
    expect(optOutFiles.map((f) => f.path)).not.toContain('lib/domain/ui.tsx');
    expect(optOutFiles.map((f) => f.path)).not.toContain('lib/domain/_core/effects.ts');
    expect(optOutFiles.map((f) => f.path)).not.toContain('lib/domain/_core/react.ts');
    expect(optOutFiles.map((f) => f.path)).not.toContain('lib/domain/_core/ui.tsx');

    expect(paths).toContain('lib/domain/_core/runtime.ts');
    expect(paths).toContain('lib/domain/_core/client.ts');
    expect(paths).toContain('lib/domain/_core/effects.ts');
    expect(paths).toContain('lib/domain/_core/react.ts');
    expect(paths).toContain('lib/domain/_core/ui.tsx');
    expect(paths).toContain('lib/domain/_core/realtime.ts');

    const uiTsx = files.find((f) => f.path === 'lib/domain/ui.tsx')!.content;
    for (const sym of [
      'DomainAppProvider',
      'useDomainAppSnapshot',
      'formatDomainValue',
      'DomainFieldValue',
      'DomainMetricCard',
      'DomainWorkspaceShell',
      'DomainWorkspacePage',
      'DomainEntityTable',
      'DomainKanban',
      'DomainCommandForm',
      'DomainCommandDialog',
      'DomainPageMetaLike',
      'DomainWorkspacePageProps',
    ]) {
      expect(uiTsx).toContain(sym);
    }

    const actionsTs = files.find((f) => f.path === 'lib/domain/actions.ts')!.content;
    expect(actionsTs).toContain("'use server'");
    expect(actionsTs).toContain('revalidateTag("domain:Issue", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:Team", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:Cycle", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:Project", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:projectOverview", \'max\')');
    expect(actionsTs).toContain('transitionIssueStatusAction');

    const pagesTs = files.find((f) => f.path === 'lib/domain/pages.ts')!.content;
    expect(pagesTs).toContain('export async function loadIssuesBoardData');
    expect(pagesTs).toContain('export async function loadDomainSnapshot()');
    expect(pagesTs).toContain(
      'export type DomainSnapshot = Awaited<ReturnType<typeof loadDomainSnapshot>>;'
    );

    const clientTs = files.find((f) => f.path === 'lib/domain/client.ts')!.content;
    const coreClientTs = files.find((f) => f.path === 'lib/domain/_core/client.ts')!.content;
    expect(clientTs).toContain("'use client';");
    expect(clientTs).toContain('useDomainAction');
    expect(coreClientTs).toContain("'use client';");
    expect(coreClientTs).toContain('export function useDomainAction');
    expect(coreClientTs).toContain('useCallback');
    expect(coreClientTs).toContain('useState');
    expect(coreClientTs).toContain('useRouter');

    const metaTs = files.find((f) => f.path === 'lib/domain/meta.ts')!.content;
    expect(metaTs).toContain('export const DOMAIN_META =');
    expect(metaTs).toContain('export const DOMAIN_COMMAND_META =');
    expect(metaTs).toContain('export const DOMAIN_QUERY_META =');
    expect(metaTs).toContain('"stackField": "status"');
    expect(metaTs).toContain('"linkTarget": "Team"');
    expect(metaTs).toContain('"notNull": true');

    const thinWorkspaceFile: GeneratedFile = {
      path: 'app/workspace.tsx',
      content: [
        "'use client';",
        "import { useState } from 'react';",
        "import { DOMAIN_META } from '../lib/domain/meta';",
        "import type { DomainSnapshot } from '../lib/domain/pages';",
        "import type { IssueRecord } from '../lib/domain/types';",
        "import { useTransitionIssueStatus } from '../lib/domain/react';",
        'import {',
        '  DomainAppProvider,',
        '  DomainCommandDialog,',
        '  DomainCommandForm,',
        '  DomainEntityTable,',
        '  DomainFieldValue,',
        '  DomainKanban,',
        '  DomainMetricCard,',
        '  DomainWorkspaceShell,',
        '  formatDomainValue,',
        '  useDomainAppSnapshot,',
        "} from '../lib/domain/ui';",
        '',
        'function WorkspaceInner() {',
        "  const [tab, setTab] = useState<'board' | 'table'>('board');",
        '  const { data } = useDomainAppSnapshot();',
        '  const transition = useTransitionIssueStatus();',
        '  const formattedPoints = formatDomainValue(data.activeCycleIssues[0]?.points, DOMAIN_META.Issue.fields.points);',
        '  return (',
        '    <DomainWorkspaceShell',
        '      title="LinearOS"',
        "      tabs={[{ id: 'board', label: 'Board' }, { id: 'table', label: 'Issues' }]}",
        '      activeTab={tab}',
        '      onTabChange={setTab}',
        '      actions={<DomainCommandDialog command="createIssue" triggerLabel="New Issue" />}',
        '    >',
        '      <DomainMetricCard label="Cycle Issues" value={data.activeCycleIssues.length} sublabel={formattedPoints} />',
        "      {tab === 'board' ? (",
        '        <DomainKanban',
        '          entity="Issue"',
        '          rows={data.activeCycleIssues}',
        '          valueField="points"',
        "          onMove={(row, status) => transition.mutate({ id: row.id, status: status as IssueRecord['status'] })}",
        '        />',
        '      ) : (',
        '        <DomainEntityTable',
        '          entity="Issue"',
        '          rows={data.backlogIssues}',
        '          renderRowActions={(row) => <DomainFieldValue entity="Issue" field="priority" row={row} />}',
        '        />',
        '      )}',
        '      <DomainCommandForm command="logTime" />',
        '    </DomainWorkspaceShell>',
        '  );',
        '}',
        '',
        'export function LinearWorkspace({ initialSnapshot }: { readonly initialSnapshot: DomainSnapshot }) {',
        '  return (',
        '    <DomainAppProvider initialSnapshot={initialSnapshot}>',
        '      <WorkspaceInner />',
        '    </DomainAppProvider>',
        '  );',
        '}',
      ].join('\n'),
    };

    const consumerFile: GeneratedFile = {
      path: 'consumer-check.ts',
      content: [
        "import * as Effect from 'effect/Effect';",
        "import * as Schema from 'effect/Schema';",
        "import { DOMAIN_META } from './lib/domain/meta';",
        "import { TeamIdSchema } from './lib/domain/types';",
        "import { queryBlockedIssues, queryActiveCycleIssues } from './lib/domain/queries';",
        "import { createIssueAction } from './lib/domain/actions';",
        "import { useDomainAction } from './lib/domain/client';",
        "import { loadDomainSnapshot, type DomainSnapshot } from './lib/domain/pages';",
        "import { domainRuntime } from './lib/domain/runtime-live';",
        "import { createIssueEffect, loadDomainSnapshotEffect, queryBlockedIssuesEffect, toDomainActionResult } from './lib/domain/effects';",
        "import { DomainQueryProvider, actionToEffect, domainQueryKeys, useCreateIssue, useDomainSnapshot, useEffectMutation } from './lib/domain/react';",
        'const teamId = Schema.decodeUnknownSync(TeamIdSchema)("t1");',
        'export async function checkCalls() {',
        '  const a = await queryBlockedIssues();',
        '  const b = await queryActiveCycleIssues();',
        '  const snap: DomainSnapshot = await loadDomainSnapshot();',
        '  const res = await createIssueAction({',
        "    title: 'Test',",
        '    team: teamId,',
        "    priority: 'High',",
        "    status: 'Todo',",
        '    points: 3,',
        '  });',
        '  if (res.ok === false) return { errorMsg: res.error.message, a, b, snap };',
        '  if (res.ok) return { created: res.data, a, b, snap, choices: DOMAIN_META.Issue.fields.status.choices };',
        '  return { a, b, snap };',
        '}',
        'export async function checkServerEffectFlow() {',
        '  const eff = Effect.gen(function* () {',
        '    const snap = yield* loadDomainSnapshotEffect();',
        '    const issues = yield* queryBlockedIssuesEffect();',
        '    const created = yield* createIssueEffect({ title: "E1", team: teamId, priority: "High", status: "Todo", points: 2 });',
        '    return { snap, issues, created };',
        '  });',
        '  const exit = await domainRuntime.runPromiseExit(eff);',
        '  return toDomainActionResult(exit);',
        '}',
        'export function useCheckHook(initial: DomainSnapshot) {',
        '  const snapState = useDomainSnapshot(initial);',
        '  const createHook = useCreateIssue({',
        '    onSuccess: (d) => { void d; },',
        '    onError: (e) => { void e._tag; void e.message; },',
        '  });',
        '  const composed = useEffectMutation(',
        '    (input: { readonly title: string }) =>',
        '      Effect.gen(function* () {',
        '        return yield* actionToEffect(createIssueAction, { title: input.title, team: teamId, priority: "Low", status: "Todo", points: 1 });',
        '      }),',
        '    {',
        "      invalidates: ['blockedIssues'],",
        '      optimisticUpdate: (qc) => {',
        "        const key = domainQueryKeys.query('blockedIssues');",
        '        const prev = qc.getQueryData(key);',
        '        return () => { qc.setQueryData(key, prev); };',
        '      },',
        '    }',
        '  );',
        '  void DomainQueryProvider({ children: null });',
        '  void snapState.data.blockedIssues;',
        '  void createHook.isPending;',
        '  void composed.execute;',
        '  return useDomainAction(createIssueAction, {',
        '    waitComputedMs: 1200,',
        '    onSuccess: (d) => { void d; },',
        '    onError: (e) => { void e._tag; void e.message; },',
        '  });',
        '}',
      ].join('\n'),
    };

    expect(
      typecheckGeneratedTargetFiles('nextjs', [...files, consumerFile, thinWorkspaceFile])
    ).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles(
        'nextjs-non-strict',
        [...files, consumerFile, thinWorkspaceFile],
        {
          strict: false,
          strictNullChecks: false,
        }
      )
    ).toEqual([]);

    // Verify directives remain on line 1 without suppression directives and consumer app code stays strictly checked
    for (const f of files) {
      const firstLine = f.content.split('\n')[0]!;
      if (f.content.includes("'use client';") || f.content.includes("'use server';")) {
        expect(firstLine === "'use client';" || firstLine === "'use server';").toBe(true);
      }
      expect(f.content).not.toContain(TS_NOCHECK_PREFIX);
    }
    const invalidConsumerFile: GeneratedFile = {
      path: 'app/bad-workspace.tsx',
      content: [
        "'use client';",
        "import { useCreateIssue } from '../lib/domain/react';",
        "import { DomainEntityTable } from '../lib/domain/ui';",
        'export function BadWorkspace() {',
        '  const createIssue = useCreateIssue();',
        "  void createIssue.mutate({ title: 'x', unknownField: 123 } as never);",
        "  createIssue.mutate({ nonExistentField: 'bad' });",
        '  return <DomainEntityTable entity="MissingEntity" rows={[]} />;',
        '}',
      ].join('\n'),
    };
    const preservedDiags = typecheckGeneratedTargetFiles(
      'nextjs-preserved-nocheck',
      [...files, consumerFile, thinWorkspaceFile, invalidConsumerFile],
      {},
      true
    );
    expect(
      preservedDiags.some(
        (d) => d.includes('app/bad-workspace.tsx') && d.includes('nonExistentField')
      )
    ).toBe(true);
    expect(
      preservedDiags.some((d) => d.includes('app/bad-workspace.tsx') && d.includes('MissingEntity'))
    ).toBe(true);
    expect(preservedDiags.every((d) => d.includes('app/bad-workspace.tsx'))).toBe(true);
  });

  it('emits strict typecheck-clean Next.js remote-bridge.ts when bindings are provided', async () => {
    const { model: LinearModel } = await loadDomainModule(LINEAR_DOMAIN_PATH);
    const ir = compileDomainSync(LinearModel);
    const bindings = {
      modelName: ir.modelName,
      entities: Object.fromEntries(
        ir.entities.map((e, i) => [
          e.name,
          {
            tableId: `tbl${String(i).padStart(16, '0')}`,
            primaryFieldId: `fldp${String(i).padStart(15, '0')}`,
            writeMode: e.writeMode,
            fields: Object.fromEntries(
              e.fields.map((f, j) => [f.logicalName, `fld${String(i * 100 + j).padStart(16, '0')}`])
            ),
            fieldMeta: Object.fromEntries(e.fields.map((f) => [f.logicalName, { type: f.type }])),
            views: { Grid: `viw${String(i).padStart(16, '0')}` },
          },
        ])
      ),
      queries: Object.fromEntries(ir.queries.map((q) => [q.name, q.name])),
      workflows: {},
      routines: {},
    };

    const files = generateTargetArtifacts('nextjs', ir, { bindings, includePageStubs: true });
    const bridge = files.find((f) => f.path === 'lib/domain/remote-bridge.ts');
    const coreBridge = files.find((f) => f.path === 'lib/domain/_core/remote-bridge.ts');
    expect(bridge).toBeDefined();
    expect(coreBridge).toBeDefined();
    expect(coreBridge!.content).toContain('/api/v2/queries/execute');
    expect(bridge!.content).toContain('createRemoteTeableBridge');
    expect(files.find((f) => f.path === 'lib/domain/runtime-live.ts')!.content).toContain(
      "from './remote-bridge'"
    );
    expect(files.find((f) => f.path === 'lib/domain/queries.ts')!.content).toContain(
      "from './runtime-live'"
    );

    const tsErrors = typecheckGeneratedTargetFiles('nextjs-remote', files);
    expect(tsErrors).toEqual([]);
  });

  it('generates strict typecheck-clean TanStack Start/Router/Query & SSE artifacts from LinearOS', async () => {
    const { model: LinearModel } = await loadDomainModule(LINEAR_DOMAIN_PATH);
    const ir = compileDomainSync(LinearModel);
    const files = generateTargetArtifacts('tanstack', ir, { includePageStubs: true });
    const paths = files.map((f) => f.path);

    expect(paths).toContain('src/domain/types.ts');
    expect(paths).toContain('src/domain/meta.ts');
    expect(paths).toContain('src/domain/runtime.ts');
    expect(paths).toContain('src/domain/server-fns.ts');
    expect(paths).toContain('src/domain/query-options.ts');
    expect(paths).toContain('src/domain/realtime.ts');
    expect(paths).toContain('src/domain/pages.ts');
    expect(paths).toContain('src/routes/issues.tsx');
    expect(paths).toContain('src/routes/cycles.$teamKey.tsx');

    const queryOpts = files.find((f) => f.path === 'src/domain/query-options.ts')!.content;
    expect(queryOpts).toContain(
      'activeCycleIssuesQueryOptions(input: ActiveCycleIssuesInput = {})'
    );
    expect(queryOpts).toContain('createTransitionIssueStatusMutationOptions');

    const routeFile = files.find((f) => f.path === 'src/routes/cycles.$teamKey.tsx')!.content;
    expect(routeFile).toContain('createFileRoute("/cycles/$teamKey")');
    expect(routeFile).toContain('useDomainEventStream("event:IncidentEscalated"');

    const tanstackConsumer: GeneratedFile = {
      path: 'src/check-tanstack.ts',
      content: [
        "import { DOMAIN_META } from './domain/meta';",
        "import { blockedIssuesQueryOptions, activeCycleIssuesQueryOptions } from './domain/query-options';",
        'export const checks = [',
        '  DOMAIN_META.Issue.primaryField,',
        '  blockedIssuesQueryOptions(),',
        '  activeCycleIssuesQueryOptions(),',
        '];',
      ].join('\n'),
    };

    expect(typecheckGeneratedTargetFiles('tanstack', [...files, tanstackConsumer])).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('tanstack-non-strict', [...files, tanstackConsumer], {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
  });

  it('supports IoC custom target adapter registration via registerDomainTargetAdapter', async () => {
    expect(listDomainTargetAdapters().map((a) => a.name)).toEqual(
      expect.arrayContaining(['nextjs', 'tanstack'])
    );
    registerDomainTargetAdapter({
      name: 'custom-vue-check',
      description: 'Test Vue/Nitro target',
      generate: (ir) => [{ path: 'composables/domain.ts', content: `// ${ir.modelName}` }],
    });
    const { model: LinearModel } = await loadDomainModule(LINEAR_DOMAIN_PATH);
    const ir = compileDomainSync(LinearModel);
    const out = generateTargetArtifacts('custom-vue-check', ir);
    expect(out).toEqual([{ path: 'composables/domain.ts', content: '// LinearOS' }]);
  });

  it('handles Chinese entities, typed Query rows, Next.js 16 use-server exports, id projection, and link unwrapping cleanly', () => {
    const Sales = Entity('销售代表', {
      name: Schema.NonEmptyString.pipe(primary),
      quota: Schema.Number,
    });
    const Company = Entity('公司', {
      name: Schema.NonEmptyString.pipe(primary),
      tier: Schema.Literals(['战略客户', '成长客户']),
    });
    const Deal = Entity('商机', {
      title: Schema.NonEmptyString.pipe(primary),
      company: ref(Company),
      owner: ref(Sales),
      amount: Schema.Number,
      stage: Schema.Literals(['初步接洽', '赢单']),
    });
    const deals = Query.records('deals', {
      from: Deal,
      select: (f, e) => [f.title, f.amount, f.stage, f.company, e.via('company', Company).name],
    });
    const createDeal = Command.create('createDeal', {
      target: Deal,
      input: Schema.Struct({
        title: Schema.String,
        company: Schema.String,
        owner: Schema.String,
        amount: Schema.Number,
        stage: Schema.String,
      }),
    });
    const DealIdSchema = id(Deal);
    const updateDeal = Command.update('updateDeal', {
      target: Deal,
      input: Schema.Struct({ id: DealIdSchema, stage: Schema.optional(Schema.String) }),
    });

    const ir = compileDomainSync(
      Model('ChineseCRM', {
        entities: [Sales, Company, Deal],
        queries: [deals],
        commands: [createDeal, updateDeal],
      })
    );
    const bindings = {
      modelName: ir.modelName,
      entities: Object.fromEntries(
        ir.entities.map((e, i) => [
          e.name,
          {
            tableId: `tbl${String(i).padStart(16, '0')}`,
            primaryFieldId: `fldp${String(i).padStart(15, '0')}`,
            writeMode: e.writeMode,
            fields: Object.fromEntries(
              e.fields.map((f, j) => [f.logicalName, `fld${String(i * 100 + j).padStart(16, '0')}`])
            ),
            fieldMeta: Object.fromEntries(e.fields.map((f) => [f.logicalName, { type: f.type }])),
            views: { Grid: `viw${String(i).padStart(16, '0')}` },
          },
        ])
      ),
      queries: { deals: 'deals' },
      workflows: {},
      routines: {},
    };

    const files = generateTargetArtifacts('nextjs', ir, { bindings });
    const typesTs = files.find((f) => f.path === 'lib/domain/types.ts')!.content;
    expect(typesTs).toContain('export const 销售代表RecordSchema = Schema.Struct({');
    expect(typesTs).toContain('export const 公司RecordSchema = Schema.Struct({');
    expect(typesTs).toContain('export const 商机RecordSchema = Schema.Struct({');
    expect(typesTs).not.toContain('export const RecordSchema =');
    expect(typesTs).toContain('export const DealsRowSchema = Schema.Struct({');
    expect(typesTs).toContain('  id: 商机IdSchema,');
    expect(typesTs).toContain('  title: Schema.optional(Schema.NullOr(Schema.String)),');
    expect(typesTs).toContain('  amount: Schema.optional(Schema.NullOr(Schema.Finite)),');
    expect(typesTs).toContain(
      '  stage: Schema.optional(Schema.NullOr(Schema.Literals(["初步接洽","赢单"]))),'
    );
    expect(typesTs).toContain('  company: Schema.optional(Schema.NullOr(公司IdSchema)),');
    expect(typesTs).toContain('  companyLabel: Schema.optional(Schema.String),');
    expect(typesTs).toContain('  company_name: Schema.optional(Schema.NullOr(Schema.String)),');

    const actionsTs = files.find((f) => f.path === 'lib/domain/actions.ts')!.content;
    expect(actionsTs).toContain("'use server';");
    expect(actionsTs).not.toContain('export const domainActionHandlers');
    expect(actionsTs).toContain('export async function createDealAction');
    expect(actionsTs).toContain('export async function updateDealAction');

    const routeTs = files.find((f) => f.path === 'app/api/domain/[...op]/route.ts')!.content;
    expect(routeTs).toContain(
      "import { dispatchDomainCommandAction } from '../../../../lib/domain/actions';"
    );
    expect(routeTs).toContain(
      'const result = await dispatchDomainCommandAction(commandName, rawBody);'
    );
    expect(routeTs).toContain('if (result.ok === false) {');

    const bridgeTs = files.find((f) => f.path === 'lib/domain/remote-bridge.ts')!.content;
    const coreBridgeTs = files.find((f) => f.path === 'lib/domain/_core/remote-bridge.ts')!.content;
    expect(bridgeTs).toContain('"system": "id"');
    expect(bridgeTs).toContain('export const DOMAIN_QUERY_LINK_ALIASES');
    expect(bridgeTs).toContain('"company"');
    expect(coreBridgeTs).toContain('unwrapLinkVal(rec[alias])');

    expect(typecheckGeneratedTargetFiles('nextjs-cn-strict', files)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-cn-non-strict', files, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
  });

  it('generates unused-clean Next.js artifacts when a domain has zero queries and zero commands', () => {
    const Note = Entity('Note', { title: Schema.NonEmptyString.pipe(primary) });
    const ir = compileDomainSync(Model('EmptyOps', { entities: [Note] }));
    const files = generateTargetArtifacts('nextjs', ir);
    expect(files.find((f) => f.path === 'lib/domain/actions.ts')!.content).not.toContain(
      'domainActionHandlers'
    );
    expect(files.some((f) => f.path === 'lib/domain/client.ts')).toBe(false);
    expect(files.find((f) => f.path === 'lib/domain/meta.ts')!.content).toContain('DOMAIN_META');
    expect(files.find((f) => f.path === 'lib/domain/pages.ts')!.content).toContain('export {};');
    expect(typecheckGeneratedTargetFiles('nextjs-empty-ops', files)).toEqual([]);
  });

  it('emits typed computed fields, link labels (skipping collisions), DOMAIN_META displayName/labels, and required-vs-optional pages snapshot', () => {
    const syntheticIr: CompiledDomainIR = {
      modelName: 'RichSchema',
      modules: [],
      creationOrder: ['Org', 'Task'],
      entities: [
        {
          name: 'Org',
          displayName: '组织机构',
          writeMode: 'open',
          primaryFieldName: 'name',
          views: [{ name: 'Grid', type: 'grid' }],
          fields: [
            {
              logicalName: 'name',
              displayName: '名称',
              type: 'singleLineText',
              isPrimary: true,
              isIdField: false,
              optional: false,
              notNull: true,
              unique: false,
            },
            {
              logicalName: 'taskCount',
              displayName: '任务数',
              type: 'rollup',
              inferredValueType: 'number',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
              rollup: {
                relationField: 'tasks',
                targetField: 'title',
                expression: 'countall({values})',
                inverseSourceEntity: 'Task',
                inverseLinkField: 'org',
              },
            },
          ],
        },
        {
          name: 'Task',
          displayName: '任务',
          writeMode: 'open',
          primaryFieldName: 'title',
          views: [{ name: 'Grid', type: 'grid' }],
          fields: [
            {
              logicalName: 'title',
              displayName: '标题',
              type: 'singleLineText',
              isPrimary: true,
              isIdField: false,
              optional: false,
              notNull: true,
              unique: false,
            },
            {
              logicalName: 'org',
              displayName: '所属组织',
              type: 'link',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: true,
              unique: false,
              link: {
                brandName: 'OrgId',
                targetEntity: 'Org',
                relationship: 'manyOne',
                isOneWay: false,
              },
            },
            {
              logicalName: 'tags',
              displayName: '标签',
              type: 'link',
              isPrimary: false,
              isIdField: false,
              optional: true,
              notNull: false,
              unique: false,
              link: {
                brandName: 'TagId',
                targetEntity: 'Org',
                relationship: 'manyMany',
                isOneWay: false,
              },
            },
            {
              logicalName: 'parent',
              displayName: '父任务',
              type: 'link',
              isPrimary: false,
              isIdField: false,
              optional: true,
              notNull: false,
              unique: false,
              link: {
                brandName: 'TaskId',
                targetEntity: 'Task',
                relationship: 'manyOne',
                isOneWay: false,
              },
            },
            {
              logicalName: 'fNum',
              displayName: 'fNum',
              type: 'formula',
              inferredValueType: 'number',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
            },
            {
              logicalName: 'fStr',
              displayName: 'fStr',
              type: 'formula',
              inferredValueType: 'string',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
            },
            {
              logicalName: 'fBool',
              displayName: 'fBool',
              type: 'formula',
              inferredValueType: 'boolean',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
            },
            {
              logicalName: 'fDate',
              displayName: 'fDate',
              type: 'formula',
              inferredValueType: 'date',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
            },
            {
              logicalName: 'lStrArr',
              displayName: 'lStrArr',
              type: 'lookup',
              inferredValueType: 'string[]',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
              lookup: { relationField: 'tags', targetField: 'name' },
            },
            {
              logicalName: 'lNumArr',
              displayName: 'lNumArr',
              type: 'lookup',
              inferredValueType: 'number[]',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
              lookup: { relationField: 'tags', targetField: 'taskCount' },
            },
            {
              logicalName: 'fUnk',
              displayName: 'fUnk',
              type: 'formula',
              inferredValueType: 'unknown',
              isPrimary: false,
              isIdField: false,
              optional: false,
              notNull: false,
              unique: false,
            },
          ],
        },
      ],
      queries: [
        {
          name: 'listTasks',
          kind: 'records',
          fromEntity: 'Task',
          params: [{ name: 'q', type: 'string', optional: true }],
          select: [
            { entity: 'Task', field: 'title', alias: 'title' },
            { entity: 'Task', field: 'org', alias: 'org' },
            { entity: 'Task', field: 'tags', alias: 'tags' },
            { entity: 'Task', field: 'parent', alias: 'parent' },
            { entity: 'Task', field: 'title', alias: 'parentLabel' },
            { entity: 'Task', field: 'fNum', alias: 'fNum' },
            { entity: 'Task', field: 'lStrArr', alias: 'lStrArr' },
            { entity: 'Task', field: 'lNumArr', alias: 'lNumArr' },
          ],
          where: [],
          groupBy: [],
          aggregates: [],
          sort: [],
          middleware: [],
          waitsFor: [],
        },
        {
          name: 'taskById',
          kind: 'records',
          fromEntity: 'Task',
          params: [{ name: 'id', type: 'string', optional: false }],
          select: [{ entity: 'Task', field: 'title', alias: 'title' }],
          where: [],
          groupBy: [],
          aggregates: [],
          sort: [],
          middleware: [],
          waitsFor: [],
        },
      ],
      commands: [
        {
          name: 'deleteTask',
          kind: 'delete',
          targetEntity: 'Task',
          middleware: [],
          rejects: [],
          hasDecideHandler: false,
          inputFields: [{ name: 'id', type: 'string', optional: false }],
        },
      ],
      events: [],
      workflows: [],
      routines: [],
      projections: [],
      pages: [],
    };

    const files = generateTargetArtifacts('nextjs', syntheticIr);
    const typesTs = files.find((f) => f.path === 'lib/domain/types.ts')!.content;
    expect(typesTs).toContain('taskCount: Schema.NullOr(Schema.Finite),');
    expect(typesTs).toContain('fNum: Schema.NullOr(Schema.Finite),');
    expect(typesTs).toContain('fStr: Schema.NullOr(Schema.String),');
    expect(typesTs).toContain('fBool: Schema.NullOr(Schema.Boolean),');
    expect(typesTs).toContain('fDate: Schema.NullOr(Schema.String),');
    expect(typesTs).toContain('lStrArr: Schema.NullOr(Schema.Array(Schema.String)),');
    expect(typesTs).toContain('lNumArr: Schema.NullOr(Schema.Array(Schema.Finite)),');
    expect(typesTs).toContain('fUnk: Schema.Unknown,');
    expect(typesTs).toContain('orgLabel: Schema.optional(Schema.String),');
    expect(typesTs).toContain('tagsLabel: Schema.optional(Schema.Array(Schema.String)),');
    // parentLabel was explicitly selected in q.select -> must NOT emit duplicate parentLabel
    expect(typesTs.match(/\bparentLabel:/g)).toHaveLength(1);

    const metaTs = files.find((f) => f.path === 'lib/domain/meta.ts')!.content;
    expect(metaTs).toContain('"displayName": "组织机构"');
    expect(metaTs).toContain('"label": "所属组织"');
    expect(metaTs).toContain('"isComputed": true');
    expect(metaTs).toContain('"relationTarget": "Org"');

    const queriesTs = files.find((f) => f.path === 'lib/domain/queries.ts')!.content;
    expect(queriesTs).toContain(
      'queryListTasks(input: ListTasksInput = {}, actorOverride?: DomainSession | null)'
    );
    expect(queriesTs).toContain(
      'queryTaskById(input: TaskByIdInput, actorOverride?: DomainSession | null)'
    );
    expect(queriesTs).not.toContain('queryTaskById(input: TaskByIdInput = {}');

    const pagesTs = files.find((f) => f.path === 'lib/domain/pages.ts')!.content;
    expect(pagesTs).toContain('queryListTasks()');
    expect(pagesTs).not.toContain('queryTaskById()');
    expect(pagesTs).not.toContain('./runtime');

    const actionsTs = files.find((f) => f.path === 'lib/domain/actions.ts')!.content;
    expect(actionsTs).toContain('revalidateTag("domain:Task", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:Org", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:listTasks", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:taskById", \'max\')');

    expect(typecheckGeneratedTargetFiles('nextjs-rich-strict', files)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-rich-non-strict', files, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
  });

  it('walks transitive DAG dependencies cleanly with self-links and joined queries', () => {
    const Base = Entity('Base', { name: Schema.NonEmptyString.pipe(primary) });
    const Mid = Entity('Mid', {
      name: Schema.NonEmptyString.pipe(primary),
      base: ref(Base),
    });
    const Leaf = Entity('Leaf', {
      title: Schema.NonEmptyString.pipe(primary),
      mid: ref(Mid),
      parent: Schema.optional(Schema.String),
    });
    const Audit = Entity('Audit', {
      note: Schema.NonEmptyString.pipe(primary),
    });
    const baseCompiled = compileDomainSync(
      Model('DagModel', {
        entities: [Base, Mid, Leaf, Audit],
        queries: [
          Query.records('auditWithMid', {
            from: Audit,
            select: (f) => [f.note],
          }),
          Query.records('leafList', {
            from: Leaf,
            select: (f, e) => [f.title, e.via('mid', Mid).name],
          }),
        ],
      })
    );
    const irWithSelfAndJoin: CompiledDomainIR = {
      ...baseCompiled,
      entities: baseCompiled.entities.map((e) => {
        if (e.name === 'Base') {
          return {
            ...e,
            fields: [
              ...e.fields,
              {
                logicalName: 'midCount',
                displayName: 'midCount',
                type: 'rollup',
                isPrimary: false,
                isIdField: false,
                optional: false,
                notNull: false,
                unique: false,
                rollup: {
                  relationField: 'mids',
                  targetField: 'name',
                  expression: 'countall({values})',
                  inverseSourceEntity: 'Mid',
                  inverseLinkField: 'base',
                },
              },
            ],
          };
        }
        if (e.name === 'Mid') {
          return {
            ...e,
            fields: [
              ...e.fields,
              {
                logicalName: 'leafCount',
                displayName: 'leafCount',
                type: 'rollup',
                isPrimary: false,
                isIdField: false,
                optional: false,
                notNull: false,
                unique: false,
                rollup: {
                  relationField: 'leafs',
                  targetField: 'title',
                  expression: 'countall({values})',
                  inverseSourceEntity: 'Leaf',
                  inverseLinkField: 'mid',
                },
              },
            ],
          };
        }
        if (e.name === 'Leaf') {
          return {
            ...e,
            fields: e.fields.map((f) =>
              f.logicalName === 'parent'
                ? {
                    ...f,
                    type: 'link' as const,
                    link: {
                      brandName: 'LeafId',
                      targetEntity: 'Leaf',
                      relationship: 'manyOne' as const,
                      isOneWay: false,
                    },
                  }
                : f
            ),
          };
        }
        return e;
      }),
      queries: [
        ...baseCompiled.queries,
        {
          name: 'auditJoinedBase',
          kind: 'records',
          fromEntity: 'Audit',
          params: [],
          select: [
            { entity: 'Audit', field: 'note', alias: 'note' },
            { entity: 'Base', field: 'name', relation: 'base', alias: 'base_name' },
          ],
          where: [],
          groupBy: [],
          aggregates: [],
          sort: [],
          middleware: [],
          waitsFor: [],
        },
      ],
    };

    const cmd: CompiledCommandIR = {
      name: 'createLeaf',
      kind: 'create',
      targetEntity: 'Leaf',
      middleware: [],
      rejects: [],
      hasDecideHandler: false,
    };
    const affectedEntities = computeCommandAffectedEntities(irWithSelfAndJoin, cmd);
    expect(affectedEntities).toEqual(['Leaf', 'Mid', 'Base']);
    const affectedQueries = computeCommandAffectedQueries(irWithSelfAndJoin, cmd);
    expect(affectedQueries).toEqual(['leafList', 'auditJoinedBase']);
    expect(affectedQueries).not.toContain('auditWithMid');
  });

  it('executes remote-bridge link label unwrapping, scalar computed unwrapping, undefined param stripping, and delete command', async () => {
    const TagId = Schema.String.pipe(Schema.brand('TagId'));
    const Company = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary),
      score: Schema.Number,
      code: Schema.optional(Schema.String),
    });
    const Tag = Entity('Tag', {
      id: TagId,
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      company: ref(Company),
      tags: Schema.optional(Schema.Array(TagId)),
      stage: Schema.Literals(['Open', 'Won']),
    }).computed((_f, e) => ({
      companyScore: lookup(e.via('company', Company).score),
      emptyCode: lookup(e.via('company', Company).code),
      tagNames: lookup(e.via('tags', Tag).name),
    }));
    const irBase = compileDomainSync(
      Model('BridgeExec', {
        entities: [Company, Tag, Deal],
        queries: [
          Query.records('deals', {
            from: Deal,
            input: Schema.Struct({ stage: Schema.optional(Schema.Literals(['Open', 'Won'])) }),
            select: (f) => [
              f.title,
              f.company,
              f.tags,
              f.stage,
              f.companyScore,
              f.emptyCode,
              f.tagNames,
            ],
            where: (f, _e, p) => [f.stage.eq(p.stage)],
          }),
        ],
      })
    );
    const ir: CompiledDomainIR = {
      ...irBase,
      commands: [
        {
          name: 'deleteDeal',
          kind: 'delete',
          targetEntity: 'Deal',
          middleware: [],
          rejects: [],
          hasDecideHandler: false,
          inputFields: [{ name: 'id', type: 'string', optional: false }],
        },
      ],
    };
    const bindings = {
      modelName: ir.modelName,
      entities: Object.fromEntries(
        ir.entities.map((e, i) => [
          e.name,
          {
            tableId: `tbl${String(i).padStart(16, '0')}`,
            primaryFieldId: `fldp${String(i).padStart(15, '0')}`,
            writeMode: e.writeMode,
            fields: Object.fromEntries(
              e.fields.map((f, j) => [f.logicalName, `fld${String(i * 100 + j).padStart(16, '0')}`])
            ),
            fieldMeta: Object.fromEntries(e.fields.map((f) => [f.logicalName, { type: f.type }])),
            views: { Grid: `viw${String(i).padStart(16, '0')}` },
          },
        ])
      ),
      queries: { deals: 'deals' },
      workflows: {},
      routines: {},
    };
    const files = generateTargetArtifacts('nextjs', ir, { bindings });
    expect(typecheckGeneratedTargetFiles('nextjs-bridge-exec', files)).toEqual([]);

    const transpileCjs = (path: string) =>
      ts.transpileModule(files.find((f) => f.path === path)!.content, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;

    const requireWithEffect = (baseReq: (id: string) => unknown) => (id: string) => {
      if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
      return baseReq(id);
    };

    const coreRuntimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/_core/runtime.ts'))(
      coreRuntimeExports,
      { exports: coreRuntimeExports },
      requireWithEffect(() => ({}))
    );
    const runtimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/runtime.ts'))(
      runtimeExports,
      { exports: runtimeExports },
      requireWithEffect((id) => (id === './_core/runtime' ? coreRuntimeExports : {}))
    );
    const coreBridgeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/_core/remote-bridge.ts'))(
      coreBridgeExports,
      { exports: coreBridgeExports },
      requireWithEffect((id) => (id === './runtime' ? coreRuntimeExports : {}))
    );
    const bridgeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/remote-bridge.ts'))(
      bridgeExports,
      { exports: bridgeExports },
      requireWithEffect((id) => {
        if (id === './runtime') return runtimeExports;
        if (id === './_core/remote-bridge') return coreBridgeExports;
        if (id === './auth') return { resolveDomainAuthSession: async () => null };
        return {};
      })
    );

    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (url.endsWith('/api/v2/queries/execute')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              rows: [
                {
                  id: 'rec_deal_1',
                  title: 'Enterprise',
                  company: { id: 'rec_co_1', title: 'Acme Corp' },
                  tags: [
                    { id: 'rec_tag_1', title: 'VIP' },
                    { id: 'rec_tag_2', title: 'Q4' },
                  ],
                  stage: 'Open',
                  companyScore: [42],
                  emptyCode: [],
                  tagNames: ['a', 'b'],
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    };

    const rawBridge = getSpecFn(
      bridgeExports,
      'createRemoteTeableBridge'
    )({
      endpoint: 'https://teable.test',
      token: 'tok_test',
      fetch: mockFetch,
    });
    if (!isPlainRecord(rawBridge)) throw new Error('Expected remote bridge object');
    const executeQuery = getSpecFn(rawBridge, 'executeQuery');
    const executeCommand = getSpecFn(rawBridge, 'executeCommand');

    const rowsRaw = await Promise.resolve(executeQuery('deals', { stage: undefined }));
    const rows = Array.isArray(rowsRaw) ? rowsRaw : [];
    expect(JSON.parse(calls[0]!.body!)).not.toHaveProperty('parameters');
    expect(rows[0]).toEqual({
      id: 'rec_deal_1',
      title: 'Enterprise',
      company: 'rec_co_1',
      companyLabel: 'Acme Corp',
      tags: ['rec_tag_1', 'rec_tag_2'],
      tagsLabel: ['VIP', 'Q4'],
      stage: 'Open',
      companyScore: 42,
      emptyCode: null,
      tagNames: ['a', 'b'],
    });

    await Promise.resolve(
      executeQuery('deals', {
        stage: 'Open',
        extra: undefined,
      })
    );
    expect(JSON.parse(calls[1]!.body!).parameters).toEqual({ stage: 'Open' });

    const deleted = await Promise.resolve(executeCommand('deleteDeal', { id: 'rec_deal_1' }, null));
    expect(calls[2]!.method).toBe('DELETE');
    expect(calls[2]!.url).toBe(
      `https://teable.test/api/table/${bindings.entities.Deal!.tableId}/record/rec_deal_1`
    );
    expect(deleted).toEqual({ id: 'rec_deal_1', deleted: true });
    await expect(Promise.resolve(executeCommand('deleteDeal', {}, null))).rejects.toThrow(
      'Command "deleteDeal" requires "id"'
    );
  });

  it('integrates real DSL label/displayName, computed inferredValueType, Query.all, and Command.crud through Next.js & TanStack codegen', () => {
    const Account = Entity(
      'Account',
      {
        name: Schema.NonEmptyString.pipe(primary, label('账户名称')),
      },
      { displayName: '客户账户' }
    );
    const Order = Entity(
      'Order',
      {
        title: Schema.NonEmptyString.pipe(primary, label('订单标题')),
        account: ref(Account).pipe(label('所属账户')),
        amount: Schema.Number.pipe(label('金额')),
      },
      { displayName: '销售订单' }
    );
    const AccountComputed = Account.computed((_f, e) => ({
      orderCount: rollup(e.from(Order, 'account').title, 'countall'),
      totalAmount: rollup(e.from(Order, 'account').amount, 'sum'),
    }));
    const OrderComputed = Order.computed((f) => ({
      isLarge: fn.gte(f.amount, 1000),
      doubled: f.amount.mul(2),
    }));

    const model = assembleModel('SalesApp', [
      {
        AccountComputed,
        OrderComputed,
        queries: Query.all({ accounts: AccountComputed, orders: OrderComputed }),
        orderOps: Command.crud(Order),
      },
    ]);
    const ir = compileDomainSync(model);

    const nextFiles = generateTargetArtifacts('nextjs', ir);
    const typesTs = nextFiles.find((f) => f.path === 'lib/domain/types.ts')!.content;
    expect(typesTs).toContain('orderCount: Schema.optional(Schema.NullOr(Schema.Finite)),');
    expect(typesTs).toContain('totalAmount: Schema.optional(Schema.NullOr(Schema.Finite)),');
    expect(typesTs).toContain('isLarge: Schema.optional(Schema.NullOr(Schema.Boolean)),');
    expect(typesTs).toContain('doubled: Schema.optional(Schema.NullOr(Schema.Finite)),');
    expect(typesTs).toContain('accountLabel: Schema.optional(Schema.String),');

    const metaTs = nextFiles.find((f) => f.path === 'lib/domain/meta.ts')!.content;
    expect(metaTs).toContain('"displayName": "客户账户"');
    expect(metaTs).toContain('"label": "账户名称"');
    expect(metaTs).toContain('"displayName": "销售订单"');
    expect(metaTs).toContain('"label": "所属账户"');
    expect(metaTs).toContain('export const DOMAIN_COMMAND_META =');
    expect(metaTs).toContain('"relationTarget": "Account"');

    const actionsTs = nextFiles.find((f) => f.path === 'lib/domain/actions.ts')!.content;
    expect(actionsTs).toContain('export async function createOrderAction');
    expect(actionsTs).toContain('export async function updateOrderAction');
    expect(actionsTs).toContain('export async function deleteOrderAction');
    expect(actionsTs).toContain('revalidateTag("domain:Account", \'max\')');
    expect(actionsTs).toContain('revalidateTag("domain:accounts", \'max\')');

    const pagesTs = nextFiles.find((f) => f.path === 'lib/domain/pages.ts')!.content;
    expect(pagesTs).toContain('export async function loadDomainSnapshot()');
    expect(pagesTs).toContain('queryAccounts()');
    expect(pagesTs).toContain('queryOrders()');

    expect(typecheckGeneratedTargetFiles('nextjs-dsl-int-strict', nextFiles)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-dsl-int-non-strict', nextFiles, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);

    const tanFiles = generateTargetArtifacts('tanstack', ir);
    expect(tanFiles.find((f) => f.path === 'src/domain/meta.ts')!.content).toContain(
      '"displayName": "客户账户"'
    );
    expect(typecheckGeneratedTargetFiles('tanstack-dsl-int-strict', tanFiles)).toEqual([]);

    // Also verify queries-only, commands-only, and required-param-queries Edge IRs emit zero unused imports under strict & non-strict TS.
    const queriesOnlyIr: CompiledDomainIR = { ...ir, commands: [] };
    const queriesOnlyFiles = generateTargetArtifacts('nextjs', queriesOnlyIr);
    expect(typecheckGeneratedTargetFiles('nextjs-queries-only', queriesOnlyFiles)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-queries-only-non-strict', queriesOnlyFiles, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
    const commandsOnlyIr: CompiledDomainIR = { ...ir, queries: [] };
    const commandsOnlyFiles = generateTargetArtifacts('nextjs', commandsOnlyIr);
    expect(typecheckGeneratedTargetFiles('nextjs-commands-only', commandsOnlyFiles)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-commands-only-non-strict', commandsOnlyFiles, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
    const requiredParamsIr: CompiledDomainIR = {
      ...ir,
      queries: ir.queries.map((q) => ({
        ...q,
        params: [{ name: 'filter', type: 'string' as const, optional: false }],
      })),
    };
    const requiredParamsFiles = generateTargetArtifacts('nextjs', requiredParamsIr);
    expect(typecheckGeneratedTargetFiles('nextjs-req-params-only', requiredParamsFiles)).toEqual(
      []
    );
    expect(
      typecheckGeneratedTargetFiles('nextjs-req-params-non-strict', requiredParamsFiles, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);
  }, 45_000);

  it('executes generated lib/domain/effects.ts runtime with DomainRuntime, loadDomainSnapshotEffect, toDomainActionResult, and catchTag', async () => {
    const Note = Entity('Note', { title: Schema.NonEmptyString.pipe(primary) });
    const ir = compileDomainSync(
      assembleModel('EffectsRt', [
        {
          Note,
          queries: Query.all({ notes: Note }),
          noteOps: Command.crud(Note),
        },
      ])
    );
    const files = generateTargetArtifacts('nextjs', ir);
    const transpileCjs = (path: string) =>
      ts.transpileModule(files.find((f) => f.path === path)!.content, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;

    const modMap: Record<string, unknown> = {};
    const requireWithEffect = (id: string): unknown => {
      if (id in modMap) return modMap[id];
      if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
      return {};
    };

    const coreRuntimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/_core/runtime.ts'))(
      coreRuntimeExports,
      { exports: coreRuntimeExports },
      requireWithEffect
    );
    const runtimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/runtime.ts'))(
      runtimeExports,
      { exports: runtimeExports },
      (id: string) => (id === './_core/runtime' ? coreRuntimeExports : requireWithEffect(id))
    );

    const publicRoutesExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/public-routes.ts'))(
      publicRoutesExports,
      { exports: publicRoutesExports },
      requireWithEffect
    );
    const authExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/auth.ts'))(
      authExports,
      { exports: authExports },
      (id: string) => {
        if (id === './runtime') return runtimeExports;
        if (id === './public-routes') return publicRoutesExports;
        if (id === 'next/headers') {
          return {
            cookies: async () => ({ get: () => undefined }),
            headers: async () => ({ get: () => null }),
          };
        }
        if (id === 'next/navigation') return { redirect: () => {} };
        if (id === 'next/server') {
          return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
        }
        return requireWithEffect(id);
      }
    );

    modMap['./runtime'] = coreRuntimeExports;
    modMap['./auth'] = authExports;
    const coreEffectsExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/_core/effects.ts'))(
      coreEffectsExports,
      { exports: coreEffectsExports },
      requireWithEffect
    );
    const typesExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/types.ts'))(
      typesExports,
      { exports: typesExports },
      requireWithEffect
    );

    class GuardRejectedTestError extends Schema.TaggedError<GuardRejectedTestError>(
      'GuardRejected'
    )('GuardRejected', { message: Schema.String }) {}

    let failCreate = false;
    const domainRuntime = makeTestAppRuntime(runtimeExports, {
      getSession: async () => ({ userId: decodeTestUserId('u1'), roles: ['Admin'] }),
      executeQuery: async () => [{ id: 'rec_1', title: 'Hello Effect' }],
      executeCommand: async () => {
        if (failCreate) {
          throw new GuardRejectedTestError({ message: 'Duplicate note' });
        }
        return { id: 'rec_2', title: 'Created' };
      },
    });

    const effectsExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/effects.ts'))(
      effectsExports,
      { exports: effectsExports },
      (id: string) => {
        if (id === './_core/effects') return coreEffectsExports;
        if (id === './types') return typesExports;
        if (id === './runtime-live') return { domainRuntime };
        if (id === './runtime') return runtimeExports;
        return requireWithEffect(id);
      }
    );

    const runDomainEffect = getSpecFn(effectsExports, 'runDomainEffect');
    const runDomainAction = getSpecFn(effectsExports, 'runDomainAction');
    const toDomainActionResult = getSpecFn(effectsExports, 'toDomainActionResult');
    const loadDomainSnapshotEffect = getSpecFn(effectsExports, 'loadDomainSnapshotEffect');
    const createNoteEffect = getSpecFn(effectsExports, 'createNoteEffect');

    const snapRaw = await Promise.resolve(
      runDomainEffect(loadDomainSnapshotEffect(), domainRuntime)
    );
    expect(isPlainRecord(snapRaw) ? snapRaw.notes : undefined).toEqual([
      { id: 'rec_1', title: 'Hello Effect' },
    ]);

    const okRes = await Promise.resolve(
      runDomainAction(domainRuntime, createNoteEffect({ title: 'First' }))
    );
    expect(okRes).toEqual({ ok: true, data: { id: 'rec_2', title: 'Created' } });

    failCreate = true;
    const errRes = await Promise.resolve(
      runDomainAction(domainRuntime, createNoteEffect({ title: 'Dup' }))
    );
    expect(errRes).toEqual({
      ok: false,
      error: expect.objectContaining({
        _tag: 'GuardRejected',
        category: 'conflict',
        code: 'GUARD_REJECTED',
        httpStatus: 409,
        message: 'Duplicate note',
        retryable: false,
      }),
    });
    expect(toDomainActionResult(nodeRequire('effect/Exit').succeed({ ok: 1 }))).toEqual({
      ok: true,
      data: { ok: 1 },
    });

    expect(effectsExports.defaultRetryOptions).toMatchObject({ maxAttempts: 2, baseDelayMs: 50 });

    const nodeEffect = nodeRequire('effect/Effect');
    const createEffRaw: unknown = createNoteEffect({ title: 'Dup' });
    if (!Effect.isEffect(createEffRaw)) {
      throw new Error('Expected Effect from createNoteEffect');
    }
    const catchTagFn = Reflect.get(nodeEffect, 'catchTag');
    const succeedFn = Reflect.get(nodeEffect, 'succeed');
    if (typeof catchTagFn !== 'function' || typeof succeedFn !== 'function') {
      throw new Error('Expected Effect.catchTag and Effect.succeed');
    }
    const onCommandError = (e: unknown) => {
      const code = isPlainRecord(e) && typeof e.code === 'string' ? e.code : '';
      return Reflect.apply(succeedFn, nodeEffect, [`handled:${code}`]);
    };
    const caughtEffect = Reflect.apply(catchTagFn, undefined, [
      createEffRaw,
      'DomainCommandError',
      onCommandError,
    ]);
    const recovered = await Promise.resolve(runDomainEffect(caughtEffect, domainRuntime));
    expect(recovered).toBe('handled:GUARD_REJECTED');
  });

  it('executes formatDomainValue and enriched DOMAIN_COMMAND_META / DOMAIN_QUERY_META at runtime', () => {
    const Org = Entity(
      'Org',
      { name: Schema.NonEmptyString.pipe(primary, label('Organization Name')) },
      { displayName: 'Organization' }
    );
    const Task = Entity(
      'Task',
      {
        title: Schema.NonEmptyString.pipe(primary, label('Title')),
        org: ref(Org).pipe(label('Org')),
        status: Schema.Literals(['Todo', 'Doing', 'Done']).pipe(label('Status')),
        dueDate: Schema.DateFromString.pipe(label('Due Date')),
        done: Schema.Boolean.pipe(label('Done')),
        budget: Schema.Number.pipe(label('Budget')),
        rating: Schema.Number.pipe(label('Rating')),
      },
      { views: { Board: { type: 'kanban', groupBy: 'status' } } }
    );
    const ir = compileDomainSync(
      assembleModel('UiRuntimeCheck', [
        {
          Org,
          Task,
          queries: Query.all({ orgs: Org, tasks: Task }),
          taskOps: Command.crud(Task),
        },
      ])
    );
    const files = generateTargetArtifacts('nextjs', ir);
    const metaJs = ts.transpileModule(files.find((f) => f.path === 'lib/domain/meta.ts')!.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const coreUiJs = ts.transpileModule(
      files.find((f) => f.path === 'lib/domain/_core/ui.tsx')!.content,
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }
    ).outputText;
    const uiJs = ts.transpileModule(files.find((f) => f.path === 'lib/domain/ui.tsx')!.content, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;

    const metaExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', metaJs)(
      metaExports,
      { exports: metaExports },
      () => ({})
    );
    const coreUiExports: Record<string, unknown> = {};
    const uiExports: Record<string, unknown> = {};
    const noopReact = {
      createContext: () => ({ Provider: () => null }),
      useContext: () => null,
      useEffect: () => {},
      useMemo: (fn: () => unknown) => fn(),
      useRef: (init: unknown) => ({ current: init }),
      useState: (init: unknown) => [
        typeof init === 'function' ? Reflect.apply(init, undefined, []) : init,
        () => {},
      ],
    };
    const noopJsx = { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') };
    const noopReactDomMod = {
      DomainQueryProvider: () => null,
      useDomainSnapshot: (s: unknown) => ({
        data: s,
        isFetching: false,
        refetchAll: async () => {},
      }),
      useDomainUiCommand: () => ({
        isPending: false,
        error: null,
        execute: async () => ({ ok: true }),
      }),
      useDomainCommand: () => ({
        isPending: false,
        error: null,
        execute: async () => ({ ok: true }),
      }),
    };
    new Function('exports', 'module', 'require', coreUiJs)(
      coreUiExports,
      { exports: coreUiExports },
      (id: string) => {
        if (id === 'react') return noopReact;
        if (id === 'react/jsx-runtime') return noopJsx;
        return {};
      }
    );
    new Function('exports', 'module', 'require', uiJs)(
      uiExports,
      { exports: uiExports },
      (id: string) => {
        if (id === './_core/ui') return coreUiExports;
        if (id === './meta') return metaExports;
        if (id === './react') return noopReactDomMod;
        if (id === 'react') return noopReact;
        if (id === 'react/jsx-runtime') return noopJsx;
        return {};
      }
    );

    const cmdMeta = isPlainRecord(metaExports.DOMAIN_COMMAND_META)
      ? metaExports.DOMAIN_COMMAND_META
      : {};
    const createTaskMeta = isPlainRecord(cmdMeta.createTask) ? cmdMeta.createTask : undefined;
    const createTaskFields =
      createTaskMeta && Array.isArray(createTaskMeta.fields)
        ? createTaskMeta.fields.filter(isPlainRecord)
        : [];
    const updateTaskMeta = isPlainRecord(cmdMeta.updateTask) ? cmdMeta.updateTask : undefined;
    const updateTaskFields =
      updateTaskMeta && Array.isArray(updateTaskMeta.fields)
        ? updateTaskMeta.fields.filter(isPlainRecord)
        : [];
    expect(createTaskMeta?.kind).toBe('create');
    expect(createTaskFields.find((f) => f.name === 'org')).toMatchObject({
      type: 'link',
      relationTarget: 'Org',
    });
    expect(createTaskFields.find((f) => f.name === 'status')).toMatchObject({
      type: 'singleSelect',
      choices: ['Todo', 'Doing', 'Done'],
    });
    expect(updateTaskFields.find((f) => f.name === 'id')?.type).toBe('singleLineText');

    const formatDomainValue = getSpecFn(uiExports, 'formatDomainValue');
    expect(formatDomainValue('2026-11-22T10:00:00.000Z', { type: 'date' })).toBe('2026-11-22');
    expect(formatDomainValue(true, { type: 'checkbox' })).toBe('✓');
    expect(formatDomainValue(false, { type: 'checkbox' })).toBe('—');
    expect(formatDomainValue(3, { type: 'rating', ratingMax: 5 })).toBe('★★★☆☆');
    expect(formatDomainValue(1250, { type: 'number' }, { currency: 'USD' })).toContain('1,250');
    expect(formatDomainValue(null, { type: 'singleLineText' })).toBe('—');
  });

  it('emits single-request Teable.Page BFF, page invalidations, relation aggregate types, and loose command UI typing', async () => {
    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary),
      tier: select(['SMB', 'Enterprise']),
    });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      account: ref(Account),
      amount: Schema.Number,
      stage: select(['Open', 'Won', 'Lost']),
    });
    const Note = Entity('Note', {
      body: Schema.NonEmptyString.pipe(primary),
    });
    const dealKpis = Query.aggregate('dealKpis', {
      from: Deal,
      groupBy: (_f, e) => [e.via('account', Account).tier],
      metrics: (f) => ({
        totalDeals: count(),
        wonAmount: f.amount.sum({ where: [f.stage.eq('Won')] }),
      }),
    });
    const listDeals = Query.records('listDeals', {
      from: Deal,
      select: (f, e) => [f.title, f.amount, f.stage, e.via('account', Account).name],
    });
    const AccountIdSchema = id(Account);
    const accountDeals = Query.records('accountDeals', {
      from: Deal,
      input: Schema.Struct({ accountId: AccountIdSchema }),
      select: (f) => [f.title, f.amount],
      where: (f, _e, p) => [f.account.eq(p.accountId)],
    });
    const listNotes = Query.records('listNotes', {
      from: Note,
      select: (f) => [f.body],
    });
    const createDeal = Command.create('createDeal', {
      target: Deal,
      input: Schema.Struct({
        title: Schema.NonEmptyString,
        account: Schema.String,
        amount: Schema.Number,
        stage: select(['Open', 'Won', 'Lost']),
      }),
    });
    const renameAccount = Command.update('renameAccount', {
      target: Account,
      input: Schema.Struct({ id: AccountIdSchema, name: Schema.NonEmptyString }),
    });
    const overviewPage = Page('Overview', {
      route: '/',
      queries: { kpis: dealKpis, deals: listDeals },
      actions: { create: createDeal },
    });
    const kpiOnlyPage = Page('KpiOnly', {
      route: '/kpis',
      queries: { kpis: dealKpis },
    });
    const accountDetailPage = Page('AccountDetail', {
      route: '/accounts/:accountId',
      params: Schema.Struct({ accountId: AccountIdSchema }),
      queries: { deals: accountDeals },
    });
    const notesPage = Page('Notes', {
      route: '/notes',
      queries: { notes: listNotes },
    });

    const ir = compileDomainSync(
      Model('CrmPageBff', {
        entities: [Account, Deal, Note],
        queries: [dealKpis, listDeals, accountDeals, listNotes],
        commands: [createDeal, renameAccount],
        pages: [overviewPage, kpiOnlyPage, accountDetailPage, notesPage],
      })
    );

    const affectedByAccount = computeCommandAffectedQueries(ir, ir.commands[1]!);
    expect(affectedByAccount).toEqual(['dealKpis', 'listDeals', 'accountDeals']);
    expect(affectedByAccount).not.toContain('listNotes');

    const files = generateTargetArtifacts('nextjs', ir);
    const typesTs = files.find((f) => f.path === 'lib/domain/types.ts')!.content;
    expect(typesTs).toContain(
      'account_tier: Schema.optional(Schema.Literals(["SMB","Enterprise"])),'
    );

    const pagesTs = files.find((f) => f.path === 'lib/domain/pages.ts')!.content;
    expect(pagesTs).toContain(
      'export type OverviewPageData = Awaited<ReturnType<typeof loadOverviewData>>;'
    );
    expect(pagesTs).toContain(
      'export type KpiOnlyPageData = Awaited<ReturnType<typeof loadKpiOnlyData>>;'
    );
    expect(pagesTs).toContain('export const domainPageHandlers = {');
    const kpiLoaderSlice = pagesTs.slice(
      pagesTs.indexOf('export async function loadKpiOnlyData'),
      pagesTs.indexOf('export type KpiOnlyPageData')
    );
    expect(kpiLoaderSlice).not.toContain('Promise.all');
    expect(kpiLoaderSlice).toContain('const kpis = await queryDealKpis(undefined, actor);');
    expect(pagesTs).toContain('Promise.all');

    const routeTs = files.find((f) => f.path === 'app/api/domain/[...op]/route.ts')!.content;
    expect(routeTs).toContain('domainPageHandlers');
    expect(routeTs).toContain('handleDomainPageGet');
    expect(routeTs).toContain("if (op[0] === 'page')");

    const effectsTs = files.find((f) => f.path === 'lib/domain/effects.ts')!.content;
    expect(effectsTs).toContain('export function loadOverviewDataEffect');
    expect(effectsTs).toContain('export function loadKpiOnlyDataEffect');
    expect(effectsTs).toContain(
      'return Effect.all(\n    {\n      "kpis": queryDealKpisEffect(),\n      "deals": queryListDealsEffect(),\n    },\n    { concurrency: \'unbounded\' }\n  );'
    );
    expect(effectsTs).toContain(
      'return queryDealKpisEffect().pipe(Effect.map((kpis) => ({ kpis })));'
    );

    const reactTs = files.find((f) => f.path === 'lib/domain/react.ts')!.content;
    expect(reactTs).toContain(
      'export type DomainPageName = "Overview" | "KpiOnly" | "AccountDetail" | "Notes";'
    );
    expect(reactTs).toContain('export function overviewPageQueryOptions');
    expect(reactTs).toContain('export function useOverviewPageData');
    expect(reactTs).toContain('export function useAccountDetailPageData');
    expect(reactTs).toContain('export const DOMAIN_COMMAND_INVALIDATES_PAGES:');
    expect(reactTs).toContain(
      '"renameAccount": [\n    "Overview",\n    "KpiOnly",\n    "AccountDetail"\n  ]'
    );
    expect(reactTs).not.toContain('"Notes"\n  ]');
    expect(reactTs).toContain(
      'createDomainMutationHook<DomainQueryName, DomainCommandName, DomainPageName>(DOMAIN_COMMAND_INVALIDATES, DOMAIN_COMMAND_COMPUTED_DELAYS, DOMAIN_COMMAND_INVALIDATES_PAGES)'
    );

    const uiTsx = files.find((f) => f.path === 'lib/domain/ui.tsx')!.content;
    expect(uiTsx).toContain(
      "export type { DomainCommandMetaName as DomainCommandName, DomainEntityName } from './meta';"
    );

    const phase3Consumer: GeneratedFile = {
      path: 'app/phase3-page-ui.tsx',
      content: [
        "'use client';",
        "import * as Schema from 'effect/Schema';",
        "import { domainQueryKeys, useOverviewPageData, useAccountDetailPageData, useCreateDeal } from '../lib/domain/react';",
        "import type { OverviewPageData } from '../lib/domain/pages';",
        "import { AccountIdSchema } from '../lib/domain/types';",
        'import {',
        '  DomainAppProvider,',
        '  DomainCommandDialog,',
        '  DomainCommandForm,',
        '  DomainMetricCard,',
        '  type DomainCommandName,',
        '  type DomainEntityName,',
        "} from '../lib/domain/ui';",
        '',
        'const COMMAND_LIST: ReadonlyArray<string> = ["createDeal", "renameAccount"];',
        'const TYPED_CMD: DomainCommandName = "createDeal";',
        'const TYPED_ENT: DomainEntityName = "Deal";',
        '',
        'export function OverviewScreen({ initialData }: { readonly initialData?: OverviewPageData }) {',
        '  const pageQuery = useOverviewPageData(undefined, { initialData, enabled: true });',
        '  const detailQuery = useAccountDetailPageData({ accountId: Schema.decodeUnknownSync(AccountIdSchema)("acc_1") });',
        '  const createMut = useCreateDeal({ invalidatesPages: ["Overview", "KpiOnly"] });',
        '  const dynamicCmd: string = COMMAND_LIST[0] ?? "createDeal";',
        '  const pageKey = domainQueryKeys.page("Overview");',
        '  void detailQuery.data?.deals;',
        '  void createMut.mutate;',
        '  void TYPED_CMD;',
        '  void TYPED_ENT;',
        '  void pageKey;',
        '  return (',
        '    <DomainAppProvider>',
        '      <DomainMetricCard label="Won" value={pageQuery.data?.kpis[0]?.wonAmount} />',
        '      <DomainMetricCard label="Pipeline" value={125000} hint="Active open deals" />',
        '      <DomainMetricCard label="Closed" value={50} sublabel="Exact" hint="Fallback" className="mt-2" />',
        '      <DomainCommandDialog command="createDeal" />',
        '      <DomainCommandDialog command={dynamicCmd} />',
        '      {COMMAND_LIST.map((cmd) => (',
        '        <DomainCommandDialog key={cmd} command={cmd} />',
        '      ))}',
        '      <DomainCommandForm command={dynamicCmd} />',
        '    </DomainAppProvider>',
        '  );',
        '}',
      ].join('\n'),
    };

    expect(
      typecheckGeneratedTargetFiles('nextjs-page-bff-strict', [...files, phase3Consumer])
    ).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles(
        'nextjs-page-bff-preserved',
        [...files, phase3Consumer],
        {},
        true
      )
    ).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-page-bff-non-strict', [...files, phase3Consumer], {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);

    // Runtime check for handleDomainPageGet and page invalidation
    const transpileCjs = (path: string) =>
      ts.transpileModule(files.find((f) => f.path === path)!.content, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;

    const coreRuntimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/_core/runtime.ts'))(
      coreRuntimeExports,
      { exports: coreRuntimeExports },
      (id: string) => (id === 'effect' || id.startsWith('effect/') ? nodeRequire(id) : {})
    );
    const handleDomainPageGet = getSpecFn(coreRuntimeExports, 'handleDomainPageGet');
    const domainAccessErrorCtor = coreRuntimeExports.DomainAccessError;
    if (typeof domainAccessErrorCtor !== 'function') {
      throw new Error('Expected DomainAccessError constructor');
    }

    const okPage = await Promise.resolve(
      handleDomainPageGet(['page', 'Overview'], [], {
        Overview: async () => ({ kpis: [{ wonAmount: 500 }], deals: [] }),
      })
    );
    expect(okPage).toEqual({
      status: 200,
      body: { ok: true, data: { kpis: [{ wonAmount: 500 }], deals: [] } },
    });

    const missingPage = await Promise.resolve(handleDomainPageGet(['page', 'Unknown'], [], {}));
    expect(isPlainRecord(missingPage) ? missingPage.status : undefined).toBe(404);
    const badOp = await Promise.resolve(handleDomainPageGet(['other', 'Overview'], [], {}));
    expect(isPlainRecord(badOp) ? badOp.status : undefined).toBe(404);
    const unauthPage = await Promise.resolve(
      handleDomainPageGet(['page', 'Overview'], [], {
        Overview: async () => {
          throw Reflect.construct(domainAccessErrorCtor, ['Unauthorized', 'Login required']);
        },
      })
    );
    expect(isPlainRecord(unauthPage) ? unauthPage.status : undefined).toBe(401);
  });

  it('claims AuthN on Next.js (Page Guard + API Middleware + remote bridge) and TanStack (beforeLoad guard + serverFn middleware) with partial-auth default public pages and ignored AuthZ', async () => {
    const Member = Entity('Member', {
      email: Schema.NonEmptyString.pipe(primary),
      name: Schema.NonEmptyString,
    });
    const CatalogItem = Entity('CatalogItem', {
      title: Schema.NonEmptyString.pipe(primary),
      price: Schema.Number,
    });
    const appAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      providers: ['emailOtp', 'google'],
    });
    const listCatalog = Query.all({ catalog: CatalogItem }).catalog;
    const listSettings = Query.records('listSettings', {
      from: Member,
      select: (f) => [f.email, f.name],
    });
    const updateProfile = Command.custom('updateProfile', {
      target: Member,
      auth: Auth.role(appAuth, ['Admin']),
      input: Schema.Struct({ id: id(Member), name: Schema.NonEmptyString }),
      decide: () => Effect.void,
    });

    const CatalogPage = Page('Catalog', {
      route: '/',
      queries: { catalog: listCatalog },
    });
    const SettingsPage = Page('Settings', {
      route: '/settings',
      auth: Auth.required(appAuth),
      queries: { me: listSettings },
    });

    const model = Model('PartialAuthPortal', {
      entities: [Member, CatalogItem],
      auth: appAuth,
      queries: [listCatalog, listSettings],
      commands: [updateProfile],
      pages: [CatalogPage, SettingsPage],
    });
    const ir = compileDomainSync(model);
    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Member: {
          tableId: 'tblMember0000000001',
          primaryFieldId: 'fldMemEmail0000001',
          writeMode: 'open',
          fields: { email: 'fldMemEmail0000001', name: 'fldMemName00000002' },
          fieldMeta: {},
          views: {},
        },
        CatalogItem: {
          tableId: 'tblCatalog000000001',
          primaryFieldId: 'fldCatTitle0000001',
          writeMode: 'open',
          fields: { title: 'fldCatTitle0000001', price: 'fldCatPrice0000002' },
          fieldMeta: {},
          views: {},
        },
      },
      queries: { catalog: 'catalog', listSettings: 'listSettings' },
      workflows: {},
      routines: {},
    };

    const manifest = emitAuthManifest(ir, bindings);
    expect(manifest.pages.Catalog?.mode).toBe('public');
    expect(manifest.pages.Settings?.mode).toBe('required');
    expect(manifest.publicRoutes).toEqual(['/']);
    expect(manifest.protectedRoutes).toEqual(['/settings']);

    const nextFiles = generateTargetArtifacts('nextjs', ir, {
      bindings,
      includePageStubs: true,
    });
    expect(typecheckGeneratedTargetFiles('nextjs-partial-auth', nextFiles)).toEqual([]);

    const nextAuthTs = nextFiles.find((f) => f.path === 'lib/domain/auth.ts')!.content;
    expect(nextAuthTs).toContain('requireSettingsPageAuth');
    expect(nextAuthTs).not.toContain('requireCatalogPageAuth');
    expect(nextAuthTs).toContain('withDomainAuthMiddleware');
    expect(nextAuthTs).toContain('resolveDomainAuthSession');
    expect(nextAuthTs).toContain('signDomainSessionToken');
    expect(nextAuthTs).toContain('verifyDomainSessionToken');
    expect(nextAuthTs).toContain('APP_SESSION_COOKIE = "app_session"');
    expect(nextAuthTs).toContain('?from=${encodeURIComponent(returnTo)}');
    expect(nextAuthTs).toContain('options?.loginPath ?? "/login"');
    expect(nextAuthTs).toContain('isDomainPublicPath');

    const catalogStub = nextFiles.find((f) => f.path === 'app/page.tsx')!.content;
    const settingsStub = nextFiles.find((f) => f.path === 'app/settings/page.tsx')!.content;
    expect(catalogStub).toMatch(
      /^\/\/ Starter page generated by @teable\/v2-domain \(target: nextjs\)\./
    );
    expect(catalogStub).not.toContain('requireCatalogPageAuth');
    expect(catalogStub).toContain('loadCatalogData');
    expect(catalogStub).toContain('<DomainWorkspacePage page="Catalog" initialData={data} />');
    expect(settingsStub).toMatch(
      /^\/\/ Starter page generated by @teable\/v2-domain \(target: nextjs\)\./
    );
    expect(settingsStub).toContain('await requireSettingsPageAuth()');
    expect(settingsStub).toContain('loadSettingsData');
    expect(settingsStub).toContain('<DomainWorkspacePage page="Settings" initialData={data} />');

    const legacyStubFiles = generateTargetArtifacts('nextjs', ir, {
      bindings,
      includePageStubs: true,
      effectRuntime: false,
    });
    const legacyCatalogStub = legacyStubFiles.find((f) => f.path === 'app/page.tsx')!.content;
    expect(legacyCatalogStub).toContain('href="/settings"');
    expect(legacyCatalogStub).not.toContain('DomainWorkspacePage');

    const remoteBridgeTs = nextFiles.find((f) => f.path === 'lib/domain/remote-bridge.ts')!.content;
    expect(remoteBridgeTs).toContain('getSession: resolveDomainAuthSession');

    // Runtime verification: AuthN fails when null session, AuthZ role check ignored when enforceAuthz: false
    const transpileCjs = (content: string) =>
      ts.transpileModule(stripTsNoCheck(content), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;
    const runtimeExports: Record<string, unknown> = {};
    new Function(
      'exports',
      'module',
      'require',
      transpileCjs(nextFiles.find((f) => f.path === 'lib/domain/_core/runtime.ts')!.content)
    )(runtimeExports, { exports: runtimeExports }, (id: string) =>
      id === 'effect' || id.startsWith('effect/') ? nodeRequire(id) : {}
    );
    const requireDomainAccessFn = getSpecFn(runtimeExports, 'requireDomainAccess');

    await expect(
      Promise.resolve(
        requireDomainAccessFn(
          { getSession: async () => null },
          { mode: 'role', roles: ['Admin'] },
          { enforceAuthz: false }
        )
      )
    ).rejects.toThrow('Authentication required');

    // Logged in as plain Member without 'Admin' role STILL passes when enforceAuthz: false
    await expect(
      Promise.resolve(
        requireDomainAccessFn(
          { getSession: async () => ({ userId: decodeTestUserId('u1'), roles: ['Member'] }) },
          { mode: 'role', roles: ['Admin'] },
          { enforceAuthz: false }
        )
      )
    ).resolves.toEqual({ userId: 'u1', roles: ['Member'] });

    const tanFiles = generateTargetArtifacts('tanstack', ir, { includePageStubs: true });
    expect(typecheckGeneratedTargetFiles('tanstack-partial-auth', tanFiles)).toEqual([]);
    const tanAuthTs = tanFiles.find((f) => f.path === 'src/domain/auth.ts')!.content;
    expect(tanAuthTs).toContain('createDomainRouteAuthGuard');
    expect(tanAuthTs).toContain('createDomainAuthMiddleware');
    expect(tanFiles.find((f) => f.path === 'src/routes/settings.tsx')!.content).toContain(
      'beforeLoad: createDomainRouteAuthGuard("Settings")'
    );
    expect(tanFiles.find((f) => f.path === 'src/routes/index.tsx')!.content).not.toContain(
      'createDomainRouteAuthGuard'
    );
  });

  it('emits zero-dep public-routes.ts, fixes auth/remote-bridge export drift, bridges platform validate-session, and emits fallback login page', async () => {
    const Member = Entity('Member', {
      email: Schema.NonEmptyString.pipe(primary),
      name: Schema.NonEmptyString,
    });
    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const appAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      providers: ['teable', 'emailOtp', 'google', 'oidc'],
    });
    const listAccounts = Query.all({ accounts: Account }).accounts;
    const listMembers = Query.all({ members: Member }).members;

    const PublicAccountPage = Page('PublicAccount', {
      route: '/accounts/:accountId',
      params: Schema.Struct({ accountId: id(Account) }),
      queries: { accounts: listAccounts },
    });
    const HomePage = Page('Home', {
      route: '/',
      queries: { accounts: listAccounts },
    });
    const AdminPage = Page('Admin', {
      route: '/admin',
      auth: Auth.required(appAuth),
      queries: { members: listMembers },
    });

    const ir = compileDomainSync(
      Model('PlatformAuthBridge', {
        entities: [Member, Account],
        auth: appAuth,
        queries: [listAccounts, listMembers],
        pages: [HomePage, PublicAccountPage, AdminPage],
      })
    );
    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Member: {
          tableId: 'tblMember0000000001',
          primaryFieldId: 'fldMemEmail00000001',
          writeMode: 'open',
          fields: { email: 'fldMemEmail00000001', name: 'fldMemName000000002' },
          fieldMeta: {},
          views: {},
        },
        Account: {
          tableId: 'tblAccount000000001',
          primaryFieldId: 'fldAccName000000001',
          writeMode: 'open',
          fields: { name: 'fldAccName000000001' },
          fieldMeta: {},
          views: {},
        },
      },
      queries: { accounts: 'accounts', members: 'members' },
      workflows: {},
      routines: {},
    };

    const manifest = emitAuthManifest(ir, bindings);
    expect(manifest.loginConfig?.providers).toEqual([
      { type: 'teable' },
      { type: 'email-otp' },
      { type: 'google' },
      { type: 'oidc' },
    ]);

    const files = generateTargetArtifacts('nextjs', ir, {
      bindings,
      includePageStubs: true,
    });

    const consumerCheck: GeneratedFile = {
      path: 'app/auth-export-check.ts',
      content: [
        "import type { AuthGuardMeta, DomainSession } from '../lib/domain/auth';",
        'import {',
        '  DOMAIN_PROTECTED_ROUTES,',
        '  DOMAIN_PUBLIC_ROUTES,',
        '  DomainAccessError,',
        '  isDomainPublicPath,',
        '  makeAppDomainAuthLayer,',
        '  requireDomainAccess,',
        '  requirePageAuth,',
        '  resolveDomainAuthSession,',
        '  validatePlatformSessionToken,',
        "} from '../lib/domain/auth';",
        'import { decodeUserId } from "../lib/domain/runtime";',
        'import {',
        '  createRemoteTeableBridge,',
        '  listEntityRecords,',
        '  makeRemoteTeableRepositoryLayer,',
        '  remoteRepositoryLayer,',
        '  type RemoteTeableBridgeConfig,',
        "} from '../lib/domain/remote-bridge';",
        'import { isDomainPublicPath as isPublicZeroDep } from "../lib/domain/public-routes";',
        '',
        'const checkSession: DomainSession = { userId: decodeUserId("u1"), roles: [], email: "a@b.c" };',
        'const checkGuard: AuthGuardMeta = { mode: "required", roles: [] };',
        'const checkBridgeCfg: RemoteTeableBridgeConfig = { endpoint: "https://example.test", entities: {}, commands: {} };',
        'void [',
        '  DOMAIN_PROTECTED_ROUTES,',
        '  DOMAIN_PUBLIC_ROUTES,',
        '  DomainAccessError,',
        '  makeAppDomainAuthLayer,',
        '  requirePageAuth,',
        '  makeRemoteTeableRepositoryLayer,',
        '  remoteRepositoryLayer,',
        '  isDomainPublicPath,',
        '  isPublicZeroDep,',
        '  requireDomainAccess,',
        '  resolveDomainAuthSession,',
        '  validatePlatformSessionToken,',
        '  createRemoteTeableBridge,',
        '  listEntityRecords,',
        '  checkSession,',
        '  checkGuard,',
        '  checkBridgeCfg,',
        '];',
      ].join('\n'),
    };

    expect(
      typecheckGeneratedTargetFiles('nextjs-auth-bridge-strict', [...files, consumerCheck])
    ).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles(
        'nextjs-auth-bridge-preserved',
        [...files, consumerCheck],
        {},
        true
      )
    ).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-auth-bridge-non-strict', [...files, consumerCheck], {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);

    const publicRoutesTs = files.find((f) => f.path === 'lib/domain/public-routes.ts')!.content;
    expect(publicRoutesTs).not.toContain('import ');
    expect(publicRoutesTs).not.toContain('next/headers');
    expect(publicRoutesTs).not.toContain('next/navigation');
    expect(publicRoutesTs).not.toContain('./runtime');

    const loginStub = files.find((f) => f.path === 'app/login/page.tsx')!;
    expect(
      loginStub.content.startsWith(
        '// Starter page generated by @teable/v2-domain (target: nextjs).'
      )
    ).toBe(true);

    // Explicit /login page in IR suppresses duplicate fallback login stub
    const irWithLogin = compileDomainSync(
      Model('WithExplicitLogin', {
        entities: [Member, Account],
        auth: appAuth,
        queries: [listAccounts],
        pages: [HomePage, Page('Login', { route: '/login' })],
      })
    );
    const filesWithExplicitLogin = generateTargetArtifacts('nextjs', irWithLogin, {
      includePageStubs: true,
    });
    expect(filesWithExplicitLogin.filter((f) => f.path === 'app/login/page.tsx')).toHaveLength(1);
    expect(filesWithExplicitLogin.find((f) => f.path === 'app/login/page.tsx')!.content).toContain(
      'LoginPage'
    );

    // No auth -> no fallback app/login/page.tsx
    const irNoAuth = compileDomainSync(
      Model('NoAuth', {
        entities: [Account],
        queries: [listAccounts],
        pages: [HomePage],
      })
    );
    expect(
      generateTargetArtifacts('nextjs', irNoAuth, { includePageStubs: true }).some(
        (f) => f.path === 'app/login/page.tsx'
      )
    ).toBe(false);

    const transpileCjs = (content: string) =>
      ts.transpileModule(stripTsNoCheck(content), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;

    const requireEffectOr = (base: (id: string) => unknown) => (id: string) =>
      id === 'effect' || id.startsWith('effect/') ? nodeRequire(id) : base(id);

    const publicRoutesExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs(publicRoutesTs))(
      publicRoutesExports,
      { exports: publicRoutesExports },
      requireEffectOr(() => ({}))
    );
    const isPublicPath = getSpecFn(publicRoutesExports, 'isDomainPublicPath');
    expect(isPublicPath('/')).toBe(true);
    expect(isPublicPath('/accounts/acc_123')).toBe(true);
    expect(isPublicPath('/accounts/acc_123/extra')).toBe(false);
    expect(isPublicPath('/login')).toBe(true);
    expect(isPublicPath('/login/callback')).toBe(true);
    expect(isPublicPath('/login-help')).toBe(false);
    expect(isPublicPath('/auth/teable/callback')).toBe(true);
    expect(isPublicPath('/auth/oidc/callback')).toBe(true);
    expect(isPublicPath('/api/auth/login')).toBe(true);
    expect(isPublicPath('/api/beacon')).toBe(true);
    expect(isPublicPath('/api/domain/query/accounts')).toBe(true);
    expect(isPublicPath('/admin')).toBe(false);

    // Runtime verification of platform validate-session bridge in lib/domain/auth.ts
    const coreRuntimeExports: Record<string, unknown> = {};
    new Function(
      'exports',
      'module',
      'require',
      transpileCjs(files.find((f) => f.path === 'lib/domain/_core/runtime.ts')!.content)
    )(
      coreRuntimeExports,
      { exports: coreRuntimeExports },
      requireEffectOr(() => ({}))
    );
    const runtimeExports: Record<string, unknown> = {};
    new Function(
      'exports',
      'module',
      'require',
      transpileCjs(files.find((f) => f.path === 'lib/domain/runtime.ts')!.content)
    )(
      runtimeExports,
      { exports: runtimeExports },
      requireEffectOr((id) => (id === './_core/runtime' ? coreRuntimeExports : {}))
    );

    let cookieToken: string | undefined;
    const authExports: Record<string, unknown> = {};
    const authCjs = transpileCjs(files.find((f) => f.path === 'lib/domain/auth.ts')!.content);
    new Function('exports', 'module', 'require', authCjs)(
      authExports,
      { exports: authExports },
      requireEffectOr((id) => {
        if (id === 'next/headers') {
          return {
            cookies: async () => ({
              get: (name: string) =>
                name === 'app_session' && cookieToken ? { name, value: cookieToken } : undefined,
            }),
          };
        }
        if (id === 'next/navigation') return { redirect: () => {} };
        if (id === 'next/server')
          return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
        if (id === './runtime') return runtimeExports;
        if (id === './public-routes') return publicRoutesExports;
        return {};
      })
    );

    const signToken = (
      s: { userId: string; roles: string[]; email?: string; exp?: number },
      secret?: string
    ): Promise<string> =>
      Promise.resolve(getSpecFn(authExports, 'signDomainSessionToken')(s, secret)).then((tok) => {
        if (typeof tok !== 'string') throw new Error('Expected token string');
        return tok;
      });
    const resolveSession = (): Promise<unknown> =>
      Promise.resolve(getSpecFn(authExports, 'resolveDomainAuthSession')());

    const prevEnv = { ...process.env };
    const prevFetch = globalThis.fetch;
    try {
      process.env.TEABLE_API_URL = 'https://platform.example.test/api/';
      process.env.TEABLE_BASE_ID = 'bseTest01';
      process.env.TEABLE_APP_ID = 'appTest01';
      process.env.TEABLE_APP_TOKEN = 'secret-app-token';
      delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;
      process.env.NODE_ENV = 'production';

      const fetchCalls: Array<{ url: string; auth?: string; body?: string }> = [];
      let mockValidateResponse: () => Promise<Response> = async () =>
        new Response(JSON.stringify({ user: { id: 'recUser01', email: 'alice@example.com' } }), {
          status: 200,
        });
      const mockFetchFn: typeof fetch = async (input, init) => {
        const hdrs = isPlainRecord(init?.headers) ? init.headers : undefined;
        const authVal =
          hdrs && typeof hdrs.Authorization === 'string'
            ? hdrs.Authorization
            : init?.headers instanceof Headers
              ? (init.headers.get('Authorization') ?? undefined)
              : undefined;
        fetchCalls.push({
          url: String(input),
          auth: authVal,
          body: init?.body ? String(init.body) : undefined,
        });
        return mockValidateResponse();
      };
      globalThis.fetch = mockFetchFn;

      // 1. Missing cookie -> null (0 fetch)
      cookieToken = undefined;
      expect(await resolveSession()).toBeNull();
      expect(fetchCalls).toHaveLength(0);

      // 2. Forged token -> rejected locally (0 fetch)
      cookieToken = await signToken(
        { userId: 'recUser01', roles: [], email: 'alice@example.com' },
        'wrong-secret'
      );
      expect(await resolveSession()).toBeNull();
      expect(fetchCalls).toHaveLength(0);

      // 3. Valid platform-signed token -> validated live via /auth/validate-session
      cookieToken = await signToken({
        userId: 'recUser01',
        roles: ['Lead'],
        email: 'alice@example.com',
      });
      expect(await resolveSession()).toEqual({
        userId: 'recUser01',
        email: 'alice@example.com',
        roles: ['Lead'],
      });
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]).toEqual({
        url: 'https://platform.example.test/api/base/bseTest01/app/appTest01/auth/validate-session',
        auth: 'Bearer secret-app-token',
        body: JSON.stringify({ token: cookieToken, environment: 'production' }),
      });

      // 4. Platform rejects revoked/removed user ({ user: null }) -> null
      mockValidateResponse = async () =>
        new Response(JSON.stringify({ user: null }), { status: 200 });
      expect(await resolveSession()).toBeNull();

      // 5. Platform HTTP 500 -> null
      mockValidateResponse = async () => new Response('error', { status: 500 });
      expect(await resolveSession()).toBeNull();

      // 6. Offline verify mode skips platform HTTP and returns local session
      process.env.DOMAIN_AUTH_OFFLINE_VERIFY = '1';
      const beforeOfflineCalls = fetchCalls.length;
      expect(await resolveSession()).toEqual({
        userId: 'recUser01',
        email: 'alice@example.com',
        roles: ['Lead'],
      });
      expect(fetchCalls).toHaveLength(beforeOfflineCalls);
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

  it('emitAutomationPlan compiles Effect workflows into valid ResolvableNode AST, ConditionLogic, loopKey, User refs, and substitutes placeholders', () => {
    const DealId = Schema.String.pipe(Schema.brand('DealId'));
    const Account = Entity(
      'Account',
      {
        name: Schema.NonEmptyString.pipe(primary),
        owner: Schema.String.pipe(user()),
        notes: Schema.optional(Schema.String),
      },
      { views: { Active: view.grid() } }
    );
    const Deal = Entity('Deal', {
      id: DealId,
      title: Schema.NonEmptyString.pipe(primary),
      owner: Schema.String.pipe(user()),
      amount: Schema.Number,
      stage: Schema.Literals(['Open', 'Won', 'Lost']),
      closedAt: Schema.DateFromString,
    });

    const ev = Event.recordUpdated('DealWon', Deal, {
      watch: (f) => [f.stage],
      filter: (f) => [f.stage.eq('Won')],
    });
    const schedEv = Event.scheduled('DailyCheck', {
      cron: '30 8 * * 1-5',
      timezone: 'Asia/Shanghai',
    });

    const wf = Workflow.define('NotifyAndSync', {
      on: ev,
      run: (ctx) =>
        Effect.gen(function* () {
          const accounts = yield* ctx.getRecords('MatchedAccounts', Account, {
            view: 'Active',
            where: (f) => f.owner.eq(ctx.trigger.owner),
            take: 3,
          });
          yield* ctx.when(ctx.trigger.amount.gte(10000), {
            then: Effect.gen(function* () {
              yield* ctx.sendEmail({
                to: ctx.trigger.owner,
                sender: ctx.trigger.owner,
                subject: ctx.tpl`Won ${ctx.trigger.title} on ${ctx.trigger.closedAt.pipe('formatDate')}`,
              });
            }),
            else: Effect.gen(function* () {
              yield* ctx.httpRequest({
                url: ctx.tpl`https://hooks.example.test/deal/${ctx.trigger.id}`,
                method: 'POST',
              });
            }),
          });
          yield* ctx.forEach(accounts, (acct) =>
            Effect.gen(function* () {
              yield* ctx.updateRecord(Account, acct.id, {
                notes: ctx.tpl`Synced from ${ctx.trigger.id}`,
              });
            })
          );
        }),
    });

    const draftSchedWf = Workflow.define('ScheduledReport', {
      on: schedEv,
      active: false,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.script(`console.log(${JSON.stringify('tick')})`);
          void ctx;
        }),
    });

    const ir = compileDomainSync(
      Model('AutomationAstTest', {
        entities: [Account, Deal],
        events: [ev, schedEv],
        workflows: [wf, draftSchedWf],
      })
    );

    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Account: {
          tableId: 'tblAcct001',
          primaryFieldId: 'fldAcctName',
          writeMode: 'open',
          fields: {
            name: 'fldAcctName',
            owner: 'fldAcctOwner',
            notes: 'fldAcctNotes',
          },
          fieldMeta: {
            name: { type: 'singleLineText' },
            owner: { type: 'user' },
            notes: { type: 'singleLineText' },
          },
          views: { Active: 'viwAcctActive' },
        },
        Deal: {
          tableId: 'tblDeal001',
          primaryFieldId: 'fldDealTitle',
          writeMode: 'open',
          fields: {
            title: 'fldDealTitle',
            owner: 'fldDealOwner',
            amount: 'fldDealAmount',
            stage: 'fldDealStage',
            closedAt: 'fldDealClosedAt',
          },
          fieldMeta: {
            title: { type: 'singleLineText' },
            owner: { type: 'user' },
            amount: { type: 'number' },
            stage: { type: 'singleSelect', choices: ['Open', 'Won', 'Lost'] },
            closedAt: { type: 'date' },
          },
          views: { Grid: 'viwDealGrid' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const plan = emitAutomationPlan(ir, bindings);
    expect(plan.workflows).toHaveLength(2);

    const wfSpec = plan.workflows.find((w) => w.name === 'NotifyAndSync')!;
    expect(wfSpec.active).toBe(true);
    expect(wfSpec.trigger).toEqual({
      type: 'recordUpdated',
      config: {
        tableId: 'tblDeal001',
        watchFieldIds: ['fldDealStage'],
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldDealStage', operator: 'is', value: 'Won' }],
        },
      },
    });

    const getNode = wfSpec.nodes[0]!;
    expect(getNode.kind).toBe('action');
    if (getNode.kind === 'action') {
      expect(getNode.config).toEqual({
        tableId: 'tblAcct001',
        viewId: 'viwAcctActive',
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: 'fldAcctOwner',
              operator: 'is',
              value: {
                resolvable: true,
                type: 'fact',
                fact: '__teable_fact__:trigger',
                path: '$.record.fields.fldDealOwner.id',
              },
            },
          ],
        },
        take: { resolvable: true, type: 'literal', value: 3 },
      });
    }

    const condNode = wfSpec.nodes[1]!;
    expect(condNode.kind).toBe('condition');
    if (condNode.kind === 'condition') {
      const allClausesRaw = isPlainRecord(condNode.config.conditions)
        ? condNode.config.conditions.all
        : undefined;
      const clauses = Array.isArray(allClausesRaw) ? allClausesRaw : [];
      // Condition left operand omits resolvable/type per conditionPropertiesSchema
      expect(clauses[0]).toEqual({
        fact: '__teable_fact__:trigger',
        path: '$.record.fields.fldDealAmount',
        operator: 'isGreaterEqual',
        value: 10000,
      });
      expect(isPlainRecord(clauses[0]) && 'resolvable' in clauses[0]).toBe(false);
      expect(isPlainRecord(clauses[0]) && 'type' in clauses[0]).toBe(false);

      const thenEmail = condNode.thenNodes[0]!;
      expect(thenEmail.kind).toBe('action');
      if (thenEmail.kind === 'action') {
        expect(thenEmail.type).toBe('sendEmail');
        expect(thenEmail.config.to).toEqual({
          resolvable: true,
          type: 'fact',
          fact: '__teable_fact__:trigger',
          path: '$.record.fields.fldDealOwner.email',
        });
        expect(thenEmail.config.senderName).toEqual({
          resolvable: true,
          type: 'fact',
          fact: '__teable_fact__:trigger',
          path: '$.record.fields.fldDealOwner.title',
        });
        expect(thenEmail.config.replyTo).toEqual({
          resolvable: true,
          type: 'fact',
          fact: '__teable_fact__:trigger',
          path: '$.record.fields.fldDealOwner.email',
        });
        // Body omitted in DSL falls back to subject; formatDate gets default pipeOptions
        expect(thenEmail.config.body).toEqual(thenEmail.config.subject);
        const subjNodesRaw = isPlainRecord(thenEmail.config.subject)
          ? thenEmail.config.subject.nodes
          : undefined;
        const subjNodes = Array.isArray(subjNodesRaw) ? subjNodesRaw : [];
        expect(
          subjNodes.some(
            (n) => isPlainRecord(n) && isPlainRecord(n.params) && n.params.pipeOptions !== undefined
          )
        ).toBe(true);
      }

      const elseHttp = condNode.elseNodes[0]!;
      expect(elseHttp.kind).toBe('action');
      if (elseHttp.kind === 'action') {
        expect(elseHttp.config.method).toBe('post');
        const urlNodesRaw = isPlainRecord(elseHttp.config.url)
          ? elseHttp.config.url.nodes
          : undefined;
        const urlNodes = Array.isArray(urlNodesRaw) ? urlNodesRaw : [];
        // Branded EntityId resolves to record id metadata, not fields.id
        expect(urlNodes[1]).toEqual({
          resolvable: true,
          type: 'fact',
          fact: '__teable_fact__:trigger',
          path: '$.record.id',
        });
      }
    }

    const updateLoopNode = wfSpec.nodes[2]!;
    expect(updateLoopNode.kind).toBe('action');
    if (updateLoopNode.kind === 'action') {
      expect(updateLoopNode.config.loopKey).toEqual({
        resolvable: true,
        type: 'fact',
        fact: '__teable_fact__:MatchedAccounts',
        path: '$.records',
      });
      expect(updateLoopNode.config.recordId).toEqual({
        resolvable: true,
        type: 'fact',
        fact: '__teable_fact__:MatchedAccounts',
        path: '$.records.*.id',
      });
      const resolved = substituteWorkflowFactPlaceholders(updateLoopNode.config, {
        trigger: 'wtrReal001',
        MatchedAccounts: 'wacGet001',
      });
      expect(resolved.loopKey).toEqual({
        resolvable: true,
        type: 'fact',
        fact: 'wacGet001',
        path: '$.records',
      });
      expect(() =>
        substituteWorkflowFactPlaceholders(updateLoopNode.config, { trigger: 'wtrReal001' })
      ).toThrow(/MatchedAccounts/);
    }

    const schedSpec = plan.workflows.find((w) => w.name === 'ScheduledReport')!;
    expect(schedSpec.active).toBe(false);
    expect(schedSpec.trigger).toEqual({
      type: 'scheduledTime',
      config: {
        tz: 'Asia/Shanghai',
        timing: {
          type: 'weeks',
          interval: 1,
          weekdays: ['MO', 'TU', 'WE', 'TH', 'FR'],
          triggerTime: { hour: 8, minute: 30 },
        },
      },
    });
  });

  it('emitAutomationPlan compiles Routine.schedule prompt references and deterministic hashInput', () => {
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        stage: Schema.Literals(['Open', 'Won', 'Lost']),
      },
      { views: { Pipeline: view.kanban('stage') } }
    );
    const openDeals = Query.records('openDeals', { from: Deal });
    const routine = Routine.schedule('MorningSweep', {
      cron: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      reads: [openDeals],
      goal: (ctx) =>
        ctx.prompt`Review ${ctx.table(Deal)} field ${ctx.field(Deal, 'stage')} in ${ctx.view(Deal, 'Pipeline')} matching ${ctx.filter(Deal, (f) => f.stage.eq('Open'))}.`,
    });
    const draftRoutine = Routine.schedule('PausedSweep', {
      rrules: ['FREQ=WEEKLY;BYDAY=FR;BYHOUR=17;BYMINUTE=0'],
      active: false,
      reads: [openDeals],
      goal: 'Weekly paused check',
    });

    const ir = compileDomainSync(
      Model('RoutineAstTest', {
        entities: [Deal],
        queries: [openDeals],
        routines: [routine, draftRoutine],
      })
    );
    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Deal: {
          tableId: 'tblDeal001',
          primaryFieldId: 'fldTitle01',
          writeMode: 'open',
          fields: { title: 'fldTitle01', stage: 'fldStage01' },
          fieldMeta: {
            title: { type: 'singleLineText' },
            stage: { type: 'singleSelect', choices: ['Open', 'Won', 'Lost'] },
          },
          views: { Pipeline: 'viwPipe01' },
        },
      },
      queries: { openDeals: 'openDeals' },
      workflows: {},
      routines: {},
    };

    const plan1 = emitAutomationPlan(ir, bindings);
    const plan2 = emitAutomationPlan(ir, bindings);
    expect(plan1.routines).toHaveLength(2);
    const morning = plan1.routines.find((r) => r.name === 'MorningSweep')!;
    expect(morning.active).toBe(true);
    expect(morning.config.trigger).toEqual({
      type: 'schedule',
      rrules: ['FREQ=DAILY;BYHOUR=9;BYMINUTE=0'],
      timezone: 'Asia/Shanghai',
    });
    expect(morning.config.prompt).toContain('tblDeal001');
    expect(morning.config.prompt).toContain('fldStage01');
    expect(morning.config.prompt).toContain('viwPipe01');
    expect(JSON.stringify(morning.hashInput)).toBe(
      JSON.stringify(plan2.routines.find((r) => r.name === 'MorningSweep')!.hashInput)
    );

    const paused = plan1.routines.find((r) => r.name === 'PausedSweep')!;
    expect(paused.active).toBe(false);
  });

  it('emitAuthorityPlan compiles Me row filters, field modes, views, nodes, and runtime AuthZ enforces row filters & field hiding', async () => {
    const Member = Entity('Member', {
      email: Schema.NonEmptyString.pipe(primary),
      department: Schema.String,
      role: select(['Admin', 'SalesRep']),
      active: Schema.Boolean,
    });
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        owner: Schema.String.pipe(user()),
        watchers: Schema.optional(Schema.Array(Schema.String).pipe(user(true))),
        ownerEmail: Schema.String,
        department: Schema.String,
        margin: Schema.Number,
        stage: select(['Open', 'Won']),
      },
      { views: { Board: view.kanban('stage') } }
    );
    const onDeal = Event.recordCreated('DealCreated', Deal);
    const notifyWf = Workflow.define('NotifyDeal', {
      on: onDeal,
      run: () => Effect.void,
    });
    const sweepRt = Routine.schedule('SweepDeals', {
      cron: '0 9 * * *',
      goal: 'Sweep deals',
    });

    const appAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      roleField: 'role',
      providers: ['teable', 'emailOtp'],
    });

    const repRole = Authority.role('SalesRep', {
      description: 'Rep access',
      users: ['usrRep01'],
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'editor',
            deny: ['table|export', 'record|delete'],
            views: ['Grid', 'Board'],
            where: (f) => [f.owner.eq(ctx.me), f.watchers.eq(ctx.me)],
            fields: { margin: 'hidden', title: 'read-only' },
          });
          yield* ctx.allowNode(notifyWf);
          yield* ctx.allowNode(sweepRt);
          yield* ctx.allowNode('app');
        }),
    });

    const DealPolicy = Auth.authorize('DealPolicy', {
      identity: appAuth,
      target: Deal,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.forbidIf(ctx.actor.profile.active.eq(false), 'Suspended');
          yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
          yield* ctx.requireRole([repRole]);
          yield* ctx.requireRecord(
            (f) => [
              f.ownerEmail.eq(ctx.actor.email),
              f.department.eq(ctx.actor.profile.department),
            ],
            { message: 'Own department deal required' }
          );
          yield* ctx.hideFields(['margin']);
        }),
    });

    const listDeals = Query.records('listDeals', { from: Deal, auth: DealPolicy });
    const updateDeal = Command.update('updateDeal', { target: Deal, auth: DealPolicy });
    const createDeal = Command.create('createDeal', {
      target: Deal,
      middleware: [
        Middleware.authorize('CreatorDeptCheck', {
          identity: appAuth,
          target: Deal,
          run: (ctx) =>
            Effect.gen(function* () {
              yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
              yield* ctx.requireRecord((f) => f.ownerEmail.eq(ctx.actor.email));
            }),
        }),
      ],
    });
    const DealsPage = Page('Deals', {
      route: '/deals',
      auth: DealPolicy,
      queries: { deals: listDeals },
      actions: { updateDeal, createDeal },
    });

    const model = Model('AuthorityRuntimeApp', {
      entities: [Member, Deal],
      events: [onDeal],
      workflows: [notifyWf],
      routines: [sweepRt],
      auth: appAuth,
      authority: Authority.matrix({
        enabled: true,
        defaultRole: repRole,
        admins: ['usrAdmin01'],
        roles: [repRole],
      }),
      queries: [listDeals],
      commands: [updateDeal, createDeal],
      pages: [DealsPage],
    });
    const ir = compileDomainSync(model);
    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Member: {
          tableId: 'tblMem0000000000001',
          primaryFieldId: 'fldMemEmail00000001',
          writeMode: 'open',
          fields: {
            email: 'fldMemEmail00000001',
            department: 'fldMemDept000000002',
            role: 'fldMemRole000000003',
            active: 'fldMemActive0000004',
          },
          fieldMeta: {},
          views: { Grid: 'viwMemGrid000000001' },
        },
        Deal: {
          tableId: 'tblDeal000000000001',
          primaryFieldId: 'fldDealTitle0000001',
          writeMode: 'open',
          fields: {
            title: 'fldDealTitle0000001',
            owner: 'fldDealOwner0000002',
            watchers: 'fldDealWatchers0003',
            ownerEmail: 'fldDealOwnerEmail04',
            department: 'fldDealDept00000005',
            margin: 'fldDealMargin000006',
            stage: 'fldDealStage0000007',
          },
          fieldMeta: {},
          views: { Grid: 'viwDealGrid00000001', Board: 'viwDealBoard0000002' },
        },
      },
      queries: { listDeals: 'listDeals' },
      workflows: { NotifyDeal: 'wflNotify0000000001' },
      routines: { SweepDeals: 'rouSweep00000000001' },
    };

    const plan = emitAuthorityPlan(ir, bindings, { appId: 'appPortal0000000001' })!;
    expect(plan.enabled).toBe(true);
    expect(plan.warnings).toEqual([]);
    expect(plan.config.defaultRole).toBe('SalesRep');
    expect(plan.config.admins).toEqual(['usrAdmin01']);
    expect(plan.config.roles[0]?.permissions[0]).toEqual({
      tableId: 'tblDeal000000000001',
      access: 'editor',
      deny: ['table|export', 'record|delete'],
      views: ['viwDealGrid00000001', 'viwDealBoard0000002'],
      fields: { fldDealMargin000006: 'hidden', fldDealTitle0000001: 'read-only' },
      rowFilter: {
        conjunction: 'and',
        filterSet: [
          { fieldId: 'fldDealOwner0000002', operator: 'is', value: 'Me' },
          { fieldId: 'fldDealWatchers0003', operator: 'is', value: ['Me'] },
        ],
      },
    });
    expect(plan.config.roles[0]?.nodes).toEqual([
      { nodeType: 'workflow', nodeId: 'wflNotify0000000001' },
      { nodeType: 'routine', nodeId: 'rouSweep00000000001' },
      { nodeType: 'app', nodeId: 'appPortal0000000001' },
    ]);

    const nextFiles = generateTargetArtifacts('nextjs', ir, { bindings, includePageStubs: true });
    expect(typecheckGeneratedTargetFiles('nextjs-authz-strict', nextFiles)).toEqual([]);
    const tanFiles = generateTargetArtifacts('tanstack', ir, { bindings, includePageStubs: true });
    expect(typecheckGeneratedTargetFiles('tanstack-authz-strict', tanFiles)).toEqual([]);

    // Runtime verification of AuthZ enforcement, row filter pushdown, field hiding, command record guard & profile hydration
    const transpileCjs = (path: string) => {
      const file = nextFiles.find((f) => f.path === path)!;
      return ts.transpileModule(stripTsNoCheck(file.content), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;
    };
    const loadModule = (path: string, mocks: Record<string, unknown>) => {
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

    const runtimeMod = loadModule('lib/domain/_core/runtime.ts', {});
    const coreBridgeMod = loadModule('lib/domain/_core/remote-bridge.ts', {
      './runtime': runtimeMod,
    });
    const publicRoutesMod = loadModule('lib/domain/public-routes.ts', {});
    const domainRuntimeMod = loadModule('lib/domain/runtime.ts', {
      './_core/runtime': runtimeMod,
    });

    let cookieToken: string | undefined;
    const redirects: string[] = [];
    let authModRef: Record<string, unknown> = {};
    let overrideAuthSession: (() => Promise<unknown>) | undefined;
    const authMod = loadModule('lib/domain/auth.ts', {
      'next/headers': {
        cookies: async () => ({
          get: (n: string) =>
            n === 'app_session' && cookieToken ? { name: n, value: cookieToken } : undefined,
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
        NextResponse: {
          json: (b: unknown, init?: { status?: number }) => ({
            body: b,
            status: init?.status ?? 200,
          }),
        },
      },
      './runtime': domainRuntimeMod,
      './public-routes': publicRoutesMod,
      './runtime-live': {
        get domainRuntime() {
          const authLayer = overrideAuthSession
            ? getSpecFn(
                authModRef,
                'makeAppDomainAuthLayer'
              )({
                getSession: overrideAuthSession,
                isCustomResolver: true,
              })
            : authModRef.domainAuthLayer;
          return makeTestAppRuntime(domainRuntimeMod, { authLayer });
        },
      },
    });
    authModRef = authMod;

    const rbMod = loadModule('lib/domain/remote-bridge.ts', {
      './runtime': domainRuntimeMod,
      './auth': authMod,
      './_core/remote-bridge': coreBridgeMod,
    });

    const currentActor: Record<string, unknown> = {
      userId: decodeTestUserId('recM1'),
      email: 'alice@ext.com',
      roles: ['SalesRep'],
      profile: { active: true, department: 'West' },
    };
    const capturedQueryBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/api/v2/queries/execute')) {
        const parsed: unknown = JSON.parse(String(init?.body));
        if (isPlainRecord(parsed)) capturedQueryBodies.push(parsed);
        return new Response(
          JSON.stringify({
            ok: true,
            data: { rows: [{ id: 'recD1', title: 'Deal 1', margin: 42, department: 'West' }] },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/record/recOther')) {
        return new Response(
          JSON.stringify({
            id: 'recOther',
            fields: {
              fldDealTitle0000001: 'Bob Deal',
              fldDealOwnerEmail04: 'bob@ext.com',
              fldDealDept00000005: 'East',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/record/recMine')) {
        return new Response(
          JSON.stringify({
            id: 'recMine',
            fields: {
              fldDealTitle0000001: 'Alice Deal',
              fldDealOwnerEmail04: 'alice@ext.com',
              fldDealDept00000005: 'West',
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ id: 'recMine', fields: { fldDealTitle0000001: 'Updated' } }),
        {
          status: 200,
        }
      );
    };

    const bridgeRaw = getSpecFn(
      rbMod,
      'createRemoteTeableBridge'
    )({
      endpoint: 'https://teable.test',
      token: 'tok_test',
      fetch: mockFetch,
      getSession: async () => currentActor,
    });
    if (!isPlainRecord(bridgeRaw)) throw new Error('Expected bridge object');
    const executeQuery = getSpecFn(bridgeRaw, 'executeQuery');
    const executeCommand = getSpecFn(bridgeRaw, 'executeCommand');

    // 1. Rep query pushes down ownerEmail + department filter and hides margin
    const repRows = await Promise.resolve(executeQuery('listDeals', {}, currentActor));
    expect(repRows).toEqual([{ id: 'recD1', title: 'Deal 1', department: 'West' }]);
    expect(capturedQueryBodies[0]?.definition).toMatchObject({
      filter: {
        conjunction: 'and',
        items: [
          { fieldId: 'fldDealOwnerEmail04', operator: 'is', value: 'alice@ext.com' },
          { fieldId: 'fldDealDept00000005', operator: 'is', value: 'West' },
        ],
      },
    });

    // 2. Fail-closed when profile attribute needed for requireRecord is missing
    const incompleteRep = {
      userId: decodeTestUserId('recM2'),
      email: 'bob@ext.com',
      roles: ['SalesRep'],
      profile: { active: true },
    };
    const failClosedRows = await Promise.resolve(executeQuery('listDeals', {}, incompleteRep));
    expect(failClosedRows).toEqual([]);
    expect(capturedQueryBodies).toHaveLength(1);

    // 3. Admin bypasses record filter and keeps margin visible
    const adminActor = {
      userId: decodeTestUserId('usrAdm'),
      email: 'admin@ext.com',
      roles: ['Admin'],
      profile: { active: true },
    };
    const adminRowsRaw = await Promise.resolve(executeQuery('listDeals', {}, adminActor));
    const adminRows = Array.isArray(adminRowsRaw) ? adminRowsRaw : [];
    expect(isPlainRecord(adminRows[0]) ? adminRows[0].margin : undefined).toBe(42);
    const secondDef = isPlainRecord(capturedQueryBodies[1]?.definition)
      ? capturedQueryBodies[1]?.definition
      : undefined;
    expect(secondDef?.filter).toBeUndefined();

    // 4. Command enforces record ownership (403 Forbidden on recOther, passes on recMine)
    await expect(
      Promise.resolve(executeCommand('updateDeal', { id: 'recOther', title: 'Hack' }, currentActor))
    ).rejects.toMatchObject({
      _tag: 'Forbidden',
    });
    await expect(
      Promise.resolve(executeCommand('updateDeal', { id: 'recMine', title: 'Valid' }, currentActor))
    ).resolves.toBeTruthy();
    await expect(
      Promise.resolve(
        executeCommand('createDeal', { title: 'Spoof', ownerEmail: 'other@ext.com' }, currentActor)
      )
    ).rejects.toMatchObject({
      _tag: 'Forbidden',
    });

    // 5. resolveDomainAuthSession hydrates profile & roleField automatically
    const requireDealsPageAuth = getSpecFn(authMod, 'requireDealsPageAuth');
    overrideAuthSession = async () => ({
      userId: decodeTestUserId('recM9'),
      email: 'guest@ext.com',
      roles: [],
    });
    await expect(
      Promise.resolve(requireDealsPageAuth({ forbiddenPath: '/forbidden' }))
    ).rejects.toThrow('NEXT_REDIRECT:/forbidden');
    expect(redirects).toEqual(['/forbidden']);
    overrideAuthSession = undefined;

    const prevEnv = { ...process.env };
    const prevFetch = globalThis.fetch;
    try {
      process.env.TEABLE_API_URL = 'https://platform.example.test';
      process.env.TEABLE_BASE_ID = 'bseTest01';
      process.env.TEABLE_APP_ID = 'appPortal01';
      process.env.TEABLE_APP_TOKEN = 'secret-app-token';
      delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;

      const signToken = getSpecFn(authMod, 'signDomainSessionToken');
      const resolveSession = getSpecFn(authMod, 'resolveDomainAuthSession');
      const signed = await Promise.resolve(
        signToken({ userId: 'recM1', email: 'alice@ext.com', roles: [] })
      );
      if (typeof signed !== 'string') throw new Error('Expected signed token string');
      cookieToken = signed;
      const authFetchMock: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/auth/validate-session')) {
          return new Response(JSON.stringify({ user: { id: 'recM1', email: 'alice@ext.com' } }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            id: 'recM1',
            fields: {
              fldMemEmail00000001: 'alice@ext.com',
              fldMemDept000000002: 'West',
              fldMemRole000000003: 'SalesRep',
              fldMemActive0000004: true,
            },
          }),
          { status: 200 }
        );
      };
      globalThis.fetch = authFetchMock;

      const hydrated = await Promise.resolve(resolveSession());
      expect(hydrated).toEqual({
        userId: 'recM1',
        email: 'alice@ext.com',
        roles: ['SalesRep'],
        profile: { email: 'alice@ext.com', department: 'West', role: 'SalesRep', active: true },
      });
    } finally {
      globalThis.fetch = prevFetch;
      for (const k of [
        'TEABLE_API_URL',
        'TEABLE_BASE_ID',
        'TEABLE_APP_ID',
        'TEABLE_APP_TOKEN',
        'DOMAIN_AUTH_OFFLINE_VERIFY',
      ]) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  });

  it('emits DOMAIN_PAGE_META, typechecks <DomainWorkspacePage>, and executes full workspace UI contracts without root provider', async () => {
    const Account = Entity(
      'Account',
      {
        name: Schema.NonEmptyString.pipe(primary, label('Account Name')),
        tier: select(['SMB', 'Enterprise']).pipe(label('Tier')),
      },
      { displayName: 'Accounts' }
    );
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary, label('Deal Title')),
        account: ref(Account).pipe(label('Account')),
        stage: select(['Open', 'Won', 'Lost']).pipe(label('Stage')),
        amount: Schema.Number.pipe(label('Amount')),
        notes: Schema.optional(Schema.String.pipe(label('Notes'))),
        owner: Schema.optional(Schema.String.pipe(label('Owner'))),
        source: Schema.optional(Schema.String.pipe(label('Source'))),
        region: Schema.optional(Schema.String.pipe(label('Region'))),
        closeDate: Schema.optional(Schema.DateFromString.pipe(label('Close Date'))),
      },
      {
        displayName: 'Deals',
        views: { Board: view.kanban('stage') },
      }
    );
    const listAccounts = Query.records('listAccounts', { from: Account });
    const listDeals = Query.records('listDeals', { from: Deal });
    const dealSummary = Query.aggregate('dealSummary', {
      from: Deal,
      metrics: (f) => ({
        totalDeals: count(),
        pipelineAmount: f.amount.sum(),
      }),
    });
    const dealsByStage = Query.aggregate('dealsByStage', {
      from: Deal,
      groupBy: (f) => [f.stage],
      metrics: (f) => ({ totalAmount: f.amount.sum(), dealCount: count() }),
    });
    const dealCrud = Command.crud(Deal);
    const Member = Entity('Member', { email: Schema.NonEmptyString.pipe(primary) });
    const AppAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      providers: ['teable'],
    });

    const WorkspacePage = Page('DealsWorkspace', {
      route: '/deals',
      title: 'Revenue Pipeline',
      subtitle: 'Track deals and accounts',
      defaultView: 'auto',
      primaryEntity: Deal,
      queries: {
        summary: dealSummary,
        byStage: dealsByStage,
        deals: listDeals,
        accounts: listAccounts,
      },
      actions: {
        createDeal: dealCrud.create,
        updateDeal: dealCrud.update,
        deleteDeal: dealCrud.delete,
      },
    });
    const AccountDetailPage = Page('AccountDetail', {
      route: '/accounts/:accountId',
      params: Schema.Struct({ accountId: id(Account) }),
      queries: { accounts: listAccounts },
    });
    const AdminPage = Page('Admin', {
      route: '/admin',
      title: 'Admin Console',
      auth: Auth.required(AppAuth),
      queries: { accounts: listAccounts },
    });

    const ir = compileDomainSync(
      Model('WorkspacePageCheck', {
        entities: [Member, Account, Deal],
        auth: AppAuth,
        queries: [listAccounts, listDeals, dealSummary, dealsByStage],
        commands: [dealCrud.create, dealCrud.update, dealCrud.delete],
        pages: [WorkspacePage, AccountDetailPage, AdminPage],
      })
    );

    const files = generateTargetArtifacts('nextjs', ir, { includePageStubs: true });
    const metaTs = files.find((f) => f.path === 'lib/domain/meta.ts')!.content;
    expect(metaTs).toContain('export const DOMAIN_PAGE_META =');
    expect(metaTs).toContain('export type DomainPageMeta = typeof DOMAIN_PAGE_META;');
    expect(metaTs).toContain(
      'export type DomainPageMetaName = keyof DomainPageMeta extends never ? string : keyof DomainPageMeta;'
    );
    expect(metaTs).toContain('"title": "Revenue Pipeline"');
    expect(metaTs).toContain('"subtitle": "Track deals and accounts"');
    expect(metaTs).toContain('"defaultView": "auto"');
    expect(metaTs).toContain('"primaryEntity": "Deal"');

    const uiTsx = files.find((f) => f.path === 'lib/domain/ui.tsx')!.content;
    expect(uiTsx).toContain('pageMeta: DOMAIN_PAGE_META');
    expect(uiTsx).toContain('DomainWorkspacePage');
    expect(uiTsx).toContain('DomainWorkspacePageProps');
    expect(uiTsx).toContain('type DomainPageMetaLike');

    const { emitDomainContractSummary } = await import('./adapters/nextjs');
    const summary = emitDomainContractSummary(ir);
    expect(summary).toContain('<DomainWorkspacePage>');

    const detailStub = files.find((f) => f.path === 'app/accounts/[accountId]/page.tsx')!.content;
    expect(detailStub).toContain('<DomainWorkspacePage page="AccountDetail" initialData={data} />');

    const consumerFile: GeneratedFile = {
      path: 'app/workspace-consumer.tsx',
      content: [
        "'use client';",
        "import type { DealsWorkspacePageData } from '../lib/domain/pages';",
        "import { DOMAIN_PAGE_META, type DomainPageMetaName } from '../lib/domain/meta';",
        'import {',
        '  DomainWorkspacePage,',
        '  type DomainPageMetaLike,',
        '  type DomainWorkspacePageProps,',
        "} from '../lib/domain/ui';",
        '',
        'const PAGE_META_CHECK: Readonly<Record<DomainPageMetaName, DomainPageMetaLike>> = DOMAIN_PAGE_META;',
        'void PAGE_META_CHECK;',
        '',
        'export function WorkspaceScreen({ initialData }: { readonly initialData: DealsWorkspacePageData }) {',
        '  const props: DomainWorkspacePageProps = {',
        '    page: "DealsWorkspace",',
        '    initialData,',
        '    defaultView: "table",',
        '    headerActions: <button type="button">Export</button>,',
        '  };',
        '  return (',
        '    <DomainWorkspacePage {...props}>',
        '      <p>Custom banner</p>',
        '    </DomainWorkspacePage>',
        '  );',
        '}',
      ].join('\n'),
    };

    expect(
      typecheckGeneratedTargetFiles('nextjs-workspace-strict', [...files, consumerFile])
    ).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-workspace-non-strict', [...files, consumerFile], {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);

    // Runtime rendering contract check (without root <DomainAppProvider>)
    const transpileCjs = (path: string) =>
      ts.transpileModule(stripTsNoCheck(files.find((f) => f.path === path)!.content), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;

    const stateStore = new Map<string, unknown>();
    const refStore = new Map<string, { current: unknown }>();
    const ctxStack = new Map<unknown, unknown[]>();
    let currentRenderKey = 'root';
    let hookIndex = 0;

    type VNode = {
      readonly type: unknown;
      readonly props: Record<string, unknown>;
    };
    const isVNode = (v: unknown): v is VNode =>
      isPlainRecord(v) && 'type' in v && isPlainRecord(v.props);
    const callProp = (node: VNode | undefined, prop: string, ...args: unknown[]): unknown => {
      const fnVal = node?.props[prop];
      if (typeof fnVal !== 'function') {
        throw new Error(`Expected function prop '${prop}'`);
      }
      return Reflect.apply(fnVal, undefined, args);
    };

    const jsxMock = (type: unknown, props: Record<string, unknown> | null) => ({
      type,
      props: props ?? {},
    });
    const FragmentSym = Symbol('Fragment');

    const mockReact = {
      createContext: (defaultValue: unknown) => {
        const ctx: { _default: unknown; Provider: unknown } = {
          _default: defaultValue,
          Provider: undefined,
        };
        ctx.Provider = ({ value, children }: { value: unknown; children: unknown }) => ({
          type: '__ctx_provider__',
          props: { ctx, value, children },
        });
        return ctx;
      },
      useContext: (ctx: { _default: unknown }) => {
        const stack = ctxStack.get(ctx);
        return stack && stack.length > 0 ? stack[stack.length - 1] : ctx._default;
      },
      useState: (init: unknown) => {
        const key = `${currentRenderKey}#${hookIndex++}`;
        if (!stateStore.has(key)) {
          stateStore.set(
            key,
            typeof init === 'function' ? Reflect.apply(init, undefined, []) : init
          );
        }
        const setState = (next: unknown) => {
          const prev = stateStore.get(key);
          stateStore.set(
            key,
            typeof next === 'function' ? Reflect.apply(next, undefined, [prev]) : next
          );
        };
        return [stateStore.get(key), setState];
      },
      useRef: (init: unknown) => {
        const key = `${currentRenderKey}#ref#${hookIndex++}`;
        if (!refStore.has(key)) refStore.set(key, { current: init });
        return refStore.get(key)!;
      },
      useMemo: (fn: () => unknown) => fn(),
      useDeferredValue: <T>(v: T) => v,
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
      createElement: (
        type: unknown,
        props: Record<string, unknown> | null,
        ...children: unknown[]
      ) =>
        jsxMock(type, {
          ...props,
          children: children.length <= 1 ? children[0] : children,
        }),
    };

    const executedCommands: Array<{ readonly command: string; readonly input: unknown }> = [];
    let routerRefreshCount = 0;

    const loadCjs = (path: string, mocks: Record<string, unknown>) => {
      const modExports: Record<string, unknown> = {};
      new Function('exports', 'module', 'require', transpileCjs(path))(
        modExports,
        { exports: modExports },
        (id: string) => mocks[id] ?? {}
      );
      return modExports;
    };

    const metaExports = loadCjs('lib/domain/meta.ts', {});
    const LinkStub = (props: Record<string, unknown>) => jsxMock('a', props);
    const coreUiExports = loadCjs('lib/domain/_core/ui.tsx', {
      react: mockReact,
      'react/jsx-runtime': { jsx: jsxMock, jsxs: jsxMock, Fragment: FragmentSym },
    });
    let queryProviderMounted = 0;
    const mockUiCommandHook = (cmd: string, opts?: { onSuccess?: (d: unknown) => void }) => ({
      isPending: false,
      error: null,
      execute: async (input: unknown) => {
        executedCommands.push({ command: cmd, input });
        opts?.onSuccess?.({ ok: true });
        return { ok: true };
      },
    });
    const uiExports = loadCjs('lib/domain/ui.tsx', {
      'next/link': { __esModule: true, default: LinkStub },
      'next/navigation': {
        usePathname: () => '/',
        useRouter: () => ({
          push: () => {},
          replace: () => {},
          back: () => {},
          refresh: () => {
            routerRefreshCount += 1;
          },
        }),
      },
      '@tanstack/react-query': {
        useQueryClient: () => ({ invalidateQueries: async () => {} }),
      },
      './runtime': {
        DOMAIN_COMMAND_INVALIDATIONS: {},
      },
      './_core/ui': coreUiExports,
      './meta': metaExports,
      './react': {
        domainQueryKeys: {
          query: (name: string) => ['domain', 'query', name],
          page: (name: string) => ['domain', 'page', name],
        },
        DomainQueryProvider: ({ children }: { children: unknown }) => {
          queryProviderMounted += 1;
          return jsxMock('div', { 'data-query-provider': 'true', children });
        },
        useDomainSnapshot: (s: unknown) => ({
          data: s,
          isFetching: false,
          refetchAll: async () => {},
        }),
        useDomainCommand: mockUiCommandHook,
        useDomainUiCommand: mockUiCommandHook,
      },
      react: mockReact,
      'react/jsx-runtime': { jsx: jsxMock, jsxs: jsxMock, Fragment: FragmentSym },
    });

    const expandTree = (node: unknown, path = 'root'): unknown => {
      if (node === null || node === undefined || typeof node === 'boolean') return null;
      if (Array.isArray(node)) {
        return node.map((child, i) => expandTree(child, `${path}.${i}`));
      }
      if (!isVNode(node)) return node;
      if (node.type === '__ctx_provider__') {
        const ctx = node.props.ctx;
        const list = ctxStack.get(ctx) ?? [];
        list.push(node.props.value);
        ctxStack.set(ctx, list);
        try {
          return expandTree(node.props.children, `${path}.prov`);
        } finally {
          list.pop();
        }
      }
      if (node.type === FragmentSym) {
        return expandTree(node.props.children, `${path}.frag`);
      }
      if (typeof node.type === 'function') {
        const prevKey = currentRenderKey;
        const prevHook = hookIndex;
        const rawFnName = Reflect.get(node.type, 'name');
        const fnName = typeof rawFnName === 'string' && rawFnName.length > 0 ? rawFnName : 'fn';
        currentRenderKey = `${path}:${fnName}`;
        hookIndex = 0;
        let out: unknown;
        try {
          out = Reflect.apply(node.type, undefined, [node.props]);
        } finally {
          currentRenderKey = prevKey;
          hookIndex = prevHook;
        }
        return expandTree(out, `${path}.c`);
      }
      return {
        type: node.type,
        props: {
          ...node.props,
          children: expandTree(node.props.children, `${path}.ch`),
        },
      };
    };

    const collectNodes = (
      node: unknown,
      pred: (n: VNode) => boolean,
      acc: VNode[] = []
    ): VNode[] => {
      if (Array.isArray(node)) {
        for (const item of node) collectNodes(item, pred, acc);
        return acc;
      }
      if (!isVNode(node)) return acc;
      if (pred(node)) acc.push(node);
      collectNodes(node.props.children, pred, acc);
      return acc;
    };

    const collectText = (node: unknown): string => {
      if (node === null || node === undefined || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(collectText).join(' ');
      if (isVNode(node)) return collectText(node.props.children);
      return '';
    };

    const DomainWorkspacePage = uiExports.DomainWorkspacePage;
    if (typeof DomainWorkspacePage !== 'function') {
      throw new Error('Expected DomainWorkspacePage export');
    }

    const initialData = {
      summary: [{ totalDeals: 2, pipelineAmount: 15000 }],
      byStage: [
        { stage: 'Open', totalAmount: 5000, dealCount: 1 },
        { stage: 'Won', totalAmount: 10000, dealCount: 1 },
      ],
      deals: [
        {
          id: 'rec_d1',
          title: 'Acme Deal',
          account: 'rec_a1',
          accountLabel: 'Acme Corp',
          stage: 'Open',
          amount: 5000,
          notes: 'Long note',
          owner: 'Alice',
          source: 'Inbound',
          region: 'US',
          closeDate: '2026-12-01',
        },
      ],
      accounts: [{ id: 'rec_a1', name: 'Acme Corp', tier: 'Enterprise' }],
    };

    const renderPage = (extraProps: Record<string, unknown> = {}) =>
      expandTree(
        jsxMock(DomainWorkspacePage, { page: 'DealsWorkspace', initialData, ...extraProps })
      );

    const tree1 = renderPage();
    expect(queryProviderMounted).toBeGreaterThanOrEqual(1);
    const fullText1 = collectText(tree1);
    expect(fullText1).toContain('Revenue Pipeline');
    expect(fullText1).toContain('Track deals and accounts');
    // Static route nav tabs only (no dynamic /accounts/:accountId tab); protected Admin shows Auth badge
    const navLinks = collectNodes(tree1, (n) => n.type === 'a');
    expect(navLinks.map((l) => l.props.href)).toEqual(['/deals', '/admin']);
    expect(collectText(navLinks[1])).toContain('Auth');
    // KPI strip: 1-row aggregate cards + >1-row group summary card
    expect(fullText1).toContain('Total Deals');
    expect(fullText1).toContain('Pipeline Amount');
    expect(fullText1).toContain('15,000');
    expect(fullText1).toContain('By Stage');
    // Auto Kanban view (from Deal Board view) with onMove wired to updateDeal
    const moveSelect = collectNodes(
      tree1,
      (n) => n.type === 'select' && n.props['aria-label'] === 'Move Acme Deal'
    )[0];
    expect(moveSelect).toBeDefined();
    await Promise.resolve(callProp(moveSelect, 'onChange', { target: { value: 'Won' } }));
    expect(executedCommands[0]).toEqual({
      command: 'updateDeal',
      input: { id: 'rec_d1', stage: 'Won' },
    });
    expect(routerRefreshCount).toBeGreaterThanOrEqual(1);

    // Click header Create button -> opens dialog with auto-populated Account link options!
    const createBtn = collectNodes(
      tree1,
      (n) => n.type === 'button' && collectText(n).includes('+ Deals')
    )[0];
    expect(createBtn).toBeDefined();
    callProp(createBtn, 'onClick');
    const treeAfterCreateOpen = renderPage();
    const dialogs = collectNodes(
      treeAfterCreateOpen,
      (n) => n.type === 'div' && n.props.role === 'dialog'
    );
    expect(dialogs.length).toBe(1);
    const accountOptions = collectNodes(dialogs[0], (n) => n.type === 'option').map((o) => ({
      value: o.props.value,
      label: collectText(o),
    }));
    expect(accountOptions).toContainEqual({ value: 'rec_a1', label: 'Acme Corp' });
    // Close create dialog
    const closeCreateBtn = collectNodes(
      dialogs[0],
      (n) => n.type === 'button' && n.props['aria-label'] === 'Close'
    )[0];
    callProp(closeCreateBtn, 'onClick');

    // Switch to Table view and check <= 7 smart columns + click row -> opens Record Detail Slide-Over Drawer
    const tableToggleBtn = collectNodes(
      tree1,
      (n) => n.type === 'button' && collectText(n).trim() === 'table'
    )[0];
    expect(tableToggleBtn).toBeDefined();
    callProp(tableToggleBtn, 'onClick');
    const treeTable = renderPage();
    const headers = collectNodes(treeTable, (n) => n.type === 'th');
    expect(headers.length).toBeLessThanOrEqual(7);
    const dataRows = collectNodes(
      treeTable,
      (n) => n.type === 'tr' && typeof n.props.onClick === 'function'
    );
    expect(dataRows.length).toBe(1);
    callProp(dataRows[0], 'onClick');

    const treeDrawer = renderPage();
    const drawerDialog = collectNodes(
      treeDrawer,
      (n) => n.type === 'div' && n.props.role === 'dialog'
    )[0];
    expect(drawerDialog).toBeDefined();
    const drawerText = collectText(drawerDialog);
    expect(drawerText).toContain('Acme Deal');
    expect(drawerText).toContain('Long note');
    expect(drawerText).toContain('Edit');
    expect(drawerText).toContain('Delete');

    // Open Delete dialog from drawer -> hiddenFields=['id'] hides id input and executes deleteDeal on submit
    const deleteBtn = collectNodes(
      drawerDialog,
      (n) => n.type === 'button' && collectText(n).trim() === 'Delete'
    )[0];
    callProp(deleteBtn, 'onClick');
    const treeDeleteDialog = renderPage();
    const allDialogs = collectNodes(
      treeDeleteDialog,
      (n) => n.type === 'div' && n.props.role === 'dialog'
    );
    expect(allDialogs.length).toBe(2);
    const deleteForm = collectNodes(allDialogs[1], (n) => n.type === 'form')[0];
    expect(collectNodes(deleteForm, (n) => n.type === 'input')).toHaveLength(0);
    const prevRefreshCount = routerRefreshCount;
    await Promise.resolve(callProp(deleteForm, 'onSubmit', { preventDefault: () => {} }));
    expect(executedCommands[1]).toEqual({
      command: 'deleteDeal',
      input: { id: 'rec_d1' },
    });
    expect(routerRefreshCount).toBe(prevRefreshCount + 1);

    // Switch dataset tab to Accounts -> displays Account table; defaultView='kanban' uses singleSelect field tier
    const accountTabBtn = collectNodes(
      tree1,
      (n) => n.type === 'button' && collectText(n).includes('Accounts')
    )[0];
    expect(accountTabBtn).toBeDefined();
    callProp(accountTabBtn, 'onClick');
    const treeAccounts = renderPage();
    expect(collectText(treeAccounts)).toContain('Enterprise');
    const treeAccountsKanban = renderPage({ defaultView: 'kanban' });
    expect(collectText(treeAccountsKanban)).toContain('SMB');

    // Without aggregate queries, KPI strip falls back to record-count cards
    const noAggData = { deals: initialData.deals, accounts: initialData.accounts };
    const treeNoAgg = expandTree(
      jsxMock(DomainWorkspacePage, { page: 'DealsWorkspace', initialData: noAggData })
    );
    expect(collectText(treeNoAgg)).toContain('1 record');

    // Inside <DomainAppProvider>, DomainWorkspacePage reuses existing context without mounting duplicate QueryProvider
    const DomainAppProvider = uiExports.DomainAppProvider;
    if (typeof DomainAppProvider !== 'function') {
      throw new Error('Expected DomainAppProvider export');
    }
    const beforeWrappedCount = queryProviderMounted;
    const wrappedTree = expandTree(
      jsxMock(DomainAppProvider, {
        initialSnapshot: {
          listDeals: initialData.deals,
          listAccounts: initialData.accounts,
        },
        children: jsxMock(DomainWorkspacePage, { page: 'DealsWorkspace', initialData }),
      })
    );
    expect(queryProviderMounted - beforeWrappedCount).toBe(1);
    expect(collectText(wrappedTree)).toContain('Revenue Pipeline');

    // Empty pages IR emits empty DOMAIN_PAGE_META and DomainPageMetaName = string fallback
    const emptyPagesIr = compileDomainSync(Model('EmptyPagesMeta', { entities: [Account] }));
    const emptyPagesMeta = generateTargetArtifacts('nextjs', emptyPagesIr).find(
      (f) => f.path === 'lib/domain/meta.ts'
    )!.content;
    expect(emptyPagesMeta).toContain('export const DOMAIN_PAGE_META = {} as const;');
    expect(emptyPagesMeta).toContain(
      'export type DomainPageMetaName = keyof DomainPageMeta extends never ? string : keyof DomainPageMeta;'
    );
  });

  it('catches DomainAccessError in generated workspace page stubs and sets cache: no-store on session/profile fetches', () => {
    const Member = Entity('Member', {
      name: Schema.String,
      email: Schema.String,
      status: Schema.optional(Schema.String),
    });
    const Invoice = Entity('Invoice', {
      title: Schema.String,
      status: Schema.String,
    });
    const AppAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      providers: ['teable'],
    });
    const ActiveOnly = Auth.authorize('ActiveOnly', {
      identity: AppAuth,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.forbidIf(
            ctx.actor.profile.status.eq('Disabled'),
            '账号已停用或尚未分配在职身份'
          );
        }),
    });
    const listInvoices = Query.records('listInvoices', {
      from: Invoice,
      auth: ActiveOnly,
    });
    const InvoicesPage = Page('Invoices', {
      route: '/invoices',
      title: 'Invoices',
      primaryEntity: Invoice,
      auth: ActiveOnly,
      queries: { invoices: listInvoices },
    });
    const PublicFeedPage = Page('PublicFeed', {
      route: '/feed',
      title: 'Feed',
      primaryEntity: Invoice,
      auth: Auth.public(),
      queries: { invoices: listInvoices },
    });
    const ir = compileDomainSync(
      Model('WorkspaceAccessErrorApp', {
        entities: [Member, Invoice],
        auth: AppAuth,
        queries: [listInvoices],
        pages: [InvoicesPage, PublicFeedPage],
      })
    );
    const files = generateTargetArtifacts('nextjs', ir, {
      effectRuntime: true,
      includePageStubs: true,
    });

    const authTs = files.find((f) => f.path === 'lib/domain/auth.ts')!.content;
    expect(authTs).toContain('cache: "no-store"');

    const invoicesStub = files.find((f) => f.path === 'app/invoices/page.tsx')!.content;
    expect(invoicesStub).toContain("import { redirect } from 'next/navigation';");
    expect(invoicesStub).toContain('DomainAccessError');
    expect(invoicesStub).toContain('await requireInvoicesPageAuth()');
    expect(invoicesStub).toContain("accessError={accessError ?? 'Access denied'}");
    expect(invoicesStub).toContain('<DomainWorkspacePage page="Invoices" initialData={data} />');

    const publicFeedStub = files.find((f) => f.path === 'app/feed/page.tsx')!.content;
    expect(publicFeedStub).toContain('DomainAccessError');
    expect(publicFeedStub).toContain("accessError={accessError ?? 'Access denied'}");

    expect(typecheckGeneratedTargetFiles('workspace-access-error-strict', files)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('workspace-access-error-nonstrict', files, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);

    // Render DomainWorkspacePage with accessError and verify clean 403 card (no crash, no create dialog)
    const transpileFile = (filePath: string) => {
      const content = files.find((f) => f.path === filePath)!.content;
      const stripped = content
        .split('\n')
        .filter((line) => !line.startsWith(TS_NOCHECK_PREFIX))
        .join('\n');
      return ts.transpileModule(stripped, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;
    };

    const FragmentSym = Symbol('Fragment');
    const jsxMock = (type: unknown, props: Record<string, unknown> | null) => ({
      $$typeof: 'jsx',
      type,
      props: props ?? {},
    });
    const collectText = (node: unknown): string => {
      if (node == null || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(collectText).join(' ');
      if (isPlainRecord(node) && isPlainRecord(node.props)) {
        return collectText(node.props.children);
      }
      return '';
    };
    const expandTree = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(expandTree);
      if (isPlainRecord(node) && 'type' in node && isPlainRecord(node.props)) {
        if (typeof node.type === 'function') {
          return expandTree(Reflect.apply(node.type, undefined, [node.props]));
        }
        return {
          ...node,
          props: {
            ...node.props,
            children: expandTree(node.props.children),
          },
        };
      }
      return node;
    };

    const mockReact = {
      Fragment: FragmentSym,
      createContext: (d: unknown) => {
        const ctx: { _defaultValue: unknown; Provider?: unknown } = { _defaultValue: d };
        ctx.Provider = ({ children }: { children?: unknown }) => children;
        return ctx;
      },
      useContext: (c: { _defaultValue?: unknown }) => c._defaultValue,
      useState: (init: unknown) => [
        typeof init === 'function' ? Reflect.apply(init, undefined, []) : init,
        () => {},
      ],
      useRef: <T>(init: T) => ({ current: init }),
      useEffect: () => {},
      useMemo: <T>(fn: () => T) => fn(),
      useDeferredValue: <T>(v: T) => v,
      useCallback: <T>(fn: T) => fn,
      createElement: (
        type: unknown,
        props: Record<string, unknown> | null,
        ...children: unknown[]
      ) =>
        jsxMock(type, {
          ...props,
          children: children.length <= 1 ? children[0] : children,
        }),
    };

    const loadCjs = (filePath: string, mocks: Record<string, unknown>) => {
      const modExports: Record<string, unknown> = {};
      new Function('exports', 'module', 'require', transpileFile(filePath))(
        modExports,
        { exports: modExports },
        (id: string) => {
          if (id in mocks) return mocks[id];
          if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
          throw new Error(`Unexpected import in ${filePath} runtime test: ${id}`);
        }
      );
      return modExports;
    };

    const metaExports = loadCjs('lib/domain/meta.ts', {});
    const coreUiExports = loadCjs('lib/domain/_core/ui.tsx', {
      react: mockReact,
      'react/jsx-runtime': { jsx: jsxMock, jsxs: jsxMock, Fragment: FragmentSym },
    });
    const noopCmdHook = () => ({
      execute: async () => ({ ok: true }),
      mutate: () => {},
      mutateAsync: async () => ({ ok: true }),
      isPending: false,
      error: null,
      data: undefined,
      reset: () => {},
    });
    const uiExports = loadCjs('lib/domain/ui.tsx', {
      'next/link': {
        __esModule: true,
        default: (props: Record<string, unknown>) => jsxMock('a', props),
      },
      'next/navigation': { usePathname: () => '/', useRouter: () => ({ refresh: () => {} }) },
      '@tanstack/react-query': {
        useQueryClient: () => ({ invalidateQueries: async () => {} }),
      },
      './runtime': {
        DOMAIN_COMMAND_INVALIDATIONS: {},
      },
      './_core/ui': coreUiExports,
      './meta': metaExports,
      './react': {
        domainQueryKeys: {
          query: (name: string) => ['domain', 'query', name],
          page: (name: string) => ['domain', 'page', name],
        },
        DomainQueryProvider: ({ children }: { children?: unknown }) => children,
        useDomainSnapshot: (s: unknown) => ({
          data: s,
          isFetching: false,
          refetchAll: async () => {},
        }),
        useDomainCommand: noopCmdHook,
        useDomainUiCommand: noopCmdHook,
      },
    });

    const DomainWorkspacePage = uiExports.DomainWorkspacePage;
    if (typeof DomainWorkspacePage !== 'function') {
      throw new Error('Expected DomainWorkspacePage export');
    }
    const deniedTree = expandTree(
      jsxMock(DomainWorkspacePage, {
        page: 'Invoices',
        initialData: {},
        accessError: '账号已停用或尚未分配在职身份',
      })
    );
    const renderedText = collectText(deniedTree);
    expect(renderedText).toContain('403');
    expect(renderedText).toContain('Access Denied');
    expect(renderedText).toContain('账号已停用或尚未分配在职身份');
    expect(renderedText).not.toContain('Create Invoice');

    // Verify TEABLE_PREVIEW=1 + NODE_ENV=production resolves as development in both auth.ts & remote-bridge.ts
    const boundFiles = generateTargetArtifacts('nextjs', ir, {
      bindings: {
        modelName: ir.modelName,
        entities: {
          Member: {
            tableId: `tbl${'1'.padStart(16, '0')}`,
            displayName: 'Member',
            writeMode: 'open',
            primaryFieldId: `fld${'1'.padStart(16, '0')}`,
            fields: {
              name: `fld${'1'.padStart(16, '0')}`,
              email: `fld${'2'.padStart(16, '0')}`,
              status: `fld${'3'.padStart(16, '0')}`,
            },
            fieldMeta: {
              name: { type: 'singleLineText' },
              email: { type: 'singleLineText' },
              status: { type: 'singleLineText' },
            },
            views: { Grid: `viw${'1'.padStart(16, '0')}` },
          },
          Invoice: {
            tableId: `tbl${'2'.padStart(16, '0')}`,
            displayName: 'Invoice',
            writeMode: 'open',
            primaryFieldId: `fld${'4'.padStart(16, '0')}`,
            fields: {
              title: `fld${'4'.padStart(16, '0')}`,
              status: `fld${'5'.padStart(16, '0')}`,
            },
            fieldMeta: {
              title: { type: 'singleLineText' },
              status: { type: 'singleLineText' },
            },
            views: { Grid: `viw${'2'.padStart(16, '0')}` },
          },
        },
        queries: { listInvoices: 'listInvoices' },
        workflows: {},
        routines: {},
      },
    });
    const coreRuntimeTs = boundFiles.find((f) => f.path === 'lib/domain/_core/runtime.ts')!.content;
    const coreBridgeTs = boundFiles.find(
      (f) => f.path === 'lib/domain/_core/remote-bridge.ts'
    )!.content;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevPreview = process.env.TEABLE_PREVIEW;
    const prevPublicPreview = process.env.NEXT_PUBLIC_TEABLE_PREVIEW;
    try {
      const transpileCjsRaw = (source: string) =>
        ts.transpileModule(
          source
            .split('\n')
            .filter((line) => !line.startsWith(TS_NOCHECK_PREFIX))
            .join('\n'),
          {
            compilerOptions: {
              module: ts.ModuleKind.CommonJS,
              target: ts.ScriptTarget.ES2022,
              esModuleInterop: true,
            },
          }
        ).outputText;
      const runtimeExports: Record<string, unknown> = {};
      new Function('exports', 'module', 'require', transpileCjsRaw(coreRuntimeTs))(
        runtimeExports,
        { exports: runtimeExports },
        (id: string) => {
          if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
          throw new Error(`Unexpected import in runtime: ${id}`);
        }
      );
      const modExports: Record<string, unknown> = {};
      new Function('exports', 'module', 'require', transpileCjsRaw(coreBridgeTs))(
        modExports,
        { exports: modExports },
        (id: string) => {
          if (id === './runtime') return runtimeExports;
          if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
          throw new Error(`Unexpected import: ${id}`);
        }
      );
      const bridgeEnv = getSpecFn(modExports, 'resolveAppEnvironment');

      process.env.NODE_ENV = 'production';
      delete process.env.TEABLE_PREVIEW;
      delete process.env.NEXT_PUBLIC_TEABLE_PREVIEW;
      expect(bridgeEnv()).toBe('production');

      process.env.TEABLE_PREVIEW = '1';
      expect(bridgeEnv()).toBe('development');

      delete process.env.TEABLE_PREVIEW;
      process.env.NEXT_PUBLIC_TEABLE_PREVIEW = '1';
      expect(bridgeEnv()).toBe('development');

      expect(authTs).toContain('readServerEnv("TEABLE_PREVIEW") === "1"');
      expect(authTs).toContain('readServerEnv("NEXT_PUBLIC_TEABLE_PREVIEW") === "1"');
      expect(coreBridgeTs).toContain("readEnv('TEABLE_PREVIEW') === '1'");
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevPreview === undefined) delete process.env.TEABLE_PREVIEW;
      else process.env.TEABLE_PREVIEW = prevPreview;
      if (prevPublicPreview === undefined) delete process.env.NEXT_PUBLIC_TEABLE_PREVIEW;
      else process.env.NEXT_PUBLIC_TEABLE_PREVIEW = prevPublicPreview;
    }
  });

  it('emits individual explicit named exports in lib/domain/ui.tsx instead of destructured export const {', () => {
    const Task = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary),
      done: Schema.Boolean,
    });
    const listTasks = Query.records('listTasks', {
      from: Task,
      select: (f) => [f.title, f.done],
    });
    const createTask = Command.create('createTask', {
      target: Task,
      input: Schema.Struct({ title: Schema.NonEmptyString, done: Schema.Boolean }),
    });
    const tasksPage = Page('Tasks', {
      route: '/tasks',
      queries: { tasks: listTasks },
      actions: { create: createTask },
    });

    const ir = compileDomainSync(
      Model('UiNamedExportsCheck', {
        entities: [Task],
        queries: [listTasks],
        commands: [createTask],
        pages: [tasksPage],
      })
    );
    const files = generateTargetArtifacts('nextjs', ir);
    const uiTsx = files.find((f) => f.path === 'lib/domain/ui.tsx')?.content;
    expect(uiTsx).toBeDefined();
    expect(uiTsx).not.toContain('export const {');
    expect(uiTsx).not.toMatch(/export\s+const\s*\{/);
    expect(uiTsx).toContain('export const DomainWorkspacePage = domainUi.DomainWorkspacePage;');

    const expectedUiExports = [
      'DomainAppProvider',
      'useDomainAppSnapshot',
      'DomainFieldValue',
      'DomainMetricCard',
      'DomainWorkspaceShell',
      'DomainWorkspacePage',
      'DomainEntityTable',
      'DomainKanban',
      'DomainCommandForm',
      'DomainCommandDialog',
    ] as const;
    for (const exportName of expectedUiExports) {
      expect(uiTsx).toContain(`export const ${exportName} = domainUi.${exportName};`);
    }
  });

  it('wires DomainClockService.live() in generated lib/domain/runtime-live.ts so production commands read wall-clock instead of 2026-01-01 mock epoch', async () => {
    const Item = Entity('ClockItem', {
      title: Schema.NonEmptyString.pipe(primary),
      checkedAt: Schema.optional(Schema.String),
    });
    const updateClockItem = Command.update('updateClockItem', {
      target: Item,
      input: Schema.Struct({
        id: id(Item),
        checkedAt: Schema.optional(Schema.String),
      }),
    });
    const stampNow = Command.custom('stampNow', {
      target: Item,
      input: Schema.Struct({ id: id(Item) }),
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const clock = yield* DomainClockService;
          const viaService = yield* clock.now();
          const viaCtx = yield* ctx.now();
          return yield* ctx.patch(Item, input.id, {
            checkedAt: `${viaService.toISOString()}|${viaCtx.toISOString()}`,
          });
        }),
    });

    const clockModel = Model('RuntimeLiveClockCheck', {
      entities: [Item],
      commands: [updateClockItem, stampNow],
    });
    const ir = compileDomainSync(clockModel);
    const files = generateTargetArtifacts('nextjs', ir, {
      domainImportPath: './domain-model',
    });
    const runtimeLiveTs = files.find((f) => f.path === 'lib/domain/runtime-live.ts')?.content ?? '';
    expect(runtimeLiveTs).toContain('buildLiveDomainServicesLayer,');
    expect(runtimeLiveTs).toContain('workflowExecutionMode: "domainEventsOnly"');
    expect(runtimeLiveTs).toContain('buildLiveDomainServicesLayer(options?.services)');
    expect(runtimeLiveTs).not.toContain('buildDefaultMockServicesLayer');

    const transpileCjs = (filePath: string) => {
      const content = files.find((f) => f.path === filePath)?.content;
      if (!content) throw new Error(`Missing generated file: ${filePath}`);
      return ts.transpileModule(
        content
          .split('\n')
          .filter((line) => !line.startsWith(TS_NOCHECK_PREFIX))
          .join('\n'),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
          },
        }
      ).outputText;
    };

    const cache = new Map<string, Record<string, unknown>>();
    const loadGen = (filePath: string): Record<string, unknown> => {
      const hit = cache.get(filePath);
      if (hit) return hit;
      const exportsObj: Record<string, unknown> = {};
      const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
      const resolveRel = (spec: string) => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
        const parts = `${dir}/${spec}`.split('/');
        const stack: string[] = [];
        for (const part of parts) {
          if (!part || part === '.') continue;
          if (part === '..') stack.pop();
          else stack.push(part);
        }
        return `${stack.join('/')}.ts`;
      };
      new Function('exports', 'module', 'require', transpileCjs(filePath))(
        exportsObj,
        { exports: exportsObj },
        (reqId: string) => {
          if (reqId === './domain-model') return { ClockModel: clockModel };
          if (reqId === '@teable/v2-domain') return TeableDomainModule;
          if (reqId === 'effect' || reqId.startsWith('effect/')) return nodeRequire(reqId);
          if (reqId === 'next/headers') {
            return {
              cookies: async () => ({ get: () => undefined }),
              headers: async () => ({ get: () => null }),
            };
          }
          if (reqId === 'next/navigation') return { redirect: () => {} };
          if (reqId === 'next/server') {
            return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
          }
          if (reqId === 'next/cache') {
            return { revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn };
          }
          if (reqId === 'react') {
            return { cache: (fn: unknown) => fn };
          }
          const rel = resolveRel(reqId);
          if (rel) return loadGen(rel);
          throw new Error(`Unexpected import ${reqId} from ${filePath}`);
        }
      );
      cache.set(filePath, exportsObj);
      return exportsObj;
    };

    const runtimeExports = loadGen('lib/domain/runtime.ts');
    const runtimeLiveExports = loadGen('lib/domain/runtime-live.ts');
    const effectsExports = loadGen('lib/domain/effects.ts');
    const itemId = Schema.decodeUnknownSync(id(Item))('recClockItem01');
    const stubRepo = {
      getEntityRecord: (entity: string, recordId: string) =>
        Effect.succeed(
          entity === 'ClockItem' && recordId === itemId
            ? { id: recordId, title: 'Clock Item' }
            : undefined
        ),
      listEntityRecords: () => Effect.succeed([]),
      executeQuery: () => Effect.succeed([]),
      executeCommand: (cmdName: string, input: Record<string, unknown>) =>
        Effect.succeed(
          cmdName === 'updateClockItem' ? { id: itemId, ...input } : { ...input, id: itemId }
        ),
    };

    const layerMod = nodeRequire('effect/Layer');
    const layerSucceed = getSpecFn(isPlainRecord(layerMod) ? layerMod : {}, 'succeed');
    const repositoryLayer = layerSucceed(runtimeExports['DomainRepositoryService'], stubRepo);
    const configuredLayer = getSpecFn(
      runtimeLiveExports,
      'makeConfiguredDomainAppLayer'
    )({
      repositoryLayer,
      authLayer: runtimeExports['AnonymousDomainAuthLayer'],
    });
    const customRuntime = getSpecFn(runtimeExports, 'createDomainAppRuntime')(configuredLayer);
    const runDomainAction = getSpecFn(effectsExports, 'runDomainAction');
    const stampNowEffect = getSpecFn(effectsExports, 'stampNowEffect');

    const beforeMs = Date.now();
    let res: unknown;
    try {
      res = await Promise.resolve(runDomainAction(customRuntime, stampNowEffect({ id: itemId })));
    } finally {
      if (isPlainRecord(customRuntime) && typeof customRuntime['dispose'] === 'function') {
        await Promise.resolve(getSpecFn(customRuntime, 'dispose')());
      }
    }
    const afterMs = Date.now();

    expect(isPlainRecord(res) ? res['ok'] : false).toBe(true);
    const data = isPlainRecord(res) && isPlainRecord(res['data']) ? res['data'] : {};
    const checkedAt = typeof data['checkedAt'] === 'string' ? data['checkedAt'] : '';
    const [isoService, isoCtx] = checkedAt.split('|');
    const msService = Date.parse(isoService ?? '');
    const msCtx = Date.parse(isoCtx ?? '');
    const mockEpochMs = Date.parse('2026-01-01T00:00:00.000Z');
    expect(msService).toBeGreaterThan(mockEpochMs + 86_400_000);
    expect(msService).toBeGreaterThanOrEqual(beforeMs - 1000);
    expect(msService).toBeLessThanOrEqual(afterMs + 1000);
    expect(msCtx).toBeGreaterThanOrEqual(beforeMs - 1000);
    expect(msCtx).toBeLessThanOrEqual(afterMs + 1000);
  });

  it('buildLiveDomainServicesLayer provides live HTTP fetch, fail-loud unconfigured AI/Email, real AI proxy calls, and non-leaking telemetry', async () => {
    const fetchCalls: Array<{
      readonly url: string;
      readonly method?: string;
      readonly body?: string;
    }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (url.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-4o-mini',
            choices: [{ message: { content: '```json\n{"summary":"ok"}\n```' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, received: url }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const unconfiguredAiExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const ai = yield* DomainAiService;
        return yield* ai.generate({ prompt: 'hello' });
      }).pipe(Effect.provide(buildLiveDomainServicesLayer({ ai: { baseUrl: '', apiKey: '' } })))
    );
    expect(unconfiguredAiExit._tag).toBe('Failure');
    expect(String(unconfiguredAiExit)).toContain('TEABLE_AI_API_BASE_URL / TEABLE_AI_API_KEY');

    const unconfiguredEmailExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const email = yield* DomainEmailService;
        return yield* email.send({
          to: 'ops@example.com',
          subject: 'Hi',
          body: 'Test',
        });
      }).pipe(Effect.provide(buildLiveDomainServicesLayer()))
    );
    expect(unconfiguredEmailExit._tag).toBe('Failure');
    expect(String(unconfiguredEmailExit)).toContain('Direct DomainEmailService is not configured');

    const liveRes = await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* DomainHttpService;
        const ai = yield* DomainAiService;
        const httpOut = yield* http.request({
          method: 'POST',
          url: 'https://api.example.test/webhook',
          body: { hello: 'world' },
        });
        const aiOut = yield* ai.generate({
          prompt: 'Summarize',
          outputType: 'object',
        });
        return { httpOut, aiOut };
      }).pipe(
        Effect.provide(
          buildLiveDomainServicesLayer({
            http: { fetch: fakeFetch },
            ai: {
              baseUrl: 'https://proxy.example.test/v1',
              apiKey: 'secret-jwt',
              fetch: fakeFetch,
            },
          })
        )
      )
    );

    expect(liveRes.httpOut.status).toBe(200);
    expect(liveRes.httpOut.data).toEqual({
      ok: true,
      received: 'https://api.example.test/webhook',
    });
    expect(liveRes.aiOut.data).toEqual({ summary: 'ok' });
    expect(fetchCalls.map((c) => c.url)).toEqual([
      'https://api.example.test/webhook',
      'https://proxy.example.test/v1/chat/completions',
    ]);
  });

  it('runtime-live uses workflowExecutionMode domainEventsOnly so remote Automation workflows do not double-fire in app runtime while Event.domain workflows execute', async () => {
    const Ticket = Entity('Ticket', {
      title: Schema.NonEmptyString.pipe(primary),
      status: select(['Open', 'Escalated', 'Handled']),
    });
    const updateTicket = Command.update('updateTicket', {
      target: Ticket,
      input: Schema.Struct({
        id: id(Ticket),
        status: Schema.optional(select(['Open', 'Escalated', 'Handled'])),
      }),
    });
    const TicketEscalated = Event.domain(
      'TicketEscalated',
      Ticket,
      Schema.Struct({
        id: id(Ticket),
      })
    );
    const TicketUpdated = Event.recordUpdated('TicketStatusUpdated', Ticket, {
      watch: (f) => [f.status],
    });
    const remoteEmailWf = Workflow.define('SendEscalationEmail', {
      on: TicketUpdated,
      run: (ctx) =>
        ctx.sendEmail({
          to: 'oncall@example.test',
          subject: 'Ticket updated',
          body: 'Owned by Teable Automation',
        }),
    });
    const domainEventWf = Workflow.define('HandleTicketEscalatedDomainEvent', {
      on: TicketEscalated,
      run: (ctx) =>
        ctx.updateRecord(Ticket, ctx.trigger.id, {
          status: 'Handled',
        }),
    });
    const escalateTicket = Command.custom('escalateTicket', {
      target: Ticket,
      input: Schema.Struct({ id: id(Ticket) }),
      emits: [TicketEscalated],
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const updated = yield* ctx.patch(Ticket, input.id, { status: 'Escalated' });
          yield* ctx.emit(TicketEscalated, { id: input.id });
          return updated;
        }),
    });

    const wfModel = Model('RuntimeLiveWorkflowModeCheck', {
      entities: [Ticket],
      commands: [updateTicket, escalateTicket],
      events: [TicketEscalated, TicketUpdated],
      workflows: [remoteEmailWf, domainEventWf],
    });
    const ir = compileDomainSync(wfModel);
    const files = generateTargetArtifacts('nextjs', ir, {
      domainImportPath: './domain-model',
    });

    const transpileCjs = (filePath: string) => {
      const content = files.find((f) => f.path === filePath)?.content;
      if (!content) throw new Error(`Missing generated file: ${filePath}`);
      return ts.transpileModule(
        content
          .split('\n')
          .filter((line) => !line.startsWith(TS_NOCHECK_PREFIX))
          .join('\n'),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
          },
        }
      ).outputText;
    };

    const cache = new Map<string, Record<string, unknown>>();
    const loadGen = (filePath: string): Record<string, unknown> => {
      const hit = cache.get(filePath);
      if (hit) return hit;
      const exportsObj: Record<string, unknown> = {};
      const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
      const resolveRel = (spec: string) => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
        const parts = `${dir}/${spec}`.split('/');
        const stack: string[] = [];
        for (const part of parts) {
          if (!part || part === '.') continue;
          if (part === '..') stack.pop();
          else stack.push(part);
        }
        return `${stack.join('/')}.ts`;
      };
      new Function('exports', 'module', 'require', transpileCjs(filePath))(
        exportsObj,
        { exports: exportsObj },
        (reqId: string) => {
          if (reqId === './domain-model') return { TicketModel: wfModel };
          if (reqId === '@teable/v2-domain') return TeableDomainModule;
          if (reqId === 'effect' || reqId.startsWith('effect/')) return nodeRequire(reqId);
          if (reqId === 'next/headers') {
            return {
              cookies: async () => ({ get: () => undefined }),
              headers: async () => ({ get: () => null }),
            };
          }
          if (reqId === 'next/navigation') return { redirect: () => {} };
          if (reqId === 'next/server') {
            return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
          }
          if (reqId === 'next/cache') {
            return { revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn };
          }
          if (reqId === 'react') {
            return { cache: (fn: unknown) => fn };
          }
          const rel = resolveRel(reqId);
          if (rel) return loadGen(rel);
          throw new Error(`Unexpected import ${reqId} from ${filePath}`);
        }
      );
      cache.set(filePath, exportsObj);
      return exportsObj;
    };

    const runtimeExports = loadGen('lib/domain/runtime.ts');
    const runtimeLiveExports = loadGen('lib/domain/runtime-live.ts');
    const effectsExports = loadGen('lib/domain/effects.ts');
    const ticketId = Schema.decodeUnknownSync(id(Ticket))('recTicket001');
    const recordedCmds: Array<{ readonly name: string; readonly input: Record<string, unknown> }> =
      [];

    const stubRepo = {
      getEntityRecord: (entity: string, recordId: string) =>
        Effect.succeed(
          entity === 'Ticket' && recordId === ticketId
            ? { id: recordId, title: 'Printer broken', status: 'Open' }
            : undefined
        ),
      listEntityRecords: () => Effect.succeed([]),
      executeQuery: () => Effect.succeed([]),
      executeCommand: (cmdName: string, input: Record<string, unknown>) => {
        recordedCmds.push({ name: cmdName, input });
        return Effect.succeed({ id: ticketId, ...input });
      },
    };

    const layerMod = nodeRequire('effect/Layer');
    const layerSucceed = getSpecFn(isPlainRecord(layerMod) ? layerMod : {}, 'succeed');
    const repositoryLayer = layerSucceed(runtimeExports['DomainRepositoryService'], stubRepo);
    const configuredLayer = getSpecFn(
      runtimeLiveExports,
      'makeConfiguredDomainAppLayer'
    )({
      repositoryLayer,
      authLayer: runtimeExports['AnonymousDomainAuthLayer'],
    });
    const customRuntime = getSpecFn(runtimeExports, 'createDomainAppRuntime')(configuredLayer);
    const runDomainAction = getSpecFn(effectsExports, 'runDomainAction');
    const escalateTicketEffect = getSpecFn(effectsExports, 'escalateTicketEffect');

    let res: unknown;
    try {
      res = await Promise.resolve(
        runDomainAction(customRuntime, escalateTicketEffect({ id: ticketId }))
      );
    } finally {
      if (isPlainRecord(customRuntime) && typeof customRuntime['dispose'] === 'function') {
        await Promise.resolve(getSpecFn(customRuntime, 'dispose')());
      }
    }

    // Remote Automation sendEmail workflow is skipped (no mock email error & no duplicate email),
    // while domainEvent workflow executes in-process cleanly.
    expect(isPlainRecord(res) ? res['ok'] : false).toBe(true);
    expect(recordedCmds.length).toBeGreaterThanOrEqual(2);
    expect(recordedCmds[0]).toMatchObject({ name: 'updateTicket', input: { status: 'Escalated' } });
    expect(recordedCmds[1]).toMatchObject({ name: 'updateTicket', input: { status: 'Handled' } });
  });

  it('emitDomainHandoff emits non-silent L1/L2/L3 handoff manifests across all targets and surfaces gaps in emitDomainContractSummary', () => {
    const positiveCheck = Invariant.define<{ readonly qty?: number }>('PositiveQty', {
      fields: ['qty'],
      message: 'qty must be positive',
      check: (row) => Number(row.qty ?? 0) > 0,
    });
    const Order = Entity(
      'HandoffOrder',
      {
        title: Schema.NonEmptyString.pipe(primary),
        qty: Schema.Number,
        minQty: Schema.Number,
      },
      {
        invariants: [
          positiveCheck,
          Invariant.compare('qty', 'gte', 'minQty', { message: 'qty >= minQty' }),
        ],
      }
    );
    const listHandoffOrders = Query.records('listHandoffOrders', {
      from: Order,
      select: (f) => [f.title, f.qty],
    });
    const createHandoffOrder = Command.create('createHandoffOrder', {
      target: Order,
      input: Schema.Struct({
        title: Schema.NonEmptyString,
        qty: Schema.Number,
        minQty: Schema.Number,
      }),
    });
    const OrderPlaced = Event.domain(
      'OrderPlaced',
      Order,
      Schema.Struct({
        orderId: id(Order),
      })
    );
    const notifyOrderPlaced = Workflow.define('NotifyOrderPlacedDomain', {
      on: OrderPlaced,
      run: (ctx) =>
        ctx.sendEmail({
          to: 'ops@example.test',
          subject: 'Order placed',
          body: 'Domain event notification',
        }),
    });
    const logPolicy = Policy.on('AuditOrderPlaced', {
      event: OrderPlaced,
      run: (ctx) => ctx.dispatch(createHandoffOrder, { title: 'Audit', qty: 1, minQty: 1 }),
    });
    const orderProj = Projection.on('OrderSummaryProj', {
      onEvent: OrderPlaced,
      writesTo: Order,
      apply: () => {},
    });
    const fulfillSaga = Saga.define('fulfillHandoffOrder', {
      input: Schema.Struct({ orderId: id(Order) }),
      steps: [
        {
          name: 'reserveStock',
          execute: () => Effect.succeed({ reserved: true }),
          compensate: () => Effect.void,
        },
      ],
    });
    const OrdersHomePage = Page('OrdersHome', {
      route: '/handoff-orders',
      queries: { orders: listHandoffOrders },
      actions: { createHandoffOrder },
    });
    const paySecret = Secret.ref('STRIPE_SECRET_KEY', {
      scope: 'app',
      description: 'Stripe billing key',
    });
    const slackInteg = Integration.use('slack', {
      alias: 'SLACK_ALERT',
      actions: ['SLACK_SENDS_A_MESSAGE'],
    });

    const handoffModel = assembleModel('HandoffDemo', [
      {
        Order,
        listHandoffOrders,
        createHandoffOrder,
        OrderPlaced,
        notifyOrderPlaced,
        logPolicy,
        orderProj,
        fulfillSaga,
        OrdersHomePage,
        paySecret,
        slackInteg,
      },
    ]);
    const ir = compileDomainSync(handoffModel);

    for (const target of ['nextjs', 'tanstack', 'standalone'] as const) {
      const files = generateTargetArtifacts(target, ir, { domainImportPath: './domain-model' });
      const handoffMd = files.find((f) => f.path === 'teable/HANDOFF.md')?.content ?? '';
      const handoffJsonText = files.find((f) => f.path === 'teable/handoff.json')?.content ?? '';
      expect(handoffMd).toContain('Silent Fallbacks');
      expect(handoffMd).toContain('[RECOMMENDED] `saga:fulfillHandoffOrder`');
      expect(handoffMd).toContain('[REQUIRED] `workflow:NotifyOrderPlacedDomain`');
      expect(handoffMd).toContain('[RECOMMENDED] `secret:STRIPE_SECRET_KEY`');
      expect(handoffMd).toContain('[RECOMMENDED] `integration:SLACK_ALERT`');
      expect(handoffMd).toContain('scope:policies');
      expect(handoffMd).toContain('scope:projections');
      expect(handoffMd).toContain('scope:custom-invariants');
      expect(handoffMd).toContain('ui:pages');

      const parsed: unknown = JSON.parse(handoffJsonText);
      expect(isPlainRecord(parsed) ? parsed['target'] : undefined).toBe(target);
      expect(isPlainRecord(parsed) ? parsed['silentFallbacksAllowed'] : undefined).toBe(false);
    }

    const noDomainImportHandoff = emitDomainHandoff(ir, {
      target: 'nextjs',
      hasDomainImportPath: false,
    });
    const policyOb = noDomainImportHandoff.report.obligations.find(
      (o) => o.id === 'scope:policies'
    );
    const projOb = noDomainImportHandoff.report.obligations.find(
      (o) => o.id === 'scope:projections'
    );
    const invOb = noDomainImportHandoff.report.obligations.find(
      (o) => o.id === 'scope:custom-invariants'
    );
    expect(policyOb?.severity).toBe('info');
    expect(projOb?.severity).toBe('required');
    expect(invOb?.severity).toBe('required');
    for (const ob of [projOb, invOb]) {
      expect(ob?.targetFiles).not.toContain('lib/domain/runtime-live.ts');
      expect(ob?.prompt).toContain('Do NOT edit lib/domain/runtime-live.ts directly');
    }

    const contract = emitDomainContractSummary(ir, { handoff: { target: 'nextjs' } });
    expect(contract).toContain('## L3 Agent Handoff (Non-Silent');
    expect(contract).toContain('saga:fulfillHandoffOrder');
    expect(contract).toContain('secret:STRIPE_SECRET_KEY');

    // Structured credentialRequest in handoff when preflight reports ungranted vs granted credentials.
    const ungrantedHandoff = emitDomainHandoff(ir, {
      target: 'nextjs',
      appId: 'appHandoff01',
      preflight: {
        ok: false,
        secrets: [
          {
            alias: 'STRIPE_SECRET_KEY',
            scope: 'app',
            required: true,
            status: 'missing',
            grantStatus: 'personal_only_ungranted',
            resourceType: 'app',
            resourceId: 'appHandoff01',
          },
        ],
        integrations: [
          {
            toolkit: 'slack',
            alias: 'SLACK_ALERT',
            source: 'any',
            required: true,
            status: 'missing',
            grantStatus: 'connected_ungranted',
            resourceType: 'app',
            resourceId: 'appHandoff01',
          },
        ],
        credentialRequests: [
          {
            kind: 'secret',
            alias: 'STRIPE_SECRET_KEY',
            required: true,
            status: 'personal_only_ungranted',
            resourceType: 'app',
            resourceId: 'appHandoff01',
            slotProvisioned: true,
            requestCredentialToolParams: {
              credentialType: 'secret',
              alias: 'STRIPE_SECRET_KEY',
              resourceType: 'app',
              resourceId: 'appHandoff01',
              reason: 'Grant STRIPE_SECRET_KEY to app:appHandoff01',
            },
            cliCommand:
              'teable secret grant --type secret --id sec01 --resource app:appHandoff01 --alias STRIPE_SECRET_KEY',
          },
          {
            kind: 'connection',
            alias: 'SLACK_ALERT',
            required: true,
            status: 'connected_ungranted',
            resourceType: 'app',
            resourceId: 'appHandoff01',
            provider: 'slack',
            source: 'composio',
            slotProvisioned: true,
            requestCredentialToolParams: {
              credentialType: 'connection',
              alias: 'SLACK_ALERT',
              resourceType: 'app',
              resourceId: 'appHandoff01',
              provider: 'slack',
              reason: 'Grant SLACK_ALERT to app:appHandoff01',
            },
            cliCommand:
              'teable secret grant --type connection --id con01 --resource app:appHandoff01 --alias SLACK_ALERT',
          },
        ],
      },
    });
    const secretOb = ungrantedHandoff.report.obligations.find(
      (o) => o.id === 'secret:STRIPE_SECRET_KEY'
    );
    const integOb = ungrantedHandoff.report.obligations.find(
      (o) => o.id === 'integration:SLACK_ALERT'
    );
    expect(secretOb?.severity).toBe('required');
    expect(secretOb?.credentialRequest?.status).toBe('personal_only_ungranted');
    expect(secretOb?.credentialRequest?.requestCredentialToolParams).toMatchObject({
      credentialType: 'secret',
      alias: 'STRIPE_SECRET_KEY',
      resourceType: 'app',
      resourceId: 'appHandoff01',
    });
    expect(integOb?.severity).toBe('required');
    expect(integOb?.credentialRequest?.provider).toBe('slack');
    expect(ungrantedHandoff.handoffMd).toContain('request_credential');
    expect(ungrantedHandoff.handoffMd).toContain('teable secret grant --type secret --id sec01');
    expect(ungrantedHandoff.handoffJson).toContain('"personal_only_ungranted"');

    // Once granted, credentialRequest is omitted so the agent does not re-request bound credentials.
    const grantedHandoff = emitDomainHandoff(ir, {
      target: 'nextjs',
      appId: 'appHandoff01',
      preflight: {
        ok: true,
        secrets: [
          {
            alias: 'STRIPE_SECRET_KEY',
            scope: 'app',
            required: true,
            status: 'present',
            grantStatus: 'granted',
            resourceType: 'app',
            resourceId: 'appHandoff01',
          },
        ],
        integrations: [
          {
            toolkit: 'slack',
            alias: 'SLACK_ALERT',
            source: 'any',
            required: true,
            status: 'present',
            grantStatus: 'granted',
            resourceType: 'app',
            resourceId: 'appHandoff01',
          },
        ],
        credentialRequests: [],
      },
    });
    expect(
      grantedHandoff.report.obligations.find((o) => o.id === 'secret:STRIPE_SECRET_KEY')
        ?.credentialRequest
    ).toBeUndefined();
    expect(
      grantedHandoff.report.obligations.find((o) => o.id === 'integration:SLACK_ALERT')
        ?.credentialRequest
    ).toBeUndefined();
  });

  it('readRequiredDomainSecret, getTeableConnectionToken, callTeableConnection, and DomainCredentialsService handle success and failure paths loudly', async () => {
    const prevStripe = process.env['TEST_STRIPE_KEY'];
    const prevEmpty = process.env['TEST_OPTIONAL_KEY'];
    process.env['TEST_STRIPE_KEY'] = 'sk_test_123';
    delete process.env['TEST_OPTIONAL_KEY'];

    try {
      const secretVal = await Effect.runPromise(
        readRequiredDomainSecret('TEST_STRIPE_KEY', 'Stripe test key')
      );
      expect(secretVal).toBe('sk_test_123');
      const optVal = await Effect.runPromise(readOptionalDomainSecret('TEST_OPTIONAL_KEY'));
      expect(optVal).toBeUndefined();

      const missingExit = await Effect.runPromiseExit(
        readRequiredDomainSecret('MISSING_SECRET_XYZ', 'Missing secret')
      );
      expect(missingExit._tag).toBe('Failure');

      const fetchRequests: Array<{ readonly url: string; readonly body: unknown }> = [];
      const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const parsedBody: unknown =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        fetchRequests.push({ url, body: parsedBody });
        if (url.endsWith('/connection-token')) {
          const alias = isPlainRecord(parsedBody) ? parsedBody['alias'] : undefined;
          if (alias === 'GOOGLE_SHEET') {
            return new Response(
              JSON.stringify({
                accessToken: 'oauth-test-token-gcal',
                provider: 'google',
                credentialId: 'crd_123',
                alias: 'GOOGLE_SHEET',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (alias === 'REAUTH_CONN') {
            return new Response(
              JSON.stringify({
                message: 'Reauth needed',
                data: { code: 'CONNECTION_REAUTH_REQUIRED' },
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            );
          }
          if (alias === 'NOTION') {
            return new Response(
              JSON.stringify({
                message: 'Composio connection has no access token',
                data: { code: 'CONNECTION_HAS_NO_TOKEN' },
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ message: 'Not granted' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/composio-call')) {
          const toolSlug = isPlainRecord(parsedBody) ? parsedBody['toolSlug'] : undefined;
          if (toolSlug === 'SLACK_FAIL_TOOL') {
            return new Response(
              JSON.stringify({ data: null, error: 'channel_not_found', logId: 'log_err_1' }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({ data: { sent: true, ts: '1700.1' }, error: null, logId: 'log_ok_1' }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 500 });
      };

      const cfg = {
        baseUrl: 'https://teable.example.test/',
        token: 'app_tok_xyz',
        appId: 'app123',
        fetchImpl: mockFetch,
      };

      const tokenOut = await Effect.runPromise(getTeableConnectionToken('GOOGLE_SHEET', cfg));
      expect(tokenOut).toEqual({
        accessToken: 'oauth-test-token-gcal',
        provider: 'google',
        credentialId: 'crd_123',
        alias: 'GOOGLE_SHEET',
      });
      expect(fetchRequests[0]?.url).toBe(
        'https://teable.example.test/api/credential/resource/app/app123/connection-token'
      );

      const reauthExit = await Effect.runPromiseExit(getTeableConnectionToken('REAUTH_CONN', cfg));
      expect(reauthExit._tag).toBe('Failure');
      expect(String(reauthExit)).toContain('reauth_required');

      const noTokenExit = await Effect.runPromiseExit(getTeableConnectionToken('NOTION', cfg));
      expect(noTokenExit._tag).toBe('Failure');
      expect(String(noTokenExit)).toContain('no_token');

      const notGrantedExit = await Effect.runPromiseExit(
        getTeableConnectionToken('UNGRANTED', cfg)
      );
      expect(notGrantedExit._tag).toBe('Failure');
      expect(String(notGrantedExit)).toContain('not_granted');

      const callRes = await Effect.runPromise(
        callTeableConnection<{ readonly sent: boolean }>(
          'SLACK',
          { endpoint: '/api/chat.postMessage' },
          cfg
        )
      );
      expect(callRes).toEqual({
        data: { sent: true, ts: '1700.1' },
        error: null,
        logId: 'log_ok_1',
      });

      const actionData = await Effect.runPromise(
        invokeTeableIntegrationAction<{ readonly sent: boolean }>(
          'SLACK',
          'SLACK_SENDS_A_MESSAGE',
          { text: 'hi' },
          cfg
        )
      );
      expect(actionData).toEqual({ sent: true, ts: '1700.1' });

      const failedActionExit = await Effect.runPromiseExit(
        invokeTeableIntegrationAction('SLACK', 'SLACK_FAIL_TOOL', {}, cfg)
      );
      expect(failedActionExit._tag).toBe('Failure');
      expect(String(failedActionExit)).toContain('channel_not_found');

      const svcRes = await Effect.runPromise(
        Effect.gen(function* () {
          const creds = yield* DomainCredentialsService;
          const s = yield* creds.readRequiredSecret('TEST_STRIPE_KEY');
          const tok = yield* creds.getConnectionToken('GOOGLE_SHEET');
          return { s, tok: tok.accessToken };
        }).pipe(Effect.provide(DomainCredentialsService.live(cfg)))
      );
      expect(svcRes).toEqual({ s: 'sk_test_123', tok: 'oauth-test-token-gcal' });

      const merged = mergeLiveDomainServicesOverrides(
        { layers: [DomainClockService.mock({ initialTime: '2026-01-01T00:00:00Z' }).layer] },
        { clock: DomainClockService.mock({ initialTime: '2026-02-02T00:00:00Z' }).service }
      );
      expect(merged.clock).toBeDefined();
      expect(merged.layers?.length).toBe(1);
    } finally {
      if (prevStripe === undefined) delete process.env['TEST_STRIPE_KEY'];
      else process.env['TEST_STRIPE_KEY'] = prevStripe;
      if (prevEmpty === undefined) delete process.env['TEST_OPTIONAL_KEY'];
      else process.env['TEST_OPTIONAL_KEY'] = prevEmpty;
    }
  });

  function makeGlueBillingFixture() {
    const Invoice = Entity('BillingInvoice', {
      title: Schema.NonEmptyString.pipe(primary),
      amount: Schema.Number,
      receiptCode: Schema.optional(Schema.String),
    });
    const BillingGateway = ExternalService.define('BillingGateway', {
      description: 'Stripe billing + Slack receipt notifier',
      operations: {
        chargeAndNotify: {
          input: Schema.Struct({ invoiceId: id(Invoice), amount: Schema.Number }),
          output: Schema.Struct({ chargeCode: Schema.String, slackNotified: Schema.Boolean }),
        },
      },
    });
    const paySecretReq = Secret.ref('STRIPE_SECRET_KEY', {
      scope: 'app',
      description: 'Stripe server key',
    });
    const paySecretOpt = Secret.ref('STRIPE_WEBHOOK_SECRET', {
      scope: 'app',
      required: false,
    });
    const googleNative = Integration.use('google-sheets', {
      alias: 'GOOGLE_SHEETS',
      source: 'native',
      description: 'OAuth Google Sheets',
    });
    const slackComposio = Integration.use('slack', {
      alias: 'SLACK_ALERT',
      source: 'composio',
      actions: ['SLACK_SENDS_A_MESSAGE', 'slack:list-channels'],
    });
    const notionAny = Integration.use('notion', {
      alias: 'NOTION_DOCS',
      source: 'any',
      actions: ['NOTION_SEARCH_PAGE'],
    });
    const updateInvoice = Command.update('updateBillingInvoice', {
      target: Invoice,
      input: Schema.Struct({
        id: id(Invoice),
        amount: Schema.optional(Schema.Number),
        receiptCode: Schema.optional(Schema.String),
      }),
    });
    const payInvoice = Command.custom('payInvoice', {
      target: Invoice,
      input: Schema.Struct({ id: id(Invoice), amount: Schema.Number }),
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const charged = yield* BillingGateway.use((gw) =>
            gw.chargeAndNotify({ invoiceId: input.id, amount: input.amount })
          );
          return yield* ctx.patch(Invoice, input.id, {
            amount: input.amount,
            receiptCode: `${charged.chargeCode}:${String(charged.slackNotified)}`,
          });
        }),
    });
    const baseEntities = { Invoice, updateInvoice, payInvoice };
    const fullModel = assembleModel('FullGlue', [
      baseEntities,
      BillingGateway,
      paySecretReq,
      paySecretOpt,
      googleNative,
      slackComposio,
      notionAny,
    ]);
    const fullIr = compileDomainSync(fullModel);
    const customServicesTs = [
      "import * as Effect from 'effect/Effect';",
      "import type { LiveDomainServicesOverrides } from '@teable/v2-domain';",
      "import { BillingGateway } from './domain-model';",
      "import { domainSecrets, domainIntegrations } from './services-live';",
      '',
      'export function getCustomDomainServicesOverrides(): LiveDomainServicesOverrides {',
      '  return {',
      '    layers: [',
      '      BillingGateway.live({',
      '        chargeAndNotify: ({ invoiceId, amount }) =>',
      '          Effect.gen(function* () {',
      '            const key = yield* domainSecrets.STRIPE_SECRET_KEY();',
      '            const slackOut = yield* domainIntegrations.SLACK_ALERT.actions.SLACK_SENDS_A_MESSAGE({',
      '              channel: "#billing",',
      '              text: `${key}:${invoiceId}:${amount}`,',
      '            });',
      '            return { chargeCode: `chg_${key}`, slackNotified: Boolean(slackOut) };',
      '          }),',
      '      }),',
      '    ],',
      '  };',
      '}',
    ].join('\n');
    const virtualDomainModelTs = [
      "import * as Schema from 'effect/Schema';",
      "import { Entity, ExternalService, id, Model, primary } from '@teable/v2-domain';",
      "const Invoice = Entity('BillingInvoice', {",
      '  title: Schema.NonEmptyString.pipe(primary),',
      '  amount: Schema.Number,',
      '  receiptCode: Schema.optional(Schema.String),',
      '});',
      "export const BillingGateway = ExternalService.define('BillingGateway', {",
      "  description: 'Stripe billing + Slack receipt notifier',",
      '  operations: {',
      '    chargeAndNotify: {',
      '      input: Schema.Struct({ invoiceId: id(Invoice), amount: Schema.Number }),',
      '      output: Schema.Struct({ chargeCode: Schema.String, slackNotified: Schema.Boolean }),',
      '    },',
      '  },',
      '});',
      "export const fullModel = Model('FullGlue', {",
      '  entities: [Invoice],',
      '  externalServices: [BillingGateway],',
      '});',
    ].join('\n');
    return {
      Invoice,
      BillingGateway,
      baseEntities,
      paySecretReq,
      paySecretOpt,
      googleNative,
      slackComposio,
      fullModel,
      fullIr,
      customServicesTs,
      virtualDomainModelTs,
    };
  }

  it('auto-synthesizes services-live.ts and preserved services-custom.ts across targets and strict-typechecks all asset subsets', () => {
    const {
      BillingGateway,
      baseEntities,
      paySecretReq,
      paySecretOpt,
      googleNative,
      slackComposio,
      fullIr,
      customServicesTs,
      virtualDomainModelTs,
    } = makeGlueBillingFixture();
    const secretsOnlyIr = compileDomainSync(
      assembleModel('SecretsOnly', [baseEntities, paySecretReq, paySecretOpt])
    );
    const nativeOnlyIr = compileDomainSync(
      assembleModel('NativeOnly', [baseEntities, googleNative])
    );
    const composioOnlyIr = compileDomainSync(
      assembleModel('ComposioOnly', [baseEntities, slackComposio])
    );
    const externalOnlyIr = compileDomainSync(
      assembleModel('ExternalOnly', [baseEntities, BillingGateway])
    );
    expect(fullIr.externalServices?.map((s) => s.name)).toEqual(['BillingGateway']);

    const subsetFiles: GeneratedFile[] = [];
    for (const subsetIr of [secretsOnlyIr, nativeOnlyIr, composioOnlyIr, externalOnlyIr]) {
      const nextFiles = generateTargetArtifacts('nextjs', subsetIr);
      for (const f of nextFiles) {
        if (
          f.path === 'lib/domain/services-live.ts' ||
          f.path === 'lib/domain/services-custom.ts'
        ) {
          const base = f.path.slice('lib/domain/'.length);
          subsetFiles.push({
            path: `lib/domain/__subsets/${subsetIr.modelName}/${base}`,
            content: f.content,
          });
        }
      }
      const tanFiles = generateTargetArtifacts('tanstack', subsetIr);
      expect(tanFiles.some((f) => f.path === 'src/domain/services-live.ts')).toBe(true);
      expect(tanFiles.some((f) => f.path === 'src/domain/services-custom.ts')).toBe(true);
    }

    const fullNextFiles = generateTargetArtifacts('nextjs', fullIr, {
      domainImportPath: './domain-model',
    }).map((f) =>
      f.path === 'lib/domain/services-custom.ts' ? { ...f, content: customServicesTs } : f
    );
    const rawGeneratedServicesCustom = generateTargetArtifacts('nextjs', fullIr).find(
      (f) => f.path === 'lib/domain/services-custom.ts'
    )!;
    const rawGeneratedServicesLive = fullNextFiles.find(
      (f) => f.path === 'lib/domain/services-live.ts'
    )!;
    expect(rawGeneratedServicesLive.content).not.toMatch(/from\s+['"]@teable\/v2-domain['"]/);
    expect(rawGeneratedServicesCustom.content).not.toMatch(/from\s+['"]@teable\/v2-domain['"]/);
    expect(rawGeneratedServicesCustom.content).toContain("from './services-live'");
    expect(
      typecheckGeneratedTargetFiles('glue-nextjs-all', [
        ...fullNextFiles,
        ...subsetFiles,
        { path: 'lib/domain/domain-model.ts', content: virtualDomainModelTs },
      ])
    ).toEqual([]);

    const standaloneFiles = generateTargetArtifacts('standalone', fullIr, {
      domainImportPath: './domain-model',
    });
    expect(standaloneFiles.some((f) => f.path === 'server/services-live.ts')).toBe(true);
    expect(standaloneFiles.some((f) => f.path === 'server/services-custom.ts')).toBe(true);

    const handoffMd = fullNextFiles.find((f) => f.path === 'teable/HANDOFF.md')?.content ?? '';
    expect(handoffMd).toContain('live_service_glue');
    expect(handoffMd).toContain('[REQUIRED] `externalService:BillingGateway`');
    expect(handoffMd).toContain('lib/domain/services-custom.ts');
    expect(handoffMd).toContain('lib/domain/services-live.ts');
  }, 45_000);

  it('strict-typechecks synthesized TanStack live service glue', () => {
    const { fullIr, virtualDomainModelTs } = makeGlueBillingFixture();
    const fullTanFiles = generateTargetArtifacts('tanstack', fullIr, {
      domainImportPath: './domain-model',
    });
    expect(
      typecheckGeneratedTargetFiles('glue-tan-FullGlue', [
        ...fullTanFiles,
        { path: 'src/domain/domain-model.ts', content: virtualDomainModelTs },
      ])
    ).toEqual([]);
  }, 45_000);

  it('wires synthesized services-live.ts and customized services-custom.ts through runtime-live end-to-end', async () => {
    const { Invoice, BillingGateway, fullModel, fullIr, customServicesTs } =
      makeGlueBillingFixture();
    const rawFiles = generateTargetArtifacts('nextjs', fullIr, {
      domainImportPath: './domain-model',
    });
    const files = rawFiles.map((f) =>
      f.path === 'lib/domain/services-custom.ts' ? { ...f, content: customServicesTs } : f
    );

    const transpileCjs = (filePath: string) => {
      const content = files.find((f) => f.path === filePath)?.content;
      if (!content) throw new Error(`Missing generated file: ${filePath}`);
      return ts.transpileModule(
        content
          .split('\n')
          .filter((line) => !line.startsWith(TS_NOCHECK_PREFIX))
          .join('\n'),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
          },
        }
      ).outputText;
    };

    const cache = new Map<string, Record<string, unknown>>();
    const loadGen = (filePath: string): Record<string, unknown> => {
      const hit = cache.get(filePath);
      if (hit) return hit;
      const exportsObj: Record<string, unknown> = {};
      const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
      const resolveRel = (spec: string) => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
        const parts = `${dir}/${spec}`.split('/');
        const stack: string[] = [];
        for (const part of parts) {
          if (!part || part === '.') continue;
          if (part === '..') stack.pop();
          else stack.push(part);
        }
        return `${stack.join('/')}.ts`;
      };
      new Function('exports', 'module', 'require', transpileCjs(filePath))(
        exportsObj,
        { exports: exportsObj },
        (reqId: string) => {
          if (reqId === './domain-model') return { BillingGateway, fullModel };
          if (reqId === '@teable/v2-domain') return TeableDomainModule;
          if (reqId === 'effect' || reqId.startsWith('effect/')) return nodeRequire(reqId);
          if (reqId === 'next/headers') {
            return {
              cookies: async () => ({ get: () => undefined }),
              headers: async () => ({ get: () => null }),
            };
          }
          if (reqId === 'next/navigation') return { redirect: () => {} };
          if (reqId === 'next/server') {
            return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
          }
          if (reqId === 'next/cache') {
            return { revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn };
          }
          if (reqId === 'react') return { cache: (fn: unknown) => fn };
          const rel = resolveRel(reqId);
          if (rel) return loadGen(rel);
          throw new Error(`Unexpected import ${reqId} from ${filePath}`);
        }
      );
      cache.set(filePath, exportsObj);
      return exportsObj;
    };

    const prevEnv = {
      STRIPE_SECRET_KEY: process.env['STRIPE_SECRET_KEY'],
      TEABLE_API_URL: process.env['TEABLE_API_URL'],
      TEABLE_APP_TOKEN: process.env['TEABLE_APP_TOKEN'],
      TEABLE_APP_ID: process.env['TEABLE_APP_ID'],
      fetch: globalThis.fetch,
    };
    const slackCalls: Array<{ readonly url: string; readonly body: unknown }> = [];
    process.env['STRIPE_SECRET_KEY'] = 'live_999';
    process.env['TEABLE_API_URL'] = 'https://app.teable.test';
    process.env['TEABLE_APP_TOKEN'] = 'app_tok_live';
    process.env['TEABLE_APP_ID'] = 'app_live_01';
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      slackCalls.push({ url, body });
      return new Response(
        JSON.stringify({ data: { delivered: true }, error: null, logId: 'log1' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    };

    try {
      const servicesLiveExports = loadGen('lib/domain/services-live.ts');
      const envCheck = getSpecFn(servicesLiveExports, 'checkDomainSecretsEnv')();
      expect(envCheck).toEqual({ ok: true, missing: [] });

      const runtimeExports = loadGen('lib/domain/runtime.ts');
      const runtimeLiveExports = loadGen('lib/domain/runtime-live.ts');
      const effectsExports = loadGen('lib/domain/effects.ts');
      const invoiceId = Schema.decodeUnknownSync(id(Invoice))('recInv001');

      const stubRepo = {
        getEntityRecord: (entity: string, recordId: string) =>
          Effect.succeed(
            entity === 'BillingInvoice' && recordId === invoiceId
              ? { id: recordId, title: 'Enterprise Plan', amount: 500 }
              : undefined
          ),
        listEntityRecords: () => Effect.succeed([]),
        executeQuery: () => Effect.succeed([]),
        executeCommand: (_cmd: string, input: Record<string, unknown>) =>
          Effect.succeed({ id: invoiceId, ...input }),
      };
      const layerMod = nodeRequire('effect/Layer');
      const layerSucceed = getSpecFn(isPlainRecord(layerMod) ? layerMod : {}, 'succeed');
      const configuredLayer = getSpecFn(
        runtimeLiveExports,
        'makeConfiguredDomainAppLayer'
      )({
        repositoryLayer: layerSucceed(runtimeExports['DomainRepositoryService'], stubRepo),
        authLayer: runtimeExports['AnonymousDomainAuthLayer'],
      });
      const customRuntime = getSpecFn(runtimeExports, 'createDomainAppRuntime')(configuredLayer);
      const runDomainAction = getSpecFn(effectsExports, 'runDomainAction');
      const payInvoiceEffect = getSpecFn(effectsExports, 'payInvoiceEffect');

      let res: unknown;
      try {
        res = await Promise.resolve(
          runDomainAction(customRuntime, payInvoiceEffect({ id: invoiceId, amount: 999 }))
        );
      } finally {
        if (isPlainRecord(customRuntime) && typeof customRuntime['dispose'] === 'function') {
          await Promise.resolve(getSpecFn(customRuntime, 'dispose')());
        }
      }

      expect(res).toMatchObject({ ok: true });
      const resData = isPlainRecord(res) && isPlainRecord(res['data']) ? res['data'] : {};
      expect(resData['receiptCode']).toBe('chg_live_999:true');
      expect(slackCalls.length).toBe(1);
      expect(slackCalls[0]?.url).toBe(
        'https://app.teable.test/api/credential/resource/app/app_live_01/composio-call'
      );
      expect(slackCalls[0]?.body).toEqual({
        alias: 'SLACK_ALERT',
        toolSlug: 'SLACK_SENDS_A_MESSAGE',
        arguments: {
          channel: '#billing',
          text: `live_999:${invoiceId}:999`,
        },
      });
    } finally {
      if (prevEnv.STRIPE_SECRET_KEY === undefined) delete process.env['STRIPE_SECRET_KEY'];
      else process.env['STRIPE_SECRET_KEY'] = prevEnv.STRIPE_SECRET_KEY;
      if (prevEnv.TEABLE_API_URL === undefined) delete process.env['TEABLE_API_URL'];
      else process.env['TEABLE_API_URL'] = prevEnv.TEABLE_API_URL;
      if (prevEnv.TEABLE_APP_TOKEN === undefined) delete process.env['TEABLE_APP_TOKEN'];
      else process.env['TEABLE_APP_TOKEN'] = prevEnv.TEABLE_APP_TOKEN;
      if (prevEnv.TEABLE_APP_ID === undefined) delete process.env['TEABLE_APP_ID'];
      else process.env['TEABLE_APP_ID'] = prevEnv.TEABLE_APP_ID;
      globalThis.fetch = prevEnv.fetch;
    }
  });

  it('emits nullable query RowSchema for sparse Teable cells and decodes rows without throwing', () => {
    const CatalogProduct = Entity('CatalogProduct', {
      name: Schema.NonEmptyString.pipe(primary),
      sku: Schema.NonEmptyString,
      category: Schema.Literals(['SaaS', 'Services']),
      unitPrice: Schema.Number,
    });
    const listProducts = Query.records('listProducts', {
      from: CatalogProduct,
      select: ['name', 'sku', 'category', 'unitPrice'],
    });
    const catalogModel = assembleModel('CatalogSparseDemo', [{ CatalogProduct, listProducts }]);
    const ir = compileDomainSync(catalogModel);
    const files = generateTargetArtifacts('nextjs', ir);

    const typesTs = files.find((f) => f.path === 'lib/domain/types.ts')?.content ?? '';
    expect(typesTs).toContain('export const ListProductsRowSchema = Schema.Struct({');
    expect(typesTs).toContain('  id: CatalogProductIdSchema,');
    expect(typesTs).toContain('  name: Schema.optional(Schema.NullOr(Schema.String)),');
    expect(typesTs).toContain('  sku: Schema.optional(Schema.NullOr(Schema.String)),');
    expect(typesTs).toContain(
      '  category: Schema.optional(Schema.NullOr(Schema.Literals(["SaaS","Services"]))),'
    );
    expect(typesTs).toContain('  unitPrice: Schema.optional(Schema.NullOr(Schema.Finite)),');

    expect(typecheckGeneratedTargetFiles('nextjs-sparse-row-strict', files)).toEqual([]);
    expect(
      typecheckGeneratedTargetFiles('nextjs-sparse-row-non-strict', files, {
        strict: false,
        strictNullChecks: false,
      })
    ).toEqual([]);

    const nodeRequire = createRequire(resolve(process.cwd(), 'package.json'));
    const transpileCjs = (filePath: string) =>
      ts.transpileModule(files.find((f) => f.path === filePath)!.content, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;
    const requireWithEffect = (baseReq: (id: string) => unknown) => (id: string) => {
      if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
      return baseReq(id);
    };

    const coreRuntimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/_core/runtime.ts'))(
      coreRuntimeExports,
      { exports: coreRuntimeExports },
      requireWithEffect(() => ({}))
    );
    const runtimeExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/runtime.ts'))(
      runtimeExports,
      { exports: runtimeExports },
      requireWithEffect((id) => (id === './_core/runtime' ? coreRuntimeExports : {}))
    );
    const typesExports: Record<string, unknown> = {};
    new Function('exports', 'module', 'require', transpileCjs('lib/domain/types.ts'))(
      typesExports,
      { exports: typesExports },
      requireWithEffect((id) => (id === './runtime' ? runtimeExports : {}))
    );

    const rowSchema = typesExports['ListProductsRowSchema'];
    if (!Schema.isSchema(rowSchema)) {
      throw new Error('Expected exported ListProductsRowSchema to be an Effect Schema');
    }
    const decoded = Schema.decodeUnknownSync(Schema.Array(rowSchema))([
      { id: 'rec123', name: 'LiveCatalog_S1274', unitPrice: 999 },
      { id: 'rec456', name: 'NullCells', sku: null, category: null, unitPrice: null },
    ]);
    expect(decoded).toEqual([
      { id: 'rec123', name: 'LiveCatalog_S1274', unitPrice: 999 },
      { id: 'rec456', name: 'NullCells', sku: null, category: null, unitPrice: null },
    ]);
  });
});
