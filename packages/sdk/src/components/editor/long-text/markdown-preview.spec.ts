import { describe, expect, it } from 'vitest';
import {
  getMarkdownPreview,
  MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH,
  stripMarkdown,
} from './markdown-preview';

const url = 'http://example.com/base/table/view';

describe('stripMarkdown', () => {
  it('keeps autolink URLs visible when stripping markdown', () => {
    expect(stripMarkdown(`123<${url}>`)).toBe(`123${url}`);
  });

  it('keeps escaped autolink URLs visible when stripping markdown', () => {
    expect(stripMarkdown(`123\\<${url.replace(':', '\\:')}>`)).toBe(`123${url}`);
  });

  it('keeps angle-wrapped markdown link URLs visible when stripping markdown', () => {
    expect(stripMarkdown(`123<[${url}](${url})>`)).toBe(`123${url}`);
  });

  it('keeps escaped angle-wrapped markdown link URLs visible when stripping markdown', () => {
    expect(stripMarkdown(`123\\<[${url}](${url})>`)).toBe(`123${url}`);
  });

  // T2776: the grid cell wraps, so the markdown preview must keep the list's lines
  it('keeps one list item per line for the grid cell preview', () => {
    const value = [
      '1. new changelog preparation',
      '2. changelog UI update',
      '   <https://help.teable.ai/en/basic/ai/overview>',
      '3. Appsumo countdown time determined:',
      '',
      '* Thursday, April 9, at 7:00 AM PT',
      '',
      '- 北京时间 4 月 9 日 **10pm**',
    ].join('\n');
    expect(stripMarkdown(value, { keepLines: true })).toBe(
      [
        '1. new changelog preparation',
        '2. changelog UI update',
        'https://help.teable.ai/en/basic/ai/overview',
        '3. Appsumo countdown time determined:',
        '• Thursday, April 9, at 7:00 AM PT',
        '• 北京时间 4 月 9 日 10pm',
      ].join('\n')
    );
  });

  it('keeps plain numbered lines as separate lines', () => {
    const value = '1，更新公司余额\n2.新员工入职\n3.申报1季度公司增值税';
    expect(stripMarkdown(value, { keepLines: true })).toBe(value);
  });

  it('still flattens to one line without keepLines', () => {
    expect(stripMarkdown('1. a\n2. b')).toBe('a b');
  });

  it('strips only the start of a long value and marks the cut', () => {
    const value = 'a'.repeat(MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH + 10);
    const preview = `${'a'.repeat(MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH)}…`;
    expect(stripMarkdown(value)).toBe(preview);
    expect(stripMarkdown(value, { keepLines: true })).toBe(preview);
    // A value that just fits starts the same way but is not cut
    const fitting = value.slice(0, MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH);
    expect(stripMarkdown(fitting)).toBe(fitting);
  });

  it('does not cut an emoji in half', () => {
    const value = `${'a'.repeat(MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH - 1)}😀b`;
    expect(stripMarkdown(value)).toBe(`${'a'.repeat(MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH - 1)}…`);
  });

  // Each of these took seconds to tens of seconds before previews were capped
  it.each([
    ['blank lines', '\n'.repeat(40_000)],
    ['link openers', '<[]('.repeat(10_000)],
    ['autolink openers', '<http://'.repeat(5_000)],
    ['escaped autolink openers', '\\<http://'.repeat(5_000)],
  ])('previews crafted %s quickly', (_, value) => {
    const start = performance.now();
    stripMarkdown(value);
    stripMarkdown(value, { keepLines: true });
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('getMarkdownPreview', () => {
  const linkTexts = (value: string, options?: { keepLines?: boolean }) => {
    const { text, links } = getMarkdownPreview(value, options);
    return links.map(({ start, end, url }) => [text.slice(start, end), url]);
  };

  it('keeps the label of a labeled link and links it to its URL', () => {
    const value =
      '1 [官网](https://teable.ai/pricing) 2 [https://a.io](https://a.io) 3 https://b.io';
    expect(getMarkdownPreview(value, { keepLines: true }).text).toBe(
      '1 官网 2 https://a.io 3 https://b.io'
    );
    expect(linkTexts(value, { keepLines: true })).toEqual([
      ['官网', 'https://teable.ai/pricing'],
      ['https://a.io', 'https://a.io'],
      ['https://b.io', 'https://b.io'],
    ]);
  });

  it('links the label where it appears, not earlier text that reads the same', () => {
    const { links } = getMarkdownPreview('点这里看 [这里](https://a.io)');
    expect(links).toEqual([{ start: 5, end: 7, url: 'https://a.io' }]);
  });

  it('opens the link target when the label itself reads as a URL', () => {
    expect(linkTexts('[a.io](https://b.io) and c.io')).toEqual([
      ['a.io', 'https://b.io'],
      ['c.io', 'c.io'],
    ]);
  });

  it('links labels across lines, inside emphasis, lists, headings and tables', () => {
    const value = [
      '# [标题](https://a.io)',
      '- **[粗体](https://b.io)**',
      '> [引用](https://c.io)',
      '',
      '| 名称 | 链接 |',
      '| --- | --- |',
      '| d | [表格](https://d.io) |',
    ].join('\n');
    expect(getMarkdownPreview(value, { keepLines: true }).text).toBe(
      '标题\n• 粗体\n引用\n名称 | 链接\nd | 表格'
    );
    expect(linkTexts(value, { keepLines: true })).toEqual([
      ['标题', 'https://a.io'],
      ['粗体', 'https://b.io'],
      ['引用', 'https://c.io'],
      ['表格', 'https://d.io'],
    ]);
  });

  it('reads targets the way markdown does', () => {
    const value = [
      '[a](https://a.io/x "title")',
      '[b](<https://b.io/y>)',
      '[c](https://c.io/a\\_b)',
      '[d](https://en.wikipedia.org/wiki/Foo_(bar))',
      '[e][ref]',
      '<https://f.io>',
      '[](https://g.io)',
      '',
      '[ref]: https://e.io',
      '[ref]: https://later.io',
    ].join('\n');
    expect(linkTexts(value, { keepLines: true })).toEqual([
      ['a', 'https://a.io/x'],
      ['b', 'https://b.io/y'],
      ['c', 'https://c.io/a_b'],
      ['d', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
      ['e', 'https://e.io'],
      ['https://f.io', 'https://f.io'],
      ['https://g.io', 'https://g.io'],
    ]);
  });

  it('places labels next to markup that touches them', () => {
    expect(getMarkdownPreview('[a](https://a.io)_b_ [# c](https://c.io)')).toEqual({
      text: 'ab # c',
      links: [
        { start: 0, end: 1, url: 'https://a.io' },
        { start: 3, end: 6, url: 'https://c.io' },
      ],
    });
  });

  it.each([
    ['an image', '![图片](https://a.io/x.png)'],
    ['a mail link', '[邮件](mailto:a@b.co)'],
    ['a relative link', '[文档](/docs/a)'],
    ['an anchor', '[章节](#intro)'],
    ['a script', '[点我](javascript:alert)'],
    ['a domain label on a mail link', '[example.com](mailto:a@example.com)'],
  ])('does not link %s', (_, value) => {
    expect(getMarkdownPreview(value).links).toEqual([]);
  });

  it('reads escapes, entities and line breaks', () => {
    expect(stripMarkdown('a\\*b\\* AT&amp;T 第一行<br>第二行', { keepLines: true })).toBe(
      'a*b* AT&T 第一行\n第二行'
    );
  });

  it('collapses whitespace into one line without keepLines', () => {
    const value = '- [a](https://a.io)\n  - [b](https://b.io)  c\n\n| x | y |\n| - | - |';
    expect(getMarkdownPreview(value)).toEqual({
      text: 'a b c x | y',
      links: [
        { start: 0, end: 1, url: 'https://a.io' },
        { start: 2, end: 3, url: 'https://b.io' },
      ],
    });
  });

  it('does not link a label cut off by the preview length', () => {
    const value = `${'a'.repeat(MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH - 5)} [label](https://a.io)`;
    expect(getMarkdownPreview(value)).toEqual({ text: stripMarkdown(value), links: [] });
    expect(stripMarkdown(value)).toMatch(/…$/);
  });
});
