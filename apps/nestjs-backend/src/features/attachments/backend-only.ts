import { posix } from 'path';
import { UploadType } from '@teable/openapi';
import StorageAdapter from './plugins/adapter';

/** Upload types only the backend writes and reads: cold archives and artifacts. */
export const BACKEND_ONLY_UPLOAD_TYPES: ReadonlySet<UploadType> = new Set([
  UploadType.RecordHistory,
  UploadType.RecordRemoval,
  UploadType.WorkflowRunCold,
  UploadType.AuditLogCold,
  UploadType.Artifact,
]);

/**
 * Private-bucket top-level dirs of the backend-only types. Nothing mints read
 * tokens or signed urls for them (cold archives are consumed server-side,
 * artifacts through downloadFile).
 */
export const BACKEND_ONLY_DIRS: ReadonlySet<string> = new Set(
  [...BACKEND_ONLY_UPLOAD_TYPES].map((type) => StorageAdapter.getDir(type))
);

/** The top-level dir an object key (relative to its bucket) lands in once `.` and `..` are resolved. */
export const objectKeyTopDir = (key: string): string | undefined =>
  posix
    .normalize(`/${key.replaceAll('\\', '/')}`)
    .split('/')
    .find(Boolean);

/**
 * Whether an object key (relative to its bucket) lands in a backend-only dir once
 * `.` and `..` segments are resolved. A stored attachment path is only as
 * trustworthy as whatever wrote the row, so every place that turns one into a
 * download or a signed url asks this first.
 */
export const isBackendOnlyObjectKey = (key: string): boolean => {
  if (typeof key !== 'string') {
    return false;
  }
  const dir = objectKeyTopDir(key);
  return dir !== undefined && BACKEND_ONLY_DIRS.has(dir);
};

const dirPrefix = (type: UploadType) => `${StorageAdapter.getDir(type)}/`;

/** Whether a key is the canonical, bucket-relative path of a file under one of the prefixes. */
const isCanonicalKeyUnder = (key: unknown, prefixes: readonly string[]): key is string =>
  typeof key === 'string' &&
  prefixes.some((prefix) => key.startsWith(prefix)) &&
  !key.endsWith('/') &&
  // eslint-disable-next-line no-control-regex
  !/[\\?#\x00-\x1f\x7f]|%(?:25)*(?:00|2e|2f|5c)/i.test(key) &&
  posix.normalize(key) === key;

const REFERABLE_PREFIXES = [
  UploadType.ChatFile,
  UploadType.Table,
  UploadType.Comment,
  UploadType.Automation,
  UploadType.Import,
].map(dirPrefix);

/**
 * Whether a file a client names, by token or by path, may be opened for it. File names in these
 * folders contain a random token, so naming one takes having been given it. The rest of the bucket
 * is read through routes that check who asks: an app's source archive or an artifact's cover, for
 * one, is named after an id and a version, which anyone can work out.
 */
export const isReferableObjectKey = (key: unknown): key is string =>
  isCanonicalKeyUnder(key, REFERABLE_PREFIXES);

const TABLE_PREFIXES = [dirPrefix(UploadType.Table)];

/** Only canonical, bucket-relative table keys can be used as cell files or thumbnails. */
export const isServableObjectKey = (key: unknown): key is string =>
  isCanonicalKeyUnder(key, TABLE_PREFIXES);

/** Only return thumbnails in the same storage namespace as the original. */
export const servableThumbnailPaths = (paths: { sm?: string; lg?: string } | undefined) => ({
  sm: isServableObjectKey(paths?.sm) ? paths?.sm : undefined,
  lg: isServableObjectKey(paths?.lg) ? paths?.lg : undefined,
});
