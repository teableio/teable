import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IV2NodeTestContainer } from '@teable/v2-container-node-test';
import {
  startOperationAttribution,
  ActorId,
  TableByIdSpec,
  TableId,
  type ICommandBus,
  type IExecutionContext,
  type ITableRecordQueryRepository,
} from '@teable/v2-core';
import { DataQueryDefinition, type DataQueryService } from '@teable/v2-data-query';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  createPGliteDomainLayer,
  decodeV2RecordFields,
  encodeDomainFieldsForV2,
  type PGliteDomainLayerHandle,
  type StoryVerificationMode,
} from './adapters/story-layers';
import {
  applyDomainPlanToRemoteHttp,
  applyDomainPlanToV2,
  applyDomainSourcePatch,
  assembleModel,
  buildStoriesReport,
  compileDomainSync,
  createCachedDomainTypechecker,
  createDomainModelEngine,
  createMemoryStoryRunner,
  createRemoteBase,
  CurrentActor,
  DomainCompileError,
  emitAppContract,
  emitAuthManifest,
  emitDataQueryManifest,
  generateTargetArtifacts,
  hasLiveRemoteTablesForBindings,
  isDeclarativeStoryDef,
  lintDomainFiles,
  lintDomainSource,
  planDomainChanges,
  provisionDomainToRemoteHttp,
  renderStoriesMarkdown,
  RoleNameSchema,
  runDomainStories,
  seedDomainToRemoteHttp,
  UserIdSchema,
  validateDomainDataQueries,
  withActorHelpers,
  type CachedDomainTypechecker,
  type CompiledDomainIR,
  type CompiledEntityIR,
  type DeclarativeStoriesSummary,
  type DeclarativeStoryDef,
  type DomainActor,
  type DomainBindings,
  type DomainDiagnostic,
  type DomainModelDef,
  type DomainPatchEdit,
  type DomainSeedInput,
  type EmittedAuthManifest,
  type EmittedDataQueryArtifacts,
  type RoleName,
} from './index';

export type LoadedLegacyStoryEntry =
  | ((runner: ReturnType<typeof createMemoryStoryRunner>) => Promise<unknown> | unknown)
  | {
      readonly name: string;
      readonly run: (
        runner: ReturnType<typeof createMemoryStoryRunner>
      ) => Promise<unknown> | unknown;
    };

export type ILoadedDomainModule = {
  readonly model: DomainModelDef;
  readonly seeds?: DomainSeedInput;
  readonly runStories?: (runner: ReturnType<typeof createMemoryStoryRunner>) => Promise<unknown>;
  readonly verifyStories?: (runner: ReturnType<typeof createMemoryStoryRunner>) => Promise<unknown>;
  readonly declarativeStories?: ReadonlyArray<DeclarativeStoryDef>;
  readonly stories?: ReadonlyArray<LoadedLegacyStoryEntry>;
};

export type IDomainServerRuntime = {
  readonly model: DomainModelDef;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly queries: EmittedDataQueryArtifacts;
  readonly authManifest: EmittedAuthManifest;
  readonly testContainer: IV2NodeTestContainer;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly queryService: DataQueryService;
  readonly recordQueryRepo: ITableRecordQueryRepository;
  readonly pgliteLayer: PGliteDomainLayerHandle;
  readonly close: () => Promise<void>;
};

type ParsedCliArgs = {
  readonly subcommand: string;
  readonly positional: ReadonlyArray<string>;
  readonly flags: Readonly<Record<string, string | boolean>>;
};

export type ICommandHttpResult = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((v) => typeof v === 'string');
}

function isDomainModelDef(value: unknown): value is DomainModelDef {
  return isPlainRecord(value) && value._kind === 'Model' && typeof value.name === 'string';
}

function isDomainSeedInput(value: unknown): value is DomainSeedInput {
  if (Array.isArray(value)) {
    return value.every(
      (entry) =>
        isPlainRecord(entry) &&
        entry._kind === 'SeedDataset' &&
        isPlainRecord(entry.entity) &&
        Array.isArray(entry.rows)
    );
  }
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((rows) => Array.isArray(rows));
}

function isLegacyStoryEntry(value: unknown): value is LoadedLegacyStoryEntry {
  if (typeof value === 'function') return true;
  return isPlainRecord(value) && typeof value.name === 'string' && typeof value.run === 'function';
}

function toLegacyRunFn(
  val: unknown
): ((runner: ReturnType<typeof createMemoryStoryRunner>) => Promise<unknown>) | undefined;
function toLegacyRunFn(val: unknown): unknown {
  return typeof val === 'function' ? val : undefined;
}

function parseModuleNamespace(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {};
  return raw;
}

function isDomainBindings(value: unknown): value is DomainBindings {
  if (!isPlainRecord(value)) return false;
  if (typeof value.modelName !== 'string') return false;
  if (!isPlainRecord(value.entities)) return false;
  for (const ent of Object.values(value.entities)) {
    if (!isPlainRecord(ent)) return false;
    if (
      typeof ent.tableId !== 'string' ||
      typeof ent.primaryFieldId !== 'string' ||
      typeof ent.writeMode !== 'string' ||
      !isStringRecord(ent.fields)
    ) {
      return false;
    }
  }
  return isStringRecord(value.queries) && isStringRecord(value.workflows);
}

function parseDomainBindingsJson(rawText: string): DomainBindings | undefined {
  const parsed: unknown = JSON.parse(rawText);
  return isDomainBindings(parsed) ? parsed : undefined;
}

function isDomainPatchEdit(value: unknown): value is DomainPatchEdit {
  return (
    isPlainRecord(value) && typeof value.search === 'string' && typeof value.replace === 'string'
  );
}

function parseCliArgs(argv: ReadonlyArray<string>): ParsedCliArgs {
  const [subcommand = 'help', ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { subcommand, positional, flags };
}

function getStringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string
): string | undefined {
  const val = flags[name];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

const cliTypecheckerState: { checker?: CachedDomainTypechecker } = {};

function getCliTypechecker(): CachedDomainTypechecker {
  cliTypecheckerState.checker ??= createCachedDomainTypechecker();
  return cliTypecheckerState.checker;
}

function collectDomainTsFiles(dirPath: string): string[] {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectDomainTsFiles(full));
      continue;
    }
    if (entry.name.endsWith('.ts') && !/\.(?:d|spec|test|e2e-[^./]+)\.ts$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function resolveTargetTsFiles(absPath: string): ReadonlyArray<string> {
  const norm = resolve(absPath);
  if (existsSync(norm) && statSync(norm).isDirectory()) {
    return collectDomainTsFiles(norm);
  }
  return [norm];
}

export async function typecheckDomainTarget(
  absPath: string
): Promise<ReadonlyArray<DomainDiagnostic>> {
  const norm = resolve(absPath);
  if (existsSync(norm) && statSync(norm).isDirectory()) {
    const filePaths = collectDomainTsFiles(norm);
    if (filePaths.length === 0) return [];
    const fileEntries = await Promise.all(
      filePaths.map(async (filePath) => ({
        filePath,
        sourceText: await readFile(filePath, 'utf8'),
      }))
    );
    const checker = getCliTypechecker();
    try {
      return checker.checkFiles(fileEntries);
    } finally {
      checker.evictFiles(filePaths);
    }
  }
  return getCliTypechecker().checkFile(norm);
}

export function typecheckDomainFile(absPath: string): ReadonlyArray<DomainDiagnostic> {
  return getCliTypechecker().checkFile(resolve(absPath));
}

function collectStoriesFromModules(
  modules: ReadonlyArray<Record<string, unknown>>
): Pick<ILoadedDomainModule, 'runStories' | 'verifyStories' | 'declarativeStories' | 'stories'> {
  let runStories: ILoadedDomainModule['runStories'];
  let verifyStories: ILoadedDomainModule['verifyStories'];
  const declarativeSet = new Set<DeclarativeStoryDef>();
  const legacyStories: LoadedLegacyStoryEntry[] = [];

  for (const mod of modules) {
    if (!runStories) {
      runStories = toLegacyRunFn(mod.runStories);
    }
    if (!verifyStories) {
      verifyStories = toLegacyRunFn(mod.verifyStories);
    }
    for (const exported of Object.values(mod)) {
      if (isDeclarativeStoryDef(exported)) {
        declarativeSet.add(exported);
      }
    }
    if (Array.isArray(mod.stories)) {
      for (const item of mod.stories) {
        if (isDeclarativeStoryDef(item)) {
          declarativeSet.add(item);
        } else if (isLegacyStoryEntry(item)) {
          legacyStories.push(item);
        }
      }
    }
  }

  return {
    runStories,
    verifyStories,
    ...(declarativeSet.size > 0 ? { declarativeStories: Array.from(declarativeSet) } : {}),
    ...(legacyStories.length > 0 ? { stories: legacyStories } : {}),
  };
}

export async function loadDomainDirectory(
  absDir: string,
  modelName?: string
): Promise<ILoadedDomainModule> {
  const files = collectDomainTsFiles(resolve(absDir));
  if (files.length === 0) {
    throw new Error(`No domain .ts files found in directory '${absDir}'`);
  }
  const namespaces: Array<Record<string, unknown>> = [];
  let explicitModel: DomainModelDef | undefined;
  let explicitSeeds: DomainSeedInput | undefined;
  for (const filePath of files) {
    // Keep canonical file URLs so sibling imports share identical Entity symbols/UIDs.
    const mod = parseModuleNamespace(await import(pathToFileURL(filePath).href));
    namespaces.push(mod);
    const candidate = [mod.default, mod.model, ...Object.values(mod)].find(isDomainModelDef);
    if (candidate) {
      explicitModel = candidate;
      const rawSeeds = candidate.seeds ?? mod.seeds;
      if (isDomainSeedInput(rawSeeds)) {
        explicitSeeds = rawSeeds;
      }
    }
  }
  const model = explicitModel ?? assembleModel(modelName ?? basename(resolve(absDir)), namespaces);
  return {
    model,
    ...((explicitSeeds ?? model.seeds) ? { seeds: explicitSeeds ?? model.seeds } : {}),
    ...collectStoriesFromModules(namespaces),
  };
}

export async function loadDomainModule(absPath: string): Promise<ILoadedDomainModule> {
  const norm = resolve(absPath);
  if (existsSync(norm) && statSync(norm).isDirectory()) {
    return loadDomainDirectory(norm);
  }
  const url = `${pathToFileURL(norm).href}?t=${Date.now()}`;
  const mod = parseModuleNamespace(await import(url));
  const candidates = [mod.default, mod.model, ...Object.values(mod)];
  const model = candidates.find(isDomainModelDef);
  if (!model) {
    throw new Error(`Module '${norm}' must export a Teable.Model(...) as default or named export`);
  }
  const rawSeeds = model.seeds ?? mod.seeds;
  const seeds = isDomainSeedInput(rawSeeds) ? rawSeeds : undefined;
  const collected = collectStoriesFromModules([mod]);
  return {
    model,
    ...(seeds ? { seeds } : {}),
    ...collected,
  };
}

async function executeExportedStories(
  loaded: ILoadedDomainModule,
  options?: { readonly mode?: StoryVerificationMode; readonly pgliteDir?: string }
): Promise<{
  readonly ran: number;
  readonly passed: number;
  readonly failed: number;
  readonly summary?: DeclarativeStoriesSummary;
  readonly diagnostics: DomainDiagnostic[];
}> {
  const diagnostics: DomainDiagnostic[] = [];
  let ran = 0;
  let passed = 0;
  let failed = 0;
  let summary: DeclarativeStoriesSummary | undefined;

  const modelStories = loaded.model.stories ?? [];
  const mergedDecl = new Set<DeclarativeStoryDef>([
    ...(loaded.declarativeStories ?? []),
    ...modelStories.filter(isDeclarativeStoryDef),
  ]);
  const declarativeList = Array.from(mergedDecl);

  if (declarativeList.length > 0) {
    const mode: StoryVerificationMode = options?.mode ?? 'memory';
    summary = await runDomainStories(loaded.model, declarativeList, {
      mode,
      ...(loaded.seeds ? { seeds: loaded.seeds } : {}),
      ...(mode === 'pglite'
        ? {
            pglite: {
              ...(options?.pgliteDir ? { pgliteDir: options.pgliteDir } : {}),
              ...(loaded.seeds ? { seeds: loaded.seeds } : {}),
            },
          }
        : {}),
    });
    ran += summary.total;
    passed += summary.passed;
    failed += summary.failed;
    for (const res of summary.results) {
      if (!res.ok) {
        diagnostics.push({
          code: 'STORY_FAILED',
          path: res.name,
          message: res.error ?? `Story '${res.name}' failed`,
        });
      }
    }
  }

  const runLegacyOne = async (
    label: string,
    fn: (runner: ReturnType<typeof createMemoryStoryRunner>) => Promise<unknown> | unknown
  ) => {
    ran += 1;
    const runner = createMemoryStoryRunner(loaded.model);
    try {
      await fn(runner);
      passed += 1;
    } catch (err) {
      failed += 1;
      diagnostics.push({
        code: 'STORY_FAILED',
        path: label,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await runner.dispose();
    }
  };

  if (loaded.runStories) await runLegacyOne('runStories', loaded.runStories);
  if (loaded.verifyStories) await runLegacyOne('verifyStories', loaded.verifyStories);
  for (let i = 0; i < (loaded.stories?.length ?? 0); i += 1) {
    const item = loaded.stories![i]!;
    if (typeof item === 'function') await runLegacyOne(`stories[${i}]`, item);
    else await runLegacyOne(item.name, item.run);
  }

  return { ran, passed, failed, ...(summary ? { summary } : {}), diagnostics };
}

async function runCheckCommand(domainFile: string): Promise<number> {
  const absPath = resolve(domainFile);
  const targetFiles = resolveTargetTsFiles(absPath);
  const lintDiags = lintDomainFiles(targetFiles);
  if (lintDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, stage: 'lint', diagnostics: lintDiags }, null, 2));
    return 1;
  }

  const tsDiags = await typecheckDomainTarget(absPath);
  if (tsDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, stage: 'typecheck', diagnostics: tsDiags }, null, 2));
    return 1;
  }

  const loaded = await loadDomainModule(absPath);
  let ir: CompiledDomainIR;
  try {
    ir = compileDomainSync(loaded.model);
  } catch (err) {
    const diagnostics =
      err instanceof DomainCompileError
        ? err.diagnostics
        : [{ code: 'COMPILE_ERROR', path: absPath, message: String(err) }];
    console.log(JSON.stringify({ ok: false, diagnostics }, null, 2));
    return 1;
  }

  const queryDiagnostics = validateDomainDataQueries(ir);
  if (queryDiagnostics.length > 0) {
    console.log(JSON.stringify({ ok: false, diagnostics: queryDiagnostics }, null, 2));
    return 1;
  }

  const storyResult = await executeExportedStories(loaded);
  const ok = storyResult.diagnostics.length === 0;
  console.log(
    JSON.stringify(
      {
        ok,
        modelName: ir.modelName,
        entities: ir.entities.length,
        queries: ir.queries.length,
        commands: ir.commands.length,
        workflows: ir.workflows.length,
        routines: ir.routines.length,
        storiesVerified: storyResult.ran,
        diagnostics: storyResult.diagnostics,
      },
      null,
      2
    )
  );
  return ok ? 0 : 1;
}

async function runStoryCommand(
  domainFile: string,
  flags: Readonly<Record<string, string | boolean>>
): Promise<number> {
  const absPath = resolve(domainFile);
  const rawMode = getStringFlag(flags, 'mode') ?? 'memory';
  if (rawMode !== 'memory' && rawMode !== 'pglite') {
    console.log(
      JSON.stringify(
        {
          ok: false,
          diagnostics: [
            {
              code: 'INVALID_STORY_MODE',
              path: absPath,
              message: `Unsupported story mode '${rawMode}'. Expected 'memory' or 'pglite'.`,
            },
          ],
        },
        null,
        2
      )
    );
    return 1;
  }

  const lintDiags = lintDomainFiles(resolveTargetTsFiles(absPath));
  if (lintDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, stage: 'lint', diagnostics: lintDiags }, null, 2));
    return 1;
  }

  const tsDiags = await typecheckDomainTarget(absPath);
  if (tsDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, stage: 'typecheck', diagnostics: tsDiags }, null, 2));
    return 1;
  }

  const loaded = await loadDomainModule(absPath);
  const ir = compileDomainSync(loaded.model);
  const pgliteDir = getStringFlag(flags, 'pglite-dir');
  const storyResult = await executeExportedStories(loaded, {
    mode: rawMode,
    ...(pgliteDir ? { pgliteDir } : {}),
  });

  const effectiveSummary: DeclarativeStoriesSummary = storyResult.summary ?? {
    total: storyResult.ran,
    passed: storyResult.passed,
    failed: storyResult.failed,
    mode: rawMode,
    results: [],
  };
  const report = buildStoriesReport(effectiveSummary);
  const markdown = renderStoriesMarkdown(ir.modelName, effectiveSummary);

  const reportFlag = flags.report;
  let reportPath: string | undefined;
  if (typeof reportFlag === 'string' && reportFlag.length > 0) {
    reportPath = resolve(reportFlag);
    await mkdir(dirname(reportPath), { recursive: true });
    const content = reportPath.endsWith('.json') ? JSON.stringify(report, null, 2) : markdown;
    await writeFile(reportPath, content, 'utf8');
  }

  const ok = storyResult.diagnostics.length === 0 && report.failed === 0;
  if (flags.markdown || reportFlag === true) {
    console.log(markdown);
  } else {
    console.log(
      JSON.stringify(
        {
          ok,
          mode: rawMode,
          modelName: ir.modelName,
          storiesTotal: storyResult.ran,
          passed: storyResult.passed,
          failed: storyResult.failed,
          report,
          ...(reportPath ? { reportPath } : {}),
          diagnostics: storyResult.diagnostics,
        },
        null,
        2
      )
    );
  }
  return ok ? 0 : 1;
}

async function runPlanCommand(
  domainFile: string,
  bindingsPath: string | undefined
): Promise<number> {
  const absPath = resolve(domainFile);
  const loaded = await loadDomainModule(absPath);
  const ir = compileDomainSync(loaded.model);
  let prevBindings: DomainBindings | undefined;
  if (bindingsPath) {
    const raw = await readFile(resolve(bindingsPath), 'utf8');
    prevBindings = parseDomainBindingsJson(raw);
  }
  const plan = planDomainChanges(ir, prevBindings);
  for (const item of plan.items) {
    console.log(`[${item.level}] ${item.action.toUpperCase()} ${item.target} — ${item.summary}`);
  }
  console.log(JSON.stringify(plan, null, 2));
  return plan.hasConflicts ? 1 : 0;
}

async function hasLiveTablesForBindings(
  testContainer: IV2NodeTestContainer,
  context: IExecutionContext,
  prevBindings: DomainBindings
): Promise<boolean> {
  const firstEntity = Object.values(prevBindings.entities)[0];
  if (!firstEntity) return false;
  const tableIdRes = TableId.create(firstEntity.tableId);
  if (tableIdRes.isErr()) return false;
  const found = await testContainer.tableRepository.findOne(
    context,
    TableByIdSpec.create(tableIdRes.value)
  );
  return found.isOk();
}

export async function writeDomainArtifacts(params: {
  readonly outDir: string;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly storiesSummary?: DeclarativeStoriesSummary;
}): Promise<{
  readonly queries: EmittedDataQueryArtifacts;
  readonly authManifest: EmittedAuthManifest;
}> {
  const { outDir, ir, bindings, storiesSummary } = params;
  const queries = emitDataQueryManifest(ir, bindings);
  const contract = emitAppContract(ir, bindings);
  const authManifest = emitAuthManifest(ir, bindings);

  const teableDir = resolve(outDir, 'teable');
  const libDir = resolve(outDir, 'lib');
  await mkdir(teableDir, { recursive: true });
  await mkdir(libDir, { recursive: true });

  const writes: Array<Promise<void>> = [
    writeFile(resolve(teableDir, 'domain.bindings.json'), JSON.stringify(bindings, null, 2)),
    writeFile(resolve(teableDir, 'queries.yaml'), queries.yaml),
    writeFile(
      resolve(teableDir, 'queries.json'),
      JSON.stringify({ version: 1, queries: queries.definitions }, null, 2)
    ),
    writeFile(resolve(libDir, 'queries.ts'), queries.clientTs),
    writeFile(resolve(libDir, 'commands.ts'), contract.commandsTs),
    writeFile(resolve(teableDir, 'auth-manifest.json'), JSON.stringify(authManifest, null, 2)),
  ];

  if (storiesSummary) {
    const report = buildStoriesReport(storiesSummary);
    const md = renderStoriesMarkdown(ir.modelName, storiesSummary);
    writes.push(
      writeFile(resolve(teableDir, 'stories.report.json'), JSON.stringify(report, null, 2)),
      writeFile(resolve(teableDir, 'STORIES.md'), md)
    );
  }

  await Promise.all(writes);
  return { queries, authManifest };
}

export async function createDomainRuntime(params: {
  readonly domainFile: string;
  readonly pgliteDir?: string;
  readonly outDir?: string;
}): Promise<IDomainServerRuntime> {
  const absPath = resolve(params.domainFile);
  const loaded = await loadDomainModule(absPath);
  const ir = compileDomainSync(loaded.model);

  const connectionString = params.pgliteDir ? `pglite://${resolve(params.pgliteDir)}` : 'memory://';
  const containerMod = await import('@teable/v2-container-node-test');
  const testContainer = await containerMod.createV2NodeTestContainer({
    connectionString,
    logLevel: 'silent',
  });
  const context: IExecutionContext = {
    actorId: ActorId.create('system')._unsafeUnwrap(),
    operationAttribution: startOperationAttribution(),
  };
  const commandBus = testContainer.container.resolve<ICommandBus>(
    (await import('@teable/v2-core')).v2CoreTokens.commandBus
  );

  let prevBindings: DomainBindings | undefined;
  const bindingsFile = params.outDir
    ? resolve(params.outDir, 'teable/domain.bindings.json')
    : undefined;
  if (bindingsFile && existsSync(bindingsFile)) {
    prevBindings = parseDomainBindingsJson(await readFile(bindingsFile, 'utf8'));
  }

  let evolvedBindings: DomainBindings | undefined;
  if (prevBindings && (await hasLiveTablesForBindings(testContainer, context, prevBindings))) {
    const applied = await applyDomainPlanToV2({
      ir,
      prevBindings,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
    });
    evolvedBindings = applied.bindings;
  }

  const pgliteLayer = await createPGliteDomainLayer(loaded.model, {
    container: testContainer,
    ...(evolvedBindings ? { bindings: evolvedBindings } : {}),
    ...(!evolvedBindings && loaded.seeds ? { seeds: loaded.seeds } : {}),
  });

  const emitted = params.outDir
    ? await writeDomainArtifacts({ outDir: params.outDir, ir, bindings: pgliteLayer.bindings })
    : { queries: pgliteLayer.queries, authManifest: pgliteLayer.authManifest };

  return {
    model: loaded.model,
    ir,
    bindings: pgliteLayer.bindings,
    queries: emitted.queries,
    authManifest: emitted.authManifest,
    testContainer: pgliteLayer.testContainer,
    commandBus: pgliteLayer.commandBus,
    context: pgliteLayer.context,
    queryService: pgliteLayer.queryService,
    recordQueryRepo: pgliteLayer.recordQueryRepo,
    pgliteLayer,
    close: () => pgliteLayer.dispose(),
  };
}

export function decodeTableRecord(
  entity: CompiledEntityIR,
  binding: DomainBindings['entities'][string],
  record: { readonly id: string; readonly fields: Readonly<Record<string, unknown>> }
): Record<string, unknown> {
  return decodeV2RecordFields(entity, binding, record);
}

export function encodeRecordFields(
  entity: CompiledEntityIR,
  binding: DomainBindings['entities'][string],
  input: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  return encodeDomainFieldsForV2(entity, binding, input);
}

function toDomainSessionFromActor(actor: {
  readonly userId: string;
  readonly roles: ReadonlyArray<string>;
}): DomainActor {
  const uidRes = Schema.decodeUnknownResult(UserIdSchema)(actor.userId);
  const userId = Result.isSuccess(uidRes)
    ? uidRes.success
    : Schema.decodeUnknownSync(UserIdSchema)('system');
  const roles: RoleName[] = [];
  for (const r of actor.roles) {
    const rRes = Schema.decodeUnknownResult(RoleNameSchema)(r);
    if (Result.isSuccess(rRes)) roles.push(rRes.success);
  }
  return withActorHelpers({ userId, roles });
}

function formatEffectFailure<E>(cause: Cause.Cause<E>): ICommandHttpResult {
  const failOpt = Cause.findErrorOption(cause);
  if (Option.isSome(failOpt)) {
    const val: unknown = failOpt.value;
    const rawTag = isPlainRecord(val)
      ? typeof val._tag === 'string'
        ? val._tag
        : typeof val.name === 'string'
          ? val.name
          : undefined
      : val instanceof Error
        ? val.name
        : undefined;
    const rawMsg =
      val instanceof Error
        ? val.message
        : isPlainRecord(val) && typeof val.message === 'string'
          ? val.message
          : undefined;
    const errorTag = rawTag ?? 'CommandRejected';
    const status =
      errorTag === 'Unauthorized'
        ? 401
        : errorTag === 'Forbidden'
          ? 403
          : errorTag === 'NotFound'
            ? 404
            : errorTag === 'ValidationError'
              ? 400
              : 409;
    return {
      status,
      body: {
        ok: false,
        errorTag,
        message: rawMsg ?? `${errorTag}: command rejected`,
      },
    };
  }
  return {
    status: 500,
    body: { ok: false, errorTag: 'CommandError', message: Cause.pretty(cause) },
  };
}

export async function executeDomainCommand(params: {
  readonly runtime: IDomainServerRuntime;
  readonly commandName: string;
  readonly input: Record<string, unknown>;
  readonly actor: { readonly userId: string; readonly roles: ReadonlyArray<string> };
}): Promise<ICommandHttpResult> {
  const { runtime, commandName, input, actor } = params;
  const cmd = runtime.model.commands.find((c) => c.name === commandName);
  if (!cmd) {
    return {
      status: 404,
      body: { ok: false, errorTag: 'NotFound', message: `Unknown command '${commandName}'` },
    };
  }

  const engine = createDomainModelEngine(runtime.model);
  const session = toDomainSessionFromActor(actor);
  const exit = await Effect.runPromiseExit(
    engine
      .executeCommand(commandName, input)
      .pipe(Effect.provide(runtime.pgliteLayer.layer), Effect.provideService(CurrentActor, session))
  );

  if (Exit.isFailure(exit)) {
    return formatEffectFailure(exit.cause);
  }

  const outcome = exit.value;
  return {
    status: 200,
    body: {
      ok: true,
      command: outcome.command,
      record: outcome.value ?? null,
      emittedEvents: outcome.emittedEvents,
      workflowsFired: outcome.workflowsFired,
    },
  };
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  return isPlainRecord(parsed) ? parsed : {};
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function buildMetaPayload(runtime: IDomainServerRuntime) {
  return {
    modelName: runtime.ir.modelName,
    tables: runtime.ir.entities.map((e) => ({
      name: e.name,
      tableId: runtime.bindings.entities[e.name]?.tableId ?? null,
      writeMode: e.writeMode,
      fields: e.fields.map((f) => ({
        name: f.logicalName,
        type: f.type,
        fieldId: runtime.bindings.entities[e.name]?.fields[f.logicalName] ?? null,
      })),
    })),
    queries: runtime.ir.queries.map((q) => ({ name: q.name, kind: q.kind, from: q.fromEntity })),
    commands: runtime.ir.commands.map((c) => ({
      name: c.name,
      kind: c.kind,
      target: c.targetEntity,
      rejects: c.rejects,
    })),
    authManifest: runtime.authManifest,
    queriesYamlPreview: runtime.queries.yaml,
  };
}

export async function handleQueryExecuteRequest(
  runtime: IDomainServerRuntime,
  body: Record<string, unknown>
): Promise<ICommandHttpResult> {
  const queryName = String(body.queryName ?? '');
  const defInput = runtime.queries.definitions[queryName];
  if (!defInput) {
    return {
      status: 404,
      body: { ok: false, errorTag: 'UnknownQuery', message: `Unknown query '${queryName}'` },
    };
  }
  const defRes = DataQueryDefinition.create(defInput);
  if (defRes.isErr()) {
    return {
      status: 400,
      body: { ok: false, errorTag: 'InvalidQuery', message: defRes.error.message },
    };
  }
  const parameters = isPlainRecord(body.parameters) ? body.parameters : {};
  const execRes = await runtime.queryService.execute(runtime.context, defRes.value, { parameters });
  if (execRes.isErr()) {
    return {
      status: 400,
      body: { ok: false, errorTag: 'QueryExecutionFailed', message: execRes.error.message },
    };
  }
  return { status: 200, body: { ok: true, queryName, rows: execRes.value.rows } };
}

export function extractActorFromHeaders(req: IncomingMessage): {
  readonly userId: string;
  readonly roles: ReadonlyArray<string>;
} {
  const userId = String(req.headers['x-actor-id'] ?? 'system');
  const rawRoles = String(req.headers['x-actor-roles'] ?? 'Admin');
  const roles = rawRoles
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { userId, roles };
}

export async function startDomainHttpServer(params: {
  readonly domainFile: string;
  readonly port: number;
  readonly pgliteDir?: string;
  readonly outDir?: string;
}): Promise<{
  readonly runtime: IDomainServerRuntime;
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const runtime = await createDomainRuntime(params);
  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        sendJson(res, 200, { ok: true, modelName: runtime.ir.modelName });
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/meta') {
        sendJson(res, 200, buildMetaPayload(runtime));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/api/v2/queries/execute') {
        const body = await readJsonBody(req);
        const out = await handleQueryExecuteRequest(runtime, body);
        sendJson(res, out.status, out.body);
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname.startsWith('/api/commands/')) {
        const cmdName = decodeURIComponent(reqUrl.pathname.slice('/api/commands/'.length));
        const body = await readJsonBody(req);
        const out = await executeDomainCommand({
          runtime,
          commandName: cmdName,
          input: body,
          actor: extractActorFromHeaders(req),
        });
        sendJson(res, out.status, out.body);
        return;
      }
      sendJson(res, 404, { ok: false, message: 'Not found' });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        errorTag: 'ServerError',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise<void>((resolveListen) => {
    server.listen(params.port, '127.0.0.1', resolveListen);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : params.port;
  const url = `http://127.0.0.1:${port}`;

  return {
    runtime,
    server,
    port,
    url,
    close: async () => {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
      await runtime.close();
    },
  };
}

async function prepareRemoteApplyInput(
  absPath: string,
  flags: Readonly<Record<string, string | boolean>>
): Promise<{
  readonly token?: string;
  readonly baseId?: string;
  readonly spaceId?: string;
  readonly errorOutput?: Record<string, unknown>;
}> {
  const token =
    getStringFlag(flags, 'token') ??
    process.env.TEABLE_TOKEN ??
    process.env.TEABLE_API_TOKEN ??
    process.env.TEABLE_APP_TOKEN;
  if (!token) {
    return {
      errorOutput: {
        ok: false,
        diagnostics: [
          { code: 'MISSING_TOKEN', path: absPath, message: 'Pass --token or set TEABLE_TOKEN' },
        ],
      },
    };
  }
  const baseId = getStringFlag(flags, 'base-id') ?? process.env.TEABLE_BASE_ID;
  const spaceId = getStringFlag(flags, 'space-id');
  if (!baseId && !spaceId) {
    return {
      errorOutput: {
        ok: false,
        diagnostics: [
          {
            code: 'MISSING_TARGET',
            path: absPath,
            message: 'Pass --base-id <bse...> or --space-id <spc...>',
          },
        ],
      },
    };
  }
  return { token, baseId, spaceId };
}

async function compileVerifiedDomain(absPath: string): Promise<{
  readonly loaded?: ILoadedDomainModule;
  readonly ir?: CompiledDomainIR;
  readonly storiesVerified: number;
  readonly storiesSummary?: DeclarativeStoriesSummary;
  readonly timingsMs: {
    readonly lint: number;
    readonly typecheck: number;
    readonly compile: number;
    readonly stories: number;
  };
  readonly errorOutput?: Record<string, unknown>;
}> {
  const tLint = Date.now();
  const lintDiags = lintDomainFiles(resolveTargetTsFiles(absPath));
  const lint = Date.now() - tLint;
  if (lintDiags.length > 0) {
    return {
      storiesVerified: 0,
      timingsMs: { lint, typecheck: 0, compile: 0, stories: 0 },
      errorOutput: { ok: false, stage: 'lint', diagnostics: lintDiags },
    };
  }

  const t0 = Date.now();
  const tsDiags = await typecheckDomainTarget(absPath);
  const typecheck = Date.now() - t0;
  if (tsDiags.length > 0) {
    return {
      storiesVerified: 0,
      timingsMs: { lint, typecheck, compile: 0, stories: 0 },
      errorOutput: { ok: false, stage: 'typecheck', diagnostics: tsDiags },
    };
  }

  const t1 = Date.now();
  const loaded = await loadDomainModule(absPath);
  let ir: CompiledDomainIR;
  try {
    ir = compileDomainSync(loaded.model);
  } catch (err) {
    const diagnostics =
      err instanceof DomainCompileError
        ? err.diagnostics
        : [{ code: 'COMPILE_ERROR', path: absPath, message: String(err) }];
    return {
      storiesVerified: 0,
      timingsMs: { lint, typecheck, compile: Date.now() - t1, stories: 0 },
      errorOutput: { ok: false, stage: 'compile', diagnostics },
    };
  }
  const compile = Date.now() - t1;
  const queryDiagnostics = validateDomainDataQueries(ir);
  if (queryDiagnostics.length > 0) {
    return {
      storiesVerified: 0,
      timingsMs: { lint, typecheck, compile, stories: 0 },
      errorOutput: { ok: false, stage: 'query-manifest', diagnostics: queryDiagnostics },
    };
  }

  const t2 = Date.now();
  const storyResult = await executeExportedStories(loaded);
  const stories = Date.now() - t2;
  if (storyResult.diagnostics.length > 0) {
    return {
      storiesVerified: storyResult.ran,
      timingsMs: { lint, typecheck, compile, stories },
      errorOutput: { ok: false, stage: 'stories', diagnostics: storyResult.diagnostics },
    };
  }

  return {
    loaded,
    ir,
    storiesVerified: storyResult.ran,
    ...(storyResult.summary ? { storiesSummary: storyResult.summary } : {}),
    timingsMs: { lint, typecheck, compile, stories },
  };
}

async function runRemoteApplyCommand(
  domainFile: string,
  outDir: string,
  endpoint: string,
  flags: Readonly<Record<string, string | boolean>>
): Promise<number> {
  const totalStart = Date.now();
  const absPath = resolve(domainFile);
  const inputCfg = await prepareRemoteApplyInput(absPath, flags);
  if (inputCfg.errorOutput) {
    console.log(JSON.stringify(inputCfg.errorOutput, null, 2));
    return 1;
  }

  const compiled = await compileVerifiedDomain(absPath);
  if (compiled.errorOutput || !compiled.loaded || !compiled.ir) {
    console.log(JSON.stringify(compiled.errorOutput, null, 2));
    return 1;
  }

  const token = inputCfg.token!;
  let baseId = inputCfg.baseId;
  let createBaseMs = 0;
  if (!baseId && inputCfg.spaceId) {
    const tBase = Date.now();
    const created = await createRemoteBase({
      endpoint,
      token,
      spaceId: inputCfg.spaceId,
      name: getStringFlag(flags, 'base-name') ?? compiled.ir.modelName,
    });
    baseId = created.id;
    createBaseMs = Date.now() - tBase;
  }

  const bindingsFile = resolve(outDir, 'teable/domain.bindings.json');
  const prevBindings = existsSync(bindingsFile)
    ? parseDomainBindingsJson(await readFile(bindingsFile, 'utf8'))
    : undefined;

  const tProv = Date.now();
  const isLiveUpdate =
    prevBindings &&
    (await hasLiveRemoteTablesForBindings({ endpoint, token, baseId: baseId!, prevBindings }));
  const provisionResult = isLiveUpdate
    ? await applyDomainPlanToRemoteHttp({
        endpoint,
        token,
        baseId: baseId!,
        ir: compiled.ir,
        prevBindings,
      })
    : await provisionDomainToRemoteHttp({ endpoint, token, baseId: baseId!, ir: compiled.ir });
  const provisionMs = Date.now() - tProv;

  const seedRes =
    !flags['skip-seed'] && compiled.loaded.seeds
      ? await seedDomainToRemoteHttp({
          endpoint,
          token,
          baseId: baseId!,
          ir: compiled.ir,
          bindings: provisionResult.bindings,
          seeds: compiled.loaded.seeds,
          skipExistingCheck: !isLiveUpdate,
        })
      : { totalCreated: 0, totalUpdated: 0, httpRequests: 0, durationMs: 0 };

  const tArt = Date.now();
  const emitted = await writeDomainArtifacts({
    outDir,
    ir: compiled.ir,
    bindings: provisionResult.bindings,
    ...(compiled.storiesSummary ? { storiesSummary: compiled.storiesSummary } : {}),
  });
  const artifactsMs = Date.now() - tArt;

  const normEndpoint = endpoint.replace(/\/+$/, '');
  const provReqs = provisionResult.stats.httpRequests ?? 0;
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: 'remote-http',
        endpoint: normEndpoint,
        baseId,
        baseUrl: `${normEndpoint}/base/${baseId}`,
        modelName: compiled.ir.modelName,
        outDir,
        tables: Object.keys(provisionResult.bindings.entities),
        queries: Object.keys(emitted.queries.definitions),
        storiesVerified: compiled.storiesVerified,
        timingsMs: {
          ...compiled.timingsMs,
          createBase: createBaseMs,
          provision: provisionMs,
          seed: seedRes.durationMs,
          artifacts: artifactsMs,
          total: Date.now() - totalStart,
        },
        httpStats: {
          ...provisionResult.stats,
          recordsCreated: seedRes.totalCreated,
          recordsUpdated: seedRes.totalUpdated,
          seedRequests: seedRes.httpRequests,
          totalHttpRequests: provReqs + seedRes.httpRequests + (createBaseMs > 0 ? 1 : 0),
        },
      },
      null,
      2
    )
  );
  return 0;
}

async function runApplyCommand(
  domainFile: string,
  flags: Readonly<Record<string, string | boolean>>
): Promise<number> {
  const outDir = resolve(getStringFlag(flags, 'out') ?? './.generated');
  const endpoint = getStringFlag(flags, 'endpoint') ?? process.env.TEABLE_ENDPOINT;
  if (endpoint) {
    return runRemoteApplyCommand(domainFile, outDir, endpoint, flags);
  }
  const compiled = await compileVerifiedDomain(resolve(domainFile));
  if (compiled.errorOutput || !compiled.ir) {
    console.log(JSON.stringify(compiled.errorOutput, null, 2));
    return 1;
  }

  const pgliteDir = getStringFlag(flags, 'pglite-dir');
  const runtime = await createDomainRuntime({ domainFile, pgliteDir, outDir });
  try {
    if (compiled.storiesSummary) {
      await writeDomainArtifacts({
        outDir,
        ir: runtime.ir,
        bindings: runtime.bindings,
        storiesSummary: compiled.storiesSummary,
      });
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          modelName: runtime.ir.modelName,
          outDir,
          tables: Object.keys(runtime.bindings.entities),
          queries: Object.keys(runtime.queries.definitions),
          authEnabled: runtime.authManifest.enabled,
          storiesVerified: compiled.storiesVerified,
        },
        null,
        2
      )
    );
    return 0;
  } finally {
    await runtime.close();
  }
}

async function parsePatchEditsFile(patchPath: string): Promise<ReadonlyArray<DomainPatchEdit>> {
  const raw: unknown = JSON.parse(await readFile(resolve(patchPath), 'utf8'));
  const candidate = Array.isArray(raw)
    ? raw
    : isPlainRecord(raw) && Array.isArray(raw.edits)
      ? raw.edits
      : [];
  const edits: DomainPatchEdit[] = [];
  for (const item of candidate) {
    if (isDomainPatchEdit(item)) edits.push(item);
  }
  return edits;
}

async function runPatchCommand(domainFile: string, patchFile: string | undefined): Promise<number> {
  if (!patchFile) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          diagnostics: [
            { code: 'MISSING_PATCH', path: domainFile, message: 'Pass --patch <edits.json>' },
          ],
        },
        null,
        2
      )
    );
    return 1;
  }
  const absPath = resolve(domainFile);
  const originalSource = await readFile(absPath, 'utf8');
  const edits = await parsePatchEditsFile(patchFile);
  const patched = applyDomainSourcePatch(originalSource, edits);
  if (!patched.ok || !patched.source) {
    const diagnostics = patched.errors.map((message) => ({
      code: 'PATCH_ERROR',
      path: absPath,
      message,
    }));
    console.log(JSON.stringify({ ok: false, diagnostics }, null, 2));
    return 1;
  }

  const lintDiags = lintDomainSource(absPath, patched.source);
  if (lintDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, stage: 'lint', diagnostics: lintDiags }, null, 2));
    return 1;
  }

  const tsDiags = getCliTypechecker().checkSource(absPath, patched.source);
  if (tsDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, diagnostics: tsDiags }, null, 2));
    return 1;
  }

  let shouldRestore = true;
  await writeFile(absPath, patched.source, 'utf8');
  try {
    const loaded = await loadDomainModule(absPath);
    const ir = compileDomainSync(loaded.model);
    const queryDiagnostics = validateDomainDataQueries(ir);
    if (queryDiagnostics.length > 0) {
      console.log(JSON.stringify({ ok: false, diagnostics: queryDiagnostics }, null, 2));
      return 1;
    }

    const storyResult = await executeExportedStories(loaded);
    if (storyResult.diagnostics.length > 0) {
      console.log(JSON.stringify({ ok: false, diagnostics: storyResult.diagnostics }, null, 2));
      return 1;
    }
    shouldRestore = false;
    console.log(
      JSON.stringify(
        {
          ok: true,
          file: absPath,
          appliedCount: patched.appliedCount,
          modelName: ir.modelName,
          entities: ir.entities.length,
          queries: ir.queries.length,
          commands: ir.commands.length,
          storiesVerified: storyResult.ran,
          diagnostics: [],
        },
        null,
        2
      )
    );
    return 0;
  } catch (err) {
    const diagnostics =
      err instanceof DomainCompileError
        ? err.diagnostics
        : [{ code: 'COMPILE_ERROR', path: absPath, message: String(err) }];
    console.log(JSON.stringify({ ok: false, diagnostics }, null, 2));
    return 1;
  } finally {
    if (shouldRestore) await writeFile(absPath, originalSource, 'utf8');
  }
}

async function runServeCommand(
  domainFile: string,
  flags: Readonly<Record<string, string | boolean>>
): Promise<void> {
  const port = Number(getStringFlag(flags, 'port') ?? '3000');
  const pgliteDir = getStringFlag(flags, 'pglite-dir');
  const outDir = getStringFlag(flags, 'out');
  const started = await startDomainHttpServer({ domainFile, port, pgliteDir, outDir });
  console.log(`Serving ${started.runtime.ir.modelName} at ${started.url}`);

  const shutdown = () => {
    void started.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function runGenerateCommand(
  domainFile: string,
  flags: Readonly<Record<string, string | boolean>>
): Promise<number> {
  const absPath = resolve(domainFile);
  const tsDiags = await typecheckDomainTarget(absPath);
  if (tsDiags.length > 0) {
    console.log(JSON.stringify({ ok: false, diagnostics: tsDiags }, null, 2));
    return 1;
  }
  const target = getStringFlag(flags, 'target') ?? 'nextjs';
  const outDir = resolve(getStringFlag(flags, 'out') ?? `./.generated-${target}`);
  const bindingsPath = getStringFlag(flags, 'bindings');
  const includePageStubs = Boolean(flags['with-page-stubs']);
  const loaded = await loadDomainModule(absPath);
  const ir = compileDomainSync(loaded.model);
  const bindings = bindingsPath
    ? parseDomainBindingsJson(await readFile(resolve(bindingsPath), 'utf8'))
    : undefined;
  const files = generateTargetArtifacts(target, ir, { bindings, includePageStubs });
  await mkdir(outDir, { recursive: true });
  for (const f of files) {
    const dest = resolve(outDir, f.path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, f.content, 'utf8');
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        target,
        outDir,
        modelName: ir.modelName,
        fileCount: files.length,
        files: files.map((f) => f.path),
      },
      null,
      2
    )
  );
  return 0;
}

export async function runDomainCli(argv: ReadonlyArray<string>): Promise<number> {
  const parsed = parseCliArgs(argv);
  const targetFile = parsed.positional[0];

  if (parsed.subcommand === 'check' && targetFile) {
    return await runCheckCommand(targetFile);
  }
  if (parsed.subcommand === 'story' && targetFile) {
    return await runStoryCommand(targetFile, parsed.flags);
  }
  if (parsed.subcommand === 'patch' && targetFile) {
    return await runPatchCommand(
      targetFile,
      getStringFlag(parsed.flags, 'patch') ?? parsed.positional[1]
    );
  }
  if (parsed.subcommand === 'plan' && targetFile) {
    return await runPlanCommand(targetFile, getStringFlag(parsed.flags, 'bindings'));
  }
  if ((parsed.subcommand === 'apply' || parsed.subcommand === 'sync') && targetFile) {
    return await runApplyCommand(targetFile, parsed.flags);
  }
  if (parsed.subcommand === 'generate' && targetFile) {
    return await runGenerateCommand(targetFile, parsed.flags);
  }
  if (parsed.subcommand === 'serve' && targetFile) {
    await runServeCommand(targetFile, parsed.flags);
    return 0;
  }

  console.error(
    'Usage:\n' +
      '  cli.ts check <domain.ts|dir>\n' +
      '  cli.ts story <domain.ts|dir> [--mode memory|pglite] [--pglite-dir <dir>] [--report [<path.md|json>]] [--markdown]\n' +
      '  cli.ts patch <domain.ts> --patch <edits.json>\n' +
      '  cli.ts plan <domain.ts|dir> [--bindings <file>]\n' +
      '  cli.ts apply|sync <domain.ts|dir> --out <dir> [--pglite-dir <dir>] [--endpoint <url> (--base-id <bse> | --space-id <spc> [--base-name <name>]) --token <tok> --skip-seed]\n' +
      '  cli.ts generate <domain.ts|dir> --target nextjs|tanstack --out <dir> [--with-page-stubs] [--bindings <file>]\n' +
      '  cli.ts serve <domain.ts|dir> --port <port> [--pglite-dir <dir>] [--out <dir>]'
  );
  return 1;
}

async function main(): Promise<void> {
  process.exitCode = await runDomainCli(process.argv.slice(2));
}

const isEntrypoint =
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
