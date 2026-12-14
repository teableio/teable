import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { Response } from 'node-fetch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeFetch } from '../../../utils/ssrf-http';
import type {
  ComputedAnomaly,
  ComputedAnomalyMonitorCursors,
  ComputedAnomalyReadResult,
} from './computed-anomalies';
import { ComputedAnomalyNotificationService } from './computed-anomaly-notification.service';

vi.mock('../../../utils/ssrf-http', () => ({ safeFetch: vi.fn() }));

const config = { publicOrigin: 'https://example.test/' };
const row: ComputedAnomaly = {
  spaceId: 'spcExample',
  baseId: 'bseExample',
  tableId: 'tblExample',
  fieldId: 'fldExample',
  taskId: 'cuo1',
  changeType: 'field-backfill',
  severity: 'warning',
  reasons: ['source_lag'],
  sourceLagSeconds: 125,
  slowBatches: 0,
  timeouts: 0,
  taskCount: 1,
  status: 'pending',
};
const snapshot = (...rows: ComputedAnomaly[]): ComputedAnomalyReadResult => ({
  rows,
  unavailable: false,
  truncated: false,
});

beforeEach(() => {
  vi.stubEnv('V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL', undefined);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(safeFetch).mockReset();
});

describe('computed anomaly notifications', () => {
  it('probes each missing (tableId, fieldId, changeType) scope independently and respects probe budget on partial failures', async () => {
    vi.useFakeTimers();
    const service = new ComputedAnomalyNotificationService(config);
    const scopeA = { ...row, fieldId: 'fldA', taskId: 'cuoA', changeType: 'field-backfill' };
    const scopeB = { ...row, fieldId: 'fldA', taskId: 'cuoB', changeType: 'update' };
    const scopeTable = { ...row, fieldId: undefined, taskId: 'cuoTbl', changeType: 'update' };
    await service.sample(async () => snapshot(scopeA, scopeB, scopeTable));

    const calls: Array<{ tableId?: string; scope?: unknown }> = [];
    await service.sample(async (tableId, _cursors, scope) => {
      if (!tableId) return { ...snapshot(), truncated: true };
      calls.push({ tableId, scope });
      if (scope?.changeType === 'field-backfill') return { ...snapshot(), truncated: true };
      if (scope?.changeType === 'update' && scope.fieldId === 'fldA') {
        throw new Error('temporary read failure');
      }
      return snapshot();
    });

    expect(calls).toEqual([
      {
        tableId: row.tableId,
        scope: { tableId: row.tableId, fieldId: 'fldA', changeType: 'field-backfill' },
      },
      {
        tableId: row.tableId,
        scope: { tableId: row.tableId, fieldId: 'fldA', changeType: 'update' },
      },
      {
        tableId: row.tableId,
        scope: { tableId: row.tableId, fieldId: undefined, changeType: 'update' },
      },
    ]);
    // Only scopeTable returned a complete empty result. Truncated/failed probes never recover.
    expect(Logger.prototype.log).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.log).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'recovered', taskId: 'cuoTbl', fieldId: undefined })
    );

    // Both remaining scopes recover once complete; scopeA can re-open immediately within cooldown.
    await service.sample(async (tableId) =>
      tableId ? snapshot() : { ...snapshot(), truncated: true }
    );
    expect(Logger.prototype.log).toHaveBeenCalledTimes(3);
    await service.sample(async () => snapshot(scopeA));
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'opened', taskId: 'cuoA' })
    );
  });

  it('keeps MAX_RECOVERY_PROBES budget and rotates incomplete scopes without starving later scopes', async () => {
    const service = new ComputedAnomalyNotificationService(config);
    const tracked = Array.from({ length: 9 }, (_, i) => ({
      ...row,
      fieldId: `fld-${i}`,
      taskId: `task-${i}`,
    }));
    await service.sample(async () => snapshot(...tracked));

    const probed: string[] = [];
    await service.sample(async (tableId, _cursors, scope) => {
      if (!tableId) return { ...snapshot(), truncated: true };
      probed.push(scope!.fieldId!);
      return scope!.fieldId === 'fld-0' ? { ...snapshot(), truncated: true } : snapshot();
    });
    expect(probed).toHaveLength(8);
    expect(probed).not.toContain('fld-8');

    // On the next cycle, fld-8 is probed instead of being starved by truncated fld-0.
    probed.length = 0;
    await service.sample(async (tableId, _cursors, scope) => {
      if (!tableId) return { ...snapshot(), truncated: true };
      probed.push(scope!.fieldId!);
      return snapshot();
    });
    expect(probed).toEqual(['fld-8', 'fld-0']);
    expect(Logger.prototype.log).toHaveBeenCalledTimes(9);
  });

  it('deduplicates continuations by field, escalates immediately and sends one reminder per cooldown', async () => {
    vi.useFakeTimers();
    const service = new ComputedAnomalyNotificationService(config);
    await service.sample(async () => snapshot(row, { ...row, fieldId: 'fldOther' }));
    expect(Logger.prototype.warn).toHaveBeenCalledTimes(2);
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        transition: 'opened',
        tableOpsUrl:
          'https://example.test/admin/table-ops/query?tableId=tblExample&section=computed&computedTaskId=cuo1',
      })
    );
    const next = { ...row, taskId: 'cuo2' };
    await service.sample(async () => snapshot(next));
    expect(Logger.prototype.warn).toHaveBeenCalledTimes(2);
    const critical = { ...next, severity: 'critical' as const };
    await service.sample(async () => snapshot(critical));
    const dead: ComputedAnomaly = { ...critical, reasons: ['dead_letter'] };
    await service.sample(async () => snapshot(dead));
    vi.advanceTimersByTime(299999);
    await service.sample(async () => snapshot(dead));
    expect(Logger.prototype.error).toHaveBeenCalledTimes(2);
    expect(Logger.prototype.error).toHaveBeenLastCalledWith(
      expect.objectContaining({ transition: 'escalated', taskId: 'cuo2' })
    );
    vi.advanceTimersByTime(1);
    await service.sample(async () => snapshot(dead));
    expect(Logger.prototype.error).toHaveBeenLastCalledWith(
      expect.objectContaining({ transition: 'ongoing' })
    );
  });

  it('requires a complete targeted probe and announces recovery exactly once', async () => {
    const service = new ComputedAnomalyNotificationService(config);
    await service.sample(async () => snapshot(row));
    for (const probe of [
      { ...snapshot(), unavailable: true },
      { ...snapshot(), truncated: true },
      snapshot(row),
    ]) {
      await service.sample(async (id) => (id === row.tableId ? probe : snapshot()));
    }
    expect(Logger.prototype.log).not.toHaveBeenCalled();
    await service.sample(async (id) =>
      id === row.tableId ? snapshot() : { ...snapshot(), unavailable: true }
    );
    await service.sample(async () => snapshot());
    expect(Logger.prototype.log).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.log).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'recovered', fieldId: row.fieldId })
    );
  });

  it('keeps dead-letter evidence when partial pages show only live work for the same field', async () => {
    const service = new ComputedAnomalyNotificationService(config);
    const dead: ComputedAnomaly = {
      ...row,
      taskId: 'archived',
      status: 'dead',
      severity: 'critical',
      reasons: ['dead_letter'],
    };
    await service.sample(async () => snapshot(dead));
    for (let cycle = 0; cycle < 3; cycle++) {
      await service.sample(async () => ({ ...snapshot(row), truncated: true }));
      await service.sample(async () => ({ ...snapshot(dead), truncated: true }));
    }
    expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.log).not.toHaveBeenCalled();
  });

  it('keeps critical severity when a later partial page only shows a warning', async () => {
    const service = new ComputedAnomalyNotificationService(config);
    const critical = { ...row, severity: 'critical' as const, sourceLagSeconds: 301 };
    for (const task of [critical, row, critical]) {
      await service.sample(async () => ({ ...snapshot(task), truncated: true }));
    }
    expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
    await service.sample(async () => snapshot(row));
    await service.sample(async () => snapshot(critical));
    expect(Logger.prototype.error).toHaveBeenCalledTimes(2);
  });

  it('opens newly discovered fields during a scoped recovery probe', async () => {
    const service = new ComputedAnomalyNotificationService(config);
    await service.sample(async () => snapshot(row));
    const next = { ...row, fieldId: 'other', taskId: 'new-task', severity: 'critical' as const };
    await service.sample(async (tableId) =>
      tableId ? snapshot(next) : { ...snapshot(), truncated: true }
    );
    expect(Logger.prototype.log).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'recovered', fieldId: row.fieldId })
    );
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      expect.objectContaining({ transition: 'opened', taskId: 'new-task' })
    );
  });

  it('reports a newly sampled critical field when persistent dead letters fill the tracking cache', async () => {
    vi.useFakeTimers();
    const service = new ComputedAnomalyNotificationService(config);
    const dead = Array.from({ length: 1000 }, (_, i): ComputedAnomaly => ({
      ...row,
      taskId: `dead-${i}`,
      fieldId: `old-${i}`,
      status: 'dead',
      severity: 'critical',
      reasons: ['dead_letter'],
      sourceLagSeconds: 3600,
    }));
    const delayed: ComputedAnomaly = {
      ...row,
      taskId: 'delayed',
      fieldId: 'new-field',
      severity: 'critical',
      sourceLagSeconds: 301,
    };
    const incomplete = (rows: ComputedAnomaly[]): ComputedAnomalyReadResult => ({
      rows,
      truncated: true,
      unavailable: false,
    });
    await service.sample(async () => incomplete(dead));
    for (let cycle = 0; cycle < 4; cycle++) {
      vi.advanceTimersByTime(1000);
      await service.sample(async (tableId) =>
        incomplete(tableId ? [] : cycle % 2 === 0 ? [...dead, delayed] : dead.slice(1))
      );
    }
    const delayedEvents = vi
      .mocked(Logger.prototype.error)
      .mock.calls.filter(
        ([event]) => event && typeof event === 'object' && event.taskId === 'delayed'
      );
    expect(delayedEvents).toEqual([
      [expect.objectContaining({ transition: 'opened', taskId: 'delayed' })],
    ]);
    expect(Logger.prototype.log).not.toHaveBeenCalled();
  });

  it('drains queued webhook alerts over repeated samples with an unchanged backlog', async () => {
    vi.useFakeTimers();
    vi.stubEnv(
      'V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL',
      'https://open.feishu.cn/open-apis/bot/v2/hook/private'
    );
    const send = vi.mocked(safeFetch).mockImplementation(async () => new Response('{"code":0}'));
    const service = new ComputedAnomalyNotificationService(config);
    const dead = Array.from({ length: 500 }, (_, i): ComputedAnomaly => ({
      ...row,
      taskId: `dead-${i}`,
      fieldId: `old-${i}`,
      status: 'dead',
      severity: 'critical',
      reasons: ['dead_letter'],
      sourceLagSeconds: 3600,
    }));
    const delayed: ComputedAnomaly = {
      ...row,
      taskId: 'delayed',
      fieldId: 'new-field',
      severity: 'critical',
      sourceLagSeconds: 301,
    };
    await service.sample(async () => snapshot(...dead, delayed));
    expect(send.mock.calls[0][1]?.body).toContain('computedTaskId=delayed');
    expect(send.mock.calls[0][1]?.body).not.toContain('computedTaskId=dead-499');
    for (let cycle = 0; cycle < 25; cycle++) {
      vi.advanceTimersByTime(1000);
      await service.sample(async () => snapshot(...dead, delayed));
    }
    const messages = send.mock.calls.map(([, request]) => String(request?.body)).join('\n');
    expect(messages).toContain('computedTaskId=dead-499');
    expect(messages.match(/computedTaskId=delayed/g)).toHaveLength(1);
    expect(Logger.prototype.log).not.toHaveBeenCalled();
  });

  it('delivers the original escalation and a later recovery even when both batches overflow', async () => {
    vi.stubEnv(
      'V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL',
      'https://open.feishu.cn/open-apis/bot/v2/hook/private'
    );
    const send = vi.mocked(safeFetch).mockImplementation(async () => new Response('{"code":0}'));
    const service = new ComputedAnomalyNotificationService(config);
    const recovering = { ...row, fieldId: 'recovering', taskId: 'closing' };
    await service.sample(async () => snapshot(row, recovering));
    const critical = {
      ...row,
      taskId: 'urgent',
      severity: 'critical' as const,
      sourceLagSeconds: 301,
    };
    const busy = Array.from({ length: 40 }, (_, i) => ({
      ...critical,
      taskId: `busy-${i}`,
      fieldId: `f-${i}`,
    }));
    await service.sample(async () => snapshot(...busy, critical, recovering));
    await service.sample(async () => snapshot(...busy, row));
    expect(send.mock.calls[2][1]?.body).not.toContain('recovered');
    await service.sample(async () => snapshot(...busy, row));
    const message = String(send.mock.calls[3][1]?.body);
    expect(message).toContain('escalated (critical)');
    expect(message).toContain('computedTaskId=urgent');
    expect(message).toContain('recovered (warning)');
    expect(message).toContain('computedTaskId=closing');
  });

  it('sends only scoped evidence to an official bot and never logs rejected webhook details', async () => {
    const send = vi.mocked(safeFetch).mockRejectedValue(new Error('private'));
    vi.stubEnv(
      'V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL',
      'https://example.test/open-apis/bot/v2/hook/private'
    );
    await new ComputedAnomalyNotificationService(config).sample(async () => snapshot(row));
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv(
      'V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL',
      'https://open.feishu.cn/open-apis/bot/v2/hook/private'
    );
    await new ComputedAnomalyNotificationService(config).sample(async () => snapshot(row));
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0][1]?.body;
    expect(message).toContain('computedTaskId=cuo1');
    expect(message).toContain('spcExample / bseExample / tblExample / fldExample');
    expect(message).toContain('tasks=1 · lag=125s');
    expect(Logger.prototype.warn).toHaveBeenLastCalledWith({
      event: 'computed:outbox:anomaly_webhook_failed',
    });
    expect(JSON.stringify(vi.mocked(Logger.prototype.warn).mock.calls)).not.toContain('private');
  });

  it.runIf(process.env.TEABLE_COMPUTED_TEST_REDIS_SOCKET)(
    'retries a rejected overflow batch on the next replica until the bot accepts it',
    async () => {
      const prefix = randomUUID();
      vi.stubEnv('BACKEND_QUEUE_PREFIX', prefix);
      vi.stubEnv(
        'V2_COMPUTED_ANOMALY_FEISHU_WEBHOOK_URL',
        'https://open.feishu.cn/open-apis/bot/v2/hook/private'
      );
      const send = vi
        .mocked(safeFetch)
        .mockResolvedValueOnce(new Response('{"code":0}'))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(new Response('{"code":0}'));
      const redis = new Redis({
        path: process.env.TEABLE_COMPUTED_TEST_REDIS_SOCKET!,
        maxRetriesPerRequest: 1,
      });
      try {
        const rows = Array.from({ length: 21 }, (_, i) => ({
          ...row,
          fieldId: `f-${i}`,
          taskId: `task-${i}`,
        }));
        for (let cycle = 0; cycle < 4; cycle++) {
          const replica = new ComputedAnomalyNotificationService(config, {
            client: Promise.resolve(redis),
          } as never);
          await replica.sample(async () => snapshot(...rows));
        }
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[1][1]?.body).toContain('computedTaskId=task-20');
        expect(send.mock.calls[2][1]?.body).toEqual(send.mock.calls[1][1]?.body);
        expect(Logger.prototype.warn).toHaveBeenCalledWith({
          event: 'computed:outbox:anomaly_webhook_failed',
        });
      } finally {
        await redis.del(
          ...['lease', 'active', 'cursor', 'pending'].map(
            (key) => `{${prefix}:computed-anomalies}:${key}`
          )
        );
        redis.disconnect();
      }
    }
  );

  it.runIf(process.env.TEABLE_COMPUTED_TEST_REDIS_SOCKET)(
    'excludes competing replicas and rejects a stale lease before sending',
    async () => {
      const prefix = randomUUID();
      vi.stubEnv('BACKEND_QUEUE_PREFIX', prefix);
      const lease = `{${prefix}:computed-anomalies}:lease`;
      const active = `{${prefix}:computed-anomalies}:active`;
      const cursorKey = `{${prefix}:computed-anomalies}:cursor`;
      const redis = new Redis({
        path: process.env.TEABLE_COMPUTED_TEST_REDIS_SOCKET!,
        maxRetriesPerRequest: 1,
      });
      try {
        const queue = { client: Promise.resolve(redis) };
        const first = new ComputedAnomalyNotificationService(config, queue as never);
        const second = new ComputedAnomalyNotificationService(config, queue as never);
        const nextCursors: ComputedAnomalyMonitorCursors = new Map([
          [
            'target',
            {
              active: 'last-active',
              dead: 'last-task',
              fullTableRuns: [['scope', ['one', 'two']]],
            },
          ],
        ]);
        const read = vi.fn(async (_tableId?: string, _cursors?: ComputedAnomalyMonitorCursors) => ({
          ...snapshot(row),
          nextCursors,
        }));
        await first.sample(async () => {
          await second.sample(read);
          expect(read).not.toHaveBeenCalled();
          await redis.set(lease, 'new-owner');
          return { ...snapshot(row), nextCursors };
        });
        expect(await redis.get(lease)).toBe('new-owner');
        expect(await redis.get(active)).toBeNull();
        expect(await redis.get(cursorKey)).toBeNull();
        expect(Logger.prototype.warn).not.toHaveBeenCalled();
        await redis.del(lease);
        await first.sample(read);
        await second.sample(read);
        expect(read).toHaveBeenLastCalledWith(undefined, nextCursors);
        expect(Logger.prototype.warn).toHaveBeenCalledTimes(1);
        await second.sample(async () => snapshot());
        expect(Logger.prototype.log).toHaveBeenCalledWith(
          expect.objectContaining({ transition: 'recovered' })
        );
        expect(await redis.get(active)).toBe('[]');
      } finally {
        await redis.del(lease, active, cursorKey);
        redis.disconnect();
      }
    }
  );
});
