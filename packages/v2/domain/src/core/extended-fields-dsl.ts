import type { FieldColorValue, TimeFormatting } from '@teable/v2-core';
import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import type { RollupExpressionInput } from './annotations';
import {
  isComputedLookupDef,
  isComputedRollupDef,
  isFormulaExpr,
  makeComputedLookupDef,
  makeComputedRollupDef,
  makeFormulaExpr,
  type ComputedLookupDef,
  type ComputedPipe,
  type ComputedRollupDef,
  type FormulaExpr,
} from './formula';
import {
  DomainCompileError,
  type FieldRef,
  type FilterOp,
  type QueryPredicateIR,
  type TeableViewKind,
} from './types';

export const TEABLE_EXTENDED_FIELD_ANNOTATION = Symbol.for(
  '@teable/v2-domain/extended-field-annotation'
);

export type SystemFieldKind =
  | 'createdTime'
  | 'lastModifiedTime'
  | 'createdBy'
  | 'lastModifiedBy'
  | 'autoNumber';

export const SYSTEM_FIELD_KINDS: ReadonlySet<SystemFieldKind> = new Set<SystemFieldKind>([
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'autoNumber',
]);

export type ExtendedTeableFieldKind =
  | SystemFieldKind
  | 'button'
  | 'conditionalRollup'
  | 'conditionalLookup';

export const NON_WRITABLE_FIELD_KINDS: ReadonlySet<string> = new Set<string>([
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'autoNumber',
  'button',
  'formula',
  'rollup',
  'lookup',
  'conditionalRollup',
  'conditionalLookup',
]);

export type LogicalViewFieldRef = {
  readonly __entity: string;
  readonly __field: string;
  eq(value: unknown): QueryPredicateIR;
  neq(value: unknown): QueryPredicateIR;
  gt(value: unknown): QueryPredicateIR;
  gte(value: unknown): QueryPredicateIR;
  lt(value: unknown): QueryPredicateIR;
  lte(value: unknown): QueryPredicateIR;
  contains(value: unknown): QueryPredicateIR;
  doesNotContain(value: unknown): QueryPredicateIR;
  in(values: ReadonlyArray<unknown>): QueryPredicateIR;
  notIn(values: ReadonlyArray<unknown>): QueryPredicateIR;
  hasAnyOf(values: ReadonlyArray<unknown>): LogicalFilterItem;
  hasAllOf(values: ReadonlyArray<unknown>): LogicalFilterItem;
  hasNoneOf(values: ReadonlyArray<unknown>): LogicalFilterItem;
  isExactly(values: ReadonlyArray<unknown>): LogicalFilterItem;
  isNotExactly(values: ReadonlyArray<unknown>): LogicalFilterItem;
  isEmpty(): QueryPredicateIR;
  isNotEmpty(): QueryPredicateIR;
};

export type ViewFieldProxy = Readonly<Record<string, LogicalViewFieldRef>>;

export type LogicalFieldTarget<F extends string = string> =
  | F
  | FieldRef<unknown>
  | LogicalViewFieldRef;

export type LogicalEntityTarget =
  | string
  | { readonly _kind?: 'Entity'; readonly name: string }
  | (() => { readonly name: string });

export type CurrencyFormattingOptions = {
  readonly symbol?: string;
  readonly precision?: number;
};

export type PercentFormattingOptions = {
  readonly precision?: number;
};

export type DecimalFormattingOptions = {
  readonly precision?: number;
};

export type DateFormattingOptions = {
  readonly date?: string;
  readonly time?: TimeFormatting;
  readonly timeZone?: string;
};

export type NumberFormattingSpec =
  | { readonly kind: 'currency'; readonly symbol: string; readonly precision: number }
  | { readonly kind: 'percent'; readonly precision: number }
  | { readonly kind: 'decimal'; readonly precision: number };

export type DateFormattingSpec = {
  readonly kind: 'date';
  readonly date: string;
  readonly time: TimeFormatting;
  readonly timeZone: string;
};

export type FieldFormattingSpec = NumberFormattingSpec | DateFormattingSpec;

export type CreatedTimeFieldOptions = {
  readonly formatting?: DateFormattingOptions;
};

export type LastModifiedTimeFieldOptions = {
  readonly formatting?: DateFormattingOptions;
  readonly trackedFields?: ReadonlyArray<LogicalFieldTarget>;
};

export type LastModifiedByFieldOptions = {
  readonly trackedFields?: ReadonlyArray<LogicalFieldTarget>;
};

export type NormalizedSystemFieldOptions = {
  readonly formatting?: DateFormattingSpec;
  readonly trackedFields?: ReadonlyArray<string>;
};

export type ButtonWorkflowSpec = {
  readonly id?: string;
  readonly name?: string;
  readonly isActive?: boolean;
};

export type ButtonConfirmSpec = {
  readonly title?: string;
  readonly description?: string;
  readonly confirmText?: string;
};

export type ButtonFieldSpec = {
  readonly label: string;
  readonly color?: FieldColorValue;
  readonly maxCount?: number;
  readonly resetCount?: boolean;
  readonly workflow?: ButtonWorkflowSpec | null;
  readonly confirm?: ButtonConfirmSpec | null;
};

export type FieldAiActionType =
  | 'summary'
  | 'translation'
  | 'improvement'
  | 'extraction'
  | 'classification'
  | 'tag'
  | 'customization'
  | 'imageGeneration'
  | 'imageCustomization'
  | 'rating';

export type AiImageQuality = 'low' | 'medium' | 'high';
export type AiImageResolution = '1K' | '2K' | '4K';
export type AiImageBackground = 'auto' | 'transparent' | 'opaque';

export type AiPromptFieldToken = {
  readonly __logicalField: string;
  toString(): string;
  [Symbol.toPrimitive](): string;
};

export type AiPromptFieldsProxy = Readonly<Record<string, AiPromptFieldToken>>;
export type AiPromptCallback = (f: AiPromptFieldsProxy) => string;
export type AiPromptTemplate = string | AiPromptCallback;

export type AiCommonOptions = {
  readonly modelKey: string;
  readonly isAutoFill?: boolean | null;
  readonly attachPrompt?: AiPromptTemplate;
};

export type AiSourceActionOptions = AiCommonOptions & {
  readonly source: LogicalFieldTarget;
};

export type AiTranslateOptions = AiSourceActionOptions & {
  readonly targetLanguage: string;
};

export type AiImageBaseOptions = AiCommonOptions & {
  readonly n?: number;
  readonly size?: string;
  readonly quality?: AiImageQuality;
  readonly aspectRatio?: string;
  readonly resolution?: AiImageResolution;
  readonly background?: AiImageBackground;
};

export type AiImageGenOptions =
  | (AiImageBaseOptions & { readonly source: LogicalFieldTarget; readonly prompt?: never })
  | (AiImageBaseOptions & { readonly prompt: AiPromptTemplate; readonly source?: never });

export type AiCustomOptions = AiImageBaseOptions & {
  readonly prompt: AiPromptTemplate;
  readonly onlyAllowConfiguredOptions?: boolean;
  readonly actionType?: 'customization' | 'imageCustomization';
};

type LogicalAiCommonConfig = {
  readonly modelKey: string;
  readonly isAutoFill?: boolean | null;
  readonly attachPrompt?: string;
};

export type LogicalFieldAiConfig =
  | (LogicalAiCommonConfig & {
      readonly type: 'summary' | 'improvement' | 'extraction' | 'classification' | 'tag' | 'rating';
      readonly sourceField: string;
    })
  | (LogicalAiCommonConfig & {
      readonly type: 'translation';
      readonly sourceField: string;
      readonly targetLanguage: string;
    })
  | (LogicalAiCommonConfig & {
      readonly type: 'customization';
      readonly prompt: string;
      readonly referencedFields: ReadonlyArray<string>;
      readonly onlyAllowConfiguredOptions?: boolean;
    })
  | (LogicalAiCommonConfig & {
      readonly type: 'imageGeneration';
      readonly sourceField: string;
      readonly n?: number;
      readonly size?: string;
      readonly quality?: AiImageQuality;
      readonly aspectRatio?: string;
      readonly resolution?: AiImageResolution;
      readonly background?: AiImageBackground;
    })
  | (LogicalAiCommonConfig & {
      readonly type: 'imageCustomization';
      readonly prompt: string;
      readonly referencedFields: ReadonlyArray<string>;
      readonly n?: number;
      readonly size?: string;
      readonly quality?: AiImageQuality;
      readonly aspectRatio?: string;
      readonly resolution?: AiImageResolution;
      readonly background?: AiImageBackground;
    });

export type LogicalFieldValueRef = {
  readonly _kind: 'LogicalFieldValueRef';
  readonly field: string;
  readonly entity?: string;
};

export type LogicalFilterItem<F extends string = string> = {
  readonly entity?: undefined;
  readonly field: LogicalFieldTarget<F>;
  readonly operator: FilterOp | string;
  readonly value?: unknown;
  readonly isSymbol?: boolean;
};

export type LogicalFilterPredicateRef = QueryPredicateIR & {
  readonly entity: string;
};

export type LogicalFilterGroup<F extends string = string> = {
  readonly conjunction: 'and' | 'or';
  readonly filterSet: ReadonlyArray<LogicalFilterEntry<F>>;
};

export type LogicalFilterEntry<F extends string = string> =
  | LogicalFilterItem<F>
  | LogicalFilterGroup<F>
  | LogicalFilterPredicateRef;

export type LogicalFilterSpec<F extends string = string> =
  | LogicalFilterPredicateRef
  | ReadonlyArray<LogicalFilterEntry<F>>
  | LogicalFilterGroup<F>;

export type NormalizedLogicalFilterItem = {
  readonly field: string;
  readonly operator: string;
  readonly value?: unknown;
  readonly isSymbol?: boolean;
};

export type NormalizedLogicalFilterGroup = {
  readonly conjunction: 'and' | 'or';
  readonly filterSet: ReadonlyArray<NormalizedLogicalFilterItem | NormalizedLogicalFilterGroup>;
};

export type LogicalConditionSort = {
  readonly field: LogicalFieldTarget;
  readonly order: 'asc' | 'desc';
};

export type NormalizedLogicalConditionSort = {
  readonly field: string;
  readonly order: 'asc' | 'desc';
};

export type LogicalFieldConditionSpec = {
  readonly filter: LogicalFilterSpec;
  readonly sort?: LogicalConditionSort;
  readonly limit?: number;
};

export type NormalizedLogicalCondition = {
  readonly filter: NormalizedLogicalFilterGroup;
  readonly sort?: NormalizedLogicalConditionSort;
  readonly limit?: number;
};

export type ConditionalRollupOptions = LogicalFieldConditionSpec & {
  readonly baseId?: string;
  readonly timeZone?: string;
  readonly formatting?: FieldFormattingSpec;
};

export type ConditionalLookupOptions = LogicalFieldConditionSpec & {
  readonly baseId?: string;
  readonly isUnique?: boolean;
  readonly formatting?: FieldFormattingSpec;
};

export type ComputedConditionalRollupDef<T = number> = {
  readonly _kind: 'ComputedConditionalRollup';
  readonly _type?: T;
  readonly targetEntity: string;
  readonly targetField: string;
  readonly expression: string;
  readonly condition: NormalizedLogicalCondition;
  readonly baseId?: string;
  readonly timeZone?: string;
  readonly formatting?: FieldFormattingSpec;
  readonly displayName?: string;
  pipe<A>(ab: (a: ComputedConditionalRollupDef<T>) => A): A;
  pipe<A, B>(ab: (a: ComputedConditionalRollupDef<T>) => A, bc: (b: A) => B): B;
  pipe<A, B, C>(ab: (a: ComputedConditionalRollupDef<T>) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  pipe<A, B, C, D>(
    ab: (a: ComputedConditionalRollupDef<T>) => A,
    bc: (b: A) => B,
    cd: (c: B) => C,
    de: (d: C) => D
  ): D;
  label(displayName: string): ComputedConditionalRollupDef<T>;
};

export type ComputedConditionalLookupDef<T = unknown> = {
  readonly _kind: 'ComputedConditionalLookup';
  readonly _type?: T;
  readonly targetEntity: string;
  readonly targetField: string;
  readonly condition: NormalizedLogicalCondition;
  readonly baseId?: string;
  readonly isUnique?: boolean;
  readonly formatting?: FieldFormattingSpec;
  readonly displayName?: string;
  pipe<A>(ab: (a: ComputedConditionalLookupDef<T>) => A): A;
  pipe<A, B>(ab: (a: ComputedConditionalLookupDef<T>) => A, bc: (b: A) => B): B;
  pipe<A, B, C>(ab: (a: ComputedConditionalLookupDef<T>) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  pipe<A, B, C, D>(
    ab: (a: ComputedConditionalLookupDef<T>) => A,
    bc: (b: A) => B,
    cd: (c: B) => C,
    de: (d: C) => D
  ): D;
  label(displayName: string): ComputedConditionalLookupDef<T>;
};

export type TeableExtendedFieldAnnotation = {
  readonly readOnlySystemField?: true;
  readonly systemFieldKind?: SystemFieldKind;
  readonly systemOptions?: NormalizedSystemFieldOptions;
  readonly button?: ButtonFieldSpec;
  readonly aiConfig?: LogicalFieldAiConfig;
  readonly formatting?: FieldFormattingSpec;
};

export type LogicalViewSortItem<F extends string = string> = {
  readonly field: LogicalFieldTarget<F>;
  readonly order: 'asc' | 'desc';
  readonly collation?: 'zh-pinyin';
};

export type NormalizedLogicalViewSortItem = {
  readonly field: string;
  readonly order: 'asc' | 'desc';
  readonly collation?: 'zh-pinyin';
};

export type NormalizedLogicalViewSort = {
  readonly sortObjs: ReadonlyArray<NormalizedLogicalViewSortItem>;
  readonly manualSort?: boolean;
};

export type LogicalViewFilterSpec<F extends string = string> =
  | LogicalFilterSpec<F>
  | ((f: ViewFieldProxy) => LogicalFilterSpec<F>);

export type LogicalViewSortBase<F extends string = string> =
  | ReadonlyArray<LogicalViewSortItem<F>>
  | {
      readonly sortObjs: ReadonlyArray<LogicalViewSortItem<F>>;
      readonly manualSort?: boolean;
    };

export type LogicalViewSortSpec<F extends string = string> =
  | LogicalViewSortBase<F>
  | ((f: ViewFieldProxy) => LogicalViewSortBase<F>);

export type LogicalViewGroupItem<F extends string = string> = {
  readonly field: LogicalFieldTarget<F>;
  readonly order: 'asc' | 'desc';
};

export type LogicalViewGroupSpec<F extends string = string> =
  | ReadonlyArray<LogicalViewGroupItem<F>>
  | ((f: ViewFieldProxy) => ReadonlyArray<LogicalViewGroupItem<F>>);

export type LogicalViewHiddenFieldsSpec<F extends string = string> =
  | ReadonlyArray<LogicalFieldTarget<F>>
  | ((f: ViewFieldProxy) => ReadonlyArray<LogicalFieldTarget<F>>);

export type NormalizedLogicalViewGroupItem = {
  readonly field: string;
  readonly order: 'asc' | 'desc';
};

export type ViewShareSpec = {
  readonly enabled: boolean;
  readonly allowCopy?: boolean;
  readonly requireLogin?: boolean;
  readonly includeHiddenField?: boolean;
  readonly includeRecords?: boolean;
  readonly allowEdit?: boolean;
  readonly password?: string;
};

export type RichViewSharedOptions<F extends string = string> = {
  readonly filter?: LogicalViewFilterSpec<F>;
  readonly sort?: LogicalViewSortSpec<F>;
  readonly group?: LogicalViewGroupSpec<F>;
  readonly hiddenFields?: LogicalViewHiddenFieldsSpec<F>;
  readonly description?: string;
  readonly isLocked?: boolean;
  readonly share?: ViewShareSpec;
};

export type GridRowHeightLevel = 'short' | 'medium' | 'tall' | 'extraTall';

export type GridViewSpec<F extends string = string> = RichViewSharedOptions<F> & {
  readonly rowHeight?: GridRowHeightLevel;
  readonly fieldNameDisplayLines?: number;
  readonly frozenField?: LogicalFieldTarget<F>;
};

export type KanbanViewSpec<F extends string = string> = RichViewSharedOptions<F> & {
  readonly groupBy?: LogicalFieldTarget<F>;
  readonly stackField?: LogicalFieldTarget<F>;
  readonly coverField?: LogicalFieldTarget<F> | null;
  readonly isCoverFit?: boolean;
  readonly isFieldNameHidden?: boolean;
  readonly isEmptyStackHidden?: boolean;
};

export type CalendarColorConfigSpec<F extends string = string> =
  | { readonly type: 'field'; readonly field: LogicalFieldTarget<F> }
  | { readonly type: 'custom'; readonly color: FieldColorValue };

export type CalendarViewSpec<F extends string = string> = RichViewSharedOptions<F> & {
  readonly startDateField: LogicalFieldTarget<F>;
  readonly endDateField?: LogicalFieldTarget<F> | null;
  readonly titleField?: LogicalFieldTarget<F> | null;
  readonly colorConfig?: CalendarColorConfigSpec<F> | null;
};

export type GalleryViewSpec<F extends string = string> = RichViewSharedOptions<F> & {
  readonly coverField?: LogicalFieldTarget<F> | null;
  readonly isCoverFit?: boolean;
  readonly isFieldNameHidden?: boolean;
};

export type FormViewSpec<F extends string = string> = RichViewSharedOptions<F> & {
  readonly title?: string;
  readonly submitLabel?: string;
  readonly coverUrl?: string;
  readonly logoUrl?: string;
};

export type NormalizedRichViewBase<RefFields extends string = string> = {
  readonly _kind: 'RichView';
  readonly __viewRefFields?: RefFields;
  readonly type: TeableViewKind;
  readonly description?: string;
  readonly isLocked?: boolean;
  readonly filter?: NormalizedLogicalFilterGroup;
  readonly sort?: NormalizedLogicalViewSort;
  readonly group?: ReadonlyArray<NormalizedLogicalViewGroupItem>;
  readonly hiddenFields?: ReadonlyArray<string>;
  readonly share?: ViewShareSpec;
};

export type GridRichViewDef<RefFields extends string = string> =
  NormalizedRichViewBase<RefFields> & {
    readonly type: 'grid';
    readonly gridOptions?: {
      readonly rowHeight?: GridRowHeightLevel;
      readonly fieldNameDisplayLines?: number;
      readonly frozenField?: string;
    };
  };

export type KanbanRichViewDef<RefFields extends string = string> =
  NormalizedRichViewBase<RefFields> & {
    readonly type: 'kanban';
    readonly groupBy?: string;
    readonly kanbanOptions?: {
      readonly stackField?: string;
      readonly coverField?: string | null;
      readonly isCoverFit?: boolean;
      readonly isFieldNameHidden?: boolean;
      readonly isEmptyStackHidden?: boolean;
    };
  };

export type CalendarRichViewDef<RefFields extends string = string> =
  NormalizedRichViewBase<RefFields> & {
    readonly type: 'calendar';
    readonly calendarOptions: {
      readonly startDateField: string;
      readonly endDateField?: string | null;
      readonly titleField?: string | null;
      readonly colorConfig?:
        | { readonly type: 'field'; readonly field: string }
        | { readonly type: 'custom'; readonly color: FieldColorValue }
        | null;
    };
  };

export type GalleryRichViewDef<RefFields extends string = string> =
  NormalizedRichViewBase<RefFields> & {
    readonly type: 'gallery';
    readonly galleryOptions?: {
      readonly coverField?: string | null;
      readonly isCoverFit?: boolean;
      readonly isFieldNameHidden?: boolean;
    };
  };

export type FormRichViewDef<RefFields extends string = string> =
  NormalizedRichViewBase<RefFields> & {
    readonly type: 'form';
    readonly title?: string;
    readonly formOptions?: {
      readonly submitLabel?: string;
      readonly coverUrl?: string;
      readonly logoUrl?: string;
    };
  };

export type RichViewDef<RefFields extends string = string> =
  | GridRichViewDef<RefFields>
  | KanbanRichViewDef<RefFields>
  | CalendarRichViewDef<RefFields>
  | GalleryRichViewDef<RefFields>
  | FormRichViewDef<RefFields>;

const DEFAULT_DATE_FORMAT = 'YYYY-MM-DD';
const DEFAULT_TIME_FORMAT: TimeFormatting = 'None';
const DEFAULT_TIME_ZONE = 'UTC';
const DEFAULT_CURRENCY_SYMBOL = '$';
const DEFAULT_NUMBER_PRECISION = 2;

function isFieldRefObject(value: unknown): value is FieldRef<unknown> | LogicalViewFieldRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__entity' in value &&
    typeof value.__entity === 'string' &&
    '__field' in value &&
    typeof value.__field === 'string'
  );
}

export function resolveLogicalFieldName(field: LogicalFieldTarget): string {
  const name = typeof field === 'string' ? field.trim() : field.__field.trim();
  if (!name) {
    throw new DomainCompileError([
      {
        code: 'INVALID_LOGICAL_FIELD_NAME',
        path: 'extendedFields',
        message: 'Logical field name must be a non-empty string',
      },
    ]);
  }
  return name;
}

export function resolveLogicalEntityName(target: LogicalEntityTarget): string {
  const raw =
    typeof target === 'string'
      ? target
      : typeof target === 'function'
        ? target().name
        : target.name;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DomainCompileError([
      {
        code: 'INVALID_ENTITY_TARGET',
        path: 'extendedFields',
        message: 'Target entity name must be a non-empty string',
      },
    ]);
  }
  return trimmed;
}

function assertValidPrecision(precision: number, kind: string): number {
  if (!Number.isInteger(precision) || precision < 0 || precision > 5) {
    throw new DomainCompileError([
      {
        code: 'INVALID_FORMAT_PRECISION',
        path: `TeableFormat.${kind}`,
        message: `TeableFormat.${kind} precision must be an integer between 0 and 5, received ${String(precision)}`,
      },
    ]);
  }
  return precision;
}

export function normalizeDateFormatting(input?: DateFormattingOptions): DateFormattingSpec {
  const date = input?.date ?? DEFAULT_DATE_FORMAT;
  const time = input?.time ?? DEFAULT_TIME_FORMAT;
  const timeZone = input?.timeZone ?? DEFAULT_TIME_ZONE;
  if (!date.trim()) {
    throw new DomainCompileError([
      {
        code: 'INVALID_DATE_FORMAT',
        path: 'TeableFormat.date',
        message: 'Date formatting pattern must be non-empty',
      },
    ]);
  }
  if (time !== 'HH:mm' && time !== 'hh:mm A' && time !== 'None') {
    throw new DomainCompileError([
      {
        code: 'INVALID_TIME_FORMAT',
        path: 'TeableFormat.date',
        message: `Invalid time formatting '${String(time)}'`,
      },
    ]);
  }
  if (!timeZone.trim()) {
    throw new DomainCompileError([
      {
        code: 'INVALID_TIME_ZONE',
        path: 'TeableFormat.date',
        message: 'Date formatting timeZone must be non-empty',
      },
    ]);
  }
  return { kind: 'date', date, time, timeZone };
}

function isTeableExtendedFieldAnnotation(value: unknown): value is TeableExtendedFieldAnnotation {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOwnExtendedAnnotation(
  obj: object | undefined
): TeableExtendedFieldAnnotation | undefined {
  if (!obj) return undefined;
  const raw = Object.getOwnPropertyDescriptor(obj, TEABLE_EXTENDED_FIELD_ANNOTATION)?.value;
  return isTeableExtendedFieldAnnotation(raw) ? raw : undefined;
}

function isNullishAstNode(node: SchemaAST.AST): boolean {
  return (
    node._tag === 'Undefined' ||
    node._tag === 'Null' ||
    (node._tag === 'Literal' && node.literal === null)
  );
}

function readNodeExtendedAnnotation(
  node: SchemaAST.AST,
  current: TeableExtendedFieldAnnotation | undefined
): TeableExtendedFieldAnnotation | undefined {
  let merged = current;
  for (const map of [node.annotations, node.context?.annotations]) {
    const ann = readOwnExtendedAnnotation(map);
    if (ann) {
      merged = merged ? { ...ann, ...merged } : { ...ann };
    }
  }
  return merged;
}

function unwrapSingleNonNullishUnion(node: SchemaAST.AST): SchemaAST.AST | undefined {
  if (node._tag !== 'Union') return undefined;
  const nonNullish = node.types.filter((t) => !isNullishAstNode(t));
  return nonNullish.length === 1 ? nonNullish[0] : undefined;
}

function extractExtendedAnnotationFromAst(
  startNode: SchemaAST.AST
): TeableExtendedFieldAnnotation | undefined {
  let node: SchemaAST.AST | undefined = startNode;
  let merged: TeableExtendedFieldAnnotation | undefined;

  for (let guard = 0; guard < 16 && node; guard += 1) {
    merged = readNodeExtendedAnnotation(node, merged);
    node = unwrapSingleNonNullishUnion(node);
  }
  return merged;
}

export function readExtendedFieldAnnotation(
  schemaOrAst: unknown
): TeableExtendedFieldAnnotation | undefined {
  if (Schema.isSchema(schemaOrAst)) {
    const resolved = SchemaAST.resolve(schemaOrAst.ast);
    const direct = readOwnExtendedAnnotation(resolved);
    const walked = extractExtendedAnnotationFromAst(schemaOrAst.ast);
    if (direct && walked) return { ...walked, ...direct };
    return direct ?? walked;
  }
  if (SchemaAST.isAST(schemaOrAst)) {
    return extractExtendedAnnotationFromAst(schemaOrAst);
  }
  return undefined;
}

function applyExtendedAnnotation<T extends Schema.Top>(
  schema: T,
  patch: TeableExtendedFieldAnnotation
): T['Rebuild'] {
  const existing = readExtendedFieldAnnotation(schema) ?? {};
  return schema.annotate({
    [TEABLE_EXTENDED_FIELD_ANNOTATION]: { ...existing, ...patch },
  });
}

function normalizeTrackedFields(
  fields: ReadonlyArray<LogicalFieldTarget> | undefined
): ReadonlyArray<string> | undefined {
  if (!fields || fields.length === 0) return undefined;
  return fields.map(resolveLogicalFieldName);
}

// ---------------------------------------------------------------------------
// 1. System Read-Only Fields
// ---------------------------------------------------------------------------

const READ_ONLY_FIELD_BRAND: unique symbol = Symbol.for('@teable/v2-domain/read-only-field-brand');

export type ReadOnlyFieldSchema<S> = S & {
  readonly [READ_ONLY_FIELD_BRAND]: true;
};

export type IsReadOnlyFieldSchema<S> = S extends { readonly [READ_ONLY_FIELD_BRAND]: true }
  ? true
  : false;

export type PreserveReadOnlyFieldSchema<Input, Rebuilt> =
  IsReadOnlyFieldSchema<Input> extends true ? ReadOnlyFieldSchema<Rebuilt> : Rebuilt;

const READ_ONLY_FIELD_MARKER: { readonly [READ_ONLY_FIELD_BRAND]: true } = {
  [READ_ONLY_FIELD_BRAND]: true,
};

export function isReadOnlyFieldBrandSchema(schema: object): boolean {
  return READ_ONLY_FIELD_BRAND in schema;
}

export function brandReadOnlyField<S extends object>(schema: S): ReadOnlyFieldSchema<S> {
  return Object.assign(schema, READ_ONLY_FIELD_MARKER);
}

export function createdTime(
  opts?: CreatedTimeFieldOptions
): ReadOnlyFieldSchema<Schema.Codec<string>> {
  const systemOptions: NormalizedSystemFieldOptions | undefined = opts?.formatting
    ? { formatting: normalizeDateFormatting(opts.formatting) }
    : undefined;
  return brandReadOnlyField(
    applyExtendedAnnotation(Schema.String, {
      readOnlySystemField: true,
      systemFieldKind: 'createdTime',
      ...(systemOptions ? { systemOptions } : {}),
    })
  );
}

export function lastModifiedTime(
  opts?: LastModifiedTimeFieldOptions
): ReadOnlyFieldSchema<Schema.Codec<string>> {
  const formatting = opts?.formatting ? normalizeDateFormatting(opts.formatting) : undefined;
  const trackedFields = normalizeTrackedFields(opts?.trackedFields);
  const systemOptions: NormalizedSystemFieldOptions | undefined =
    formatting || trackedFields
      ? {
          ...(formatting ? { formatting } : {}),
          ...(trackedFields ? { trackedFields } : {}),
        }
      : undefined;
  return brandReadOnlyField(
    applyExtendedAnnotation(Schema.String, {
      readOnlySystemField: true,
      systemFieldKind: 'lastModifiedTime',
      ...(systemOptions ? { systemOptions } : {}),
    })
  );
}

export function createdBy(): ReadOnlyFieldSchema<Schema.Codec<string>> {
  return brandReadOnlyField(
    applyExtendedAnnotation(Schema.String, {
      readOnlySystemField: true,
      systemFieldKind: 'createdBy',
    })
  );
}

export function lastModifiedBy(
  opts?: LastModifiedByFieldOptions
): ReadOnlyFieldSchema<Schema.Codec<string>> {
  const trackedFields = normalizeTrackedFields(opts?.trackedFields);
  return brandReadOnlyField(
    applyExtendedAnnotation(Schema.String, {
      readOnlySystemField: true,
      systemFieldKind: 'lastModifiedBy',
      ...(trackedFields ? { systemOptions: { trackedFields } } : {}),
    })
  );
}

export function autoNumber(): ReadOnlyFieldSchema<Schema.Codec<number>> {
  return brandReadOnlyField(
    applyExtendedAnnotation(Schema.Number, {
      readOnlySystemField: true,
      systemFieldKind: 'autoNumber',
    })
  );
}

export function isSystemFieldKind(kind: string): kind is SystemFieldKind {
  return (
    kind === 'createdTime' ||
    kind === 'lastModifiedTime' ||
    kind === 'createdBy' ||
    kind === 'lastModifiedBy' ||
    kind === 'autoNumber'
  );
}

export function isReadOnlySystemFieldSchema(schema: unknown): boolean {
  const ann = readExtendedFieldAnnotation(schema);
  return ann?.readOnlySystemField === true && ann.systemFieldKind !== undefined;
}

export function getSystemFieldKind(schema: unknown): SystemFieldKind | undefined {
  const ann = readExtendedFieldAnnotation(schema);
  return ann?.readOnlySystemField === true ? ann.systemFieldKind : undefined;
}

export function isNonWritableFieldKind(kind: string): boolean {
  return NON_WRITABLE_FIELD_KINDS.has(kind);
}

export function isReadOnlySystemFieldIR(field: {
  readonly type: string;
  readonly readOnlySystemField?: boolean;
}): boolean {
  return field.readOnlySystemField === true || isSystemFieldKind(field.type);
}

export function isWritableFieldIR(field: {
  readonly type: string;
  readonly readOnlySystemField?: boolean;
}): boolean {
  return !isReadOnlySystemFieldIR(field) && !isNonWritableFieldKind(field.type);
}

export function filterWritableFields<
  T extends { readonly type: string; readonly readOnlySystemField?: boolean },
>(fields: ReadonlyArray<T>): ReadonlyArray<T> {
  return fields.filter(isWritableFieldIR);
}

// ---------------------------------------------------------------------------
// 2. Button Field
// ---------------------------------------------------------------------------

export function button(spec: ButtonFieldSpec): ReadOnlyFieldSchema<Schema.Codec<unknown>> {
  if (!spec.label || !spec.label.trim()) {
    throw new DomainCompileError([
      {
        code: 'INVALID_BUTTON_SPEC',
        path: 'button',
        message: 'button() requires a non-empty label',
      },
    ]);
  }
  if (spec.maxCount !== undefined && (!Number.isFinite(spec.maxCount) || spec.maxCount < 0)) {
    throw new DomainCompileError([
      {
        code: 'INVALID_BUTTON_SPEC',
        path: 'button',
        message: `button() maxCount must be a non-negative number, got ${spec.maxCount}`,
      },
    ]);
  }
  return brandReadOnlyField(
    applyExtendedAnnotation(Schema.Unknown, {
      button: {
        label: spec.label,
        ...(spec.color !== undefined ? { color: spec.color } : {}),
        ...(spec.maxCount !== undefined ? { maxCount: spec.maxCount } : {}),
        ...(spec.resetCount !== undefined ? { resetCount: spec.resetCount } : {}),
        ...(spec.workflow !== undefined ? { workflow: spec.workflow } : {}),
        ...(spec.confirm !== undefined ? { confirm: spec.confirm } : {}),
      },
    })
  );
}

export function isButtonFieldSchema(schema: unknown): boolean {
  return readExtendedFieldAnnotation(schema)?.button !== undefined;
}

export function getButtonFieldConfig(schema: unknown): ButtonFieldSpec | undefined {
  return readExtendedFieldAnnotation(schema)?.button;
}

// ---------------------------------------------------------------------------
// 3. Conditional Computed Fields (conditionalRollup & conditionalLookup)
// ---------------------------------------------------------------------------

export function hostFieldRef(
  field: LogicalFieldTarget,
  entity?: LogicalEntityTarget
): LogicalFieldValueRef {
  return {
    _kind: 'LogicalFieldValueRef',
    field: resolveLogicalFieldName(field),
    ...(entity !== undefined ? { entity: resolveLogicalEntityName(entity) } : {}),
  };
}

export function isLogicalFieldValueRef(value: unknown): value is LogicalFieldValueRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'LogicalFieldValueRef' &&
    'field' in value &&
    typeof value.field === 'string'
  );
}

function isLogicalFilterGroup(entry: unknown): entry is LogicalFilterGroup {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'conjunction' in entry &&
    (entry.conjunction === 'and' || entry.conjunction === 'or') &&
    'filterSet' in entry &&
    Array.isArray(entry.filterSet)
  );
}

function isQueryPredicateIR(entry: unknown): entry is QueryPredicateIR {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'entity' in entry &&
    typeof entry.entity === 'string' &&
    'field' in entry &&
    typeof entry.field === 'string' &&
    'operator' in entry &&
    typeof entry.operator === 'string'
  );
}

function normalizeFilterEntryValue(value: unknown): unknown {
  return isFieldRefObject(value) ? hostFieldRef(value) : value;
}

function normalizeFilterEntry(
  entry: LogicalFilterEntry
): NormalizedLogicalFilterItem | NormalizedLogicalFilterGroup {
  if (isLogicalFilterGroup(entry)) {
    return {
      conjunction: entry.conjunction,
      filterSet: entry.filterSet.map(normalizeFilterEntry),
    };
  }
  if (isQueryPredicateIR(entry)) {
    const value = entry.value !== undefined ? normalizeFilterEntryValue(entry.value) : undefined;
    return {
      field: resolveLogicalFieldName(entry.field),
      operator: entry.operator,
      ...(value !== undefined ? { value } : {}),
    };
  }
  const value = entry.value !== undefined ? normalizeFilterEntryValue(entry.value) : undefined;
  return {
    field: resolveLogicalFieldName(entry.field),
    operator: entry.operator,
    ...(value !== undefined ? { value } : {}),
    ...(entry.isSymbol !== undefined ? { isSymbol: entry.isSymbol } : {}),
  };
}

export function normalizeLogicalFilter(filter: LogicalFilterSpec): NormalizedLogicalFilterGroup {
  if (isLogicalFilterGroup(filter)) {
    return {
      conjunction: filter.conjunction,
      filterSet: filter.filterSet.map(normalizeFilterEntry),
    };
  }
  const entries = Array.isArray(filter) ? filter : [filter];
  return {
    conjunction: 'and',
    filterSet: entries.map(normalizeFilterEntry),
  };
}

function countLogicalFilterItems(group: NormalizedLogicalFilterGroup): number {
  let count = 0;
  for (const item of group.filterSet) {
    count += 'filterSet' in item ? countLogicalFilterItems(item) : 1;
  }
  return count;
}

export function extractLogicalFilterFieldNames(
  filter: NormalizedLogicalFilterGroup
): ReadonlyArray<string> {
  const fields: string[] = [];
  const visit = (node: NormalizedLogicalFilterGroup | NormalizedLogicalFilterItem): void => {
    if ('filterSet' in node) {
      for (const child of node.filterSet) visit(child);
      return;
    }
    if (!fields.includes(node.field)) {
      fields.push(node.field);
    }
  };
  visit(filter);
  return fields;
}

export function normalizeLogicalCondition(
  spec: LogicalFieldConditionSpec
): NormalizedLogicalCondition {
  const filter = normalizeLogicalFilter(spec.filter);
  if (countLogicalFilterItems(filter) === 0) {
    throw new DomainCompileError([
      {
        code: 'INVALID_CONDITIONAL_FILTER',
        path: 'conditionalField.condition.filter',
        message: 'Conditional field condition.filter must contain at least one filter item',
      },
    ]);
  }
  if (spec.limit !== undefined && (!Number.isInteger(spec.limit) || spec.limit <= 0)) {
    throw new DomainCompileError([
      {
        code: 'INVALID_CONDITIONAL_LIMIT',
        path: 'conditionalField.condition.limit',
        message: `Conditional field limit must be a positive integer, got ${spec.limit}`,
      },
    ]);
  }
  return {
    filter,
    ...(spec.sort
      ? {
          sort: {
            field: resolveLogicalFieldName(spec.sort.field),
            order: spec.sort.order,
          },
        }
      : {}),
    ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
  };
}

function normalizeConditionalRollupExpression(expression: string): string {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new DomainCompileError([
      {
        code: 'INVALID_CONDITIONAL_ROLLUP_EXPRESSION',
        path: 'conditionalRollup',
        message: 'conditionalRollup expression must be a non-empty string',
      },
    ]);
  }
  const normalizedName = trimmed === 'avg' ? 'average' : trimmed;
  if (normalizedName === 'avg({values})') return 'average({values})';
  return normalizedName.includes('(') ? normalizedName : `${normalizedName}({values})`;
}

function makeExtendedPipeMethod<Self>(getTarget: () => Self): ComputedPipe<Self>['pipe'] {
  function pipeImpl<A>(ab: (a: Self) => A): A;
  function pipeImpl<A, B>(ab: (a: Self) => A, bc: (b: A) => B): B;
  function pipeImpl<A, B, C>(ab: (a: Self) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  function pipeImpl<A, B, C, D>(
    ab: (a: Self) => A,
    bc: (b: A) => B,
    cd: (c: B) => C,
    de: (d: C) => D
  ): D;
  function pipeImpl<A, B = A, C = B, D = C>(
    ab: (a: Self) => A,
    bc?: (b: A) => B,
    cd?: (c: B) => C,
    de?: (d: C) => D
  ): A | B | C | D {
    const r1 = ab(getTarget());
    if (!bc) return r1;
    const r2 = bc(r1);
    if (!cd) return r2;
    const r3 = cd(r2);
    if (!de) return r3;
    return de(r3);
  }
  return pipeImpl;
}

function makeComputedConditionalRollupDef<T = number>(
  spec: Omit<ComputedConditionalRollupDef<T>, '_kind' | 'label' | 'pipe'>
): ComputedConditionalRollupDef<T> {
  const def: ComputedConditionalRollupDef<T> = {
    _kind: 'ComputedConditionalRollup',
    ...spec,
    label: (displayName: string) => makeComputedConditionalRollupDef<T>({ ...spec, displayName }),
    pipe: makeExtendedPipeMethod(() => def),
  };
  return def;
}

function makeComputedConditionalLookupDef<T = unknown>(
  spec: Omit<ComputedConditionalLookupDef<T>, '_kind' | 'label' | 'pipe'>
): ComputedConditionalLookupDef<T> {
  const def: ComputedConditionalLookupDef<T> = {
    _kind: 'ComputedConditionalLookup',
    ...spec,
    label: (displayName: string) => makeComputedConditionalLookupDef<T>({ ...spec, displayName }),
    pipe: makeExtendedPipeMethod(() => def),
  };
  return def;
}

export function conditionalRollup(
  targetEntity: LogicalEntityTarget,
  targetField: LogicalFieldTarget,
  expression: RollupExpressionInput,
  options: ConditionalRollupOptions
): ComputedConditionalRollupDef<number> {
  return makeComputedConditionalRollupDef<number>({
    targetEntity: resolveLogicalEntityName(targetEntity),
    targetField: resolveLogicalFieldName(targetField),
    expression: normalizeConditionalRollupExpression(expression),
    condition: normalizeLogicalCondition(options),
    ...(options.baseId !== undefined ? { baseId: options.baseId } : {}),
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    ...(options.formatting !== undefined ? { formatting: options.formatting } : {}),
  });
}

export function conditionalLookup<T = unknown>(
  targetEntity: LogicalEntityTarget,
  targetField: LogicalFieldTarget,
  options: ConditionalLookupOptions
): ComputedConditionalLookupDef<T> {
  return makeComputedConditionalLookupDef<T>({
    targetEntity: resolveLogicalEntityName(targetEntity),
    targetField: resolveLogicalFieldName(targetField),
    condition: normalizeLogicalCondition(options),
    ...(options.baseId !== undefined ? { baseId: options.baseId } : {}),
    ...(options.isUnique !== undefined ? { isUnique: options.isUnique } : {}),
    ...(options.formatting !== undefined ? { formatting: options.formatting } : {}),
  });
}

export function isComputedConditionalRollupDef(
  value: unknown
): value is ComputedConditionalRollupDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'ComputedConditionalRollup'
  );
}

export function isComputedConditionalLookupDef(
  value: unknown
): value is ComputedConditionalLookupDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'ComputedConditionalLookup'
  );
}

// ---------------------------------------------------------------------------
// 4. AI Auto-Fill Field Decorators (TeableAi)
// ---------------------------------------------------------------------------

function createAiPromptProxy(): AiPromptFieldsProxy {
  const target: Record<string, AiPromptFieldToken> = {};
  return new Proxy(target, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      const token: AiPromptFieldToken = {
        __logicalField: prop,
        toString: () => `{${prop}}`,
        [Symbol.toPrimitive]: () => `{${prop}}`,
      };
      return token;
    },
  });
}

export function aiPrompt(
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<FieldRef<unknown> | AiPromptFieldToken | string | number | boolean>
): string {
  let out = '';
  for (let i = 0; i < strings.length; i += 1) {
    out += strings[i] ?? '';
    if (i < values.length) {
      const val = values[i];
      if (isFieldRefObject(val)) {
        out += `{${val.__field}}`;
      } else {
        out += String(val);
      }
    }
  }
  return out;
}

export function resolveAiPromptInput(input: AiPromptTemplate): string {
  const rendered = typeof input === 'function' ? input(createAiPromptProxy()) : input;
  if (!rendered.trim()) {
    throw new DomainCompileError([
      {
        code: 'INVALID_AI_PROMPT',
        path: 'TeableAi.prompt',
        message: 'TeableAi prompt must be a non-empty string',
      },
    ]);
  }
  return rendered;
}

export function extractAiPromptFieldRefs(template: string): ReadonlyArray<string> {
  const refs: string[] = [];
  const regex = /\{([^{}]+)\}/g;
  let match = regex.exec(template);
  while (match !== null) {
    const key = match[1]?.trim();
    if (key && !refs.includes(key)) {
      refs.push(key);
    }
    match = regex.exec(template);
  }
  return refs;
}

function buildCommonAiFields(opts: AiCommonOptions): LogicalAiCommonConfig {
  if (!opts.modelKey || !opts.modelKey.trim()) {
    throw new DomainCompileError([
      {
        code: 'INVALID_AI_MODEL_KEY',
        path: 'TeableAi',
        message: 'TeableAi requires a non-empty modelKey',
      },
    ]);
  }
  const attachPrompt =
    opts.attachPrompt !== undefined ? resolveAiPromptInput(opts.attachPrompt) : undefined;
  return {
    modelKey: opts.modelKey,
    ...(opts.isAutoFill !== undefined ? { isAutoFill: opts.isAutoFill } : {}),
    ...(attachPrompt !== undefined ? { attachPrompt } : {}),
  };
}

function attachAiConfig(
  config: LogicalFieldAiConfig
): <T extends Schema.Top>(schema: T) => T['Rebuild'] {
  return <T extends Schema.Top>(schema: T): T['Rebuild'] =>
    applyExtendedAnnotation(schema, { aiConfig: config });
}

function normalizeSourceActionArgs(
  sourceOrOpts: LogicalFieldTarget | AiSourceActionOptions,
  maybeOpts?: AiCommonOptions
): AiSourceActionOptions {
  if (typeof sourceOrOpts === 'string' || isFieldRefObject(sourceOrOpts)) {
    if (!maybeOpts) {
      throw new DomainCompileError([
        {
          code: 'INVALID_AI_ACTION_OPTIONS',
          path: 'TeableAi',
          message: 'TeableAi action requires options with modelKey when passing a source field',
        },
      ]);
    }
    return { ...maybeOpts, source: sourceOrOpts };
  }
  return sourceOrOpts;
}

function makeSourceAiDecorator(
  type: 'summary' | 'improvement' | 'extraction' | 'classification' | 'tag' | 'rating'
) {
  function decorator(
    opts: AiSourceActionOptions
  ): <T extends Schema.Top>(schema: T) => T['Rebuild'];
  function decorator(
    source: LogicalFieldTarget,
    opts: AiCommonOptions
  ): <T extends Schema.Top>(schema: T) => T['Rebuild'];
  function decorator(
    sourceOrOpts: LogicalFieldTarget | AiSourceActionOptions,
    maybeOpts?: AiCommonOptions
  ): <T extends Schema.Top>(schema: T) => T['Rebuild'] {
    const opts = normalizeSourceActionArgs(sourceOrOpts, maybeOpts);
    return attachAiConfig({
      type,
      ...buildCommonAiFields(opts),
      sourceField: resolveLogicalFieldName(opts.source),
    });
  }
  return decorator;
}

const IMAGE_SIZE_REGEX = /^\d+x\d+$/;
const IMAGE_ASPECT_RATIO_REGEX = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;

function extractValidatedImageOptions(opts: AiImageBaseOptions): {
  readonly n?: number;
  readonly size?: string;
  readonly quality?: AiImageQuality;
  readonly aspectRatio?: string;
  readonly resolution?: AiImageResolution;
  readonly background?: AiImageBackground;
} {
  if (opts.n !== undefined && (!Number.isInteger(opts.n) || opts.n < 1 || opts.n > 10)) {
    throw new DomainCompileError([
      {
        code: 'INVALID_AI_IMAGE_COUNT',
        path: 'TeableAi.imageGen',
        message: `TeableAi image option 'n' must be an integer between 1 and 10, got ${opts.n}`,
      },
    ]);
  }
  if (opts.size !== undefined && !IMAGE_SIZE_REGEX.test(opts.size)) {
    throw new DomainCompileError([
      {
        code: 'INVALID_AI_IMAGE_SIZE',
        path: 'TeableAi.imageGen',
        message: `TeableAi image option 'size' must match "widthxheight", got '${opts.size}'`,
      },
    ]);
  }
  if (opts.aspectRatio !== undefined && !IMAGE_ASPECT_RATIO_REGEX.test(opts.aspectRatio)) {
    throw new DomainCompileError([
      {
        code: 'INVALID_AI_IMAGE_ASPECT_RATIO',
        path: 'TeableAi.imageGen',
        message: `TeableAi image option 'aspectRatio' must match "width:height", got '${opts.aspectRatio}'`,
      },
    ]);
  }
  return {
    ...(opts.n !== undefined ? { n: opts.n } : {}),
    ...(opts.size !== undefined ? { size: opts.size } : {}),
    ...(opts.quality !== undefined ? { quality: opts.quality } : {}),
    ...(opts.aspectRatio !== undefined ? { aspectRatio: opts.aspectRatio } : {}),
    ...(opts.resolution !== undefined ? { resolution: opts.resolution } : {}),
    ...(opts.background !== undefined ? { background: opts.background } : {}),
  };
}

function translateAi(opts: AiTranslateOptions): <T extends Schema.Top>(schema: T) => T['Rebuild'];
function translateAi(
  source: LogicalFieldTarget,
  opts: AiCommonOptions & { readonly targetLanguage: string }
): <T extends Schema.Top>(schema: T) => T['Rebuild'];
function translateAi(
  sourceOrOpts: LogicalFieldTarget | AiTranslateOptions,
  maybeOpts?: AiCommonOptions & { readonly targetLanguage: string }
): <T extends Schema.Top>(schema: T) => T['Rebuild'] {
  const opts: AiTranslateOptions =
    typeof sourceOrOpts === 'string' || isFieldRefObject(sourceOrOpts)
      ? (() => {
          if (!maybeOpts) {
            throw new DomainCompileError([
              {
                code: 'INVALID_AI_TRANSLATE_OPTIONS',
                path: 'TeableAi.translate',
                message: 'TeableAi.translate requires options with modelKey and targetLanguage',
              },
            ]);
          }
          return { ...maybeOpts, source: sourceOrOpts };
        })()
      : sourceOrOpts;
  if (!opts.targetLanguage || !opts.targetLanguage.trim()) {
    throw new DomainCompileError([
      {
        code: 'INVALID_AI_TARGET_LANGUAGE',
        path: 'TeableAi.translate',
        message: 'TeableAi.translate requires a non-empty targetLanguage',
      },
    ]);
  }
  return attachAiConfig({
    type: 'translation',
    ...buildCommonAiFields(opts),
    sourceField: resolveLogicalFieldName(opts.source),
    targetLanguage: opts.targetLanguage,
  });
}

function imageGenAi(opts: AiImageGenOptions): <T extends Schema.Top>(schema: T) => T['Rebuild'] {
  const common = buildCommonAiFields(opts);
  const imageOpts = extractValidatedImageOptions(opts);
  if ('prompt' in opts && opts.prompt !== undefined) {
    const prompt = resolveAiPromptInput(opts.prompt);
    return attachAiConfig({
      type: 'imageCustomization',
      ...common,
      ...imageOpts,
      prompt,
      referencedFields: extractAiPromptFieldRefs(prompt),
    });
  }
  return attachAiConfig({
    type: 'imageGeneration',
    ...common,
    ...imageOpts,
    sourceField: resolveLogicalFieldName(opts.source),
  });
}

function customAi(opts: AiCustomOptions): <T extends Schema.Top>(schema: T) => T['Rebuild'] {
  const common = buildCommonAiFields(opts);
  const prompt = resolveAiPromptInput(opts.prompt);
  const referencedFields = extractAiPromptFieldRefs(prompt);
  const isImageCustom =
    opts.actionType === 'imageCustomization' ||
    opts.n !== undefined ||
    opts.size !== undefined ||
    opts.quality !== undefined ||
    opts.aspectRatio !== undefined ||
    opts.resolution !== undefined ||
    opts.background !== undefined;
  if (isImageCustom) {
    return attachAiConfig({
      type: 'imageCustomization',
      ...common,
      ...extractValidatedImageOptions(opts),
      prompt,
      referencedFields,
    });
  }
  return attachAiConfig({
    type: 'customization',
    ...common,
    prompt,
    referencedFields,
    ...(opts.onlyAllowConfiguredOptions !== undefined
      ? { onlyAllowConfiguredOptions: opts.onlyAllowConfiguredOptions }
      : {}),
  });
}

export const TeableAi = {
  summary: makeSourceAiDecorator('summary'),
  classify: makeSourceAiDecorator('classification'),
  tag: makeSourceAiDecorator('tag'),
  extract: makeSourceAiDecorator('extraction'),
  translate: translateAi,
  improve: makeSourceAiDecorator('improvement'),
  rate: makeSourceAiDecorator('rating'),
  imageGen: imageGenAi,
  custom: customAi,
  prompt: aiPrompt,
} as const;

// ---------------------------------------------------------------------------
// 5. Field Formatting Decorators (TeableFormat)
// ---------------------------------------------------------------------------

export type FormattableTarget =
  | Schema.Top
  | FormulaExpr<unknown>
  | ComputedRollupDef<unknown>
  | ComputedLookupDef<unknown>
  | ComputedConditionalRollupDef<unknown>
  | ComputedConditionalLookupDef<unknown>;

function cloneFormulaWithFormatting<T>(
  target: FormulaExpr<T>,
  formatting: FieldFormattingSpec
): FormulaExpr<T> {
  return makeFormulaExpr<T>({
    expression: target.expression,
    referencedFields: target.referencedFields,
    ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
    ...(target.precision !== undefined ? { precision: target.precision } : {}),
    ...(target.hasRawBraces !== undefined ? { hasRawBraces: target.hasRawBraces } : {}),
    ...(target.valueType !== undefined ? { valueType: target.valueType } : {}),
    ...(target.evaluate !== undefined ? { evaluate: target.evaluate } : {}),
    formatting,
  });
}

function cloneRollupWithFormatting<T>(
  target: ComputedRollupDef<T>,
  formatting: FieldFormattingSpec
): ComputedRollupDef<T> {
  return makeComputedRollupDef<T>({
    relationField: target.relationField,
    targetField: target.targetField,
    expression: target.expression,
    ...(target.filter !== undefined ? { filter: target.filter } : {}),
    ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
    ...(target.inverseSourceEntity !== undefined
      ? { inverseSourceEntity: target.inverseSourceEntity }
      : {}),
    ...(target.inverseLinkField !== undefined ? { inverseLinkField: target.inverseLinkField } : {}),
    formatting,
  });
}

function cloneLookupWithFormatting<T>(
  target: ComputedLookupDef<T>,
  formatting: FieldFormattingSpec
): ComputedLookupDef<T> {
  return makeComputedLookupDef<T>({
    relationField: target.relationField,
    targetField: target.targetField,
    ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
    ...(target.inverseSourceEntity !== undefined
      ? { inverseSourceEntity: target.inverseSourceEntity }
      : {}),
    ...(target.inverseLinkField !== undefined ? { inverseLinkField: target.inverseLinkField } : {}),
    formatting,
  });
}

function cloneConditionalRollupWithFormatting<T>(
  target: ComputedConditionalRollupDef<T>,
  formatting: FieldFormattingSpec
): ComputedConditionalRollupDef<T> {
  return makeComputedConditionalRollupDef<T>({
    targetEntity: target.targetEntity,
    targetField: target.targetField,
    expression: target.expression,
    condition: target.condition,
    ...(target.baseId !== undefined ? { baseId: target.baseId } : {}),
    ...(target.timeZone !== undefined ? { timeZone: target.timeZone } : {}),
    ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
    formatting,
  });
}

function cloneConditionalLookupWithFormatting<T>(
  target: ComputedConditionalLookupDef<T>,
  formatting: FieldFormattingSpec
): ComputedConditionalLookupDef<T> {
  return makeComputedConditionalLookupDef<T>({
    targetEntity: target.targetEntity,
    targetField: target.targetField,
    condition: target.condition,
    ...(target.baseId !== undefined ? { baseId: target.baseId } : {}),
    ...(target.isUnique !== undefined ? { isUnique: target.isUnique } : {}),
    ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
    formatting,
  });
}

export type FormattableReturn<T extends FormattableTarget> = T extends Schema.Top
  ? PreserveReadOnlyFieldSchema<T, T['Rebuild']>
  : T;

export type FormattingDecorator = <T extends FormattableTarget>(target: T) => FormattableReturn<T>;

function applyFormattingDecorator(formatting: FieldFormattingSpec): FormattingDecorator {
  function applyTo<T extends FormattableTarget>(target: T): FormattableReturn<T>;
  function applyTo(target: FormattableTarget): unknown {
    if (isFormulaExpr(target)) {
      return cloneFormulaWithFormatting(target, formatting);
    }
    if (isComputedRollupDef(target)) {
      return cloneRollupWithFormatting(target, formatting);
    }
    if (isComputedLookupDef(target)) {
      return cloneLookupWithFormatting(target, formatting);
    }
    if (isComputedConditionalRollupDef(target)) {
      return cloneConditionalRollupWithFormatting(target, formatting);
    }
    if (isComputedConditionalLookupDef(target)) {
      return cloneConditionalLookupWithFormatting(target, formatting);
    }
    if (Schema.isSchema(target)) {
      const annotated = applyExtendedAnnotation(target, { formatting });
      return isReadOnlyFieldBrandSchema(target) ? brandReadOnlyField(annotated) : annotated;
    }
    throw new DomainCompileError([
      {
        code: 'INVALID_FORMATTING_TARGET',
        path: 'TeableFormat',
        message: 'TeableFormat decorators require a Schema field or computed expression.',
      },
    ]);
  }
  return applyTo;
}

export const TeableFormat = {
  currency(opts?: CurrencyFormattingOptions): FormattingDecorator {
    const symbol = opts?.symbol ?? DEFAULT_CURRENCY_SYMBOL;
    if (!symbol.trim()) {
      throw new DomainCompileError([
        {
          code: 'INVALID_CURRENCY_SYMBOL',
          path: 'TeableFormat.currency',
          message: 'TeableFormat.currency symbol must be non-empty',
        },
      ]);
    }
    const precision = assertValidPrecision(opts?.precision ?? DEFAULT_NUMBER_PRECISION, 'currency');
    return applyFormattingDecorator({ kind: 'currency', symbol, precision });
  },
  percent(opts?: PercentFormattingOptions): FormattingDecorator {
    const precision = assertValidPrecision(opts?.precision ?? DEFAULT_NUMBER_PRECISION, 'percent');
    return applyFormattingDecorator({ kind: 'percent', precision });
  },
  decimal(opts?: DecimalFormattingOptions): FormattingDecorator {
    const precision = assertValidPrecision(opts?.precision ?? DEFAULT_NUMBER_PRECISION, 'decimal');
    return applyFormattingDecorator({ kind: 'decimal', precision });
  },
  date(opts?: DateFormattingOptions): FormattingDecorator {
    return applyFormattingDecorator(normalizeDateFormatting(opts));
  },
} as const;

// ---------------------------------------------------------------------------
// 6. Rich View DSL Helpers
// ---------------------------------------------------------------------------

export function formatting(options: {
  type: 'currency' | 'decimal' | 'percent';
  precision?: number;
  symbol?: string;
}): FormattingDecorator {
  return TeableFormat[options.type](options);
}

function makeViewFieldRef(field: string): LogicalViewFieldRef {
  const pred = (operator: FilterOp, value?: unknown): QueryPredicateIR => ({
    entity: '',
    field,
    operator,
    ...(value !== undefined ? { value } : {}),
  });
  const item = (operator: string, value?: unknown): LogicalFilterItem => ({
    field,
    operator,
    ...(value !== undefined ? { value } : {}),
  });
  return {
    __entity: '',
    __field: field,
    eq: (value) => pred('is', value),
    neq: (value) => pred('isNot', value),
    gt: (value) => pred('isGreater', value),
    gte: (value) => pred('isGreaterEqual', value),
    lt: (value) => pred('isLess', value),
    lte: (value) => pred('isLessEqual', value),
    contains: (value) => pred('contains', value),
    doesNotContain: (value) => pred('doesNotContain', value),
    in: (values) => pred('isAnyOf', [...values]),
    notIn: (values) => pred('isNoneOf', [...values]),
    hasAnyOf: (values) => item('hasAnyOf', [...values]),
    hasAllOf: (values) => item('hasAllOf', [...values]),
    hasNoneOf: (values) => item('hasNoneOf', [...values]),
    isExactly: (values) => item('isExactly', [...values]),
    isNotExactly: (values) => item('isNotExactly', [...values]),
    isEmpty: () => pred('isEmpty', null),
    isNotEmpty: () => pred('isNotEmpty', null),
  };
}

function makeViewFieldProxy(): ViewFieldProxy {
  const target: Record<string, LogicalViewFieldRef> = {};
  return new Proxy(target, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return makeViewFieldRef(prop);
    },
  });
}

function resolveViewInput(input: LogicalViewFilterSpec): LogicalFilterSpec;
function resolveViewInput(input: LogicalViewSortSpec): LogicalViewSortBase;
function resolveViewInput(input: LogicalViewGroupSpec): ReadonlyArray<LogicalViewGroupItem>;
function resolveViewInput(input: LogicalViewHiddenFieldsSpec): ReadonlyArray<LogicalFieldTarget>;
function resolveViewInput(
  input:
    | LogicalViewFilterSpec
    | LogicalViewSortSpec
    | LogicalViewGroupSpec
    | LogicalViewHiddenFieldsSpec
):
  | LogicalFilterSpec
  | LogicalViewSortBase
  | ReadonlyArray<LogicalViewGroupItem>
  | ReadonlyArray<LogicalFieldTarget> {
  return typeof input === 'function' ? input(makeViewFieldProxy()) : input;
}

function normalizeViewSort(
  sort: LogicalViewSortSpec | undefined
): NormalizedLogicalViewSort | undefined {
  if (!sort) return undefined;
  const resolved = resolveViewInput(sort);
  const sortObjsRaw = 'sortObjs' in resolved ? resolved.sortObjs : resolved;
  const manualSort = 'sortObjs' in resolved ? resolved.manualSort : undefined;
  return {
    sortObjs: sortObjsRaw.map((item) => ({
      field: resolveLogicalFieldName(item.field),
      order: item.order,
      ...(item.collation !== undefined ? { collation: item.collation } : {}),
    })),
    ...(manualSort !== undefined ? { manualSort } : {}),
  };
}

function normalizeViewGroup(
  group: LogicalViewGroupSpec | undefined
): ReadonlyArray<NormalizedLogicalViewGroupItem> | undefined {
  if (!group) return undefined;
  const resolved = resolveViewInput(group);
  if (resolved.length === 0) return undefined;
  return resolved.map((item) => ({
    field: resolveLogicalFieldName(item.field),
    order: item.order,
  }));
}

function normalizeHiddenFields(
  hiddenFields: LogicalViewHiddenFieldsSpec | undefined
): ReadonlyArray<string> | undefined {
  if (!hiddenFields) return undefined;
  const resolved = resolveViewInput(hiddenFields);
  if (resolved.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of resolved) {
    const name = resolveLogicalFieldName(f);
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function normalizeShareSpec(share: ViewShareSpec | undefined): ViewShareSpec | undefined {
  if (!share) return undefined;
  if (share.password !== undefined && share.password.length < 3) {
    throw new DomainCompileError([
      {
        code: 'INVALID_VIEW_SHARE_PASSWORD',
        path: 'richView.share.password',
        message: 'View share password must be at least 3 characters',
      },
    ]);
  }
  return {
    enabled: share.enabled,
    ...(share.allowCopy !== undefined ? { allowCopy: share.allowCopy } : {}),
    ...(share.requireLogin !== undefined ? { requireLogin: share.requireLogin } : {}),
    ...(share.includeHiddenField !== undefined
      ? { includeHiddenField: share.includeHiddenField }
      : {}),
    ...(share.includeRecords !== undefined ? { includeRecords: share.includeRecords } : {}),
    ...(share.allowEdit !== undefined ? { allowEdit: share.allowEdit } : {}),
    ...(share.password !== undefined ? { password: share.password } : {}),
  };
}

function normalizeSharedViewOptions<RefFields extends string = never>(
  type: TeableViewKind,
  opts?: RichViewSharedOptions
): NormalizedRichViewBase<RefFields> {
  const rawFilter = opts?.filter ? resolveViewInput(opts.filter) : undefined;
  const filter = rawFilter ? normalizeLogicalFilter(rawFilter) : undefined;
  const sort = normalizeViewSort(opts?.sort);
  const group = normalizeViewGroup(opts?.group);
  const hiddenFields = normalizeHiddenFields(opts?.hiddenFields);
  const share = normalizeShareSpec(opts?.share);
  return {
    _kind: 'RichView',
    type,
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.isLocked !== undefined ? { isLocked: opts.isLocked } : {}),
    ...(filter ? { filter } : {}),
    ...(sort ? { sort } : {}),
    ...(group ? { group } : {}),
    ...(hiddenFields ? { hiddenFields } : {}),
    ...(share ? { share } : {}),
  };
}

function normalizeOptionalNullableField(
  field: LogicalFieldTarget | null | undefined
): string | null | undefined {
  if (field === undefined) return undefined;
  if (field === null) return null;
  return resolveLogicalFieldName(field);
}

export type NormalizeViewRefFields<F extends string> = string extends F ? never : F;

export function gridView<const F extends string = never>(
  opts?: GridViewSpec<F>
): GridRichViewDef<NormalizeViewRefFields<F>> {
  if (
    opts?.fieldNameDisplayLines !== undefined &&
    (!Number.isInteger(opts.fieldNameDisplayLines) ||
      opts.fieldNameDisplayLines < 1 ||
      opts.fieldNameDisplayLines > 3)
  ) {
    throw new DomainCompileError([
      {
        code: 'INVALID_GRID_VIEW_LINES',
        path: 'richView.grid.fieldNameDisplayLines',
        message: `grid view fieldNameDisplayLines must be an integer between 1 and 3, got ${opts.fieldNameDisplayLines}`,
      },
    ]);
  }
  const hasGridOpts =
    opts?.rowHeight !== undefined ||
    opts?.fieldNameDisplayLines !== undefined ||
    opts?.frozenField !== undefined;
  return {
    ...normalizeSharedViewOptions<NormalizeViewRefFields<F>>('grid', opts),
    type: 'grid',
    ...(hasGridOpts
      ? {
          gridOptions: {
            ...(opts?.rowHeight !== undefined ? { rowHeight: opts.rowHeight } : {}),
            ...(opts?.fieldNameDisplayLines !== undefined
              ? { fieldNameDisplayLines: opts.fieldNameDisplayLines }
              : {}),
            ...(opts?.frozenField !== undefined
              ? { frozenField: resolveLogicalFieldName(opts.frozenField) }
              : {}),
          },
        }
      : {}),
  };
}

function buildNormalizedKanbanOptions(
  spec: KanbanViewSpec,
  stackField: string | undefined
): KanbanRichViewDef['kanbanOptions'] {
  const coverField = normalizeOptionalNullableField(spec.coverField);
  const opts = {
    ...(stackField !== undefined ? { stackField } : {}),
    ...(coverField !== undefined ? { coverField } : {}),
    ...(spec.isCoverFit !== undefined ? { isCoverFit: spec.isCoverFit } : {}),
    ...(spec.isFieldNameHidden !== undefined ? { isFieldNameHidden: spec.isFieldNameHidden } : {}),
    ...(spec.isEmptyStackHidden !== undefined
      ? { isEmptyStackHidden: spec.isEmptyStackHidden }
      : {}),
  };
  return Object.keys(opts).length > 0 ? opts : undefined;
}

export function kanbanView<const F extends string = never>(
  groupBy?: LogicalFieldTarget<F>,
  opts?: Omit<KanbanViewSpec<F>, 'groupBy' | 'stackField'>
): KanbanRichViewDef<NormalizeViewRefFields<F>>;
export function kanbanView<const F extends string = never>(
  opts: KanbanViewSpec<F>
): KanbanRichViewDef<NormalizeViewRefFields<F>>;
export function kanbanView(
  groupByOrOpts?: LogicalFieldTarget | KanbanViewSpec,
  maybeOpts?: Omit<KanbanViewSpec, 'groupBy' | 'stackField'>
): KanbanRichViewDef {
  const isDirectField = typeof groupByOrOpts === 'string' || isFieldRefObject(groupByOrOpts);
  const spec: KanbanViewSpec = isDirectField
    ? { ...maybeOpts, groupBy: groupByOrOpts }
    : (groupByOrOpts ?? {});
  const stackFieldInput = spec.stackField ?? spec.groupBy;
  const stackField =
    stackFieldInput !== undefined ? resolveLogicalFieldName(stackFieldInput) : undefined;
  const kanbanOptions = buildNormalizedKanbanOptions(spec, stackField);

  return {
    ...normalizeSharedViewOptions('kanban', spec),
    type: 'kanban',
    ...(stackField !== undefined ? { groupBy: stackField } : {}),
    ...(kanbanOptions ? { kanbanOptions } : {}),
  };
}

export function calendarView(): { readonly type: 'calendar'; readonly __viewRefFields?: never };
export function calendarView<const F extends string = never>(
  opts: CalendarViewSpec<F>
): CalendarRichViewDef<NormalizeViewRefFields<F>>;
export function calendarView(
  opts?: CalendarViewSpec
): CalendarRichViewDef | { readonly type: 'calendar'; readonly __viewRefFields?: never } {
  if (!opts) {
    return { type: 'calendar' } as const;
  }
  const startDateField = resolveLogicalFieldName(opts.startDateField);
  const endDateField = normalizeOptionalNullableField(opts.endDateField);
  const titleField = normalizeOptionalNullableField(opts.titleField);
  const colorConfig =
    opts.colorConfig === undefined
      ? undefined
      : opts.colorConfig === null
        ? null
        : opts.colorConfig.type === 'field'
          ? { type: 'field' as const, field: resolveLogicalFieldName(opts.colorConfig.field) }
          : { type: 'custom' as const, color: opts.colorConfig.color };

  return {
    ...normalizeSharedViewOptions('calendar', opts),
    type: 'calendar',
    calendarOptions: {
      startDateField,
      ...(endDateField !== undefined ? { endDateField } : {}),
      ...(titleField !== undefined ? { titleField } : {}),
      ...(colorConfig !== undefined ? { colorConfig } : {}),
    },
  };
}

export function galleryView<const F extends string = never>(
  opts?: GalleryViewSpec<F>
): GalleryRichViewDef<NormalizeViewRefFields<F>> {
  const coverField = normalizeOptionalNullableField(opts?.coverField);
  const hasGalleryOpts =
    coverField !== undefined ||
    opts?.isCoverFit !== undefined ||
    opts?.isFieldNameHidden !== undefined;
  return {
    ...normalizeSharedViewOptions<NormalizeViewRefFields<F>>('gallery', opts),
    type: 'gallery',
    ...(hasGalleryOpts
      ? {
          galleryOptions: {
            ...(coverField !== undefined ? { coverField } : {}),
            ...(opts?.isCoverFit !== undefined ? { isCoverFit: opts.isCoverFit } : {}),
            ...(opts?.isFieldNameHidden !== undefined
              ? { isFieldNameHidden: opts.isFieldNameHidden }
              : {}),
          },
        }
      : {}),
  };
}

export function formView<const F extends string = never>(
  opts?: FormViewSpec<F>
): FormRichViewDef<NormalizeViewRefFields<F>> {
  const hasFormOpts =
    opts?.submitLabel !== undefined || opts?.coverUrl !== undefined || opts?.logoUrl !== undefined;
  return {
    ...normalizeSharedViewOptions<NormalizeViewRefFields<F>>('form', opts),
    type: 'form',
    ...(opts?.title !== undefined ? { title: opts.title } : {}),
    ...(hasFormOpts
      ? {
          formOptions: {
            ...(opts?.submitLabel !== undefined ? { submitLabel: opts.submitLabel } : {}),
            ...(opts?.coverUrl !== undefined ? { coverUrl: opts.coverUrl } : {}),
            ...(opts?.logoUrl !== undefined ? { logoUrl: opts.logoUrl } : {}),
          },
        }
      : {}),
  };
}

export function isRichViewDef(value: unknown): value is RichViewDef {
  return (
    typeof value === 'object' && value !== null && '_kind' in value && value._kind === 'RichView'
  );
}

export const richView = {
  grid: gridView,
  kanban: kanbanView,
  calendar: calendarView,
  gallery: galleryView,
  form: formView,
} as const;
