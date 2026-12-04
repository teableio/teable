import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import type { EntityIdLike, ResolvedEntityIdSchema } from './branded-invariants';
import {
  brandReadOnlyField,
  isComputedConditionalLookupDef,
  isComputedConditionalRollupDef,
  isReadOnlyFieldBrandSchema,
  normalizeLogicalCondition,
  type ComputedConditionalLookupDef,
  type ComputedConditionalRollupDef,
  type LogicalFilterSpec,
  type NormalizedLogicalFilterGroup,
  type PreserveReadOnlyFieldSchema,
  type ReadOnlyFieldSchema,
} from './extended-fields-dsl';
import {
  isComputedLookupDef,
  isComputedRollupDef,
  isFormulaExpr,
  makeComputedLookupDef,
  makeComputedRollupDef,
  type ComputedLookupDef,
  type ComputedRollupDef,
  type FormulaExpr,
} from './formula';
import {
  CoreDomainAttachmentInputSchema as DomainAttachmentInputSchema,
  CoreDomainAttachmentItemSchema as DomainAttachmentItemSchema,
} from '../shared/primitives';
import { DomainCompileError, type FieldRef, type TeableLinkRelationship } from './types';

export const TEABLE_FIELD_ANNOTATION = Symbol.for('@teable/v2-domain/field-annotation');

export type AttachmentFieldOptions = {
  readonly accept?: ReadonlyArray<string>;
  readonly maxFiles?: number;
  readonly maxSizeMb?: number;
};

export type LinkTargetEntity = EntityIdLike & {
  readonly _kind: 'Entity';
  readonly name: string;
};

export type LinkTargetArg<Target extends LinkTargetEntity = LinkTargetEntity> =
  | Target
  | (() => Target);

export type TextShowAs = { readonly type: 'email' | 'url' | 'phone' };

export type TeableFieldAnnotation = {
  readonly showAs?: TextShowAs;
  readonly description?: string;
  readonly notNull?: boolean;
  readonly displayName?: string;
  readonly isPrimary?: boolean;
  readonly kindOverride?: 'longText' | 'rating' | 'attachment' | 'user';
  readonly attachmentOptions?: AttachmentFieldOptions;
  readonly ratingMax?: number;
  readonly userIsMultiple?: boolean;
  readonly formula?: { readonly expression: string; readonly precision?: number };
  readonly rollup?: {
    readonly relationField: string;
    readonly targetField: string;
    readonly expression: string;
    readonly filter?: NormalizedLogicalFilterGroup;
  };
  readonly lookup?: { readonly relationField: string; readonly targetField: string };
  readonly renamedFrom?: string;
  readonly link?: {
    readonly relationship?: TeableLinkRelationship;
    readonly isOneWay?: boolean;
    readonly inverseName?: string;
    readonly targetRef?: () => LinkTargetEntity;
    readonly isSelfRef?: boolean;
  };
};

export type LinkFieldOptions = Omit<
  NonNullable<TeableFieldAnnotation['link']>,
  'targetRef' | 'isSelfRef'
>;

export type LinkManyOptions = Omit<LinkFieldOptions, 'relationship'>;

function readOwnProp(obj: object, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

function isTeableFieldAnnotation(value: unknown): value is TeableFieldAnnotation {
  return typeof value === 'object' && value !== null;
}

function applyFieldAnnotations<T extends Schema.Top>(
  field: T,
  nextAnnotations: Record<PropertyKey, unknown>
): T['Rebuild'] {
  return field.annotate(nextAnnotations);
}

function mergeAnnotation(
  patch: TeableFieldAnnotation
): <T extends Schema.Top>(schema: T) => T['Rebuild'] {
  return (schema) => {
    const ast = schema.ast;
    const resolved = SchemaAST.resolve(ast);
    const resolvedAnn = resolved ? readOwnProp(resolved, TEABLE_FIELD_ANNOTATION) : undefined;
    const rawAstAnn = ast.annotations
      ? readOwnProp(ast.annotations, TEABLE_FIELD_ANNOTATION)
      : undefined;
    const existing: TeableFieldAnnotation = isTeableFieldAnnotation(resolvedAnn)
      ? resolvedAnn
      : isTeableFieldAnnotation(rawAstAnn)
        ? rawAstAnn
        : {};
    return applyFieldAnnotations(schema, {
      [TEABLE_FIELD_ANNOTATION]: { ...existing, ...patch },
    });
  };
}

export const showAs = (value: TextShowAs | TextShowAs['type']) =>
  mergeAnnotation({ showAs: typeof value === 'string' ? { type: value } : value });
export const description = (text: string) => mergeAnnotation({ description: text });
export const notNull = mergeAnnotation({ notNull: true });

export const primary = <T extends Schema.Top>(schema: T): T['Rebuild'] =>
  mergeAnnotation({ isPrimary: true })(schema);

export type LabelableTarget =
  | Schema.Top
  | FormulaExpr<unknown>
  | ComputedLookupDef<unknown>
  | ComputedRollupDef<unknown>
  | ComputedConditionalRollupDef<unknown>
  | ComputedConditionalLookupDef<unknown>;

export type LabelReturn<T extends LabelableTarget> = T extends Schema.Top
  ? PreserveReadOnlyFieldSchema<T, T['Rebuild']>
  : T;

export type LabelDecorator = <T extends LabelableTarget>(target: T) => LabelReturn<T>;

export function label(displayName: string): LabelDecorator {
  function applyLabel<T extends LabelableTarget>(target: T): LabelReturn<T>;
  function applyLabel(target: LabelableTarget): unknown {
    if (
      isFormulaExpr(target) ||
      isComputedLookupDef(target) ||
      isComputedRollupDef(target) ||
      isComputedConditionalRollupDef(target) ||
      isComputedConditionalLookupDef(target)
    ) {
      return target.label(displayName);
    }
    if (Schema.isSchema(target)) {
      const labeled = mergeAnnotation({ displayName })(target);
      return isReadOnlyFieldBrandSchema(target) ? brandReadOnlyField(labeled) : labeled;
    }
    throw new DomainCompileError([
      {
        code: 'INVALID_LABEL_TARGET',
        path: 'label',
        message: 'Teable.label() can only annotate a Schema field or computed expression.',
      },
    ]);
  }
  return applyLabel;
}

export const longText = <T extends Schema.Top>(schema: T): T['Rebuild'] =>
  mergeAnnotation({ kindOverride: 'longText' })(schema);

function normalizeAttachmentOptions(
  options: AttachmentFieldOptions | undefined
): AttachmentFieldOptions | undefined {
  if (!options) return undefined;
  const hasAccept = options.accept !== undefined;
  const hasMaxFiles = options.maxFiles !== undefined;
  const hasMaxSizeMb = options.maxSizeMb !== undefined;
  if (!hasAccept && !hasMaxFiles && !hasMaxSizeMb) return undefined;
  return {
    ...(options.accept !== undefined ? { accept: [...options.accept] } : {}),
    ...(hasMaxFiles ? { maxFiles: options.maxFiles } : {}),
    ...(hasMaxSizeMb ? { maxSizeMb: options.maxSizeMb } : {}),
  };
}

export function attachment(
  options?: AttachmentFieldOptions
): <T extends Schema.Top>(schema: T) => T['Rebuild'];
export function attachment<T extends Schema.Decoder<unknown> & Schema.Top>(schema: T): T['Rebuild'];
export function attachment<T extends Schema.Top>(
  schemaOrOptions?: T | AttachmentFieldOptions
): T['Rebuild'] | (<U extends Schema.Top>(schema: U) => U['Rebuild']) {
  if (Schema.isSchema(schemaOrOptions)) {
    return mergeAnnotation({ kindOverride: 'attachment' })(schemaOrOptions);
  }
  const opts = normalizeAttachmentOptions(schemaOrOptions);
  return <U extends Schema.Top>(schema: U): U['Rebuild'] =>
    mergeAnnotation({
      kindOverride: 'attachment',
      ...(opts ? { attachmentOptions: opts } : {}),
    })(schema);
}

export function attachments(options?: AttachmentFieldOptions) {
  return Schema.optional(
    Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema]))
  ).pipe(attachment(options));
}

export const rating =
  (max = 5) =>
  <T extends Schema.Top>(schema: T): T['Rebuild'] =>
    mergeAnnotation({ kindOverride: 'rating', ratingMax: max })(schema);

export const user =
  (isMultiple = false) =>
  <T extends Schema.Top>(schema: T): T['Rebuild'] =>
    mergeAnnotation({ kindOverride: 'user', userIsMultiple: isMultiple })(schema);

export const formula =
  (expression: string, opts?: { readonly precision?: number }) =>
  <T extends Schema.Top>(schema: T): ReadOnlyFieldSchema<T['Rebuild']> =>
    brandReadOnlyField(
      mergeAnnotation({ formula: { expression, precision: opts?.precision } })(schema)
    );

function normalizeRollupExpression(expression: string): string {
  const trimmed = expression.trim();
  const normalizedName = trimmed === 'avg' ? 'average' : trimmed;
  if (normalizedName === 'avg({values})') return 'average({values})';
  return normalizedName.includes('(') ? normalizedName : `${normalizedName}({values})`;
}

function isFieldRefObject(value: unknown): value is FieldRef<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__entity' in value &&
    typeof value.__entity === 'string' &&
    '__field' in value &&
    typeof value.__field === 'string'
  );
}

export type RollupFunctionName =
  | 'countall'
  | 'counta'
  | 'count'
  | 'sum'
  | 'average'
  | 'avg'
  | 'max'
  | 'min'
  | 'and'
  | 'or'
  | 'xor'
  | 'array_join'
  | 'array_unique'
  | 'array_compact'
  | 'concatenate';

export type RollupExpressionInput = RollupFunctionName | `${RollupFunctionName}({values})`;

export type RollupOptions = {
  readonly filter?: LogicalFilterSpec;
};

export function rollup(
  ref: FieldRef<unknown>,
  expression: RollupExpressionInput,
  options?: RollupOptions
): ComputedRollupDef<number>;
export function rollup(
  relationField: string,
  targetField: string,
  expression: RollupExpressionInput
): <T extends Schema.Top>(schema: T) => ReadOnlyFieldSchema<T['Rebuild']>;
export function rollup(
  refOrRelation: FieldRef<unknown> | string,
  targetOrExpr: string,
  maybeExprOrOptions?: string | RollupOptions
):
  | ComputedRollupDef<number>
  | (<T extends Schema.Top>(schema: T) => ReadOnlyFieldSchema<T['Rebuild']>) {
  if (isFieldRefObject(refOrRelation)) {
    if (!refOrRelation.__relation) {
      throw new DomainCompileError([
        {
          code: 'INVALID_RELATION_REF',
          path: 'rollup',
          message: `Teable.rollup(ref, expr) requires a relation field reference from e.via(...) or e.from(...), got '${refOrRelation.__entity}.${refOrRelation.__field}'`,
        },
      ]);
    }
    const options =
      typeof maybeExprOrOptions === 'object' && maybeExprOrOptions !== null
        ? maybeExprOrOptions
        : undefined;
    const filter =
      options?.filter !== undefined
        ? normalizeLogicalCondition({ filter: options.filter }).filter
        : undefined;
    return makeComputedRollupDef<number>({
      relationField: refOrRelation.__relation,
      targetField: refOrRelation.__field,
      expression: normalizeRollupExpression(targetOrExpr),
      ...(filter !== undefined ? { filter } : {}),
      ...(refOrRelation.__inverseSourceEntity
        ? { inverseSourceEntity: refOrRelation.__inverseSourceEntity }
        : {}),
      ...(refOrRelation.__inverseLinkField
        ? { inverseLinkField: refOrRelation.__inverseLinkField }
        : {}),
    });
  }
  const maybeExpr = typeof maybeExprOrOptions === 'string' ? maybeExprOrOptions : undefined;
  return <T extends Schema.Top>(schema: T): ReadOnlyFieldSchema<T['Rebuild']> =>
    brandReadOnlyField(
      mergeAnnotation({
        rollup: {
          relationField: refOrRelation,
          targetField: targetOrExpr,
          expression: normalizeRollupExpression(maybeExpr ?? 'countall'),
        },
      })(schema)
    );
}

export function lookup<T>(ref: FieldRef<T>): ComputedLookupDef<T>;
export function lookup(
  relationField: string,
  targetField: string
): <T extends Schema.Top>(schema: T) => ReadOnlyFieldSchema<T['Rebuild']>;
export function lookup(
  refOrRelation: FieldRef<unknown> | string,
  targetField?: string
):
  | ComputedLookupDef<unknown>
  | (<T extends Schema.Top>(schema: T) => ReadOnlyFieldSchema<T['Rebuild']>) {
  if (isFieldRefObject(refOrRelation)) {
    if (!refOrRelation.__relation) {
      throw new DomainCompileError([
        {
          code: 'INVALID_RELATION_REF',
          path: 'lookup',
          message: `Teable.lookup(ref) requires a relation field reference from e.via(...) or e.from(...), got '${refOrRelation.__entity}.${refOrRelation.__field}'`,
        },
      ]);
    }
    return makeComputedLookupDef<unknown>({
      relationField: refOrRelation.__relation,
      targetField: refOrRelation.__field,
      ...(refOrRelation.__inverseSourceEntity
        ? { inverseSourceEntity: refOrRelation.__inverseSourceEntity }
        : {}),
      ...(refOrRelation.__inverseLinkField
        ? { inverseLinkField: refOrRelation.__inverseLinkField }
        : {}),
    });
  }
  return <T extends Schema.Top>(schema: T): ReadOnlyFieldSchema<T['Rebuild']> =>
    brandReadOnlyField(
      mergeAnnotation({
        lookup: { relationField: refOrRelation, targetField: targetField ?? '' },
      })(schema)
    );
}

export const renamedFrom =
  (previousLogicalName: string) =>
  <T extends Schema.Top>(schema: T): T['Rebuild'] =>
    mergeAnnotation({ renamedFrom: previousLogicalName })(schema);

export const linkOptions =
  (opts: NonNullable<TeableFieldAnnotation['link']>) =>
  <T extends Schema.Top>(schema: T): T['Rebuild'] =>
    mergeAnnotation({ link: opts })(schema);

export function ref<Target extends LinkTargetEntity>(
  target: LinkTargetArg<Target>,
  opts?: LinkFieldOptions
): ResolvedEntityIdSchema<Target> {
  const targetRef = typeof target === 'function' ? target : () => target;
  const baseSchema = Schema.String.annotate({
    [TEABLE_FIELD_ANNOTATION]: {
      link: { ...opts, targetRef },
    } satisfies TeableFieldAnnotation,
  });
  return Schema.make<ResolvedEntityIdSchema<Target>>(baseSchema.ast);
}

export function selfRef(opts?: LinkFieldOptions): Schema.Codec<string> {
  return Schema.String.annotate({
    [TEABLE_FIELD_ANNOTATION]: {
      link: { ...opts, isSelfRef: true },
    } satisfies TeableFieldAnnotation,
  });
}

export function refMany<Target extends LinkTargetEntity>(
  target: LinkTargetArg<Target>,
  opts?: LinkManyOptions
) {
  return Schema.optional(Schema.Array(ref(target, { ...opts, relationship: 'manyMany' })));
}

export function select<const T extends ReadonlyArray<string>>(choices: T): Schema.Literals<T> {
  return Schema.Literals(choices);
}

export const unique = <T extends Schema.Top>(schema: T): T['Rebuild'] =>
  applyFieldAnnotations(schema, { [Symbol.for('@teable/v2-domain/unique')]: true });
