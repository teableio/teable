import { resolveInverseRelationMatch } from '../core/compiler';
import { isWritableFieldIR } from '../core/extended-fields-dsl';
import type { CompiledSagaIR } from '../core/saga';
import type {
  CompiledAuthGuardIR,
  CompiledAuthzPolicyIR,
  CompiledCommandIR,
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  CompiledPageIR,
  CompiledQueryIR,
  DomainBindings,
  QueryParamIR,
  TypedStructFieldIR,
} from '../core/types';

export type RealtimeChannelMeta = {
  readonly channel: string;
  readonly sourceKind: 'event' | 'workflow';
  readonly sourceName: string;
  readonly payloadTypeName: string;
};

export function requiresModelDecide(command: CompiledCommandIR): boolean {
  return command.requiresModelDecide ?? (command.hasDecideHandler && !command.transition);
}

export function toPascalCase(name: string): string {
  const parts = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const joined = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  if (!joined) return 'Entity';
  return /^\p{N}/u.test(joined) ? `_${joined}` : joined;
}

export function toCamelCase(name: string): string {
  const pascal = toPascalCase(name);
  return pascal.length > 0 ? pascal.charAt(0).toLowerCase() + pascal.slice(1) : '';
}

export type SagaSymbolNames = {
  readonly pascal: string;
  readonly camel: string;
  readonly base: string;
  readonly inputSchema: string;
  readonly inputType: string;
  readonly errorTagSchema: string;
  readonly errorTagType: string;
  readonly effectFn: string;
  readonly actionFn: string;
  readonly serverFn: string;
  readonly hookFn: string;
};

export function toSagaSymbolNames(name: string): SagaSymbolNames {
  const pascal = toPascalCase(name);
  const camel = toCamelCase(name);
  const suffix = pascal.endsWith('Saga') ? '' : 'Saga';
  const base = `${pascal}${suffix}`;
  return {
    pascal,
    camel,
    base,
    inputSchema: `${base}InputSchema`,
    inputType: `${base}Input`,
    errorTagSchema: `${base}ErrorTagSchema`,
    errorTagType: `${base}ErrorTag`,
    effectFn: `${camel}${suffix}Effect`,
    actionFn: `${camel}${suffix}Action`,
    serverFn: `${camel}${suffix}ServerFn`,
    hookFn: `use${base}`,
  };
}

export function parseRouteToNextPath(route: string): string {
  const cleaned = route.replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  return cleaned
    .split('/')
    .map((seg) => (seg.startsWith(':') ? `[${seg.slice(1)}]` : seg))
    .join('/');
}

export function parseRouteToTanstackPath(route: string): string {
  const cleaned = route.replace(/^\/+|\/+$/g, '');
  if (!cleaned) return 'index';
  return cleaned
    .split('/')
    .map((seg) => (seg.startsWith(':') ? `$${seg.slice(1)}` : seg))
    .join('.');
}

function addReverseDepEdge(
  reverseDeps: Map<string, Set<string>>,
  dependency: string,
  dependent: string
): void {
  let bucket = reverseDeps.get(dependency);
  if (!bucket) {
    bucket = new Set<string>();
    reverseDeps.set(dependency, bucket);
  }
  bucket.add(dependent);
}

function collectFieldDependencies(
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  entities: ReadonlyArray<CompiledEntityIR>,
  reverseDeps: Map<string, Set<string>>
): void {
  if (field.link?.targetEntity) {
    addReverseDepEdge(reverseDeps, field.link.targetEntity, entity.name);
  }
  const relSpec = field.rollup ?? field.lookup;
  if (!relSpec) return;
  if (relSpec.inverseSourceEntity) {
    addReverseDepEdge(reverseDeps, relSpec.inverseSourceEntity, entity.name);
    return;
  }
  const direct = entity.fields.find((cand) => cand.logicalName === relSpec.relationField);
  if (direct?.link?.targetEntity) {
    addReverseDepEdge(reverseDeps, direct.link.targetEntity, entity.name);
    return;
  }
  const resolved = resolveInverseRelationMatch(entity.name, relSpec.relationField, entities);
  if (resolved.kind === 'found') {
    addReverseDepEdge(reverseDeps, resolved.entity.name, entity.name);
  }
}

function buildReverseEntityDependencyGraph(
  entities: ReadonlyArray<CompiledEntityIR>
): Map<string, Set<string>> {
  const reverseDeps = new Map<string, Set<string>>();
  for (const entity of entities) {
    for (const field of entity.fields) {
      collectFieldDependencies(entity, field, entities, reverseDeps);
    }
  }
  return reverseDeps;
}

export function computeCommandAffectedEntities(
  ir: CompiledDomainIR,
  cmd: CompiledCommandIR
): ReadonlyArray<string> {
  const reverseDeps = buildReverseEntityDependencyGraph(ir.entities);
  const visited = new Set<string>([cmd.targetEntity]);
  const result: string[] = [cmd.targetEntity];
  for (let i = 0; i < result.length; i += 1) {
    const current = result[i]!;
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        result.push(dependent);
      }
    }
  }
  return result;
}

function addRelationTouchedEntity(
  touched: Set<string>,
  rootEntity: CompiledEntityIR | undefined,
  entityHint: string | undefined,
  relationName: string | undefined
): void {
  if (entityHint) {
    touched.add(entityHint);
    return;
  }
  if (!relationName) return;
  const target = rootEntity?.fields.find((f) => f.logicalName === relationName)?.link?.targetEntity;
  if (target) touched.add(target);
}

function collectQueryEntities(
  q: CompiledQueryIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): ReadonlySet<string> {
  const touched = new Set<string>([q.fromEntity]);
  const rootEntity = entityMap.get(q.fromEntity);
  for (const s of q.select) touched.add(s.entity);
  for (const w of q.where) touched.add(w.entity);
  for (const g of q.groupBy) addRelationTouchedEntity(touched, rootEntity, g.entity, g.relation);
  for (const a of q.aggregates) {
    addRelationTouchedEntity(touched, rootEntity, a.entity, a.relation);
    for (const p of a.filter ?? []) touched.add(p.entity);
  }
  for (const srt of q.sort) addRelationTouchedEntity(touched, rootEntity, undefined, srt.relation);
  return touched;
}

export function computeCommandAffectedQueries(
  ir: CompiledDomainIR,
  cmd: CompiledCommandIR
): ReadonlyArray<string> {
  const affected = new Set(computeCommandAffectedEntities(ir, cmd));
  const entityMap = new Map(ir.entities.map((e) => [e.name, e] as const));
  return ir.queries
    .filter((q) => Array.from(collectQueryEntities(q, entityMap)).some((e) => affected.has(e)))
    .map((q) => q.name);
}

export function collectRealtimeChannels(ir: CompiledDomainIR): ReadonlyArray<RealtimeChannelMeta> {
  const map = new Map<string, RealtimeChannelMeta>();
  for (const ev of ir.events) {
    const ch = `event:${ev.name}`;
    map.set(ch, {
      channel: ch,
      sourceKind: 'event',
      sourceName: ev.name,
      payloadTypeName: ev.payload ? `${toPascalCase(ev.name)}Payload` : 'Record<string, unknown>',
    });
  }
  for (const wf of ir.workflows) {
    if (wf.async || (wf.emits && wf.emits.length > 0)) {
      const ch = `workflow:${wf.name}`;
      map.set(ch, {
        channel: ch,
        sourceKind: 'workflow',
        sourceName: wf.name,
        payloadTypeName: 'Record<string, unknown>',
      });
    }
  }
  for (const page of ir.pages) {
    for (const sub of page.subscriptions) {
      if (!map.has(sub.channel)) {
        map.set(sub.channel, {
          channel: sub.channel,
          sourceKind: sub.sourceKind,
          sourceName: sub.sourceName,
          payloadTypeName: 'Record<string, unknown>',
        });
      }
    }
  }
  return Array.from(map.values());
}

export function extractEffectiveGuard(item: {
  readonly auth?: CompiledAuthGuardIR;
  readonly middlewareRoles?: ReadonlyArray<string>;
  readonly middlewarePolicies?: ReadonlyArray<CompiledAuthzPolicyIR>;
}): {
  readonly mode: 'public' | 'required' | 'role';
  readonly roles: ReadonlyArray<string>;
  readonly policies?: ReadonlyArray<CompiledAuthzPolicyIR>;
} {
  const roles = Array.from(new Set([...(item.auth?.roles ?? []), ...(item.middlewareRoles ?? [])]));
  const policies = [...(item.auth?.policies ?? []), ...(item.middlewarePolicies ?? [])];
  const policyPatch = policies.length > 0 ? { policies } : {};
  if (roles.length > 0) return { mode: 'role', roles, ...policyPatch };
  if (item.auth) return { mode: item.auth.mode, roles: [], ...policyPatch };
  if (policies.length > 0) return { mode: 'required', roles: [], ...policyPatch };
  return { mode: 'public', roles: [] };
}

const COMPUTED_SCHEMA_TYPES: Readonly<Record<string, string>> = {
  number: 'Schema.NullOr(Schema.Finite)',
  string: 'Schema.NullOr(Schema.String)',
  boolean: 'Schema.NullOr(Schema.Boolean)',
  date: 'Schema.NullOr(Schema.String)',
  'string[]': 'Schema.NullOr(Schema.Array(Schema.String))',
  'number[]': 'Schema.NullOr(Schema.Array(Schema.Finite))',
};

const ID_FIELD_NAME_RE = /^(?:id|[a-zA-Z0-9_]+Id)$/;

function isMultiLinkField(f: CompiledFieldIR | undefined): boolean {
  return f?.link?.relationship === 'manyMany' || f?.link?.relationship === 'oneMany';
}

const SIMPLE_FIELD_SCHEMA_TYPES: Readonly<Record<string, string>> = {
  number: 'Schema.Finite',
  rating: 'Schema.Finite',
  autoNumber: 'Schema.Finite',
  checkbox: 'Schema.Boolean',
  attachment: 'Schema.Array(DomainAttachmentItemSchema)',
  button: 'Schema.Unknown',
};

function wrapOptionalSchema(schemaExpr: string, optional: boolean): string {
  return optional ? `Schema.optional(${schemaExpr})` : schemaExpr;
}

function wrapQueryReadFieldSchema(schemaExpr: string, isId: boolean): string {
  if (isId) return schemaExpr;
  if (schemaExpr === 'Schema.Unknown') return 'Schema.optional(Schema.Unknown)';
  if (schemaExpr.startsWith('Schema.NullOr(')) return `Schema.optional(${schemaExpr})`;
  return `Schema.optional(Schema.NullOr(${schemaExpr}))`;
}

function entityIdBrandName(e: CompiledEntityIR | undefined, fallbackName = 'Record'): string {
  if (!e) return 'RecordId';
  return e.idBrand ?? `${toPascalCase(e.name || fallbackName)}Id`;
}

function emitBrandSchemaLines(
  brandName: string,
  emittedBrands: Set<string>,
  outLines: string[]
): void {
  if (!brandName || emittedBrands.has(brandName)) return;
  emittedBrands.add(brandName);
  outLines.push(
    `export const ${brandName}Schema = Schema.String.pipe(Schema.brand(${JSON.stringify(brandName)}));`,
    `export type ${brandName} = Schema.Schema.Type<typeof ${brandName}Schema>;`,
    ''
  );
}

function resolveBrandForNamedId(
  propName: string,
  entity: CompiledEntityIR | undefined,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): string {
  if (propName === 'id' && entity) {
    return entityIdBrandName(entity);
  }
  if (propName.endsWith('Id') && propName.length > 2) {
    const prefix = propName.slice(0, -2).toLowerCase();
    const matched = entityByIdPrefix.get(prefix);
    if (matched) return entityIdBrandName(matched);
    if (prefix === 'user' || prefix === 'owner' || prefix === 'actor') return 'UserId';
  }
  return 'RecordId';
}

function selectChoicesSchema(choices: ReadonlyArray<string> | undefined): string {
  return choices && choices.length > 0
    ? `Schema.Literals(${JSON.stringify([...choices])})`
    : 'Schema.String';
}

function resolveLinkTargetBrand(
  f: CompiledFieldIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): string {
  if (f.targetIdBrand) return f.targetIdBrand;
  const targetEnt = f.link?.targetEntity ? entityMap.get(f.link.targetEntity) : undefined;
  if (targetEnt) return entityIdBrandName(targetEnt);
  return 'RecordId';
}

function fieldTypeToSchema(
  f: CompiledFieldIR,
  entity: CompiledEntityIR | undefined,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): string {
  const simple = SIMPLE_FIELD_SCHEMA_TYPES[f.type];
  if (simple) return simple;
  if (f.type === 'singleSelect') return selectChoicesSchema(f.choices);
  if (f.type === 'multipleSelect') return `Schema.Array(${selectChoicesSchema(f.choices)})`;
  if (f.type === 'link') {
    const targetSchema = `${resolveLinkTargetBrand(f, entityMap)}Schema`;
    return isMultiLinkField(f) ? `Schema.Array(${targetSchema})` : targetSchema;
  }
  if (f.type === 'user') return f.userIsMultiple ? 'Schema.Array(UserIdSchema)' : 'UserIdSchema';
  if (
    f.type === 'formula' ||
    f.type === 'rollup' ||
    f.type === 'lookup' ||
    f.type === 'conditionalRollup' ||
    f.type === 'conditionalLookup'
  ) {
    return (f.inferredValueType && COMPUTED_SCHEMA_TYPES[f.inferredValueType]) || 'Schema.Unknown';
  }
  if (f.targetIdBrand) return `${f.targetIdBrand}Schema`;
  if (f.idBrand) return `${f.idBrand}Schema`;
  if (f.isIdField && entity) return `${entityIdBrandName(entity)}Schema`;
  if (ID_FIELD_NAME_RE.test(f.logicalName)) {
    return `${resolveBrandForNamedId(f.logicalName, entity, entityByIdPrefix)}Schema`;
  }
  return 'Schema.String';
}

function structFieldToSchema(
  f: TypedStructFieldIR,
  targetEntity: CompiledEntityIR | undefined,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): string {
  if (f.targetIdBrand) {
    return f.type === 'string[]'
      ? `Schema.Array(${f.targetIdBrand}Schema)`
      : `${f.targetIdBrand}Schema`;
  }
  if (f.idBrand) {
    return f.type === 'string[]' ? `Schema.Array(${f.idBrand}Schema)` : `${f.idBrand}Schema`;
  }
  if (f.choices && f.choices.length > 0) {
    const lit = `Schema.Literals(${JSON.stringify([...f.choices])})`;
    return f.type === 'string[]' ? `Schema.Array(${lit})` : lit;
  }
  if (f.type === 'attachment') {
    return 'Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema]))';
  }
  if (f.type === 'number') return 'Schema.Finite';
  if (f.type === 'boolean') return 'Schema.Boolean';
  if (f.type === 'string[]') {
    if (ID_FIELD_NAME_RE.test(f.name)) {
      return `Schema.Array(${resolveBrandForNamedId(f.name, targetEntity, entityByIdPrefix)}Schema)`;
    }
    return 'Schema.Array(Schema.String)';
  }
  if (f.type === 'date' || f.type === 'string') {
    if (ID_FIELD_NAME_RE.test(f.name)) {
      return `${resolveBrandForNamedId(f.name, targetEntity, entityByIdPrefix)}Schema`;
    }
    return 'Schema.String';
  }
  return 'Schema.Unknown';
}

export function queryParamTypeToTs(p: QueryParamIR): string {
  if (p.type === 'number') return 'number';
  if (p.type === 'boolean') return 'boolean';
  return 'string';
}

function queryParamToSchema(
  p: QueryParamIR,
  entity: CompiledEntityIR | undefined,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): string {
  if (p.type === 'number') return 'Schema.Union([Schema.Finite, Schema.FiniteFromString])';
  if (p.type === 'boolean') return 'Schema.Boolean';
  if (ID_FIELD_NAME_RE.test(p.name)) {
    return `${resolveBrandForNamedId(p.name, entity, entityByIdPrefix)}Schema`;
  }
  return 'Schema.String';
}

function emitEntitySchemasAndTypes(
  e: CompiledEntityIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const pascal = toPascalCase(e.name);
  const idBrand = entityIdBrandName(e);
  const lines: string[] = [
    `export const ${pascal}RecordSchema = Schema.Struct({`,
    `  id: ${idBrand}Schema,`,
  ];
  for (const f of e.fields) {
    if (f.logicalName === 'id') continue;
    const baseSchema = fieldTypeToSchema(f, e, entityMap, entityByIdPrefix);
    lines.push(`  ${f.logicalName}: ${wrapOptionalSchema(baseSchema, f.optional)},`);
  }
  lines.push(
    '});',
    `export type ${pascal}Record = Schema.Schema.Type<typeof ${pascal}RecordSchema>;`,
    ''
  );
  return lines;
}

function resolveFieldSchema(
  entity: CompiledEntityIR | undefined,
  fieldName: string,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): { readonly field?: CompiledFieldIR; readonly schemaExpr: string; readonly optional: boolean } {
  const field = entity?.fields.find((f) => f.logicalName === fieldName);
  if (fieldName === 'id') {
    return {
      field,
      schemaExpr: `${entityIdBrandName(entity)}Schema`,
      optional: Boolean(field?.optional),
    };
  }
  return {
    field,
    schemaExpr: field
      ? fieldTypeToSchema(field, entity, entityMap, entityByIdPrefix)
      : 'Schema.Unknown',
    optional: Boolean(field?.optional),
  };
}

function emitQueryInputSchemas(
  q: CompiledQueryIR,
  pascal: string,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const declared = new Set(q.params.map((p) => p.name));
  const extraRecordsFields =
    q.kind === 'records'
      ? [
          ...(declared.has('limit') ? [] : ['  limit: Schema.optional(Schema.Finite),']),
          ...(declared.has('offset') ? [] : ['  offset: Schema.optional(Schema.Finite),']),
          ...(declared.has('search') ? [] : ['  search: Schema.optional(Schema.String),']),
        ]
      : [];
  if (q.params.length === 0 && extraRecordsFields.length === 0) {
    return [
      `export const ${pascal}InputSchema = Schema.Struct({});`,
      `export type ${pascal}Input = Record<string, never>;`,
    ];
  }
  const fromEnt = entityMap.get(q.fromEntity);
  return [
    `export const ${pascal}InputSchema = Schema.Struct({`,
    ...q.params.map(
      (p) =>
        `  ${p.name}: ${wrapOptionalSchema(queryParamToSchema(p, fromEnt, entityByIdPrefix), p.optional)},`
    ),
    ...extraRecordsFields,
    '});',
    `export type ${pascal}Input = Schema.Schema.Type<typeof ${pascal}InputSchema>;`,
  ];
}

function emitQuerySelectSchemaLines(
  q: CompiledQueryIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const lines: string[] = [];
  const selectAliases = new Set(q.select.map((s) => s.alias));
  for (const s of q.select) {
    const resolved = resolveFieldSchema(
      entityMap.get(s.entity),
      s.field,
      entityMap,
      entityByIdPrefix
    );
    const expr = wrapQueryReadFieldSchema(resolved.schemaExpr, s.field === 'id' && !s.relation);
    lines.push(`  ${s.alias}: ${expr},`);
    if (resolved.field?.type === 'link') {
      const labelAlias = `${s.alias}Label`;
      if (!selectAliases.has(labelAlias)) {
        const labelExpr = isMultiLinkField(resolved.field)
          ? 'Schema.Array(Schema.String)'
          : 'Schema.String';
        lines.push(`  ${labelAlias}: Schema.optional(${labelExpr}),`);
        selectAliases.add(labelAlias);
      }
    }
  }
  return lines;
}

function emitQueryTypes(
  q: CompiledQueryIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const pascal = toPascalCase(q.name);
  const rootEntity = entityMap.get(q.fromEntity);
  const rootIdSchema = `${entityIdBrandName(rootEntity)}Schema`;
  const lines: string[] = [
    ...emitQueryInputSchemas(q, pascal, entityMap, entityByIdPrefix),
    `export const ${pascal}RowSchema = Schema.Struct({`,
  ];
  if (q.kind === 'records' && !q.select.some((s) => s.alias === 'id')) {
    lines.push(`  id: ${rootIdSchema},`);
  } else if (q.kind !== 'records') {
    lines.push(`  id: Schema.optional(${rootIdSchema}),`);
  }
  lines.push(...emitQuerySelectSchemaLines(q, entityMap, entityByIdPrefix));
  for (const g of q.groupBy) {
    const groupEntity = g.entity
      ? entityMap.get(g.entity)
      : g.relation
        ? entityMap.get(
            rootEntity?.fields.find((f) => f.logicalName === g.relation)?.link?.targetEntity ?? ''
          )
        : rootEntity;
    const { schemaExpr } = resolveFieldSchema(groupEntity, g.field, entityMap, entityByIdPrefix);
    lines.push(`  ${g.alias}: Schema.optional(${schemaExpr}),`);
  }
  for (const a of q.aggregates) lines.push(`  ${a.alias}: Schema.NullOr(Schema.Finite),`);
  lines.push(
    '});',
    `export type ${pascal}Row = Schema.Schema.Type<typeof ${pascal}RowSchema>;`,
    ''
  );
  return lines;
}

function emitCommandTypes(
  c: CompiledCommandIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const pascal = toPascalCase(c.name);
  const targetEnt = entityMap.get(c.targetEntity);
  const targetIdSchema = `${entityIdBrandName(targetEnt)}Schema`;
  const lines: string[] = [];
  if (c.inputFields && c.inputFields.length > 0) {
    lines.push(`export const ${pascal}InputSchema = Schema.Struct({`);
    for (const f of c.inputFields) {
      const schemaExpr = structFieldToSchema(f, targetEnt, entityByIdPrefix);
      lines.push(`  ${f.name}: ${wrapOptionalSchema(schemaExpr, f.optional)},`);
    }
    lines.push(
      '});',
      `export type ${pascal}Input = Schema.Schema.Type<typeof ${pascal}InputSchema>;`
    );
  } else if (c.kind === 'update' || c.kind === 'delete') {
    lines.push(
      `export const ${pascal}InputSchema = Schema.StructWithRest(Schema.Struct({ id: ${targetIdSchema} }), [Schema.Record(Schema.String, Schema.Unknown)]);`,
      `export type ${pascal}Input = Schema.Schema.Type<typeof ${pascal}InputSchema>;`
    );
  } else {
    lines.push(
      `export const ${pascal}InputSchema = Schema.Record(Schema.String, Schema.Unknown);`,
      `export type ${pascal}Input = Schema.Schema.Type<typeof ${pascal}InputSchema>;`
    );
  }
  const errTags = Array.from(
    new Set([
      ...(c.rejects.length > 0 ? c.rejects : []),
      'DomainError',
      'Forbidden',
      'Unauthorized',
    ])
  );
  lines.push(
    `export const ${pascal}ErrorTagSchema = Schema.Literals(${JSON.stringify(errTags)});`,
    `export type ${pascal}ErrorTag = Schema.Schema.Type<typeof ${pascal}ErrorTagSchema>;`,
    ''
  );
  return lines;
}

function emitSagaTypes(
  s: CompiledSagaIR,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const syms = toSagaSymbolNames(s.name);
  const lines: string[] = [];
  if (s.inputFields && s.inputFields.length > 0) {
    lines.push(`export const ${syms.inputSchema} = Schema.Struct({`);
    for (const f of s.inputFields) {
      const schemaExpr = structFieldToSchema(f, undefined, entityByIdPrefix);
      lines.push(`  ${f.name}: ${wrapOptionalSchema(schemaExpr, f.optional)},`);
    }
    lines.push(
      '});',
      `export type ${syms.inputType} = Schema.Schema.Type<typeof ${syms.inputSchema}>;`
    );
  } else {
    lines.push(
      `export const ${syms.inputSchema} = Schema.Record(Schema.String, Schema.Unknown);`,
      `export type ${syms.inputType} = Schema.Schema.Type<typeof ${syms.inputSchema}>;`
    );
  }
  const errTags = Array.from(
    new Set([
      ...(s.rejects.length > 0 ? s.rejects : []),
      'DomainError',
      'ValidationError',
      'Unauthorized',
      'Forbidden',
      'NotFound',
      'ConfigurationError',
    ])
  );
  lines.push(
    `export const ${syms.errorTagSchema} = Schema.Literals(${JSON.stringify(errTags)});`,
    `export type ${syms.errorTagType} = Schema.Schema.Type<typeof ${syms.errorTagSchema}>;`,
    ''
  );
  return lines;
}

function emitPageTypes(
  p: CompiledPageIR,
  ir: CompiledDomainIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const pascal = toPascalCase(p.name);
  if (p.params.length === 0) {
    return [
      `export const ${pascal}RouteParamsSchema = Schema.Struct({});`,
      `export type ${pascal}RouteParams = Record<string, never>;`,
      '',
    ];
  }
  const firstQuery = p.queries[0]
    ? ir.queries.find((q) => q.name === p.queries[0]!.queryName)
    : undefined;
  const pageEntity =
    (p.primaryEntity ? entityMap.get(p.primaryEntity) : undefined) ??
    (firstQuery ? entityMap.get(firstQuery.fromEntity) : undefined);
  const lines = [`export const ${pascal}RouteParamsSchema = Schema.Struct({`];
  for (const prm of p.params) {
    lines.push(
      `  ${prm.name}: ${wrapOptionalSchema(queryParamToSchema(prm, pageEntity, entityByIdPrefix), prm.optional)},`
    );
  }
  lines.push(
    '});',
    `export type ${pascal}RouteParams = Schema.Schema.Type<typeof ${pascal}RouteParamsSchema>;`,
    ''
  );
  return lines;
}

function emitEventTypesSection(
  ir: CompiledDomainIR,
  channels: ReadonlyArray<RealtimeChannelMeta>,
  entityByIdPrefix: ReadonlyMap<string, CompiledEntityIR>
): ReadonlyArray<string> {
  const lines: string[] = [];
  for (const ev of ir.events) {
    if (!ev.payload) continue;
    const pascal = toPascalCase(ev.name);
    lines.push(`export const ${pascal}PayloadSchema = Schema.Struct({`);
    for (const f of ev.payload) {
      const schemaExpr = structFieldToSchema(f, undefined, entityByIdPrefix);
      lines.push(`  ${f.name}: ${wrapOptionalSchema(schemaExpr, f.optional)},`);
    }
    lines.push(
      '});',
      `export type ${pascal}Payload = Schema.Schema.Type<typeof ${pascal}PayloadSchema>;`,
      ''
    );
  }
  if (channels.length === 0) {
    lines.push(
      'export type DomainEventMap = Readonly<Record<string, Record<string, unknown>>>;',
      'export const DomainEventChannelSchema = Schema.String;',
      'export type DomainEventChannel = Schema.Schema.Type<typeof DomainEventChannelSchema>;',
      ''
    );
    return lines;
  }
  lines.push('export type DomainEventMap = {');
  for (const ch of channels) {
    lines.push(`  readonly ${JSON.stringify(ch.channel)}: ${ch.payloadTypeName};`);
  }
  lines.push('};');
  lines.push(
    `export const DomainEventChannelSchema = Schema.Literals(${JSON.stringify(channels.map((ch) => ch.channel))});`,
    'export type DomainEventChannel = Schema.Schema.Type<typeof DomainEventChannelSchema>;',
    ''
  );
  return lines;
}

export function emitDomainTypesTs(ir: CompiledDomainIR): string {
  const channels = collectRealtimeChannels(ir);
  const entityMap = new Map(ir.entities.map((e) => [e.name, e] as const));
  const entityByIdPrefix = new Map(ir.entities.map((e) => [e.name.toLowerCase(), e] as const));
  const emittedBrands = new Set<string>(['UserId', 'AttachmentId', 'RecordId', 'FieldId']);
  const brandLines: string[] = [];
  for (const e of ir.entities) {
    emitBrandSchemaLines(entityIdBrandName(e), emittedBrands, brandLines);
    for (const f of e.fields) {
      if (f.targetIdBrand) emitBrandSchemaLines(f.targetIdBrand, emittedBrands, brandLines);
      if (f.idBrand) emitBrandSchemaLines(f.idBrand, emittedBrands, brandLines);
    }
  }
  for (const c of ir.commands) {
    for (const f of c.inputFields ?? []) {
      if (f.targetIdBrand) emitBrandSchemaLines(f.targetIdBrand, emittedBrands, brandLines);
      if (f.idBrand) emitBrandSchemaLines(f.idBrand, emittedBrands, brandLines);
    }
  }
  for (const ev of ir.events) {
    for (const f of ev.payload ?? []) {
      if (f.targetIdBrand) emitBrandSchemaLines(f.targetIdBrand, emittedBrands, brandLines);
      if (f.idBrand) emitBrandSchemaLines(f.idBrand, emittedBrands, brandLines);
    }
  }
  for (const s of ir.sagas ?? []) {
    for (const f of s.inputFields ?? []) {
      if (f.targetIdBrand) emitBrandSchemaLines(f.targetIdBrand, emittedBrands, brandLines);
      if (f.idBrand) emitBrandSchemaLines(f.idBrand, emittedBrands, brandLines);
    }
  }

  const lines: string[] = [
    '// Generated by @teable/v2-domain. Do not edit manually.',
    "import * as Schema from 'effect/Schema';",
    '',
    "export const UserIdSchema = Schema.String.pipe(Schema.brand('UserId'));",
    'export type UserId = Schema.Schema.Type<typeof UserIdSchema>;',
    '',
    "export const AttachmentIdSchema = Schema.String.pipe(Schema.brand('AttachmentId'));",
    'export type AttachmentId = Schema.Schema.Type<typeof AttachmentIdSchema>;',
    '',
    "export const RecordIdSchema = Schema.String.pipe(Schema.brand('RecordId'));",
    'export type RecordId = Schema.Schema.Type<typeof RecordIdSchema>;',
    '',
    "export const FieldIdSchema = Schema.String.pipe(Schema.brand('FieldId'));",
    'export type FieldId = Schema.Schema.Type<typeof FieldIdSchema>;',
    '',
    ...brandLines,
    'export const DomainSessionSchema = Schema.Struct({',
    '  userId: UserIdSchema,',
    '  roles: Schema.Array(Schema.String),',
    '  email: Schema.optional(Schema.NullOr(Schema.String)),',
    '  name: Schema.optional(Schema.NullOr(Schema.String)),',
    '  profile: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),',
    '});',
    'export type DomainSession = Schema.Schema.Type<typeof DomainSessionSchema>;',
    '',
    'export const DomainErrorCategorySchema = Schema.Literals([',
    "  'auth',",
    "  'permission',",
    "  'billing',",
    "  'validation',",
    "  'conflict',",
    "  'not_found',",
    "  'domain',",
    "  'rate_limit',",
    "  'transient',",
    "  'internal',",
    ']);',
    'export type DomainErrorCategory = Schema.Schema.Type<typeof DomainErrorCategorySchema>;',
    '',
    'export const NormalizedDomainErrorPayloadSchema = Schema.Struct({',
    '  _tag: Schema.String,',
    '  code: Schema.String,',
    '  category: DomainErrorCategorySchema,',
    '  message: Schema.String,',
    '  httpStatus: Schema.Finite,',
    '  retryable: Schema.Boolean,',
    '  stage: Schema.optional(Schema.String),',
    '  sourceCode: Schema.optional(Schema.String),',
    '  feature: Schema.optional(Schema.String),',
    '  limit: Schema.optional(Schema.Finite),',
    '  current: Schema.optional(Schema.Finite),',
    '  field: Schema.optional(Schema.String),',
    '  fieldId: Schema.optional(FieldIdSchema),',
    '  fieldType: Schema.optional(Schema.String),',
    '  suggestion: Schema.optional(Schema.Array(Schema.String)),',
    '});',
    'export type NormalizedDomainErrorPayloadBase = Schema.Schema.Type<',
    '  typeof NormalizedDomainErrorPayloadSchema',
    '>;',
    '',
    'export type NormalizedDomainErrorPayload<TError extends string = string> = Omit<',
    '  NormalizedDomainErrorPayloadBase,',
    "  '_tag'",
    '> & {',
    '  readonly _tag: TError;',
    '};',
    '',
    'export type DomainActionResult<TData = unknown, TError extends string = string> =',
    '  | { readonly ok: true; readonly data: TData; readonly error?: undefined }',
    '  | { readonly ok: false; readonly data?: undefined; readonly error: NormalizedDomainErrorPayload<TError> };',
    '',
    'export const DomainAttachmentItemSchema = Schema.Struct({',
    '  id: AttachmentIdSchema,',
    '  name: Schema.String,',
    '  path: Schema.optional(Schema.String),',
    '  token: Schema.optional(Schema.String),',
    '  size: Schema.Finite,',
    '  mimetype: Schema.String,',
    '  presignedUrl: Schema.optional(Schema.String),',
    '  width: Schema.optional(Schema.Finite),',
    '  height: Schema.optional(Schema.Finite),',
    '  smThumbnailUrl: Schema.optional(Schema.String),',
    '  lgThumbnailUrl: Schema.optional(Schema.String),',
    '});',
    'export type DomainAttachmentItem = Schema.Schema.Type<typeof DomainAttachmentItemSchema>;',
    '',
    'export const DomainAttachmentInputSchema = Schema.Struct({',
    '  id: Schema.optional(AttachmentIdSchema),',
    '  name: Schema.optional(Schema.String),',
    '  token: Schema.optional(Schema.String),',
    '  path: Schema.optional(Schema.String),',
    '  size: Schema.optional(Schema.Finite),',
    '  mimetype: Schema.optional(Schema.String),',
    '});',
    'export type DomainAttachmentInput = Schema.Schema.Type<typeof DomainAttachmentInputSchema>;',
    '',
  ];

  for (const e of ir.entities) {
    lines.push(...emitEntitySchemasAndTypes(e, entityMap, entityByIdPrefix));
  }
  for (const q of ir.queries) {
    lines.push(...emitQueryTypes(q, entityMap, entityByIdPrefix));
  }
  for (const c of ir.commands) {
    lines.push(...emitCommandTypes(c, entityMap, entityByIdPrefix));
  }
  for (const s of ir.sagas ?? []) {
    lines.push(...emitSagaTypes(s, entityByIdPrefix));
  }
  for (const p of ir.pages) {
    lines.push(...emitPageTypes(p, ir, entityMap, entityByIdPrefix));
  }
  lines.push(...emitEventTypesSection(ir, channels, entityByIdPrefix));
  return lines.join('\n');
}

function resolveCommandFieldType(
  structType: TypedStructFieldIR['type'],
  choices: ReadonlyArray<string> | undefined,
  entityField: CompiledFieldIR | undefined
): string {
  if (
    entityField &&
    entityField.type !== 'formula' &&
    entityField.type !== 'rollup' &&
    entityField.type !== 'lookup' &&
    entityField.type !== 'conditionalRollup' &&
    entityField.type !== 'conditionalLookup'
  ) {
    return entityField.type;
  }
  if (choices && choices.length > 0) {
    return structType === 'string[]' ? 'multipleSelect' : 'singleSelect';
  }
  if (structType === 'number') return 'number';
  if (structType === 'boolean') return 'checkbox';
  if (structType === 'date') return 'date';
  if (structType === 'string[]') return 'multipleSelect';
  if (structType === 'attachment') return 'attachment';
  return 'singleLineText';
}

function buildCommandFieldMetaList(
  cmd: CompiledCommandIR,
  targetEntity: CompiledEntityIR | undefined
) {
  if (!cmd.inputFields || cmd.inputFields.length === 0) {
    if (cmd.kind === 'update' || cmd.kind === 'delete') {
      return [
        {
          name: 'id',
          label: 'ID',
          type: 'singleLineText',
          optional: false,
        },
      ];
    }
    return [];
  }
  return cmd.inputFields.flatMap((f) => {
    const ef = targetEntity?.fields.find((cand) => cand.logicalName === f.name);
    if (ef && !isWritableFieldIR(ef)) return [];
    const choices = f.choices ?? ef?.choices;
    const type = resolveCommandFieldType(f.type, choices, ef);
    const label = ef?.displayName ?? (f.name === 'id' ? 'ID' : f.name);
    return [
      {
        name: f.name,
        label,
        type,
        optional: f.optional,
        ...(choices && choices.length > 0 ? { choices: [...choices] } : {}),
        ...(ef?.link
          ? {
              relationTarget: ef.link.targetEntity,
              linkTarget: ef.link.targetEntity,
              relationship: ef.link.relationship,
            }
          : {}),
        ...(ef?.ratingMax !== undefined ? { ratingMax: ef.ratingMax } : {}),
        ...(ef?.attachment ? { attachment: ef.attachment } : {}),
      },
    ];
  });
}

function buildSagaFieldMetaList(saga: CompiledSagaIR) {
  return (saga.inputFields ?? []).map((f) => {
    const type = resolveCommandFieldType(f.type, f.choices, undefined);
    return {
      name: f.name,
      label: f.name === 'id' ? 'ID' : f.name,
      type,
      optional: f.optional,
      ...(f.choices && f.choices.length > 0 ? { choices: [...f.choices] } : {}),
    };
  });
}

export function emitDomainMetaTs(ir: CompiledDomainIR): string {
  const entityMap = new Map(ir.entities.map((e) => [e.name, e] as const));
  const metaEntries = ir.entities.map((e) => {
    const fieldEntries = e.fields.map((f) => [
      f.logicalName,
      {
        name: f.logicalName,
        label: f.displayName,
        displayName: f.displayName,
        type: f.type,
        optional: f.optional,
        notNull: f.notNull,
        isComputed:
          f.type === 'formula' ||
          f.type === 'rollup' ||
          f.type === 'lookup' ||
          f.type === 'conditionalRollup' ||
          f.type === 'conditionalLookup',
        ...(f.readOnlySystemField ? { readOnlySystemField: true } : {}),
        ...(f.inferredValueType ? { inferredValueType: f.inferredValueType } : {}),
        ...(f.ratingMax !== undefined ? { ratingMax: f.ratingMax } : {}),
        ...(f.attachment ? { attachment: f.attachment } : {}),
        ...(f.choices ? { choices: [...f.choices] } : {}),
        ...(f.link
          ? {
              relationTarget: f.link.targetEntity,
              linkTarget: f.link.targetEntity,
              relationship: f.link.relationship,
            }
          : {}),
      },
    ]);
    return [
      e.name,
      {
        name: e.name,
        displayName: e.displayName ?? e.name,
        primaryField: e.primaryFieldName,
        views: e.views.map((v) => ({
          name: v.name,
          type: v.type,
          ...(v.groupBy ? { groupBy: v.groupBy, stackField: v.groupBy } : {}),
        })),
        ...(e.invariants && e.invariants.length > 0 ? { invariants: e.invariants } : {}),
        fields: Object.fromEntries(fieldEntries),
      },
    ];
  });
  const commandEntries = ir.commands.map((c) => [
    c.name,
    {
      name: c.name,
      kind: c.kind,
      targetEntity: c.targetEntity,
      ...(c.transition ? { transition: c.transition } : {}),
      fields: buildCommandFieldMetaList(c, entityMap.get(c.targetEntity)),
    },
  ]);
  const queryEntries = ir.queries.map((q) => [
    q.name,
    {
      name: q.name,
      kind: q.kind,
      fromEntity: q.fromEntity,
      inSnapshot: q.params.every((p) => p.optional),
      hasWhere: q.where.length > 0,
    },
  ]);
  const pageEntries = ir.pages.map((p) => {
    const guard = extractEffectiveGuard(p);
    return [
      p.name,
      {
        name: p.name,
        route: p.route,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.subtitle !== undefined ? { subtitle: p.subtitle } : {}),
        ...(p.defaultView !== undefined ? { defaultView: p.defaultView } : {}),
        ...(p.primaryEntity !== undefined ? { primaryEntity: p.primaryEntity } : {}),
        requiresAuth: guard.mode !== 'public' || Boolean(guard.policies?.length),
        queries: p.queries.map((q) => ({ alias: q.alias, queryName: q.queryName })),
        actions: p.actions.map((a) => ({ alias: a.alias, commandName: a.commandName })),
      },
    ];
  });
  const sagaEntries = (ir.sagas ?? []).map((s) => {
    const guard = extractEffectiveGuard(s);
    return [
      s.name,
      {
        name: s.name,
        mode: s.mode,
        steps: s.steps.map((st) => ({
          name: st.name,
          hasCompensation: st.hasCompensation,
        })),
        fields: buildSagaFieldMetaList(s),
        rejects: [...s.rejects],
        requiresAuth: guard.mode !== 'public' || Boolean(guard.policies?.length),
      },
    ];
  });
  const metaJson = JSON.stringify(Object.fromEntries(metaEntries), null, 2);
  const commandMetaJson = JSON.stringify(Object.fromEntries(commandEntries), null, 2);
  const queryMetaJson = JSON.stringify(Object.fromEntries(queryEntries), null, 2);
  const pageMetaJson = JSON.stringify(Object.fromEntries(pageEntries), null, 2);
  const sagaMetaJson = JSON.stringify(Object.fromEntries(sagaEntries), null, 2);
  return [
    '// Generated by @teable/v2-domain. Do not edit manually.',
    '',
    `export const DOMAIN_META = ${metaJson} as const;`,
    '',
    `export const DOMAIN_COMMAND_META = ${commandMetaJson} as const;`,
    '',
    `export const DOMAIN_QUERY_META = ${queryMetaJson} as const;`,
    '',
    `export const DOMAIN_PAGE_META = ${pageMetaJson} as const;`,
    '',
    `export const DOMAIN_SAGA_META = ${sagaMetaJson} as const;`,
    '',
    'export type DomainMeta = typeof DOMAIN_META;',
    'export type DomainEntityName = keyof DomainMeta;',
    'export type DomainCommandMeta = typeof DOMAIN_COMMAND_META;',
    'export type DomainCommandMetaName = keyof DomainCommandMeta extends never ? string : keyof DomainCommandMeta;',
    'export type DomainQueryMeta = typeof DOMAIN_QUERY_META;',
    'export type DomainPageMeta = typeof DOMAIN_PAGE_META;',
    'export type DomainPageMetaName = keyof DomainPageMeta extends never ? string : keyof DomainPageMeta;',
    'export type DomainSagaMeta = typeof DOMAIN_SAGA_META;',
    'export type DomainSagaMetaName = keyof typeof DOMAIN_SAGA_META;',
    '',
  ].join('\n');
}

export function emitDomainRuntimeTs(ir: CompiledDomainIR, bindings?: DomainBindings): string {
  const entityBindingsJson = JSON.stringify(bindings?.entities ?? {}, null, 2);
  const queryNamesJson = JSON.stringify(
    Object.fromEntries(ir.queries.map((q) => [q.name, q.fromEntity])),
    null,
    2
  );
  const cmdAffectedJson = JSON.stringify(
    Object.fromEntries(ir.commands.map((c) => [c.name, computeCommandAffectedQueries(ir, c)])),
    null,
    2
  );

  return [
    '// Generated by @teable/v2-domain. Do not edit manually.',
    "import * as Context from 'effect/Context';",
    "import * as Effect from 'effect/Effect';",
    "import * as Layer from 'effect/Layer';",
    "import * as ManagedRuntime from 'effect/ManagedRuntime';",
    "import * as Schema from 'effect/Schema';",
    "import type { DomainAttachmentItem, DomainEventChannel, DomainEventMap, DomainSession } from './types';",
    '',
    'export type AuthzConditionMeta =',
    "  | { readonly kind: 'hasRole'; readonly roles: ReadonlyArray<string> }",
    "  | { readonly kind: 'actorField'; readonly source: 'userId' | 'email' | 'profileField'; readonly field?: string; readonly operator: string; readonly value?: unknown };",
    '',
    'export type AuthzPredicateMeta = {',
    '  readonly entity: string;',
    '  readonly field: string;',
    '  readonly relation?: string;',
    '  readonly operator: string;',
    '  readonly value?: unknown;',
    '};',
    '',
    'export type AuthzRuleMeta =',
    "  | { readonly kind: 'allowIf'; readonly conditions: ReadonlyArray<AuthzConditionMeta> }",
    "  | { readonly kind: 'forbidIf'; readonly conditions: ReadonlyArray<AuthzConditionMeta>; readonly message?: string }",
    "  | { readonly kind: 'requireRole'; readonly roles: ReadonlyArray<string>; readonly message?: string }",
    "  | { readonly kind: 'requireActor'; readonly conditions: ReadonlyArray<AuthzConditionMeta>; readonly message?: string }",
    "  | { readonly kind: 'requireRecord'; readonly entity?: string; readonly conjunction?: 'and' | 'or'; readonly predicates: ReadonlyArray<AuthzPredicateMeta>; readonly message?: string }",
    "  | { readonly kind: 'hideFields'; readonly fields: ReadonlyArray<string> };",
    '',
    'export type AuthzPolicyMeta = {',
    '  readonly name: string;',
    '  readonly targetEntity?: string;',
    '  readonly rules: ReadonlyArray<AuthzRuleMeta>;',
    '};',
    '',
    'export type AuthGuardMeta = {',
    "  readonly mode: 'public' | 'required' | 'role';",
    '  readonly roles: ReadonlyArray<string>;',
    '  readonly policies?: ReadonlyArray<AuthzPolicyMeta>;',
    '};',
    '',
    'export type DomainAttachmentUploadInput = {',
    '  readonly tableId: string;',
    '  readonly baseId?: string;',
    '  readonly fieldId?: string;',
    '  readonly recordId?: string;',
    '  readonly name: string;',
    '  readonly contentType: string;',
    '  readonly bytes: Uint8Array | ArrayBuffer;',
    '};',
    '',
    'export type IDomainServerBridge = {',
    '  getSession(): Promise<DomainSession | null>;',
    '  executeQuery<T = Record<string, unknown>>(queryName: string, params?: Record<string, unknown>, actor?: DomainSession | null): Promise<ReadonlyArray<T>>;',
    '  executeCommand<T = unknown>(commandName: string, input: Record<string, unknown>, actor: DomainSession | null): Promise<T>;',
    '  uploadAttachment?(input: DomainAttachmentUploadInput): Promise<DomainAttachmentItem>;',
    '};',
    '',
    'export type IDomainEventBus = {',
    '  publish<C extends DomainEventChannel>(channel: C, payload: DomainEventMap[C]): void;',
    '  subscribe<C extends DomainEventChannel>(channel: C, listener: (payload: DomainEventMap[C]) => void): () => void;',
    '};',
    '',
    "export class DomainAccessError extends Schema.TaggedError<DomainAccessError>('DomainAccessError')(",
    "  'DomainAccessError',",
    '  {',
    "    kind: Schema.Literals(['Unauthorized', 'Forbidden']),",
    '    message: Schema.String,',
    '  }',
    ') {',
    '  readonly httpStatus: 401 | 403;',
    '  constructor(tag: "Unauthorized" | "Forbidden", message: string) {',
    '    super({ kind: tag, message });',
    "    this.httpStatus = tag === 'Unauthorized' ? 401 : 403;",
    "    Object.defineProperty(this, '_tag', { value: tag, enumerable: true, configurable: true });",
    '  }',
    '}',
    '',
    'export const DOMAIN_ENTITY_BINDINGS = ' + entityBindingsJson + ' as const;',
    'export const DOMAIN_QUERY_ENTITIES = ' + queryNamesJson + ' as const;',
    'export const DOMAIN_COMMAND_INVALIDATIONS = ' + cmdAffectedJson + ' as const;',
    '',
    'export class DomainServerBridgeService extends Context.Service<',
    '  DomainServerBridgeService,',
    '  IDomainServerBridge',
    ">()('@teable/domain/Bridge') {}",
    '',
    'export class DomainEventBusService extends Context.Service<',
    '  DomainEventBusService,',
    '  IDomainEventBus',
    ">()('@teable/domain/EventBus') {}",
    '',
    'export function createInProcessEventBus(): IDomainEventBus {',
    '  const listeners = new Map<string, Set<(payload: unknown) => void>>();',
    '  return {',
    '    publish(channel, payload) {',
    '      for (const fn of listeners.get(channel) ?? []) fn(payload);',
    '    },',
    '    subscribe(channel, listener) {',
    '      const bucket = listeners.get(channel) ?? new Set<(payload: unknown) => void>();',
    '      const wrapped = (payload: unknown): void => {',
    '        listener(payload as DomainEventMap[typeof channel]);',
    '      };',
    '      bucket.add(wrapped);',
    '      listeners.set(channel, bucket);',
    '      return () => {',
    '        bucket.delete(wrapped);',
    '      };',
    '    },',
    '  };',
    '}',
    '',
    'export function makeDomainRuntimeLayer(',
    '  bridge: IDomainServerBridge,',
    '  eventBus: IDomainEventBus = createInProcessEventBus()',
    '): Layer.Layer<DomainServerBridgeService | DomainEventBusService> {',
    '  return Layer.mergeAll(',
    '    Layer.succeed(DomainServerBridgeService, bridge),',
    '    Layer.succeed(DomainEventBusService, eventBus)',
    '  );',
    '}',
    '',
    'export function createDomainRuntime(layer: Layer.Layer<DomainServerBridgeService | DomainEventBusService>) {',
    '  return ManagedRuntime.make(layer);',
    '}',
    '',
    'function matchesAuthzOp(actual: unknown, operator: string, expected: unknown): boolean {',
    "  if (operator === 'in') return Array.isArray(expected) && expected.includes(actual);",
    "  if (operator === 'is') return actual === expected;",
    "  if (operator === 'isNot') return actual !== expected;",
    "  if (operator === 'isGreater') return typeof actual === 'number' && typeof expected === 'number' && actual > expected;",
    "  if (operator === 'isGreaterEqual') return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;",
    "  if (operator === 'isLess') return typeof actual === 'number' && typeof expected === 'number' && actual < expected;",
    "  if (operator === 'isLessEqual') return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;",
    "  if (operator === 'contains') return Array.isArray(actual) ? actual.includes(expected) : typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected);",
    "  if (operator === 'doesNotContain') return Array.isArray(actual) ? !actual.includes(expected) : typeof actual === 'string' && typeof expected === 'string' && !actual.includes(expected);",
    "  if (operator === 'isEmpty') return actual === null || actual === undefined || actual === '' || (Array.isArray(actual) && actual.length === 0);",
    "  if (operator === 'isNotEmpty') return actual !== null && actual !== undefined && actual !== '' && (!Array.isArray(actual) || actual.length > 0);",
    "  if (operator === 'isAnyOf') return Array.isArray(expected) && (Array.isArray(actual) ? actual.some((v) => expected.includes(v)) : expected.includes(actual));",
    "  if (operator === 'isNoneOf') return Array.isArray(expected) && (Array.isArray(actual) ? actual.every((v) => !expected.includes(v)) : !expected.includes(actual));",
    '  return false;',
    '}',
    '',
    'function matchesActorCond(session: DomainSession, cond: AuthzConditionMeta): boolean {',
    "  if (cond.kind === 'hasRole') return cond.roles.some((r) => session.roles.includes(r));",
    "  const actual = cond.source === 'userId' ? session.userId : cond.source === 'email' ? session.email : cond.field ? session.profile?.[cond.field] : undefined;",
    '  return matchesAuthzOp(actual, cond.operator, cond.value);',
    '}',
    '',
    'export function evaluateDomainAuthz(session: DomainSession, guard: AuthGuardMeta): void {',
    "  if (guard.mode === 'role' && guard.roles.length > 0 && !guard.roles.some((r) => session.roles.includes(r))) {",
    "    throw new DomainAccessError('Forbidden', `Requires one of roles: [${guard.roles.join(', ')}]`);",
    '  }',
    '  for (const policy of guard.policies ?? []) {',
    '    for (const rule of policy.rules) {',
    "      if (rule.kind === 'allowIf') {",
    '        if (rule.conditions.every((c) => matchesActorCond(session, c))) break;',
    "      } else if (rule.kind === 'forbidIf') {",
    '        if (rule.conditions.every((c) => matchesActorCond(session, c))) {',
    "          throw new DomainAccessError('Forbidden', rule.message ?? `Forbidden by policy '${policy.name}'`);",
    '        }',
    "      } else if (rule.kind === 'requireRole') {",
    '        if (!rule.roles.some((r) => session.roles.includes(r))) {',
    "          throw new DomainAccessError('Forbidden', rule.message ?? `Requires one of roles: [${rule.roles.join(', ')}]`);",
    '        }',
    "      } else if (rule.kind === 'requireActor') {",
    '        if (!rule.conditions.every((c) => matchesActorCond(session, c))) {',
    "          throw new DomainAccessError('Forbidden', rule.message ?? `Forbidden by policy '${policy.name}'`);",
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
    '',
    'export async function requireDomainAccess(',
    '  bridge: IDomainServerBridge,',
    '  guard: AuthGuardMeta,',
    '  options?: { readonly enforceAuthz?: boolean }',
    '): Promise<DomainSession | null> {',
    '  const session = await bridge.getSession();',
    '  const hasPolicies = Boolean(guard.policies && guard.policies.length > 0);',
    "  if (guard.mode === 'public' && !hasPolicies) return session;",
    '  if (!session) {',
    "    throw new DomainAccessError('Unauthorized', 'Authentication required');",
    '  }',
    '  if (options?.enforceAuthz !== false) {',
    '    evaluateDomainAuthz(session, guard);',
    '  }',
    '  return session;',
    '}',
    '',
    'export function normalizeDomainError(err: unknown, fallbackTag = "DomainError"): { readonly _tag: string; readonly message: string } {',
    '  if (err && typeof err === "object") {',
    '    const rawTag = Reflect.get(err, "_tag");',
    '    if (typeof rawTag === "string" && rawTag.length > 0) {',
    '      const rawMsg = Reflect.get(err, "message");',
    '      const msg = err instanceof Error ? err.message : typeof rawMsg === "string" ? rawMsg : String(err);',
    '      return { _tag: rawTag, message: msg };',
    '    }',
    '  }',
    '  return { _tag: fallbackTag, message: err instanceof Error ? err.message : String(err) };',
    '}',
    '',
    'export { Effect };',
    '',
  ].join('\n');
}
