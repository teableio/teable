import * as Effect from 'effect/Effect';
import type * as Schema from 'effect/Schema';
import type {
  AuthGuard,
  AuthIdentityDef,
  EntityDef,
  MiddlewareDef,
  RoutineDef,
  WorkflowDef,
} from './dsl';
import {
  DomainCompileError,
  type AuthActorConditionIR,
  type AuthActorValueRefIR,
  type AuthorityAccessLevel,
  type AuthorityFieldRestriction,
  type AuthorityMeTokenIR,
  type AuthorityNodeGrantIR,
  type AuthorityTableGrantIR,
  type AuthzPolicyRuleIR,
  type CompiledAuthorityMatrixIR,
  type CompiledAuthorityRoleIR,
  type CompiledAuthGuardIR,
  type CompiledAuthzPolicyIR,
  type FilterOp,
  type QueryPredicateIR,
} from './types';
import { isReadonlyArray, type ExtendedWorkflowDef } from './workflow-dsl';
import {
  collectTreeSubtreeNodes,
  isArtifactDef,
  isTreeDef,
  isTreeNodeRef,
  type AnyTreeNodeRef,
  type ArtifactDef,
  type TreeDef,
  type TreeNodeKind,
  type TreeNodeRef,
} from './tree-dsl';

export type AuthorityRoleRef = string | AuthorityRoleDef;

export type AuthorityFolderRefLike = {
  readonly _kind: 'Folder';
  readonly name: string;
};

export type AuthorityDashboardRefLike = {
  readonly _kind: 'Dashboard';
  readonly name: string;
};

export type ExtendedAuthorityNodeType = 'workflow' | 'routine' | 'app' | 'folder' | 'dashboard';

export type ExplicitAuthorityNodeRef = {
  readonly type: ExtendedAuthorityNodeType;
  readonly id: string;
};

export type DirectAuthorityNodeRef =
  | WorkflowDef
  | ExtendedWorkflowDef
  | RoutineDef
  | AuthorityFolderRefLike
  | AuthorityDashboardRefLike
  | ArtifactDef
  | AnyTreeNodeRef
  | 'app'
  | ExplicitAuthorityNodeRef;

export type DirectAuthorityNodeTarget = DirectAuthorityNodeRef;

export type LazyAuthorityNodeTarget = () => DirectAuthorityNodeTarget;

export type AuthorityNodeTarget = DirectAuthorityNodeRef | LazyAuthorityNodeTarget;

export type ExtendedAuthorityNodeTarget = AuthorityNodeTarget;

export type TreeAuthorityOptions = {
  readonly tableAccess?: AuthorityAccessLevel;
  readonly tableDeny?: ReadonlyArray<string>;
  readonly includeFolder?: boolean;
  readonly includeDescendants?: boolean;
};

export type DirectTreeAuthorityTarget = AnyTreeNodeRef | TreeDef;

export type TreeAuthorityTarget = DirectTreeAuthorityTarget | (() => DirectTreeAuthorityTarget);

export type ExtendedAuthorityNodeGrantIR = {
  readonly nodeType: TreeNodeKind;
  readonly resourceType?: string;
  readonly targetName?: string;
  readonly targetPath?: string;
  readonly nodeId?: string;
  readonly enabled?: boolean;
};

export type DeferredAuthorityNodeEntry = {
  readonly target: ExtendedAuthorityNodeTarget;
  readonly enabled: boolean;
};

export type DeferredAuthorityOp =
  | { readonly kind: 'grant'; readonly grant: ExtendedAuthorityTableGrantIR }
  | {
      readonly kind: 'node';
      readonly target: ExtendedAuthorityNodeTarget;
      readonly enabled: boolean;
    }
  | {
      readonly kind: 'tree';
      readonly target: TreeAuthorityTarget;
      readonly enabled: boolean;
      readonly opts?: TreeAuthorityOptions;
    };

export type AuthorityFilterGroupIR = {
  readonly _kind: 'AuthorityFilterGroup';
  readonly conjunction: 'and' | 'or';
  readonly items: ReadonlyArray<AuthorityFilterExprIR>;
};

export type AuthorityFilterExprIR = QueryPredicateIR | AuthorityFilterGroupIR;

export type AuthorityRowFilterHelpers = {
  readonly me: AuthorityMeTokenIR;
  readonly and: typeof and;
  readonly or: typeof or;
};

export type AuthorityGrantSpec<E extends EntityDef = EntityDef> = {
  readonly access: AuthorityAccessLevel;
  readonly deny?: ReadonlyArray<string>;
  readonly views?: ReadonlyArray<string>;
  readonly where?: (
    f: E['f'],
    entity: E
  ) => AuthorityFilterExprIR | ReadonlyArray<AuthorityFilterExprIR>;
  readonly rowFilter?: (
    f: E['f'],
    helpers: AuthorityRowFilterHelpers,
    entity: E
  ) => AuthorityFilterExprIR | ReadonlyArray<AuthorityFilterExprIR>;
  readonly conjunction?: 'and' | 'or';
  readonly fields?: Partial<Record<keyof E['fields'] & string, AuthorityFieldRestriction>>;
  readonly enabled?: boolean;
};

export type ExtendedAuthorityGrantSpec<E extends EntityDef = EntityDef> = AuthorityGrantSpec<E>;

export type ExtendedAuthorityTableGrantIR = {
  readonly entity: string;
  readonly access: AuthorityAccessLevel;
  readonly deny?: ReadonlyArray<string>;
  readonly views?: ReadonlyArray<string>;
  readonly where?: ReadonlyArray<AuthorityFilterExprIR>;
  readonly rowFilter?: AuthorityFilterExprIR;
  readonly conjunction?: 'and' | 'or';
  readonly fields?: Readonly<Record<string, AuthorityFieldRestriction>>;
  readonly enabled?: boolean;
};

export type CompiledExtendedAuthorityRoleIR = {
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly users?: ReadonlyArray<string>;
  readonly departments?: ReadonlyArray<string>;
  readonly grants: ReadonlyArray<ExtendedAuthorityTableGrantIR>;
  readonly nodes: ReadonlyArray<ExtendedAuthorityNodeGrantIR>;
  readonly hasRunHandler?: boolean;
  readonly traceError?: string;
};

export type CompiledExtendedAuthorityMatrixIR = {
  readonly enabled: boolean;
  readonly defaultRole?: string | null;
  readonly admins?: ReadonlyArray<string>;
  readonly prune?: boolean;
  readonly roles: ReadonlyArray<CompiledExtendedAuthorityRoleIR>;
};

export type AuthorityRoleContext = {
  readonly me: AuthorityMeTokenIR;
  readonly and: (...items: ReadonlyArray<AuthorityFilterExprIR>) => AuthorityFilterGroupIR;
  readonly or: (...items: ReadonlyArray<AuthorityFilterExprIR>) => AuthorityFilterGroupIR;
  grant<E extends EntityDef>(
    entity: E | TreeNodeRef<'entity', E>,
    spec: AuthorityGrantSpec<E>
  ): Effect.Effect<void, never>;
  allowNode(target: AuthorityNodeTarget): Effect.Effect<void, never>;
  denyNode(target: AuthorityNodeTarget): Effect.Effect<void, never>;
  allowTree(target: TreeAuthorityTarget, opts?: TreeAuthorityOptions): Effect.Effect<void, never>;
  denyTree(target: TreeAuthorityTarget, opts?: TreeAuthorityOptions): Effect.Effect<void, never>;
};

export type ExtendedAuthorityRoleContext = AuthorityRoleContext;

export type AuthorityRoleLegacyContext = Omit<
  AuthorityRoleContext,
  'grant' | 'allowTree' | 'denyTree'
> & {
  grant<E extends EntityDef>(entity: E, spec: AuthorityGrantSpec<E>): Effect.Effect<void, never>;
  allowTree?(target: TreeAuthorityTarget, opts?: TreeAuthorityOptions): Effect.Effect<void, never>;
  denyTree?(target: TreeAuthorityTarget, opts?: TreeAuthorityOptions): Effect.Effect<void, never>;
};

export type AuthorityRoleRunFn = {
  bivarianceHack(ctx: AuthorityRoleContext): Effect.Effect<void, never>;
}['bivarianceHack'];

export type AuthorityRoleInvokeFn = {
  bivarianceHack(ctx: AuthorityRoleLegacyContext): Effect.Effect<void, never>;
}['bivarianceHack'];

export type ExtendedAuthorityRoleRunFn = AuthorityRoleRunFn;

export type AuthorityRoleSpec = {
  readonly description?: string;
  readonly enabled?: boolean;
  readonly users?: ReadonlyArray<string>;
  readonly departments?: ReadonlyArray<string>;
  readonly run: AuthorityRoleRunFn;
};

export type ExtendedAuthorityRoleSpec = AuthorityRoleSpec;

export type AuthorityRoleDef = {
  readonly _kind: 'AuthorityRole';
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly users?: ReadonlyArray<string>;
  readonly departments?: ReadonlyArray<string>;
  readonly run: AuthorityRoleInvokeFn;
  readonly grants: ReadonlyArray<AuthorityTableGrantIR>;
  readonly nodes: ReadonlyArray<AuthorityNodeGrantIR>;
  readonly retrace?: () => void;
  readonly toIR: () => CompiledAuthorityRoleIR;
};

export type ExtendedAuthorityRoleDef = {
  readonly _kind: 'AuthorityRole';
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly users?: ReadonlyArray<string>;
  readonly departments?: ReadonlyArray<string>;
  readonly run: AuthorityRoleInvokeFn;
  readonly grants: ReadonlyArray<ExtendedAuthorityTableGrantIR>;
  readonly nodes: ReadonlyArray<ExtendedAuthorityNodeGrantIR>;
  readonly retrace?: () => void;
  readonly toIR: () => CompiledExtendedAuthorityRoleIR;
};

export type ExtendedAuthorityRoleRef = AuthorityRoleRef | ExtendedAuthorityRoleDef;

export type AuthorityMatrixSpec = {
  readonly enabled?: boolean;
  readonly defaultRole?: AuthorityRoleRef | null;
  readonly admins?: ReadonlyArray<string>;
  readonly prune?: boolean;
  readonly roles: ReadonlyArray<AuthorityRoleDef>;
};

export type ExtendedAuthorityMatrixSpec = {
  readonly enabled?: boolean;
  readonly defaultRole?: ExtendedAuthorityRoleRef | null;
  readonly admins?: ReadonlyArray<string>;
  readonly prune?: boolean;
  readonly roles: ReadonlyArray<ExtendedAuthorityRoleDef>;
};

export type AuthorityMatrixDef = {
  readonly _kind: 'AuthorityMatrix';
  readonly enabled: boolean;
  readonly defaultRole?: string | null;
  readonly admins?: ReadonlyArray<string>;
  readonly prune: boolean;
  readonly roles: ReadonlyArray<AuthorityRoleDef>;
  readonly toIR: () => CompiledAuthorityMatrixIR;
};

export type ExtendedAuthorityMatrixDef = {
  readonly _kind: 'AuthorityMatrix';
  readonly enabled: boolean;
  readonly defaultRole?: string | null;
  readonly admins?: ReadonlyArray<string>;
  readonly prune: boolean;
  readonly roles: ReadonlyArray<ExtendedAuthorityRoleDef>;
  readonly toIR: () => CompiledExtendedAuthorityMatrixIR;
};

export declare const AuthzOnboardingLockoutSymbol: unique symbol;

export type AuthzOnboardingLockoutError<Reason extends string = string> = {
  readonly [AuthzOnboardingLockoutSymbol]: Reason;
};

export type AuthActorConditionIRWithRisk<Risk extends string = never> = AuthActorConditionIR & {
  readonly __lockoutRisk?: (r: Risk) => Risk;
};

type OnboardingRiskBoolField = 'active' | 'isActive' | 'enabled' | 'verified';

type BoolEqLockoutRisk<FieldName extends string, V> = FieldName extends OnboardingRiskBoolField
  ? true extends V
    ? `${FieldName}.eq(true) locks out newly onboarded users; use opt-out ctx.forbidIf(profile.status.eq('Disabled')) or ctx.forbidIf(profile.${FieldName}.eq(false))`
    : never
  : never;

type BoolNeqLockoutRisk<FieldName extends string, V> = FieldName extends OnboardingRiskBoolField
  ? true extends V
    ? `${FieldName}.neq(true) locks out newly onboarded users; use opt-out ctx.forbidIf(profile.status.eq('Disabled')) or ctx.forbidIf(profile.${FieldName}.eq(false))`
    : never
  : never;

type RoleEmptyLockoutRisk<
  FieldName extends string,
  Op extends 'isEmpty' | 'isNotEmpty',
> = FieldName extends 'role'
  ? `profile.role.${Op}() locks out newly onboarded users before role assignment`
  : never;

export type AuthzActorFieldHandle<
  T = unknown,
  FieldName extends string = string,
> = AuthActorValueRefIR & {
  readonly __phantom?: (value: T) => void;
  eq<const V extends T>(value: V): AuthActorConditionIRWithRisk<BoolEqLockoutRisk<FieldName, V>>;
  neq<const V extends T>(value: V): AuthActorConditionIRWithRisk<BoolNeqLockoutRisk<FieldName, V>>;
  in(values: ReadonlyArray<T>): AuthActorConditionIRWithRisk<never>;
  gt(value: T): AuthActorConditionIRWithRisk<never>;
  gte(value: T): AuthActorConditionIRWithRisk<never>;
  lt(value: T): AuthActorConditionIRWithRisk<never>;
  lte(value: T): AuthActorConditionIRWithRisk<never>;
  contains(value: string): AuthActorConditionIRWithRisk<never>;
  doesNotContain(value: string): AuthActorConditionIRWithRisk<never>;
  isEmpty(): AuthActorConditionIRWithRisk<RoleEmptyLockoutRisk<FieldName, 'isEmpty'>>;
  isNotEmpty(): AuthActorConditionIRWithRisk<RoleEmptyLockoutRisk<FieldName, 'isNotEmpty'>>;
};

export type AuthzActorProfileProxy<P extends EntityDef | undefined> = [P] extends [EntityDef]
  ? [string] extends [keyof P['fields'] & string]
    ? Readonly<Record<string, AuthzActorFieldHandle<unknown, string>>>
    : {
        readonly [K in keyof P['fields'] & string]: AuthzActorFieldHandle<
          Schema.Schema.Type<P['fields'][K]>,
          K
        >;
      }
  : Readonly<Record<string, AuthzActorFieldHandle<unknown, string>>>;

export type AuthzActorProxy<P extends EntityDef | undefined = EntityDef> = {
  readonly userId: AuthzActorFieldHandle<string>;
  readonly email: AuthzActorFieldHandle<string>;
  readonly profile: AuthzActorProfileProxy<P>;
  hasRole(roles: AuthorityRoleRef | ReadonlyArray<AuthorityRoleRef>): AuthActorConditionIR;
  field(name: string): AuthzActorFieldHandle<unknown>;
};

export type AuthzWhereFn<E extends EntityDef> = {
  bivarianceHack(f: E['f'], entity: E): QueryPredicateIR | ReadonlyArray<QueryPredicateIR>;
}['bivarianceHack'];

export type AuthzRequireRecordOpts = {
  readonly conjunction?: 'and' | 'or';
  readonly message?: string;
};

export type AuthzRequireRecordWithTarget<E extends EntityDef> = {
  <T extends EntityDef>(
    entity: T,
    where: AuthzWhereFn<T>,
    opts?: AuthzRequireRecordOpts
  ): Effect.Effect<void, never>;
  (where: AuthzWhereFn<E>, opts?: AuthzRequireRecordOpts): Effect.Effect<void, never>;
};

export type AuthzRequireRecordWithoutTarget = {
  <T extends EntityDef>(
    entity: T,
    where: AuthzWhereFn<T>,
    opts?: AuthzRequireRecordOpts
  ): Effect.Effect<void, never>;
};

type HideableFieldName<E extends EntityDef | undefined> = [E] extends [EntityDef]
  ? [string] extends [keyof E['fields'] & string]
    ? string
    : keyof E['fields'] & string
  : string;

export type AuthzPolicyContext<
  P extends EntityDef | undefined = EntityDef,
  E extends EntityDef | undefined = undefined,
> = {
  readonly actor: AuthzActorProxy<P>;
  allowIf(
    cond: AuthActorConditionIR | ReadonlyArray<AuthActorConditionIR>
  ): Effect.Effect<void, never>;
  forbidIf<const Risk extends string = never>(
    cond: AuthActorConditionIRWithRisk<Risk> | ReadonlyArray<AuthActorConditionIRWithRisk<Risk>>,
    message?: string
  ): [Risk] extends [never]
    ? Effect.Effect<void, never>
    : Effect.Effect<void, never, AuthzOnboardingLockoutError<Risk>>;
  requireRole(
    roles: AuthorityRoleRef | ReadonlyArray<AuthorityRoleRef>,
    message?: string
  ): Effect.Effect<void, never>;
  requireActor<const Risk extends string = never>(
    cond: AuthActorConditionIRWithRisk<Risk> | ReadonlyArray<AuthActorConditionIRWithRisk<Risk>>,
    message?: string
  ): [Risk] extends [never]
    ? Effect.Effect<void, never>
    : Effect.Effect<void, never, AuthzOnboardingLockoutError<Risk>>;
  readonly requireRecord: [E] extends [EntityDef]
    ? [EntityDef] extends [E]
      ? AuthzRequireRecordWithTarget<EntityDef>
      : AuthzRequireRecordWithTarget<E>
    : AuthzRequireRecordWithoutTarget;
  hideFields(
    fields: ReadonlyArray<HideableFieldName<E> | (string & Record<never, never>)>,
    opts?: { readonly forAllActors?: boolean }
  ): Effect.Effect<void, never>;
};

export type AuthzProfileOf<I extends AuthIdentityDef | undefined> = I extends undefined
  ? undefined
  : I extends { readonly profile?: infer P }
    ? P extends EntityDef
      ? P
      : EntityDef | undefined
    : EntityDef | undefined;

export type AuthzPolicyRunFn<
  P extends EntityDef | undefined = EntityDef,
  E extends EntityDef | undefined = undefined,
> = {
  bivarianceHack(ctx: AuthzPolicyContext<P, E>): Effect.Effect<void, never>;
}['bivarianceHack'];

export type AuthzPolicySpec<
  I extends AuthIdentityDef | undefined = AuthIdentityDef | undefined,
  E extends EntityDef | undefined = EntityDef | undefined,
> = {
  readonly identity?: I;
  readonly target?: E;
  readonly roles?: ReadonlyArray<AuthorityRoleRef>;
  run?(ctx: AuthzPolicyContext<AuthzProfileOf<I>, E>): Effect.Effect<void, never>;
};

export type AuthzPolicyGuard = AuthGuard & {
  readonly name: string;
  readonly policy: CompiledAuthzPolicyIR;
  run?(
    ctx: AuthzPolicyContext<EntityDef | undefined, EntityDef | undefined>
  ): Effect.Effect<void, never>;
};

export type AuthzPolicyMiddleware = MiddlewareDef & {
  readonly policy: CompiledAuthzPolicyIR;
  readonly identity?: AuthIdentityDef;
  run?(
    ctx: AuthzPolicyContext<EntityDef | undefined, EntityDef | undefined>
  ): Effect.Effect<void, never>;
};

export const AUTHORITY_ME_TOKEN: AuthorityMeTokenIR = {
  _kind: 'AuthorityMeToken',
  value: 'Me',
};

export function isAuthorityMeToken(value: unknown): value is AuthorityMeTokenIR {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'AuthorityMeToken'
  );
}

export function normalizeAuthorityMeToken(value: AuthorityMeTokenIR): AuthorityMeTokenIR {
  return { _kind: 'AuthorityMeToken', value: value.value };
}

export function isAuthActorValueRef(value: unknown): value is AuthActorValueRefIR {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'AuthActorValueRef'
  );
}

export function normalizeAuthActorValueRef(ref: AuthActorValueRefIR): AuthActorValueRefIR {
  return {
    _kind: 'AuthActorValueRef',
    source: ref.source,
    ...(ref.field ? { field: ref.field } : {}),
  };
}

export function resolveAuthorityRoleName(role: ExtendedAuthorityRoleRef): string {
  return typeof role === 'string' ? role : role.name;
}

export function resolveAuthorityRoleNames(
  roles: ReadonlyArray<ExtendedAuthorityRoleRef>
): string[] {
  return roles.map(resolveAuthorityRoleName);
}

function normalizePredicatesList(
  raw: QueryPredicateIR | ReadonlyArray<QueryPredicateIR> | undefined
): ReadonlyArray<QueryPredicateIR> | undefined {
  if (!raw) return undefined;
  return isReadonlyArray<QueryPredicateIR>(raw) ? raw : [raw];
}

function normalizeFieldRestrictions(
  fields: Readonly<Record<string, AuthorityFieldRestriction | undefined>> | undefined
): Readonly<Record<string, AuthorityFieldRestriction>> | undefined {
  if (!fields) return undefined;
  const out: Record<string, AuthorityFieldRestriction> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) {
      out[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  return out;
}

function makeAuthorityFilterGroup(
  conjunction: 'and' | 'or',
  items: ReadonlyArray<AuthorityFilterExprIR>
): AuthorityFilterGroupIR {
  return {
    _kind: 'AuthorityFilterGroup',
    conjunction,
    items: [...items],
  };
}

export function isAuthorityFilterGroup(value: unknown): value is AuthorityFilterGroupIR {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'AuthorityFilterGroup'
  );
}

export function and(...items: ReadonlyArray<AuthorityFilterExprIR>): AuthorityFilterGroupIR {
  return makeAuthorityFilterGroup('and', items);
}

export function or(...items: ReadonlyArray<AuthorityFilterExprIR>): AuthorityFilterGroupIR {
  return makeAuthorityFilterGroup('or', items);
}

function normalizeFilterExprList(
  raw: AuthorityFilterExprIR | ReadonlyArray<AuthorityFilterExprIR> | undefined
): ReadonlyArray<AuthorityFilterExprIR> | undefined {
  if (!raw) return undefined;
  return isReadonlyArray<AuthorityFilterExprIR>(raw) ? raw : [raw];
}

export function isLazyAuthorityNodeTarget(
  target: ExtendedAuthorityNodeTarget
): target is LazyAuthorityNodeTarget {
  return typeof target === 'function';
}

export function resolveDirectAuthorityNodeTarget(
  target: DirectAuthorityNodeTarget,
  enabled: boolean
): ExtendedAuthorityNodeGrantIR {
  const disabledFlag = enabled ? {} : { enabled: false as const };
  if (target === 'app') {
    return { nodeType: 'app', ...disabledFlag };
  }
  if (isTreeNodeRef(target)) {
    if (target.nodeKind === 'entity') {
      throw new DomainCompileError([
        {
          code: 'INVALID_AUTHORITY_NODE_TARGET',
          path: `Tree.${target.path}`,
          message: `Cannot pass entity TreeNodeRef '${target.path}' to allowNode/denyNode; use ctx.grant(node, ...) or ctx.allowTree(...)`,
        },
      ]);
    }
    const targetName =
      target.targetName ?? (target.nodeKind === 'folder' ? target.label : undefined);
    return {
      nodeType: target.nodeKind,
      resourceType: target.resourceType,
      ...(targetName !== undefined ? { targetName } : {}),
      targetPath: target.path,
      ...disabledFlag,
    };
  }
  if (isArtifactDef(target)) {
    return {
      nodeType: 'artifact',
      resourceType: 'artifact',
      targetName: target.name,
      ...disabledFlag,
    };
  }
  if ('type' in target) {
    return { nodeType: target.type, nodeId: target.id, ...disabledFlag };
  }
  switch (target._kind) {
    case 'Workflow':
      return { nodeType: 'workflow', targetName: target.name, ...disabledFlag };
    case 'Routine':
      return { nodeType: 'routine', targetName: target.name, ...disabledFlag };
    case 'Folder':
      return { nodeType: 'folder', targetName: target.name, ...disabledFlag };
    case 'Dashboard':
      return { nodeType: 'dashboard', targetName: target.name, ...disabledFlag };
  }
}

export function resolveAuthorityNodeTarget(
  target: ExtendedAuthorityNodeTarget,
  enabled: boolean
): ExtendedAuthorityNodeGrantIR {
  const direct = isLazyAuthorityNodeTarget(target) ? target() : target;
  return resolveDirectAuthorityNodeTarget(direct, enabled);
}

function unwrapAuthorityEntity<E extends EntityDef>(entityOrRef: E | TreeNodeRef<'entity', E>): E {
  if (isTreeNodeRef(entityOrRef)) {
    if (entityOrRef.nodeKind !== 'entity') {
      throw new DomainCompileError([
        {
          code: 'INVALID_AUTHORITY_ENTITY_REF',
          path: `Tree.${entityOrRef.path}`,
          message: `ctx.grant(...) requires an EntityDef or entity TreeNodeRef, got '${entityOrRef.nodeKind}' at '${entityOrRef.path}'`,
        },
      ]);
    }
    return entityOrRef.target;
  }
  return entityOrRef;
}

function expandTreeAuthorityTarget(
  target: TreeAuthorityTarget,
  enabled: boolean,
  opts?: TreeAuthorityOptions
): {
  readonly grants: ReadonlyArray<ExtendedAuthorityTableGrantIR>;
  readonly nodes: ReadonlyArray<ExtendedAuthorityNodeGrantIR>;
} {
  const resolved = typeof target === 'function' ? target() : target;
  const includeFolder = opts?.includeFolder ?? true;
  const includeDescendants = opts?.includeDescendants ?? true;

  let collected: ReadonlyArray<AnyTreeNodeRef>;
  if (isTreeDef(resolved)) {
    collected = includeDescendants
      ? collectTreeSubtreeNodes(resolved, { includeRoot: true })
      : resolved.roots;
  } else if (isTreeNodeRef(resolved)) {
    if (resolved.nodeKind === 'folder') {
      collected = includeDescendants
        ? collectTreeSubtreeNodes(resolved, { includeRoot: includeFolder })
        : includeFolder
          ? [resolved]
          : [];
    } else {
      collected = includeDescendants
        ? collectTreeSubtreeNodes(resolved, { includeRoot: true })
        : [resolved];
    }
  } else {
    throw new DomainCompileError([
      {
        code: 'INVALID_TREE_AUTHORITY_TARGET',
        path: 'Authority.tree',
        message:
          'allowTree/denyTree target must be a TreeDef, TreeNodeRef, or lazy thunk returning one',
      },
    ]);
  }

  const grants: ExtendedAuthorityTableGrantIR[] = [];
  const nodes: ExtendedAuthorityNodeGrantIR[] = [];
  const tableAccess = opts?.tableAccess ?? 'viewer';
  const tableDeny = opts?.tableDeny?.length ? [...opts.tableDeny] : undefined;

  for (const node of collected) {
    if (node.nodeKind === 'entity') {
      const entityName = node.targetName ?? node.label;
      grants.push({
        entity: entityName,
        access: tableAccess,
        ...(tableDeny ? { deny: tableDeny } : {}),
        ...(enabled ? {} : { enabled: false }),
      });
      continue;
    }
    nodes.push(resolveDirectAuthorityNodeTarget(node, enabled));
  }

  return { grants, nodes };
}

function deduplicateAuthorityTableGrants(
  grants: ReadonlyArray<ExtendedAuthorityTableGrantIR>
): ExtendedAuthorityTableGrantIR[] {
  const map = new Map<string, ExtendedAuthorityTableGrantIR>();
  for (const grant of grants) {
    map.delete(grant.entity);
    map.set(grant.entity, grant);
  }
  return Array.from(map.values());
}

const SINGLETON_TARGET_NODE_TYPES = new Set<string>(['workflow', 'routine', 'dashboard']);

function deduplicateAuthorityNodeGrants(
  nodes: ReadonlyArray<ExtendedAuthorityNodeGrantIR>
): ExtendedAuthorityNodeGrantIR[] {
  const map = new Map<string, ExtendedAuthorityNodeGrantIR>();
  for (const node of nodes) {
    const discriminator = node.targetPath ?? node.targetName ?? node.nodeId ?? '';
    const key = `${node.nodeType}::${discriminator}`;
    if (SINGLETON_TARGET_NODE_TYPES.has(node.nodeType) && node.targetName) {
      if (!node.targetPath) {
        for (const [existingKey, existingNode] of map.entries()) {
          if (
            existingNode.nodeType === node.nodeType &&
            existingNode.targetName === node.targetName
          ) {
            map.delete(existingKey);
          }
        }
      } else {
        map.delete(`${node.nodeType}::${node.targetName}`);
      }
    }
    map.delete(key);
    map.set(key, node);
  }
  return Array.from(map.values());
}

function mergeAuthorityRowFilter<E extends EntityDef>(
  entity: E,
  spec: AuthorityGrantSpec<E>,
  rowHelpers: AuthorityRowFilterHelpers
): {
  readonly where?: ReadonlyArray<AuthorityFilterExprIR>;
  readonly rowFilter?: AuthorityFilterExprIR;
} {
  const where = spec.where ? normalizeFilterExprList(spec.where(entity.f, entity)) : undefined;
  const rawRowFilter = spec.rowFilter ? spec.rowFilter(entity.f, rowHelpers, entity) : undefined;
  if (rawRowFilter === undefined) {
    return where ? { where: [...where] } : {};
  }
  if (isReadonlyArray<AuthorityFilterExprIR>(rawRowFilter)) {
    return { where: where ? [...where, ...rawRowFilter] : [...rawRowFilter] };
  }
  if (where && where.length > 0) {
    return { where: [...where, rawRowFilter] };
  }
  return { rowFilter: rawRowFilter };
}

function buildAuthorityTableGrant<E extends EntityDef>(
  entity: E,
  spec: AuthorityGrantSpec<E>,
  rowHelpers: AuthorityRowFilterHelpers
): ExtendedAuthorityTableGrantIR {
  const filterPart = mergeAuthorityRowFilter(entity, spec, rowHelpers);
  const fields = normalizeFieldRestrictions(spec.fields);
  return {
    entity: entity.name,
    access: spec.access,
    ...(spec.deny ? { deny: [...spec.deny] } : {}),
    ...(spec.views !== undefined ? { views: [...spec.views] } : {}),
    ...filterPart,
    ...(spec.conjunction ? { conjunction: spec.conjunction } : {}),
    ...(fields ? { fields } : {}),
    ...(spec.enabled !== undefined ? { enabled: spec.enabled } : {}),
  };
}

export type CapturedAuthorityRoleTrace = {
  readonly grants: ReadonlyArray<ExtendedAuthorityTableGrantIR>;
  readonly deferredNodes: ReadonlyArray<DeferredAuthorityNodeEntry>;
  readonly orderedOps?: ReadonlyArray<DeferredAuthorityOp>;
  readonly error?: string;
};

export type MaterializedAuthorityRoleTrace = {
  readonly grants: ReadonlyArray<ExtendedAuthorityTableGrantIR>;
  readonly nodes: ReadonlyArray<ExtendedAuthorityNodeGrantIR>;
  readonly error?: string;
};

/**
 * Captures grants and deferred node entries from `run` WITHOUT invoking lazy
 * node thunks `() => Target` yet. Safe to call even before target workflows,
 * routines, folders, or dashboards are initialized.
 */
export function captureDeferredAuthorityRole(
  run: ExtendedAuthorityRoleRunFn
): CapturedAuthorityRoleTrace {
  const grants: ExtendedAuthorityTableGrantIR[] = [];
  const deferredNodes: DeferredAuthorityNodeEntry[] = [];
  const orderedOps: DeferredAuthorityOp[] = [];
  const rowHelpers: AuthorityRowFilterHelpers = {
    me: AUTHORITY_ME_TOKEN,
    and,
    or,
  };

  const ctx: ExtendedAuthorityRoleContext = {
    me: AUTHORITY_ME_TOKEN,
    and,
    or,
    grant(entityOrRef, spec) {
      return Effect.sync(() => {
        const entity = unwrapAuthorityEntity(entityOrRef);
        const built = buildAuthorityTableGrant(entity, spec, rowHelpers);
        grants.push(built);
        orderedOps.push({ kind: 'grant', grant: built });
      });
    },
    allowNode(target) {
      return Effect.sync(() => {
        deferredNodes.push({ target, enabled: true });
        orderedOps.push({ kind: 'node', target, enabled: true });
      });
    },
    denyNode(target) {
      return Effect.sync(() => {
        deferredNodes.push({ target, enabled: false });
        orderedOps.push({ kind: 'node', target, enabled: false });
      });
    },
    allowTree(target, opts) {
      return Effect.sync(() => {
        orderedOps.push({ kind: 'tree', target, enabled: true, opts });
      });
    },
    denyTree(target, opts) {
      return Effect.sync(() => {
        orderedOps.push({ kind: 'tree', target, enabled: false, opts });
      });
    },
  };

  try {
    Effect.runSync(run(ctx));
    return { grants, deferredNodes, orderedOps };
  } catch (err) {
    return {
      grants,
      deferredNodes,
      orderedOps,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Evaluates all deferred/lazy node targets after module initialization completes.
 */
export function materializeDeferredAuthorityRole(
  captured: CapturedAuthorityRoleTrace
): MaterializedAuthorityRoleTrace {
  const rawGrants: ExtendedAuthorityTableGrantIR[] = [];
  const rawNodes: ExtendedAuthorityNodeGrantIR[] = [];
  let error = captured.error;

  if (captured.orderedOps) {
    for (const op of captured.orderedOps) {
      try {
        if (op.kind === 'grant') {
          rawGrants.push(op.grant);
        } else if (op.kind === 'node') {
          rawNodes.push(resolveAuthorityNodeTarget(op.target, op.enabled));
        } else {
          const expanded = expandTreeAuthorityTarget(op.target, op.enabled, op.opts);
          rawGrants.push(...expanded.grants);
          rawNodes.push(...expanded.nodes);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        error = error ? `${error}; ${msg}` : msg;
      }
    }
  } else {
    rawGrants.push(...captured.grants);
    for (const entry of captured.deferredNodes) {
      try {
        rawNodes.push(resolveAuthorityNodeTarget(entry.target, entry.enabled));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        error = error ? `${error}; ${msg}` : msg;
      }
    }
  }

  return {
    grants: deduplicateAuthorityTableGrants(rawGrants),
    nodes: deduplicateAuthorityNodeGrants(rawNodes),
    ...(error ? { error } : {}),
  };
}

export function traceExtendedAuthorityRole(
  run: ExtendedAuthorityRoleRunFn
): MaterializedAuthorityRoleTrace {
  return materializeDeferredAuthorityRole(captureDeferredAuthorityRole(run));
}

function buildAuthorityRoleDef(
  name: string,
  spec: AuthorityRoleSpec | ExtendedAuthorityRoleSpec,
  retryOnError: boolean
): ExtendedAuthorityRoleDef {
  let cached: MaterializedAuthorityRoleTrace | undefined;

  const ensureTraced = (): MaterializedAuthorityRoleTrace => {
    if (!cached || (retryOnError && cached.error)) {
      cached = traceExtendedAuthorityRole(spec.run);
    }
    return cached;
  };

  return {
    _kind: 'AuthorityRole',
    name,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.enabled !== undefined ? { enabled: spec.enabled } : {}),
    ...(spec.users ? { users: [...spec.users] } : {}),
    ...(spec.departments ? { departments: [...spec.departments] } : {}),
    run: spec.run,
    get grants(): ReadonlyArray<ExtendedAuthorityTableGrantIR> {
      return ensureTraced().grants;
    },
    get nodes(): ReadonlyArray<ExtendedAuthorityNodeGrantIR> {
      return ensureTraced().nodes;
    },
    retrace() {
      cached = undefined;
    },
    toIR: (): CompiledExtendedAuthorityRoleIR => {
      const traced = ensureTraced();
      return {
        name,
        ...(spec.description !== undefined ? { description: spec.description } : {}),
        ...(spec.enabled !== undefined ? { enabled: spec.enabled } : {}),
        ...(spec.users ? { users: [...spec.users] } : {}),
        ...(spec.departments ? { departments: [...spec.departments] } : {}),
        grants: traced.grants,
        nodes: traced.nodes,
        hasRunHandler: true,
        ...(traced.error ? { traceError: traced.error } : {}),
      };
    },
  };
}

/**
 * Creates a TDZ-safe Authority role whose `run` handler and any lazy `() => Target`
 * node thunks are traced lazily (only when `.grants`, `.nodes`, or `.toIR()` is read),
 * eliminating `Cannot access '...' before initialization` regardless of declaration order.
 */
export function createLazyAuthorityRole(
  name: string,
  spec: ExtendedAuthorityRoleSpec
): ExtendedAuthorityRoleDef {
  return buildAuthorityRoleDef(name, spec, false);
}

function buildAuthorityMatrixDef(spec: AuthorityMatrixSpec): AuthorityMatrixDef;
function buildAuthorityMatrixDef(spec: ExtendedAuthorityMatrixSpec): ExtendedAuthorityMatrixDef;
function buildAuthorityMatrixDef(
  spec: AuthorityMatrixSpec | ExtendedAuthorityMatrixSpec
): AuthorityMatrixDef {
  const enabled = spec.enabled ?? true;
  const defaultRole =
    spec.defaultRole === null
      ? null
      : spec.defaultRole !== undefined
        ? resolveAuthorityRoleName(spec.defaultRole)
        : undefined;
  const prune = spec.prune ?? false;
  const roles: ReadonlyArray<AuthorityRoleDef> = [...spec.roles];

  return {
    _kind: 'AuthorityMatrix',
    enabled,
    ...(defaultRole !== undefined ? { defaultRole } : {}),
    ...(spec.admins ? { admins: [...spec.admins] } : {}),
    prune,
    roles,
    toIR: (): CompiledAuthorityMatrixIR => ({
      enabled,
      ...(defaultRole !== undefined ? { defaultRole } : {}),
      ...(spec.admins ? { admins: [...spec.admins] } : {}),
      ...(prune ? { prune: true } : {}),
      roles: roles.map((r) => r.toIR()),
    }),
  };
}

export const Authority = {
  role(name: string, spec: AuthorityRoleSpec): AuthorityRoleDef {
    return buildAuthorityRoleDef(name, spec, true);
  },

  matrix(spec: AuthorityMatrixSpec): AuthorityMatrixDef {
    return buildAuthorityMatrixDef(spec);
  },
};

export const ExtendedAuthority = {
  role: createLazyAuthorityRole,

  matrix(spec: ExtendedAuthorityMatrixSpec): ExtendedAuthorityMatrixDef {
    return buildAuthorityMatrixDef(spec);
  },
} as const;

function makeActorFieldHandle<T = unknown>(
  source: AuthActorValueRefIR['source'],
  field?: string
): AuthzActorFieldHandle<T> {
  const cond = (operator: FilterOp | 'in', value?: unknown): AuthActorConditionIR => ({
    kind: 'actorField',
    source,
    ...(field ? { field } : {}),
    operator,
    ...(value !== undefined ? { value } : {}),
  });
  return {
    _kind: 'AuthActorValueRef',
    source,
    ...(field ? { field } : {}),
    eq: (value) => cond('is', value),
    neq: (value) => cond('isNot', value),
    in: (values) => cond('in', [...values]),
    gt: (value) => cond('isGreater', value),
    gte: (value) => cond('isGreaterEqual', value),
    lt: (value) => cond('isLess', value),
    lte: (value) => cond('isLessEqual', value),
    contains: (value) => cond('contains', value),
    doesNotContain: (value) => cond('doesNotContain', value),
    isEmpty: () => cond('isEmpty', null),
    isNotEmpty: () => cond('isNotEmpty', null),
  };
}

function makeAuthzActorProxy<P extends EntityDef | undefined>(): AuthzActorProxy<P> {
  const target: Record<string, AuthzActorFieldHandle<unknown>> = {};
  const profileProxy: AuthzActorProfileProxy<P> = new Proxy(target, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return makeActorFieldHandle('profileField', prop);
    },
  });

  return {
    userId: makeActorFieldHandle<string>('userId'),
    email: makeActorFieldHandle<string>('email'),
    profile: profileProxy,
    hasRole(roles) {
      const list = Array.isArray(roles) ? roles : [roles];
      return { kind: 'hasRole', roles: resolveAuthorityRoleNames(list) };
    },
    field(name: string) {
      return makeActorFieldHandle('profileField', name);
    },
  };
}

function toConditionsList(
  cond: AuthActorConditionIR | ReadonlyArray<AuthActorConditionIR>
): ReadonlyArray<AuthActorConditionIR> {
  return isReadonlyArray<AuthActorConditionIR>(cond) ? cond : [cond];
}

function resolveRequireRecordArgs<T extends EntityDef>(
  targetEntity: EntityDef | undefined,
  entityOrFn: T | AuthzWhereFn<EntityDef>,
  fnOrOpts?: AuthzWhereFn<T> | AuthzRequireRecordOpts,
  maybeOpts?: AuthzRequireRecordOpts
): {
  readonly entity?: EntityDef;
  readonly predicates: ReadonlyArray<QueryPredicateIR>;
  readonly opts?: AuthzRequireRecordOpts;
  readonly missingEntityError?: string;
} {
  if (typeof entityOrFn === 'function') {
    if (!targetEntity) {
      return {
        predicates: [],
        missingEntityError:
          'requireRecord((f) => ...) requires a target entity on Auth.authorize(..., { target: Entity }) or passing entity explicitly as requireRecord(Entity, (f) => ...)',
      };
    }
    const raw = entityOrFn(targetEntity.f, targetEntity);
    return {
      entity: targetEntity,
      predicates: normalizePredicatesList(raw) ?? [],
      opts: typeof fnOrOpts === 'function' ? undefined : fnOrOpts,
    };
  }
  const ent = entityOrFn;
  if (typeof fnOrOpts !== 'function') {
    return { predicates: [] };
  }
  const raw = fnOrOpts(ent.f, ent);
  return {
    entity: ent,
    predicates: normalizePredicatesList(raw) ?? [],
    opts: maybeOpts,
  };
}

function traceAuthzPolicy(params: {
  readonly name: string;
  readonly targetEntity?: EntityDef;
  readonly staticRoles?: ReadonlyArray<string>;
  readonly run?: AuthzPolicyRunFn<EntityDef | undefined, EntityDef | undefined>;
}): CompiledAuthzPolicyIR {
  const rules: AuthzPolicyRuleIR[] = [];
  if (!params.run) {
    if (params.staticRoles && params.staticRoles.length > 0) {
      rules.push({ kind: 'requireRole', roles: [...params.staticRoles] });
    }
    return {
      name: params.name,
      ...(params.targetEntity ? { targetEntity: params.targetEntity.name } : {}),
      rules,
    };
  }

  function requireRecordImpl<T extends EntityDef>(
    entity: T,
    where: AuthzWhereFn<T>,
    opts?: AuthzRequireRecordOpts
  ): Effect.Effect<void, never>;
  function requireRecordImpl(
    where: AuthzWhereFn<EntityDef>,
    opts?: AuthzRequireRecordOpts
  ): Effect.Effect<void, never>;
  function requireRecordImpl<T extends EntityDef>(
    entityOrFn: T | AuthzWhereFn<EntityDef>,
    fnOrOpts?: AuthzWhereFn<T> | AuthzRequireRecordOpts,
    maybeOpts?: AuthzRequireRecordOpts
  ): Effect.Effect<void, never> {
    return Effect.sync(() => {
      const resolved = resolveRequireRecordArgs(
        params.targetEntity,
        entityOrFn,
        fnOrOpts,
        maybeOpts
      );
      if (resolved.missingEntityError) {
        throw new DomainCompileError([
          {
            code: 'AUTHZ_REQUIRE_RECORD_MISSING_ENTITY',
            path: params.name,
            message: resolved.missingEntityError,
          },
        ]);
      }
      rules.push({
        kind: 'requireRecord',
        ...(resolved.entity ? { entity: resolved.entity.name } : {}),
        ...(resolved.opts?.conjunction ? { conjunction: resolved.opts.conjunction } : {}),
        predicates: [...resolved.predicates],
        ...(resolved.opts?.message ? { message: resolved.opts.message } : {}),
      });
    });
  }

  function makeAuthzRuleEffect<Risk extends string>(
    pushRule: () => void
  ): [Risk] extends [never]
    ? Effect.Effect<void, never>
    : Effect.Effect<void, never, AuthzOnboardingLockoutError<Risk>>;
  function makeAuthzRuleEffect(pushRule: () => void): Effect.Effect<void, never> {
    return Effect.sync(pushRule);
  }

  let traceError: string | undefined;
  const ctx: AuthzPolicyContext<EntityDef | undefined, EntityDef> = {
    actor: makeAuthzActorProxy<EntityDef | undefined>(),
    allowIf(cond) {
      return Effect.sync(() => {
        rules.push({ kind: 'allowIf', conditions: [...toConditionsList(cond)] });
      });
    },
    forbidIf<const Risk extends string = never>(
      cond: AuthActorConditionIRWithRisk<Risk> | ReadonlyArray<AuthActorConditionIRWithRisk<Risk>>,
      message?: string
    ) {
      return makeAuthzRuleEffect<Risk>(() => {
        rules.push({
          kind: 'forbidIf',
          conditions: [...toConditionsList(cond)],
          ...(message ? { message } : {}),
        });
      });
    },
    requireRole(roles, message) {
      return Effect.sync(() => {
        const list = Array.isArray(roles) ? roles : [roles];
        rules.push({
          kind: 'requireRole',
          roles: resolveAuthorityRoleNames(list),
          ...(message ? { message } : {}),
        });
      });
    },
    requireActor<const Risk extends string = never>(
      cond: AuthActorConditionIRWithRisk<Risk> | ReadonlyArray<AuthActorConditionIRWithRisk<Risk>>,
      message?: string
    ) {
      return makeAuthzRuleEffect<Risk>(() => {
        rules.push({
          kind: 'requireActor',
          conditions: [...toConditionsList(cond)],
          ...(message ? { message } : {}),
        });
      });
    },
    requireRecord: requireRecordImpl,
    hideFields(fields, opts) {
      return Effect.sync(() => {
        rules.push({
          kind: 'hideFields',
          fields: [...fields],
          ...(opts?.forAllActors ? { forAllActors: true } : {}),
        });
      });
    },
  };

  try {
    Effect.runSync(params.run(ctx));
  } catch (err) {
    traceError = err instanceof Error ? err.message : String(err);
  }

  return {
    name: params.name,
    ...(params.targetEntity ? { targetEntity: params.targetEntity.name } : {}),
    rules,
    ...(traceError ? { traceError } : {}),
  };
}

export function createAuthorizeGuard<
  I extends AuthIdentityDef | undefined = AuthIdentityDef | undefined,
  E extends EntityDef | undefined = EntityDef | undefined,
>(name: string, spec: AuthzPolicySpec<I, E>): AuthzPolicyGuard {
  const staticRoles = spec.roles ? resolveAuthorityRoleNames(spec.roles) : undefined;
  const widenedSpec: AuthzPolicySpec<AuthIdentityDef | undefined, EntityDef | undefined> = spec;
  const runHandler = widenedSpec.run;
  const policy = traceAuthzPolicy({
    name,
    targetEntity: spec.target,
    staticRoles,
    run: runHandler,
  });
  const mode: AuthGuard['mode'] = staticRoles && staticRoles.length > 0 ? 'role' : 'required';

  return {
    _kind: 'AuthGuard',
    name,
    mode,
    identity: spec.identity,
    ...(staticRoles ? { roles: staticRoles } : {}),
    policy,
    ...(runHandler ? { run: runHandler } : {}),
    toIR: (): CompiledAuthGuardIR => ({
      mode,
      ...(staticRoles ? { roles: [...staticRoles] } : {}),
      ...(spec.identity ? { identity: spec.identity.toIR() } : {}),
      policies: [policy],
    }),
  };
}

export function createAuthorizeMiddleware<
  I extends AuthIdentityDef | undefined = AuthIdentityDef | undefined,
  E extends EntityDef | undefined = EntityDef | undefined,
>(name: string, spec: AuthzPolicySpec<I, E>): AuthzPolicyMiddleware {
  const staticRoles = spec.roles ? resolveAuthorityRoleNames(spec.roles) : [];
  const widenedSpec: AuthzPolicySpec<AuthIdentityDef | undefined, EntityDef | undefined> = spec;
  const runHandler = widenedSpec.run;
  const policy = traceAuthzPolicy({
    name,
    targetEntity: spec.target,
    staticRoles: staticRoles.length > 0 ? staticRoles : undefined,
    run: runHandler,
  });
  return {
    _kind: 'Middleware',
    name,
    roles: staticRoles,
    policy,
    ...(spec.identity ? { identity: spec.identity } : {}),
    ...(runHandler ? { run: runHandler } : {}),
  };
}
