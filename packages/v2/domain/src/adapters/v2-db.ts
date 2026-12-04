import {
  tableFieldInputSchema,
  type LinkField,
  CreateFieldCommand,
  CreateTableCommand,
  CreateTablesCommand,
  CreateViewCommand,
  DeleteFieldCommand,
  DeleteTableCommand,
  FieldId,
  RenameTableCommand,
  TableByIdSpec,
  TableId,
  UpdateFieldCommand,
  isNotFoundError,
  type ICommandBus,
  type IExecutionContext,
  type ITableFieldInput,
  type ITableRepository,
  type Table,
} from '@teable/v2-core';
import { resolveInverseRelationMatch } from '../core/compiler';
import { planDomainChanges } from '../core/reconcile';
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
import { resolveRollupFilter, type PhysicalFilterSet } from './extended-fields-http';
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
  collectUninlinedComputedNames,
  collectDeferredFormulaNames,
  collectEntityMeta,
  isComputedKind,
  orderEvolvePlanItems,
  orderPhaseBComputedFields,
  partitionEvolvePlanPhases,
  preAllocateDomainIds,
  preAllocToEntityBindings,
  pruneDeletedFieldFromBindings,
  shouldIncludeFieldOptionsOnUpdate,
  shouldOmitPhysicalNotNull,
  toBaseFieldInput,
  toConvertFieldPayload,
  type Phase3UpdateTask,
  type PreAllocEntry,
} from './v2-shared';

export type ProvisionV2Result = {
  readonly bindings: DomainBindings;
  readonly tables: ReadonlyArray<Table>;
};

function unwrapCommand<T>(
  res: {
    isErr(): boolean;
    _unsafeUnwrap(): T;
    readonly error?: { readonly message?: string };
  },
  label: string
): T {
  if (res.isErr()) {
    throw new Error(`${label} failed: ${res.error?.message ?? 'Unknown validation error'}`);
  }
  return res._unsafeUnwrap();
}

function findDirectLinkFieldOnTable(
  hostTable: Table,
  foreignTableId: string,
  preferredFieldId?: string,
  preferredName?: string
): LinkField | undefined {
  const links = hostTable.getFields().filter((f): f is LinkField => f.type().toString() === 'link');
  const byId = preferredFieldId
    ? links.find((f) => f.id().toString() === preferredFieldId)
    : undefined;
  if (byId) return byId;
  const byName = preferredName
    ? links.find(
        (f) =>
          f.name().toString() === preferredName &&
          f.config().foreignTableId().toString() === foreignTableId
      )
    : undefined;
  return byName ?? links.find((f) => f.config().foreignTableId().toString() === foreignTableId);
}

function findSymmetricLinkFieldOnTable(
  hostTable: Table,
  foreignTableId: string,
  forwardFieldId: string
): LinkField | undefined {
  const links = hostTable.getFields().filter((f): f is LinkField => f.type().toString() === 'link');
  const bySymmetricId = links.find((f) => f.symmetricFieldId()?.toString() === forwardFieldId);
  return (
    bySymmetricId ?? links.find((f) => f.config().foreignTableId().toString() === foreignTableId)
  );
}

function resolveRelationLinkTarget(
  entity: CompiledEntityIR,
  hostTable: Table,
  relSpec: {
    readonly relationField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  },
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): {
  readonly linkFieldId: string;
  readonly foreignTableId: string;
  readonly foreignEntityName: string;
} {
  if (relSpec.inverseSourceEntity && relSpec.inverseLinkField) {
    const foreignTableId = preAlloc.get(relSpec.inverseSourceEntity)!.tableId;
    const forwardFieldId = preAlloc.get(relSpec.inverseSourceEntity)!.fieldIds[
      relSpec.inverseLinkField
    ]!;
    const linkField = findSymmetricLinkFieldOnTable(hostTable, foreignTableId, forwardFieldId);
    if (!linkField) {
      throw new Error(
        `Missing symmetric link on '${entity.name}' from '${relSpec.inverseSourceEntity}.${relSpec.inverseLinkField}'`
      );
    }
    return {
      linkFieldId: linkField.id().toString(),
      foreignTableId,
      foreignEntityName: relSpec.inverseSourceEntity,
    };
  }

  const direct = entity.fields.find((cand) => cand.logicalName === relSpec.relationField);
  if (direct?.link) {
    const foreignEntityName = direct.link.targetEntity;
    const foreignTableId = preAlloc.get(foreignEntityName)!.tableId;
    const directFieldId = preAlloc.get(entity.name)!.fieldIds[direct.logicalName];
    const linkField = findDirectLinkFieldOnTable(
      hostTable,
      foreignTableId,
      directFieldId,
      direct.displayName
    );
    if (!linkField) {
      throw new Error(`Missing direct link '${relSpec.relationField}' on '${entity.name}'`);
    }
    return { linkFieldId: linkField.id().toString(), foreignTableId, foreignEntityName };
  }

  const resolved = resolveInverseRelationMatch(entity.name, relSpec.relationField, ir.entities);
  if (resolved.kind !== 'found') {
    throw new Error(`Could not resolve relation '${relSpec.relationField}' on '${entity.name}'`);
  }
  const foreignTableId = preAlloc.get(resolved.entity.name)!.tableId;
  const forwardFieldId = preAlloc.get(resolved.entity.name)!.fieldIds[resolved.field.logicalName]!;
  const linkField = findSymmetricLinkFieldOnTable(hostTable, foreignTableId, forwardFieldId);
  if (!linkField) {
    throw new Error(`Missing symmetric link on '${entity.name}' from '${resolved.entity.name}'`);
  }
  return {
    linkFieldId: linkField.id().toString(),
    foreignTableId,
    foreignEntityName: resolved.entity.name,
  };
}

function buildRelationFieldPayload(
  field: CompiledFieldIR,
  fieldId: string,
  resolved: { readonly linkFieldId: string; readonly foreignTableId: string },
  lookupFieldId: string,
  filter?: PhysicalFilterSet
): ITableFieldInput {
  if (field.rollup) {
    return {
      id: fieldId,
      name: field.displayName,
      type: 'rollup',
      options: { expression: field.rollup.expression },
      config: {
        linkFieldId: resolved.linkFieldId,
        foreignTableId: resolved.foreignTableId,
        lookupFieldId,
        ...(filter ? { filter } : {}),
      },
    };
  }
  return {
    id: fieldId,
    name: field.displayName,
    type: 'lookup',
    options: {
      linkFieldId: resolved.linkFieldId,
      foreignTableId: resolved.foreignTableId,
      lookupFieldId,
    },
  };
}

async function executeCreateField(params: {
  readonly baseId: string;
  readonly tableId: string;
  readonly field: ITableFieldInput;
  readonly label: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
}): Promise<Table> {
  const cmd = unwrapCommand(
    CreateFieldCommand.create({
      baseId: params.baseId,
      tableId: params.tableId,
      field: params.field,
    }),
    params.label
  );
  const res = await params.commandBus.execute<CreateFieldCommand, { table: Table }>(
    params.context,
    cmd
  );
  if (res.isErr()) throw new Error(`${params.label} failed: ${res.error.message}`);
  return res.value.table;
}

async function createPhaseBFields(params: {
  readonly ir: CompiledDomainIR;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly deferredByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly preAlloc: ReadonlyMap<string, PreAllocEntry>;
  readonly tableById: Map<string, Table>;
}): Promise<void> {
  const {
    ir,
    orderedEntities,
    deferredByEntity,
    baseId,
    commandBus,
    context,
    preAlloc,
    tableById,
  } = params;

  const existingFieldsByEntity = new Map<string, Set<string>>();
  for (const entity of orderedEntities) {
    const alloc = preAlloc.get(entity.name)!;
    const tbl = tableById.get(alloc.tableId);
    const liveIds = new Set(tbl ? tbl.getFields().map((f) => f.id().toString()) : []);
    const present = new Set<string>();
    for (const f of entity.fields) {
      const fid = alloc.fieldIds[f.logicalName];
      if (fid && liveIds.has(fid)) present.add(f.logicalName);
    }
    existingFieldsByEntity.set(entity.name, present);
  }

  const orderedComputed = orderPhaseBComputedFields({
    ir,
    orderedEntities,
    deferredByEntity,
    existingFieldsByEntity,
  });

  for (const { entity, field } of orderedComputed) {
    const alloc = preAlloc.get(entity.name)!;
    if (field.type === 'formula') {
      const updated = await executeCreateField({
        baseId,
        tableId: alloc.tableId,
        field: buildFormulaFieldInput(field, alloc.fieldIds[field.logicalName]!, alloc.fieldIds),
        label: `CreateField(${entity.name}.${field.logicalName})`,
        commandBus,
        context,
      });
      tableById.set(alloc.tableId, updated);
      continue;
    }
    const relSpec = (field.rollup ?? field.lookup)!;
    const hostTable = tableById.get(alloc.tableId)!;
    const resolved = resolveRelationLinkTarget(entity, hostTable, relSpec, ir, preAlloc);
    const lookupFieldId = preAlloc.get(resolved.foreignEntityName)!.fieldIds[relSpec.targetField]!;
    const filter = resolveRollupFilter({
      filter: field.rollup?.filter,
      foreignEntityName: resolved.foreignEntityName,
      hostEntityName: entity.name,
      bindings: preAllocToEntityBindings(preAlloc),
    });
    const updated = await executeCreateField({
      baseId,
      tableId: alloc.tableId,
      field: buildRelationFieldPayload(
        field,
        alloc.fieldIds[field.logicalName]!,
        resolved,
        lookupFieldId,
        filter
      ),
      label: `CreateField(${entity.name}.${field.logicalName})`,
      commandBus,
      context,
    });
    tableById.set(alloc.tableId, updated);
  }
}

export async function provisionDomainToV2(params: {
  readonly ir: CompiledDomainIR;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
}): Promise<ProvisionV2Result> {
  const { ir, baseId, commandBus, context } = params;
  const preAlloc = preAllocateDomainIds(ir);

  const orderedEntities = ir.creationOrder.map((name) => ir.entities.find((e) => e.name === name)!);
  const deferredByEntity = collectUninlinedComputedNames(ir, preAlloc);
  const tablesInput = buildPhaseACreateTablesInput(ir, preAlloc, deferredByEntity, {
    inlineComputed: true,
  });

  const createTablesCmd = unwrapCommand(
    CreateTablesCommand.create({
      baseId,
      tables: tablesInput,
    }),
    'CreateTablesCommand'
  );
  const createResult = await commandBus.execute<
    CreateTablesCommand,
    { tables: ReadonlyArray<Table> }
  >(context, createTablesCmd);
  if (createResult.isErr()) {
    throw new Error(`CreateTablesCommand failed: ${createResult.error.message}`);
  }

  const tableById = new Map<string, Table>(
    createResult.value.tables.map((t) => [t.id().toString(), t])
  );
  if ([...deferredByEntity.values()].some((set) => set.size > 0)) {
    await createPhaseBFields({
      ir,
      orderedEntities,
      deferredByEntity,
      baseId,
      commandBus,
      context,
      preAlloc,
      tableById,
    });
  }

  const entitiesBindings: Record<string, EntityBinding> = {};
  for (const entity of orderedEntities) {
    const alloc = preAlloc.get(entity.name)!;
    const finalTable = tableById.get(alloc.tableId)!;
    entitiesBindings[entity.name] = {
      tableId: alloc.tableId,
      ...(entity.displayName ? { displayName: entity.displayName } : {}),
      primaryFieldId: alloc.primaryFieldId,
      writeMode: entity.writeMode,
      ...(entity.removalPolicy ? { removalPolicy: entity.removalPolicy } : {}),
      fields: { ...alloc.fieldIds },
      fieldMeta: collectEntityMeta(entity),
      views: Object.fromEntries(
        finalTable.views().map((v) => [v.name().toString(), v.id().toString()])
      ),
    };
  }

  return {
    bindings: {
      modelName: ir.modelName,
      entities: entitiesBindings,
      queries: Object.fromEntries(ir.queries.map((q) => [q.name, q.name])),
      workflows: Object.fromEntries(ir.workflows.map((w) => [w.name, w.name])),
      routines: Object.fromEntries(ir.routines.map((r) => [r.name, r.name])),
    },
    tables: orderedEntities.map((e) => tableById.get(preAlloc.get(e.name)!.tableId)!),
  };
}

async function createNewV2EntityPhaseBFields(params: {
  readonly entity: CompiledEntityIR;
  readonly tableId: string;
  readonly initialTable: Table;
  readonly fieldIds: Readonly<Record<string, string>>;
  readonly deferred: ReadonlySet<string>;
  readonly ir: CompiledDomainIR;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Readonly<Record<string, EntityBinding>>;
}): Promise<void> {
  const {
    entity,
    tableId,
    initialTable,
    fieldIds,
    deferred,
    ir,
    baseId,
    commandBus,
    context,
    nextEntities,
  } = params;
  const preAlloc = buildPreAllocFromBindings(ir, nextEntities);
  let latestTable = initialTable;
  const existingFieldsByEntity = new Map<string, Set<string>>(
    Object.entries(nextEntities)
      .filter(([name]) => name !== entity.name)
      .map(([name, binding]) => [name, new Set(Object.keys(binding.fields))])
  );
  const presentSelf = new Set(
    entity.fields
      .filter(
        (f) => !f.rollup && !f.lookup && !(f.type === 'formula' && deferred.has(f.logicalName))
      )
      .map((f) => f.logicalName)
  );
  existingFieldsByEntity.set(entity.name, presentSelf);

  const orderedComputed = orderPhaseBComputedFields({
    ir,
    orderedEntities: [entity],
    deferredByEntity: new Map([[entity.name, deferred]]),
    existingFieldsByEntity,
  });

  for (const { field } of orderedComputed) {
    if (field.type === 'formula') {
      latestTable = await executeCreateField({
        baseId,
        tableId,
        field: buildFormulaFieldInput(field, fieldIds[field.logicalName]!, fieldIds),
        label: `CreateField(${entity.name}.${field.logicalName})`,
        commandBus,
        context,
      });
      continue;
    }
    const relSpec = (field.rollup ?? field.lookup)!;
    const resolved = resolveRelationLinkTarget(entity, latestTable, relSpec, ir, preAlloc);
    const lookupFieldId = preAlloc.get(resolved.foreignEntityName)!.fieldIds[relSpec.targetField]!;
    const filter = resolveRollupFilter({
      filter: field.rollup?.filter,
      foreignEntityName: resolved.foreignEntityName,
      hostEntityName: entity.name,
      bindings: preAllocToEntityBindings(preAlloc),
    });
    latestTable = await executeCreateField({
      baseId,
      tableId,
      field: buildRelationFieldPayload(
        field,
        fieldIds[field.logicalName]!,
        resolved,
        lookupFieldId,
        filter
      ),
      label: `CreateField(${entity.name}.${field.logicalName})`,
      commandBus,
      context,
    });
  }
}

async function applyCreateEntityItem(
  entity: CompiledEntityIR,
  ir: CompiledDomainIR,
  baseId: string,
  commandBus: ICommandBus,
  context: IExecutionContext,
  nextEntities: Record<string, EntityBinding>
): Promise<void> {
  const tableId = TableId.generate()._unsafeUnwrap().toString();
  const fieldIds: Record<string, string> = Object.fromEntries(
    entity.fields.map((f) => [f.logicalName, FieldId.generate()._unsafeUnwrap().toString()])
  );
  const primaryFieldId = fieldIds[entity.primaryFieldName]!;
  const metaMap = new Map(buildAllMetaMap(nextEntities));
  metaMap.set(entity.name, { tableId, primaryFieldId });
  const deferred = collectDeferredFormulaNames(entity);

  const fieldsInput = entity.fields
    .map((f) =>
      toBaseFieldInput(f, fieldIds[f.logicalName]!, fieldIds, metaMap, deferred, undefined, {
        omitNotNull: shouldOmitPhysicalNotNull(f, entity.name, ir.auth),
      })
    )
    .filter((x): x is ITableFieldInput => x !== undefined);

  const cmd = unwrapCommand(
    CreateTableCommand.create({
      baseId,
      tableId,
      name: entity.displayName ?? entity.name,
      fields: fieldsInput,
      views: entity.views.map((v) => ({ name: v.name, type: v.type })),
    }),
    `CreateTable(${entity.name})`
  );
  const res = await commandBus.execute<CreateTableCommand, { table: Table }>(context, cmd);
  if (res.isErr()) throw new Error(res.error.message);

  nextEntities[entity.name] = {
    tableId,
    ...(entity.displayName ? { displayName: entity.displayName } : {}),
    primaryFieldId,
    writeMode: entity.writeMode,
    ...(entity.removalPolicy ? { removalPolicy: entity.removalPolicy } : {}),
    fields: fieldIds,
    fieldMeta: collectEntityMeta(entity),
    views: Object.fromEntries(
      res.value.table.views().map((v) => [v.name().toString(), v.id().toString()])
    ),
  };

  await createNewV2EntityPhaseBFields({
    entity,
    tableId,
    initialTable: res.value.table,
    fieldIds,
    deferred,
    ir,
    baseId,
    commandBus,
    context,
    nextEntities,
  });
}

async function resolveDay2RelationFieldInput(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly newFieldId: string;
  readonly ir: CompiledDomainIR;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly context: IExecutionContext;
  readonly tableRepository?: ITableRepository;
}): Promise<ITableFieldInput | undefined> {
  const { entity, field, newFieldId, ir, nextEntities, context, tableRepository } = params;
  const relSpec = field.rollup ?? field.lookup;
  if (!relSpec) return undefined;
  const preAlloc = buildPreAllocFromBindings(ir, nextEntities);
  const direct = entity.fields.find((cand) => cand.logicalName === relSpec.relationField);
  if (direct?.link) {
    const linkFieldId = nextEntities[entity.name]?.fields[direct.logicalName];
    const foreignEntityName = direct.link.targetEntity;
    const foreignTableId = nextEntities[foreignEntityName]?.tableId;
    const lookupFieldId = nextEntities[foreignEntityName]?.fields[relSpec.targetField];
    if (!linkFieldId || !foreignTableId || !lookupFieldId) return undefined;
    const filter = resolveRollupFilter({
      filter: field.rollup?.filter,
      foreignEntityName,
      hostEntityName: entity.name,
      bindings: nextEntities,
    });
    return buildRelationFieldPayload(
      field,
      newFieldId,
      { linkFieldId, foreignTableId },
      lookupFieldId,
      filter
    );
  }
  if (!tableRepository) return undefined;
  const tableId = TableId.create(nextEntities[entity.name]!.tableId)._unsafeUnwrap();
  const tableRes = await tableRepository.findOne(context, TableByIdSpec.create(tableId));
  if (tableRes.isErr()) return undefined;
  const resolved = resolveRelationLinkTarget(entity, tableRes.value, relSpec, ir, preAlloc);
  const lookupFieldId = preAlloc.get(resolved.foreignEntityName)!.fieldIds[relSpec.targetField]!;
  const filter = resolveRollupFilter({
    filter: field.rollup?.filter,
    foreignEntityName: resolved.foreignEntityName,
    hostEntityName: entity.name,
    bindings: nextEntities,
  });
  return buildRelationFieldPayload(field, newFieldId, resolved, lookupFieldId, filter);
}

async function executeDay2CreateField(params: {
  readonly baseId: string;
  readonly tableId: string;
  readonly fieldInput: ITableFieldInput;
  readonly label: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
}): Promise<void> {
  const { baseId, tableId, fieldInput, label, commandBus, context } = params;
  const cmd = unwrapCommand(
    CreateFieldCommand.create({ baseId, tableId, field: fieldInput }),
    label
  );
  let res = await commandBus.execute<CreateFieldCommand, { table: Table }>(context, cmd);
  if (
    res.isErr() &&
    res.error.code === 'validation.field.required_existing_values' &&
    'notNull' in fieldInput &&
    fieldInput.notNull === true
  ) {
    const relaxedEntries = Object.entries(fieldInput).filter(([k]) => k !== 'notNull');
    const relaxedParsed = tableFieldInputSchema.safeParse(Object.fromEntries(relaxedEntries));
    if (relaxedParsed.success) {
      const retryCmd = unwrapCommand(
        CreateFieldCommand.create({ baseId, tableId, field: relaxedParsed.data }),
        label
      );
      res = await commandBus.execute<CreateFieldCommand, { table: Table }>(context, retryCmd);
    }
  }
  if (res.isErr()) throw new Error(`${label} failed: ${res.error.message}`);
}

async function applyCreateFieldItem(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly ir: CompiledDomainIR;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly tableRepository?: ITableRepository;
}): Promise<void> {
  const { entity, field, ir, baseId, commandBus, context, nextEntities, tableRepository } = params;
  const binding = nextEntities[entity.name]!;
  const newFieldId = FieldId.generate()._unsafeUnwrap().toString();
  const updatedFields = { ...binding.fields, [field.logicalName]: newFieldId };
  let fieldInput = toBaseFieldInput(
    field,
    newFieldId,
    updatedFields,
    buildAllMetaMap(nextEntities),
    undefined,
    undefined,
    { omitNotNull: shouldOmitPhysicalNotNull(field, entity.name, ir.auth) }
  );
  if (!fieldInput && (field.type === 'rollup' || field.type === 'lookup')) {
    fieldInput = await resolveDay2RelationFieldInput({
      entity,
      field,
      newFieldId,
      ir,
      nextEntities,
      context,
      tableRepository,
    });
  }
  if (fieldInput) {
    await executeDay2CreateField({
      baseId,
      tableId: binding.tableId,
      fieldInput,
      label: `CreateField(${entity.name}.${field.logicalName})`,
      commandBus,
      context,
    });
  }
  nextEntities[entity.name] = {
    ...binding,
    fields: updatedFields,
    fieldMeta: {
      ...binding.fieldMeta,
      [field.logicalName]: buildFieldMetaEntry(field),
    },
  };
}

function hasSelectOptions(field: object): field is {
  readonly selectOptions: () => ReadonlyArray<{ name(): { toString(): string } }>;
} {
  return 'selectOptions' in field && typeof field.selectOptions === 'function';
}

async function fetchV2LiveSnapshots(
  prevBindings: DomainBindings,
  context: IExecutionContext,
  tableRepository: ITableRepository
): Promise<Record<string, LiveTableSnapshot>> {
  const snapshots: Record<string, LiveTableSnapshot> = {};
  const seen = new Set<string>();
  for (const binding of Object.values(prevBindings.entities)) {
    if (seen.has(binding.tableId)) continue;
    seen.add(binding.tableId);
    const tid = TableId.create(binding.tableId);
    if (tid.isErr()) continue;
    const res = await tableRepository.findOne(context, TableByIdSpec.create(tid.value));
    if (res.isErr()) {
      if (isNotFoundError(res.error)) continue;
      throw new Error(`Failed reading live table '${binding.tableId}': ${res.error.message}`);
    }
    const table = res.value;
    snapshots[binding.tableId] = {
      tableId: binding.tableId,
      name: table.name().toString(),
      fields: table.getFields().map((f) => {
        const fieldType = f.type().toString();
        const choices =
          (fieldType === 'singleSelect' || fieldType === 'multipleSelect') && hasSelectOptions(f)
            ? f.selectOptions().map((o) => o.name().toString())
            : undefined;
        return {
          fieldId: f.id().toString(),
          name: f.name().toString(),
          type: fieldType,
          ...(choices ? { choices } : {}),
        };
      }),
    };
  }
  return snapshots;
}

async function applyCreateViewItem(
  entity: CompiledEntityIR,
  viewName: string,
  commandBus: ICommandBus,
  context: IExecutionContext,
  nextEntities: Record<string, EntityBinding>
): Promise<void> {
  const viewDef = entity.views.find((v) => v.name === viewName)!;
  const binding = nextEntities[entity.name]!;
  const cmd = unwrapCommand(
    CreateViewCommand.create({
      tableId: binding.tableId,
      view: { name: viewDef.name, type: viewDef.type },
    }),
    `CreateView(${entity.name}.${viewDef.name})`
  );
  const res = await commandBus.execute<CreateViewCommand, { table?: Table }>(context, cmd);
  if (res.isErr()) throw new Error(res.error.message);
  const createdViewId =
    res.value?.table
      ?.views()
      .find((v) => v.name().toString() === viewDef.name)
      ?.id()
      .toString() ?? viewDef.name;
  nextEntities[entity.name] = {
    ...binding,
    views: { ...binding.views, [viewDef.name]: createdViewId },
  };
}

function getPlanItemPhaseRank(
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
    if (field && isComputedKind(field.type)) return 3;
    return 2;
  }
  if (item.target.includes('.views.')) return 4;
  return 5;
}

async function executeV2DeleteField(params: {
  readonly baseId: string;
  readonly tableId: string;
  readonly fieldId: string;
  readonly label: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
}): Promise<void> {
  const cmd = unwrapCommand(
    DeleteFieldCommand.create({
      baseId: params.baseId,
      tableId: params.tableId,
      fieldId: params.fieldId,
    }),
    params.label
  );
  const res = await params.commandBus.execute<DeleteFieldCommand, unknown>(params.context, cmd);
  if (res.isErr() && !isNotFoundError(res.error)) {
    throw new Error(`${params.label} failed: ${res.error.message}`);
  }
}

async function runV2Phase1Renames(params: {
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly entityRenames: ReadonlyArray<PlannedChangeItem>;
  readonly fieldRenames: ReadonlyArray<PlannedChangeItem>;
}): Promise<void> {
  const {
    baseId,
    commandBus,
    context,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    entityRenames,
    fieldRenames,
  } = params;
  for (const item of entityRenames) {
    const oldName = item.previousName!;
    const entity = entityMap.get(item.entityName!)!;
    const binding = nextEntities[oldName] ?? nextEntities[entity.name];
    if (!binding) continue;
    const cmd = unwrapCommand(
      RenameTableCommand.create({
        baseId,
        tableId: binding.tableId,
        name: entity.displayName ?? entity.name,
      }),
      `RenameTable(${oldName}->${entity.name})`
    );
    const res = await commandBus.execute<RenameTableCommand, unknown>(context, cmd);
    if (res.isErr()) {
      throw new Error(`RenameTable(${oldName}->${entity.name}) failed: ${res.error.message}`);
    }
    applyEntityRenameToState({ nextEntities, existingFieldsByEntity, oldName, entity });
  }
  for (const item of fieldRenames) {
    const entityName = item.entityName!;
    const oldFieldName = item.previousName!;
    const entity = entityMap.get(entityName)!;
    const field = entity.fields.find((f) => f.logicalName === item.fieldName)!;
    const binding = nextEntities[entityName];
    const fieldId = binding?.fields[oldFieldName];
    if (!binding || !fieldId) continue;
    const cmd = unwrapCommand(
      UpdateFieldCommand.create(
        { tableId: binding.tableId, fieldId, field: { name: field.displayName } },
        { allowNoop: true }
      ),
      `RenameField(${entityName}.${oldFieldName}->${field.logicalName})`
    );
    const res = await commandBus.execute(context, cmd);
    if (res.isErr()) throw new Error(res.error.message);
    applyFieldRenameToState({
      nextEntities,
      existingFieldsByEntity,
      entityName,
      oldFieldName,
      field,
    });
  }
}

async function replaceV2FieldOnTypeChange(params: {
  readonly baseId: string;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldId: string;
  readonly ir: CompiledDomainIR;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly createComputedAndViews: PlannedChangeItem[];
  readonly tableRepository?: ITableRepository;
}): Promise<void> {
  const {
    baseId,
    entity,
    field,
    fieldId,
    ir,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    createComputedAndViews,
    tableRepository,
  } = params;
  const binding = nextEntities[entity.name]!;
  await executeV2DeleteField({
    baseId,
    tableId: binding.tableId,
    fieldId,
    label: `ReplaceDeleteField(${entity.name}.${field.logicalName})`,
    commandBus,
    context,
  });
  pruneDeletedFieldFromBindings(
    nextEntities,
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
  await applyCreateFieldItem({
    entity,
    field,
    ir,
    baseId,
    commandBus,
    context,
    nextEntities,
    tableRepository,
  });
  existingFieldsByEntity.get(entity.name)?.add(field.logicalName);
}

async function applyV2FieldTypeChange(params: {
  readonly baseId: string;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly previousType: string | undefined;
  readonly ir: CompiledDomainIR;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly createComputedAndViews: PlannedChangeItem[];
  readonly tableRepository?: ITableRepository;
}): Promise<void> {
  const {
    baseId,
    entity,
    field,
    previousType,
    ir,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    createComputedAndViews,
    tableRepository,
  } = params;
  const binding = nextEntities[entity.name]!;
  const fieldId = binding.fields[field.logicalName]!;
  const canTryInPlaceConvert =
    !isComputedKind(previousType) &&
    !isComputedKind(field.type) &&
    previousType !== 'link' &&
    field.type !== 'link';

  if (canTryInPlaceConvert) {
    const convertPayload = {
      ...toConvertFieldPayload(field, binding, buildAllMetaMap(nextEntities), {
        omitNotNull: shouldOmitPhysicalNotNull(field, entity.name, ir.auth),
      }),
      updateMode: 'full',
    };
    const cmd = unwrapCommand(
      UpdateFieldCommand.create(
        { tableId: binding.tableId, fieldId, field: convertPayload },
        { allowNoop: true }
      ),
      `ConvertField(${entity.name}.${field.logicalName})`
    );
    const res = await commandBus.execute(context, cmd);
    if (res.isOk()) {
      nextEntities[entity.name] = {
        ...binding,
        fieldMeta: { ...binding.fieldMeta, [field.logicalName]: buildFieldMetaEntry(field) },
      };
      return;
    }
    if (field.isPrimary) throw new Error(res.error.message);
  }

  await replaceV2FieldOnTypeChange({
    baseId,
    entity,
    field,
    fieldId,
    ir,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    createComputedAndViews,
    tableRepository,
  });
}

async function executeDay2UpdateField(params: {
  readonly tableId: string;
  readonly fieldId: string;
  readonly body: Record<string, unknown>;
  readonly label: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
}): Promise<void> {
  const { tableId, fieldId, body, label, commandBus, context } = params;
  const cmd = unwrapCommand(
    UpdateFieldCommand.create({ tableId, fieldId, field: body }, { allowNoop: true }),
    label
  );
  let res = await commandBus.execute(context, cmd);
  if (res.isErr() && res.error.code === 'validation.field.required_existing_values') {
    const relaxCmd = unwrapCommand(
      UpdateFieldCommand.create(
        { tableId, fieldId, field: { notNull: false } },
        { allowNoop: true }
      ),
      label
    );
    const relaxRes = await commandBus.execute(context, relaxCmd);
    if (relaxRes.isErr()) throw new Error(relaxRes.error.message);
    const retryCmd = unwrapCommand(
      UpdateFieldCommand.create({ tableId, fieldId, field: body }, { allowNoop: true }),
      label
    );
    res = await commandBus.execute(context, retryCmd);
  }
  if (res.isErr()) throw new Error(res.error.message);
}

async function resolveV2SameTypeUpdateBody(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldId: string;
  readonly binding: EntityBinding;
  readonly taskKind: Phase3UpdateTask['kind'];
  readonly ir: CompiledDomainIR;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly tableRepository?: ITableRepository;
}): Promise<Record<string, unknown>> {
  const { entity, field, fieldId, binding, taskKind, ir, context, nextEntities, tableRepository } =
    params;
  if (field.type === 'rollup' && field.rollup) {
    const relInput = await resolveDay2RelationFieldInput({
      entity,
      field,
      newFieldId: fieldId,
      ir,
      nextEntities,
      context,
      tableRepository,
    });
    if (relInput) {
      const rest = Object.fromEntries(Object.entries(relInput).filter(([k]) => k !== 'id'));
      return { ...rest, name: field.displayName };
    }
    return { name: field.displayName };
  }
  const patchPayload = buildUpdateFieldPayload(field, binding);
  const oldMeta = binding.fieldMeta[field.logicalName];
  if (patchPayload && shouldIncludeFieldOptionsOnUpdate(field, taskKind, oldMeta)) {
    return { name: field.displayName, ...patchPayload };
  }
  return { name: field.displayName };
}

async function applyV2SameTypeUpdate(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly taskKind: Phase3UpdateTask['kind'];
  readonly ir: CompiledDomainIR;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly tableRepository?: ITableRepository;
}): Promise<void> {
  const { entity, field, taskKind, ir, commandBus, context, nextEntities, tableRepository } =
    params;
  const binding = nextEntities[entity.name]!;
  const fieldId = binding.fields[field.logicalName]!;
  const body = await resolveV2SameTypeUpdateBody({
    entity,
    field,
    fieldId,
    binding,
    taskKind,
    ir,
    context,
    nextEntities,
    tableRepository,
  });
  await executeDay2UpdateField({
    tableId: binding.tableId,
    fieldId,
    body,
    label: `UpdateField(${entity.name}.${field.logicalName})`,
    commandBus,
    context,
  });
  nextEntities[entity.name] = {
    ...binding,
    fieldMeta: { ...binding.fieldMeta, [field.logicalName]: buildFieldMetaEntry(field) },
  };
}

async function applyV2DeleteFields(params: {
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly deleteFieldItems: ReadonlyArray<PlannedChangeItem>;
}): Promise<number> {
  const { baseId, commandBus, context, nextEntities, existingFieldsByEntity, deleteFieldItems } =
    params;
  let deletedFields = 0;
  for (const item of deleteFieldItems) {
    const entityName = item.entityName;
    const fieldName = item.fieldName;
    if (!entityName || !fieldName) continue;
    const binding = nextEntities[entityName];
    const fieldId = binding?.fields[fieldName];
    if (!binding || !fieldId) continue;
    await executeV2DeleteField({
      baseId,
      tableId: binding.tableId,
      fieldId,
      label: `DeleteFieldCommand(${entityName}.${fieldName})`,
      commandBus,
      context,
    });
    pruneDeletedFieldFromBindings(nextEntities, existingFieldsByEntity, entityName, fieldName);
    deletedFields += 1;
  }
  return deletedFields;
}

async function applyV2DeleteEntities(params: {
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly deleteEntityItems: ReadonlyArray<PlannedChangeItem>;
}): Promise<number> {
  const { baseId, commandBus, context, nextEntities, existingFieldsByEntity, deleteEntityItems } =
    params;
  let deletedEntities = 0;
  for (const item of deleteEntityItems) {
    const entityName = item.entityName;
    if (!entityName) continue;
    const binding = nextEntities[entityName];
    if (!binding) continue;
    const cmd = unwrapCommand(
      DeleteTableCommand.create({ baseId, tableId: binding.tableId }),
      `DeleteTableCommand(${entityName})`
    );
    const res = await commandBus.execute<DeleteTableCommand, unknown>(context, cmd);
    if (res.isErr() && !isNotFoundError(res.error)) {
      throw new Error(`DeleteTableCommand(${entityName}) failed: ${res.error.message}`);
    }
    delete nextEntities[entityName];
    existingFieldsByEntity.delete(entityName);
    deletedEntities += 1;
  }
  return deletedEntities;
}

async function runV2Phase2And3(params: {
  readonly ir: CompiledDomainIR;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly tableRepository?: ITableRepository;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly phases: ReturnType<typeof partitionEvolvePlanPhases>;
}): Promise<void> {
  const {
    ir,
    baseId,
    commandBus,
    context,
    tableRepository,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    phases,
  } = params;
  for (const item of phases.createEntities) {
    const entity = entityMap.get(item.entityName!)!;
    await applyCreateEntityItem(entity, ir, baseId, commandBus, context, nextEntities);
    existingFieldsByEntity.set(entity.name, new Set(entity.fields.map((f) => f.logicalName)));
  }
  for (const item of phases.createBaseFields) {
    const entity = entityMap.get(item.entityName!)!;
    const field = entity.fields.find((f) => f.logicalName === item.fieldName!)!;
    await applyCreateFieldItem({
      entity,
      field,
      ir,
      baseId,
      commandBus,
      context,
      nextEntities,
      tableRepository,
    });
    existingFieldsByEntity.get(entity.name)?.add(field.logicalName);
  }
  for (const task of phases.updateFields) {
    const entity = entityMap.get(task.entityName)!;
    const field = entity.fields.find((f) => f.logicalName === task.fieldName)!;
    if (task.kind === 'changeFieldType') {
      await applyV2FieldTypeChange({
        baseId,
        entity,
        field,
        previousType: task.previousType,
        ir,
        commandBus,
        context,
        nextEntities,
        existingFieldsByEntity,
        createComputedAndViews: phases.createComputedAndViews,
        tableRepository,
      });
    } else {
      await applyV2SameTypeUpdate({
        entity,
        field,
        taskKind: task.kind,
        ir,
        commandBus,
        context,
        nextEntities,
        tableRepository,
      });
    }
  }
}

async function runV2Phase4ComputedAndViews(params: {
  readonly ir: CompiledDomainIR;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly tableRepository?: ITableRepository;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly createComputedAndViews: ReadonlyArray<PlannedChangeItem>;
}): Promise<void> {
  const {
    ir,
    baseId,
    commandBus,
    context,
    tableRepository,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    createComputedAndViews,
  } = params;
  const orderedPhase4 = orderEvolvePlanItems({
    ir,
    items: createComputedAndViews,
    entityMap,
    existingFieldsByEntity,
    getRank: getPlanItemPhaseRank,
  });
  for (const item of orderedPhase4) {
    const entity = entityMap.get(item.entityName!)!;
    if (item.target.includes('.views.')) {
      await applyCreateViewItem(
        entity,
        item.target.split('.views.')[1]!,
        commandBus,
        context,
        nextEntities
      );
    } else if (item.fieldName) {
      await applyCreateFieldItem({
        entity,
        field: entity.fields.find((f) => f.logicalName === item.fieldName)!,
        ir,
        baseId,
        commandBus,
        context,
        nextEntities,
        tableRepository,
      });
      existingFieldsByEntity.get(entity.name)?.add(item.fieldName);
    }
  }
}

async function runV2Phase5PruneAndDelete(params: {
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly phases: ReturnType<typeof partitionEvolvePlanPhases>;
  readonly allowBreaking: boolean;
}): Promise<{
  readonly deletedFields: number;
  readonly deletedEntities: number;
  readonly retainedEntities: number;
}> {
  const {
    baseId,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    phases,
    allowBreaking,
  } = params;
  for (const item of phases.pruneFields) {
    pruneDeletedFieldFromBindings(
      nextEntities,
      existingFieldsByEntity,
      item.entityName!,
      item.fieldName!
    );
  }
  let retainedEntities = 0;
  for (const item of phases.pruneOrRetainEntities) {
    const detailKind =
      item.detail &&
      typeof item.detail === 'object' &&
      'kind' in item.detail &&
      typeof item.detail.kind === 'string'
        ? item.detail.kind
        : undefined;
    if (detailKind === 'retainEntity') retainedEntities += 1;
    delete nextEntities[item.entityName!];
    existingFieldsByEntity.delete(item.entityName!);
  }
  if (!allowBreaking) {
    return { deletedFields: 0, deletedEntities: 0, retainedEntities };
  }
  const deletedFields = await applyV2DeleteFields({
    baseId,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    deleteFieldItems: phases.deleteFieldItems,
  });
  const deletedEntities = await applyV2DeleteEntities({
    baseId,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    deleteEntityItems: phases.deleteEntityItems,
  });
  return { deletedFields, deletedEntities, retainedEntities };
}

export async function applyDomainPlanToV2(params: {
  readonly ir: CompiledDomainIR;
  readonly prevBindings: DomainBindings;
  readonly baseId: string;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly tableRepository?: ITableRepository;
  readonly allowBreaking?: boolean;
  readonly onDelete?: RemovalPolicy;
  readonly liveSnapshots?: Readonly<Record<string, LiveTableSnapshot>>;
  readonly syncWithLive?: boolean;
}): Promise<{
  readonly bindings: DomainBindings;
  readonly plan: DomainReconcilePlan;
  readonly deletedFields: number;
  readonly deletedEntities: number;
  readonly retainedEntities: number;
}> {
  const {
    ir,
    prevBindings,
    baseId,
    commandBus,
    context,
    tableRepository,
    allowBreaking = false,
    syncWithLive = false,
  } = params;
  const effectiveSnapshots =
    params.liveSnapshots ??
    (syncWithLive && tableRepository
      ? await fetchV2LiveSnapshots(prevBindings, context, tableRepository)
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

  await runV2Phase1Renames({
    baseId,
    commandBus,
    context,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    entityRenames: phases.entityRenames,
    fieldRenames: phases.fieldRenames,
  });
  await runV2Phase2And3({
    ir,
    baseId,
    commandBus,
    context,
    tableRepository,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    phases,
  });
  await runV2Phase4ComputedAndViews({
    ir,
    baseId,
    commandBus,
    context,
    tableRepository,
    entityMap,
    nextEntities,
    existingFieldsByEntity,
    createComputedAndViews: phases.createComputedAndViews,
  });
  const { deletedFields, deletedEntities, retainedEntities } = await runV2Phase5PruneAndDelete({
    baseId,
    commandBus,
    context,
    nextEntities,
    existingFieldsByEntity,
    phases,
    allowBreaking,
  });

  return {
    plan,
    deletedFields,
    deletedEntities,
    retainedEntities,
    bindings: buildDomainBindingsSnapshot(ir, nextEntities),
  };
}
