import type { DomainSeedInput } from '../core/dsl';
import { isWritableFieldIR } from '../core/extended-fields-dsl';
import type { CompiledEntityIR, CompiledFieldIR } from '../core/types';

export type RefLookupMaps = {
  readonly primaryRefs: Map<string, Map<string, string>>;
  readonly fallbackRefs: Map<string, Map<string, string>>;
};

export type DeferredLinkUpdate = {
  readonly entityName: string;
  readonly recordId: string;
  readonly rawLinks: Record<string, unknown>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeSeedsMap(
  seeds: DomainSeedInput
): ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>> {
  const map = new Map<string, Array<Record<string, unknown>>>();
  if (Array.isArray(seeds)) {
    for (const ds of seeds) {
      const list = map.get(ds.entity.name) ?? [];
      for (const row of ds.rows) {
        if (isPlainRecord(row)) {
          list.push(row);
        }
      }
      map.set(ds.entity.name, list);
    }
    return map;
  }
  for (const [entityName, rows] of Object.entries(seeds)) {
    map.set(entityName, [...rows]);
  }
  return map;
}

export function readExplicitRefKey(row: Record<string, unknown>): string | undefined {
  if (typeof row.$id === 'string' && row.$id.length > 0) return row.$id;
  if (typeof row.id === 'string' && row.id.length > 0) return row.id;
  return undefined;
}

function extractRefString(raw: unknown, targetEntity: string): string | undefined {
  if (typeof raw === 'string') {
    const noDollar = raw.startsWith('$') ? raw.slice(1) : raw;
    const prefix = `${targetEntity}:`;
    return noDollar.startsWith(prefix) ? noDollar.slice(prefix.length) : noDollar;
  }
  if (raw && typeof raw === 'object' && '$ref' in raw && typeof raw.$ref === 'string') {
    return raw.$ref;
  }
  return undefined;
}

function resolveSingleLinkItem(
  raw: unknown,
  targetEntity: string,
  maps: RefLookupMaps
): { readonly resolved?: { readonly id: string }; readonly unresolvedKey?: string } {
  if (raw && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string') {
    const mapped = maps.primaryRefs.get(targetEntity)?.get(raw.id);
    if (mapped) return { resolved: { id: mapped } };
    if (raw.id.startsWith('rec')) return { resolved: { id: raw.id } };
    return { unresolvedKey: raw.id };
  }
  const key = extractRefString(raw, targetEntity);
  if (!key) return { unresolvedKey: String(raw) };
  const mapped =
    maps.primaryRefs.get(targetEntity)?.get(key) ?? maps.fallbackRefs.get(targetEntity)?.get(key);
  if (mapped) return { resolved: { id: mapped } };
  if (key.startsWith('rec')) return { resolved: { id: key } };
  return { unresolvedKey: key };
}

function resolveLinkFieldValue(
  field: CompiledFieldIR,
  rawVal: unknown,
  maps: RefLookupMaps
): { readonly value?: unknown; readonly unresolvedKey?: string } {
  const targetEntity = field.link!.targetEntity;
  const isMultiple =
    field.link!.relationship === 'manyMany' || field.link!.relationship === 'oneMany';

  if (isMultiple || Array.isArray(rawVal)) {
    const items = Array.isArray(rawVal) ? rawVal : [rawVal];
    if (items.length === 0) return { value: undefined };
    const resolved: Array<{ readonly id: string }> = [];
    for (const item of items) {
      const res = resolveSingleLinkItem(item, targetEntity, maps);
      if (!res.resolved) return { unresolvedKey: res.unresolvedKey };
      resolved.push(res.resolved);
    }
    return { value: resolved };
  }

  const res = resolveSingleLinkItem(rawVal, targetEntity, maps);
  if (!res.resolved) return { unresolvedKey: res.unresolvedKey };
  return { value: res.resolved };
}

function assignRowFieldPayload(params: {
  readonly entityName: string;
  readonly field: CompiledFieldIR;
  readonly rawVal: unknown;
  readonly fieldId: string;
  readonly maps: RefLookupMaps;
  readonly createFields: Record<string, unknown>;
  readonly pendingLinks: Record<string, unknown>;
}): void {
  const { entityName, field, rawVal, fieldId, maps, createFields, pendingLinks } = params;
  if (field.type === 'link' && field.link) {
    if (field.link.targetEntity === entityName) {
      pendingLinks[field.logicalName] = rawVal;
      return;
    }
    const res = resolveLinkFieldValue(field, rawVal, maps);
    if (res.unresolvedKey !== undefined) {
      pendingLinks[field.logicalName] = rawVal;
      return;
    }
    if (res.value !== undefined) {
      createFields[fieldId] = res.value;
    }
    return;
  }
  createFields[fieldId] = rawVal instanceof Date ? rawVal.toISOString() : rawVal;
}

export function prepareRowPayloads(params: {
  readonly entity: CompiledEntityIR;
  readonly row: Record<string, unknown>;
  readonly fieldIds: Readonly<Record<string, string>>;
  readonly maps: RefLookupMaps;
}): {
  readonly createFields: Record<string, unknown>;
  readonly pendingLinks: Record<string, unknown>;
} {
  const { entity, row, fieldIds, maps } = params;
  const createFields: Record<string, unknown> = {};
  const pendingLinks: Record<string, unknown> = {};

  for (const field of entity.fields) {
    if (!isWritableFieldIR(field)) continue;
    const rawVal = row[field.logicalName];
    const fieldId = fieldIds[field.logicalName];
    if (rawVal === undefined || rawVal === null || !fieldId) continue;
    assignRowFieldPayload({
      entityName: entity.name,
      field,
      rawVal,
      fieldId,
      maps,
      createFields,
      pendingLinks,
    });
  }

  return { createFields, pendingLinks };
}

export function buildDeferredUpdateFields(params: {
  readonly item: DeferredLinkUpdate;
  readonly entity: CompiledEntityIR;
  readonly fieldIds: Readonly<Record<string, string>>;
  readonly maps: RefLookupMaps;
}): Record<string, unknown> {
  const { item, entity, fieldIds, maps } = params;
  const fields: Record<string, unknown> = {};
  for (const [fieldName, rawVal] of Object.entries(item.rawLinks)) {
    const field = entity.fields.find((f) => f.logicalName === fieldName);
    const fieldId = fieldIds[fieldName];
    if (!field?.link || !fieldId) continue;
    const res = resolveLinkFieldValue(field, rawVal, maps);
    if (res.unresolvedKey !== undefined) {
      throw new Error(
        `Unresolved seed ref '${res.unresolvedKey}' for '${item.entityName}.${fieldName}' -> '${field.link.targetEntity}'`
      );
    }
    if (res.value !== undefined) {
      fields[fieldId] = res.value;
    }
  }
  return fields;
}

export function recordRowRefKeys(params: {
  readonly entity: CompiledEntityIR;
  readonly row: Record<string, unknown>;
  readonly recId: string;
  readonly primaryMap: Map<string, string>;
  readonly fallbackMap: Map<string, string>;
}): void {
  const explicitKey = readExplicitRefKey(params.row);
  if (explicitKey) params.primaryMap.set(explicitKey, params.recId);
  const primaryVal = params.row[params.entity.primaryFieldName];
  if (
    typeof primaryVal === 'string' &&
    primaryVal.length > 0 &&
    !params.fallbackMap.has(primaryVal)
  ) {
    params.fallbackMap.set(primaryVal, params.recId);
  }
}
