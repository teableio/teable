import type {
  ComputedConditionalLookupDef,
  ComputedConditionalRollupDef,
  FieldFormattingSpec,
  NormalizedLogicalFilterGroup,
} from './extended-fields-dsl';
import { DomainCompileError, type FieldRef, type QueryPredicateIR } from './types';

export type FormulaValueType = 'number' | 'string' | 'boolean' | 'date';

export type ComputedPipe<Self> = {
  pipe<A>(ab: (a: Self) => A): A;
  pipe<A, B>(ab: (a: Self) => A, bc: (b: A) => B): B;
  pipe<A, B, C>(ab: (a: Self) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  pipe<A, B, C, D>(ab: (a: Self) => A, bc: (b: A) => B, cd: (c: B) => C, de: (d: C) => D): D;
};

export type FormulaExpr<T = unknown> = {
  readonly _kind: 'FormulaExpr';
  readonly _type?: T;
  readonly expression: string;
  readonly referencedFields: ReadonlyArray<string>;
  readonly displayName?: string;
  readonly precision?: number;
  readonly formatting?: FieldFormattingSpec;
  readonly hasRawBraces?: boolean;
  readonly valueType?: FormulaValueType;
  readonly evaluate?: (record: Readonly<Record<string, unknown>>) => unknown;
  pipe<A>(ab: (a: FormulaExpr<T>) => A): A;
  pipe<A, B>(ab: (a: FormulaExpr<T>) => A, bc: (b: A) => B): B;
  pipe<A, B, C>(ab: (a: FormulaExpr<T>) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  pipe<A, B, C, D>(
    ab: (a: FormulaExpr<T>) => A,
    bc: (b: A) => B,
    cd: (c: B) => C,
    de: (d: C) => D
  ): D;
  label(displayName: string): FormulaExpr<T>;
  add(
    this: [Extract<T, number>] extends [never] ? never : FormulaExpr<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  sub(
    this: [Extract<T, number>] extends [never] ? never : FormulaExpr<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  mul(
    this: [Extract<T, number>] extends [never] ? never : FormulaExpr<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  div(
    this: [Extract<T, number>] extends [never] ? never : FormulaExpr<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
};

export type ComputedLookupDef<T = unknown> = {
  readonly _kind: 'ComputedLookup';
  readonly _type?: T;
  readonly relationField: string;
  readonly targetField: string;
  readonly displayName?: string;
  readonly formatting?: FieldFormattingSpec;
  readonly inverseSourceEntity?: string;
  readonly inverseLinkField?: string;
  pipe<A>(ab: (a: ComputedLookupDef<T>) => A): A;
  pipe<A, B>(ab: (a: ComputedLookupDef<T>) => A, bc: (b: A) => B): B;
  pipe<A, B, C>(ab: (a: ComputedLookupDef<T>) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  pipe<A, B, C, D>(
    ab: (a: ComputedLookupDef<T>) => A,
    bc: (b: A) => B,
    cd: (c: B) => C,
    de: (d: C) => D
  ): D;
  label(displayName: string): ComputedLookupDef<T>;
};

export type ComputedRollupDef<T = number> = {
  readonly _kind: 'ComputedRollup';
  readonly _type?: T;
  readonly relationField: string;
  readonly targetField: string;
  readonly expression: string;
  readonly filter?: NormalizedLogicalFilterGroup;
  readonly displayName?: string;
  readonly formatting?: FieldFormattingSpec;
  readonly inverseSourceEntity?: string;
  readonly inverseLinkField?: string;
  pipe<A>(ab: (a: ComputedRollupDef<T>) => A): A;
  pipe<A, B>(ab: (a: ComputedRollupDef<T>) => A, bc: (b: A) => B): B;
  pipe<A, B, C>(ab: (a: ComputedRollupDef<T>) => A, bc: (b: A) => B, cd: (c: B) => C): C;
  pipe<A, B, C, D>(
    ab: (a: ComputedRollupDef<T>) => A,
    bc: (b: A) => B,
    cd: (c: B) => C,
    de: (d: C) => D
  ): D;
  label(displayName: string): ComputedRollupDef<T>;
};

export type ComputedFieldSpec =
  | FormulaExpr<unknown>
  | ComputedLookupDef<unknown>
  | ComputedRollupDef<unknown>
  | ComputedConditionalRollupDef<unknown>
  | ComputedConditionalLookupDef<unknown>;

export type FormulaOperand<T = unknown> =
  | FieldRef<T>
  | FormulaExpr<T>
  | (T extends object ? never : T);

export type NumericFieldRefLike = {
  readonly __entity: string;
  readonly __field: string;
  readonly __phantom?: number | undefined;
};

export type StringFieldRefLike = {
  readonly __entity: string;
  readonly __field: string;
  readonly __phantom?: string | undefined;
};

export type NumericOperand =
  | FieldRef<number>
  | FieldRef<number | undefined>
  | NumericFieldRefLike
  | FormulaExpr<number>
  | number;

export type StringOperand =
  | FieldRef<string>
  | FieldRef<string | undefined>
  | StringFieldRefLike
  | FormulaExpr<string>
  | string;

export type FormulaCondition = FormulaExpr<boolean> | QueryPredicateIR;

export type TemplateFormulaValue =
  | FieldRef<unknown>
  | FormulaExpr<unknown>
  | string
  | number
  | boolean;

function isNonNullObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

export function isFormulaExpr(value: unknown): value is FormulaExpr {
  return isNonNullObject(value) && '_kind' in value && value._kind === 'FormulaExpr';
}

export function isComputedLookupDef(value: unknown): value is ComputedLookupDef {
  return isNonNullObject(value) && '_kind' in value && value._kind === 'ComputedLookup';
}

export function isComputedRollupDef(value: unknown): value is ComputedRollupDef {
  return isNonNullObject(value) && '_kind' in value && value._kind === 'ComputedRollup';
}

type FieldRefLike = {
  readonly __entity: string;
  readonly __field: string;
};

function isFieldRefValue(value: unknown): value is FieldRef<unknown> {
  return (
    isNonNullObject(value) &&
    '__entity' in value &&
    typeof value.__entity === 'string' &&
    '__field' in value &&
    typeof value.__field === 'string'
  );
}

function isQueryPredicateValue(value: unknown): value is QueryPredicateIR {
  return (
    isNonNullObject(value) &&
    !isFormulaExpr(value) &&
    'entity' in value &&
    typeof value.entity === 'string' &&
    'field' in value &&
    typeof value.field === 'string' &&
    'operator' in value &&
    typeof value.operator === 'string'
  );
}

function escapeFormulaString(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function mergeRefs(...chunks: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const list of chunks) {
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        ordered.push(item);
      }
    }
  }
  return ordered;
}

type CompiledOperand = {
  readonly expression: string;
  readonly refs: ReadonlyArray<string>;
  readonly evalValue: (rec: Readonly<Record<string, unknown>>) => unknown;
};

function compileOperand(operand: unknown): CompiledOperand {
  if (isFieldRefValue(operand)) {
    return {
      expression: `{${operand.__field}}`,
      refs: [operand.__field],
      evalValue: (rec) => rec[operand.__field],
    };
  }
  if (isFormulaExpr(operand)) {
    return {
      expression: operand.expression,
      refs: operand.referencedFields,
      evalValue: (rec) => operand.evaluate?.(rec),
    };
  }
  if (typeof operand === 'string') {
    return { expression: escapeFormulaString(operand), refs: [], evalValue: () => operand };
  }
  if (typeof operand === 'number') {
    return { expression: String(operand), refs: [], evalValue: () => operand };
  }
  if (typeof operand === 'boolean') {
    return { expression: operand ? 'TRUE' : 'FALSE', refs: [], evalValue: () => operand };
  }
  return { expression: 'BLANK()', refs: [], evalValue: () => null };
}

function makePipeMethod<Self>(getTarget: () => Self): ComputedPipe<Self>['pipe'] {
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

function makeMathMethod<T>(
  op: '+' | '-' | '*' | '/'
): (
  this: [Extract<T, number>] extends [never] ? never : FormulaExpr<T>,
  other: NumericOperand
) => FormulaExpr<number> {
  return function (other) {
    return binaryMathExpr(op, this, other);
  };
}

export function makeFormulaExpr<T>(
  spec: Omit<FormulaExpr<T>, '_kind' | 'add' | 'sub' | 'mul' | 'div' | 'label' | 'pipe'>
): FormulaExpr<T> {
  const exprObj: FormulaExpr<T> = {
    _kind: 'FormulaExpr',
    ...spec,
    label: (displayName: string) => makeFormulaExpr<T>({ ...spec, displayName }),
    pipe: makePipeMethod(() => exprObj),
    add: makeMathMethod<T>('+'),
    sub: makeMathMethod<T>('-'),
    mul: makeMathMethod<T>('*'),
    div: makeMathMethod<T>('/'),
  };
  return exprObj;
}

export function makeComputedLookupDef<T = unknown>(
  spec: Omit<ComputedLookupDef<T>, '_kind' | 'label' | 'pipe'>
): ComputedLookupDef<T> {
  const defObj: ComputedLookupDef<T> = {
    _kind: 'ComputedLookup',
    ...spec,
    label: (displayName: string) => makeComputedLookupDef<T>({ ...spec, displayName }),
    pipe: makePipeMethod(() => defObj),
  };
  return defObj;
}

export function makeComputedRollupDef<T = number>(
  spec: Omit<ComputedRollupDef<T>, '_kind' | 'label' | 'pipe'>
): ComputedRollupDef<T> {
  const defObj: ComputedRollupDef<T> = {
    _kind: 'ComputedRollup',
    ...spec,
    label: (displayName: string) => makeComputedRollupDef<T>({ ...spec, displayName }),
    pipe: makePipeMethod(() => defObj),
  };
  return defObj;
}

function wrapInParensIfInfix(exprText: string): string {
  return /[+\-*/=<>!&|]/.test(exprText) && !/^[A-Z0-9_]+\(.*\)$/.test(exprText)
    ? `(${exprText})`
    : exprText;
}

function inferOperandValueType(operand: unknown): FormulaValueType | undefined {
  if (isFormulaExpr(operand)) return operand.valueType;
  if (typeof operand === 'number') return 'number';
  if (typeof operand === 'string') return 'string';
  if (typeof operand === 'boolean') return 'boolean';
  return undefined;
}

function binaryMathExpr(
  op: '+' | '-' | '*' | '/',
  left: unknown,
  right: unknown
): FormulaExpr<number> {
  const l = compileOperand(left);
  const r = compileOperand(right);
  const evalFn = (rec: Readonly<Record<string, unknown>>): number => {
    const lv = Number(l.evalValue(rec) ?? 0);
    const rv = Number(r.evalValue(rec) ?? 0);
    if (op === '+') return lv + rv;
    if (op === '-') return lv - rv;
    if (op === '*') return lv * rv;
    return rv === 0 ? 0 : lv / rv;
  };
  return makeFormulaExpr<number>({
    expression: `${wrapInParensIfInfix(l.expression)}${op}${wrapInParensIfInfix(r.expression)}`,
    referencedFields: mergeRefs(l.refs, r.refs),
    valueType: 'number',
    evaluate: evalFn,
  });
}

function comparisonExpr(
  op: '=' | '!=' | '>' | '>=' | '<' | '<=',
  left: unknown,
  right: unknown
): FormulaExpr<boolean> {
  const l = compileOperand(left);
  const r = compileOperand(right);
  const evalFn = (rec: Readonly<Record<string, unknown>>): boolean => {
    const lv = l.evalValue(rec);
    const rv = r.evalValue(rec);
    if (op === '=') return lv === rv;
    if (op === '!=') return lv !== rv;
    return typeof lv === 'number' && typeof rv === 'number'
      ? op === '>'
        ? lv > rv
        : op === '>='
          ? lv >= rv
          : op === '<'
            ? lv < rv
            : lv <= rv
      : false;
  };
  return makeFormulaExpr<boolean>({
    expression: `${l.expression}${op}${r.expression}`,
    referencedFields: mergeRefs(l.refs, r.refs),
    valueType: 'boolean',
    evaluate: evalFn,
  });
}

function compileMembershipFormulaExpr(
  fRef: FieldRefLike,
  operator: 'isAnyOf' | 'isNoneOf',
  rawValue: unknown
): FormulaExpr<boolean> {
  const isNone = operator === 'isNoneOf';
  const items = Array.isArray(rawValue) ? rawValue : [];
  if (items.length === 0) {
    return makeFormulaExpr<boolean>({
      expression: isNone ? 'TRUE()' : 'FALSE()',
      referencedFields: [],
      valueType: 'boolean',
      evaluate: () => isNone,
    });
  }
  const cmpOp = isNone ? '!=' : '=';
  const parts = items.map((v) => comparisonExpr(cmpOp, fRef, v));
  if (parts.length === 1) return parts[0]!;
  return makeFormulaExpr<boolean>({
    expression: `${isNone ? 'AND' : 'OR'}(${parts.map((p) => p.expression).join(',')})`,
    referencedFields: [fRef.__field],
    valueType: 'boolean',
    evaluate: (rec) =>
      isNone
        ? parts.every((p) => Boolean(p.evaluate?.(rec)))
        : parts.some((p) => Boolean(p.evaluate?.(rec))),
  });
}

export function predicateToFormulaExpr(cond: FormulaCondition): FormulaExpr<boolean> {
  if (isFormulaExpr(cond)) return cond;
  if (!isQueryPredicateValue(cond)) {
    throw new DomainCompileError([
      {
        code: 'INVALID_FORMULA_CONDITION',
        path: 'formula',
        message: 'Expected FormulaExpr<boolean> or FieldRef predicate condition',
      },
    ]);
  }
  const fRef: FieldRefLike = { __entity: cond.entity, __field: cond.field };
  switch (cond.operator) {
    case 'is':
      return comparisonExpr('=', fRef, cond.value);
    case 'isNot':
      return comparisonExpr('!=', fRef, cond.value);
    case 'isGreater':
      return comparisonExpr('>', fRef, cond.value);
    case 'isGreaterEqual':
      return comparisonExpr('>=', fRef, cond.value);
    case 'isLess':
      return comparisonExpr('<', fRef, cond.value);
    case 'isLessEqual':
      return comparisonExpr('<=', fRef, cond.value);
    case 'isEmpty':
      return makeFormulaExpr<boolean>({
        expression: `LEN({${cond.field}}&"")=0`,
        referencedFields: [cond.field],
        valueType: 'boolean',
        evaluate: (rec) => {
          const val = rec[cond.field];
          return val === null || val === undefined || val === '';
        },
      });
    case 'isNotEmpty':
      return makeFormulaExpr<boolean>({
        expression: `LEN({${cond.field}}&"")>0`,
        referencedFields: [cond.field],
        valueType: 'boolean',
        evaluate: (rec) => {
          const val = rec[cond.field];
          return val !== null && val !== undefined && val !== '';
        },
      });
    case 'contains': {
      const needle = String(cond.value ?? '');
      return makeFormulaExpr<boolean>({
        expression: `FIND(${escapeFormulaString(needle)},{${cond.field}}&"")>0`,
        referencedFields: [cond.field],
        valueType: 'boolean',
        evaluate: (rec) => String(rec[cond.field] ?? '').includes(needle),
      });
    }
    case 'isAnyOf':
    case 'isNoneOf':
      return compileMembershipFormulaExpr(fRef, cond.operator, cond.value);
    default:
      throw new DomainCompileError([
        {
          code: 'UNSUPPORTED_PREDICATE_OPERATOR',
          path: 'formula',
          message: `Unsupported predicate operator '${cond.operator}' in formula condition`,
        },
      ]);
  }
}

function appendTemplateValue(
  val: TemplateFormulaValue,
  refs: string[]
): { readonly text: string; readonly hasRawBraces: boolean } {
  if (isFieldRefValue(val)) {
    if (!refs.includes(val.__field)) refs.push(val.__field);
    return { text: `{${val.__field}}`, hasRawBraces: false };
  }
  if (isFormulaExpr(val)) {
    for (const r of val.referencedFields) {
      if (!refs.includes(r)) refs.push(r);
    }
    return { text: `(${val.expression})`, hasRawBraces: Boolean(val.hasRawBraces) };
  }
  if (typeof val === 'string') {
    return { text: escapeFormulaString(val), hasRawBraces: false };
  }
  if (typeof val === 'number') {
    return { text: String(val), hasRawBraces: false };
  }
  return { text: val ? 'TRUE' : 'FALSE', hasRawBraces: false };
}

export function expr<T = unknown>(
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<TemplateFormulaValue>
): FormulaExpr<T> {
  let out = '';
  const refs: string[] = [];
  let hasRawBraces = false;
  for (let i = 0; i < strings.length; i += 1) {
    const chunk = strings[i] ?? '';
    if (/\{[^{}]+\}/.test(chunk)) hasRawBraces = true;
    out += chunk;
    if (i < values.length) {
      const part = appendTemplateValue(values[i]!, refs);
      out += part.text;
      if (part.hasRawBraces) hasRawBraces = true;
    }
  }
  const chunks = strings.map((chunk) => chunk.trim());
  const operator = chunks[1];
  const binary =
    chunks.length === 3 &&
    !chunks[0] &&
    !chunks[2] &&
    (operator === '+' || operator === '-' || operator === '*' || operator === '/')
      ? binaryMathExpr(operator, values[0], values[1])
      : undefined;
  const single = chunks.length === 2 && chunks.every((chunk) => !chunk);
  return makeFormulaExpr<T>({
    evaluate: binary?.evaluate ?? (single ? compileOperand(values[0]).evalValue : undefined),
    expression: out,
    referencedFields: refs,
    ...(hasRawBraces ? { hasRawBraces: true } : {}),
  });
}

export function withPrecision<T>(formula: FormulaExpr<T>, precision: number): FormulaExpr<T> {
  return makeFormulaExpr<T>({
    expression: formula.expression,
    referencedFields: formula.referencedFields,
    evaluate: formula.evaluate,
    ...(formula.hasRawBraces ? { hasRawBraces: true } : {}),
    ...(formula.valueType ? { valueType: formula.valueType } : {}),
    ...(formula.displayName !== undefined ? { displayName: formula.displayName } : {}),
    ...(formula.formatting !== undefined ? { formatting: formula.formatting } : {}),
    precision,
  });
}

export function makeNumericBinaryFromField(
  field: FieldRef<unknown>,
  op: '+' | '-' | '*' | '/',
  other: NumericOperand
): FormulaExpr<number> {
  return binaryMathExpr(op, field, other);
}

export const fn = {
  if<A, B = A>(
    cond: FormulaCondition,
    thenVal: FormulaOperand<A>,
    elseVal: FormulaOperand<B>
  ): FormulaExpr<[A] extends [number] ? ([B] extends [number] ? number : A | B) : A | B> {
    type Res = [A] extends [number] ? ([B] extends [number] ? number : A | B) : A | B;
    const c = predicateToFormulaExpr(cond);
    const t = compileOperand(thenVal);
    const e = compileOperand(elseVal);
    const thenType = inferOperandValueType(thenVal);
    const elseType = inferOperandValueType(elseVal);
    const valueType = thenType && thenType === elseType ? thenType : undefined;
    return makeFormulaExpr<Res>({
      expression: `IF(${c.expression},${t.expression},${e.expression})`,
      referencedFields: mergeRefs(c.referencedFields, t.refs, e.refs),
      ...(valueType ? { valueType } : {}),
      evaluate: (rec) => (c.evaluate?.(rec) ? t.evalValue(rec) : e.evalValue(rec)),
    });
  },

  and(...conditions: ReadonlyArray<FormulaCondition>): FormulaExpr<boolean> {
    const parts = conditions.map(predicateToFormulaExpr);
    return makeFormulaExpr<boolean>({
      expression: `AND(${parts.map((p) => p.expression).join(',')})`,
      referencedFields: mergeRefs(...parts.map((p) => p.referencedFields)),
      valueType: 'boolean',
      evaluate: (rec) => parts.every((p) => Boolean(p.evaluate?.(rec))),
    });
  },

  or(...conditions: ReadonlyArray<FormulaCondition>): FormulaExpr<boolean> {
    const parts = conditions.map(predicateToFormulaExpr);
    return makeFormulaExpr<boolean>({
      expression: `OR(${parts.map((p) => p.expression).join(',')})`,
      referencedFields: mergeRefs(...parts.map((p) => p.referencedFields)),
      valueType: 'boolean',
      evaluate: (rec) => parts.some((p) => Boolean(p.evaluate?.(rec))),
    });
  },

  not(condition: FormulaCondition): FormulaExpr<boolean> {
    const c = predicateToFormulaExpr(condition);
    return makeFormulaExpr<boolean>({
      expression: `NOT(${c.expression})`,
      referencedFields: c.referencedFields,
      valueType: 'boolean',
      evaluate: (rec) => !c.evaluate?.(rec),
    });
  },

  eq<T>(left: FormulaOperand<T>, right: FormulaOperand<T>): FormulaExpr<boolean> {
    return comparisonExpr('=', left, right);
  },

  neq<T>(left: FormulaOperand<T>, right: FormulaOperand<T>): FormulaExpr<boolean> {
    return comparisonExpr('!=', left, right);
  },

  gt(left: NumericOperand, right: NumericOperand): FormulaExpr<boolean> {
    return comparisonExpr('>', left, right);
  },

  gte(left: NumericOperand, right: NumericOperand): FormulaExpr<boolean> {
    return comparisonExpr('>=', left, right);
  },

  lt(left: NumericOperand, right: NumericOperand): FormulaExpr<boolean> {
    return comparisonExpr('<', left, right);
  },

  lte(left: NumericOperand, right: NumericOperand): FormulaExpr<boolean> {
    return comparisonExpr('<=', left, right);
  },

  add: (...terms: ReadonlyArray<NumericOperand>): FormulaExpr<number> => {
    const compiled = terms.map(compileOperand);
    return makeFormulaExpr<number>({
      expression: compiled.map((c) => wrapInParensIfInfix(c.expression)).join('+'),
      referencedFields: mergeRefs(...compiled.map((c) => c.refs)),
      valueType: 'number',
      evaluate: (rec) => compiled.reduce((acc, c) => acc + Number(c.evalValue(rec) ?? 0), 0),
    });
  },

  sub: (left: NumericOperand, right: NumericOperand): FormulaExpr<number> =>
    binaryMathExpr('-', left, right),

  mul: (...factors: ReadonlyArray<NumericOperand>): FormulaExpr<number> => {
    const compiled = factors.map(compileOperand);
    return makeFormulaExpr<number>({
      expression: compiled.map((c) => wrapInParensIfInfix(c.expression)).join('*'),
      referencedFields: mergeRefs(...compiled.map((c) => c.refs)),
      valueType: 'number',
      evaluate: (rec) => compiled.reduce((acc, c) => acc * Number(c.evalValue(rec) ?? 0), 1),
    });
  },

  div: (left: NumericOperand, right: NumericOperand): FormulaExpr<number> =>
    binaryMathExpr('/', left, right),

  round: (val: NumericOperand, digits: NumericOperand = 0): FormulaExpr<number> => {
    const v = compileOperand(val);
    const d = compileOperand(digits);
    return makeFormulaExpr<number>({
      expression: `ROUND(${v.expression},${d.expression})`,
      referencedFields: mergeRefs(v.refs, d.refs),
      valueType: 'number',
      evaluate: (rec) => {
        const factor = 10 ** Number(d.evalValue(rec) ?? 0);
        return Math.round(Number(v.evalValue(rec) ?? 0) * factor) / factor;
      },
    });
  },

  abs: (val: NumericOperand): FormulaExpr<number> => {
    const v = compileOperand(val);
    return makeFormulaExpr<number>({
      expression: `ABS(${v.expression})`,
      referencedFields: v.refs,
      valueType: 'number',
      evaluate: (rec) => Math.abs(Number(v.evalValue(rec) ?? 0)),
    });
  },

  min: (...vals: ReadonlyArray<NumericOperand>): FormulaExpr<number> => {
    const compiled = vals.map(compileOperand);
    return makeFormulaExpr<number>({
      expression: `MIN(${compiled.map((c) => c.expression).join(',')})`,
      referencedFields: mergeRefs(...compiled.map((c) => c.refs)),
      valueType: 'number',
      evaluate: (rec) => Math.min(...compiled.map((c) => Number(c.evalValue(rec) ?? 0))),
    });
  },

  max: (...vals: ReadonlyArray<NumericOperand>): FormulaExpr<number> => {
    const compiled = vals.map(compileOperand);
    return makeFormulaExpr<number>({
      expression: `MAX(${compiled.map((c) => c.expression).join(',')})`,
      referencedFields: mergeRefs(...compiled.map((c) => c.refs)),
      valueType: 'number',
      evaluate: (rec) => Math.max(...compiled.map((c) => Number(c.evalValue(rec) ?? 0))),
    });
  },

  concat: (...parts: ReadonlyArray<StringOperand | NumericOperand>): FormulaExpr<string> => {
    const compiled = parts.map(compileOperand);
    return makeFormulaExpr<string>({
      expression: `CONCATENATE(${compiled.map((c) => c.expression).join(',')})`,
      referencedFields: mergeRefs(...compiled.map((c) => c.refs)),
      valueType: 'string',
      evaluate: (rec) => compiled.map((c) => String(c.evalValue(rec) ?? '')).join(''),
    });
  },

  lower: (val: StringOperand): FormulaExpr<string> => {
    const v = compileOperand(val);
    return makeFormulaExpr<string>({
      expression: `LOWER(${v.expression})`,
      referencedFields: v.refs,
      valueType: 'string',
      evaluate: (rec) => String(v.evalValue(rec) ?? '').toLowerCase(),
    });
  },

  upper: (val: StringOperand): FormulaExpr<string> => {
    const v = compileOperand(val);
    return makeFormulaExpr<string>({
      expression: `UPPER(${v.expression})`,
      referencedFields: v.refs,
      valueType: 'string',
      evaluate: (rec) => String(v.evalValue(rec) ?? '').toUpperCase(),
    });
  },

  len: (val: StringOperand): FormulaExpr<number> => {
    const v = compileOperand(val);
    return makeFormulaExpr<number>({
      expression: `LEN(${v.expression})`,
      referencedFields: v.refs,
      valueType: 'number',
      evaluate: (rec) => String(v.evalValue(rec) ?? '').length,
    });
  },

  coalesce<T>(val: FormulaOperand<T | undefined>, fallback: FormulaOperand<T>): FormulaExpr<T> {
    const v = compileOperand(val);
    const fb = compileOperand(fallback);
    const valType = inferOperandValueType(val);
    const fbType = inferOperandValueType(fallback);
    const valueType = valType && valType === fbType ? valType : undefined;
    return makeFormulaExpr<T>({
      expression: `IF(${v.expression},${v.expression},${fb.expression})`,
      referencedFields: mergeRefs(v.refs, fb.refs),
      ...(valueType ? { valueType } : {}),
      evaluate: (rec) => {
        const raw = v.evalValue(rec);
        return raw !== undefined && raw !== null && raw !== '' ? raw : fb.evalValue(rec);
      },
    });
  },

  isEmpty: (val: FieldRef<unknown>): FormulaExpr<boolean> =>
    predicateToFormulaExpr({ entity: val.__entity, field: val.__field, operator: 'isEmpty' }),

  isNotEmpty: (val: FieldRef<unknown>): FormulaExpr<boolean> =>
    predicateToFormulaExpr({ entity: val.__entity, field: val.__field, operator: 'isNotEmpty' }),
} as const;
