import { COMPUTED_FIELD_CONTROL_IDS_SQL } from '@teable/v2-adapter-table-repository-postgres';
import { normalizeComputedOutboxErrorSignature } from '@teable/v2-core';

import {
  normalizeBasePendingCapacityQueryLimit,
  normalizeBasePendingCapacityThreshold,
} from '../configs/computed-outbox-trigger.config';

export type ComputedOutboxWakeupCandidateQueryTarget = {
  storage: 'default' | 'byodb';
  internalSchema?: string;
  baseSpaceMapping?: ReadonlyArray<{ baseId: string; spaceId: string }>;
  /** Supplied by worker/recovery callers; unscoped admin reads can inspect all lanes. */
  workerLane?: string;
};

const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

const buildComputedOutboxLaneFilter = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  alias: string
): { sql: string; bindings: unknown[] } =>
  target.workerLane === undefined
    ? { sql: '', bindings: [] }
    : {
        sql: `and ${alias ? `${alias}.` : ''}worker_lane = ?`,
        bindings: [target.workerLane],
      };

export const qualifyComputedOutboxTable = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  table: string
) =>
  target.internalSchema
    ? `${quoteIdentifier(target.internalSchema)}.${quoteIdentifier(table)}`
    : quoteIdentifier(table);

/**
 * Join used to evaluate space-scoped pauses. Default storage reads `base`
 * locally; BYODB targets pass the meta mapping as JSON because `base` is not
 * in the tenant data database.
 */
const buildComputedOutboxPauseSpaceJoin = (
  target: ComputedOutboxWakeupCandidateQueryTarget
): { sql: string; bindings: unknown[] } => {
  if (target.storage === 'default') {
    return { sql: 'left join "base" as cb on cb."id" = o.base_id', bindings: [] };
  }
  return {
    sql: `left join jsonb_to_recordset(?::jsonb) as cb(base_id text, space_id text)
            on cb.base_id = o.base_id`,
    bindings: [
      JSON.stringify(
        (target.baseSpaceMapping ?? []).map(({ baseId, spaceId }) => ({
          base_id: baseId,
          space_id: spaceId,
        }))
      ),
    ],
  };
};

// Match computedScheduleTimestamp: project timestamp columns in UTC while
// keeping timestamptz instants native. Keep the typed bound independent of
// scanned rows so indexes stay usable and DST fall-back stays monotonic.
export const scheduleClock = (
  table: string,
  column: 'locked_at' | 'next_run_at' | 'resume_at' | 'completed_at',
  offset: 'past' | 'future' | 'recent' | 'now' = 'now'
) => {
  const shift =
    offset === 'now'
      ? ''
      : offset === 'recent'
        ? " - interval '15 minutes'"
        : offset === 'past'
          ? " - (? * interval '1 millisecond')"
          : " + (? * interval '1 millisecond')";
  return `(select (jsonb_populate_record(null::${table}, jsonb_build_object('${column}',
    case when pg_typeof((null::${table}).${column}) = 'timestamptz'::regtype
      then to_jsonb(instant) else to_jsonb(instant at time zone 'UTC') end
    ))).${column} from (select statement_timestamp()::timestamptz(3)${shift} as instant) as clock)`;
};

const asInstant = (expr: string) =>
  `(case when pg_typeof(${expr}) = 'timestamptz'::regtype then (${expr})::timestamptz else ((${expr}) at time zone 'UTC')::timestamptz end)`;
// Keep monitoring, stale recovery, wakeup and capacity aligned with worker claims.
// A seed knows its blocked target only after planning, not when it is enqueued.
const activePauseMatch = (
  pauseTable: string
) => `(cps.resume_at is null or cps.resume_at > ${scheduleClock(pauseTable, 'resume_at')})
  and (
    (cps.scope_type = 'base' and cps.scope_id = o.base_id)
    or (cps.scope_type = 'table' and (
      cps.scope_id = o.seed_table_id
      or cps.scope_id = any(coalesce(o.affected_table_ids, ARRAY[]::text[]))
    ))
    or (cps.scope_type = 'field' and ${COMPUTED_FIELD_CONTROL_IDS_SQL} @> array[cps.scope_id]::text[])
    or (cps.scope_type = 'space' and cps.scope_id = cb.space_id)
  )`;

/**
 * Admin monitoring fans this query to every ready data-db. It must schema-
 * qualify like inspect/wakeup: BYODB tables live in `internalSchema`, and
 * connection-string `search_path` is not reliable through poolers.
 */
export const buildComputedOutboxTaskStatesQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  taskIds: ReadonlyArray<string>
): { sql: string; bindings: unknown[] } => {
  const ids = [...taskIds];
  const deadLetterTable = qualifyComputedOutboxTable(target, 'computed_update_dead_letter');
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  return {
    sql: `select id as "taskId", 'dead'::text as state
           from ${deadLetterTable}
           where id = any(?::text[])
           union all
           select id as "taskId",
             case when status = 'processing' then 'processing' else 'pending' end as state
           from ${outboxTable}
           where id = any(?::text[])`,
    bindings: [ids, ids],
  };
};

// Match validatePlannedRerunInputs without returning seeds or archived plans to the admin API.
// The transactional restore still validates the full payload and archived seed membership.
const missingPlannedRerunInputsSql = (seedTable: string) => `case
  when change_type not in ('insert', 'update', 'delete') then false
  when dirty_stats -> 'rerunInputs' is not null then
    not (dirty_stats -> 'rerunInputs' @> '{"version":1,"complete":true}'::jsonb)
    or jsonb_typeof(dirty_stats #> '{rerunInputs,seedCount}') is distinct from 'string'
    or (dirty_stats #>> '{rerunInputs,seedCount}') is distinct from
      (select count(*)::text from ${seedTable} s where s.task_id = d.id)
  when stage_depth > 0 or nullif(predecessor_task_id, '') is not null then true
  when exists (
    select 1 from (values (dirty_stats -> 'ledgerScopeId'), (dirty_stats -> 'partialStageBudget'),
      (dirty_stats -> 'seedAllCursors')) as progress(value)
    where value not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)
  ) then true
  else not coalesce(jsonb_typeof(seed_record_ids -> 0) = 'string'
    or jsonb_path_exists(seed_record_ids, '$[*].recordIds[0]'), false)
end`;

export const buildComputedOutboxAnomalyListQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  processingLeaseMs: number,
  limit: number,
  hasRerunStorage = true
): { sql: string; bindings: unknown[] } => {
  const routedFilter = buildComputedOutboxRoutedFilter(target);
  const pauseJoin = buildComputedOutboxPauseSpaceJoin(target);
  const deadLetterTable = qualifyComputedOutboxTable(target, 'computed_update_dead_letter');
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const pauseScopeTable = qualifyComputedOutboxTable(target, 'computed_update_pause_scope');
  const normalizedLimit = Math.max(1, Math.min(2000, Math.trunc(limit)));
  const lane = buildComputedOutboxLaneFilter(target, 'd');
  const seedTable = qualifyComputedOutboxTable(target, 'computed_update_dead_letter_seed');
  // A BYODB target can be readable while its archive migrations are still running.
  // In that case all listed dead groups lack verifiable inputs. Keep stale leases visible.
  const blockedFilter = hasRerunStorage
    ? `where exists (
        select 1 from ${deadLetterTable} d
        where d.base_id = g."baseId" and d.seed_table_id = g."seedTableId"
          and ${COMPUTED_OUTBOX_ERROR_SIGNATURE_SQL} = g.signature
          ${lane.sql}
          and not exists (select 1 from ${outboxTable} pending where pending.id = d.id)
          and ${missingPlannedRerunInputsSql(seedTable)}
      )`
    : '';
  return {
    sql: `with ${routedFilter.cte},
          anomalies as (
            select
              'dead'::text as kind,
              id as "taskId",
              base_id as "baseId",
              seed_table_id as "seedTableId",
              attempts,
              max_attempts as "maxAttempts",
              left(last_error, 2000) as "lastError",
              left(trace_data #>> '{execution,statement,normalizedSql}', 4000) as "failedSql",
              left(trace_data #>> '{failure,kind}', 128) as "failureKind",
              left(trace_data #>> '{failure,phase}', 128) as "failurePhase",
              left(trace_data #>> '{execution,context,tableName}', 256) as "affectedTableName",
              ${asInstant('failed_at')} as "occurredAt"
            from ${deadLetterTable}
            where ${routedFilter.condition('base_id')}
            union all
            select
              'stale'::text as kind,
              o.id as "taskId",
              o.base_id as "baseId",
              o.seed_table_id as "seedTableId",
              o.attempts,
              o.max_attempts as "maxAttempts",
              left(o.last_error, 2000) as "lastError",
              null::text as "failedSql",
              null::text as "failureKind",
              null::text as "failurePhase",
              null::text as "affectedTableName",
              ${asInstant('coalesce(o.locked_at, o.updated_at)')} as "occurredAt"
            from ${outboxTable} as o
            ${pauseJoin.sql}
            where o.status = 'processing'
              and (o.locked_at is null or o.locked_at <= ${scheduleClock(outboxTable, 'locked_at', 'past')})
              and ${routedFilter.condition('o.base_id')}
              and not exists (
                select 1
                from ${pauseScopeTable} as cps
                where ${activePauseMatch(pauseScopeTable)}
              )
          ), page as (
            select *, count(*) over () as total,
              ${errorSignatureSql('"lastError"')} as signature
            from anomalies
            order by "occurredAt" desc, "taskId" asc
            limit ?
          ), visible_groups as (
            select distinct "baseId", "seedTableId", signature from page where kind = 'dead'
          ), blocked as materialized (
            -- Recovery selects the whole group, including rows older than the fetch cap.
            select g.* from visible_groups g ${blockedFilter}
          )
          select p.*, b.signature is not null as "groupMissingRerunInputs"
          from page p left join blocked b on p.kind = 'dead'
            and p."baseId" = b."baseId" and p."seedTableId" = b."seedTableId"
            and p.signature = b.signature
          order by p."occurredAt" desc, p."taskId" asc`,
    bindings: [
      ...routedFilter.bindings,
      ...pauseJoin.bindings,
      processingLeaseMs,
      normalizedLimit,
      ...(hasRerunStorage ? lane.bindings : []),
    ],
  };
};

export const buildComputedOutboxStaleRecoverySelectQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  taskId: string,
  processingLeaseMs: number
): { sql: string; bindings: unknown[] } => {
  const pauseJoin = buildComputedOutboxPauseSpaceJoin(target);
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const pauseScopeTable = qualifyComputedOutboxTable(target, 'computed_update_pause_scope');
  const lane = buildComputedOutboxLaneFilter(target, 'o');
  return {
    sql: `select o.base_id as "baseId"
             from ${outboxTable} as o
             ${pauseJoin.sql}
             where o.id = ?
               and o.status = 'processing'
               and (o.locked_at is null or o.locked_at <= ${scheduleClock(outboxTable, 'locked_at', 'past')})
               ${lane.sql}
               and not exists (
                 select 1
                 from ${pauseScopeTable} as cps
                 where ${activePauseMatch(pauseScopeTable)}
               )
             limit 1`,
    bindings: [...pauseJoin.bindings, taskId, processingLeaseMs, ...lane.bindings],
  };
};

export type ComputedAnomalyProbeRow = {
  sourceKind: 'active' | 'dead' | 'history';
  spaceId?: string;
  taskId: string;
  baseId: string;
  seedTableId: string;
  changeType: string;
  runId: string | null;
  status: string;
  sourceChangedAt: Date | string | null;
  progressAt: Date | string | null;
  estimatedComplexity: number | string | null;
  completedSteps: number | string | null;
  totalSteps: number | string | null;
  stageDepth: number;
  affectedTableIds: string[] | null;
  affectedFieldIds: string[] | null;
  steps: unknown;
  statementTimeouts: number | string | null;
  fullTable: boolean;
  durationMs: number | string | null;
  focusFields?: Array<string | null> | null;
};

export type ComputedAnomalyProbeCursors = { active?: string; dead?: string };
export type ComputedAnomalyFocus = {
  taskId?: string;
  /** string = exact field, null = table-level scope (no fieldId), undefined = all fields */
  fieldId?: string | null;
  changeType?: string;
};
export const COMPUTED_SLOW_BATCH_MS = 15_000;

// Match the same table/field pairs as scopes() in the detector. A task may
// mention the same field at several levels, but counts as only one batch.
const historyScopes = `lateral (
  select distinct step->>'tableId' as table_id, field_id
  from jsonb_array_elements(case when jsonb_typeof(steps) = 'array' and steps <> '[]'::jsonb
    then steps else jsonb_build_array(jsonb_build_object(
      'tableId', case when cardinality(affected_table_ids) = 1 then affected_table_ids[1] else seed_table_id end,
      'fieldIds', case when cardinality(affected_table_ids) = 1 then affected_field_ids end
    )) end) step
  left join lateral jsonb_array_elements_text(case when jsonb_typeof(step->'fieldIds') = 'array'
    then step->'fieldIds' else '[]' end) as fields(field_id) on true
  where step->>'tableId' is not null
) as scope`;

const buildScopeFilters = (
  routedCondition: string,
  tableId?: string,
  focus?: ComputedAnomalyFocus
) => {
  const scopeBindings: unknown[] = tableId ? [tableId, tableId, tableId] : [];
  const tablePredicate = tableId
    ? `and (
        seed_table_id = ? or ? = any(coalesce(affected_table_ids, ARRAY[]::text[]))
        or exists (
          select 1 from jsonb_array_elements(
            case when jsonb_typeof(steps) = 'array' then steps else '[]'::jsonb end
          ) as step where step->>'tableId' = ?
        )
      )`
    : '';
  let fieldPredicate = '';
  if (tableId && typeof focus?.fieldId === 'string') {
    fieldPredicate = `and exists (select 1 from ${historyScopes} where scope.table_id = ? and scope.field_id = ?)`;
    scopeBindings.push(tableId, focus.fieldId);
  } else if (tableId && focus?.fieldId === null) {
    fieldPredicate = `and exists (select 1 from ${historyScopes} where scope.table_id = ? and scope.field_id is null)`;
    scopeBindings.push(tableId);
  }
  const changeTypePredicate = focus?.changeType ? 'and change_type = ?' : '';
  if (focus?.changeType) scopeBindings.push(focus.changeType);
  return {
    routedScope: `${routedCondition} ${tablePredicate} ${fieldPredicate} ${changeTypePredicate}`,
    scopeBindings,
  };
};

const buildFocusTaskCte = (
  outbox: string,
  dead: string,
  history: string,
  routedScope: string,
  scopeBindings: unknown[],
  tableId?: string,
  focus?: ComputedAnomalyFocus
) => {
  if (!tableId || !focus?.taskId) return { focusTaskCte: '', focusTaskBindings: [] as unknown[] };
  const fieldClause =
    typeof focus.fieldId === 'string'
      ? 'and scope.field_id = ?'
      : focus.fieldId === null
        ? 'and scope.field_id is null'
        : '';
  return {
    focusTaskCte: `focus_task as (
        select distinct src.base_id, src.run_id, src.change_type, scope.table_id, scope.field_id
        from (
          select base_id, seed_table_id, change_type, run_id, affected_table_ids, affected_field_ids, steps
          from ${outbox}
          where id = ? and ${routedScope}
          union all
          select base_id, seed_table_id, change_type, run_id, affected_table_ids, affected_field_ids, steps
          from ${dead}
          where id = ? and ${routedScope}
          union all
          select base_id, seed_table_id, change_type, run_id, affected_table_ids, affected_field_ids, steps
          from ${history}
          where task_id = ? and ${routedScope}
        ) src
        cross join ${historyScopes}
        where src.run_id is not null and src.run_id <> ''
          and scope.table_id = ?
          ${fieldClause}
      ),`,
    focusTaskBindings: [
      focus.taskId,
      ...scopeBindings,
      focus.taskId,
      ...scopeBindings,
      focus.taskId,
      ...scopeBindings,
      tableId,
      ...(typeof focus.fieldId === 'string' ? [focus.fieldId] : []),
    ],
  };
};

const buildAnomalyFocus = (
  outbox: string,
  dead: string,
  history: string,
  routedCondition: string,
  tableId?: string,
  focus?: ComputedAnomalyFocus
) => {
  const { routedScope, scopeBindings } = buildScopeFilters(routedCondition, tableId, focus);
  const { focusTaskCte, focusTaskBindings } = buildFocusTaskCte(
    outbox,
    dead,
    history,
    routedScope,
    scopeBindings,
    tableId,
    focus
  );
  const hasFocusTask = Boolean(tableId && focus?.taskId);
  const pendingPriority = (alias: string) =>
    hasFocusTask
      ? `(${alias}.id = ?) desc,
          exists (
            select 1 from ${historyScopes}
            join focus_task ft
              on ft.base_id = ${alias}.base_id
             and ft.run_id = ${alias}.run_id
             and ft.change_type = ${alias}.change_type
             and ft.table_id = scope.table_id
             and ft.field_id is not distinct from scope.field_id
          ) desc,`
      : '';
  const historyPriority = hasFocusTask
    ? `(
        h.task_id = ?
        or exists (
          select 1 from ${historyScopes}
          join focus_task ft
            on ft.base_id = h.base_id
           and ft.change_type = h.change_type
           and ft.table_id = scope.table_id
           and ft.field_id is not distinct from scope.field_id
        )
      ) desc,`
    : '';
  const focusFieldsExpr = hasFocusTask
    ? `(
        select jsonb_agg(distinct ft.field_id)
        from ${historyScopes}
        join focus_task ft
          on ft.base_id = evidence.base_id
         and ft.run_id = evidence.run_id
         and ft.change_type = evidence.change_type
         and ft.table_id = scope.table_id
         and ft.field_id is not distinct from scope.field_id
      ) as focus_fields`
    : 'null::jsonb as focus_fields';

  return {
    routedScope,
    scopeBindings,
    focusTaskCte,
    focusTaskBindings,
    pendingPriority,
    historyPriority,
    focusFieldsExpr,
    hasFocusTask,
  };
};

/** Bounded evidence query used by both the admin reader and proactive monitor. */
export const buildComputedAnomaliesQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  tableId?: string,
  limit = 500,
  cursors?: ComputedAnomalyProbeCursors,
  focus?: ComputedAnomalyFocus
): { sql: string; bindings: unknown[] } => {
  const routed = buildComputedOutboxRoutedFilter(target);
  const outbox = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const dead = qualifyComputedOutboxTable(target, 'computed_update_dead_letter');
  const history = qualifyComputedOutboxTable(target, 'computed_update_run_history');
  // Active and dead tasks page by primary key. History stays newest first so
  // that an intervening fast batch cannot disappear from a slow-batch streak.
  const capped = Math.max(1, Math.min(cursors ? 501 : 500, Math.trunc(limit)));
  const activeCursor = cursors?.active ? 'and id > ?' : '';
  const deadCursor = cursors?.dead ? 'and id > ?' : '';
  const {
    routedScope,
    scopeBindings,
    focusTaskCte,
    focusTaskBindings,
    pendingPriority,
    historyPriority,
    focusFieldsExpr,
    hasFocusTask,
  } = buildAnomalyFocus(outbox, dead, history, routed.condition('base_id'), tableId, focus);
  // Keep customer filter values, before images, record cursors, and failure text
  // on the database side. Branches share the same projected columns and limits.
  const evidence = `base_id, seed_table_id, change_type, run_id, ${asInstant('source_changed_at')} as source_changed_at,
    estimated_complexity, run_completed_steps_before as completed_steps,
    run_total_steps as total_steps, stage_depth, affected_table_ids, affected_field_ids,
    (select jsonb_agg(jsonb_build_object('tableId', s->'tableId', 'fieldIds', s->'fieldIds'))
       from jsonb_array_elements(case when jsonb_typeof(steps) = 'array' then steps else '[]'::jsonb end) s
       where s->>'tableId' is not null) as steps`;
  const allTargets = `change_type = 'field-backfill'
    or edges @> '[{"propagationMode":"allTargetRecords"}]'::jsonb`;
  const pendingEvidence = `id as task_id, ${evidence},
    case when dirty_stats->>'opsStatementTimeouts' ~ '^[0-9]{1,9}$'
      then least((dirty_stats->>'opsStatementTimeouts')::integer, 1000)
      when last_error ~* 'statement timeout|statement_timeout' then 1
      else 0 end as statement_timeouts,
    (${allTargets} or dirty_stats->'seedAllTableIds'->0 is not null
      or (jsonb_typeof(dirty_stats->'seedAllCursors') = 'object'
        and dirty_stats->'seedAllCursors' <> '{}'::jsonb)
      or dirty_stats @> '{"fullTable":true}'::jsonb) as full_table,
    null::integer as duration_ms`;
  const recent = `completed_at >= ${scheduleClock(history, 'completed_at', 'recent')}
          and outcome = 'succeeded' and ${routedScope}`;
  // Only expand scopes when the newest sample filled up. Rank fast and slow
  // batches together so a fast completion breaks the streak. Supplement only
  // missing task/field pairs, never the other fields sharing a slow plan.
  return {
    sql: `with ${routed.cte},
      ${focusTaskCte}
      active as (
        select 'active'::text as source_kind, status, ${asInstant('created_at')} as progress_at, ${pendingEvidence}
        from ${outbox} o
        where status in ('pending', 'processing') and ${routedScope} ${activeCursor}
        order by ${pendingPriority('o')} ${cursors ? 'o.id' : 'coalesce(o.source_changed_at, o.created_at), o.id'} limit ?
      ),
      dead_letters as (
        select 'dead'::text as source_kind, 'dead'::text as status, ${asInstant('failed_at')} as progress_at, ${pendingEvidence}
        from ${dead} d
        where ${routedScope} ${deadCursor}
        order by ${pendingPriority('d')} ${cursors ? 'd.id' : 'd.failed_at desc, d.id'} limit ?
      ),
      history_rows as (
        select 'history'::text as source_kind, outcome as status, ${asInstant('completed_at')} as progress_at,
          task_id, ${evidence}, 0 as statement_timeouts, (${allTargets}) as full_table, duration_ms
        from ${history} h
        where ${recent}
        order by ${historyPriority} completed_at desc, task_id limit ?
      ),
      slow_groups as (
        select base_id, table_id, field_id, change_type, array_agg(task_id) as tasks
        from (
          select base_id, scope.*, change_type, task_id, duration_ms,
            row_number() over (partition by base_id, table_id, field_id, change_type
              order by completed_at desc, task_id) as batch
          from ${history} cross join ${historyScopes}
          where exists (select 1 from history_rows offset ?) and ${recent}
            and (base_id, change_type) in (
              select base_id, change_type from ${history}
              where completed_at >= ${scheduleClock(history, 'completed_at', 'recent')}
                and outcome = 'succeeded' and duration_ms > ${COMPUTED_SLOW_BATCH_MS}
              group by base_id, change_type having count(*) >= 3
            )
        ) ranked
        where batch <= 3
        group by base_id, table_id, field_id, change_type
        having count(*) = 3 and min(duration_ms) > ${COMPUTED_SLOW_BATCH_MS}
        order by base_id, table_id, field_id, change_type limit ?
      ),
      extra_history as (
        select 'history', h.outcome, ${asInstant('h.completed_at')}, h.task_id, h.base_id, h.seed_table_id,
          h.change_type, h.run_id, ${asInstant('h.source_changed_at')}, h.estimated_complexity,
          h.run_completed_steps_before, h.run_total_steps, h.stage_depth, h.affected_table_ids,
          h.affected_field_ids, jsonb_build_array(jsonb_build_object('tableId', g.table_id,
            'fieldIds', case when g.field_id is not null then array[g.field_id] end)),
          0, (h.change_type = 'field-backfill' or h.edges @> '[{"propagationMode":"allTargetRecords"}]'::jsonb), h.duration_ms
        from slow_groups g cross join lateral unnest(g.tasks) as t(id)
        join ${history} h on h.task_id = t.id
        where not exists (select 1 from history_rows r where r.task_id = t.id)
      )
      select evidence.*, base_scope.space_id, ${focusFieldsExpr} from (
        select * from active union all select * from dead_letters union all select * from history_rows
        union all select * from extra_history
      ) evidence
      left join ${target.storage === 'default' ? '"base" base_scope on base_scope.id' : 'routable base_scope on base_scope.base_id'} = evidence.base_id
      ${cursors ? "order by evidence.source_kind, case when source_kind = 'history' then progress_at end desc, evidence.task_id" : ''}`,
    bindings: [
      ...routed.bindings,
      ...focusTaskBindings,
      ...scopeBindings,
      ...(cursors?.active ? [cursors.active] : []),
      ...(hasFocusTask ? [focus!.taskId] : []),
      capped,
      ...scopeBindings,
      ...(cursors?.dead ? [cursors.dead] : []),
      ...(hasFocusTask ? [focus!.taskId] : []),
      capped,
      ...scopeBindings,
      ...(hasFocusTask ? [focus!.taskId] : []),
      capped,
      capped - 1,
      ...scopeBindings,
      capped,
    ],
  };
};

export type ComputedOutboxWakeupCandidateQueryOptions = {
  /** Limit reconciliation to work that can be claimed now. */
  actionableOnly?: boolean;
};

export const buildComputedOutboxActivePauseExclusion = (
  target: ComputedOutboxWakeupCandidateQueryTarget
): { sql: string; bindings: unknown[] } => {
  const pauseSpaceJoin = buildComputedOutboxPauseSpaceJoin(target);
  const pauseScopeTable = qualifyComputedOutboxTable(target, 'computed_update_pause_scope');
  return {
    sql: `not exists (
      select 1
      from ${pauseScopeTable} as cps
      ${pauseSpaceJoin.sql}
      where ${activePauseMatch(pauseScopeTable)}
    )`,
    bindings: pauseSpaceJoin.bindings,
  };
};

/**
 * Must stay equivalent to normalizeComputedOutboxErrorSignature.
 * Digit runs are collapsed so volatile numeric identifiers do not split one
 * root cause into hundreds of single-task groups.
 */
const errorSignatureSql = (column: string) =>
  `regexp_replace(left(coalesce(${column}, ''), 500), '[0-9]+', '#', 'g')`;
export const COMPUTED_OUTBOX_ERROR_SIGNATURE_SQL = errorSignatureSql('last_error');

/**
 * Ledger entries whose base no longer routes to this storage target are
 * orphans: replaying them would run computations against a database that is no
 * longer authoritative for that base (e.g. after a BYODB migration, or once the
 * base is deleted). Both the anomaly list and the monitoring counts must apply
 * this filter so the admin badge and the list report the same population.
 *
 * Default storage treats any mode=byodb binding as routed away, including
 * disabled/unready connections (absent from the queryable inventory) and
 * deleted bases that still appear in ready BYODB target mappings. Requiring
 * connection.status=ready here left those leftovers in overview.anomalyGroups
 * while the list hid them.
 */
export const buildComputedOutboxRoutedFilter = (
  target: ComputedOutboxWakeupCandidateQueryTarget
): { cte: string; condition: (column: string) => string; bindings: unknown[] } => {
  if (target.storage === 'byodb') {
    const baseSpaceMapping = target.baseSpaceMapping ?? [];
    return {
      cte: `routable as (
          select rb.base_id, rb.space_id
          from jsonb_to_recordset(?::jsonb) as rb(base_id text, space_id text)
        )`,
      condition: (column: string) => `${column} in (select base_id from routable)`,
      bindings: [
        JSON.stringify(
          baseSpaceMapping.map(({ baseId, spaceId }) => ({
            base_id: baseId,
            space_id: spaceId,
          }))
        ),
      ],
    };
  }
  return {
    cte: `routed_away as (
        select bb."id" as base_id
        from space_data_db_binding as sdb
        join "base" as bb on bb.space_id = sdb.space_id
        where sdb.mode = 'byodb'
      )`,
    condition: (column: string) => `${column} not in (select base_id from routed_away)`,
    bindings: [],
  };
};

/**
 * The default storage claims tasks with the shared (meta) database as its data
 * plane. A space bound to an external data database only has an orphaned
 * pre-switch copy there, so its tasks must never be redriven on this storage —
 * the claim side fences them out and publishing wakeups for them only churns.
 */
export const buildComputedOutboxForeignBindingExclusion = (
  target: ComputedOutboxWakeupCandidateQueryTarget
): string =>
  target.storage === 'default'
    ? `and not exists (
        select 1
        from "base" as fbb
        join "space_data_db_binding" as sdb on sdb."space_id" = fbb."space_id"
        where fbb."id" = o.base_id
          and sdb."mode" <> 'default'
      )`
    : '';

/**
 * Pull orphaned pause-deferred rows back to due. pauseScope batch-rewrites the
 * next_run_at of every matching due pending task to the lease's resumeAt (up to
 * 2h out); restore relies on the pausing scope's own resume/release firing with
 * a matching scope condition. A row deferred by one scope but restored by none
 * ends up future-dated with no active pause covering it — a state no other
 * mechanism produces (failure backoff caps at 5min), invisible to the claim
 * scan and the redrive sweep alike (both key on next_run_at <= now()), so the
 * cascade silently never finishes (T6648). The threshold keeps legitimate
 * failure-backoff schedules out of scope.
 */
export const buildComputedOutboxOrphanedDeferralRestoreQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  orphanedDeferralThresholdMs: number
): { sql: string; bindings: unknown[] } => {
  const pauseExclusion = buildComputedOutboxActivePauseExclusion(target);
  const foreignBindingExclusion = buildComputedOutboxForeignBindingExclusion(target);
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const lane = buildComputedOutboxLaneFilter(target, 'o');
  const now = scheduleClock(outboxTable, 'next_run_at');
  return {
    sql: `update ${outboxTable} as o
      set next_run_at = ${now}, updated_at = ${now}
      where o.status = 'pending'
        and o.next_run_at > ${scheduleClock(outboxTable, 'next_run_at', 'future')}
        and ${pauseExclusion.sql}
        ${foreignBindingExclusion}
        ${lane.sql}`,
    bindings: [orphanedDeferralThresholdMs, ...pauseExclusion.bindings, ...lane.bindings],
  };
};

/**
 * One maintenance target's ledger snapshot for the admin page and the health
 * probe. Every claimable or blocking count is restricted to rows whose base
 * still routes to this storage (`routed`): a leftover row for a base that moved
 * to another data database can never be claimed or republished here
 * (see buildComputedOutboxForeignBindingExclusion), so counting it as due pins
 * `oldest_due_age` indefinitely and keeps `overdue_pending` firing with nothing
 * to drain. Dead and stale already report the routed population only; the
 * actionable counts must match them instead of reporting work this target
 * cannot do.
 */
export const buildComputedOutboxMaintenanceSnapshotQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  processingLeaseMs: number
): { sql: string; bindings: unknown[] } => {
  const pauseExclusion = buildComputedOutboxActivePauseExclusion(target);
  const routedFilter = buildComputedOutboxRoutedFilter(target);
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const deadLetterTable = qualifyComputedOutboxTable(target, 'computed_update_dead_letter');
  const pauseScopeTable = qualifyComputedOutboxTable(target, 'computed_update_pause_scope');
  const now = scheduleClock(outboxTable, 'next_run_at');
  return {
    sql: `with ${routedFilter.cte},
        outbox_state as (
          select o.*,
            ${pauseExclusion.sql} as actionable,
            (${routedFilter.condition('o.base_id')}) as routed
          from ${outboxTable} as o
        )
      select
        count(*) filter (
          where status = 'pending' and next_run_at <= ${now} and actionable and routed
        ) as due_pending,
        count(*) filter (
          where status = 'pending' and next_run_at > ${now} and actionable and routed
        ) as scheduled_pending,
        count(*) filter (
          where status = 'pending' and not actionable and routed
        ) as paused_pending,
        count(*) filter (
          where status = 'processing'
            and locked_at is not null
            and locked_at > ${scheduleClock(outboxTable, 'locked_at', 'past')}
            and routed
        ) as active_processing,
        count(*) filter (
          where status = 'processing'
            and actionable
            and routed
            and (locked_at is null or locked_at <= ${scheduleClock(outboxTable, 'locked_at', 'past')})
        ) as stale_processing,
        coalesce(
          extract(epoch from (${now} - min(next_run_at) filter (
            where status = 'pending' and next_run_at <= ${now} and actionable and routed
          ))) * 1000,
          0
        ) as oldest_due_age_ms,
        coalesce(
          extract(epoch from (${now} - min(created_at) filter (
            where status = 'pending' and not actionable and routed
          ))) * 1000,
          0
        ) as oldest_paused_age_ms,
        (
          select count(*)
          from ${pauseScopeTable}
          where resume_at is null or resume_at > ${scheduleClock(pauseScopeTable, 'resume_at')}
        ) as active_pause_scope_count,
        (
          select count(*)
          from ${deadLetterTable}
          where ${routedFilter.condition('base_id')}
        ) as dead,
        (
          select count(*)
          from (
            select 1
            from ${deadLetterTable}
            where ${routedFilter.condition('base_id')}
            group by base_id, seed_table_id, ${COMPUTED_OUTBOX_ERROR_SIGNATURE_SQL}
          ) dead_groups
        ) as dead_groups,
        (
          select count(*)
          from (
            select 1
            from outbox_state
            where status = 'processing'
              and actionable
              and routed
              and (locked_at is null or locked_at <= ${scheduleClock(outboxTable, 'locked_at', 'past')})
            group by base_id, seed_table_id, ${COMPUTED_OUTBOX_ERROR_SIGNATURE_SQL}
          ) stale_groups
        ) as stale_groups
      from outbox_state`,
    bindings: [
      ...routedFilter.bindings,
      ...pauseExclusion.bindings,
      processingLeaseMs,
      processingLeaseMs,
      processingLeaseMs,
    ],
  };
};

/**
 * Per-base pending capacity probe (T8159). "Pending capacity" counts every
 * non-paused, still-routed `status = 'pending'` row for a base, whether already
 * due or scheduled for later. Processing rows, dead letters and rows routed to
 * another storage are not capacity: raising throughput cannot consume them.
 *
 * The page is a keyset over `base_id` (not a pending-desc top-N), because a
 * top-N permanently hides the (N+1)th over-threshold base. `afterBaseId` is an
 * exclusive cursor; the statement reads one row past the bound so the caller can
 * report truncation and derive the next cursor without a second query.
 *
 * With `limit = N` the caller may treat every returned base plus every omitted
 * base in `(afterBaseId, lastReturnedBaseId]` as proven scanned. Nothing beyond
 * that interval is proven on a truncated page.
 *
 * The page order and cursor are C-collated so they match the monitor's JS
 * code-unit comparisons even when the `base_id` column uses a locale or ICU
 * collation. Without it a mixed-case id can sort outside the range the monitor
 * believes it scanned.
 */
export type ComputedOutboxBasePendingCapacityPageRequest = {
  threshold: number;
  limit: number;
  /** Exclusive lower bound; omit to start from the lowest base id. */
  afterBaseId?: string;
};

export const buildComputedOutboxBasePendingCapacityQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  request: ComputedOutboxBasePendingCapacityPageRequest
): { sql: string; bindings: unknown[] } => {
  const pauseExclusion = buildComputedOutboxActivePauseExclusion(target);
  const routedFilter = buildComputedOutboxRoutedFilter(target);
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const threshold = normalizeBasePendingCapacityThreshold(request.threshold);
  const limit = normalizeBasePendingCapacityQueryLimit(request.limit);
  const afterClause = request.afterBaseId ? 'and base_id > ?' : '';
  const bindings: unknown[] = [
    ...routedFilter.bindings,
    ...pauseExclusion.bindings,
    ...(request.afterBaseId ? [request.afterBaseId] : []),
    threshold,
    limit + 1,
  ];
  return {
    sql: `with ${routedFilter.cte},
        pending_capacity as (
         select o.base_id collate "C" as base_id, o.seed_table_id, o.affected_table_ids, o.status,
            ${pauseExclusion.sql} as actionable,
            (${routedFilter.condition('o.base_id')}) as routed
          from ${outboxTable} as o
          where o.status = 'pending'
        )
      select base_id as "baseId", count(*)::int as pending
      from pending_capacity
      where actionable and routed ${afterClause}
      group by base_id
      having count(*) >= ?
      order by base_id asc
      limit ?`,
    bindings,
  };
};

/**
 * Turns raw keyset rows (`limit + 1` requested) into one page. Pure and shared so
 * SQL normalization, the manager slice and `truncated` cannot diverge.
 */
export const assembleComputedOutboxBasePendingCapacityPage = (
  rows: ReadonlyArray<{ baseId: string; pending: number }>,
  request: ComputedOutboxBasePendingCapacityPageRequest
): {
  threshold: number;
  limit: number;
  afterBaseId?: string;
  scannedThroughBaseId?: string;
  scannedToEnd: boolean;
  bases: ReadonlyArray<{ baseId: string; pending: number }>;
  nextBaseId?: string;
  truncated: boolean;
} => {
  const threshold = normalizeBasePendingCapacityThreshold(request.threshold);
  const limit = normalizeBasePendingCapacityQueryLimit(request.limit);
  const truncated = rows.length > limit;
  const bases = rows.slice(0, limit);
  const scannedThroughBaseId = bases.at(-1)?.baseId;
  return {
    threshold,
    limit,
    afterBaseId: request.afterBaseId,
    scannedThroughBaseId,
    scannedToEnd: !truncated,
    bases,
    nextBaseId: truncated ? scannedThroughBaseId : undefined,
    truncated,
  };
};

export const buildComputedOutboxWakeupCandidatesQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  processingLeaseMs: number,
  batchSize: number,
  afterId?: string,
  options: ComputedOutboxWakeupCandidateQueryOptions = {}
): { sql: string; bindings: unknown[] } => {
  const pauseExclusion = buildComputedOutboxActivePauseExclusion(target);
  const foreignBindingExclusion = buildComputedOutboxForeignBindingExclusion(target);
  const outboxTable = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const lane = buildComputedOutboxLaneFilter(target, 'o');
  const bindings: unknown[] = [...pauseExclusion.bindings, ...lane.bindings];
  const actionableClause = options.actionableOnly
    ? `and (
        (o.status = 'pending' and o.next_run_at <= ${scheduleClock(outboxTable, 'next_run_at')})
        or (
          o.status = 'processing'
          and (o.locked_at is null or o.locked_at <= ${scheduleClock(outboxTable, 'locked_at', 'past')})
        )
      )`
    : '';
  if (options.actionableOnly) bindings.push(processingLeaseMs);
  const afterClause = afterId ? 'and o.id > ?' : '';
  if (afterId) bindings.push(afterId);
  bindings.push(Math.max(1, Math.trunc(batchSize)));

  return {
    sql: `select
        o.id as "taskId",
        o.base_id as "baseId",
        o.status,
        ${asInstant('o.next_run_at')} as "nextRunAt",
        ${asInstant('o.locked_at')} as "lockedAt",
        o.attempts,
        ${asInstant('o.updated_at')} as "updatedAt"
      from ${outboxTable} as o
      where o.status in ('pending', 'processing')
        and ${pauseExclusion.sql}
        ${foreignBindingExclusion}
        ${lane.sql}
        ${actionableClause}
        ${afterClause}
      order by o.id asc
      limit ?`,
    bindings,
  };
};

export type ComputedOutboxDeadLetterBatchSelection = {
  baseId: string;
  seedTableId: string;
  errorSignature: string;
};

export { normalizeComputedOutboxErrorSignature };

export const buildComputedOutboxDeadLetterBatchSelectionQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  selection: ComputedOutboxDeadLetterBatchSelection
): { sql: string; bindings: unknown[] } => {
  const lane = buildComputedOutboxLaneFilter(target, '');
  return {
    // Lock ids first; payloads are fetched per bounded insert chunk.
    sql: `select id as "taskId"
      from ${qualifyComputedOutboxTable(target, 'computed_update_dead_letter')}
      where base_id = ?
        and seed_table_id = ?
        and ${COMPUTED_OUTBOX_ERROR_SIGNATURE_SQL} = ?
        ${lane.sql}
      order by failed_at asc, id asc
      for update`,
    bindings: [
      selection.baseId,
      selection.seedTableId,
      normalizeComputedOutboxErrorSignature(selection.errorSignature),
      ...lane.bindings,
    ],
  };
};

/**
 * Normalized lineage projection over the three computed-update ledgers (T6908):
 * live outbox rows, dead letters, and the run-history completion ledger. Every
 * arm emits the same column list so lookups and run-chain scans can UNION them.
 */
const buildComputedOutboxLineageLedgerSelect = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  table: 'computed_update_outbox' | 'computed_update_dead_letter',
  whereSql: string
): string => {
  const isDead = table === 'computed_update_dead_letter';
  const qualified = qualifyComputedOutboxTable(target, table);
  const seedTable = qualifyComputedOutboxTable(target, 'computed_update_outbox_seed');
  const inlineSeedCount = `(case
      when jsonb_typeof(t.seed_record_ids) = 'array' then (
        select coalesce(sum(jsonb_array_length(g->'recordIds')), 0)::int
        from jsonb_array_elements(t.seed_record_ids) as g
      )
      else 0
    end)`;
  const seedRecordCount = isDead
    ? inlineSeedCount
    : `${inlineSeedCount} + (select count(*)::int from ${seedTable} as s where s.task_id = t.id)`;
  return `select
      '${isDead ? 'dead' : 'live'}'::text as "source",
      t.id as "taskId",
      t.base_id as "baseId",
      t.seed_table_id as "seedTableId",
      t.change_type as "changeType",
      t.run_id as "runId",
      t.origin_run_ids as "originRunIds",
      ${isDead ? `'dead'::text` : 't.status'} as "status",
      coalesce(t.stage_depth, 0) as "stageDepth",
      t.predecessor_task_id as "predecessorTaskId",
      t.attempts,
      t.estimated_complexity as "estimatedComplexity",
      t.run_total_steps as "runTotalSteps",
      t.run_completed_steps_before as "runCompletedStepsBefore",
      t.sync_max_level as "syncMaxLevel",
      case
        when jsonb_typeof(t.dirty_stats) = 'object'
         and jsonb_typeof(t.dirty_stats->'sourceFieldIds') = 'array'
        then coalesce((
          select array_agg(elem)
          from jsonb_array_elements_text(t.dirty_stats->'sourceFieldIds') as e(elem)
        ), '{}'::text[])
        else '{}'::text[]
      end as "sourceFieldIds",
      ${seedRecordCount} as "seedRecordCount",
      t.affected_table_ids as "affectedTableIds",
      t.affected_field_ids as "affectedFieldIds",
      ${asInstant('t.source_changed_at')} as "sourceChangedAt",
      ${asInstant('t.created_at')} as "enqueuedAt",
      ${asInstant('t.locked_at')} as "startedAt",
      null::timestamptz as "completedAt",
      ${isDead ? asInstant('t.failed_at') : 'null::timestamptz'} as "failedAt",
      null::int as "durationMs",
      left(t.last_error, 2000) as "lastError",
      t.steps,
      t.edges
    from ${qualified} as t
    where ${whereSql}`;
};

export type ComputedCostHistoryRow = {
  baseId: string;
  runId: string;
  predecessorBaseId?: string | null;
  originRunIds?: string[] | null;
  rootRows: number | null;
  sourceMs: number | null;
  completedMs: number;
  unfinished: boolean;
  /** Queue evidence may be missing even when no unfinished member was found. */
  lineageIncomplete?: boolean;
  steps: unknown;
  edges: unknown;
};

const COST_HISTORY_COLUMN_LIMIT_BYTES = 64 * 1024;
const COST_HISTORY_STORED_BUDGET_BYTES = 8 * 1024 * 1024;
const COST_HISTORY_PAYLOAD_BUDGET_BYTES = 4 * 1024 * 1024;
const COST_HISTORY_ORIGIN_LIMIT = 64;
const COST_HISTORY_ORIGIN_LIMIT_BYTES = 4 * 1024;
const COST_HISTORY_QUEUE_ROWS_PER_BASE = 1_024;
const COST_HISTORY_QUEUE_ROW_BUDGET = 16_384;

const boundedCostOrigins = `case
  when pg_column_size(origin_run_ids) > ${COST_HISTORY_ORIGIN_LIMIT_BYTES} then null
  when cardinality(origin_run_ids) > ${COST_HISTORY_ORIGIN_LIMIT} then null
  when octet_length(origin_run_ids::text) > ${COST_HISTORY_ORIGIN_LIMIT_BYTES} then null
  else coalesce(origin_run_ids, '{}'::text[])
end`;

// Project only the field graph. Conditions can contain user values and must
// never be copied to the admin snapshot, logs or the notification cache.
export const buildComputedCostHistoryQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  windowMs: number,
  limit: number
) => {
  const route = buildComputedOutboxRoutedFilter(target);
  const history = qualifyComputedOutboxTable(target, 'computed_update_run_history');
  const pending = qualifyComputedOutboxTable(target, 'computed_update_outbox');
  const dead = qualifyComputedOutboxTable(target, 'computed_update_dead_letter');
  // The stored-size budget avoids opening TOAST values deeper in the sample.
  // The separate wire-size budget accounts for JSON expansion after decompression.
  // Keep the ledger rows so omitted payloads are visible as a partial sample.
  // Share the queue budget across sampled bases, with one overflow sentinel per base.
  // When a base overflows, its lineage is incomplete regardless of any direct run matches.
  return {
    sql: `with ${route.cte}, recent as materialized (
      select base_id, run_id, task_id, steps, edges, source_changed_at, completed_at,
        change_type, seed_table_id, affected_field_ids, predecessor_task_id, stage_depth,
        ${boundedCostOrigins} as origin_run_ids,
        case when stage_depth = 0 and predecessor_task_id is null and seed_record_count > 0
          then seed_record_count end as root_rows
      from ${history} h
      where completed_at >= ${scheduleClock(history, 'completed_at', 'past')}
        and ${route.condition('h.base_id')}
      order by completed_at desc, task_id desc limit ?
    ), backfill_parents as (
      -- Exclude the overflow sentinel: its own predecessors are outside the sample.
      select task_id, base_id, run_id, change_type from recent
      order by completed_at desc, task_id desc limit ?
    ), backfill_runs as (
      select run_id, least(${COST_HISTORY_QUEUE_ROWS_PER_BASE},
        ${COST_HISTORY_QUEUE_ROW_BUDGET} / count(*) over ()) as probe_limit
      from (select distinct run_id from recent where change_type = 'field-backfill') r
    ), successors as materialized (
      -- A backfill can continue on a base with no recent history of its own.
      -- Probe the run_id index, then require an explicit edge to a sampled task.
      select r.run_id, q.base_id, q.predecessor_task_id,
        count(*) over (partition by r.run_id) > r.probe_limit as overflow
      from backfill_runs r
      cross join lateral (
        select base_id, predecessor_task_id from ${pending} where run_id = r.run_id
        union all
        select base_id, predecessor_task_id from ${dead} where run_id = r.run_id
        limit (r.probe_limit + 1)
      ) q
    ), open_predecessors as (
      select distinct run_id, predecessor_task_id from successors
      where predecessor_task_id is not null and ${route.condition('base_id')}
    ), sampled_bases as (
      select base_id, least(${COST_HISTORY_QUEUE_ROWS_PER_BASE},
        greatest(1, ${COST_HISTORY_QUEUE_ROW_BUDGET} / count(*) over ())) as queue_limit
      from (select distinct base_id from recent) b
    ), queue_rows as materialized (
      select b.base_id, b.queue_limit, q.run_id, q.origin_run_ids
      from sampled_bases b
      cross join lateral (
        select run_id, origin_run_ids from ${pending} where base_id = b.base_id
        union all
        select run_id, origin_run_ids from ${dead} where base_id = b.base_id
        limit (b.queue_limit + 1)
      ) q
    ), overflow_bases as materialized (
      select base_id from queue_rows group by base_id, queue_limit
      having count(*) > queue_limit
    ), queue_origins as materialized (
      select q.base_id, q.run_id, ${boundedCostOrigins} as origin_run_ids
      from queue_rows q
      where not exists (select 1 from overflow_bases o where o.base_id = q.base_id)
    ), incomplete_bases as (
      select base_id from overflow_bases
      union
      select base_id from queue_origins where origin_run_ids is null
    ), sampled_runs as materialized (
      select r.task_id, r.base_id, member.run_id from recent r
      cross join lateral unnest(array_prepend(r.run_id, r.origin_run_ids)) as member(run_id)
      where not exists (select 1 from overflow_bases o where o.base_id = r.base_id)
    ), sampled_members as materialized (
      select distinct base_id, run_id from sampled_runs
    ), unfinished_members as (
      select distinct q.base_id, member.run_id
      from queue_origins q
      cross join lateral (
        select q.run_id
        union all
        select unnest(q.origin_run_ids)
      ) member
      join sampled_members s on s.base_id = q.base_id and s.run_id = member.run_id
    ), unfinished_tasks as (
      select distinct s.task_id
      from sampled_runs s join unfinished_members u using (base_id, run_id)
    ), stored as (
      select task_id, completed_at, steps, edges, steps_stored, edges_stored,
        change_type, seed_table_id, affected_field_ids, sum(
        case when steps_stored <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then steps_stored else 0 end
        + case when edges_stored <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then edges_stored else 0 end
      ) over (order by completed_at desc, task_id desc rows unbounded preceding) as bytes
      from (
        select task_id, completed_at, steps, edges, change_type, seed_table_id, affected_field_ids,
          pg_column_size(steps) as steps_stored, pg_column_size(edges) as edges_stored
        from recent
      ) r
    ), payloads as materialized (
      select task_id, completed_at,
        case when bytes <= ${COST_HISTORY_STORED_BUDGET_BYTES}
          and steps_stored <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then
            case
              -- Older workers stored backfill identity but no field measurements.
              -- Reuse the missing-step path and subject the projection to the wire budget.
              when change_type = 'field-backfill' and steps = '[]'::jsonb then
                case when pg_column_size(affected_field_ids) <= ${COST_HISTORY_COLUMN_LIMIT_BYTES}
                  and cardinality(affected_field_ids) between 1 and ${COST_HISTORY_COLUMN_LIMIT_BYTES / 16}
                  then jsonb_build_array(jsonb_build_object(
                    'tableId', seed_table_id, 'fieldIds', affected_field_ids)) end
              when jsonb_typeof(steps) = 'array' then steps end
        end as steps,
        case when bytes <= ${COST_HISTORY_STORED_BUDGET_BYTES}
          and edges_stored <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then
            case when jsonb_typeof(edges) = 'array'
              and octet_length(edges::text) <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then (
              select coalesce(jsonb_agg(jsonb_build_array(
                coalesce(e->'propagationSourceFieldIds', e->'fromFieldId'),
                coalesce(e->'propagationTargetFieldIds', e->'toFieldId')
              )), '[]'::jsonb)
              from jsonb_array_elements(edges) e
            ) end
        end as edges
      from stored
    ), sizes as materialized (
      select task_id, completed_at,
        octet_length(steps::text) as steps_bytes, octet_length(edges::text) as edges_bytes
      from payloads
    ), budgeted as (
      select task_id, steps_bytes, edges_bytes, sum(
        case when steps_bytes <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then steps_bytes else 0 end
        + case when edges_bytes <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then edges_bytes else 0 end
      ) over (order by completed_at desc, task_id desc rows unbounded preceding) as bytes
      from sizes
    )
    select r.base_id as "baseId", r.run_id as "runId", r.origin_run_ids as "originRunIds",
      r.root_rows as "rootRows",
      (extract(epoch from r.source_changed_at) * 1000)::float8 as "sourceMs",
      (extract(epoch from r.completed_at) * 1000)::float8 as "completedMs",
      parent.base_id as "predecessorBaseId",
      (r.origin_run_ids is null or u.task_id is not null or child.predecessor_task_id is not null)
        as unfinished,
      (i.base_id is not null or (r.change_type is not distinct from 'field-backfill' and (
        -- Depth-zero dependent repairs have their own run and clock, even with a gate task.
        (r.stage_depth > 0 and parent.task_id is null)
        or r.run_id in (select run_id from successors where overflow)
      ))) as "lineageIncomplete",
      case when b.bytes <= ${COST_HISTORY_PAYLOAD_BUDGET_BYTES}
        and b.steps_bytes <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then p.steps end as steps,
      case when b.bytes <= ${COST_HISTORY_PAYLOAD_BUDGET_BYTES}
        and b.edges_bytes <= ${COST_HISTORY_COLUMN_LIMIT_BYTES} then p.edges end as edges
    from recent r
    join payloads p using (task_id)
    join budgeted b using (task_id)
    left join unfinished_tasks u using (task_id)
    left join incomplete_bases i on i.base_id = r.base_id
    left join backfill_parents parent on r.change_type = 'field-backfill' and r.stage_depth > 0
      and parent.change_type = 'field-backfill' and parent.task_id = r.predecessor_task_id
      and parent.run_id = r.run_id
    left join open_predecessors child on child.predecessor_task_id = r.task_id
      and child.run_id = r.run_id and r.change_type = 'field-backfill'
    order by r.completed_at desc, r.task_id desc`,
    bindings: [...route.bindings, windowMs, limit + 1, limit],
  };
};

const buildComputedOutboxLineageHistorySelect = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  whereSql: string
): string => {
  const qualified = qualifyComputedOutboxTable(target, 'computed_update_run_history');
  return `select
      'history'::text as "source",
      t.task_id as "taskId",
      t.base_id as "baseId",
      t.seed_table_id as "seedTableId",
      t.change_type as "changeType",
      t.run_id as "runId",
      t.origin_run_ids as "originRunIds",
      'succeeded'::text as "status",
      coalesce(t.stage_depth, 0) as "stageDepth",
      t.predecessor_task_id as "predecessorTaskId",
      t.attempts,
      t.estimated_complexity as "estimatedComplexity",
      t.run_total_steps as "runTotalSteps",
      t.run_completed_steps_before as "runCompletedStepsBefore",
      t.sync_max_level as "syncMaxLevel",
      t.source_field_ids as "sourceFieldIds",
      t.seed_record_count as "seedRecordCount",
      t.affected_table_ids as "affectedTableIds",
      t.affected_field_ids as "affectedFieldIds",
      ${asInstant('t.source_changed_at')} as "sourceChangedAt",
      ${asInstant('t.enqueued_at')} as "enqueuedAt",
      ${asInstant('t.started_at')} as "startedAt",
      ${asInstant('t.completed_at')} as "completedAt",
      null::timestamptz as "failedAt",
      t.duration_ms as "durationMs",
      null::text as "lastError",
      t.steps,
      t.edges
    from ${qualified} as t
    where ${whereSql}`;
};

export const buildComputedOutboxRunHistoryExistsQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget
): { sql: string; bindings: unknown[] } => ({
  sql: `select to_regclass(?) is not null as "exists"`,
  bindings: [
    target.internalSchema
      ? `${target.internalSchema}.computed_update_run_history`
      : 'computed_update_run_history',
  ],
});

export const buildComputedOutboxLineageTaskLookupQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  taskId: string,
  includeHistory: boolean
): { sql: string; bindings: unknown[] } => {
  const arms = [
    buildComputedOutboxLineageLedgerSelect(target, 'computed_update_outbox', 't.id = ?'),
    buildComputedOutboxLineageLedgerSelect(target, 'computed_update_dead_letter', 't.id = ?'),
    ...(includeHistory ? [buildComputedOutboxLineageHistorySelect(target, 't.task_id = ?')] : []),
  ];
  return {
    sql: arms.join('\nunion all\n'),
    bindings: arms.map(() => taskId),
  };
};

export const buildComputedOutboxLineageRunChainQuery = (
  target: ComputedOutboxWakeupCandidateQueryTarget,
  runIds: ReadonlyArray<string>,
  includeHistory: boolean,
  limit: number
): { sql: string; bindings: unknown[] } => {
  const chainWhere = `(t.run_id = any(?::text[]) or t.origin_run_ids && ?::text[])`;
  const arms = [
    buildComputedOutboxLineageLedgerSelect(target, 'computed_update_outbox', chainWhere),
    buildComputedOutboxLineageLedgerSelect(target, 'computed_update_dead_letter', chainWhere),
    ...(includeHistory ? [buildComputedOutboxLineageHistorySelect(target, chainWhere)] : []),
  ];
  const ids = [...runIds];
  return {
    sql: `select * from (\n${arms.join('\nunion all\n')}\n) as chain
      order by "runCompletedStepsBefore" asc, "stageDepth" asc, "enqueuedAt" asc
      limit ?`,
    bindings: [...arms.flatMap(() => [ids, ids]), Math.max(1, Math.min(500, Math.trunc(limit)))],
  };
};

const NO_MERGE_PLAN_HASH_MARKER = ':nolock:';

/** Keep every recovered task independently durable; worker admission controls execution. */
export const buildComputedOutboxRecoveryPlanHash = (planHash: string, taskId: string): string => {
  const base = planHash.split(NO_MERGE_PLAN_HASH_MARKER)[0];
  return `${base}${NO_MERGE_PLAN_HASH_MARKER}replay_${taskId}`;
};
