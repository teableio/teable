import type {
  DomainBindings,
  DomainDiagnostic,
  EntityBinding,
  TeableFieldKind,
  TeableViewKind,
} from '../core/types';

export type IntrospectFieldDto = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly isPrimary?: boolean;
  readonly notNull?: boolean;
  readonly unique?: boolean;
  readonly isLookup?: boolean;
  readonly isConditionalLookup?: boolean;
  readonly isComputed?: boolean;
  readonly description?: string;
  readonly options?: Record<string, unknown>;
  readonly lookupOptions?: Record<string, unknown>;
  readonly aiConfig?: Record<string, unknown> | null;
  readonly cellValueType?: string;
  readonly isMultipleCellValue?: boolean;
};

export type IntrospectViewDto = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly options?: Record<string, unknown>;
  readonly filter?: unknown;
  readonly sort?: unknown;
  readonly group?: unknown;
};

export type IntrospectTableDto = {
  readonly id: string;
  readonly name: string;
  readonly baseId?: string;
  readonly description?: string;
  readonly fields: ReadonlyArray<IntrospectFieldDto>;
  readonly views?: ReadonlyArray<IntrospectViewDto>;
};

export type IntrospectWorkflowActionDto = {
  readonly id?: string;
  readonly type: string;
  readonly name?: string;
  readonly config?: Record<string, unknown>;
};

export type IntrospectWorkflowDto = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly isActive?: boolean;
  readonly trigger?: {
    readonly id?: string;
    readonly type: string;
    readonly config?: Record<string, unknown>;
  };
  readonly actions?: ReadonlyArray<IntrospectWorkflowActionDto>;
};

export type IntrospectAuthorityTableDto = {
  readonly tableId: string;
  readonly access?: 'editor' | 'commenter' | 'viewer';
  readonly disabledActions?: ReadonlyArray<string>;
  readonly enabledViewIds?: ReadonlyArray<string>;
  readonly recordFilter?: unknown;
  readonly fieldRecordPermission?: Readonly<Record<string, unknown>>;
  readonly enabled?: boolean;
};

export type IntrospectAuthorityRoleDto = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly users?: ReadonlyArray<string>;
  readonly departments?: ReadonlyArray<string>;
  readonly tables?: ReadonlyArray<IntrospectAuthorityTableDto>;
};

export type IntrospectAuthorityMatrixDto = {
  readonly enabled: boolean;
  readonly defaultRole?: string | null;
  readonly admins?: ReadonlyArray<string>;
  readonly roles: ReadonlyArray<IntrospectAuthorityRoleDto>;
};

export type IntrospectForeignTableRef = {
  readonly baseId: string;
  readonly tableId: string;
  readonly name?: string;
  readonly readable: boolean;
  readonly fields?: ReadonlyArray<IntrospectFieldDto>;
};

export type IntrospectBaseDto = {
  readonly baseId: string;
  readonly modelName: string;
  readonly tables: ReadonlyArray<IntrospectTableDto>;
  readonly viewsByTable?: Readonly<Record<string, ReadonlyArray<IntrospectViewDto>>>;
  readonly workflows?: ReadonlyArray<IntrospectWorkflowDto>;
  readonly authorityMatrix?: IntrospectAuthorityMatrixDto;
  readonly foreignTables?: Readonly<Record<string, IntrospectForeignTableRef>>;
  readonly externalImportPath?: string;
};

export type IntrospectBaseInput = IntrospectBaseDto;

export type IntrospectedExternalStub = {
  readonly entityName: string;
  readonly foreignBaseId?: string;
  readonly foreignTableId: string;
  readonly unreadableForeignBase: boolean;
};

export type IntrospectedPreservedWorkflow = {
  readonly name: string;
  readonly workflowId: string;
  readonly reason: string;
};

export type IntrospectBaseResult = {
  readonly source: string;
  readonly bindings: DomainBindings;
  readonly diagnostics: ReadonlyArray<DomainDiagnostic>;
  readonly externalStubs: ReadonlyArray<IntrospectedExternalStub>;
  readonly preservedWorkflows: ReadonlyArray<IntrospectedPreservedWorkflow>;
  readonly entityOrder: ReadonlyArray<string>;
};

const JS_RESERVED = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'let',
  'new',
  'null',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'interface',
  'package',
  'private',
  'protected',
  'public',
  'implements',
  'await',
]);

const SYSTEM_READONLY_TYPES = new Set([
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'autoNumber',
  'button',
]);

const RICH_UI_WORKFLOW_ACTIONS = new Set([
  'getRecords',
  'aiGenerate',
  'logic',
  'condition',
  'repeat',
]);

const UNSUPPORTED_WORKFLOW_TRIGGERS = new Set([
  'webhook',
  'emailReceived',
  'connectorEvent',
  'formSubmitted',
]);

const FILTER_OP_TO_METHOD: Readonly<Record<string, string>> = {
  is: 'eq',
  isNot: 'neq',
  isGreater: 'gt',
  isGreaterEqual: 'gte',
  isLess: 'lt',
  isLessEqual: 'lte',
  contains: 'contains',
  doesNotContain: 'doesNotContain',
  isAnyOf: 'in',
  isNoneOf: 'notIn',
  isEmpty: 'isEmpty',
  isNotEmpty: 'isNotEmpty',
};

function deterministicShortHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(0, 6);
}

function splitAsciiWords(raw: string): string[] {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return spaced
    .split(/[^a-z0-9]+/i)
    .map((w) => w.trim())
    .filter(Boolean);
}

export function toPascalCase(raw: string, fallbackPrefix = 'Entity'): string {
  const words = splitAsciiWords(raw);
  if (words.length === 0) return `${fallbackPrefix}_${deterministicShortHash(raw)}`;
  let ident = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join('');
  if (/^\d/.test(ident)) ident = `${fallbackPrefix}${ident}`;
  if (JS_RESERVED.has(ident.toLowerCase())) ident = `${ident}Entity`;
  return ident;
}

export function toCamelCase(raw: string, fallbackPrefix = 'fld'): string {
  const words = splitAsciiWords(raw);
  if (words.length === 0) return `${fallbackPrefix}_${deterministicShortHash(raw)}`;
  let ident = words
    .map((w, idx) =>
      idx === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
    )
    .join('');
  if (/^\d/.test(ident)) ident = `${fallbackPrefix}_${ident}`;
  if (JS_RESERVED.has(ident)) ident = `${ident}Field`;
  return ident;
}

function allocateUniqueIdentifier(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}_${n}`)) n += 1;
  const candidate = `${base}_${n}`;
  used.add(candidate);
  return candidate;
}

function extractSelectChoices(options: Record<string, unknown> | undefined): string[] {
  const rawChoices = options?.choices;
  if (!Array.isArray(rawChoices)) return [];
  const out: string[] = [];
  for (const item of rawChoices) {
    if (typeof item === 'string' && item.length > 0) {
      out.push(item);
    } else if (
      item &&
      typeof item === 'object' &&
      'name' in item &&
      typeof item.name === 'string'
    ) {
      out.push(item.name);
    }
  }
  return out;
}

function normalizeRollupExpr(raw: string | undefined): string {
  const trimmed = (raw ?? 'countall({values})').trim();
  const normalized = trimmed === 'avg' ? 'average' : trimmed;
  if (normalized === 'avg({values})') return 'average({values})';
  return normalized.includes('(') ? normalized : `${normalized}({values})`;
}

type LinkOptionsParsed = {
  readonly foreignTableId: string;
  readonly baseId?: string;
  readonly relationship: string;
  readonly isOneWay: boolean;
  readonly symmetricFieldId?: string;
};

function parseLinkOptions(field: IntrospectFieldDto): LinkOptionsParsed | undefined {
  const opts = field.options;
  if (!opts || typeof opts.foreignTableId !== 'string') return undefined;
  return {
    foreignTableId: opts.foreignTableId,
    ...(typeof opts.baseId === 'string' ? { baseId: opts.baseId } : {}),
    relationship: typeof opts.relationship === 'string' ? opts.relationship : 'manyOne',
    isOneWay: Boolean(opts.isOneWay),
    ...(typeof opts.symmetricFieldId === 'string'
      ? { symmetricFieldId: opts.symmetricFieldId }
      : {}),
  };
}

type LookupOptionsParsed = {
  readonly linkFieldId?: string;
  readonly foreignTableId?: string;
  readonly lookupFieldId?: string;
};

function parseLookupOptions(field: IntrospectFieldDto): LookupOptionsParsed {
  const raw = field.lookupOptions ?? field.options;
  if (!raw || typeof raw !== 'object') return {};
  return {
    ...(typeof raw.linkFieldId === 'string' ? { linkFieldId: raw.linkFieldId } : {}),
    ...(typeof raw.foreignTableId === 'string' ? { foreignTableId: raw.foreignTableId } : {}),
    ...(typeof raw.lookupFieldId === 'string' ? { lookupFieldId: raw.lookupFieldId } : {}),
  };
}

type NormalizedFieldPlan = {
  readonly dto: IntrospectFieldDto;
  readonly logicalName: string;
  readonly category:
    | 'scalar'
    | 'link'
    | 'suppressedReverseLink'
    | 'formula'
    | 'lookup'
    | 'rollup'
    | 'unmanaged';
  readonly linkOpts?: LinkOptionsParsed;
  readonly inverseName?: string;
  readonly isExternalLink?: boolean;
  readonly externalTargetName?: string;
};

type ReverseLinkInfo = {
  readonly sourceTableId: string;
  readonly sourceEntityName: string;
  readonly sourceLinkLogicalName: string;
  readonly aliasLogicalName: string;
};

type NormalizedTablePlan = {
  readonly dto: IntrospectTableDto;
  readonly entityName: string;
  readonly fields: NormalizedFieldPlan[];
  readonly fieldById: Map<string, NormalizedFieldPlan>;
  readonly fieldByLogicalName: Map<string, NormalizedFieldPlan>;
  readonly views: ReadonlyArray<IntrospectViewDto>;
  readonly reverseLinkByFieldId: Map<string, ReverseLinkInfo>;
};

type ExternalTargetPlan = {
  readonly entityName: string;
  readonly foreignBaseId?: string;
  readonly foreignTableId: string;
  readonly unreadable: boolean;
  readonly displayName: string;
  readonly fields: ReadonlyArray<{
    readonly dto: IntrospectFieldDto;
    readonly logicalName: string;
  }>;
};

function isFieldLookupKind(dto: IntrospectFieldDto): boolean {
  return !dto.isConditionalLookup && Boolean(dto.isLookup || dto.type === 'lookup');
}

function isFieldUnmanagedKind(dto: IntrospectFieldDto): boolean {
  return (
    Boolean(dto.isConditionalLookup) ||
    dto.type === 'conditionalRollup' ||
    dto.type === 'conditionalLookup' ||
    SYSTEM_READONLY_TYPES.has(dto.type)
  );
}

function escapeTemplateChunk(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
}

function rewriteFormulaToTemplate(
  rawExpression: string,
  fieldById: ReadonlyMap<string, NormalizedFieldPlan>
): {
  readonly templateBody: string;
  readonly logicalExpression: string;
  readonly referencedFields: string[];
} {
  const referencedFields: string[] = [];
  const regex = /\{([^{}]+)\}/g;
  let templateBody = '';
  let logicalExpression = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null = regex.exec(rawExpression);

  while (match !== null) {
    const before = rawExpression.slice(lastIndex, match.index);
    templateBody += escapeTemplateChunk(before);
    logicalExpression += before;

    const token = match[1]!.trim();
    const resolved = fieldById.get(token);
    if (resolved) {
      templateBody += `\${f.${resolved.logicalName}}`;
      logicalExpression += `{${resolved.logicalName}}`;
      if (!referencedFields.includes(resolved.logicalName)) {
        referencedFields.push(resolved.logicalName);
      }
    } else {
      templateBody += escapeTemplateChunk(match[0]);
      logicalExpression += match[0];
    }

    lastIndex = regex.lastIndex;
    match = regex.exec(rawExpression);
  }

  const tail = rawExpression.slice(lastIndex);
  templateBody += escapeTemplateChunk(tail);
  logicalExpression += tail;
  return { templateBody, logicalExpression, referencedFields };
}

function readFormattingPrecision(options: Record<string, unknown> | undefined): unknown {
  const fmt = options?.formatting;
  if (fmt && typeof fmt === 'object' && 'precision' in fmt) {
    return fmt.precision;
  }
  return undefined;
}

type ScalarBaseResolution = {
  readonly baseExpr: string;
  readonly compiledType: TeableFieldKind;
  readonly choices?: string[];
  readonly extraPipes: string[];
  readonly forceOptional?: boolean;
};

function resolveSelectScalarBase(
  dto: IntrospectFieldDto,
  logicalName: string,
  entityName: string,
  isMulti: boolean,
  diagnostics: DomainDiagnostic[]
): ScalarBaseResolution {
  const extracted = extractSelectChoices(dto.options);
  if (extracted.length === 0) {
    diagnostics.push({
      code: 'EMPTY_SELECT_CHOICES',
      path: `${entityName}.${logicalName}`,
      message: `${dto.type} field '${dto.name}' has no choices; falling back to string schema`,
    });
    return {
      baseExpr: isMulti ? 'Schema.Array(Schema.String)' : 'Schema.String',
      compiledType: 'singleLineText',
      extraPipes: [],
    };
  }
  return {
    baseExpr: isMulti
      ? `Schema.Array(Teable.select(${JSON.stringify(extracted)}))`
      : `Teable.select(${JSON.stringify(extracted)})`,
    compiledType: isMulti ? 'multipleSelect' : 'singleSelect',
    choices: extracted,
    extraPipes: [],
  };
}

function resolveScalarBase(
  dto: IntrospectFieldDto,
  logicalName: string,
  entityName: string,
  notNull: boolean,
  diagnostics: DomainDiagnostic[]
): ScalarBaseResolution {
  switch (dto.type) {
    case 'singleLineText':
      return {
        baseExpr: notNull ? 'Schema.NonEmptyString' : 'Schema.String',
        compiledType: 'singleLineText',
        extraPipes: [],
      };
    case 'longText':
      return {
        baseExpr: 'Schema.String',
        compiledType: 'longText',
        extraPipes: ['Teable.longText'],
      };
    case 'number': {
      const precision = readFormattingPrecision(dto.options) ?? dto.options?.precision;
      return {
        baseExpr: precision === 0 ? 'Schema.Int' : 'Schema.Number',
        compiledType: 'number',
        extraPipes: [],
      };
    }
    case 'rating': {
      const max = typeof dto.options?.max === 'number' ? dto.options.max : 5;
      return {
        baseExpr: 'Schema.Number',
        compiledType: 'rating',
        extraPipes: [`Teable.rating(${max})`],
      };
    }
    case 'singleSelect':
      return resolveSelectScalarBase(dto, logicalName, entityName, false, diagnostics);
    case 'multipleSelect':
      return resolveSelectScalarBase(dto, logicalName, entityName, true, diagnostics);
    case 'checkbox':
      return {
        baseExpr: 'Schema.Boolean',
        compiledType: 'checkbox',
        extraPipes: [],
        forceOptional: true,
      };
    case 'date':
      return { baseExpr: 'Schema.DateFromString', compiledType: 'date', extraPipes: [] };
    case 'attachment':
      return {
        baseExpr: 'Schema.String',
        compiledType: 'attachment',
        extraPipes: ['Teable.attachment'],
      };
    case 'user':
      return {
        baseExpr: 'Schema.String',
        compiledType: 'user',
        extraPipes: [`Teable.user(${dto.options?.isMultiple ? 'true' : 'false'})`],
      };
    default:
      return { baseExpr: 'Schema.String', compiledType: 'singleLineText', extraPipes: [] };
  }
}

function emitScalarSchemaExpr(
  dto: IntrospectFieldDto,
  logicalName: string,
  entityName: string,
  diagnostics: DomainDiagnostic[]
): { readonly expr: string; readonly compiledType: TeableFieldKind; readonly choices?: string[] } {
  const isPrimary = Boolean(dto.isPrimary);
  const notNull = Boolean(dto.notNull || isPrimary);
  const resolved = resolveScalarBase(dto, logicalName, entityName, notNull, diagnostics);
  const pipes = [...resolved.extraPipes];

  if (isPrimary) pipes.push('Teable.primary');
  if (dto.unique) pipes.push('Teable.unique');
  if (dto.name !== logicalName) pipes.push(`Teable.label(${JSON.stringify(dto.name)})`);

  const piped =
    pipes.length > 0 ? `${resolved.baseExpr}.pipe(${pipes.join(', ')})` : resolved.baseExpr;
  const shouldWrapOptional = Boolean(resolved.forceOptional || (!notNull && !isPrimary));
  return {
    expr: shouldWrapOptional ? `Schema.optional(${piped})` : piped,
    compiledType: resolved.compiledType,
    choices: resolved.choices,
  };
}

function buildLinkOptionsLiteral(opts: {
  readonly relationship?: string;
  readonly isOneWay?: boolean;
  readonly inverseName?: string;
  readonly allowReciprocalCrossBase?: boolean;
}): string | undefined {
  const parts: string[] = [];
  if (opts.relationship && opts.relationship !== 'manyOne' && opts.relationship !== 'manyMany') {
    parts.push(`relationship: ${JSON.stringify(opts.relationship)}`);
  }
  if (opts.isOneWay !== undefined) parts.push(`isOneWay: ${opts.isOneWay ? 'true' : 'false'}`);
  if (opts.inverseName) parts.push(`inverseName: ${JSON.stringify(opts.inverseName)}`);
  if (opts.allowReciprocalCrossBase) parts.push('allowReciprocalCrossBase: true');
  return parts.length > 0 ? `{ ${parts.join(', ')} }` : undefined;
}

function pipeLabelAndOptional(call: string, labelPipe: string, optional: boolean): string {
  const piped = labelPipe ? `${call}.pipe(${labelPipe})` : call;
  return optional ? `Schema.optional(${piped})` : piped;
}

function emitExternalLinkExpr(
  field: NormalizedFieldPlan,
  link: LinkOptionsParsed,
  labelPipe: string
): string {
  const isMany = link.relationship === 'manyMany';
  const optStr = buildLinkOptionsLiteral({
    relationship: isMany ? undefined : link.relationship,
    isOneWay: link.isOneWay,
    allowReciprocalCrossBase: !link.isOneWay ? true : undefined,
    inverseName: field.inverseName,
  });
  const fnName = isMany ? 'externalRefMany' : 'externalRef';
  const target = field.externalTargetName!;
  const call = optStr ? `${fnName}(() => ${target}, ${optStr})` : `${fnName}(() => ${target})`;
  return pipeLabelAndOptional(call, labelPipe, !isMany && !field.dto.notNull);
}

function emitLinkSchemaExpr(params: {
  readonly field: NormalizedFieldPlan;
  readonly table: NormalizedTablePlan;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly entityRefName: (entityName: string) => string;
}): string {
  const { field, table, tableById, entityRefName } = params;
  const link = field.linkOpts!;
  const labelPipe =
    field.dto.name !== field.logicalName ? `Teable.label(${JSON.stringify(field.dto.name)})` : '';

  if (link.foreignTableId === table.dto.id) {
    const optStr = buildLinkOptionsLiteral({
      relationship: link.relationship,
      isOneWay: link.isOneWay ? true : undefined,
      inverseName: field.inverseName,
    });
    const call = optStr ? `Teable.selfRef(${optStr})` : 'Teable.selfRef()';
    return pipeLabelAndOptional(call, labelPipe, true);
  }

  if (field.isExternalLink && field.externalTargetName) {
    return emitExternalLinkExpr(field, link, labelPipe);
  }

  const targetPlan = tableById.get(link.foreignTableId);
  const targetVar = targetPlan ? entityRefName(targetPlan.entityName) : 'UnknownTarget';
  const isMany = link.relationship === 'manyMany';
  const optStr = buildLinkOptionsLiteral({
    relationship: isMany ? undefined : link.relationship,
    isOneWay: link.isOneWay ? true : undefined,
    inverseName: field.inverseName,
  });
  const fnName = isMany ? 'Teable.refMany' : 'Teable.ref';
  const call = optStr
    ? `${fnName}(() => ${targetVar}, ${optStr})`
    : `${fnName}(() => ${targetVar})`;
  return pipeLabelAndOptional(call, labelPipe, !isMany && !field.dto.notNull);
}

function classifyFieldCategory(
  fDto: IntrospectFieldDto,
  entityName: string,
  logicalName: string,
  diagnostics: DomainDiagnostic[]
): { readonly category: NormalizedFieldPlan['category']; readonly linkOpts?: LinkOptionsParsed } {
  if (isFieldUnmanagedKind(fDto)) {
    diagnostics.push({
      code: 'INTROSPECT_UNMANAGED_FIELD_KIND',
      path: `${entityName}.${logicalName}`,
      message: `Field '${fDto.name}' (${fDto.isConditionalLookup ? 'conditionalLookup' : fDto.type}) is preserved as read-only unmanaged metadata`,
    });
    return { category: 'unmanaged' };
  }
  if (fDto.type === 'formula') return { category: 'formula' };
  if (fDto.type === 'rollup') return { category: 'rollup' };
  if (isFieldLookupKind(fDto)) return { category: 'lookup' };
  if (fDto.type === 'link') return { category: 'link', linkOpts: parseLinkOptions(fDto) };
  return { category: 'scalar' };
}

function normalizeSingleTable(
  dto: IntrospectTableDto,
  input: IntrospectBaseInput,
  usedEntityNames: Set<string>,
  diagnostics: DomainDiagnostic[]
): NormalizedTablePlan {
  const entityName = allocateUniqueIdentifier(toPascalCase(dto.name, 'Table'), usedEntityNames);
  const usedFieldNames = new Set<string>();
  const fields: NormalizedFieldPlan[] = [];
  const fieldById = new Map<string, NormalizedFieldPlan>();
  const fieldByLogicalName = new Map<string, NormalizedFieldPlan>();

  for (const fDto of dto.fields) {
    const logicalName = allocateUniqueIdentifier(toCamelCase(fDto.name, 'fld'), usedFieldNames);
    const { category, linkOpts } = classifyFieldCategory(
      fDto,
      entityName,
      logicalName,
      diagnostics
    );
    if (fDto.aiConfig) {
      diagnostics.push({
        code: 'INTROSPECT_AI_CONFIG_PRESERVED',
        path: `${entityName}.${logicalName}`,
        message: `Preserved aiConfig metadata on '${entityName}.${logicalName}'`,
      });
    }
    const plan: NormalizedFieldPlan = { dto: fDto, logicalName, category, linkOpts };
    fields.push(plan);
    fieldById.set(fDto.id, plan);
    fieldByLogicalName.set(logicalName, plan);
  }

  return {
    dto,
    entityName,
    fields,
    fieldById,
    fieldByLogicalName,
    views: input.viewsByTable?.[dto.id] ?? dto.views ?? [],
    reverseLinkByFieldId: new Map(),
  };
}

function registerExternalTarget(params: {
  readonly input: IntrospectBaseInput;
  readonly hostEntityName: string;
  readonly fieldLogicalName: string;
  readonly linkOpts: LinkOptionsParsed;
  readonly externals: Map<string, ExternalTargetPlan>;
  readonly usedEntityNames: Set<string>;
  readonly diagnostics: DomainDiagnostic[];
}): ExternalTargetPlan {
  const {
    input,
    hostEntityName,
    fieldLogicalName,
    linkOpts,
    externals,
    usedEntityNames,
    diagnostics,
  } = params;
  const existing = externals.get(linkOpts.foreignTableId);
  if (existing) return existing;

  const foreignInfo = input.foreignTables?.[linkOpts.foreignTableId];
  const readable = Boolean(foreignInfo?.readable);
  const rawName = foreignInfo?.name ?? `External_${linkOpts.foreignTableId.slice(-6)}`;
  const entityName = allocateUniqueIdentifier(
    toPascalCase(readable ? rawName : `Ext${rawName}`, 'ExtTable'),
    usedEntityNames
  );

  if (!readable) {
    diagnostics.push({
      code: 'CROSS_BASE_LINK_UNREADABLE',
      path: `${hostEntityName}.${fieldLogicalName}`,
      message: `Foreign table '${linkOpts.foreignTableId}' (base '${linkOpts.baseId ?? foreignInfo?.baseId ?? 'unknown'}') is unreadable; degraded to ExternalRefStub '${entityName}'`,
    });
  }

  const usedExtFields = new Set<string>();
  const extFields = (readable && foreignInfo?.fields ? foreignInfo.fields : []).map((fDto) => ({
    dto: fDto,
    logicalName: allocateUniqueIdentifier(toCamelCase(fDto.name, 'fld'), usedExtFields),
  }));

  const target: ExternalTargetPlan = {
    entityName,
    foreignBaseId: linkOpts.baseId ?? foreignInfo?.baseId,
    foreignTableId: linkOpts.foreignTableId,
    unreadable: !readable,
    displayName: foreignInfo?.name ?? entityName,
    fields: extFields,
  };
  externals.set(linkOpts.foreignTableId, target);
  return target;
}

function replaceFieldPlan(
  table: NormalizedTablePlan,
  idx: number,
  next: NormalizedFieldPlan
): void {
  table.fields[idx] = next;
  table.fieldById.set(next.dto.id, next);
  table.fieldByLogicalName.set(next.logicalName, next);
}

function suppressReverseLink(
  table: NormalizedTablePlan,
  idx: number,
  field: NormalizedFieldPlan,
  foreignTable: NormalizedTablePlan,
  symField: NormalizedFieldPlan
): void {
  replaceFieldPlan(table, idx, { ...field, category: 'suppressedReverseLink' });
  table.reverseLinkByFieldId.set(field.dto.id, {
    sourceTableId: foreignTable.dto.id,
    sourceEntityName: foreignTable.entityName,
    sourceLinkLogicalName: symField.logicalName,
    aliasLogicalName: field.logicalName,
  });
}

function processSingleTableLink(params: {
  readonly input: IntrospectBaseInput;
  readonly table: NormalizedTablePlan;
  readonly idx: number;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly externals: Map<string, ExternalTargetPlan>;
  readonly usedEntityNames: Set<string>;
  readonly claimedSymPairs: Set<string>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { input, table, idx, tableById, externals, usedEntityNames, claimedSymPairs, diagnostics } =
    params;
  const f = table.fields[idx]!;
  if (f.category !== 'link' || !f.linkOpts) return;
  const link = f.linkOpts;
  if (link.foreignTableId === table.dto.id) return;

  const isCrossBase =
    (Boolean(link.baseId) && link.baseId !== input.baseId) || !tableById.has(link.foreignTableId);
  if (isCrossBase) {
    const ext = registerExternalTarget({
      input,
      hostEntityName: table.entityName,
      fieldLogicalName: f.logicalName,
      linkOpts: link,
      externals,
      usedEntityNames,
      diagnostics,
    });
    replaceFieldPlan(table, idx, {
      ...f,
      isExternalLink: true,
      externalTargetName: ext.entityName,
    });
    return;
  }

  const foreignTable = tableById.get(link.foreignTableId)!;
  const symField = link.symmetricFieldId
    ? foreignTable.fieldById.get(link.symmetricFieldId)
    : undefined;
  if (!symField || symField.category !== 'link') return;

  if (link.relationship === 'oneMany') {
    suppressReverseLink(table, idx, f, foreignTable, symField);
    return;
  }

  const isSymmetricPeer =
    (link.relationship === 'manyMany' || link.relationship === 'oneOne') && !link.isOneWay;
  if (!isSymmetricPeer) return;

  const pairKey = [f.dto.id, symField.dto.id].sort().join(':');
  if (claimedSymPairs.has(pairKey)) {
    suppressReverseLink(table, idx, f, foreignTable, symField);
    return;
  }
  claimedSymPairs.add(pairKey);
}

function isTwoWayIntraLink(f: NormalizedFieldPlan): boolean {
  return Boolean(f.category === 'link' && f.linkOpts && !f.isExternalLink && !f.linkOpts.isOneWay);
}

function countIntraLinkPairs(tables: ReadonlyArray<NormalizedTablePlan>): Map<string, number> {
  const pairCounts = new Map<string, number>();
  for (const table of tables) {
    for (const f of table.fields) {
      if (!isTwoWayIntraLink(f)) continue;
      const key = `${table.dto.id}->${f.linkOpts!.foreignTableId}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }
  }
  return pairCounts;
}

function resolveAmbiguousInverseName(
  table: NormalizedTablePlan,
  f: NormalizedFieldPlan,
  pairCounts: ReadonlyMap<string, number>,
  tableById: ReadonlyMap<string, NormalizedTablePlan>
): string | undefined {
  if (!isTwoWayIntraLink(f)) return undefined;
  const link = f.linkOpts!;
  if ((pairCounts.get(`${table.dto.id}->${link.foreignTableId}`) ?? 0) <= 1) return undefined;
  if (!link.symmetricFieldId) return undefined;
  return tableById.get(link.foreignTableId)?.fieldById.get(link.symmetricFieldId)?.logicalName;
}

function assignDeterministicInverseNames(
  tables: NormalizedTablePlan[],
  tableById: ReadonlyMap<string, NormalizedTablePlan>
): void {
  const pairCounts = countIntraLinkPairs(tables);
  for (const table of tables) {
    for (let i = 0; i < table.fields.length; i += 1) {
      const f = table.fields[i]!;
      const inverseName = resolveAmbiguousInverseName(table, f, pairCounts, tableById);
      if (inverseName) replaceFieldPlan(table, i, { ...f, inverseName });
    }
  }
}

function classifyAndNormalizeTables(
  input: IntrospectBaseInput,
  diagnostics: DomainDiagnostic[]
): {
  readonly tables: NormalizedTablePlan[];
  readonly tableById: Map<string, NormalizedTablePlan>;
  readonly externals: Map<string, ExternalTargetPlan>;
} {
  const usedEntityNames = new Set<string>();
  const tables: NormalizedTablePlan[] = [];
  const tableById = new Map<string, NormalizedTablePlan>();
  const externals = new Map<string, ExternalTargetPlan>();

  for (const dto of input.tables) {
    const plan = normalizeSingleTable(dto, input, usedEntityNames, diagnostics);
    tables.push(plan);
    tableById.set(dto.id, plan);
  }

  const claimedSymPairs = new Set<string>();
  for (const table of tables) {
    for (let i = 0; i < table.fields.length; i += 1) {
      processSingleTableLink({
        input,
        table,
        idx: i,
        tableById,
        externals,
        usedEntityNames,
        claimedSymPairs,
        diagnostics,
      });
    }
  }
  assignDeterministicInverseNames(tables, tableById);

  return { tables, tableById, externals };
}

function topologicalSortTables(
  tables: ReadonlyArray<NormalizedTablePlan>,
  tableById: ReadonlyMap<string, NormalizedTablePlan>
): NormalizedTablePlan[] {
  const deps = new Map<string, Set<string>>();
  for (const t of tables) {
    const s = new Set<string>();
    for (const f of t.fields) {
      if (
        f.category === 'link' &&
        f.linkOpts &&
        !f.isExternalLink &&
        f.linkOpts.foreignTableId !== t.dto.id &&
        tableById.has(f.linkOpts.foreignTableId)
      ) {
        s.add(f.linkOpts.foreignTableId);
      }
    }
    deps.set(t.dto.id, s);
  }

  const ordered: NormalizedTablePlan[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (tableId: string) => {
    if (visited.has(tableId) || visiting.has(tableId)) return;
    visiting.add(tableId);
    for (const depId of deps.get(tableId) ?? []) visit(depId);
    visiting.delete(tableId);
    visited.add(tableId);
    const plan = tableById.get(tableId);
    if (plan) ordered.push(plan);
  };

  for (const t of tables) visit(t.dto.id);
  return ordered;
}

type ComputedNode = {
  readonly key: string;
  readonly table: NormalizedTablePlan;
  readonly field: NormalizedFieldPlan;
  readonly renderExpr: (currentVarByEntity: ReadonlyMap<string, string>) => string;
  readonly deps: ReadonlyArray<string>;
  readonly logicalFormulaExpr?: string;
  readonly rollupExpr?: string;
  readonly lookupTarget?: string;
};

function buildFormulaComputedNode(
  table: NormalizedTablePlan,
  field: NormalizedFieldPlan,
  computedKeys: ReadonlySet<string>
): ComputedNode {
  const rawExpr =
    typeof field.dto.options?.expression === 'string' ? field.dto.options.expression : '""';
  const rewritten = rewriteFormulaToTemplate(rawExpr, table.fieldById);
  const deps = rewritten.referencedFields
    .map((refName) => `${table.entityName}.${refName}`)
    .filter((k) => computedKeys.has(k));

  const precision = readFormattingPrecision(field.dto.options);
  let code = `Teable.expr\`${rewritten.templateBody}\``;
  if (typeof precision === 'number') code = `Teable.withPrecision(${code}, ${precision})`;
  if (field.dto.name !== field.logicalName) {
    code = `${code}.label(${JSON.stringify(field.dto.name)})`;
  }

  return {
    key: `${table.entityName}.${field.logicalName}`,
    table,
    field,
    renderExpr: () => code,
    deps,
    logicalFormulaExpr: rewritten.logicalExpression,
  };
}

type ResolvedRelationTarget = {
  readonly targetEntityName: string;
  readonly targetFieldLogical: string;
  readonly buildRefExpr: (currentVarByEntity: ReadonlyMap<string, string>) => string;
};

function resolveForwardLookupTarget(params: {
  readonly forwardLink: NormalizedFieldPlan;
  readonly lOpts: LookupOptionsParsed;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly externals: ReadonlyMap<string, ExternalTargetPlan>;
}): ResolvedRelationTarget | undefined {
  const { forwardLink, lOpts, tableById, externals } = params;
  const targetTid = lOpts.foreignTableId ?? forwardLink.linkOpts!.foreignTableId;
  const localTarget = tableById.get(targetTid);
  if (localTarget) {
    const targetField = lOpts.lookupFieldId
      ? localTarget.fieldById.get(lOpts.lookupFieldId)
      : undefined;
    if (!targetField) return undefined;
    return {
      targetEntityName: localTarget.entityName,
      targetFieldLogical: targetField.logicalName,
      buildRefExpr: (varMap) =>
        `e.via(${JSON.stringify(forwardLink.logicalName)}, ${varMap.get(localTarget.entityName) ?? localTarget.entityName}).${targetField.logicalName}`,
    };
  }

  const extTarget = externals.get(targetTid);
  if (!extTarget) return undefined;
  const extField = lOpts.lookupFieldId
    ? extTarget.fields.find((ef) => ef.dto.id === lOpts.lookupFieldId)
    : undefined;
  const logical = extField?.logicalName ?? 'title';
  return {
    targetEntityName: extTarget.entityName,
    targetFieldLogical: logical,
    buildRefExpr: () =>
      `e.via(${JSON.stringify(forwardLink.logicalName)}, ${extTarget.entityName}).${logical}`,
  };
}

function resolveLookupRelationTarget(params: {
  readonly table: NormalizedTablePlan;
  readonly lOpts: LookupOptionsParsed;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly externals: ReadonlyMap<string, ExternalTargetPlan>;
}): ResolvedRelationTarget | undefined {
  const { table, lOpts, tableById, externals } = params;
  if (!lOpts.linkFieldId) return undefined;

  const reverseLink = table.reverseLinkByFieldId.get(lOpts.linkFieldId);
  if (reverseLink) {
    const targetField = lOpts.lookupFieldId
      ? tableById.get(reverseLink.sourceTableId)?.fieldById.get(lOpts.lookupFieldId)
      : undefined;
    if (!targetField) return undefined;
    return {
      targetEntityName: reverseLink.sourceEntityName,
      targetFieldLogical: targetField.logicalName,
      buildRefExpr: (varMap) =>
        `e.from(${varMap.get(reverseLink.sourceEntityName) ?? reverseLink.sourceEntityName}, ${JSON.stringify(reverseLink.sourceLinkLogicalName)}).${targetField.logicalName}`,
    };
  }

  const forwardLink = table.fieldById.get(lOpts.linkFieldId);
  if (!forwardLink || forwardLink.category !== 'link' || !forwardLink.linkOpts) return undefined;
  return resolveForwardLookupTarget({ forwardLink, lOpts, tableById, externals });
}

function buildRelationComputedNode(params: {
  readonly table: NormalizedTablePlan;
  readonly field: NormalizedFieldPlan;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly externals: ReadonlyMap<string, ExternalTargetPlan>;
  readonly computedKeys: ReadonlySet<string>;
  readonly diagnostics: DomainDiagnostic[];
}): ComputedNode | undefined {
  const { table, field, tableById, externals, computedKeys, diagnostics } = params;
  const lOpts = parseLookupOptions(field.dto);
  const resolved = resolveLookupRelationTarget({ table, lOpts, tableById, externals });

  if (!resolved) {
    diagnostics.push({
      code: 'INTROSPECT_UNRESOLVED_COMPUTED_REF',
      path: `${table.entityName}.${field.logicalName}`,
      message: `Could not resolve ${field.category} relation reference (linkFieldId=${lOpts.linkFieldId ?? 'none'}, lookupFieldId=${lOpts.lookupFieldId ?? 'none'})`,
    });
    return undefined;
  }

  const depKey = `${resolved.targetEntityName}.${resolved.targetFieldLogical}`;
  const deps = computedKeys.has(depKey) ? [depKey] : [];
  const rollupExpr =
    field.category === 'rollup'
      ? normalizeRollupExpr(
          typeof field.dto.options?.expression === 'string'
            ? field.dto.options.expression
            : undefined
        )
      : undefined;
  const labelSuffix =
    field.dto.name !== field.logicalName ? `.label(${JSON.stringify(field.dto.name)})` : '';

  return {
    key: `${table.entityName}.${field.logicalName}`,
    table,
    field,
    renderExpr: (varMap) => {
      const refExpr = resolved.buildRefExpr(varMap);
      const base =
        field.category === 'rollup'
          ? `Teable.rollup(${refExpr}, ${JSON.stringify(rollupExpr)})`
          : `Teable.lookup(${refExpr})`;
      return `${base}${labelSuffix}`;
    },
    deps,
    rollupExpr,
    lookupTarget: depKey,
  };
}

function collectComputedKeySet(tables: ReadonlyArray<NormalizedTablePlan>): Set<string> {
  const keys = new Set<string>();
  for (const t of tables) {
    for (const f of t.fields) {
      if (f.category === 'formula' || f.category === 'lookup' || f.category === 'rollup') {
        keys.add(`${t.entityName}.${f.logicalName}`);
      }
    }
  }
  return keys;
}

function buildComputedNodes(
  tables: ReadonlyArray<NormalizedTablePlan>,
  tableById: ReadonlyMap<string, NormalizedTablePlan>,
  externals: ReadonlyMap<string, ExternalTargetPlan>,
  diagnostics: DomainDiagnostic[]
): ComputedNode[] {
  const computedKeys = collectComputedKeySet(tables);
  const nodes: ComputedNode[] = [];

  for (const table of tables) {
    for (const field of table.fields) {
      if (field.category === 'formula') {
        nodes.push(buildFormulaComputedNode(table, field, computedKeys));
      } else if (field.category === 'lookup' || field.category === 'rollup') {
        const node = buildRelationComputedNode({
          table,
          field,
          tableById,
          externals,
          computedKeys,
          diagnostics,
        });
        if (node) nodes.push(node);
      }
    }
  }
  return nodes;
}

function partitionComputedWaves(nodes: ReadonlyArray<ComputedNode>): ComputedNode[][] {
  const nodeByKey = new Map(nodes.map((n) => [n.key, n] as const));
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  const computeDepth = (key: string): number => {
    const cached = depthMemo.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    let maxDep = -1;
    for (const dep of nodeByKey.get(key)?.deps ?? []) {
      if (nodeByKey.has(dep)) maxDep = Math.max(maxDep, computeDepth(dep));
    }
    visiting.delete(key);
    const depth = maxDep + 1;
    depthMemo.set(key, depth);
    return depth;
  };

  const waves: ComputedNode[][] = [];
  for (const node of nodes) {
    const depth = computeDepth(node.key);
    while (waves.length <= depth) waves.push([]);
    waves[depth]!.push(node);
  }
  return waves;
}

function normalizeViewType(rawType: string): TeableViewKind | undefined {
  return rawType === 'grid' ||
    rawType === 'kanban' ||
    rawType === 'calendar' ||
    rawType === 'gallery' ||
    rawType === 'form'
    ? rawType
    : undefined;
}

function emitSingleViewLine(v: IntrospectViewDto, table: NormalizedTablePlan): string | undefined {
  const vType = normalizeViewType(v.type);
  if (!vType) return undefined;
  if (vType !== 'kanban') return `    ${JSON.stringify(v.name)}: Teable.view.${vType}(),`;
  const stackId = typeof v.options?.stackFieldId === 'string' ? v.options.stackFieldId : undefined;
  const stackField = stackId ? table.fieldById.get(stackId) : undefined;
  return `    ${JSON.stringify(v.name)}: Teable.view.kanban(${stackField ? `f.${stackField.logicalName}` : ''}),`;
}

function emitViewsBlock(table: NormalizedTablePlan): {
  readonly code?: string;
  readonly viewBindings: Record<string, string>;
} {
  const viewBindings: Record<string, string> = {};
  const lines: string[] = [];

  for (const v of table.views) {
    const line = emitSingleViewLine(v, table);
    if (!line) continue;
    viewBindings[v.name] = v.id;
    if (v.type === 'grid' && v.name.toLowerCase() === 'grid') viewBindings.Grid = v.id;
    lines.push(line);
  }

  if (!viewBindings.Grid) {
    const firstGrid = table.views.find((v) => v.type === 'grid');
    viewBindings.Grid = firstGrid?.id ?? `viw_${table.dto.id}_grid`;
  }

  return lines.length > 0
    ? { code: `views: (f) => ({\n${lines.join('\n')}\n  })`, viewBindings }
    : { viewBindings };
}

function decompileFilterLeaf(
  item: Record<string, unknown>,
  table: NormalizedTablePlan
): string | undefined {
  const fieldId = typeof item.fieldId === 'string' ? item.fieldId : undefined;
  const op = typeof item.operator === 'string' ? item.operator : undefined;
  const method = op ? FILTER_OP_TO_METHOD[op] : undefined;
  const field = fieldId ? table.fieldById.get(fieldId) : undefined;
  if (!field || !method) return undefined;
  return method === 'isEmpty' || method === 'isNotEmpty'
    ? `f.${field.logicalName}.${method}()`
    : `f.${field.logicalName}.${method}(${JSON.stringify(item.value ?? null)})`;
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decompileFilterPredicates(
  filter: unknown,
  table: NormalizedTablePlan,
  workflowName: string,
  diagnostics: DomainDiagnostic[]
): { readonly predicates: string[]; readonly conjunction: 'and' | 'or' } {
  const fObj = isPlainObjectRecord(filter) ? filter : undefined;
  if (!fObj || !Array.isArray(fObj.filterSet)) return { predicates: [], conjunction: 'and' };

  const predicates: string[] = [];
  for (const item of fObj.filterSet) {
    if (!isPlainObjectRecord(item)) continue;
    if (Array.isArray(item.filterSet)) {
      diagnostics.push({
        code: 'INTROSPECT_WORKFLOW_COMPLEX_FILTER',
        path: `Workflow.${workflowName}`,
        message: `Nested filter group in workflow '${workflowName}' cannot be flattened losslessly`,
      });
      continue;
    }
    const expr = decompileFilterLeaf(item, table);
    if (expr) predicates.push(expr);
  }

  return { predicates, conjunction: fObj.conjunction === 'or' ? 'or' : 'and' };
}

function unwrapResolvableValue(raw: unknown): unknown {
  if (!isPlainObjectRecord(raw)) return raw;
  if (!raw.resolvable) return raw;
  if (raw.type === 'literal') return raw.value;
  if (raw.type === 'array' && Array.isArray(raw.nodes)) {
    return raw.nodes.map((n) => String(unwrapResolvableValue(n) ?? '')).join('');
  }
  if (raw.type === 'fact') {
    const pathStr = typeof raw.path === 'string' ? raw.path : 'fact';
    return `{{${pathStr}}}`;
  }
  return raw;
}

function emitRecordUpdatedEventDecl(
  evVar: string,
  triggerTable: NormalizedTablePlan,
  config: Record<string, unknown> | undefined
): string {
  const watchIds = Array.isArray(config?.watchFieldIds)
    ? config.watchFieldIds.filter((id): id is string => typeof id === 'string' && id !== 'all')
    : [];
  const watchExprs = watchIds
    .map((id) => triggerTable.fieldById.get(id)?.logicalName)
    .filter((n): n is string => Boolean(n))
    .map((n) => `f.${n}`);
  const opts = watchExprs.length > 0 ? `, { watch: (f) => [${watchExprs.join(', ')}] }` : '';
  return `export const ${evVar} = Teable.Event.recordUpdated(${JSON.stringify(evVar)}, ${triggerTable.entityName}${opts});`;
}

function emitButtonClickEventDecl(
  wf: IntrospectWorkflowDto,
  evVar: string,
  triggerTable: NormalizedTablePlan,
  diagnostics: DomainDiagnostic[],
  lines: string[]
): string {
  const btnId =
    typeof wf.trigger?.config?.fieldId === 'string' ? wf.trigger.config.fieldId : undefined;
  const btnField = btnId ? triggerTable.fieldById.get(btnId)?.logicalName : undefined;
  diagnostics.push({
    code: 'INTROSPECT_BUTTON_CLICK_TRIGGER',
    path: `Workflow.${wf.name}`,
    message: `Decompiled buttonClick trigger on '${triggerTable.entityName}${btnField ? `.${btnField}` : ''}'`,
  });
  lines.push(
    `// triggerKind: buttonClick${btnField ? ` (field: ${triggerTable.entityName}.${btnField})` : ''}`
  );
  return `export const ${evVar} = Teable.Event.domain(${JSON.stringify(evVar)}, ${triggerTable.entityName});`;
}

function emitWorkflowEventDecl(params: {
  readonly wf: IntrospectWorkflowDto;
  readonly evVar: string;
  readonly triggerTable: NormalizedTablePlan | undefined;
  readonly diagnostics: DomainDiagnostic[];
  readonly lines: string[];
}): string | undefined {
  const { wf, evVar, triggerTable, diagnostics, lines } = params;
  const trigger = wf.trigger!;

  if (trigger.type === 'scheduledTime') {
    const timing = trigger.config?.timing ?? {
      type: 'days',
      interval: 1,
      triggerTime: { hour: 9, minute: 0 },
    };
    const tz = typeof trigger.config?.tz === 'string' ? trigger.config.tz : 'UTC';
    return `export const ${evVar} = Teable.Event.scheduled(${JSON.stringify(evVar)}, { timing: ${JSON.stringify(timing)}, timezone: ${JSON.stringify(tz)} });`;
  }
  if (!triggerTable) return undefined;

  if (trigger.type === 'recordCreated') {
    const filt = decompileFilterPredicates(
      trigger.config?.filter,
      triggerTable,
      wf.name,
      diagnostics
    );
    const conj = filt.conjunction === 'or' ? ", conjunction: 'or'" : '';
    const opts =
      filt.predicates.length > 0
        ? `, { filter: (f) => [${filt.predicates.join(', ')}]${conj} }`
        : '';
    return `export const ${evVar} = Teable.Event.recordCreated(${JSON.stringify(evVar)}, ${triggerTable.entityName}${opts});`;
  }
  if (trigger.type === 'recordUpdated') {
    return emitRecordUpdatedEventDecl(evVar, triggerTable, trigger.config);
  }
  if (trigger.type === 'recordMatchesConditions') {
    const filt = decompileFilterPredicates(
      trigger.config?.filter,
      triggerTable,
      wf.name,
      diagnostics
    );
    const conjOpt = filt.conjunction === 'or' ? `, { conjunction: 'or' }` : '';
    return `export const ${evVar} = Teable.Event.recordMatches(${JSON.stringify(evVar)}, ${triggerTable.entityName}, (f) => [${filt.predicates.join(', ')}]${conjOpt});`;
  }
  if (trigger.type === 'buttonClick') {
    return emitButtonClickEventDecl(wf, evVar, triggerTable, diagnostics, lines);
  }
  return undefined;
}

function emitSendEmailStep(cfg: Record<string, unknown>, wfName: string): string {
  const to = unwrapResolvableValue(cfg.to);
  const subject = unwrapResolvableValue(cfg.subject) ?? wfName;
  const body = unwrapResolvableValue(cfg.body);
  const parts: string[] = [];
  if (to !== undefined) parts.push(`to: ${JSON.stringify(String(to))}`);
  parts.push(`subject: ${JSON.stringify(String(subject))}`);
  if (body !== undefined) parts.push(`body: ${JSON.stringify(String(body))}`);
  return `Teable.Workflow.sendEmail({ ${parts.join(', ')} })`;
}

function emitRecordMutationStep(
  actionType: 'createRecord' | 'updateRecord',
  cfg: Record<string, unknown>,
  tableById: ReadonlyMap<string, NormalizedTablePlan>
): string | undefined {
  const targetTable = typeof cfg.tableId === 'string' ? tableById.get(cfg.tableId) : undefined;
  if (!targetTable) return undefined;
  const rawFields = isPlainObjectRecord(cfg.fields) ? cfg.fields : {};
  const mapped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawFields)) {
    mapped[targetTable.fieldById.get(k)?.logicalName ?? k] = unwrapResolvableValue(v);
  }
  return `Teable.Workflow.${actionType}(${targetTable.entityName}, ${JSON.stringify(mapped)})`;
}

function emitWorkflowActionStep(
  action: IntrospectWorkflowActionDto,
  wfName: string,
  tableById: ReadonlyMap<string, NormalizedTablePlan>
): string | undefined {
  const cfg = action.config ?? {};
  if (action.type === 'sendEmail') return emitSendEmailStep(cfg, wfName);
  if (action.type === 'createRecord' || action.type === 'updateRecord') {
    return emitRecordMutationStep(action.type, cfg, tableById);
  }
  if (action.type === 'httpRequest') {
    const url = String(unwrapResolvableValue(cfg.url) ?? '');
    const method = typeof cfg.method === 'string' ? cfg.method : undefined;
    return `Teable.Workflow.httpRequest({ url: ${JSON.stringify(url)}${method ? `, method: ${JSON.stringify(method)}` : ''} })`;
  }
  if (action.type === 'script') {
    return `Teable.Workflow.script(${JSON.stringify(typeof cfg.code === 'string' ? cfg.code : '')})`;
  }
  return undefined;
}

function checkPreservedWorkflowReason(wf: IntrospectWorkflowDto):
  | {
      readonly code: string;
      readonly reason: string;
      readonly comment: string;
    }
  | undefined {
  if (!wf.trigger) {
    return {
      code: 'INTROSPECT_PRESERVED_WORKFLOW',
      reason: 'Missing trigger',
      comment: `// Preserved UI workflow '${wf.name}' (id: ${wf.id}, missing trigger)`,
    };
  }
  const richAction = (wf.actions ?? []).find((a) => RICH_UI_WORKFLOW_ACTIONS.has(a.type));
  if (richAction) {
    return {
      code: 'INTROSPECT_PRESERVED_WORKFLOW',
      reason: `Contains rich UI action '${richAction.type}'`,
      comment: `// Preserved UI workflow '${wf.name}' (id: ${wf.id}, action: ${richAction.type})`,
    };
  }
  if (UNSUPPORTED_WORKFLOW_TRIGGERS.has(wf.trigger.type)) {
    return {
      code: 'INTROSPECT_UNSUPPORTED_TRIGGER',
      reason: `Unsupported trigger '${wf.trigger.type}'`,
      comment: `// Preserved UI workflow '${wf.name}' (id: ${wf.id}, trigger: ${wf.trigger.type})`,
    };
  }
  return undefined;
}

function emitSingleWorkflowEntry(params: {
  readonly wf: IntrospectWorkflowDto;
  readonly usedWfVars: Set<string>;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly diagnostics: DomainDiagnostic[];
  readonly workflowBindings: Record<string, string>;
  readonly preservedWorkflows: IntrospectedPreservedWorkflow[];
  readonly lines: string[];
  readonly eventVarNames: string[];
  readonly workflowVarNames: string[];
}): void {
  const {
    wf,
    usedWfVars,
    tableById,
    diagnostics,
    workflowBindings,
    preservedWorkflows,
    lines,
    eventVarNames,
    workflowVarNames,
  } = params;
  const wfVar = allocateUniqueIdentifier(toPascalCase(wf.name, 'Workflow'), usedWfVars);
  const preserved = checkPreservedWorkflowReason(wf);
  if (preserved) {
    preservedWorkflows.push({ name: wf.name, workflowId: wf.id, reason: preserved.reason });
    workflowBindings[wf.name] = wf.id;
    diagnostics.push({
      code: preserved.code,
      path: `Workflow.${wf.name}`,
      message: `Preserved workflow '${wf.name}' (${wf.id}): ${preserved.reason}`,
    });
    lines.push(preserved.comment);
    return;
  }

  const triggerTableId =
    typeof wf.trigger?.config?.tableId === 'string' ? wf.trigger.config.tableId : undefined;
  const evVar = `${wfVar}Event`;
  const eventDecl = emitWorkflowEventDecl({
    wf,
    evVar,
    triggerTable: triggerTableId ? tableById.get(triggerTableId) : undefined,
    diagnostics,
    lines,
  });

  if (!eventDecl) {
    preservedWorkflows.push({
      name: wf.name,
      workflowId: wf.id,
      reason: `Unresolved trigger target table (${triggerTableId ?? 'none'})`,
    });
    workflowBindings[wf.name] = wf.id;
    return;
  }

  const stepExprs = (wf.actions ?? [])
    .map((a) => emitWorkflowActionStep(a, wf.name, tableById))
    .filter((s): s is string => Boolean(s));
  const activeOpt =
    wf.isActive !== undefined ? `, { active: ${wf.isActive ? 'true' : 'false'} }` : '';
  lines.push(eventDecl);
  lines.push(
    `export const ${wfVar} = Teable.Workflow.on(${JSON.stringify(wf.name)}, ${evVar}, [${stepExprs.join(', ')}]${activeOpt});`
  );
  eventVarNames.push(evVar);
  workflowVarNames.push(wfVar);
  workflowBindings[wf.name] = wf.id;
}

function emitWorkflowsSection(params: {
  readonly workflows: ReadonlyArray<IntrospectWorkflowDto> | undefined;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly diagnostics: DomainDiagnostic[];
  readonly workflowBindings: Record<string, string>;
  readonly preservedWorkflows: IntrospectedPreservedWorkflow[];
}): {
  readonly lines: string[];
  readonly eventVarNames: string[];
  readonly workflowVarNames: string[];
} {
  const lines: string[] = [];
  const eventVarNames: string[] = [];
  const workflowVarNames: string[] = [];
  const usedWfVars = new Set<string>();

  for (const wf of params.workflows ?? []) {
    emitSingleWorkflowEntry({
      wf,
      usedWfVars,
      tableById: params.tableById,
      diagnostics: params.diagnostics,
      workflowBindings: params.workflowBindings,
      preservedWorkflows: params.preservedWorkflows,
      lines,
      eventVarNames,
      workflowVarNames,
    });
  }
  return { lines, eventVarNames, workflowVarNames };
}

type AuthorityEmissionResult = {
  readonly lines: string[];
  readonly needsEffectImport: boolean;
  readonly hasAuthorityMatrix: boolean;
  readonly queryMiddlewareByEntity: Map<string, string[]>;
  readonly commandMiddlewareByEntity: Map<string, string[]>;
  readonly roleBindings: Record<string, string>;
};

function appendMiddlewareForEntity(
  map: Map<string, string[]>,
  entityName: string,
  mwVar: string
): void {
  const list = map.get(entityName) ?? [];
  list.push(mwVar);
  map.set(entityName, list);
}

function buildRoleGrantLines(params: {
  readonly tbl: IntrospectAuthorityTableDto;
  readonly target: NormalizedTablePlan;
  readonly mwVar: string;
  readonly queryMiddlewareByEntity: Map<string, string[]>;
  readonly commandMiddlewareByEntity: Map<string, string[]>;
}): string[] {
  const { tbl, target, mwVar, queryMiddlewareByEntity, commandMiddlewareByEntity } = params;
  const access = tbl.access ?? 'viewer';
  const deny = tbl.disabledActions ?? [];
  const isEnabled = tbl.enabled !== false;

  if (isEnabled && !deny.includes('record|read')) {
    appendMiddlewareForEntity(queryMiddlewareByEntity, target.entityName, mwVar);
  }
  if (
    isEnabled &&
    access === 'editor' &&
    !deny.includes('record|create') &&
    !deny.includes('record|update')
  ) {
    appendMiddlewareForEntity(commandMiddlewareByEntity, target.entityName, mwVar);
  }

  const specParts: string[] = [`access: ${JSON.stringify(access)}`];
  if (deny.length > 0) specParts.push(`deny: ${JSON.stringify(deny)}`);
  if (tbl.enabledViewIds?.length) {
    const viewNames = tbl.enabledViewIds
      .map((vid) => target.views.find((v) => v.id === vid)?.name)
      .filter((n): n is string => Boolean(n));
    if (viewNames.length > 0) specParts.push(`views: ${JSON.stringify(viewNames)}`);
  }
  if (!isEnabled) specParts.push('enabled: false');

  const lines: string[] = [];
  if (tbl.recordFilter) {
    lines.push(
      `      // Preserved AuthorityMatrix recordFilter on ${target.entityName}: ${JSON.stringify(tbl.recordFilter)}`
    );
  }
  if (tbl.fieldRecordPermission && Object.keys(tbl.fieldRecordPermission).length > 0) {
    lines.push(
      `      // Preserved AuthorityMatrix fieldRecordPermission on ${target.entityName}: ${JSON.stringify(tbl.fieldRecordPermission)}`
    );
  }
  lines.push(`      yield* ctx.grant(${target.entityName}, { ${specParts.join(', ')} });`);
  return lines;
}

function emitSingleAuthorityRole(params: {
  readonly role: IntrospectAuthorityRoleDto;
  readonly varName: string;
  readonly mwVar: string;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly queryMiddlewareByEntity: Map<string, string[]>;
  readonly commandMiddlewareByEntity: Map<string, string[]>;
}): string[] {
  const { role, varName, mwVar, tableById, queryMiddlewareByEntity, commandMiddlewareByEntity } =
    params;
  const grantLines: string[] = [];
  for (const tbl of role.tables ?? []) {
    const target = tableById.get(tbl.tableId);
    if (!target) continue;
    grantLines.push(
      ...buildRoleGrantLines({
        tbl,
        target,
        mwVar,
        queryMiddlewareByEntity,
        commandMiddlewareByEntity,
      })
    );
  }

  const lines: string[] = [
    `export const ${mwVar} = Teable.Middleware.role(${JSON.stringify(mwVar)}, [${JSON.stringify(role.name)}]);`,
    `export const ${varName} = Teable.Authority.role(${JSON.stringify(role.name)}, {`,
  ];
  if (role.description) lines.push(`  description: ${JSON.stringify(role.description)},`);
  if (role.users?.length) lines.push(`  users: ${JSON.stringify(role.users)},`);
  if (role.departments?.length) lines.push(`  departments: ${JSON.stringify(role.departments)},`);
  lines.push('  run: (ctx) =>');
  lines.push('    Effect.gen(function* () {');
  lines.push(...(grantLines.length > 0 ? grantLines : ['      yield* Effect.void;']));
  lines.push('    }),');
  lines.push('});');
  return lines;
}

function emitAuthoritySection(
  authority: IntrospectAuthorityMatrixDto | undefined,
  tableById: ReadonlyMap<string, NormalizedTablePlan>
): AuthorityEmissionResult {
  const queryMiddlewareByEntity = new Map<string, string[]>();
  const commandMiddlewareByEntity = new Map<string, string[]>();
  const roleBindings: Record<string, string> = {};
  const enabledRoles = (authority?.enabled ? authority.roles : []).filter(
    (r) => r.enabled !== false
  );

  if (enabledRoles.length === 0) {
    return {
      lines: [],
      needsEffectImport: false,
      hasAuthorityMatrix: false,
      queryMiddlewareByEntity,
      commandMiddlewareByEntity,
      roleBindings,
    };
  }

  const lines: string[] = [];
  const usedRoleVars = new Set<string>();
  const emittedRoleVars: string[] = [];

  for (const role of enabledRoles) {
    const varName = allocateUniqueIdentifier(
      `${toPascalCase(role.name, 'Role')}Role`,
      usedRoleVars
    );
    const mwVar = allocateUniqueIdentifier(
      `Require${toPascalCase(role.name, 'Role')}`,
      usedRoleVars
    );
    roleBindings[role.name] = role.id;
    emittedRoleVars.push(varName);
    lines.push(
      ...emitSingleAuthorityRole({
        role,
        varName,
        mwVar,
        tableById,
        queryMiddlewareByEntity,
        commandMiddlewareByEntity,
      })
    );
  }

  const matrixParts: string[] = ['  enabled: true,'];
  if (authority?.defaultRole !== undefined) {
    matrixParts.push(`  defaultRole: ${JSON.stringify(authority.defaultRole)},`);
  }
  if (authority?.admins?.length) matrixParts.push(`  admins: ${JSON.stringify(authority.admins)},`);
  matrixParts.push(`  roles: [${emittedRoleVars.join(', ')}],`);
  lines.push(
    `export const authorityMatrix = Teable.Authority.matrix({\n${matrixParts.join('\n')}\n});`
  );

  return {
    lines,
    needsEffectImport: true,
    hasAuthorityMatrix: true,
    queryMiddlewareByEntity,
    commandMiddlewareByEntity,
    roleBindings,
  };
}

function emitSingleExternalDecl(
  ext: ExternalTargetPlan,
  diagnostics: DomainDiagnostic[]
): string[] {
  if (ext.unreadable) {
    return [
      `export const ${ext.entityName} = ExternalRefStub(${JSON.stringify(ext.entityName)}, {`,
      ...(ext.foreignBaseId ? [`  foreignBaseId: ${JSON.stringify(ext.foreignBaseId)},`] : []),
      `  foreignTableId: ${JSON.stringify(ext.foreignTableId)},`,
      `  displayName: ${JSON.stringify(ext.displayName)},`,
      '  unreadableForeignBase: true,',
      '});',
      '',
    ];
  }

  const fieldLines = ext.fields
    .filter(
      (f) =>
        !isFieldUnmanagedKind(f.dto) &&
        f.dto.type !== 'formula' &&
        f.dto.type !== 'rollup' &&
        f.dto.type !== 'link'
    )
    .map((f) => {
      const emitted = emitScalarSchemaExpr(f.dto, f.logicalName, ext.entityName, diagnostics);
      return `    ${f.logicalName}: ${emitted.expr},`;
    });

  if (fieldLines.length === 0) {
    fieldLines.push('    title: Schema.NonEmptyString.pipe(Teable.primary),');
  }

  return [
    `export const ${ext.entityName} = ExternalEntity(${JSON.stringify(ext.entityName)}, {`,
    `  from: ${JSON.stringify(`@base/${ext.foreignBaseId ?? 'external'}`)},`,
    `  displayName: ${JSON.stringify(ext.displayName)},`,
    ...(ext.foreignBaseId ? [`  foreignBaseId: ${JSON.stringify(ext.foreignBaseId)},`] : []),
    `  foreignTableId: ${JSON.stringify(ext.foreignTableId)},`,
    '  fields: {',
    ...fieldLines,
    '  },',
    '});',
    '',
  ];
}

function appendBaseEntityField(params: {
  readonly f: NormalizedFieldPlan;
  readonly table: NormalizedTablePlan;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly entityBaseVar: (entityName: string) => string;
  readonly diagnostics: DomainDiagnostic[];
  readonly fieldLines: string[];
  readonly fieldIdMap: Record<string, string>;
  readonly fieldMetaMap: Record<string, EntityBinding['fieldMeta'][string]>;
}): string | undefined {
  const { f, table, tableById, entityBaseVar, diagnostics, fieldLines, fieldIdMap, fieldMetaMap } =
    params;
  if (
    f.category === 'suppressedReverseLink' ||
    f.category === 'formula' ||
    f.category === 'lookup' ||
    f.category === 'rollup'
  ) {
    return undefined;
  }
  if (f.category === 'unmanaged') {
    const kind = f.dto.isConditionalLookup ? 'conditionalLookup' : f.dto.type;
    fieldLines.push(
      `    // @teable-unmanaged-field ${f.logicalName} (${kind}, id: ${f.dto.id}, label: ${JSON.stringify(f.dto.name)})`
    );
    return undefined;
  }
  if (f.dto.aiConfig) {
    fieldLines.push(`    // @teable-ai-config ${f.logicalName}: ${JSON.stringify(f.dto.aiConfig)}`);
  }
  if (f.category === 'link' && f.linkOpts) {
    const expr = emitLinkSchemaExpr({ field: f, table, tableById, entityRefName: entityBaseVar });
    fieldLines.push(`    ${f.logicalName}: ${expr},`);
    fieldIdMap[f.logicalName] = f.dto.id;
    fieldMetaMap[f.logicalName] = { type: 'link', displayName: f.dto.name };
  } else {
    const scalar = emitScalarSchemaExpr(f.dto, f.logicalName, table.entityName, diagnostics);
    fieldLines.push(`    ${f.logicalName}: ${scalar.expr},`);
    fieldIdMap[f.logicalName] = f.dto.id;
    fieldMetaMap[f.logicalName] = {
      type: scalar.compiledType,
      ...(scalar.choices ? { choices: scalar.choices } : {}),
      displayName: f.dto.name,
    };
  }
  return f.dto.isPrimary ? f.dto.id : undefined;
}

function emitBaseEntityDeclaration(params: {
  readonly table: NormalizedTablePlan;
  readonly varName: string;
  readonly isExportedDirectly: boolean;
  readonly tableById: ReadonlyMap<string, NormalizedTablePlan>;
  readonly entityBaseVar: (entityName: string) => string;
  readonly diagnostics: DomainDiagnostic[];
}): { readonly code: string; readonly binding: EntityBinding } {
  const { table, varName, isExportedDirectly, tableById, entityBaseVar, diagnostics } = params;
  const fieldIdMap: Record<string, string> = {};
  const fieldMetaMap: Record<string, EntityBinding['fieldMeta'][string]> = {};
  const fieldLines: string[] = [];
  let primaryFieldId = '';

  for (const f of table.fields) {
    const primaryHit = appendBaseEntityField({
      f,
      table,
      tableById,
      entityBaseVar,
      diagnostics,
      fieldLines,
      fieldIdMap,
      fieldMetaMap,
    });
    if (primaryHit) primaryFieldId = primaryHit;
  }

  const { code: viewsCode, viewBindings } = emitViewsBlock(table);
  const optParts: string[] = [];
  if (table.dto.name !== table.entityName) {
    optParts.push(`  displayName: ${JSON.stringify(table.dto.name)},`);
  }
  if (table.dto.description)
    optParts.push(`  description: ${JSON.stringify(table.dto.description)},`);
  if (viewsCode) optParts.push(`  ${viewsCode},`);

  const prefix = isExportedDirectly ? 'export const' : 'const';
  const optsSuffix = optParts.length > 0 ? `,\n  {\n${optParts.join('\n')}\n  }` : '';
  const code = `${prefix} ${varName} = Teable.Entity(\n  ${JSON.stringify(table.entityName)},\n  {\n${fieldLines.join('\n')}\n  }${optsSuffix}\n);`;

  return {
    code,
    binding: {
      tableId: table.dto.id,
      displayName: table.dto.name,
      primaryFieldId:
        primaryFieldId || Object.values(fieldIdMap)[0] || table.dto.fields[0]?.id || '',
      writeMode: 'open',
      fields: fieldIdMap,
      fieldMeta: fieldMetaMap,
      views: viewBindings,
    },
  };
}

const INTROSPECT_FIELD_KINDS: ReadonlySet<TeableFieldKind> = new Set([
  'singleLineText',
  'longText',
  'number',
  'rating',
  'singleSelect',
  'multipleSelect',
  'checkbox',
  'date',
  'attachment',
  'user',
  'link',
  'formula',
  'rollup',
  'lookup',
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'autoNumber',
  'button',
  'conditionalRollup',
  'conditionalLookup',
]);

function toTeableFieldKind(rawType: string): TeableFieldKind {
  for (const kind of INTROSPECT_FIELD_KINDS) {
    if (kind === rawType) return kind;
  }
  return 'singleLineText';
}

function registerExternalBindings(
  externals: ReadonlyMap<string, ExternalTargetPlan>,
  entityBindings: Record<string, EntityBinding>
): void {
  for (const ext of externals.values()) {
    const extFieldIds: Record<string, string> = {};
    const extFieldMeta: Record<string, EntityBinding['fieldMeta'][string]> = {};
    let primaryFieldId = '';

    for (const f of ext.fields) {
      extFieldIds[f.logicalName] = f.dto.id;
      extFieldMeta[f.logicalName] = {
        type: toTeableFieldKind(f.dto.type),
        displayName: f.dto.name,
      };
      if (f.dto.isPrimary || !primaryFieldId) primaryFieldId = f.dto.id;
    }

    if (Object.keys(extFieldIds).length === 0) {
      extFieldIds.title = `fld_${ext.foreignTableId}_primary`;
      extFieldMeta.title = { type: 'singleLineText', displayName: 'Title' };
      primaryFieldId = extFieldIds.title;
    }

    const extBinding: EntityBinding = {
      tableId: ext.foreignTableId,
      displayName: ext.displayName,
      primaryFieldId,
      writeMode: 'command-only',
      removalPolicy: 'retain',
      fields: extFieldIds,
      fieldMeta: extFieldMeta,
      views: {},
      ...(ext.foreignBaseId ? { baseId: ext.foreignBaseId } : {}),
      ownership: 'external',
      ...(ext.unreadable ? { unreadableForeignBase: true } : {}),
    };
    entityBindings[ext.entityName] = extBinding;
  }
}

function mergeComputedNodesIntoBinding(
  binding: EntityBinding,
  entityNodes: ReadonlyArray<ComputedNode>
): EntityBinding {
  const nextFields = { ...binding.fields };
  const nextMeta = { ...binding.fieldMeta };
  for (const n of entityNodes) {
    nextFields[n.field.logicalName] = n.field.dto.id;
    nextMeta[n.field.logicalName] = {
      type:
        n.field.category === 'formula' ||
        n.field.category === 'lookup' ||
        n.field.category === 'rollup'
          ? n.field.category
          : toTeableFieldKind(n.field.dto.type),
      displayName: n.field.dto.name,
      ...(n.logicalFormulaExpr !== undefined ? { formulaExpression: n.logicalFormulaExpr } : {}),
      ...(n.rollupExpr !== undefined ? { rollupExpression: n.rollupExpr } : {}),
      ...(n.lookupTarget !== undefined ? { lookupTarget: n.lookupTarget } : {}),
    };
  }
  return { ...binding, fields: nextFields, fieldMeta: nextMeta };
}

function groupWaveByEntity(wave: ReadonlyArray<ComputedNode>): Map<string, ComputedNode[]> {
  const grouped = new Map<string, ComputedNode[]>();
  for (const node of wave) {
    const list = grouped.get(node.table.entityName) ?? [];
    list.push(node);
    grouped.set(node.table.entityName, list);
  }
  return grouped;
}

function emitComputedWavesSection(params: {
  readonly orderedTables: ReadonlyArray<NormalizedTablePlan>;
  readonly hasComputedByEntity: ReadonlyMap<string, boolean>;
  readonly waves: ReadonlyArray<ReadonlyArray<ComputedNode>>;
  readonly entityBaseVar: (entityName: string) => string;
  readonly entityBindings: Record<string, EntityBinding>;
}): string[] {
  const { orderedTables, hasComputedByEntity, waves, entityBaseVar, entityBindings } = params;
  const currentVarByEntity = new Map<string, string>(
    orderedTables.map((t) => [t.entityName, entityBaseVar(t.entityName)] as const)
  );
  const stepCountByEntity = new Map<string, number>();
  const lines: string[] = [];

  for (const wave of waves) {
    const snapshotVars = new Map(currentVarByEntity);
    for (const [entityName, entityNodes] of groupWaveByEntity(wave)) {
      const stepNum = (stepCountByEntity.get(entityName) ?? 0) + 1;
      stepCountByEntity.set(entityName, stepNum);
      const prevVar = currentVarByEntity.get(entityName)!;
      const nextVar = `${entityName}Computed${stepNum}`;
      const propLines = entityNodes.map(
        (n) => `  ${n.field.logicalName}: ${n.renderExpr(snapshotVars)},`
      );
      lines.push(
        `const ${nextVar} = ${prevVar}.computed((f, e) => ({\n${propLines.join('\n')}\n}));`
      );
      currentVarByEntity.set(entityName, nextVar);
      entityBindings[entityName] = mergeComputedNodesIntoBinding(
        entityBindings[entityName]!,
        entityNodes
      );
    }
  }

  for (const t of orderedTables) {
    if (hasComputedByEntity.get(t.entityName)) {
      lines.push(`export const ${t.entityName} = ${currentVarByEntity.get(t.entityName)!};`);
    }
  }
  return lines;
}

function buildImportLines(params: {
  readonly needsEffectImport: boolean;
  readonly externals: ReadonlyMap<string, ExternalTargetPlan>;
  readonly orderedTables: ReadonlyArray<NormalizedTablePlan>;
  readonly externalImportPath?: string;
}): string[] {
  const { needsEffectImport, externals, orderedTables, externalImportPath } = params;
  const lines: string[] = [];
  if (needsEffectImport) lines.push("import * as Effect from 'effect/Effect';");
  lines.push("import * as Schema from 'effect/Schema';");
  lines.push("import * as Teable from '@teable/v2-domain';");
  if (externals.size === 0) return lines;

  const extSymbols: string[] = [];
  if ([...externals.values()].some((e) => !e.unreadable)) extSymbols.push('ExternalEntity');
  if ([...externals.values()].some((e) => e.unreadable)) extSymbols.push('ExternalRefStub');
  extSymbols.push('externalRef');
  if (
    orderedTables.some((t) =>
      t.fields.some((f) => f.isExternalLink && f.linkOpts?.relationship === 'manyMany')
    )
  ) {
    extSymbols.push('externalRefMany');
  }
  lines.push(
    `import { ${extSymbols.join(', ')} } from ${JSON.stringify(externalImportPath ?? '@teable/v2-domain')};`
  );
  return lines;
}

function emitDefaultSurface(
  orderedTables: ReadonlyArray<NormalizedTablePlan>,
  authRes: AuthorityEmissionResult
): {
  readonly queryLines: string[];
  readonly queryVarNames: string[];
  readonly queryBindings: Record<string, string>;
  readonly commandLines: string[];
  readonly commandSpreadExprs: string[];
} {
  const queryLines: string[] = [];
  const queryVarNames: string[] = [];
  const queryBindings: Record<string, string> = {};
  const commandLines: string[] = [];
  const commandSpreadExprs: string[] = [];

  for (const t of orderedTables) {
    const qName = toCamelCase(`list_${t.entityName}`, 'list');
    const qVar = `${t.entityName}ListQuery`;
    const qMw = authRes.hasAuthorityMatrix
      ? authRes.queryMiddlewareByEntity.get(t.entityName)
      : undefined;
    const mwOpt = qMw?.length ? `, middleware: [${qMw.join(', ')}]` : '';
    queryLines.push(
      `export const ${qVar} = Teable.Query.records(${JSON.stringify(qName)}, { from: ${t.entityName}, limit: 200${mwOpt} });`
    );
    queryVarNames.push(qVar);
    queryBindings[qName] = qName;

    const cVar = `${t.entityName}Crud`;
    const cMw = authRes.hasAuthorityMatrix
      ? authRes.commandMiddlewareByEntity.get(t.entityName)
      : undefined;
    const cMwOpt = cMw?.length ? `, { middleware: [${cMw.join(', ')}] }` : '';
    commandLines.push(`export const ${cVar} = Teable.Command.crud(${t.entityName}${cMwOpt});`);
    commandSpreadExprs.push(`...Object.values(${cVar})`);
  }

  return { queryLines, queryVarNames, queryBindings, commandLines, commandSpreadExprs };
}

/**
 * Layer 1 Deterministic Structural Extractor (0 LLM, 100% reproducible).
 * Converts live Teable Base metadata (tables, fields, views, workflows, authority matrix, and
 * optional cross-base foreign table metadata) into syntactically valid Effect v4 `@teable/v2-domain`
 * TypeScript code plus `DomainBindings` achieving 0-diff round-trip reconciliation.
 */
export function introspectBaseToDomainSource(input: IntrospectBaseInput): IntrospectBaseResult {
  const diagnostics: DomainDiagnostic[] = [];
  const { tables, tableById, externals } = classifyAndNormalizeTables(input, diagnostics);
  const orderedTables = topologicalSortTables(tables, tableById);

  const hasComputedByEntity = new Map<string, boolean>(
    orderedTables.map((t) => [
      t.entityName,
      t.fields.some(
        (f) => f.category === 'formula' || f.category === 'lookup' || f.category === 'rollup'
      ),
    ])
  );
  const entityBaseVar = (entityName: string): string =>
    hasComputedByEntity.get(entityName) ? `${entityName}Base` : entityName;

  const entityBindings: Record<string, EntityBinding> = {};
  const entityLines: string[] = [];
  for (const table of orderedTables) {
    const emitted = emitBaseEntityDeclaration({
      table,
      varName: entityBaseVar(table.entityName),
      isExportedDirectly: !hasComputedByEntity.get(table.entityName),
      tableById,
      entityBaseVar,
      diagnostics,
    });
    entityLines.push(emitted.code, '');
    entityBindings[table.entityName] = emitted.binding;
  }

  registerExternalBindings(externals, entityBindings);

  const computedNodes = buildComputedNodes(orderedTables, tableById, externals, diagnostics);
  const computedLines = emitComputedWavesSection({
    orderedTables,
    hasComputedByEntity,
    waves: partitionComputedWaves(computedNodes),
    entityBaseVar,
    entityBindings,
  });

  const workflowBindings: Record<string, string> = {};
  const preservedWorkflows: IntrospectedPreservedWorkflow[] = [];
  const wfRes = emitWorkflowsSection({
    workflows: input.workflows,
    tableById,
    diagnostics,
    workflowBindings,
    preservedWorkflows,
  });
  const authRes = emitAuthoritySection(input.authorityMatrix, tableById);
  const surface = emitDefaultSurface(orderedTables, authRes);

  const importLines = buildImportLines({
    needsEffectImport: authRes.needsEffectImport,
    externals,
    orderedTables,
    externalImportPath: input.externalImportPath,
  });

  const allEntityVars = [
    ...[...externals.values()].map((e) => e.entityName),
    ...orderedTables.map((t) => t.entityName),
  ];
  const apiName = `${toPascalCase(input.modelName, 'Domain')}Api`;
  const modelParts: string[] = [
    `  entities: [${allEntityVars.join(', ')}],`,
    `  queries: [${surface.queryVarNames.join(', ')}],`,
    `  commands: [${surface.commandSpreadExprs.join(', ')}],`,
    ...(wfRes.eventVarNames.length > 0 ? [`  events: [${wfRes.eventVarNames.join(', ')}],`] : []),
    ...(wfRes.workflowVarNames.length > 0
      ? [`  workflows: [${wfRes.workflowVarNames.join(', ')}],`]
      : []),
    ...(authRes.hasAuthorityMatrix ? ['  authority: authorityMatrix,'] : []),
    '  api,',
  ];

  const extDeclLines = [...externals.values()].flatMap((ext) =>
    emitSingleExternalDecl(ext, diagnostics)
  );
  const sections: string[] = [
    '// Generated by @teable/v2-domain Layer 1 deterministic introspection (0 LLM).',
    importLines.join('\n'),
    ...(extDeclLines.length > 0 ? [extDeclLines.join('\n')] : []),
    ...(entityLines.length > 0 ? [entityLines.join('\n')] : []),
    ...(computedLines.length > 0 ? [computedLines.join('\n')] : []),
    ...(authRes.lines.length > 0 ? [authRes.lines.join('\n')] : []),
    ...(wfRes.lines.length > 0 ? [wfRes.lines.join('\n')] : []),
    ...(surface.queryLines.length > 0 ? [surface.queryLines.join('\n')] : []),
    ...(surface.commandLines.length > 0 ? [surface.commandLines.join('\n')] : []),
    [
      `export const api = Teable.Api(${JSON.stringify(apiName)}, {`,
      `  queries: [${surface.queryVarNames.join(', ')}],`,
      `  commands: [${surface.commandSpreadExprs.join(', ')}],`,
      '});',
      '',
      `export const model = Teable.Model(${JSON.stringify(input.modelName)}, {`,
      ...modelParts,
      '});',
      '',
      'export default model;',
    ].join('\n'),
  ];

  const bindings: DomainBindings = {
    modelName: input.modelName,
    entities: entityBindings,
    queries: surface.queryBindings,
    workflows: workflowBindings,
    routines: {},
    ...(authRes.hasAuthorityMatrix
      ? {
          authority: {
            enabled: true,
            roles: authRes.roleBindings,
            hash: deterministicShortHash(JSON.stringify(authRes.roleBindings)),
            syncedAt: '1970-01-01T00:00:00.000Z',
          },
        }
      : {}),
  };

  return {
    source: `${sections.join('\n\n')}\n`,
    bindings,
    diagnostics,
    externalStubs: [...externals.values()].map((e) => ({
      entityName: e.entityName,
      ...(e.foreignBaseId ? { foreignBaseId: e.foreignBaseId } : {}),
      foreignTableId: e.foreignTableId,
      unreadableForeignBase: e.unreadable,
    })),
    preservedWorkflows,
    entityOrder: allEntityVars,
  };
}
