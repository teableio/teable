import type { IGetRecordsRo } from '@teable/openapi';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { useLayoutEffect } from 'react';
import { Connection } from 'sharedb/lib/client';
import { describe, expect, it, vi } from 'vitest';
import { SearchProvider } from '../../../context/query/SearchProvider';
import { useConnection } from '../../../hooks/use-connection';
import { useSearch } from '../../../hooks/use-search';
import { useGridViewCacheStore } from '../store/useGridViewCacheStore';
import { useGridAsyncRecords } from './use-grid-async-records';

const { fields, view } = vi.hoisted(() => ({
  fields: [],
  view: { id: 'viwScroll' },
}));

vi.mock('../../../hooks', () => ({
  useFields: () => fields,
  useView: () => view,
  useTableId: () => 'tblScroll',
  usePersonalView: () => ({ isPersonalView: false }),
  useSearch: () => useSearch(),
}));
vi.mock('../../../hooks/use-fields', () => ({ useFields: () => fields }));
vi.mock('../../../hooks/use-view', () => ({ useView: () => view }));
vi.mock('../../../hooks/use-view-id', () => ({ useViewId: () => view.id }));
vi.mock('../../../hooks/use-table-id', () => ({ useTableId: () => 'tblScroll' }));
vi.mock('../../../hooks/use-connection', () => ({ useConnection: vi.fn() }));
vi.mock('../../../hooks/use-table-listener', () => ({ useTableListener: vi.fn() }));

// Keep the real ShareDB client and both record hooks. Only server transport is
// controlled, so a new window can remain pending while the grid renders.
const createTransport = () => {
  const subscriptions: Array<{ a: string; id: number; q: IGetRecordsRo }> = [];
  const socket = {
    readyState: 1,
    send: (raw: string) => {
      const message = JSON.parse(raw);
      if (message.a === 'qs') subscriptions.push(message);
    },
    close: vi.fn(),
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
  };
  const connection = new Connection(
    socket as unknown as ConstructorParameters<typeof Connection>[0]
  );
  const receive = (data: unknown) => socket.onmessage?.({ data });
  receive({ a: 'hs', protocol: 1, type: 'json0', id: 'scroll-regression' });
  const reply = (subscription: (typeof subscriptions)[number], recordIds?: string[]) => {
    const { skip = 0, take = 64 } = subscription.q;
    receive({
      a: 'qs',
      id: subscription.id,
      data: (recordIds ?? Array.from({ length: take }, (_, index) => `recRow${skip + index}`)).map(
        (id) => ({ d: id, v: 1, type: 'json0', data: { id, fields: {} } })
      ),
      extra: { groupPoints: null },
    });
  };
  const reject = (subscription: (typeof subscriptions)[number], action: 'qs' | 'q') => {
    receive({
      a: action,
      id: subscription.id,
      error: { code: 'search_requires_acceleration', message: 'Search requires acceleration' },
    });
  };
  return { connection, subscriptions, reply, reject };
};

describe('grid scrolling with live record subscriptions', () => {
  it('never paints previous-window records at new row numbers while scrolling down and up', async () => {
    useGridViewCacheStore.setState({ cacheMap: {} });
    const transport = createTransport();
    vi.mocked(useConnection).mockReturnValue({
      connection: transport.connection,
      connected: true,
    });
    const mismatches: Array<{ row: number; recordId: string }> = [];
    const { result, unmount } = renderHook(() => {
      const grid = useGridAsyncRecords();
      useLayoutEffect(() => {
        for (const [row, record] of Object.entries(grid.recordMap)) {
          if (record.id !== `recRow${row}`) {
            mismatches.push({ row: Number(row), recordId: record.id });
          }
        }
      }, [grid.recordMap]);
      return grid;
    });

    try {
      await waitFor(() => expect(transport.subscriptions).toHaveLength(1));
      act(() => transport.reply(transport.subscriptions[0]));
      expect(result.current.recordMap[0]?.id).toBe('recRow0');

      for (const row of [250, 450, 250, 50]) {
        const previousCount = transport.subscriptions.length;
        act(() => {
          result.current.onVisibleRegionChanged({ x: 0, y: row, width: 5, height: 30 });
        });
        await waitFor(() => expect(transport.subscriptions).toHaveLength(previousCount + 1));
        // No reply yet: missing rows may load, but existing rows must not shift.
        expect(mismatches).toEqual([]);
        act(() => transport.reply(transport.subscriptions.at(-1)!));
        expect(result.current.recordMap[row]?.id).toBe(`recRow${row}`);
        expect(mismatches).toEqual([]);
      }
    } finally {
      unmount();
      transport.connection.close();
    }
  });

  it.each(['qs', 'q'] as const)(
    'isolates %s denial and retries the same search',
    async (action) => {
      useGridViewCacheStore.setState({ cacheMap: {} });
      const transport = createTransport();
      vi.mocked(useConnection).mockReturnValue({
        connection: transport.connection,
        connected: true,
      });
      const wrapper = ({ children }: PropsWithChildren) => (
        <SearchProvider>{children}</SearchProvider>
      );
      const { result, unmount } = renderHook(
        () => ({ grid: useGridAsyncRecords(), search: useSearch() }),
        { wrapper }
      );

      const startSearch = (value: string) =>
        act(() => {
          result.current.search.setFieldId('fldName');
          result.current.search.setHideNotMatchRow(true);
          result.current.search.setValue(value);
        });

      try {
        await waitFor(() => expect(transport.subscriptions).toHaveLength(1));
        startSearch('old');
        await waitFor(() => expect(transport.subscriptions).toHaveLength(2));
        const old = transport.subscriptions[1];
        if (action === 'q') act(() => transport.reply(old, ['recOld']));
        startSearch('needle');
        await waitFor(() => expect(transport.subscriptions).toHaveLength(3));
        const original = transport.subscriptions[2];
        expect(original.q.search).toEqual(['needle', 'fldName', true]);
        act(() => transport.reject(old, action));
        expect(result.current.search.admission?.required).toBe(false);

        if (action === 'q') {
          act(() => transport.reply(original, ['recBeforeDenial']));
          expect(result.current.grid.recordMap[0]?.id).toBe('recBeforeDenial');
        }
        act(() => transport.reject(original, action));
        await waitFor(() => expect(result.current.search.admission?.required).toBe(true));
        expect(result.current.grid.recordMap).toEqual({});
        await waitFor(() => expect(transport.subscriptions).toHaveLength(4));
        const restored = transport.subscriptions[3];
        expect(restored.q).toEqual(transport.subscriptions[0].q);
        act(() => transport.reply(restored, ['recBrowsable']));
        expect(result.current.grid.recordMap[0]?.id).toBe('recBrowsable');

        act(() => result.current.search.admission?.retry());
        await waitFor(() => expect(transport.subscriptions).toHaveLength(5));
        const retried = transport.subscriptions[4];
        expect(retried.q).toEqual(original.q);
        expect(result.current.search.admission?.required).toBe(false);
        expect(result.current.grid.recordMap).toEqual({});
        act(() => transport.reply(retried, ['recMatch']));
        expect(result.current.grid.recordMap[0]?.id).toBe('recMatch');
      } finally {
        unmount();
        transport.connection.close();
      }
    }
  );
});
