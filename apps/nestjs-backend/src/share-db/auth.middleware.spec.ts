import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { ForbiddenException } from '@nestjs/common';
import {
  getActionTriggerChannel,
  getBaseNodeChannel,
  getBasePermissionUpdateChannel,
  getChatChannel,
  getCollaboratorsChannel,
  getTableButtonClickChannel,
  getTableImportChannel,
  getUserNotificationChannel,
  getWorkflowTestChannel,
  HttpErrorCode,
  sessionRevokedSignal,
} from '@teable/core';
import { ClsService } from 'nestjs-cls';
import ShareDBClass from 'sharedb';
import type { Connection } from 'sharedb/lib/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../types/cls';
import { authMiddleware, type IAuthMiddlewareDeps } from './auth.middleware';

// --- fake backend data -------------------------------------------------------
// table -> base
const tableBase: Record<string, string> = {
  tblMine: 'bseMine',
  tblOther: 'bseOther',
  tblShared: 'bseShared',
  tblUnshared: 'bseShared',
  tblTpl: 'bseTpl',
};
// viewId -> table (for action_trigger keyed by a view id)
const viewTable: Record<string, string> = { viwShared: 'tblShared' };
// a view share: shareId -> the shared table (enableShare = true)
const viewShareTable: Record<string, string> = { shrView: 'tblShared', shrViewLocked: 'tblShared' };
// a base share: shareId -> { baseId, enabled }; `tables` names what a share of one node covers
const baseShares: Record<string, { baseId: string; enabled: boolean; tables?: string[] }> = {
  shrBase: { baseId: 'bseShared', enabled: true },
  shrNode: { baseId: 'bseShared', enabled: true, tables: ['tblShared'] },
  shrLocked: { baseId: 'bseShared', enabled: true },
};
// shares with a password: shareId -> the token its password page sets as the cookie `shareId`
const shareTokens: Record<string, string> = { shrLocked: 'tokLocked', shrViewLocked: 'tokView' };
const passwordPresented = async (shareId: string, cookie = '') =>
  !shareTokens[shareId] || cookie.split('; ').includes(`${shareId}=${shareTokens[shareId]}`);
// which bases each signed-in user can read
const userBaseAccess: Record<string, Set<string>> = { usrMe: new Set(['bseMine']) };

const createDeps = (): IAuthMiddlewareDeps => {
  // The session cookie names the user directly here.
  const sessionHandleService = {
    getSessionIdFromRequest: async (req: { headers: { cookie?: string } }) =>
      req.headers.cookie?.replace('session=', ''),
    getUserId: async (sessionId: string) => sessionId,
  };
  let currentUserId: string | undefined;
  const clsService = {
    runWith: (store: { user?: { id?: string } }, fn: () => unknown) => {
      currentUserId = store?.user?.id;
      return fn();
    },
    get: () => undefined,
  };
  const permissionService = {
    getPermissionByBaseId: vi.fn(async (baseId: string) => {
      if (currentUserId && userBaseAccess[currentUserId]?.has(baseId)) return ['base|read'];
      throw new ForbiddenException('no permission');
    }),
    getBaseSharePermissions: vi.fn(async (shareId: string, tableId: string) => {
      const share = baseShares[shareId];
      const covered = share?.baseId === tableBase[tableId] && (share.tables ?? [tableId]);
      if (covered && covered.includes(tableId)) return ['table|read'];
      throw new ForbiddenException('not accessible via share');
    }),
    baseSharePasswordPresented: vi.fn(passwordPresented),
    shareViewPasswordPresented: vi.fn(passwordPresented),
  };
  const prismaService = {
    user: { findUnique: vi.fn(async () => ({ deactivatedTime: null })) },
    tableMeta: {
      findFirst: async ({ where: { id } }: { where: { id: string } }) =>
        tableBase[id] ? { baseId: tableBase[id] } : null,
    },
    view: {
      findFirst: async ({ where }: { where: { id?: string; shareId?: string } }) => {
        if (where.shareId) {
          const tableId = viewShareTable[where.shareId];
          return tableId ? { tableId } : null;
        }
        const tableId = where.id ? viewTable[where.id] : undefined;
        return tableId ? { tableId } : null;
      },
    },
    baseShare: {
      findUnique: async ({ where: { shareId } }: { where: { shareId: string } }) =>
        baseShares[shareId] ?? null,
    },
  };
  return {
    sessionHandleService: sessionHandleService as never,
    permissionService: permissionService as never,
    clsService: clsService as never,
    prismaService: prismaService as never,
  };
};

const createBackend = (deps: IAuthMiddlewareDeps = createDeps()) => {
  const backend = new ShareDBClass({
    presence: true,
    doNotForwardSendPresenceErrorsToClient: true,
  });
  authMiddleware(backend, deps);
  return backend;
};

/**
 * A browser connection, signed in as `userId` and/or carrying a share id or a template preview
 * header (or anonymous). `cookie` is what an anonymous visitor's browser holds besides.
 */
const connectBrowser = (
  backend: ShareDBClass,
  opts: {
    userId?: string;
    shareId?: string;
    baseShareId?: string;
    templateHeader?: string;
    cookie?: string;
  } = {}
): Connection => {
  const params = new URLSearchParams();
  if (opts.shareId) params.set('shareId', opts.shareId);
  if (opts.baseShareId) params.set('baseShareId', opts.baseShareId);
  if (opts.templateHeader) params.set('templateHeader', opts.templateHeader);
  const query = params.toString();
  const connection = backend.connect(undefined, {
    headers: { cookie: opts.userId ? `session=${opts.userId}` : opts.cookie },
    url: query ? `/socket?${query}` : '/socket',
  }) as Connection & { agent: { stream: { isServer: boolean } } };
  // backend.connect() is the in-process transport; mark it remote like a WebSocket client.
  connection.agent.stream.isServer = false;
  return connection;
};

const subscribe = (connection: Connection, channel: string) => {
  const presence = connection.getPresence(channel);
  return new Promise<typeof presence>((resolve, reject) =>
    presence.subscribe((error) => (error ? reject(error) : resolve(presence)))
  );
};

const submit = (connection: Connection, channel: string, id: string, value: unknown) =>
  new Promise<void>((resolve, reject) =>
    connection
      .getPresence(channel)
      .create(id)
      .submit(value, (error) => (error ? reject(error) : resolve()))
  );

describe('notification presence is private to its user', () => {
  it('lets a user subscribe to their own notifications', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { userId: 'usrMe' }), getUserNotificationChannel('usrMe'))
    ).resolves.toBeDefined();
  });

  it("refuses another user's notifications", async () => {
    const backend = createBackend();
    await expect(
      subscribe(
        connectBrowser(backend, { userId: 'usrMe' }),
        getUserNotificationChannel('usrOther')
      )
    ).rejects.toMatchObject({ message: expect.stringContaining('own user only') });
  });

  it('refuses anonymous connections', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend), getUserNotificationChannel('usrMe'))
    ).rejects.toBeDefined();
  });

  it('refuses a browser publishing onto a notification channel, even its own', async () => {
    const backend = createBackend();
    const channel = getUserNotificationChannel('usrMe');
    await expect(
      submit(connectBrowser(backend, { userId: 'usrMe' }), channel, 'notFake', { message: 'fake' })
    ).rejects.toMatchObject({ message: expect.stringContaining('server only') });
  });

  it('delivers what the server publishes to the owner', async () => {
    const backend = createBackend();
    const channel = getUserNotificationChannel('usrMe');
    const mine = await subscribe(connectBrowser(backend, { userId: 'usrMe' }), channel);
    const received = new Promise((resolve) => mine.on('receive', (_id, value) => resolve(value)));

    await submit(backend.connect(), channel, 'notReal', { message: 'hello' });
    await expect(received).resolves.toEqual({ message: 'hello' });
  });
});

describe('non-notification presence requires read access to the channel resource', () => {
  it('rejects an anonymous connection subscribing to a table presence channel', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend), getCollaboratorsChannel('tblMine'))
    ).rejects.toMatchObject({
      code: HttpErrorCode.RESTRICTED_RESOURCE,
      message: 'Presence channel access denied',
    });
  });

  it('rejects an anonymous connection publishing fake presence', async () => {
    const backend = createBackend();
    await expect(
      submit(connectBrowser(backend), getCollaboratorsChannel('tblMine'), 'me', { name: 'x' })
    ).rejects.toBeDefined();
  });

  it('lets a user with base access subscribe to that base’s table presence', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { userId: 'usrMe' }), getCollaboratorsChannel('tblMine'))
    ).resolves.toBeDefined();
  });

  it('rejects a signed-in user subscribing to another tenant’s table presence', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { userId: 'usrMe' }), getCollaboratorsChannel('tblOther'))
    ).rejects.toBeDefined();
  });

  it('rejects an unused channel even for a signed-in user', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { userId: 'usrMe' }), getChatChannel('chtX'))
    ).rejects.toBeDefined();
  });
});

describe('department-only collaborators receive realtime presence', () => {
  const createDepartmentBackend = () => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const departments = new Map([
      ['usrDepartment', ['depEditor']],
      ['usrUnrelated', ['depOther']],
    ]);
    const userOrganizationResolver = {
      getUserOrganization: async (userId: string) => {
        await setImmediate();
        return {
          id: 'orgFixture',
          name: 'Organization',
          isAdmin: false,
          departments: (departments.get(userId) ?? []).map((id) => ({ id, name: id })),
        };
      },
    };
    const deps = {
      ...createDeps(),
      clsService: cls,
      userOrganizationResolver,
      permissionService: {
        getPermissionByBaseId: async (baseId: string) => {
          await setImmediate();
          if (
            baseId !== 'bseMine' ||
            !cls.get('organization.departments')?.some(({ id }) => id === 'depEditor')
          ) {
            throw new ForbiddenException('no permission');
          }
          return ['base|read'];
        },
      } as never,
    };
    return { backend: createBackend(deps), departments };
  };

  it.each([
    getCollaboratorsChannel('tblMine'),
    getActionTriggerChannel('tblMine'),
    getBasePermissionUpdateChannel('bseMine'),
  ])('delivers %s to a member without a direct user grant', async (channel) => {
    const { backend } = createDepartmentBackend();
    const member = connectBrowser(backend, { userId: 'usrDepartment' });
    const publisher = connectBrowser(backend, { userId: 'usrDepartment' });
    try {
      const presence = await subscribe(member, channel);
      const received = Promise.withResolvers<unknown>();
      presence.once('receive', (_id: string, value: unknown) => received.resolve(value));
      await submit(publisher, channel, 'update', { version: 1 });
      expect(await received.promise).toEqual({ version: 1 });
    } finally {
      member.close();
      publisher.close();
    }
  });

  it('does not borrow departments across concurrent users or grant another base', async () => {
    const { backend } = createDepartmentBackend();
    const member = connectBrowser(backend, { userId: 'usrDepartment' });
    const outsider = connectBrowser(backend, { userId: 'usrUnrelated' });
    try {
      const [allowed, denied, otherBase] = await Promise.allSettled([
        subscribe(member, getCollaboratorsChannel('tblMine')),
        subscribe(outsider, getCollaboratorsChannel('tblMine')),
        subscribe(member, getCollaboratorsChannel('tblOther')),
      ]);
      expect(allowed.status).toBe('fulfilled');
      expect(denied).toMatchObject({
        status: 'rejected',
        reason: { message: 'Presence channel access denied' },
      });
      expect(otherBase).toMatchObject({
        status: 'rejected',
        reason: { message: 'Presence channel access denied' },
      });
    } finally {
      member.close();
      outsider.close();
    }
  });

  it('rejects a new connection after department membership is revoked', async () => {
    const { backend, departments } = createDepartmentBackend();
    departments.set('usrDepartment', []);
    const formerMember = connectBrowser(backend, { userId: 'usrDepartment' });
    try {
      await expect(
        subscribe(formerMember, getCollaboratorsChannel('tblMine'))
      ).rejects.toMatchObject({ message: 'Presence channel access denied' });
    } finally {
      formerMember.close();
    }
  });
});

describe('presence on a deleted or nonexistent resource is allowed (nothing to protect)', () => {
  // Regression guard: when a table a collaborator had open is deleted out from under them, the
  // client still tears down presence for the now-gone table. That channel no longer resolves to a
  // base (tblGone is absent from the fixture, like a row with deletedTime set), so there is no data
  // to protect and denying it only makes the collaborator's page throw "Presence channel access
  // denied". A channel that points at live data always resolves and stays gated by the tests above.
  it('lets a signed-in collaborator subscribe to a deleted table’s presence channel', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { userId: 'usrMe' }), getCollaboratorsChannel('tblGone'))
    ).resolves.toBeDefined();
  });

  it('lets a signed-in collaborator publish presence onto a deleted table’s channel', async () => {
    const backend = createBackend();
    await expect(
      submit(
        connectBrowser(backend, { userId: 'usrMe' }),
        getCollaboratorsChannel('tblGone'),
        'me',
        {
          name: 'x',
        }
      )
    ).resolves.toBeUndefined();
  });
});

describe('public-share presence is scoped to the share', () => {
  it('lets a base-share visitor use a base channel for the shared base', async () => {
    const backend = createBackend();
    await expect(
      subscribe(
        connectBrowser(backend, { baseShareId: 'shrBase' }),
        getBaseNodeChannel('bseShared')
      )
    ).resolves.toBeDefined();
  });

  // Every channel a base (or node) share page subscribes to; the table header's import spinner
  // included, since an allowEdit share lets a signed-in visitor import.
  it.each([
    getBasePermissionUpdateChannel('bseShared'),
    getBaseNodeChannel('bseShared'),
    getActionTriggerChannel('tblShared'),
    getActionTriggerChannel('viwShared'),
    getTableButtonClickChannel('tblShared'),
    getTableImportChannel('tblShared'),
  ])('lets a base-share visitor subscribe to %s', async (ch) => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { baseShareId: 'shrBase' }), ch)
    ).resolves.toBeDefined();
  });

  // Header avatars carry the name and email of every member viewing the table; share pages
  // never show them.
  it.each([{ baseShareId: 'shrBase' }, { shareId: 'shrView' }])(
    'refuses header-avatar presence to a share visitor (%o)',
    async (share) => {
      const backend = createBackend();
      await expect(
        subscribe(connectBrowser(backend, share), getCollaboratorsChannel('tblShared'))
      ).rejects.toBeDefined();
    }
  );

  it('keeps a share of one node to the tables it covers', async () => {
    const backend = createBackend();
    const visitor = () => connectBrowser(backend, { baseShareId: 'shrNode' });
    await expect(subscribe(visitor(), getActionTriggerChannel('tblShared'))).resolves.toBeDefined();
    await expect(subscribe(visitor(), getActionTriggerChannel('viwShared'))).resolves.toBeDefined();
    // the base's own channels serve every share of the base
    await expect(subscribe(visitor(), getBaseNodeChannel('bseShared'))).resolves.toBeDefined();
    // another table of the same base is none of the share's
    for (const channel of [
      getActionTriggerChannel('tblUnshared'),
      getTableButtonClickChannel('tblUnshared'),
      getTableImportChannel('tblUnshared'),
    ]) {
      await expect(subscribe(visitor(), channel)).rejects.toBeDefined();
    }
    // while a share of the whole base still reaches it
    await expect(
      subscribe(
        connectBrowser(backend, { baseShareId: 'shrBase' }),
        getActionTriggerChannel('tblUnshared')
      )
    ).resolves.toBeDefined();
  });

  it('gives a share with a password no presence until the connection presents it', async () => {
    const backend = createBackend();
    const tableChannel = getActionTriggerChannel('tblShared');
    const withoutToken = { baseShareId: 'shrLocked' };
    const withToken = { ...withoutToken, cookie: 'theme=dark; shrLocked=tokLocked' };

    await expect(
      subscribe(connectBrowser(backend, withoutToken), tableChannel)
    ).rejects.toBeDefined();
    await expect(
      subscribe(connectBrowser(backend, withoutToken), getBaseNodeChannel('bseShared'))
    ).rejects.toBeDefined();
    // the token of another share is not this one's
    await expect(
      subscribe(
        connectBrowser(backend, { ...withoutToken, cookie: 'shrViewLocked=tokView' }),
        tableChannel
      )
    ).rejects.toBeDefined();
    await expect(
      subscribe(connectBrowser(backend, withToken), tableChannel)
    ).resolves.toBeDefined();
    await expect(
      subscribe(connectBrowser(backend, withToken), getBaseNodeChannel('bseShared'))
    ).resolves.toBeDefined();

    // a shared view asks the same of its visitors
    await expect(
      subscribe(connectBrowser(backend, { shareId: 'shrViewLocked' }), tableChannel)
    ).rejects.toBeDefined();
    await expect(
      subscribe(
        connectBrowser(backend, { shareId: 'shrViewLocked', cookie: 'shrViewLocked=tokView' }),
        tableChannel
      )
    ).resolves.toBeDefined();
  });

  it('rejects a base-share visitor reaching a base outside the share', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { baseShareId: 'shrBase' }), getBaseNodeChannel('bseOther'))
    ).rejects.toBeDefined();
  });

  it('lets a view-share visitor use the shared table’s action-trigger channel', async () => {
    const backend = createBackend();
    await expect(
      subscribe(
        connectBrowser(backend, { shareId: 'shrView' }),
        getActionTriggerChannel('tblShared')
      )
    ).resolves.toBeDefined();
  });

  it('rejects a view-share visitor reaching a base-only channel', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { shareId: 'shrView' }), getBaseNodeChannel('bseShared'))
    ).rejects.toBeDefined();
  });
});

describe('template preview connections get no presence', () => {
  // A template preview shows a frozen snapshot, so its page opens no presence channel
  // (usePresenceConnection). The template header authorizes document reads only: it must never
  // become a way onto a base's live channels.
  it.each([getBaseNodeChannel('bseTpl'), getActionTriggerChannel('tblTpl')])(
    'refuses %s to an anonymous template preview',
    async (ch) => {
      const backend = createBackend();
      await expect(
        subscribe(connectBrowser(backend, { templateHeader: 'tplHeader' }), ch)
      ).rejects.toMatchObject({ message: 'Presence channel access denied' });
    }
  );
});

describe('share-granted presence is listen-only', () => {
  // Share pages never publish presence; a publish from one would reach the members who have the
  // same table open.
  it.each([
    getActionTriggerChannel('tblShared'),
    getTableButtonClickChannel('tblShared'),
    getTableImportChannel('tblShared'),
    getBaseNodeChannel('bseShared'),
    getBasePermissionUpdateChannel('bseShared'),
  ])('refuses a base-share visitor publishing onto %s', async (ch) => {
    const backend = createBackend();
    await expect(
      submit(connectBrowser(backend, { baseShareId: 'shrBase' }), ch, 'fake', { x: 1 })
    ).rejects.toMatchObject({
      code: HttpErrorCode.RESTRICTED_RESOURCE,
      message: expect.stringContaining('listen-only'),
    });
  });

  it('refuses a view-share visitor publishing onto the shared table', async () => {
    const backend = createBackend();
    await expect(
      submit(
        connectBrowser(backend, { shareId: 'shrView' }),
        getActionTriggerChannel('tblShared'),
        'fake',
        [{ actionKey: 'deleteRecord' }]
      )
    ).rejects.toMatchObject({ message: expect.stringContaining('listen-only') });
  });

  it('still delivers what members publish to a subscribed share visitor', async () => {
    const backend = createBackend();
    const channel = getActionTriggerChannel('tblShared');
    const visitor = await subscribe(connectBrowser(backend, { baseShareId: 'shrBase' }), channel);
    const received = new Promise((resolve) =>
      visitor.on('receive', (_id, value) => resolve(value))
    );

    await submit(backend.connect(), channel, 'srv', [{ actionKey: 'setRecord' }]);
    await expect(received).resolves.toEqual([{ actionKey: 'setRecord' }]);
  });

  it('lets a base member publish presence on their own table', async () => {
    const backend = createBackend();
    await expect(
      submit(
        connectBrowser(backend, { userId: 'usrMe' }),
        getCollaboratorsChannel('tblMine'),
        'me',
        { name: 'me' }
      )
    ).resolves.toBeUndefined();
  });
});

describe('access that ends while a connection is open', () => {
  const later = (ms: number) =>
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms }) && undefined;

  afterEach(() => {
    vi.useRealTimers();
    userBaseAccess.usrMe.add('bseMine');
    baseShares.shrBase.enabled = true;
  });

  /** What the channel delivers of `values`, published by the server one after another. */
  const deliver = async (
    backend: ShareDBClass,
    presence: Awaited<ReturnType<typeof subscribe>>,
    values: unknown[]
  ) => {
    const heard: unknown[] = [];
    presence.on('receive', (_id: string, value: unknown) => heard.push(value));
    for (const [index, value] of values.entries()) {
      await submit(backend.connect(), presence.channel, `srv${index}`, value);
    }
    for (let turn = 0; turn < 20; turn++) await setImmediate();
    return heard;
  };

  it('ends what a removed collaborator hears of a table within a minute', async () => {
    const backend = createBackend();
    const channel = getActionTriggerChannel('tblMine');
    const mine = await subscribe(connectBrowser(backend, { userId: 'usrMe' }), channel);
    expect(await deliver(backend, mine, ['before'])).toEqual(['before']);

    userBaseAccess.usrMe.delete('bseMine');
    later(61_000);
    expect(await deliver(backend, mine, ['after'])).toEqual([]);
  });

  it('ends what the visitor of a share that was turned off hears', async () => {
    const backend = createBackend();
    const channel = getActionTriggerChannel('tblShared');
    const visitor = await subscribe(connectBrowser(backend, { baseShareId: 'shrBase' }), channel);
    baseShares.shrBase.enabled = false;
    later(61_000);
    expect(await deliver(backend, visitor, ['after'])).toEqual([]);
  });

  it('ends the notifications of a session that is over, except for word that it is', async () => {
    const deps = createDeps();
    const backend = createBackend(deps);
    const channel = getUserNotificationChannel('usrMe');
    const mine = await subscribe(connectBrowser(backend, { userId: 'usrMe' }), channel);
    vi.spyOn(deps.sessionHandleService!, 'getUserId').mockResolvedValue(undefined);
    later(61_000);
    expect(await deliver(backend, mine, [{ message: 'new' }, sessionRevokedSignal()])).toEqual([
      sessionRevokedSignal(),
    ]);
  });

  it('still tells a removed collaborator that the permissions changed', async () => {
    const backend = createBackend();
    const channel = getBasePermissionUpdateChannel('bseMine');
    const mine = await subscribe(connectBrowser(backend, { userId: 'usrMe' }), channel);
    userBaseAccess.usrMe.delete('bseMine');
    later(61_000);
    expect(await deliver(backend, mine, ['usrOwner'])).toEqual(['usrOwner']);
  });

  it('asks once a minute, not for every message', async () => {
    const deps = createDeps();
    const backend = createBackend(deps);
    const channel = getActionTriggerChannel('tblMine');
    const mine = await subscribe(connectBrowser(backend, { userId: 'usrMe' }), channel);
    expect(await deliver(backend, mine, ['one', 'two', 'three'])).toHaveLength(3);
    expect(deps.permissionService!.getPermissionByBaseId).toHaveBeenCalledTimes(1);
  });
});

describe('how long an open connection goes by what it was told', () => {
  const start = Date.now();
  /** `seconds` after the connection was opened. */
  const at = (seconds: number) =>
    vi.useFakeTimers({ toFake: ['Date'], now: start + seconds * 1000 }) && undefined;
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await setImmediate();
  };

  afterEach(() => {
    vi.useRealTimers();
    viewShareTable.shrView = 'tblShared';
  });

  const listen = async (connection: Connection, channel: string) => {
    const heard: unknown[] = [];
    const presence = await subscribe(connection, channel);
    presence.on('receive', (_id: string, value: unknown) => heard.push(value));
    return heard;
  };

  it('is a minute from when a session was looked up, for a channel subscribed to later', async () => {
    const deps = createDeps();
    const backend = createBackend(deps);
    const channel = getActionTriggerChannel('tblMine');
    at(0);
    const connection = connectBrowser(backend, { userId: 'usrMe' });
    await settle();
    // Signed out right after, while the lookup is still kept
    vi.spyOn(deps.sessionHandleService!, 'getUserId').mockResolvedValue(undefined);
    at(59);
    const heard = await listen(connection, channel);
    await submit(backend.connect(), channel, 'one', 'kept');
    at(61);
    await submit(backend.connect(), channel, 'two', 'over');
    await settle();
    expect(heard).toEqual(['kept']);
  });

  it('is a minute from when a share was looked up, for each of its channels', async () => {
    const backend = createBackend();
    at(0);
    const visitor = connectBrowser(backend, { shareId: 'shrView' });
    await listen(visitor, getTableButtonClickChannel('tblShared'));
    delete viewShareTable.shrView;
    at(59);
    const channel = getActionTriggerChannel('tblShared');
    const heard = await listen(visitor, channel);
    at(61);
    await submit(backend.connect(), channel, 'one', 'over');
    await settle();
    expect(heard).toEqual([]);
  });

  it('is a few minutes when nobody can tell', async () => {
    const deps = createDeps();
    const backend = createBackend(deps);
    const channel = getActionTriggerChannel('tblMine');
    at(0);
    const heard = await listen(connectBrowser(backend, { userId: 'usrMe' }), channel);
    const lookup = vi.mocked(deps.permissionService!.getPermissionByBaseId);
    lookup.mockClear().mockRejectedValue(new Error('the database is busy'));

    for (const [seconds, value] of [
      [61, 'in doubt'],
      [62, 'still'],
      [299, 'until then'],
      [310, 'for too long'],
    ] as const) {
      at(seconds);
      await submit(backend.connect(), channel, `at${seconds}`, value);
      await settle();
    }
    expect(heard).toEqual(['in doubt', 'still', 'until then']);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('is no longer than the account is active, whatever its session says', async () => {
    const deps = createDeps();
    const backend = createBackend(deps);
    const channel = getUserNotificationChannel('usrMe');
    const account = vi.mocked(deps.prismaService!.user.findUnique);
    at(0);
    const heard = await listen(connectBrowser(backend, { userId: 'usrMe' }), channel);

    account.mockRejectedValueOnce(new Error('the database is busy'));
    at(61);
    await submit(backend.connect(), channel, 'one', 'goes by the session');
    await settle();
    account.mockResolvedValue({ deactivatedTime: new Date() } as never);
    at(122);
    await submit(backend.connect(), channel, 'two', 'deactivated');
    await settle();
    expect(heard).toEqual(['goes by the session']);
  });
});

describe('workflow-test presence requires a signed-in user', () => {
  it('rejects an anonymous connection', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend), getWorkflowTestChannel('wflX'))
    ).rejects.toBeDefined();
  });

  it('allows a signed-in user', async () => {
    const backend = createBackend();
    await expect(
      subscribe(connectBrowser(backend, { userId: 'usrMe' }), getWorkflowTestChannel('wflX'))
    ).resolves.toBeDefined();
  });
});

describe('ops submitted over the realtime connection', () => {
  const pollutedKey = 'authMiddlewareSpecPolluted';
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>)[pollutedKey];
  });

  // The in-memory database commits, unlike ours: without the refusal an op is applied and kept.
  const createDoc = async () => {
    const backend = createBackend();
    const server = backend.connect();
    const doc = server.get('docs', 'a');
    await new Promise<void>((resolve, reject) =>
      doc.create({ n: 1 }, (error) => (error ? reject(error) : resolve()))
    );
    return { backend, doc };
  };

  /** Sends the op as it goes over the wire: the client library would apply it locally first. */
  const sendOp = async (connection: Connection, message: Record<string, unknown>) => {
    await vi.waitFor(() => expect(connection.state).toBe('connected'));
    const reply = Promise.withResolvers<{ error?: { code?: unknown } }>();
    connection.on('receive', (request) => {
      if (request.data?.a !== 'op' || request.data.src !== message.src) return;
      reply.resolve(request.data);
      request.data = null;
    });
    connection.send({ a: 'op', c: 'docs', d: 'a', v: 1, seq: 1, ...message } as never);
    return reply.promise;
  };

  const snapshotOf = (backend: ShareDBClass) =>
    new Promise<{ v: number; data: unknown }>((resolve, reject) =>
      backend
        .connect()
        .fetchSnapshot('docs', 'a', null as never, (error, snapshot) =>
          error ? reject(error) : resolve(snapshot as never)
        )
    );

  it.each([
    ['an op', { src: 'browser', op: [{ p: ['n'], na: 1 }] }],
    [
      'an op whose path writes onto Object.prototype',
      { src: 'browser', op: [{ p: [['__proto__'], pollutedKey], oi: 'x' }] },
    ],
    [
      'an op that names the source of the server',
      {
        src: '@@v2-projection:x',
        x: { source: '@@v2-projection' },
        op: [{ p: [['__proto__'], pollutedKey], oi: 'x' }],
      },
    ],
  ])('refuses %s from a client before ShareDB applies it', async (_label, message) => {
    const { backend } = await createDoc();

    const reply = await sendOp(connectBrowser(backend, { userId: 'usrMe' }), message);

    expect(pollutedKey in {}).toBe(false);
    expect(await snapshotOf(backend)).toMatchObject({ v: 1, data: { n: 1 } });
    expect(reply.error?.code).toBe(HttpErrorCode.RESTRICTED_RESOURCE);
  });

  it("still takes the server's own ops", async () => {
    const { backend, doc } = await createDoc();

    await new Promise<void>((resolve, reject) =>
      doc.submitOp([{ p: ['n'], na: 1 }], {}, (error) => (error ? reject(error) : resolve()))
    );

    expect(await snapshotOf(backend)).toMatchObject({ v: 2, data: { n: 2 } });
  });
});

describe('who a query is asked for', () => {
  it('is the connection, whatever the client sends beside the query', async () => {
    const backend = createBackend();
    const asked = vi.fn();
    backend.use('query', (context, next) => {
      asked(context.options);
      next(new Error('far enough'));
    });
    const visitor = connectBrowser(backend, { shareId: 'shrView', cookie: 'own=1' });
    const stranger = connectBrowser(backend);
    const claims = { cookie: 'session=usrMe', shareId: 'shrView', baseShareId: 'shrBase' };
    for (const connection of [visitor, stranger]) {
      const { promise, resolve } = Promise.withResolvers<unknown>();
      connection.createFetchQuery(
        'rec_tblShared',
        {},
        { ...claims, agentCustom: claims } as never,
        resolve
      );
      await promise;
    }
    const [[ofVisitor], [ofStranger]] = asked.mock.calls;
    expect(ofVisitor).toMatchObject({ shareId: 'shrView', cookie: 'own=1', baseShareId: null });
    expect(ofVisitor.agentCustom).toBe(visitor.agent!.custom);
    expect(ofStranger).toMatchObject({ shareId: null, baseShareId: null });
    expect(ofStranger.cookie).toBeUndefined();
    expect(ofStranger.agentCustom).toBe(stranger.agent!.custom);
  });
});
