import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { firstPartyOAuthApps } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { DistributedLockService } from '../../distributed-lock';

/**
 * Seeds the first-party OAuth apps on startup (`firstPartyOAuthApps`: the Teable CLI's and the
 * teable-next CLI's) so that their logins work against any Teable deployment without manually
 * registering an OAuth app.
 *
 * Idempotent: upserts each `oauth_app` row to match its descriptor. A distributed lock keeps
 * only one instance seeding in a multi-pod deployment.
 */
@Injectable()
export class OAuthAppInitService implements OnModuleInit {
  private readonly logger = new Logger(OAuthAppInitService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly distributedLock: DistributedLockService
  ) {}

  async onModuleInit() {
    // 60s lock — ample for a few upserts; auto-expires if this instance dies.
    await this.distributedLock.runExclusive('oauth-app-init', 60, async () => {
      for (const app of firstPartyOAuthApps) {
        await this.seed(app);
      }
    });
  }

  /** Seed/reconcile one first-party OAuth app row. Idempotent. */
  private async seed(app: (typeof firstPartyOAuthApps)[number]) {
    const { clientId, name, homepage, description, logo, redirectUris, scopes, allowDeviceFlow } =
      app;
    const data = {
      name,
      homepage,
      description,
      logo,
      redirectUris: JSON.stringify(redirectUris),
      scopes: JSON.stringify(scopes),
      allowDeviceFlow,
    };

    try {
      await this.prismaService.oAuthApp.upsert({
        where: { clientId },
        // `createdBy: 'system'` — system-seeded row, no owning user.
        create: { clientId, createdBy: 'system', ...data },
        update: data,
      });
      this.logger.log(`Initialized ${name} OAuth app: ${clientId}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      // The lock is skipped when Redis errors, so a concurrent upsert from another
      // instance can still race on the unique clientId — ignore that conflict.
      if (error.code !== 'P2002') {
        throw error;
      }
    }
  }
}
