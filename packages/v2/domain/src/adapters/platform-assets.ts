import {
  isQueryLibraryFieldRef,
  isQueryLibrarySourceRef,
  isQueryLibraryTableRef,
  type CompiledDashboardIR,
  type CompiledDashboardWidgetIR,
  type CompiledFolderIR,
  type CompiledFolderItemIR,
  type CompiledIntegrationUseIR,
  type CompiledPlatformAssetsIR,
  type CompiledQueryLibraryIR,
  type CompiledSecretRefIR,
  type DashboardDef,
  type DashboardGridLayout,
  type DashboardWidgetPluginType,
  type FolderDef,
  type FolderLeafKind,
  type IntegrationProviderSource,
  type IntegrationUseDef,
  type QueryLibraryDef,
  type SecretRefDef,
  type SecretScope,
} from '../core/platform-assets-dsl';
import type { CompiledTreeIR, CompiledTreeNodeIR, TreeDef, TreeNodeKind } from '../core/tree-dsl';
import type {
  DashboardBindingMeta,
  DomainBindings,
  EntityBinding,
  FolderBindingMeta,
  QueryLibraryBindingMeta,
  QueryParamIR,
  TreeNodeBindingMeta,
} from '../core/types';
import { TsModuleBuilder } from './ts-builder';

// ---------------------------------------------------------------------------
// Persisted Platform Asset Bindings (re-exported from core/types)
// ---------------------------------------------------------------------------

export type {
  DashboardBindingMeta,
  FolderBindingMeta,
  QueryLibraryBindingMeta,
  TreeNodeBindingMeta,
};

export type PlatformAssetBindings = DomainBindings & {
  readonly queryLibrary?: Readonly<Record<string, QueryLibraryBindingMeta>>;
  readonly folders?: Readonly<Record<string, FolderBindingMeta>>;
  readonly tree?: Readonly<Record<string, TreeNodeBindingMeta>>;
  readonly dashboards?: Readonly<Record<string, DashboardBindingMeta>>;
};

// ---------------------------------------------------------------------------
// 1. Query Library Compiler & Typed Runtime Codegen
// ---------------------------------------------------------------------------

export type QueryLibraryCreateBody = {
  readonly name: string;
  readonly summary?: string;
  readonly examples?: ReadonlyArray<string>;
  readonly parameterNotes?: Readonly<Record<string, string>>;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly changeNote?: string;
  readonly mutationId: string;
};

export type QueryLibraryAppendRevisionBody = QueryLibraryCreateBody & {
  readonly expectedStateVersion: number;
};

export type CompiledQueryLibraryAsset = {
  readonly name: string;
  readonly params: ReadonlyArray<QueryParamIR>;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly summary?: string;
  readonly examples?: ReadonlyArray<string>;
  readonly parameterNotes?: Readonly<Record<string, string>>;
  readonly changeNote?: string;
  readonly share: boolean;
  readonly dependsOnQueryLibraries: ReadonlyArray<string>;
  readonly createPayload: QueryLibraryCreateBody;
  readonly buildAppendPayload: (
    expectedStateVersion: number,
    mutationId?: string
  ) => QueryLibraryAppendRevisionBody;
  readonly hashInput: Readonly<Record<string, unknown>>;
};

export type CompileQueryLibraryOptions = {
  readonly mutationId?: string;
  readonly queryLibraryBindings?: Readonly<
    Record<string, { readonly id: string; readonly revision: number }>
  >;
};

const ENTITY_STRING_PLACEHOLDER = /^@entity:([A-Za-z_]\w*)$/;
const FIELD_STRING_PLACEHOLDER = /^@field:([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/;

function resolveBoundEntity(
  entityName: string,
  bindings: DomainBindings,
  context: string
): EntityBinding {
  const binding = bindings.entities[entityName];
  if (!binding) {
    throw new Error(`Unknown bound entity '${entityName}' in ${context}`);
  }
  return binding;
}

function resolveBoundFieldId(
  entityName: string,
  fieldName: string,
  bindings: DomainBindings,
  context: string
): string {
  const binding = resolveBoundEntity(entityName, bindings, context);
  const fieldId = binding.fields[fieldName];
  if (!fieldId) {
    throw new Error(`Unknown bound field '${entityName}.${fieldName}' in ${context}`);
  }
  return fieldId;
}

type QueryResolveContext = {
  readonly bindings: PlatformAssetBindings;
  readonly queryName: string;
  readonly deps: Set<string>;
  readonly overrideSources?: Readonly<
    Record<string, { readonly id: string; readonly revision: number }>
  >;
};

function resolveQueryStringPlaceholder(value: string, ctx: QueryResolveContext): string {
  const entityMatch = ENTITY_STRING_PLACEHOLDER.exec(value);
  if (entityMatch?.[1]) {
    return resolveBoundEntity(entityMatch[1], ctx.bindings, `query library '${ctx.queryName}'`)
      .tableId;
  }
  const fieldMatch = FIELD_STRING_PLACEHOLDER.exec(value);
  if (fieldMatch?.[1] && fieldMatch[2]) {
    return resolveBoundFieldId(
      fieldMatch[1],
      fieldMatch[2],
      ctx.bindings,
      `query library '${ctx.queryName}'`
    );
  }
  return value;
}

function resolveQueryObjectRef(
  value: object,
  ctx: QueryResolveContext
): { readonly matched: true; readonly resolved: unknown } | { readonly matched: false } {
  if (isQueryLibraryTableRef(value)) {
    const binding = resolveBoundEntity(
      value.entity,
      ctx.bindings,
      `query library '${ctx.queryName}'`
    );
    return { matched: true, resolved: binding.tableId };
  }
  if (isQueryLibraryFieldRef(value)) {
    const fieldId = resolveBoundFieldId(
      value.entity,
      value.field,
      ctx.bindings,
      `query library '${ctx.queryName}'`
    );
    return { matched: true, resolved: fieldId };
  }
  if (isQueryLibrarySourceRef(value)) {
    ctx.deps.add(value.queryName);
    const sourceBinding =
      ctx.overrideSources?.[value.queryName] ?? ctx.bindings.queryLibrary?.[value.queryName];
    if (!sourceBinding) {
      throw new Error(
        `Unknown bound query library source '${value.queryName}' referenced by '${ctx.queryName}'`
      );
    }
    return {
      matched: true,
      resolved: { id: sourceBinding.id, revision: value.revision ?? sourceBinding.revision },
    };
  }
  if (
    'type' in value &&
    value.type === 'parameter' &&
    'name' in value &&
    typeof value.name === 'string'
  ) {
    return { matched: true, resolved: { type: 'parameter', name: value.name } };
  }
  return { matched: false };
}

function resolveQueryLibraryDefinitionObject(
  value: object,
  ctx: QueryResolveContext
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      resolved[key] = resolveQueryLibraryDefinitionValue(entry, ctx);
    }
  }
  return resolved;
}

function resolveQueryLibraryDefinitionValue(value: unknown, ctx: QueryResolveContext): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return resolveQueryStringPlaceholder(value, ctx);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => resolveQueryLibraryDefinitionValue(item, ctx));
  }

  const refMatch = resolveQueryObjectRef(value, ctx);
  if (refMatch.matched) return refMatch.resolved;

  return resolveQueryLibraryDefinitionObject(value, ctx);
}

function defaultDeterministicMutationId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `domain-ql-${slug || 'query'}`;
}

function toQueryLibraryIR(asset: CompiledQueryLibraryIR | QueryLibraryDef): CompiledQueryLibraryIR {
  return '_kind' in asset ? asset.toIR() : asset;
}

export function compileQueryLibraryAsset(
  asset: CompiledQueryLibraryIR | QueryLibraryDef,
  bindings: PlatformAssetBindings,
  options?: CompileQueryLibraryOptions
): CompiledQueryLibraryAsset {
  const ir = toQueryLibraryIR(asset);
  const deps = new Set<string>();
  const resolvedDef = resolveQueryLibraryDefinitionObject(ir.definition, {
    bindings,
    queryName: ir.name,
    deps,
    overrideSources: options?.queryLibraryBindings,
  });

  if (ir.params.length > 0 && !('parameters' in resolvedDef)) {
    resolvedDef.parameters = Object.fromEntries(ir.params.map((p) => [p.name, { type: p.type }]));
  }

  const mutationId = options?.mutationId ?? defaultDeterministicMutationId(ir.name);
  const basePayload = {
    name: ir.name,
    ...(ir.summary !== undefined ? { summary: ir.summary } : {}),
    ...(ir.examples !== undefined ? { examples: [...ir.examples] } : {}),
    ...(ir.parameterNotes !== undefined ? { parameterNotes: { ...ir.parameterNotes } } : {}),
    definition: resolvedDef,
    ...(ir.changeNote !== undefined ? { changeNote: ir.changeNote } : {}),
  };

  const createPayload: QueryLibraryCreateBody = {
    ...basePayload,
    mutationId,
  };

  const hashInput = {
    name: ir.name,
    summary: ir.summary ?? null,
    examples: ir.examples ?? [],
    parameterNotes: ir.parameterNotes ?? {},
    definition: resolvedDef,
  };

  return {
    name: ir.name,
    params: ir.params,
    definition: resolvedDef,
    ...(ir.summary !== undefined ? { summary: ir.summary } : {}),
    ...(ir.examples !== undefined ? { examples: [...ir.examples] } : {}),
    ...(ir.parameterNotes !== undefined ? { parameterNotes: { ...ir.parameterNotes } } : {}),
    ...(ir.changeNote !== undefined ? { changeNote: ir.changeNote } : {}),
    share: ir.share,
    dependsOnQueryLibraries: [...deps],
    createPayload,
    buildAppendPayload: (expectedStateVersion, overrideMutationId) => ({
      ...basePayload,
      mutationId: overrideMutationId ?? `${mutationId}-v${expectedStateVersion + 1}`,
      expectedStateVersion,
    }),
    hashInput,
  };
}

export type EmitQueryLibraryRuntimeOptions = {
  /** Optional proxy endpoint base (e.g. `'/api/domain/query-library'`). When omitted, calls Teable API directly. */
  readonly proxyPath?: string;
  readonly clientName?: string;
};

function toIdentifierParts(raw: string): string[] {
  const parts = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-z0-9]+/i)
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : ['Query'];
}

function toPascalIdentifier(raw: string): string {
  const joined = toIdentifierParts(raw)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join('');
  return /^\d/.test(joined) ? `Q${joined}` : joined;
}

function toCamelIdentifier(raw: string): string {
  const pascal = toPascalIdentifier(raw);
  return pascal[0]!.toLowerCase() + pascal.slice(1);
}

function paramTypeToSchemaExpr(type: QueryParamIR['type'], optional: boolean): string {
  const base =
    type === 'number' ? 'Schema.Finite' : type === 'boolean' ? 'Schema.Boolean' : 'Schema.String';
  return optional ? `Schema.optional(${base})` : base;
}

export function emitQueryLibraryRuntimeSnippet(
  assets: ReadonlyArray<CompiledQueryLibraryIR | QueryLibraryDef | CompiledQueryLibraryAsset>,
  options?: EmitQueryLibraryRuntimeOptions
): string {
  const normalized = assets.map((item) => {
    if ('_kind' in item) return item.toIR();
    return {
      name: item.name,
      params: item.params,
      summary: item.summary,
      examples: item.examples,
      parameterNotes: item.parameterNotes,
      share: item.share,
    };
  });

  const builder = new TsModuleBuilder({
    headerComment: 'Generated by @teable/v2-domain (Query Library runtime callers).',
  });

  if (normalized.some((item) => item.params.length > 0)) {
    builder.addNamespaceImport('effect/Schema', 'Schema');
  }

  builder.addTypeAlias(
    'QueryLibraryBindingEntry',
    '{\n  readonly id: string;\n  readonly revision: number;\n}'
  );

  builder.addTypeAlias(
    'QueryLibraryRuntimeConfig',
    '{\n  readonly endpoint?: string;\n  readonly baseId: string;\n  readonly token?: string;\n  readonly proxyPath?: string;\n  readonly fetch?: typeof fetch;\n}'
  );

  builder.addTypeAlias(
    'QueryLibraryRunResponse',
    "{\n  readonly ok: true;\n  readonly data: {\n    readonly rows: ReadonlyArray<TRow>;\n    readonly page?: Readonly<Record<string, unknown>>;\n    readonly source: {\n      readonly kind: 'library';\n      readonly baseId: string;\n      readonly id: string;\n      readonly revision: number;\n      readonly name: string;\n    };\n  };\n}",
    { typeParams: 'TRow = Record<string, unknown>' }
  );

  for (const item of normalized) {
    const pascal = toPascalIdentifier(item.name);
    if (item.params.length === 0) {
      builder.addTypeAlias(`${pascal}Params`, 'Readonly<Record<string, never>>');
    } else {
      const schemaName = `${pascal}ParamsSchema`;
      const fields = item.params
        .map((p) => `  ${p.name}: ${paramTypeToSchemaExpr(p.type, p.optional)},`)
        .join('\n');
      builder.addConst(schemaName, `Schema.Struct({\n${fields}\n})`);
      builder.addTypeAlias(`${pascal}Params`, `Schema.Schema.Type<typeof ${schemaName}>`);
    }
  }

  const bindingMembers = normalized.map(
    (item) => `  readonly ${JSON.stringify(item.name)}: QueryLibraryBindingEntry;`
  );
  builder.addTypeAlias(
    'QueryLibraryBindingsMap',
    bindingMembers.length > 0
      ? `{\n${bindingMembers.join('\n')}\n}`
      : 'Readonly<Record<string, QueryLibraryBindingEntry>>'
  );

  const metaEntries = normalized.map((item) =>
    JSON.stringify({
      name: item.name,
      params: item.params,
      ...(item.summary !== undefined ? { summary: item.summary } : {}),
      ...(item.examples !== undefined ? { examples: item.examples } : {}),
      ...(item.parameterNotes !== undefined ? { parameterNotes: item.parameterNotes } : {}),
      share: item.share,
    })
  );
  builder.addConst('QUERY_LIBRARY_METADATA', `[\n  ${metaEntries.join(',\n  ')}\n]`, {
    asConst: true,
  });

  builder.addFunction({
    name: 'isQueryLibraryRunResponse',
    exported: false,
    typeParams: 'TRow = Record<string, unknown>',
    params: 'value: unknown',
    returnType: 'value is QueryLibraryRunResponse<TRow>',
    body: [
      'if (value === null || typeof value !== "object") return false;',
      'if (!("ok" in value) || value.ok !== true) return false;',
      'if (!("data" in value) || value.data === null || typeof value.data !== "object") return false;',
      'if (!("rows" in value.data) || !Array.isArray(value.data.rows)) return false;',
      'if (!("source" in value.data) || value.data.source === null || typeof value.data.source !== "object") return false;',
      'return true;',
    ],
  });

  builder.addFunction({
    name: 'executeQueryLibraryRevision',
    exported: false,
    async: true,
    typeParams: 'TRow = Record<string, unknown>',
    params:
      'config: QueryLibraryRuntimeConfig, queryName: string, binding: QueryLibraryBindingEntry, parameters?: Readonly<Record<string, unknown>>',
    returnType: 'Promise<QueryLibraryRunResponse<TRow>>',
    body: [
      'const fetchImpl = config.fetch ?? globalThis.fetch;',
      'if (!fetchImpl) {',
      "  throw new Error('No fetch implementation available for query library execution');",
      '}',
      `const defaultProxy = ${options?.proxyPath ? JSON.stringify(options.proxyPath) : 'undefined'};`,
      'const proxyPath = config.proxyPath ?? defaultProxy;',
      'const baseUrl = (config.endpoint ?? "").replace(/\\/+$/, "");',
      'const url = proxyPath',
      '  ? `${proxyPath.replace(/\\/+$/, "")}/${encodeURIComponent(queryName)}`',
      '  : `${baseUrl}/api/base/${encodeURIComponent(config.baseId)}/query-library/${encodeURIComponent(binding.id)}/revisions/${binding.revision}/run`;',
      'const headers: Record<string, string> = { "content-type": "application/json" };',
      'if (config.token) {',
      '  headers.authorization = `Bearer ${config.token}`;',
      '}',
      'const response = await fetchImpl(url, {',
      "  method: 'POST',",
      '  headers,',
      '  body: JSON.stringify(parameters && Object.keys(parameters).length > 0 ? { parameters } : {}),',
      '});',
      'if (!response.ok) {',
      '  const detail = await response.text().catch(() => "");',
      '  throw new Error(`Query library "${queryName}" failed (${response.status}): ${detail}`);',
      '}',
      'const parsed: unknown = await response.json();',
      'if (!isQueryLibraryRunResponse<TRow>(parsed)) {',
      '  throw new Error(`Query library "${queryName}" returned unexpected payload`);',
      '}',
      'return parsed;',
    ],
  });

  const clientFactoryName = options?.clientName ?? 'createQueryLibraryClient';
  const methodLines: string[] = [];
  for (const item of normalized) {
    const pascal = toPascalIdentifier(item.name);
    const camel = toCamelIdentifier(item.name);
    const hasRequired = item.params.some((p) => !p.optional);
    const paramArg =
      item.params.length === 0
        ? ''
        : hasRequired
          ? `parameters: ${pascal}Params`
          : `parameters?: ${pascal}Params`;
    const passParams = item.params.length === 0 ? 'undefined' : 'parameters';
    methodLines.push(
      `  ${camel}<TRow = Record<string, unknown>>(${paramArg}): Promise<QueryLibraryRunResponse<TRow>> {`,
      `    return executeQueryLibraryRevision<TRow>(config, ${JSON.stringify(item.name)}, bindings[${JSON.stringify(item.name)}], ${passParams});`,
      '  },'
    );
  }

  builder.addFunction({
    name: clientFactoryName,
    exported: true,
    params: 'config: QueryLibraryRuntimeConfig, bindings: QueryLibraryBindingsMap',
    body: ['return {', ...methodLines, '};'],
  });

  return builder.build();
}

// ---------------------------------------------------------------------------
// 2. Base Folders Compiler
// ---------------------------------------------------------------------------

export type CompiledFolderNodeSpec = {
  readonly path: string;
  readonly name: string;
  readonly parentPath: string | null;
  readonly depth: number;
  readonly icon?: string;
  readonly description?: string;
  readonly createPayload: {
    readonly resourceType: 'folder';
    readonly name: string;
  };
  readonly updatePayload: {
    readonly name: string;
    readonly icon?: string | null;
  };
  readonly childKeys: ReadonlyArray<string>;
};

export type CompiledFolderMoveSpec = {
  readonly itemKind: FolderLeafKind | 'folder';
  readonly itemName: string;
  readonly itemPath?: string;
  readonly resourceType: 'folder' | 'table' | 'workflow' | 'routine' | 'dashboard' | 'app';
  readonly resourceId?: string;
  readonly targetFolderPath: string;
  readonly orderIndex: number;
  readonly unresolvedReason?: string;
};

export type CompiledFolderPlan = {
  readonly folders: ReadonlyArray<CompiledFolderNodeSpec>;
  readonly moves: ReadonlyArray<CompiledFolderMoveSpec>;
  readonly warnings: ReadonlyArray<string>;
  readonly hashInput: Readonly<Record<string, unknown>>;
};

function mapFolderItemResourceType(
  kind: FolderLeafKind | 'folder'
): CompiledFolderMoveSpec['resourceType'] {
  if (kind === 'entity') return 'table';
  return kind;
}

function resolveFolderLeafResourceId(
  kind: FolderLeafKind,
  name: string,
  bindings: PlatformAssetBindings,
  appId?: string
): { readonly resourceId?: string; readonly warning?: string } {
  if (kind === 'entity') {
    const id = bindings.entities[name]?.tableId;
    return id ? { resourceId: id } : { warning: `Unbound entity '${name}' in folder plan` };
  }
  if (kind === 'workflow') {
    const id = bindings.workflows[name];
    return id ? { resourceId: id } : { warning: `Unbound workflow '${name}' in folder plan` };
  }
  if (kind === 'routine') {
    const id = bindings.routines[name];
    return id ? { resourceId: id } : { warning: `Unbound routine '${name}' in folder plan` };
  }
  if (kind === 'dashboard') {
    const id = bindings.dashboards?.[name]?.id;
    return id ? { resourceId: id } : { warning: `Unbound dashboard '${name}' in folder plan` };
  }
  if (appId) {
    return { resourceId: appId };
  }
  return { warning: `Unbound app '${name}' in folder plan (pass appId option)` };
}

function toFolderIR(folder: CompiledFolderIR | FolderDef): CompiledFolderIR {
  return '_kind' in folder ? folder.toIR() : folder;
}

export function compileFolderTreePlan(
  folders: ReadonlyArray<CompiledFolderIR | FolderDef>,
  bindings: PlatformAssetBindings,
  options?: { readonly appId?: string }
): CompiledFolderPlan {
  const folderNodes: CompiledFolderNodeSpec[] = [];
  const moves: CompiledFolderMoveSpec[] = [];
  const warnings: string[] = [];
  const seenPaths = new Set<string>();

  const visit = (folder: CompiledFolderIR, parentPath: string | null, depth: number): string => {
    const path = parentPath ? `${parentPath}/${folder.name}` : folder.name;
    if (seenPaths.has(path)) {
      throw new Error(`Duplicate folder path '${path}' in folder hierarchy`);
    }
    seenPaths.add(path);

    const childKeys: string[] = [];
    const childFolders: Array<{ readonly folder: CompiledFolderIR; readonly orderIndex: number }> =
      [];
    const childLeaves: Array<{
      readonly item: Extract<CompiledFolderItemIR, { readonly kind: FolderLeafKind }>;
      readonly orderIndex: number;
    }> = [];

    folder.items.forEach((item, index) => {
      if (item.kind === 'folder') {
        const childPath = `${path}/${item.folder.name}`;
        childKeys.push(`folder:${childPath}`);
        childFolders.push({ folder: item.folder, orderIndex: index });
      } else {
        childKeys.push(`${item.kind}:${item.name}`);
        childLeaves.push({ item, orderIndex: index });
      }
    });

    folderNodes.push({
      path,
      name: folder.name,
      parentPath,
      depth,
      ...(folder.icon !== undefined ? { icon: folder.icon } : {}),
      ...(folder.description !== undefined ? { description: folder.description } : {}),
      createPayload: {
        resourceType: 'folder',
        name: folder.name,
      },
      updatePayload: {
        name: folder.name,
        ...(folder.icon !== undefined ? { icon: folder.icon } : {}),
      },
      childKeys,
    });

    for (const child of childFolders) {
      const childPath = visit(child.folder, path, depth + 1);
      moves.push({
        itemKind: 'folder',
        itemName: child.folder.name,
        itemPath: childPath,
        resourceType: 'folder',
        targetFolderPath: path,
        orderIndex: child.orderIndex,
      });
    }

    for (const leaf of childLeaves) {
      const resolved = resolveFolderLeafResourceId(
        leaf.item.kind,
        leaf.item.name,
        bindings,
        options?.appId
      );
      if (resolved.warning) {
        warnings.push(resolved.warning);
      }
      moves.push({
        itemKind: leaf.item.kind,
        itemName: leaf.item.name,
        resourceType: mapFolderItemResourceType(leaf.item.kind),
        ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
        targetFolderPath: path,
        orderIndex: leaf.orderIndex,
        ...(resolved.warning ? { unresolvedReason: resolved.warning } : {}),
      });
    }

    return path;
  };

  for (const root of folders) {
    visit(toFolderIR(root), null, 0);
  }

  // Ensure strict parent-before-child ordering for folder creation (sorted by depth, stable within level).
  const orderedFolders = [...folderNodes].sort((a, b) => a.depth - b.depth);
  // Ensure folder moves execute before leaf moves at each target, preserving orderIndex within each target folder.
  const orderedMoves = [...moves].sort((a, b) => {
    const aDepth = a.targetFolderPath.split('/').length;
    const bDepth = b.targetFolderPath.split('/').length;
    if (aDepth !== bDepth) return aDepth - bDepth;
    if (a.targetFolderPath !== b.targetFolderPath) {
      return a.targetFolderPath.localeCompare(b.targetFolderPath);
    }
    return a.orderIndex - b.orderIndex;
  });

  return {
    folders: orderedFolders,
    moves: orderedMoves,
    warnings,
    hashInput: {
      folders: orderedFolders.map((f) => ({
        path: f.path,
        name: f.name,
        parentPath: f.parentPath,
        icon: f.icon ?? null,
        childKeys: f.childKeys,
      })),
      moves: orderedMoves.map((m) => ({
        itemKind: m.itemKind,
        itemName: m.itemName,
        itemPath: m.itemPath ?? null,
        resourceId: m.resourceId ?? null,
        targetFolderPath: m.targetFolderPath,
        orderIndex: m.orderIndex,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// 2b. Unified Tree Plan Compiler (Tree + Legacy Folders)
// ---------------------------------------------------------------------------

export type CompiledTreeMoveSpec = {
  readonly itemKind: TreeNodeKind;
  readonly itemName: string;
  readonly itemPath: string;
  readonly resourceType: string;
  readonly resourceId?: string;
  readonly targetFolderPath: string | null;
  readonly orderIndex: number;
  readonly unresolvedReason?: string;
};

export type CompiledTreeNodeMeta = TreeNodeBindingMeta & {
  readonly orderIndex: number;
  readonly unresolvedReason?: string;
  readonly platformUnsupportedReason?: string;
};

export type CompiledTreePlan = {
  readonly folders: ReadonlyArray<CompiledFolderNodeSpec>;
  readonly moves: ReadonlyArray<CompiledTreeMoveSpec>;
  readonly treeNodes: Readonly<Record<string, CompiledTreeNodeMeta>>;
  readonly artifacts: ReadonlyArray<CompiledTreeNodeMeta>;
  readonly warnings: ReadonlyArray<string>;
  readonly hashInput: Readonly<Record<string, unknown>>;
};

const PLATFORM_MOVABLE_TREE_KINDS = new Set<string>([
  'folder',
  'entity',
  'workflow',
  'routine',
  'dashboard',
  'app',
]);

function toTreeIR(tree: CompiledTreeIR | TreeDef): CompiledTreeIR {
  return '_kind' in tree ? tree.toIR() : tree;
}

function resolveTreeNodeResource(
  node: CompiledTreeNodeIR,
  bindings: PlatformAssetBindings,
  appId?: string
): {
  readonly resourceId?: string;
  readonly nodeId?: string;
  readonly warning?: string;
  readonly platformUnsupportedReason?: string;
} {
  const existingTree = bindings.tree?.[node.path];
  if (node.nodeKind === 'folder') {
    const folderMeta = bindings.folders?.[node.path] ?? bindings.folders?.[node.label];
    return {
      ...((existingTree?.resourceId ?? folderMeta?.resourceId)
        ? { resourceId: existingTree?.resourceId ?? folderMeta?.resourceId }
        : {}),
      ...((existingTree?.nodeId ?? folderMeta?.nodeId)
        ? { nodeId: existingTree?.nodeId ?? folderMeta?.nodeId }
        : {}),
    };
  }
  if (!PLATFORM_MOVABLE_TREE_KINDS.has(node.nodeKind)) {
    const reason =
      node.nodeKind === 'artifact'
        ? `Artifact node '${node.path}' (${node.targetName ?? node.label}) is not a native Teable BaseNode; handed off as L3 artifact_node.`
        : `Custom node '${node.path}' (kind='${node.nodeKind}') is not a native Teable BaseNode.`;
    return {
      ...(existingTree?.resourceId ? { resourceId: existingTree.resourceId } : {}),
      ...(existingTree?.nodeId ? { nodeId: existingTree.nodeId } : {}),
      platformUnsupportedReason: reason,
    };
  }

  const targetName = node.targetName ?? node.label;
  let resourceId: string | undefined;
  let warning: string | undefined;
  if (node.nodeKind === 'entity') {
    resourceId = bindings.entities[targetName]?.tableId ?? existingTree?.resourceId;
    if (!resourceId) warning = `Unbound entity '${targetName}' at tree path '${node.path}'`;
  } else if (node.nodeKind === 'workflow') {
    resourceId = bindings.workflows[targetName] ?? existingTree?.resourceId;
    if (!resourceId) warning = `Unbound workflow '${targetName}' at tree path '${node.path}'`;
  } else if (node.nodeKind === 'routine') {
    resourceId = bindings.routines[targetName] ?? existingTree?.resourceId;
    if (!resourceId) warning = `Unbound routine '${targetName}' at tree path '${node.path}'`;
  } else if (node.nodeKind === 'dashboard') {
    resourceId = bindings.dashboards?.[targetName]?.id ?? existingTree?.resourceId;
    if (!resourceId) warning = `Unbound dashboard '${targetName}' at tree path '${node.path}'`;
  } else if (node.nodeKind === 'app') {
    resourceId = appId ?? existingTree?.resourceId;
    if (!resourceId) {
      warning = `Unbound app '${targetName}' at tree path '${node.path}' (pass appId option)`;
    }
  }
  return {
    ...(resourceId ? { resourceId } : {}),
    ...(existingTree?.nodeId ? { nodeId: existingTree.nodeId } : {}),
    ...(warning ? { warning } : {}),
  };
}

export function compileTreePlan(
  trees: ReadonlyArray<CompiledTreeIR | TreeDef>,
  folders: ReadonlyArray<CompiledFolderIR | FolderDef>,
  bindings: PlatformAssetBindings,
  options?: { readonly appId?: string }
): CompiledTreePlan {
  const folderNodes: CompiledFolderNodeSpec[] = [];
  const moves: CompiledTreeMoveSpec[] = [];
  const treeNodes: Record<string, CompiledTreeNodeMeta> = {};
  const artifacts: CompiledTreeNodeMeta[] = [];
  const warnings: string[] = [];
  const seenPaths = new Set<string>();

  const visitTreeNode = (
    treeName: string,
    node: CompiledTreeNodeIR,
    parentPath: string | null,
    depth: number,
    orderIndex: number
  ): void => {
    if (seenPaths.has(node.path)) {
      throw new Error(`Duplicate tree path '${node.path}' in tree plan`);
    }
    seenPaths.add(node.path);

    const resolved = resolveTreeNodeResource(node, bindings, options?.appId);
    if (resolved.warning) {
      warnings.push(resolved.warning);
    }
    if (resolved.platformUnsupportedReason) {
      warnings.push(resolved.platformUnsupportedReason);
    }

    const meta: CompiledTreeNodeMeta = {
      treeName,
      path: node.path,
      nodeKind: node.nodeKind,
      resourceType: node.resourceType,
      label: node.label,
      ...(node.targetName !== undefined ? { targetName: node.targetName } : {}),
      ...(resolved.nodeId ? { nodeId: resolved.nodeId } : {}),
      ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
      parentPath,
      orderIndex,
      ...(resolved.warning ? { unresolvedReason: resolved.warning } : {}),
      ...(resolved.platformUnsupportedReason
        ? { platformUnsupportedReason: resolved.platformUnsupportedReason }
        : {}),
    };
    treeNodes[node.path] = meta;
    if (node.nodeKind === 'artifact') {
      artifacts.push(meta);
    }

    if (node.nodeKind === 'folder') {
      const children = node.children ?? [];
      const childKeys = children.map((child) =>
        child.nodeKind === 'folder'
          ? `folder:${child.path}`
          : `${child.nodeKind}:${child.targetName ?? child.label}`
      );
      folderNodes.push({
        path: node.path,
        name: node.label,
        parentPath,
        depth,
        ...(node.icon !== undefined ? { icon: node.icon } : {}),
        ...(node.description !== undefined ? { description: node.description } : {}),
        createPayload: {
          resourceType: 'folder',
          name: node.label,
        },
        updatePayload: {
          name: node.label,
          ...(node.icon !== undefined ? { icon: node.icon } : {}),
        },
        childKeys,
      });

      moves.push({
        itemKind: 'folder',
        itemName: node.label,
        itemPath: node.path,
        resourceType: 'folder',
        ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
        targetFolderPath: parentPath,
        orderIndex,
      });

      children.forEach((child, idx) => {
        visitTreeNode(treeName, child, node.path, depth + 1, idx);
      });
      return;
    }

    if (!resolved.platformUnsupportedReason) {
      moves.push({
        itemKind: node.nodeKind,
        itemName: node.targetName ?? node.label,
        itemPath: node.path,
        resourceType: node.resourceType,
        ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
        targetFolderPath: parentPath,
        orderIndex,
        ...(resolved.warning ? { unresolvedReason: resolved.warning } : {}),
      });
    }
  };

  let nextRootOrderIndex = 0;
  for (const rawTree of trees) {
    const ir = toTreeIR(rawTree);
    for (const root of ir.nodes) {
      visitTreeNode(ir.name, root, null, 0, nextRootOrderIndex);
      nextRootOrderIndex += 1;
    }
  }

  const visitLegacyFolder = (
    folder: CompiledFolderIR,
    parentPath: string | null,
    depth: number,
    orderIndex: number
  ): void => {
    const path = parentPath ? `${parentPath}/${folder.name}` : folder.name;
    if (seenPaths.has(path)) {
      throw new Error(`Duplicate tree path '${path}' in tree plan`);
    }
    seenPaths.add(path);

    const folderBinding = bindings.tree?.[path] ?? bindings.folders?.[path];
    const folderResourceId = folderBinding?.resourceId;
    const folderNodeId = folderBinding?.nodeId;

    treeNodes[path] = {
      path,
      nodeKind: 'folder',
      resourceType: 'folder',
      label: folder.name,
      targetName: folder.name,
      ...(folderNodeId ? { nodeId: folderNodeId } : {}),
      ...(folderResourceId ? { resourceId: folderResourceId } : {}),
      parentPath,
      orderIndex,
    };

    const childKeys = folder.items.map((item) =>
      item.kind === 'folder' ? `folder:${path}/${item.folder.name}` : `${item.kind}:${item.name}`
    );
    folderNodes.push({
      path,
      name: folder.name,
      parentPath,
      depth,
      ...(folder.icon !== undefined ? { icon: folder.icon } : {}),
      ...(folder.description !== undefined ? { description: folder.description } : {}),
      createPayload: { resourceType: 'folder', name: folder.name },
      updatePayload: {
        name: folder.name,
        ...(folder.icon !== undefined ? { icon: folder.icon } : {}),
      },
      childKeys,
    });

    moves.push({
      itemKind: 'folder',
      itemName: folder.name,
      itemPath: path,
      resourceType: 'folder',
      ...(folderResourceId ? { resourceId: folderResourceId } : {}),
      targetFolderPath: parentPath,
      orderIndex,
    });

    folder.items.forEach((item, idx) => {
      if (item.kind === 'folder') {
        visitLegacyFolder(item.folder, path, depth + 1, idx);
        return;
      }
      const itemPath = `${path}/${item.name}`;
      if (seenPaths.has(itemPath)) {
        throw new Error(`Duplicate tree path '${itemPath}' in tree plan`);
      }
      seenPaths.add(itemPath);
      const resolved = resolveFolderLeafResourceId(item.kind, item.name, bindings, options?.appId);
      if (resolved.warning) warnings.push(resolved.warning);
      const resourceType = mapFolderItemResourceType(item.kind);
      treeNodes[itemPath] = {
        path: itemPath,
        nodeKind: item.kind,
        resourceType,
        label: item.name,
        targetName: item.name,
        ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
        parentPath: path,
        orderIndex: idx,
        ...(resolved.warning ? { unresolvedReason: resolved.warning } : {}),
      };
      moves.push({
        itemKind: item.kind,
        itemName: item.name,
        itemPath,
        resourceType,
        ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
        targetFolderPath: path,
        orderIndex: idx,
        ...(resolved.warning ? { unresolvedReason: resolved.warning } : {}),
      });
    });
  };

  for (const rawFolder of folders) {
    visitLegacyFolder(toFolderIR(rawFolder), null, 0, nextRootOrderIndex);
    nextRootOrderIndex += 1;
  }

  const orderedFolders = [...folderNodes].sort((a, b) => a.depth - b.depth);
  const pathDepth = (targetPath: string | null): number =>
    targetPath === null ? 0 : targetPath.split('/').length;
  const orderedMoves = [...moves].sort((a, b) => {
    const aDepth = pathDepth(a.targetFolderPath);
    const bDepth = pathDepth(b.targetFolderPath);
    if (aDepth !== bDepth) return aDepth - bDepth;
    const aParent = a.targetFolderPath ?? '';
    const bParent = b.targetFolderPath ?? '';
    if (aParent !== bParent) return aParent.localeCompare(bParent);
    return a.orderIndex - b.orderIndex;
  });

  return {
    folders: orderedFolders,
    moves: orderedMoves,
    treeNodes,
    artifacts,
    warnings,
    hashInput: {
      folders: orderedFolders.map((f) => ({
        path: f.path,
        name: f.name,
        parentPath: f.parentPath,
        icon: f.icon ?? null,
        childKeys: f.childKeys,
      })),
      moves: orderedMoves.map((m) => ({
        itemKind: m.itemKind,
        itemName: m.itemName,
        itemPath: m.itemPath,
        resourceId: m.resourceId ?? null,
        targetFolderPath: m.targetFolderPath,
        orderIndex: m.orderIndex,
      })),
      treeNodes: Object.entries(treeNodes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, meta]) => ({
          path,
          nodeKind: meta.nodeKind,
          resourceType: meta.resourceType,
          label: meta.label,
          targetName: meta.targetName ?? null,
          resourceId: meta.resourceId ?? null,
          parentPath: meta.parentPath ?? null,
          orderIndex: meta.orderIndex,
          platformUnsupportedReason: meta.platformUnsupportedReason ?? null,
        })),
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Native Dashboard Compiler
// ---------------------------------------------------------------------------

export const OFFICIAL_DASHBOARD_CHART_PLUGIN_ID = 'plgchart';

export type DashboardLayoutItemDto = {
  readonly pluginInstallId: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

export type CompiledDashboardWidgetSpec = {
  readonly key: string;
  readonly name: string;
  readonly pluginType: DashboardWidgetPluginType;
  readonly pluginId: string;
  readonly installPayload: {
    readonly name: string;
    readonly pluginId: string;
  };
  readonly storage: Readonly<Record<string, unknown>>;
  readonly layout: DashboardGridLayout;
};

export type CompiledDashboardAsset = {
  readonly name: string;
  readonly description?: string;
  readonly createPayload: {
    readonly name: string;
  };
  readonly widgets: ReadonlyArray<CompiledDashboardWidgetSpec>;
  readonly buildLayoutPayload: (
    pluginInstallIds: Readonly<Record<string, string>>
  ) => ReadonlyArray<DashboardLayoutItemDto>;
  readonly warnings: ReadonlyArray<string>;
  readonly hashInput: Readonly<Record<string, unknown>>;
};

function defaultWidgetDimensions(pluginType: DashboardWidgetPluginType): {
  readonly w: number;
  readonly h: number;
} {
  if (pluginType === 'metric') return { w: 4, h: 4 };
  if (pluginType === 'table') return { w: 12, h: 6 };
  return { w: 6, h: 6 };
}

function resolveWidgetLayout(
  explicit: DashboardGridLayout | undefined,
  pluginType: DashboardWidgetPluginType,
  cursor: { x: number; y: number; rowHeight: number }
): DashboardGridLayout {
  if (explicit) {
    return { x: explicit.x, y: explicit.y, w: explicit.w, h: explicit.h };
  }
  const { w, h } = defaultWidgetDimensions(pluginType);
  if (cursor.x + w > 12) {
    cursor.x = 0;
    cursor.y += cursor.rowHeight;
    cursor.rowHeight = 0;
  }
  const placed: DashboardGridLayout = { x: cursor.x, y: cursor.y, w, h };
  cursor.x += w;
  cursor.rowHeight = Math.max(cursor.rowHeight, h);
  return placed;
}

function mapAggregateFuncToChartStatistic(func: string): string {
  if (func === 'average') return 'avg';
  return func;
}

function defaultXAxisDisplayType(chartType: CompiledDashboardWidgetIR['chartType']): string {
  if (chartType === 'pie') return 'pie';
  if (chartType === 'line') return 'line';
  return 'bar';
}

function buildWidgetQueryClauses(
  widget: CompiledDashboardWidgetIR,
  bindings: DomainBindings,
  ctx: string
): Readonly<Record<string, unknown>> {
  const groupBy = widget.groupBy?.map((fieldName) => ({
    column: resolveBoundFieldId(widget.entity, fieldName, bindings, ctx),
    type: 'field',
  }));
  const where = widget.filter?.map((pred) => ({
    fieldId: resolveBoundFieldId(pred.entity || widget.entity, pred.field, bindings, ctx),
    operator: pred.operator,
    value: pred.value ?? null,
  }));
  const orderBy = widget.sort?.map((s) => ({
    column: resolveBoundFieldId(widget.entity, s.field, bindings, ctx),
    order: s.order,
    type: 'field',
  }));
  return {
    ...(groupBy?.length ? { groupBy } : {}),
    ...(where?.length ? { where: { conjunction: 'and', filterSet: where } } : {}),
    ...(orderBy?.length ? { orderBy } : {}),
    ...(widget.limit !== undefined ? { limit: widget.limit } : {}),
  };
}

function compileDashboardWidget(
  widget: CompiledDashboardWidgetIR,
  bindings: DomainBindings,
  dashboardName: string,
  cursor: { x: number; y: number; rowHeight: number }
): CompiledDashboardWidgetSpec {
  const ctx = `dashboard '${dashboardName}' widget '${widget.name}'`;
  const entityBinding = resolveBoundEntity(widget.entity, bindings, ctx);
  const pluginId = widget.pluginId ?? OFFICIAL_DASHBOARD_CHART_PLUGIN_ID;

  const selectItems: Array<Record<string, unknown>> = [];
  const seenSelectKeys = new Set<string>();
  const addFieldSelect = (fieldName: string, alias?: string) => {
    const fieldId = resolveBoundFieldId(widget.entity, fieldName, bindings, ctx);
    const resolvedAlias = alias ?? fieldName;
    const dedupeKey = `field:${fieldId}:${resolvedAlias}`;
    if (!seenSelectKeys.has(dedupeKey)) {
      seenSelectKeys.add(dedupeKey);
      selectItems.push({ column: fieldId, alias: resolvedAlias, type: 'field' });
    }
    return resolvedAlias;
  };

  const xAxisConfig = (widget.xAxis ?? []).map((axis) => ({
    column: addFieldSelect(axis.field, axis.alias),
    display: {
      type: axis.displayType ?? defaultXAxisDisplayType(widget.chartType),
      position: axis.position ?? 'auto',
    },
  }));
  const yAxisConfig = (widget.yAxis ?? []).map((axis) => ({
    column: addFieldSelect(axis.field, axis.alias),
    display: {
      type: axis.displayType ?? (widget.chartType === 'line' ? 'line' : 'bar'),
      position: axis.position ?? 'auto',
    },
  }));
  const columnsConfig = (widget.columns ?? []).map((col) => ({
    column: addFieldSelect(col.field, col.alias),
    ...(col.label ? { label: col.label } : {}),
  }));
  const metricConfigs = (widget.metrics ?? []).map((metric) => {
    const fieldId = metric.field
      ? resolveBoundFieldId(widget.entity, metric.field, bindings, ctx)
      : entityBinding.primaryFieldId;
    const statistic = mapAggregateFuncToChartStatistic(metric.func);
    selectItems.push({
      column: fieldId,
      alias: metric.alias,
      type: 'aggregation',
      statisticFunc: statistic,
    });
    return { column: metric.alias, statistic, ...(metric.label ? { label: metric.label } : {}) };
  });

  if (selectItems.length === 0) {
    selectItems.push({ column: entityBinding.primaryFieldId, alias: 'primary', type: 'field' });
  }

  const config: Record<string, unknown> = {
    type: widget.chartType,
    ...(xAxisConfig.length > 0 ? { xAxis: xAxisConfig } : {}),
    ...(yAxisConfig.length > 0 ? { yAxis: yAxisConfig } : {}),
    ...(columnsConfig.length > 0 ? { columns: columnsConfig } : {}),
    ...(metricConfigs.length > 0 ? { metrics: metricConfigs } : {}),
    ...widget.config,
  };

  const query: Record<string, unknown> = {
    from: entityBinding.tableId,
    select: selectItems,
    ...buildWidgetQueryClauses(widget, bindings, ctx),
  };

  const layout = resolveWidgetLayout(widget.layout, widget.pluginType, cursor);

  return {
    key: widget.name,
    name: widget.name,
    pluginType: widget.pluginType,
    pluginId,
    installPayload: { name: widget.name, pluginId },
    storage: { config, query },
    layout,
  };
}

function toDashboardIR(dashboard: CompiledDashboardIR | DashboardDef): CompiledDashboardIR {
  return '_kind' in dashboard ? dashboard.toIR() : dashboard;
}

export function compileDashboardAsset(
  dashboard: CompiledDashboardIR | DashboardDef,
  bindings: DomainBindings
): CompiledDashboardAsset {
  const ir = toDashboardIR(dashboard);
  const warnings: string[] = [];
  const seenWidgets = new Set<string>();
  const cursor = { x: 0, y: 0, rowHeight: 0 };

  const widgets = ir.widgets.map((w) => {
    if (seenWidgets.has(w.name)) {
      throw new Error(`Duplicate widget name '${w.name}' in dashboard '${ir.name}'`);
    }
    seenWidgets.add(w.name);
    return compileDashboardWidget(w, bindings, ir.name, cursor);
  });

  const buildLayoutPayload = (
    pluginInstallIds: Readonly<Record<string, string>>
  ): ReadonlyArray<DashboardLayoutItemDto> =>
    widgets.map((widget) => {
      const pluginInstallId = pluginInstallIds[widget.key];
      if (!pluginInstallId) {
        throw new Error(
          `Missing pluginInstallId for dashboard '${ir.name}' widget '${widget.key}'`
        );
      }
      return {
        pluginInstallId,
        x: widget.layout.x,
        y: widget.layout.y,
        w: widget.layout.w,
        h: widget.layout.h,
      };
    });

  return {
    name: ir.name,
    ...(ir.description !== undefined ? { description: ir.description } : {}),
    createPayload: { name: ir.name },
    widgets,
    buildLayoutPayload,
    warnings,
    hashInput: {
      name: ir.name,
      widgets: widgets.map((w) => ({
        key: w.key,
        name: w.name,
        pluginId: w.pluginId,
        storage: w.storage,
        layout: w.layout,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Declarative Secrets & Integrations Preflight Compiler
// ---------------------------------------------------------------------------

export type CompiledSecretDependency = {
  readonly alias: string;
  readonly envVarName: string;
  readonly scope: SecretScope;
  readonly required: boolean;
  readonly description?: string;
  readonly resourceName?: string;
};

export type CompiledIntegrationDependency = {
  readonly toolkit: string;
  readonly normalizedToolkit: string;
  readonly alias: string;
  readonly source: IntegrationProviderSource;
  readonly required: boolean;
  readonly actions: ReadonlyArray<string>;
  readonly events: ReadonlyArray<string>;
  readonly description?: string;
};

export type CompiledPlatformPreflightPlan = {
  readonly containsPlaintextSecrets: false;
  readonly secrets: ReadonlyArray<CompiledSecretDependency>;
  readonly integrations: ReadonlyArray<CompiledIntegrationDependency>;
  readonly requiredSecrets: ReadonlyArray<string>;
  readonly optionalSecrets: ReadonlyArray<string>;
  readonly requiredIntegrations: ReadonlyArray<string>;
  readonly optionalIntegrations: ReadonlyArray<string>;
  readonly endpoints: {
    readonly credentials: '/credential';
    readonly envVariables: '/env-variable';
    readonly composioToolkits: '/user-integrations/composio/toolkits';
    readonly nativeIntegrations: '/user-integrations';
    readonly resourceSlots: '/credential/resource/{resourceType}/{resourceId}/slots';
  };
};

export type ResourceCredentialSlotSpec = {
  readonly alias: string;
  readonly credentialType: 'secret' | 'connection';
  readonly scope: Exclude<SecretScope, 'user'>;
  readonly resourceName?: string;
  readonly provider?: string;
};

export function buildResourceCredentialSlotSpecs(
  plan: CompiledPlatformPreflightPlan
): ReadonlyArray<ResourceCredentialSlotSpec> {
  const specs: ResourceCredentialSlotSpec[] = [];
  for (const secret of plan.secrets) {
    if (secret.scope === 'user') continue;
    specs.push({
      alias: secret.alias,
      credentialType: 'secret',
      scope: secret.scope,
      ...(secret.resourceName !== undefined ? { resourceName: secret.resourceName } : {}),
    });
  }
  for (const integration of plan.integrations) {
    specs.push({
      alias: integration.alias,
      credentialType: 'connection',
      scope: 'app',
      provider: integration.toolkit,
    });
  }
  return specs;
}

const NATIVE_TO_COMPOSIO_TOOLKIT: Readonly<Record<string, string>> = {
  googlesheet: 'googlesheets',
};

export function normalizeIntegrationToolkitSlug(slug: string): string {
  const normalized = slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  return NATIVE_TO_COMPOSIO_TOOLKIT[normalized] ?? normalized;
}

function mergeSecretDependencies(
  rawSecrets: ReadonlyArray<CompiledSecretRefIR | SecretRefDef>
): ReadonlyArray<CompiledSecretDependency> {
  const secretMap = new Map<string, CompiledSecretDependency>();
  for (const raw of rawSecrets) {
    const ir = '_kind' in raw ? raw.toIR() : raw;
    const key = `${ir.scope}:${ir.resourceName ?? ''}:${ir.alias}`;
    const existing = secretMap.get(key);
    const description = ir.description ?? existing?.description;
    secretMap.set(key, {
      alias: ir.alias,
      envVarName: ir.alias,
      scope: ir.scope,
      required: Boolean(existing?.required || ir.required),
      ...(description !== undefined ? { description } : {}),
      ...(ir.resourceName !== undefined ? { resourceName: ir.resourceName } : {}),
    });
  }
  return Array.from(secretMap.values());
}

function mergeIntegrationDependencies(
  rawIntegrations: ReadonlyArray<CompiledIntegrationUseIR | IntegrationUseDef>
): ReadonlyArray<CompiledIntegrationDependency> {
  const integrationMap = new Map<string, CompiledIntegrationDependency>();
  for (const raw of rawIntegrations) {
    const ir = '_kind' in raw ? raw.toIR() : raw;
    const normalizedToolkit = normalizeIntegrationToolkitSlug(ir.toolkit);
    const existing = integrationMap.get(normalizedToolkit);
    const description = ir.description ?? existing?.description;
    integrationMap.set(normalizedToolkit, {
      toolkit: ir.toolkit,
      normalizedToolkit,
      alias: ir.alias,
      source: ir.source,
      required: Boolean(existing?.required || ir.required),
      actions: Array.from(new Set([...(existing?.actions ?? []), ...ir.actions])),
      events: Array.from(new Set([...(existing?.events ?? []), ...ir.events])),
      ...(description !== undefined ? { description } : {}),
    });
  }
  return Array.from(integrationMap.values());
}

export function compileSecretsAndIntegrationsPlan(input: {
  readonly secrets?: ReadonlyArray<CompiledSecretRefIR | SecretRefDef>;
  readonly integrations?: ReadonlyArray<CompiledIntegrationUseIR | IntegrationUseDef>;
}): CompiledPlatformPreflightPlan {
  const secrets = mergeSecretDependencies(input.secrets ?? []);
  const integrations = mergeIntegrationDependencies(input.integrations ?? []);

  return {
    containsPlaintextSecrets: false,
    secrets,
    integrations,
    requiredSecrets: secrets.filter((s) => s.required).map((s) => s.alias),
    optionalSecrets: secrets.filter((s) => !s.required).map((s) => s.alias),
    requiredIntegrations: integrations.filter((i) => i.required).map((i) => i.toolkit),
    optionalIntegrations: integrations.filter((i) => !i.required).map((i) => i.toolkit),
    endpoints: {
      credentials: '/credential',
      envVariables: '/env-variable',
      composioToolkits: '/user-integrations/composio/toolkits',
      nativeIntegrations: '/user-integrations',
      resourceSlots: '/credential/resource/{resourceType}/{resourceId}/slots',
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Combined Platform Assets Compiler
// ---------------------------------------------------------------------------

export type EmittedPlatformAssetsPlan = {
  readonly queryLibraries: ReadonlyArray<CompiledQueryLibraryAsset>;
  readonly folderPlan: CompiledFolderPlan;
  readonly dashboards: ReadonlyArray<CompiledDashboardAsset>;
  readonly preflight: CompiledPlatformPreflightPlan;
};

export function emitPlatformAssetsPlan(
  assets: CompiledPlatformAssetsIR,
  bindings: PlatformAssetBindings,
  options?: { readonly appId?: string }
): EmittedPlatformAssetsPlan {
  const queryLibraries = (assets.queryLibraries ?? []).map((ql) =>
    compileQueryLibraryAsset(ql, bindings)
  );
  const dashboards = (assets.dashboards ?? []).map((db) => compileDashboardAsset(db, bindings));
  const folderPlan = compileFolderTreePlan(assets.folders ?? [], bindings, options);
  const preflight = compileSecretsAndIntegrationsPlan({
    secrets: assets.secrets,
    integrations: assets.integrations,
  });
  return {
    queryLibraries,
    folderPlan,
    dashboards,
    preflight,
  };
}
