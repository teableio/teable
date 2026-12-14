import {
  getPostgresTransaction,
  resolvePostgresDbOrTx,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  domainError,
  generatePrefixedId,
  type DomainError,
  type IExecutionContext,
  type ILogger,
  v2CoreTokens,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import {
  expressionBuilder,
  sql,
  type Expression,
  type ExpressionBuilder,
  type ExpressionWrapper,
  type Kysely,
  type RawBuilder,
  type Transaction,
  type SqlBool,
} from 'kysely';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { resolveTableSql } from '../../../shared/sqlIdentifiers';
import { v2RecordRepositoryPostgresTokens } from '../../di/tokens';
import { fieldControlIds } from './fieldControlIds';
import type {
  AdmitComputedWriteParams,
  CancelComputedUpdateFieldParams,
  ComputedUpdatePauseScope,
  ComputedUpdatePauseScopeType,
  ExtendComputedUpdatePauseLeaseParams,
  IComputedUpdatePauseRegistry,
  ListComputedUpdatePauseScopesParams,
  PauseComputedUpdateScopeParams,
  ReleaseComputedUpdatePauseLeaseParams,
  ResumeComputedUpdateScopeParams,
} from './IComputedUpdatePauseRegistry';
import {
  COMPUTED_UPDATE_PAUSE_SCOPE_TABLE,
  computedPausedWriteBlockedError,
  computedUpdatePauseScopeTypes,
  DEFAULT_COMPUTED_PAUSE_BACKLOG_WATERMARK,
  DEFAULT_COMPUTED_PAUSE_WRITE_POLICY,
  parseComputedUpdatePauseWritePolicy,
} from './IComputedUpdatePauseRegistry';

type DynamicDB = Record<string, Record<string, unknown>>;

const PAUSE_SCOPE_ID_PREFIX = 'cup';
const PAUSE_SCOPE_ID_BODY_LENGTH = 16;
const COMPUTED_UPDATE_OUTBOX_TABLE = 'computed_update_outbox';
const OUTBOX_PENDING_STATUS = 'pending';
const CANCELLED_TASK_RUN_AT = new Date('9999-01-01T00:00:00.000Z');

const fieldControlLockKey = (fieldId: Expression<unknown>) =>
  sql`hashtextextended('v2:computed:field-control:' || ${fieldId}, 0)`;

export const tryAcquireFieldClaimFence = async (
  db: Kysely<DynamicDB>,
  fieldIds: readonly string[]
): Promise<boolean> => {
  if (fieldIds.length === 0) return true;
  const result = await sql<{ locked: boolean }>`
    select bool_and(pg_try_advisory_xact_lock_shared(${fieldControlLockKey(sql.ref('field_id'))})) as locked
    from (select distinct unnest(${sql.val(fieldIds)}::text[]) as field_id) as fields
  `.execute(db);
  return result.rows[0]?.locked === true;
};

const fieldTaskMatch = (fieldIds: Expression<unknown>, fieldId: Expression<unknown>) =>
  sql<boolean>`${fieldIds} @> array[${fieldId}]::text[]`;

// Future retries keep their own deadline, even when it falls inside the pause.
// Claim predicates enforce the hold once such a retry becomes due.
const fieldTaskDueOrDeferred = (now: Date, previousResumeAt?: Date | null) => {
  const nowSql = computedScheduleInstant(now);
  return previousResumeAt
    ? sql<boolean>`(next_run_at <= ${nowSql} or next_run_at = ${computedScheduleInstant(previousResumeAt)})`
    : sql<boolean>`next_run_at <= ${nowSql}`;
};

export const DEFAULT_COMPUTED_UPDATE_PAUSE_DURATION_MS = 30 * 60 * 1000;
export const MAX_COMPUTED_UPDATE_PAUSE_DURATION_MS = 2 * 60 * 60 * 1000;

const createPauseScopeId = (): string =>
  generatePrefixedId(PAUSE_SCOPE_ID_PREFIX, PAUSE_SCOPE_ID_BODY_LENGTH);

type PauseScopeRow = {
  id: string;
  scope_type: ComputedUpdatePauseScopeType;
  scope_id: string;
  paused_at: Date | string;
  paused_at_instant?: Date | string;
  paused_by: string | null;
  resume_at: Date | string | null;
  resume_at_instant?: Date | string | null;
  reason: string | null;
  mode: string;
  table_id: string | null;
  write_policy: string | null;
  updated_at: Date | string;
  updated_at_instant?: Date | string;
  updated_by: string | null;
};

type PauseScopeRef = Pick<PauseScopeRow, 'scope_type' | 'scope_id'>;
type FieldLease = { id: string; resume_at: Date | null };

type ScopeMetadata = {
  scopeType: ComputedUpdatePauseScopeType;
  scopeId: string;
  scopeName: string | null;
  tableId: string | null;
  baseId: string | null;
  baseName: string | null;
  spaceId: string | null;
  spaceName: string | null;
};

const readPauseRowInstant = (value: Date | string | null | undefined): Date | null =>
  value == null ? null : value instanceof Date ? value : new Date(value);

const pauseRowPausedAt = (row: PauseScopeRow): Date =>
  readPauseRowInstant(row.paused_at_instant ?? row.paused_at)!;

const pauseRowResumeAt = (row: PauseScopeRow): Date | null =>
  readPauseRowInstant(row.resume_at_instant ?? row.resume_at);

const pauseRowUpdatedAt = (row: PauseScopeRow): Date =>
  readPauseRowInstant(row.updated_at_instant ?? row.updated_at)!;

const isActivePauseScope = (row: PauseScopeRow, now: Date): boolean => {
  const resumeAt = pauseRowResumeAt(row);
  return resumeAt == null || resumeAt.getTime() > now.getTime();
};

const validateScopeType = (scopeType: string): scopeType is ComputedUpdatePauseScopeType =>
  computedUpdatePauseScopeTypes.includes(scopeType as ComputedUpdatePauseScopeType);

// Return an instant to JavaScript even when the driver reads timestamp without
// time zone as local time. A transaction can predate a newly released lease.
export const computedDatabaseInstant = sql<Date | string>`statement_timestamp()::timestamptz(3)`;

// Prisma stores UTC wall time in timestamp(3); standalone v2 uses timestamptz.
// A typed null lets PostgreSQL return the actual column type without coercing
// timestamp to the session zone or wrapping indexed columns. Projecting in UTC
// keeps writes, reads and comparisons monotonic across DST fall-back hours.
const scheduleTypeProbe = expressionBuilder<V1TeableDatabase>()
  .selectFrom('computed_update_outbox as clock_type')
  .select(sql`clock_type`.as('template'))
  .where(sql<boolean>`false`);

const projectScheduleTimestamp = (instantSql: Expression<unknown>) => sql<Date>`(
  select (jsonb_populate_record(template, jsonb_build_object('next_run_at',
    case when pg_typeof((template).next_run_at) = 'timestamptz'::regtype
      then to_jsonb(instant) else to_jsonb(instant at time zone 'UTC') end
  ))).next_run_at
  from (select ${scheduleTypeProbe} as template, ${instantSql} as instant) as clock
)`;

export const computedScheduleTimestamp = (offsetMs = 0) =>
  projectScheduleTimestamp(
    offsetMs === 0
      ? computedDatabaseInstant
      : sql`${computedDatabaseInstant} + ${offsetMs} * interval '1 millisecond'`
  );
export const computedDatabaseTimestamp = computedScheduleTimestamp();

export function computedScheduleInstant(value: Date | RawBuilder<Date>): RawBuilder<Date>;
export function computedScheduleInstant(
  value: Date | Expression<Date | string>
): Expression<Date | string>;
export function computedScheduleInstant(
  value: Date | Expression<Date | string>
): Expression<Date | string> {
  return value instanceof Date
    ? projectScheduleTimestamp(sql`${value.toISOString()}::timestamptz(3)`)
    : value;
}

export const computedTimestampAsInstant = (column: Expression<unknown>) => sql<Date>`(
  case when pg_typeof(${column}) = 'timestamptz'::regtype
    then ${column}::timestamptz
    else (${column} at time zone 'UTC')::timestamptz
  end
)`;

const pauseScopeInstantColumns = [
  computedTimestampAsInstant(sql.ref('paused_at')).as('paused_at_instant'),
  computedTimestampAsInstant(sql.ref('resume_at')).as('resume_at_instant'),
  computedTimestampAsInstant(sql.ref('updated_at')).as('updated_at_instant'),
] as const;

const readComputedDatabaseNow = async (db: Kysely<DynamicDB>): Promise<Date> => {
  const result = await sql<{
    now: Date | string;
  }>`select ${computedDatabaseInstant} as "now"`.execute(db);
  return new Date(result.rows[0]!.now);
};

@injectable()
export class ComputedUpdatePauseRegistry implements IComputedUpdatePauseRegistry {
  constructor(
    @inject(v2RecordRepositoryPostgresTokens.db)
    private readonly db: Kysely<V1TeableDatabase>,
    @inject(v2CoreTokens.logger)
    private readonly logger: ILogger,
    @inject(v2RecordRepositoryPostgresTokens.metaDb)
    private readonly metaDb: Kysely<V1TeableDatabase> = db
  ) {}

  async pauseScope(
    params: PauseComputedUpdateScopeParams,
    context?: IExecutionContext
  ): Promise<Result<ComputedUpdatePauseScope, DomainError>> {
    if (!validateScopeType(params.scopeType)) {
      return err(
        domainError.validation({
          message: 'Invalid computed pause scope type',
          details: {
            scopeType: params.scopeType,
          },
        })
      );
    }

    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    const metadataDb = this.resolveMetadataDb(context);
    const metadata = await this.resolveScopeMetadata(metadataDb, params.scopeType, params.scopeId);
    if (metadata.isErr()) return err(metadata.error);

    const now = await readComputedDatabaseNow(db);
    const resumeAt =
      params.resumeAt ??
      new Date(now.getTime() + (params.durationMs ?? DEFAULT_COMPUTED_UPDATE_PAUSE_DURATION_MS));
    if (Number.isNaN(resumeAt.getTime()) || resumeAt.getTime() <= now.getTime()) {
      return err(
        domainError.validation({
          message: 'Computed pause resumeAt must be in the future',
          details: { resumeAt },
        })
      );
    }
    if (resumeAt.getTime() - now.getTime() > MAX_COMPUTED_UPDATE_PAUSE_DURATION_MS) {
      return err(
        domainError.validation({
          message: 'Computed pause duration cannot exceed 2 hours',
          details: {
            resumeAt,
            maximumDurationMs: MAX_COMPUTED_UPDATE_PAUSE_DURATION_MS,
          },
        })
      );
    }
    // The lease id is a fencing token: taking over a scope rotates it so that a stale holder's
    // releaseLease() no longer matches and cannot release the pause that superseded it.
    const leaseId = createPauseScopeId();
    const writePolicy =
      params.writePolicy === undefined
        ? DEFAULT_COMPUTED_PAUSE_WRITE_POLICY
        : parseComputedUpdatePauseWritePolicy(params.writePolicy);
    if (
      params.writePolicy !== undefined &&
      params.writePolicy !== 'allow_bounded' &&
      params.writePolicy !== 'block'
    ) {
      return err(
        domainError.validation({
          message: 'Invalid computed pause writePolicy',
          details: { writePolicy: params.writePolicy },
        })
      );
    }
    if (params.scopeType === 'field') {
      if (writePolicy === 'block') {
        return err(domainError.validation({ message: 'Field pauses cannot block record writes' }));
      }
      return this.withFieldControlTransaction(db, metadata.value, context, async (trx, prior) => {
        const nowSql = computedScheduleInstant(now);
        const resumeAtSql = computedScheduleInstant(resumeAt);
        const paused = (await trx
          .insertInto(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
          .values({
            id: leaseId,
            scope_type: 'field',
            scope_id: params.scopeId,
            table_id: metadata.value.tableId,
            paused_at: nowSql,
            paused_by: params.actor ?? null,
            resume_at: resumeAtSql,
            reason: params.reason ?? null,
            mode: 'pause',
            write_policy: writePolicy,
            updated_at: nowSql,
            updated_by: params.actor ?? null,
          })
          .onConflict((oc) =>
            oc.columns(['scope_type', 'scope_id']).doUpdateSet({
              id: leaseId,
              table_id: metadata.value.tableId,
              paused_at: nowSql,
              paused_by: params.actor ?? null,
              resume_at: resumeAtSql,
              reason: params.reason ?? null,
              mode: 'pause',
              updated_at: nowSql,
              updated_by: params.actor ?? null,
            })
              // Shortening an active lease requires an explicit release first.
              .where(sql<boolean>`
                computed_update_pause_scope.resume_at <= excluded.resume_at
                or (
                  computed_update_pause_scope.mode = 'pause'
                  and computed_update_pause_scope.resume_at is null
                )
              `)
          )
          .returningAll()
          .returning([...pauseScopeInstantColumns])
          .executeTakeFirst()) as PauseScopeRow | undefined;
        if (!paused) {
          if (prior?.resume_at == null) {
            return err(
              domainError.conflict({ message: 'Resume the cancelled field before pausing it' })
            );
          }
          return err(
            domainError.conflict({
              code: 'computed.field_pause_cannot_shorten',
              message:
                'Cannot shorten an active field pause. Resume the current lease before pausing again.',
              details: { fieldId: params.scopeId, resumeAt: prior.resume_at },
            })
          );
        }
        await this.updateScopeTaskSchedule(trx, metadataDb, 'field', params.scopeId, {
          deferUntil: resumeAt,
          now,
          previousResumeAt: prior?.resume_at,
        });
        return ok(
          this.toPauseScope(paused, new Map([[`field:${params.scopeId}`, metadata.value]]), now)
        );
      });
    }

    const nowSql = computedScheduleInstant(now);
    const resumeAtSql = computedScheduleInstant(resumeAt);
    await db
      .insertInto(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .values({
        id: leaseId,
        scope_type: params.scopeType,
        scope_id: params.scopeId,
        paused_at: nowSql,
        paused_by: params.actor ?? null,
        resume_at: resumeAtSql,
        reason: params.reason ?? null,
        write_policy: writePolicy,
        updated_at: nowSql,
        updated_by: params.actor ?? null,
      })
      .onConflict((oc) =>
        oc.columns(['scope_type', 'scope_id']).doUpdateSet({
          id: leaseId,
          paused_at: nowSql,
          paused_by: params.actor ?? null,
          resume_at: resumeAtSql,
          reason: params.reason ?? null,
          write_policy: writePolicy,
          updated_at: nowSql,
          updated_by: params.actor ?? null,
        })
      )
      .execute();

    const paused = await this.getScopeByKey(db, metadataDb, params.scopeType, params.scopeId, now);
    if (paused.isErr()) return err(paused.error);
    if (!paused.value) {
      return err(
        domainError.unexpected({
          message: 'Failed to load computed pause scope after upsert',
          details: {
            scopeType: params.scopeType,
            scopeId: params.scopeId,
          },
        })
      );
    }

    // Move the scope's due backlog out of the hot claim scan. Claim and
    // redrive both key on next_run_at <= now before the pause predicate, so a
    // deferred row costs no per-poll rescan; when the lease expires the row is
    // due again and drains without operator action. Rows enqueued during the
    // pause stay claim-filtered by the pause predicate as before.
    const deferredCount = await this.updateScopeTaskSchedule(
      db,
      metadataDb,
      params.scopeType,
      params.scopeId,
      { deferUntil: resumeAt, now }
    );

    this.logger.info('computed:pause_scope:paused', {
      scopeType: params.scopeType,
      scopeId: params.scopeId,
      resumeAt,
      actor: params.actor ?? null,
      deferredTaskCount: deferredCount,
    });

    return ok(paused.value);
  }

  async getActiveFieldPause(
    fieldIds: readonly string[],
    context?: IExecutionContext
  ): Promise<Result<ComputedUpdatePauseScope | null, DomainError>> {
    if (fieldIds.length === 0) return ok(null);
    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    // A writer may arrive as a control operation is committing. Read the pause
    // in a fresh statement after acquiring the shared transaction fences.
    if (getPostgresTransaction(context)) {
      await sql`select pg_advisory_xact_lock_shared(${fieldControlLockKey(sql.ref('field_id'))})
        from (select distinct unnest(${sql.val(fieldIds)}::text[]) as field_id order by field_id) as fields`.execute(
        db
      );
    }
    const row = (await db
      .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .selectAll()
      .select([...pauseScopeInstantColumns, computedDatabaseInstant.as('database_now')])
      .where('scope_type', '=', 'field')
      .where(sql<boolean>`scope_id = any(${sql.val(fieldIds)}::text[])`)
      .where((eb) =>
        eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
      )
      .orderBy('resume_at', (ob) => ob.desc().nullsFirst())
      .limit(1)
      .forShare()
      .executeTakeFirst()) as (PauseScopeRow & { database_now: Date | string }) | undefined;
    if (!row) return ok(null);
    // Execution admission needs only the lease fields. Metadata is resolved
    // by listScopes for admin presentation and is never a claim prerequisite.
    return ok(this.toPauseScope(row, new Map(), new Date(row.database_now)));
  }

  async cancelField(
    params: CancelComputedUpdateFieldParams,
    context?: IExecutionContext
  ): Promise<Result<{ lease: ComputedUpdatePauseScope; parkedTaskCount: number }, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    const metadataDb = this.resolveMetadataDb(context);
    const metadata = await this.resolveScopeMetadata(metadataDb, 'field', params.fieldId);
    if (metadata.isErr()) return err(metadata.error);
    return this.withFieldControlTransaction(db, metadata.value, context, async (trx, prior) => {
      const now = await readComputedDatabaseNow(trx);
      const fieldId = params.fieldId;
      // Seeds carry inputs in affected_field_ids. Only the outputs recorded at
      // planning time participate in field control, including mixed parked seeds.
      const outputs = fieldControlIds();
      const matchesField = fieldTaskMatch(outputs, sql.val(fieldId));
      const isolated = (ids: Expression<unknown>) => sql<boolean>`(
        ${ids} <@ array[${fieldId}]::text[]
        and (change_type <> 'seed' or dirty_stats -> 'pausedTargetFieldIds' is not null)
        and not (
          change_type = 'field-backfill' and coalesce(dirty_stats, '{}'::jsonb)
            ?| array['periodicRefreshStageChain', 'dependentGateRunIds']
        )
      )`;
      // Lock the durable inputs before validating. Keeping the same row (and
      // checkpoint/seed membership) preserves committed work; clearing a live
      // owner fences its eventual completion inside the computation transaction.
      const tasks = await sql<{ unsafe_id: string | null }>`
        with matching as materialized (
          select id, ${outputs} as affected_field_ids, change_type, dirty_stats
          from ${resolveTableSql(trx, COMPUTED_UPDATE_OUTBOX_TABLE)}
          where status in ('pending', 'processing') and ${matchesField}
          order by id
          for update
        )
        select min(id) filter (where not ${isolated(sql.ref('affected_field_ids'))}) as unsafe_id
        from matching
      `.execute(trx);
      const unsafe = tasks.rows[0]?.unsafe_id;
      if (unsafe) {
        return err(
          domainError.conflict({
            code: 'computed.field_cancel_unsafe',
            message:
              'This field has mixed or dependent computed work. Pause it to preserve that work.',
            details: { fieldId, taskId: unsafe },
          })
        );
      }
      // Dependents remain durable and are released when the field lease resumes.
      const nowSql = computedScheduleInstant(now);
      const cancelledRunAtSql = computedScheduleInstant(CANCELLED_TASK_RUN_AT);
      const leaseValues = {
        id: createPauseScopeId(),
        paused_at: nowSql,
        paused_by: params.actor ?? null,
        resume_at: null,
        reason: params.reason ?? null,
        mode: 'cancel',
        table_id: metadata.value.tableId,
        write_policy: DEFAULT_COMPUTED_PAUSE_WRITE_POLICY,
        updated_at: nowSql,
        updated_by: params.actor ?? null,
      };
      const lease = (await trx
        .insertInto(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
        .values({ ...leaseValues, scope_type: 'field', scope_id: fieldId })
        .onConflict((oc) => oc.columns(['scope_type', 'scope_id']).doUpdateSet(leaseValues))
        .returningAll()
        .returning([...pauseScopeInstantColumns])
        .executeTakeFirstOrThrow()) as PauseScopeRow;
      const parked = await trx
        .updateTable(COMPUTED_UPDATE_OUTBOX_TABLE)
        .set({
          status: 'pending',
          locked_at: null,
          locked_by: null,
          next_run_at: cancelledRunAtSql,
          // A pending sibling may already own the processing row's plan hash.
          plan_hash: sql`case when status = 'processing' then plan_hash || ':parked:' || id else plan_hash end`,
          updated_at: nowSql,
        })
        .where('status', 'in', ['pending', 'processing'])
        .where(matchesField)
        .where(isolated(outputs))
        .where((eb) =>
          eb.or([eb('status', '=', 'processing'), fieldTaskDueOrDeferred(now, prior?.resume_at)])
        )
        .where('next_run_at', '!=', cancelledRunAtSql)
        .executeTakeFirst();
      const parkedTaskCount = Number(parked.numUpdatedRows ?? 0);
      this.logger.info('computed:pause_scope:field_cancelled', { fieldId, parkedTaskCount });
      return ok({
        lease: this.toPauseScope(lease, new Map([[`field:${fieldId}`, metadata.value]]), now),
        parkedTaskCount,
      });
    });
  }

  private async withFieldControlTransaction<T>(
    db: Kysely<DynamicDB>,
    field: { scopeId: string; spaceId?: string | null },
    context: IExecutionContext | undefined,
    fn: (trx: Kysely<DynamicDB>, prior: FieldLease | undefined) => Promise<Result<T, DomainError>>
  ): Promise<Result<T, DomainError>> {
    const fieldId = field.scopeId;
    const execute = async (trx: Kysely<DynamicDB> | Transaction<DynamicDB>) => {
      const result = await sql<{
        locked: boolean;
      }>`select pg_try_advisory_xact_lock(${fieldControlLockKey(sql.val(fieldId))}) as locked`.execute(
        trx
      );
      if (!result.rows[0]?.locked) {
        return err(
          domainError.conflict({
            code: 'computed.field_control_busy',
            message:
              'Field work is settling at a transaction boundary. Try the field control again.',
            details: { fieldId },
          })
        );
      }
      if (field.spaceId) {
        const migration = await trx
          .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
          .select('id')
          .where('scope_type', '=', 'space')
          .where('scope_id', '=', field.spaceId)
          .where('reason', 'like', 'space-data-db-migration:%')
          .where((eb) =>
            eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
          )
          .executeTakeFirst();
        if (migration) {
          return err(
            domainError.conflict({
              code: 'computed.field_control_migration_active',
              message: 'Field controls are unavailable during a space data database migration.',
              details: { fieldId, spaceId: field.spaceId },
            })
          );
        }
      }
      // All field controls acquire the advisory fence, then the lease row, then
      // outbox rows. Read the old deadline under that same fence before changing it.
      const priorRow = (await trx
        .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
        .select(['id', computedTimestampAsInstant(sql.ref('resume_at')).as('resume_at')])
        .where('scope_type', '=', 'field')
        .where('scope_id', '=', fieldId)
        .forUpdate()
        .executeTakeFirst()) as { id: string; resume_at: Date | string | null } | undefined;
      const prior: FieldLease | undefined = priorRow
        ? { id: String(priorRow.id), resume_at: readPauseRowInstant(priorRow.resume_at) }
        : undefined;
      return fn(trx, prior);
    };
    return getPostgresTransaction(context) ? execute(db) : db.transaction().execute(execute);
  }

  async resumeScope(
    params: ResumeComputedUpdateScopeParams,
    context?: IExecutionContext
  ): Promise<Result<boolean, DomainError>> {
    if (!validateScopeType(params.scopeType)) {
      return err(
        domainError.validation({
          message: 'Invalid computed pause scope type',
          details: {
            scopeType: params.scopeType,
          },
        })
      );
    }

    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    if (params.scopeType === 'field') {
      return this.releaseFieldScope(db, params.scopeId, params, context);
    }
    const resumed = await db
      .updateTable(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .set({
        resume_at: computedDatabaseTimestamp,
        updated_at: computedDatabaseTimestamp,
        updated_by: params.actor ?? null,
      })
      .where('scope_type', '=', params.scopeType)
      .where('scope_id', '=', params.scopeId)
      .where((eb) =>
        eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
      )
      .returning(computedTimestampAsInstant(sql.ref('resume_at')).as('resume_at'))
      .executeTakeFirst();

    if (resumed) {
      // Pull the pause-deferred backlog back to due so the next claim round
      // drains it instead of waiting out the original lease.
      const restoredCount = await this.updateScopeTaskSchedule(
        db,
        this.resolveMetadataDb(context),
        params.scopeType,
        params.scopeId,
        { restoreAt: new Date(resumed.resume_at as Date | string) }
      );
      this.logger.info('computed:pause_scope:resumed', {
        scopeType: params.scopeType,
        scopeId: params.scopeId,
        actor: params.actor ?? null,
        releaseReason: params.releaseReason ?? null,
        restoredTaskCount: restoredCount,
      });
    }

    return ok(Boolean(resumed));
  }

  private async getLeaseScope(db: Kysely<DynamicDB>, leaseId: string) {
    return (await db
      .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .select(['scope_type', 'scope_id'])
      .where('id', '=', leaseId)
      .executeTakeFirst()) as PauseScopeRef | undefined;
  }

  async releaseLease(
    params: ReleaseComputedUpdatePauseLeaseParams,
    context?: IExecutionContext
  ): Promise<Result<boolean, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    const scope = await this.getLeaseScope(db, params.leaseId);
    if (!scope) return ok(false);
    if (scope.scope_type === 'field') {
      return this.releaseFieldScope(db, scope.scope_id, params, context);
    }
    const released = await db
      .updateTable(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .set({
        resume_at: computedDatabaseTimestamp,
        updated_at: computedDatabaseTimestamp,
        updated_by: params.actor ?? null,
      })
      .where('id', '=', params.leaseId)
      .where((eb) =>
        eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
      )
      .returning([
        'scope_type',
        'scope_id',
        computedTimestampAsInstant(sql.ref('resume_at')).as('resume_at'),
      ])
      .executeTakeFirst();

    if (released) {
      const restoredCount = await this.updateScopeTaskSchedule(
        db,
        this.resolveMetadataDb(context),
        released.scope_type as ComputedUpdatePauseScopeType,
        String(released.scope_id),
        { restoreAt: new Date(released.resume_at as Date | string) }
      );
      this.logger.info('computed:pause_scope:lease_released', {
        leaseId: params.leaseId,
        scopeType: released.scope_type,
        scopeId: released.scope_id,
        actor: params.actor ?? null,
        releaseReason: params.releaseReason ?? null,
        restoredTaskCount: restoredCount,
      });
    }

    return ok(Boolean(released));
  }

  private async releaseFieldScope(
    db: Kysely<DynamicDB>,
    fieldId: string,
    params: ReleaseComputedUpdatePauseLeaseParams | ResumeComputedUpdateScopeParams,
    context?: IExecutionContext
  ): Promise<Result<boolean, DomainError>> {
    const execute = async (trx: Kysely<DynamicDB>, prior: FieldLease | undefined) => {
      if (!prior || ('leaseId' in params && params.leaseId !== prior.id)) return ok(false);
      const released = await trx
        .updateTable(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
        .set({
          resume_at: computedDatabaseTimestamp,
          updated_at: computedDatabaseTimestamp,
          updated_by: params.actor ?? null,
        })
        .where('id', '=', prior.id)
        .where((eb) =>
          eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
        )
        .returning(['id', computedTimestampAsInstant(sql.ref('resume_at')).as('resume_at')])
        .executeTakeFirst();
      if (!released) return ok(false);
      const restoredTaskCount = await this.updateScopeTaskSchedule(trx, trx, 'field', fieldId, {
        restoreAt: new Date(released.resume_at as Date | string),
        previousResumeAt: prior.resume_at,
      });
      this.logger.info('computed:pause_scope:lease_released', {
        leaseId: String(released.id),
        scopeType: 'field',
        scopeId: fieldId,
        actor: params.actor ?? null,
        releaseReason: params.releaseReason ?? null,
        restoredTaskCount,
      });
      return ok(true);
    };
    return this.withFieldControlTransaction(db, { scopeId: fieldId }, context, execute);
  }

  async extendLease(
    params: ExtendComputedUpdatePauseLeaseParams,
    context?: IExecutionContext
  ): Promise<Result<ComputedUpdatePauseScope | null, DomainError>> {
    if (
      !Number.isFinite(params.durationMs) ||
      params.durationMs <= 0 ||
      params.durationMs > MAX_COMPUTED_UPDATE_PAUSE_DURATION_MS
    ) {
      return err(
        domainError.validation({
          message: 'Computed pause extension duration must be between 1 ms and 2 hours',
          details: {
            durationMs: params.durationMs,
            maximumDurationMs: MAX_COMPUTED_UPDATE_PAUSE_DURATION_MS,
          },
        })
      );
    }

    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    const scope = await this.getLeaseScope(db, params.leaseId);
    if (!scope) return ok(null);
    const metadataDb = this.resolveMetadataDb(context);
    if (scope.scope_type === 'field') {
      return this.withFieldControlTransaction(
        db,
        { scopeId: scope.scope_id },
        context,
        (trx, prior) =>
          this.extendLeaseAndSchedule(
            trx,
            this.db === this.metaDb ? trx : metadataDb,
            params,
            prior
          )
      );
    }
    return this.extendLeaseAndSchedule(db, metadataDb, params);
  }

  private async extendLeaseAndSchedule(
    db: Kysely<DynamicDB>,
    metadataDb: Kysely<DynamicDB>,
    params: ExtendComputedUpdatePauseLeaseParams,
    prior?: FieldLease
  ): Promise<Result<ComputedUpdatePauseScope | null, DomainError>> {
    const now = await readComputedDatabaseNow(db);
    const requestedResumeAt = new Date(now.getTime() + params.durationMs);
    const extended = (await db
      .updateTable(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .set({
        resume_at: sql<Date>`greatest(${sql.ref('resume_at')}, ${computedScheduleInstant(requestedResumeAt)})`,
        updated_at: computedScheduleInstant(now),
        updated_by: params.actor ?? null,
      })
      .where('id', '=', params.leaseId)
      .where('resume_at', 'is not', null)
      .where('resume_at', '>', computedDatabaseTimestamp)
      .returningAll()
      .returning([...pauseScopeInstantColumns])
      .executeTakeFirst()) as PauseScopeRow | undefined;

    if (!extended) return ok(null);

    const metadata = await this.resolveScopeMetadataBatch(metadataDb, [extended]);
    if (metadata.isErr()) return err(metadata.error);

    const resumeAt = pauseRowResumeAt(extended)!;
    const deferredCount = await this.updateScopeTaskSchedule(
      db,
      metadataDb,
      extended.scope_type,
      extended.scope_id,
      { deferUntil: resumeAt, now, previousResumeAt: prior?.resume_at }
    );
    this.logger.info('computed:pause_scope:extended', {
      leaseId: params.leaseId,
      scopeType: extended.scope_type,
      scopeId: extended.scope_id,
      resumeAt,
      actor: params.actor ?? null,
      deferredTaskCount: deferredCount,
    });

    return ok(this.toPauseScope(extended, metadata.value, now));
  }

  /**
   * Reschedule pending outbox tasks belonging to a scope.
   *
   * Defer (pause): push due rows to the lease's resumeAt so the claim probe,
   * the claim scan, and the redrive sweep — all keyed on next_run_at <= now —
   * skip them without re-evaluating the pause predicate every poll. Expiry of
   * the lease makes them due again on its own.
   *
   * Restore (early resume/release): field controls only pull back rows at the
   * prior lease deadline. Other active scopes still gate claims independently.
   */
  private async updateScopeTaskSchedule(
    db: Kysely<DynamicDB>,
    metadataDb: Kysely<DynamicDB>,
    scopeType: ComputedUpdatePauseScopeType,
    scopeId: string,
    mode: ({ deferUntil: Date; now: Date } | { restoreAt: Date }) & {
      previousResumeAt?: Date | null;
    }
  ): Promise<number> {
    const scopeCondition = await this.buildScopeTaskCondition(metadataDb, scopeType, scopeId);
    if (!scopeCondition) return 0;

    const isDefer = 'deferUntil' in mode;
    const scheduleAt = isDefer ? mode.deferUntil : mode.restoreAt;
    const scheduleAtSql = computedScheduleInstant(scheduleAt);
    let query = db
      .updateTable(COMPUTED_UPDATE_OUTBOX_TABLE)
      .set({
        next_run_at: scheduleAtSql,
        updated_at: isDefer ? computedScheduleInstant(mode.now) : scheduleAtSql,
      })
      .where('status', '=', OUTBOX_PENDING_STATUS)
      .where(scopeCondition);
    query = isDefer
      ? query.where('next_run_at', '<', scheduleAtSql)
      : query.where('next_run_at', '>', scheduleAtSql);

    if (scopeType === 'field') {
      query = isDefer
        ? query.where(fieldTaskDueOrDeferred(mode.now, mode.previousResumeAt))
        : query.where(
            'next_run_at',
            '=',
            computedScheduleInstant(mode.previousResumeAt ?? CANCELLED_TASK_RUN_AT)
          );
    } else {
      query = query.where('next_run_at', '!=', computedScheduleInstant(CANCELLED_TASK_RUN_AT));
    }
    const result = await query.executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  /**
   * Task-matching condition mirroring the claim pause predicate: base scope
   * matches by base id, table scope by seed or affected tables, space scope by
   * the space's bases resolved through the metadata database.
   */
  private async buildScopeTaskCondition(
    metadataDb: Kysely<DynamicDB>,
    scopeType: ComputedUpdatePauseScopeType,
    scopeId: string
  ): Promise<
    | ((
        eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>
      ) => Expression<boolean> | ExpressionWrapper<DynamicDB, keyof DynamicDB, SqlBool>)
    | null
  > {
    if (scopeType === 'base') {
      return (eb) => eb('base_id', '=', scopeId);
    }
    if (scopeType === 'field') {
      return () => fieldTaskMatch(fieldControlIds(), sql.val(scopeId));
    }
    if (scopeType === 'space') {
      const bases = (await metadataDb
        .selectFrom('base')
        .select('id')
        .where('space_id', '=', scopeId)
        .execute()) as Array<{ id: string }>;
      const baseIds = bases.map((row) => String(row.id));
      if (!baseIds.length) return null;
      return (eb) => eb('base_id', 'in', baseIds);
    }
    return (eb) =>
      eb.or([
        eb('seed_table_id', '=', scopeId),
        sql<boolean>`${scopeId} = any(coalesce(${sql.ref('affected_table_ids')}, ARRAY[]::text[]))`,
      ]);
  }

  async listScopes(
    params?: ListComputedUpdatePauseScopesParams,
    context?: IExecutionContext
  ): Promise<Result<ReadonlyArray<ComputedUpdatePauseScope>, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    const metadataDb = this.resolveMetadataDb(context);
    const now = await readComputedDatabaseNow(db);
    let query = db
      .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .selectAll()
      .select([...pauseScopeInstantColumns]);
    const activeOnly = params?.activeOnly ?? true;

    if (params?.scopeTypes?.length) {
      query = query.where('scope_type', 'in', [...params.scopeTypes]);
    }

    if (activeOnly) {
      query = query.where((eb) =>
        eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
      );
    }

    const rows = (await query.orderBy('scope_type', 'asc').orderBy('scope_id', 'asc').execute()) as
      | PauseScopeRow[]
      | [];

    const metadata = await this.resolveScopeMetadataBatch(metadataDb, rows);
    if (metadata.isErr()) return err(metadata.error);

    const mapped = rows.map((row) => this.toPauseScope(row, metadata.value, now));

    return ok(mapped);
  }

  async admitComputedWrite(
    params: AdmitComputedWriteParams,
    context?: IExecutionContext
  ): Promise<Result<void, DomainError>> {
    // T8081: a nested computed checkout already owns the caller transaction's
    // pooled connection. Admission and the backlog auto-release must reuse that
    // connection instead of checking out a second one — a BYODB tenant pool
    // capped at a single connection would otherwise block on the checkout held
    // by its own caller until connectionTimeoutMillis and fail the write.
    //
    // Outside a transaction resolvePostgresDbOrTx falls back to the pool handle,
    // so the watermark auto-release keeps committing on its own: an aborted user
    // tx must not hide the original error, and a rollback must not undo it.
    try {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      const metadataDb = this.resolveMetadataDb(context);
      const space = (await metadataDb
        .selectFrom('base')
        .select('space_id')
        .where('id', '=', params.baseId)
        .executeTakeFirst()) as { space_id: string | null } | undefined;
      const spaceId = space?.space_id ?? null;

      const rows = (await db
        .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
        .selectAll()
        .select([...pauseScopeInstantColumns])
        .where((eb) =>
          eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
        )
        .where((eb) => {
          const matches = [
            eb.and([eb('scope_type', '=', 'table'), eb('scope_id', '=', params.tableId)]),
            eb.and([eb('scope_type', '=', 'base'), eb('scope_id', '=', params.baseId)]),
          ];
          if (spaceId) {
            matches.push(eb.and([eb('scope_type', '=', 'space'), eb('scope_id', '=', spaceId)]));
          }
          return eb.or(matches);
        })
        .execute()) as PauseScopeRow[];

      if (rows.length === 0) return ok(undefined);

      const blocked = rows.find(
        (row) => parseComputedUpdatePauseWritePolicy(row.write_policy) === 'block'
      );
      if (blocked) {
        return err(
          computedPausedWriteBlockedError({
            leaseId: blocked.id,
            scopeType: blocked.scope_type,
            scopeId: blocked.scope_id,
            reason: blocked.reason,
            retryAt: pauseRowResumeAt(blocked)?.toISOString() ?? null,
          })
        );
      }

      const watermark = params.backlogWatermark ?? DEFAULT_COMPUTED_PAUSE_BACKLOG_WATERMARK;
      for (const row of rows) {
        const pending = await this.countPendingTasks(db, metadataDb, row.scope_type, row.scope_id);
        if (pending < watermark) continue;

        const released = await this.releaseLease(
          {
            leaseId: row.id,
            actor: 'computed-pause-backlog-budget',
            releaseReason: 'backlog_budget',
          },
          context
        );
        if (released.isErr()) return err(released.error);
        this.logger.warn('computed:pause_scope:auto_released_backlog_budget', {
          leaseId: row.id,
          scopeType: row.scope_type,
          scopeId: row.scope_id,
          pending,
          watermark,
        });
      }

      return ok(undefined);
    } catch (error) {
      return err(
        domainError.unexpected({
          message: `Computed pause write admission failed: ${error instanceof Error ? error.message : String(error)}`,
        })
      );
    }
  }

  private async countPendingTasks(
    db: Kysely<DynamicDB>,
    metadataDb: Kysely<DynamicDB>,
    scopeType: ComputedUpdatePauseScopeType,
    scopeId: string
  ): Promise<number> {
    const scopeCondition = await this.buildScopeTaskCondition(metadataDb, scopeType, scopeId);
    if (!scopeCondition) return 0;
    const row = (await db
      .selectFrom(COMPUTED_UPDATE_OUTBOX_TABLE)
      .select(sql<number>`count(*)`.as('count'))
      .where('status', '=', OUTBOX_PENDING_STATUS)
      .where(scopeCondition)
      .executeTakeFirst()) as { count: number | string } | undefined;
    return Number(row?.count ?? 0);
  }

  private async getScopeByKey(
    db: Kysely<DynamicDB>,
    metadataDb: Kysely<DynamicDB>,
    scopeType: ComputedUpdatePauseScopeType,
    scopeId: string,
    now: Date
  ): Promise<Result<ComputedUpdatePauseScope | null, DomainError>> {
    const row = (await db
      .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .selectAll()
      .select([...pauseScopeInstantColumns])
      .where('scope_type', '=', scopeType)
      .where('scope_id', '=', scopeId)
      .executeTakeFirst()) as PauseScopeRow | undefined;

    if (!row) return ok(null);
    const metadata = await this.resolveScopeMetadataBatch(metadataDb, [row]);
    if (metadata.isErr()) return err(metadata.error);

    return ok(this.toPauseScope(row, metadata.value, now));
  }

  private resolveMetadataDb(context?: IExecutionContext): Kysely<DynamicDB> {
    const scope = this.db === this.metaDb ? 'data' : 'meta';
    return resolvePostgresDbOrTx(this.metaDb, context, scope) as unknown as Kysely<DynamicDB>;
  }

  private async resolveScopeMetadata(
    db: Kysely<DynamicDB>,
    scopeType: ComputedUpdatePauseScopeType,
    scopeId: string
  ): Promise<Result<ScopeMetadata, DomainError>> {
    const metadata = await this.resolveScopeMetadataBatch(db, [
      { scope_type: scopeType, scope_id: scopeId },
    ]);
    if (metadata.isErr()) return err(metadata.error);

    const resolved = metadata.value.get(`${scopeType}:${scopeId}`);
    if (!resolved) {
      return err(
        domainError.notFound({
          message: 'Computed pause scope target not found',
          details: {
            scopeType,
            scopeId,
          },
        })
      );
    }
    return ok(resolved);
  }

  private async resolveScopeMetadataBatch(
    db: Kysely<DynamicDB>,
    rows: ReadonlyArray<PauseScopeRef>
  ): Promise<Result<Map<string, ScopeMetadata>, DomainError>> {
    const metadata = new Map<string, ScopeMetadata>();
    const spaceIds = [
      ...new Set(rows.filter((row) => row.scope_type === 'space').map((row) => row.scope_id)),
    ];
    const baseIds = [
      ...new Set(rows.filter((row) => row.scope_type === 'base').map((row) => row.scope_id)),
    ];
    const tableIds = [
      ...new Set(rows.filter((row) => row.scope_type === 'table').map((row) => row.scope_id)),
    ];

    const fieldIds = rows.filter((row) => row.scope_type === 'field').map((row) => row.scope_id);
    if (fieldIds.length) {
      const fields = (await db
        .selectFrom('field as f')
        .innerJoin('table_meta as tm', 'tm.id', 'f.table_id')
        .leftJoin('base as b', 'b.id', 'tm.base_id')
        .leftJoin('space as s', 's.id', 'b.space_id')
        .select([
          'f.id',
          'f.name as fieldName',
          'tm.id as tableId',
          'tm.base_id as baseId',
          'b.name as baseName',
          'b.space_id as spaceId',
          's.name as spaceName',
        ])
        .where('f.id', 'in', fieldIds)
        .where('f.deleted_time', 'is', null)
        .where('tm.deleted_time', 'is', null)
        .execute()) as Array<{
        id: string;
        fieldName: string;
        tableId: string;
        baseId: string;
        baseName: string | null;
        spaceId: string | null;
        spaceName: string | null;
      }>;
      for (const row of fields) {
        metadata.set(`field:${row.id}`, {
          scopeType: 'field',
          scopeId: row.id,
          scopeName: row.fieldName,
          tableId: row.tableId,
          baseId: row.baseId,
          baseName: row.baseName ?? row.baseId,
          spaceId: row.spaceId,
          spaceName: row.spaceName ?? row.spaceId,
        });
      }
    }

    if (spaceIds.length) {
      const spaces = await db
        .selectFrom('space')
        .select(['id', 'name'])
        .where('id', 'in', spaceIds)
        .execute();

      for (const row of spaces as Array<{ id: string; name: string | null }>) {
        metadata.set(`space:${row.id}`, {
          scopeType: 'space',
          scopeId: row.id,
          scopeName: row.name ?? row.id,
          tableId: null,
          baseId: null,
          baseName: null,
          spaceId: row.id,
          spaceName: row.name ?? row.id,
        });
      }
    }

    if (baseIds.length) {
      const bases = await db
        .selectFrom('base as b')
        .leftJoin('space as s', 's.id', 'b.space_id')
        .select(['b.id as id', 'b.name as baseName', 's.id as spaceId', 's.name as spaceName'])
        .where('b.id', 'in', baseIds)
        .execute();

      for (const row of bases as Array<{
        id: string;
        baseName: string | null;
        spaceId: string | null;
        spaceName: string | null;
      }>) {
        metadata.set(`base:${row.id}`, {
          scopeType: 'base',
          scopeId: row.id,
          scopeName: row.baseName ?? row.id,
          tableId: null,
          baseId: row.id,
          baseName: row.baseName ?? row.id,
          spaceId: row.spaceId,
          spaceName: row.spaceName ?? row.spaceId,
        });
      }
    }

    if (tableIds.length) {
      const tables = await db
        .selectFrom('table_meta as tm')
        .leftJoin('base as b', 'b.id', 'tm.base_id')
        .leftJoin('space as s', 's.id', 'b.space_id')
        .select([
          'tm.id as id',
          'tm.name as tableName',
          'b.id as baseId',
          'b.name as baseName',
          's.id as spaceId',
          's.name as spaceName',
        ])
        .where('tm.id', 'in', tableIds)
        .where('tm.deleted_time', 'is', null)
        .execute();

      for (const row of tables as Array<{
        id: string;
        tableName: string | null;
        baseId: string | null;
        baseName: string | null;
        spaceId: string | null;
        spaceName: string | null;
      }>) {
        metadata.set(`table:${row.id}`, {
          scopeType: 'table',
          scopeId: row.id,
          scopeName: row.tableName ?? row.id,
          tableId: row.id,
          baseId: row.baseId,
          baseName: row.baseName ?? row.baseId,
          spaceId: row.spaceId,
          spaceName: row.spaceName ?? row.spaceId,
        });
      }
    }

    return ok(metadata);
  }

  private toPauseScope(
    row: PauseScopeRow,
    metadataMap: ReadonlyMap<string, ScopeMetadata>,
    now: Date
  ): ComputedUpdatePauseScope {
    const metadata = metadataMap.get(`${row.scope_type}:${row.scope_id}`);
    return {
      id: row.id,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      scopeName: metadata?.scopeName ?? null,
      tableId: row.table_id ?? metadata?.tableId ?? null,
      mode: row.mode === 'cancel' ? 'cancel' : 'pause',
      baseId: metadata?.baseId ?? null,
      baseName: metadata?.baseName ?? null,
      spaceId: metadata?.spaceId ?? null,
      spaceName: metadata?.spaceName ?? null,
      pausedAt: pauseRowPausedAt(row),
      pausedBy: row.paused_by,
      resumeAt: pauseRowResumeAt(row),
      reason: row.reason,
      writePolicy: parseComputedUpdatePauseWritePolicy(row.write_policy),
      updatedAt: pauseRowUpdatedAt(row),
      updatedBy: row.updated_by,
      active: isActivePauseScope(row, now),
    };
  }
}

export const buildComputedTaskNotPausedCondition = (
  eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>,
  alias: string,
  now: Date | Expression<Date | string>,
  options: { includeSpaceScope?: boolean } = {}
) => {
  const includeSpaceScope = options.includeSpaceScope ?? true;
  const pauseScopes = eb
    .selectFrom(`${COMPUTED_UPDATE_PAUSE_SCOPE_TABLE} as cps`)
    .select(sql<number>`1`.as('one'));

  const activeScopeCondition = sql<boolean>`
    (cps."resume_at" is null or cps."resume_at" > ${computedScheduleInstant(now)})
    and (
      (cps."scope_type" = 'base' and cps."scope_id" = ${sql.ref(`${alias}.base_id`)})
      or (
        cps."scope_type" = 'field'
        and ${fieldTaskMatch(fieldControlIds(alias), sql.ref('cps.scope_id'))}
      )
      or (
        cps."scope_type" = 'table'
        and (
          cps."scope_id" = ${sql.ref(`${alias}.seed_table_id`)}
          or cps."scope_id" = any(coalesce(${sql.ref(`${alias}.affected_table_ids`)}, ARRAY[]::text[]))
        )
      )
      ${
        includeSpaceScope
          ? sql`or (cps."scope_type" = 'space' and cps."scope_id" = cb."space_id")`
          : sql``
      }
    )
  `;

  const activeScopes = includeSpaceScope
    ? pauseScopes
        .leftJoin('base as cb', (join) => join.onRef('cb.id', '=', `${alias}.base_id`))
        .where(activeScopeCondition)
    : pauseScopes.where(activeScopeCondition);

  return eb.not(eb.exists(activeScopes));
};
