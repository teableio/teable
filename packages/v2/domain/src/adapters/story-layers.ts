import { resolve } from 'node:path';
import type { IV2NodeTestContainer } from '@teable/v2-container-node-test';
import {
  startOperationAttribution,
  ActorId,
  CreateRecordCommand,
  DeleteRecordsCommand,
  NoopLogger,
  RecordId,
  RecordQueryPluginRunner,
  TableByIdSpec,
  TableId,
  UpdateRecordCommand,
  v2CoreTokens,
  type ICommandBus,
  type IExecutionContext,
  type ITableRecordQueryRepository,
  type Table,
} from '@teable/v2-core';
import { DataQueryDefinition, DataQueryService } from '@teable/v2-data-query';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Ref from 'effect/Ref';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { compileDomainSync } from '../core/compiler';
import {
  buildDefaultMockServicesLayer,
  CurrentActor,
  DomainAuthResolver,
  DomainEventBus,
  DomainRepository,
  makeInMemoryEventBusLayer,
  type DefaultDomainServices,
  type DefaultMockServicesBundle,
  type DefaultMockServicesOverrides,
  type DomainQueryScope,
  type DomainRepositoryListOptions,
  type DomainRepositoryQueryResult,
  type DomainRepositoryShape,
  type DomainStoredRecord,
} from '../core/domain-services';
import type { DomainModelDef, DomainSeedInput } from '../core/dsl';
import {
  ConflictError,
  DomainServiceError,
  NotFoundError,
  NotNullViolationError,
  UniqueViolationError,
  ValidationError,
  type DomainRepoError,
} from '../core/errors';
import {
  AttachmentIdSchema,
  NonNegativeIntSchema,
  RecordIdSchema,
  type DomainAttachmentInput,
  type DomainAttachmentItem,
  type DomainSession,
  type RecordId as DomainRecordId,
} from '../core/primitives';
import {
  createInMemoryDomainLayer,
  type InMemoryDomainLayerOptions,
  type WorkflowExecutionSummary,
} from '../core/runtime-engine';
import type {
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  CompiledQueryIR,
  DomainBindings,
  QueryPredicateIR,
} from '../core/types';
import { emitAppContract } from './app-contract';
import { emitAuthManifest, type EmittedAuthManifest } from './auth';
import { emitDataQueryManifest, type EmittedDataQueryArtifacts } from './data-query';
import { seedDomainToV2 } from './seed';
import { provisionDomainToV2 } from './v2-db';

export { createInMemoryDomainLayer, type InMemoryDomainLayerOptions };

export type StoryVerificationMode = 'memory' | 'pglite' | 'http';

export type StoryLayerServices =
  | CurrentActor
  | DomainRepository
  | DomainEventBus
  | DomainAuthResolver
  | DefaultDomainServices;

export type StoryPGliteLogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

export type StoryPGliteContainerFactory = (opts: {
  readonly connectionString: string;
  readonly logLevel: StoryPGliteLogLevel;
}) => Promise<IV2NodeTestContainer>;

export type PGliteDomainLayerOptions = {
  readonly seeds?: DomainSeedInput;
  readonly bindings?: DomainBindings;
  readonly pgliteDir?: string;
  readonly connectionString?: string;
  readonly container?: IV2NodeTestContainer;
  readonly containerFactory?: StoryPGliteContainerFactory;
  readonly actor?: DomainSession | null;
  readonly mocks?: DefaultMockServicesOverrides;
  readonly extraLayers?: ReadonlyArray<Layer.Any>;
  readonly clockStart?: Date | number | string;
  readonly logLevel?: StoryPGliteLogLevel;
};

export type PGliteDomainLayerHandle = {
  readonly mode: 'pglite';
  readonly model: DomainModelDef;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly queries: EmittedDataQueryArtifacts;
  readonly authManifest: EmittedAuthManifest;
  readonly commandsTs: string;
  readonly testContainer: IV2NodeTestContainer;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly queryService: DataQueryService;
  readonly recordQueryRepo: ITableRecordQueryRepository;
  readonly mockBundle: DefaultMockServicesBundle;
  readonly repository: DomainRepositoryShape;
  readonly repositoryLayer: Layer.Layer<DomainRepository>;
  readonly layer: Layer.Layer<StoryLayerServices>;
  readonly seed: (
    seeds: DomainSeedInput
  ) => Promise<Readonly<Record<string, Readonly<Record<string, string>>>>>;
  readonly resolveRecordId: (entityName: string, idOrAlias: string) => string;
  readonly recordAlias: (entityName: string, alias: string, realId: string) => void;
  readonly getAliasMap: () => Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly processOutbox: () => Promise<void>;
  readonly dispose: () => Promise<void>;
};

export type HttpFetchHandler = (request: Request) => Promise<Response> | Response;

export type HttpHandlerDomainLayerOptions = {
  readonly baseUrl?: string;
  readonly basePath?: string;
  readonly actor?: DomainSession | null;
  readonly sessionSecret?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly recordEndpointPath?: string;
};

export type HttpStepOutcome<T = unknown> =
  | {
      readonly ok: true;
      readonly status: number;
      readonly data: T;
      readonly hiddenFields: ReadonlyArray<string>;
      readonly emittedEvents: ReadonlyArray<{
        readonly name: string;
        readonly payload: Readonly<Record<string, unknown>>;
      }>;
      readonly workflowsFired: ReadonlyArray<WorkflowExecutionSummary>;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorTag: string;
      readonly message: string;
      readonly error?: Readonly<Record<string, unknown>>;
    };

export type HttpHandlerDomainLayerHandle = {
  readonly mode: 'http';
  readonly baseUrl: string;
  readonly basePath: string;
  readonly fetchHandler: HttpFetchHandler;
  readonly buildAuthHeaders: (
    actor: DomainSession | null | undefined
  ) => Promise<Record<string, string>>;
  readonly visitPage: (
    pageName: string,
    params?: Readonly<Record<string, unknown>>,
    actor?: DomainSession | null
  ) => Promise<HttpStepOutcome<Readonly<Record<string, unknown>>>>;
  readonly executeCommand: (
    commandName: string,
    input?: Readonly<Record<string, unknown>>,
    actor?: DomainSession | null
  ) => Promise<HttpStepOutcome<unknown>>;
  readonly executeQuery: (
    queryName: string,
    params?: Readonly<Record<string, unknown>>,
    actor?: DomainSession | null
  ) => Promise<HttpStepOutcome<ReadonlyArray<Readonly<Record<string, unknown>>>>>;
  readonly fetchRecord?: (
    entityName: string,
    id: string,
    actor?: DomainSession | null
  ) => Promise<HttpStepOutcome<Readonly<Record<string, unknown>>>>;
  readonly layer: Layer.Layer<DomainAuthResolver | DefaultDomainServices>;
};

export type StoryVerificationLayerHandle =
  | {
      readonly mode: 'memory';
      readonly layer: Layer.Layer<StoryLayerServices>;
      readonly dispose?: () => Promise<void>;
    }
  | PGliteDomainLayerHandle
  | HttpHandlerDomainLayerHandle;

// ---------------------------------------------------------------------------
// Internal helpers (zero `as` casts, zero `interface`)
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStringProp(obj: unknown, key: string): string | undefined {
  if (!isPlainRecord(obj)) return undefined;
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function readStringArrayProp(obj: unknown, key: string): ReadonlyArray<string> | undefined {
  if (!isPlainRecord(obj)) return undefined;
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function toOptionalDomainRecordId(value: string | undefined): DomainRecordId | undefined {
  if (!value) return undefined;
  const decoded = Schema.decodeUnknownResult(RecordIdSchema)(value);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
}

function toNonNegativeInt(n: number) {
  return Schema.decodeUnknownSync(NonNegativeIntSchema)(Math.max(0, Math.floor(n)));
}

export function unwrapLinkCellValue(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) => {
      const id = readStringProp(item, 'id');
      return id !== undefined ? id : item;
    });
  }
  const singleId = readStringProp(raw, 'id');
  return singleId !== undefined ? singleId : raw;
}

export function decodeV2RecordFields(
  entity: CompiledEntityIR,
  binding: DomainBindings['entities'][string],
  record: { readonly id: string; readonly fields: Readonly<Record<string, unknown>> }
): Record<string, unknown> {
  const out: Record<string, unknown> = { id: record.id };
  for (const field of entity.fields) {
    const fieldId = binding.fields[field.logicalName];
    if (!fieldId) continue;
    const raw = record.fields[fieldId];
    if (raw === undefined || raw === null) continue;
    out[field.logicalName] = field.type === 'link' ? unwrapLinkCellValue(raw) : raw;
  }
  return out;
}

function toDomainStoredRecord(
  decoded: Readonly<Record<string, unknown>>,
  idStr: string
): DomainStoredRecord {
  const recId = Schema.decodeUnknownSync(RecordIdSchema)(idStr);
  return { ...decoded, id: recId };
}

function extractSeedRefTarget(raw: unknown): string | undefined {
  if (isPlainRecord(raw) && typeof raw.$ref === 'string' && raw.$ref.length > 0) {
    return raw.$ref;
  }
  if (typeof raw === 'string' && raw.startsWith('$') && raw.length > 1) {
    return raw.slice(1);
  }
  return undefined;
}

function resolveRefValueForTarget(
  raw: unknown,
  targetEntity: string | undefined,
  resolveAlias: (entityName: string, key: string) => string
): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) => resolveRefValueForTarget(item, targetEntity, resolveAlias));
  }
  const refKey = extractSeedRefTarget(raw);
  if (refKey && targetEntity) {
    return resolveAlias(targetEntity, refKey);
  }
  if (typeof raw === 'string' && targetEntity) {
    return resolveAlias(targetEntity, raw);
  }
  if (isPlainRecord(raw) && typeof raw.id === 'string' && targetEntity) {
    return { ...raw, id: resolveAlias(targetEntity, raw.id) };
  }
  return raw;
}

function encodeSingleFieldValue(
  field: CompiledFieldIR,
  raw: unknown,
  resolveAlias: (entityName: string, key: string) => string
): unknown {
  if (raw === undefined || raw === null) return raw;
  if (field.type === 'link') {
    const resolved = resolveRefValueForTarget(raw, field.link?.targetEntity, resolveAlias);
    if (Array.isArray(resolved)) {
      return resolved.map((item) => (typeof item === 'string' ? { id: item } : item));
    }
    return typeof resolved === 'string' ? { id: resolved } : resolved;
  }
  if (raw instanceof Date) return raw.toISOString();
  return raw;
}

export function encodeDomainFieldsForV2(
  entity: CompiledEntityIR,
  binding: DomainBindings['entities'][string],
  input: Readonly<Record<string, unknown>>,
  options?: {
    readonly includeNull?: boolean;
    readonly resolveAlias?: (entityName: string, key: string) => string;
  }
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const resolveAlias = options?.resolveAlias ?? ((_ent: string, key: string) => key);
  for (const field of entity.fields) {
    if (field.type === 'formula' || field.type === 'rollup' || field.type === 'lookup') continue;
    if (!(field.logicalName in input)) continue;
    const val = input[field.logicalName];
    if (val === undefined) continue;
    if (val === null && !options?.includeNull) continue;
    const fieldId = binding.fields[field.logicalName];
    if (!fieldId) continue;
    fields[fieldId] = encodeSingleFieldValue(field, val, resolveAlias);
  }
  return fields;
}

function mapV2ErrorToRepoError(
  err: { readonly code?: string; readonly message: string; readonly tags?: ReadonlyArray<string> },
  ctx?: { readonly entity?: string; readonly recordId?: string }
): DomainRepoError {
  const code = err.code ?? '';
  const tags = err.tags ?? [];
  const entity = ctx?.entity;
  const recordId = toOptionalDomainRecordId(ctx?.recordId);
  if (code.includes('unique') || err.message.toLowerCase().includes('unique')) {
    return new UniqueViolationError({
      message: err.message,
      ...(entity ? { entity } : {}),
    });
  }
  if (code.includes('not_null') || err.message.toLowerCase().includes('cannot be empty')) {
    return new NotNullViolationError({
      message: err.message,
      ...(entity ? { entity } : {}),
    });
  }
  if (tags.includes('not-found') || code.includes('not_found')) {
    return new NotFoundError({
      message: err.message,
      ...(entity ? { entity } : {}),
      ...(recordId ? { recordId } : {}),
    });
  }
  if (tags.includes('conflict') || code.includes('conflict')) {
    return new ConflictError({
      message: err.message,
      ...(entity ? { entity } : {}),
      ...(recordId ? { recordId } : {}),
    });
  }
  return new ValidationError({
    message: err.message,
    ...(entity ? { field: entity } : {}),
  });
}

function matchesQueryPredicate(
  record: Readonly<Record<string, unknown>>,
  pred: QueryPredicateIR
): boolean {
  const actual = record[pred.field];
  switch (pred.operator) {
    case 'is':
      return actual === pred.value;
    case 'isNot':
      return actual !== pred.value;
    case 'isAnyOf':
      return Array.isArray(pred.value) && pred.value.includes(actual);
    case 'isNoneOf':
      return Array.isArray(pred.value) && !pred.value.includes(actual);
    case 'isEmpty':
      return actual === null || actual === undefined || actual === '';
    case 'isNotEmpty':
      return actual !== null && actual !== undefined && actual !== '';
    case 'isGreater':
      return typeof actual === 'number' && typeof pred.value === 'number' && actual > pred.value;
    case 'isLess':
      return typeof actual === 'number' && typeof pred.value === 'number' && actual < pred.value;
    case 'isGreaterEqual':
      return typeof actual === 'number' && typeof pred.value === 'number' && actual >= pred.value;
    case 'isLessEqual':
      return typeof actual === 'number' && typeof pred.value === 'number' && actual <= pred.value;
    case 'contains':
      return (
        typeof actual === 'string' && typeof pred.value === 'string' && actual.includes(pred.value)
      );
    case 'doesNotContain':
      return (
        typeof actual === 'string' && typeof pred.value === 'string' && !actual.includes(pred.value)
      );
  }
}

function mergeExtraStoryLayers(
  base: Layer.Layer<StoryLayerServices>,
  extras: ReadonlyArray<Layer.Any>
): Layer.Layer<StoryLayerServices>;
function mergeExtraStoryLayers(
  base: Layer.Layer<StoryLayerServices>,
  extras: ReadonlyArray<object>
): Layer.Layer<StoryLayerServices> {
  let combined = base;
  for (const extra of extras) {
    combined = Reflect.apply(Layer.merge, Layer, [combined, extra]);
  }
  return combined;
}

// ---------------------------------------------------------------------------
// PGlite Real DB Domain Layer
// ---------------------------------------------------------------------------

function buildScopedDataQueryDefInput(params: {
  readonly baseDef: unknown;
  readonly bindings: DomainBindings;
  readonly scope: DomainQueryScope | undefined;
  readonly resolveAlias: (entityName: string, key: string) => string;
  readonly entityByName: ReadonlyMap<string, CompiledEntityIR>;
}): unknown {
  const { baseDef, bindings, scope, resolveAlias, entityByName } = params;
  const scopeWhere = scope?.where;
  if (!scope || !scopeWhere || scopeWhere.length === 0 || !isPlainRecord(baseDef)) {
    return baseDef;
  }
  const scopeLeaves: Array<Readonly<Record<string, unknown>>> = [];
  for (const pred of scopeWhere) {
    const binding = bindings.entities[pred.entity];
    const fieldId = binding?.fields[pred.field];
    if (!fieldId) continue;
    const ent = entityByName.get(pred.entity);
    const fieldIr = ent?.fields.find((f) => f.logicalName === pred.field);
    const targetEntity =
      fieldIr?.link?.targetEntity ?? (pred.field === 'id' ? pred.entity : undefined);
    const resolvedValue =
      pred.operator === 'isEmpty' || pred.operator === 'isNotEmpty'
        ? null
        : resolveRefValueForTarget(pred.value, targetEntity, resolveAlias);
    scopeLeaves.push({
      fieldId,
      operator: pred.operator,
      value: resolvedValue ?? null,
    });
  }
  if (scopeLeaves.length === 0) return baseDef;
  const scopeGroup: Readonly<Record<string, unknown>> =
    scopeLeaves.length === 1
      ? scopeLeaves[0]!
      : { conjunction: scope.conjunction, items: scopeLeaves };
  const existingFilter = baseDef.filter;
  const mergedFilter = isPlainRecord(existingFilter)
    ? { conjunction: 'and', items: [existingFilter, scopeGroup] }
    : scopeGroup;
  return { ...baseDef, filter: mergedFilter };
}

function unwrapDataQueryRowLinks(
  row: Readonly<Record<string, unknown>>,
  linkAliases: ReadonlySet<string>
): Readonly<Record<string, unknown>> {
  if (linkAliases.size === 0) return row;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    next[k] = linkAliases.has(k) ? unwrapLinkCellValue(v) : v;
  }
  return next;
}

async function importOptionalPGliteModule<T>(
  packageName: string,
  capability: string,
  loader: () => Promise<T>
): Promise<T> {
  try {
    return await loader();
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new DomainServiceError(
      {
        service: 'pglite',
        message:
          `PGlite verification requires optional package '${packageName}' (${capability}), ` +
          `which is not available in this environment. Install/build the workspace dependencies, ` +
          `pass options.container / options.containerFactory, or run stories with mode: 'memory'. ` +
          `Underlying error: ${detail}`,
      },
      { cause }
    );
  }
}

async function loadV2NodeTestContainerFactory() {
  const mod = await importOptionalPGliteModule(
    '@teable/v2-container-node-test',
    'embedded PGlite container',
    () => import('@teable/v2-container-node-test')
  );
  if (typeof mod.createV2NodeTestContainer !== 'function') {
    throw new DomainServiceError({
      service: 'pglite',
      message:
        "Optional package '@teable/v2-container-node-test' does not export createV2NodeTestContainer(). " +
        "Build '@teable/v2-container-node-test' or pass options.container / options.containerFactory.",
    });
  }
  return mod.createV2NodeTestContainer;
}

async function loadPostgresDataQueryExecutorClass() {
  const mod = await importOptionalPGliteModule(
    '@teable/v2-adapter-table-repository-postgres',
    'PostgresDataQueryExecutor',
    () => import('@teable/v2-adapter-table-repository-postgres')
  );
  if (typeof mod.PostgresDataQueryExecutor !== 'function') {
    throw new DomainServiceError({
      service: 'pglite',
      message:
        "Optional package '@teable/v2-adapter-table-repository-postgres' does not export PostgresDataQueryExecutor. " +
        "Build '@teable/v2-adapter-table-repository-postgres' before running PGlite stories.",
    });
  }
  return mod.PostgresDataQueryExecutor;
}

export async function createPGliteDomainLayer(
  model: DomainModelDef,
  options: PGliteDomainLayerOptions = {}
): Promise<PGliteDomainLayerHandle> {
  const ir = compileDomainSync(model);
  const connectionString =
    options.connectionString ??
    (options.pgliteDir ? `pglite://${resolve(options.pgliteDir)}` : 'memory://');
  const logLevel: StoryPGliteLogLevel = options.logLevel ?? 'silent';

  const testContainer =
    options.container ??
    (options.containerFactory
      ? await options.containerFactory({ connectionString, logLevel })
      : await (
          await loadV2NodeTestContainerFactory()
        )({
          connectionString,
          logLevel,
        }));

  const PostgresDataQueryExecutor = await loadPostgresDataQueryExecutorClass();
  const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
  const recordQueryRepo = testContainer.container.resolve<ITableRecordQueryRepository>(
    v2CoreTokens.tableRecordQueryRepository
  );
  const context: IExecutionContext = {
    actorId: ActorId.create('system')._unsafeUnwrap(),
    operationAttribution: startOperationAttribution(),
  };
  // each repository write is a command of its own
  const commandContext = (): IExecutionContext => ({
    ...context,
    operationAttribution: startOperationAttribution(),
  });
  const queryService = new DataQueryService(
    testContainer.tableRepository,
    new RecordQueryPluginRunner([], new NoopLogger()),
    new PostgresDataQueryExecutor(testContainer.dataDb)
  );

  const bindings =
    options.bindings ??
    (
      await provisionDomainToV2({
        ir,
        baseId: testContainer.baseId.toString(),
        commandBus,
        context,
      })
    ).bindings;
  const queries = emitDataQueryManifest(ir, bindings);
  const authManifest = emitAuthManifest(ir, bindings);
  const contract = emitAppContract(ir, bindings);

  const entityByName = new Map(ir.entities.map((e) => [e.name, e] as const));
  const queryIrByName = new Map(ir.queries.map((q) => [q.name, q] as const));
  const aliasByEntity = new Map<string, Map<string, string>>();
  const tableCache = new Map<string, Table>();

  const getEntityAliasMap = (entityName: string): Map<string, string> => {
    let map = aliasByEntity.get(entityName);
    if (!map) {
      map = new Map<string, string>();
      aliasByEntity.set(entityName, map);
    }
    return map;
  };

  const recordAlias = (entityName: string, alias: string, realId: string): void => {
    const clean = alias.startsWith('$') && alias.length > 1 ? alias.slice(1) : alias;
    getEntityAliasMap(entityName).set(clean, realId);
  };

  const resolveRecordId = (entityName: string, idOrAlias: string): string => {
    const map = aliasByEntity.get(entityName);
    if (!map) {
      return idOrAlias.startsWith('$') && idOrAlias.length > 1 ? idOrAlias.slice(1) : idOrAlias;
    }
    if (map.has(idOrAlias)) return map.get(idOrAlias)!;
    if (idOrAlias.startsWith('$') && idOrAlias.length > 1) {
      const stripped = idOrAlias.slice(1);
      if (map.has(stripped)) return map.get(stripped)!;
    }
    return idOrAlias;
  };

  const resolveAnyEntityAlias = (key: string): string => {
    const clean = key.startsWith('$') && key.length > 1 ? key.slice(1) : key;
    for (const map of aliasByEntity.values()) {
      const hit = map.get(clean) ?? map.get(key);
      if (hit) return hit;
    }
    return clean;
  };

  const resolveTable = async (entityName: string): Promise<Table | undefined> => {
    const cached = tableCache.get(entityName);
    if (cached) return cached;
    const binding = bindings.entities[entityName];
    if (!binding) return undefined;
    const tableIdRes = TableId.create(binding.tableId);
    if (tableIdRes.isErr()) return undefined;
    const found = await testContainer.tableRepository.findOne(
      context,
      TableByIdSpec.create(tableIdRes.value)
    );
    if (found.isErr()) return undefined;
    tableCache.set(entityName, found.value);
    return found.value;
  };

  const seedFn = async (
    seeds: DomainSeedInput
  ): Promise<Readonly<Record<string, Readonly<Record<string, string>>>>> => {
    const seeded = await seedDomainToV2({
      ir,
      bindings,
      seeds,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
    });
    for (const [entName, mapObj] of Object.entries(seeded.recordIdsByEntity)) {
      for (const [alias, realId] of Object.entries(mapObj)) {
        recordAlias(entName, alias, realId);
      }
    }
    return seeded.recordIdsByEntity;
  };

  if (options.seeds) {
    await seedFn(options.seeds);
  }

  const loadRecordEffect = (
    entityName: string,
    id: DomainRecordId | string
  ): Effect.Effect<DomainStoredRecord | undefined, DomainRepoError> =>
    Effect.tryPromise({
      try: async () => {
        const entity = entityByName.get(entityName);
        const binding = bindings.entities[entityName];
        if (!entity || !binding) return undefined;
        const resolvedId = resolveRecordId(entityName, String(id));
        const recIdRes = RecordId.create(resolvedId);
        if (recIdRes.isErr()) return undefined;
        const table = await resolveTable(entityName);
        if (!table) return undefined;
        const found = await recordQueryRepo.findOne(context, table, recIdRes.value, {
          mode: 'computed',
        });
        if (found.isErr()) return undefined;
        const decoded = decodeV2RecordFields(entity, binding, found.value);
        return toDomainStoredRecord(decoded, found.value.id);
      },
      catch: (err) =>
        new ValidationError({
          message: err instanceof Error ? err.message : String(err),
          field: entityName,
        }),
    });

  const attachmentSeqRef = await Effect.runPromise(Ref.make(1));

  const repository: DomainRepositoryShape = {
    load: (entityName, id) => loadRecordEffect(entityName, id),

    list: (entityName, opts?: DomainRepositoryListOptions) =>
      Effect.tryPromise({
        try: async () => {
          const entity = entityByName.get(entityName);
          const binding = bindings.entities[entityName];
          if (!entity || !binding) return [];
          const table = await resolveTable(entityName);
          if (!table) return [];
          const res = await recordQueryRepo.find(context, table, undefined, { mode: 'computed' });
          if (res.isErr()) {
            throw mapV2ErrorToRepoError(res.error, { entity: entityName });
          }
          let rows: DomainStoredRecord[] = res.value.records.map((rec) =>
            toDomainStoredRecord(decodeV2RecordFields(entity, binding, rec), rec.id)
          );
          if (opts?.where && opts.where.length > 0) {
            rows = rows.filter((row) => opts.where!.every((p) => matchesQueryPredicate(row, p)));
          }
          const offset = opts?.offset ?? 0;
          const sliced =
            opts?.limit !== undefined
              ? rows.slice(offset, offset + opts.limit)
              : rows.slice(offset);
          return sliced;
        },
        catch: (err) =>
          err instanceof ValidationError ||
          err instanceof ConflictError ||
          err instanceof UniqueViolationError ||
          err instanceof NotNullViolationError ||
          err instanceof NotFoundError
            ? err
            : new ValidationError({
                message: err instanceof Error ? err.message : String(err),
                field: entityName,
              }),
      }),

    query: (
      queryIr: CompiledQueryIR,
      params: Readonly<Record<string, unknown>> = {},
      scope?: DomainQueryScope
    ): Effect.Effect<DomainRepositoryQueryResult, DomainRepoError> =>
      Effect.tryPromise({
        try: async () => {
          const baseDef = queries.definitions[queryIr.name];
          if (!baseDef) {
            throw new NotFoundError({ message: `Query definition '${queryIr.name}' not found` });
          }
          const scopedDefInput = buildScopedDataQueryDefInput({
            baseDef,
            bindings,
            scope,
            resolveAlias: resolveRecordId,
            entityByName,
          });
          const defRes = DataQueryDefinition.create(scopedDefInput);
          if (defRes.isErr()) {
            throw mapV2ErrorToRepoError(defRes.error, { entity: queryIr.fromEntity });
          }

          const rootEntity = entityByName.get(queryIr.fromEntity);
          const resolvedParams: Record<string, unknown> = {};
          for (const [paramName, rawVal] of Object.entries(params)) {
            if (rawVal === undefined) continue;
            const pred = queryIr.where.find((w) => w.paramName === paramName);
            const predEntity = pred ? entityByName.get(pred.entity) : rootEntity;
            const predField =
              pred && predEntity
                ? predEntity.fields.find((f) => f.logicalName === pred.field)
                : undefined;
            const targetEntity =
              predField?.link?.targetEntity ?? (pred?.field === 'id' ? pred.entity : undefined);
            const refKey = extractSeedRefTarget(rawVal);
            if (refKey) {
              resolvedParams[paramName] = targetEntity
                ? resolveRecordId(targetEntity, refKey)
                : resolveAnyEntityAlias(refKey);
            } else if (typeof rawVal === 'string' && targetEntity) {
              resolvedParams[paramName] = resolveRecordId(targetEntity, rawVal);
            } else {
              resolvedParams[paramName] = rawVal;
            }
          }

          const execRes = await queryService.execute(context, defRes.value, {
            parameters: resolvedParams,
          });
          if (execRes.isErr()) {
            throw mapV2ErrorToRepoError(execRes.error, { entity: queryIr.fromEntity });
          }

          const effectiveIr = queryIrByName.get(queryIr.name) ?? queryIr;
          const linkAliases = new Set<string>();
          for (const sel of effectiveIr.select) {
            const selEnt = entityByName.get(sel.entity);
            const selField = selEnt?.fields.find((f) => f.logicalName === sel.field);
            if (selField?.type === 'link') {
              linkAliases.add(sel.alias);
            }
          }
          const rows = execRes.value.rows.map((r) => unwrapDataQueryRowLinks(r, linkAliases));
          const page = execRes.value.page;
          const total =
            page && 'total' in page && typeof page.total === 'number' ? page.total : rows.length;
          return { rows, total };
        },
        catch: (err) =>
          err instanceof ValidationError ||
          err instanceof ConflictError ||
          err instanceof UniqueViolationError ||
          err instanceof NotNullViolationError ||
          err instanceof NotFoundError
            ? err
            : new ValidationError({
                message: err instanceof Error ? err.message : String(err),
                field: queryIr.fromEntity,
              }),
      }),

    insert: (entityName, data) =>
      Effect.tryPromise({
        try: async () => {
          const entity = entityByName.get(entityName);
          const binding = bindings.entities[entityName];
          if (!entity || !binding) {
            throw new NotFoundError({
              message: `Entity '${entityName}' not found`,
              entity: entityName,
            });
          }
          const explicitAlias =
            typeof data.$id === 'string' && data.$id.length > 0
              ? data.$id
              : typeof data.id === 'string' && data.id.length > 0 && !data.id.startsWith('rec')
                ? data.id
                : undefined;

          const fields = encodeDomainFieldsForV2(entity, binding, data, {
            resolveAlias: resolveRecordId,
          });
          const cmdRes = CreateRecordCommand.create({
            tableId: binding.tableId,
            fieldKeyType: 'id',
            fields,
          });
          if (cmdRes.isErr()) {
            throw mapV2ErrorToRepoError(cmdRes.error, { entity: entityName });
          }
          const execRes = await commandBus.execute<
            CreateRecordCommand,
            { readonly record: { id(): { toString(): string } } }
          >(commandContext(), cmdRes.value);
          if (execRes.isErr()) {
            throw mapV2ErrorToRepoError(execRes.error, { entity: entityName });
          }
          const createdId = execRes.value.record.id().toString();
          await testContainer.processOutbox();
          if (explicitAlias) {
            recordAlias(entityName, explicitAlias, createdId);
          }

          const loaded = await Effect.runPromise(loadRecordEffect(entityName, createdId));
          if (loaded) return loaded;
          return toDomainStoredRecord({ ...data, id: createdId }, createdId);
        },
        catch: (err) =>
          err instanceof ValidationError ||
          err instanceof ConflictError ||
          err instanceof UniqueViolationError ||
          err instanceof NotNullViolationError ||
          err instanceof NotFoundError
            ? err
            : new ValidationError({
                message: err instanceof Error ? err.message : String(err),
                field: entityName,
              }),
      }),

    patch: (entityName, id, patchData) =>
      Effect.tryPromise({
        try: async () => {
          const entity = entityByName.get(entityName);
          const binding = bindings.entities[entityName];
          if (!entity || !binding) {
            throw new NotFoundError({
              message: `Entity '${entityName}' not found`,
              entity: entityName,
            });
          }
          const realId = resolveRecordId(entityName, String(id));
          const fields = encodeDomainFieldsForV2(entity, binding, patchData, {
            includeNull: true,
            resolveAlias: resolveRecordId,
          });
          if (Object.keys(fields).length > 0) {
            const cmdRes = UpdateRecordCommand.create({
              tableId: binding.tableId,
              recordId: realId,
              fieldKeyType: 'id',
              fields,
            });
            if (cmdRes.isErr()) {
              throw mapV2ErrorToRepoError(cmdRes.error, { entity: entityName, recordId: realId });
            }
            const execRes = await commandBus.execute(commandContext(), cmdRes.value);
            if (execRes.isErr()) {
              throw mapV2ErrorToRepoError(execRes.error, { entity: entityName, recordId: realId });
            }
            await testContainer.processOutbox();
          }
          const reloaded = await Effect.runPromise(loadRecordEffect(entityName, realId));
          if (!reloaded) {
            throw new NotFoundError({
              message: `${entityName} '${realId}' not found`,
              entity: entityName,
              recordId: toOptionalDomainRecordId(realId),
            });
          }
          return reloaded;
        },
        catch: (err) =>
          err instanceof ValidationError ||
          err instanceof ConflictError ||
          err instanceof UniqueViolationError ||
          err instanceof NotNullViolationError ||
          err instanceof NotFoundError
            ? err
            : new ValidationError({
                message: err instanceof Error ? err.message : String(err),
                field: entityName,
              }),
      }),

    remove: (entityName, id) =>
      Effect.tryPromise({
        try: async () => {
          const binding = bindings.entities[entityName];
          if (!binding) {
            throw new NotFoundError({
              message: `Entity '${entityName}' not found`,
              entity: entityName,
            });
          }
          const realId = resolveRecordId(entityName, String(id));
          const cmdRes = DeleteRecordsCommand.create({
            tableId: binding.tableId,
            recordIds: [realId],
          });
          if (cmdRes.isErr()) {
            throw mapV2ErrorToRepoError(cmdRes.error, { entity: entityName, recordId: realId });
          }
          const execRes = await commandBus.execute(commandContext(), cmdRes.value);
          if (execRes.isErr()) {
            throw mapV2ErrorToRepoError(execRes.error, { entity: entityName, recordId: realId });
          }
          await testContainer.processOutbox();
        },
        catch: (err) =>
          err instanceof ValidationError ||
          err instanceof ConflictError ||
          err instanceof UniqueViolationError ||
          err instanceof NotNullViolationError ||
          err instanceof NotFoundError
            ? err
            : new ValidationError({
                message: err instanceof Error ? err.message : String(err),
                field: entityName,
              }),
      }),

    uploadAttachment: (
      input: DomainAttachmentInput
    ): Effect.Effect<DomainAttachmentItem, DomainRepoError> =>
      Effect.gen(function* () {
        const n = yield* Ref.getAndUpdate(attachmentSeqRef, (cur) => cur + 1);
        const id = input.id ?? Schema.decodeUnknownSync(AttachmentIdSchema)(`att_${n}`);
        const path = input.path ?? `/attachments/${id}/${input.name}`;
        return {
          id,
          name: input.name,
          path,
          token: input.token,
          size: input.size ?? toNonNegativeInt(0),
          mimetype:
            input.mimetype ??
            Schema.decodeUnknownSync(Schema.NonEmptyString)('application/octet-stream'),
          presignedUrl: `https://attachments.local${path}`,
        };
      }),
  };

  const actorSession = options.actor ?? null;
  const mockOverrides: DefaultMockServicesOverrides = options.mocks
    ? {
        ...options.mocks,
        ...(options.clockStart !== undefined ? { clockStart: options.clockStart } : {}),
      }
    : options.clockStart !== undefined
      ? { clockStart: options.clockStart }
      : {};
  const mockBundle = buildDefaultMockServicesLayer(mockOverrides);
  const repositoryLayer = Layer.succeed(DomainRepository, repository);

  const baseLayer: Layer.Layer<StoryLayerServices> = Layer.mergeAll(
    CurrentActor.live(actorSession),
    repositoryLayer,
    makeInMemoryEventBusLayer(),
    DomainAuthResolver.mock(actorSession),
    mockBundle.layer
  );

  const layer =
    options.extraLayers && options.extraLayers.length > 0
      ? mergeExtraStoryLayers(baseLayer, options.extraLayers)
      : baseLayer;

  return {
    mode: 'pglite',
    model,
    ir,
    bindings,
    queries,
    authManifest,
    commandsTs: contract.commandsTs,
    testContainer,
    commandBus,
    context,
    queryService,
    recordQueryRepo,
    mockBundle,
    repository,
    repositoryLayer,
    layer,
    seed: seedFn,
    resolveRecordId,
    recordAlias,
    getAliasMap: () =>
      Object.fromEntries(
        Array.from(aliasByEntity.entries()).map(([k, v]) => [k, Object.fromEntries(v.entries())])
      ),
    processOutbox: async () => {
      await testContainer.processOutbox();
    },
    dispose: () => testContainer.dispose(),
  };
}

// ---------------------------------------------------------------------------
// HTTP Fetch Handler Domain Layer (Standalone / NSH / Custom Fetch)
// ---------------------------------------------------------------------------

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signStoryHmacSha256(secret: string, input: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new Uint8Array(encoder.encode(input)));
  return encodeBase64Url(new Uint8Array(sigBuf));
}

export async function signStorySessionJwt(
  session: DomainSession,
  secret: string,
  ttlSeconds = 3600
): Promise<string> {
  const encoder = new TextEncoder();
  const header = encodeBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = encodeBase64Url(
    encoder.encode(
      JSON.stringify({
        sub: session.userId,
        userId: session.userId,
        roles: session.roles,
        ...(session.email ? { email: session.email } : {}),
        ...(session.profile ? { profile: session.profile } : {}),
        exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      })
    )
  );
  const unsigned = `${header}.${payload}`;
  const sig = await signStoryHmacSha256(secret, unsigned);
  return `${unsigned}.${sig}`;
}

async function signStoryVerifiedSessionHeader(
  token: string,
  session: DomainSession,
  secret: string
): Promise<string> {
  const encoder = new TextEncoder();
  const expMs = Date.now() + 30_000;
  const payloadB64 = encodeBase64Url(
    encoder.encode(
      JSON.stringify({
        user: {
          id: session.userId,
          email: session.email ?? '',
          ...(session.profile ? { profile: session.profile } : {}),
        },
        session: {
          sessionId: `sess_${session.userId}`,
          expiresTime: expMs,
        },
      })
    )
  );
  const sigB64 = await signStoryHmacSha256(secret, `${token}.${expMs}.${payloadB64}`);
  return `${expMs}.${payloadB64}.${sigB64}`;
}

function appendSearchParams(url: URL, params: Readonly<Record<string, unknown>> | undefined): void {
  if (!params) return;
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item !== undefined && item !== null) {
          url.searchParams.append(key, String(item));
        }
      }
      continue;
    }
    url.searchParams.set(key, typeof val === 'object' ? JSON.stringify(val) : String(val));
  }
}

function fallbackTagForHttpStatus(status: number): string {
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  if (status === 404) return 'NotFound';
  if (status === 409) return 'Conflict';
  if (status === 422) return 'ValidationError';
  if (status === 400) return 'ValidationError';
  return 'HttpStatusError';
}

function extractHttpErrorOutcome(
  status: number,
  body: unknown
): {
  readonly ok: false;
  readonly status: number;
  readonly errorTag: string;
  readonly message: string;
  readonly error?: Readonly<Record<string, unknown>>;
} {
  const nestedError = isPlainRecord(body) && isPlainRecord(body.error) ? body.error : undefined;
  const errorTag =
    readStringProp(nestedError, '_tag') ??
    readStringProp(body, 'errorTag') ??
    readStringProp(body, '_tag') ??
    fallbackTagForHttpStatus(status);
  const message =
    readStringProp(nestedError, 'message') ??
    readStringProp(body, 'message') ??
    `${errorTag} (HTTP ${status})`;
  return {
    ok: false,
    status,
    errorTag,
    message,
    ...(nestedError ? { error: nestedError } : {}),
  };
}

function parseRowsArray(raw: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> {
  if (!Array.isArray(raw)) return [];
  const rows: Array<Readonly<Record<string, unknown>>> = [];
  for (const item of raw) {
    if (isPlainRecord(item)) rows.push(item);
  }
  return rows;
}

function normalizeHttpPagePayload(rawData: unknown): {
  readonly data: Readonly<Record<string, unknown>>;
  readonly hiddenFields: ReadonlyArray<string>;
} {
  if (!isPlainRecord(rawData)) return { data: {}, hiddenFields: [] };
  const nestedData = isPlainRecord(rawData.data) ? rawData.data : rawData;
  const hiddenSet = new Set<string>(readStringArrayProp(rawData, 'hiddenFields') ?? []);
  const normalized: Record<string, unknown> = {};
  for (const [alias, entry] of Object.entries(nestedData)) {
    if (Array.isArray(entry)) {
      const rows = parseRowsArray(entry);
      normalized[alias] = { query: alias, rows, total: rows.length, hiddenFields: [] };
    } else if (isPlainRecord(entry)) {
      const entryHidden = readStringArrayProp(entry, 'hiddenFields') ?? [];
      for (const h of entryHidden) hiddenSet.add(h);
      const rows = parseRowsArray(entry.rows);
      normalized[alias] = {
        ...entry,
        rows,
        total: typeof entry.total === 'number' ? entry.total : rows.length,
        hiddenFields: entryHidden,
      };
    } else {
      normalized[alias] = entry;
    }
  }
  return {
    data: { ...rawData, data: normalized },
    hiddenFields: Array.from(hiddenSet),
  };
}

function normalizeHttpEmittedEvents(raw: unknown): ReadonlyArray<{
  readonly name: string;
  readonly payload: Readonly<Record<string, unknown>>;
}> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{
    readonly name: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }> = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const name = readStringProp(item, 'name');
    if (!name) continue;
    const payload = isPlainRecord(item.payload) ? item.payload : {};
    out.push({ name, payload });
  }
  return out;
}

function resolveDefaultHttpSessionSecret(explicitSecret: string | undefined): string {
  return (
    explicitSecret ??
    process.env.TEABLE_APP_TOKEN ??
    process.env.TEABLE_API_TOKEN ??
    process.env.APP_SESSION_SECRET ??
    process.env.TEABLE_TOKEN ??
    'teable-story-http-test-secret'
  );
}

export function createHttpHandlerDomainLayer(
  fetchHandler: HttpFetchHandler,
  options: HttpHandlerDomainLayerOptions = {}
): HttpHandlerDomainLayerHandle {
  const baseUrl = (options.baseUrl ?? 'http://127.0.0.1').replace(/\/+$/, '');
  const trimmedBasePath = (options.basePath ?? '/api/domain').trim().replace(/\/+$/, '');
  const basePath = trimmedBasePath || '/api/domain';
  const sessionSecret = resolveDefaultHttpSessionSecret(options.sessionSecret);

  const buildAuthHeaders = async (
    actor: DomainSession | null | undefined
  ): Promise<Record<string, string>> => {
    const resolvedActor = actor === undefined ? (options.actor ?? null) : actor;
    const headers: Record<string, string> = options.headers ? { ...options.headers } : {};
    if (!resolvedActor) {
      return headers;
    }
    const jwt = await signStorySessionJwt(resolvedActor, sessionSecret);
    headers.cookie = headers.cookie
      ? `${headers.cookie}; app_session=${encodeURIComponent(jwt)}`
      : `app_session=${encodeURIComponent(jwt)}`;
    headers.authorization = `Bearer ${jwt}`;
    const platformToken = (
      process.env.TEABLE_APP_TOKEN ??
      process.env.TEABLE_API_TOKEN ??
      ''
    ).trim();
    if (platformToken.length > 0) {
      headers['x-teable-verified-session'] = await signStoryVerifiedSessionHeader(
        jwt,
        resolvedActor,
        platformToken
      );
    }
    return headers;
  };

  const executeJsonRequest = async (
    request: Request
  ): Promise<{ readonly response: Response; readonly json: unknown }> => {
    const response = await fetchHandler(request);
    const json = await response.json().catch(() => null);
    return { response, json };
  };

  const visitPage: HttpHandlerDomainLayerHandle['visitPage'] = async (pageName, params, actor) => {
    const url = new URL(`${baseUrl}${basePath}/page/${encodeURIComponent(pageName)}`);
    appendSearchParams(url, params);
    const headers = await buildAuthHeaders(actor);
    const { response, json } = await executeJsonRequest(
      new Request(url.toString(), { method: 'GET', headers })
    );
    if (!response.ok || (isPlainRecord(json) && json.ok === false)) {
      return extractHttpErrorOutcome(response.status, json);
    }
    const rawData = isPlainRecord(json) && 'data' in json ? json.data : json;
    const normalized = normalizeHttpPagePayload(rawData);
    return {
      ok: true,
      status: response.status,
      data: normalized.data,
      hiddenFields: normalized.hiddenFields,
      emittedEvents: [],
      workflowsFired: [],
    };
  };

  const executeQuery: HttpHandlerDomainLayerHandle['executeQuery'] = async (
    queryName,
    params,
    actor
  ) => {
    const url = new URL(`${baseUrl}${basePath}/query/${encodeURIComponent(queryName)}`);
    appendSearchParams(url, params);
    const headers = await buildAuthHeaders(actor);
    const { response, json } = await executeJsonRequest(
      new Request(url.toString(), { method: 'GET', headers })
    );
    if (!response.ok || (isPlainRecord(json) && json.ok === false)) {
      return extractHttpErrorOutcome(response.status, json);
    }
    let rows: ReadonlyArray<Readonly<Record<string, unknown>>> = [];
    let hiddenFields: ReadonlyArray<string> = [];
    if (Array.isArray(json)) {
      rows = parseRowsArray(json);
    } else if (isPlainRecord(json)) {
      hiddenFields = readStringArrayProp(json, 'hiddenFields') ?? [];
      if (Array.isArray(json.data)) {
        rows = parseRowsArray(json.data);
      } else if (isPlainRecord(json.data)) {
        rows = parseRowsArray(json.data.rows);
        if (hiddenFields.length === 0) {
          hiddenFields = readStringArrayProp(json.data, 'hiddenFields') ?? [];
        }
      } else if (Array.isArray(json.rows)) {
        rows = parseRowsArray(json.rows);
      }
    }
    return {
      ok: true,
      status: response.status,
      data: rows,
      hiddenFields,
      emittedEvents: [],
      workflowsFired: [],
    };
  };

  const executeCommand: HttpHandlerDomainLayerHandle['executeCommand'] = async (
    commandName,
    input = {},
    actor
  ) => {
    const url = new URL(`${baseUrl}${basePath}/command/${encodeURIComponent(commandName)}`);
    const headers = await buildAuthHeaders(actor);
    headers['content-type'] = 'application/json';
    const { response, json } = await executeJsonRequest(
      new Request(url.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
      })
    );
    if (!response.ok || (isPlainRecord(json) && json.ok === false)) {
      return extractHttpErrorOutcome(response.status, json);
    }
    const data = isPlainRecord(json) && 'data' in json ? json.data : json;
    const hiddenFields = isPlainRecord(json)
      ? (readStringArrayProp(json, 'hiddenFields') ?? [])
      : [];
    const emittedEvents = isPlainRecord(json) ? normalizeHttpEmittedEvents(json.emittedEvents) : [];
    return {
      ok: true,
      status: response.status,
      data,
      hiddenFields,
      emittedEvents,
      workflowsFired: [],
    };
  };

  const fetchRecord: HttpHandlerDomainLayerHandle['fetchRecord'] = async (
    entityName,
    id,
    actor
  ) => {
    const recBase = options.recordEndpointPath ?? `${basePath}/record`;
    const url = new URL(
      `${baseUrl}${recBase}/${encodeURIComponent(entityName)}/${encodeURIComponent(id)}`
    );
    const headers = await buildAuthHeaders(actor);
    const { response, json } = await executeJsonRequest(
      new Request(url.toString(), { method: 'GET', headers })
    );
    if (!response.ok || (isPlainRecord(json) && json.ok === false)) {
      return extractHttpErrorOutcome(response.status, json);
    }
    const rawData = isPlainRecord(json) && 'data' in json ? json.data : json;
    const rec = isPlainRecord(rawData) ? rawData : {};
    return {
      ok: true,
      status: response.status,
      data: rec,
      hiddenFields: [],
      emittedEvents: [],
      workflowsFired: [],
    };
  };

  const mockBundle = buildDefaultMockServicesLayer({
    http: {
      handler: (req) =>
        Effect.tryPromise({
          try: async () => {
            const url = req.url.startsWith('http') ? req.url : `${baseUrl}${req.url}`;
            const headers = new Headers(req.headers);
            const bodyStr =
              req.body === undefined
                ? undefined
                : typeof req.body === 'string'
                  ? req.body
                  : JSON.stringify(req.body);
            const fetchRes = await fetchHandler(
              new Request(url, {
                method: req.method,
                headers,
                ...(bodyStr !== undefined ? { body: bodyStr } : {}),
              })
            );
            const parsedBody = await fetchRes.json().catch(() => null);
            return {
              status: fetchRes.status,
              ok: fetchRes.ok,
              body: parsedBody,
              data: parsedBody,
            };
          },
          catch: (err) =>
            new DomainServiceError({
              service: 'http',
              message: err instanceof Error ? err.message : String(err),
            }),
        }),
    },
  });

  const layer: Layer.Layer<DomainAuthResolver | DefaultDomainServices> = Layer.mergeAll(
    DomainAuthResolver.mock(options.actor ?? null),
    mockBundle.layer
  );

  return {
    mode: 'http',
    baseUrl,
    basePath,
    fetchHandler,
    buildAuthHeaders,
    visitPage,
    executeCommand,
    executeQuery,
    fetchRecord,
    layer,
  };
}
