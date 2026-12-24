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
    await client.resolveShare('https://airtable.com/app1/shr1', 'app1');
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

describe('AirtableShareClient share link', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => new Response(SHARE_PAGE));
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it.each([
    ['the link as given', 'https://airtable.com/app1/shr1/tbl1?blocks=hide', 'app1/shr1'],
    ['the imported base when the link names none', 'https://airtable.com/shr1', 'app1/shr1'],
    ['the imported base for a bare share id', 'shr1', 'app1/shr1'],
    ['the base the link names, to report a mismatch', 'airtable.com/app2/shr1', 'app2/shr1'],
    ['the share id, not "shr" in the base id', 'airtable.com/appAshrB/shr1', 'appAshrB/shr1'],
  ])('requests %s', async (_, link, path) => {
    await new AirtableShareClient().resolveShare(link, 'app1');
    expect(fetchMock.mock.calls[0][0]).toBe(`https://airtable.com/${path}`);
  });

  it('refuses a link without a share id before any request', async () => {
    await expect(
      new AirtableShareClient().resolveShare(
        'https://airtable.com/app1/tbl1/viw1?next=/shr1',
        'app1'
      )
    ).rejects.toMatchObject({ reason: 'not_a_base' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
