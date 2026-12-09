import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { BaseNodeResourceType } from '@teable/openapi';
import type { Knex } from 'knex';
import { GlobalModule } from '../../global/global.module';
import { DashboardNodeHandler } from '../dashboard/dashboard.node-handler';
import { TableNodeHandler } from '../table/table.node-handler';
import { BaseNodeModule } from './base-node.module';
import { BaseNodeService } from './base-node.service';
import { FolderNodeHandler } from './folder/folder.node-handler';
import { buildBatchUpdateSql } from './helper';
import { BaseNodeResourceHandlerRegistry } from './resource/base-node-resource-handler.registry';

describe('BaseNodeService', () => {
  let service: BaseNodeService;
  let knex: Knex;
  const baseId = 'bse1';
  const tableId = 'tbl1';
  const tableName = 'Projects Copy';
  const tableIcon = '📋';

  type IDuplicateResourceInvoker = {
    duplicateResource: (
      baseId: string,
      type: BaseNodeResourceType,
      id: string,
      duplicateRo: { name: string; includeRecords: boolean }
    ) => Promise<{
      id: string;
      name: string;
      icon?: string;
      defaultViewId?: string;
    }>;
  };

  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, BaseNodeModule],
    }).compile();

    service = module.get<BaseNodeService>(BaseNodeService);
    knex = module.get<Knex>('CUSTOM_KNEX');
  });

  // GlobalModule opens Redis-backed queues; close them before the file is torn down.
  afterEach(() => module.close());

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('buildBatchUpdateSql', () => {
    it('should return null for empty data', () => {
      const result = buildBatchUpdateSql(knex, []);
      expect(result).toBeNull();
    });

    it('should return null for data with empty values', () => {
      const result = buildBatchUpdateSql(knex, [{ id: 'node1', values: {} }]);
      expect(result).toBeNull();
    });

    it('should build SQL for single record with single field', () => {
      const result = buildBatchUpdateSql(knex, [{ id: 'node1', values: { order: 1 } }]);

      expect(result).not.toBeNull();
      expect(result).toContain('update "base_node"');
      expect(result).toContain('"order"');
      expect(result).toContain(`CASE WHEN "id" = 'node1' THEN 1 ELSE "order" END`);
      expect(result).toContain(`where "id" in ('node1')`);
    });

    it('should build SQL for single record with multiple fields', () => {
      const result = buildBatchUpdateSql(knex, [
        { id: 'node1', values: { parentId: null, order: 5 } },
      ]);

      expect(result).not.toBeNull();
      expect(result).toContain('"parent_id"'); // camelCase -> snake_case
      expect(result).toContain('"order"');
      expect(result).toContain(`CASE WHEN "id" = 'node1' THEN NULL ELSE "parent_id" END`);
      expect(result).toContain(`CASE WHEN "id" = 'node1' THEN 5 ELSE "order" END`);
    });

    it('should build SQL for multiple records with same fields', () => {
      const result = buildBatchUpdateSql(knex, [
        { id: 'node1', values: { order: 1 } },
        { id: 'node2', values: { order: 2 } },
        { id: 'node3', values: { order: 3 } },
      ]);

      expect(result).not.toBeNull();
      // Should have multiple WHEN clauses in single CASE
      expect(result).toContain(`WHEN "id" = 'node1' THEN 1`);
      expect(result).toContain(`WHEN "id" = 'node2' THEN 2`);
      expect(result).toContain(`WHEN "id" = 'node3' THEN 3`);
      expect(result).toContain(`where "id" in ('node1', 'node2', 'node3')`);
    });

    it('should build SQL for multiple records with different fields', () => {
      const result = buildBatchUpdateSql(knex, [
        { id: 'node1', values: { parentId: 'folder1', order: 1 } },
        { id: 'node2', values: { order: 2 } }, // only order
        { id: 'node3', values: { parentId: null } }, // only parentId
      ]);

      expect(result).not.toBeNull();
      // parentId CASE should have node1 and node3
      expect(result).toMatch(/CASE.*node1.*node3.*parent_id.*END/s);
      // order CASE should have node1 and node2
      expect(result).toMatch(/CASE.*node1.*node2.*order.*END/s);
      // All ids in WHERE clause
      expect(result).toContain(`where "id" in ('node1', 'node2', 'node3')`);
    });

    it('should handle string values correctly', () => {
      const result = buildBatchUpdateSql(knex, [
        { id: 'node1', values: { resourceType: 'table' } },
      ]);

      expect(result).not.toBeNull();
      expect(result).toContain('"resource_type"');
      expect(result).toContain("'table'");
    });

    it('should convert camelCase keys to snake_case columns', () => {
      const result = buildBatchUpdateSql(knex, [
        { id: 'node1', values: { parentId: 'p1', resourceType: 'dashboard', createdBy: 'user1' } },
      ]);

      expect(result).not.toBeNull();
      expect(result).toContain('"parent_id"');
      expect(result).toContain('"resource_type"');
      expect(result).toContain('"created_by"');
      // Should not contain camelCase versions (without quotes)
      expect(result).not.toMatch(/[^"]parentId[^"]/);
      expect(result).not.toMatch(/[^"]resourceType[^"]/);
      expect(result).not.toMatch(/[^"]createdBy[^"]/);
    });

    it('should build complete SQL for multiple records with multiple fields', () => {
      const result = buildBatchUpdateSql(knex, [
        { id: 'bnod001', values: { parentId: null, order: 10 } },
        { id: 'bnod002', values: { parentId: 'folder1', order: 20 } },
        { id: 'bnod003', values: { parentId: 'folder2', order: 30 } },
      ]);

      expect(result).not.toBeNull();

      // Verify complete SQL structure
      const expectedSql =
        'update "base_node" set ' +
        `"parent_id" = CASE WHEN "id" = 'bnod001' THEN NULL WHEN "id" = 'bnod002' THEN 'folder1' WHEN "id" = 'bnod003' THEN 'folder2' ELSE "parent_id" END, ` +
        `"order" = CASE WHEN "id" = 'bnod001' THEN 10 WHEN "id" = 'bnod002' THEN 20 WHEN "id" = 'bnod003' THEN 30 ELSE "order" END ` +
        `where "id" in ('bnod001', 'bnod002', 'bnod003')`;

      expect(result).toBe(expectedSql);
    });
  });

  describe('duplicateResource', () => {
    const createDuplicateRoutingService = (useV2: boolean) => {
      const tableOpenApiV2Service = {
        duplicateTable: vi.fn().mockResolvedValue({
          id: 'tbl-v2-copy',
          name: tableName,
          icon: tableIcon,
          defaultViewId: 'viwV2',
        }),
      };
      const routingService = new BaseNodeService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {
          get: vi.fn((key: string) => (key === 'useV2' ? useV2 : undefined)),
          set: vi.fn(),
        } as never,
        {} as never,
        {} as never,
        new BaseNodeResourceHandlerRegistry([
          new TableNodeHandler({} as never, tableOpenApiV2Service as never, {} as never),
        ])
      );

      return {
        routingService,
        tableOpenApiV2Service,
      };
    };

    it('routes table duplication through v2 when useV2 is enabled', async () => {
      const { routingService, tableOpenApiV2Service } = createDuplicateRoutingService(true);
      const duplicateRo = { name: tableName, includeRecords: true };

      const result = await (
        routingService as unknown as IDuplicateResourceInvoker
      ).duplicateResource(baseId, BaseNodeResourceType.Table, tableId, duplicateRo);

      expect(tableOpenApiV2Service.duplicateTable).toHaveBeenCalledWith(
        baseId,
        tableId,
        duplicateRo
      );
      expect(result).toEqual({
        id: 'tbl-v2-copy',
        name: tableName,
        icon: tableIcon,
        defaultViewId: 'viwV2',
      });
    });

    it('routes table duplication through v2 when useV2 is disabled', async () => {
      const { routingService, tableOpenApiV2Service } = createDuplicateRoutingService(false);
      const duplicateRo = { name: tableName, includeRecords: false };

      const result = await (
        routingService as unknown as IDuplicateResourceInvoker
      ).duplicateResource(baseId, BaseNodeResourceType.Table, tableId, duplicateRo);

      expect(tableOpenApiV2Service.duplicateTable).toHaveBeenCalledWith(
        baseId,
        tableId,
        duplicateRo
      );
      expect(result).toEqual({
        id: 'tbl-v2-copy',
        name: tableName,
        icon: tableIcon,
        defaultViewId: 'viwV2',
      });
    });
  });

  describe('node channel', () => {
    it('tells the base which node changed and nothing about it', async () => {
      const nodeId = 'bnoRenamed';
      const vo = {
        id: nodeId,
        resourceType: BaseNodeResourceType.Table,
        resourceMeta: {
          name: 'Secret plans',
          createdByUser: { id: 'usr1', name: 'Owner', email: 'owner@example.com' },
        },
      };
      const channelService = new BaseNodeService(
        {} as never,
        {} as never,
        { baseNode: { findFirstOrThrow: vi.fn().mockResolvedValue({ id: nodeId }) } } as never,
        {} as never,
        {} as never,
        { get: vi.fn(), set: vi.fn() } as never,
        {} as never,
        {} as never,
        {} as never
      );
      const submit = vi.fn();
      const internals = channelService as unknown as {
        updateResource: () => Promise<void>;
        entry2vo: () => Promise<typeof vo>;
        presenceHandler: (
          baseId: string,
          handler: (presence: { submit: typeof submit }) => void
        ) => void;
      };
      vi.spyOn(internals, 'updateResource').mockResolvedValue(undefined);
      vi.spyOn(internals, 'entry2vo').mockResolvedValue(vo);
      vi.spyOn(internals, 'presenceHandler').mockImplementation((_baseId, handler) =>
        handler({ submit })
      );

      // The caller who renamed it gets the node back
      expect(await channelService.update(baseId, nodeId, { name: 'Secret plans' })).toBe(vo);
      // Everyone else on the channel, share visitors included, only hears that it changed
      expect(submit).toHaveBeenCalledWith({ event: 'update', data: { id: nodeId } });
    });
  });

  describe('getCreateTableV2Decision', () => {
    it('uses the base v2 marker when deciding table creation routing', async () => {
      const canaryService = {
        shouldUseV2ForBaseWithReason: vi
          .fn()
          .mockResolvedValue({ useV2: true, reason: 'new_base' }),
      };
      const prismaService = {
        txClient: vi.fn(() => ({
          base: {
            findUnique: vi.fn().mockResolvedValue({ spaceId: 'spc1', v2Enabled: true }),
          },
        })),
      };
      const routingService = new BaseNodeService(
        {} as never,
        {} as never,
        prismaService as never,
        {} as never,
        {} as never,
        { get: vi.fn(), set: vi.fn() } as never,
        canaryService as never,
        {} as never,
        {} as never
      );

      const decision = await routingService.getCreateTableV2Decision(baseId);

      expect(canaryService.shouldUseV2ForBaseWithReason).toHaveBeenCalledWith(
        { spaceId: 'spc1', v2Enabled: true },
        'createTable'
      );
      expect(decision).toEqual({ useV2: true, reason: 'new_base' });
    });
  });

  describe('prepareNodeList with half-provisioned tables', () => {
    const makeNode = (
      id: string,
      resourceId: string,
      order: number,
      resourceType = BaseNodeResourceType.Table,
      parentId: string | null = null
    ) => ({
      id,
      baseId,
      parentId,
      resourceType,
      resourceId,
      order,
      createdBy: 'usr1',
      createdTime: new Date('2026-08-11T00:03:15.670Z'),
      lastModifiedBy: null,
      lastModifiedTime: null,
      children: [],
      parent: null,
    });

    const tableRow = (id: string, provisionState: string) => ({
      id,
      name: `Table ${id}`,
      icon: null,
      createdBy: 'usr1',
      createdTime: new Date('2026-08-11T00:02:58.016Z'),
      lastModifiedBy: null,
      lastModifiedTime: null,
      provisionState,
    });

    const createReconcileService = (
      nodes: ReturnType<typeof makeNode>[],
      extraTables: Array<ReturnType<typeof tableRow>> = [],
      folders: Array<{ id: string; name: string }> = []
    ) => {
      // Simulates the real DB: only honors the provisionState filter if the
      // query actually passes it, so a missing filter surfaces the error table.
      const allTables = [
        tableRow('tblReady', 'ready'),
        tableRow('tblError', 'error'),
        ...extraTables,
      ];
      const tableMetaFindMany = vi.fn(({ where }: { where: { provisionState?: unknown } }) => {
        const filter = where.provisionState;
        const states = Array.isArray((filter as { in?: string[] } | undefined)?.in)
          ? (filter as { in: string[] }).in
          : typeof filter === 'string'
            ? [filter]
            : undefined;
        return Promise.resolve(
          states ? allTables.filter((t) => states.includes(t.provisionState)) : allTables
        );
      });
      const baseNodeDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
      const baseNodeCreateMany = vi.fn().mockResolvedValue({ count: 0 });
      let currentNodes = nodes;
      const txPrisma = {
        baseNode: {
          deleteMany: vi.fn((args: { where: { id: { in: string[] } } }) => {
            currentNodes = currentNodes.filter((n) => !args.where.id.in.includes(n.id));
            return baseNodeDeleteMany(args);
          }),
          createMany: baseNodeCreateMany,
          aggregate: vi.fn().mockResolvedValue({ _max: { order: nodes.length } }),
          findMany: vi.fn(() => Promise.resolve(currentNodes)),
        },
      };
      const prismaService = {
        tableMeta: { findMany: tableMetaFindMany },
        baseNodeFolder: { findMany: vi.fn().mockResolvedValue(folders) },
        dashboard: { findMany: vi.fn().mockResolvedValue([]) },
        user: { findMany: vi.fn().mockResolvedValue([]) },
        baseNode: { findMany: vi.fn(() => Promise.resolve(currentNodes)) },
        $tx: vi.fn((fn: (prisma: unknown) => Promise<unknown>) => fn(txPrisma)),
      };
      const reconcileService = new BaseNodeService(
        {} as never,
        {} as never,
        prismaService as never,
        {} as never,
        {} as never,
        { get: vi.fn(), set: vi.fn() } as never,
        {} as never,
        {} as never,
        new BaseNodeResourceHandlerRegistry([
          new FolderNodeHandler(prismaService as never, {} as never, {} as never),
          new TableNodeHandler(prismaService as never, {} as never, {} as never),
          new DashboardNodeHandler(prismaService as never, {} as never),
        ])
      );
      return { reconcileService, tableMetaFindMany, baseNodeDeleteMany, baseNodeCreateMany };
    };

    it('queries table resources with the ready provision-state filter', async () => {
      const { reconcileService, tableMetaFindMany } = createReconcileService([
        makeNode('node1', 'tblReady', 1),
      ]);

      await reconcileService.prepareNodeList(baseId);

      expect(tableMetaFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            provisionState: { in: ['ready', 'deleting', 'pending'] },
          }),
        })
      );
    });

    it('drops ghost sidebar nodes pointing at half-provisioned tables', async () => {
      const { reconcileService, baseNodeDeleteMany } = createReconcileService([
        makeNode('node1', 'tblReady', 1),
        makeNode('node2', 'tblError', 2),
      ]);

      const result = await reconcileService.prepareNodeList(baseId);

      expect(baseNodeDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ['node2'] } } });
      expect(result.map((n) => n.resourceId)).toEqual(['tblReady']);
    });

    it('keeps the sidebar node of a table that is still deleting', async () => {
      const { reconcileService, baseNodeDeleteMany } = createReconcileService(
        [makeNode('node1', 'tblReady', 1), makeNode('node2', 'tblDeleting', 2)],
        [tableRow('tblDeleting', 'deleting')]
      );

      const result = await reconcileService.prepareNodeList(baseId);

      expect(baseNodeDeleteMany).not.toHaveBeenCalled();
      expect(result.map((n) => n.resourceId)).toEqual(['tblReady', 'tblDeleting']);
    });

    it('keeps the node of a table whose schema change is pending where it was', async () => {
      const { reconcileService, baseNodeDeleteMany, baseNodeCreateMany } = createReconcileService(
        [
          makeNode('node1', 'tblReady', 1),
          makeNode('nodeFolder', 'fldA', 2, BaseNodeResourceType.Folder),
          makeNode('node3', 'tblPending', 3, BaseNodeResourceType.Table, 'nodeFolder'),
        ],
        [tableRow('tblPending', 'pending')],
        [{ id: 'fldA', name: 'Folder A' }]
      );

      const result = await reconcileService.prepareNodeList(baseId);

      expect(baseNodeDeleteMany).not.toHaveBeenCalled();
      expect(baseNodeCreateMany).not.toHaveBeenCalled();
      const pending = result.find((n) => n.resourceId === 'tblPending');
      expect(pending).toMatchObject({ id: 'node3', parentId: 'nodeFolder' });
      expect(pending?.resourceMeta).not.toHaveProperty('provisioning');
    });

    it('does not add a node for a table that is still being created', async () => {
      const { reconcileService, baseNodeCreateMany } = createReconcileService(
        [makeNode('node1', 'tblReady', 1)],
        [tableRow('tblCreating', 'pending')]
      );

      const result = await reconcileService.prepareNodeList(baseId);

      expect(baseNodeCreateMany).not.toHaveBeenCalled();
      expect(result.map((n) => n.resourceId)).toEqual(['tblReady']);
    });

    it('does not backfill sidebar nodes for half-provisioned tables', async () => {
      const { reconcileService, baseNodeCreateMany } = createReconcileService([
        makeNode('node1', 'tblReady', 1),
      ]);

      const result = await reconcileService.prepareNodeList(baseId);

      expect(baseNodeCreateMany).not.toHaveBeenCalled();
      expect(result.map((n) => n.resourceId)).toEqual(['tblReady']);
    });

    it('neither lists nor removes a node of a kind it has no handler for', async () => {
      const { reconcileService, baseNodeDeleteMany } = createReconcileService([
        makeNode('node1', 'tblReady', 1),
        makeNode('node2', 'appOther', 2, BaseNodeResourceType.App),
      ]);

      const result = await reconcileService.prepareNodeList(baseId);

      expect(baseNodeDeleteMany).not.toHaveBeenCalled();
      expect(result.map((n) => n.resourceId)).toEqual(['tblReady']);
    });
  });
});
