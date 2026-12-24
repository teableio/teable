import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import type { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import { ViewOperationPluginRunner } from '../application/services/ViewOperationPluginRunner';
import { ViewSharePasswordService } from '../application/services/ViewSharePasswordService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldName } from '../domain/table/fields/FieldName';
import { TableAddViewSpec } from '../domain/table/specs/TableAddViewSpec';
import { Table } from '../domain/table/Table';
import type { TableUpdateResult } from '../domain/table/TableMutator';
import { TableName } from '../domain/table/TableName';
import { captureViewSnapshot, type ViewSnapshotValue } from '../domain/table/views/ViewSnapshot';
import type { IExecutionContext } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import type { ITableRepository } from '../ports/TableRepository';
import type { IViewOperationPlugin } from '../ports/ViewOperationPlugin';
import { ViewOperationKind } from '../ports/ViewOperationPlugin';
import type { IViewSharePasswordHasher } from '../ports/ViewSharePasswordHasher';
import { ApplyViewSnapshotCommand } from './ApplyViewSnapshotCommand';
import { ApplyViewSnapshotHandler } from './ApplyViewSnapshotHandler';
import { createFieldOperationPluginRunner } from './fieldOperationPluginRunnerTestUtils';

const context: IExecutionContext = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('actor')._unsafeUnwrap(),
};

const buildTable = (): Table => {
  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Snapshot replay')._unsafeUnwrap());
  builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
  builder.view().defaultGrid().done();
  const table = builder.build()._unsafeUnwrap();
  table.pullDomainEvents();
  return table;
};

class FakeTableUpdateFlow {
  calls = 0;
  mutateSpec?: TableUpdateResult['mutateSpec'];

  async execute(
    _context: IExecutionContext,
    target: { table: Table },
    mutate: (table: Table) => Result<TableUpdateResult, DomainError>
  ) {
    this.calls += 1;
    const result = mutate(target.table);
    if (result.isErr()) return err(result.error);
    this.mutateSpec = result.value.mutateSpec;
    return ok({
      table: result.value.table,
      events: result.value.table.pullDomainEvents(),
      postPersistEvents: [],
    });
  }
}

const hasher: IViewSharePasswordHasher = {
  hash: async (password) => ok(`stored(${password})`),
  hashInUse: async (password, shareId) => ok(`stored(${password}) for ${shareId}`),
  isHashed: (value) => value.startsWith('stored('),
  matches: async (stored, typed) => ok(stored === typed || stored === `stored(${typed})`),
};

const createHandler = (params: {
  tableResult: Result<Table, DomainError>;
  plugins?: IViewOperationPlugin[];
}) => {
  const repository = {
    findOne: vi.fn(async () => params.tableResult),
  } as unknown as ITableRepository;
  const flow = new FakeTableUpdateFlow();
  const handler = new ApplyViewSnapshotHandler(
    repository,
    flow as unknown as TableUpdateFlow,
    new ViewOperationPluginRunner(params.plugins),
    createFieldOperationPluginRunner(),
    new ViewSharePasswordService(hasher)
  );
  return { handler, repository, flow };
};

const commandFor = (table: Table, snapshot: ViewSnapshotValue): ApplyViewSnapshotCommand =>
  ApplyViewSnapshotCommand.create({
    tableId: table.id().toString(),
    snapshot,
  })._unsafeUnwrap();

describe('ApplyViewSnapshotCommand', () => {
  it('validates the Table identifier and complete snapshot shape', () => {
    const table = buildTable();
    const snapshot = captureViewSnapshot(table.views()[0]!)._unsafeUnwrap();

    expect(
      ApplyViewSnapshotCommand.create({ tableId: table.id().toString(), snapshot }).isOk()
    ).toBe(true);
    expect(ApplyViewSnapshotCommand.create({ tableId: 'bad', snapshot }).isErr()).toBe(true);
    expect(
      ApplyViewSnapshotCommand.create({
        tableId: table.id().toString(),
        snapshot: { ...snapshot, properties: { unexpected: true } },
      }).isErr()
    ).toBe(true);
  });
});

describe('ApplyViewSnapshotHandler', () => {
  it('updates an existing View through aggregate behavior and the update plugin boundary', async () => {
    const table = buildTable();
    const current = table.views()[0]!;
    const snapshot: ViewSnapshotValue = {
      ...captureViewSnapshot(current)._unsafeUnwrap(),
      name: 'Restored name',
      properties: {
        description: 'Restored description',
        isLocked: true,
        shareMeta: { allowCopy: false },
      },
    };
    const prepare = vi.fn(() => ok(undefined));
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'capture',
          supports: (kind) => kind === ViewOperationKind.update,
          prepare,
          guard: () => ok(undefined),
        },
      ],
    });

    const result = (
      await setup.handler.handle(context, commandFor(table, snapshot))
    )._unsafeUnwrap();
    const restored = result.table.getView(current.id())._unsafeUnwrap();

    expect(setup.repository.findOne).toHaveBeenCalledOnce();
    expect(setup.flow.calls).toBe(1);
    expect(restored.name().toString()).toBe('Restored name');
    expect(restored.description()).toBe('Restored description');
    expect(restored.isLocked()).toBe(true);
    expect(restored.shareMeta()).toEqual({ allowCopy: false });
    expect(result.table.pullDomainEvents()).toHaveLength(0);
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: ViewOperationKind.update,
        payload: expect.objectContaining({
          tableId: table.id().toString(),
          viewId: current.id().toString(),
          patch: expect.objectContaining({
            name: 'Restored name',
            description: 'Restored description',
            isLocked: true,
            shareMeta: { allowCopy: false },
          }),
        }),
      })
    );
  });

  it('replays sharing-only changes without requiring column update permission', async () => {
    const table = buildTable();
    const current = table.views()[0]!;
    const captured = captureViewSnapshot(current)._unsafeUnwrap();
    const snapshot: ViewSnapshotValue = {
      ...captured,
      properties: { ...captured.properties, shareMeta: { allowCopy: false } },
    };
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'sharing-only',
          supports: (kind) => kind === ViewOperationKind.update,
          guard: (operation) =>
            operation.kind === ViewOperationKind.update &&
            Object.keys(operation.payload.patch).every((key) =>
              ['enableShare', 'shareId', 'shareMeta'].includes(key)
            )
              ? ok(undefined)
              : err(domainError.forbidden({ message: 'Only sharing changes are allowed' })),
        },
      ],
    });

    const result = (
      await setup.handler.handle(context, commandFor(table, snapshot))
    )._unsafeUnwrap();

    expect(result.table.getView(current.id())._unsafeUnwrap().shareMeta()).toEqual({
      allowCopy: false,
    });
    expect(setup.flow.calls).toBe(1);
  });

  it('sends the repaired gallery column meta to the update plugin', async () => {
    const builder = Table.builder()
      .withBaseId(BaseId.create(`bse${'g'.repeat(16)}`)._unsafeUnwrap())
      .withName(TableName.create('Gallery snapshot')._unsafeUnwrap());
    builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
    builder.view().gallery().defaultName().done();
    const table = builder.build()._unsafeUnwrap();
    table.pullDomainEvents();

    const gallery = table.views()[0]!;
    const primaryKey = table.primaryFieldId().toString();
    const captured = captureViewSnapshot(gallery)._unsafeUnwrap();
    const historicalSnapshot: ViewSnapshotValue = {
      ...captured,
      name: 'Restored gallery',
      columnMeta: {
        ...captured.columnMeta,
        [primaryKey]: { ...captured.columnMeta[primaryKey], visible: false },
      },
    };
    const prepare = vi.fn(() => ok(undefined));
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'capture',
          supports: (kind) => kind === ViewOperationKind.update,
          prepare,
          guard: () => ok(undefined),
        },
      ],
    });

    (await setup.handler.handle(context, commandFor(table, historicalSnapshot)))._unsafeUnwrap();

    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          patch: expect.objectContaining({
            columnMeta: expect.objectContaining({
              [primaryKey]: expect.objectContaining({ visible: true }),
            }),
          }),
        }),
      })
    );
  });

  it('sends repaired column meta when reviving a missing gallery view', async () => {
    const table = buildTable();
    const created = table.createView({ type: 'gallery', name: 'Deleted gallery' })._unsafeUnwrap();
    const primaryKey = table.primaryFieldId().toString();
    const captured = captureViewSnapshot(created.view)._unsafeUnwrap();
    const legacySnapshot: ViewSnapshotValue = {
      ...captured,
      name: 'Revived gallery',
      columnMeta: {
        ...captured.columnMeta,
        [primaryKey]: { ...captured.columnMeta[primaryKey], visible: false },
      },
    };
    const prepare = vi.fn(() => ok(undefined));
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'capture',
          supports: (kind) => kind === ViewOperationKind.create,
          prepare,
          guard: () => ok(undefined),
        },
      ],
    });

    (await setup.handler.handle(context, commandFor(table, legacySnapshot)))._unsafeUnwrap();

    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          view: expect.objectContaining({
            columnMeta: expect.objectContaining({
              [primaryKey]: expect.objectContaining({ visible: true }),
            }),
          }),
        }),
      })
    );
  });

  it('restores a missing child as an unshared View through the Table create boundary', async () => {
    const table = buildTable();
    const created = table
      .createView({
        type: 'grid',
        name: 'Deleted shared View',
        description: 'Restore me',
        enableShare: true,
        shareId: `shr${'r'.repeat(16)}`,
      })
      ._unsafeUnwrap();
    const captured = captureViewSnapshot(created.view)._unsafeUnwrap();
    const legacySnapshot: ViewSnapshotValue = {
      ...captured,
      properties: {
        ...captured.properties,
        enableShare: true,
        shareMeta: { allowCopy: true },
        shareId: `shr${'x'.repeat(16)}`,
      },
    };
    const prepare = vi.fn(() => ok(undefined));
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'capture',
          supports: (kind) => kind === ViewOperationKind.create,
          prepare,
          guard: () => ok(undefined),
        },
      ],
    });

    const result = (
      await setup.handler.handle(context, commandFor(table, legacySnapshot))
    )._unsafeUnwrap();
    const restored = result.table.getView(created.view.id())._unsafeUnwrap();

    expect(setup.flow.mutateSpec).toBeInstanceOf(TableAddViewSpec);
    expect(restored.enableShare()).toBeUndefined();
    expect(restored.shareId()).toBeUndefined();
    expect(restored.shareMeta()).toEqual({ allowCopy: true });
    expect(restored.description()).toBe('Restore me');
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: ViewOperationKind.create,
        payload: expect.objectContaining({
          tableId: table.id().toString(),
          currentViewCount: 1,
          addedViewCount: 1,
          source: 'snapshotRestore',
          view: expect.objectContaining({
            name: 'Deleted shared View',
            description: 'Restore me',
            shareMeta: { allowCopy: true },
            enableShare: undefined,
            shareId: undefined,
          }),
        }),
      })
    );
  });

  describe('with a share password', () => {
    const undo: IExecutionContext = { ...context, undoRedo: { mode: 'undo' } };
    const sharedTable = (password: string) => {
      const source = buildTable();
      const viewId = source.views()[0]!.id();
      const shared = source.enableViewShare(viewId)._unsafeUnwrap().updateResult.table;
      const table = shared.updateViewShareMeta(viewId, { password })._unsafeUnwrap()
        .updateResult!.table;
      const view = table.getView(viewId)._unsafeUnwrap();
      const snapshot = captureViewSnapshot(view)._unsafeUnwrap();
      const shareId = view.shareId();
      expect(shareId).toBeTruthy();
      return { table, viewId, snapshot, shareId };
    };
    const sharing = (snapshot: ViewSnapshotValue, password: string, extra = {}) => ({
      ...snapshot,
      properties: { ...snapshot.properties, ...extra, shareMeta: { password, allowCopy: true } },
    });

    it('undoes to the one that was stored, and hashes one the snapshot has as typed', async () => {
      const { table, viewId, snapshot, shareId } = sharedTable('stored(current)');
      const replay = async (password: string) => {
        const setup = createHandler({ tableResult: ok(table) });
        const command = commandFor(table, sharing(snapshot, password));
        const result = (await setup.handler.handle(undo, command))._unsafeUnwrap();
        return result.table.getView(viewId)._unsafeUnwrap().shareMeta()?.password;
      };

      expect(await replay('stored(earlier)')).toBe('stored(earlier)');
      expect(await replay('abc')).toBe(`stored(abc) for ${shareId}`);
      // Taken before the current one was hashed.
      expect(await replay('current')).toBe('stored(current)');
    });

    it.each([
      ['was hashed since', 'stored(current)'],
      ['is still stored as typed', 'current'],
    ])('undoes another setting without asking to share: the password %s', async (_, password) => {
      const { table, snapshot } = sharedTable(password);
      const prepare = vi.fn(() => ok(undefined));
      const plugin: IViewOperationPlugin = { name: 'capture', supports: () => true, prepare };
      const setup = createHandler({ tableResult: ok(table), plugins: [plugin] });
      const earlier = {
        ...snapshot,
        name: 'Earlier',
        properties: { ...snapshot.properties, shareMeta: { password: 'current' } },
      };

      expect((await setup.handler.handle(undo, commandFor(table, earlier))).isOk()).toBe(true);
      expect(prepare.mock.calls).toMatchObject([[{ payload: { patch: { name: 'Earlier' } } }]]);
      expect(JSON.stringify(prepare.mock.calls)).not.toContain('shareMeta');
    });

    it('holds a member who sends one to the rules, and never hashes it for a link they name', async () => {
      const { table, viewId, snapshot } = sharedTable('stored(current)');
      const send = async (password: string, extra = {}) => {
        const setup = createHandler({ tableResult: ok(table) });
        return setup.handler.handle(context, commandFor(table, sharing(snapshot, password, extra)));
      };

      for (const extra of [{}, { shareId: 'shrOfSomeoneElse' }]) {
        const result = (await send('abcdef', extra))._unsafeUnwrap();
        expect(result.table.getView(viewId)._unsafeUnwrap().shareMeta()?.password).toBe(
          'stored(abcdef)'
        );
      }
      expect((await send('abc'))._unsafeUnwrapErr().code).toBe('view.share_password_too_short');
      expect((await send('hashed-share-password:v1:made up'))._unsafeUnwrapErr().code).toBe(
        'view.share_password_reserved'
      );
    });

    it.each([context, undo])(
      'does not look at one for a View whose link is gone, which keeps its own',
      async (executionContext) => {
        const table = buildTable();
        const view = table.views()[0]!;
        const snapshot = captureViewSnapshot(view)._unsafeUnwrap();
        const calls = (['matches', 'hash', 'hashInUse'] as const).map((name) =>
          vi.spyOn(hasher, name)
        );

        for (const password of ['hashed-share-password:v1:earlier', 'abc']) {
          const setup = createHandler({ tableResult: ok(table) });
          const command = commandFor(table, sharing(snapshot, password));
          const result = (await setup.handler.handle(executionContext, command))._unsafeUnwrap();
          expect(result.table.getView(view.id())._unsafeUnwrap().shareMeta()).toEqual({
            allowCopy: true,
          });
        }
        for (const call of calls) {
          expect(call).not.toHaveBeenCalled();
          call.mockRestore();
        }
      }
    );

    it.each(['stored(current)', 'current'])(
      'answers a member who may not share the same for a right guess and a wrong one: %s',
      async (password) => {
        const { table, snapshot } = sharedTable(password);
        const refused = domainError.forbidden({ message: 'not allowed to share' });
        const matches = vi.spyOn(hasher, 'matches');
        const hash = vi.spyOn(hasher, 'hash');
        const asked: string[][] = [];
        const plugin: IViewOperationPlugin = {
          name: 'no sharing',
          supports: () => true,
          guard: ({ payload }) => {
            asked.push('patch' in payload ? Object.keys(payload.patch) : []);
            return err(refused);
          },
        };
        for (const guess of ['current', 'guess-2']) {
          const setup = createHandler({ tableResult: ok(table), plugins: [plugin] });
          const guessed = {
            ...snapshot,
            properties: { ...snapshot.properties, shareMeta: { password: guess } },
          };
          const result = await setup.handler.handle(context, commandFor(table, guessed));
          expect(result._unsafeUnwrapErr()).toBe(refused);
          expect(setup.flow.calls).toBe(0);
        }
        expect(asked).toEqual([['shareMeta'], ['shareMeta']]);
        expect(matches).not.toHaveBeenCalled();
        expect(hash).not.toHaveBeenCalled();
        matches.mockRestore();
        hash.mockRestore();
      }
    );
  });

  it('returns without plugins or persistence when the snapshot is identical', async () => {
    const table = buildTable();
    const snapshot = captureViewSnapshot(table.views()[0]!)._unsafeUnwrap();
    const prepare = vi.fn(() => ok(undefined));
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'capture',
          supports: () => true,
          prepare,
        },
      ],
    });

    const result = await setup.handler.handle(context, commandFor(table, snapshot));

    expect(result._unsafeUnwrap().table).toBe(table);
    expect(prepare).not.toHaveBeenCalled();
    expect(setup.flow.calls).toBe(0);
  });

  it('does not persist a changed snapshot when plugin policy rejects replay', async () => {
    const table = buildTable();
    const snapshot: ViewSnapshotValue = {
      ...captureViewSnapshot(table.views()[0]!)._unsafeUnwrap(),
      name: 'Rejected replay',
    };
    const setup = createHandler({
      tableResult: ok(table),
      plugins: [
        {
          name: 'reject',
          supports: () => true,
          guard: () => err(domainError.forbidden({ message: 'Replay rejected' })),
        },
      ],
    });

    const result = await setup.handler.handle(context, commandFor(table, snapshot));

    expect(result._unsafeUnwrapErr().code).toBe('forbidden');
    expect(setup.flow.calls).toBe(0);
  });

  it('propagates repository and snapshot rehydration failures before persistence', async () => {
    const table = buildTable();
    const snapshot = captureViewSnapshot(table.views()[0]!)._unsafeUnwrap();
    const missing = createHandler({
      tableResult: err(domainError.notFound({ message: 'Missing Table' })),
    });

    expect(
      (await missing.handler.handle(context, commandFor(table, snapshot)))._unsafeUnwrapErr().code
    ).toBe('not_found');
    expect(missing.flow.calls).toBe(0);

    const invalidSnapshot = { ...snapshot, id: 'invalid-view-id' };
    const invalid = createHandler({ tableResult: ok(table) });
    const result = await invalid.handler.handle(context, commandFor(table, invalidSnapshot));

    expect(result._unsafeUnwrapErr().code).toBe('validation.invalid');
    expect(invalid.flow.calls).toBe(0);
  });
});
