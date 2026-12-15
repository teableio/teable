import { LRUCache } from 'lru-cache';
import type { Definition, Link, LinkReference, Nodes, Root } from 'mdast';
import { remark } from 'remark';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
import type { IUrlMatch } from '../../../utils/find-urls';
import { findUrls } from '../../../utils/find-urls';
import { toUrlHref } from '../../../utils/url';

/**
 * Longest prefix of a value that a preview reads. The grid previews every
 * visible cell and shows a few lines of each, so longer values are cut here
 * and end with `…`.
 */
export const MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH = 2000;

export interface IMarkdownPreview {
  text: string;
  // Ranges in text to draw as links, in order and not overlapping
  links: IUrlMatch[];
}

interface ISpan {
  start: number;
  end: number;
}

// Same dialect as the editor and the read-only view
const parser = remark().use(remarkGfm).use(remarkCjkFriendly).freeze();
// Parsing takes about 0.3 ms for a short value and 3 ms at the length cap, and
// the grid asks for every visible cell on each redraw, so the budget is in
// characters rather than entries
const previewCache = new LRUCache<string, IMarkdownPreview>({
  max: 5000,
  maxSize: 2_000_000,
  sizeCalculation: (value, key) => key.length + value.text.length + 1,
});

// Older values hold links the editor escaped or wrapped: `\<https\://…>` and
// `<[label](url)>`. Read both as the link they stand for.
const legacyWrappedLinkRegExp = /\\?<(\[[^[\]]*\]\([^)<]+\))>/g;
// URL bodies stop at `<` as well as `>`, so a long run of `\<http://` stays linear
const escapedAutolinkRegExp = /\\<(https?\\?:\/\/[^<>]+)>/g;
// `<[^<>]*>`, not `<[^>]*>`: a run of `<` without `>` would rescan the rest of the text
const htmlTagRegExp = /<[^<>]*>/g;
const htmlBreakRegExp = /^<br\s*\/?>$/i;

const normalizeLegacyLinks = (text: string) =>
  text
    .replace(legacyWrappedLinkRegExp, '$1')
    .replace(escapedAutolinkRegExp, (_, url: string) => `<${url.replaceAll('\\:', ':')}>`);

const getLinkHref = (url: string) =>
  /^https?:\/\//i.test(url) && toUrlHref(url) ? url : undefined;

/**
 * Writes the visible text of a document. Whitespace waits until the next
 * visible character, so lines never start or end with it and empty lines drop
 * out; `keepLines` keeps one block per line, otherwise every break and run of
 * whitespace becomes one space.
 */
class PreviewWriter {
  text = '';
  readonly links: IUrlMatch[] = [];
  // Labels of every explicit link, http(s) or not; URLs found inside them are not links
  readonly linkSpans: ISpan[] = [];
  private pending = '';
  private openLink?: { url?: string; start?: number };

  constructor(private readonly keepLines: boolean) {}

  write(value: string) {
    for (const piece of value.split(/(\s+)/)) {
      if (/^\s/.test(piece)) this.writeSpace(piece);
      else if (piece) this.writeVisible(piece);
    }
  }

  breakLine() {
    this.pending = this.keepLines ? '\n' : ' ';
  }

  private writeSpace(space: string) {
    if (space.includes('\n')) this.breakLine();
    else if (this.pending !== '\n') this.pending = this.keepLines ? this.pending + space : ' ';
  }

  private writeVisible(piece: string) {
    if (this.text) this.text += this.pending;
    this.pending = '';
    if (this.openLink && this.openLink.start === undefined) this.openLink.start = this.text.length;
    this.text += piece;
  }

  writeLink(url: string | undefined, writeLabel: () => void, fallbackLabel: string) {
    const link: { url?: string; start?: number } = { url };
    this.openLink = link;
    writeLabel();
    if (link.start === undefined) this.write(fallbackLabel);
    this.openLink = undefined;
    if (link.start === undefined) return;
    const span = { start: link.start, end: this.text.length };
    this.linkSpans.push(span);
    if (link.url) this.links.push({ ...span, url: link.url });
  }
}

// The first definition of a label wins, as in CommonMark and the read-only view
const collectDefinitions = (node: Nodes, definitions: Map<string, Definition>) => {
  if (node.type === 'definition' && !definitions.has(node.identifier)) {
    definitions.set(node.identifier, node);
  }
  if ('children' in node) {
    for (const child of node.children) collectDefinitions(child, definitions);
  }
};

const renderPreview = (source: string, keepLines: boolean) => {
  const tree: Root = parser.parse(source);
  const definitions = new Map<string, Definition>();
  collectDefinitions(tree, definitions);
  const writer = new PreviewWriter(keepLines);

  // A GFM literal autolink (a bare URL in the text) starts with neither `[` nor
  // `<`; it stays text, and findUrls links it like in any other text field.
  const isLiteralAutolink = (node: Link) => {
    const offset = node.position?.start.offset;
    return offset !== undefined && source[offset] !== '[' && source[offset] !== '<';
  };

  const renderChildren = (node: Nodes) => {
    if ('children' in node) node.children.forEach(render);
  };

  const renderBlocks = (node: Nodes) => {
    if (!('children' in node)) return;
    for (const child of node.children) {
      render(child);
      writer.breakLine();
    }
  };

  const renderLink = (node: Link | LinkReference, url: string | undefined) => {
    writer.writeLink(url && getLinkHref(url), () => renderChildren(node), url ?? '');
  };

  const render = (node: Nodes): void => {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
      case 'code':
        writer.write(node.value);
        return;
      case 'break':
        writer.breakLine();
        return;
      case 'html':
        if (htmlBreakRegExp.test(node.value.trim())) writer.breakLine();
        else writer.write(node.value.replace(htmlTagRegExp, ''));
        return;
      case 'image':
      case 'imageReference':
        writer.write(node.alt ?? '');
        return;
      case 'link':
        if (isLiteralAutolink(node)) renderChildren(node);
        else renderLink(node, node.url);
        return;
      case 'linkReference':
        renderLink(node, definitions.get(node.identifier)?.url);
        return;
      case 'list':
        node.children.forEach((item, index) => {
          if (keepLines) {
            const marker = node.ordered ? `${(node.start ?? 1) + index}.` : '•';
            writer.write(`${marker} `);
          }
          if (item.checked != null) writer.write(item.checked ? '[x] ' : '[ ] ');
          renderBlocks(item);
        });
        return;
      case 'table':
        for (const row of node.children) {
          row.children.forEach((cell, index) => {
            if (index > 0) writer.write(' | ');
            renderChildren(cell);
          });
          writer.breakLine();
        }
        return;
      case 'root':
      case 'blockquote':
        renderBlocks(node);
        return;
      case 'definition':
      case 'footnoteDefinition':
      case 'footnoteReference':
      case 'thematicBreak':
        return;
      default:
        renderChildren(node);
    }
  };

  render(tree);
  return writer;
};

// Both lists are in order; found URLs that overlap a link label are dropped
const mergeLinks = (writer: PreviewWriter, found: IUrlMatch[]): IUrlMatch[] => {
  const { links, linkSpans } = writer;
  if (!linkSpans.length) return found;
  let spanIndex = 0;
  const outside = found.filter((match) => {
    while (spanIndex < linkSpans.length && linkSpans[spanIndex].end <= match.start) spanIndex++;
    return !(spanIndex < linkSpans.length && linkSpans[spanIndex].start < match.end);
  });
  return [...links, ...outside].sort((a, b) => a.start - b.start);
};

const getPreviewSource = (text: string) => {
  const truncated = text.length > MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH;
  let source = truncated ? text.slice(0, MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH) : text;
  // Do not end on the first half of a surrogate pair (emoji and the like)
  const lastCode = source.charCodeAt(source.length - 1);
  if (truncated && lastCode >= 0xd800 && lastCode <= 0xdbff) source = source.slice(0, -1);
  return { source, suffix: truncated ? '…' : '' };
};

/**
 * Plain-text preview of a markdown value and the ranges to draw as links.
 * Labeled links keep their label and link it to an http(s) target; URLs
 * written in the text are found with `findUrls`. Only the first
 * `MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH` characters are read.
 *
 * `keepLines` keeps one block or list item per line (grid cells wrap): bullets
 * become `•` and ordered items keep their number. Without it the preview is a
 * single line.
 */
export const getMarkdownPreview = (
  text: string,
  options?: { keepLines?: boolean }
): IMarkdownPreview => {
  const keepLines = Boolean(options?.keepLines);
  const { source, suffix } = getPreviewSource(text);
  // A cut value and one that just fits read the same source; only the cut one ends with `…`
  const cacheKey = `${keepLines ? 'lines' : 'flat'}:${suffix}:${source}`;
  const cached = previewCache.get(cacheKey);
  if (cached) return cached;

  const writer = renderPreview(normalizeLegacyLinks(source), keepLines);
  const previewText = `${writer.text}${suffix}`;
  const preview = { text: previewText, links: mergeLinks(writer, findUrls(previewText)) };
  previewCache.set(cacheKey, preview);
  return preview;
};

export const stripMarkdown = (text: string, options?: { keepLines?: boolean }): string =>
  getMarkdownPreview(text, options).text;
