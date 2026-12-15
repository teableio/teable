import { READ_PATH } from '@teable/openapi';
import { trimEnd, trimStart } from 'lodash';

const parseUrl = (url: string | undefined): URL | undefined => {
  if (!url) return undefined;
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

/**
 * The attachment-read path of a URL on this instance's public prefix, or nothing for any other
 * URL. The API hands uploads out as `<prefix><read route>`, so a path in the prefix
 * (`https://host/teable`, for a proxy that strips it) comes before the route.
 */
const ownReadPathOf = (url: URL): string | undefined => {
  const prefix = parseUrl(process.env.STORAGE_PREFIX ?? process.env.PUBLIC_ORIGIN);
  if (prefix?.origin !== url.origin) return undefined;
  const basePath = trimEnd(prefix.pathname, '/');
  const path = url.pathname.startsWith(`${basePath}/`)
    ? url.pathname.slice(basePath.length)
    : url.pathname;
  const route = `/${trimStart(path, '/')}`;
  return route.startsWith(`${READ_PATH}/`) ? route : undefined;
};

/**
 * The URL the backend fetches an import file from, for the preview and the write alike. A file
 * uploaded to this instance is read through the server's own attachment-read route over
 * loopback, on the port it actually listens on, whether the client sent the path (web uploads)
 * or the route on the public prefix (uploads through the API): behind a reverse proxy the server
 * often cannot reach its own public origin. Any other absolute URL (object storage, another
 * host) is fetched as given.
 *
 * The environment is read per call, like the SSRF guard does: the port is final only once the
 * server listens.
 */
export const resolveImportSourceUrl = (url: string): string => {
  const trimmed = url.trim();
  const loopback = `http://localhost:${process.env.PORT ?? 3000}`;
  const parsed = parseUrl(trimmed);
  if (!parsed) return `${loopback}/${trimStart(trimmed, '/')}`;
  const readPath = ownReadPathOf(parsed);
  return readPath ? `${loopback}${readPath}${parsed.search}` : trimmed;
};
