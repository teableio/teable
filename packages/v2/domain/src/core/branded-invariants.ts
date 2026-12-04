import type * as Brand from 'effect/Brand';
import type * as Cause from 'effect/Cause';
import * as Schema from 'effect/Schema';
import { extractBrandFromSchema, extractTypedStructFields } from './schema-ast';
import type { EntityLike, ErrorClass, FieldRef, TypedStructFieldIR } from './types';

// ---------------------------------------------------------------------------
// 1. Branded Entity IDs
// ---------------------------------------------------------------------------

export type EntityIdBrandName<Name extends string> = Name extends `${string}Id`
  ? Name
  : `${Name}Id`;

export type EntityIdSchema<Name extends string> = Schema.brand<
  typeof Schema.String,
  EntityIdBrandName<Name>
>;

export type EntityIdLike = {
  readonly _kind?: 'Entity';
  readonly name: string;
  readonly fields?: Record<string, Schema.Top>;
  readonly id?: Schema.Top;
  readonly idSchema?: Schema.Top;
};

export type EntityId<E> = E extends { readonly idSchema: infer S extends Schema.Top }
  ? Schema.Schema.Type<S>
  : E extends { readonly id: infer S extends Schema.Top }
    ? Schema.Schema.Type<S>
    : E extends {
          readonly _kind: 'Entity';
          readonly name: infer Name extends string;
          readonly fields: infer F extends Record<string, Schema.Top>;
        }
      ? 'id' extends keyof F
        ? Schema.Schema.Type<F['id']> extends Brand.Brand<string>
          ? Schema.Schema.Type<F['id']>
          : string & Brand.Brand<EntityIdBrandName<Name>>
        : string & Brand.Brand<EntityIdBrandName<Name>>
      : E extends { readonly _kind: 'Entity'; readonly name: infer Name extends string }
        ? string & Brand.Brand<EntityIdBrandName<Name>>
        : E extends string
          ? string & Brand.Brand<EntityIdBrandName<E>>
          : never;

export type ResolvedEntityIdSchema<E> = E extends {
  readonly idSchema: infer S extends Schema.Top;
}
  ? S
  : E extends { readonly id: infer S extends Schema.Top }
    ? S
    : E extends {
          readonly _kind: 'Entity';
          readonly name: infer Name extends string;
          readonly fields: infer F extends Record<string, Schema.Top>;
        }
      ? 'id' extends keyof F
        ? Schema.Schema.Type<F['id']> extends Brand.Brand<string>
          ? F['id']
          : EntityIdSchema<Name>
        : EntityIdSchema<Name>
      : E extends { readonly name: infer Name extends string }
        ? EntityIdSchema<Name>
        : Schema.brand<typeof Schema.String, string>;

export function resolveEntityIdBrandName<Name extends string>(
  entityName: Name
): EntityIdBrandName<Name>;
export function resolveEntityIdBrandName(entityName: string): string {
  return entityName.endsWith('Id') ? entityName : `${entityName}Id`;
}

/**
 * Creates an Effect v4 branded string Schema for an entity's record ID.
 * Nominally distinct in TypeScript (e.g. `AccountId` vs `DealId`) while accepting
 * Teable `rec...` strings at runtime and exposing `.identifier` for `schema-ast`.
 */
export function makeEntityIdSchema<Name extends string>(entityName: Name): EntityIdSchema<Name> {
  const brandName = resolveEntityIdBrandName(entityName);
  return Schema.make<EntityIdSchema<Name>>(Schema.String.ast, {
    schema: Schema.String,
    identifier: brandName,
  });
}

/**
 * Returns the canonical branded ID Schema for an entity:
 * prefers `entity.idSchema`, then `entity.id`, then an already-branded `entity.fields.id`,
 * otherwise synthesizes `makeEntityIdSchema(entity.name)`.
 */
export function entityId<E extends EntityIdLike>(entity: E): ResolvedEntityIdSchema<E>;
export function entityId(entity: EntityIdLike): Schema.Top {
  if (entity.idSchema) {
    return entity.idSchema;
  }
  if (entity.id && extractBrandFromSchema(entity.id)) {
    return entity.id;
  }
  if (entity.fields?.id && extractBrandFromSchema(entity.fields.id)) {
    return entity.fields.id;
  }
  return makeEntityIdSchema(entity.name);
}

// ---------------------------------------------------------------------------
// 2. First-Class Rejection Catalog
// ---------------------------------------------------------------------------

export type RejectionDefineOptions = {
  readonly httpStatus?: number;
  readonly message?: string;
  readonly description?: string;
};

export type RejectionMeta<Tag extends string = string> = {
  readonly tag: Tag;
  readonly httpStatus: number;
  readonly description?: string;
  readonly message?: string;
  readonly fields?: ReadonlyArray<TypedStructFieldIR>;
};

export type RejectionFieldsType<F extends Schema.Struct.Fields> = Schema.Struct<F>['Type'];

export type RejectionInstance<
  Tag extends string,
  F extends Schema.Struct.Fields = Record<never, never>,
> = Cause.YieldableError & {
  readonly _tag: Tag;
  readonly httpStatus: number;
} & RejectionFieldsType<F>;

type RejectionConstructorArgs<F extends Schema.Struct.Fields> = [keyof F] extends [never]
  ? [props?: Record<never, never>]
  : [props: RejectionFieldsType<F>];

export type RejectionClass<
  Tag extends string = string,
  F extends Schema.Struct.Fields = Record<never, never>,
> = {
  readonly _kind: 'Rejection';
  readonly _tag: Tag;
  readonly name: Tag;
  readonly rejectionMeta: RejectionMeta<Tag>;
  new (...args: RejectionConstructorArgs<F>): RejectionInstance<Tag, F>;
};

const REJECTION_OPTION_KEYS = new Set(['httpStatus', 'message', 'description']);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStructSchema(value: unknown): value is Schema.Struct<Schema.Struct.Fields> {
  return Schema.isSchema(value) && 'fields' in value;
}

function toStructFields(value: Record<string, unknown>): Schema.Struct.Fields {
  const fields: Record<string, Schema.Top> = {};
  for (const [k, v] of Object.entries(value)) {
    if (Schema.isSchema(v)) {
      fields[k] = v;
    }
  }
  return fields;
}

function isRejectionDefineOptions(value: unknown): value is RejectionDefineOptions {
  if (!isObjectRecord(value) || Schema.isSchema(value)) return false;
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  return entries.every(([key, val]) => REJECTION_OPTION_KEYS.has(key) && !Schema.isSchema(val));
}

function extractRejectionFieldIRs(
  fieldsOrStruct: Schema.Struct.Fields | Schema.Struct<Schema.Struct.Fields> | undefined
): ReadonlyArray<TypedStructFieldIR> | undefined {
  if (!fieldsOrStruct) return undefined;
  const struct = Schema.isSchema(fieldsOrStruct) ? fieldsOrStruct : Schema.Struct(fieldsOrStruct);
  const compiled = extractTypedStructFields(struct);
  return compiled.length > 0 ? compiled : undefined;
}

function defineRejectionInternal<Tag extends string>(
  tag: Tag,
  fields?: undefined,
  opts?: RejectionDefineOptions
): RejectionClass<Tag, Record<never, never>>;
function defineRejectionInternal<Tag extends string>(
  tag: Tag,
  opts: RejectionDefineOptions
): RejectionClass<Tag, Record<never, never>>;
function defineRejectionInternal<Tag extends string, S extends Schema.Struct<Schema.Struct.Fields>>(
  tag: Tag,
  schema: S,
  opts?: RejectionDefineOptions
): RejectionClass<Tag, S['fields']>;
function defineRejectionInternal<Tag extends string, const F extends Schema.Struct.Fields>(
  tag: Tag,
  fields: F,
  opts?: RejectionDefineOptions
): RejectionClass<Tag, F>;
function defineRejectionInternal(
  tag: string,
  fieldsOrStruct?:
    | Schema.Struct.Fields
    | Schema.Struct<Schema.Struct.Fields>
    | RejectionDefineOptions,
  maybeOpts?: RejectionDefineOptions
): RejectionClass {
  const treatSecondAsOpts = maybeOpts === undefined && isRejectionDefineOptions(fieldsOrStruct);
  const opts: RejectionDefineOptions = treatSecondAsOpts ? fieldsOrStruct : (maybeOpts ?? {});
  const fields: Schema.Struct.Fields = treatSecondAsOpts
    ? {}
    : isStructSchema(fieldsOrStruct)
      ? fieldsOrStruct.fields
      : isObjectRecord(fieldsOrStruct)
        ? toStructFields(fieldsOrStruct)
        : {};

  const httpStatus = opts.httpStatus ?? 422;
  const description = opts.description ?? opts.message;
  const fieldIRs = extractRejectionFieldIRs(
    isStructSchema(fieldsOrStruct) ? fieldsOrStruct : fields
  );
  const hasMessageField = 'message' in fields;

  const rejectionMeta: RejectionMeta = {
    tag,
    httpStatus,
    ...(description !== undefined ? { description } : {}),
    ...(opts.message !== undefined ? { message: opts.message } : {}),
    ...(fieldIRs ? { fields: fieldIRs } : {}),
  };

  const Base = Schema.TaggedError<
    Cause.YieldableError & { readonly _tag: string; readonly name: string }
  >(tag)(tag, fields);

  class DefinedRejection extends Base {
    static readonly _kind = 'Rejection' as const;
    static readonly _tag = tag;
    static readonly rejectionMeta = rejectionMeta;

    readonly httpStatus = httpStatus;

    constructor(props?: Record<never, never> | Record<string, unknown>) {
      super({ ...(isObjectRecord(props) ? props : {}), _tag: tag });
    }

    override get message(): string {
      if (!hasMessageField && opts.message !== undefined) {
        return opts.message;
      }
      const baseMsg = super.message;
      if (baseMsg && baseMsg.length > 0) return baseMsg;
      return opts.message ?? tag;
    }
  }

  Object.defineProperty(DefinedRejection, 'name', {
    value: tag,
    configurable: true,
  });

  return DefinedRejection;
}

export const Rejection = {
  define: defineRejectionInternal,
} as const;

export function isRejectionClass(value: unknown): value is RejectionClass {
  return (
    typeof value === 'function' &&
    'rejectionMeta' in value &&
    isObjectRecord(value.rejectionMeta) &&
    typeof value.rejectionMeta.tag === 'string'
  );
}

export function extractRejectionMeta(errClass: ErrorClass | RejectionClass): RejectionMeta {
  if (isRejectionClass(errClass)) {
    return errClass.rejectionMeta;
  }
  return {
    tag: errClass.name,
    httpStatus: 422,
  };
}

export function resolveRejectionHttpStatus(errOrClass: unknown, fallback = 422): number {
  if (isRejectionClass(errOrClass)) {
    return errOrClass.rejectionMeta.httpStatus;
  }
  if (isObjectRecord(errOrClass)) {
    if (typeof errOrClass.httpStatus === 'number') {
      return errOrClass.httpStatus;
    }
    if (isRejectionClass(errOrClass.constructor)) {
      return errOrClass.constructor.rejectionMeta.httpStatus;
    }
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// 3. Entity-Level Cross-Field Invariants
// ---------------------------------------------------------------------------

export type InvariantCompareOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte';

const InvariantFieldNameSchema = Schema.String;
export type InvariantFieldName = typeof InvariantFieldNameSchema.Type;

export type InvariantFieldInput = InvariantFieldName | FieldRef<unknown>;

export type InvariantRejectionRef = ErrorClass | RejectionClass | string;

export type CompiledInvariantCompareRuleIR = {
  readonly fieldA: string;
  readonly op: InvariantCompareOp;
  readonly fieldB: string;
  readonly nullBehavior?: 'skip' | 'fail';
};

export type CompiledInvariantIR = {
  readonly name: string;
  readonly message: string;
  readonly rejectionTag: string;
  readonly httpStatus?: number;
  readonly fields: ReadonlyArray<string>;
  readonly compare?: CompiledInvariantCompareRuleIR;
};

export type EntityInvariantDef<TRecord = Readonly<Record<string, unknown>>> = {
  readonly _kind: 'Invariant';
  readonly name: string;
  readonly message: string;
  readonly rejection?: InvariantRejectionRef;
  readonly rejectionTag: string;
  readonly httpStatus?: number;
  readonly fields: ReadonlyArray<string>;
  readonly compare?: CompiledInvariantCompareRuleIR;
  check(record: TRecord): boolean;
  readonly toIR: () => CompiledInvariantIR;
};

export type InvariantDefineSpec<TRecord = Readonly<Record<string, unknown>>> = {
  readonly message: string;
  readonly rejection?: InvariantRejectionRef;
  readonly fields?: ReadonlyArray<InvariantFieldInput>;
  check(record: TRecord): boolean;
};

export type InvariantCompareOptions = {
  readonly message: string;
  readonly name?: string;
  readonly rejection?: InvariantRejectionRef;
  readonly nullBehavior?: 'skip' | 'fail';
};

export type InvariantEvaluationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly name: string;
      readonly tag: string;
      readonly message: string;
      readonly fields: ReadonlyArray<string>;
      readonly httpStatus?: number;
    };

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function resolveFieldName(field: InvariantFieldInput): string {
  return typeof field === 'string' ? field : field.__field;
}

function resolveInvariantRejection(rejection: InvariantRejectionRef | undefined): {
  readonly tag: string;
  readonly httpStatus?: number;
} {
  if (!rejection) return { tag: 'InvariantViolation' };
  if (typeof rejection === 'string') return { tag: rejection };
  const meta = extractRejectionMeta(rejection);
  return { tag: meta.tag, httpStatus: meta.httpStatus };
}

function tryParseDateMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? undefined : ms;
  }
  if (typeof value === 'string' && ISO_DATE_RE.test(value.trim())) {
    const ms = Date.parse(value.trim());
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

function applyCompareOp(op: InvariantCompareOp, a: number | string, b: number | string): boolean {
  switch (op) {
    case 'eq':
      return a === b;
    case 'neq':
      return a !== b;
    case 'gt':
      return a > b;
    case 'gte':
      return a >= b;
    case 'lt':
      return a < b;
    case 'lte':
      return a <= b;
  }
}

const ORDERING_COMPARE_OPS = new Set<InvariantCompareOp>(['gt', 'gte', 'lt', 'lte']);

function evaluateNullishCompare(
  rule: CompiledInvariantCompareRuleIR,
  a: unknown,
  b: unknown
): boolean {
  if (rule.nullBehavior === 'fail') return false;
  if (rule.nullBehavior === 'skip' || ORDERING_COMPARE_OPS.has(rule.op)) return true;
  return rule.op === 'eq' ? a === b : a !== b;
}

function evaluateNonNullCompare(op: InvariantCompareOp, a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return !Number.isNaN(a) && !Number.isNaN(b) && applyCompareOp(op, a, b);
  }
  const aDateMs = tryParseDateMs(a);
  const bDateMs = tryParseDateMs(b);
  if (aDateMs !== undefined && bDateMs !== undefined) {
    return applyCompareOp(op, aDateMs, bDateMs);
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return applyCompareOp(op, a, b);
  }
  if (op === 'eq') return a === b;
  if (op === 'neq') return a !== b;
  return false;
}

export function evaluateCompareRule(
  rule: CompiledInvariantCompareRuleIR,
  candidateRecord: Readonly<Record<string, unknown>>
): boolean {
  const a = candidateRecord[rule.fieldA];
  const b = candidateRecord[rule.fieldB];
  if (a === null || a === undefined || b === null || b === undefined) {
    return evaluateNullishCompare(rule, a, b);
  }
  return evaluateNonNullCompare(rule.op, a, b);
}

export const Invariant = {
  define<TRecord = Readonly<Record<string, unknown>>>(
    name: string,
    spec: InvariantDefineSpec<TRecord>
  ): EntityInvariantDef<TRecord> {
    const resolved = resolveInvariantRejection(spec.rejection);
    const fields = Array.from(new Set((spec.fields ?? []).map(resolveFieldName)));
    const toIR = (): CompiledInvariantIR => ({
      name,
      message: spec.message,
      rejectionTag: resolved.tag,
      ...(resolved.httpStatus !== undefined ? { httpStatus: resolved.httpStatus } : {}),
      fields,
    });
    return {
      _kind: 'Invariant',
      name,
      message: spec.message,
      ...(spec.rejection !== undefined ? { rejection: spec.rejection } : {}),
      rejectionTag: resolved.tag,
      ...(resolved.httpStatus !== undefined ? { httpStatus: resolved.httpStatus } : {}),
      fields,
      check(record) {
        return spec.check(record);
      },
      toIR,
    };
  },

  compare(
    fieldA: InvariantFieldInput,
    op: InvariantCompareOp,
    fieldB: InvariantFieldInput,
    opts: InvariantCompareOptions
  ): EntityInvariantDef {
    const fieldAName = resolveFieldName(fieldA);
    const fieldBName = resolveFieldName(fieldB);
    const name = opts.name ?? `${fieldAName}_${op}_${fieldBName}`;
    const resolved = resolveInvariantRejection(opts.rejection);
    const fields = fieldAName === fieldBName ? [fieldAName] : [fieldAName, fieldBName];
    const compareRule: CompiledInvariantCompareRuleIR = {
      fieldA: fieldAName,
      op,
      fieldB: fieldBName,
      ...(opts.nullBehavior ? { nullBehavior: opts.nullBehavior } : {}),
    };
    const toIR = (): CompiledInvariantIR => ({
      name,
      message: opts.message,
      rejectionTag: resolved.tag,
      ...(resolved.httpStatus !== undefined ? { httpStatus: resolved.httpStatus } : {}),
      fields,
      compare: compareRule,
    });
    return {
      _kind: 'Invariant',
      name,
      message: opts.message,
      ...(opts.rejection !== undefined ? { rejection: opts.rejection } : {}),
      rejectionTag: resolved.tag,
      ...(resolved.httpStatus !== undefined ? { httpStatus: resolved.httpStatus } : {}),
      fields,
      compare: compareRule,
      check(record) {
        return evaluateCompareRule(compareRule, record);
      },
      toIR,
    };
  },
};

export function isEntityInvariantDef(value: unknown): value is EntityInvariantDef {
  return isObjectRecord(value) && value._kind === 'Invariant';
}

export function compileInvariantIR(
  inv: EntityInvariantDef | CompiledInvariantIR
): CompiledInvariantIR {
  return isEntityInvariantDef(inv) ? inv.toIR() : inv;
}

export function evaluateEntityInvariants(
  invariants: ReadonlyArray<EntityInvariantDef | CompiledInvariantIR>,
  candidateRecord: Readonly<Record<string, unknown>>
): InvariantEvaluationResult {
  for (const inv of invariants) {
    let passed = true;
    if (isEntityInvariantDef(inv)) {
      try {
        passed = Boolean(inv.check(candidateRecord));
      } catch {
        passed = false;
      }
    } else if (inv.compare) {
      passed = evaluateCompareRule(inv.compare, candidateRecord);
    }

    if (!passed) {
      return {
        ok: false,
        name: inv.name,
        tag: inv.rejectionTag,
        message: inv.message,
        fields: [...inv.fields],
        ...(inv.httpStatus !== undefined ? { httpStatus: inv.httpStatus } : {}),
      };
    }
  }
  return { ok: true };
}

export type { EntityLike };
