import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { Role } from '@teable/core';
import { CollaboratorType } from '@teable/openapi';
import { GlobalModule } from '../../global/global.module';
import { BaseModule } from './base.module';
import { BaseService } from './base.service';

describe('BaseService', () => {
  let service: BaseService;
  let module: TestingModule | undefined;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, BaseModule],
    }).compile();

    service = module.get<BaseService>(BaseService);
  });

  afterAll(async () => {
    await module?.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('enrichBaseListV2Status', () => {
    const createService = () => {
      const canaryService = {
        shouldUseV2WithReason: vi.fn().mockResolvedValue({ useV2: true, reason: 'space_feature' }),
        isSpaceInCanary: vi.fn().mockResolvedValue(true),
      };

      return {
        service: new BaseService(
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          canaryService as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never
        ),
        canaryService,
      };
    };

    it('adds canary-space v2 status for list items that are not new-base v2', async () => {
      const { service, canaryService } = createService();

      const result = await service.enrichBaseListV2Status([
        { id: 'bse1', spaceId: 'spc1', v2Enabled: false },
      ]);

      expect(canaryService.shouldUseV2WithReason).toHaveBeenCalledTimes(1);
      expect(canaryService.shouldUseV2WithReason).toHaveBeenCalledWith('spc1', 'getRecords');
      expect(canaryService.isSpaceInCanary).toHaveBeenCalledWith('spc1');
      expect(result[0]).toMatchObject({
        id: 'bse1',
        isCanary: true,
        v2Status: { useV2: true, reason: 'space_feature' },
      });
    });

    it('keeps new-base v2 status while batching space-level canary checks', async () => {
      const { service, canaryService } = createService();

      const result = await service.enrichBaseListV2Status([
        { id: 'bse1', spaceId: 'spc1', v2Enabled: true },
        { id: 'bse2', spaceId: 'spc1', v2Enabled: false },
      ]);

      expect(canaryService.shouldUseV2WithReason).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject([
        {
          id: 'bse1',
          v2Status: { useV2: true, reason: 'new_base' },
        },
        {
          id: 'bse2',
          v2Status: { useV2: true, reason: 'space_feature' },
        },
      ]);
    });
  });

  describe('getAllBaseList', () => {
    const spaceId = 'spc1';
    const createdTime = new Date('2026-06-13T00:00:00.000Z');

    const createService = (overrides?: {
      createdBy?: string;
      userList?: { id: string; name: string; avatar: string | null }[];
      spaceOwnerMap?: Map<string, string>;
      accessToken?: { hasFullAccess?: boolean; spaceIds?: string[]; baseIds?: string[] };
    }) => {
      const base = {
        id: 'bse1',
        name: 'Base',
        order: 1,
        spaceId,
        icon: null,
        createdBy: overrides?.createdBy ?? 'usr1',
        createdTime,
        lastModifiedTime: createdTime,
        v2Enabled: false,
      };
      const prismaService = {
        base: {
          findMany: vi.fn().mockResolvedValue([base]),
        },
        user: {
          findMany: vi
            .fn()
            .mockResolvedValue(
              overrides?.userList ?? [{ id: base.createdBy, name: 'Nee', avatar: null }]
            ),
        },
        baseShare: {
          findMany: vi.fn().mockResolvedValue([]),
        },
      };
      const collaboratorService = {
        getCurrentUserCollaboratorsBaseAndSpaceArray: vi.fn().mockResolvedValue({
          spaceIds: [spaceId],
          baseIds: [],
          roleMap: { [spaceId]: Role.Owner },
        }),
        buildSpaceOwnerContext: vi.fn().mockResolvedValue({
          validCreatorSet: new Set(),
          spaceOwnerMap: overrides?.spaceOwnerMap ?? new Map([[spaceId, base.createdBy]]),
        }),
      };
      const canaryService = {
        shouldUseV2WithReason: vi.fn().mockResolvedValue({ useV2: true, reason: 'space_feature' }),
        isSpaceInCanary: vi.fn().mockResolvedValue(true),
      };
      // Without an access token in cls the token scope adds no condition.
      const cls = {
        get: vi.fn((key: string) =>
          key === 'accessTokenId' && overrides?.accessToken ? 'tokTest' : undefined
        ),
      };
      const permissionService = {
        getAccessToken: vi.fn().mockResolvedValue(overrides?.accessToken),
      };
      const service = new BaseService(
        prismaService as never,
        {} as never,
        cls as never,
        collaboratorService as never,
        {} as never,
        permissionService as never,
        {} as never,
        {} as never,
        {} as never,
        canaryService as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );
      return { service, canaryService, base, prismaService };
    };

    // T8066: MCP/CLI page this list, so filters and paging must run in the query.
    it('filters and pages in the query, inside the access scope', async () => {
      const { service, prismaService } = createService();

      await service.getAllBaseList({ spaceId, search: ' crm ', skip: 20, take: 11 });

      const query = prismaService.base.findMany.mock.calls[0][0];
      expect(query).toMatchObject({
        where: {
          deletedTime: null,
          spaceId,
          OR: [{ id: { in: [] } }, { spaceId: { in: [spaceId] }, space: { deletedTime: null } }],
          AND: [
            {
              OR: [
                { name: { contains: 'crm', mode: 'insensitive' } },
                { id: { contains: 'crm', mode: 'insensitive' } },
              ],
            },
          ],
        },
        orderBy: [{ spaceId: 'asc' }, { order: 'asc' }, { id: 'asc' }],
        skip: 20,
        take: 11,
      });
    });

    it('keeps the unpaged query as before when no option is given', async () => {
      const { service, prismaService } = createService();

      await service.getAllBaseList();

      const query = prismaService.base.findMany.mock.calls[0][0];
      expect(query.where.AND).toEqual([]);
      expect(query.orderBy).toEqual([{ spaceId: 'asc' }, { order: 'asc' }]);
      expect(query).not.toHaveProperty('skip');
      expect(query).not.toHaveProperty('take');
    });

    it('bounds a scoped access token in the query', async () => {
      const { service, prismaService } = createService({
        accessToken: { spaceIds: ['spcToken'], baseIds: ['bseToken'] },
      });

      await service.getAllBaseList({ take: 5 });

      expect(prismaService.base.findMany.mock.calls[0][0].where.AND).toEqual([
        { OR: [{ id: { in: ['bseToken'] } }, { spaceId: { in: ['spcToken'] } }] },
      ]);
    });

    it('returns nothing without querying for a token that reaches no base', async () => {
      const { service, prismaService } = createService({ accessToken: {} });

      expect(await service.getAllBaseList()).toEqual([]);
      expect(prismaService.base.findMany).not.toHaveBeenCalled();
    });

    it('adds no token condition for a full-access token', async () => {
      const { service, prismaService } = createService({ accessToken: { hasFullAccess: true } });

      await service.getAllBaseList();

      expect(prismaService.base.findMany.mock.calls[0][0].where.AND).toEqual([]);
    });

    it('includes v2 status for canary-space bases from the all-base list endpoint', async () => {
      const { service, canaryService, base } = createService();

      const result = await service.getAllBaseList();

      expect(canaryService.shouldUseV2WithReason).toHaveBeenCalledWith(spaceId, 'getRecords');
      expect(result[0]).toMatchObject({
        id: base.id,
        role: Role.Owner,
        isCanary: true,
        v2Status: { useV2: true, reason: 'space_feature' },
      });
      expect(result[0]).not.toHaveProperty('v2Enabled');
    });

    it('shows the real base creator even when the creator is not a space owner', async () => {
      const { service, base } = createService({
        createdBy: 'usrCreator',
        userList: [
          { id: 'usrCreator', name: 'Creator', avatar: null },
          { id: 'usrOwner', name: 'Owner', avatar: null },
        ],
        spaceOwnerMap: new Map([[spaceId, 'usrOwner']]),
      });

      const result = await service.getAllBaseList();

      expect(result[0].createdUser?.id).toBe(base.createdBy);
      expect(result[0].createdUser?.id).toBe('usrCreator');
    });

    it('falls back to a space owner when the creator user record is unresolvable', async () => {
      const { service } = createService({
        createdBy: 'usrGone',
        userList: [{ id: 'usrOwner', name: 'Owner', avatar: null }],
        spaceOwnerMap: new Map([[spaceId, 'usrOwner']]),
      });

      const result = await service.getAllBaseList();

      expect(result[0].createdUser?.id).toBe('usrOwner');
    });
  });

  describe('getBaseById', () => {
    const createService = (params: {
      base: {
        id: string;
        name: string;
        icon: string | null;
        spaceId: string;
        v2Enabled: boolean;
        createdBy: string;
      };
      decision: { useV2: boolean; reason: 'new_base' | 'space_feature' | 'feature_not_enabled' };
    }) => {
      const prismaService = {
        base: {
          findFirstOrThrow: vi.fn().mockResolvedValue(params.base),
        },
      };
      const cls = {
        get: vi.fn((key: string) => {
          if (key === 'template') {
            return { id: 'tpl1', baseId: params.base.id };
          }
          return undefined;
        }),
      };
      const permissionService = {
        generateTemplateHeader: vi.fn().mockReturnValue('template-header'),
      };
      const canaryService = {
        shouldUseV2ForBaseWithReason: vi.fn().mockResolvedValue(params.decision),
        isSpaceInCanary: vi.fn().mockResolvedValue(params.decision.reason === 'space_feature'),
      };

      return {
        service: new BaseService(
          prismaService as never,
          {} as never,
          cls as never,
          {} as never,
          {} as never,
          permissionService as never,
          {} as never,
          {} as never,
          {} as never,
          canaryService as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never
        ),
        canaryService,
      };
    };

    it('returns the unified v2 status for new bases without exposing v2Enabled', async () => {
      const base = {
        id: 'bse1',
        name: 'Base',
        icon: null,
        spaceId: 'spc1',
        v2Enabled: true,
        createdBy: 'usr1',
      };
      const { service, canaryService } = createService({
        base,
        decision: { useV2: true, reason: 'new_base' },
      });

      const result = await service.getBaseById(base.id);

      expect(canaryService.shouldUseV2ForBaseWithReason).toHaveBeenCalledWith(
        expect.objectContaining({ spaceId: 'spc1', v2Enabled: true }),
        'getRecords'
      );
      expect(canaryService.isSpaceInCanary).toHaveBeenCalledWith('spc1');
      expect(result).toMatchObject({
        id: base.id,
        role: Role.Viewer,
        collaboratorType: CollaboratorType.Base,
        v2Status: { useV2: true, reason: 'new_base' },
      });
      expect(result.isCanary).toBeUndefined();
      expect(result).not.toHaveProperty('v2Enabled');
    });

    it('returns a v1 decision reason when the unified decision disables v2', async () => {
      const base = {
        id: 'bse1',
        name: 'Base',
        icon: null,
        spaceId: 'spc1',
        v2Enabled: false,
        createdBy: 'usr1',
      };
      const { service } = createService({
        base,
        decision: { useV2: false, reason: 'feature_not_enabled' },
      });

      const result = await service.getBaseById(base.id);

      expect(result.isCanary).toBeUndefined();
      expect(result.v2Status).toEqual({ useV2: false, reason: 'feature_not_enabled' });
    });

    it('keeps the legacy isCanary flag for canary rollout decisions', async () => {
      const base = {
        id: 'bse1',
        name: 'Base',
        icon: null,
        spaceId: 'spc1',
        v2Enabled: false,
        createdBy: 'usr1',
      };
      const { service } = createService({
        base,
        decision: { useV2: true, reason: 'space_feature' },
      });

      const result = await service.getBaseById(base.id);

      expect(result.isCanary).toBe(true);
      expect(result.v2Status).toEqual({ useV2: true, reason: 'space_feature' });
    });
  });

  describe('dropBase', () => {
    it('runs base-level data DDL through the routed BYODB data client', async () => {
      const defaultDataPrisma = {
        $executeRawUnsafe: vi.fn(),
      };
      const routedTxClient = {
        $executeRawUnsafe: vi.fn().mockResolvedValue(1),
      };
      const routedDataPrisma = {
        txClient: vi.fn().mockReturnValue(routedTxClient),
        $executeRawUnsafe: vi.fn(),
      };
      const dataDbClientManager = {
        dataPrismaForBase: vi.fn().mockResolvedValue(routedDataPrisma),
        isMetaFallbackForBase: vi.fn().mockResolvedValue(false),
      };
      const dbProvider = {
        dropSchema: vi.fn().mockReturnValue('DROP SCHEMA "bse1" CASCADE'),
      };
      const tableOpenApiService = {
        dropTables: vi.fn(),
      };
      const { service } = {
        service: new BaseService(
          {} as never,
          dataDbClientManager as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          tableOpenApiService as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          dbProvider as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never
        ),
      };

      await service.dropBase('bse1', ['tbl1']);

      expect(dataDbClientManager.dataPrismaForBase).toHaveBeenCalledWith('bse1', {
        useTransaction: true,
      });
      expect(routedTxClient.$executeRawUnsafe).toHaveBeenCalledWith('DROP SCHEMA "bse1" CASCADE');
      expect(routedDataPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
      expect(defaultDataPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
      expect(tableOpenApiService.dropTables).not.toHaveBeenCalled();
    });

    it('falls back to table-level routed drops when the provider has no base schema DDL', async () => {
      const tableOpenApiService = {
        dropTables: vi.fn().mockResolvedValue(undefined),
      };
      const service = new BaseService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        tableOpenApiService as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { dropSchema: vi.fn().mockReturnValue('') } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );

      await service.dropBase('bse1', ['tbl1', 'tbl2']);

      expect(tableOpenApiService.dropTables).toHaveBeenCalledWith(['tbl1', 'tbl2']);
    });

    const buildRoutedService = (
      executeRawUnsafe: ReturnType<typeof vi.fn>,
      { isMetaFallback = true } = {}
    ) => {
      const routedDataPrisma = {
        txClient: vi.fn().mockReturnValue({ $executeRawUnsafe: executeRawUnsafe }),
      };
      const tableOpenApiService = { dropTables: vi.fn() };
      const dataDbClientManager = {
        dataPrismaForBase: vi.fn().mockResolvedValue(routedDataPrisma),
        isMetaFallbackForBase: vi.fn().mockResolvedValue(isMetaFallback),
      };
      const service = new BaseService(
        {} as never,
        dataDbClientManager as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        tableOpenApiService as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { dropSchema: vi.fn().mockReturnValue('DROP SCHEMA "bse1" CASCADE') } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );
      return { service, tableOpenApiService, dataDbClientManager };
    };

    it('tolerates a failed schema drop on a bound (BYODB) data database', async () => {
      const executeRawUnsafe = vi
        .fn()
        .mockRejectedValue(new Error('(ENOTFOUND) tenant/user postgres.abc not found'));
      const { service, tableOpenApiService } = buildRoutedService(executeRawUnsafe, {
        isMetaFallback: false,
      });

      await expect(service.dropBase('bse1', ['tbl1'])).resolves.toBeUndefined();
      expect(tableOpenApiService.dropTables).not.toHaveBeenCalled();
    });

    it('classifies the schema drop failure without re-migrating the unreachable database', async () => {
      const executeRawUnsafe = vi
        .fn()
        .mockRejectedValue(new Error('(ENOTFOUND) tenant/user postgres.abc not found'));
      const { service, dataDbClientManager } = buildRoutedService(executeRawUnsafe, {
        isMetaFallback: false,
      });

      await service.dropBase('bse1', ['tbl1']);

      expect(dataDbClientManager.isMetaFallbackForBase).toHaveBeenCalledWith('bse1', {
        useTransaction: true,
      });
    });

    it('preserves the platform DDL failure when its transaction is aborted', async () => {
      const ddlError = new Error('connection refused');
      const executeRawUnsafe = vi.fn();
      const { service, dataDbClientManager } = buildRoutedService(executeRawUnsafe);
      executeRawUnsafe.mockImplementation(async () => {
        dataDbClientManager.isMetaFallbackForBase.mockRejectedValue(
          new Error(
            'current transaction is aborted, commands ignored until end of transaction block'
          )
        );
        throw ddlError;
      });

      await expect(service.dropBase('bse1', ['tbl1'])).rejects.toBe(ddlError);
    });
  });

  describe('purgeComputedOutboxForBase', () => {
    const buildRoutedService = (
      executeRawUnsafe: ReturnType<typeof vi.fn>,
      { isMetaFallback = true } = {}
    ) => {
      const routedDataPrisma = {
        txClient: vi.fn().mockReturnValue({ $executeRawUnsafe: executeRawUnsafe }),
      };
      const dataDbClientManager = {
        dataPrismaForBase: vi.fn().mockResolvedValue(routedDataPrisma),
        isMetaFallbackForBase: vi.fn().mockResolvedValue(isMetaFallback),
      };
      const service = new BaseService(
        {} as never,
        dataDbClientManager as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );
      return { service, dataDbClientManager };
    };

    it('purges the whole computed ledger for the base on its routed data database', async () => {
      const executeRawUnsafe = vi.fn().mockResolvedValue(1);
      const { service, dataDbClientManager } = buildRoutedService(executeRawUnsafe);

      await service.purgeComputedOutboxForBase('bse1', ['tbl1', 'tbl2']);

      expect(dataDbClientManager.dataPrismaForBase).toHaveBeenCalledWith('bse1', {
        useTransaction: true,
      });
      const statements = executeRawUnsafe.mock.calls.map((call) => String(call[0]));
      for (const table of [
        'computed_update_outbox_seed',
        'computed_update_stage_ledger',
        'computed_update_change_frontier',
        'computed_update_outbox',
        'computed_update_run_history',
        'computed_task_field_ref',
        'computed_field_activity',
        'computed_table_activity',
        'computed_update_pause_scope',
      ]) {
        expect(statements.some((statement) => statement.includes(`"${table}"`))).toBe(true);
      }
      expect(executeRawUnsafe.mock.calls.slice(0, -1).every((call) => call[1] === 'bse1')).toBe(
        true
      );
      const pauseCall = executeRawUnsafe.mock.calls.at(-1);
      expect(pauseCall?.[1]).toBe('bse1');
      expect(pauseCall?.[2]).toBe(JSON.stringify(['tbl1', 'tbl2']));
    });

    it('tolerates an unreachable bound (BYODB) data database', async () => {
      const executeRawUnsafe = vi
        .fn()
        .mockRejectedValue(new Error('(ENOTFOUND) tenant/user postgres.abc not found'));
      const { service } = buildRoutedService(executeRawUnsafe, { isMetaFallback: false });

      await expect(service.purgeComputedOutboxForBase('bse1', ['tbl1'])).resolves.toBeUndefined();
    });

    it('rethrows platform data DB errors so the purge transaction can retry', async () => {
      const executeRawUnsafe = vi.fn().mockRejectedValue(new Error('connection refused'));
      const { service } = buildRoutedService(executeRawUnsafe);

      await expect(service.purgeComputedOutboxForBase('bse1', ['tbl1'])).rejects.toThrow(
        'connection refused'
      );
    });
  });

  describe('previewDuplicateBaseV2', () => {
    it('runs migration guards plus user and access-token permissions without writes', async () => {
      const validPermissions = vi.fn().mockResolvedValue(undefined);
      const permissionService = { validPermissions };
      const cls = {
        get: vi.fn((key: string) => (key === 'accessTokenId' ? 'patPreview' : undefined)),
      };
      const migrationGuard = {
        assertBaseWritable: vi.fn().mockResolvedValue(undefined),
        assertSpaceWritable: vi.fn().mockResolvedValue(undefined),
      };
      const eventEmitter = { emit: vi.fn() };
      const canaryService = {
        shouldUseV2WithReason: vi.fn().mockResolvedValue({
          useV2: false,
          reason: 'feature_not_enabled',
        }),
      };
      const prisma = {
        base: {
          create: vi.fn(),
          update: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({ id: 'bseTarget' }),
        },
      };
      const service = new BaseService(
        prisma as never,
        {} as never,
        cls as never,
        {} as never,
        {} as never,
        permissionService as never,
        {} as never,
        {} as never,
        {} as never,
        canaryService as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        eventEmitter as never,
        migrationGuard as never,
        {} as never
      );

      const decision = await service.previewDuplicateBaseV2({} as never, {
        fromBaseId: 'bseSource',
        spaceId: 'spcTarget',
        baseId: 'bseTarget',
        withRecords: true,
      });

      expect(decision).toEqual({ useV2: true, reason: 'native_only' });
      expect(canaryService.shouldUseV2WithReason).not.toHaveBeenCalled();

      expect(migrationGuard.assertBaseWritable).toHaveBeenCalledWith('bseSource');
      expect(migrationGuard.assertBaseWritable).toHaveBeenCalledWith('bseTarget');
      expect(migrationGuard.assertSpaceWritable).toHaveBeenCalledWith('spcTarget');
      expect(validPermissions.mock.calls).toEqual([
        ['bseSource', ['base|update']],
        ['bseSource', ['base|update'], 'patPreview'],
        ['spcTarget', ['base|create']],
        ['spcTarget', ['base|create'], 'patPreview'],
        ['bseTarget', ['base|update']],
        ['bseTarget', ['base|update'], 'patPreview'],
      ]);
      expect(prisma.base.findFirst).toHaveBeenCalledWith({
        where: { id: 'bseTarget', spaceId: 'spcTarget', deletedTime: null },
        select: { id: true },
      });
      expect(prisma.base.create).not.toHaveBeenCalled();
      expect(prisma.base.update).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('discardUnfinishedBase', () => {
    const createService = () => {
      const order: string[] = [];
      const service = Object.assign(Object.create(BaseService.prototype) as BaseService, {
        deleteBase: vi.fn(async (id: string) => {
          order.push(`trash ${id}`);
        }),
        permanentDeleteBase: vi.fn(async (id: string) => {
          order.push(`purge ${id}`);
        }),
        logger: { warn: vi.fn() },
      });
      return { service, order };
    };

    it('moves the project to the trash, then purges it', async () => {
      const { service, order } = createService();

      await service.discardUnfinishedBase('bseNew');

      expect(order).toEqual(['trash bseNew', 'purge bseNew']);
      // Only while it is in the trash: a restore before the purge locks it wins.
      expect(service.permanentDeleteBase).toHaveBeenCalledWith('bseNew', false, {
        requireTrashed: true,
      });
    });

    it('leaves the project in the trash when the purge fails', async () => {
      const { service } = createService();
      vi.mocked(service.permanentDeleteBase).mockRejectedValue(new Error('project is busy'));

      await expect(service.discardUnfinishedBase('bseNew')).resolves.toBeUndefined();

      expect(service.deleteBase).toHaveBeenCalledWith('bseNew');
    });

    it('stops before the purge when the project cannot go to the trash', async () => {
      const { service } = createService();
      vi.mocked(service.deleteBase).mockRejectedValue(new Error('Project not found'));

      await expect(service.discardUnfinishedBase('bseNew')).rejects.toThrow('Project not found');

      expect(service.permanentDeleteBase).not.toHaveBeenCalled();
    });
  });
});
