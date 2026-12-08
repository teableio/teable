import { isEqual } from 'lodash';
import { parseFieldJson } from '../base/cross-space-detection.util';

/**
 * The settings of a reference that decide what a field reads from its foreign table: which
 * column, through which link, which rows (filter, sort, limit, a view, the columns a picker
 * shows) and how they are aggregated. The names cover the legacy field shape (options,
 * lookupOptions) and the v2 one (options, config, conditionalLookupOptions).
 */
const READ_SURFACE_KEYS = [
  'foreignTableId',
  'linkFieldId',
  'lookupFieldId',
  'filter',
  'sort',
  'limit',
  'condition',
  'filterByViewId',
  'visibleFieldIds',
  'expression',
] as const;

export interface IReferenceFieldShape {
  type?: unknown;
  isLookup?: unknown;
  isConditionalLookup?: unknown;
  options?: unknown;
  lookupOptions?: unknown;
  config?: unknown;
  conditionalLookupOptions?: unknown;
}

const pickReadSurface = (raw: unknown): Record<string, unknown> | undefined => {
  const blob = parseFieldJson(raw);
  if (!blob) return undefined;
  const picked = Object.fromEntries(
    READ_SURFACE_KEYS.filter((key) => blob[key] != null).map((key) => [key, blob[key]])
  );
  return Object.keys(picked).length ? picked : undefined;
};

/**
 * What a field reads through its reference. Names, descriptions and formatting are never part
 * of it, and neither are a lookup's own options: they only format the values it shows.
 */
export const referenceReadSurfaceOf = (field: IReferenceFieldShape) => {
  if (field.isLookup) {
    const conditional = Boolean(field.isConditionalLookup || field.conditionalLookupOptions);
    return {
      kind: conditional ? 'conditionalLookup' : 'lookup',
      lookupOptions: pickReadSurface(field.lookupOptions),
      conditionalLookupOptions: pickReadSurface(field.conditionalLookupOptions),
    };
  }
  return {
    kind: field.type,
    options: pickReadSurface(field.options),
    lookupOptions: pickReadSurface(field.lookupOptions),
    config: pickReadSurface(field.config),
  };
};

/** Whether two versions of a field read the same thing from their foreign table. */
export const isSameReferenceReadSurface = (
  previous: IReferenceFieldShape,
  next: IReferenceFieldShape
): boolean => isEqual(referenceReadSurfaceOf(previous), referenceReadSurfaceOf(next));
