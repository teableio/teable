import { ORPCError } from '@orpc/server';
import {
  BaseId,
  FieldId,
  FieldName,
  FieldOperationKind,
  FieldOperationTargetKind,
  Table,
  TableId,
  TableName,
  TableOperationKind,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@teable/db-main-prisma', () => ({ PrismaService: class PrismaService {} }));
vi.mock('../audit/audit-scope', () => ({ AuditScope: class AuditScope {} }));
vi.mock('../auth/permission.service', () => ({ PermissionService: class PermissionService {} }));
vi.mock('./v2-container.service', () => ({ V2ContainerService: class V2ContainerService {} }));
vi.mock('./v2-execution-context.factory', () => ({
  V2ExecutionContextFactory: class V2ExecutionContextFactory {},
}));

import { registerPublicPermissionPlugins } from './v2-public-permission-plugins';
import { V2PublicProcedureService } from './v2-public-procedure.service';

const makeTable = (baseId: string, tableId: string, name: string): Table => {
  const bId = BaseId.create(baseId)._unsafeUnwrap();
  const tId = TableId.create(tableId)._unsafeUnwrap();
  const fId = FieldId.generate()._unsafeUnwrap();
  const tName = TableName.create(name)._unsafeUnwrap();
  const fName = FieldName.create('Name')._unsafeUnwrap();
  const builder = Table.builder().withBaseId(bId).withId(tId).withName(tName);
  builder.field().singleLineText().withId(fId).withName(fName).primary().done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const createMockContainer = (): DependencyContainer => {
  const registry = new Map<unknown, unknown>();
  return {
    isRegistered: (token: unknown) => registry.has(token),
    registerInstance: (token: unknown, instance: unknown) => {
      registry.set(token, instance);
    },
    resolve: <T>(token: unknown): T => registry.get(token) as T,
  } as unknown as DependencyContainer;
};

describe('V2PublicProcedureService pre-allocated table creation admission', () => {
  const baseId = `bse${'a'.repeat(16)}`;
  const otherBaseId = `bse${'z'.repeat(16)}`;
  const newTableA = `tbl${'a'.repeat(16)}`;
  const newTableB = `tbl${'b'.repeat(16)}`;
  const existingForeignTable = `tbl${'f'.repeat(16)}`;

  let tableMetaFindUnique: ReturnType<typeof vi.fn>;
  let tableMetaFindMany: ReturnType<typeof vi.fn>;
  let baseFindUnique: ReturnType<typeof vi.fn>;
  let validPermissions: ReturnType<typeof vi.fn>;
  let getContainerForBase: ReturnType<typeof vi.fn>;
  let getContainerForTable: ReturnType<typeof vi.fn>;
  let contextOperations: unknown[];
  let service: V2PublicProcedureService;

  beforeEach(() => {
    const fakeContainer = createMockContainer();

    tableMetaFindUnique = vi.fn().mockResolvedValue(null);
    tableMetaFindMany = vi.fn().mockResolvedValue([]);
    baseFindUnique = vi.fn().mockResolvedValue({ spaceId: `spc${'a'.repeat(16)}` });
    validPermissions = vi.fn().mockResolvedValue(['table|create', 'table|read', 'field|create']);
    getContainerForBase = vi.fn().mockResolvedValue(fakeContainer);
    getContainerForTable = vi
      .fn()
      .mockRejectedValue(new Error('must not resolve container for uncreated table'));

    const clsStore: Record<string, unknown> = {};
    clsStore['user.id'] = 'usrTest';
    const cls = {
      get: (key?: string) => (key ? clsStore[key] : clsStore),
      set: (key: string, value: unknown) => {
        clsStore[key] = value;
      },
      runWith: async (_next: unknown, fn: () => Promise<unknown>) => fn(),
    };

    const containers = {
      getContainerForBase,
      getContainerForTable,
      getContainerForSpace: vi.fn(),
      getContainer: vi.fn(),
      getPreviewContainerForTable: vi.fn(),
      getPreviewContainer: vi.fn(),
    };

    let activeOperation: unknown;
    contextOperations = [];
    const contexts = {
      createContext: vi.fn().mockImplementation(async () => {
        contextOperations.push(activeOperation);
        return { actorId: { toString: () => 'usrTest' } };
      }),
    };

    const audit = {
      withOperation: async (meta: unknown, fn: () => Promise<unknown>) => {
        activeOperation = meta;
        try {
          return await fn();
        } finally {
          activeOperation = undefined;
        }
      },
    };

    const moduleRef = {
      get: vi.fn(() => {
        throw new Error('no hook');
      }),
    };

    service = new V2PublicProcedureService(
      containers as never,
      contexts as never,
      { validPermissions, getPermissions: vi.fn().mockResolvedValue([]) } as never,
      cls as never,
      {
        tableMeta: { findUnique: tableMetaFindUnique, findMany: tableMetaFindMany },
        base: { findUnique: baseFindUnique },
        view: { count: vi.fn() },
      } as never,
      audit as never,
      moduleRef as never
    );
  });

  it('admits tables.create with a new pre-allocated tableId, routes via base container, and allows self-links', async () => {
    const res = await service.invoke(
      ['tables', 'create'],
      {
        baseId,
        tableId: newTableA,
        name: 'PreAllocA',
        fields: [
          { type: 'singleLineText', name: 'Name' },
          {
            type: 'link',
            name: 'Parent',
            options: { relationship: 'manyOne', foreignTableId: newTableA, isOneWay: false },
          },
        ],
      },
      async () => ({ output: { ok: true, data: { table: { id: newTableA } } }, context: {} })
    );

    expect(res.output).toMatchObject({ ok: true, data: { table: { id: newTableA } } });
    expect(getContainerForBase).toHaveBeenCalledWith(baseId);
    expect(getContainerForTable).not.toHaveBeenCalled();
    expect(tableMetaFindUnique).not.toHaveBeenCalled();
    expect(validPermissions).toHaveBeenCalledWith(baseId, ['table|create'], undefined, undefined);
    expect(validPermissions).not.toHaveBeenCalledWith(newTableA, ['table|read'], undefined);
    // the command context is created inside the procedure's audit operation, so it carries it
    expect(contextOperations).toEqual([expect.objectContaining({ rootAction: 'table.create' })]);
  });

  it('rejects tables.create when client supplies a pre-existing tableId owned by another base', async () => {
    tableMetaFindMany.mockResolvedValue([{ id: existingForeignTable }]);
    tableMetaFindUnique.mockResolvedValue({ baseId: otherBaseId });

    await expect(
      service.invoke(
        ['tables', 'create'],
        {
          baseId,
          tableId: existingForeignTable,
          name: 'Hijack',
          fields: [{ type: 'singleLineText', name: 'Name' }],
        },
        async () => ({ output: { ok: true }, context: {} })
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Table does not belong to the selected base',
    });
  });

  it('admits tables.createTables batch intra-links without checking table|read on uncreated tables, while enforcing foreign checks', async () => {
    await service.invoke(
      ['tables', 'createTables'],
      {
        baseId,
        tables: [
          {
            tableId: newTableA,
            name: 'Customer',
            fields: [{ id: 'fldA1', type: 'singleLineText', name: 'Name' }],
          },
          {
            tableId: newTableB,
            name: 'Deal',
            fields: [
              { id: 'fldB1', type: 'singleLineText', name: 'Title' },
              {
                id: 'fldB2',
                type: 'link',
                name: 'Customer',
                options: { relationship: 'manyOne', foreignTableId: newTableA, isOneWay: false },
              },
            ],
          },
        ],
      },
      async () => ({ output: { ok: true, data: { tables: [] } }, context: {} })
    );

    expect(validPermissions).toHaveBeenCalledWith(baseId, ['table|create'], undefined, undefined);
    expect(validPermissions).not.toHaveBeenCalledWith(newTableA, ['table|read'], undefined);

    // Security negative case: spoofing an existing forbidden tableId in tables[*].tableId
    validPermissions.mockClear();
    tableMetaFindMany.mockResolvedValue([{ id: existingForeignTable }]);
    validPermissions.mockImplementation(async (targetId: string) => {
      if (targetId === existingForeignTable) {
        throw new ORPCError('FORBIDDEN', { message: 'Forbidden foreign table' });
      }
      return ['table|create'];
    });

    await expect(
      service.invoke(
        ['tables', 'createTables'],
        {
          baseId,
          tables: [
            {
              tableId: existingForeignTable,
              name: 'Spoofed',
              fields: [{ type: 'singleLineText', name: 'Name' }],
            },
            {
              tableId: newTableB,
              name: 'Deal',
              fields: [
                {
                  type: 'link',
                  name: 'Steal',
                  options: { relationship: 'manyOne', foreignTableId: existingForeignTable },
                },
              ],
            },
          ],
        },
        async () => ({ output: { ok: true }, context: {} })
      )
    ).rejects.toThrow('Forbidden foreign table');

    // Mismatched options.baseId referencing pending tableId is also NOT exempted
    validPermissions.mockClear();
    tableMetaFindMany.mockResolvedValue([]);
    validPermissions.mockImplementation(async (targetId: string, actions: string[]) => {
      if (targetId === newTableA && actions.includes('table|read')) {
        throw new ORPCError('FORBIDDEN', { message: 'Checked mismatched baseId ref' });
      }
      return ['table|create'];
    });
    await expect(
      service.invoke(
        ['tables', 'createTables'],
        {
          baseId,
          tables: [
            {
              tableId: newTableA,
              name: 'Customer',
              fields: [{ type: 'singleLineText', name: 'Name' }],
            },
            {
              tableId: newTableB,
              name: 'Deal',
              fields: [
                {
                  type: 'link',
                  name: 'CrossBase',
                  options: {
                    baseId: otherBaseId,
                    foreignTableId: newTableA,
                    relationship: 'manyOne',
                  },
                },
              ],
            },
          ],
        },
        async () => ({ output: { ok: true }, context: {} })
      )
    ).rejects.toThrow('Checked mismatched baseId ref');
  });

  it('permits FieldOperationPlugin symmetric side effects on pending created tables while guarding existing foreign tables', async () => {
    const fakeContainer = createMockContainer();

    const pendingTableA = makeTable(baseId, newTableA, 'Customer');
    const pendingTableB = makeTable(baseId, newTableB, 'Deal');
    const existingTable = makeTable(otherBaseId, existingForeignTable, 'ExistingForeign');

    const localValidPermissions = vi.fn().mockImplementation(async (targetId: string) => {
      if (targetId === existingForeignTable) {
        throw new Error('no access to foreign table');
      }
      if (targetId === newTableA || targetId === newTableB) {
        throw new Error('unpersisted table has no tableMeta row');
      }
      return ['table|create'];
    });

    const pendingSet = new Set<string>();
    registerPublicPermissionPlugins(
      fakeContainer,
      { validPermissions: localValidPermissions } as never,
      () => ({
        active: true,
        actorId: 'usrTest',
        pendingCreation: { baseId, tableIds: pendingSet },
        registerPendingCreatedTable: (bId, tId) => {
          if (bId === baseId) pendingSet.add(tId);
        },
      })
    );

    const tablePlugins = fakeContainer.resolve<
      Array<{ guard: (ctx: unknown) => Promise<{ isOk: () => boolean; isErr: () => boolean }> }>
    >(v2CoreTokens.tableOperationPlugins);
    const fieldPlugins = fakeContainer.resolve<
      Array<{ guard: (ctx: unknown) => Promise<{ isOk: () => boolean; isErr: () => boolean }> }>
    >(v2CoreTokens.fieldOperationPlugins);

    expect(tablePlugins).toHaveLength(1);
    expect(fieldPlugins).toHaveLength(1);

    const createManyGuard = await tablePlugins[0].guard({
      kind: TableOperationKind.createMany,
      executionContext: { actorId: { toString: () => 'usrTest' } },
      payload: {
        baseId: BaseId.create(baseId)._unsafeUnwrap(),
        tables: [
          { baseId: BaseId.create(baseId)._unsafeUnwrap(), table: pendingTableA },
          { baseId: BaseId.create(baseId)._unsafeUnwrap(), table: pendingTableB },
        ],
      },
      isTransactionBound: false,
    });
    expect(createManyGuard.isOk()).toBe(true);

    // Side-effect field creation on pendingTableA referencing pendingTableB must pass via baseId table|create
    const pendingFieldGuard = await fieldPlugins[0].guard({
      kind: FieldOperationKind.create,
      executionContext: { actorId: { toString: () => 'usrTest' } },
      table: pendingTableA,
      target: {
        kind: FieldOperationTargetKind.sideEffect,
        sourceTable: pendingTableB,
        sourceOperation: FieldOperationKind.create,
      },
      payload: { foreignTables: [pendingTableB] },
      isTransactionBound: false,
    });
    expect(pendingFieldGuard.isOk()).toBe(true);

    // Referencing an unpermitted existing foreign table must still fail
    const foreignFieldGuard = await fieldPlugins[0].guard({
      kind: FieldOperationKind.create,
      executionContext: { actorId: { toString: () => 'usrTest' } },
      table: pendingTableA,
      target: {
        kind: FieldOperationTargetKind.direct,
        sourceTable: pendingTableA,
        sourceOperation: FieldOperationKind.create,
      },
      payload: { foreignTables: [existingTable] },
      isTransactionBound: false,
    });
    expect(foreignFieldGuard.isErr()).toBe(true);
  });
});
