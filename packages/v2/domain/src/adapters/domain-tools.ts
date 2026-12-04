import type { DataQueryDefinitionInput } from '@teable/v2-data-query';
import type {
  AuthorityFieldRestriction,
  CompiledAuthorityRoleIR,
  CompiledCommandIR,
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  CompiledQueryIR,
  DomainBindings,
  QueryPredicateIR,
  TeableWriteMode,
  TypedStructFieldIR,
} from '../core/types';
import { emitAuthManifest, type AuthRuleEntry } from './auth';
import { emitDataQueryManifest } from './data-query';

export type DomainToolJsonSchemaProperty = {
  readonly type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  readonly description?: string;
  readonly enum?: ReadonlyArray<string>;
  readonly format?: string;
  readonly idBrand?: string;
  readonly targetIdBrand?: string;
  readonly items?: {
    readonly type: 'string' | 'number' | 'boolean';
    readonly enum?: ReadonlyArray<string>;
  };
};

export type DomainToolJsonSchema = {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, DomainToolJsonSchemaProperty>>;
  readonly required: ReadonlyArray<string>;
  readonly additionalProperties: false;
};

export type DomainToolAuthContract = {
  readonly mode: 'public' | 'required' | 'role';
  readonly roles: ReadonlyArray<string>;
  readonly middleware: ReadonlyArray<string>;
};

export type DomainQueryToolExecution = {
  readonly kind: 'dataQuery';
  readonly baseId?: string;
  readonly tableId: string;
  readonly queryName: string;
  readonly definition: DataQueryDefinitionInput;
};

export type DomainCommandToolExecution = {
  readonly kind: 'command';
  readonly commandKind: CompiledCommandIR['kind'];
  readonly commandName: string;
  readonly baseId?: string;
  readonly tableId: string;
  readonly targetEntity: string;
  readonly primaryFieldId: string;
  readonly writeMode: TeableWriteMode;
  readonly fields: Readonly<Record<string, string>>;
  readonly guard?: ReadonlyArray<QueryPredicateIR>;
  readonly patch?: Readonly<Record<string, unknown>>;
};

export type DomainToolDefinition = {
  readonly name: string;
  readonly operationName: string;
  readonly kind: 'query' | 'command';
  readonly commandKind?: CompiledCommandIR['kind'];
  readonly title: string;
  readonly description: string;
  readonly entityName: string;
  readonly entityDisplayName: string;
  readonly inputSchema: DomainToolJsonSchema;
  readonly outputFields?: ReadonlyArray<{
    readonly alias: string;
    readonly label: string;
    readonly type?: string;
    readonly idBrand?: string;
    readonly targetIdBrand?: string;
  }>;
  readonly rejects: ReadonlyArray<string>;
  readonly auth: DomainToolAuthContract;
  readonly execution: DomainQueryToolExecution | DomainCommandToolExecution;
};

export type DomainToolsAuthorityRoleRule = {
  readonly name: string;
  readonly enabled: boolean;
  readonly entities: Readonly<
    Record<
      string,
      {
        readonly canRead: boolean;
        readonly canCreate: boolean;
        readonly canUpdate: boolean;
        readonly canDelete: boolean;
        readonly hiddenFields: ReadonlyArray<string>;
        readonly readOnlyFields: ReadonlyArray<string>;
      }
    >
  >;
};

export type DomainToolsAuthoritySummary = {
  readonly enabled: boolean;
  readonly defaultRole?: string | null;
  readonly admins: ReadonlyArray<string>;
  readonly roles: ReadonlyArray<DomainToolsAuthorityRoleRule>;
};

export type DomainToolsManifest = {
  readonly schemaVersion: 1;
  readonly modelName: string;
  readonly apiName: string;
  readonly baseId?: string;
  readonly spaceId?: string;
  readonly version?: number;
  readonly authority?: DomainToolsAuthoritySummary;
  readonly tools: ReadonlyArray<DomainToolDefinition>;
};

export type EmittedDomainToolsArtifacts = {
  readonly manifest: DomainToolsManifest;
  readonly toolsJson: string;
  readonly toolsMarkdown: string;
  readonly dtsCard: string;
};

export type EmitDomainToolsOptions = {
  readonly baseId?: string;
  readonly spaceId?: string;
  readonly version?: number;
};

const PHYSICAL_ID_PATTERN = /\b(?:tbl|fld|viw|bse|spc)[A-Za-z0-9]{6,}\b/g;

function sanitizeLlmText(text: string): string {
  return text.replace(PHYSICAL_ID_PATTERN, '[redacted]');
}

function buildQueryParamSchemaProperty(
  param: CompiledQueryIR['params'][number],
  query: CompiledQueryIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): DomainToolJsonSchemaProperty {
  const matchedPred = query.where.find((w) => w.paramName === param.name);
  const matchedField = matchedPred
    ? entityMap.get(matchedPred.entity)?.fields.find((f) => f.logicalName === matchedPred.field)
    : undefined;

  const label = matchedField?.displayName ?? param.name;
  const choices = matchedField?.choices;
  const baseType: DomainToolJsonSchemaProperty['type'] =
    param.type === 'number' ? 'number' : param.type === 'boolean' ? 'boolean' : 'string';

  const descParts = [label];
  if (matchedPred) descParts.push(`(${matchedPred.operator})`);
  if (choices?.length) descParts.push(`可选值: ${choices.join(' / ')}`);

  return {
    type: baseType,
    description: sanitizeLlmText(descParts.join(' ')),
    ...(choices?.length && baseType === 'string' ? { enum: [...choices] } : {}),
    ...(param.type === 'date' ? { format: 'date-time' } : {}),
  };
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function buildQueryInputSchema(
  query: CompiledQueryIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): DomainToolJsonSchema {
  const entries: Array<[string, DomainToolJsonSchemaProperty]> = [];
  const required: string[] = [];

  for (const param of query.params) {
    if (UNSAFE_OBJECT_KEYS.has(param.name)) continue;
    entries.push([param.name, buildQueryParamSchemaProperty(param, query, entityMap)]);
    if (!param.optional) required.push(param.name);
  }
  return {
    type: 'object',
    properties: Object.fromEntries(entries),
    required,
    additionalProperties: false,
  };
}

function fieldIRToJsonSchemaProperty(
  field: CompiledFieldIR,
  entityMap?: ReadonlyMap<string, CompiledEntityIR>
): DomainToolJsonSchemaProperty {
  const descParts = [field.displayName];
  if (field.choices?.length) descParts.push(`可选值: ${field.choices.join(' / ')}`);
  const description = sanitizeLlmText(descParts.join(' — '));
  const targetEntity = field.link ? entityMap?.get(field.link.targetEntity) : undefined;
  const resolvedTargetBrand =
    field.targetIdBrand ??
    targetEntity?.idBrand ??
    (field.link ? `${field.link.targetEntity}Id` : undefined);
  const resolvedIdBrand =
    field.idBrand ??
    (field.type === 'user' || field.type === 'createdBy' || field.type === 'lastModifiedBy'
      ? 'UserId'
      : field.type === 'attachment'
        ? 'AttachmentId'
        : undefined);

  if (field.type === 'multipleSelect') {
    return {
      type: 'array',
      description,
      items: { type: 'string', ...(field.choices?.length ? { enum: [...field.choices] } : {}) },
    };
  }
  if (field.type === 'number' || field.type === 'rating') return { type: 'number', description };
  if (field.type === 'checkbox') return { type: 'boolean', description };
  if (field.type === 'date') return { type: 'string', format: 'date-time', description };
  if (field.type === 'singleSelect' && field.choices?.length) {
    return { type: 'string', description, enum: [...field.choices] };
  }
  if (field.type === 'link' && field.link?.relationship === 'manyMany') {
    return {
      type: 'array',
      description,
      items: { type: 'string' },
      ...(resolvedTargetBrand ? { targetIdBrand: resolvedTargetBrand } : {}),
    };
  }
  if (field.type === 'link') {
    return {
      type: 'string',
      description,
      ...(resolvedTargetBrand ? { targetIdBrand: resolvedTargetBrand } : {}),
    };
  }
  return {
    type: 'string',
    description,
    ...(resolvedIdBrand ? { idBrand: resolvedIdBrand } : {}),
  };
}

function typedStructFieldToProperty(inputField: TypedStructFieldIR): DomainToolJsonSchemaProperty {
  const label = inputField.name === 'id' ? '记录标识 (id)' : inputField.name;
  const choices = inputField.choices;
  const brandMeta = {
    ...(inputField.idBrand ? { idBrand: inputField.idBrand } : {}),
    ...(inputField.targetIdBrand ? { targetIdBrand: inputField.targetIdBrand } : {}),
  };
  if (inputField.type === 'string[]') {
    return {
      type: 'array',
      description: sanitizeLlmText(label),
      items: { type: 'string', ...(choices?.length ? { enum: [...choices] } : {}) },
      ...brandMeta,
    };
  }
  const type: DomainToolJsonSchemaProperty['type'] =
    inputField.type === 'number' ? 'number' : inputField.type === 'boolean' ? 'boolean' : 'string';
  const description = sanitizeLlmText(
    choices?.length ? `${label} — 可选值: ${choices.join(' / ')}` : label
  );
  return {
    type,
    description,
    ...(choices?.length && type === 'string' ? { enum: [...choices] } : {}),
    ...(inputField.type === 'date' ? { format: 'date-time' } : {}),
    ...brandMeta,
  };
}

function buildFallbackCommandInputSchema(
  cmd: CompiledCommandIR,
  targetEntity: CompiledEntityIR | undefined,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): DomainToolJsonSchema {
  const properties: Record<string, DomainToolJsonSchemaProperty> = {};
  const required: string[] = [];
  if (!targetEntity) return { type: 'object', properties, required, additionalProperties: false };

  if (cmd.kind === 'update' || cmd.kind === 'delete') {
    properties.id = {
      type: 'string',
      description: '目标记录标识 (id)',
      idBrand: targetEntity.idBrand ?? `${targetEntity.name}Id`,
    };
    required.push('id');
  }
  if (cmd.kind === 'create') {
    for (const f of targetEntity.fields) {
      if (f.type === 'formula' || f.type === 'rollup' || f.type === 'lookup') continue;
      properties[f.logicalName] = fieldIRToJsonSchemaProperty(f, entityMap);
      if (!f.optional && f.notNull) required.push(f.logicalName);
    }
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

function buildCommandInputSchema(
  cmd: CompiledCommandIR,
  targetEntity: CompiledEntityIR | undefined,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): DomainToolJsonSchema {
  if (!cmd.inputFields?.length) {
    return buildFallbackCommandInputSchema(cmd, targetEntity, entityMap);
  }

  const properties: Record<string, DomainToolJsonSchemaProperty> = {};
  const required: string[] = [];
  const entityFieldMap = new Map(
    (targetEntity?.fields ?? []).map((f) => [f.logicalName, f] as const)
  );

  for (const inputField of cmd.inputFields) {
    const entityField = entityFieldMap.get(inputField.name);
    properties[inputField.name] = entityField
      ? fieldIRToJsonSchemaProperty(entityField, entityMap)
      : typedStructFieldToProperty(inputField);
    if (!inputField.optional) required.push(inputField.name);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

function classifyFieldRestrictions(
  fields: Readonly<Record<string, AuthorityFieldRestriction>> | undefined
): { readonly hiddenFields: string[]; readonly readOnlyFields: string[] } {
  const hiddenFields: string[] = [];
  const readOnlyFields: string[] = [];
  for (const [fieldName, restriction] of Object.entries(fields ?? {})) {
    if (restriction === 'hidden') {
      hiddenFields.push(fieldName);
    } else if (restriction === 'read-only') {
      readOnlyFields.push(fieldName);
    } else if (Array.isArray(restriction)) {
      if (restriction.includes('record|read')) hiddenFields.push(fieldName);
      if (restriction.includes('record|update') || restriction.includes('record|create')) {
        readOnlyFields.push(fieldName);
      }
    }
  }
  return { hiddenFields, readOnlyFields };
}

function buildAuthorityRoleRule(role: CompiledAuthorityRoleIR): DomainToolsAuthorityRoleRule {
  const entities: Record<string, DomainToolsAuthorityRoleRule['entities'][string]> = {};
  for (const grant of role.grants) {
    const deny = new Set(grant.deny ?? []);
    const enabled = grant.enabled !== false;
    const isEditor = grant.access === 'editor';
    const { hiddenFields, readOnlyFields } = classifyFieldRestrictions(grant.fields);
    entities[grant.entity] = {
      canRead: enabled && !deny.has('record|read'),
      canCreate: enabled && isEditor && !deny.has('record|create'),
      canUpdate: enabled && isEditor && !deny.has('record|update'),
      canDelete: enabled && isEditor && !deny.has('record|delete'),
      hiddenFields,
      readOnlyFields,
    };
  }
  return { name: role.name, enabled: role.enabled !== false, entities };
}

function buildAuthoritySummary(ir: CompiledDomainIR): DomainToolsAuthoritySummary | undefined {
  if (!ir.authority) return undefined;
  return {
    enabled: ir.authority.enabled,
    ...(ir.authority.defaultRole !== undefined ? { defaultRole: ir.authority.defaultRole } : {}),
    admins: [...(ir.authority.admins ?? [])],
    roles: ir.authority.roles.map(buildAuthorityRoleRule),
  };
}

function formatParamSummary(tool: DomainToolDefinition): string {
  const items = Object.entries(tool.inputSchema.properties).map(([k, p]) => {
    const req = tool.inputSchema.required.includes(k) ? '' : '?';
    const enumValues = p.enum ?? p.items?.enum;
    const enumHint = enumValues?.length ? ` [${enumValues.join(' | ')}]` : '';
    return `\`${k}${req}: ${p.type}\`${enumHint}${p.description ? ` (${p.description})` : ''}`;
  });
  return items.length > 0 ? items.join(', ') : '(none)';
}

function formatRoleHint(tool: DomainToolDefinition): string {
  return tool.auth.mode === 'role' && tool.auth.roles.length > 0
    ? ` | Roles: ${tool.auth.roles.join(', ')}`
    : '';
}

function renderToolsMarkdown(manifest: DomainToolsManifest): string {
  const lines: string[] = [
    `# ${manifest.modelName} — Domain Tools (Turn-1 Zero-Discovery Card)`,
    '',
    '> Invoke these typed semantic tools directly on Turn 1. Do NOT call `get-tables-meta` or `get-fields` before using them.',
    '',
  ];

  const queries = manifest.tools.filter((t) => t.kind === 'query');
  if (queries.length > 0) {
    lines.push('## Read Queries', '');
    for (const tool of queries) {
      lines.push(`- **\`${tool.name}\`** — ${tool.title}${formatRoleHint(tool)}`);
      lines.push(`  - Entity: ${tool.entityDisplayName} (${tool.entityName})`);
      lines.push(`  - Params: ${formatParamSummary(tool)}`);
    }
    lines.push('');
  }

  const commands = manifest.tools.filter((t) => t.kind === 'command');
  if (commands.length > 0) {
    lines.push('## Write Commands', '');
    for (const tool of commands) {
      lines.push(
        `- **\`${tool.name}\`** (\`${tool.commandKind ?? 'custom'}\`) — ${tool.title}${formatRoleHint(tool)}`
      );
      lines.push(`  - Target: ${tool.entityDisplayName} (${tool.entityName})`);
      lines.push(`  - Input: ${formatParamSummary(tool)}`);
      if (tool.rejects.length > 0) {
        lines.push(`  - Rejects: ${tool.rejects.map((r) => `\`${r}\``).join(', ')}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function renderDtsPropertyType(p: DomainToolJsonSchemaProperty): string {
  if (p.enum?.length) return p.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (p.type === 'array') {
    const itemType = p.items?.enum
      ? `(${p.items.enum.map((v) => JSON.stringify(v)).join(' | ')})`
      : (p.items?.type ?? 'string');
    return `${itemType}[]`;
  }
  return p.type;
}

function renderDtsCard(manifest: DomainToolsManifest): string {
  const lines: string[] = [
    `// Minimal Turn-1 signature card for ${manifest.modelName} (0 physical IDs)`,
    `export type ${manifest.apiName}Tools = {`,
  ];
  for (const tool of manifest.tools) {
    const props = Object.entries(tool.inputSchema.properties).map(([k, p]) => {
      const opt = tool.inputSchema.required.includes(k) ? '' : '?';
      return `${k}${opt}: ${renderDtsPropertyType(p)}`;
    });
    const rejectsType = tool.rejects.length
      ? ` | { ok: false; error: ${tool.rejects.map((r) => JSON.stringify(r)).join(' | ')} }`
      : '';
    lines.push(
      `  readonly ${JSON.stringify(tool.name)}: (input: { ${props.join('; ')} }) => Promise<{ readonly ok: true; readonly data: unknown }${rejectsType}>;`
    );
  }
  lines.push('};', '');
  return lines.join('\n');
}

function buildQueryOutputFields(
  q: CompiledQueryIR,
  entity: CompiledEntityIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): DomainToolDefinition['outputFields'] {
  if (q.kind === 'records') {
    return q.select.map((s) => {
      const f = entityMap.get(s.entity)?.fields.find((cand) => cand.logicalName === s.field);
      return {
        alias: s.alias,
        label: sanitizeLlmText(f?.displayName ?? s.field),
        ...(f?.type ? { type: f.type } : {}),
      };
    });
  }
  return [
    ...q.groupBy.map((g) => {
      const f = entity.fields.find((cand) => cand.logicalName === g.field);
      return { alias: g.alias, label: sanitizeLlmText(f?.displayName ?? g.field) };
    }),
    ...q.aggregates.map((a) => ({
      alias: a.alias,
      label: sanitizeLlmText(`${a.func}(${a.field ?? '*'})`),
      type: 'number',
    })),
  ];
}

function toAuthContract(authRule: AuthRuleEntry | undefined): DomainToolAuthContract {
  return {
    mode: authRule?.mode ?? 'public',
    roles: [...(authRule?.roles ?? [])],
    middleware: [...(authRule?.middleware ?? [])],
  };
}

function buildQueryToolDef(params: {
  readonly q: CompiledQueryIR;
  readonly apiName: string;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly bindings: DomainBindings;
  readonly definition: DataQueryDefinitionInput | undefined;
  readonly authRule: AuthRuleEntry | undefined;
  readonly baseId?: string;
}): DomainToolDefinition | undefined {
  const { q, apiName, entityMap, bindings, definition, authRule, baseId } = params;
  const entity = entityMap.get(q.fromEntity);
  const binding = bindings.entities[q.fromEntity];
  if (!entity || !binding || !definition) return undefined;

  const entityDisplayName = entity.displayName ?? entity.name;
  return {
    name: `${apiName}_${q.name}_query`,
    operationName: q.name,
    kind: 'query',
    title: sanitizeLlmText(`查询 ${entityDisplayName} (${q.name})`),
    description: sanitizeLlmText(
      `Run pre-bound ${q.kind} query '${q.name}' on ${entityDisplayName} (${entity.name}). No table or field discovery required.`
    ),
    entityName: entity.name,
    entityDisplayName: sanitizeLlmText(entityDisplayName),
    inputSchema: buildQueryInputSchema(q, entityMap),
    outputFields: buildQueryOutputFields(q, entity, entityMap),
    rejects: [],
    auth: toAuthContract(authRule),
    execution: {
      kind: 'dataQuery',
      ...(baseId ? { baseId } : {}),
      tableId: binding.tableId,
      queryName: q.name,
      definition,
    },
  };
}

function buildCommandToolDef(params: {
  readonly cmd: CompiledCommandIR;
  readonly apiName: string;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly bindings: DomainBindings;
  readonly authRule: AuthRuleEntry | undefined;
  readonly baseId?: string;
}): DomainToolDefinition | undefined {
  const { cmd, apiName, entityMap, bindings, authRule, baseId } = params;
  const entity = entityMap.get(cmd.targetEntity);
  const binding = bindings.entities[cmd.targetEntity];
  if (!entity || !binding) return undefined;

  const entityDisplayName = entity.displayName ?? entity.name;
  const rejectsNote = cmd.rejects.length
    ? ` Possible domain rejections: ${cmd.rejects.join(', ')}.`
    : '';
  return {
    name: `${apiName}_${cmd.name}_send`,
    operationName: cmd.name,
    kind: 'command',
    commandKind: cmd.kind,
    title: sanitizeLlmText(`执行 ${entityDisplayName} 操作 (${cmd.name})`),
    description: sanitizeLlmText(
      `Execute guarded ${cmd.kind} command '${cmd.name}' on ${entityDisplayName} (${entity.name}).${rejectsNote}`
    ),
    entityName: entity.name,
    entityDisplayName: sanitizeLlmText(entityDisplayName),
    inputSchema: buildCommandInputSchema(cmd, entity, entityMap),
    rejects: [...cmd.rejects],
    auth: toAuthContract(authRule),
    execution: {
      kind: 'command',
      commandKind: cmd.kind,
      commandName: cmd.name,
      ...(baseId ? { baseId } : {}),
      tableId: binding.tableId,
      targetEntity: entity.name,
      primaryFieldId: binding.primaryFieldId,
      writeMode: binding.writeMode,
      fields: { ...binding.fields },
      ...(cmd.guard ? { guard: cmd.guard } : {}),
      ...(cmd.patch ? { patch: cmd.patch } : {}),
    },
  };
}

function collectDomainToolDefinitions(
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  options?: EmitDomainToolsOptions
): { readonly apiName: string; readonly tools: DomainToolDefinition[] } {
  const entityMap = new Map(ir.entities.map((e) => [e.name, e] as const));
  const dataQueryArtifacts = emitDataQueryManifest(ir, bindings);
  const authManifest = emitAuthManifest(ir, bindings);
  const apiName = ir.api?.name ?? ir.modelName;
  const exposedQueries = new Set(ir.api?.queries ?? ir.queries.map((q) => q.name));
  const exposedCommands = new Set(ir.api?.commands ?? ir.commands.map((c) => c.name));

  const queryTools = ir.queries
    .filter((q) => exposedQueries.has(q.name))
    .map((q) =>
      buildQueryToolDef({
        q,
        apiName,
        entityMap,
        bindings,
        definition: dataQueryArtifacts.definitions[q.name],
        authRule: authManifest.queries[q.name],
        baseId: options?.baseId,
      })
    )
    .filter((t): t is DomainToolDefinition => Boolean(t));

  const commandTools = ir.commands
    .filter((cmd) => exposedCommands.has(cmd.name))
    .map((cmd) =>
      buildCommandToolDef({
        cmd,
        apiName,
        entityMap,
        bindings,
        authRule: authManifest.commands[cmd.name],
        baseId: options?.baseId,
      })
    )
    .filter((t): t is DomainToolDefinition => Boolean(t));

  return { apiName, tools: [...queryTools, ...commandTools] };
}

/**
 * Pure deterministic Zero-Discovery AI Tool compiler (0 LLM calls, 0 live round-trips).
 * Emits `teable/domain.tools.json` + `DOMAIN_TOOLS.md` + minimal `.d.ts` card with Chinese labels,
 * exact enum choices, pre-bound `DataQueryDefinitionInput`, guarded command contracts, and `rejects`
 * tags — exposing ZERO physical Teable IDs in LLM-facing schemas or prompt cards.
 */
export function emitDomainToolsManifest(
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  options?: EmitDomainToolsOptions
): EmittedDomainToolsArtifacts {
  const { apiName, tools } = collectDomainToolDefinitions(ir, bindings, options);
  const authority = buildAuthoritySummary(ir);
  const manifest: DomainToolsManifest = {
    schemaVersion: 1,
    modelName: ir.modelName,
    apiName,
    ...(options?.baseId ? { baseId: options.baseId } : {}),
    ...(options?.spaceId ? { spaceId: options.spaceId } : {}),
    ...(options?.version !== undefined ? { version: options.version } : {}),
    ...(authority ? { authority } : {}),
    tools,
  };

  return {
    manifest,
    toolsJson: JSON.stringify(manifest, null, 2),
    toolsMarkdown: renderToolsMarkdown(manifest),
    dtsCard: renderDtsCard(manifest),
  };
}
