import { getPostgresTransaction } from '@teable/v2-adapter-db-postgres-shared';
import { domainError, FieldCondition, RecordId, Table } from '@teable/v2-core';
import type { DomainError, IExecutionContext, ITableRepository, TableId } from '@teable/v2-core';
import { sql } from 'kysely';
import { err, ok, safeTry, type Result } from 'neverthrow';

import { toQualifiedIdentifierLiteral } from '../../shared/sqlIdentifiers';
import { TableRecordConditionWhereVisitor } from '../visitors/TableRecordConditionWhereVisitor';
import type { ComputedUpdateResult } from './ComputedFieldUpdater';
import type { ComputedStagePlanSplit } from './ComputedStagePlanSplitter';
import type {
  ComputedDependencyEdge,
  ComputedSeedGroup,
  ComputedUpdatePlan,
} from './ComputedUpdatePlanner';
import { fieldChangeActuallyChanged } from './ComputedValueGatedPropagation';
import { isPersistedAsGeneratedColumn } from './isPersistedAsGeneratedColumn';

type Deferred = NonNullable<ComputedStagePlanSplit['deferred']>;
type PendingMatch = NonNullable<ComputedDependencyEdge['pendingMatch']>;
type Snapshot = Record<string, unknown>;

/** Missing evidence and a proven empty change set have different meanings. */
export const collectMatchSources = (
  result: ComputedUpdateResult,
  tableId: string,
  inputs: ReadonlyMap<string, string>
): Map<string, Snapshot> | undefined => {
  if (
    result.rejectedCells?.some((cell) => inputs.has(cell.fieldId)) ||
    result.fieldErrors?.some((failure) => inputs.has(failure.fieldId))
  )
    return undefined;
  const sources = new Map<string, Snapshot>();
  for (const step of result.changesByStep) {
    if (step.tableId !== tableId) continue;
    for (const row of step.recordChanges) {
      for (const change of row.changes) {
        const column = inputs.get(change.fieldId);
        if (!column || !fieldChangeActuallyChanged(change)) continue;
        if (change.oldValue === undefined || change.newValue === undefined) return undefined;
        const snapshot = sources.get(row.recordId) ?? {};
        if (!Object.hasOwn(snapshot, column)) snapshot[column] = change.oldValue;
        sources.set(row.recordId, snapshot);
      }
    }
  }
  return sources;
};

// An equality at the top of an AND is necessary even with nested date/rank
// conditions. Never promote a predicate from an OR into a mandatory key.
const textMatchKey = (condition: FieldCondition, source: Table, target: Table) => {
  const filter = condition.toDto().filter;
  if (filter?.conjunction !== 'and') return undefined;
  for (const item of filter.filterSet) {
    if ('filterSet' in item || item.operator !== 'is') continue;
    const value = item.value;
    const reference =
      item.isSymbol && typeof value === 'string'
        ? value
        : value &&
            typeof value === 'object' &&
            'type' in value &&
            value.type === 'field' &&
            'fieldId' in value
          ? value.fieldId
          : undefined;
    if (typeof reference !== 'string') continue;
    // FieldCondition.toRecordConditionSpec reverses the operands for self references.
    const self = source.id().equals(target.id());
    const sourceId = self ? reference : item.fieldId;
    const targetId = self ? item.fieldId : reference;
    const left = source.getField((field) => field.id().toString() === sourceId);
    const right = target.getField((field) => field.id().toString() === targetId);
    if (left.isErr() || right.isErr()) continue;
    if (
      ![left.value, right.value].every((field) =>
        ['formula', 'singleLineText'].includes(field.type().toString())
      )
    )
      continue;
    const from = left.value.dbFieldName().andThen((name) => name.value());
    const to = right.value.dbFieldName().andThen((name) => name.value());
    if (from.isOk() && to.isOk()) return { from: from.value, to: to.value };
  }
  return undefined;
};

// Evaluate both sides while the UPDATE still owns the source rows. Only bounded
// target IDs cross the commit, never cell values in plan hashes or run history.
const matchTargets = async (params: {
  context: IExecutionContext;
  source: Table;
  target: Table;
  match: PendingMatch;
  plan: ComputedUpdatePlan;
  executed: ReadonlySet<string>;
  result: ComputedUpdateResult;
  limit: number;
}): Promise<{ ids: string[]; unchanged: boolean } | undefined> => {
  const { context, source, target, match, plan, executed, result, limit } = params;
  const trx = getPostgresTransaction(context);
  if (!trx) return undefined;
  const sourceName = source.dbTableName().andThen((name) => name.value());
  const targetName = target.dbTableName().andThen((name) => name.value());
  const condition = FieldCondition.create({ filter: match.filterDto });
  if (condition.isErr() || sourceName.isErr() || targetName.isErr()) return undefined;
  const spec = condition.value.toRecordConditionSpec(source, target);
  if (spec.isErr() || !spec.value) return undefined;
  const visitor = new TableRecordConditionWhereVisitor({ tableAlias: 's', hostTableAlias: 't' });
  const where = spec.value.accept(visitor).andThen(() => visitor.where());
  if (where.isErr()) return undefined;

  const inputs = new Map<string, string>();
  const generated: string[] = [];
  for (const id of match.inputFieldIds) {
    if (!executed.has(id)) continue;
    const field = source.getField((candidate) => candidate.id().toString() === id);
    if (field.isErr()) return undefined;
    const column = field.value.dbFieldName().andThen((name) => name.value());
    const stored = isPersistedAsGeneratedColumn(field.value);
    if (column.isErr() || stored.isErr()) return undefined;
    inputs.set(id, column.value);
    if (stored.value) generated.push(column.value);
  }
  const sources = collectMatchSources(result, source.id().toString(), inputs);
  if (!sources || sources.size > limit) return undefined;
  const compareGenerated = generated.length > 0 && !match.seedChange && !sources.size;
  const columns = new Set<string>(['__id']);
  for (const id of condition.value.referencedFieldIds()) {
    const field = source.getField((candidate) => candidate.id().equals(id));
    if (field.isErr()) continue; // target-only operand
    const column = field.value.dbFieldName().andThen((name) => name.value());
    if (column.isErr()) return undefined;
    columns.add(column.value);
  }

  // INSERT must match even if its computed key remained NULL. A direct edit
  // of a value/sort column also matters when every formula was unchanged.
  const beforeWrite = match.seedChange === 'filter' ? new Map<string, Snapshot>() : undefined;
  if (match.seedChange || generated.length) {
    if (
      !source.id().equals(plan.seedTableId) ||
      !plan.seedRecordIds.length ||
      plan.seedRecordIds.length > limit
    )
      return undefined;
    const snapshots = new Map(
      plan.beforeImageRecords?.map((row) => [row.recordId.toString(), row])
    );
    for (const id of plan.seedRecordIds) {
      const key = id.toString();
      const previous = sources.get(key);
      if (match.seedChange === 'insert') {
        sources.set(key, {});
        continue;
      }
      const snapshot = snapshots.get(key);
      if (snapshot?.incompleteConditionalHistory) return undefined;
      const original = snapshot?.fieldValuesByDbName;
      const required = beforeWrite ? columns : generated;
      const old: Snapshot = beforeWrite ? {} : (previous ?? {});
      for (const column of required) {
        if (column === '__id') continue;
        if (original?.[column] === undefined) return undefined;
        old[column] = original[column];
      }
      // An earlier job can publish a different group after the write and
      // before this computation. Match both complete states independently.
      if (beforeWrite && previous) beforeWrite.set(key, old);
      else sources.set(key, old);
    }
  }
  if (sources.size === 0) return { ids: [], unchanged: true };
  if (sources.size > limit) return undefined;
  // A literal predicate has the same result for every host. Preserve the
  // terminal scan and its cursor instead of materializing a table of seeds.
  const perHost = condition.value
    .filterItems()
    .some(
      ({ isSymbol, value }) =>
        isSymbol ||
        (typeof value === 'object' && value !== null && 'type' in value && value.type === 'field')
    );
  if (!perHost) return undefined;

  const current = sql.join([...columns].map((column) => sql.ref(`live.${column}`)));
  const previous = sql.join([...columns].map((column) => sql.ref(`prior.${column}`)));
  const sourceTable = sql.raw(toQualifiedIdentifierLiteral(sourceName.value));
  const targetTable = sql.raw(toQualifiedIdentifierLiteral(targetName.value));
  // The generic visitor protects legacy computed columns with to_jsonb().
  // Probe a bare indexed key only for verified physical text columns. Keep
  // the full visitor predicate for the actual old/new match, including dates.
  let keyProbe = sql``;
  const key = sources.size <= 64 ? textMatchKey(condition.value, source, target) : undefined;
  if (key && columns.has(key.from)) {
    const types = await sql<{ compatible: boolean }>`select
      pg_typeof((select ${sql.id(key.from)} from ${sourceTable} limit 0)) = 'text'::regtype and
      pg_typeof((select ${sql.id(key.to)} from ${targetTable} limit 0)) = 'text'::regtype as compatible`.execute(
      trx
    );
    if (types.rows[0]?.compatible) {
      keyProbe = sql`${sql.id('t', key.to)} = any(array(select ${sql.id('m', key.from)} from matches m)) and`;
    }
  }
  const changed = compareGenerated
    ? sql.join(
        generated.map(
          (column) =>
            sql`${sql.ref(`live.${column}`)} is distinct from ${sql.ref(`prior.${column}`)}`
        ),
        sql` or `
      )
    : sql`true`;
  const extraPrior = beforeWrite?.size
    ? sql`, (${JSON.stringify(Object.fromEntries(beforeWrite))}::jsonb -> changes.id)`
    : sql``;
  const rows = await sql<{ id: string | null; missing: boolean }>`
    with changes as materialized (
      select key as id, value as old_values from jsonb_each(${JSON.stringify(Object.fromEntries(sources))}::jsonb)
    ), matches as materialized (
      select ${current} from changes join ${sourceTable} live on live.__id = changes.id
      ${compareGenerated ? sql`cross join lateral jsonb_populate_record(live, changes.old_values) prior where ${changed}` : sql``}
      union all
      select ${previous} from changes join ${sourceTable} live on live.__id = changes.id
      cross join lateral (values (changes.old_values)${extraPrior}) snapshots(old_values)
      cross join lateral jsonb_populate_record(live, snapshots.old_values) prior
      where snapshots.old_values <> '{}'::jsonb and (${changed})
    )
    select null::text as id, true as missing where exists (
      select 1 from changes left join ${sourceTable} live on live.__id = changes.id where live.__id is null
    )
    union all
    select null::text, false where not exists (select 1 from matches)
    union all
    select t.__id, false from ${targetTable} t
    where ${keyProbe} exists (select 1 from matches s where ${where.value})
    limit ${limit + 1}
  `.execute(trx);
  if (rows.rows.length > limit) return undefined;
  const ids: string[] = [];
  let unchanged = false;
  for (const row of rows.rows) {
    if (row.missing) return undefined;
    if (row.id === null) unchanged = true;
    else ids.push(row.id);
  }
  return { ids, unchanged };
};

/** Advance only at a completed stage boundary. The fallback edge remains
 * executable on an old worker, a rerun, a partial source or an oversized set. */
export const resolveDeferredMatches = async (params: {
  plan: ComputedUpdatePlan;
  stage: ComputedUpdatePlan;
  deferred: Deferred;
  result: ComputedUpdateResult;
  context: IExecutionContext;
  repository: ITableRepository;
  limit: number;
}): Promise<
  Result<{ deferred: Deferred; targets: ComputedSeedGroup[]; skip?: boolean }, DomainError>
> =>
  safeTry(async function* () {
    const { plan, stage, deferred, result, context, repository } = params;
    const executed = new Set(stage.steps.flatMap((step) => step.fieldIds.map(String)));
    const candidates = new Set(
      deferred.edges.filter((edge) =>
        edge.pendingMatch?.inputFieldIds.some((id) => executed.has(id))
      )
    );
    if (!candidates.size) return ok({ deferred, targets: [] });
    const unchangedTargets = new Set<string>();
    const tables = new Map<string, Table>();
    if (params.limit > 0 && !plan.partialStageBudget && !plan.seedAllTableIds?.length) {
      const ids = new Map<string, TableId>();
      for (const edge of candidates) {
        ids.set(edge.fromTableId.toString(), edge.fromTableId);
        ids.set(edge.toTableId.toString(), edge.toTableId);
      }
      const spec = yield* Table.specs(plan.baseId)
        .withoutBaseId()
        .byIds([...ids.values()])
        .build();
      const loaded = yield* await repository.find(context, spec, { state: 'activeWithPending' });
      for (const table of loaded) tables.set(table.id().toString(), table);
    }
    const edges: ComputedDependencyEdge[] = [];
    const targets: ComputedSeedGroup[] = [];
    let remaining = params.limit;
    for (const edge of deferred.edges) {
      const match = edge.pendingMatch;
      if (!match || !candidates.has(edge)) {
        edges.push(edge);
        continue;
      }
      const source = tables.get(edge.fromTableId.toString());
      const target = tables.get(edge.toTableId.toString());
      let matched;
      if (source && target && remaining > 0) {
        try {
          matched = await matchTargets({
            context,
            source,
            target,
            match,
            plan,
            executed,
            result,
            limit: remaining,
          });
        } catch (error) {
          return err(
            domainError.infrastructure({
              message: `Failed to resolve conditional targets: ${error instanceof Error ? error.message : String(error)}`,
            })
          );
        }
      }
      const ids = new Set(match.matchedRecordIds);
      if (matched) for (const id of matched.ids) ids.add(id);
      if (!matched || ids.size > remaining) {
        edges.push({ ...edge, pendingMatch: undefined });
        continue;
      }
      remaining -= ids.size;
      const pending = match.inputFieldIds.filter((id) => !executed.has(id));
      if (pending.length) {
        edges.push({
          ...edge,
          pendingMatch: {
            filterDto: match.filterDto,
            inputFieldIds: pending,
            matchedRecordIds: [...ids],
          },
        });
      } else if (ids.size) {
        const recordIds: RecordId[] = [];
        for (const id of ids) recordIds.push(yield* RecordId.forLookup(id));
        targets.push({ tableId: edge.toTableId, recordIds });
      } else if (
        matched.unchanged &&
        !match.matchedRecordIds &&
        !match.seedChange &&
        plan.changeType === 'update' &&
        !plan.extraSeedRecords.length &&
        source?.id().equals(plan.seedTableId)
      ) {
        unchangedTargets.add(edge.toFieldId.toString());
      }
    }
    const skip =
      !edges.length &&
      !targets.length &&
      deferred.steps.every((step) =>
        step.fieldIds.every((id) => unchangedTargets.has(id.toString()))
      );
    return ok({ deferred: { ...deferred, edges }, targets, skip });
  });
