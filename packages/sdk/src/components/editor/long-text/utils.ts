import type { Editor } from '@milkdown/core';
import { editorViewCtx, parserCtx, serializerCtx } from '@milkdown/core';
import type { Node as ProseNode } from '@milkdown/prose/model';
import { LRUCache } from 'lru-cache';
import removeMd from 'remove-markdown';

// URL bodies stop at `<` as well as `>` (CommonMark autolinks cannot contain
// either). With only `>` excluded, every `<http://` in a long run of them
// scans to the end of the text, which is quadratic.
const escapedAutolinkRegExp = /\\<(https?\\?:\/\/[^<>]+)>/g;
const autolinkRegExp = /<(https?:\/\/[^<>]+)>/g;

/**
 * Longest prefix of a value that `stripMarkdown` reads. remove-markdown runs
 * regexes that are quadratic on crafted input (40k newlines take about 25 s),
 * and collaborators write the values, so a preview strips only the start of a
 * value, which keeps the worst case to tens of milliseconds. The grid strips
 * every visible cell on each redraw, so results are also cached.
 */
export const MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH = 2000;
const strippedMarkdownCache = new LRUCache<string, string>({ max: 500 });

const normalizeEscapedAutolinkUrl = (url: string) => url.replaceAll('\\:', ':');

export const isMarkdownShowAs = (options: unknown): boolean =>
  (options as { showAs?: { type?: string } } | undefined)?.showAs?.type === 'markdown';

export const normalizeMarkdownValue = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => (item == null ? '' : String(item)))
      .filter(Boolean)
      .join('\n');
  }
  if (value == null) return '';
  return String(value);
};

const stripMarkdownSource = (text: string, keepLines: boolean): string => {
  // Preserve URLs from empty-label links [](url) and autolinks <url> before stripping.
  // Labels stop at `[` and URLs at `<` so that a run of `<[` or `<[](` is linear.
  const normalized = text
    .replace(/\\?<(\[[^[\]]*\]\([^)<]+\))>/g, '$1')
    .replace(escapedAutolinkRegExp, (_, url) => normalizeEscapedAutolinkUrl(url))
    .replace(/\[([^[\]]*)\]\(([^()]+)\)/g, (_, label, url) =>
      label.trim() ? `[${label}](${url})` : url
    )
    .replace(autolinkRegExp, '$1');
  if (keepLines) {
    // `[ \t]*`, not `\s*`: with `\s*` every line start rescans the newlines after it
    return removeMd(normalized.replace(/^([ \t]*)[*+-]\s+/gm, '$1• '), {
      stripListLeaders: false,
      useImgAltText: true,
    })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n');
  }
  return removeMd(normalized).replace(/\n+/g, ' ').trim();
};

/**
 * Plain-text preview of a markdown value. Only the first
 * `MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH` characters are stripped; a longer value
 * ends with `…`.
 *
 * `keepLines` keeps one item per line (grid cells wrap): list numbers stay,
 * bullets become `•`, and per-line indentation is dropped. Without it the
 * result is a single line for one-line previews.
 */
export const stripMarkdown = (text: string, options?: { keepLines?: boolean }): string => {
  const keepLines = Boolean(options?.keepLines);
  const truncated = text.length > MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH;
  let source = truncated ? text.slice(0, MAX_MARKDOWN_PREVIEW_SOURCE_LENGTH) : text;
  // Do not end on the first half of a surrogate pair (emoji and the like)
  const lastCode = source.charCodeAt(source.length - 1);
  if (truncated && lastCode >= 0xd800 && lastCode <= 0xdbff) source = source.slice(0, -1);
  const cacheKey = `${keepLines ? 'lines' : 'flat'}:${source}`;
  let stripped = strippedMarkdownCache.get(cacheKey);
  if (stripped === undefined) {
    stripped = stripMarkdownSource(source, keepLines);
    strippedMarkdownCache.set(cacheKey, stripped);
  }
  return truncated ? `${stripped}…` : stripped;
};

const parsesTo = (doc: ProseNode, parse: () => ProseNode): boolean => {
  try {
    return doc.eq(parse());
  } catch {
    return false;
  }
};

/**
 * Synchronously read current markdown from a milkdown editor instance,
 * bypassing the debounced listener. Returns `undefined` if the editor
 * is not ready.
 *
 * The serializer rewrites equivalent markdown (`-` bullets become `*`, blank
 * lines appear before lists, ...). Pass the text the editor was loaded with as
 * `original`: when the document still parses to the same content, that text is
 * returned as is, so merely focusing and leaving the editor saves nothing (T5237).
 */
export const getEditorMarkdown = (editor: Editor, original?: string): string | undefined => {
  try {
    return editor.action((ctx) => {
      const doc = ctx.get(editorViewCtx).state.doc;
      if (original != null && parsesTo(doc, () => ctx.get(parserCtx)(original))) {
        return original;
      }
      return sanitizeMarkdownBreaks(ctx.get(serializerCtx)(doc));
    });
  } catch {
    return undefined;
  }
};

/**
 * Normalize line breaks: convert hard breaks (`\` + newline) and `<br/>` to
 * plain newlines, then collapse 3+ consecutive newlines to at most `\n\n`.
 */
export const sanitizeMarkdownBreaks = (markdown: string): string =>
  markdown
    .replaceAll('\\\n', '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\n{3,}/g, '\n\n')
    // Convert autolinks <url> to explicit [url](url) syntax
    .replace(autolinkRegExp, '[$1]($1)');
