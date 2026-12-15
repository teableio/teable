import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AirtableShareClient } from './airtable-share.client';

const SHARE_PAGE = [
  '<script>',
  'requestId: "req1",',
  `window.initData = ${JSON.stringify({
    sharedApplicationId: 'app1',
    accessPolicy: '{}',
    pageLoadId: 'page1',
    codeVersion: 'v1',
  })};`,
  '</script>',
].join('\n');

const VIEW = JSON.stringify({
  data: {
    rowOrder: [{ rowId: 'rec1' }],
    filters: null,
    lastSortsApplied: { sortSet: [{ columnId: 'fld1', ascending: true }] },
    columnOrder: [{ columnId: 'fld1' }],
  },
});

/** a body that delivers `text` and then ends, or fails when `error` is given */
const bodyOf = (text: string, error?: Error) => {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(text));
        return;
      }
      if (error) controller.error(error);
      else controller.close();
    },
  });
};

describe('AirtableShareClient view config', () => {
  const fetchMock = vi.fn<typeof fetch>();

  const clientReading = async (body: ReadableStream<Uint8Array>) => {
    fetchMock.mockResolvedValueOnce(new Response(SHARE_PAGE));
    fetchMock.mockResolvedValueOnce(new Response(body));
    const client = new AirtableShareClient();
    await client.resolveShare('https://airtable.com/app1/shr1');
    return client;
  };

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('reads the configuration and drops the row order', async () => {
    const client = await clientReading(bodyOf(VIEW));
    expect(await client.fetchViewConfig('viw1')).toEqual({
      filters: null,
      sorts: [{ columnId: 'fld1', ascending: true }],
      groupLevels: null,
      columnOrder: [{ columnId: 'fld1' }],
      metadata: undefined,
    });
  });

  it('fails when the connection drops halfway', async () => {
    const dropped = new Error('terminated');
    const client = await clientReading(bodyOf(VIEW.slice(0, VIEW.length / 2), dropped));
    await expect(client.fetchViewConfig('viw1')).rejects.toThrow('terminated');
  });

  it.each([
    ['is not JSON', '<html>blocked</html>'],
    ['ends early', VIEW.slice(0, 40)],
  ])('fails when the response %s', async (_, text) => {
    const client = await clientReading(bodyOf(text));
    await expect(client.fetchViewConfig('viw1')).rejects.toThrow();
  });
});
