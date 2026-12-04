import { FieldId, TableId, type ITableFieldInput } from '@teable/v2-core';
import type { DataQueryDefinitionInput } from '@teable/v2-data-query';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { resolveInverseRelationMatch } from '../core/compiler';
import {
  CurrentActor,
  DomainClockService,
  DomainTelemetryService,
  type DomainClockServiceShape,
} from '../core/domain-services';
import type { CommandDef, CommandReplyValue, DomainModelDef, DomainSeedInput } from '../core/dsl';
import { digestTeableError } from '../core/errors';
import { isWritableFieldIR, type RichViewDef } from '../core/extended-fields-dsl';
import {
  DomainErrorCategorySchema,
  DomainSessionSchema,
  FieldIdSchema,
  NormalizedDomainErrorSchema,
  withActorHelpers,
  type DomainActor,
  type DomainSession,
} from '../core/primitives';
import { computeViewConfigFingerprint, planDomainChanges } from '../core/reconcile';
import type { DomainEngineError } from '../core/runtime-engine';
import type {
  CommandDecideContext,
  CompiledCommandIR,
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  DomainBindings,
  DomainReconcilePlan,
  EntityBinding,
  LiveTableSnapshot,
  PlannedChangeItem,
  RemovalPolicy,
  TeableViewDef,
} from '../core/types';
import { emitDataQueryManifest } from './data-query';
import {
  buildConditionalLookupFieldInput,
  buildConditionalRollupFieldInput,
  buildFormattingDto,
  buildViewHttpOperations,
  resolveRollupFilter,
  type PhysicalFilterSet,
} from './extended-fields-http';
import {
  buildDeferredUpdateFields,
  normalizeSeedsMap,
  prepareRowPayloads,
  recordRowRefKeys,
  type DeferredLinkUpdate,
  type RefLookupMaps,
} from './seed-shared';
import {
  applyEntityRenameToState,
  applyFieldRenameToState,
  assertNoBlockingPlanIssues,
  buildAllMetaMap,
  buildDomainBindingsSnapshot,
  buildFieldMetaEntry,
  buildFormulaFieldInput,
  buildPhaseACreateTablesInput,
  buildPreAllocFromBindings,
  buildUpdateFieldPayload,
  cloneEntitiesForEvolve,
  collectDeferredFormulaNames,
  collectEntityMeta,
  collectUninlinedComputedNames,
  isComputedFieldReady,
  isComputedKind,
  orderEvolvePlanItems,
  orderPhaseBComputedFields,
  partitionEvolvePlanPhases,
  preAllocateDomainIds,
  pruneDeletedFieldFromBindings,
  shouldIncludeFieldOptionsOnUpdate,
  shouldOmitPhysicalNotNull,
  toBaseFieldInput,
  toConvertFieldPayload,
  type Phase3UpdateTask,
  type PreAllocEntry,
} from './v2-shared';

export type RemoteTeableConfig = {
  readonly endpoint: string;
  readonly token: string;
  readonly baseId: string;
  readonly fetch?: typeof fetch;
};

export type RemoteCreateBaseResult = {
  readonly id: string;
  readonly name: string;
  readonly spaceId: string;
};

export type RemoteProvisionStats = {
  readonly tablesCreated: number;
  readonly phaseBLinksCreated: number;
  readonly phaseBComputedCreated: number;
  readonly httpRequests: number;
  readonly durationMs: number;
};

export type RemoteSyncHealthErroredField = {
  readonly entity: string;
  readonly tableId: string;
  readonly fieldId: string;
  readonly fieldName: string;
  readonly type: string;
  readonly hasError: true;
};

export type RemoteSyncHealthKanbanView = {
  readonly entity: string;
  readonly tableId: string;
  readonly viewId: string;
  readonly name: string;
  readonly stackFieldId: string | null;
  readonly ok: boolean;
};

export type RemoteSyncHealth = {
  readonly ok: boolean;
  readonly tablesChecked: number;
  readonly erroredFields: ReadonlyArray<RemoteSyncHealthErroredField>;
  readonly kanbanViews: ReadonlyArray<RemoteSyncHealthKanbanView>;
};

export type RemoteProvisionResult = {
  readonly bindings: DomainBindings;
  readonly stats: RemoteProvisionStats;
  readonly health: RemoteSyncHealth;
};

export type RemoteApplyPlanResult = {
  readonly bindings: DomainBindings;
  readonly plan: DomainReconcilePlan;
  readonly deletedFields: number;
  readonly deletedEntities: number;
  readonly retainedEntities: number;
  readonly stats: {
    readonly appliedItems: number;
    readonly httpRequests: number;
    readonly durationMs: number;
  };
  readonly health: RemoteSyncHealth;
};

export type RemoteSeedResult = {
  readonly recordIdsByEntity: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly createdIds: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly totalCreated: number;
  readonly totalUpdated: number;
  readonly totalSkipped: number;
  readonly httpRequests: number;
  readonly durationMs: number;
};

type RemoteFieldDto = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly isLookup?: boolean;
  readonly hasError?: boolean;
  readonly options?: {
    readonly foreignTableId?: string;
    readonly symmetricFieldId?: string;
    readonly [key: string]: unknown;
  };
};

type RemoteViewDto = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly options?: {
    readonly stackFieldId?: unknown;
    readonly [key: string]: unknown;
  };
};

type RemoteTableDto = {
  readonly id: string;
  readonly baseId?: string;
  readonly name: string;
  readonly fields: ReadonlyArray<RemoteFieldDto>;
  readonly views: ReadonlyArray<RemoteViewDto>;
};

type RemoteRequestTracker = {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
  getCount(): number;
};

function normalizeEndpoint(endpoint: string): string {
  return endpoint.replace(/\/+$/, '');
}

export class RemoteHttpError extends Schema.Error<RemoteHttpError>('RemoteHttpError')({
  status: Schema.Int,
  method: Schema.NonEmptyString,
  path: Schema.String,
  parsedBody: Schema.Unknown,
  rawBody: Schema.String,
  normalized: NormalizedDomainErrorSchema,
  _tag: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  category: DomainErrorCategorySchema,
  message: Schema.String,
  httpStatus: Schema.Int,
  retryable: Schema.Boolean,
  sourceCode: Schema.optional(Schema.String),
  feature: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Finite),
  current: Schema.optional(Schema.Finite),
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  fieldType: Schema.optional(Schema.String),
  suggestion: Schema.optional(Schema.Array(Schema.String)),
}) {
  override readonly name = 'RemoteHttpError';

  constructor(
    status: number,
    method: string,
    path: string,
    parsedBodyOrMessage: unknown,
    rawBody = ''
  ) {
    const normalized = digestTeableError(undefined, {
      status,
      body: parsedBodyOrMessage !== undefined ? parsedBodyOrMessage : rawBody,
      method,
      path,
    });
    const rawBodyText =
      rawBody ||
      (typeof parsedBodyOrMessage === 'string'
        ? parsedBodyOrMessage
        : parsedBodyOrMessage !== undefined
          ? JSON.stringify(parsedBodyOrMessage)
          : '');
    super({
      status,
      method: method || 'GET',
      path,
      parsedBody: parsedBodyOrMessage,
      rawBody: rawBodyText,
      normalized,
      _tag: normalized._tag,
      code: normalized.code,
      category: normalized.category,
      message: normalized.message,
      httpStatus: normalized.httpStatus,
      retryable: normalized.retryable,
      ...(normalized.sourceCode !== undefined ? { sourceCode: normalized.sourceCode } : {}),
      ...(normalized.feature !== undefined ? { feature: normalized.feature } : {}),
      ...(normalized.limit !== undefined ? { limit: normalized.limit } : {}),
      ...(normalized.current !== undefined ? { current: normalized.current } : {}),
      ...(normalized.field !== undefined ? { field: normalized.field } : {}),
      ...(normalized.fieldId !== undefined ? { fieldId: normalized.fieldId } : {}),
      ...(normalized.fieldType !== undefined ? { fieldType: normalized.fieldType } : {}),
      ...(normalized.suggestion !== undefined ? { suggestion: normalized.suggestion } : {}),
    });
  }
}

const DEFAULT_CONCURRENCY_CAP = 12;
const MIN_CONCURRENCY_CAP = 1;
const MAX_CONCURRENCY_CAP = 24;

export function getRemoteConcurrencyCap(): number {
  const raw =
    typeof process !== 'undefined' && process.env
      ? process.env.TEABLE_DOMAIN_CONCURRENCY
      : undefined;
  if (raw === undefined) return DEFAULT_CONCURRENCY_CAP;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return DEFAULT_CONCURRENCY_CAP;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENCY_CAP;
  return Math.min(MAX_CONCURRENCY_CAP, Math.max(MIN_CONCURRENCY_CAP, Math.trunc(parsed)));
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = Array.from({ length: items.length });
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function performRemoteRequest<T>(
  fetcher: typeof fetch,
  root: string,
  token: string,
  onRequest: () => void,
  method: string,
  path: string,
  body?: unknown
): Promise<T>;
async function performRemoteRequest(
  fetcher: typeof fetch,
  root: string,
  token: string,
  onRequest: () => void,
  method: string,
  path: string,
  body?: unknown
): Promise<unknown> {
  onRequest();
  const res = await fetcher(`${root}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    throw new RemoteHttpError(res.status, method, path, parsed, text);
  }
  return parsed;
}

function createRequestTracker(
  endpoint: string,
  token: string,
  fetchImpl?: typeof fetch
): RemoteRequestTracker {
  const root = normalizeEndpoint(endpoint);
  const fetcher = fetchImpl ?? globalThis.fetch;
  let count = 0;

  return {
    request<T>(method: string, path: string, body?: unknown): Promise<T> {
      return performRemoteRequest<T>(
        fetcher,
        root,
        token,
        () => {
          count += 1;
        },
        method,
        path,
        body
      );
    },
    getCount: () => count,
  };
}

export async function createRemoteBase(params: {
  readonly endpoint: string;
  readonly token: string;
  readonly spaceId: string;
  readonly name: string;
  readonly icon?: string;
  readonly fetch?: typeof fetch;
}): Promise<RemoteCreateBaseResult> {
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  return tracker.request<RemoteCreateBaseResult>('POST', '/api/base', {
    spaceId: params.spaceId,
    name: params.name,
    ...(params.icon ? { icon: params.icon } : {}),
  });
}

async function fetchRemoteTable(
  tracker: RemoteRequestTracker,
  baseId: string,
  tableId: string
): Promise<RemoteTableDto> {
  const resp = await tracker.request<{
    readonly ok: boolean;
    readonly data: { readonly table: RemoteTableDto };
  }>(
    'GET',
    `/api/v2/tables/get?baseId=${encodeURIComponent(baseId)}&tableId=${encodeURIComponent(tableId)}`
  );
  if (!resp.ok || !resp.data?.table) {
    throw new Error(`Unexpected response from GET /api/v2/tables/get for ${tableId}`);
  }
  return resp.data.table;
}

export async function hasLiveRemoteTablesForBindings(
  config: RemoteTeableConfig & { readonly prevBindings: DomainBindings }
): Promise<boolean> {
  const firstEntity = Object.values(config.prevBindings.entities)[0];
  if (!firstEntity) return false;
  const tracker = createRequestTracker(config.endpoint, config.token, config.fetch);
  try {
    await fetchRemoteTable(tracker, config.baseId, firstEntity.tableId);
    return true;
  } catch {
    return false;
  }
}

function findDirectLinkDto(
  fields: ReadonlyArray<RemoteFieldDto>,
  foreignTableId: string,
  preferredFieldId?: string,
  preferredName?: string
): RemoteFieldDto | undefined {
  const links = fields.filter((f) => f.type === 'link');
  const byId = preferredFieldId ? links.find((f) => f.id === preferredFieldId) : undefined;
  if (byId) return byId;
  const byName = preferredName
    ? links.find((f) => f.name === preferredName && f.options?.foreignTableId === foreignTableId)
    : undefined;
  return byName ?? links.find((f) => f.options?.foreignTableId === foreignTableId);
}

function findSymmetricLinkDto(
  fields: ReadonlyArray<RemoteFieldDto>,
  foreignTableId: string,
  forwardFieldId: string
): RemoteFieldDto | undefined {
  const links = fields.filter((f) => f.type === 'link');
  const bySymmetricId = links.find((f) => f.options?.symmetricFieldId === forwardFieldId);
  return bySymmetricId ?? links.find((f) => f.options?.foreignTableId === foreignTableId);
}

function resolveRemoteRelationTarget(params: {
  readonly entity: CompiledEntityIR;
  readonly hostFields: ReadonlyArray<RemoteFieldDto>;
  readonly relSpec: {
    readonly relationField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  };
  readonly ir: CompiledDomainIR;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
}): {
  readonly linkFieldId: string;
  readonly foreignTableId: string;
  readonly foreignEntityName: string;
} {
  const { entity, hostFields, relSpec, ir, preAlloc } = params;

  if (relSpec.inverseSourceEntity && relSpec.inverseLinkField) {
    const foreignTableId = preAlloc.get(relSpec.inverseSourceEntity)!.tableId;
    const forwardFieldId = preAlloc.get(relSpec.inverseSourceEntity)!.fieldIds[
      relSpec.inverseLinkField
    ]!;
    const linkField = findSymmetricLinkDto(hostFields, foreignTableId, forwardFieldId);
    if (!linkField) {
      throw new Error(
        `Missing remote symmetric link on '${entity.name}' from '${relSpec.inverseSourceEntity}.${relSpec.inverseLinkField}'`
      );
    }
    return {
      linkFieldId: linkField.id,
      foreignTableId,
      foreignEntityName: relSpec.inverseSourceEntity,
    };
  }

  const direct = entity.fields.find((cand) => cand.logicalName === relSpec.relationField);
  if (direct?.link) {
    const foreignEntityName = direct.link.targetEntity;
    const foreignTableId = preAlloc.get(foreignEntityName)!.tableId;
    const directFieldId = preAlloc.get(entity.name)!.fieldIds[direct.logicalName];
    const linkField = findDirectLinkDto(
      hostFields,
      foreignTableId,
      directFieldId,
      direct.displayName
    );
    if (!linkField) {
      throw new Error(`Missing remote direct link '${relSpec.relationField}' on '${entity.name}'`);
    }
    return { linkFieldId: linkField.id, foreignTableId, foreignEntityName };
  }

  const resolved = resolveInverseRelationMatch(entity.name, relSpec.relationField, ir.entities);
  if (resolved.kind !== 'found') {
    throw new Error(`Could not resolve relation '${relSpec.relationField}' on '${entity.name}'`);
  }
  const foreignTableId = preAlloc.get(resolved.entity.name)!.tableId;
  const forwardFieldId = preAlloc.get(resolved.entity.name)!.fieldIds[resolved.field.logicalName]!;
  const linkField = findSymmetricLinkDto(hostFields, foreignTableId, forwardFieldId);
  if (!linkField) {
    throw new Error(
      `Missing remote symmetric link on '${entity.name}' from '${resolved.entity.name}'`
    );
  }
  return {
    linkFieldId: linkField.id,
    foreignTableId,
    foreignEntityName: resolved.entity.name,
  };
}

function resolveRemoteRestLookupType(targetFieldType: string | undefined): string {
  if (!targetFieldType || targetFieldType === 'lookup') return 'singleLineText';
  return targetFieldType;
}

function buildRemotePhaseBRelationFieldRo(params: {
  readonly field: CompiledFieldIR;
  readonly fieldId: string;
  readonly resolved: {
    readonly linkFieldId: string;
    readonly foreignTableId: string;
    readonly foreignEntityName?: string;
  };
  readonly lookupFieldId: string;
  readonly targetFieldType: string | undefined;
  readonly filter?: PhysicalFilterSet;
}): Record<string, unknown> {
  const { field, fieldId, resolved, lookupFieldId, targetFieldType, filter } = params;
  const lookupOptions = {
    foreignTableId: resolved.foreignTableId,
    linkFieldId: resolved.linkFieldId,
    lookupFieldId,
    ...(filter ? { filter } : {}),
  };
  if (field.rollup) {
    const formatting = field.formatting ? buildFormattingDto(field.formatting) : undefined;
    return {
      id: fieldId,
      name: field.displayName,
      type: 'rollup',
      options: {
        expression: field.rollup.expression,
        ...(formatting ? { formatting } : {}),
      },
      lookupOptions,
    };
  }
  return {
    id: fieldId,
    name: field.displayName,
    type: resolveRemoteRestLookupType(targetFieldType),
    isLookup: true,
    lookupOptions,
  };
}

function buildRemoteDeferredLinkRo(params: {
  readonly field: CompiledFieldIR;
  readonly fieldId: string;
  readonly targetAlloc: PreAllocEntry;
}): Record<string, unknown> {
  const { field, fieldId, targetAlloc } = params;
  return {
    id: fieldId,
    name: field.displayName,
    type: 'link',
    options: {
      relationship: field.link!.relationship,
      foreignTableId: targetAlloc.tableId,
      lookupFieldId: targetAlloc.primaryFieldId,
      ...(targetAlloc.baseId ? { baseId: targetAlloc.baseId } : {}),
      ...(field.link!.isOneWay ? { isOneWay: true } : {}),
    },
  };
}

function collectEntityDeferredLinks(
  entity: CompiledEntityIR,
  createdEntities: ReadonlySet<string>
): ReadonlyArray<CompiledFieldIR> {
  return entity.fields.filter(
    (f) =>
      f.type === 'link' &&
      Boolean(f.link) &&
      (f.link!.targetEntity === entity.name || !createdEntities.has(f.link!.targetEntity))
  );
}

async function provisionPhaseATables(params: {
  readonly tracker: RemoteRequestTracker;
  readonly baseId: string;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly auth?: CompiledDomainIR['auth'];
}): Promise<{
  readonly deferredLinks: ReadonlyArray<{
    readonly entity: CompiledEntityIR;
    readonly field: CompiledFieldIR;
  }>;
  readonly deferredByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly viewsByEntity: ReadonlyMap<string, Record<string, string>>;
}> {
  const { tracker, baseId, orderedEntities, preAlloc, auth } = params;
  const createdEntities = new Set<string>();
  const deferredLinks: Array<{
    readonly entity: CompiledEntityIR;
    readonly field: CompiledFieldIR;
  }> = [];
  const deferredByEntity = new Map<string, ReadonlySet<string>>();
  const viewsByEntity = new Map<string, Record<string, string>>();

  for (const entity of orderedEntities) {
    const alloc = preAlloc.get(entity.name)!;
    const entityDeferred = collectEntityDeferredLinks(entity, createdEntities);
    for (const field of entityDeferred) {
      deferredLinks.push({ entity, field });
    }
    const entityDeferredNames = new Set(entityDeferred.map((f) => f.logicalName));
    const deferred = collectDeferredFormulaNames(entity, entityDeferredNames);
    deferredByEntity.set(entity.name, deferred);

    const fieldsInput = entity.fields
      .map((f) =>
        entityDeferredNames.has(f.logicalName)
          ? undefined
          : toBaseFieldInput(
              f,
              alloc.fieldIds[f.logicalName]!,
              alloc.fieldIds,
              preAlloc,
              deferred,
              undefined,
              { omitNotNull: shouldOmitPhysicalNotNull(f, entity.name, auth) }
            )
      )
      .filter((x): x is ITableFieldInput => x !== undefined);

    const createResp = await tracker.request<{
      readonly ok: boolean;
      readonly data: { readonly table: RemoteTableDto };
    }>('POST', '/api/v2/tables/create', {
      baseId,
      tableId: alloc.tableId,
      name: entity.displayName ?? entity.name,
      fields: fieldsInput,
      views: entity.views.map((v) => ({ name: v.name, type: v.type })),
      records: [],
    });

    if (!createResp.ok || !createResp.data?.table) {
      throw new Error(`POST /api/v2/tables/create failed for '${entity.name}'`);
    }
    viewsByEntity.set(
      entity.name,
      Object.fromEntries(createResp.data.table.views.map((v) => [v.name, v.id]))
    );
    createdEntities.add(entity.name);
  }

  return { deferredLinks, deferredByEntity, viewsByEntity };
}

async function provisionPhaseBLinks(params: {
  readonly tracker: RemoteRequestTracker;
  readonly deferredLinks: ReadonlyArray<{
    readonly entity: CompiledEntityIR;
    readonly field: CompiledFieldIR;
  }>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
}): Promise<number> {
  const { tracker, deferredLinks, preAlloc } = params;
  for (const { entity, field } of deferredLinks) {
    const alloc = preAlloc.get(entity.name)!;
    const targetAlloc = preAlloc.get(field.link!.targetEntity)!;
    await tracker.request(
      'POST',
      `/api/table/${alloc.tableId}/field`,
      buildRemoteDeferredLinkRo({
        field,
        fieldId: alloc.fieldIds[field.logicalName]!,
        targetAlloc,
      })
    );
  }
  return deferredLinks.length;
}

async function provisionRemotePhaseBRelationField(params: {
  readonly tracker: RemoteRequestTracker;
  readonly ir: CompiledDomainIR;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly alloc: PreAllocEntry;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly fieldsByTableId: ReadonlyMap<string, RemoteFieldDto[]>;
}): Promise<RemoteFieldDto> {
  const { tracker, ir, entity, field, alloc, preAlloc, fieldsByTableId } = params;
  const relSpec = (field.rollup ?? field.lookup)!;
  const hostFields = fieldsByTableId.get(alloc.tableId)!;
  const resolved = resolveRemoteRelationTarget({ entity, hostFields, relSpec, ir, preAlloc });
  const lookupFieldId = preAlloc.get(resolved.foreignEntityName)!.fieldIds[relSpec.targetField]!;
  const foreignFields = fieldsByTableId.get(resolved.foreignTableId) ?? [];
  const targetDto = foreignFields.find((cand) => cand.id === lookupFieldId);
  const filter = resolveRollupFilter({
    filter: field.rollup?.filter,
    foreignEntityName: resolved.foreignEntityName,
    hostEntityName: entity.name,
    bindings: buildEntityBindingMapFromPreAlloc(preAlloc),
  });
  const createdField = await tracker.request<RemoteFieldDto>(
    'POST',
    `/api/table/${alloc.tableId}/field`,
    buildRemotePhaseBRelationFieldRo({
      field,
      fieldId: alloc.fieldIds[field.logicalName]!,
      resolved,
      lookupFieldId,
      targetFieldType: targetDto?.type,
      filter,
    })
  );
  hostFields.push(createdField);
  return createdField;
}

async function provisionRemotePhaseBFormulaField(params: {
  readonly tracker: RemoteRequestTracker;
  readonly field: CompiledFieldIR;
  readonly alloc: PreAllocEntry;
  readonly fieldsByTableId: ReadonlyMap<string, RemoteFieldDto[]>;
}): Promise<RemoteFieldDto> {
  const { tracker, field, alloc, fieldsByTableId } = params;
  const hostFields = fieldsByTableId.get(alloc.tableId)!;
  const formulaInput = buildFormulaFieldInput(
    field,
    alloc.fieldIds[field.logicalName]!,
    alloc.fieldIds
  );
  const createdField = await tracker.request<RemoteFieldDto>(
    'POST',
    `/api/table/${alloc.tableId}/field`,
    formulaInput
  );
  hostFields.push(createdField);
  return createdField;
}

function buildEntityBindingMapFromPreAlloc(
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): Record<string, EntityBinding> {
  const out: Record<string, EntityBinding> = {};
  for (const [name, entry] of preAlloc) {
    out[name] = {
      tableId: entry.tableId,
      ...(entry.baseId ? { baseId: entry.baseId } : {}),
      primaryFieldId: entry.primaryFieldId,
      writeMode: 'open',
      fields: entry.fieldIds,
      fieldMeta: {},
      views: {},
    };
  }
  return out;
}

async function provisionRemotePhaseBConditionalField(params: {
  readonly tracker: RemoteRequestTracker;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly alloc: PreAllocEntry;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly fieldsByTableId: ReadonlyMap<string, RemoteFieldDto[]>;
}): Promise<RemoteFieldDto> {
  const { tracker, entity, field, alloc, preAlloc, fieldsByTableId } = params;
  const hostFields = fieldsByTableId.get(alloc.tableId)!;
  const bindingsMap = buildEntityBindingMapFromPreAlloc(preAlloc);
  const fieldId = alloc.fieldIds[field.logicalName]!;
  const payload = field.conditionalRollup
    ? buildConditionalRollupFieldInput({
        id: fieldId,
        name: field.displayName,
        spec: field.conditionalRollup,
        bindings: bindingsMap,
        hostEntityName: entity.name,
      })
    : buildConditionalLookupFieldInput({
        id: fieldId,
        name: field.displayName,
        spec: field.conditionalLookup!,
        bindings: bindingsMap,
        hostEntityName: entity.name,
      });
  const createdField = await tracker.request<RemoteFieldDto>(
    'POST',
    `/api/table/${alloc.tableId}/field`,
    payload
  );
  hostFields.push(createdField);
  return createdField;
}

function upsertCachedField(
  cache: Map<string, RemoteFieldDto[]>,
  tableId: string,
  field: RemoteFieldDto | undefined
): void {
  if (!field || typeof field !== 'object' || typeof field.id !== 'string') return;
  let list = cache.get(tableId);
  if (!list) {
    list = [];
    cache.set(tableId, list);
  }
  const idx = list.findIndex((f) => f.id === field.id);
  if (idx >= 0) {
    list[idx] = field;
  } else {
    list.push(field);
  }
}

function recordPatchedKanbanStacks(
  target: Map<string, Map<string, string>>,
  entityName: string,
  patched: ReadonlyMap<string, string>
): void {
  if (patched.size === 0) return;
  let bucket = target.get(entityName);
  if (!bucket) {
    bucket = new Map();
    target.set(entityName, bucket);
  }
  for (const [viewName, stackFieldId] of patched) {
    bucket.set(viewName, stackFieldId);
  }
}

function collectErroredFieldsFromCache(
  entities: ReadonlyArray<{ readonly name: string; readonly tableId: string }>,
  fieldsByTableId: ReadonlyMap<string, ReadonlyArray<RemoteFieldDto>>
): RemoteSyncHealthErroredField[] {
  const erroredFields: RemoteSyncHealthErroredField[] = [];
  for (const { name, tableId } of entities) {
    for (const field of fieldsByTableId.get(tableId) ?? []) {
      if (field?.hasError !== true) continue;
      erroredFields.push({
        entity: name,
        tableId,
        fieldId: field.id,
        fieldName: field.name,
        type: field.type,
        hasError: true,
      });
    }
  }
  return erroredFields;
}

function buildRemoteProvisionHealth(params: {
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly fieldsByTableId: ReadonlyMap<string, ReadonlyArray<RemoteFieldDto>>;
  readonly viewsByEntity: ReadonlyMap<string, Record<string, string>>;
  readonly patchedKanbanStacksByEntity: ReadonlyMap<string, ReadonlyMap<string, string>>;
}): RemoteSyncHealth {
  const { orderedEntities, preAlloc, fieldsByTableId, viewsByEntity, patchedKanbanStacksByEntity } =
    params;
  const erroredFields = collectErroredFieldsFromCache(
    orderedEntities.flatMap((entity) => {
      const alloc = preAlloc.get(entity.name);
      return alloc ? [{ name: entity.name, tableId: alloc.tableId }] : [];
    }),
    fieldsByTableId
  );

  const kanbanViews: RemoteSyncHealthKanbanView[] = [];
  for (const entity of orderedEntities) {
    const alloc = preAlloc.get(entity.name);
    if (!alloc) continue;
    const views = viewsByEntity.get(entity.name) ?? {};
    const patched = patchedKanbanStacksByEntity.get(entity.name);
    for (const v of entity.views) {
      if (v.type !== 'kanban') continue;
      const viewId = views[v.name] ?? '';
      const patchedStack = patched?.get(v.name);
      const ok = Boolean(viewId && v.groupBy && patchedStack);
      kanbanViews.push({
        entity: entity.name,
        tableId: alloc.tableId,
        viewId,
        name: v.name,
        stackFieldId: ok ? patchedStack! : null,
        ok,
      });
    }
  }

  return {
    ok: erroredFields.length === 0 && kanbanViews.every((v) => v.ok),
    tablesChecked: orderedEntities.length,
    erroredFields,
    kanbanViews,
  };
}

function evaluateAppliedKanbanViewHealth(params: {
  readonly entityName: string;
  readonly binding: EntityBinding;
  readonly viewDef: CompiledEntityIR['views'][number];
  readonly isNewlyCreated: boolean;
  readonly patchedStack?: string;
}): RemoteSyncHealthKanbanView {
  const { entityName, binding, viewDef, isNewlyCreated, patchedStack } = params;
  const viewId = binding.views[viewDef.name] ?? '';
  if (!viewId) {
    return {
      entity: entityName,
      tableId: binding.tableId,
      viewId: '',
      name: viewDef.name,
      stackFieldId: null,
      ok: false,
    };
  }
  if (isNewlyCreated) {
    const ok = Boolean(viewDef.groupBy && patchedStack);
    return {
      entity: entityName,
      tableId: binding.tableId,
      viewId,
      name: viewDef.name,
      stackFieldId: ok ? patchedStack! : null,
      ok,
    };
  }
  const resolvedStack =
    patchedStack ?? (viewDef.groupBy ? (binding.fields[viewDef.groupBy] ?? null) : null);
  return {
    entity: entityName,
    tableId: binding.tableId,
    viewId,
    name: viewDef.name,
    stackFieldId: resolvedStack,
    ok: viewDef.groupBy ? Boolean(resolvedStack) : true,
  };
}

function buildRemoteApplyHealth(params: {
  readonly ir: CompiledDomainIR;
  readonly nextEntities: Readonly<Record<string, EntityBinding>>;
  readonly tableFieldsCache: ReadonlyMap<string, ReadonlyArray<RemoteFieldDto>>;
  readonly createdEntityNames: ReadonlySet<string>;
  readonly createdViewKeys: ReadonlySet<string>;
  readonly patchedKanbanStacksByEntity: ReadonlyMap<string, ReadonlyMap<string, string>>;
}): RemoteSyncHealth {
  const {
    ir,
    nextEntities,
    tableFieldsCache,
    createdEntityNames,
    createdViewKeys,
    patchedKanbanStacksByEntity,
  } = params;
  const liveEntities = ir.entities.flatMap((entity) => {
    const binding = nextEntities[entity.name];
    return binding ? [{ entity, binding }] : [];
  });
  const erroredFields = collectErroredFieldsFromCache(
    liveEntities.map(({ entity, binding }) => ({ name: entity.name, tableId: binding.tableId })),
    tableFieldsCache
  );

  const kanbanViews = liveEntities.flatMap(({ entity, binding }) => {
    const patched = patchedKanbanStacksByEntity.get(entity.name);
    const isNewEntity = createdEntityNames.has(entity.name);
    return entity.views
      .filter((v) => v.type === 'kanban')
      .map((viewDef) =>
        evaluateAppliedKanbanViewHealth({
          entityName: entity.name,
          binding,
          viewDef,
          isNewlyCreated: isNewEntity || createdViewKeys.has(`${entity.name}:${viewDef.name}`),
          patchedStack: patched?.get(viewDef.name),
        })
      );
  });

  return {
    ok: erroredFields.length === 0 && kanbanViews.every((v) => v.ok),
    tablesChecked: Object.keys(nextEntities).length,
    erroredFields,
    kanbanViews,
  };
}

function hasRichViewConfig(v: TeableViewDef): boolean {
  return Boolean(
    (v.type === 'kanban' && v.groupBy) ||
    v.description !== undefined ||
    v.isLocked !== undefined ||
    v.filter !== undefined ||
    v.sort !== undefined ||
    v.group !== undefined ||
    (v.hiddenFields && v.hiddenFields.length > 0) ||
    v.share !== undefined ||
    v.gridOptions !== undefined ||
    v.kanbanOptions !== undefined ||
    v.calendarOptions !== undefined ||
    v.galleryOptions !== undefined ||
    v.formOptions !== undefined ||
    v.startDateField !== undefined ||
    v.coverField !== undefined ||
    v.title !== undefined
  );
}

function buildSharedRichViewFields(v: TeableViewDef) {
  return {
    _kind: 'RichView' as const,
    ...(v.description !== undefined ? { description: v.description } : {}),
    ...(v.filter ? { filter: v.filter } : {}),
    ...(v.sort ? { sort: v.sort } : {}),
    ...(v.group ? { group: v.group } : {}),
    ...(v.hiddenFields ? { hiddenFields: v.hiddenFields } : {}),
    ...(v.isLocked !== undefined ? { isLocked: v.isLocked } : {}),
    ...(v.share ? { share: v.share } : {}),
  };
}

function buildCalendarRichOptions(v: TeableViewDef) {
  if (v.calendarOptions) return v.calendarOptions;
  if (!v.startDateField) return undefined;
  return {
    startDateField: v.startDateField,
    ...(v.endDateField !== undefined ? { endDateField: v.endDateField } : {}),
    ...(v.titleField !== undefined ? { titleField: v.titleField } : {}),
  };
}

type SharedRichViewFields = ReturnType<typeof buildSharedRichViewFields>;

const RICH_VIEW_BUILDERS: Readonly<
  Record<
    TeableViewDef['type'],
    (v: TeableViewDef, shared: SharedRichViewFields) => RichViewDef | undefined
  >
> = {
  grid: (v, shared) => ({
    type: 'grid',
    ...shared,
    ...(v.gridOptions ? { gridOptions: v.gridOptions } : {}),
  }),
  kanban: (v, shared) => ({
    type: 'kanban',
    ...shared,
    ...(v.groupBy ? { groupBy: v.groupBy } : {}),
    ...(v.kanbanOptions ? { kanbanOptions: v.kanbanOptions } : {}),
  }),
  calendar: (v, shared) => {
    const calOpts = buildCalendarRichOptions(v);
    return calOpts ? { type: 'calendar', ...shared, calendarOptions: calOpts } : undefined;
  },
  gallery: (v, shared) => {
    const galOpts =
      v.galleryOptions ?? (v.coverField !== undefined ? { coverField: v.coverField } : undefined);
    return { type: 'gallery', ...shared, ...(galOpts ? { galleryOptions: galOpts } : {}) };
  },
  form: (v, shared) => ({
    type: 'form',
    ...shared,
    ...(v.title !== undefined ? { title: v.title } : {}),
    ...(v.formOptions ? { formOptions: v.formOptions } : {}),
  }),
};

function toRichViewDef(v: TeableViewDef): RichViewDef | undefined {
  if (!hasRichViewConfig(v)) return undefined;
  return RICH_VIEW_BUILDERS[v.type](v, buildSharedRichViewFields(v));
}

function extractEffectiveKanbanStack(
  resp: Partial<RemoteViewDto> | { readonly ok?: boolean } | undefined,
  fallbackStackId: string | undefined
): string | undefined {
  const respStack =
    resp &&
    typeof resp === 'object' &&
    'options' in resp &&
    resp.options &&
    typeof resp.options === 'object' &&
    'stackFieldId' in resp.options
      ? resp.options.stackFieldId
      : undefined;
  return typeof respStack === 'string' && respStack.length > 0 ? respStack : fallbackStackId;
}

async function applyRemoteViewOps(params: {
  readonly tracker: RemoteRequestTracker;
  readonly entityName: string;
  readonly tableId: string;
  readonly fieldIds: Readonly<Record<string, string>>;
  readonly viewDef: TeableViewDef;
  readonly richDef: RichViewDef;
  readonly viewId: string;
  readonly patched: Map<string, string>;
}): Promise<void> {
  const { tracker, entityName, tableId, fieldIds, viewDef, richDef, viewId, patched } = params;
  const ops = buildViewHttpOperations({
    tableId,
    viewId,
    viewDef: richDef,
    entityBinding: { fields: fieldIds },
    entityName,
    viewName: viewDef.name,
  });
  for (const op of ops) {
    const resp = await tracker.request<
      Partial<RemoteViewDto> | { readonly ok?: boolean } | undefined
    >(op.method, op.path, op.body);
    if (viewDef.type === 'kanban' && op.method === 'PATCH' && op.path.endsWith('/options')) {
      const effectiveStack = extractEffectiveKanbanStack(
        resp,
        viewDef.groupBy ? fieldIds[viewDef.groupBy] : undefined
      );
      if (effectiveStack) patched.set(viewDef.name, effectiveStack);
    }
  }
}

async function configureRemoteKanbanViews(params: {
  readonly tracker: RemoteRequestTracker;
  readonly entity: CompiledEntityIR;
  readonly tableId: string;
  readonly fieldIds: Readonly<Record<string, string>>;
  readonly views: Readonly<Record<string, string>>;
  readonly viewNames?: ReadonlySet<string>;
}): Promise<ReadonlyMap<string, string>> {
  const { tracker, entity, tableId, fieldIds, views, viewNames } = params;
  const targets = entity.views.flatMap((v) => {
    if (viewNames && !viewNames.has(v.name)) return [];
    const viewId = views[v.name];
    if (!viewId) return [];
    const richDef = toRichViewDef(v);
    if (!richDef) return [];
    if (v.type === 'kanban' && v.groupBy && !fieldIds[v.groupBy]) return [];
    return [{ viewDef: v, richDef, viewId }];
  });
  const patched = new Map<string, string>();
  await mapWithConcurrency(targets, getRemoteConcurrencyCap(), ({ viewDef, richDef, viewId }) =>
    applyRemoteViewOps({
      tracker,
      entityName: entity.name,
      tableId,
      fieldIds,
      viewDef,
      richDef,
      viewId,
      patched,
    })
  );
  return patched;
}

function collectPresentFieldNamesByEntity(params: {
  readonly entities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly fieldsByTableId: ReadonlyMap<string, ReadonlyArray<RemoteFieldDto>>;
}): Map<string, Set<string>> {
  const { entities, preAlloc, fieldsByTableId } = params;
  const result = new Map<string, Set<string>>();
  for (const entity of entities) {
    const alloc = preAlloc.get(entity.name);
    if (!alloc) continue;
    const liveIds = new Set((fieldsByTableId.get(alloc.tableId) ?? []).map((f) => f.id));
    const present = new Set<string>();
    for (const f of entity.fields) {
      const fid = alloc.fieldIds[f.logicalName];
      if (fid && liveIds.has(fid)) present.add(f.logicalName);
    }
    result.set(entity.name, present);
  }
  return result;
}

function collectLiveBoundFieldsForEntity(
  entity: CompiledEntityIR,
  alloc: PreAllocEntry,
  fieldsByTableId: ReadonlyMap<string, ReadonlyArray<RemoteFieldDto>>
): {
  readonly fields: Record<string, string>;
  readonly fieldMeta: Record<string, EntityBinding['fieldMeta'][string]>;
} {
  const liveIds = new Set((fieldsByTableId.get(alloc.tableId) ?? []).map((f) => f.id));
  const fields: Record<string, string> = {};
  const fullMeta = collectEntityMeta(entity);
  const fieldMeta: Record<string, EntityBinding['fieldMeta'][string]> = {};
  for (const [logicalName, fieldId] of Object.entries(alloc.fieldIds)) {
    if (!liveIds.has(fieldId)) continue;
    fields[logicalName] = fieldId;
    const meta = fullMeta[logicalName];
    if (meta) fieldMeta[logicalName] = meta;
  }
  return { fields, fieldMeta };
}

function buildEntityViewMeta(entity: CompiledEntityIR): Readonly<Record<string, string>> {
  return Object.fromEntries(entity.views.map((v) => [v.name, computeViewConfigFingerprint(v)]));
}

function buildPartialBindings(params: {
  readonly ir: CompiledDomainIR;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly viewsByEntity: ReadonlyMap<string, Record<string, string>>;
  readonly fieldsByTableId: ReadonlyMap<string, ReadonlyArray<RemoteFieldDto>>;
}): DomainBindings {
  const { ir, orderedEntities, preAlloc, viewsByEntity, fieldsByTableId } = params;
  const entitiesBindings: Record<string, EntityBinding> = {};
  for (const entity of orderedEntities) {
    const views = viewsByEntity.get(entity.name);
    if (!views) continue;
    const alloc = preAlloc.get(entity.name)!;
    const { fields, fieldMeta } = collectLiveBoundFieldsForEntity(entity, alloc, fieldsByTableId);
    entitiesBindings[entity.name] = {
      tableId: alloc.tableId,
      ...(entity.displayName ? { displayName: entity.displayName } : {}),
      primaryFieldId: alloc.primaryFieldId,
      writeMode: entity.writeMode,
      ...(entity.removalPolicy ? { removalPolicy: entity.removalPolicy } : {}),
      fields,
      fieldMeta,
      views,
      viewMeta: buildEntityViewMeta(entity),
    };
  }
  return {
    modelName: ir.modelName,
    entities: entitiesBindings,
    queries: {},
    workflows: {},
    routines: {},
  };
}

function buildFinalBindings(params: {
  readonly ir: CompiledDomainIR;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly viewsByEntity: ReadonlyMap<string, Record<string, string>>;
}): DomainBindings {
  const { ir, orderedEntities, preAlloc, viewsByEntity } = params;
  const entitiesBindings: Record<string, EntityBinding> = {};
  for (const entity of orderedEntities) {
    const alloc = preAlloc.get(entity.name)!;
    entitiesBindings[entity.name] = {
      tableId: alloc.tableId,
      ...(entity.displayName ? { displayName: entity.displayName } : {}),
      primaryFieldId: alloc.primaryFieldId,
      writeMode: entity.writeMode,
      ...(entity.removalPolicy ? { removalPolicy: entity.removalPolicy } : {}),
      fields: { ...alloc.fieldIds },
      fieldMeta: collectEntityMeta(entity),
      views: viewsByEntity.get(entity.name) ?? {},
      viewMeta: buildEntityViewMeta(entity),
    };
  }
  return {
    modelName: ir.modelName,
    entities: entitiesBindings,
    queries: Object.fromEntries(ir.queries.map((q) => [q.name, q.name])),
    workflows: {},
    routines: {},
  };
}

type PhaseACreateResult = {
  readonly phaseBLinksCreated: number;
  readonly deferredByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly viewsByEntity: ReadonlyMap<string, Record<string, string>>;
  readonly fieldsByTableId: Map<string, RemoteFieldDto[]>;
};

async function executeCreateTablesBatchRequest(params: {
  readonly tracker: RemoteRequestTracker;
  readonly baseId: string;
  readonly ir: CompiledDomainIR;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly deferredByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly inlineComputed: boolean;
}): Promise<PhaseACreateResult> {
  const { tracker, baseId, ir, orderedEntities, preAlloc, deferredByEntity, inlineComputed } =
    params;
  const tablesPayload = buildPhaseACreateTablesInput(ir, preAlloc, deferredByEntity, {
    inlineComputed,
  }).map((t) => ({
    ...t,
    records: [],
  }));
  const batchResp = await tracker.request<{
    readonly ok: boolean;
    readonly data: { readonly tables: ReadonlyArray<RemoteTableDto> };
  }>('POST', '/api/v2/tables/createTables', { baseId, tables: tablesPayload });
  if (!batchResp.ok || !Array.isArray(batchResp.data?.tables)) {
    throw new Error('Unexpected response from POST /api/v2/tables/createTables');
  }
  const tableById = new Map<string, RemoteTableDto>(batchResp.data.tables.map((t) => [t.id, t]));
  const viewsByEntity = new Map<string, Record<string, string>>();
  const fieldsByTableId = new Map<string, RemoteFieldDto[]>();
  for (const entity of orderedEntities) {
    const alloc = preAlloc.get(entity.name)!;
    const tbl = tableById.get(alloc.tableId);
    if (!tbl) {
      throw new Error(`POST /api/v2/tables/createTables omitted '${entity.name}'`);
    }
    viewsByEntity.set(entity.name, Object.fromEntries(tbl.views.map((v) => [v.name, v.id])));
    fieldsByTableId.set(tbl.id, [...tbl.fields]);
  }
  return { phaseBLinksCreated: 0, deferredByEntity, viewsByEntity, fieldsByTableId };
}

function hasExtraInlinedComputed(
  orderedEntities: ReadonlyArray<CompiledEntityIR>,
  inlineDeferred: ReadonlyMap<string, ReadonlySet<string>>,
  legacyDeferred: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  return orderedEntities.some((entity) => {
    const inl = inlineDeferred.get(entity.name);
    const leg = legacyDeferred.get(entity.name);
    if (!leg || leg.size === 0) return false;
    for (const fName of leg) {
      if (!inl?.has(fName)) return true;
    }
    return false;
  });
}

function isCreateTablesEndpointMissing(err: unknown): boolean {
  return err instanceof RemoteHttpError && (err.status === 404 || err.status === 501);
}

function isInlineComputedRejected(err: unknown): boolean {
  return err instanceof RemoteHttpError && (err.status === 400 || err.status === 422);
}

async function provisionPhaseABatchOrFallback(params: {
  readonly tracker: RemoteRequestTracker;
  readonly baseId: string;
  readonly ir: CompiledDomainIR;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
}): Promise<PhaseACreateResult> {
  const { tracker, baseId, ir, orderedEntities, preAlloc } = params;
  const inlineDeferred = collectUninlinedComputedNames(ir, preAlloc);
  const legacyDeferred = new Map<string, ReadonlySet<string>>(
    orderedEntities.map((entity) => [entity.name, collectDeferredFormulaNames(entity)])
  );

  try {
    return await executeCreateTablesBatchRequest({
      tracker,
      baseId,
      ir,
      orderedEntities,
      preAlloc,
      deferredByEntity: inlineDeferred,
      inlineComputed: true,
    });
  } catch (err) {
    const canRetryLegacyBatch =
      hasExtraInlinedComputed(orderedEntities, inlineDeferred, legacyDeferred) &&
      isInlineComputedRejected(err);
    if (canRetryLegacyBatch) {
      try {
        return await executeCreateTablesBatchRequest({
          tracker,
          baseId,
          ir,
          orderedEntities,
          preAlloc,
          deferredByEntity: legacyDeferred,
          inlineComputed: false,
        });
      } catch (legacyErr) {
        if (!isCreateTablesEndpointMissing(legacyErr)) throw legacyErr;
      }
    } else if (!isCreateTablesEndpointMissing(err)) {
      throw err;
    }
  }

  const fallbackA = await provisionPhaseATables({
    tracker,
    baseId,
    orderedEntities,
    preAlloc,
    auth: ir.auth,
  });
  const phaseBLinksCreated = await provisionPhaseBLinks({
    tracker,
    deferredLinks: fallbackA.deferredLinks,
    preAlloc,
  });
  const liveTables = await mapWithConcurrency(orderedEntities, getRemoteConcurrencyCap(), (e) =>
    fetchRemoteTable(tracker, baseId, preAlloc.get(e.name)!.tableId)
  );
  return {
    phaseBLinksCreated,
    deferredByEntity: fallbackA.deferredByEntity,
    viewsByEntity: fallbackA.viewsByEntity,
    fieldsByTableId: new Map(liveTables.map((t) => [t.id, [...t.fields]])),
  };
}

type ComputedItem = { readonly entity: CompiledEntityIR; readonly field: CompiledFieldIR };

function isComputedItemReadyInWave(params: {
  readonly item: ComputedItem;
  readonly ir: CompiledDomainIR;
  readonly readyFields: ReadonlyMap<string, ReadonlySet<string>>;
}): boolean {
  return isComputedFieldReady({
    ir: params.ir,
    entity: params.item.entity,
    field: params.item.field,
    ready: params.readyFields,
  });
}

function partitionComputedFieldsIntoWaves(params: {
  readonly ir: CompiledDomainIR;
  readonly orderedComputed: ReadonlyArray<ComputedItem>;
  readonly existingFieldsByEntity: ReadonlyMap<string, ReadonlySet<string>>;
}): ReadonlyArray<ReadonlyArray<ComputedItem>> {
  const { ir, orderedComputed, existingFieldsByEntity } = params;
  const readyFields = new Map<string, Set<string>>(
    Array.from(existingFieldsByEntity.entries(), ([name, set]) => [name, new Set(set)])
  );
  let pending = [...orderedComputed];
  const waves: ComputedItem[][] = [];

  while (pending.length > 0) {
    const waveItems: ComputedItem[] = [];
    const nextPending: ComputedItem[] = [];
    for (const item of pending) {
      if (isComputedItemReadyInWave({ item, ir, readyFields })) {
        waveItems.push(item);
      } else {
        nextPending.push(item);
      }
    }
    if (waveItems.length === 0) {
      throw new Error(
        `Unresolved Phase B computed wave dependencies: ${pending.map((p) => `${p.entity.name}.${p.field.logicalName}`).join(', ')}`
      );
    }
    for (const item of waveItems) {
      let hostSet = readyFields.get(item.entity.name);
      if (!hostSet) {
        hostSet = new Set();
        readyFields.set(item.entity.name, hostSet);
      }
      hostSet.add(item.field.logicalName);
    }
    waves.push(waveItems);
    pending = nextPending;
  }

  return waves;
}

function groupWaveItemsByEntity(
  wave: ReadonlyArray<ComputedItem>
): ReadonlyArray<ReadonlyArray<ComputedItem>> {
  const byEntity = new Map<string, ComputedItem[]>();
  for (const item of wave) {
    const list = byEntity.get(item.entity.name) ?? [];
    list.push(item);
    byEntity.set(item.entity.name, list);
  }
  return Array.from(byEntity.values());
}

async function provisionComputedEntitySequence(params: {
  readonly items: ReadonlyArray<ComputedItem>;
  readonly tracker: RemoteRequestTracker;
  readonly ir: CompiledDomainIR;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly fieldsByTableId: ReadonlyMap<string, RemoteFieldDto[]>;
}): Promise<number> {
  const { items, tracker, ir, preAlloc, fieldsByTableId } = params;
  let created = 0;
  for (const { entity, field } of items) {
    const alloc = preAlloc.get(entity.name)!;
    if (field.type === 'formula') {
      await provisionRemotePhaseBFormulaField({ tracker, field, alloc, fieldsByTableId });
    } else if (field.type === 'conditionalRollup' || field.type === 'conditionalLookup') {
      await provisionRemotePhaseBConditionalField({
        tracker,
        entity,
        field,
        alloc,
        preAlloc,
        fieldsByTableId,
      });
    } else {
      await provisionRemotePhaseBRelationField({
        tracker,
        ir,
        entity,
        field,
        alloc,
        preAlloc,
        fieldsByTableId,
      });
    }
    created += 1;
  }
  return created;
}

function applyExternalBindingsToPreAlloc(
  preAlloc: Map<string, PreAllocEntry>,
  externalBindings: Readonly<Record<string, EntityBinding>> | undefined
): void {
  if (!externalBindings) return;
  for (const [extName, extBinding] of Object.entries(externalBindings)) {
    preAlloc.set(extName, {
      tableId: extBinding.tableId,
      ...(extBinding.baseId ? { baseId: extBinding.baseId } : {}),
      primaryFieldId: extBinding.primaryFieldId,
      fieldIds: { ...extBinding.fields },
    });
  }
}

function mergeExternalBindings(
  bindings: DomainBindings,
  allEntities: ReadonlyArray<CompiledEntityIR>,
  externalBindings: Readonly<Record<string, EntityBinding>> | undefined
): DomainBindings {
  if (!externalBindings || Object.keys(externalBindings).length === 0) return bindings;
  const merged: Record<string, EntityBinding> = { ...bindings.entities };
  for (const ext of allEntities) {
    if (ext.ownership !== 'external') continue;
    const extB = externalBindings[ext.name];
    if (extB) merged[ext.name] = { ...extB, ownership: 'external' };
  }
  return { ...bindings, entities: merged };
}

function registerExternalPresentFields(
  existingFieldsByEntity: Map<string, Set<string>>,
  allEntities: ReadonlyArray<CompiledEntityIR>,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): void {
  for (const ext of allEntities) {
    if (ext.ownership !== 'external') continue;
    const alloc = preAlloc.get(ext.name);
    if (alloc) existingFieldsByEntity.set(ext.name, new Set(Object.keys(alloc.fieldIds)));
  }
}

export async function provisionDomainToRemoteHttp(
  params: RemoteTeableConfig & {
    readonly ir: CompiledDomainIR;
    readonly externalBindings?: Readonly<Record<string, EntityBinding>>;
    readonly onPartialBindings?: (partialBindings: DomainBindings) => Promise<void> | void;
  }
): Promise<RemoteProvisionResult> {
  const startedAt = Date.now();
  const { ir, baseId, externalBindings } = params;
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  const preAlloc = preAllocateDomainIds(ir);
  applyExternalBindingsToPreAlloc(preAlloc, externalBindings);
  const allOrderedEntities = ir.creationOrder.map((name) =>
    ir.entities.find((e) => e.name === name)!
  );
  const orderedEntities = allOrderedEntities.filter((e) => e.ownership !== 'external');
  const withExternal = (b: DomainBindings) =>
    mergeExternalBindings(b, allOrderedEntities, externalBindings);

  if (orderedEntities.length === 0) {
    return {
      bindings: withExternal(
        buildFinalBindings({
          ir,
          orderedEntities,
          preAlloc,
          viewsByEntity: new Map(),
        })
      ),
      stats: {
        tablesCreated: 0,
        phaseBLinksCreated: 0,
        phaseBComputedCreated: 0,
        httpRequests: 0,
        durationMs: Date.now() - startedAt,
      },
      health: {
        ok: true,
        tablesChecked: 0,
        erroredFields: [],
        kanbanViews: [],
      },
    };
  }

  const { phaseBLinksCreated, deferredByEntity, viewsByEntity, fieldsByTableId } =
    await provisionPhaseABatchOrFallback({ tracker, baseId, ir, orderedEntities, preAlloc });

  await params.onPartialBindings?.(
    withExternal(
      buildPartialBindings({ ir, orderedEntities, preAlloc, viewsByEntity, fieldsByTableId })
    )
  );

  const existingFieldsByEntity = collectPresentFieldNamesByEntity({
    entities: orderedEntities,
    preAlloc,
    fieldsByTableId,
  });
  registerExternalPresentFields(existingFieldsByEntity, allOrderedEntities, preAlloc);
  const orderedComputed = orderPhaseBComputedFields({
    ir,
    orderedEntities,
    deferredByEntity,
    existingFieldsByEntity,
  });
  const computedWaves = partitionComputedFieldsIntoWaves({
    ir,
    orderedComputed,
    existingFieldsByEntity,
  });

  let phaseBComputedCreated = 0;
  const patchedKanbanStacksByEntity = new Map<string, Map<string, string>>();
  try {
    for (const wave of computedWaves) {
      const entityGroups = groupWaveItemsByEntity(wave);
      const counts = await mapWithConcurrency(entityGroups, getRemoteConcurrencyCap(), (items) =>
        provisionComputedEntitySequence({ items, tracker, ir, preAlloc, fieldsByTableId })
      );
      for (const n of counts) phaseBComputedCreated += n;
      await params.onPartialBindings?.(
        withExternal(
          buildPartialBindings({ ir, orderedEntities, preAlloc, viewsByEntity, fieldsByTableId })
        )
      );
    }

    const richViewEntities = orderedEntities.filter((e) =>
      e.views.some((v) => hasRichViewConfig(v))
    );
    await mapWithConcurrency(richViewEntities, getRemoteConcurrencyCap(), async (entity) => {
      const alloc = preAlloc.get(entity.name)!;
      const patched = await configureRemoteKanbanViews({
        tracker,
        entity,
        tableId: alloc.tableId,
        fieldIds: alloc.fieldIds,
        views: viewsByEntity.get(entity.name) ?? {},
      });
      recordPatchedKanbanStacks(patchedKanbanStacksByEntity, entity.name, patched);
    });
  } catch (err) {
    await params.onPartialBindings?.(
      withExternal(
        buildPartialBindings({ ir, orderedEntities, preAlloc, viewsByEntity, fieldsByTableId })
      )
    );
    throw err;
  }

  return {
    bindings: withExternal(buildFinalBindings({ ir, orderedEntities, preAlloc, viewsByEntity })),
    stats: {
      tablesCreated: orderedEntities.length,
      phaseBLinksCreated,
      phaseBComputedCreated,
      httpRequests: tracker.getCount(),
      durationMs: Date.now() - startedAt,
    },
    health: buildRemoteProvisionHealth({
      orderedEntities,
      preAlloc,
      fieldsByTableId,
      viewsByEntity,
      patchedKanbanStacksByEntity,
    }),
  };
}

function getRemotePlanRank(
  item: PlannedChangeItem,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): number {
  if (item.level !== 'L1' || !item.entityName) return 5;
  if (item.action === 'create' && !item.fieldName && !item.target.includes('.views.')) return 0;
  if (item.action === 'update') return 1;
  if (item.action === 'create' && item.fieldName) {
    const field = entityMap
      .get(item.entityName)
      ?.fields.find((f) => f.logicalName === item.fieldName);
    if (field && isComputedKind(field.type)) {
      return 3;
    }
    return 2;
  }
  if (item.target.includes('.views.')) return 4;
  return 5;
}

type RemotePlanApplyContext = {
  readonly tracker: RemoteRequestTracker;
  readonly baseId: string;
  readonly ir: CompiledDomainIR;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly ensureTableFields: (tableId: string) => Promise<RemoteFieldDto[]>;
  readonly tableFieldsCache: Map<string, RemoteFieldDto[]>;
  readonly tableViewsCache?: Map<string, ReadonlyArray<RemoteViewDto>>;
  readonly createdEntityNames: Set<string>;
  readonly createdViewKeys: Set<string>;
  readonly patchedKanbanStacksByEntity: Map<string, Map<string, string>>;
};

async function applyRemoteCreateView(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  viewName: string
): Promise<void> {
  const viewDef = entity.views.find((v) => v.name === viewName)!;
  const binding = ctx.nextEntities[entity.name]!;
  const existingLiveView = ctx.tableViewsCache
    ?.get(binding.tableId)
    ?.find((v) => v.name === viewDef.name && v.type === viewDef.type && typeof v.id === 'string');
  let createdViewId: string | undefined;
  let viewId = existingLiveView?.id;
  if (!viewId) {
    const createdView = await ctx.tracker.request<RemoteViewDto>(
      'POST',
      `/api/table/${binding.tableId}/view`,
      { name: viewDef.name, type: viewDef.type }
    );
    createdViewId = createdView.id;
    viewId = createdView.id ?? viewDef.name;
  }
  const nextViews = { ...binding.views, [viewDef.name]: viewId };
  const nextViewMeta = {
    ...(binding.viewMeta ?? {}),
    [viewDef.name]: computeViewConfigFingerprint(viewDef),
  };
  try {
    const patched = await configureRemoteKanbanViews({
      tracker: ctx.tracker,
      entity,
      tableId: binding.tableId,
      fieldIds: binding.fields,
      views: nextViews,
      viewNames: new Set([viewDef.name]),
    });
    ctx.nextEntities[entity.name] = {
      ...binding,
      views: nextViews,
      viewMeta: nextViewMeta,
    };
    ctx.createdViewKeys.add(`${entity.name}:${viewDef.name}`);
    recordPatchedKanbanStacks(ctx.patchedKanbanStacksByEntity, entity.name, patched);
  } catch (err) {
    if (createdViewId) {
      await ctx.tracker
        .request('DELETE', `/api/table/${binding.tableId}/view/${createdViewId}`)
        .catch(() => undefined);
    }
    throw err;
  }
}

async function applyRemoteUpdateView(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  viewName: string
): Promise<void> {
  const viewDef = entity.views.find((v) => v.name === viewName);
  const binding = ctx.nextEntities[entity.name];
  if (!viewDef || !binding) return;
  const viewId = binding.views[viewName];
  if (!viewId) return;
  const richDef = toRichViewDef(viewDef);
  if (richDef) {
    await applyRemoteViewOps({
      tracker: ctx.tracker,
      entityName: entity.name,
      tableId: binding.tableId,
      fieldIds: binding.fields,
      viewDef,
      richDef,
      viewId,
      patched: new Map<string, string>(),
    });
  }
  ctx.nextEntities[entity.name] = {
    ...binding,
    viewMeta: {
      ...(binding.viewMeta ?? {}),
      [viewDef.name]: computeViewConfigFingerprint(viewDef),
    },
  };
}

function buildExistingFieldsMapForNewEntity(
  nextEntities: Readonly<Record<string, EntityBinding>>,
  entity: CompiledEntityIR,
  deferred: ReadonlySet<string>
): Map<string, Set<string>> {
  const existingFieldsByEntity = new Map<string, Set<string>>(
    Object.entries(nextEntities)
      .filter(([name]) => name !== entity.name)
      .map(([name, binding]) => [name, new Set(Object.keys(binding.fields))])
  );
  const presentSelf = new Set(
    entity.fields
      .filter(
        (f) =>
          !f.rollup &&
          !f.lookup &&
          !f.conditionalRollup &&
          !f.conditionalLookup &&
          !(f.type === 'formula' && deferred.has(f.logicalName))
      )
      .map((f) => f.logicalName)
  );
  existingFieldsByEntity.set(entity.name, presentSelf);
  return existingFieldsByEntity;
}

async function provisionNewEntityPhaseBComputed(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  deferred: ReadonlySet<string>,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): Promise<void> {
  const existingFieldsByEntity = buildExistingFieldsMapForNewEntity(
    ctx.nextEntities,
    entity,
    deferred
  );
  const orderedComputed = orderPhaseBComputedFields({
    ir: ctx.ir,
    orderedEntities: [entity],
    deferredByEntity: new Map([[entity.name, deferred]]),
    existingFieldsByEntity,
  });
  const alloc = preAlloc.get(entity.name)!;
  for (const { field } of orderedComputed) {
    if (field.type === 'formula') {
      await provisionRemotePhaseBFormulaField({
        tracker: ctx.tracker,
        field,
        alloc,
        fieldsByTableId: ctx.tableFieldsCache,
      });
    } else if (field.type === 'conditionalRollup' || field.type === 'conditionalLookup') {
      await provisionRemotePhaseBConditionalField({
        tracker: ctx.tracker,
        entity,
        field,
        alloc,
        preAlloc,
        fieldsByTableId: ctx.tableFieldsCache,
      });
    } else {
      await provisionRemotePhaseBRelationField({
        tracker: ctx.tracker,
        ir: ctx.ir,
        entity,
        field,
        alloc,
        preAlloc,
        fieldsByTableId: ctx.tableFieldsCache,
      });
    }
  }
}

async function applyRemoteCreateEntity(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR
): Promise<void> {
  const tableId = TableId.generate()._unsafeUnwrap().toString();
  const fieldIds: Record<string, string> = Object.fromEntries(
    entity.fields.map((f) => [f.logicalName, FieldId.generate()._unsafeUnwrap().toString()])
  );
  const primaryFieldId = fieldIds[entity.primaryFieldName]!;
  const metaMap = new Map(buildAllMetaMap(ctx.nextEntities));
  metaMap.set(entity.name, { tableId, primaryFieldId });
  const selfLinkNames = new Set(
    entity.fields
      .filter((f) => f.type === 'link' && f.link?.targetEntity === entity.name)
      .map((f) => f.logicalName)
  );
  const deferred = collectDeferredFormulaNames(entity, selfLinkNames);
  const baseFields = entity.fields
    .map((f) =>
      selfLinkNames.has(f.logicalName)
        ? undefined
        : toBaseFieldInput(f, fieldIds[f.logicalName]!, fieldIds, metaMap, deferred, undefined, {
            omitNotNull: shouldOmitPhysicalNotNull(f, entity.name, ctx.ir.auth),
          })
    )
    .filter((x): x is ITableFieldInput => x !== undefined);

  const createResp = await ctx.tracker.request<{
    readonly ok: boolean;
    readonly data: { readonly table: RemoteTableDto };
  }>('POST', '/api/v2/tables/create', {
    baseId: ctx.baseId,
    tableId,
    name: entity.displayName ?? entity.name,
    fields: baseFields,
    views: entity.views.map((v) => ({ name: v.name, type: v.type })),
    records: [],
  });
  const createdViews = Object.fromEntries(createResp.data.table.views.map((v) => [v.name, v.id]));
  ctx.nextEntities[entity.name] = {
    tableId,
    ...(entity.displayName ? { displayName: entity.displayName } : {}),
    primaryFieldId,
    writeMode: entity.writeMode,
    ...(entity.removalPolicy ? { removalPolicy: entity.removalPolicy } : {}),
    fields: fieldIds,
    fieldMeta: collectEntityMeta(entity),
    views: createdViews,
    viewMeta: buildEntityViewMeta(entity),
  };
  ctx.createdEntityNames.add(entity.name);
  const preAlloc = buildPreAllocFromBindings(ctx.ir, ctx.nextEntities);
  const hostFields = [...createResp.data.table.fields];
  ctx.tableFieldsCache.set(tableId, hostFields);

  for (const f of entity.fields) {
    if (!selfLinkNames.has(f.logicalName)) continue;
    const createdLink = await ctx.tracker.request<RemoteFieldDto>(
      'POST',
      `/api/table/${tableId}/field`,
      buildRemoteDeferredLinkRo({
        field: f,
        fieldId: fieldIds[f.logicalName]!,
        targetAlloc: preAlloc.get(entity.name)!,
      })
    );
    upsertCachedField(ctx.tableFieldsCache, tableId, createdLink);
  }

  for (const targetName of Object.keys(ctx.nextEntities)) {
    if (targetName !== entity.name) {
      await ctx.ensureTableFields(ctx.nextEntities[targetName]!.tableId);
    }
  }

  await provisionNewEntityPhaseBComputed(ctx, entity, deferred, preAlloc);
  const patched = await configureRemoteKanbanViews({
    tracker: ctx.tracker,
    entity,
    tableId,
    fieldIds,
    views: createdViews,
  });
  recordPatchedKanbanStacks(ctx.patchedKanbanStacksByEntity, entity.name, patched);
}

async function buildRemoteCreateFieldPayload(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  newFieldId: string,
  updatedFields: Record<string, string>
): Promise<Record<string, unknown> | undefined> {
  const basePayload = toBaseFieldInput(
    field,
    newFieldId,
    updatedFields,
    buildAllMetaMap(ctx.nextEntities),
    undefined,
    undefined,
    { omitNotNull: shouldOmitPhysicalNotNull(field, entity.name, ctx.ir.auth) }
  );
  if (basePayload) return Object.fromEntries(Object.entries(basePayload));
  if (field.conditionalRollup) {
    const rollupPayload = buildConditionalRollupFieldInput({
      id: newFieldId,
      name: field.displayName,
      spec: field.conditionalRollup,
      bindings: ctx.nextEntities,
      hostEntityName: entity.name,
    });
    return Object.fromEntries(Object.entries(rollupPayload));
  }
  if (field.conditionalLookup) {
    const lookupPayload = buildConditionalLookupFieldInput({
      id: newFieldId,
      name: field.displayName,
      spec: field.conditionalLookup,
      bindings: ctx.nextEntities,
      hostEntityName: entity.name,
    });
    return Object.fromEntries(Object.entries(lookupPayload));
  }
  if (!field.rollup && !field.lookup) return undefined;
  const binding = ctx.nextEntities[entity.name]!;
  const relSpec = (field.rollup ?? field.lookup)!;
  const preAlloc = buildPreAllocFromBindings(ctx.ir, ctx.nextEntities);
  const hostFields = await ctx.ensureTableFields(binding.tableId);
  const resolved = resolveRemoteRelationTarget({
    entity,
    hostFields,
    relSpec,
    ir: ctx.ir,
    preAlloc,
  });
  const foreignFields = await ctx.ensureTableFields(resolved.foreignTableId);
  const lookupFieldId = preAlloc.get(resolved.foreignEntityName)!.fieldIds[relSpec.targetField]!;
  const targetDto = foreignFields.find((cand) => cand.id === lookupFieldId);
  const bindingsWithField: Record<string, EntityBinding> = {
    ...ctx.nextEntities,
    [entity.name]: { ...binding, fields: updatedFields },
  };
  const filter = resolveRollupFilter({
    filter: field.rollup?.filter,
    foreignEntityName: resolved.foreignEntityName,
    hostEntityName: entity.name,
    bindings: bindingsWithField,
  });
  return buildRemotePhaseBRelationFieldRo({
    field,
    fieldId: newFieldId,
    resolved,
    lookupFieldId,
    targetFieldType: targetDto?.type,
    filter,
  });
}

async function applyRemoteCreateField(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  field: CompiledFieldIR
): Promise<void> {
  const binding = ctx.nextEntities[entity.name]!;
  const newFieldId = FieldId.generate()._unsafeUnwrap().toString();
  const updatedFields = { ...binding.fields, [field.logicalName]: newFieldId };
  const payload = await buildRemoteCreateFieldPayload(
    ctx,
    entity,
    field,
    newFieldId,
    updatedFields
  );

  if (payload) {
    let created: RemoteFieldDto;
    try {
      created = await ctx.tracker.request<RemoteFieldDto>(
        'POST',
        `/api/table/${binding.tableId}/field`,
        payload
      );
    } catch (err) {
      if (
        err instanceof RemoteHttpError &&
        err.status === 400 &&
        payload.notNull === true &&
        /required_existing_values|empty values/i.test(
          `${err.message} ${err.sourceCode ?? ''} ${err.rawBody}`
        )
      ) {
        const relaxed = { ...payload };
        delete relaxed.notNull;
        created = await ctx.tracker.request<RemoteFieldDto>(
          'POST',
          `/api/table/${binding.tableId}/field`,
          relaxed
        );
      } else {
        throw err;
      }
    }
    upsertCachedField(ctx.tableFieldsCache, binding.tableId, created);
  }

  ctx.nextEntities[entity.name] = {
    ...binding,
    fields: updatedFields,
    fieldMeta: {
      ...binding.fieldMeta,
      [field.logicalName]: buildFieldMetaEntry(field),
    },
  };
}

function toLiveSnapshotFromDto(table: RemoteTableDto): LiveTableSnapshot {
  return {
    tableId: table.id,
    name: table.name,
    fields: table.fields.map((f) => {
      const rawChoices = f.options && 'choices' in f.options ? f.options.choices : undefined;
      const choices = Array.isArray(rawChoices)
        ? rawChoices
            .map((c) => (typeof c === 'object' && c !== null && 'name' in c ? c.name : undefined))
            .filter((x): x is string => typeof x === 'string')
        : undefined;
      return {
        fieldId: f.id,
        name: f.name,
        type: f.type,
        ...(choices ? { choices } : {}),
      };
    }),
  };
}

function readResponseTableArray(raw: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object' && raw !== null) {
    if ('tables' in raw && Array.isArray(raw.tables)) return raw.tables;
    if ('data' in raw && Array.isArray(raw.data)) return raw.data;
  }
  return [];
}

async function listRemoteBaseTableIds(
  tracker: RemoteRequestTracker,
  baseId: string
): Promise<ReadonlySet<string> | undefined> {
  try {
    const raw = await tracker.request<unknown>(
      'GET',
      `/api/base/${encodeURIComponent(baseId)}/table`
    );
    const rows = readResponseTableArray(raw);
    return new Set(
      rows
        .map((r) => (typeof r === 'object' && r !== null && 'id' in r ? r.id : undefined))
        .filter((id): id is string => typeof id === 'string')
    );
  } catch (err) {
    if (
      err instanceof RemoteHttpError &&
      (err.status === 404 || err.status === 405 || err.status === 501)
    ) {
      return undefined;
    }
    throw err;
  }
}

async function fetchRemoteLiveSnapshots(
  tracker: RemoteRequestTracker,
  baseId: string,
  prevBindings: DomainBindings,
  tableFieldsCache?: Map<string, RemoteFieldDto[]>,
  tableViewsCache?: Map<string, ReadonlyArray<RemoteViewDto>>
): Promise<Record<string, LiveTableSnapshot>> {
  const snapshots: Record<string, LiveTableSnapshot> = {};
  const liveIds = await listRemoteBaseTableIds(tracker, baseId);
  const seenTableIds = new Set<string>();
  for (const binding of Object.values(prevBindings.entities)) {
    if (binding.ownership === 'external') continue;
    if (seenTableIds.has(binding.tableId)) continue;
    seenTableIds.add(binding.tableId);
    if (liveIds && !liveIds.has(binding.tableId)) continue;
    try {
      const table = await fetchRemoteTable(tracker, baseId, binding.tableId);
      tableFieldsCache?.set(table.id, [...table.fields]);
      tableViewsCache?.set(table.id, [...table.views]);
      snapshots[binding.tableId] = toLiveSnapshotFromDto(table);
    } catch (err) {
      if (!(err instanceof RemoteHttpError && err.status === 404)) throw err;
    }
  }
  return snapshots;
}

async function deleteRemoteFieldIgnoring404(
  tracker: RemoteRequestTracker,
  tableId: string,
  fieldId: string,
  tableFieldsCache?: Map<string, RemoteFieldDto[]>
): Promise<void> {
  try {
    await tracker.request('DELETE', `/api/table/${tableId}/field/${fieldId}`);
  } catch (err) {
    if (!(err instanceof RemoteHttpError && err.status === 404)) throw err;
  }
  const cached = tableFieldsCache?.get(tableId);
  if (cached) {
    tableFieldsCache?.set(
      tableId,
      cached.filter((f) => f.id !== fieldId)
    );
  }
}

async function runRemotePhase1Renames(params: {
  readonly tracker: RemoteRequestTracker;
  readonly baseId: string;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly entityRenames: ReadonlyArray<PlannedChangeItem>;
  readonly fieldRenames: ReadonlyArray<PlannedChangeItem>;
  readonly tableFieldsCache: Map<string, RemoteFieldDto[]>;
  readonly checkpoint: () => Promise<void>;
}): Promise<number> {
  const {
    tracker,
    baseId,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    entityRenames,
    fieldRenames,
    tableFieldsCache,
    checkpoint,
  } = params;
  let applied = 0;
  for (const item of entityRenames) {
    const oldName = item.previousName!;
    const entity = entityMap.get(item.entityName!)!;
    const binding = nextEntities[oldName] ?? nextEntities[entity.name];
    if (!binding) continue;
    await tracker.request('PUT', `/api/base/${baseId}/table/${binding.tableId}/name`, {
      name: entity.displayName ?? entity.name,
    });
    applyEntityRenameToState({ nextEntities, existingFieldsByEntity, oldName, entity });
    applied += 1;
    await checkpoint();
  }
  for (const item of fieldRenames) {
    const entityName = item.entityName!;
    const oldFieldName = item.previousName!;
    const entity = entityMap.get(entityName)!;
    const field = entity.fields.find((f) => f.logicalName === item.fieldName)!;
    const binding = nextEntities[entityName];
    const fieldId = binding?.fields[oldFieldName];
    if (!binding || !fieldId) continue;
    const patched = await tracker.request<RemoteFieldDto>(
      'PATCH',
      `/api/table/${binding.tableId}/field/${fieldId}`,
      {
        name: field.displayName,
      }
    );
    upsertCachedField(tableFieldsCache, binding.tableId, patched);
    applyFieldRenameToState({
      nextEntities,
      existingFieldsByEntity,
      entityName,
      oldFieldName,
      field,
    });
    applied += 1;
    await checkpoint();
  }
  return applied;
}

async function applyRemoteRollupUpdate(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  fieldId: string
): Promise<void> {
  const binding = ctx.nextEntities[entity.name]!;
  const preAlloc = buildPreAllocFromBindings(ctx.ir, ctx.nextEntities);
  const hostFields = await ctx.ensureTableFields(binding.tableId);
  const resolved = resolveRemoteRelationTarget({
    entity,
    hostFields,
    relSpec: field.rollup!,
    ir: ctx.ir,
    preAlloc,
  });
  const lookupFieldId = preAlloc.get(resolved.foreignEntityName)!.fieldIds[
    field.rollup!.targetField
  ]!;
  const filter = resolveRollupFilter({
    filter: field.rollup!.filter,
    foreignEntityName: resolved.foreignEntityName,
    hostEntityName: entity.name,
    bindings: ctx.nextEntities,
  });
  const formatting = field.formatting ? buildFormattingDto(field.formatting) : undefined;
  const converted = await ctx.tracker.request<RemoteFieldDto>(
    'PUT',
    `/api/table/${binding.tableId}/field/${fieldId}/convert`,
    {
      name: field.displayName,
      type: 'rollup',
      options: {
        expression: field.rollup!.expression,
        ...(formatting ? { formatting } : {}),
      },
      lookupOptions: {
        foreignTableId: resolved.foreignTableId,
        linkFieldId: resolved.linkFieldId,
        lookupFieldId,
        ...(filter ? { filter } : {}),
      },
    }
  );
  upsertCachedField(ctx.tableFieldsCache, binding.tableId, converted);
}

async function replaceRemoteFieldOnTypeChange(params: {
  readonly ctx: RemotePlanApplyContext;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldId: string;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly createComputedAndViews: PlannedChangeItem[];
}): Promise<void> {
  const { ctx, entity, field, fieldId, existingFieldsByEntity, createComputedAndViews } = params;
  const binding = ctx.nextEntities[entity.name]!;
  await deleteRemoteFieldIgnoring404(ctx.tracker, binding.tableId, fieldId, ctx.tableFieldsCache);
  pruneDeletedFieldFromBindings(
    ctx.nextEntities,
    existingFieldsByEntity,
    entity.name,
    field.logicalName
  );
  if (isComputedKind(field.type)) {
    createComputedAndViews.push({
      level: 'L1',
      action: 'create',
      target: `${entity.name}.${field.logicalName}`,
      summary: `Recreate replaced ${field.type} field '${field.logicalName}' on '${entity.name}'`,
      entityName: entity.name,
      fieldName: field.logicalName,
    });
    return;
  }
  await applyRemoteCreateField(ctx, entity, field);
  existingFieldsByEntity.get(entity.name)?.add(field.logicalName);
}

async function applyRemoteFieldTypeChange(params: {
  readonly ctx: RemotePlanApplyContext;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly previousType: string | undefined;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly createComputedAndViews: PlannedChangeItem[];
}): Promise<void> {
  const { ctx, entity, field, previousType, existingFieldsByEntity, createComputedAndViews } =
    params;
  const binding = ctx.nextEntities[entity.name]!;
  const fieldId = binding.fields[field.logicalName]!;
  const canTryInPlaceConvert =
    !isComputedKind(previousType) &&
    !isComputedKind(field.type) &&
    previousType !== 'link' &&
    field.type !== 'link';

  if (canTryInPlaceConvert) {
    try {
      const converted = await ctx.tracker.request<RemoteFieldDto>(
        'PUT',
        `/api/table/${binding.tableId}/field/${fieldId}/convert`,
        toConvertFieldPayload(field, binding, buildAllMetaMap(ctx.nextEntities), {
          omitNotNull: shouldOmitPhysicalNotNull(field, entity.name, ctx.ir.auth),
        })
      );
      upsertCachedField(ctx.tableFieldsCache, binding.tableId, converted);
      ctx.nextEntities[entity.name] = {
        ...binding,
        fieldMeta: { ...binding.fieldMeta, [field.logicalName]: buildFieldMetaEntry(field) },
      };
      return;
    } catch (err) {
      if (!(err instanceof RemoteHttpError) || field.isPrimary) throw err;
    }
  }

  await replaceRemoteFieldOnTypeChange({
    ctx,
    entity,
    field,
    fieldId,
    existingFieldsByEntity,
    createComputedAndViews,
  });
}

async function putRemoteFieldConvertWithNotNullFallback(
  ctx: RemotePlanApplyContext,
  tableId: string,
  fieldId: string,
  convertBody: Record<string, unknown>
): Promise<RemoteFieldDto | undefined> {
  try {
    return await ctx.tracker.request<RemoteFieldDto>(
      'PUT',
      `/api/table/${tableId}/field/${fieldId}/convert`,
      convertBody
    );
  } catch (err) {
    if (
      err instanceof RemoteHttpError &&
      err.status === 400 &&
      /required_existing_values|empty values/i.test(
        `${err.message} ${err.sourceCode ?? ''} ${err.rawBody}`
      )
    ) {
      await ctx.tracker.request('PATCH', `/api/table/${tableId}/field/${fieldId}`, {
        notNull: false,
      });
      return await ctx.tracker.request<RemoteFieldDto>(
        'PUT',
        `/api/table/${tableId}/field/${fieldId}/convert`,
        convertBody
      );
    }
    throw err;
  }
}

async function applyRemoteSameTypeUpdate(
  ctx: RemotePlanApplyContext,
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  taskKind: Phase3UpdateTask['kind']
): Promise<void> {
  const binding = ctx.nextEntities[entity.name]!;
  const fieldId = binding.fields[field.logicalName]!;
  if (field.type === 'rollup' && field.rollup) {
    await applyRemoteRollupUpdate(ctx, entity, field, fieldId);
  } else {
    const patchPayload = buildUpdateFieldPayload(field, binding);
    const oldMeta = binding.fieldMeta[field.logicalName];
    if (patchPayload && shouldIncludeFieldOptionsOnUpdate(field, taskKind, oldMeta)) {
      const converted = await putRemoteFieldConvertWithNotNullFallback(
        ctx,
        binding.tableId,
        fieldId,
        {
          name: field.displayName,
          ...patchPayload,
        }
      );
      upsertCachedField(ctx.tableFieldsCache, binding.tableId, converted);
    } else {
      const patched = await ctx.tracker.request<RemoteFieldDto>(
        'PATCH',
        `/api/table/${binding.tableId}/field/${fieldId}`,
        {
          name: field.displayName,
        }
      );
      upsertCachedField(ctx.tableFieldsCache, binding.tableId, patched);
    }
  }
  ctx.nextEntities[entity.name] = {
    ...binding,
    fieldMeta: { ...binding.fieldMeta, [field.logicalName]: buildFieldMetaEntry(field) },
  };
}

async function applyRemoteDeleteFields(
  ctx: RemotePlanApplyContext,
  existingFieldsByEntity: Map<string, Set<string>>,
  deleteFieldItems: ReadonlyArray<PlannedChangeItem>,
  checkpoint: () => Promise<void>
): Promise<number> {
  let deletedFields = 0;
  for (const item of deleteFieldItems) {
    const entityName = item.entityName;
    const fieldName = item.fieldName;
    if (!entityName || !fieldName) continue;
    const binding = ctx.nextEntities[entityName];
    const fieldId = binding?.fields[fieldName];
    if (!binding || !fieldId) continue;
    await deleteRemoteFieldIgnoring404(ctx.tracker, binding.tableId, fieldId, ctx.tableFieldsCache);
    pruneDeletedFieldFromBindings(ctx.nextEntities, existingFieldsByEntity, entityName, fieldName);
    deletedFields += 1;
    await checkpoint();
  }
  return deletedFields;
}

async function applyRemoteDeleteEntities(
  tracker: RemoteRequestTracker,
  baseId: string,
  nextEntities: Record<string, EntityBinding>,
  existingFieldsByEntity: Map<string, Set<string>>,
  deleteEntityItems: ReadonlyArray<PlannedChangeItem>,
  checkpoint: () => Promise<void>,
  tableFieldsCache?: Map<string, RemoteFieldDto[]>
): Promise<number> {
  let deletedEntities = 0;
  for (const item of deleteEntityItems) {
    const entityName = item.entityName;
    if (!entityName) continue;
    const binding = nextEntities[entityName];
    if (!binding) continue;
    try {
      await tracker.request('DELETE', `/api/base/${baseId}/table/${binding.tableId}`);
    } catch (err) {
      if (!(err instanceof RemoteHttpError && err.status === 404)) throw err;
    }
    tableFieldsCache?.delete(binding.tableId);
    delete nextEntities[entityName];
    existingFieldsByEntity.delete(entityName);
    deletedEntities += 1;
    await checkpoint();
  }
  return deletedEntities;
}

async function applyRemotePhase4AndKanban(params: {
  readonly ctx: RemotePlanApplyContext;
  readonly ir: CompiledDomainIR;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly createBaseFields: ReadonlyArray<PlannedChangeItem>;
  readonly createComputedAndViews: ReadonlyArray<PlannedChangeItem>;
  readonly checkpoint: () => Promise<void>;
}): Promise<number> {
  const {
    ctx,
    ir,
    entityMap,
    existingFieldsByEntity,
    createBaseFields,
    createComputedAndViews,
    checkpoint,
  } = params;
  const orderedPhase4 = orderEvolvePlanItems({
    ir,
    items: createComputedAndViews,
    entityMap,
    existingFieldsByEntity,
    getRank: getRemotePlanRank,
  });
  let applied = 0;
  for (const item of orderedPhase4) {
    const entity = entityMap.get(item.entityName!)!;
    if (item.target.includes('.views.')) {
      await applyRemoteCreateView(ctx, entity, item.target.split('.views.')[1]!);
    } else if (item.fieldName) {
      await applyRemoteCreateField(
        ctx,
        entity,
        entity.fields.find((f) => f.logicalName === item.fieldName)!
      );
      existingFieldsByEntity.get(entity.name)?.add(item.fieldName);
    }
    applied += 1;
    await checkpoint();
  }
  const createdFieldItems = [...createBaseFields, ...orderedPhase4];
  for (const entity of ir.entities) {
    const viewNames = new Set(
      entity.views
        .filter(
          (v) =>
            v.type === 'kanban' &&
            v.groupBy &&
            createdFieldItems.some(
              (item) => item.entityName === entity.name && item.fieldName === v.groupBy
            )
        )
        .map((v) => v.name)
    );
    if (viewNames.size === 0) continue;
    const binding = ctx.nextEntities[entity.name];
    if (!binding) continue;
    const patched = await configureRemoteKanbanViews({
      tracker: ctx.tracker,
      entity,
      tableId: binding.tableId,
      fieldIds: binding.fields,
      views: binding.views,
      viewNames,
    });
    recordPatchedKanbanStacks(ctx.patchedKanbanStacksByEntity, entity.name, patched);
  }
  return applied;
}

async function applyRemotePhase5PruneAndDelete(params: {
  readonly ctx: RemotePlanApplyContext;
  readonly baseId: string;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly pruneFields: ReadonlyArray<PlannedChangeItem>;
  readonly pruneOrRetainEntities: ReadonlyArray<PlannedChangeItem>;
  readonly deleteFieldItems: ReadonlyArray<PlannedChangeItem>;
  readonly deleteEntityItems: ReadonlyArray<PlannedChangeItem>;
  readonly allowBreaking: boolean;
  readonly checkpoint: () => Promise<void>;
}): Promise<{
  readonly deletedFields: number;
  readonly deletedEntities: number;
  readonly retainedEntities: number;
}> {
  const {
    ctx,
    baseId,
    existingFieldsByEntity,
    pruneFields,
    pruneOrRetainEntities,
    deleteFieldItems,
    deleteEntityItems,
    allowBreaking,
    checkpoint,
  } = params;
  for (const item of pruneFields) {
    pruneDeletedFieldFromBindings(
      ctx.nextEntities,
      existingFieldsByEntity,
      item.entityName!,
      item.fieldName!
    );
    await checkpoint();
  }
  let retainedEntities = 0;
  for (const item of pruneOrRetainEntities) {
    const detailKind =
      item.detail &&
      typeof item.detail === 'object' &&
      'kind' in item.detail &&
      typeof item.detail.kind === 'string'
        ? item.detail.kind
        : undefined;
    if (detailKind === 'retainEntity') retainedEntities += 1;
    delete ctx.nextEntities[item.entityName!];
    existingFieldsByEntity.delete(item.entityName!);
    await checkpoint();
  }
  if (!allowBreaking) {
    return { deletedFields: 0, deletedEntities: 0, retainedEntities };
  }
  const deletedFields = await applyRemoteDeleteFields(
    ctx,
    existingFieldsByEntity,
    deleteFieldItems,
    checkpoint
  );
  const deletedEntities = await applyRemoteDeleteEntities(
    ctx.tracker,
    baseId,
    ctx.nextEntities,
    existingFieldsByEntity,
    deleteEntityItems,
    checkpoint,
    ctx.tableFieldsCache
  );
  return { deletedFields, deletedEntities, retainedEntities };
}

export async function applyDomainPlanToRemoteHttp(
  params: RemoteTeableConfig & {
    readonly ir: CompiledDomainIR;
    readonly prevBindings: DomainBindings;
    readonly allowBreaking?: boolean;
    readonly onDelete?: RemovalPolicy;
    readonly liveSnapshots?: Readonly<Record<string, LiveTableSnapshot>>;
    readonly syncWithLive?: boolean;
    readonly onPartialBindings?: (partialBindings: DomainBindings) => Promise<void> | void;
  }
): Promise<RemoteApplyPlanResult> {
  const startedAt = Date.now();
  const { ir, prevBindings, baseId, allowBreaking = false, syncWithLive = false } = params;
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  const tableFieldsCache = new Map<string, RemoteFieldDto[]>();
  const tableViewsCache = new Map<string, ReadonlyArray<RemoteViewDto>>();
  const effectiveSnapshots =
    params.liveSnapshots ??
    (syncWithLive
      ? await fetchRemoteLiveSnapshots(
          tracker,
          baseId,
          prevBindings,
          tableFieldsCache,
          tableViewsCache
        )
      : undefined);
  const plan = planDomainChanges(ir, prevBindings, effectiveSnapshots, {
    onDelete: params.onDelete,
  });

  assertNoBlockingPlanIssues(plan, allowBreaking);

  const entityMap = new Map(ir.entities.map((e) => [e.name, e]));
  const nextEntities = cloneEntitiesForEvolve(prevBindings.entities, entityMap);
  const existingFieldsByEntity = new Map<string, Set<string>>(
    Object.entries(prevBindings.entities).map(([name, b]) => [name, new Set(Object.keys(b.fields))])
  );
  const phases = partitionEvolvePlanPhases(plan.items, prevBindings.entities, entityMap);
  const checkpoint = async () => {
    await params.onPartialBindings?.(buildDomainBindingsSnapshot(ir, nextEntities, prevBindings));
  };

  let appliedItems = await runRemotePhase1Renames({
    tracker,
    baseId,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    entityRenames: phases.entityRenames,
    fieldRenames: phases.fieldRenames,
    tableFieldsCache,
    checkpoint,
  });

  const createdEntityNames = new Set<string>();
  const createdViewKeys = new Set<string>();
  const patchedKanbanStacksByEntity = new Map<string, Map<string, string>>();
  const ctx: RemotePlanApplyContext = {
    tracker,
    baseId,
    ir,
    nextEntities,
    tableFieldsCache,
    tableViewsCache,
    createdEntityNames,
    createdViewKeys,
    patchedKanbanStacksByEntity,
    ensureTableFields: async (tableId) => {
      const cached = tableFieldsCache.get(tableId);
      if (cached) return cached;
      const t = await fetchRemoteTable(tracker, baseId, tableId);
      const list = [...t.fields];
      tableFieldsCache.set(tableId, list);
      tableViewsCache.set(tableId, [...t.views]);
      return list;
    },
  };

  for (const item of phases.createEntities) {
    const entity = entityMap.get(item.entityName!)!;
    await applyRemoteCreateEntity(ctx, entity);
    existingFieldsByEntity.set(entity.name, new Set(entity.fields.map((f) => f.logicalName)));
    appliedItems += 1;
    await checkpoint();
  }
  for (const item of phases.createBaseFields) {
    const entity = entityMap.get(item.entityName!)!;
    const field = entity.fields.find((f) => f.logicalName === item.fieldName!)!;
    await applyRemoteCreateField(ctx, entity, field);
    existingFieldsByEntity.get(entity.name)?.add(field.logicalName);
    appliedItems += 1;
    await checkpoint();
  }
  for (const task of phases.updateFields) {
    const entity = entityMap.get(task.entityName)!;
    const field = entity.fields.find((f) => f.logicalName === task.fieldName)!;
    if (task.kind === 'changeFieldType') {
      await applyRemoteFieldTypeChange({
        ctx,
        entity,
        field,
        previousType: task.previousType,
        existingFieldsByEntity,
        createComputedAndViews: phases.createComputedAndViews,
      });
    } else {
      await applyRemoteSameTypeUpdate(ctx, entity, field, task.kind);
    }
    appliedItems += 1;
    await checkpoint();
  }

  appliedItems += await applyRemotePhase4AndKanban({
    ctx,
    ir,
    entityMap,
    existingFieldsByEntity,
    createBaseFields: phases.createBaseFields,
    createComputedAndViews: phases.createComputedAndViews,
    checkpoint,
  });

  for (const item of phases.updateViews) {
    const entity = entityMap.get(item.entityName!)!;
    const viewName = item.target.split('.views.')[1]!;
    await applyRemoteUpdateView(ctx, entity, viewName);
    appliedItems += 1;
    await checkpoint();
  }

  const { deletedFields, deletedEntities, retainedEntities } =
    await applyRemotePhase5PruneAndDelete({
      ctx,
      baseId,
      existingFieldsByEntity,
      pruneFields: phases.pruneFields,
      pruneOrRetainEntities: phases.pruneOrRetainEntities,
      deleteFieldItems: phases.deleteFieldItems,
      deleteEntityItems: phases.deleteEntityItems,
      allowBreaking,
      checkpoint,
    });

  return {
    plan,
    deletedFields,
    deletedEntities,
    retainedEntities,
    bindings: buildDomainBindingsSnapshot(ir, nextEntities, prevBindings),
    stats: {
      appliedItems,
      httpRequests: tracker.getCount(),
      durationMs: Date.now() - startedAt,
    },
    health: buildRemoteApplyHealth({
      ir,
      nextEntities,
      tableFieldsCache,
      createdEntityNames,
      createdViewKeys,
      patchedKanbanStacksByEntity,
    }),
  };
}

type EntitySeedPass1Output = {
  readonly entityName: string;
  readonly createdCount: number;
  readonly skippedCount: number;
  readonly primaryMap: Map<string, string>;
  readonly fallbackMap: Map<string, string>;
  readonly entityCreatedIds: string[];
  readonly entityDeferred: DeferredLinkUpdate[];
};

type ExistingRemoteRecordDto = {
  readonly id: string;
  readonly fields?: Readonly<Record<string, unknown>>;
};

type ExistingEntityRecordIndexes = {
  readonly uniqueFields: ReadonlyArray<CompiledFieldIR>;
  readonly existingByUniqueField: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly existingByPrimary: ReadonlyMap<string, string>;
};

const SEED_EXISTING_PAGE_SIZE = 1000;
const SEED_EXISTING_MAX_PAGES = 50;

function normalizeSeedMatchValue(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw.length > 0 ? raw : undefined;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (raw instanceof Date) return raw.toISOString();
  return undefined;
}

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractRecordsPage(resp: unknown): ReadonlyArray<ExistingRemoteRecordDto> | undefined {
  if (!isPlainRecordObject(resp) || !('records' in resp) || !Array.isArray(resp.records)) {
    return undefined;
  }
  const records: ExistingRemoteRecordDto[] = [];
  for (const item of resp.records) {
    if (!isPlainRecordObject(item) || typeof item.id !== 'string') continue;
    const fields = isPlainRecordObject(item.fields) ? item.fields : undefined;
    records.push({
      id: item.id,
      ...(fields ? { fields } : {}),
    });
  }
  return records;
}

async function fetchExistingRemoteTableRecords(
  tracker: RemoteRequestTracker,
  tableId: string
): Promise<ReadonlyArray<ExistingRemoteRecordDto>> {
  const all: ExistingRemoteRecordDto[] = [];
  for (let page = 0; page < SEED_EXISTING_MAX_PAGES; page += 1) {
    const skip = page * SEED_EXISTING_PAGE_SIZE;
    const query =
      skip > 0
        ? `take=${SEED_EXISTING_PAGE_SIZE}&skip=${skip}&fieldKeyType=id`
        : `take=${SEED_EXISTING_PAGE_SIZE}&fieldKeyType=id`;
    let pageRecords: ReadonlyArray<ExistingRemoteRecordDto> | undefined;
    try {
      const resp = await tracker.request<unknown>('GET', `/api/table/${tableId}/record?${query}`);
      pageRecords = extractRecordsPage(resp);
    } catch {
      return all;
    }
    if (!pageRecords) return all;
    all.push(...pageRecords);
    if (pageRecords.length < SEED_EXISTING_PAGE_SIZE) return all;
  }
  return all;
}

function indexSingleExistingRecord(params: {
  readonly rec: ExistingRemoteRecordDto;
  readonly uniqueFields: ReadonlyArray<CompiledFieldIR>;
  readonly binding: EntityBinding;
  readonly primaryFieldId: string | undefined;
  readonly existingByUniqueField: ReadonlyMap<string, Map<string, string>>;
  readonly existingByPrimary: Map<string, string>;
}): void {
  const { rec, uniqueFields, binding, primaryFieldId, existingByUniqueField, existingByPrimary } =
    params;
  if (!rec?.id || !rec.fields) return;
  for (const f of uniqueFields) {
    const fid = binding.fields[f.logicalName];
    const key = fid ? normalizeSeedMatchValue(rec.fields[fid]) : undefined;
    if (key !== undefined) existingByUniqueField.get(f.logicalName)!.set(key, rec.id);
  }
  if (!primaryFieldId) return;
  const primaryKey = normalizeSeedMatchValue(rec.fields[primaryFieldId]);
  if (primaryKey !== undefined && !existingByPrimary.has(primaryKey)) {
    existingByPrimary.set(primaryKey, rec.id);
  }
}

function buildExistingEntityRecordIndexes(
  entity: CompiledEntityIR,
  binding: EntityBinding,
  existingRecords: ReadonlyArray<ExistingRemoteRecordDto>
): ExistingEntityRecordIndexes {
  const uniqueFields = entity.fields.filter(
    (f) => isWritableFieldIR(f) && f.unique && Boolean(binding.fields[f.logicalName])
  );
  const existingByUniqueField = new Map<string, Map<string, string>>(
    uniqueFields.map((f) => [f.logicalName, new Map<string, string>()])
  );
  const existingByPrimary = new Map<string, string>();
  const primaryFieldId = binding.fields[entity.primaryFieldName];

  for (const rec of existingRecords) {
    indexSingleExistingRecord({
      rec,
      uniqueFields,
      binding,
      primaryFieldId,
      existingByUniqueField,
      existingByPrimary,
    });
  }

  return { uniqueFields, existingByUniqueField, existingByPrimary };
}

function findMatchingExistingRecordId(
  row: Record<string, unknown>,
  entity: CompiledEntityIR,
  indexes: ExistingEntityRecordIndexes
): string | undefined {
  if (indexes.uniqueFields.length > 0) {
    for (const f of indexes.uniqueFields) {
      const key = normalizeSeedMatchValue(row[f.logicalName]);
      if (key === undefined) continue;
      const matched = indexes.existingByUniqueField.get(f.logicalName)?.get(key);
      if (matched) return matched;
    }
    return undefined;
  }
  const primaryKey = normalizeSeedMatchValue(row[entity.primaryFieldName]);
  return primaryKey !== undefined ? indexes.existingByPrimary.get(primaryKey) : undefined;
}

function partitionRowsAgainstExisting(params: {
  readonly entity: CompiledEntityIR;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  readonly indexes: ExistingEntityRecordIndexes;
  readonly primaryMap: Map<string, string>;
  readonly fallbackMap: Map<string, string>;
}): {
  readonly rowsToInsert: ReadonlyArray<Record<string, unknown>>;
  readonly skippedCount: number;
} {
  const { entity, rows, indexes, primaryMap, fallbackMap } = params;
  const rowsToInsert: Record<string, unknown>[] = [];
  let skippedCount = 0;

  for (const row of rows) {
    const existingId = findMatchingExistingRecordId(row, entity, indexes);
    if (!existingId) {
      rowsToInsert.push(row);
      continue;
    }
    skippedCount += 1;
    recordRowRefKeys({ entity, row, recId: existingId, primaryMap, fallbackMap });
    const primaryVal = row[entity.primaryFieldName];
    if (typeof primaryVal === 'string' && primaryVal.length > 0 && !primaryMap.has(primaryVal)) {
      primaryMap.set(primaryVal, existingId);
    }
  }

  return { rowsToInsert, skippedCount };
}

const MANAGED_PROFILE_READ_ONLY_CODES = [
  'APP_MANAGED_RECORD_READ_ONLY',
  'APP_MANAGED_FIELD_READ_ONLY',
] as const;

function isManagedProfileReadOnlyError(error: unknown): boolean {
  if (!(error instanceof RemoteHttpError) || error.status !== 403) return false;
  const serialized =
    error.rawBody ||
    (error.parsedBody !== undefined ? JSON.stringify(error.parsedBody) : '') ||
    error.message;
  return MANAGED_PROFILE_READ_ONLY_CODES.some((code) => serialized.includes(code));
}

async function insertSeedBatchSlice(params: {
  readonly tracker: RemoteRequestTracker;
  readonly entity: CompiledEntityIR;
  readonly binding: EntityBinding;
  readonly slice: ReadonlyArray<Record<string, unknown>>;
  readonly maps: RefLookupMaps;
  readonly isAuthProfileEntity?: boolean;
}): Promise<
  | {
      readonly managedSkip: false;
      readonly prepared: ReadonlyArray<ReturnType<typeof prepareRowPayloads>>;
      readonly records: ReadonlyArray<{ readonly id: string }>;
    }
  | { readonly managedSkip: true }
> {
  const { tracker, entity, binding, slice, maps, isAuthProfileEntity } = params;
  const prepared = slice.map((row) =>
    prepareRowPayloads({ entity, row, fieldIds: binding.fields, maps })
  );
  let resp: { readonly records: ReadonlyArray<{ readonly id: string }> };
  try {
    resp = await tracker.request<{
      readonly records: ReadonlyArray<{ readonly id: string }>;
    }>('POST', `/api/table/${binding.tableId}/record`, {
      fieldKeyType: 'id',
      typecast: true,
      records: prepared.map((p) => ({ fields: p.createFields })),
    });
  } catch (error) {
    if (isAuthProfileEntity && isManagedProfileReadOnlyError(error)) {
      return { managedSkip: true };
    }
    throw error;
  }
  if (!Array.isArray(resp.records) || resp.records.length !== slice.length) {
    throw new Error(
      `Seed batch create for '${entity.name}' returned ${resp.records?.length ?? 0} records, expected ${slice.length}`
    );
  }
  return { managedSkip: false, prepared, records: resp.records };
}

async function seedRemoteEntityPass1(params: {
  readonly tracker: RemoteRequestTracker;
  readonly entity: CompiledEntityIR;
  readonly binding: EntityBinding;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  readonly chunkSize: number;
  readonly maps: RefLookupMaps;
  readonly skipExistingCheck?: boolean;
  readonly isAuthProfileEntity?: boolean;
}): Promise<EntitySeedPass1Output> {
  const {
    tracker,
    entity,
    binding,
    rows,
    chunkSize,
    maps,
    skipExistingCheck,
    isAuthProfileEntity,
  } = params;
  const primaryMap = new Map<string, string>();
  const fallbackMap = new Map<string, string>();
  const entityCreatedIds: string[] = [];
  const entityDeferred: DeferredLinkUpdate[] = [];
  if (rows.length === 0) {
    return {
      entityName: entity.name,
      createdCount: 0,
      skippedCount: 0,
      primaryMap,
      fallbackMap,
      entityCreatedIds,
      entityDeferred,
    };
  }

  const existingRecords = skipExistingCheck
    ? []
    : await fetchExistingRemoteTableRecords(tracker, binding.tableId);
  const indexes = buildExistingEntityRecordIndexes(entity, binding, existingRecords);
  const { rowsToInsert, skippedCount: initialSkipped } = partitionRowsAgainstExisting({
    entity,
    rows,
    indexes,
    primaryMap,
    fallbackMap,
  });

  let createdCount = 0;
  let skippedCount = initialSkipped;
  for (let offset = 0; offset < rowsToInsert.length; offset += chunkSize) {
    const slice = rowsToInsert.slice(offset, offset + chunkSize);
    const batch = await insertSeedBatchSlice({
      tracker,
      entity,
      binding,
      slice,
      maps,
      isAuthProfileEntity,
    });
    if (batch.managedSkip) {
      skippedCount += rowsToInsert.length - offset;
      break;
    }
    for (let i = 0; i < slice.length; i += 1) {
      const recId = batch.records[i]!.id;
      entityCreatedIds.push(recId);
      createdCount += 1;
      recordRowRefKeys({ entity, row: slice[i]!, recId, primaryMap, fallbackMap });
      if (Object.keys(batch.prepared[i]!.pendingLinks).length > 0) {
        entityDeferred.push({
          entityName: entity.name,
          recordId: recId,
          rawLinks: batch.prepared[i]!.pendingLinks,
        });
      }
    }
  }
  return {
    entityName: entity.name,
    createdCount,
    skippedCount,
    primaryMap,
    fallbackMap,
    entityCreatedIds,
    entityDeferred,
  };
}

function computeEntitySeedWave(
  entity: CompiledEntityIR,
  myIdx: number,
  orderIndex: ReadonlyMap<string, number>,
  waveOf: ReadonlyMap<string, number>
): number {
  let maxDepWave = -1;
  for (const f of entity.fields) {
    if (f.type !== 'link' || !f.link || f.link.targetEntity === entity.name) continue;
    const depIdx = orderIndex.get(f.link.targetEntity);
    if (depIdx !== undefined && depIdx < myIdx) {
      maxDepWave = Math.max(maxDepWave, waveOf.get(f.link.targetEntity) ?? 0);
    }
  }
  return maxDepWave + 1;
}

function partitionSeedEntitiesIntoWaves(
  ir: CompiledDomainIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<ReadonlyArray<CompiledEntityIR>> {
  const orderIndex = new Map(ir.creationOrder.map((name, idx) => [name, idx]));
  const waveOf = new Map<string, number>();
  const waves: CompiledEntityIR[][] = [];

  for (const entityName of ir.creationOrder) {
    const entity = entityMap.get(entityName);
    if (!entity) continue;
    const waveIdx = computeEntitySeedWave(entity, orderIndex.get(entityName)!, orderIndex, waveOf);
    waveOf.set(entityName, waveIdx);
    while (waves.length <= waveIdx) waves.push([]);
    waves[waveIdx]!.push(entity);
  }

  return waves.filter((w) => w.length > 0);
}

async function flushRemoteDeferredUpdates(params: {
  readonly tracker: RemoteRequestTracker;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly bindings: DomainBindings;
  readonly deferredUpdates: ReadonlyArray<DeferredLinkUpdate>;
  readonly maps: RefLookupMaps;
  readonly chunkSize: number;
  readonly authProfileEntity?: string;
}): Promise<number> {
  const { tracker, entityMap, bindings, deferredUpdates, maps, chunkSize, authProfileEntity } =
    params;
  const grouped = new Map<
    string,
    Array<{ readonly id: string; readonly fields: Record<string, unknown> }>
  >();

  for (const item of deferredUpdates) {
    const entity = entityMap.get(item.entityName)!;
    const binding = bindings.entities[item.entityName]!;
    const fields = buildDeferredUpdateFields({ item, entity, fieldIds: binding.fields, maps });
    if (Object.keys(fields).length === 0) continue;
    const list = grouped.get(item.entityName) ?? [];
    list.push({ id: item.recordId, fields });
    grouped.set(item.entityName, list);
  }

  const counts = await mapWithConcurrency(
    Array.from(grouped.entries()),
    getRemoteConcurrencyCap(),
    async ([entityName, items]) => {
      const binding = bindings.entities[entityName]!;
      let updatedForEntity = 0;
      for (let offset = 0; offset < items.length; offset += chunkSize) {
        const chunk = items.slice(offset, offset + chunkSize);
        try {
          await tracker.request('PATCH', `/api/table/${binding.tableId}/record`, {
            fieldKeyType: 'id',
            typecast: true,
            records: chunk,
          });
        } catch (error) {
          if (entityName === authProfileEntity && isManagedProfileReadOnlyError(error)) {
            break;
          }
          throw error;
        }
        updatedForEntity += chunk.length;
      }
      return updatedForEntity;
    }
  );
  return counts.reduce((acc, n) => acc + n, 0);
}

export async function seedDomainToRemoteHttp(
  params: RemoteTeableConfig & {
    readonly ir: CompiledDomainIR;
    readonly bindings: DomainBindings;
    readonly seeds: DomainSeedInput;
    readonly chunkSize?: number;
    readonly skipExistingCheck?: boolean;
    readonly freshTableIds?: ReadonlySet<string>;
  }
): Promise<RemoteSeedResult> {
  const startedAt = Date.now();
  const { ir, bindings, seeds, chunkSize = 200 } = params;
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  const seedMap = normalizeSeedsMap(seeds);
  const entityMap = new Map(ir.entities.map((e) => [e.name, e]));
  const authProfileEntity = ir.auth?.profileEntity;
  const maps: RefLookupMaps = { primaryRefs: new Map(), fallbackRefs: new Map() };
  const createdIds: Record<string, string[]> = {};
  const deferredUpdates: DeferredLinkUpdate[] = [];
  let totalCreated = 0;
  let totalSkipped = 0;

  const seedWaves = partitionSeedEntitiesIntoWaves(ir, entityMap);
  for (const wave of seedWaves) {
    const boundEntities = wave.filter(
      (e) =>
        e.ownership !== 'external' &&
        Boolean(bindings.entities[e.name]) &&
        bindings.entities[e.name]?.ownership !== 'external'
    );
    const outputs = await mapWithConcurrency(boundEntities, getRemoteConcurrencyCap(), (entity) =>
      seedRemoteEntityPass1({
        tracker,
        entity,
        binding: bindings.entities[entity.name]!,
        rows: seedMap.get(entity.name) ?? [],
        chunkSize,
        maps,
        skipExistingCheck: Boolean(
          params.skipExistingCheck ||
          params.freshTableIds?.has(bindings.entities[entity.name]!.tableId)
        ),
        isAuthProfileEntity: entity.name === authProfileEntity,
      })
    );
    for (const out of outputs) {
      maps.primaryRefs.set(out.entityName, out.primaryMap);
      maps.fallbackRefs.set(out.entityName, out.fallbackMap);
      createdIds[out.entityName] = out.entityCreatedIds;
      deferredUpdates.push(...out.entityDeferred);
      totalCreated += out.createdCount;
      totalSkipped += out.skippedCount;
    }
  }

  const totalUpdated = await flushRemoteDeferredUpdates({
    tracker,
    entityMap,
    bindings,
    deferredUpdates,
    maps,
    chunkSize,
    authProfileEntity,
  });

  const recordIdsByEntity: Record<string, Record<string, string>> = {};
  for (const [entityName, refEntries] of maps.primaryRefs) {
    recordIdsByEntity[entityName] = Object.fromEntries(refEntries.entries());
  }

  return {
    recordIdsByEntity,
    createdIds,
    totalCreated,
    totalUpdated,
    totalSkipped,
    httpRequests: tracker.getCount(),
    durationMs: Date.now() - startedAt,
  };
}

export async function executeRemoteDataQuery<T = Record<string, unknown>>(params: {
  readonly endpoint: string;
  readonly token: string;
  readonly definition: DataQueryDefinitionInput;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly fetch?: typeof fetch;
}): Promise<ReadonlyArray<T>> {
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  const cleanedParams = params.parameters
    ? Object.fromEntries(Object.entries(params.parameters).filter(([, v]) => v !== undefined))
    : undefined;
  const resp = await tracker.request<{
    readonly ok: boolean;
    readonly data?: { readonly rows: ReadonlyArray<T> };
    readonly error?: { readonly code?: string; readonly message?: string };
  }>('POST', '/api/v2/queries/execute', {
    definition: params.definition,
    ...(cleanedParams && Object.keys(cleanedParams).length > 0
      ? { parameters: cleanedParams }
      : {}),
  });
  if (!resp.ok || !resp.data) {
    throw new Error(`Remote DataQuery failed: ${resp.error?.message ?? 'Unknown error'}`);
  }
  return resp.data.rows;
}

function encodeRemoteFieldValue(fieldType: string, raw: unknown): unknown {
  if (fieldType !== 'link' || raw === undefined || raw === null) return raw;
  if (Array.isArray(raw)) {
    return raw.map((item) => (typeof item === 'string' ? { id: item } : item));
  }
  return typeof raw === 'string' ? { id: raw } : raw;
}

function encodeRemoteRecordFields(
  entity: CompiledEntityIR,
  binding: EntityBinding,
  input: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const field of entity.fields) {
    if (!isWritableFieldIR(field)) continue;
    const val = input[field.logicalName];
    if (val === undefined) continue;
    const fieldId = binding.fields[field.logicalName];
    if (!fieldId) continue;
    fields[fieldId] = encodeRemoteFieldValue(field.type, val);
  }
  return fields;
}

function unwrapRemoteLinkValue(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) =>
      item && typeof item === 'object' && 'id' in item ? String(item.id) : item
    );
  }
  if (raw && typeof raw === 'object' && 'id' in raw) {
    return String(raw.id);
  }
  return raw;
}

function decodeRemoteRecord(
  entity: CompiledEntityIR,
  binding: EntityBinding,
  record: { readonly id: string; readonly fields: Readonly<Record<string, unknown>> }
): Record<string, unknown> {
  const out: Record<string, unknown> = { id: record.id };
  for (const field of entity.fields) {
    const fieldId = binding.fields[field.logicalName];
    if (!fieldId) continue;
    const raw = record.fields[fieldId];
    if (raw === undefined) continue;
    out[field.logicalName] = field.type === 'link' ? unwrapRemoteLinkValue(raw) : raw;
  }
  return out;
}

export async function listRemoteTableRecords(params: {
  readonly endpoint: string;
  readonly token: string;
  readonly tableId: string;
  readonly entity: CompiledEntityIR;
  readonly binding: EntityBinding;
  readonly take?: number;
  readonly fetch?: typeof fetch;
}): Promise<ReadonlyArray<Record<string, unknown>>> {
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  const take = params.take ?? 200;
  const resp = await tracker.request<{
    readonly records?: ReadonlyArray<{
      readonly id: string;
      readonly fields: Record<string, unknown>;
    }>;
  }>('GET', `/api/table/${params.tableId}/record?fieldKeyType=id&take=${take}`);
  return (resp.records ?? []).map((rec) => decodeRemoteRecord(params.entity, params.binding, rec));
}

const REMOTE_GUARD_MATCHERS: Readonly<
  Record<string, (actual: unknown, expected: unknown) => boolean>
> = {
  is: (actual, expected) => actual === expected,
  isNot: (actual, expected) => actual !== expected,
  contains: (actual, expected) =>
    typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected),
  doesNotContain: (actual, expected) =>
    typeof actual === 'string' && typeof expected === 'string' && !actual.includes(expected),
  isGreater: (actual, expected) =>
    typeof actual === 'number' && typeof expected === 'number' && actual > expected,
  isGreaterEqual: (actual, expected) =>
    typeof actual === 'number' && typeof expected === 'number' && actual >= expected,
  isLess: (actual, expected) =>
    typeof actual === 'number' && typeof expected === 'number' && actual < expected,
  isLessEqual: (actual, expected) =>
    typeof actual === 'number' && typeof expected === 'number' && actual <= expected,
  isEmpty: (actual) => actual === null || actual === undefined || actual === '',
  isNotEmpty: (actual) => actual !== null && actual !== undefined && actual !== '',
  isAnyOf: (actual, expected) =>
    Array.isArray(expected) &&
    (Array.isArray(actual) ? actual.some((v) => expected.includes(v)) : expected.includes(actual)),
  isNoneOf: (actual, expected) =>
    Array.isArray(expected) &&
    (Array.isArray(actual)
      ? actual.every((v) => !expected.includes(v))
      : !expected.includes(actual)),
};

function matchesRemoteGuard(
  record: Record<string, unknown>,
  pred: NonNullable<CommandDef['guard']>[number]
): boolean {
  const matcher = REMOTE_GUARD_MATCHERS[pred.operator];
  return matcher ? matcher(record[pred.field], pred.value) : true;
}

function createTaggedCommandError(tag: string, message: string): Error & { readonly _tag: string } {
  return Object.assign(new Error(message), { _tag: tag });
}

type RemoteBridgeServices = CurrentActor | DomainClockService | DomainTelemetryService;

function mergeRemoteExtraLayers(
  base: Layer.Layer<RemoteBridgeServices>,
  extras: ReadonlyArray<Layer.Any>
): Layer.Layer<RemoteBridgeServices>;
function mergeRemoteExtraLayers(
  base: Layer.Layer<RemoteBridgeServices>,
  extras: ReadonlyArray<object>
): Layer.Layer<RemoteBridgeServices> {
  let combined = base;
  for (const extra of extras) {
    combined = Reflect.apply(Layer.merge, Layer, [combined, extra]);
  }
  return combined;
}

function provideRemoteBridgeLayer<A, E, ROut>(
  eff: Effect.Effect<A, E, object>,
  layer: Layer.Layer<ROut>
): Effect.Effect<A, E, never>;
function provideRemoteBridgeLayer(eff: object, layer: object): object {
  return Reflect.apply(Effect.provide, Effect, [eff, layer]);
}

function invokeRemoteDecideFn(
  cmdDef: CommandDef,
  ctx: CommandDecideContext,
  input: Record<string, unknown>
): Effect.Effect<CommandReplyValue, DomainEngineError | Error, object>;
function invokeRemoteDecideFn(
  cmdDef: CommandDef,
  ctx: CommandDecideContext,
  input: Record<string, unknown>
): Effect.Effect<CommandReplyValue, DomainEngineError | Error, object> {
  if (!cmdDef.decide) {
    return Effect.fail(
      createTaggedCommandError('NotImplemented', `Missing decide for ${cmdDef.name}`)
    );
  }
  return Reflect.apply(cmdDef.decide, cmdDef, [ctx, input]);
}

function readFailureMeta(errVal: unknown): {
  readonly _tag?: string;
  readonly name?: string;
  readonly message?: string;
} {
  if (!errVal || typeof errVal !== 'object') return {};
  return {
    ...('_tag' in errVal && typeof errVal._tag === 'string' ? { _tag: errVal._tag } : {}),
    ...('name' in errVal && typeof errVal.name === 'string' ? { name: errVal.name } : {}),
    ...('message' in errVal && typeof errVal.message === 'string'
      ? { message: errVal.message }
      : {}),
  };
}

async function runRemoteCmdDecide(
  cmdDef: CommandDef,
  ctx: CommandDecideContext,
  input: Record<string, unknown>,
  lastResult: { record?: Record<string, unknown> },
  options: {
    readonly actor: RemoteDomainSession | null;
    readonly clock?: DomainClockServiceShape;
    readonly layers?: ReadonlyArray<Layer.Any>;
  }
): Promise<unknown> {
  const baseLayer: Layer.Layer<RemoteBridgeServices> = Layer.mergeAll(
    CurrentActor.live(options.actor),
    options.clock ? Layer.succeed(DomainClockService, options.clock) : DomainClockService.live(),
    DomainTelemetryService.live({ emit: () => Effect.void })
  );
  const serviceLayer =
    options.layers && options.layers.length > 0
      ? mergeRemoteExtraLayers(baseLayer, options.layers)
      : baseLayer;
  const exit = await Effect.runPromiseExit(
    provideRemoteBridgeLayer(invokeRemoteDecideFn(cmdDef, ctx, input), serviceLayer)
  );
  if (Exit.isFailure(exit)) {
    const failOpt = Cause.findErrorOption(exit.cause);
    if (Option.isSome(failOpt)) {
      const errVal = readFailureMeta(failOpt.value);
      throw createTaggedCommandError(
        errVal._tag ?? errVal.name ?? 'CommandRejected',
        errVal.message ?? Cause.pretty(exit.cause)
      );
    }
    throw createTaggedCommandError('CommandError', Cause.pretty(exit.cause));
  }
  return exit.value !== undefined ? exit.value : (lastResult.record ?? null);
}

export type RemoteDomainSession = DomainSession;

export type RemoteDomainBridge = {
  getSession(): Promise<RemoteDomainSession | null>;
  executeQuery<T = Record<string, unknown>>(
    queryName: string,
    params?: Record<string, unknown>
  ): Promise<ReadonlyArray<T>>;
  executeCommand<T = unknown>(
    commandName: string,
    input: Record<string, unknown>,
    actor: RemoteDomainSession | null
  ): Promise<T>;
};

function wrapRemoteLoadFn(
  fn: (
    arg: string | { readonly name: string },
    id: string
  ) => Effect.Effect<Record<string, unknown> | undefined>
): CommandDecideContext['load'];
function wrapRemoteLoadFn(fn: object): object {
  return fn;
}

function wrapRemoteLoadRecordFn(
  fn: (
    entity: { readonly name: string },
    id: string
  ) => Effect.Effect<Record<string, unknown> | undefined>
): CommandDecideContext['loadRecord'];
function wrapRemoteLoadRecordFn(fn: object): object {
  return fn;
}

function wrapRemoteInsertFn(
  fn: (
    arg: string | { readonly name: string },
    rec: Record<string, unknown>
  ) => Effect.Effect<Record<string, unknown>>
): CommandDecideContext['insert'];
function wrapRemoteInsertFn(fn: object): object {
  return fn;
}

function wrapRemotePatchFn(
  fn: (
    arg: string | { readonly name: string },
    id: string,
    patchObj: Record<string, unknown>
  ) => Effect.Effect<Record<string, unknown>>
): CommandDecideContext['patch'];
function wrapRemotePatchFn(fn: object): object {
  return fn;
}

function wrapRemotePatchRecordFn(
  fn: (
    entity: { readonly name: string },
    id: string,
    patchObj: Record<string, unknown>
  ) => Effect.Effect<Record<string, unknown>>
): CommandDecideContext['patchRecord'];
function wrapRemotePatchRecordFn(fn: object): object {
  return fn;
}

function wrapRemoteRemoveFn(
  fn: (arg: string | { readonly name: string }, id: string) => Effect.Effect<void>
): CommandDecideContext['remove'];
function wrapRemoteRemoveFn(fn: object): object {
  return fn;
}

function wrapRemoteEmitFn(
  fn: (event: unknown, payload: unknown) => Effect.Effect<void>
): CommandDecideContext['emit'];
function wrapRemoteEmitFn(fn: object): object {
  return fn;
}

function toTypedRemoteQueryRows<T>(rows: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<T>;
function toTypedRemoteQueryRows(
  rows: ReadonlyArray<Record<string, unknown>>
): ReadonlyArray<Record<string, unknown>> {
  return rows;
}

function toTypedRemoteCommandResult<T>(value: unknown): T;
function toTypedRemoteCommandResult(value: unknown): unknown {
  return value;
}

const DEFAULT_SYSTEM_ACTOR: DomainActor = withActorHelpers(
  Schema.decodeUnknownSync(DomainSessionSchema)({
    userId: 'system',
    roles: [],
  })
);

const DEFAULT_REMOTE_ACTOR: DomainActor = withActorHelpers(
  Schema.decodeUnknownSync(DomainSessionSchema)({
    userId: 'remote-actor',
    roles: ['Admin'],
  })
);

export function createRemoteDomainBridge(
  params: RemoteTeableConfig & {
    readonly ir: CompiledDomainIR;
    readonly model?: DomainModelDef;
    readonly bindings: DomainBindings;
    readonly getSession?: () => Promise<RemoteDomainSession | null>;
    readonly clock?: DomainClockServiceShape;
    readonly layers?: ReadonlyArray<Layer.Any>;
  }
): RemoteDomainBridge {
  const tracker = createRequestTracker(params.endpoint, params.token, params.fetch);
  const queryManifest = emitDataQueryManifest(params.ir, params.bindings);
  const entityMap = new Map(params.ir.entities.map((e) => [e.name, e]));
  const cmdMap = new Map<string, CommandDef>(
    (params.model?.commands ?? []).map((c) => [c.name, c])
  );
  const compiledCmdMap = new Map<string, CompiledCommandIR>(
    params.ir.commands.map((c) => [c.name, c])
  );
  const queryLinkAliases = new Map<string, ReadonlyArray<string>>(
    params.ir.queries.map((q) => [
      q.name,
      q.select
        .filter(
          (s) =>
            entityMap.get(s.entity)?.fields.find((f) => f.logicalName === s.field)?.type === 'link'
        )
        .map((s) => s.alias),
    ])
  );

  const loadById = (entityName: string, id: string) =>
    Effect.promise(async () => {
      const entity = entityMap.get(entityName);
      const binding = params.bindings.entities[entityName];
      if (!entity || !binding) return undefined;
      try {
        const rec = await tracker.request<{
          readonly id: string;
          readonly fields: Record<string, unknown>;
        }>('GET', `/api/table/${binding.tableId}/record/${encodeURIComponent(id)}?fieldKeyType=id`);
        return decodeRemoteRecord(entity, binding, rec);
      } catch {
        return undefined;
      }
    });

  const createDecideCtx = (
    actor: RemoteDomainSession | null,
    lastResult: { record?: Record<string, unknown> }
  ): CommandDecideContext => {
    const entityNameOf = (arg: string | { readonly name: string }) =>
      typeof arg === 'string' ? arg : arg.name;

    const insertRecord = (entityName: string, rec: Record<string, unknown>) =>
      Effect.promise(async () => {
        const entity = entityMap.get(entityName)!;
        const binding = params.bindings.entities[entityName]!;
        const fields = encodeRemoteRecordFields(entity, binding, rec);
        const resp = await tracker.request<{
          readonly records: ReadonlyArray<{
            readonly id: string;
            readonly fields: Record<string, unknown>;
          }>;
        }>('POST', `/api/table/${binding.tableId}/record`, {
          fieldKeyType: 'id',
          typecast: true,
          records: [{ fields }],
        });
        const created = { ...rec, id: resp.records[0]!.id };
        lastResult.record = created;
        return created;
      });

    const patchRecordById = (entityName: string, id: string, patchObj: Record<string, unknown>) =>
      Effect.promise(async () => {
        const entity = entityMap.get(entityName)!;
        const binding = params.bindings.entities[entityName]!;
        const fields = encodeRemoteRecordFields(entity, binding, patchObj);
        await tracker.request(
          'PATCH',
          `/api/table/${binding.tableId}/record/${encodeURIComponent(id)}`,
          { fieldKeyType: 'id', typecast: true, record: { fields } }
        );
        const updated = { ...patchObj, id };
        lastResult.record = updated;
        return updated;
      });

    const removeRecordById = (entityName: string, id: string) =>
      Effect.promise(async () => {
        const binding = params.bindings.entities[entityName]!;
        await tracker.request(
          'DELETE',
          `/api/table/${binding.tableId}/record/${encodeURIComponent(id)}`
        );
      });

    const resolvedActor = withActorHelpers(actor ?? DEFAULT_SYSTEM_ACTOR);
    return {
      actor: resolvedActor,
      hasRole: (roleOrRoles) => resolvedActor.hasRole(roleOrRoles),
      now: () =>
        params.clock
          ? params.clock.now()
          : Effect.flatMap(Effect.serviceOption(DomainClockService), (clockOpt) =>
              Option.isSome(clockOpt) ? clockOpt.value.now() : Effect.sync(() => new Date())
            ),
      load: wrapRemoteLoadFn((arg: string | { readonly name: string }, id: string) =>
        loadById(entityNameOf(arg), id)
      ),
      loadRecord: wrapRemoteLoadRecordFn((entity: { readonly name: string }, id: string) =>
        loadById(entity.name, id)
      ),
      insert: wrapRemoteInsertFn(
        (arg: string | { readonly name: string }, rec: Record<string, unknown>) =>
          insertRecord(entityNameOf(arg), rec)
      ),
      patch: wrapRemotePatchFn(
        (arg: string | { readonly name: string }, id: string, patchObj: Record<string, unknown>) =>
          patchRecordById(entityNameOf(arg), id, patchObj)
      ),
      patchRecord: wrapRemotePatchRecordFn(
        (entity: { readonly name: string }, id: string, patchObj: Record<string, unknown>) =>
          patchRecordById(entity.name, id, patchObj)
      ),
      remove: wrapRemoteRemoveFn((arg: string | { readonly name: string }, id: string) =>
        removeRecordById(entityNameOf(arg), id)
      ),
      emit: wrapRemoteEmitFn(() => Effect.void),
    };
  };

  return {
    async getSession() {
      return params.getSession ? params.getSession() : DEFAULT_REMOTE_ACTOR;
    },
    async executeQuery<T = Record<string, unknown>>(
      queryName: string,
      queryParams?: Record<string, unknown>
    ): Promise<ReadonlyArray<T>> {
      const def = queryManifest.definitions[queryName];
      if (!def) throw new Error(`Unknown query '${queryName}'`);
      const rows = await executeRemoteDataQuery<Record<string, unknown>>({
        endpoint: params.endpoint,
        token: params.token,
        definition: def,
        parameters: queryParams,
        fetch: params.fetch,
      });
      const linkAliases = queryLinkAliases.get(queryName);
      if (!linkAliases || linkAliases.length === 0) {
        return toTypedRemoteQueryRows<T>(rows);
      }
      const unwrapped = rows.map((row) => {
        const rec: Record<string, unknown> = { ...row };
        for (const alias of linkAliases) {
          if (alias in rec && rec[alias] !== undefined) {
            rec[alias] = unwrapRemoteLinkValue(rec[alias]);
          }
        }
        return rec;
      });
      return toTypedRemoteQueryRows<T>(unwrapped);
    },
    async executeCommand<T = unknown>(
      commandName: string,
      input: Record<string, unknown>,
      actor: RemoteDomainSession | null
    ): Promise<T> {
      const cmdDef = cmdMap.get(commandName);
      const compiledCmd = compiledCmdMap.get(commandName);
      if (!cmdDef && !compiledCmd) {
        throw createTaggedCommandError('NotFound', `Unknown command '${commandName}'`);
      }
      if (cmdDef?.input) {
        const decoded = Schema.decodeUnknownResult(cmdDef.input)(input);
        if (Result.isFailure(decoded)) {
          throw createTaggedCommandError('ValidationError', String(decoded.failure));
        }
      }

      const resolvedActor = actor ?? null;
      const lastResult: { record?: Record<string, unknown> } = {};
      const ctx = createDecideCtx(resolvedActor, lastResult);
      if (cmdDef?.decide) {
        const result = await runRemoteCmdDecide(cmdDef, ctx, input, lastResult, {
          actor: resolvedActor,
          ...(params.clock ? { clock: params.clock } : {}),
          ...(params.layers ? { layers: params.layers } : {}),
        });
        return toTypedRemoteCommandResult<T>(result);
      }

      const kind = cmdDef?.kind ?? compiledCmd!.kind;
      const targetEntity = cmdDef?.target.name ?? compiledCmd!.targetEntity;
      if (kind === 'delete') {
        const binding = params.bindings.entities[targetEntity];
        if (!binding) {
          throw createTaggedCommandError('NotFound', `Unknown bound entity '${targetEntity}'`);
        }
        const deleted = await runRemoteDeclarativeDelete({
          commandName,
          targetEntity,
          tableId: binding.tableId,
          cmdDef,
          compiledCmd,
          input,
          ctx,
          tracker,
        });
        return toTypedRemoteCommandResult<T>(deleted);
      }
      if (kind !== 'update') {
        await Effect.runPromise(ctx.insert(targetEntity, input));
        return toTypedRemoteCommandResult<T>(lastResult.record ?? null);
      }

      const updated = await runRemoteDeclarativeUpdate({
        commandName,
        targetEntity,
        cmdDef,
        input,
        ctx,
        lastResult,
      });
      return toTypedRemoteCommandResult<T>(updated);
    },
  };
}

async function runRemoteDeclarativeDelete(params: {
  readonly commandName: string;
  readonly targetEntity: string;
  readonly tableId: string;
  readonly cmdDef: CommandDef | undefined;
  readonly compiledCmd: CompiledCommandIR | undefined;
  readonly input: Record<string, unknown>;
  readonly ctx: CommandDecideContext;
  readonly tracker: RemoteRequestTracker;
}): Promise<{ readonly id: string; readonly deleted: true }> {
  const { commandName, targetEntity, tableId, cmdDef, compiledCmd, input, ctx, tracker } = params;
  const id = typeof input.id === 'string' ? input.id : '';
  if (!id) throw createTaggedCommandError('ValidationError', `${commandName} requires id`);
  const guard = cmdDef?.guard ?? compiledCmd?.guard;
  if (guard && guard.length > 0) {
    const existing = await Effect.runPromise(ctx.load<Record<string, unknown>>(targetEntity, id));
    if (!existing) throw createTaggedCommandError('NotFound', `${targetEntity}(${id}) not found`);
    if (guard.some((g) => !matchesRemoteGuard(existing, g))) {
      const tag = cmdDef?.rejects?.[0]?.name ?? compiledCmd?.rejects[0] ?? 'GuardRejected';
      throw createTaggedCommandError(tag, `${tag} on ${targetEntity}(${id})`);
    }
  }
  await tracker.request('DELETE', `/api/table/${tableId}/record/${encodeURIComponent(id)}`);
  return { id, deleted: true };
}

async function runRemoteDeclarativeUpdate(params: {
  readonly commandName: string;
  readonly targetEntity: string;
  readonly cmdDef: CommandDef | undefined;
  readonly input: Record<string, unknown>;
  readonly ctx: CommandDecideContext;
  readonly lastResult: { record?: Record<string, unknown> };
}): Promise<unknown> {
  const { commandName, targetEntity, cmdDef, input, ctx, lastResult } = params;
  const id = typeof input.id === 'string' ? input.id : '';
  if (!id) throw createTaggedCommandError('ValidationError', `${commandName} requires id`);
  if (cmdDef?.guard && cmdDef.guard.length > 0) {
    const existing = await Effect.runPromise(ctx.load<Record<string, unknown>>(targetEntity, id));
    if (!existing) throw createTaggedCommandError('NotFound', `${targetEntity}(${id}) not found`);
    if (cmdDef.guard.some((g) => !matchesRemoteGuard(existing, g))) {
      const tag = cmdDef.rejects?.[0]?.name ?? 'GuardRejected';
      throw createTaggedCommandError(tag, `${tag} on ${targetEntity}(${id})`);
    }
  }
  await Effect.runPromise(ctx.patch(targetEntity, id, { ...cmdDef?.patch, ...input }));
  return lastResult.record ?? null;
}
