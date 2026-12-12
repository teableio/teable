/* eslint-disable @typescript-eslint/naming-convention */
import {
  ActorId,
  CreateTableCommand,
  RenameTableCommand,
  type CreateTableResult,
  type RenameTableResult,
  TableRenamed,
  v2CoreTokens,
  type ICommandBus,
} from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import { startOperationAttribution } from '../ports/ExecutionContext';
import { useV2NodeUnitTestContainer } from '../testkit/useV2NodeUnitTestContainer';
import { getV2NodeUnitTestContainer } from '../testkit/v2NodeUnitTestContainer';

describe('RenameTableHandler', () => {
  useV2NodeUnitTestContainer();

  it('renames tables and publishes TableRenamed', async () => {
    const { container, tableRepository, eventBus, baseId } = getV2NodeUnitTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);

    const createCommandResult = CreateTableCommand.create({
      baseId: baseId.toString(),
      name: 'Base',
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });
    createCommandResult._unsafeUnwrap();

    const actorIdResult = ActorId.create('system');
    actorIdResult._unsafeUnwrap();

    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: actorIdResult._unsafeUnwrap(),
    };

    const createResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
      context,
      createCommandResult._unsafeUnwrap()
    );
    createResult._unsafeUnwrap();

    const tableId = createResult._unsafeUnwrap().table.id();
    const renameCommandResult = RenameTableCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      name: 'Renamed',
    });
    renameCommandResult._unsafeUnwrap();

    const renameResult = await commandBus.execute<RenameTableCommand, RenameTableResult>(
      context,
      renameCommandResult._unsafeUnwrap()
    );
    renameResult._unsafeUnwrap();
    const renamedTable = renameResult._unsafeUnwrap().table;

    expect(renamedTable.name().toString()).toBe('Renamed');
    expect(eventBus.events().some((event) => event instanceof TableRenamed)).toBe(true);

    const specResult = renamedTable.specs().byId(renamedTable.id()).build();
    specResult._unsafeUnwrap();

    const savedResult = await tableRepository.findOne(context, specResult._unsafeUnwrap());
    savedResult._unsafeUnwrap();

    expect(savedResult._unsafeUnwrap().name().toString()).toBe('Renamed');
  });

  it('rejects table names that exceed the configured limit', async () => {
    const { container, baseId } = getV2NodeUnitTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);

    const createCommandResult = CreateTableCommand.create({
      baseId: baseId.toString(),
      name: 'Base',
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });
    createCommandResult._unsafeUnwrap();

    const actorIdResult = ActorId.create('system');
    actorIdResult._unsafeUnwrap();
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: actorIdResult._unsafeUnwrap(),
      config: {
        tableLimits: {
          displayText: { maxNameLength: 4 },
        },
      },
    };

    const createResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
      context,
      createCommandResult._unsafeUnwrap()
    );
    createResult._unsafeUnwrap();

    const renameCommandResult = RenameTableCommand.create({
      baseId: baseId.toString(),
      tableId: createResult._unsafeUnwrap().table.id().toString(),
      name: 'Too Long',
    });
    renameCommandResult._unsafeUnwrap();

    const renameResult = await commandBus.execute<RenameTableCommand, RenameTableResult>(
      context,
      renameCommandResult._unsafeUnwrap()
    );

    expect(renameResult.isErr()).toBe(true);
    expect(renameResult._unsafeUnwrapErr().code).toBe('validation.limit.name_max_length');
  });
});
