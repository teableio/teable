import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import {
  TEABLE_FIELD_ANNOTATION,
  type AttachmentFieldOptions,
  type LinkTargetEntity,
  type TeableFieldAnnotation,
} from './annotations';
import {
  readExtendedFieldAnnotation,
  type TeableExtendedFieldAnnotation,
} from './extended-fields-dsl';
import type { CompiledFieldIR, QueryParamIR, TeableFieldKind, TypedStructFieldIR } from './types';

const UNIQUE_ANNOTATION = Symbol.for('@teable/v2-domain/unique');

export function extractFormulaReferences(expression: string): ReadonlyArray<string> {
  const refs: string[] = [];
  const regex = /\{([^{}]+)\}/g;
  let match: RegExpExecArray | null = regex.exec(expression);
  while (match !== null) {
    const key = match[1]?.trim();
    if (key && !refs.includes(key)) {
      refs.push(key);
    }
    match = regex.exec(expression);
  }
  return refs;
}

export type SchemaAstFieldMeta = {
  readonly baseAst: SchemaAST.AST;
  readonly optional: boolean;
  readonly notNull: boolean;
  readonly unique: boolean;
  readonly isInt: boolean;
  readonly brand?: string;
  readonly isDate: boolean;
  readonly teableMeta: TeableFieldAnnotation;
  readonly extendedMeta?: TeableExtendedFieldAnnotation;
  readonly attachmentOptions?: AttachmentFieldOptions;
};

function readOwnProp(obj: object, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

function isRecordObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isSchemaLikeContainer(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function isTeableFieldAnnotation(value: unknown): value is TeableFieldAnnotation {
  return typeof value === 'object' && value !== null;
}

function resolveEntityBrandNameLocal(entityName: string): string {
  return entityName.endsWith('Id') ? entityName : `${entityName}Id`;
}

function isIdBrandCandidate(brand: string, fieldName: string): boolean {
  return (
    fieldName === 'id' ||
    fieldName.endsWith('Id') ||
    fieldName.endsWith('Ids') ||
    brand.endsWith('Id')
  );
}

function collectBrandCandidateChildren(container: object): ReadonlyArray<unknown> {
  const children: unknown[] = [readOwnProp(container, 'schema'), readOwnProp(container, 'value')];
  for (const listKey of ['members', 'types', 'rest', 'elements'] as const) {
    const listVal = readOwnProp(container, listKey);
    if (Array.isArray(listVal)) {
      const items: ReadonlyArray<unknown> = listVal;
      children.push(...items);
    }
  }
  return children;
}

export function extractBrandFromSchema(
  schema: unknown,
  seen = new Set<unknown>()
): string | undefined {
  if (!isSchemaLikeContainer(schema)) {
    return undefined;
  }
  if (seen.has(schema)) return undefined;
  seen.add(schema);

  const identifier = readOwnProp(schema, 'identifier');
  if (typeof identifier === 'string' && identifier.length > 0) {
    return identifier;
  }

  for (const child of collectBrandCandidateChildren(schema)) {
    const inner = extractBrandFromSchema(child, seen);
    if (inner) return inner;
  }

  return undefined;
}

function collectChecks(node: SchemaAST.AST): ReadonlyArray<SchemaAST.Check<unknown>> {
  if (!node.checks) return [];
  const out: SchemaAST.Check<unknown>[] = [];
  const visit = (check: SchemaAST.Check<unknown>): void => {
    if (check._tag === 'FilterGroup') {
      for (const inner of check.checks) {
        visit(inner);
      }
    } else {
      out.push(check);
    }
  };
  for (const check of node.checks) {
    visit(check);
  }
  return out;
}

function collectNodeAnnotationMaps(node: SchemaAST.AST): ReadonlyArray<object> {
  const maps: object[] = [];
  if (node.annotations) maps.push(node.annotations);
  for (const check of collectChecks(node)) {
    if (check.annotations) maps.push(check.annotations);
  }
  if (node.context?.annotations) {
    maps.push(node.context.annotations);
  }
  return maps;
}

function readBrand(node: SchemaAST.AST): string | undefined {
  for (const anns of collectNodeAnnotationMaps(node)) {
    const legacyBrand = readOwnProp(anns, Symbol.for('effect/Brand'));
    if (Array.isArray(legacyBrand) && legacyBrand.length > 0) {
      return String(legacyBrand[0]);
    }
  }
  return undefined;
}

function hasUniqueAnnotation(node: SchemaAST.AST): boolean {
  return collectNodeAnnotationMaps(node).some((anns) =>
    Boolean(readOwnProp(anns, UNIQUE_ANNOTATION))
  );
}

function mergeTeableMeta(
  lower: TeableFieldAnnotation,
  upper: TeableFieldAnnotation
): TeableFieldAnnotation {
  return {
    ...lower,
    ...upper,
    ...(lower.link || upper.link ? { link: { ...lower.link, ...upper.link } } : {}),
    ...(lower.attachmentOptions || upper.attachmentOptions
      ? {
          attachmentOptions: {
            ...lower.attachmentOptions,
            ...upper.attachmentOptions,
          },
        }
      : {}),
  };
}

function readTeableMeta(
  node: SchemaAST.AST,
  current: TeableFieldAnnotation
): TeableFieldAnnotation {
  let acc = current;
  for (const anns of collectNodeAnnotationMaps(node)) {
    const ann = readOwnProp(anns, TEABLE_FIELD_ANNOTATION);
    if (isTeableFieldAnnotation(ann)) {
      acc = mergeTeableMeta(ann, acc);
    }
  }
  return acc;
}

function readIdentifier(node: SchemaAST.AST): string | undefined {
  return SchemaAST.resolveIdentifier(node);
}

function isNullishAst(node: SchemaAST.AST): boolean {
  return (
    node._tag === 'Undefined' ||
    node._tag === 'Null' ||
    (node._tag === 'Literal' && node.literal === null)
  );
}

function stepUnwrap(node: SchemaAST.AST): {
  next?: SchemaAST.AST;
  optional?: boolean;
  dateHint?: boolean;
} {
  if (node._tag === 'Union') {
    const nonNullish = node.types.filter((t) => !isNullishAst(t));
    const hadOptional = nonNullish.length < node.types.length;
    if (nonNullish.length === 1 && nonNullish[0]) {
      return { next: nonNullish[0], optional: hadOptional };
    }
    return { optional: hadOptional };
  }
  return {};
}

type UnwrapState = {
  node: SchemaAST.AST;
  optional: boolean;
  notNull: boolean;
  unique: boolean;
  isInt: boolean;
  brand?: string;
  isDate: boolean;
  teableMeta: TeableFieldAnnotation;
};

const DATE_IDENTIFIERS = new Set([
  'Date',
  'DateFromString',
  'DateFromSelf',
  'DateTimeUtc',
  'DateTimeZoned',
]);

const DATE_REPRESENTATION_IDS = new Set<unknown>([
  'effect/schema/Date',
  'effect/schema/DateTimeUtc',
  'effect/schema/DateTimeZoned',
]);

function applyCheckHints(node: SchemaAST.AST, state: UnwrapState): void {
  for (const check of collectChecks(node)) {
    const anns = check.annotations;
    const rep = anns ? readOwnProp(anns, 'representation') : undefined;
    const repId = isRecordObject(rep) ? readOwnProp(rep, 'id') : undefined;
    if (repId === 'effect/schema/isInt') {
      state.isInt = true;
    }
    if (repId !== 'effect/schema/isMinLength') continue;
    const ac = anns ? readOwnProp(anns, 'arbitraryConstraint') : undefined;
    const acMinLen = isRecordObject(ac) ? readOwnProp(ac, 'minLength') : undefined;
    const repPayload = isRecordObject(rep) ? readOwnProp(rep, 'payload') : undefined;
    const repMinLen = isRecordObject(repPayload) ? readOwnProp(repPayload, 'minLength') : undefined;
    const minLen = acMinLen ?? repMinLen;
    if (typeof minLen === 'number' && minLen >= 1) {
      state.notNull = true;
    }
  }
}

function applyIdentifierHints(node: SchemaAST.AST, state: UnwrapState): void {
  const ident = readIdentifier(node);
  if (ident === 'NonEmptyString') state.notNull = true;
  if (ident === 'Int') state.isInt = true;
  if (ident && DATE_IDENTIFIERS.has(ident)) state.isDate = true;

  const rep = node.annotations ? readOwnProp(node.annotations, 'representation') : undefined;
  const repId = isRecordObject(rep) ? readOwnProp(rep, 'id') : undefined;
  if (DATE_REPRESENTATION_IDS.has(repId)) state.isDate = true;

  applyCheckHints(node, state);
}

function mergeExtendedAnnotations(
  startNode: SchemaAST.AST,
  baseNode: SchemaAST.AST,
  rawSchema: unknown
): TeableExtendedFieldAnnotation | undefined {
  const extFromRaw = rawSchema !== undefined ? readExtendedFieldAnnotation(rawSchema) : undefined;
  const extFromStart = readExtendedFieldAnnotation(startNode);
  const extFromBase = readExtendedFieldAnnotation(baseNode);
  if (!extFromBase && !extFromStart && !extFromRaw) return undefined;
  return { ...extFromBase, ...extFromStart, ...extFromRaw };
}

function inspectNode(
  startNode: SchemaAST.AST,
  isOptionalProp: boolean,
  propAnnotations?: object,
  rawSchema?: unknown
): SchemaAstFieldMeta {
  const propMetaRaw = propAnnotations
    ? readOwnProp(propAnnotations, TEABLE_FIELD_ANNOTATION)
    : undefined;
  const propMeta = isTeableFieldAnnotation(propMetaRaw) ? propMetaRaw : undefined;
  const state: UnwrapState = {
    node: startNode,
    optional: isOptionalProp,
    notNull: !isOptionalProp,
    unique: propAnnotations ? Boolean(readOwnProp(propAnnotations, UNIQUE_ANNOTATION)) : false,
    isInt: false,
    isDate: false,
    teableMeta: propMeta ? { ...propMeta } : {},
  };

  for (let guard = 0; guard < 16; guard++) {
    state.unique = state.unique || hasUniqueAnnotation(state.node);
    state.brand = state.brand ?? readBrand(state.node);
    state.teableMeta = readTeableMeta(state.node, state.teableMeta);
    applyIdentifierHints(state.node, state);

    const step = stepUnwrap(state.node);
    if (step.optional) {
      state.optional = true;
      state.notNull = false;
    }
    if (step.dateHint) state.isDate = true;
    if (!step.next) break;
    state.node = step.next;
  }

  if (state.node._tag !== 'Arrays' && !state.brand && rawSchema !== undefined) {
    state.brand = extractBrandFromSchema(rawSchema);
  }

  const extendedMeta = mergeExtendedAnnotations(startNode, state.node, rawSchema);

  return {
    baseAst: state.node,
    optional: state.optional,
    notNull: state.notNull,
    unique: state.unique,
    isInt: state.isInt,
    brand: state.brand,
    isDate: state.isDate,
    teableMeta: state.teableMeta,
    ...(extendedMeta ? { extendedMeta } : {}),
    ...(state.teableMeta.attachmentOptions
      ? { attachmentOptions: state.teableMeta.attachmentOptions }
      : {}),
  };
}

function extractLiteralChoices(ast: SchemaAST.AST): ReadonlyArray<string> | undefined {
  if (ast._tag === 'Literal' && typeof ast.literal === 'string') {
    return [ast.literal];
  }
  if (ast._tag !== 'Union') return undefined;
  const choices: string[] = [];
  for (const member of ast.types) {
    if (isNullishAst(member)) continue;
    if (member._tag !== 'Literal' || typeof member.literal !== 'string') return undefined;
    choices.push(member.literal);
  }
  return choices.length > 0 ? choices : undefined;
}

type FieldPartial = Omit<CompiledFieldIR, 'isPrimary' | 'isIdField'>;

function classifyAnnotated(
  baseProps: Pick<
    FieldPartial,
    'logicalName' | 'displayName' | 'optional' | 'notNull' | 'unique' | 'renamedFrom'
  >,
  meta: TeableFieldAnnotation
): FieldPartial | undefined {
  if (meta.formula) {
    return {
      ...baseProps,
      type: 'formula',
      notNull: false,
      formula: {
        expression: meta.formula.expression,
        referencedFields: extractFormulaReferences(meta.formula.expression),
        precision: meta.formula.precision,
      },
    };
  }
  if (meta.rollup) return { ...baseProps, type: 'rollup', notNull: false, rollup: meta.rollup };
  if (meta.lookup) return { ...baseProps, type: 'lookup', notNull: false, lookup: meta.lookup };
  if (meta.kindOverride === 'attachment') {
    return {
      ...baseProps,
      type: 'attachment',
      ...(meta.attachmentOptions ? { attachment: meta.attachmentOptions } : {}),
    };
  }
  if (meta.kindOverride === 'user')
    return { ...baseProps, type: 'user', userIsMultiple: meta.userIsMultiple ?? false };
  if (meta.kindOverride === 'rating')
    return { ...baseProps, type: 'rating', ratingMax: meta.ratingMax ?? 5 };
  if (meta.kindOverride === 'longText') return { ...baseProps, type: 'longText' };
  return undefined;
}

function findBrandForEntityName(
  entityName: string,
  brandEntityMap?: ReadonlyMap<string, string>
): string | undefined {
  if (!brandEntityMap) return undefined;
  for (const [brand, mappedEntity] of brandEntityMap.entries()) {
    if (mappedEntity === entityName) return brand;
  }
  return undefined;
}

function resolveBrandFromLinkTarget(
  target: LinkTargetEntity,
  brandEntityMap?: ReadonlyMap<string, string>
): string {
  if (target.idSchema) {
    const b = extractBrandFromSchema(target.idSchema);
    if (b) return b;
  }
  if (target.id) {
    const b = extractBrandFromSchema(target.id);
    if (b) return b;
  }
  if (target.fields && isRecordObject(target.fields)) {
    const b = extractBrandFromSchema(readOwnProp(target.fields, 'id'));
    if (b) return b;
  }
  return (
    findBrandForEntityName(target.name, brandEntityMap) ?? resolveEntityBrandNameLocal(target.name)
  );
}

function resolveDirectTargetInfo(
  linkMeta: TeableFieldAnnotation['link'],
  brandEntityMap: ReadonlyMap<string, string>,
  entityName?: string
): { readonly targetEntity: string; readonly targetBrand: string } | undefined {
  if (linkMeta?.isSelfRef) {
    if (!entityName) return undefined;
    return {
      targetEntity: entityName,
      targetBrand:
        findBrandForEntityName(entityName, brandEntityMap) ??
        resolveEntityBrandNameLocal(entityName),
    };
  }
  const target = linkMeta?.targetRef?.();
  if (!target) return undefined;
  return {
    targetEntity: target.name,
    targetBrand: resolveBrandFromLinkTarget(target, brandEntityMap),
  };
}

function classifyTuple(
  baseProps: Pick<
    FieldPartial,
    'logicalName' | 'displayName' | 'optional' | 'notNull' | 'unique' | 'renamedFrom'
  >,
  baseAst: SchemaAST.AST,
  teableMeta: TeableFieldAnnotation,
  brandEntityMap: ReadonlyMap<string, string>,
  entityName?: string,
  rawSchema?: unknown
): FieldPartial | undefined {
  if (baseAst._tag !== 'Arrays' || baseAst.rest.length !== 1 || !baseAst.rest[0]) {
    return undefined;
  }
  const restType = baseAst.rest[0];
  const multiChoices = extractLiteralChoices(restType);
  if (multiChoices) {
    return { ...baseProps, type: 'multipleSelect', choices: multiChoices };
  }
  const itemInfo = inspectNode(restType, false);
  const directInfo =
    resolveDirectTargetInfo(itemInfo.teableMeta.link, brandEntityMap, entityName) ??
    resolveDirectTargetInfo(teableMeta.link, brandEntityMap, entityName);
  const itemBrand =
    itemInfo.brand ?? (rawSchema !== undefined ? extractBrandFromSchema(rawSchema) : undefined);
  const targetEntity =
    directInfo?.targetEntity ?? (itemBrand ? brandEntityMap.get(itemBrand) : undefined);
  if (!targetEntity) return undefined;
  const resolvedBrand =
    directInfo?.targetBrand ?? itemBrand ?? resolveEntityBrandNameLocal(targetEntity);
  const mergedMeta = mergeTeableMeta(itemInfo.teableMeta, teableMeta);
  return {
    ...baseProps,
    type: 'link',
    targetIdBrand: resolvedBrand,
    link: {
      brandName: resolvedBrand,
      targetEntity,
      relationship: mergedMeta.link?.relationship ?? 'manyMany',
      isOneWay: mergedMeta.link?.isOneWay ?? false,
      inverseName: mergedMeta.link?.inverseName,
    },
  };
}

function classifyBrandedLink(
  baseProps: Pick<
    FieldPartial,
    'logicalName' | 'displayName' | 'optional' | 'notNull' | 'unique' | 'renamedFrom'
  >,
  name: string,
  brand: string | undefined,
  teableMeta: TeableFieldAnnotation,
  brandEntityMap: ReadonlyMap<string, string>,
  entityName?: string
): FieldPartial | undefined {
  const directInfo = resolveDirectTargetInfo(teableMeta.link, brandEntityMap, entityName);
  const targetEntity =
    directInfo?.targetEntity ?? (brand && name !== 'id' ? brandEntityMap.get(brand) : undefined);
  if (!targetEntity) return undefined;
  const resolvedBrand =
    directInfo?.targetBrand ?? brand ?? resolveEntityBrandNameLocal(targetEntity);
  return {
    ...baseProps,
    type: 'link',
    targetIdBrand: resolvedBrand,
    link: {
      brandName: resolvedBrand,
      targetEntity,
      relationship: teableMeta.link?.relationship ?? 'manyOne',
      isOneWay: teableMeta.link?.isOneWay ?? false,
      inverseName: teableMeta.link?.inverseName,
    },
  };
}

function classifyPrimitive(
  baseProps: Pick<
    FieldPartial,
    'logicalName' | 'displayName' | 'optional' | 'notNull' | 'unique' | 'renamedFrom'
  >,
  baseAst: SchemaAST.AST,
  isInt: boolean
): FieldPartial {
  let fieldType: TeableFieldKind = 'singleLineText';
  if (baseAst._tag === 'Number') fieldType = 'number';
  else if (baseAst._tag === 'Boolean') fieldType = 'checkbox';

  return {
    ...baseProps,
    type: fieldType,
    ...(fieldType === 'number' ? { precision: isInt ? 0 : 2 } : {}),
  };
}

function attachExtendedMeta(
  field: FieldPartial,
  extendedMeta: TeableExtendedFieldAnnotation | undefined
): FieldPartial {
  if (!extendedMeta) return field;
  return {
    ...field,
    ...(extendedMeta.aiConfig ? { aiConfig: extendedMeta.aiConfig } : {}),
    ...(extendedMeta.formatting ? { formatting: extendedMeta.formatting } : {}),
  };
}

function classifyField(
  name: string,
  info: SchemaAstFieldMeta,
  brandEntityMap: ReadonlyMap<string, string>,
  entityName?: string,
  rawSchema?: unknown
): FieldPartial {
  const { baseAst, optional, notNull, unique, isInt, brand, isDate, teableMeta, extendedMeta } =
    info;
  const idBrandPatch = brand && isIdBrandCandidate(brand, name) ? { idBrand: brand } : {};
  const baseProps = {
    logicalName: name,
    displayName: teableMeta.displayName ?? name,
    optional,
    notNull: teableMeta.notNull ?? notNull,
    unique,
    ...(teableMeta.showAs ? { showAs: teableMeta.showAs } : {}),
    ...(teableMeta.description !== undefined ? { description: teableMeta.description } : {}),
    ...(teableMeta.renamedFrom ? { renamedFrom: teableMeta.renamedFrom } : {}),
  };

  if (extendedMeta?.readOnlySystemField && extendedMeta.systemFieldKind) {
    return attachExtendedMeta(
      {
        ...baseProps,
        type: extendedMeta.systemFieldKind,
        readOnlySystemField: true,
        optional: true,
        notNull: false,
        ...(extendedMeta.systemOptions ? { systemOptions: extendedMeta.systemOptions } : {}),
      },
      extendedMeta
    );
  }

  if (extendedMeta?.button) {
    return attachExtendedMeta(
      {
        ...baseProps,
        type: 'button',
        optional: true,
        notNull: false,
        button: extendedMeta.button,
      },
      extendedMeta
    );
  }

  const annotated = classifyAnnotated(baseProps, teableMeta);
  if (annotated) return attachExtendedMeta(annotated, extendedMeta);

  const brandedLink = classifyBrandedLink(
    baseProps,
    name,
    brand,
    teableMeta,
    brandEntityMap,
    entityName
  );
  if (brandedLink) return attachExtendedMeta(brandedLink, extendedMeta);

  if (isDate) return attachExtendedMeta({ ...baseProps, type: 'date' }, extendedMeta);

  const singleSelect = extractLiteralChoices(baseAst);
  if (singleSelect) {
    return attachExtendedMeta(
      { ...baseProps, type: 'singleSelect', choices: singleSelect },
      extendedMeta
    );
  }

  const tupleField = classifyTuple(
    baseProps,
    baseAst,
    teableMeta,
    brandEntityMap,
    entityName,
    rawSchema
  );
  if (tupleField) return attachExtendedMeta(tupleField, extendedMeta);

  return attachExtendedMeta(
    { ...classifyPrimitive(baseProps, baseAst, isInt), ...idBrandPatch },
    extendedMeta
  );
}

function inferUnionPrimitiveParamType(ast: SchemaAST.Union): QueryParamIR['type'] {
  const nonNullish = ast.types.filter((t) => !isNullishAst(t));
  if (nonNullish.length === 0) return 'string';
  const allNumbers = nonNullish.every(
    (m) => m._tag === 'Number' || (m._tag === 'Literal' && typeof m.literal === 'number')
  );
  if (allNumbers) return 'number';
  const allBooleans = nonNullish.every(
    (m) => m._tag === 'Boolean' || (m._tag === 'Literal' && typeof m.literal === 'boolean')
  );
  if (allBooleans) return 'boolean';
  return 'string';
}

function isNumberAstNode(ast: SchemaAST.AST): boolean {
  return ast._tag === 'Number' || (ast._tag === 'Literal' && typeof ast.literal === 'number');
}

function isBooleanAstNode(ast: SchemaAST.AST): boolean {
  return ast._tag === 'Boolean' || (ast._tag === 'Literal' && typeof ast.literal === 'boolean');
}

function resolveStructBrandMeta(
  name: string,
  info: SchemaAstFieldMeta,
  rawFieldSchema: unknown
): { readonly idBrand?: string; readonly targetIdBrand?: string } {
  const linkMeta = info.teableMeta.link;
  if (linkMeta?.targetRef) {
    return { targetIdBrand: resolveBrandFromLinkTarget(linkMeta.targetRef()) };
  }
  if (info.baseAst._tag === 'Arrays' && info.baseAst.rest.length === 1 && info.baseAst.rest[0]) {
    const itemInfo = inspectNode(info.baseAst.rest[0], false);
    if (itemInfo.teableMeta.link?.targetRef) {
      return { targetIdBrand: resolveBrandFromLinkTarget(itemInfo.teableMeta.link.targetRef()) };
    }
    const itemBrand =
      itemInfo.brand ??
      (rawFieldSchema !== undefined ? extractBrandFromSchema(rawFieldSchema) : undefined);
    if (itemBrand && isIdBrandCandidate(itemBrand, name)) {
      return { targetIdBrand: itemBrand };
    }
  }
  if (info.brand && isIdBrandCandidate(info.brand, name)) {
    return { idBrand: info.brand };
  }
  return {};
}

function inferStructScalarType(info: SchemaAstFieldMeta): {
  readonly type: TypedStructFieldIR['type'];
  readonly choices?: ReadonlyArray<string>;
} {
  if (info.teableMeta.kindOverride === 'attachment') return { type: 'attachment' };
  if (info.isDate) return { type: 'date' };
  const choices = extractLiteralChoices(info.baseAst);
  if (choices) return { type: 'string', choices };
  if (info.baseAst._tag === 'String' || info.brand) return { type: 'string' };
  if (isNumberAstNode(info.baseAst)) return { type: 'number' };
  if (isBooleanAstNode(info.baseAst)) return { type: 'boolean' };
  if (info.baseAst._tag === 'Union') return { type: inferUnionPrimitiveParamType(info.baseAst) };
  if (info.baseAst._tag === 'Arrays' && info.baseAst.rest.length === 1 && info.baseAst.rest[0]) {
    const arrChoices = extractLiteralChoices(info.baseAst.rest[0]);
    return { type: 'string[]', ...(arrChoices ? { choices: arrChoices } : {}) };
  }
  return { type: 'unknown' };
}

function getObjectPropertySignatures(
  ast: SchemaAST.AST
): ReadonlyArray<SchemaAST.PropertySignature> {
  return SchemaAST.isObjects(ast) ? ast.propertySignatures : [];
}

export function extractTypedStructFields(struct: {
  readonly ast: SchemaAST.AST;
  readonly fields?: Record<string, unknown>;
}): ReadonlyArray<TypedStructFieldIR> {
  return getObjectPropertySignatures(struct.ast).map((prop) => {
    const name = String(prop.name);
    const rawFieldSchema = struct.fields?.[name];
    const info = inspectNode(
      prop.type,
      SchemaAST.isOptional(prop.type),
      prop.type.context?.annotations,
      rawFieldSchema
    );
    const inferred = inferStructScalarType(info);
    const brandMeta = resolveStructBrandMeta(name, info, rawFieldSchema);
    return {
      name,
      type: inferred.type,
      optional: info.optional,
      ...(brandMeta.idBrand ? { idBrand: brandMeta.idBrand } : {}),
      ...(brandMeta.targetIdBrand ? { targetIdBrand: brandMeta.targetIdBrand } : {}),
      ...(inferred.choices ? { choices: inferred.choices } : {}),
    };
  });
}

export function extractQueryParamsFromStruct(struct: {
  readonly ast: SchemaAST.AST;
  readonly fields?: Record<string, unknown>;
}): ReadonlyArray<QueryParamIR> {
  return getObjectPropertySignatures(struct.ast).map((prop) => {
    const name = String(prop.name);
    const info = inspectNode(
      prop.type,
      SchemaAST.isOptional(prop.type),
      prop.type.context?.annotations,
      struct.fields?.[name]
    );
    let type: QueryParamIR['type'] = 'string';
    if (info.isDate) {
      type = 'date';
    } else if (
      info.baseAst._tag === 'Number' ||
      (info.baseAst._tag === 'Literal' && typeof info.baseAst.literal === 'number')
    ) {
      type = 'number';
    } else if (
      info.baseAst._tag === 'Boolean' ||
      (info.baseAst._tag === 'Literal' && typeof info.baseAst.literal === 'boolean')
    ) {
      type = 'boolean';
    } else if (info.baseAst._tag === 'Union') {
      type = inferUnionPrimitiveParamType(info.baseAst);
    }
    return {
      name,
      type,
      optional: info.optional,
    };
  });
}

export function extractEntityIdBrand(
  fields: Record<string, Schema.Top>
): { readonly idFieldName: string; readonly brandName: string } | undefined {
  const idField = fields.id;
  if (!idField) return undefined;
  const struct = Schema.Struct({ id: idField });
  const prop = getObjectPropertySignatures(struct.ast)[0];
  if (!prop) return undefined;
  const info = inspectNode(
    prop.type,
    SchemaAST.isOptional(prop.type),
    prop.type.context?.annotations,
    idField
  );
  return info.brand ? { idFieldName: 'id', brandName: info.brand } : undefined;
}

export function compileEntityFieldsFromSchema(
  fields: Record<string, Schema.Top>,
  brandEntityMap: ReadonlyMap<string, string>,
  entityName?: string
): {
  readonly fields: ReadonlyArray<CompiledFieldIR>;
  readonly primaryFieldName: string;
} {
  const struct = Schema.Struct(fields);
  const props = getObjectPropertySignatures(struct.ast);

  const preliminary = props
    .filter((prop) => {
      const name = String(prop.name);
      if (name !== 'id') return true;
      return !inspectNode(
        prop.type,
        SchemaAST.isOptional(prop.type),
        prop.type.context?.annotations,
        fields[name]
      ).brand;
    })
    .map((prop) => {
      const name = String(prop.name);
      const rawSchema = fields[name];
      const info = inspectNode(
        prop.type,
        SchemaAST.isOptional(prop.type),
        prop.type.context?.annotations,
        rawSchema
      );
      return {
        ...classifyField(name, info, brandEntityMap, entityName, rawSchema),
        explicitPrimary: Boolean(info.teableMeta.isPrimary),
      };
    });

  const explicit = preliminary.find((f) => f.explicitPrimary);
  const fallback =
    preliminary.find(
      (f) => f.type === 'singleLineText' || f.type === 'longText' || f.type === 'number'
    ) ?? preliminary[0];
  const primaryFieldName = explicit?.logicalName ?? fallback?.logicalName ?? 'name';

  return {
    fields: preliminary.map(({ explicitPrimary: _, ...rest }) => ({
      ...rest,
      isPrimary: rest.logicalName === primaryFieldName,
      isIdField: false,
    })),
    primaryFieldName,
  };
}
