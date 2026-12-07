import { cliOAuthApp, firstPartyOAuthApps, teableNextCliOAuthApp } from '@teable/core';
import type { PrismaService } from '@teable/db-main-prisma';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DistributedLockService } from '../../distributed-lock';
import { OAuthAppInitService } from './oauth-app-init.service';

describe('OAuthAppInitService', () => {
  const oAuthApp = { upsert: vi.fn() };
  // Lock stub: run the guarded task immediately, as if the lock were acquired.
  const distributedLock = {
    runExclusive: vi.fn(async (_name: string, _ttl: number, task: () => Promise<void>) => {
      await task();
      return true;
    }),
  };

  const prismaService = { oAuthApp } as unknown as PrismaService;
  const lockService = distributedLock as unknown as DistributedLockService;
  const newService = () => new OAuthAppInitService(prismaService, lockService);

  /** The serialized `oauth_app` payload derived from a first-party descriptor. */
  const dataOf = (app: (typeof firstPartyOAuthApps)[number]) => ({
    name: app.name,
    homepage: app.homepage,
    description: app.description,
    logo: app.logo,
    redirectUris: JSON.stringify(app.redirectUris),
    scopes: JSON.stringify(app.scopes),
    allowDeviceFlow: app.allowDeviceFlow,
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('seeds every first-party OAuth app under a distributed lock', async () => {
    oAuthApp.upsert.mockResolvedValue({});

    await newService().onModuleInit();

    expect(distributedLock.runExclusive).toHaveBeenCalledWith(
      'oauth-app-init',
      60,
      expect.any(Function)
    );
    expect(firstPartyOAuthApps).toEqual([cliOAuthApp, teableNextCliOAuthApp]);
    for (const app of firstPartyOAuthApps) {
      expect(oAuthApp.upsert).toHaveBeenCalledWith({
        where: { clientId: app.clientId },
        create: { clientId: app.clientId, createdBy: 'system', ...dataOf(app) },
        update: dataOf(app),
      });
    }
  });

  it('seeds the teable-next CLI for the device flow only, with the scopes its commands use', async () => {
    oAuthApp.upsert.mockResolvedValue({});

    await newService().onModuleInit();

    expect(oAuthApp.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clientId: teableNextCliOAuthApp.clientId },
        update: expect.objectContaining({
          redirectUris: '[]',
          scopes: JSON.stringify([
            'base|read',
            'base|update',
            'record|read',
            'record|update',
            'user|email_read',
          ]),
          allowDeviceFlow: true,
        }),
      })
    );
  });

  it('ignores a concurrent-create unique conflict (P2002)', async () => {
    oAuthApp.upsert.mockRejectedValue({ code: 'P2002' });

    await expect(newService().onModuleInit()).resolves.toBeUndefined();
  });

  it('rethrows unexpected errors', async () => {
    oAuthApp.upsert.mockRejectedValue(new Error('database unavailable'));

    await expect(newService().onModuleInit()).rejects.toThrow('database unavailable');
  });
});
