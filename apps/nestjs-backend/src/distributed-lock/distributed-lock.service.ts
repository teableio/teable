import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { CacheService } from '../cache/cache.service';

/**
 * Best-effort distributed lock backed by Redis (`SET NX`).
 *
 * Lets a caller run a critical section on exactly one instance across a
 * multi-pod deployment. When Redis errors the lock is skipped and the caller
 * proceeds, so callers must keep the guarded work idempotent or use `strict`.
 */
@Injectable()
export class DistributedLockService {
  private readonly logger = new Logger(DistributedLockService.name);

  /** Unique per process — identifies the locks this instance owns. */
  private readonly owner = `${process.pid}-${randomUUID()}`;

  constructor(private readonly cacheService: CacheService) {}

  /**
   * Run `task` while holding the lock named `name`, so only one instance runs
   * it at a time. If another instance holds the lock, `task` is skipped. The
   * lock is renewed while `task` runs and released afterwards; an instance
   * that dies holding it loses it within `ttlSeconds`.
   *
   * With `strict`, an error while acquiring the lock is thrown instead of
   * running `task` without it, for work that is not idempotent.
   *
   * @returns `true` if `task` ran, `false` if it was skipped.
   */
  async runExclusive(
    name: string,
    ttlSeconds: number,
    task: () => Promise<void>,
    options?: { strict?: boolean }
  ): Promise<boolean> {
    const key = `lock:${name}` as const;

    if (!(await this.acquire(key, ttlSeconds, options?.strict))) {
      this.logger.debug(`Lock "${name}" held by another instance, skipping`);
      return false;
    }

    const renewal = setInterval(() => void this.renew(key, ttlSeconds), (ttlSeconds * 1000) / 3);
    try {
      await task();
    } finally {
      clearInterval(renewal);
      await this.release(key);
    }
    return true;
  }

  /** Whether each lock named in `names` is held right now, by any instance. */
  async isHeld(names: string[]): Promise<boolean[]> {
    const owners = await this.cacheService.getMany(names.map((name) => `lock:${name}` as const));
    return owners.map((owner) => owner != null);
  }

  private async acquire(
    key: `lock:${string}`,
    ttlSeconds: number,
    strict?: boolean
  ): Promise<boolean> {
    try {
      return await this.cacheService.setnx(key, this.owner, ttlSeconds);
    } catch (error) {
      if (strict) {
        throw error;
      }
      this.logger.warn(`Failed to acquire lock "${key}", proceeding anyway`, error);
      return true;
    }
  }

  private async renew(key: `lock:${string}`, ttlSeconds: number): Promise<void> {
    try {
      await this.cacheService.renewLock(key, this.owner, ttlSeconds);
    } catch (error) {
      this.logger.warn(`Failed to renew lock "${key}"`, error);
    }
  }

  private async release(key: `lock:${string}`): Promise<void> {
    try {
      // Only release a lock this instance still owns.
      if ((await this.cacheService.get(key)) === this.owner) {
        await this.cacheService.del(key);
      }
    } catch (error) {
      this.logger.warn(`Failed to release lock "${key}"`, error);
    }
  }
}
