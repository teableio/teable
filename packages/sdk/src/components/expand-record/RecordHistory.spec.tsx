import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import zh from '@teable/common-i18n/src/locales/zh/sdk.json';
import type * as OpenApi from '@teable/openapi';
import {
  getFields,
  getRecordHistory,
  getRecordListHistory,
  getUserCollaborators,
} from '@teable/openapi';
import { act, render, renderHook, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AnchorContext, SessionContext } from '../../context';
import { createAppContext } from '../../context/__tests__/createAppContext';
import type * as I18n from '../../context/app/i18n';
import type * as Hooks from '../../hooks';
import { useCollaboratorFilterUsers } from '../../hooks/use-collaborator-filter-users';
import { RecordHistory } from './RecordHistory';

const {
  historyItem,
  legacyItem,
  unresolvedItem,
  resolvedAppItem,
  delegatedUserItem,
  automationItem,
  systemItem,
  blankNameAppItem,
} = vi.hoisted(() => {
  const formulaMeta = {
    name: 'Title formula',
    type: 'formula',
    cellValueType: 'string',
    options: null,
  };
  const base = {
    tableId: 'tblHistory',
    recordId: 'recHistory',
    fieldId: 'fldFormula',
    createdTime: '2026-09-16T00:00:00.000Z',
  };
  return {
    historyItem: {
      ...base,
      id: 'rhiFormula',
      createdBy: 'usrHistory',
      actorType: 'user',
      actorId: 'usrHistory',
      before: { meta: formulaMeta, data: 'before-formula' },
      after: { meta: formulaMeta, data: 'after-formula' },
    },
    // Pre-actor-storage row: the capability was off when it was written, so both actor fields are null.
    legacyItem: {
      ...base,
      id: 'rhiLegacy',
      createdBy: 'usrHistory',
      actorType: null,
      actorId: null,
      before: { meta: formulaMeta, data: 'before-legacy' },
      after: { meta: formulaMeta, data: 'after-legacy' },
    },
    // Actor recorded, but the host could not resolve a display name for it.
    unresolvedItem: {
      ...base,
      id: 'rhiUnresolved',
      createdBy: 'usrMissingExecutor',
      actorType: 'appUser',
      actorId: 'apu_fixture_unresolved',
      before: { meta: formulaMeta, data: 'before-unresolved' },
      after: { meta: formulaMeta, data: 'after-unresolved' },
    },
    resolvedAppItem: {
      ...base,
      id: 'rhiResolvedApp',
      createdBy: 'usrRobot',
      actorType: 'appUser',
      actorId: 'apu_fixture_member',
      before: { meta: formulaMeta, data: 'before-app' },
      after: { meta: formulaMeta, data: 'after-app' },
    },
    delegatedUserItem: {
      ...base,
      id: 'rhiDelegatedUser',
      createdBy: 'usrRobot',
      actorType: 'user',
      actorId: 'usrDelegator',
      before: { meta: formulaMeta, data: 'before-delegated' },
      after: { meta: formulaMeta, data: 'after-delegated' },
    },
    automationItem: {
      ...base,
      id: 'rhiAutomation',
      createdBy: 'usrRobot',
      actorType: 'automation',
      actorId: 'wfl_fixture_sync',
      before: { meta: formulaMeta, data: 'before-automation' },
      after: { meta: formulaMeta, data: 'after-automation' },
    },
    systemItem: {
      ...base,
      id: 'rhiSystem',
      createdBy: 'aiRobot',
      actorType: 'system',
      actorId: 'field-ai',
      before: { meta: formulaMeta, data: 'before-system' },
      after: { meta: formulaMeta, data: 'after-system' },
    },
    blankNameAppItem: {
      ...base,
      id: 'rhiBlankNameApp',
      createdBy: 'usrRobot',
      actorType: 'appUser',
      actorId: 'apu_fixture_blank',
      before: { meta: formulaMeta, data: 'before-blank-name' },
      after: { meta: formulaMeta, data: 'after-blank-name' },
    },
  };
});

vi.mock('@teable/openapi', async (importOriginal) => {
  const actual = await importOriginal<typeof OpenApi>();
  return {
    ...actual,
    getFields: vi.fn().mockResolvedValue({ data: [] }),
    getRecordHistory: vi.fn().mockResolvedValue({
      data: {
        historyList: [
          historyItem,
          legacyItem,
          unresolvedItem,
          resolvedAppItem,
          delegatedUserItem,
          automationItem,
          systemItem,
          blankNameAppItem,
        ],
        userMap: {
          usrHistory: {
            id: 'usrHistory',
            name: 'History User',
            email: 'history@example.com',
            avatar: null,
          },
          usrRobot: {
            id: 'usrRobot',
            name: 'App Robot',
            email: 'robot@example.test',
            avatar: null,
          },
          aiRobot: {
            id: 'aiRobot',
            name: 'AI Robot',
            email: 'ai@example.test',
            avatar: null,
          },
        },
        actorMap: {
          ['user:usrHistory']: {
            name: 'History User',
            avatar: null,
          },
          ['user:usrDelegator']: {
            name: 'Platform Delegator',
            avatar: null,
          },
          ['appUser:apu_fixture_unresolved']: null,
          ['appUser:apu_fixture_member']: { name: 'App Member', avatar: null },
          ['appUser:apu_fixture_blank']: { name: '   ', avatar: null },
          ['automation:wfl_fixture_sync']: null,
          ['system:field-ai']: null,
        },
        nextCursor: null,
      },
    }),
    getRecordListHistory: vi.fn(),
    getUserCollaborators: vi.fn().mockResolvedValue({
      data: {
        users: [{ id: 'usrCreator', name: 'Record Creator', email: 'creator@example.test' }],
        total: 1,
      },
    }),
  };
});

vi.mock('../../hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof Hooks>();
  return {
    ...actual,
    useIsHydrated: () => true,
    useFieldStaticGetter: () => () => ({
      title: 'Formula',
      description: '',
      defaultOptions: {},
      Icon: () => null,
    }),
  };
});

vi.mock('../../context/app/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string }) => {
        let value: unknown = zh;
        for (const segment of key.split('.')) {
          value =
            value && typeof value === 'object'
              ? (value as Record<string, unknown>)[segment]
              : undefined;
        }
        return typeof value === 'string' ? value : (options?.defaultValue ?? key);
      },
    }),
  };
});

vi.mock('../collaborator', () => ({
  CollaboratorWithHoverCard: ({ children }: { children?: unknown }) => children,
}));

const AppWrapper = createAppContext({ lang: 'en' });

const renderHistory = (props: ComponentProps<typeof RecordHistory> = {}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <AppWrapper>
      <QueryClientProvider client={client}>
        <AnchorContext.Provider value={{ baseId: 'bseHistory' }}>
          <SessionContext.Provider value={{ refresh: vi.fn(), refreshAvatar: vi.fn() }}>
            <RecordHistory tableId="tblHistory" recordId="recHistory" {...props} />
          </SessionContext.Provider>
        </AnchorContext.Provider>
      </QueryClientProvider>
    </AppWrapper>
  );
};

describe('RecordHistory creation attribution', () => {
  const record = {
    id: 'recHistory',
    createdBy: 'usrCreator',
    createdTime: '2026-09-15T12:34:00.000Z',
  };

  it('shows the creator and creation time below the filters without any history entries', async () => {
    vi.mocked(getRecordHistory).mockResolvedValueOnce({
      data: { historyList: [], userMap: {}, nextCursor: null },
    } as never);
    const view = renderHistory({ record });

    const creator = await view.findByText('Record Creator');
    const creation = within(creator.closest('dl')!);
    expect(creation.getByText('创建人')).toBeInTheDocument();
    expect(creation.getByText('创建时间').nextElementSibling?.firstElementChild).toHaveAttribute(
      'datetime',
      record.createdTime
    );
    expect(view.getByText('全部字段').compareDocumentPosition(creator)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(await view.findByRole('cell', { name: '空' })).toBeInTheDocument();
  });

  it('shows the stored initiator alongside the executor before the first edit', async () => {
    vi.mocked(getRecordHistory).mockResolvedValueOnce({
      data: { historyList: [], userMap: {}, nextCursor: null },
    } as never);
    const view = renderHistory({
      record: {
        ...record,
        createdBy: 'usrRobot',
        createdByActorType: 'appUser',
        createdByActorId: 'apu_creator',
      },
    });
    const summary = within(view.getByText('usrRobot').closest('dl')!);
    expect(summary.getByText('发起人: App 用户 · apu_creator')).toBeInTheDocument();
  });

  it.each([
    [true, 'apu_creator', 'App member'],
    [false, 'apu_creator', 'App 用户 · apu_creator'],
    [true, 'apu_other', 'App 用户 · apu_creator'],
  ] as const)(
    'uses only a readable matching creation profile (read=%s, cell=%s)',
    async (read, id, expected) => {
      vi.mocked(getRecordHistory).mockResolvedValueOnce({
        data: { historyList: [], userMap: {}, nextCursor: null },
      } as never);
      vi.mocked(getFields).mockResolvedValueOnce({
        data: [{ id: 'fldCreator', name: 'Creator', type: 'createdBy', options: {} }],
      } as never);
      const view = renderHistory({
        record: {
          ...record,
          createdByActorType: 'appUser',
          createdByActorId: 'apu_creator',
          fields: { fldCreator: { id, title: 'App member' } },
          permissions: { read: { fldCreator: read }, update: {} },
        },
      });
      await view.findByRole('cell', { name: '空' });
      expect(await view.findByText(`发起人: ${expected}`)).toBeInTheDocument();
    }
  );

  it('recovers the default collaborator list when clearing search after a failed first page', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(getUserCollaborators)
      .mockRejectedValueOnce(new Error('Page unavailable'))
      .mockResolvedValueOnce({
        data: { users: [{ id: 'usrOther', name: 'Other' }], total: 1 },
      } as never);
    const { result } = renderHook(
      () => useCollaboratorFilterUsers({ selectedIds: [], userMap: {} }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <AnchorContext.Provider value={{ baseId: 'bseHistory' }}>
              {children}
            </AnchorContext.Provider>
          </QueryClientProvider>
        ),
      }
    );
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .some((q) => q.state.status === 'error')
      ).toBe(true)
    );
    act(() => result.current.setUserSearch('Other'));
    await waitFor(() => expect(result.current.users[0]?.name).toBe('Other'));
    act(() => result.current.setUserSearch(''));
    await waitFor(() => expect(result.current.users[0]?.name).toBe('Record Creator'));
  });

  it('retains the creator while a modifier search is pending and after it fails', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(
      () =>
        useCollaboratorFilterUsers({
          selectedIds: [],
          userMap: {},
          lookupUserId: record.createdBy,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <AnchorContext.Provider value={{ baseId: 'bseHistory' }}>
              {children}
            </AnchorContext.Provider>
          </QueryClientProvider>
        ),
      }
    );
    await waitFor(() => expect(result.current.lookupUser?.name).toBe('Record Creator'));
    const search = Promise.withResolvers<never>();
    vi.mocked(getUserCollaborators).mockReturnValueOnce(search.promise);
    act(() => result.current.setUserSearch('another modifier'));
    expect(result.current.lookupUser?.name).toBe('Record Creator');
    search.reject(new Error('Search unavailable'));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(result.current.lookupUser?.name).toBe('Record Creator');
  });

  it('resolves a creator beyond the first page of collaborators', async () => {
    vi.mocked(getUserCollaborators).mockResolvedValueOnce({
      data: { users: [], total: 101 },
    } as never);
    const view = renderHistory({ record });
    expect(await view.findByText('Record Creator')).toBeInTheDocument();
    expect(getUserCollaborators).toHaveBeenCalledWith(
      'bseHistory',
      expect.objectContaining({ userIds: [record.createdBy], take: 1 })
    );
  });

  it('keeps creation attribution separate from subsequent modifiers and their edits', async () => {
    const view = renderHistory({ record: { ...record, createdBy: 'usrFormerCollaborator' } });

    expect(view.getByText('usrFormerCollaborator')).toBeInTheDocument();
    const modifiedRow = (await view.findByText('before-formula')).closest('tr')!;
    expect(within(modifiedRow).getByText('History User')).toBeInTheDocument();
    expect(within(modifiedRow).getByText('after-formula')).toBeInTheDocument();
    expect(view.getByText('创建时间').nextElementSibling?.firstElementChild).toHaveAttribute(
      'datetime',
      record.createdTime
    );
  });

  it('only shows edit history in the table-wide view', async () => {
    vi.mocked(getRecordListHistory).mockResolvedValueOnce({
      data: { historyList: [historyItem], userMap: {}, nextCursor: null },
    } as never);
    const view = renderHistory({ recordId: undefined });

    expect(await view.findByText('after-formula')).toBeInTheDocument();
    expect(view.queryByText('创建人')).not.toBeInTheDocument();
    expect(view.queryByText('创建时间')).not.toBeInTheDocument();
  });
});

describe('RecordHistory formula cells T7388', () => {
  it('renders string formula history values from plain field meta', async () => {
    const { container } = renderHistory();

    await waitFor(() => {
      expect(container.textContent).toContain('before-formula');
      expect(container.textContent).toContain('after-formula');
    });
  });
});

describe('RecordHistory actor evidence T8825 / Y7650', () => {
  it('merges initiator into the modifier column without a standalone initiator column', async () => {
    const view = renderHistory();
    await view.findByText('before-app');

    expect(view.getByRole('columnheader', { name: '修改人' })).toBeInTheDocument();
    expect(view.queryByRole('columnheader', { name: '发起人' })).not.toBeInTheDocument();
  });

  it('shows only the modifier when initiator is unknown (legacy row) or matches createdBy', async () => {
    const view = renderHistory();

    const sameUserBefore = await view.findByText('before-formula');
    const sameUserRow = sameUserBefore.closest('tr');
    expect(sameUserRow).not.toBeNull();
    expect(within(sameUserRow!).getAllByText('History User')).toHaveLength(1);
    expect(sameUserRow!.textContent).not.toContain('发起人');
    expect(sameUserRow!.textContent).not.toContain('平台用户');
    expect(sameUserRow!.textContent).not.toContain('usrHistory');

    const legacyBefore = await view.findByText('before-legacy');
    const legacyRow = legacyBefore.closest('tr');
    expect(legacyRow).not.toBeNull();
    expect(within(legacyRow!).getAllByText('History User')).toHaveLength(1);
    expect(legacyRow!.textContent).not.toContain('未知');
    expect(legacyRow!.textContent).not.toContain('发起人');
    expect(within(legacyRow!).getByText('after-legacy')).toBeInTheDocument();
  });

  it('supplements the modifier cell with the initiator when identities differ', async () => {
    const view = renderHistory();

    // Resolved App user acting through App Robot
    const appBefore = await view.findByText('before-app');
    const appRow = appBefore.closest('tr');
    expect(appRow).not.toBeNull();
    const appModifierCell = within(appRow!).getByText('App Robot').closest('td');
    expect(appModifierCell).not.toBeNull();
    const appInitiator = within(appModifierCell!).getByText('发起人: App Member');
    expect(appInitiator).toBeInTheDocument();
    expect(appInitiator).toHaveAttribute(
      'title',
      '发起人: App Member (App 用户 · apu_fixture_member)'
    );

    // Different platform user acting through App Robot
    const delegatedBefore = await view.findByText('before-delegated');
    const delegatedRow = delegatedBefore.closest('tr');
    expect(delegatedRow).not.toBeNull();
    const delegatedModifierCell = within(delegatedRow!).getByText('App Robot').closest('td');
    expect(delegatedModifierCell).not.toBeNull();
    const delegatedInitiator = within(delegatedModifierCell!).getByText(
      '发起人: Platform Delegator'
    );
    expect(delegatedInitiator).toBeInTheDocument();
    expect(delegatedInitiator).toHaveAttribute(
      'title',
      '发起人: Platform Delegator (平台用户 · usrDelegator)'
    );

    // Unresolved automation initiator
    const automationBefore = await view.findByText('before-automation');
    const automationRow = automationBefore.closest('tr');
    expect(automationRow).not.toBeNull();
    const automationModifierCell = within(automationRow!).getByText('App Robot').closest('td');
    expect(automationModifierCell).not.toBeNull();
    const automationInitiator = within(automationModifierCell!).getByText(
      '发起人: 自动化 · wfl_fixture_sync'
    );
    expect(automationInitiator).toBeInTheDocument();
    expect(automationInitiator).toHaveAttribute('title', '发起人: 自动化 · wfl_fixture_sync');

    // System initiator with aiRobot executor
    const systemBefore = await view.findByText('before-system');
    const systemRow = systemBefore.closest('tr');
    expect(systemRow).not.toBeNull();
    const systemModifierCell = within(systemRow!).getByText('AI Robot').closest('td');
    expect(systemModifierCell).not.toBeNull();
    const systemInitiator = within(systemModifierCell!).getByText('发起人: 系统 · field-ai');
    expect(systemInitiator).toBeInTheDocument();
    expect(systemInitiator).toHaveAttribute('title', '发起人: 系统 · field-ai');

    // Whitespace-only actor name falls back to localized type + stable id
    const blankNameBefore = await view.findByText('before-blank-name');
    const blankNameRow = blankNameBefore.closest('tr');
    expect(blankNameRow).not.toBeNull();
    const blankNameModifierCell = within(blankNameRow!).getByText('App Robot').closest('td');
    expect(blankNameModifierCell).not.toBeNull();
    const blankNameInitiator = within(blankNameModifierCell!).getByText(
      '发起人: App 用户 · apu_fixture_blank'
    );
    expect(blankNameInitiator).toBeInTheDocument();
    expect(blankNameInitiator).toHaveAttribute('title', '发起人: App 用户 · apu_fixture_blank');
  });

  it('keeps unresolved executor and initiator fallbacks without dropping row values', async () => {
    const view = renderHistory();
    const unresolvedBefore = await view.findByText('before-unresolved');
    const unresolvedRow = unresolvedBefore.closest('tr');
    expect(unresolvedRow).not.toBeNull();

    // The technical executor stays visible even when userMap has no entry for it.
    const modifierCell = within(unresolvedRow!).getByText('usrMissingExecutor').closest('td');
    expect(modifierCell).not.toBeNull();
    const fallbackInitiator = within(modifierCell!).getByText(
      '发起人: App 用户 · apu_fixture_unresolved'
    );
    expect(fallbackInitiator).toBeInTheDocument();
    expect(fallbackInitiator).toHaveAttribute('title', '发起人: App 用户 · apu_fixture_unresolved');
    expect(unresolvedRow!.textContent).not.toContain('未知');
    expect(unresolvedRow!.textContent).not.toContain('appUser · apu_fixture_unresolved');
    expect(within(unresolvedRow!).getByText('after-unresolved')).toBeInTheDocument();
  });
});
