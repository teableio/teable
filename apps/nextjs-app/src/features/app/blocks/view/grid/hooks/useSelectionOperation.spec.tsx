import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { axios } from '@teable/openapi';
import type * as Sdk from '@teable/sdk';
import {
  CombinedSelection,
  SelectionRegionType,
  useRowCount,
  useTableListener,
  useView,
} from '@teable/sdk';
import { AppContext, ShareViewContext } from '@teable/sdk/context';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import { act, renderHook } from '@testing-library/react';
import type { ClipboardEvent, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShareContext } from '@/features/app/context/ShareContext';
import { initAxios } from '@/features/app/utils/init-axios';
import { useSelectionOperation } from './useSelectionOperation';

vi.mock('@teable/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof Sdk>()),
  useBaseId: () => undefined,
  useTableId: () => 'tblTest',
  useViewId: () => 'viwTest',
  useView: vi.fn(),
  useFields: () => [{ id: 'fldText' }, { id: 'fldName' }],
  useTableListener: vi.fn(),
  useSearch: () => ({}),
  usePersonalView: () => ({}),
  useRowCount: vi.fn(() => 2),
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@teable/ui-lib/base', () => ({ useConfirm: () => ({ confirm: async () => true }) }));
vi.mock('@teable/ui-lib/shadcn/ui/sonner', () => ({
  toast: { loading: vi.fn(() => 'loading'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const records = { 0: { id: 'recA' }, 1: { id: 'recB' } } as unknown as Sdk.IRecordIndexMap;
const selection = new CombinedSelection(SelectionRegionType.Cells, [
  [0, 0],
  [0, 0],
]);
const clipboard = (rows: number) =>
  ({
    clipboardData: {
      types: ['text/plain'],
      files: [],
      getData: () => Array.from({ length: rows }, (_, i) => `row ${i}`).join('\n'),
    },
  }) as unknown as ClipboardEvent;

describe('[C8287] grid paste sharing scope', () => {
  const originalAdapter = axios.defaults.adapter;
  const originalHeaders = axios.defaults.headers.common;

  afterEach(() => {
    initAxios();
    axios.defaults.adapter = originalAdapter;
    axios.defaults.headers.common = originalHeaders;
    vi.unstubAllGlobals();
    vi.mocked(useRowCount).mockReset();
    vi.mocked(useView).mockReset();
    vi.mocked(useTableListener).mockReset();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.loading).mockClear();
    vi.mocked(toast.dismiss).mockClear();
  });

  const renderShare = (
    existing: number,
    cached = existing,
    onRead?: (skip: number, ids: string[]) => void | Promise<void>
  ) => {
    const client = new QueryClient();
    const shareId = 'shrView';
    const filter = {
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldText', operator: 'isNotEmpty' }],
    };
    const visitorOrder = [{ fieldId: 'fldText', order: 'desc' }];
    const savedSort = { manualSort: true, sortObjs: [{ fieldId: 'fldName', order: 'asc' }] };
    const view = { id: 'viwTest', sort: savedSort };
    const snapshot = { v: 1 };
    const orderBy = [...visitorOrder, ...savedSort.sortObjs];
    vi.mocked(useRowCount).mockReturnValue(cached);
    vi.mocked(useView).mockReturnValue({ filter, sort: { sortObjs: visitorOrder } } as never);
    const ids = Array.from({ length: existing }, (_, i) => `rec${existing - i}`);
    const writes: unknown[] = [];
    const reads: { url: string; method?: string; body: { skip: number; take: number } }[] = [];
    axios.defaults.adapter = async (config) => {
      if (config.url === '/share/shrView/socket/view/snapshot-bulk') {
        expect(config.params.ids).toEqual([view.id]);
        return { config, status: 200, statusText: 'OK', headers: {}, data: [{ ...snapshot }] };
      }
      const body = JSON.parse(config.data);
      if (config.method === 'patch') {
        writes.push(body);
        return { config, status: 200, statusText: 'OK', headers: {}, data: {} };
      }
      reads.push({ url: config.url!, method: config.method, body });
      await onRead?.(body.skip, ids);
      const data = { ids: ids.slice(body.skip, body.skip + body.take) };
      return { config, status: 200, statusText: 'OK', headers: {}, data };
    };
    const stream = vi.fn(async (_url: string, _init: RequestInit) => {
      return new Response('data: {"id":"done","data":{}}\n\n');
    });
    vi.stubGlobal('fetch', stream);
    initAxios({ shareViewId: shareId });
    const { result, unmount } = renderHook(() => useSelectionOperation(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <ShareContext.Provider value={{ shareId }}>
            <ShareViewContext.Provider value={{ shareId, tableId: 'tblTest', view } as never}>
              {children}
            </ShareViewContext.Provider>
          </ShareContext.Provider>
        </QueryClientProvider>
      ),
    });
    return { result, ids, reads, writes, stream, shareId, filter, orderBy, unmount, snapshot };
  };

  it('keeps progress and completion when a second paste races a 20,000-row lookup', async () => {
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const send = (event: object) =>
      writer.write(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    let lookups = 0;
    const { result, reads, stream } = renderShare(20000, 20000, (skip) => {
      if (skip) return;
      started.resolve();
      return ++lookups === 1 ? first.promise : second.promise;
    });
    stream.mockResolvedValueOnce(new Response(readable));
    const paste = () => result.current.paste(clipboard(20000), selection, {});
    let duplicate: Promise<void>;
    await act(async () => {
      const original = paste();
      await started.promise;
      expect(toast.loading).toHaveBeenCalledWith('table:table.actionTips.pasteStream.preparing');
      expect(toast.dismiss).not.toHaveBeenCalled();
      duplicate = paste();
      first.resolve();
      await original;
    });
    expect(toast.dismiss).toHaveBeenCalledWith('loading');
    expect(result.current.pasteConfirmRecordCount).toBe(20000);
    expect(stream).not.toHaveBeenCalled();

    let writing: Promise<void>;
    await act(async () => {
      writing = result.current.confirmPasteSelection();
      await send({
        id: 'progress',
        phase: 'pasting',
        batchIndex: 0,
        totalCount: 20000,
        processedCount: 1000,
        updatedCount: 1000,
        createdCount: 0,
        batchProcessedCount: 1000,
      });
    });
    expect(stream.mock.calls[0][1].method).toBe('PATCH');
    expect(result.current.pasteProgress?.processedCount).toBe(1000);
    await act(async () => {
      // Without the guard the second ID request returns after the PATCH starts.
      second.resolve();
      await duplicate;
    });
    expect(result.current.pasteDialogMode).toBe('progress');
    expect(result.current.pasteProgressStatus).toBe('running');
    expect(result.current.isPasteProgressOpen).toBe(true);
    expect(result.current.pasteProgress?.processedCount).toBe(1000);
    expect(result.current.pasteConfirmRecordCount).toBe(0);
    await act(async () => {
      await paste();
      await send({
        id: 'done',
        totalCount: 20000,
        processedCount: 20000,
        updatedCount: 20000,
        createdCount: 0,
        data: { updatedCount: 20000, createdCount: 0, createdRecordIds: [] },
      });
      await writer.close();
      await writing;
    });
    expect(reads).toHaveLength(21);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(result.current.pasteDialogMode).toBe('progress');
    expect(result.current.pasteProgressStatus).toBe('success');
    expect(result.current.pasteSummary?.processedCount).toBe(20000);
  });

  it('dismisses preparation and stops paging when the shared grid unmounts', async () => {
    const started = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const { result, reads, stream, unmount } = renderShare(1010, 1010, () => {
      started.resolve();
      return page.promise;
    });
    const pending = result.current.paste(clipboard(1010), selection, {});
    await started.promise;
    unmount();
    expect(toast.dismiss).toHaveBeenCalledWith('loading');
    page.resolve();
    await pending;
    expect(reads).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });
  it('finishes a non-streamed paste if the grid unmounts during the lookup', async () => {
    const started = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const { result, ids, writes, unmount } = renderShare(200, 200, () => {
      started.resolve();
      return page.promise;
    });
    const pending = result.current.paste(clipboard(200), selection, {});
    await started.promise;
    unmount();
    page.resolve();
    await pending;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ selection: { recordIds: ids } });
    expect(toast.error).not.toHaveBeenCalled();
  });
  it('allows a fresh paste after a failed lookup or a cancelled confirmation', async () => {
    const { result, stream } = renderShare(205);
    await act(() => result.current.paste(clipboard(205), selection, records));
    expect(toast.error).toHaveBeenCalledWith('table:table.actionTips.pasteFailed', {
      description: 'table:table.actionTips.sharedRowsChanged',
    });
    const retry = () => result.current.paste(clipboard(205), selection, {});
    await act(retry);
    expect(result.current.pasteConfirmRecordCount).toBe(205);
    const cancelled = result.current.confirmPasteSelection;
    act(() => result.current.closePasteProgressDialog());
    await act(retry);
    await act(cancelled);
    expect(stream).not.toHaveBeenCalled();
    expect(result.current.pasteDialogMode).toBe('confirm');
    await act(() => result.current.confirmPasteSelection());
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('stops before confirmation if the share returns fewer existing rows than requested', async () => {
    const { result, ids, reads, stream } = renderShare(205);
    ids.pop();
    const loaded = { 0: { id: ids[0] } } as unknown as Sdk.IRecordIndexMap;
    await act(() => result.current.paste(clipboard(205), selection, loaded));
    expect(reads).toHaveLength(1);
    expect(result.current.pasteConfirmRecordCount).toBe(0);
    expect(stream).not.toHaveBeenCalled();
  });

  it.each([1, 205])(
    'stops before overwriting rows beyond the observed count of %i',
    async (cached) => {
      const { result, reads, ids, stream } = renderShare(300, cached);
      const loaded = { 0: { id: ids[0] } } as unknown as Sdk.IRecordIndexMap;
      await act(() => result.current.paste(clipboard(300), selection, loaded));
      expect(reads[0].body.take).toBe(300);
      expect(result.current.pasteConfirmRecordCount).toBe(0);
      expect(stream).not.toHaveBeenCalled();
    }
  );

  it.each([
    { fieldIds: ['fldOther'], count: 205 },
    { fieldIds: ['fldName'], count: 0 },
    { fieldIds: ['fldText'], count: 0 },
    { fieldIds: [], count: 0 },
  ])(
    'checks whether changed fields affect selection order ($fieldIds)',
    async ({ fieldIds, count }) => {
      const { result, stream } = renderShare(205, 205, () => {
        vi.mocked(useTableListener).mock.calls.at(-1)![2]('setRecord', { fieldIds });
      });
      await act(() => result.current.paste(clipboard(205), selection, {}));
      expect(result.current.pasteConfirmRecordCount).toBe(count);
      expect(stream).not.toHaveBeenCalled();
    }
  );

  it('stops if the share no longer matches a loaded row', async () => {
    const { result, stream } = renderShare(205);
    await act(() => result.current.paste(clipboard(205), selection, records));
    expect(result.current.pasteConfirmRecordCount).toBe(0);
    expect(stream).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'table:table.actionTips.pasteFailed',
      expect.anything()
    );
  });

  it('reports an incomplete clear without writing', async () => {
    const { result, ids, reads, stream } = renderShare(500);
    ids.length = 200;
    const cells = new CombinedSelection(SelectionRegionType.Cells, [
      [0, 0],
      [0, 204],
    ]);
    await act(() => result.current.clear(cells, {}));
    expect(reads).toHaveLength(1);
    expect(toast.error).toHaveBeenCalledWith(
      'table:table.actionTips.clearFailed',
      expect.anything()
    );
    expect(result.current.isClearProgressOpen).toBe(false);
    expect(stream).not.toHaveBeenCalled();
  });

  it.each(['paste', 'clear'])(
    'rejects %s when a saved view changes beyond the overlap',
    async (operation) => {
      // Leave rows outside the selection so clear must resolve IDs instead of using allRecords.
      const { result, snapshot, reads, writes, stream } = renderShare(2700, 2700, (skip, ids) => {
        if (skip !== 999) return;
        snapshot.v++;
        ids.splice(2100, 300, ...Array.from({ length: 300 }, (_, i) => `recB${i}`));
      });
      if (operation === 'paste') {
        await act(() => result.current.paste(clipboard(2400), selection, {}));
      } else {
        const cells = new CombinedSelection(SelectionRegionType.Cells, [
          [0, 0],
          [0, 2399],
        ]);
        await act(() => result.current.clear(cells, {}));
      }
      expect(reads).toHaveLength(3);
      expect(toast.error).toHaveBeenCalledWith(`table:table.actionTips.${operation}Failed`, {
        description: 'table:table.actionTips.sharedRowsChanged',
      });
      expect(result.current.pasteConfirmRecordCount).toBe(0);
      expect(result.current.isClearProgressOpen).toBe(false);
      expect(writes).toHaveLength(0);
      expect(stream).not.toHaveBeenCalled();
    }
  );

  it.each(['insert', 'delete', 'reorder', 'notification'])(
    'stops when the shared rows change between pages (%s)',
    async (change) => {
      const { result, reads, stream } = renderShare(1200, 1200, (skip, ids) => {
        if (!skip) return;
        if (change === 'insert') ids.unshift('recNew');
        if (change === 'delete') ids.shift();
        if (change === 'reorder') ids[1000] = ids[1];
        if (change === 'notification')
          vi.mocked(useTableListener).mock.calls.at(-1)![2]('setRecord');
      });
      await act(() => result.current.paste(clipboard(1010), selection, {}));
      expect(reads).toHaveLength(2);
      expect(result.current.pasteConfirmRecordCount).toBe(0);
      expect(stream).not.toHaveBeenCalled();
    }
  );

  it.each([
    { existing: 205, cached: 205, start: 0, rows: 205, pages: [[0, 205]] },
    {
      existing: 1012,
      cached: 1012,
      start: 7,
      rows: 1010,
      pages: [
        [7, 1000],
        [1006, 11],
      ],
    },
  ])('resolves unloaded targets before confirming a $rows-row shared paste', async (scenario) => {
    const { existing, start, rows, pages } = scenario;
    const { result, ids, reads, stream, shareId, filter, orderBy } = renderShare(
      existing,
      scenario.cached
    );
    const target = new CombinedSelection(SelectionRegionType.Cells, [
      [0, start],
      [0, start],
    ]);
    const loaded = { [start]: { id: ids[start] } } as unknown as Sdk.IRecordIndexMap;
    const event = clipboard(rows);
    await act(() => result.current.paste(event, target, loaded));
    expect(result.current.pasteConfirmRecordCount).toBe(rows);
    expect(stream).not.toHaveBeenCalled();
    expect(reads.map(({ body }) => [body.skip, body.take])).toEqual(pages);
    for (const { url, method, body } of reads) {
      expect(method).toBe('post');
      expect(url).toBe('/share/shrView/socket/record/doc-ids');
      expect(body).toMatchObject({ filter, orderBy });
      expect(body).not.toHaveProperty('viewId');
      expect(body).not.toHaveProperty('ignoreViewQuery');
    }
    await act(() => result.current.confirmPasteSelection());
    expect(stream).toHaveBeenCalledTimes(1);
    const [url, init] = stream.mock.calls[0];
    expect(url).toMatch(/\/paste-by-id-stream$/);
    expect(new Headers(init.headers).get('X-Tea-Share-View')).toBe(shareId);
    expect(JSON.parse(String(init.body))).toMatchObject({
      selection: { recordIds: ids.slice(start) },
      content: event.clipboardData.getData('text/plain'),
    });
  });

  it('keeps the view share across the 200-row boundary and follows page changes', async () => {
    const client = new QueryClient();
    let shareViewId: string | undefined = 'shrView';
    let baseShareId: string | undefined;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ShareContext.Provider value={{ shareId: baseShareId ?? shareViewId }}>
          <AppContext.Provider value={{ baseShareId } as never}>
            <ShareViewContext.Provider
              value={{ shareId: shareViewId, tableId: 'tblTest' } as never}
            >
              {children}
            </ShareViewContext.Provider>
          </AppContext.Provider>
        </ShareContext.Provider>
      </QueryClientProvider>
    );
    const requests: { url: string; method?: string; headers: Headers; body: string }[] = [];
    axios.defaults.headers.common = { ...originalHeaders, 'X-Window-Id': 'winGrid' };
    const lookups: string[] = [];
    axios.defaults.adapter = async (config) => {
      if (config.method === 'post') {
        lookups.push(config.url!);
        return {
          config,
          status: 200,
          statusText: 'OK',
          headers: {},
          data: { ids: ['recA', 'recB'] },
        };
      }
      requests.push({
        url: config.url!,
        method: config.method?.toUpperCase(),
        body: config.data,
        headers: new Headers(config.headers.toJSON() as HeadersInit),
      });
      return { config, status: 200, statusText: 'OK', headers: {}, data: {} };
    };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({
        url,
        method: init.method,
        headers: new Headers(init.headers),
        body: String(init.body),
      });
      return new Response('data: {"id":"done","data":{}}\n\n');
    });

    initAxios({ shareViewId });
    const { result, rerender } = renderHook(() => useSelectionOperation(), { wrapper });
    const paste = async (rows: number) => {
      const event = clipboard(rows);
      await act(() => result.current.paste(event, selection, records));
      expect(lookups.splice(0)).toEqual(
        shareViewId ? ['/share/shrView/socket/record/doc-ids'] : []
      );
      if (rows > 200) {
        expect(result.current.pasteConfirmRecordCount).toBe(rows);
        expect(requests).toHaveLength(0);
        await act(() => result.current.confirmPasteSelection());
      }
      expect(requests).toHaveLength(1);
      const request = requests.shift()!;
      expect(request.method).toBe('PATCH');
      expect(JSON.parse(request.body)).toMatchObject({
        selection: { recordIds: ['recA', 'recB'] },
        content: event.clipboardData.getData('text/plain'),
      });
      expect(request.url).toMatch(rows > 200 ? /\/paste-by-id-stream$/ : /\/paste-by-id$/);
      expect(request.headers.get('X-Window-Id')).toBe('winGrid');
      return request.headers;
    };

    for (const rows of [3, 200, 201, 207]) {
      const headers = await paste(rows);
      expect(headers.get('X-Tea-Share-View')).toBe('shrView');
      expect(headers.has('X-Tea-Base-Share')).toBe(false);
    }

    shareViewId = undefined;
    baseShareId = 'shrBase';
    initAxios({ shareId: baseShareId });
    rerender();
    const baseHeaders = await paste(207);
    expect(baseHeaders.get('X-Tea-Base-Share')).toBe('shrBase');
    expect(baseHeaders.has('X-Tea-Share-View')).toBe(false);

    baseShareId = undefined;
    initAxios();
    rerender();
    const headers = await paste(207);
    expect(headers.has('X-Tea-Share-View')).toBe(false);
    expect(headers.has('X-Tea-Base-Share')).toBe(false);
  });
});
