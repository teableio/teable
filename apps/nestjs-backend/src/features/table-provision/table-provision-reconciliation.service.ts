import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import type { Knex } from 'knex';
import type { PoolClient } from 'pg';
import { DistributedLockService } from '../../distributed-lock';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { ProvisionAttemptService } from './provision-attempt.service';
import {
  decideProvisionReconciliation,
  resolveProvisionWindows,
  type IProvisionReconciliationCandidate,
  type IProvisionStorageProbe,
  type ProvisionReconciliationDecision,
  type ProvisionResourceType,
} from './provision-reconciliation-decision';
import { provisionReconciliation } from './provision-reconciliation.metrics';

const defaultIntervalMs = 10 * 60_000;
const defaultBatchSize = 100;
const stockAlertSampleSize = 5;
const stockAlertPageSize = 50;
const stockAlertScanLimit = 500;
const lockName = 'teable:table-provision-reconciliation:v1';
const lockTtlSeconds = 300;
const alertCooldownMs = 60 * 60_000;

interface ITableProvisionRow {
  id: string;
  baseId: string;
  dbTableName: string;
  createdTime: Date;
  lastModifiedTime: Date | null;
}

interface IBaseProvisionRow {
  id: string;
  createdTime: Date;
  lastModifiedTime: Date | null;
}

export interface IProvisionReconciliationSummary {
  scannedTables: number;
  scannedBases: number;
  alerted: number;
  probeUnavailable: number;
}

const parseBoolean = (value: string | undefined, fallback: boolean) => {
  if (value == null || value.trim() === '') return fallback;
  return value.trim().toLowerCase() === 'true';
};

const parsePositiveInteger = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const parseNonNegativeInteger = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
};

const quoteIdentifier = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

const unresolvedDeleteOutcome = {
  failed: 'alert_unresolved_delete',
  stalled: 'alert_stalled_delete',
} as const;

/**
 * Why a table's latest deletion is reported: `failed` once it is `error`; `stalled` while the
 * table is still `deleting` behind it, `pending` (no runner claims a deletion) since before
 * `staleBefore`. Otherwise it is settled or may still be running.
 */
const unresolvedDeleteReason = (
  provisionState: ProvisionState,
  operation: { status: string; createdTime: Date; lastModifiedTime: Date | null },
  staleBefore: Date
): keyof typeof unresolvedDeleteOutcome | undefined => {
  if (operation.status === 'error') return 'failed';
  const lastActivity = operation.lastModifiedTime ?? operation.createdTime;
  return provisionState === ProvisionState.deleting &&
    operation.status === 'pending' &&
    lastActivity.getTime() < staleBefore.getTime()
    ? 'stalled'
    : undefined;
};

/**
 * Scheduled detector for v1 provisioning: a `pending` table or base only ever
 * leaves that state from the request that set it. If the process dies between
 * the pending write and the ready write — or the catch branch itself fails —
 * nothing settles it: the row disappears from lists, reads wait and fail, and
 * the space's exact row count throws.
 *
 * This service only observes and alerts; it never writes a resource state or
 * an attempt row (resolving a BYODB route may still run its own migration).
 * A paused-but-live writer cannot be distinguished from a dead one by a
 * heartbeat or by database activity, and flipping its row to `error` would let
 * it later publish `ready` (or storage) over that state. A row whose durable
 * attempt is stale, has no v2 owner and no physical storage, and shows no writer
 * activity is therefore reported as a likely orphan and left `pending`; the
 * attempt is kept as evidence and operators decide.
 *
 * The scan starts from stale `provision_attempt` rows, not from every pending
 * row, so a page of stock or storage-backed rows cannot starve a dead one.
 * Storage present (a copy may still be running — the no-storage window is
 * schema DDL only), unknown owner, an unreadable route and any v2-owned
 * operation are alerted on and left untouched. Stock rows written before this
 * release carry no attempt at all; they are alerted on when sampled.
 *
 * Each round also reports a table deletion that failed, or stalled while its
 * table stays `deleting`, leaving the table unreachable
 * (alertUnresolvedTableDeletes), likewise without changing it.
 */

@Injectable()
export class TableProvisionReconciliationService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(TableProvisionReconciliationService.name);
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private activeRun?: Promise<IProvisionReconciliationSummary | undefined>;
  private lastSummary?: IProvisionReconciliationSummary;
  private attemptOffset = 0;
  /** Attempt generation -> first round it was observed inert (no storage, no writer activity). */
  private readonly inertSeenAt = new Map<string, { at: number; heartbeat: number }>();
  private readonly stockOffset = new Map<ProvisionResourceType, number>();
  /** Last table id of the previous full page of unresolved deletions; unset starts over. */
  private unresolvedDeleteCursor?: string;
  private readonly lastAlertAt = new Map<string, number>();

  constructor(
    private readonly prismaService: PrismaService,
    private readonly dataDbClientManager: DataDbClientManager,
    private readonly distributedLock: DistributedLockService,
    private readonly provisionAttemptService: ProvisionAttemptService,
    private readonly configService: ConfigService
  ) {}

  onApplicationBootstrap() {
    if (!this.isEnabled()) return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): Promise<void> | void {
    this.stopped = true;
    clearInterval(this.timer);
    return this.activeRun?.then(() => undefined);
  }

  private get intervalMs() {
    return parsePositiveInteger(
      this.configService.get<string>('TABLE_PROVISION_RECONCILIATION_INTERVAL_MS'),
      defaultIntervalMs
    );
  }

  private get staleMs() {
    return resolveProvisionWindows((key) => this.configService.get<string>(key)).staleMs;
  }

  /**
   * How long a writer's heartbeat lease stays valid. Writers renew it every ten
   * seconds for as long as their provisioning process runs; a row whose lease
   * expired has no live writer to fence against.
   */
  private get leaseMs() {
    return resolveProvisionWindows((key) => this.configService.get<string>(key)).leaseMs;
  }

  private get confirmationMs() {
    return parseNonNegativeInteger(
      this.configService.get<string>('TABLE_PROVISION_RECONCILIATION_CONFIRMATION_MS'),
      this.intervalMs
    );
  }

  private get batchSize() {
    return parsePositiveInteger(
      this.configService.get<string>('TABLE_PROVISION_RECONCILIATION_BATCH_SIZE'),
      defaultBatchSize
    );
  }

  private isEnabled() {
    return parseBoolean(
      this.configService.get<string>('TABLE_PROVISION_RECONCILIATION_ENABLED'),
      true
    );
  }

  /**
   * One reconciliation round. Concurrent calls in this process are ignored;
   * across instances the Redis lock decides, and when Redis is unavailable
   * every instance may run — the conditional update below keeps that safe.
   */
  async runOnce(): Promise<IProvisionReconciliationSummary | undefined> {
    if (this.stopped) return undefined;
    if (this.activeRun) return this.activeRun;

    this.activeRun = (async () => {
      let summary: IProvisionReconciliationSummary | undefined;
      await this.distributedLock.runExclusive(lockName, lockTtlSeconds, async () => {
        summary = await this.sweep();
      });
      if (summary) this.lastSummary = summary;
      return summary ?? this.lastSummary;
    })();

    try {
      return await this.activeRun;
    } finally {
      this.activeRun = undefined;
    }
  }

  private async readDatabaseNow(): Promise<Date | undefined> {
    try {
      const rows =
        await this.prismaService.$queryRawUnsafe<Array<{ now: Date }>>('SELECT now() AS "now"');
      if (rows[0]?.now instanceof Date) return rows[0].now;
    } catch {
      // Compared against leases written with now(); a pod clock would expire
      // live writers early, so skip the sweep rather than guess.
    }
    return undefined;
  }

  private async sweep(): Promise<IProvisionReconciliationSummary> {
    // Compare against the database clock: heartbeats are written with now(),
    // so the reconciler must not trust its own clock for the lease.
    const dbNow = await this.readDatabaseNow();
    if (!dbNow) {
      this.logger.warn('Skipping the provision reconciliation sweep: database clock unavailable');
      return { scannedTables: 0, scannedBases: 0, alerted: 0, probeUnavailable: 0 };
    }
    const staleBefore = new Date(dbNow.getTime() - this.staleMs);
    const leaseBefore = new Date(dbNow.getTime() - this.leaseMs);

    // Newest first: a dead attempt must not queue behind storage-backed ones.
    // The heartbeat filter is the fence: a live process keeps its lease fresh,
    // so its row is not even considered, whatever it is doing.
    const attempts = await this.prismaService.provisionAttempt.findMany({
      where: { startedTime: { lt: staleBefore }, heartbeatTime: { lt: leaseBefore } },
      select: {
        resourceType: true,
        resourceId: true,
        attemptId: true,
        startedTime: true,
        heartbeatTime: true,
      },
      orderBy: [{ startedTime: 'desc' }, { resourceId: 'desc' }],
      skip: this.attemptOffset,
      take: this.batchSize,
    });
    // Rotate through retained attempts (storage-backed or v2-owned rows stay
    // put); a full page advances the window, a short page wraps around.
    this.attemptOffset =
      attempts.length === this.batchSize ? this.attemptOffset + attempts.length : 0;

    const attemptGeneration = new Map<
      string,
      { attemptId: string; startedTime: Date; heartbeatTime: Date }
    >();
    for (const attempt of attempts) {
      attemptGeneration.set(`${attempt.resourceType}:${attempt.resourceId}`, {
        attemptId: attempt.attemptId,
        startedTime: attempt.startedTime,
        heartbeatTime: attempt.heartbeatTime,
      });
    }
    const tableIds = attempts
      .filter((attempt) => attempt.resourceType === 'table')
      .map((attempt) => attempt.resourceId);
    const baseIds = attempts
      .filter((attempt) => attempt.resourceType === 'base')
      .map((attempt) => attempt.resourceId);

    const staleWhere = {
      provisionState: ProvisionState.pending,
      OR: [
        { lastModifiedTime: { lt: staleBefore } },
        { lastModifiedTime: null, createdTime: { lt: staleBefore } },
      ],
    };

    const [tables, bases] = await Promise.all([
      tableIds.length
        ? this.prismaService.tableMeta.findMany({
            where: {
              ...staleWhere,
              id: { in: tableIds },
              deletedTime: null,
              base: { deletedTime: null },
            },
            select: {
              id: true,
              baseId: true,
              dbTableName: true,
              createdTime: true,
              lastModifiedTime: true,
            },
          })
        : [],
      baseIds.length
        ? this.prismaService.base.findMany({
            where: { ...staleWhere, id: { in: baseIds }, deletedTime: null },
            select: { id: true, createdTime: true, lastModifiedTime: true },
          })
        : [],
    ]);

    const schemaOperations = await this.loadSchemaOperations(
      tables.map((table) => table.id),
      bases.map((base) => base.id)
    );

    const tablePlans = tables.map((table) => {
      const generation = attemptGeneration.get(`table:${table.id}`)!;
      const candidate = this.toCandidate(
        'table',
        table,
        generation.startedTime,
        schemaOperations,
        staleBefore
      );
      return {
        row: table,
        attemptId: generation.attemptId,
        heartbeatTime: generation.heartbeatTime,
        candidate,
        decision: decideProvisionReconciliation(candidate),
      };
    });
    const basePlans = bases.map((base) => {
      const generation = attemptGeneration.get(`base:${base.id}`)!;
      const candidate = this.toCandidate(
        'base',
        base,
        generation.startedTime,
        schemaOperations,
        staleBefore
      );
      return {
        row: base,
        attemptId: generation.attemptId,
        heartbeatTime: generation.heartbeatTime,
        candidate,
        decision: decideProvisionReconciliation(candidate),
      };
    });

    const storage = await this.probeStorage(
      tablePlans
        .filter((plan) => plan.decision === 'alert_probe_unavailable')
        .map((plan) => plan.row),
      basePlans
        .filter((plan) => plan.decision === 'alert_probe_unavailable')
        .map((plan) => plan.row)
    );

    let alerted = 0;
    let probeUnavailable = 0;
    const now = dbNow.getTime();

    for (const plan of tablePlans) {
      let decision = this.resolveStorageDecision(
        'table',
        plan,
        storage.tables.get(plan.row.id),
        now,
        plan.heartbeatTime
      );
      if (decision === 'alert_termination_observed') {
        const recheck = (await this.probeStorage([plan.row as ITableProvisionRow], [])).tables.get(
          plan.row.id
        );
        decision = this.afterRecheck(decision, recheck, `table:${plan.row.id}:${plan.attemptId}`);
        decision = await this.revalidateGeneration('table', plan, decision);
      }
      if (decision === 'alert_probe_unavailable') {
        probeUnavailable += 1;
        if (this.alert(plan.candidate, decision)) alerted += 1;
        continue;
      }
      if (this.alert(plan.candidate, decision)) {
        alerted += 1;
        if (decision === 'alert_termination_observed') {
          provisionReconciliation.add(1, { resource: 'table', outcome: 'termination_alerted' });
        }
      }
    }

    for (const plan of basePlans) {
      let decision = this.resolveStorageDecision(
        'base',
        plan,
        storage.bases.get(plan.row.id),
        now,
        plan.heartbeatTime
      );
      if (decision === 'alert_termination_observed') {
        const recheck = (await this.probeStorage([], [plan.row as IBaseProvisionRow])).bases.get(
          plan.row.id
        );
        decision = this.afterRecheck(decision, recheck, `base:${plan.row.id}:${plan.attemptId}`);
        decision = await this.revalidateGeneration('base', plan, decision);
      }
      if (decision === 'alert_probe_unavailable') {
        probeUnavailable += 1;
        if (this.alert(plan.candidate, decision)) alerted += 1;
        continue;
      }
      if (this.alert(plan.candidate, decision)) {
        alerted += 1;
        if (decision === 'alert_termination_observed') {
          provisionReconciliation.add(1, { resource: 'base', outcome: 'termination_alerted' });
        }
      }
    }

    // Keep confirmations across rotated batches; expire them only when they are
    // old enough that the evidence no longer means anything.
    for (const [key, seen] of this.inertSeenAt) {
      if (now - seen.at > 24 * 60 * 60_000) this.inertSeenAt.delete(key);
    }
    if (this.inertSeenAt.size > 10_000) this.inertSeenAt.clear();

    alerted += await this.alertStockRows(staleBefore);
    alerted += await this.alertUnresolvedTableDeletes(staleBefore);

    const summary = {
      scannedTables: tables.length,
      scannedBases: bases.length,
      alerted,
      probeUnavailable,
    };
    if (summary.scannedTables || summary.scannedBases || summary.alerted) {
      this.logger.log(`Provision reconciliation round: ${JSON.stringify(summary)}`);
    }
    return summary;
  }

  /**
   * Stock pending rows (no attempt) can only be alerted on. Sampling keeps the
   * signal without turning every round into an unbounded scan of old rows.
   */
  private async alertStockRows(staleBefore: Date) {
    const [tables, bases] = await Promise.all([
      this.sampleStockRows('table', staleBefore),
      this.sampleStockRows('base', staleBefore),
    ]);

    // A sampled row can be owned by a v2 schema operation even without a v1
    // attempt; report that owner instead of a generic unknown-owner alert.
    const schemaOperations = await this.loadSchemaOperations(
      tables.map((table) => table.id),
      bases.map((base) => base.id)
    );
    let alerted = 0;
    for (const table of tables) {
      const candidate = this.toCandidate(
        'table',
        table as unknown as ITableProvisionRow,
        null,
        schemaOperations,
        staleBefore
      );
      if (this.alert(candidate, decideProvisionReconciliation(candidate))) alerted += 1;
    }
    for (const base of bases) {
      const candidate = this.toCandidate(
        'base',
        base as unknown as IBaseProvisionRow,
        null,
        schemaOperations,
        staleBefore
      );
      if (this.alert(candidate, decideProvisionReconciliation(candidate))) alerted += 1;
    }
    return alerted;
  }

  /**
   * Pages through stale pending rows, dropping any that still hold an attempt,
   * until the sample is full. The page size and the scanned-row cap keep every
   * query's parameters bounded, unlike an `id NOT IN` list of every attempt.
   */
  private async sampleStockRows(
    resourceType: ProvisionResourceType,
    staleBefore: Date
  ): Promise<Array<ITableProvisionRow | IBaseProvisionRow>> {
    const staleWhere = {
      provisionState: ProvisionState.pending,
      OR: [
        { lastModifiedTime: { lt: staleBefore } },
        { lastModifiedTime: null, createdTime: { lt: staleBefore } },
      ],
    };
    const picked: Array<ITableProvisionRow | IBaseProvisionRow> = [];
    let offset = this.stockOffset.get(resourceType) ?? 0;
    let scanned = 0;

    while (picked.length < stockAlertSampleSize && scanned < stockAlertScanLimit) {
      const batch =
        resourceType === 'table'
          ? await this.prismaService.tableMeta.findMany({
              where: {
                ...staleWhere,
                deletedTime: null,
                base: { deletedTime: null },
              },
              select: { id: true, baseId: true, createdTime: true, lastModifiedTime: true },
              orderBy: [{ lastModifiedTime: 'asc' }, { id: 'asc' }],
              skip: offset,
              take: stockAlertPageSize,
            })
          : await this.prismaService.base.findMany({
              where: {
                ...staleWhere,
                deletedTime: null,
              },
              select: { id: true, createdTime: true, lastModifiedTime: true },
              orderBy: [{ lastModifiedTime: 'asc' }, { id: 'asc' }],
              skip: offset,
              take: stockAlertPageSize,
            });
      if (!batch.length) {
        offset = 0;
        break;
      }
      scanned += batch.length;

      const owned = new Set(
        (
          await this.prismaService.provisionAttempt.findMany({
            where: { resourceType, resourceId: { in: batch.map((row) => row.id) } },
            select: { resourceId: true },
          })
        ).map((attempt) => attempt.resourceId)
      );
      let examined = 0;
      for (; examined < batch.length && picked.length < stockAlertSampleSize; examined += 1) {
        const row = batch[examined];
        if (!owned.has(row.id))
          picked.push(row as unknown as ITableProvisionRow | IBaseProvisionRow);
      }
      offset += examined;
      if (picked.length >= stockAlertSampleSize) {
        // Rows after the last examined one belong to the next sweep.
        break;
      }
      if (batch.length < stockAlertPageSize) {
        offset = 0;
        break;
      }
    }
    // Keep the position for the next sweep: a long run of owned rows must not
    // hide newer ownerless rows behind the scan cap forever.
    this.stockOffset.set(resourceType, offset);
    return picked;
  }

  private toCandidate(
    resourceType: ProvisionResourceType,
    row: ITableProvisionRow | IBaseProvisionRow,
    attemptStartedTime: Date | null,
    schemaOperations: Set<string>,
    staleBefore: Date
  ): IProvisionReconciliationCandidate {
    return {
      resourceType,
      resourceId: row.id,
      baseId: 'baseId' in row ? row.baseId : row.id,
      deletedTime: null,
      createdTime: row.createdTime,
      lastModifiedTime: row.lastModifiedTime,
      attemptStartedTime,
      hasSchemaOperation: schemaOperations.has(`${resourceType}:${row.id}`),
      staleBefore,
    };
  }

  /** Whether an alert's log line is due: each one repeats at most hourly. */
  private takeAlertLogSlot(key: string) {
    const now = Date.now();
    const last = this.lastAlertAt.get(key);
    if (last !== undefined && now - last < alertCooldownMs) return false;
    if (this.lastAlertAt.size > 5000) {
      for (const [entry, at] of this.lastAlertAt) {
        if (now - at >= alertCooldownMs) this.lastAlertAt.delete(entry);
      }
    }
    this.lastAlertAt.set(key, now);
    return true;
  }

  /**
   * Reports each table a deletion left out of its user's reach (a duplicate or export of its base
   * fails on it too), for someone to check by hand. Nothing resumes a `table.delete` operation
   * (the runner has no handler for it), and nothing here changes it:
   * - failed: the latest deletion is `error`. Its data may already be gone, so a retry could act
   *   on a table in an unknown state.
   * - stalled: the table is still `deleting` behind a deletion its request ended or died without
   *   settling, past the stale window. A newer one may still be running and is skipped.
   * The scan starts from unresolved tables, not operations, behind a cursor that rotates across
   * rounds, so tables recovered since cannot crowd the rest out.
   */
  private async alertUnresolvedTableDeletes(staleBefore: Date) {
    // No table deletedTime filter: a permanent delete from the trash fails or stalls with it set.
    const tables = await this.prismaService.tableMeta.findMany({
      where: {
        provisionState: { in: [ProvisionState.error, ProvisionState.deleting] },
        base: { deletedTime: null },
        ...(this.unresolvedDeleteCursor ? { id: { gt: this.unresolvedDeleteCursor } } : {}),
      },
      select: { id: true, baseId: true, provisionState: true },
      orderBy: { id: 'asc' },
      take: stockAlertScanLimit,
    });
    // A full page moves the cursor on; a short one wraps it to the start.
    this.unresolvedDeleteCursor =
      tables.length === stockAlertScanLimit ? tables[tables.length - 1].id : undefined;
    if (!tables.length) return 0;

    const operations = await this.prismaService.schemaOperation.findMany({
      where: {
        type: 'table.delete',
        resourceType: 'table',
        resourceId: { in: tables.map(({ id }) => id) },
      },
      select: {
        id: true,
        resourceId: true,
        status: true,
        lastError: true,
        createdTime: true,
        lastModifiedTime: true,
      },
      orderBy: [{ createdTime: 'desc' }, { id: 'desc' }],
    });
    // Only each table's latest deletion counts.
    const latest = new Map<string, (typeof operations)[number]>();
    for (const operation of operations) {
      if (!latest.has(operation.resourceId)) latest.set(operation.resourceId, operation);
    }

    let alerted = 0;
    for (const table of tables) {
      const operation = latest.get(table.id);
      if (!operation) continue;
      const reason = unresolvedDeleteReason(table.provisionState, operation, staleBefore);
      if (!reason) continue;
      alerted += 1;
      provisionReconciliation.add(1, {
        resource: 'table',
        outcome: unresolvedDeleteOutcome[reason],
      });
      if (!this.takeAlertLogSlot(`table:${table.id}:unresolved_delete`)) continue;
      this.logger.warn(
        JSON.stringify({
          event: 'table.delete.unresolved',
          reason,
          operationId: operation.id,
          operationStatus: operation.status,
          tableId: table.id,
          baseId: table.baseId,
          provisionState: table.provisionState,
          operationTime: operation.lastModifiedTime ?? operation.createdTime,
          lastError: operation.lastError,
        })
      );
    }
    return alerted;
  }

  private alert(
    candidate: IProvisionReconciliationCandidate,
    decision: ProvisionReconciliationDecision
  ) {
    if (!decision.startsWith('alert_')) return false;

    provisionReconciliation.add(1, { resource: candidate.resourceType, outcome: decision });

    // An alerted row stays pending across every round; the
    // metric keeps the rate visible while the log repeats at most hourly.
    if (!this.takeAlertLogSlot(`${candidate.resourceType}:${candidate.resourceId}:${decision}`)) {
      return true;
    }

    this.logger.warn(
      JSON.stringify({
        event: 'provision.reconciliation.alert',
        resourceType: candidate.resourceType,
        resourceId: candidate.resourceId,
        baseId: candidate.baseId,
        decision,
        createdTime: candidate.createdTime,
        lastModifiedTime: candidate.lastModifiedTime,
        attemptStartedTime: candidate.attemptStartedTime,
      })
    );
    return true;
  }

  /**
   * The scan's heartbeat is only a snapshot: a writer that renewed during this
   * round (or whose generation was replaced) is alive, so the confirmed alert
   * is downgraded to the unconfirmed one.
   */
  private async revalidateGeneration(
    resourceType: ProvisionResourceType,
    plan: { row: ITableProvisionRow | IBaseProvisionRow; attemptId: string; heartbeatTime: Date },
    decision: ProvisionReconciliationDecision
  ): Promise<ProvisionReconciliationDecision> {
    if (decision !== 'alert_termination_observed') return decision;
    const current = await this.prismaService.provisionAttempt.findUnique({
      // eslint-disable-next-line teable/naming-convention -- Prisma composite-key name
      where: { resourceType_resourceId: { resourceType, resourceId: plan.row.id } },
      select: { attemptId: true, heartbeatTime: true },
    });
    if (
      !current ||
      current.attemptId !== plan.attemptId ||
      current.heartbeatTime.getTime() !== plan.heartbeatTime.getTime()
    ) {
      return 'alert_termination_unconfirmed';
    }
    return decision;
  }

  /**
   * A storage result is not enough to prove the writer is gone: require the same
   * attempt generation to have been observed inert in an earlier round, at least
   * one confirmation interval ago. The first sighting only alerts.
   */
  private resolveStorageDecision(
    resourceType: ProvisionResourceType,
    plan: {
      row: ITableProvisionRow | IBaseProvisionRow;
      attemptId: string;
      candidate: IProvisionReconciliationCandidate;
      decision: ProvisionReconciliationDecision;
    },
    probe: IProvisionStorageProbe | undefined,
    now: number,
    heartbeat: Date
  ): ProvisionReconciliationDecision {
    const decision =
      plan.decision === 'alert_probe_unavailable'
        ? probe
          ? decideProvisionReconciliation(plan.candidate, probe)
          : 'alert_probe_unavailable'
        : plan.decision;
    const key = `${resourceType}:${plan.row.id}:${plan.attemptId}`;
    if (
      decision === 'alert_writer_activity' ||
      decision === 'alert_storage_present' ||
      decision === 'alert_probe_unavailable'
    ) {
      // Positive evidence of a live writer or storage, and an unknown probe,
      // all invalidate whatever inertness was accumulated before them.
      this.inertSeenAt.delete(key);
      return decision;
    }
    if (decision !== 'alert_termination_observed') return decision;

    // A renewal under the same attempt ID proves the writer was alive after the
    // first observation, so that observation no longer counts.
    const heartbeatAt = heartbeat.getTime();
    const seen = this.inertSeenAt.get(key);
    if (!seen || seen.heartbeat !== heartbeatAt) {
      this.inertSeenAt.set(key, { at: now, heartbeat: heartbeatAt });
      return 'alert_termination_unconfirmed';
    }
    return now - seen.at >= this.confirmationMs
      ? 'alert_termination_observed'
      : 'alert_termination_unconfirmed';
  }

  /**
   * Re-read storage and activity immediately before the flip. The first probe
   * can race a DDL that commits after its namespace lookup but before the
   * activity query; this second look closes that window.
   */
  private afterRecheck(
    decision: ProvisionReconciliationDecision,
    recheck: IProvisionStorageProbe | undefined,
    key: string
  ): ProvisionReconciliationDecision {
    if (decision !== 'alert_termination_observed') return decision;
    if (!recheck) {
      this.inertSeenAt.delete(key);
      return 'alert_probe_unavailable';
    }
    if (recheck.exists) {
      this.inertSeenAt.delete(key);
      return 'alert_storage_present';
    }
    if (recheck.writerActive) {
      this.inertSeenAt.delete(key);
      return 'alert_writer_activity';
    }
    return 'alert_termination_observed';
  }

  /**
   * Claim the exact attempt generation and flip the row in one transaction.
   *
   * Deleting the generation first fences the flip: a writer that refreshed the
   * attempt after this sweep read it holds a different `attemptId`, so the
   * delete matches nothing and the row stays pending. If the state predicate
   * then fails, the claim is rolled back, keeping the evidence for the next
   * round.
   */
  private async loadSchemaOperations(tableIds: string[], baseIds: string[]) {
    const keys = new Set<string>();
    if (!tableIds.length && !baseIds.length) return keys;

    const rows = await this.prismaService.schemaOperation.findMany({
      where: {
        OR: [
          { resourceType: 'table', resourceId: { in: tableIds } },
          { tableId: { in: tableIds } },
          { resourceType: 'base', resourceId: { in: baseIds } },
        ],
      },
      select: { resourceType: true, resourceId: true, tableId: true },
    });
    for (const row of rows) {
      if (row.resourceType === 'base') {
        keys.add(`base:${row.resourceId}`);
        continue;
      }
      keys.add(`table:${row.resourceId}`);
      if (row.tableId) keys.add(`table:${row.tableId}`);
    }
    return keys;
  }

  /**
   * Physical existence is answered by the database the resource's data lives
   * in, never the metadata database: a BYODB-bound space keeps its tables in
   * the customer database, so a meta-DB answer would be wrong in both
   * directions. A probe that cannot reach the routed database is unknown, not
   * "missing" — those rows wait for the next round.
   */
  private async routeKey(baseId: string) {
    try {
      return (await this.dataDbClientManager.getDataDatabaseForBase(baseId)).cacheKey;
    } catch {
      return undefined;
    }
  }

  /**
   * Statements still running (or held open in a transaction) on the routed
   * database. An uncommitted `CREATE TABLE` is invisible to `to_regclass`, so
   * this is what distinguishes "the writer is mid-DDL" from "the writer is gone".
   * Idle pooled sessions keep their last query text, so only non-idle sessions
   * count; parameter placeholders keep our own probes out of the match.
   */
  private async readProvisioningActivity(knex: Knex, connection: PoolClient) {
    const sameRole = (row: {
      userSysId: string | number | null;
      ownRole: string | number | null;
    }) => row.userSysId != null && String(row.userSysId) === String(row.ownRole);

    // `track_activities` is per session, so the probe's own setting proves
    // nothing about the writer's. A client backend that hides its state or
    // query (tracking disabled for it) makes the whole answer unknown.
    // PostgreSQL reports `state = 'disabled'` (and clears `query`) for a backend
    // whose `track_activities` is off. Other roles cannot be the writer (it
    // uses this connection role), so only same-role rows fail the guard; a
    // readable row of any role still counts as activity below.
    const { rows } = await knex
      .raw<{
        rows: Array<{
          backendType: string | null;
          state: string | null;
          query: string | null;
          userSysId: string | number | null;
          ownRole: string | number | null;
        }>;
      }>(
        `SELECT backend_type AS "backendType", state, query, usesysid AS "userSysId",
                (SELECT usesysid FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS "ownRole"
           FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND datname = current_database()`
      )
      .connection(connection);
    if (
      rows.some(
        (row) =>
          sameRole(row) &&
          (row.backendType == null || row.state == null || row.state === 'disabled')
      )
    ) {
      throw new Error('Activity of a backend on the routed database is not observable');
    }
    return rows
      .filter(
        (row) =>
          row.backendType === 'client backend' &&
          row.state !== 'idle' &&
          (row.query ?? '').length > 0
      )
      .map((row) => row.query ?? '');
  }

  private async probeStorage(tables: ITableProvisionRow[], bases: IBaseProvisionRow[]) {
    const tableStorage = new Map<string, IProvisionStorageProbe>();
    const baseStorage = new Map<string, IProvisionStorageProbe>();
    const routes = new Map<string, string>();

    const tablesByBase = new Map<string, ITableProvisionRow[]>();
    for (const table of tables) {
      const group = tablesByBase.get(table.baseId) ?? [];
      group.push(table);
      tablesByBase.set(table.baseId, group);
    }

    for (const [baseId, group] of tablesByBase) {
      // A row whose qualified storage name is unusable cannot be judged missing;
      // keep it unresolved so it is audited instead of classified on a guess.
      const probes = group
        .map((table) => {
          const [schema, name, ...rest] = (table.dbTableName ?? '').split('.');
          if (!schema || !name || rest.length) return undefined;
          return {
            tableId: table.id,
            quotedName: `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`,
          };
        })
        .filter((probe): probe is { tableId: string; quotedName: string } => Boolean(probe));
      if (!probes.length) continue;

      try {
        const routeBefore = await this.routeKey(baseId);
        if (!routeBefore) {
          throw new Error('Project routing is unavailable');
        }
        const present = new Set<string>();
        let activity: string[] = [];
        await this.dataDbClientManager.withDataKnexConnectionForBase(
          baseId,
          async (knex, connection) => {
            const { rows } = await knex
              .raw<{ rows: Array<{ name: string }> }>(
                'SELECT name FROM unnest(?::text[]) AS name WHERE to_regclass(name) IS NOT NULL',
                [probes.map((probe) => probe.quotedName)]
              )
              .connection(connection);
            for (const row of rows) present.add(row.name);
            activity = await this.readProvisioningActivity(knex, connection);
          }
        );
        // A data-db move between the probe and the update can switch routes
        // (and drop the source schema); only trust a result from a stable route.
        if ((await this.routeKey(baseId)) !== routeBefore) {
          throw new Error('Project routing changed during the storage probe');
        }
        routes.set(baseId, routeBefore);
        for (const probe of probes) {
          tableStorage.set(probe.tableId, {
            exists: present.has(probe.quotedName),
            writerActive: activity.some((query) => query.includes(probe.quotedName)),
          });
        }
      } catch (error) {
        this.logger.warn(
          JSON.stringify({
            event: 'provision.reconciliation.storage_probe_failed',
            resourceType: 'table',
            baseId,
            tableIds: probes.map((probe) => probe.tableId),
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }

    for (const base of bases) {
      try {
        const routeBefore = await this.routeKey(base.id);
        if (!routeBefore) {
          throw new Error('Project routing is unavailable');
        }
        let schemaPresent = false;
        let activity: string[] = [];
        await this.dataDbClientManager.withDataKnexConnectionForBase(
          base.id,
          async (knex, connection) => {
            const { rows } = await knex
              .raw<{ rows: Array<{ nspname: string }> }>(
                'SELECT nspname FROM pg_namespace WHERE nspname = ?',
                [base.id]
              )
              .connection(connection);
            schemaPresent = rows.length > 0;
            activity = await this.readProvisioningActivity(knex, connection);
          }
        );
        if ((await this.routeKey(base.id)) !== routeBefore) {
          throw new Error('Project routing changed during the storage probe');
        }
        routes.set(base.id, routeBefore);
        const quotedSchema = quoteIdentifier(base.id);
        baseStorage.set(base.id, {
          exists: schemaPresent,
          writerActive: activity.some((query) => query.includes(quotedSchema)),
        });
      } catch (error) {
        this.logger.warn(
          JSON.stringify({
            event: 'provision.reconciliation.storage_probe_failed',
            resourceType: 'base',
            baseId: base.id,
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }

    return { tables: tableStorage, bases: baseStorage, routes };
  }
}
