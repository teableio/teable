import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldId } from '../domain/table/fields/FieldId';
import { withoutAttachmentPublicAccess } from '../domain/table/fields/types/AttachmentPublicAccess';
import type { ViewColumnMetaEntry } from '../domain/table/views/ViewColumnMeta';
import { ViewId } from '../domain/table/views/ViewId';
import { tableFieldInputSchema, type ITableFieldInput } from '../schemas/field';

const LOOKUP_INPUT_OPTION_KEYS = [
  'isUnique',
  'linkFieldId',
  'foreignTableId',
  'lookupFieldId',
  'filter',
  'sort',
  'limit',
] as const;

const ROLLUP_INPUT_OPTION_KEYS = ['expression', 'timeZone', 'formatting', 'showAs'] as const;

const ROLLUP_CONFIG_KEYS = [
  'linkFieldId',
  'foreignTableId',
  'lookupFieldId',
  'filter',
  'sort',
  'limit',
] as const;

const CONDITIONAL_ROLLUP_CONFIG_KEYS = [
  'baseId',
  'foreignTableId',
  'lookupFieldId',
  'condition',
] as const;

const CONDITIONAL_LOOKUP_OPTION_KEYS = [
  'isUnique',
  'baseId',
  'foreignTableId',
  'lookupFieldId',
  'condition',
] as const;

const LINK_OPTION_KEYS = [
  'baseId',
  'relationship',
  'foreignTableId',
  'lookupFieldId',
  'isOneWay',
  'fkHostTableName',
  'selfKeyName',
  'foreignKeyName',
  'symmetricFieldId',
  'filterByViewId',
  'visibleFieldIds',
  'filter',
] as const;

const FORMULA_OPTION_KEYS = ['expression', 'timeZone', 'formatting', 'showAs'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const stripUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedDeep);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (nested === undefined) {
      continue;
    }
    result[key] = stripUndefinedDeep(nested);
  }
  return result;
};

const defined = (entries: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

const pickDefined = (
  source: unknown,
  keys: ReadonlyArray<string>
): Record<string, unknown> | undefined => {
  if (!isRecord(source)) {
    return undefined;
  }

  return defined(Object.fromEntries(keys.map((key) => [key, source[key]])));
};

const normalizeLookupOptions = (options: unknown): Record<string, unknown> | undefined =>
  pickDefined(options, LOOKUP_INPUT_OPTION_KEYS);

const normalizeConditionalCondition = (source: Record<string, unknown>): Record<string, unknown> =>
  defined({
    filter: source.filter,
    sort: source.sort,
    limit: source.limit,
  });

const getResultTypePair = (field: Record<string, unknown>): Record<string, unknown> => {
  // parseFieldResultType rejects a lone cellValueType without isMultipleCellValue;
  // omit both when incomplete so v2 domain derives the result type from the target field.
  if (typeof field.cellValueType === 'string' && typeof field.isMultipleCellValue === 'boolean') {
    return {
      cellValueType: field.cellValueType,
      isMultipleCellValue: field.isMultipleCellValue,
    };
  }
  return {};
};

export type RestoreFieldInputOptions = {
  readonly deferConstraints?: boolean;
};

export type DeferredFieldConstraint = {
  readonly fieldId: string;
  readonly notNull?: boolean;
  readonly unique?: boolean;
};

export const toRestoreFieldCreateInput = (
  rawField: unknown,
  inputOptions?: RestoreFieldInputOptions
): Result<ITableFieldInput, DomainError> => {
  if (!isRecord(rawField)) {
    return err(
      domainError.validation({
        message: 'Invalid restore field snapshot',
        code: 'restore_field_stream.invalid_field_snapshot',
      })
    );
  }

  const field = rawField;
  const deferConstraints = inputOptions?.deferConstraints === true;
  const common = defined({
    id: field.id,
    name: field.name,
    dbFieldName: field.dbFieldName,
    description: field.description,
    aiConfig: field.aiConfig,
    isPrimary: field.isPrimary,
    notNull: deferConstraints && field.notNull === true ? false : field.notNull,
    unique: deferConstraints && field.unique === true ? false : field.unique,
  });

  // A stored lookup has the type of the field it shows: that of a rollup does not make it one.
  const isLookup = field.isLookup === true && isRecord(field.lookupOptions);

  const normalized: Record<string, unknown> = (() => {
    if (field.type === 'rollup' && !isLookup) {
      const config = isRecord(field.config)
        ? pickDefined(field.config, ROLLUP_CONFIG_KEYS)
        : pickDefined(field.lookupOptions, ROLLUP_CONFIG_KEYS);
      return defined({
        ...common,
        type: 'rollup',
        options: pickDefined(field.options, ROLLUP_INPUT_OPTION_KEYS),
        config,
        ...getResultTypePair(field),
      });
    }

    if (field.type === 'conditionalRollup' && !isLookup) {
      const rawOptions = isRecord(field.options) ? field.options : undefined;
      const config = isRecord(field.config)
        ? pickDefined(field.config, CONDITIONAL_ROLLUP_CONFIG_KEYS)
        : rawOptions
          ? defined({
              baseId: rawOptions.baseId,
              foreignTableId: rawOptions.foreignTableId,
              lookupFieldId: rawOptions.lookupFieldId,
              condition: normalizeConditionalCondition(rawOptions),
            })
          : undefined;
      return defined({
        ...common,
        type: 'conditionalRollup',
        options: pickDefined(field.options, ROLLUP_INPUT_OPTION_KEYS),
        config,
        ...getResultTypePair(field),
      });
    }

    if (field.type === 'conditionalLookup') {
      return defined({
        ...common,
        type: 'conditionalLookup',
        options: pickDefined(field.options, CONDITIONAL_LOOKUP_OPTION_KEYS),
        innerOptions: field.innerOptions,
        isMultipleCellValue: field.isMultipleCellValue,
      });
    }

    if (field.isLookup !== false && isRecord(field.lookupOptions)) {
      const lookupOptions = field.lookupOptions;

      // v1 snapshots store conditional lookups as the inner type (e.g. singleLineText)
      // with isLookup and link-less lookupOptions; the lookup input schema requires
      // linkFieldId, so they must be normalized to a conditionalLookup input instead.
      if (field.isConditionalLookup === true || lookupOptions.linkFieldId == null) {
        return defined({
          ...common,
          type: 'conditionalLookup',
          options: defined({
            baseId: lookupOptions.baseId,
            foreignTableId: lookupOptions.foreignTableId,
            lookupFieldId: lookupOptions.lookupFieldId,
            isUnique: lookupOptions.isUnique,
            condition: normalizeConditionalCondition(lookupOptions),
          }),
          innerOptions: field.options,
          isMultipleCellValue: field.isMultipleCellValue,
        });
      }

      return defined({
        ...common,
        type: 'lookup',
        options: normalizeLookupOptions(lookupOptions),
        innerOptions: field.options,
        isMultipleCellValue: field.isMultipleCellValue,
      });
    }

    if (field.type === 'link') {
      return defined({
        ...common,
        type: 'link',
        options: pickDefined(field.options, LINK_OPTION_KEYS),
      });
    }

    if (field.type === 'formula') {
      return defined({
        ...common,
        type: 'formula',
        options: pickDefined(field.options, FORMULA_OPTION_KEYS),
      });
    }

    return defined({
      ...common,
      type: field.type,
      options: withoutAttachmentPublicAccess(field).options,
    });
  })();

  const parsed = tableFieldInputSchema.safeParse(stripUndefinedDeep(normalized));
  if (!parsed.success) {
    return err(
      domainError.validation({
        message: 'Invalid restore field create input',
        code: 'restore_field_stream.invalid_field_create_input',
        localization: { i18nKey: 'httpErrors.trash.restoreFieldInvalidSnapshot' },
        details: z.formatError(parsed.error),
      })
    );
  }

  return ok(parsed.data);
};

const sanitizeRestoreColumnMetaEntry = (raw: unknown): ViewColumnMetaEntry | undefined => {
  if (!isRecord(raw)) {
    return undefined;
  }

  const entry: ViewColumnMetaEntry = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (key === 'order') {
      if (value === null || (typeof value === 'number' && Number.isFinite(value))) {
        entry.order = value;
      }
      continue;
    }
    if (key === 'visible' || key === 'hidden' || key === 'required') {
      if (typeof value === 'boolean') {
        entry[key] = value;
      }
      continue;
    }
    if (key === 'width') {
      if (typeof value === 'number' && Number.isFinite(value)) {
        entry.width = value;
      }
      continue;
    }
    if (key === 'statisticFunc') {
      if (value === null || typeof value === 'string') {
        entry.statisticFunc = value;
      }
      continue;
    }
    entry[key] = value;
  }

  return Object.keys(entry).length > 0 ? entry : undefined;
};

export const extractRestoreFieldColumnMeta = (
  rawFields: ReadonlyArray<unknown>
): Record<string, Record<string, ViewColumnMetaEntry>> | undefined => {
  const result: Record<string, Record<string, ViewColumnMetaEntry>> = {};

  for (const rawField of rawFields) {
    if (!isRecord(rawField) || typeof rawField.id !== 'string') continue;
    if (FieldId.create(rawField.id).isErr()) continue;
    if (!isRecord(rawField.columnMeta)) continue;

    const perView: Record<string, ViewColumnMetaEntry> = {};
    for (const [viewId, rawEntry] of Object.entries(rawField.columnMeta)) {
      if (ViewId.create(viewId).isErr()) continue;
      const sanitized = sanitizeRestoreColumnMetaEntry(rawEntry);
      if (sanitized) {
        perView[viewId] = sanitized;
      }
    }

    if (Object.keys(perView).length > 0) {
      result[rawField.id] = perView;
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
};

export const extractRestoreFieldReferences = (
  rawFields: ReadonlyArray<unknown>
): ReadonlyArray<string> => {
  const restoredFieldIds = new Set<string>();
  const references = new Set<string>();

  for (const rawField of rawFields) {
    if (!isRecord(rawField)) continue;
    if (typeof rawField.id === 'string') {
      restoredFieldIds.add(rawField.id);
    }
    if (Array.isArray(rawField.references)) {
      for (const refId of rawField.references) {
        if (typeof refId === 'string' && FieldId.create(refId).isOk()) {
          references.add(refId);
        }
      }
    }
  }

  return [...references].filter((refId) => !restoredFieldIds.has(refId));
};

export const extractDeferredFieldConstraints = (
  rawFields: ReadonlyArray<unknown>
): ReadonlyArray<DeferredFieldConstraint> => {
  const constraints: DeferredFieldConstraint[] = [];

  for (const rawField of rawFields) {
    if (!isRecord(rawField) || typeof rawField.id !== 'string') continue;
    if (FieldId.create(rawField.id).isErr()) continue;
    if (rawField.notNull !== true && rawField.unique !== true) continue;

    constraints.push({
      fieldId: rawField.id,
      ...(rawField.notNull === true ? { notNull: true } : {}),
      ...(rawField.unique === true ? { unique: true } : {}),
    });
  }

  return constraints;
};
