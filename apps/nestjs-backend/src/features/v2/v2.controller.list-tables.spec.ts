import { ForbiddenException } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { ORPCError } from '@orpc/nest';
import { BASE_SHARE_ID_HEADER } from '@teable/openapi';
import { procedurePolicy } from '@teable/v2-contract-http';
import {
  ActorId,
  DefaultTableMapper,
  ListTablesQuery,
  ListTablesResult,
  v2CoreTokens,
  type IExecutionContext,
  type ITablePersistenceDTO,
  type Table,
  startOperationAttribution,
} from '@teable/v2-core';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { V2Controller } from './v2.controller';

const baseId = `bse${'a'.repeat(16)}`;
const tableAId = `tbl${'b'.repeat(16)}`;
const tableBId = `tbl${'c'.repeat(16)}`;
const primaryAId = `fld${'d'.repeat(16)}`;
const stageAId = `fld${'e'.repeat(16)}`;
const kanbanViewAId = `viw${'f'.repeat(16)}`;
const primaryBId = `fld${'g'.repeat(16)}`;
const gridViewBId = `viw${'h'.repeat(16)}`;

function buildSampleTables(): readonly [Table, Table] {
  const mapper = new DefaultTableMapper();
  const dtoA: ITablePersistenceDTO = {
    id: tableAId,
    baseId,
    name: 'Deals',
    dbTableName: `${baseId}.${tableAId}`,
    primaryFieldId: primaryAId,
    fields: [
      { id: primaryAId, name: 'Title', type: 'singleLineText' },
      {
        id: stageAId,
        name: 'Stage',
        type: 'singleSelect',
        options: { choices: [{ id: 'cho1', name: 'Open', color: 'blueBright' }] },
      },
    ],
    views: [
      {
        id: kanbanViewAId,
        type: 'kanban',
        name: 'Board',
        options: { stackFieldId: stageAId },
        columnMeta: {
          [primaryAId]: { order: 0 },
          [stageAId]: { order: 1 },
        },
      },
    ],
  };

  const dtoB: ITablePersistenceDTO = {
    id: tableBId,
    baseId,
    name: 'Accounts',
    dbTableName: `${baseId}.${tableBId}`,
    primaryFieldId: primaryBId,
    fields: [{ id: primaryBId, name: 'Name', type: 'singleLineText' }],
    views: [
      {
        id: gridViewBId,
        type: 'grid',
        name: 'Grid',
        columnMeta: { [primaryBId]: { order: 0 } },
      },
    ],
  };

  return [mapper.toDomain(dtoA)._unsafeUnwrap(), mapper.toDomain(dtoB)._unsafeUnwrap()];
}

function createListFixture(params?: { executeResult?: unknown }) {
  const context: IExecutionContext = {
    operationAttribution: startOperationAttribution(),
    actorId: ActorId.create('system')._unsafeUnwrap(),
  };
  const execute = vi.fn().mockResolvedValue(params?.executeResult);
  const queryBus = { execute };
  const resolve = vi.fn((token: symbol) => {
    if (token === v2CoreTokens.queryBus) return queryBus;
    throw new Error(`Unexpected token: ${String(token)}`);
  });
  const container = { resolve };
  const invoke = vi.fn(
    async (
      _parts: readonly string[],
      _input: unknown,
      next: () => Promise<{ output: unknown; context: object }>
    ) => next()
  );
  const current = vi.fn(() => ({ container, context }));

  const controller = new V2Controller(
    {} as never,
    {} as never,
    {} as never,
    { set: vi.fn() } as never,
    {} as never,
    { invoke, current } as never,
    {} as never,
    {} as never,
    {} as never,
    { createBindings: vi.fn().mockReturnValue({}) } as never,
    { maxPasteCells: 10_000 } as never
  );

  const getTablesRouter = (headers: Record<string, string> = {}) =>
    controller.member({ headers } as never) as unknown as {
      tables: {
        list: {
          callable: () => (input: unknown) => Promise<{
            ok: boolean;
            data: {
              tables: Array<{
                id: string;
                views: Array<{ id: string; type: string; options?: Record<string, unknown> }>;
              }>;
            };
          }>;
        };
      };
    };

  return {
    context,
    execute,
    resolve,
    container,
    invoke,
    current,
    controller,
    getTablesRouter,
  };
}

describe('V2Controller member tables.list route', () => {
  it('routes tables.list through publicProcedures & queryBus and preserves view.options.stackFieldId', async () => {
    const [tableA, tableB] = buildSampleTables();
    const listResult = ListTablesResult.create([tableA, tableB]);
    const fixture = createListFixture({ executeResult: ok(listResult) });

    const response = await fixture.getTablesRouter().tables.list.callable()({
      baseId,
      tableIds: [tableAId, tableBId],
    });

    expect(response.ok).toBe(true);
    expect(response.data.tables.map((t) => t.id)).toEqual([tableAId, tableBId]);
    expect(response.data.tables[0]?.views[0]).toMatchObject({
      id: kanbanViewAId,
      type: 'kanban',
      options: { stackFieldId: stageAId },
    });
    expect(fixture.invoke).toHaveBeenCalledWith(
      ['tables', 'list'],
      {
        baseId,
        tableIds: [tableAId, tableBId],
      },
      expect.any(Function)
    );
    expect(fixture.resolve).toHaveBeenCalledWith(v2CoreTokens.queryBus);
    expect(fixture.execute).toHaveBeenCalledOnce();

    const [executedContext, query] = fixture.execute.mock.calls[0]!;
    expect(executedContext).toBe(fixture.context);
    expect(query).toBeInstanceOf(ListTablesQuery);
    expect((query as ListTablesQuery).baseId.toString()).toBe(baseId);
    expect((query as ListTablesQuery).tableIds?.map((id) => id.toString())).toEqual([
      tableAId,
      tableBId,
    ]);
  });

  it('rejects baseShare requests on the member router', () => {
    const fixture = createListFixture();

    expect(() =>
      fixture.controller.member({
        headers: { [BASE_SHARE_ID_HEADER.toLowerCase()]: 'shrBaseShare123' },
      } as never)
    ).toThrow(ForbiddenException);
  });

  it('maps invalid tableIds to BAD_REQUEST ORPCError without querying', async () => {
    const fixture = createListFixture();

    await expect(
      fixture.getTablesRouter().tables.list.callable()({
        baseId,
        tableIds: ['not-a-valid-table-id'],
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ORPCError);
      expect(error).toMatchObject({ code: 'BAD_REQUEST' });
      return true;
    });
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it('declares table|read permission and base resource policy for tables.list', () => {
    expect(procedurePolicy['tables.list']).toMatchObject({
      actions: ['table|read'],
      resource: 'base',
    });
  });

  it('tags the active OTel span from safe x-teable-domain-* headers', async () => {
    const [tableA] = buildSampleTables();
    const fixture = createListFixture({ executeResult: ok(ListTablesResult.create([tableA])) });
    const setAttribute = vi.fn();
    const spanSpy = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue({ setAttribute } as unknown as ReturnType<typeof trace.getActiveSpan>);

    try {
      await fixture
        .getTablesRouter(
          Object.fromEntries([
            ['x-teable-domain-command', 'verify'],
            ['x-teable-domain-mode', 'schema-only'],
            ['x-teable-domain-run-id', 'a1b2c3d4e5f6'],
          ])
        )
        .tables.list.callable()({ baseId });

      expect(setAttribute).toHaveBeenCalledWith('teable.domain.command', 'verify');
      expect(setAttribute).toHaveBeenCalledWith('teable.domain.mode', 'schema-only');
      expect(setAttribute).toHaveBeenCalledWith('teable.domain.run_id', 'a1b2c3d4e5f6');

      setAttribute.mockClear();
      await fixture
        .getTablesRouter(
          Object.fromEntries([
            ['x-teable-domain-command', 'invalid value with spaces'],
            ['x-teable-domain-mode', 'x'.repeat(65)],
          ])
        )
        .tables.list.callable()({ baseId });
      expect(setAttribute).not.toHaveBeenCalled();
    } finally {
      spanSpy.mockRestore();
    }
  });
});
