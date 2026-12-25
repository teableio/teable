import type { IAttachmentCellValue } from '@teable/core';
import type { PrismaService } from '@teable/db-main-prisma';
import { UploadType } from '@teable/openapi';
import type { IBaseJson } from '@teable/openapi';
import { isServableObjectKey } from '../attachments/backend-only';
import StorageAdapter from '../attachments/plugins/adapter';
import { isWebpThumbnailPath } from '../attachments/utils';

function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function replaceExpressionFieldIds(
  expression: string,
  fieldIdMap: { [oldFieldId: string]: string }
): string {
  const regex = /\{([a-z][a-z\d]*)\}/gi;
  return expression.replace(regex, (match, fieldId) => {
    return fieldIdMap[fieldId] ? `{${fieldIdMap[fieldId]}}` : match;
  });
}

export function replaceJsonStringFieldIds(
  jsonString: string | null,
  old2NewFieldMap: { [key: string]: string }
): string | null {
  const regex = /"fld[A-Za-z\d]{16}"/g;
  if (!jsonString) return jsonString;

  return jsonString.replace(regex, (match) => {
    const fieldId = match.slice(1, -1);
    const newFieldId = old2NewFieldMap[fieldId];
    return newFieldId ? `"${newFieldId}"` : match;
  });
}

export function replaceStringByMap(
  config: unknown,
  maps: Record<string, Record<string, string>>
): string | undefined;
export function replaceStringByMap(
  config: unknown,
  maps: Record<string, Record<string, string>>,
  returnJSONString: false
): unknown;
export function replaceStringByMap(
  config: unknown,
  maps: Record<string, Record<string, string>>,
  returnJSONString: boolean = true
): unknown {
  if (!config) {
    return;
  }

  let newConfigStr = JSON.stringify(config);

  for (const [, value] of Object.entries(maps)) {
    if (value) {
      Object.entries(value).forEach(([mapKey, mapValue]) => {
        newConfigStr = newConfigStr.replaceAll(new RegExp(escapeRegExp(mapKey), 'gi'), mapValue);
      });
    }
  }

  return returnJSONString ? newConfigStr : JSON.parse(newConfigStr);
}

/**
 * Recursively replaces every string value stored under a `timeZone` key with the
 * target time zone. In base structures the `timeZone` key only appears in
 * date-related field options (date/formula/rollup formatting) and date view
 * filters, so a deep key-based replacement safely covers all of them.
 */
export function replaceTimeZoneDeep<T>(config: T, timeZone: string): T {
  if (Array.isArray(config)) {
    return config.map((item) => replaceTimeZoneDeep(item, timeZone)) as T;
  }
  if (config !== null && typeof config === 'object') {
    return Object.fromEntries(
      Object.entries(config).map(([key, value]) => [
        key,
        key === 'timeZone' && typeof value === 'string'
          ? timeZone
          : replaceTimeZoneDeep(value, timeZone),
      ])
    ) as T;
  }
  return config;
}

/**
 * Adapts time zones inside workflow definitions (attached to EE structures).
 * Scheduled-time trigger configs store the zone under `tz` (identified by the
 * sibling `timing` key), while date conditions in node configs store it under
 * `timeZone` like view filters do.
 *
 * Literal resolvable nodes (`{ type: 'literal', value: <any> }`) carry
 * user-authored payloads (e.g. HTTP request bodies), so their `value` is left
 * untouched: a `timeZone` key inside has unknown semantics and must not be
 * rewritten.
 */
export function replaceWorkflowTimeZoneDeep<T>(config: T, timeZone: string): T {
  if (Array.isArray(config)) {
    return config.map((item) => replaceWorkflowTimeZoneDeep(item, timeZone)) as T;
  }
  if (config !== null && typeof config === 'object') {
    const record = config as Record<string, unknown>;
    const isScheduleTriggerConfig = typeof record.tz === 'string' && record.timing != null;
    const isLiteralNode = record.type === 'literal' && 'value' in record;
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => {
        if (isLiteralNode && key === 'value') {
          return [key, value];
        }
        if (key === 'timeZone' && typeof value === 'string') {
          return [key, timeZone];
        }
        if (key === 'tz' && isScheduleTriggerConfig) {
          return [key, timeZone];
        }
        return [key, replaceWorkflowTimeZoneDeep(value, timeZone)];
      })
    ) as T;
  }
  return config;
}

/**
 * Adapts date-related time zones in a duplicated base structure to the given
 * time zone, so that bases created from templates display and compute dates in
 * the current user's environment instead of the template author's.
 */
export function adaptStructureTimeZone(structure: IBaseJson, timeZone: string): IBaseJson {
  const adapted: IBaseJson = {
    ...structure,
    tables: structure.tables.map((table) => ({
      ...table,
      fields: replaceTimeZoneDeep(table.fields, timeZone),
      views: replaceTimeZoneDeep(table.views, timeZone),
    })),
  };

  // EE structures extend IBaseJson with automation workflows whose scheduled
  // triggers and date conditions also carry the template author's time zone.
  // Only node configs are rewritten: testResult may cache arbitrary external
  // API responses where a `timeZone` key has unknown semantics.
  const workflows = (structure as { workflows?: unknown }).workflows;
  if (Array.isArray(workflows)) {
    (adapted as { workflows?: unknown }).workflows = workflows.map((workflow) => {
      const nodes = (workflow as { nodes?: unknown }).nodes;
      if (!Array.isArray(nodes)) {
        return workflow;
      }
      return {
        ...workflow,
        nodes: nodes.map((node) => ({
          ...node,
          config: replaceWorkflowTimeZoneDeep((node as { config?: unknown }).config, timeZone),
        })),
      };
    });
  }

  // EE structures also carry routines; a schedule's zone lives in config.trigger.timezone.
  const routines = (structure as { routines?: unknown }).routines;
  if (Array.isArray(routines)) {
    (adapted as { routines?: unknown }).routines = routines.map((routine) => {
      const config = (routine as { config?: { trigger?: object } | null }).config;
      if (!config?.trigger) {
        return routine;
      }
      return {
        ...routine,
        config: { ...config, trigger: { ...config.trigger, timezone: timeZone } },
      };
    });
  }

  return adapted;
}

export const replaceDefaultUrl = (
  defaultUrl: string,
  maps: Record<string, Record<string, string>>
) => {
  if (!defaultUrl) return defaultUrl;

  let newDefaultUrl = defaultUrl;

  for (const [, value] of Object.entries(maps)) {
    if (value) {
      Object.entries(value).forEach(([mapKey, mapValue]) => {
        newDefaultUrl = newDefaultUrl.replaceAll(mapKey, mapValue);
      });
    }
  }

  return newDefaultUrl;
};

export interface ILinkFieldTableInfo {
  dbFieldName: string;
  selfKeyName: string;
  foreignKeyName?: string;
  isMultipleCellValue: boolean;
}

export type ILinkFieldTableMap = Record<string, ILinkFieldTableInfo[]>;

export const mergeLinkFieldTableMaps = (
  map1: ILinkFieldTableMap,
  map2: ILinkFieldTableMap
): ILinkFieldTableMap => {
  const merged = { ...map1 };
  Object.entries(map2).forEach(([tableId, fields]) => {
    merged[tableId] = [...(merged[tableId] || []), ...fields];
  });
  return merged;
};

const IMPORT_THUMBNAIL_PREFIX = 'thumbnail__';

// Older rows also carry an `md` size
const IMPORT_THUMBNAIL_SIZES = ['sm', 'md', 'lg'] as const;

// `<key of the file>_<size>`, with `.webp` unless an older version made it
const IMPORT_THUMBNAIL_KEY = new RegExp(
  `^(.+)_(?:${IMPORT_THUMBNAIL_SIZES.join('|')})(?:\\.webp)?$`
);

const isSingleFileName = (key: string) =>
  !key.includes('/') && isServableObjectKey(StorageAdapter.getDir(UploadType.Table) + '/' + key);

/**
 * Resolve an attachment entry of an exported archive (name relative to its
 * attachments directory) to its table storage key. Files are `<token>.<suffix>`;
 * thumbnails are `thumbnail__<key>.<suffix>`, where `<key>` (e.g. `<token>_lg.webp`)
 * may contain dots itself, so only the last suffix is dropped. The suffix is the
 * source file's, so a WebP thumbnail takes its `extension` (for the stored
 * Content-Type) from its key instead. `sourceKey` is the key of the file the entry
 * belongs to: its own, or for a thumbnail that of the file it was made from. Returns
 * undefined when the key is not a single file name, or not that of a thumbnail. The
 * suffix may hold anything: a file named `a. b/c` is exported with ` b/c`.
 */
export const parseImportAttachmentEntryName = (name: string) => {
  const extension = name.split('.').pop() ?? '';
  if (!name.startsWith(IMPORT_THUMBNAIL_PREFIX)) {
    const key = name.split('.')[0];
    return isSingleFileName(key)
      ? { isThumbnail: false, key, sourceKey: key, extension }
      : undefined;
  }
  const rest = name.slice(IMPORT_THUMBNAIL_PREFIX.length);
  const suffixIndex = rest.lastIndexOf('.');
  const key = suffixIndex === -1 ? rest : rest.slice(0, suffixIndex);
  const sourceKey = IMPORT_THUMBNAIL_KEY.exec(key)?.[1];
  if (!sourceKey || !isSingleFileName(key) || !isSingleFileName(sourceKey)) {
    return undefined;
  }
  return {
    isThumbnail: true,
    key,
    sourceKey,
    extension: isWebpThumbnailPath(key) ? 'webp' : extension,
  };
};

// A thumbnail keeps its file name and is pinned to the directory the importer uploads to
const pinImportThumbnailPath = (raw: string | null | undefined, dir: string): string | null => {
  if (!raw) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }
  const pinned: Record<string, string> = {};
  for (const size of IMPORT_THUMBNAIL_SIZES) {
    const value = (parsed as Record<string, unknown>)[size];
    const fileName = typeof value === 'string' ? (value.split('/').pop() ?? '') : '';
    if (isSingleFileName(fileName)) {
      pinned[size] = `${dir}/${fileName}`;
    }
  }
  return Object.keys(pinned).length ? JSON.stringify(pinned) : null;
};

/**
 * Where an attachment restored from an archive is stored. The archive's own `path`
 * and `thumbnailPath` are caller-controlled, and whatever lands in the row is later
 * signed and read back, so neither is trusted: the importer uploads each file under
 * its token in the table directory (see parseImportAttachmentEntryName), and that
 * is the only object the row may name. Returns undefined when the token is not a
 * single file name.
 */
export const resolveImportAttachmentPaths = (row: {
  token?: string | null;
  thumbnailPath?: string | null;
}): { path: string; thumbnailPath: string | null } | undefined => {
  const { token } = row;
  if (!token || !isSingleFileName(token)) {
    return undefined;
  }
  const dir = StorageAdapter.getDir(UploadType.Table);
  return {
    path: `${dir}/${token}`,
    thumbnailPath: pinImportThumbnailPath(row.thumbnailPath, dir),
  };
};

/**
 * The same rule for an attachment cell restored from an archive: an item never
 * keeps the `path` the archive wrote. With a usable token it points at the object
 * that token names; without one it carries no path at all.
 */
export const pinImportAttachmentCell = (value: unknown): unknown => {
  const pin = (item: unknown) => {
    if (!item || typeof item !== 'object') {
      return item;
    }
    const { path: _archivePath, ...rest } = item as { path?: unknown; token?: unknown };
    const paths = resolveImportAttachmentPaths({
      token: typeof rest.token === 'string' ? rest.token : null,
    });
    return paths ? { ...rest, path: paths.path } : rest;
  };
  return Array.isArray(value) ? value.map(pin) : pin(value);
};

async function blockedImportTokens(prisma: PrismaService, unique: string[]) {
  const blocked = new Set<string>();
  for (let i = 0; i < unique.length; i += 1000) {
    const files = await prisma.attachments.findMany({
      where: { token: { in: unique.slice(i, i + 1000) } },
      select: { token: true, path: true },
    });
    for (const file of files) {
      if (!isServableObjectKey(file.path)) blocked.add(file.token);
    }
  }
  return blocked;
}

function collectPinnedTokens(items: IAttachmentCellValue, tokens: Set<string>) {
  for (const item of items) {
    if (item?.path) tokens.add(item.token);
  }
}

/** New files can arrive after their CSV rows. Drop only invalid items and existing
 * conflicting paths before writing records or deriving their references. */
export async function filterImportAttachmentCells(
  prisma: PrismaService,
  rows: Record<string, unknown>[],
  fields: ReadonlyMap<string, { notNull: boolean | null }>
) {
  const tokens = new Set<string>();
  const cells: {
    row: Record<string, unknown>;
    key: string;
    required: boolean;
    items: IAttachmentCellValue;
  }[] = [];
  for (const row of rows) {
    for (const [key, field] of fields) {
      const value = row[key];
      if (value == null || value === '') continue;
      const items = Array.isArray(value) ? value : [value];
      cells.push({ row, key, required: Boolean(field.notNull), items });
      collectPinnedTokens(items, tokens);
    }
  }
  const blocked = await blockedImportTokens(prisma, [...tokens]);
  for (const { row, key, required, items } of cells) {
    const allowed = items.filter((item) => item?.path && !blocked.has(item.token));
    row[key] = allowed.length || required ? allowed : null;
  }
}
