import {
  CreateRecordCommand,
  UpdateRecordCommand,
  type ICommandBus,
  type IExecutionContext,
} from '@teable/v2-core';
import type { DomainSeedInput } from '../core/dsl';
import type { CompiledDomainIR, CompiledEntityIR, DomainBindings } from '../core/types';
import {
  buildDeferredUpdateFields,
  normalizeSeedsMap,
  prepareRowPayloads,
  recordRowRefKeys,
  type DeferredLinkUpdate,
  type RefLookupMaps,
} from './seed-shared';

export type SeedDomainParams = {
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly seeds: DomainSeedInput;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly processOutbox?: () => Promise<unknown>;
  readonly flush?: () => Promise<unknown>;
};

export type SeedDomainResult = {
  readonly recordIdsByEntity: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly createdIds: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly totalCreated: number;
  readonly totalUpdated: number;
};

async function seedEntityPass1(params: {
  readonly entity: CompiledEntityIR;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  readonly bindings: DomainBindings;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
  readonly maps: RefLookupMaps;
  readonly createdIds: Record<string, string[]>;
  readonly deferredUpdates: DeferredLinkUpdate[];
}): Promise<number> {
  const { entity, rows, bindings, commandBus, context, maps, createdIds, deferredUpdates } = params;
  const binding = bindings.entities[entity.name];
  if (!binding) throw new Error(`Missing entity binding for '${entity.name}'`);

  const primaryMap = new Map<string, string>();
  const fallbackMap = new Map<string, string>();
  maps.primaryRefs.set(entity.name, primaryMap);
  maps.fallbackRefs.set(entity.name, fallbackMap);
  createdIds[entity.name] = [];

  let count = 0;
  for (const row of rows) {
    const { createFields, pendingLinks } = prepareRowPayloads({
      entity,
      row,
      fieldIds: binding.fields,
      maps,
    });
    const cmdRes = CreateRecordCommand.create({
      tableId: binding.tableId,
      fieldKeyType: 'id',
      fields: createFields,
    });
    if (cmdRes.isErr()) {
      throw new Error(`Seed CreateRecord(${entity.name}) invalid: ${cmdRes.error.message}`);
    }
    const execRes = await commandBus.execute<
      CreateRecordCommand,
      { readonly record: { id(): { toString(): string } } }
    >(context, cmdRes.value);
    if (execRes.isErr()) {
      throw new Error(`Seed CreateRecord(${entity.name}) failed: ${execRes.error.message}`);
    }
    const recId = execRes.value.record.id().toString();
    createdIds[entity.name]!.push(recId);
    count += 1;

    recordRowRefKeys({
      entity,
      row,
      recId,
      primaryMap,
      fallbackMap,
    });

    if (Object.keys(pendingLinks).length > 0) {
      deferredUpdates.push({ entityName: entity.name, recordId: recId, rawLinks: pendingLinks });
    }
  }
  return count;
}

async function applyDeferredUpdates(params: {
  readonly deferredUpdates: ReadonlyArray<DeferredLinkUpdate>;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly bindings: DomainBindings;
  readonly maps: RefLookupMaps;
  readonly commandBus: ICommandBus;
  readonly context: IExecutionContext;
}): Promise<number> {
  const { deferredUpdates, entityMap, bindings, maps, commandBus, context } = params;
  let updated = 0;

  for (const item of deferredUpdates) {
    const entity = entityMap.get(item.entityName)!;
    const binding = bindings.entities[item.entityName]!;
    const fields = buildDeferredUpdateFields({
      item,
      entity,
      fieldIds: binding.fields,
      maps,
    });
    if (Object.keys(fields).length === 0) continue;
    const cmdRes = UpdateRecordCommand.create({
      tableId: binding.tableId,
      recordId: item.recordId,
      fieldKeyType: 'id',
      fields,
    });
    if (cmdRes.isErr()) {
      throw new Error(`Seed UpdateRecord(${item.entityName}) invalid: ${cmdRes.error.message}`);
    }
    const execRes = await commandBus.execute(context, cmdRes.value);
    if (execRes.isErr()) {
      throw new Error(`Seed UpdateRecord(${item.entityName}) failed: ${execRes.error.message}`);
    }
    updated += 1;
  }

  return updated;
}

export async function seedDomainToV2(params: SeedDomainParams): Promise<SeedDomainResult> {
  const { ir, bindings, seeds, commandBus, context, processOutbox, flush } = params;
  const seedMap = normalizeSeedsMap(seeds);
  const entityMap = new Map(ir.entities.map((e) => [e.name, e]));
  const maps: RefLookupMaps = { primaryRefs: new Map(), fallbackRefs: new Map() };
  const createdIds: Record<string, string[]> = {};
  const deferredUpdates: DeferredLinkUpdate[] = [];
  let totalCreated = 0;

  for (const entityName of ir.creationOrder) {
    const entity = entityMap.get(entityName);
    if (!entity || entity.ownership === 'external') continue;
    if (bindings.entities[entityName]?.ownership === 'external') continue;
    const rows = seedMap.get(entityName) ?? [];
    totalCreated += await seedEntityPass1({
      entity,
      rows,
      bindings,
      commandBus,
      context,
      maps,
      createdIds,
      deferredUpdates,
    });
  }

  const totalUpdated = await applyDeferredUpdates({
    deferredUpdates,
    entityMap,
    bindings,
    maps,
    commandBus,
    context,
  });

  if (processOutbox) await processOutbox();
  if (flush) await flush();

  const recordIdsByEntity: Record<string, Record<string, string>> = {};
  for (const [entityName, refEntries] of maps.primaryRefs) {
    recordIdsByEntity[entityName] = Object.fromEntries(refEntries.entries());
  }

  return {
    recordIdsByEntity,
    createdIds,
    totalCreated,
    totalUpdated,
  };
}
