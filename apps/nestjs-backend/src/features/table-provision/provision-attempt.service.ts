import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@teable/db-main-prisma';
import type { ProvisionResourceType } from './provision-reconciliation-decision';

type AttemptClient = Pick<
  PrismaService,
  'provisionAttempt' | '$executeRawUnsafe' | '$queryRawUnsafe'
>;

/**
 * Durable, best-effort ownership record for one in-flight v1 provisioning.
 *
 * The reconciler uses the attempt as ownership evidence when it alerts on a
 * `pending` resource whose attempt is stale; a resource without an attempt is
 * stock (or foreign) and is alerted on the same way. Nothing here rewrites a
 * resource state. Bookkeeping must never fail the provisioning request itself,
 * so both calls swallow their errors: the worst outcome is an ignored/alerted
 * row, never a broken create.
 *
 * `begin` returns the generation it wrote. `clear` only deletes that exact
 * generation, so a delayed cleanup can never erase a newer writer's attempt.
 * The generation is a UUID rather than the start timestamp: a TIMESTAMPTZ(6)
 * value cannot be compared back through a millisecond Date.
 */
@Injectable()
export class ProvisionAttemptService implements OnModuleDestroy {
  private readonly logger = new Logger(ProvisionAttemptService.name);
  private readonly owner = `${hostname()}:${process.pid}`;
  private readonly heartbeats = new Map<string, { timer: NodeJS.Timeout; cap: NodeJS.Timeout }>();
  private readonly heartbeatMs = 10_000;
  /**
   * Leak guard only: every request stops its timer when it ends (clear or
   * abandon). A timer still running after this cap belongs to a path that was
   * never reached, so it must not renew a dead attempt forever.
   */
  private readonly maxHeartbeatMs = 6 * 60 * 60_000;

  onModuleDestroy() {
    for (const key of this.heartbeats.keys()) this.stopHeartbeat(key);
  }

  /**
   * Keep the lease of this process alive while its provisioning runs. The
   * reconciler refuses a row whose heartbeat is fresh, so a live writer is
   * never flipped even if it is between statements; a dead process stops
   * renewing and its lease expires.
   */
  private startHeartbeat(
    resourceType: ProvisionResourceType,
    resourceId: string,
    attemptId: string
  ) {
    this.stopHeartbeat(attemptId);
    const timer = setInterval(() => {
      void this.renew(this.prismaService, resourceType, resourceId, attemptId).catch(
        (error: unknown) => {
          this.logger.warn(
            `Failed to renew the provision attempt of ${resourceType} ${resourceId}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      );
    }, this.heartbeatMs);
    timer.unref?.();
    const cap = setTimeout(() => this.stopHeartbeat(attemptId), this.maxHeartbeatMs);
    cap.unref?.();
    this.heartbeats.set(attemptId, { timer, cap });
  }

  /**
   * Write the heartbeat with the database clock through the Prisma model, so
   * the value needs no clock synchronization and the write follows whatever
   * schema the model client is bound to.
   */
  private async renew(
    client: AttemptClient,
    resourceType: ProvisionResourceType,
    resourceId: string,
    attemptId: string
  ) {
    const now = await this.readDbNow(client);
    if (!now) return;
    await client.provisionAttempt.updateMany({
      where: { resourceType, resourceId, attemptId },
      data: { heartbeatTime: now },
    });
  }

  private async readDbNow(client: AttemptClient): Promise<Date | undefined> {
    try {
      const rows = await client.$queryRawUnsafe<Array<{ now: Date }>>('SELECT now() AS "now"');
      if (rows[0]?.now instanceof Date) return rows[0].now;
    } catch {
      // Never substitute the pod clock: it could overwrite a fresh lease with
      // an already-expired value.
    }
    return undefined;
  }

  /**
   * Stop renewing without deleting the attempt: the request has ended but its
   * terminal write failed, so the row must stay as evidence for the reconciler.
   */
  abandon(_resourceType: ProvisionResourceType, _resourceId: string, attemptId: string) {
    this.stopHeartbeat(attemptId);
  }

  /**
   * Keyed by generation: a delayed `clear` of an older attempt must never stop
   * the lease of the writer that replaced it.
   */
  private stopHeartbeat(attemptId: string) {
    const entry = this.heartbeats.get(attemptId);
    if (entry) {
      clearInterval(entry.timer);
      clearTimeout(entry.cap);
    }
    this.heartbeats.delete(attemptId);
  }

  constructor(
    private readonly prismaService: PrismaService,
    private readonly configService: ConfigService
  ) {}

  private get leaseMs() {
    const parsed = Number(
      this.configService.get<string>('TABLE_PROVISION_RECONCILIATION_LEASE_MS')
    );
    return Math.max(60_000, Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 300_000);
  }

  /**
   * The fence a writer must pass immediately before physical DDL. It fails when
   * this generation no longer owns the row (the reconciler claimed it), when the
   * lease is stale (the process stopped renewing for the whole lease), or when
   * the database clock cannot be read. A writer that paused past its lease
   * therefore aborts instead of creating storage under an `error` row.
   */
  async assertLease(
    resourceType: ProvisionResourceType,
    resourceId: string,
    attemptId: string
  ): Promise<boolean> {
    const now = await this.readDbNow(this.prismaService);
    if (!now) return false;
    const row = await this.prismaService.provisionAttempt.findUnique({
      // eslint-disable-next-line teable/naming-convention -- Prisma composite-key name
      where: { resourceType_resourceId: { resourceType, resourceId } },
      select: { attemptId: true, heartbeatTime: true },
    });
    if (!row || row.attemptId !== attemptId) return false;
    return now.getTime() - row.heartbeatTime.getTime() <= this.leaseMs;
  }

  async begin(
    resourceType: ProvisionResourceType,
    resourceId: string,
    baseId?: string | null,
    client: AttemptClient = this.prismaService
  ): Promise<string | undefined> {
    const attemptId = randomUUID();
    // Inside a caller's transaction a failed statement would abort it, so the
    // write runs behind a savepoint and a failure leaves the transaction usable.
    const savepoint = client === this.prismaService ? undefined : 'provision_attempt_begin';
    try {
      if (savepoint) await client.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
      // Both timestamps come from the database clock so the reconciler can
      // compare them without trusting this process's clock.
      const now = await this.readDbNow(client);
      if (!now) throw new Error('Database clock unavailable while recording the attempt');
      await client.provisionAttempt.upsert({
        // eslint-disable-next-line teable/naming-convention -- Prisma composite-key name
        where: { resourceType_resourceId: { resourceType, resourceId } },
        create: {
          resourceType,
          resourceId,
          baseId: baseId ?? null,
          attemptId,
          owner: this.owner,
          startedTime: now,
          heartbeatTime: now,
        },
        update: {
          baseId: baseId ?? null,
          attemptId,
          owner: this.owner,
          startedTime: now,
          heartbeatTime: now,
        },
      });
      if (savepoint) await client.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
      this.startHeartbeat(resourceType, resourceId, attemptId);
      return attemptId;
    } catch (error) {
      if (savepoint) {
        await client.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
      }
      this.logger.warn(
        `Failed to record the provision attempt of ${resourceType} ${resourceId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return undefined;
    }
  }

  async clear(
    resourceType: ProvisionResourceType,
    resourceId: string,
    attemptId: string,
    client: AttemptClient = this.prismaService
  ) {
    this.stopHeartbeat(attemptId);
    const savepoint = client === this.prismaService ? undefined : 'provision_attempt_clear';
    try {
      if (savepoint) await client.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
      await client.provisionAttempt.deleteMany({
        where: { resourceType, resourceId, attemptId },
      });
      if (savepoint) await client.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      if (savepoint) {
        await client.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
      }
      this.logger.warn(
        `Failed to clear the provision attempt of ${resourceType} ${resourceId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}
