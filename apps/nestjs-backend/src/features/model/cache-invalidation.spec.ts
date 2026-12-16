import type { IModelWriteEvent, IModelWriteHook, PrismaService } from '@teable/db-main-prisma';
import { modelWriteOperations } from '@teable/db-main-prisma';
import type { ClsService } from 'nestjs-cls';
import type { PerformanceCacheService } from '../../performance-cache';
import type { IClsStore } from '../../types/cls';
import { CollaboratorModel } from './collaborator';
import { SettingModel } from './setting';
import { UserModel } from './user';

const setup = <T>(
  modelClass: new (
    prismaService: PrismaService,
    performanceCacheService: PerformanceCacheService,
    cls: ClsService<IClsStore>
  ) => T
) => {
  const hooks = new Map<string, IModelWriteHook>();
  const prismaService = {
    onModelWrite: (model: string, hook: IModelWriteHook) => hooks.set(model, hook),
  };
  const del = vi.fn().mockResolvedValue(undefined);
  const store: { clearCacheKeys?: string[] } = {};
  const cls = {
    isActive: () => true,
    get: (key: string) => store[key as keyof typeof store],
    set: (key: string, value: unknown) => {
      store[key as keyof typeof store] = value as string[];
    },
  };
  new modelClass(
    prismaService as unknown as PrismaService,
    { del } as unknown as PerformanceCacheService,
    cls as unknown as ClsService<IClsStore>
  );
  const run = async (
    model: IModelWriteEvent['model'],
    operation: IModelWriteEvent['operation'],
    args: unknown,
    inTransaction = false
  ) => {
    const afterWrite = hooks.get(model)!({ model, operation, args, inTransaction });
    await afterWrite?.();
  };
  return { hooks, del, store, run };
};

describe('model cache invalidation hooks', () => {
  it('UserModel clears the user key on update and delete by id', async () => {
    const { hooks, del, run } = setup(UserModel);
    expect([...hooks.keys()]).toEqual(['User']);

    await run('User', 'update', { where: { id: 'usr1' }, data: {} });
    await run('User', 'deleteMany', { where: { id: 'usr2' } });
    await run('User', 'create', { data: { id: 'usr4' } });
    await run('User', 'updateMany', { where: { email: 'a@b.c' }, data: {} });

    expect(del.mock.calls).toEqual([['user:usr1'], ['user:usr2']]);
  });

  it('UserModel clears the key of every user a bulk write names with id in', async () => {
    const { hooks, del, run } = setup(UserModel);

    // The shape of RoutineBotService.retireBots.
    await run('User', 'updateMany', {
      where: { id: { in: ['usr1', 'usr2'] }, isSystem: true, deactivatedTime: null },
      data: { deactivatedTime: new Date() },
    });
    expect(del.mock.calls.flat()).toEqual(['user:usr1', 'user:usr2']);

    expect(() =>
      hooks.get('User')!({
        model: 'User',
        operation: 'updateMany',
        args: { where: { id: { in: undefined } }, data: {} },
        inTransaction: false,
      })
    ).toThrow(TypeError);
  });

  it('SettingModel clears the instance setting key on every write', async () => {
    const { hooks, del, run } = setup(SettingModel);
    expect([...hooks.keys()]).toEqual(['Setting']);

    for (const operation of modelWriteOperations) {
      await run('Setting', operation, {});
    }

    expect(del).toHaveBeenCalledTimes(modelWriteOperations.length);
    expect(new Set(del.mock.calls.flat())).toEqual(new Set(['instance:setting:v3']));
  });

  it('CollaboratorModel clears the keys of every resource it can read from the args', async () => {
    const { hooks, del, run } = setup(CollaboratorModel);
    expect([...hooks.keys()]).toEqual(['Collaborator']);

    await run('Collaborator', 'updateMany', { where: { resourceId: 'spc1' }, data: {} });
    await run('Collaborator', 'deleteMany', { where: { resourceId: { in: ['spc2', 'bse3'] } } });
    await run('Collaborator', 'upsert', {
      where: {
        // eslint-disable-next-line @typescript-eslint/naming-convention
        resourceType_resourceId_principalId_principalType: { resourceId: 'spc4' },
      },
      create: {},
      update: {},
    });
    await run('Collaborator', 'create', { data: { resourceId: 'spc5' } });
    await run('Collaborator', 'createMany', {
      data: [{ resourceId: 'spc6' }, { resourceId: 'bse7' }],
    });

    expect(del.mock.calls.flat()).toEqual([
      'collaborator:spc1',
      'collaborator:spc2',
      'collaborator:bse3',
      'collaborator:spc4',
      'collaborator:spc5',
      'collaborator:spc6',
      'collaborator:bse7',
    ]);
  });

  it('fails before the write when the keys cannot be read from the args', async () => {
    const { hooks, del } = setup(CollaboratorModel);
    const hook = hooks.get('Collaborator')!;

    expect(() =>
      hook({
        model: 'Collaborator',
        operation: 'deleteMany',
        args: { where: { principalId: 'usr1', resourceId: { in: undefined } } },
        inTransaction: false,
      })
    ).toThrow(TypeError);
    expect(del).not.toHaveBeenCalled();
  });

  it('queues the keys for the after-commit flush when the write is in a $tx transaction', async () => {
    const { del, store, run } = setup(UserModel);

    await run('User', 'update', { where: { id: 'usr1' }, data: {} }, true);

    expect(del).not.toHaveBeenCalled();
    expect(store.clearCacheKeys).toEqual(['user:usr1']);
  });
});
