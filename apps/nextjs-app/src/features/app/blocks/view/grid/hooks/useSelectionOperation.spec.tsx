import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { axios } from '@teable/openapi';
import type * as Sdk from '@teable/sdk';
import { CombinedSelection, SelectionRegionType } from '@teable/sdk';
import { AppContext, ShareViewContext } from '@teable/sdk/context';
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
  useView: () => undefined,
  useFields: () => [{ id: 'fldText' }],
  useSearch: () => ({}),
  usePersonalView: () => ({}),
  useRowCount: () => 2,
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@teable/ui-lib/base', () => ({ useConfirm: () => ({ confirm: async () => true }) }));
vi.mock('@teable/ui-lib/shadcn/ui/sonner', () => ({
  toast: { loading: vi.fn(), success: vi.fn(), error: vi.fn() },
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
  });

  it('keeps the view share across the 200-row boundary and follows page changes', async () => {
    const client = new QueryClient();
    let shareViewId: string | undefined = 'shrView';
    let baseShareId: string | undefined;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ShareContext.Provider value={{ shareId: baseShareId ?? shareViewId }}>
          <AppContext.Provider value={{ baseShareId } as never}>
            <ShareViewContext.Provider value={{ shareId: shareViewId } as never}>
              {children}
            </ShareViewContext.Provider>
          </AppContext.Provider>
        </ShareContext.Provider>
      </QueryClientProvider>
    );
    const requests: { url: string; method?: string; headers: Headers; body: string }[] = [];
    axios.defaults.headers.common = { ...originalHeaders, 'X-Window-Id': 'winGrid' };
    axios.defaults.adapter = async (config) => {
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
