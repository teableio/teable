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
  TeableViewDef,
} from './types';

export function computeViewConfigFingerprint(viewDef: TeableViewDef): string {
  return JSON.stringify({
    type: viewDef.type,
    ...(viewDef.groupBy !== undefined ? { groupBy: viewDef.groupBy } : {}),
    ...(viewDef.filter !== undefined ? { filter: viewDef.filter } : {}),
    ...(viewDef.sort !== undefined ? { sort: viewDef.sort } : {}),
    ...(viewDef.group !== undefined ? { group: viewDef.group } : {}),
    ...(viewDef.hiddenFields !== undefined ? { hiddenFields: viewDef.hiddenFields } : {}),
    ...(viewDef.description !== undefined ? { description: viewDef.description } : {}),
    ...(viewDef.isLocked !== undefined ? { isLocked: viewDef.isLocked } : {}),
    ...(viewDef.share !== undefined ? { share: viewDef.share } : {}),
    ...(viewDef.gridOptions !== undefined ? { gridOptions: viewDef.gridOptions } : {}),
    ...(viewDef.kanbanOptions !== undefined ? { kanbanOptions: viewDef.kanbanOptions } : {}),
    ...(viewDef.calendarOptions !== undefined ? { calendarOptions: viewDef.calendarOptions } : {}),
    ...(viewDef.galleryOptions !== undefined ? { galleryOptions: viewDef.galleryOptions } : {}),
    ...(viewDef.formOptions !== undefined ? { formOptions: viewDef.formOptions } : {}),
  });
}

function hasViewFilterOrLayoutOverrides(v: TeableViewDef): boolean {
  return Boolean(
    v.filter ||
    v.sort ||
    v.group ||
    v.hiddenFields ||
    v.share ||
    v.gridOptions ||
    v.calendarOptions ||
    v.galleryOptions ||
    v.formOptions ||
    v.description !== undefined ||
    v.isLocked !== undefined
  );
}

function sameStringArray(
  a: ReadonlyArray<string> | undefined,
  b: ReadonlyArray<string> | undefined
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

function classifySelectChange(
  entity: CompiledEntityIR,
  desiredField: CompiledFieldIR,
  oldMeta: EntityBinding['fieldMeta'][string],
  liveField: LiveTableSnapshot['fields'][number] | undefined,
  items: PlannedChangeItem[]
): boolean {
  if (desiredField.type !== 'singleSelect' && desiredField.type !== 'multipleSelect') return false;
  const oldChoices = oldMeta.choices ?? [];
  const newChoices = desiredField.choices ?? [];
  if (liveField?.choices && !sameStringArray(liveField.choices, oldChoices)) {
    items.push({
      level: 'L3',
      action: 'conflict',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Three-way drift on select choices [${liveField.choices.join(', ')}]`,
    });
    return true;
  }
  const removed = oldChoices.filter((c) => !newChoices.includes(c));
  const added = newChoices.filter((c) => !oldChoices.includes(c));
  if (removed.length > 0) {
    items.push({
      level: 'L2',
      action: 'breaking',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Removing select options [${removed.join(', ')}] requires confirmation`,
      detail: { kind: 'removeSelectOptions', field: desiredField, removed },
    });
    return true;
  }
  if (added.length > 0) {
    items.push({
      level: 'L1',
      action: 'update',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Append select choices [${added.join(', ')}] on '${entity.name}.${desiredField.logicalName}'`,
      detail: desiredField,
    });
    return true;
  }
  return false;
}

function classifySameTypeFieldUpdates(params: {
  readonly entity: CompiledEntityIR;
  readonly desiredField: CompiledFieldIR;
  readonly oldMeta: EntityBinding['fieldMeta'][string];
  readonly liveField: LiveTableSnapshot['fields'][number] | undefined;
  readonly isRenamed: boolean;
  readonly items: PlannedChangeItem[];
}): void {
  const { entity, desiredField, oldMeta, liveField, isRenamed, items } = params;
  let mutated = classifySelectChange(entity, desiredField, oldMeta, liveField, items);

  if (
    desiredField.type === 'formula' &&
    desiredField.formula &&
    oldMeta.formulaExpression !== desiredField.formula.expression
  ) {
    items.push({
      level: 'L1',
      action: 'update',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Update formula on '${entity.name}.${desiredField.logicalName}'`,
      detail: desiredField,
    });
    mutated = true;
  }

  if (
    oldMeta.rollupExpression !== undefined &&
    desiredField.rollup &&
    (oldMeta.rollupExpression !== desiredField.rollup.expression ||
      oldMeta.rollupFilter !==
        (desiredField.rollup.filter ? JSON.stringify(desiredField.rollup.filter) : undefined))
  ) {
    items.push({
      level: 'L1',
      action: 'update',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Update rollup definition on '${entity.name}.${desiredField.logicalName}'`,
      detail: desiredField,
    });
    mutated = true;
  }

  if (
    !isRenamed &&
    !mutated &&
    oldMeta.displayName !== undefined &&
    oldMeta.displayName !== desiredField.displayName
  ) {
    items.push({
      level: 'L1',
      action: 'update',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Update displayName on '${entity.name}.${desiredField.logicalName}' -> '${desiredField.displayName}'`,
      detail: desiredField,
    });
  }
}

function classifyFieldChange(
  entity: CompiledEntityIR,
  desiredField: CompiledFieldIR,
  prevEntity: EntityBinding,
  liveFieldById: ReadonlyMap<string, LiveTableSnapshot['fields'][number]> | undefined,
  items: PlannedChangeItem[]
): void {
  const directKey = prevEntity.fields[desiredField.logicalName];
  const renameSource =
    desiredField.renamedFrom && prevEntity.fields[desiredField.renamedFrom]
      ? desiredField.renamedFrom
      : undefined;
  const boundKey = directKey ? desiredField.logicalName : renameSource;

  if (!boundKey) {
    items.push({
      level: 'L1',
      action: 'create',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Add ${desiredField.type} field '${desiredField.logicalName}' to '${entity.name}'`,
      detail: desiredField,
    });
    return;
  }

  const boundFieldId = prevEntity.fields[boundKey]!;
  if (liveFieldById !== undefined && !liveFieldById.has(boundFieldId)) {
    items.push({
      level: 'L1',
      action: 'create',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Recreate missing ${desiredField.type} field '${desiredField.logicalName}' on '${entity.name}'`,
      detail: desiredField,
    });
    return;
  }

  if (renameSource) {
    items.push({
      level: 'L2',
      action: 'rename',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      previousName: renameSource,
      summary: `Safe rename '${renameSource}' -> '${desiredField.logicalName}'`,
    });
  }

  const oldMeta = prevEntity.fieldMeta[boundKey];
  if (!oldMeta) return;

  if (oldMeta.type !== desiredField.type) {
    items.push({
      level: 'L2',
      action: 'breaking',
      target: `${entity.name}.${desiredField.logicalName}`,
      entityName: entity.name,
      fieldName: desiredField.logicalName,
      summary: `Breaking type change '${oldMeta.type}' -> '${desiredField.type}'`,
      detail: { kind: 'changeFieldType', field: desiredField, previousType: oldMeta.type },
    });
    return;
  }

  classifySameTypeFieldUpdates({
    entity,
    desiredField,
    oldMeta,
    liveField: liveFieldById?.get(boundFieldId),
    isRenamed: Boolean(renameSource),
    items,
  });
}

function collectRemovedFieldBreakingItems(
  entity: CompiledEntityIR,
  prevEntity: EntityBinding,
  claimedPrev: ReadonlySet<string>,
  liveFieldById: ReadonlyMap<string, LiveTableSnapshot['fields'][number]> | undefined,
  items: PlannedChangeItem[]
): void {
  for (const prevFieldName of Object.keys(prevEntity.fields)) {
    if (claimedPrev.has(prevFieldName)) continue;
    const prevFieldId = prevEntity.fields[prevFieldName]!;
    if (liveFieldById !== undefined && !liveFieldById.has(prevFieldId)) {
      items.push({
        level: 'L0',
        action: 'noop',
        target: `${entity.name}.${prevFieldName}`,
        entityName: entity.name,
        fieldName: prevFieldName,
        summary: `Prune deleted field '${prevFieldName}' from '${entity.name}' bindings`,
        detail: { kind: 'pruneField' },
      });
      continue;
    }
    items.push({
      level: 'L2',
      action: 'breaking',
      target: `${entity.name}.${prevFieldName}`,
      entityName: entity.name,
      fieldName: prevFieldName,
      summary: `Field '${prevFieldName}' removed from domain model (breaking check)`,
      detail: {
        kind: 'deleteField',
        fieldType: prevEntity.fieldMeta[prevFieldName]?.type,
      },
    });
  }
}

function collectRemovedEntityBreakingItems(
  prevEntities: Readonly<Record<string, EntityBinding>>,
  claimedPrevEntities: ReadonlySet<string>,
  liveSnapshots: Readonly<Record<string, LiveTableSnapshot>> | undefined,
  options: { readonly onDelete?: RemovalPolicy } | undefined,
  items: PlannedChangeItem[]
): void {
  for (const prevEntityName of Object.keys(prevEntities)) {
    if (claimedPrevEntities.has(prevEntityName)) continue;
    const prevEntity = prevEntities[prevEntityName]!;
    if (prevEntity.ownership === 'external') continue;
    if (liveSnapshots !== undefined && !liveSnapshots[prevEntity.tableId]) {
      items.push({
        level: 'L0',
        action: 'noop',
        target: prevEntityName,
        entityName: prevEntityName,
        summary: `Prune deleted entity '${prevEntityName}' from bindings`,
        detail: { kind: 'pruneEntity' },
      });
      continue;
    }
    const policy = options?.onDelete ?? prevEntity.removalPolicy ?? 'destroy';
    if (policy === 'retain') {
      items.push({
        level: 'L1',
        action: 'update',
        target: prevEntityName,
        entityName: prevEntityName,
        summary: `Detach retained entity '${prevEntityName}' from bindings (preserving live table)`,
        detail: { kind: 'retainEntity' },
      });
      continue;
    }
    items.push({
      level: 'L2',
      action: 'breaking',
      target: prevEntityName,
      entityName: prevEntityName,
      summary: `Entity '${prevEntityName}' removed from domain model (breaking check)`,
      detail: { kind: 'deleteEntity' },
    });
  }
}

function collectUnmanagedUiFields(
  entity: CompiledEntityIR,
  prevEntity: EntityBinding,
  live: LiveTableSnapshot | undefined,
  items: PlannedChangeItem[]
): void {
  const managedIds = new Set(Object.values(prevEntity.fields));
  const domainNames = new Set(entity.fields.flatMap((f) => [f.logicalName, f.displayName]));
  for (const liveField of live?.fields ?? []) {
    if (!managedIds.has(liveField.fieldId) && !domainNames.has(liveField.name)) {
      items.push({
        level: 'L3',
        action: 'preserve',
        target: `${entity.name}.${liveField.name}`,
        entityName: entity.name,
        fieldName: liveField.name,
        summary: `Preserve unmanaged UI column '${liveField.name}' (${liveField.fieldId})`,
      });
    }
  }
}

function collectViewChangeItems(
  entity: CompiledEntityIR,
  prevEntity: EntityBinding,
  items: PlannedChangeItem[]
): void {
  for (const viewDef of entity.views) {
    if (!prevEntity.views[viewDef.name]) {
      items.push({
        level: 'L1',
        action: 'create',
        target: `${entity.name}.views.${viewDef.name}`,
        entityName: entity.name,
        summary: `Add view '${viewDef.name}' (${viewDef.type})`,
        detail: viewDef,
      });
      continue;
    }
    const prevFp = prevEntity.viewMeta?.[viewDef.name];
    const nextFp = computeViewConfigFingerprint(viewDef);
    if (
      (prevFp !== undefined && prevFp !== nextFp) ||
      (prevFp === undefined && hasViewFilterOrLayoutOverrides(viewDef))
    ) {
      items.push({
        level: 'L1',
        action: 'update',
        target: `${entity.name}.views.${viewDef.name}`,
        entityName: entity.name,
        summary: `Update view '${viewDef.name}' (${viewDef.type}) config`,
        detail: viewDef,
      });
    }
  }
}

function reconcileExistingEntity(
  entity: CompiledEntityIR,
  prevEntity: EntityBinding,
  prevEntities: Readonly<Record<string, EntityBinding>>,
  live: LiveTableSnapshot | undefined,
  items: PlannedChangeItem[]
): void {
  if (entity.renamedFrom && prevEntities[entity.renamedFrom] && !prevEntities[entity.name]) {
    items.push({
      level: 'L2',
      action: 'rename',
      target: entity.name,
      entityName: entity.name,
      previousName: entity.renamedFrom,
      summary: `Safe rename table '${entity.renamedFrom}' -> '${entity.name}'`,
    });
  }

  const liveFieldById = live ? new Map(live.fields.map((f) => [f.fieldId, f])) : undefined;
  const claimedPrev = new Set<string>();
  for (const f of entity.fields) {
    if (prevEntity.fields[f.logicalName]) claimedPrev.add(f.logicalName);
    if (f.renamedFrom && prevEntity.fields[f.renamedFrom]) claimedPrev.add(f.renamedFrom);
    classifyFieldChange(entity, f, prevEntity, liveFieldById, items);
  }

  collectRemovedFieldBreakingItems(entity, prevEntity, claimedPrev, liveFieldById, items);
  collectUnmanagedUiFields(entity, prevEntity, live, items);
  collectViewChangeItems(entity, prevEntity, items);
}

function resolvePrevEntityKey(
  entity: CompiledEntityIR,
  prevEntities: Readonly<Record<string, EntityBinding>>
): string | undefined {
  if (prevEntities[entity.name]) return entity.name;
  if (entity.renamedFrom && prevEntities[entity.renamedFrom]) return entity.renamedFrom;
  return undefined;
}

function reconcileEntities(
  ir: CompiledDomainIR,
  prevEntities: Readonly<Record<string, EntityBinding>>,
  liveSnapshots: Readonly<Record<string, LiveTableSnapshot>> | undefined,
  options: { readonly onDelete?: RemovalPolicy } | undefined,
  items: PlannedChangeItem[]
): void {
  const claimedPrevEntities = new Set<string>();
  for (const entityName of ir.creationOrder) {
    const entity = ir.entities.find((e) => e.name === entityName)!;
    const prevEntityKey = resolvePrevEntityKey(entity, prevEntities);
    const prevEntity = prevEntityKey ? prevEntities[prevEntityKey] : undefined;
    if (prevEntityKey) claimedPrevEntities.add(prevEntityKey);
    if (entity.ownership === 'external' || prevEntity?.ownership === 'external') {
      continue;
    }
    if (!prevEntity) {
      items.push({
        level: 'L1',
        action: 'create',
        target: entity.name,
        entityName: entity.name,
        summary: `Create table '${entity.name}'`,
        detail: entity,
      });
      continue;
    }
    const live = liveSnapshots?.[prevEntity.tableId];
    if (liveSnapshots !== undefined && !live) {
      items.push({
        level: 'L1',
        action: 'create',
        target: entity.name,
        entityName: entity.name,
        summary: `Recreate missing table '${entity.name}'`,
        detail: entity,
      });
      continue;
    }
    reconcileExistingEntity(entity, prevEntity, prevEntities, live, items);
  }
  collectRemovedEntityBreakingItems(
    prevEntities,
    claimedPrevEntities,
    liveSnapshots,
    options,
    items
  );
}

function appendL0ReconcileItems(
  ir: CompiledDomainIR,
  prevBindings: DomainBindings | undefined,
  items: PlannedChangeItem[]
): void {
  for (const q of ir.queries) {
    items.push({
      level: 'L0',
      action: prevBindings?.queries[q.name] ? 'update' : 'create',
      target: `Query.${q.name}`,
      summary: `Reconcile query '${q.name}'`,
    });
  }
  for (const wf of ir.workflows) {
    items.push({
      level: 'L0',
      action: prevBindings?.workflows[wf.name] ? 'update' : 'create',
      target: `Workflow.${wf.name}`,
      summary: `Reconcile workflow '${wf.name}'`,
    });
  }
  for (const r of ir.routines) {
    items.push({
      level: 'L0',
      action: prevBindings?.routines[r.name] ? 'update' : 'create',
      target: `Routine.${r.name}`,
      summary: `Reconcile routine '${r.name}'`,
    });
  }
}

export function planDomainChanges(
  ir: CompiledDomainIR,
  prevBindings?: DomainBindings,
  liveSnapshots?: Readonly<Record<string, LiveTableSnapshot>>,
  options?: { readonly onDelete?: RemovalPolicy }
): DomainReconcilePlan {
  const items: PlannedChangeItem[] = [];
  const prevEntities = prevBindings?.entities ?? {};
  reconcileEntities(ir, prevEntities, liveSnapshots, options, items);
  appendL0ReconcileItems(ir, prevBindings, items);

  return {
    items,
    hasBreaking: items.some((i) => i.action === 'breaking'),
    hasConflicts: items.some((i) => i.action === 'conflict'),
  };
}
