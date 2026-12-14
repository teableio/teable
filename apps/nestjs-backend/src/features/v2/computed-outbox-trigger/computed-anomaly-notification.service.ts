import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { BaseConfig, type IBaseConfig } from '../../../configs/base.config';
import { safeFetch } from '../../../utils/ssrf-http';
import type {
  ComputedAnomaly,
  ComputedAnomalyMonitorCursors,
  ComputedAnomalyReadResult,
} from './computed-anomalies';
import { COMPUTED_OUTBOX_WAKEUP_QUEUE } from './constants';

const COOLDOWN_MS = 5 * 60_000;
const LEASE_MS = 2 * 60_000;
const MAX_RECOVERY_PROBES = 8;
const MAX_TRACKED = 1_000;
const MAX_WEBHOOK_ALERTS = 20;

// Ownership is checked at commit as well as acquisition. A stalled replica whose
// lease expired cannot overwrite newer cluster state or deliver stale alerts.
const SAVE_ALERTS = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[2], ARGV[2])
  redis.call('SET', KEYS[3], ARGV[3])
  if ARGV[4] == 'off' then
    redis.call('DEL', KEYS[4])
    return {0, {}}
  end
  if #ARGV > 4 then
    redis.call('RPUSH', KEYS[4], unpack(ARGV, 5))
    redis.call('LTRIM', KEYS[4], 0, ${MAX_TRACKED - 1})
  end
  return {redis.call('LLEN', KEYS[4]), redis.call('LRANGE', KEYS[4], 0, ${MAX_WEBHOOK_ALERTS - 1})}
`;
// Only the owner that received the webhook acknowledgement may consume the batch.
const RELEASE_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  if tonumber(ARGV[2]) > 0 then redis.call('LTRIM', KEYS[2], ARGV[2], -1) end
  return redis.call('DEL', KEYS[1])
`;

type AlertState = {
  anomaly: ComputedAnomaly;
  announcedAt: number;
};
type Transition = {
  kind: 'opened' | 'escalated' | 'ongoing' | 'recovered';
  anomaly: ComputedAnomaly;
};
type Delivery = { alerts: Transition[]; overflow: number };
export type ComputedAnomalyRecoveryScope = {
  tableId: string;
  fieldId?: string;
  changeType: string;
};
type ReadAnomalies = (
  tableId?: string,
  cursors?: ComputedAnomalyMonitorCursors,
  scope?: ComputedAnomalyRecoveryScope
) => Promise<ComputedAnomalyReadResult & { nextCursors?: ComputedAnomalyMonitorCursors }>;

const identity = (row: ComputedAnomaly): string =>
  JSON.stringify([row.baseId, row.tableId, row.fieldId, row.changeType]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isComputedAnomaly = (value: unknown): value is ComputedAnomaly =>
  isRecord(value) &&
  typeof value.baseId === 'string' &&
  typeof value.tableId === 'string' &&
  typeof value.taskId === 'string' &&
  typeof value.changeType === 'string' &&
  (value.severity === 'warning' || value.severity === 'critical') &&
  Array.isArray(value.reasons) &&
  typeof value.sourceLagSeconds === 'number' &&
  typeof value.slowBatches === 'number' &&
  typeof value.timeouts === 'number' &&
  typeof value.taskCount === 'number' &&
  typeof value.status === 'string';

// A partial page can omit the task that triggered the current severity.
const canReplaceEvidence = (
  partial: boolean,
  previous: ComputedAnomaly | undefined,
  next: ComputedAnomaly
) => {
  if (!partial || !previous) return true;
  if (previous.severity === 'critical' && next.severity === 'warning') return false;
  return !previous.reasons.includes('dead_letter') || next.reasons.includes('dead_letter');
};

const parseEntries = (raw: string | null): unknown[] => {
  if (!raw) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
};

// Preserve order between samples, including an opening followed by its recovery.
// Within one sample, report fresh critical work before old dead letters and reminders.
const deliveryPriority = ({ kind, anomaly }: Transition) => {
  if (kind === 'ongoing' || kind === 'recovered' || anomaly.severity !== 'critical') return 2;
  return anomaly.status === 'dead' ? 1 : 0;
};

const parseFullTableRuns = (value: unknown): Array<[string, string[]]> | undefined => {
  if (!Array.isArray(value)) return;
  return value.filter(
    (entry): entry is [string, string[]] =>
      Array.isArray(entry) &&
      typeof entry[0] === 'string' &&
      Array.isArray(entry[1]) &&
      entry[1].length <= 2 &&
      entry[1].every((id: unknown) => typeof id === 'string')
  );
};

@Injectable()
export class ComputedAnomalyNotificationService {
  private readonly logger = new Logger(ComputedAnomalyNotificationService.name);
  private readonly keyPrefix = `{${process.env.BACKEND_QUEUE_PREFIX ?? 'bull'}:computed-anomalies}`;
  private readonly fallbackStates = new Map<string, AlertState>();
  private readonly fallbackPending: Transition[] = [];
  private fallbackCursors: ComputedAnomalyMonitorCursors = new Map();
  private fallbackSampling = false;

  constructor(
    @BaseConfig() private readonly baseConfig: Pick<IBaseConfig, 'publicOrigin'>,
    @Optional() @Inject(getQueueToken(COMPUTED_OUTBOX_WAKEUP_QUEUE)) private readonly queue?: Queue
  ) {}

  async sample(read: ReadAnomalies): Promise<void> {
    if (this.fallbackSampling) return;
    try {
      if (this.queue) {
        await this.sampleWithLease(this.queue, read);
        return;
      }
      this.fallbackSampling = true;
      const pending = this.fallbackPending;
      const delivered = await this.scan(
        read,
        this.fallbackStates,
        this.fallbackCursors,
        async (next, events) => {
          this.fallbackCursors = next;
          if (!events) pending.length = 0;
          else pending.push(...events.slice(0, MAX_TRACKED - pending.length));
          const alerts = pending.slice(0, MAX_WEBHOOK_ALERTS);
          return { alerts, overflow: pending.length - alerts.length };
        }
      );
      if (delivered) pending.splice(0, delivered);
    } catch {
      this.logger.warn({ event: 'computed:outbox:anomaly_monitor_failed' });
    } finally {
      this.fallbackSampling = false;
    }
  }

  private async sampleWithLease(queue: Queue, read: ReadAnomalies): Promise<void> {
    const token = randomUUID();
    const leaseKey = `${this.keyPrefix}:lease`;
    const stateKey = `${this.keyPrefix}:active`;
    const cursorKey = `${this.keyPrefix}:cursor`;
    const pendingKey = `${this.keyPrefix}:pending`;
    let delivered = 0;
    const redis = await queue.client;
    if ((await redis.set(leaseKey, token, 'PX', LEASE_MS, 'NX')) !== 'OK') return;
    try {
      const [rawStates, rawCursors] = await Promise.all([
        redis.get(stateKey),
        redis.get(cursorKey),
      ]);
      const states = this.parseStates(rawStates);
      delivered = await this.scan(
        read,
        states,
        this.parseCursors(rawCursors),
        async (next, events) => {
          const saved = (await redis.eval(
            SAVE_ALERTS,
            4,
            leaseKey,
            stateKey,
            cursorKey,
            pendingKey,
            token,
            JSON.stringify([...states]),
            JSON.stringify([...next]),
            events ? 'on' : 'off',
            ...(events ?? []).map((event) => JSON.stringify(event))
          )) as 0 | [number, string[]];
          if (!saved) return;
          const [count, batch] = saved;
          return {
            alerts: batch.map((json) => JSON.parse(json) as Transition),
            overflow: count - batch.length,
          };
        }
      );
    } finally {
      await redis.eval(RELEASE_LEASE, 2, leaseKey, pendingKey, token, delivered);
    }
  }

  private async scan(
    read: ReadAnomalies,
    states: Map<string, AlertState>,
    cursors: ComputedAnomalyMonitorCursors,
    save: (
      next: ComputedAnomalyMonitorCursors,
      events?: Transition[]
    ) => Promise<Delivery | undefined>
  ): Promise<number> {
    const result = await read(undefined, cursors);
    const sampledAt = Date.now();
    const transitions: Transition[] = [];
    await this.assess(result, states, read, sampledAt, transitions);
    const webhook = process.env.V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL;
    if (webhook) transitions.sort((a, b) => deliveryPriority(a) - deliveryPriority(b));
    const events = webhook ? transitions.slice(0, MAX_TRACKED) : undefined;
    const delivery = await save(result.nextCursors ?? cursors, events);
    if (!delivery) return 0;
    for (const transition of transitions) this.report(transition, sampledAt);
    if (!webhook || !delivery.alerts.length) return 0;
    return (await this.sendFeishu(webhook, delivery)) ? delivery.alerts.length : 0;
  }

  private async assess(
    result: ComputedAnomalyReadResult,
    states: Map<string, AlertState>,
    read: ReadAnomalies,
    now: number,
    transitions: Transition[]
  ): Promise<void> {
    const observed = new Set<string>();
    const partial = result.unavailable || result.truncated;
    if (partial) {
      this.logger.debug({
        event: 'computed:outbox:anomaly_probe_incomplete',
        unavailable: result.unavailable,
        truncated: result.truncated,
      });
    }
    const observe = (anomaly: ComputedAnomaly, incomplete: boolean) => {
      const key = identity(anomaly);
      if (!canReplaceEvidence(incomplete, states.get(key)?.anomaly, anomaly)) return;
      observed.add(key);
      this.record(anomaly, states, transitions, now);
    };
    for (const anomaly of result.rows) observe(anomaly, partial);

    // A bounded global sample can omit an active scope. A complete targeted
    // sample of that field and changeType can still prove recovery when unrelated probes fail.
    const missing = new Map<
      string,
      { scope: ComputedAnomalyRecoveryScope; entries: Array<[string, AlertState]> }
    >();
    for (const [key, state] of states) {
      if (observed.has(key)) continue;
      const { tableId, fieldId, changeType } = state.anomaly;
      const scopeKey = JSON.stringify([tableId, fieldId ?? null, changeType]);
      const entry = missing.get(scopeKey);
      if (entry) entry.entries.push([key, state]);
      else
        missing.set(scopeKey, { scope: { tableId, fieldId, changeType }, entries: [[key, state]] });
    }
    if (missing.size) {
      await this.checkRecoveries(missing, states, read, transitions, observed, observe);
    }
    if (states.size > MAX_TRACKED) this.trimStates(states, observed);
  }

  private trimStates(states: Map<string, AlertState>, observed: Set<string>): void {
    // Discovery and logging are independent of the suppression cache. Under
    // sustained overflow an evicted alert may reopen, but eviction cannot
    // announce recovery or prevent a new anomaly from being reported.
    for (const key of states.keys()) {
      if (states.size <= MAX_TRACKED) break;
      if (!observed.has(key)) states.delete(key);
    }
    for (const key of states.keys()) {
      if (states.size <= MAX_TRACKED) break;
      states.delete(key);
    }
  }

  private async checkRecoveries(
    missing: Map<
      string,
      { scope: ComputedAnomalyRecoveryScope; entries: Array<[string, AlertState]> }
    >,
    states: Map<string, AlertState>,
    read: ReadAnomalies,
    transitions: Transition[],
    observed: Set<string>,
    observe: (anomaly: ComputedAnomaly, partial: boolean) => void
  ): Promise<void> {
    const probes = await Promise.all(
      [...missing.entries()].slice(0, MAX_RECOVERY_PROBES).map(async ([scopeKey, { scope }]) => {
        let result: ComputedAnomalyReadResult;
        try {
          result = await read(scope.tableId, undefined, scope);
        } catch {
          result = { rows: [], truncated: false, unavailable: true };
        }
        const partial = result.unavailable || result.truncated;
        return { scopeKey, scope, rows: result.rows, partial };
      })
    );
    for (const { scopeKey, scope, rows, partial } of probes) {
      rows.forEach((anomaly) => {
        if (anomaly.tableId === scope.tableId) observe(anomaly, partial);
      });
      for (const [key, state] of missing.get(scopeKey)?.entries ?? []) {
        if (observed.has(key)) continue;
        states.delete(key);
        if (!partial) {
          transitions.push({ kind: 'recovered', anomaly: state.anomaly });
        } else {
          // Re-insert at the end so an unreachable or truncated scope cannot
          // starve recovery probes for the remaining scopes on every refresh.
          states.set(key, state);
        }
      }
    }
  }

  private parseCursors(raw: string | null): ComputedAnomalyMonitorCursors {
    const cursors: ComputedAnomalyMonitorCursors = new Map();
    for (const item of parseEntries(raw)) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, cursor] = item;
      if (typeof key !== 'string' || !isRecord(cursor)) continue;
      const active = typeof cursor.active === 'string' ? cursor.active : undefined;
      const dead = typeof cursor.dead === 'string' ? cursor.dead : undefined;
      const fullTableRuns = parseFullTableRuns(cursor.fullTableRuns);
      if (active || dead) cursors.set(key, { active, dead, fullTableRuns });
    }
    return cursors;
  }

  private parseStates(raw: string | null): Map<string, AlertState> {
    const states = new Map<string, AlertState>();
    for (const item of parseEntries(raw)) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, state] = item;
      if (typeof key !== 'string' || !isRecord(state)) continue;
      const { announcedAt, anomaly } = state;
      if (typeof announcedAt !== 'number' || !isComputedAnomaly(anomaly)) continue;
      states.set(key, { anomaly, announcedAt });
    }
    return states;
  }

  private record(
    anomaly: ComputedAnomaly,
    states: Map<string, AlertState>,
    transitions: Transition[],
    now: number
  ): void {
    const key = identity(anomaly);
    const existing = states.get(key);
    if (existing) states.delete(key);
    const escalated =
      existing != null &&
      ((existing.anomaly.severity === 'warning' && anomaly.severity === 'critical') ||
        (!existing.anomaly.reasons.includes('dead_letter') &&
          anomaly.reasons.includes('dead_letter')));
    if (!existing || escalated || now - existing.announcedAt >= COOLDOWN_MS) {
      transitions.push({
        kind: !existing ? 'opened' : escalated ? 'escalated' : 'ongoing',
        anomaly,
      });
      states.set(key, { anomaly, announcedAt: now });
    } else {
      states.set(key, { ...existing, anomaly });
    }
  }

  private report({ kind, anomaly }: Transition, sampledAt: number): void {
    const event =
      kind === 'recovered' ? 'computed:outbox:anomaly_recovered' : 'computed:outbox:anomaly';
    const evidence = {
      event,
      msg: event,
      transition: kind,
      spaceId: anomaly.spaceId,
      baseId: anomaly.baseId,
      tableId: anomaly.tableId,
      fieldId: anomaly.fieldId,
      taskId: anomaly.taskId,
      runId: anomaly.runId,
      changeType: anomaly.changeType,
      severity: anomaly.severity,
      reasons: anomaly.reasons,
      sourceLagSeconds: anomaly.sourceLagSeconds,
      avgBatchMs: anomaly.avgBatchMs,
      slowBatches: anomaly.slowBatches,
      timeouts: anomaly.timeouts,
      taskCount: anomaly.taskCount,
      status: anomaly.status,
      completedStages: anomaly.completedStages,
      completedSteps: anomaly.completedSteps,
      totalSteps: anomaly.totalSteps,
      lastProgressAt: anomaly.lastProgressAt,
      sampledAt: new Date(sampledAt).toISOString(),
      tableOpsUrl: this.tableOpsUrl(anomaly),
    };
    if (kind === 'recovered') this.logger.log(evidence);
    else if (anomaly.severity === 'critical') this.logger.error(evidence);
    else this.logger.warn(evidence);
  }

  private tableOpsUrl(anomaly: ComputedAnomaly): string {
    const origin = (this.baseConfig.publicOrigin ?? '').replace(/\/+$/, '');
    const params = new URLSearchParams({
      tableId: anomaly.tableId,
      section: 'computed',
      computedTaskId: anomaly.taskId,
    });
    return `${origin}/admin/table-ops/query?${params.toString()}`;
  }

  private async sendFeishu(webhook: string, { alerts, overflow }: Delivery): Promise<boolean> {
    try {
      const url = new URL(webhook);
      if (
        !['https://open.feishu.cn', 'https://open.larksuite.com'].includes(url.origin) ||
        url.username ||
        url.password ||
        !url.pathname.startsWith('/open-apis/bot/v2/hook/')
      )
        throw new Error('Invalid webhook configuration');
      const messages = alerts.map(({ kind, anomaly }) => {
        const scope = [anomaly.spaceId, anomaly.baseId, anomaly.tableId, anomaly.fieldId]
          .filter(Boolean)
          .join(' / ');
        const impact = [
          anomaly.changeType,
          `tasks=${anomaly.taskCount}`,
          `lag=${anomaly.sourceLagSeconds}s`,
          `timeouts=${anomaly.timeouts}`,
          anomaly.avgBatchMs == null ? undefined : `batch=${anomaly.avgBatchMs}ms`,
        ]
          .filter(Boolean)
          .join(' · ');
        return `${kind} (${anomaly.severity}) ${anomaly.reasons.join(', ')}\n${scope}\n${impact}\n${this.tableOpsUrl(anomaly)}`;
      });
      if (overflow) messages.push(`${overflow} more in structured logs`);
      const response = await safeFetch(url.href, {
        method: 'POST',
        redirect: 'error',
        headers: [['Content-Type', 'application/json']],
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `Computed outbox\n${messages.join('\n\n')}` },
        }),
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok || ((await response.json()) as { code?: number }).code !== 0) {
        throw new Error('Webhook delivery rejected');
      }
      return true;
    } catch {
      this.logger.warn({ event: 'computed:outbox:anomaly_webhook_failed' });
      return false;
    }
  }
}
