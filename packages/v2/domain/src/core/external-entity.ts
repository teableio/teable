import * as Schema from 'effect/Schema';
import {
  ref,
  refMany,
  TEABLE_FIELD_ANNOTATION,
  type LinkTargetArg,
  type TeableFieldAnnotation,
} from './annotations';
import { Entity, type EntityDef, type FieldRefs } from './dsl';
import {
  DomainCompileError,
  type CompiledDomainIR,
  type CompiledEntityIR,
  type CompiledFieldIR,
  type DomainBindings,
  type DomainDiagnostic,
  type EntityBinding,
  type LiveTableSnapshot,
  type TeableLinkRelationship,
} from './types';

export type EntityOwnershipKind = 'owned' | 'external';

export const TEABLE_EXTERNAL_REF_ANNOTATION = Symbol.for('@teable/v2-domain/external-ref');

export type ExternalRefAnnotation = {
  readonly isExternal: true;
  readonly isOneWay: boolean;
  readonly allowReciprocalCrossBase: boolean;
};

export type ExternalSourceMeta = {
  readonly from: string;
  readonly modelName: string;
  readonly entityName: string;
  readonly baseAlias?: string;
  readonly assetId?: string;
  readonly version?: number;
  readonly foreignBaseId?: string;
  readonly foreignTableId?: string;
  readonly unreadableForeignBase?: boolean;
};

export type ExternalEntityOptions<
  F extends Record<string, Schema.Top> = Record<string, Schema.Top>,
> = {
  readonly from: string;
  readonly fields: F | Schema.Struct<F>;
  readonly displayName?: string;
  readonly description?: string;
  readonly baseAlias?: string;
  readonly assetId?: string;
  readonly version?: number;
  readonly sourceEntityName?: string;
  readonly foreignBaseId?: string;
  readonly foreignTableId?: string;
  readonly unreadableForeignBase?: boolean;
};

export type ExternalEntityDef<
  Name extends string = string,
  F extends Record<string, Schema.Top> = Record<string, Schema.Top>,
> = EntityDef<Name, F> & {
  readonly ownership: 'external';
  readonly externalSource: ExternalSourceMeta;
  readonly unreadableForeignBase?: boolean;
};

export type ExternalRefStubOptions = {
  readonly foreignBaseId?: string;
  readonly foreignTableId: string;
  readonly foreignTableName?: string;
  readonly displayName?: string;
  readonly unreadableForeignBase: true;
  readonly from?: string;
};

export type ExternalRefOptions = {
  readonly relationship?: TeableLinkRelationship;
  readonly isOneWay?: boolean;
  readonly inverseName?: string;
  readonly allowReciprocalCrossBase?: boolean;
};

export type CrossBaseEntityBinding = EntityBinding & {
  readonly spaceId?: string;
  readonly baseId?: string;
  readonly ownership?: EntityOwnershipKind;
  readonly sourceDomain?: {
    readonly assetId?: string;
    readonly modelName: string;
    readonly version?: number;
    readonly entityName: string;
  };
  readonly unreadableForeignBase?: boolean;
};

export type CrossBaseDependencyIR = {
  readonly hostEntity: string;
  readonly hostField: string;
  readonly hostBaseId: string;
  readonly targetEntity: string;
  readonly foreignBaseId: string;
  readonly foreignTableId: string;
  readonly isOneWay: boolean;
  readonly relationship: TeableLinkRelationship;
  readonly unreadableForeignBase?: boolean;
  readonly requiresReciprocalSchemaCapability?: boolean;
};

export type ExternalMountTarget = {
  readonly entityName: string;
  readonly baseId: string;
  readonly tableId: string;
};

export type ParsedMountFlagsResult = {
  readonly mounts: Readonly<Record<string, ExternalMountTarget>>;
  readonly entries: ReadonlyArray<ExternalMountTarget>;
  readonly diagnostics: ReadonlyArray<DomainDiagnostic>;
  readonly ok: boolean;
};

export type CrossBaseLiveFieldSnapshot = {
  readonly fieldId: string;
  readonly name: string;
  readonly type: string;
  readonly choices?: ReadonlyArray<string>;
  readonly notNull?: boolean;
  readonly unique?: boolean;
};

export type CrossBaseLiveTableSnapshot = LiveTableSnapshot & {
  readonly baseId?: string;
  readonly fields: ReadonlyArray<CrossBaseLiveFieldSnapshot>;
};

export type CrossBaseCompatibilityResult = {
  readonly ok: boolean;
  readonly dependencies: ReadonlyArray<CrossBaseDependencyIR>;
  readonly diagnostics: ReadonlyArray<DomainDiagnostic>;
  readonly warnings: ReadonlyArray<DomainDiagnostic>;
};

function isSchemaStruct<F extends Record<string, Schema.Top>>(
  value: F | Schema.Struct<F>
): value is Schema.Struct<F> {
  return Schema.isSchema(value) && 'fields' in value;
}

export function isExternalEntity(value: unknown): value is ExternalEntityDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'Entity' &&
    'ownership' in value &&
    value.ownership === 'external'
  );
}

function deriveModelNameFromSource(from: string): string {
  const trimmed = from.trim();
  const segments = trimmed.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? trimmed;
}

/**
 * Declares a read-only external master-data entity mounted from another Teable Base or Domain asset.
 * Marks `ownership: 'external'` so downstream provisioning/reconciliation never emits DDL against
 * the upstream master table.
 */
export function ExternalEntity<Name extends string, F extends Record<string, Schema.Top>>(
  name: Name,
  options: ExternalEntityOptions<F>
): ExternalEntityDef<Name, F> {
  const resolvedFields: F = isSchemaStruct(options.fields) ? options.fields.fields : options.fields;
  const base = Entity(name, resolvedFields, {
    displayName: options.displayName,
    description: options.description,
    writeMode: 'command-only',
    removalPolicy: 'retain',
  });

  const externalSource: ExternalSourceMeta = {
    from: options.from,
    modelName: deriveModelNameFromSource(options.from),
    entityName: options.sourceEntityName ?? name,
    ...(options.baseAlias ? { baseAlias: options.baseAlias } : {}),
    ...(options.assetId ? { assetId: options.assetId } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.foreignBaseId ? { foreignBaseId: options.foreignBaseId } : {}),
    ...(options.foreignTableId ? { foreignTableId: options.foreignTableId } : {}),
    ...(options.unreadableForeignBase ? { unreadableForeignBase: true } : {}),
  };

  return {
    ...base,
    ownership: 'external',
    externalSource,
    ...(options.unreadableForeignBase ? { unreadableForeignBase: true } : {}),
    computed(): never {
      throw new DomainCompileError([
        {
          code: 'EXTERNAL_ENTITY_COMPUTED_FORBIDDEN',
          path: name,
          message: `Downstream domains cannot attach .computed() fields onto external entity '${name}'. Define local lookup/rollup fields on your own entity via e.via(...) instead.`,
        },
      ]);
    },
  };
}

/**
 * Emits a typed opaque stub entity for a cross-base link target whose foreign Base cannot be read
 * by the introspecting actor (e.g., 403 CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN).
 */
export function ExternalRefStub<Name extends string>(
  name: Name,
  options: ExternalRefStubOptions
): ExternalEntityDef<Name, { readonly title: Schema.Schema<string> }> {
  return ExternalEntity(name, {
    from:
      options.from ?? `external:${options.foreignBaseId ?? 'unknown'}:${options.foreignTableId}`,
    displayName: options.displayName ?? options.foreignTableName ?? name,
    description: `Opaque external stub for unreadable foreign table ${options.foreignTableId}`,
    foreignBaseId: options.foreignBaseId,
    foreignTableId: options.foreignTableId,
    unreadableForeignBase: true,
    fields: {
      title: Schema.String.annotate({
        [TEABLE_FIELD_ANNOTATION]: {
          isPrimary: true,
          displayName: 'Title',
        } satisfies TeableFieldAnnotation,
      }),
    },
  });
}

function assertValidExternalRefOptions(opts: ExternalRefOptions | undefined): {
  readonly isOneWay: boolean;
  readonly allowReciprocalCrossBase: boolean;
} {
  const isOneWay = opts?.isOneWay ?? true;
  const allowReciprocalCrossBase = Boolean(opts?.allowReciprocalCrossBase);
  if (!isOneWay && !allowReciprocalCrossBase) {
    throw new DomainCompileError([
      {
        code: 'RECIPROCAL_CROSS_BASE_FORBIDDEN',
        path: 'externalRef',
        message:
          'Cross-base links default to isOneWay: true to avoid mutating the foreign table schema. Pass { isOneWay: false, allowReciprocalCrossBase: true } explicitly if reciprocal two-way cross-base linking is authorized.',
      },
    ]);
  }
  return { isOneWay, allowReciprocalCrossBase };
}

/**
 * Declares a cross-base link reference. Defaults to `isOneWay: true` so the foreign master table
 * schema is never mutated. Rejects accidental two-way cross-base links unless
 * `{ isOneWay: false, allowReciprocalCrossBase: true }` is explicitly passed.
 */
export function externalRef(
  target: LinkTargetArg,
  opts?: ExternalRefOptions
): Schema.Codec<string> {
  const { isOneWay, allowReciprocalCrossBase } = assertValidExternalRefOptions(opts);
  const baseSchema = ref(target, {
    relationship: opts?.relationship ?? 'manyOne',
    isOneWay,
    ...(opts?.inverseName ? { inverseName: opts.inverseName } : {}),
  });
  return baseSchema.annotate({
    [TEABLE_EXTERNAL_REF_ANNOTATION]: {
      isExternal: true,
      isOneWay,
      allowReciprocalCrossBase,
    } satisfies ExternalRefAnnotation,
  });
}

/**
 * Declares a many-to-many cross-base link reference with the same one-way default and reciprocal
 * guard as `externalRef`.
 */
export function externalRefMany(
  target: LinkTargetArg,
  opts?: Omit<ExternalRefOptions, 'relationship'>
) {
  const { isOneWay, allowReciprocalCrossBase } = assertValidExternalRefOptions(opts);
  const baseSchema = refMany(target, {
    isOneWay,
    ...(opts?.inverseName ? { inverseName: opts.inverseName } : {}),
  });
  return baseSchema.annotate({
    [TEABLE_EXTERNAL_REF_ANNOTATION]: {
      isExternal: true,
      isOneWay,
      allowReciprocalCrossBase,
    } satisfies ExternalRefAnnotation,
  });
}

const VALID_ENTITY_IDENT = /^[a-z_]\w*$/i;
const VALID_BASE_ID = /^bse[\w-]+$/;
const VALID_TABLE_ID = /^tbl[\w-]+$/;

function appendCommaSplitTokens(raw: string, tokens: string[]): void {
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed) tokens.push(trimmed);
  }
}

function normalizeRawMountTokens(flags: ReadonlyArray<string> | string): ReadonlyArray<string> {
  const list = typeof flags === 'string' ? [flags] : flags;
  const tokens: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i]!.trim();
    if (!raw) continue;
    if (raw === '--mount') {
      tokens.push(list[i + 1]?.trim() ?? '');
      i += 1;
      continue;
    }
    if (raw.startsWith('--mount=')) {
      tokens.push(raw.slice('--mount='.length).trim());
      continue;
    }
    appendCommaSplitTokens(raw, tokens);
  }
  return tokens;
}

function parseSingleMountToken(
  token: string,
  index: number,
  mounts: Readonly<Record<string, ExternalMountTarget>>
):
  | { readonly ok: true; readonly entry: ExternalMountTarget }
  | { readonly ok: false; readonly diagnostic: DomainDiagnostic } {
  const eqIdx = token.indexOf('=');
  if (eqIdx <= 0) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_MOUNT_FORMAT',
        path: `--mount[${index}]`,
        message: `Expected 'Entity=bseId:tblId', got '${token}'`,
      },
    };
  }
  const entityName = token.slice(0, eqIdx).trim();
  const coord = token.slice(eqIdx + 1).trim();
  const colonIdx = coord.indexOf(':');
  if (colonIdx <= 0 || colonIdx !== coord.lastIndexOf(':')) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_MOUNT_FORMAT',
        path: `--mount:${entityName}`,
        message: `Expected 'bseId:tblId' coordinate for entity '${entityName}', got '${coord}'`,
      },
    };
  }
  const baseId = coord.slice(0, colonIdx).trim();
  const tableId = coord.slice(colonIdx + 1).trim();

  if (!VALID_ENTITY_IDENT.test(entityName)) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_MOUNT_ENTITY',
        path: `--mount:${entityName}`,
        message: `Invalid entity identifier '${entityName}'`,
      },
    };
  }
  if (!VALID_BASE_ID.test(baseId)) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_MOUNT_BASE_ID',
        path: `--mount:${entityName}`,
        message: `Invalid Teable baseId '${baseId}' (expected prefix 'bse')`,
      },
    };
  }
  if (!VALID_TABLE_ID.test(tableId)) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_MOUNT_TABLE_ID',
        path: `--mount:${entityName}`,
        message: `Invalid Teable tableId '${tableId}' (expected prefix 'tbl')`,
      },
    };
  }
  if (mounts[entityName]) {
    return {
      ok: false,
      diagnostic: {
        code: 'DUPLICATE_MOUNT_ENTITY',
        path: `--mount:${entityName}`,
        message: `Duplicate --mount specification for entity '${entityName}'`,
      },
    };
  }
  return { ok: true, entry: { entityName, baseId, tableId } };
}

/**
 * Parses CLI `--mount Entity=bseId:tblId` specifications into a validated entity mount map.
 */
export function parseMountFlags(flags: ReadonlyArray<string> | string): ParsedMountFlagsResult {
  const tokens = normalizeRawMountTokens(flags);
  const mounts: Record<string, ExternalMountTarget> = {};
  const entries: ExternalMountTarget[] = [];
  const diagnostics: DomainDiagnostic[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const parsed = parseSingleMountToken(tokens[i]!, i, mounts);
    if (!parsed.ok) {
      diagnostics.push(parsed.diagnostic);
      continue;
    }
    mounts[parsed.entry.entityName] = parsed.entry;
    entries.push(parsed.entry);
  }

  return { mounts, entries, diagnostics, ok: diagnostics.length === 0 };
}

function toCompiledFieldType(rawType: string): CompiledFieldIR['type'] {
  switch (rawType) {
    case 'singleLineText':
    case 'longText':
    case 'number':
    case 'rating':
    case 'singleSelect':
    case 'multipleSelect':
    case 'checkbox':
    case 'date':
    case 'attachment':
    case 'user':
    case 'link':
    case 'formula':
    case 'rollup':
    case 'lookup':
    case 'createdTime':
    case 'lastModifiedTime':
    case 'createdBy':
    case 'lastModifiedBy':
    case 'autoNumber':
    case 'button':
    case 'conditionalRollup':
    case 'conditionalLookup':
      return rawType;
    default:
      return 'singleLineText';
  }
}

function buildSnapshotFieldMaps(
  snapshot: CrossBaseLiveTableSnapshot | undefined,
  existingPrimaryFieldId: string | undefined
): {
  readonly fields: Record<string, string>;
  readonly fieldMeta: Record<string, EntityBinding['fieldMeta'][string]>;
  readonly primaryFieldId: string;
} {
  const fields: Record<string, string> = {};
  const fieldMeta: Record<string, EntityBinding['fieldMeta'][string]> = {};
  let primaryFieldId = existingPrimaryFieldId ?? '';

  for (const f of snapshot?.fields ?? []) {
    fields[f.name] = f.fieldId;
    fieldMeta[f.name] = {
      type: toCompiledFieldType(f.type),
      ...(f.choices ? { choices: [...f.choices] } : {}),
      displayName: f.name,
    };
    if (!primaryFieldId) primaryFieldId = f.fieldId;
  }
  return { fields, fieldMeta, primaryFieldId };
}

/**
 * Applies parsed `--mount` coordinates to `DomainBindings`, marking mounted entities as external.
 */
export function applyMountsToBindings(
  bindings: DomainBindings,
  mounts: Readonly<Record<string, ExternalMountTarget>>,
  liveSnapshotsByTableId?: Readonly<Record<string, CrossBaseLiveTableSnapshot>>
): DomainBindings {
  const nextEntities: Record<string, CrossBaseEntityBinding> = {
    ...bindings.entities,
  };

  for (const mount of Object.values(mounts)) {
    const existing = nextEntities[mount.entityName];
    const snapshot = liveSnapshotsByTableId?.[mount.tableId];
    const snapMaps = buildSnapshotFieldMaps(snapshot, existing?.primaryFieldId);

    nextEntities[mount.entityName] = {
      tableId: mount.tableId,
      baseId: mount.baseId,
      ownership: 'external',
      displayName: existing?.displayName ?? snapshot?.name ?? mount.entityName,
      primaryFieldId: snapMaps.primaryFieldId,
      writeMode: 'command-only',
      removalPolicy: 'retain',
      fields: { ...snapMaps.fields, ...(existing?.fields ?? {}) },
      fieldMeta: { ...snapMaps.fieldMeta, ...(existing?.fieldMeta ?? {}) },
      views: existing?.views ?? {},
    };
  }

  return { ...bindings, entities: nextEntities };
}

function isEntityBindingExternal(
  entityName: string,
  binding: CrossBaseEntityBinding | undefined,
  hostBaseId: string | undefined,
  externalEntityNames: ReadonlySet<string> | undefined,
  entityIr: CompiledEntityIR | undefined
): boolean {
  if (externalEntityNames?.has(entityName)) return true;
  if (binding?.ownership === 'external') return true;
  if (entityIr && 'ownership' in entityIr && entityIr.ownership === 'external') return true;
  return Boolean(hostBaseId && binding?.baseId && binding.baseId !== hostBaseId);
}

function matchLiveFieldForExternal(
  field: CompiledFieldIR,
  binding: CrossBaseEntityBinding,
  live: CrossBaseLiveTableSnapshot
): CrossBaseLiveFieldSnapshot | undefined {
  const boundId = binding.fields[field.logicalName] ?? binding.fields[field.displayName];
  if (boundId) {
    const byId = live.fields.find((lf) => lf.fieldId === boundId);
    if (byId) return byId;
  }
  return live.fields.find((lf) => lf.name === field.displayName || lf.name === field.logicalName);
}

function checkExternalFieldDrift(params: {
  readonly entityName: string;
  readonly tableId: string;
  readonly field: CompiledFieldIR;
  readonly binding: CrossBaseEntityBinding;
  readonly live: CrossBaseLiveTableSnapshot;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { entityName, tableId, field, binding, live, diagnostics } = params;
  const liveField = matchLiveFieldForExternal(field, binding, live);
  if (!liveField) {
    diagnostics.push({
      code: 'EXTERNAL_SCHEMA_DRIFT',
      path: `${entityName}.${field.logicalName}`,
      message: `External field '${field.logicalName}' ('${field.displayName}') is missing on foreign table '${live.name}' (${tableId})`,
    });
    return;
  }
  if (liveField.type !== field.type) {
    diagnostics.push({
      code: 'EXTERNAL_SCHEMA_DRIFT',
      path: `${entityName}.${field.logicalName}`,
      message: `External field '${entityName}.${field.logicalName}' type drifted: expected '${field.type}', live has '${liveField.type}'`,
    });
    return;
  }
  const isSelect = field.type === 'singleSelect' || field.type === 'multipleSelect';
  if (!isSelect || !field.choices?.length || !liveField.choices) return;

  const missingChoices = field.choices.filter((c) => !liveField.choices!.includes(c));
  if (missingChoices.length > 0) {
    diagnostics.push({
      code: 'EXTERNAL_SCHEMA_DRIFT',
      path: `${entityName}.${field.logicalName}`,
      message: `External select field '${entityName}.${field.logicalName}' is missing choices [${missingChoices.join(', ')}] on live foreign table '${live.name}'`,
    });
  }
}

function checkExternalEntitySchema(params: {
  readonly entity: CompiledEntityIR;
  readonly binding: CrossBaseEntityBinding | undefined;
  readonly liveSnapshotsByTableId: Readonly<Record<string, CrossBaseLiveTableSnapshot>>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { entity, binding, liveSnapshotsByTableId, diagnostics } = params;
  if (!binding || !binding.tableId) {
    diagnostics.push({
      code: 'EXTERNAL_ENTITY_MISSING',
      path: entity.name,
      message: `External entity '${entity.name}' has no bound tableId. Supply --mount ${entity.name}=bseId:tblId.`,
    });
    return;
  }
  if (binding.unreadableForeignBase) return;
  const live = liveSnapshotsByTableId[binding.tableId];
  if (!live) {
    diagnostics.push({
      code: 'EXTERNAL_ENTITY_MISSING',
      path: entity.name,
      message: `External entity '${entity.name}' table '${binding.tableId}' (base '${binding.baseId ?? 'unknown'}') is missing or unreachable in live snapshots`,
    });
    return;
  }

  for (const field of entity.fields) {
    checkExternalFieldDrift({
      entityName: entity.name,
      tableId: binding.tableId,
      field,
      binding,
      live,
      diagnostics,
    });
  }
}

function recordCrossBaseLinkEdge(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly resolvedHostBaseId: string;
  readonly entityBindings: Readonly<Record<string, CrossBaseEntityBinding>>;
  readonly externalSet: ReadonlySet<string>;
  readonly allowReciprocalCrossBase: boolean;
  readonly dependencies: CrossBaseDependencyIR[];
  readonly diagnostics: DomainDiagnostic[];
  readonly warnings: DomainDiagnostic[];
}): void {
  const {
    entity,
    field,
    resolvedHostBaseId,
    entityBindings,
    externalSet,
    allowReciprocalCrossBase,
    dependencies,
    diagnostics,
    warnings,
  } = params;
  if (field.type !== 'link' || !field.link) return;

  const targetName = field.link.targetEntity;
  const targetBinding = entityBindings[targetName];
  const targetBaseId = targetBinding?.baseId ?? '';
  const isCrossBase =
    externalSet.has(targetName) ||
    Boolean(resolvedHostBaseId && targetBaseId && resolvedHostBaseId !== targetBaseId);
  if (!isCrossBase) return;

  const isReciprocal = !field.link.isOneWay;
  dependencies.push({
    hostEntity: entity.name,
    hostField: field.logicalName,
    hostBaseId: resolvedHostBaseId,
    targetEntity: targetName,
    foreignBaseId: targetBaseId || 'unknown',
    foreignTableId: targetBinding?.tableId ?? '',
    isOneWay: field.link.isOneWay,
    relationship: field.link.relationship,
    ...(targetBinding?.unreadableForeignBase ? { unreadableForeignBase: true } : {}),
    ...(isReciprocal ? { requiresReciprocalSchemaCapability: true } : {}),
  });

  if (!isReciprocal) return;
  const diag: DomainDiagnostic = {
    code: allowReciprocalCrossBase
      ? 'EXTERNAL_RECIPROCAL_CROSS_BASE_WARNING'
      : 'RECIPROCAL_CROSS_BASE_FORBIDDEN',
    path: `${entity.name}.${field.logicalName}`,
    message: allowReciprocalCrossBase
      ? `Two-way cross-base link '${entity.name}.${field.logicalName}' -> '${targetName}' requires foreign-base field|create and PAT target-schema capability`
      : `Two-way cross-base link '${entity.name}.${field.logicalName}' -> '${targetName}' is blocked unless allowReciprocalCrossBase is enabled`,
  };
  (allowReciprocalCrossBase ? warnings : diagnostics).push(diag);
}

/**
 * Validates cross-base external entity contracts and link boundaries against live foreign snapshots.
 * Emits `EXTERNAL_ENTITY_MISSING` when an external mount or table is absent,
 * `EXTERNAL_SCHEMA_DRIFT` when a referenced master field was dropped or changed incompatibly, and
 * surfaces reciprocal cross-base link capability diagnostics.
 */
export function validateCrossBaseCompatibility(params: {
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly liveSnapshotsByTableId: Readonly<Record<string, CrossBaseLiveTableSnapshot>>;
  readonly hostBaseId?: string;
  readonly externalEntityNames?: ReadonlySet<string>;
  readonly allowReciprocalCrossBase?: boolean;
}): CrossBaseCompatibilityResult {
  const {
    ir,
    bindings,
    liveSnapshotsByTableId,
    hostBaseId,
    externalEntityNames,
    allowReciprocalCrossBase = false,
  } = params;

  const diagnostics: DomainDiagnostic[] = [];
  const warnings: DomainDiagnostic[] = [];
  const dependencies: CrossBaseDependencyIR[] = [];
  const entityBindings: Readonly<Record<string, CrossBaseEntityBinding>> = bindings.entities;
  const externalSet = new Set<string>();

  for (const entity of ir.entities) {
    const binding = entityBindings[entity.name];
    if (isEntityBindingExternal(entity.name, binding, hostBaseId, externalEntityNames, entity)) {
      externalSet.add(entity.name);
      checkExternalEntitySchema({ entity, binding, liveSnapshotsByTableId, diagnostics });
    }
  }

  for (const entity of ir.entities) {
    if (externalSet.has(entity.name)) continue;
    const resolvedHostBaseId = entityBindings[entity.name]?.baseId ?? hostBaseId ?? '';
    for (const field of entity.fields) {
      recordCrossBaseLinkEdge({
        entity,
        field,
        resolvedHostBaseId,
        entityBindings,
        externalSet,
        allowReciprocalCrossBase,
        dependencies,
        diagnostics,
        warnings,
      });
    }
  }

  return { ok: diagnostics.length === 0, dependencies, diagnostics, warnings };
}

export type ExternalEntityFieldRefs<E extends ExternalEntityDef> = FieldRefs<E['fields']>;
