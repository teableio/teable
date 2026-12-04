import {
  isAuthorityFilterGroup,
  isAuthorityMeToken,
  type AuthorityFilterExprIR,
  type CompiledExtendedAuthorityMatrixIR,
  type CompiledExtendedAuthorityRoleIR,
  type ExtendedAuthorityNodeType,
  type ExtendedAuthorityTableGrantIR,
} from '../core/authority-dsl';
import type {
  AuthorityFieldRestriction,
  CompiledAuthorityMatrixIR,
  CompiledAuthorityRoleIR,
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  DomainBindings,
  QueryPredicateIR,
  TreeNodeBindingMeta,
} from '../core/types';

export type EmittedAuthorityNodeConfig = {
  readonly nodeType: ExtendedAuthorityNodeType;
  readonly nodeId: string;
  readonly enabled?: boolean;
};

export type TeableFilterItem = {
  readonly fieldId: string;
  readonly operator: string;
  readonly value: unknown;
};

export type TeableFilterSet = {
  readonly conjunction: 'and' | 'or';
  readonly filterSet: ReadonlyArray<TeableFilterItem | TeableFilterSet>;
};

export type EmittedAuthorityFilterItem = TeableFilterItem;

export type EmittedAuthorityRowFilter = TeableFilterSet;

export type EmittedAuthorityTableGrant = {
  readonly tableId: string;
  readonly access: 'editor' | 'commenter' | 'viewer';
  readonly deny?: string[];
  readonly views?: string[];
  readonly enabledViewIds?: string[];
  readonly rowFilter?: TeableFilterSet;
  readonly recordFilter?: TeableFilterSet;
  readonly fields?: Record<string, AuthorityFieldRestriction>;
  readonly enabled?: boolean;
};

export type EmittedDepartmentMemberSyncDto = {
  readonly userIds?: string[];
  readonly departmentIds?: string[];
};

export type EmittedAuthorityRoleConfig = {
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly members?: {
    readonly users?: string[];
    readonly departments?: string[];
  };
  readonly memberSyncPayload?: EmittedDepartmentMemberSyncDto;
  readonly permissions: EmittedAuthorityTableGrant[];
  readonly nodes?: EmittedAuthorityNodeConfig[];
};

export type EmittedAuthorityConfigFile = {
  readonly version: 1;
  readonly defaultRole?: string | null;
  readonly admins?: string[];
  readonly roles: EmittedAuthorityRoleConfig[];
};

export type EmittedAuthorityPlan = {
  readonly enabled: boolean;
  readonly prune: boolean;
  readonly warnings: ReadonlyArray<string>;
  readonly config: EmittedAuthorityConfigFile;
  readonly hashInput: {
    readonly enabled: boolean;
    readonly prune: boolean;
    readonly config: EmittedAuthorityConfigFile;
  };
};

export type EmitAuthorityPlanOptions = {
  readonly appId?: string;
  readonly folders?: Readonly<Record<string, string>>;
  readonly dashboards?: Readonly<Record<string, string>>;
  readonly departments?: Readonly<Record<string, string>>;
  readonly tree?: Readonly<Record<string, TreeNodeBindingMeta | string>>;
  readonly includeCanonicalAliases?: boolean;
};

export type ExtendedAuthorityBindings = Omit<DomainBindings, 'folders' | 'dashboards' | 'tree'> & {
  readonly folders?: Readonly<Record<string, string>>;
  readonly dashboards?: Readonly<Record<string, string>>;
  readonly departments?: Readonly<Record<string, string>>;
  readonly tree?: Readonly<Record<string, TreeNodeBindingMeta | string>>;
};

export type EmittedExtendedAuthorityNodeConfig = EmittedAuthorityNodeConfig;

export type EmittedExtendedAuthorityTableGrant = EmittedAuthorityTableGrant;

export type EmittedExtendedAuthorityRoleConfig = {
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly members?: {
    readonly users?: string[];
    readonly departments?: string[];
  };
  readonly memberSyncPayload?: EmittedDepartmentMemberSyncDto;
  readonly permissions: EmittedExtendedAuthorityTableGrant[];
  readonly nodes: EmittedExtendedAuthorityNodeConfig[];
};

export type EmittedExtendedAuthorityConfigFile = {
  readonly version: 1;
  readonly defaultRole?: string | null;
  readonly admins?: string[];
  readonly roles: EmittedExtendedAuthorityRoleConfig[];
};

export type EmittedExtendedAuthorityPlan = {
  readonly enabled: boolean;
  readonly prune: boolean;
  readonly warnings: ReadonlyArray<string>;
  readonly config: EmittedExtendedAuthorityConfigFile;
  readonly hashInput: {
    readonly enabled: boolean;
    readonly prune: boolean;
    readonly config: EmittedExtendedAuthorityConfigFile;
  };
};

export type EmitExtendedAuthorityOptions = {
  readonly appId?: string;
  readonly authority?: CompiledExtendedAuthorityMatrixIR;
  readonly folders?: Readonly<Record<string, string>>;
  readonly dashboards?: Readonly<Record<string, string>>;
  readonly departments?: Readonly<Record<string, string>>;
  readonly tree?: Readonly<Record<string, TreeNodeBindingMeta | string>>;
};

type AuthorityBindingLike = DomainBindings | ExtendedAuthorityBindings;

type AuthorityCompileContext = {
  readonly appId?: string;
  readonly folders?: Readonly<Record<string, string>>;
  readonly dashboards?: Readonly<Record<string, string>>;
  readonly departments?: Readonly<Record<string, string>>;
  readonly tree?: Readonly<Record<string, TreeNodeBindingMeta | string>>;
  readonly includeCanonicalAliases: boolean;
  readonly preserveLegacyMultiUserMeOp: boolean;
};

export function compileTeableMembershipFilter(params: {
  readonly fieldId: string;
  readonly operator: 'isAnyOf' | 'isNoneOf';
  readonly values: ReadonlyArray<unknown>;
  readonly fieldIr?: CompiledFieldIR;
}):
  | { readonly fieldId: string; readonly operator: string; readonly value: unknown }
  | {
      readonly conjunction: 'and' | 'or';
      readonly filterSet: ReadonlyArray<{
        readonly fieldId: string;
        readonly operator: string;
        readonly value: unknown;
      }>;
    } {
  const { fieldId, operator, values, fieldIr } = params;
  const isNone = operator === 'isNoneOf';
  const fType = fieldIr?.type;
  const isMultiField =
    fType === 'multipleSelect' ||
    (fType === 'user' && Boolean(fieldIr?.userIsMultiple)) ||
    (fType === 'link' &&
      (fieldIr?.link?.relationship === 'oneMany' || fieldIr?.link?.relationship === 'manyMany'));
  if (isMultiField) {
    return {
      fieldId,
      operator: isNone ? 'hasNoneOf' : 'hasAnyOf',
      value: [...values],
    };
  }
  const isNativeSingleAnyOf =
    fType === 'singleSelect' ||
    fType === 'user' ||
    fType === 'createdBy' ||
    fType === 'lastModifiedBy' ||
    fType === 'link';
  if (isNativeSingleAnyOf) {
    return {
      fieldId,
      operator,
      value: [...values],
    };
  }
  return {
    conjunction: isNone ? 'and' : 'or',
    filterSet: values.map((v) => ({
      fieldId,
      operator: isNone ? 'isNot' : 'is',
      value: v,
    })),
  };
}

function compileMeTokenFilterItem(params: {
  readonly fieldId: string;
  readonly operator: string;
  readonly fieldIr: CompiledFieldIR | undefined;
  readonly preserveLegacyMultiUserMeOp: boolean;
}): TeableFilterItem {
  const { fieldId, operator, fieldIr, preserveLegacyMultiUserMeOp } = params;
  if (fieldIr?.type === 'user' && fieldIr.userIsMultiple) {
    const resolvedOp = preserveLegacyMultiUserMeOp
      ? operator
      : operator === 'is'
        ? 'hasAnyOf'
        : operator === 'isNot'
          ? 'hasNoneOf'
          : operator;
    return { fieldId, operator: resolvedOp, value: ['Me'] };
  }
  return { fieldId, operator, value: 'Me' };
}

function compilePredicateToFilterItem(params: {
  readonly pred: QueryPredicateIR;
  readonly entityName: string;
  readonly entityBinding: DomainBindings['entities'][string];
  readonly entityIr: CompiledEntityIR | undefined;
  readonly warnings: string[];
  readonly preserveLegacyMultiUserMeOp: boolean;
}): TeableFilterItem | TeableFilterSet | undefined {
  const { pred, entityName, entityBinding, entityIr, warnings, preserveLegacyMultiUserMeOp } =
    params;
  const fieldId = entityBinding.fields[pred.field];
  if (!fieldId) {
    warnings.push(`Missing bound field '${entityName}.${pred.field}' in authority rowFilter`);
    return undefined;
  }

  if (pred.operator === 'isEmpty' || pred.operator === 'isNotEmpty') {
    return { fieldId, operator: pred.operator, value: null };
  }

  const fieldIr = entityIr?.fields.find((f) => f.logicalName === pred.field);
  if ((pred.operator === 'isAnyOf' || pred.operator === 'isNoneOf') && Array.isArray(pred.value)) {
    return compileTeableMembershipFilter({
      fieldId,
      operator: pred.operator,
      values: pred.value,
      fieldIr,
    });
  }

  if (isAuthorityMeToken(pred.value)) {
    return compileMeTokenFilterItem({
      fieldId,
      operator: pred.operator,
      fieldIr,
      preserveLegacyMultiUserMeOp,
    });
  }

  return {
    fieldId,
    operator: pred.operator,
    value: pred.value ?? null,
  };
}

function compileFilterExprNode(params: {
  readonly expr: AuthorityFilterExprIR;
  readonly entityName: string;
  readonly entityBinding: DomainBindings['entities'][string];
  readonly entityIr: CompiledEntityIR | undefined;
  readonly warnings: string[];
  readonly preserveLegacyMultiUserMeOp: boolean;
}): TeableFilterItem | TeableFilterSet | undefined {
  const { expr, entityName, entityBinding, entityIr, warnings, preserveLegacyMultiUserMeOp } =
    params;
  if (!isAuthorityFilterGroup(expr)) {
    return compilePredicateToFilterItem({
      pred: expr,
      entityName,
      entityBinding,
      entityIr,
      warnings,
      preserveLegacyMultiUserMeOp,
    });
  }

  const filterSet: Array<TeableFilterItem | TeableFilterSet> = [];
  for (const child of expr.items) {
    const compiled = compileFilterExprNode({
      expr: child,
      entityName,
      entityBinding,
      entityIr,
      warnings,
      preserveLegacyMultiUserMeOp,
    });
    if (compiled) filterSet.push(compiled);
  }
  return filterSet.length > 0 ? { conjunction: expr.conjunction, filterSet } : undefined;
}

function compileRowFilterInternal(params: {
  readonly entityName: string;
  readonly rowFilter?: AuthorityFilterExprIR;
  readonly where?: ReadonlyArray<AuthorityFilterExprIR>;
  readonly conjunction?: 'and' | 'or';
  readonly entityBinding: DomainBindings['entities'][string];
  readonly entityIr?: CompiledEntityIR;
  readonly warnings?: string[];
  readonly preserveLegacyMultiUserMeOp: boolean;
}): TeableFilterSet | undefined {
  const { entityName, rowFilter, where, entityBinding, entityIr, preserveLegacyMultiUserMeOp } =
    params;
  const conjunction = params.conjunction ?? 'and';
  const warnings = params.warnings ?? [];
  const hasWhere = Boolean(where && where.length > 0);

  if (rowFilter && !hasWhere) {
    const compiled = compileFilterExprNode({
      expr: rowFilter,
      entityName,
      entityBinding,
      entityIr,
      warnings,
      preserveLegacyMultiUserMeOp,
    });
    if (!compiled) return undefined;
    return 'filterSet' in compiled ? compiled : { conjunction, filterSet: [compiled] };
  }

  const exprList: AuthorityFilterExprIR[] = [...(where ?? []), ...(rowFilter ? [rowFilter] : [])];
  const filterSet = exprList
    .map((expr) =>
      compileFilterExprNode({
        expr,
        entityName,
        entityBinding,
        entityIr,
        warnings,
        preserveLegacyMultiUserMeOp,
      })
    )
    .filter((item): item is TeableFilterItem | TeableFilterSet => item !== undefined);

  return filterSet.length > 0 ? { conjunction, filterSet } : undefined;
}

/**
 * Compiles general authority row filters (flat `QueryPredicateIR[]` or nested
 * `and`/`or` `AuthorityFilterExprIR` trees, including `Me` tokens and unary
 * `isEmpty`/`isNotEmpty`) into Teable's `IFilterSet` (`recordFilter`).
 */
export function compileRowFilterToIFilterSet(params: {
  readonly entityName: string;
  readonly rowFilter?: AuthorityFilterExprIR;
  readonly where?: ReadonlyArray<AuthorityFilterExprIR>;
  readonly conjunction?: 'and' | 'or';
  readonly entityBinding: DomainBindings['entities'][string];
  readonly entityIr?: CompiledEntityIR;
  readonly warnings?: string[];
}): TeableFilterSet | undefined {
  return compileRowFilterInternal({
    ...params,
    preserveLegacyMultiUserMeOp: false,
  });
}

function compileGrantFields(
  grantFields: Readonly<Record<string, AuthorityFieldRestriction>> | undefined,
  entityName: string,
  fieldMap: Readonly<Record<string, string>>,
  warnings: string[]
): Record<string, AuthorityFieldRestriction> | undefined {
  if (!grantFields) return undefined;
  const compiled: Record<string, AuthorityFieldRestriction> = {};
  for (const [fieldName, restriction] of Object.entries(grantFields)) {
    const fieldId = fieldMap[fieldName];
    if (!fieldId) {
      warnings.push(
        `Unknown bound field '${entityName}.${fieldName}' in authority field restriction`
      );
      continue;
    }
    compiled[fieldId] = Array.isArray(restriction) ? [...restriction] : restriction;
  }
  return compiled;
}

function compileGrantViews(
  grantViews: ReadonlyArray<string> | undefined,
  entityName: string,
  viewMap: Readonly<Record<string, string>>,
  warnings: string[]
): string[] | undefined {
  if (grantViews === undefined) return undefined;
  const ids: string[] = [];
  for (const viewName of grantViews) {
    const viewId = viewMap[viewName];
    if (viewId) {
      ids.push(viewId);
      continue;
    }
    if (viewName.startsWith('viw')) {
      ids.push(viewName);
      continue;
    }
    warnings.push(`Unknown bound view '${entityName}.${viewName}' in authority views grant`);
  }
  return ids;
}

function compileAuthorityTableGrant(params: {
  readonly grant: CompiledAuthorityRoleIR['grants'][number] | ExtendedAuthorityTableGrantIR;
  readonly bindings: AuthorityBindingLike;
  readonly entityIr: CompiledEntityIR | undefined;
  readonly ctx: AuthorityCompileContext;
  readonly warnings: string[];
}): EmittedAuthorityTableGrant | undefined {
  const { grant, bindings, entityIr, ctx, warnings } = params;
  const entityBinding = bindings.entities[grant.entity];
  if (!entityBinding) {
    warnings.push(`Missing entity binding for '${grant.entity}' in authority grant`);
    return undefined;
  }
  const views = compileGrantViews(grant.views, grant.entity, entityBinding.views, warnings);
  const fields = compileGrantFields(grant.fields, grant.entity, entityBinding.fields, warnings);
  const rowFilter = compileRowFilterInternal({
    entityName: grant.entity,
    rowFilter: grant.rowFilter,
    where: grant.where,
    conjunction: grant.conjunction,
    entityBinding,
    entityIr,
    warnings,
    preserveLegacyMultiUserMeOp: ctx.preserveLegacyMultiUserMeOp,
  });
  const emitAliases = ctx.includeCanonicalAliases;
  return {
    tableId: entityBinding.tableId,
    access: grant.access,
    ...(grant.deny?.length ? { deny: [...grant.deny] } : {}),
    ...(views !== undefined ? { views, ...(emitAliases ? { enabledViewIds: views } : {}) } : {}),
    ...(rowFilter ? { rowFilter, ...(emitAliases ? { recordFilter: rowFilter } : {}) } : {}),
    ...(fields ? { fields } : {}),
    ...(grant.enabled !== undefined ? { enabled: grant.enabled } : {}),
  };
}

const PLATFORM_AUTHORITY_NODE_TYPES = new Set<string>([
  'workflow',
  'routine',
  'app',
  'folder',
  'dashboard',
]);

function isPlatformAuthorityNodeType(nodeType: string): nodeType is ExtendedAuthorityNodeType {
  return PLATFORM_AUTHORITY_NODE_TYPES.has(nodeType);
}

function resolveAuthorityNodeId(
  node: CompiledAuthorityRoleIR['nodes'][number] | CompiledExtendedAuthorityRoleIR['nodes'][number],
  bindings: AuthorityBindingLike,
  ctx: AuthorityCompileContext
): string | undefined {
  if (node.nodeId) return node.nodeId;
  const targetPath = 'targetPath' in node ? node.targetPath : undefined;
  const treeBinding = targetPath
    ? (ctx.tree?.[targetPath] ?? bindings.tree?.[targetPath])
    : undefined;
  if (treeBinding !== undefined) {
    if (typeof treeBinding === 'string') return treeBinding;
    if (node.nodeType === 'folder') {
      if (treeBinding.resourceId) return treeBinding.resourceId;
    } else if (treeBinding.resourceId ?? treeBinding.nodeId) {
      return treeBinding.resourceId ?? treeBinding.nodeId;
    }
  }
  if (node.nodeType === 'app') return ctx.appId;
  const target = node.targetName;
  switch (node.nodeType) {
    case 'workflow':
      return target ? bindings.workflows[target] : undefined;
    case 'routine':
      return target ? bindings.routines[target] : undefined;
    case 'folder': {
      const ctxFolder =
        (targetPath ? ctx.folders?.[targetPath] : undefined) ??
        (target ? ctx.folders?.[target] : undefined);
      if (ctxFolder) return ctxFolder;
      const boundFolder =
        (targetPath ? bindings.folders?.[targetPath] : undefined) ??
        (target ? bindings.folders?.[target] : undefined);
      if (!boundFolder) return undefined;
      if (typeof boundFolder === 'string') return boundFolder;
      return targetPath ? boundFolder.resourceId : boundFolder.nodeId;
    }
    case 'dashboard': {
      if (!target) return undefined;
      const boundDash = bindings.dashboards?.[target];
      return (
        ctx.dashboards?.[target] ?? (typeof boundDash === 'string' ? boundDash : boundDash?.id)
      );
    }
    default:
      return undefined;
  }
}

function compileAuthorityRoleNodes(params: {
  readonly role: CompiledAuthorityRoleIR | CompiledExtendedAuthorityRoleIR;
  readonly bindings: AuthorityBindingLike;
  readonly ctx: AuthorityCompileContext;
  readonly warnings: string[];
}): EmittedExtendedAuthorityNodeConfig[] {
  const { role, bindings, ctx, warnings } = params;
  const nodes: EmittedExtendedAuthorityNodeConfig[] = [];
  for (const node of role.nodes) {
    const targetPath = 'targetPath' in node ? node.targetPath : undefined;
    const label = node.targetName ?? targetPath ?? 'current app';
    const resolvedId = resolveAuthorityNodeId(node, bindings, ctx);
    if (!isPlatformAuthorityNodeType(node.nodeType)) {
      warnings.push(
        resolvedId
          ? `Role '${role.name}': skipping non-platform ${node.nodeType} node (${label})`
          : `Role '${role.name}': skipping unresolved ${node.nodeType} node (${label})`
      );
      continue;
    }
    if (!resolvedId) {
      warnings.push(`Role '${role.name}': skipping unresolved ${node.nodeType} node (${label})`);
      continue;
    }
    nodes.push({
      nodeType: node.nodeType,
      nodeId: resolvedId,
      ...(node.enabled !== undefined ? { enabled: node.enabled } : {}),
    });
  }
  return nodes;
}

function buildAuthorityRoleMembership(
  role: CompiledAuthorityRoleIR | CompiledExtendedAuthorityRoleIR,
  departmentMap: Readonly<Record<string, string>>,
  includeCanonicalAliases: boolean
): Pick<EmittedExtendedAuthorityRoleConfig, 'members' | 'memberSyncPayload'> {
  const users = role.users ? [...new Set(role.users)] : undefined;
  const departments = role.departments
    ? [...new Set(role.departments.map((d) => departmentMap[d] ?? d))]
    : undefined;
  if (users === undefined && departments === undefined) return {};
  return {
    members: {
      ...(users !== undefined ? { users } : {}),
      ...(departments !== undefined ? { departments } : {}),
    },
    ...(includeCanonicalAliases
      ? {
          memberSyncPayload: {
            ...(users !== undefined ? { userIds: users } : {}),
            ...(departments !== undefined ? { departmentIds: departments } : {}),
          },
        }
      : {}),
  };
}

function compileAuthorityRoleConfig(params: {
  readonly role: CompiledAuthorityRoleIR | CompiledExtendedAuthorityRoleIR;
  readonly bindings: AuthorityBindingLike;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly ctx: AuthorityCompileContext;
  readonly warnings: string[];
}): EmittedExtendedAuthorityRoleConfig {
  const { role, bindings, entityMap, ctx, warnings } = params;
  const permissions = role.grants
    .map((grant) =>
      compileAuthorityTableGrant({
        grant,
        bindings,
        entityIr: entityMap.get(grant.entity),
        ctx,
        warnings,
      })
    )
    .filter((x): x is EmittedExtendedAuthorityTableGrant => x !== undefined);
  const nodes = compileAuthorityRoleNodes({ role, bindings, ctx, warnings });
  const bindingsDepartments = 'departments' in bindings ? bindings.departments : undefined;
  const membership = buildAuthorityRoleMembership(
    role,
    { ...bindingsDepartments, ...ctx.departments },
    ctx.includeCanonicalAliases
  );
  return {
    name: role.name,
    ...(role.description !== undefined ? { description: role.description } : {}),
    ...(role.enabled !== undefined ? { enabled: role.enabled } : {}),
    ...membership,
    permissions,
    nodes,
  };
}

function compileAuthorityPlanCore(params: {
  readonly ir: CompiledDomainIR;
  readonly bindings: AuthorityBindingLike;
  readonly authority: CompiledAuthorityMatrixIR | CompiledExtendedAuthorityMatrixIR | undefined;
  readonly ctx: AuthorityCompileContext;
}): EmittedExtendedAuthorityPlan | null {
  const { ir, bindings, authority, ctx } = params;
  if (!authority) return null;

  const warnings: string[] = [];
  const entityMap = new Map(ir.entities.map((e) => [e.name, e] as const));
  const roles = authority.roles.map((role) =>
    compileAuthorityRoleConfig({
      role,
      bindings,
      entityMap,
      ctx,
      warnings,
    })
  );

  const config: EmittedExtendedAuthorityConfigFile = {
    version: 1,
    ...(authority.defaultRole !== undefined ? { defaultRole: authority.defaultRole } : {}),
    ...(authority.admins !== undefined ? { admins: [...authority.admins] } : {}),
    roles,
  };
  const enabled = authority.enabled;
  const prune = Boolean(authority.prune);

  return {
    enabled,
    prune,
    warnings,
    config,
    hashInput: { enabled, prune, config },
  };
}

export function emitAuthorityPlan(
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  options?: EmitAuthorityPlanOptions
): EmittedAuthorityPlan | null {
  return compileAuthorityPlanCore({
    ir,
    bindings,
    authority: ir.authority,
    ctx: {
      appId: options?.appId,
      folders: options?.folders,
      dashboards: options?.dashboards,
      departments: options?.departments,
      tree: options?.tree,
      includeCanonicalAliases: Boolean(options?.includeCanonicalAliases),
      preserveLegacyMultiUserMeOp: true,
    },
  });
}

export function emitExtendedAuthorityPlan(
  ir: CompiledDomainIR,
  bindings: ExtendedAuthorityBindings,
  options?: EmitExtendedAuthorityOptions
): EmittedExtendedAuthorityPlan | null {
  return compileAuthorityPlanCore({
    ir,
    bindings,
    authority: options?.authority ?? ir.authority,
    ctx: {
      appId: options?.appId,
      folders: options?.folders,
      dashboards: options?.dashboards,
      departments: options?.departments,
      tree: options?.tree,
      includeCanonicalAliases: true,
      preserveLegacyMultiUserMeOp: false,
    },
  });
}
