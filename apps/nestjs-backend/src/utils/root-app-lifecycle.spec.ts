/* eslint-disable @typescript-eslint/naming-convention */
import 'reflect-metadata';

import { request } from 'node:http';
import type { Server } from 'node:http';
import { WorkerHost } from '@nestjs/bullmq';
import type { OnModuleDestroy } from '@nestjs/common';
import { Controller, Global, Injectable, Module, Post } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { DiscoveryModule, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Worker } from 'bullmq';
import { ClsService } from 'nestjs-cls';
import { Logger } from 'nestjs-pino';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const communitySource = new URL('../', import.meta.url);

@Module({})
class BoundaryModule {
  static register() {
    return { module: BoundaryModule };
  }
  static forRoot() {
    return { module: BoundaryModule };
  }
}

const communityBoundaries = [
  ['./configs/config.module', 'ConfigModule'],
  ['./features/access-token/access-token.module', 'AccessTokenModule'],
  [
    './features/aggregation/open-api/aggregation-open-api-controller-v2.module',
    'AggregationOpenApiControllerV2Module',
  ],
  ['./features/ai/ai.module', 'AiModule'],
  ['./features/airtable-import/airtable-import.module', 'AirtableImportModule'],
  ['./features/attachments/attachments.module', 'AttachmentsModule'],
  ['./features/auth/auth.module', 'AuthModule'],
  ['./features/base/base.module', 'BaseModule'],
  ['./features/base/export-cleanup/export-base-cleanup.module', 'ExportBaseCleanupModule'],
  ['./features/base-node/base-node.module', 'BaseNodeModule'],
  ['./features/base-share/base-share-open.module', 'BaseShareOpenModule'],
  ['./features/base-share/base-share.module', 'BaseShareModule'],
  ['./features/builtin-assets-init', 'BuiltinAssetsInitModule'],
  ['./features/canary', 'CanaryModule'],
  ['./features/coalesce/coalesce-consumer.module', 'CoalesceConsumerModule'],
  ['./features/collaborator/collaborator.module', 'CollaboratorModule'],
  ['./features/comment/comment-open-api.module', 'CommentOpenApiModule'],
  ['./features/dashboard/dashboard.module', 'DashboardModule'],
  ['./features/export/open-api/export-open-api.module', 'ExportOpenApiModule'],
  [
    './features/field/open-api/field-open-api-controller-v2.module',
    'FieldOpenApiControllerV2Module',
  ],
  ['./features/google-sheet-import/google-sheet-import.module', 'GoogleSheetImportModule'],
  ['./features/health/health.module', 'HealthModule'],
  ['./features/import/open-api/import-open-api.module', 'ImportOpenApiModule'],
  ['./features/integrity/integrity.module', 'IntegrityModule'],
  ['./features/invitation/invitation.module', 'InvitationModule'],
  ['./features/mail-sender/mail-sender.module', 'MailSenderModule'],
  ['./features/next/next.module', 'NextModule'],
  ['./features/notification/notification.module', 'NotificationModule'],
  ['./features/oauth/oauth.module', 'OAuthModule'],
  ['./features/organization/organization.module', 'OrganizationModule'],
  ['./features/pin/pin.module', 'PinModule'],
  ['./features/plugin/plugin.module', 'PluginModule'],
  ['./features/plugin-chart/plugin-chart.module', 'PluginChartModule'],
  ['./features/plugin-context-menu/plugin-context-menu.module', 'PluginContextMenuModule'],
  ['./features/plugin-panel/plugin-panel.module', 'PluginPanelModule'],
  ['./features/record/open-api/record-open-api-v2.module', 'RecordOpenApiV2Module'],
  ['./features/selection/selection.module', 'SelectionModule'],
  ['./features/setting/open-api/setting-open-api.module', 'SettingOpenApiModule'],
  ['./features/share/share.module', 'ShareModule'],
  ['./features/short-link/short-link.module', 'ShortLinkModule'],
  ['./features/space/space.module', 'SpaceModule'],
  [
    './features/table/open-api/table-open-api-controller-v2.module',
    'TableOpenApiControllerV2Module',
  ],
  ['./features/template/template-open-api.module', 'TemplateOpenApiModule'],
  ['./features/trash/trash.module', 'TrashModule'],
  ['./features/undo-redo/open-api/undo-redo-v2.module', 'UndoRedoV2Module'],
  ['./features/user/user.module', 'UserModule'],
  [
    './features/v2/computed-outbox-trigger/computed-outbox-wakeup-consumer.module',
    'ComputedOutboxWakeupConsumerModule',
  ],
  [
    './features/v2/domain-event-outbox-trigger/domain-event-wakeup-consumer.module',
    'DomainEventWakeupConsumerModule',
  ],
  ['./features/v2/v2-data-query.module', 'V2DataQueryModule'],
  ['./features/v2/v2-data-query-explain.module', 'V2DataQueryExplainModule'],
  ['./features/v2/v2-public.module', 'V2PublicModule'],
  ['./features/v2/v2.module', 'V2Module'],
  ['./features/view/open-api/view-open-api-controller-v2.module', 'ViewOpenApiControllerV2Module'],
  ['./global/global.module', 'GlobalModule'],
  ['./global/init-bootstrap.provider', 'InitBootstrapProvider'],
  ['./logger/logger.module', 'LoggerModule'],
  ['./observability/observability.module', 'ObservabilityModule'],
  ['./ws/ws.module', 'WsModule'],
] as const;

for (const [path, name] of communityBoundaries) {
  vi.doMock(new URL(path, communitySource).pathname, () => ({ [name]: BoundaryModule }));
}

vi.doMock(new URL('./features/v2/v2-container.service', communitySource).pathname, () => ({
  V2ContainerService: class {},
}));
vi.doMock(
  new URL(
    './features/v2/computed-outbox-trigger/computed-reliability-reconciliation.service',
    communitySource
  ).pathname,
  () => ({
    ComputedReliabilityReconciliationService: class {},
  })
);
vi.doMock(new URL('./filter/global-exception.filter', communitySource).pathname, () => ({
  GlobalExceptionFilter: class {},
}));
vi.doMock(new URL('./swagger', communitySource).pathname, () => ({ setupSwagger: vi.fn() }));
vi.doMock('is-port-reachable', () => ({ default: async () => false }));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

function post(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const client = request(url, { method: 'POST', agent: false }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode!));
      response.on('error', reject);
    });
    client.on('error', reject);
    client.end();
  });
}

async function loadFixtureModules() {
  const { AppModule: CommunityRoot } = await import(new URL('./app.module', communitySource).href);
  const { V2ContainerService } = await import(
    new URL('./features/v2/v2-container.service', communitySource).href
  );
  const { ComputedReliabilityReconciliationService } = await import(
    new URL(
      './features/v2/computed-outbox-trigger/computed-reliability-reconciliation.service',
      communitySource
    ).href
  );
  const community = await import(new URL('./bootstrap', communitySource).href);
  return {
    CommunityRoot,
    V2ContainerService,
    ComputedReliabilityReconciliationService,
    community,
  };
}

async function startFixture(modules: Awaited<ReturnType<typeof loadFixtureModules>>) {
  const { CommunityRoot, V2ContainerService, ComputedReliabilityReconciliationService, community } =
    modules;
  const requestStarted = deferred();
  const releaseRequest = deferred();
  const projectionStarted = deferred();
  const releaseProjection = deferred();
  const releaseWorker = deferred();
  const releaseReconciliation = deferred();
  const drainStarted = deferred();
  const producersFinished = deferred();
  const closeStarted = deferred();
  const releaseHttpClose = deferred();
  const order: string[] = [];
  let requests = 0;
  let pendingProjection = Promise.resolve();
  const container = {
    drainEvents: vi.fn(async (producers: ReadonlyArray<Promise<void>> = []) => {
      drainStarted.resolve();
      await Promise.all(producers);
      producersFinished.resolve();
      await pendingProjection;
      order.push('drain');
      return true;
    }),
  };
  const reconciliation = { stop: vi.fn(() => releaseReconciliation.promise) };
  const worker = {
    run: vi.fn(async () => undefined),
    emit: vi.fn(),
    pause: vi.fn(() => releaseWorker.promise),
    close: vi.fn(async () => undefined),
  };
  const importedDestroyed = vi.fn(() => order.push('imported'));
  const cacheDestroyed = vi.fn(() => order.push('cache'));
  const communityHook = vi.spyOn(CommunityRoot.prototype, 'onModuleDestroy');
  @Injectable()
  class LocalWorker extends WorkerHost {
    constructor() {
      super();
      Reflect.set(this, '_worker', worker satisfies Partial<Worker>);
    }
    async process() {}
  }
  @Injectable()
  class ImportedDependency implements OnModuleDestroy {
    onModuleDestroy() {
      importedDestroyed();
    }
  }
  @Injectable()
  class CacheDependency implements OnModuleDestroy {
    onModuleDestroy() {
      cacheDestroyed();
    }
  }
  @Global()
  @Module({ providers: [CacheDependency] })
  class CacheModule {}
  @Module({ imports: [CacheModule], providers: [ImportedDependency, LocalWorker] })
  class DependenciesModule {}
  @Controller('work')
  class WorkController {
    @Post()
    async work() {
      if (++requests > 1) return { unexpectedAdmission: true };
      requestStarted.resolve();
      await releaseRequest.promise;
      pendingProjection = pendingProjection.then(async () => {
        projectionStarted.resolve();
        await releaseProjection.promise;
        order.push('projection');
      });
      return { accepted: true };
    }
  }
  const logger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    fatal: vi.fn(),
  };
  const config = {
    get: (key: string) =>
      key === 'apiDoc' ? { disabled: true } : key === 'PORT' ? '0' : undefined,
  };
  Reflect.defineMetadata(
    MODULE_METADATA.IMPORTS,
    [DiscoveryModule, DependenciesModule],
    CommunityRoot
  );
  Reflect.defineMetadata(MODULE_METADATA.CONTROLLERS, [WorkController], CommunityRoot);
  Reflect.defineMetadata(
    MODULE_METADATA.PROVIDERS,
    [
      { provide: V2ContainerService, useValue: container },
      { provide: ComputedReliabilityReconciliationService, useValue: reconciliation },
      { provide: ConfigService, useValue: config },
      { provide: ClsService, useValue: {} },
      { provide: Logger, useValue: logger },
    ],
    CommunityRoot
  );
  const module = await Test.createTestingModule({
    imports: [CommunityRoot],
  }).compile();
  const create = vi
    .spyOn(NestFactory, 'create')
    .mockImplementation(async (_root, optionsOrAdapter, options) => {
      const actualOptions = options ?? optionsOrAdapter;
      if (actualOptions && 'initHttpServer' in actualOptions) {
        throw new Error('Production bootstrap unexpectedly supplied an HTTP adapter');
      }
      return module.createNestApplication<NestExpressApplication>(actualOptions);
    });
  const priorPort = process.env.PORT;
  const priorServerPort = process.env.SERVER_PORT;
  process.env.SERVER_PORT = '0';
  const priorUnhandled = process.listeners('unhandledRejection');
  const priorUncaught = process.listeners('uncaughtException');
  let app: NestExpressApplication;
  try {
    app = (await community.bootstrap()) as NestExpressApplication;
  } finally {
    create.mockRestore();
    if (priorPort === undefined) delete process.env.PORT;
    else process.env.PORT = priorPort;
    if (priorServerPort === undefined) delete process.env.SERVER_PORT;
    else process.env.SERVER_PORT = priorServerPort;
    for (const listener of process.listeners('unhandledRejection')) {
      if (!priorUnhandled.includes(listener))
        process.removeListener('unhandledRejection', listener);
    }
    for (const listener of process.listeners('uncaughtException')) {
      if (!priorUncaught.includes(listener)) process.removeListener('uncaughtException', listener);
    }
  }
  const server: Server = app.getHttpServer();
  const originalClose = server.close.bind(server);
  const close = vi.spyOn(server, 'close').mockImplementation((callback) => {
    closeStarted.resolve();
    void releaseHttpClose.promise.then(() => originalClose(callback));
    return server;
  });
  return {
    app,
    url: (await app.getUrl()) + '/work',
    requestStarted,
    releaseRequest,
    projectionStarted,
    releaseProjection,
    releaseWorker,
    releaseReconciliation,
    drainStarted,
    producersFinished,
    closeStarted,
    releaseHttpClose,
    container,
    reconciliation,
    worker,
    importedDestroyed,
    cacheDestroyed,
    communityHook,
    close,
    order,
  };
}

describe('production CE bootstrap/root shutdown lifecycle', () => {
  let modules: Awaited<ReturnType<typeof loadFixtureModules>>;
  beforeAll(async () => {
    modules = await loadFixtureModules();
  }, 30_000);

  it('rejects new HTTP work and drains accepted work before dependencies close', async () => {
    const fixture = await startFixture(modules);
    const accepted = post(fixture.url);
    let closing: Promise<void> | undefined;
    try {
      await fixture.requestStarted.promise;
      closing = fixture.app.close();
      await fixture.drainStarted.promise;
      await fixture.closeStarted.promise;
      expect(await post(fixture.url)).toBe(503);
      expect(fixture.importedDestroyed).not.toHaveBeenCalled();
      expect(fixture.cacheDestroyed).not.toHaveBeenCalled();
      expect(fixture.worker.pause).toHaveBeenCalledExactlyOnceWith();
      expect(fixture.reconciliation.stop).toHaveBeenCalledOnce();
      fixture.releaseHttpClose.resolve();
      fixture.releaseRequest.resolve();
      expect(await accepted).toBe(201);
      await fixture.projectionStarted.promise;
      expect(fixture.importedDestroyed).not.toHaveBeenCalled();
      expect(fixture.cacheDestroyed).not.toHaveBeenCalled();
      fixture.releaseWorker.resolve();
      fixture.releaseReconciliation.resolve();
      await fixture.producersFinished.promise;
      expect(fixture.importedDestroyed).not.toHaveBeenCalled();
      expect(fixture.cacheDestroyed).not.toHaveBeenCalled();
      fixture.releaseProjection.resolve();
      await closing;
      expect(fixture.order).toEqual(['projection', 'drain', 'imported', 'cache']);
      expect(fixture.container.drainEvents).toHaveBeenCalledOnce();
      expect(fixture.communityHook).toHaveBeenCalledOnce();
      expect(fixture.worker.pause).toHaveBeenCalledOnce();
      expect(fixture.worker.close).not.toHaveBeenCalled();
      expect(fixture.reconciliation.stop).toHaveBeenCalledOnce();
      expect(fixture.close).toHaveBeenCalledTimes(2);
    } finally {
      fixture.releaseHttpClose.resolve();
      fixture.releaseRequest.resolve();
      fixture.releaseWorker.resolve();
      fixture.releaseReconciliation.resolve();
      fixture.releaseProjection.resolve();
      await accepted.catch(() => undefined);
      await (closing ?? fixture.app.close());
      fixture.communityHook.mockRestore();
      fixture.close.mockRestore();
    }
  });
});
