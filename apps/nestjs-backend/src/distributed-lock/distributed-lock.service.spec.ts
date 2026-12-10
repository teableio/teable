import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CacheService } from '../cache/cache.service';
import { DistributedLockService } from './distributed-lock.service';

describe('DistributedLockService', () => {
  const cache = {
    setnx: vi.fn(),
    get: vi.fn(),
    del: vi.fn(),
    renewLock: vi.fn(),
    getMany: vi.fn(),
  };
  const newService = () => new DistributedLockService(cache as unknown as CacheService);

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('runs the task when the lock is acquired', async () => {
    cache.setnx.mockResolvedValue(true);
    const task = vi.fn().mockResolvedValue(undefined);

    const ran = await newService().runExclusive('seed', 60, task);

    expect(ran).toBe(true);
    expect(cache.setnx).toHaveBeenCalledWith('lock:seed', expect.any(String), 60);
    expect(task).toHaveBeenCalledOnce();
  });

  it('reports which locks are held', async () => {
    cache.getMany.mockResolvedValue(['some-instance', undefined]);

    await expect(newService().isHeld(['a', 'b'])).resolves.toEqual([true, false]);
    expect(cache.getMany).toHaveBeenCalledWith(['lock:a', 'lock:b']);
  });

  it('skips the task when another instance holds the lock', async () => {
    cache.setnx.mockResolvedValue(false);
    const task = vi.fn();

    const ran = await newService().runExclusive('seed', 60, task);

    expect(ran).toBe(false);
    expect(task).not.toHaveBeenCalled();
  });

  it('releases the lock it owns after the task', async () => {
    cache.setnx.mockResolvedValue(true);
    // Mirror Redis: `get` returns the value `setnx` stored.
    cache.get.mockImplementation(async () => cache.setnx.mock.calls[0]?.[1]);

    await newService().runExclusive('seed', 60, vi.fn().mockResolvedValue(undefined));

    expect(cache.del).toHaveBeenCalledWith('lock:seed');
  });

  it('releases the lock even when the task throws', async () => {
    cache.setnx.mockResolvedValue(true);
    cache.get.mockImplementation(async () => cache.setnx.mock.calls[0]?.[1]);
    const task = vi.fn().mockRejectedValue(new Error('boom'));

    await expect(newService().runExclusive('seed', 60, task)).rejects.toThrow('boom');
    expect(cache.del).toHaveBeenCalledWith('lock:seed');
  });

  it('does not release a lock owned by another instance', async () => {
    cache.setnx.mockResolvedValue(true);
    cache.get.mockResolvedValue('another-instance');

    await newService().runExclusive('seed', 60, vi.fn().mockResolvedValue(undefined));

    expect(cache.del).not.toHaveBeenCalled();
  });

  it('renews the lock while the task runs, and no longer once it is done', async () => {
    vi.useFakeTimers();
    cache.setnx.mockResolvedValue(true);
    cache.renewLock.mockResolvedValue(true);
    let finish!: () => void;
    const running = newService().runExclusive(
      'seed',
      60,
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(cache.renewLock).toHaveBeenCalledWith('lock:seed', cache.setnx.mock.calls[0]?.[1], 60);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(cache.renewLock).toHaveBeenCalledTimes(3);

    finish();
    await running;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cache.renewLock).toHaveBeenCalledTimes(3);
  });

  it('runs the task anyway when acquiring the lock errors', async () => {
    cache.setnx.mockRejectedValue(new Error('redis down'));
    const task = vi.fn().mockResolvedValue(undefined);

    const ran = await newService().runExclusive('seed', 60, task);

    expect(ran).toBe(true);
    expect(task).toHaveBeenCalledOnce();
  });

  it('throws without running the task when acquiring a strict lock errors', async () => {
    cache.setnx.mockRejectedValue(new Error('redis down'));
    const task = vi.fn().mockResolvedValue(undefined);

    await expect(newService().runExclusive('seed', 60, task, { strict: true })).rejects.toThrow(
      'redis down'
    );
    expect(task).not.toHaveBeenCalled();
  });
});
