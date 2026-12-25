import { ImportAttachmentTargets } from './import-attachment-targets';

const setup = (stored: { tokens?: string[]; objects?: string[] } = {}) => {
  const tokens = new Set(stored.tokens);
  const objects = new Set(stored.objects);
  return new ImportAttachmentTargets({
    hasToken: async (token) => tokens.has(token),
    hasObject: async (path) => objects.has(path),
  });
};

describe('ImportAttachmentTargets', () => {
  it('stores a new file and its thumbnails', async () => {
    const targets = setup();
    expect(await targets.resolve('new1.png')).toEqual({ path: 'table/new1', extension: 'png' });
    expect(await targets.resolve('thumbnail__new1_sm.webp.png')).toEqual({
      path: 'table/new1_sm.webp',
      extension: 'webp',
    });
    expect(await targets.resolve('thumbnail__new1_lg.png')).toEqual({
      path: 'table/new1_lg',
      extension: 'png',
    });
  });

  it('stores the thumbnails of an old file, which are named by its hash', async () => {
    const targets = setup();
    await targets.resolve('new1.png');
    expect(await targets.resolve('thumbnail__0a1b2c_sm.webp.png')).toEqual({
      path: 'table/0a1b2c_sm.webp',
      extension: 'webp',
    });
  });

  it.each([
    ['a file known by its token', { tokens: ['old1'] }],
    ['a file stored under its hash', { objects: ['table/old1'] }],
  ])('leaves %s and its thumbnails alone', async (_name, stored) => {
    const targets = setup(stored);
    for (const name of [
      'old1.png',
      'thumbnail__old1_sm.webp.png',
      'thumbnail__old1_lg.webp.html',
      'thumbnail__old1_md.png',
    ]) {
      expect(await targets.resolve(name)).toEqual({ skipped: 'already exists' });
    }
  });

  it.each([
    ['alone', []],
    ['after a new file with its key', ['old1.png']],
  ])('does not replace a stored thumbnail without a file, sent %s', async (_name, before) => {
    const targets = setup({ objects: ['table/old1_sm.webp'] });
    for (const name of before) {
      expect(await targets.resolve(name)).toEqual({ path: 'table/old1', extension: 'png' });
    }
    expect(await targets.resolve('thumbnail__old1_sm.webp.png')).toEqual({
      skipped: 'already exists',
    });
  });

  it('gives a path to one entry of an archive only', async () => {
    const targets = setup();
    for (const [name, sameName] of [
      ['new1.png', 'new1.html'],
      ['thumbnail__new1_sm.png', 'thumbnail__new1_sm.html'],
    ]) {
      expect(await targets.resolve(name)).toMatchObject({ extension: 'png' });
      expect(await targets.resolve(sameName)).toEqual({ skipped: 'already exists' });
    }
  });

  it('refuses names that are not a single file', async () => {
    const targets = setup({ objects: ['table/old1'] });
    for (const name of ['/old1.png', './old1.png', 'x/../old1.png', 'thumbnail__old1.png']) {
      expect(await targets.resolve(name)).toEqual({ skipped: 'invalid name' });
    }
  });
});
