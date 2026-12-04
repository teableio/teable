import type { CrossBaseEntityBinding } from '../core/external-entity';
import { applyDomainSourcePatch, type DomainPatchEdit } from '../core/patch';
import type {
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  DomainBindings,
  DomainReconcilePlan,
  EntityBinding,
  LiveTableSnapshot,
  PlannedChangeItem,
  RemovalPolicy,
} from '../core/types';
import { toCamelCase } from './introspect';

export type EnrichedLiveLinkOptions = {
  readonly baseId?: string;
  readonly foreignTableId: string;
  readonly relationship?: string;
  readonly isOneWay?: boolean;
  readonly symmetricFieldId?: string;
};

export type EnrichedLiveConditionalRollupOptions = {
  readonly foreignTableId?: string;
  readonly lookupFieldId?: string;
  readonly expression?: string;
  readonly filter?: unknown;
};

export type EnrichedLiveFieldSnapshot = {
  readonly fieldId: string;
  readonly name: string;
  readonly type: string;
  readonly isPrimary?: boolean;
  readonly notNull?: boolean;
  readonly unique?: boolean;
  readonly choices?: ReadonlyArray<string>;
  readonly formulaExpression?: string;
  readonly rollupExpression?: string;
  readonly link?: EnrichedLiveLinkOptions;
  readonly lookup?: {
    readonly linkFieldId?: string;
    readonly foreignTableId?: string;
    readonly lookupFieldId?: string;
  };
  readonly conditionalRollup?: EnrichedLiveConditionalRollupOptions;
  readonly isConditionalLookup?: boolean;
  readonly aiConfig?: Record<string, unknown> | null;
};

export type EnrichedLiveViewSnapshot = {
  readonly viewId: string;
  readonly name: string;
  readonly type: string;
  readonly stackFieldId?: string | null;
};

export type EnrichedLiveTableSnapshot = Omit<LiveTableSnapshot, 'fields'> & {
  readonly tableName: string;
  readonly baseId?: string;
  readonly fields: ReadonlyArray<EnrichedLiveFieldSnapshot>;
  readonly views?: ReadonlyArray<EnrichedLiveViewSnapshot>;
};

export type SyncDirection = 'synced' | 'ui_ahead' | 'domain_ahead' | 'conflict';

export type BidirectionalConflictKind =
  | 'type'
  | 'notNull'
  | 'unique'
  | 'formula'
  | 'link'
  | 'choices'
  | 'missingLiveTable'
  | 'missingLiveField'
  | 'view'
  | 'aiConfig'
  | 'conditionalRollup';

export type BidirectionalChangeItem = PlannedChangeItem & {
  readonly source?: 'ui' | 'domain' | 'both';
  readonly conflictKind?: BidirectionalConflictKind;
  readonly liveField?: EnrichedLiveFieldSnapshot;
  readonly liveView?: EnrichedLiveViewSnapshot;
  readonly liveTable?: EnrichedLiveTableSnapshot;
};

export type BidirectionalReconcilePlan = Omit<DomainReconcilePlan, 'items'> & {
  readonly items: ReadonlyArray<BidirectionalChangeItem>;
  readonly syncState: SyncDirection;
  readonly uiAheadCount: number;
  readonly domainAheadCount: number;
  readonly conflictCount: number;
  readonly preserveCount: number;
  readonly unmanagedTables: ReadonlyArray<EnrichedLiveTableSnapshot>;
};

export type PlanBidirectionalOptions = {
  readonly onDelete?: RemovalPolicy;
  readonly hostBaseId?: string;
  readonly externalEntityNames?: ReadonlySet<string>;
};

export type AdoptLiveChangesOptions = {
  readonly adoptConflicts?: boolean;
  readonly adoptUnmanagedFields?: boolean;
  readonly adoptUnmanagedViews?: boolean;
  readonly bindings?: DomainBindings;
};

export type AdoptLiveChangesResult = {
  readonly ok: boolean;
  readonly source: string;
  readonly appliedEdits: ReadonlyArray<DomainPatchEdit>;
  readonly skippedItems: ReadonlyArray<{ readonly target: string; readonly reason: string }>;
  readonly errors: ReadonlyArray<string>;
  readonly updatedBindings?: DomainBindings;
};

type EnrichedFieldMeta = {
  readonly type: string;
  readonly choices?: ReadonlyArray<string>;
  readonly formulaExpression?: string;
  readonly displayName?: string;
  readonly rollupExpression?: string;
  readonly lookupTarget?: string;
  readonly notNull?: boolean;
  readonly unique?: boolean;
};

const SKIP_NOTNULL_TYPES = new Set(['checkbox', 'formula', 'lookup', 'rollup']);

function sameStringArray(
  a: ReadonlyArray<string> | undefined,
  b: ReadonlyArray<string> | undefined
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

function normalizeLiveFormulaExpr(
  rawExpr: string | undefined,
  prevEntity: EntityBinding
): string | undefined {
  if (rawExpr === undefined) return undefined;
  const idToLogical = new Map<string, string>();
  for (const [logical, fid] of Object.entries(prevEntity.fields)) {
    idToLogical.set(fid, logical);
  }
  return rawExpr.replace(/\{([^{}]+)\}/g, (full, token: string) => {
    const logical = idToLogical.get(token.trim());
    return logical ? `{${logical}}` : full;
  });
}

function isExternalBinding(
  entityName: string,
  prevEntity: CrossBaseEntityBinding | undefined,
  options: PlanBidirectionalOptions | undefined
): boolean {
  if (options?.externalEntityNames?.has(entityName)) return true;
  if (prevEntity?.ownership === 'external') return true;
  return Boolean(
    options?.hostBaseId && prevEntity?.baseId && prevEntity.baseId !== options.hostBaseId
  );
}

function classifyConstraintDrift(params: {
  readonly entityName: string;
  readonly desiredField: CompiledFieldIR;
  readonly oldMeta: EnrichedFieldMeta;
  readonly liveField: EnrichedLiveFieldSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entityName, desiredField, oldMeta, liveField, items } = params;
  if (!liveField) return;
  const target = `${entityName}.${desiredField.logicalName}`;

  const baseNotNull = oldMeta.notNull ?? desiredField.notNull;
  if (
    !SKIP_NOTNULL_TYPES.has(desiredField.type) &&
    liveField.notNull !== undefined &&
    liveField.notNull !== baseNotNull
  ) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: desiredField.notNull !== baseNotNull ? 'both' : 'ui',
      conflictKind: 'notNull',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Live constraint notNull drifted on '${target}' (domain: ${desiredField.notNull}, live: ${liveField.notNull})`,
    });
  }

  const baseUnique = oldMeta.unique ?? desiredField.unique;
  if (liveField.unique !== undefined && liveField.unique !== baseUnique) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: desiredField.unique !== baseUnique ? 'both' : 'ui',
      conflictKind: 'unique',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Live constraint unique drifted on '${target}' (domain: ${desiredField.unique}, live: ${liveField.unique})`,
    });
  }
}

function classifySelectDrift(params: {
  readonly entityName: string;
  readonly desiredField: CompiledFieldIR;
  readonly oldMeta: EnrichedFieldMeta;
  readonly liveField: EnrichedLiveFieldSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entityName, desiredField, oldMeta, liveField, items } = params;
  if (desiredField.type !== 'singleSelect' && desiredField.type !== 'multipleSelect') return;

  const target = `${entityName}.${desiredField.logicalName}`;
  const oldChoices = oldMeta.choices ?? [];
  const newChoices = desiredField.choices ?? [];
  const domainChanged = !sameStringArray(oldChoices, newChoices);

  if (liveField?.choices && !sameStringArray(liveField.choices, oldChoices)) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: domainChanged ? 'both' : 'ui',
      conflictKind: 'choices',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Three-way drift on select choices [${liveField.choices.join(', ')}]`,
    });
    return;
  }
  if (!domainChanged) return;

  const removed = oldChoices.filter((c) => !newChoices.includes(c));
  const added = newChoices.filter((c) => !oldChoices.includes(c));
  if (removed.length > 0) {
    items.push({
      level: 'L2',
      action: 'breaking',
      source: 'domain',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      summary: `Removing select options [${removed.join(', ')}] requires confirmation`,
      detail: { kind: 'removeSelectOptions', field: desiredField, removed },
    });
  } else if (added.length > 0) {
    items.push({
      level: 'L1',
      action: 'update',
      source: 'domain',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      summary: `Append select choices [${added.join(', ')}] on '${target}'`,
      detail: desiredField,
    });
  }
}

function classifyFormulaDrift(params: {
  readonly entityName: string;
  readonly desiredField: CompiledFieldIR;
  readonly oldMeta: EnrichedFieldMeta;
  readonly prevEntity: EntityBinding;
  readonly liveField: EnrichedLiveFieldSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entityName, desiredField, oldMeta, prevEntity, liveField, items } = params;
  if (desiredField.type !== 'formula' || !desiredField.formula) return;
  const target = `${entityName}.${desiredField.logicalName}`;
  const liveFormula = normalizeLiveFormulaExpr(liveField?.formulaExpression, prevEntity);
  const domainChanged =
    oldMeta.formulaExpression !== undefined &&
    oldMeta.formulaExpression !== desiredField.formula.expression;
  const liveChanged =
    liveFormula !== undefined &&
    oldMeta.formulaExpression !== undefined &&
    liveFormula !== oldMeta.formulaExpression;

  if (liveChanged && liveField) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: domainChanged ? 'both' : 'ui',
      conflictKind: 'formula',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Live formula expression drifted on '${target}' ('${oldMeta.formulaExpression}' -> '${liveFormula}')`,
    });
  } else if (domainChanged) {
    items.push({
      level: 'L1',
      action: 'update',
      source: 'domain',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      summary: `Update formula on '${target}'`,
      detail: desiredField,
    });
  }
}

function classifyLinkDrift(params: {
  readonly entityName: string;
  readonly desiredField: CompiledFieldIR;
  readonly prevBindings: DomainBindings | undefined;
  readonly liveField: EnrichedLiveFieldSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entityName, desiredField, prevBindings, liveField, items } = params;
  if (desiredField.type !== 'link' || !desiredField.link || !liveField?.link) return;
  const target = `${entityName}.${desiredField.logicalName}`;
  const expectedForeignId = prevBindings?.entities[desiredField.link.targetEntity]?.tableId;

  if (
    expectedForeignId &&
    liveField.link.foreignTableId &&
    liveField.link.foreignTableId !== expectedForeignId
  ) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: 'ui',
      conflictKind: 'link',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Live link target drifted on '${target}' (expected '${expectedForeignId}', live '${liveField.link.foreignTableId}')`,
    });
  } else if (
    liveField.link.isOneWay !== undefined &&
    liveField.link.isOneWay !== desiredField.link.isOneWay
  ) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: 'ui',
      conflictKind: 'link',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Live link isOneWay drifted on '${target}' (domain: ${desiredField.link.isOneWay}, live: ${liveField.link.isOneWay})`,
    });
  }
}

function classifyFormulaAndLinkDrift(params: {
  readonly entityName: string;
  readonly desiredField: CompiledFieldIR;
  readonly oldMeta: EnrichedFieldMeta;
  readonly prevEntity: EntityBinding;
  readonly prevBindings: DomainBindings | undefined;
  readonly liveField: EnrichedLiveFieldSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  classifyFormulaDrift(params);
  classifyLinkDrift(params);
}

function collectPreservedFieldExtensions(
  entityName: string,
  desiredField: CompiledFieldIR,
  liveField: EnrichedLiveFieldSnapshot | undefined,
  items: BidirectionalChangeItem[]
): void {
  if (!liveField) return;
  const target = `${entityName}.${desiredField.logicalName}`;
  if (liveField.aiConfig) {
    items.push({
      level: 'L3',
      action: 'preserve',
      source: 'ui',
      conflictKind: 'aiConfig',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Preserve live aiConfig on '${target}'`,
    });
  }
  if (liveField.conditionalRollup) {
    items.push({
      level: 'L3',
      action: 'preserve',
      source: 'ui',
      conflictKind: 'conditionalRollup',
      target,
      entityName,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Preserve live conditionalRollup on '${target}'`,
    });
  }
}

function classifyBidirectionalField(params: {
  readonly entity: CompiledEntityIR;
  readonly desiredField: CompiledFieldIR;
  readonly prevEntity: EntityBinding;
  readonly prevBindings: DomainBindings | undefined;
  readonly liveFieldById: ReadonlyMap<string, EnrichedLiveFieldSnapshot> | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entity, desiredField, prevEntity, prevBindings, liveFieldById, items } = params;
  const target = `${entity.name}.${desiredField.logicalName}`;
  const renameSource =
    desiredField.renamedFrom && prevEntity.fields[desiredField.renamedFrom]
      ? desiredField.renamedFrom
      : undefined;
  const boundKey = prevEntity.fields[desiredField.logicalName]
    ? desiredField.logicalName
    : renameSource;

  if (!boundKey) {
    items.push({
      level: 'L1',
      action: 'create',
      source: 'domain',
      target,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Add ${desiredField.type} field '${desiredField.logicalName}' to '${entity.name}'`,
      detail: desiredField,
    });
    return;
  }

  const boundFieldId = prevEntity.fields[boundKey]!;
  const liveField = liveFieldById?.get(boundFieldId);
  if (liveFieldById !== undefined && !liveField) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: 'ui',
      conflictKind: 'missingLiveField',
      target,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Bound field '${desiredField.logicalName}' (${boundFieldId}) is missing on live table '${entity.name}'`,
    });
    return;
  }

  if (renameSource) {
    items.push({
      level: 'L2',
      action: 'rename',
      source: 'domain',
      target,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      previousName: renameSource,
      summary: `Safe rename '${renameSource}' -> '${desiredField.logicalName}'`,
    });
  }

  const oldMeta: EnrichedFieldMeta | undefined = prevEntity.fieldMeta[boundKey];
  if (!oldMeta) return;

  const domainTypeChanged = oldMeta.type !== desiredField.type;
  if (liveField && liveField.type !== oldMeta.type) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: domainTypeChanged ? 'both' : 'ui',
      conflictKind: 'type',
      target,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      liveField,
      summary: `Live field '${target}' type changed on UI ('${oldMeta.type}' -> '${liveField.type}')`,
    });
    return;
  }
  if (domainTypeChanged) {
    items.push({
      level: 'L2',
      action: 'breaking',
      source: 'domain',
      target,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Breaking type change '${oldMeta.type}' -> '${desiredField.type}'`,
      detail: { kind: 'changeFieldType', field: desiredField, previousType: oldMeta.type },
    });
    return;
  }

  classifyConstraintDrift({ entityName: entity.name, desiredField, oldMeta, liveField, items });
  classifySelectDrift({ entityName: entity.name, desiredField, oldMeta, liveField, items });
  classifyFormulaAndLinkDrift({
    entityName: entity.name,
    desiredField,
    oldMeta,
    prevEntity,
    prevBindings,
    liveField,
    items,
  });
  collectPreservedFieldExtensions(entity.name, desiredField, liveField, items);
}

function checkKanbanViewDrift(params: {
  readonly entityName: string;
  readonly viewDef: CompiledEntityIR['views'][number];
  readonly prevEntity: EntityBinding;
  readonly liveView: EnrichedLiveViewSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entityName, viewDef, prevEntity, liveView, items } = params;
  if (!liveView || viewDef.type !== 'kanban' || !viewDef.groupBy) return;
  const expectedStackId = prevEntity.fields[viewDef.groupBy];
  if (
    expectedStackId &&
    liveView.stackFieldId !== undefined &&
    liveView.stackFieldId !== expectedStackId
  ) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: 'ui',
      conflictKind: 'view',
      target: `${entityName}.views.${viewDef.name}`,
      entityName,
      liveView,
      summary: `Kanban view '${viewDef.name}' stackFieldId drifted on live UI`,
    });
  }
}

function reconcileEntityViews(params: {
  readonly entity: CompiledEntityIR;
  readonly prevEntity: EntityBinding;
  readonly live: EnrichedLiveTableSnapshot | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entity, prevEntity, live, items } = params;
  const liveViewById = new Map((live?.views ?? []).map((v) => [v.viewId, v] as const));
  const managedViewIds = new Set(Object.values(prevEntity.views));
  const domainViewNames = new Set(entity.views.map((v) => v.name));

  for (const viewDef of entity.views) {
    const boundViewId = prevEntity.views[viewDef.name];
    if (!boundViewId) {
      items.push({
        level: 'L1',
        action: 'create',
        source: 'domain',
        target: `${entity.name}.views.${viewDef.name}`,
        entityName: entity.name,
        summary: `Add view '${viewDef.name}' (${viewDef.type})`,
        detail: viewDef,
      });
      continue;
    }
    checkKanbanViewDrift({
      entityName: entity.name,
      viewDef,
      prevEntity,
      liveView: liveViewById.get(boundViewId),
      items,
    });
  }

  for (const liveView of live?.views ?? []) {
    if (!managedViewIds.has(liveView.viewId) && !domainViewNames.has(liveView.name)) {
      items.push({
        level: 'L3',
        action: 'preserve',
        source: 'ui',
        target: `${entity.name}.views.${liveView.name}`,
        entityName: entity.name,
        liveView,
        summary: `Preserve unmanaged UI view '${liveView.name}' (${liveView.type})`,
      });
    }
  }
}

function collectRemovedAndUnmanagedFields(params: {
  readonly entity: CompiledEntityIR;
  readonly prevEntity: EntityBinding;
  readonly claimedPrevFields: ReadonlySet<string>;
  readonly live: EnrichedLiveTableSnapshot | undefined;
  readonly liveFieldById: ReadonlyMap<string, EnrichedLiveFieldSnapshot> | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entity, prevEntity, claimedPrevFields, live, liveFieldById, items } = params;

  for (const prevFieldName of Object.keys(prevEntity.fields)) {
    if (claimedPrevFields.has(prevFieldName)) continue;
    const prevFieldId = prevEntity.fields[prevFieldName]!;
    if (liveFieldById !== undefined && !liveFieldById.has(prevFieldId)) {
      items.push({
        level: 'L0',
        action: 'noop',
        source: 'both',
        target: `${entity.name}.${prevFieldName}`,
        entityName: entity.name,
        fieldName: prevFieldName,
        summary: `Prune deleted field '${prevFieldName}' from bindings`,
      });
      continue;
    }
    items.push({
      level: 'L2',
      action: 'breaking',
      source: 'domain',
      target: `${entity.name}.${prevFieldName}`,
      entityName: entity.name,
      fieldName: prevFieldName,
      summary: `Field '${prevFieldName}' removed from domain model (breaking check)`,
      detail: { kind: 'deleteField', fieldType: prevEntity.fieldMeta[prevFieldName]?.type },
    });
  }

  const managedIds = new Set(Object.values(prevEntity.fields));
  const domainNames = new Set(entity.fields.flatMap((f) => [f.logicalName, f.displayName]));
  for (const liveField of live?.fields ?? []) {
    if (managedIds.has(liveField.fieldId) || domainNames.has(liveField.name)) continue;
    const isSymmetricOneMany =
      liveField.type === 'link' &&
      liveField.link?.relationship === 'oneMany' &&
      Boolean(liveField.link.symmetricFieldId);
    if (isSymmetricOneMany) continue;
    items.push({
      level: 'L3',
      action: 'preserve',
      source: 'ui',
      target: `${entity.name}.${liveField.name}`,
      entityName: entity.name,
      fieldName: liveField.name,
      liveField,
      summary: `Preserve unmanaged UI column '${liveField.name}' (${liveField.fieldId})`,
    });
  }
}

function reconcileSingleEntityBidir(params: {
  readonly entity: CompiledEntityIR;
  readonly prevEntity: CrossBaseEntityBinding | undefined;
  readonly prevEntities: Readonly<Record<string, CrossBaseEntityBinding>>;
  readonly prevBindings: DomainBindings | undefined;
  readonly liveSnapshots: Readonly<Record<string, EnrichedLiveTableSnapshot>> | undefined;
  readonly options: PlanBidirectionalOptions | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { entity, prevEntity, prevEntities, prevBindings, liveSnapshots, options, items } = params;
  if (isExternalBinding(entity.name, prevEntity, options)) return;

  if (!prevEntity) {
    items.push({
      level: 'L1',
      action: 'create',
      source: 'domain',
      target: entity.name,
      entityName: entity.name,
      summary: `Create table '${entity.name}'`,
      detail: entity,
    });
    return;
  }

  const live = liveSnapshots?.[prevEntity.tableId];
  if (liveSnapshots !== undefined && !live) {
    items.push({
      level: 'L3',
      action: 'conflict',
      source: 'ui',
      conflictKind: 'missingLiveTable',
      target: entity.name,
      entityName: entity.name,
      summary: `Bound table '${entity.name}' (${prevEntity.tableId}) is missing on live base`,
    });
    return;
  }

  if (entity.renamedFrom && prevEntities[entity.renamedFrom] && !prevEntities[entity.name]) {
    items.push({
      level: 'L2',
      action: 'rename',
      source: 'domain',
      target: entity.name,
      entityName: entity.name,
      previousName: entity.renamedFrom,
      summary: `Safe rename table '${entity.renamedFrom}' -> '${entity.name}'`,
    });
  }

  const liveFieldById = live ? new Map(live.fields.map((f) => [f.fieldId, f] as const)) : undefined;
  const claimedPrevFields = new Set<string>();
  for (const f of entity.fields) {
    if (prevEntity.fields[f.logicalName]) claimedPrevFields.add(f.logicalName);
    if (f.renamedFrom && prevEntity.fields[f.renamedFrom]) claimedPrevFields.add(f.renamedFrom);
    classifyBidirectionalField({
      entity,
      desiredField: f,
      prevEntity,
      prevBindings,
      liveFieldById,
      items,
    });
  }

  collectRemovedAndUnmanagedFields({
    entity,
    prevEntity,
    claimedPrevFields,
    live,
    liveFieldById,
    items,
  });
  reconcileEntityViews({ entity, prevEntity, live, items });
}

function collectRemovedEntitiesBidir(params: {
  readonly prevEntities: Readonly<Record<string, CrossBaseEntityBinding>>;
  readonly claimedPrevEntities: ReadonlySet<string>;
  readonly liveSnapshots: Readonly<Record<string, EnrichedLiveTableSnapshot>> | undefined;
  readonly options: PlanBidirectionalOptions | undefined;
  readonly items: BidirectionalChangeItem[];
}): void {
  const { prevEntities, claimedPrevEntities, liveSnapshots, options, items } = params;
  for (const [prevEntityName, prevEntity] of Object.entries(prevEntities)) {
    if (claimedPrevEntities.has(prevEntityName)) continue;
    if (isExternalBinding(prevEntityName, prevEntity, options)) continue;
    if (liveSnapshots !== undefined && !liveSnapshots[prevEntity.tableId]) {
      items.push({
        level: 'L0',
        action: 'noop',
        source: 'both',
        target: prevEntityName,
        entityName: prevEntityName,
        summary: `Prune deleted entity '${prevEntityName}' from bindings`,
      });
      continue;
    }
    const policy = options?.onDelete ?? prevEntity.removalPolicy ?? 'destroy';
    items.push({
      level: policy === 'retain' ? 'L1' : 'L2',
      action: policy === 'retain' ? 'update' : 'breaking',
      source: 'domain',
      target: prevEntityName,
      entityName: prevEntityName,
      summary:
        policy === 'retain'
          ? `Detach retained entity '${prevEntityName}' from bindings`
          : `Entity '${prevEntityName}' removed from domain model (breaking check)`,
    });
  }
}

function resolveSyncState(
  conflictCount: number,
  uiAheadCount: number,
  domainAheadCount: number
): SyncDirection {
  if (conflictCount > 0 || (uiAheadCount > 0 && domainAheadCount > 0)) return 'conflict';
  if (uiAheadCount > 0) return 'ui_ahead';
  if (domainAheadCount > 0) return 'domain_ahead';
  return 'synced';
}

function findPrevEntityKey(
  entity: CompiledEntityIR,
  prevEntities: Readonly<Record<string, CrossBaseEntityBinding>>
): string | undefined {
  if (prevEntities[entity.name]) return entity.name;
  return entity.renamedFrom && prevEntities[entity.renamedFrom] ? entity.renamedFrom : undefined;
}

function collectUnmanagedLiveTables(
  liveSnapshots: Readonly<Record<string, EnrichedLiveTableSnapshot>> | undefined,
  boundTableIds: ReadonlySet<string>,
  items: BidirectionalChangeItem[]
): EnrichedLiveTableSnapshot[] {
  const unmanagedTables: EnrichedLiveTableSnapshot[] = [];
  for (const liveTable of Object.values(liveSnapshots ?? {})) {
    if (boundTableIds.has(liveTable.tableId)) continue;
    unmanagedTables.push(liveTable);
    items.push({
      level: 'L3',
      action: 'preserve',
      source: 'ui',
      target: liveTable.tableName || liveTable.name,
      liveTable,
      summary: `Preserve unmanaged UI table '${liveTable.tableName || liveTable.name}' (${liveTable.tableId})`,
    });
  }
  return unmanagedTables;
}

function summarizeBidirectionalPlan(
  items: ReadonlyArray<BidirectionalChangeItem>,
  unmanagedTables: ReadonlyArray<EnrichedLiveTableSnapshot>
): BidirectionalReconcilePlan {
  const conflictCount = items.filter((i) => i.action === 'conflict').length;
  const preserveCount = items.filter((i) => i.action === 'preserve').length;
  const uiAheadCount = items.filter(
    (i) => i.source === 'ui' && (i.action === 'preserve' || i.action === 'conflict')
  ).length;
  const domainAheadCount = items.filter(
    (i) =>
      i.source === 'domain' &&
      (i.action === 'create' ||
        i.action === 'update' ||
        i.action === 'rename' ||
        i.action === 'breaking')
  ).length;

  return {
    items,
    hasBreaking: items.some((i) => i.action === 'breaking'),
    hasConflicts: conflictCount > 0,
    syncState: resolveSyncState(conflictCount, uiAheadCount, domainAheadCount),
    uiAheadCount,
    domainAheadCount,
    conflictCount,
    preserveCount,
    unmanagedTables,
  };
}

/**
 * Full bidirectional L1-L3 reconciliation planner comparing desired `CompiledDomainIR`,
 * last-synced `prevBindings`, and enriched live table snapshots (`EnrichedLiveTableSnapshot`).
 * Classifies UI-ahead, Domain-ahead, L3 conflicts (type/notNull/unique/formula/link/choices/
 * missing live table or field/view), and L3 preserve items.
 */
export function planBidirectionalChanges(
  ir: CompiledDomainIR,
  prevBindings?: DomainBindings,
  liveSnapshots?: Readonly<Record<string, EnrichedLiveTableSnapshot>>,
  options?: PlanBidirectionalOptions
): BidirectionalReconcilePlan {
  const items: BidirectionalChangeItem[] = [];
  const prevEntities: Readonly<Record<string, CrossBaseEntityBinding>> =
    prevBindings?.entities ?? {};
  const claimedPrevEntities = new Set<string>();
  const boundTableIds = new Set<string>();

  for (const entityName of ir.creationOrder) {
    const entity = ir.entities.find((e) => e.name === entityName)!;
    const prevKey = findPrevEntityKey(entity, prevEntities);
    const prevEntity = prevKey ? prevEntities[prevKey] : undefined;
    if (prevKey) claimedPrevEntities.add(prevKey);
    if (prevEntity?.tableId) boundTableIds.add(prevEntity.tableId);

    reconcileSingleEntityBidir({
      entity,
      prevEntity,
      prevEntities,
      prevBindings,
      liveSnapshots,
      options,
      items,
    });
  }

  collectRemovedEntitiesBidir({ prevEntities, claimedPrevEntities, liveSnapshots, options, items });
  const unmanagedTables = collectUnmanagedLiveTables(liveSnapshots, boundTableIds, items);
  return summarizeBidirectionalPlan(items, unmanagedTables);
}

function advanceQuoteScan(
  source: string,
  idx: number,
  quote: string
): {
  readonly nextIdx: number;
  readonly quote: string | undefined;
} {
  const ch = source[idx]!;
  if (ch === '\\') return { nextIdx: idx + 1, quote };
  return ch === quote ? { nextIdx: idx, quote: undefined } : { nextIdx: idx, quote };
}

function findBalancedBlock(
  source: string,
  openPos: number,
  openChar: string,
  closeChar: string
): number {
  let depth = 0;
  let quote: string | undefined;

  for (let i = openPos; i < source.length; i += 1) {
    if (quote) {
      const step = advanceQuoteScan(source, i, quote);
      i = step.nextIdx;
      quote = step.quote;
      continue;
    }
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findEntityFieldsObjectRange(
  source: string,
  entityName: string
): { readonly start: number; readonly end: number; readonly indent: string } | undefined {
  const escapedName = entityName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:Teable\\.)?Entity\\s*\\(\\s*['"]${escapedName}['"]\\s*,`);
  const match = pattern.exec(source);
  if (!match) return undefined;

  const openBrace = source.indexOf('{', match.index + match[0].length);
  if (openBrace < 0) return undefined;
  const closeBrace = findBalancedBlock(source, openBrace, '{', '}');
  if (closeBrace < 0) return undefined;

  const inner = source.slice(openBrace + 1, closeBrace);
  const indentMatch = inner.match(/\n([ \t]+)[a-z_]/i);
  return { start: openBrace, end: closeBrace, indent: indentMatch ? indentMatch[1]! : '  ' };
}

function renderAdoptedFieldExpr(liveField: EnrichedLiveFieldSnapshot, logicalName: string): string {
  const pipes: string[] = [];
  let base = 'Schema.String';

  switch (liveField.type) {
    case 'singleLineText':
      base = liveField.notNull ? 'Schema.NonEmptyString' : 'Schema.String';
      break;
    case 'longText':
      pipes.push('Teable.longText');
      break;
    case 'number':
      base = 'Schema.Number';
      break;
    case 'rating':
      base = 'Schema.Number';
      pipes.push('Teable.rating(5)');
      break;
    case 'singleSelect':
      base = liveField.choices?.length
        ? `Teable.select(${JSON.stringify(liveField.choices)})`
        : 'Schema.String';
      break;
    case 'multipleSelect':
      base = liveField.choices?.length
        ? `Schema.Array(Teable.select(${JSON.stringify(liveField.choices)}))`
        : 'Schema.Array(Schema.String)';
      break;
    case 'checkbox':
      base = 'Schema.Boolean';
      break;
    case 'date':
      base = 'Schema.DateFromString';
      break;
    case 'attachment':
      pipes.push('Teable.attachment');
      break;
    case 'user':
      pipes.push('Teable.user(false)');
      break;
    default:
      break;
  }

  if (liveField.unique) pipes.push('Teable.unique');
  if (liveField.name !== logicalName) pipes.push(`Teable.label(${JSON.stringify(liveField.name)})`);

  const piped = pipes.length > 0 ? `${base}.pipe(${pipes.join(', ')})` : base;
  const shouldOptional = liveField.type === 'checkbox' || !liveField.notNull;
  return shouldOptional ? `Schema.optional(${piped})` : piped;
}

function findFieldPropertySlice(
  blockText: string,
  fieldName: string
): { readonly start: number; readonly end: number; readonly text: string } | undefined {
  const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const propRe = new RegExp(`(^|\\n)([ \\t]*${escaped}\\s*:[^\\n]*)`);
  const m = propRe.exec(blockText);
  if (!m) return undefined;
  const lineStart = m.index + m[1]!.length;
  return { start: lineStart, end: lineStart + m[2]!.length, text: m[2]! };
}

function buildChoiceConflictPatch(
  source: string,
  entityName: string,
  fieldName: string,
  liveChoices: ReadonlyArray<string>
): DomainPatchEdit | undefined {
  const range = findEntityFieldsObjectRange(source, entityName);
  if (!range) return undefined;
  const prop = findFieldPropertySlice(source.slice(range.start, range.end + 1), fieldName);
  if (!prop) return undefined;

  const choicesJson = JSON.stringify(liveChoices);
  const replaced = prop.text
    .replace(/((?:Teable\.)?select\s*\(\s*)\[[^\]]*\](\s*\))/, `$1${choicesJson}$2`)
    .replace(/(Schema\.Literals\s*\(\s*)\[[^\]]*\](\s*\))/, `$1${choicesJson}$2`);
  return replaced !== prop.text ? { search: prop.text, replace: replaced } : undefined;
}

function buildFormulaConflictPatch(
  source: string,
  fieldName: string,
  liveFormulaExpr: string,
  prevEntity: EntityBinding | undefined
): DomainPatchEdit | undefined {
  const normalized = prevEntity
    ? (normalizeLiveFormulaExpr(liveFormulaExpr, prevEntity) ?? liveFormulaExpr)
    : liveFormulaExpr;
  const templateBody = normalized.replace(/\{([a-z_]\w*)\}/gi, '${f.$1}');
  const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const exprRe = new RegExp(`(${escaped}\\s*:\\s*(?:Teable\\.)?expr\`)(?:[^\`\\\\]|\\\\.)*(\`)`);
  const exprMatch = exprRe.exec(source);
  if (exprMatch) {
    return { search: exprMatch[0], replace: `${exprMatch[1]}${templateBody}${exprMatch[2]}` };
  }

  const fnFormulaRe = new RegExp(
    `(${escaped}\\s*:[^\\n]*?(?:Teable\\.)?formula\\s*\\(\\s*)(['"])(?:\\\\.|[^\\\\])*?\\2`
  );
  const fnMatch = fnFormulaRe.exec(source);
  return fnMatch
    ? { search: fnMatch[0], replace: `${fnMatch[1]}${JSON.stringify(normalized)}` }
    : undefined;
}

const VALID_BOUND_FIELD_KINDS: ReadonlySet<EntityBinding['fieldMeta'][string]['type']> = new Set([
  'singleLineText',
  'longText',
  'number',
  'rating',
  'singleSelect',
  'multipleSelect',
  'checkbox',
  'date',
  'attachment',
  'user',
  'link',
  'formula',
  'rollup',
  'lookup',
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'autoNumber',
  'button',
  'conditionalRollup',
  'conditionalLookup',
]);

function toBoundFieldKind(raw: string): EntityBinding['fieldMeta'][string]['type'] {
  for (const kind of VALID_BOUND_FIELD_KINDS) {
    if (kind === raw) return kind;
  }
  return 'singleLineText';
}

function addFieldToBindings(
  bindings: DomainBindings | undefined,
  entityName: string,
  logicalName: string,
  liveField: EnrichedLiveFieldSnapshot
): DomainBindings | undefined {
  const prev = bindings?.entities[entityName];
  if (!bindings || !prev) return bindings;
  return {
    ...bindings,
    entities: {
      ...bindings.entities,
      [entityName]: {
        ...prev,
        fields: { ...prev.fields, [logicalName]: liveField.fieldId },
        fieldMeta: {
          ...prev.fieldMeta,
          [logicalName]: {
            type: toBoundFieldKind(liveField.type),
            ...(liveField.choices ? { choices: [...liveField.choices] } : {}),
            displayName: liveField.name,
          },
        },
      },
    },
  };
}

function updateBindingsFieldMeta(
  bindings: DomainBindings | undefined,
  entityName: string,
  fieldName: string,
  patch: Partial<EntityBinding['fieldMeta'][string]>
): DomainBindings | undefined {
  const prev = bindings?.entities[entityName];
  const prevMeta = prev?.fieldMeta[fieldName];
  if (!bindings || !prev || !prevMeta) return bindings;
  return {
    ...bindings,
    entities: {
      ...bindings.entities,
      [entityName]: {
        ...prev,
        fieldMeta: {
          ...prev.fieldMeta,
          [fieldName]: { ...prevMeta, ...patch },
        },
      },
    },
  };
}

type AdoptMutationState = {
  source: string;
  updatedBindings?: DomainBindings;
  readonly appliedEdits: DomainPatchEdit[];
  readonly skippedItems: Array<{ readonly target: string; readonly reason: string }>;
  readonly errors: string[];
};

function applyUnmanagedEntityFieldInsertion(
  state: AdoptMutationState,
  entityName: string,
  entityItems: ReadonlyArray<BidirectionalChangeItem>
): void {
  const range = findEntityFieldsObjectRange(state.source, entityName);
  if (!range) {
    for (const item of entityItems) {
      state.skippedItems.push({
        target: item.target,
        reason: `Could not locate Entity('${entityName}', { ... }) block in source`,
      });
    }
    return;
  }

  const blockText = state.source.slice(range.start, range.end + 1);
  const newLines: string[] = [];
  for (const item of entityItems) {
    const liveField = item.liveField!;
    const logicalName = toCamelCase(liveField.name, 'fld');
    newLines.push(
      `${range.indent}${logicalName}: ${renderAdoptedFieldExpr(liveField, logicalName)},`
    );
    state.updatedBindings = addFieldToBindings(
      state.updatedBindings,
      entityName,
      logicalName,
      liveField
    );
  }

  const beforeClose = blockText.slice(0, -1);
  const trimmedBefore = beforeClose.trimEnd();
  const needsComma =
    trimmedBefore.length > 1 && !trimmedBefore.endsWith(',') && !trimmedBefore.endsWith('{');
  const trailingWs = beforeClose.slice(trimmedBefore.length);
  const replacement = `${trimmedBefore}${needsComma ? ',' : ''}\n${newLines.join('\n')}${trailingWs.includes('\n') ? trailingWs : '\n'}}`;
  const edit: DomainPatchEdit = { search: blockText, replace: replacement };

  const patched = applyDomainSourcePatch(state.source, [edit]);
  if (!patched.ok || !patched.source) {
    state.errors.push(...patched.errors);
    return;
  }
  state.source = patched.source;
  state.appliedEdits.push(edit);
}

function buildConflictPatchAndUpdateBindings(
  state: AdoptMutationState,
  item: BidirectionalChangeItem,
  prevEntity: EntityBinding | undefined
): { readonly edit?: DomainPatchEdit; readonly unsupported?: true } {
  const entityName = item.entityName!;
  const fieldName = item.fieldName!;
  const liveField = item.liveField!;

  if (item.conflictKind === 'choices' && liveField.choices) {
    const edit = buildChoiceConflictPatch(state.source, entityName, fieldName, liveField.choices);
    if (edit) {
      state.updatedBindings = updateBindingsFieldMeta(
        state.updatedBindings,
        entityName,
        fieldName,
        {
          choices: [...liveField.choices],
        }
      );
    }
    return { edit };
  }
  if (item.conflictKind === 'formula' && liveField.formulaExpression) {
    const edit = buildFormulaConflictPatch(
      state.source,
      fieldName,
      liveField.formulaExpression,
      prevEntity
    );
    if (edit && prevEntity) {
      const normalized =
        normalizeLiveFormulaExpr(liveField.formulaExpression, prevEntity) ??
        liveField.formulaExpression;
      state.updatedBindings = updateBindingsFieldMeta(
        state.updatedBindings,
        entityName,
        fieldName,
        {
          formulaExpression: normalized,
        }
      );
    }
    return { edit };
  }
  return { unsupported: true };
}

function applySingleConflictAdoption(
  state: AdoptMutationState,
  item: BidirectionalChangeItem,
  liveSnapshots: Readonly<Record<string, EnrichedLiveTableSnapshot>>
): void {
  if (!item.entityName || !item.fieldName || !item.liveField) {
    state.skippedItems.push({ target: item.target, reason: 'Conflict requires manual resolution' });
    return;
  }

  const prevEntity = state.updatedBindings?.entities[item.entityName];
  const built = buildConflictPatchAndUpdateBindings(state, item, prevEntity);
  if (built.unsupported) {
    const liveTable = prevEntity ? liveSnapshots[prevEntity.tableId] : undefined;
    state.skippedItems.push({
      target: item.target,
      reason: `Conflict kind '${item.conflictKind ?? 'unknown'}' on '${liveTable?.tableName ?? item.entityName}' requires manual review`,
    });
    return;
  }
  if (!built.edit) {
    state.skippedItems.push({
      target: item.target,
      reason: `Could not build targeted patch for '${item.target}' (${item.conflictKind})`,
    });
    return;
  }

  const patched = applyDomainSourcePatch(state.source, [built.edit]);
  if (!patched.ok || !patched.source) {
    state.errors.push(...patched.errors);
    return;
  }
  state.source = patched.source;
  state.appliedEdits.push(built.edit);
}

/**
 * Applies formatting-preserving targeted edits (`applyDomainSourcePatch`) to adopt live Teable UI
 * changes (unmanaged columns, select choice additions/conflicts, formula edits) into `domain.ts`
 * without disturbing hand-written `Command.custom` handlers, `stories`, comments, or `Teable.label`.
 */
export function adoptLiveChangesIntoSource(
  source: string,
  plan: BidirectionalReconcilePlan,
  liveSnapshots: Readonly<Record<string, EnrichedLiveTableSnapshot>>,
  options?: AdoptLiveChangesOptions
): AdoptLiveChangesResult {
  const adoptConflicts = options?.adoptConflicts ?? true;
  const adoptUnmanagedFields = options?.adoptUnmanagedFields ?? true;

  const state: AdoptMutationState = {
    source,
    updatedBindings: options?.bindings
      ? { ...options.bindings, entities: { ...options.bindings.entities } }
      : undefined,
    appliedEdits: [],
    skippedItems: [],
    errors: [],
  };

  const unmanagedByEntity = new Map<string, BidirectionalChangeItem[]>();
  const conflictItems: BidirectionalChangeItem[] = [];

  for (const item of plan.items) {
    const isUnmanagedField =
      item.action === 'preserve' &&
      Boolean(item.liveField) &&
      Boolean(item.entityName) &&
      item.conflictKind !== 'aiConfig' &&
      item.conflictKind !== 'conditionalRollup';
    if (isUnmanagedField && adoptUnmanagedFields) {
      const list = unmanagedByEntity.get(item.entityName!) ?? [];
      list.push(item);
      unmanagedByEntity.set(item.entityName!, list);
    } else if (item.action === 'conflict' && adoptConflicts) {
      conflictItems.push(item);
    }
  }

  for (const [entityName, entityItems] of unmanagedByEntity) {
    applyUnmanagedEntityFieldInsertion(state, entityName, entityItems);
  }
  for (const item of conflictItems) {
    applySingleConflictAdoption(state, item, liveSnapshots);
  }

  return {
    ok: state.errors.length === 0,
    source: state.source,
    appliedEdits: state.appliedEdits,
    skippedItems: state.skippedItems,
    errors: state.errors,
    ...(state.updatedBindings ? { updatedBindings: state.updatedBindings } : {}),
  };
}
