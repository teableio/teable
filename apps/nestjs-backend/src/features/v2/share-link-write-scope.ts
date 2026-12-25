import { HttpErrorCode } from '@teable/core';
import { mapDomainErrorToHttpStatus } from '@teable/v2-contract-http';
import {
  AndSpec,
  buildViewLinkTargetConditionSpec,
  domainError,
  err,
  FieldKeyResolverService,
  FieldToSpecVisitor,
  FieldType,
  RecordByIdsSpec,
  RecordId,
  SetLinkValueByTitleSpec,
  SetLinkValueSpec,
  Table,
  ViewLinkRecordsQueryPlan,
  ok,
  v2CoreTokens,
} from '@teable/v2-core';
import type {
  DomainError,
  FieldKeyType,
  IExecutionContext,
  IRecordWritePlugin,
  ISpecification,
  ITableRecordConditionSpecVisitor,
  ITableRecordQueryRepository,
  RecordWritePluginContext,
  ITableRepository,
  LinkField,
  LinkItem,
  LinkTitleRecordReader,
  TableRecord,
  TableRecordReadModel,
  LinkTitleResolverService,
  Result,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { throwV2Error } from './v2-http-error';

type WriteRow = { id?: string; fields: Record<string, unknown> };
type LinkAssignment = {
  recordId?: string;
  links: readonly LinkItem[];
};

const restrictedTarget = () =>
  new CustomHttpException(
    'Link target is not available in the shared selector',
    HttpErrorCode.RESTRICTED_RESOURCE,
    { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
  );

function unwrap<T>(result: Result<T, DomainError>): T {
  if (result.isErr()) throwV2Error(result.error, mapDomainErrorToHttpStatus(result.error));
  return result.value;
}

function asList<T>(value: T | T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

type LinkWrites = {
  field: LinkField;
  cells: LinkAssignment[];
  titles: { rowIndex: number; spec: SetLinkValueByTitleSpec }[];
};

type LinkSelector = {
  target: Table;
  conditionFor: (
    currentSelection?: RecordByIdsSpec
  ) => ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined;
};

async function loadSelector(
  context: IExecutionContext,
  table: Table,
  field: LinkField,
  tables: ITableRepository
) {
  const plan = ViewLinkRecordsQueryPlan.create(field, 'candidate');
  const viewId = plan.filterByViewId();
  const targetSpec = Table.specs().byId(plan.foreignTableId());
  if (viewId) targetSpec.withViewId(viewId);
  const target = unwrap(await tables.findOne(context, unwrap(targetSpec.build())));
  const view = viewId ? unwrap(target.getView(viewId)) : undefined;
  const viewDefaults = view && unwrap(view.queryDefaults());
  const conditionFor = (currentSelection?: RecordByIdsSpec) =>
    unwrap(
      buildViewLinkTargetConditionSpec(context, plan, table, target, {
        savedViewFilter: viewDefaults?.filter(),
        currentSelection,
      })
    );
  return { target, conditionFor };
}

// A paste can update existing rows and append new ones. Only existing rows can hold links.
function exclusiveSourceIds(field: LinkField, rows: WriteRow[], titles: LinkWrites['titles']) {
  const ids: RecordId[] = [];
  if (!['oneMany', 'oneOne'].includes(field.relationship().toString())) return ids;
  for (const { rowIndex } of titles) {
    const id = rows[rowIndex]!.id;
    if (id !== undefined) ids.push(unwrap(RecordId.forLookup(id)));
  }
  return ids;
}

// Resolve free targets together. An exclusive target already held by the current
// row is also selectable, but must still satisfy the view and field filters.
async function resolveTitles(
  context: IExecutionContext,
  table: Table,
  field: LinkField,
  rows: WriteRow[],
  titles: LinkWrites['titles'],
  { target, conditionFor }: LinkSelector,
  records: ITableRecordQueryRepository,
  resolver: LinkTitleResolverService
) {
  const condition = conditionFor();
  const sourceIds = exclusiveSourceIds(field, rows, titles);
  const free = new Map<string, TableRecordReadModel>();
  const literalIds = new Map<string, TableRecordReadModel>();
  let displayField = field.lookupFieldId();
  const read: LinkTitleRecordReader = async (ctx, foreign, titleField, match, ids) => {
    // A literal ID takes precedence over a matching display title. Only fetch
    // its identity here. The ID check below also handles historical selections.
    const where = ids
      ? match
      : condition && match
        ? new AndSpec(condition, match)
        : (condition ?? match);
    if (!ids) displayField = titleField.id();
    const result = await records.find(ctx, foreign, where, {
      mode: 'stored',
      ...(ids ? { idsOnly: true } : { projectionFieldIds: [titleField.id()] }),
    });
    if (sourceIds.length && result.isOk()) {
      const cache = ids ? literalIds : free;
      for (const record of result.value.records) cache.set(record.id, record);
    }
    return result;
  };
  const loadTarget = async () => ok(target);
  const resolved = [
    ...unwrap(
      await resolver.resolve(
        context,
        titles.map(({ spec }) => spec),
        read,
        loadTarget
      )
    ),
  ];
  if (!sourceIds.length) return resolved;
  // Even a complete free match may be shadowed by an earlier same-title target
  // already held by this row. Compare both sets in the repository's default order.
  const current = unwrap(
    await records.find(context, table, RecordByIdsSpec.create(sourceIds), {
      mode: 'stored',
      projectionFieldIds: [field.id()],
      valuesOnly: true,
    })
  );
  const held = new Map<string, string[]>();
  const allIds = new Set<string>();
  for (const source of current.records) {
    const ids: string[] = [];
    for (const link of asList(source.fields[field.id().toString()])) {
      if (link && typeof link === 'object' && 'id' in link && typeof link.id === 'string') {
        ids.push(link.id);
        allIds.add(link.id);
      }
    }
    held.set(source.id, ids);
  }
  if (!allIds.size) return resolved;
  const selected = RecordByIdsSpec.create([...allIds].map((id) => unwrap(RecordId.forLookup(id))));
  const eligible = unwrap(
    await records.find(context, target, conditionFor(selected), {
      mode: 'stored',
      projectionFieldIds: [displayField],
    })
  );
  const byId = new Map(eligible.records.map((record) => [record.id, record]));
  for (const [index, { rowIndex, spec }] of titles.entries()) {
    const sourceId = rows[rowIndex]!.id;
    if (sourceId === undefined) continue;
    const owned = held.get(sourceId);
    if (!owned?.length) continue;
    const matches = resolved[index]!.resolvedIds;
    const candidates = [
      ...matches.map(({ id }) => free.get(id)),
      ...owned.map((id) => byId.get(id)),
    ]
      .filter((record): record is TableRecordReadModel => Boolean(record))
      .sort((a, b) => (a.autoNumber ?? Infinity) - (b.autoNumber ?? Infinity));
    // Reuse type-specific matching against just this row's candidates, with no further SQL.
    const cached: LinkTitleRecordReader = async (_ctx, _table, _field, _match, ids) => {
      const values = ids ? ids.flatMap((id) => literalIds.get(id) ?? []) : candidates;
      return ok({ records: values, total: values.length });
    };
    resolved[index] = unwrap(await resolver.resolve(context, [spec], cached, loadTarget))[0]!;
  }
  return resolved;
}

async function assertAssignments(
  context: IExecutionContext,
  table: Table,
  field: LinkField,
  assignments: readonly LinkAssignment[],
  { target, conditionFor }: LinkSelector,
  records: ITableRecordQueryRepository,
  lockForUpdate: boolean
): Promise<void> {
  const targetIds = new Set<string>();
  for (const { links } of assignments) {
    for (const { id } of links) targetIds.add(id);
  }
  if (!targetIds.size) return;
  const ids = RecordByIdsSpec.create([...targetIds].map((id) => unwrap(RecordId.forLookup(id))));
  const condition = conditionFor();
  const eligible = unwrap(
    await records.find(context, target, condition ? new AndSpec(condition, ids) : ids, {
      mode: 'stored',
      idsOnly: true,
    })
  );
  for (const { id } of eligible.records) targetIds.delete(id);
  if (!targetIds.size) return;

  const retainedByRow = new Map<string, Set<string>>();
  for (const { recordId, links } of assignments) {
    for (const { id } of links) {
      if (!targetIds.has(id)) continue;
      if (!recordId) throw restrictedTarget();
      let retained = retainedByRow.get(recordId);
      if (!retained) retainedByRow.set(recordId, (retained = new Set()));
      retained.add(id);
    }
  }

  // The only exception is a link already stored in this exact source cell.
  // Project just that column, and only for source rows that need the exception.
  const sourceSpec = RecordByIdsSpec.create(
    [...retainedByRow.keys()].map((id) => unwrap(RecordId.forLookup(id)))
  );
  const fieldId = field.id();
  const fieldKey = fieldId.toString();
  const source = unwrap(
    await records.find(context, table, sourceSpec, {
      mode: 'stored',
      projectionFieldIds: [fieldId],
      valuesOnly: true,
      lockForUpdate,
    })
  );
  for (const { id, fields } of source.records) {
    const retained = retainedByRow.get(id)!;
    for (const link of asList(fields[fieldKey])) {
      if (link && typeof link === 'object' && 'id' in link && typeof link.id === 'string') {
        retained.delete(link.id);
      }
    }
    if (retained.size) throw restrictedTarget();
    retainedByRow.delete(id);
  }
  if (retainedByRow.size) throw restrictedTarget();
}

/** Authorize shared cell mutations against the picker and pin title input to the authorized IDs. */
export async function restrictSharedLinkWrites<T extends WriteRow>(
  container: DependencyContainer,
  context: IExecutionContext,
  table: Table,
  rows: T[],
  fieldKeyType: FieldKeyType,
  typecast: boolean,
  phase: 'normalize' | 'preflight' | 'beforePersist' = 'normalize'
): Promise<T[]> {
  const linkedFields = new Map<string, LinkWrites>();
  for (const candidate of table.getFields()) {
    if (!candidate.type().equals(FieldType.link()) || candidate.computed().toBoolean()) continue;
    linkedFields.set(FieldKeyResolverService.getFieldKey(candidate, fieldKeyType), {
      field: candidate as LinkField,
      cells: [],
      titles: [],
    });
  }
  if (!linkedFields.size) return rows;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!;
    for (const [key, value] of Object.entries(row.fields)) {
      const entry = linkedFields.get(key);
      if (!entry || value == null) continue;
      const spec = unwrap(entry.field.accept(FieldToSpecVisitor.create(value, typecast)));
      if (spec instanceof SetLinkValueByTitleSpec) {
        entry.titles.push({ rowIndex, spec });
      } else if (spec instanceof SetLinkValueSpec && (phase !== 'normalize' || !row.id)) {
        const links = asList(spec.value.toValue());
        if (links.length) entry.cells.push({ recordId: row.id, links });
      }
    }
  }

  let output = rows;
  for (const [key, { field, cells, titles }] of linkedFields) {
    if (!cells.length && !titles.length) continue;
    const tables = container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
    const records = container.resolve<ITableRecordQueryRepository>(
      v2CoreTokens.tableRecordQueryRepository
    );
    const selector = await loadSelector(context, table, field, tables);
    if (titles.length) {
      const resolver = container.resolve<LinkTitleResolverService>(
        v2CoreTokens.linkTitleResolverService
      );
      const resolved = await resolveTitles(
        context,
        table,
        field,
        rows,
        titles,
        selector,
        records,
        resolver
      );
      if (output === rows) output = [...rows];
      for (const [index, { rowIndex, spec }] of titles.entries()) {
        const { resolvedIds } = resolved[index]!;
        if (resolvedIds.length !== spec.titles.length) throw restrictedTarget();
        const links = spec.isMultiple ? resolvedIds : resolvedIds.slice(0, 1);
        const row = output[rowIndex]!;
        // The resolver can also return literal record IDs. Check those against the same scope
        // (and the same-cell retained exception on update rows).
        for (const [position, link] of links.entries()) {
          if (spec.resolveRecordIds && spec.titles[position] === link.id) {
            cells.push({ recordId: row.id, links: [link] });
          }
        }
        if (row === rows[rowIndex]) output[rowIndex] = { ...row, fields: { ...row.fields } };
        output[rowIndex]!.fields[key] = spec.isMultiple ? links : links[0];
      }
    }
    // Paste preflight runs outside the transaction. Recheck retained cells under lock at write time.
    await assertAssignments(
      context,
      table,
      field,
      cells,
      selector,
      records,
      phase === 'beforePersist'
    );
  }
  return output;
}

type PluginLinkInput = { rows: WriteRow[]; typecast: boolean };

const pluginLinkInput = (context: RecordWritePluginContext): PluginLinkInput | undefined => {
  if (context.kind === 'paste') {
    const { payload } = context;
    const updateRows = payload.updateRecordIds.map((recordId, index) => ({
      id: recordId.toString(),
      fields: Object.fromEntries(payload.updateRecordsFieldValues[index] ?? []),
    }));
    const createRows = payload.createRecordsFieldValues.map((values) => ({
      fields: Object.fromEntries(values),
    }));
    const rows = [...updateRows, ...createRows];
    return rows.length ? { rows, typecast: payload.typecast } : undefined;
  }
  if (context.kind !== 'updateOne' && context.kind !== 'updateMany') return undefined;
  const updates =
    context.kind === 'updateOne'
      ? [context.payload]
      : context.payload.variant === 'explicit'
        ? context.payload.recordUpdates
        : [];
  if (!updates.length) return undefined;
  return {
    rows: updates.map(({ recordId, fieldValues }) => ({
      id: recordId.toString(),
      fields: Object.fromEntries(fieldValues),
    })),
    typecast: false,
  };
};

/** The write plugin sees normalized field IDs and runs inside the mutation transaction. */
export const sharedLinkUpdatePlugin = (
  container: DependencyContainer,
  cls: ClsService<IClsStore>
): IRecordWritePlugin => {
  const enforce = async (
    context: RecordWritePluginContext,
    phase: 'preflight' | 'beforePersist'
  ): Promise<Result<void, DomainError>> => {
    const input = pluginLinkInput(context);
    if (!input) return ok(undefined);
    try {
      await restrictSharedLinkWrites(
        container,
        context.executionContext,
        context.table,
        input.rows,
        'id',
        input.typecast,
        phase
      );
      return ok(undefined);
    } catch (error) {
      if (!(error instanceof CustomHttpException) || error.getStatus() !== 403) throw error;
      return err(domainError.forbidden({ message: error.message }));
    }
  };

  return {
    name: 'sharedLinkUpdate',
    skipPolicy: 'never',
    supports: (kind) =>
      (kind === 'updateOne' || kind === 'updateMany' || kind === 'paste') &&
      Boolean(cls.get('shareViewId')),
    guard: (context) => (context.kind === 'paste' ? enforce(context, 'preflight') : ok(undefined)),
    beforePersist: (context) => enforce(context, 'beforePersist'),
  };
};
