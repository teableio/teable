import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSpaceUrl, otherSpaces, retryDirectory, siteOf, sites, spaceUrl } from './region';

const id = 'spc' + 'A'.repeat(16);
const from = 'spc' + 'b'.repeat(16);
const cn = { id, name: 'Operations', region: 'cn' } as const;

describe('Space region', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([401, 403, 502, 503, 504])('limits automatic retries for %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    const error = await otherSpaces('cn', new AbortController().signal).catch((e: unknown) => e);
    expect(retryDirectory(0, error)).toBe(status >= 500);
    expect(retryDirectory(1, error)).toBe(false);
  });
  it('opens a legacy space on its home site without widening login grants', () => {
    const old = 'spc0123456789';
    expect(spaceUrl({ ...cn, id: old, loginFrom: from })).toBe(
      sites.cn + '/space/' + old + '?view=projects'
    );
    expect(spaceUrl({ ...cn, id: old + 'x' })).toBeUndefined();
    expect(spaceUrl({ ...cn, id: old + '/' })).toBeUndefined();
  });
  it('opens the selected space and never initiates a project creation', () => {
    expect(spaceUrl(cn)).toBe(sites.cn + '/space/' + id + '?view=projects');
    expect(spaceUrl({ ...cn, region: 'global' })).toBe(
      sites.global + '/space/' + id + '?view=projects'
    );
    expect(spaceUrl({ ...cn, loginFrom: from })).toBe(
      sites.cn + '/api/teable-next/china/sso/start?from=' + from + '&to=' + id
    );
    expect(spaceUrl({ ...cn, id: '//example.org' })).toBeUndefined();
    expect(siteOf('https://app.teable.ai.example.org')).toBeUndefined();
    expect(siteOf('https://customer.example.org')).toBeUndefined();
  });
  it('opens space creation on the selected site', () => {
    expect(createSpaceUrl('global')).toBe(
      'https://app.teable.ai/space?view=projects&createSpace=1'
    );
    expect(createSpaceUrl('cn')).toBe('https://app.teable.cn/space?view=projects&createSpace=1');
  });
  it('keeps only valid remote spaces and handles HTTP failures separately', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([cn, { ...cn, id: 'bse99' }, { ...cn, region: 'global' }])
      )
      .mockResolvedValueOnce(new Response('', { status: 503 }));
    vi.stubGlobal('fetch', fetcher);
    const signal = new AbortController().signal;
    expect(await otherSpaces('global', signal)).toEqual([
      { ...cn, href: sites.cn + '/space/' + id + '?view=projects' },
    ]);
    expect(fetcher).toHaveBeenCalledWith('/api/teable-next/regions/spaces', {
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    await expect(otherSpaces('global', signal)).rejects.toThrow(/unavailable/);
  });
});
