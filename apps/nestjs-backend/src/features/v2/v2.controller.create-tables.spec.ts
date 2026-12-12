import { ORPCError } from '@orpc/nest';
import { mapCreateTablesResultToDto, procedurePolicy } from '@teable/v2-contract-http';
import {
  ActorId,
  BaseId,
  CreateTablesCommand,
  CreateTablesResult,
  domainError,
  FieldId,
  FieldName,
  Table,
  TableCreated,
  TableId,
  TableName,
  v2CoreTokens,
  type IExecutionContext,
  startOperationAttribution,
} from '@teable/v2-core';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { V2Controller } from './v2.controller';

const baseId = `bse${'a'.repeat(16)}`;
const projectsTableId = `tbl${'b'.repeat(16)}`;
const tasksTableId = `tbl${'c'.repeat(16)}`;
const projectsPrimaryFieldId = `fld${'d'.repeat(16)}`;
const tasksPrimaryFieldId = `fld${'e'.repeat(16)}`;

const buildTable = (params: {
  tableId: string;
  tableName: string;
  primaryFieldId: string;
}): Table =>
  Table.builder()
    .withId(TableId.create(params.tableId)._unsafeUnwrap())
    .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
    .withName(TableName.create(params.tableName)._unsafeUnwrap())
    .field()
    .singleLineText()
    .withId(FieldId.create(params.primaryFieldId)._unsafeUnwrap())
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done()
    .view()
    .defaultGrid()
    .done()
    .build()
    ._unsafeUnwrap();

const buildTableCreatedEvent = (table: Table): TableCreated =>
  TableCreated.create({
    tableId: table.id(),
    baseId: table.baseId(),
    tableName: table.name(),
    fieldIds: table.getFields().map((field) => field.id()),
    viewIds: table.views().map((view) => view.id()),
  });

const createFixture = (executeResult?: unknown) => {
  const context: IExecutionContext = {
    operationAttribution: startOperationAttribution(),
    actorId: ActorId.create('system')._unsafeUnwrap(),
  };
  const execute = vi.fn().mockResolvedValue(executeResult);
  const commandBus = { execute };
  const resolve = vi.fn((token: symbol) => {
    if (token === v2CoreTokens.commandBus) return commandBus;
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
        createTables: {
          callable: () => (input: unknown) => Promise<{
            ok: boolean;
            data: {
              tables: Array<{ id: string }>;
              events: Array<{ name: string }>;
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
};

describe('V2Controller member tables.createTables route', () => {
  it('routes the request through publicProcedures, container, context, and command bus', async () => {
    const projectsTable = buildTable({
      tableId: projectsTableId,
      tableName: 'Projects',
      primaryFieldId: projectsPrimaryFieldId,
    });
    const tasksTable = buildTable({
      tableId: tasksTableId,
      tableName: 'Tasks',
      primaryFieldId: tasksPrimaryFieldId,
    });
    const commandResult = CreateTablesResult.create(
      [projectsTable, tasksTable],
      [buildTableCreatedEvent(projectsTable), buildTableCreatedEvent(tasksTable)]
    );
    const expectedDto = mapCreateTablesResultToDto(commandResult)._unsafeUnwrap();
    const fixture = createFixture(ok(commandResult));

    const input = {
      baseId,
      tables: [
        {
          tableId: projectsTableId,
          name: 'Projects',
          fields: [
            {
              id: projectsPrimaryFieldId,
              type: 'singleLineText' as const,
              name: 'Title',
              isPrimary: true,
            },
          ],
        },
        {
          tableId: tasksTableId,
          name: 'Tasks',
          fields: [
            {
              id: tasksPrimaryFieldId,
              type: 'singleLineText' as const,
              name: 'Title',
              isPrimary: true,
            },
          ],
        },
      ],
    };

    const result = await fixture.getTablesRouter().tables.createTables.callable()(input);

    expect(result).toEqual({
      ok: true,
      data: expectedDto,
    });
    expect(result.data.tables.map((table) => table.id)).toEqual([projectsTableId, tasksTableId]);
    expect(result.data.events.map((event) => event.name)).toEqual(['TableCreated', 'TableCreated']);
    expect(fixture.invoke).toHaveBeenCalledWith(
      ['tables', 'createTables'],
      input,
      expect.any(Function)
    );
    expect(fixture.resolve).toHaveBeenCalledWith(v2CoreTokens.commandBus);
    expect(fixture.execute).toHaveBeenCalledOnce();

    const [executedContext, command] = fixture.execute.mock.calls[0]!;
    expect(executedContext).toBe(fixture.context);
    expect(command).toBeInstanceOf(CreateTablesCommand);
    const createTablesCommand = command as CreateTablesCommand;
    expect(createTablesCommand.baseId.toString()).toBe(baseId);
    expect(createTablesCommand.tables.map((table) => table.tableName.toString())).toEqual([
      'Projects',
      'Tasks',
    ]);
  });

  it('maps command validation errors to ORPCError without executing the command bus', async () => {
    const fixture = createFixture();

    await expect(
      fixture.getTablesRouter().tables.createTables.callable()({
        baseId,
        tables: [
          {
            tableId: projectsTableId,
            name: 'Projects',
            fields: [
              {
                type: 'singleLineText' as const,
                name: 'Title',
                isPrimary: true,
              },
            ],
          },
          {
            tableId: projectsTableId,
            name: 'Duplicate Id',
            fields: [
              {
                type: 'singleLineText' as const,
                name: 'Title',
                isPrimary: true,
              },
            ],
          },
        ],
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ORPCError);
      expect(error).toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Duplicate tableId in CreateTablesCommand input',
        data: {
          domainCode: 'validation.invalid',
        },
      });
      return true;
    });

    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it('maps domain errors from command execution to ORPCError', async () => {
    const fixture = createFixture(
      err(
        domainError.notFound({
          code: 'base.not_found',
          message: 'Base not found',
        })
      )
    );

    await expect(
      fixture.getTablesRouter().tables.createTables.callable()({
        baseId,
        tables: [
          {
            name: 'Projects',
            fields: [
              {
                type: 'singleLineText' as const,
                name: 'Title',
                isPrimary: true,
              },
            ],
          },
        ],
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ORPCError);
      expect(error).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Base not found',
        data: {
          domainCode: 'base.not_found',
        },
      });
      return true;
    });

    expect(fixture.execute).toHaveBeenCalledOnce();
  });

  it('declares table|create permission and base resource policy for tables.createTables', () => {
    expect(procedurePolicy['tables.createTables']).toMatchObject({
      actions: ['table|create'],
      resource: 'base',
      audit: { rootAction: 'table.create' },
    });
  });
});
