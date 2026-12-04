import { isAppReactiveTrigger } from '../shared/workflow';
import { isEmailCapableIntegration, resolveEmailIntegrationSpec } from '../core/domain-services';
import type { WorkflowStepIR } from '../core/types';
import type { CompiledQueryLibraryIR } from '../core/platform-assets-dsl';
import type { CompiledTreeNodeIR } from '../core/tree-dsl';
import type {
  AuthActorConditionIR,
  AuthzPolicyRuleIR,
  CompiledAuthzPolicyIR,
  CompiledCommandIR,
  CompiledDomainIR,
  CompiledPageIR,
  CompiledQueryIR,
  DomainBindings,
  TreeNodeBindingMeta,
} from '../core/types';
import { NEXTJS_RUNTIME_TEMPLATES } from '../generated/nextjs-runtime-templates';
import { emitDataQueryManifest } from './data-query';
import { emitQueryLibraryRuntimeSnippet } from './platform-assets';
import type { DomainTargetGenerateOptions, GeneratedFile } from './target';
import {
  requiresModelDecide,
  computeCommandAffectedEntities,
  computeCommandAffectedQueries,
  extractEffectiveGuard,
  toCamelCase,
  toPascalCase,
  toSagaSymbolNames,
  type RealtimeChannelMeta,
} from './target-shared';
import { TsModuleBuilder, type TsModuleDirective } from './ts-builder';

export const SCALAR_INFERRED = new Set(['number', 'string', 'boolean', 'date']);
export const COMPUTED_KINDS = new Set([
  'formula',
  'rollup',
  'lookup',
  'conditionalRollup',
  'conditionalLookup',
]);

export const csv = (s: string): string[] => s.split(',');

export const JS_RESERVED = new Set(
  csv(
    'break,case,catch,class,const,continue,debugger,default,delete,do,else,enum,export,extends,false,finally,for,function,if,import,in,instanceof,new,null,return,super,switch,this,throw,true,typeof,var,void,while,with,await,yield'
  )
);

export const CORE_RUNTIME_REEXPORTS = csv(
  'AnonymousDomainAuthLayer,AttachmentFieldSpecSchema,AttachmentIdSchema,AuthGuardMetaSchema,AuthzConditionMetaSchema,AuthzPolicyMetaSchema,AuthzPredicateMetaSchema,AuthzRuleMetaSchema,BaseIdSchema,CommandIdSchema,DomainAccessError,DomainAuthService,DomainCommandReceiptSchema,DomainErrorCategorySchema,DomainEventBusService,DomainModelHooksService,DomainObserverService,DomainOperationError,DomainRepositoryService,DomainSagaCompensationErrorSchema,DomainSagaStepReceiptSchema,DomainSessionSchema,DomainTraceEventSchema,DomainTraceKindSchema,DomainValidationError,EmailSchema,EntityNameSchema,FieldIdSchema,IdentityIdSchema,InMemoryDomainEventBusLayer,IsoDateTimeSchema,NonNegativeAmountSchema,NonNegativeIntSchema,NormalizedDomainErrorPayloadSchema,NoopDomainModelHooksLayer,PositiveIntSchema,PrincipalIdSchema,RecordIdSchema,ResolvedAuthzRecordScopeSchema,RoleNameSchema,SessionIdSchema,TableIdSchema,UserIdSchema,createDomainAppRuntime,createInProcessEventBus,createObserverChannel,decodeBaseId,decodeCommandId,decodeDomainSession,decodeDomainSessionEffect,decodeDomainSessionOption,decodeEmail,decodeEntityName,decodeFieldId,decodeIdentityId,decodePrincipalId,decodeRecordId,decodeRoleName,decodeSessionId,decodeTableId,decodeUserId,domainErrorHttpStatus,emitDomainTraceEffect,evaluateDomainAuthz,executeDomainSagaSteps,executeDomainReactiveAfterCommand,sendDomainEmailFromEnv,emailIntegrationArguments,emailSendResult,makeDeclarativeReactiveHooksShape,makeDeclarativeReactiveHooksLayer,type DomainReactiveWorkflowsConfig,type DomainEmailSendOpts,type DomainEmailSendResult,handleDomainAttachmentUpload,handleDomainPageGet,handleDomainQueryGet,isDomainSagaExecutionResult,isPlatformAuthDisabled,makeCustomSagaHooksLayer,makeDomainAppLayer,makeDomainAuthLayer,makeDomainModelHooksLayer,makeDomainObserverLayer,makeInMemoryDomainEventBusLayer,makePromiseDomainRepositoryLayer,makeStaticDomainAuthLayer,matchesAuthzRecordScope,normalizeDomainError,requireDomainAccess,requireDomainAccessEffect,resolveDefaultDomainAccess,resolveDefaultDomainAccessEffect,toNonNegativeAmount,validateDomainAttachment,type AttachmentFieldSpec,type AttachmentId,type AuthGuardMeta,type AuthzPolicyMeta,type BaseId,type CommandId,type DomainActionResult,type DomainAppLayerOptions,type DomainAppRuntime,type DomainAppServices,type DomainAttachmentInput,type DomainAttachmentItem,type DomainAttachmentUploadInput,type DomainAttachmentUploadOptions,type DomainAuthAdapter,type DomainAuthShape,type DomainCommandOutput,type DomainCommandReceipt,type DomainErrorCategory,type DomainEventBus,type DomainEventBusShape,type DomainGetHandler,type DomainModelHookResult,type DomainModelHooksShape,type DomainObserver,type DomainObserverShape,type DomainPromiseRepositoryAdapter,type DomainRecord,type DomainRepositoryShape,type DomainRuntimeError,type DomainSagaCompensationError,type DomainSagaExecutionResult,type DomainSagaFailureResult,type DomainSagaHandler,type DomainSagaHandlerContext,type DomainSagaRegistry,type DomainSagaStepDef,type DomainSagaStepReceipt,type DomainSagaStepReceiptBase,type DomainSagaSuccessResult,type DomainServerBridge,type DomainSession,type DomainTraceEvent,type DomainTraceKind,type Email,type EntityName,type EvaluatedAuthzResult,type ExecuteDomainSagaStepsOptions,type FieldId,type IDomainServerBridge,type IdentityId,type IsoDateTime,type NonNegativeAmount,type NonNegativeInt,type NormalizedDomainErrorPayload,type PositiveInt,type PrincipalId,type RecordId,type RequireDomainAccessOptions,type ResolvedAuthzRecordScope,type RoleName,type SessionId,type TableId,type UserId'
);

export const CORE_EFFECTS_REEXPORTS = csv(
  'DomainCommandError,DomainQueryError,DomainSagaError,TypedCommandError,TypedSagaError,createCommandEffect,createQueryEffect,createSagaEffect,defaultRetryOptions,runDomainAction,runDomainEffect,toDomainActionResult,type CreateCommandEffectOptions,type CreateQueryEffectOptions,type CreateSagaEffectOptions,type DomainRuntime,type DomainSagaExecutionResult'
);

export const CORE_REACT_REEXPORTS = csv(
  'ClientDomainError,DomainQueryProvider,actionToEffect,useEffectMutation,waitForComputedConsistency,type ComputedConsistencyResult,type TypedClientDomainError,type UseEffectMutationResult,type WaitUntilComputedOptions'
);

export const UI_REEXPORTS = csv(
  'formatDomainValue,type DomainEntityTablePaginationProps,type DomainFieldMetaLike,type DomainMetricCardProps,type DomainOptionItem,type DomainPageMetaLike,type DomainUiLinkProps,type DomainUiNavigationAdapter,type DomainWorkspaceTab'
);

export const UI_EXPORTS = csv(
  'DomainAppProvider,useDomainAppSnapshot,DomainFieldValue,DomainMetricCard,DomainWorkspaceShell,DomainWorkspacePage,DomainEntityTable,DomainKanban,DomainCommandForm,DomainCommandDialog'
);

const G_ENT =
  'TEntity extends DomainEntityName = DomainEntityName, TRow extends object = Record<string, unknown>';
const G_CMD = 'TCommand extends DomainCommandMetaName = DomainCommandMetaName';

export const UI_ALIASES: ReadonlyArray<readonly [string, string, string?]> = [
  ['DomainAppSnapshotState', 'CoreDomainAppSnapshotState<DomainAppSnapshotData>'],
  ['DomainFieldValueProps', 'CoreDomainFieldValueProps<DomainEntityName>'],
  [
    'DomainWorkspaceShellProps',
    'CoreDomainWorkspaceShellProps<TTab>',
    'TTab extends string = string',
  ],
  ['DomainWorkspacePageProps', 'CoreDomainWorkspacePageProps<DomainPageMetaName>'],
  ['DomainEntityTableProps', 'CoreDomainEntityTableProps<TEntity, TRow>', G_ENT],
  ['DomainKanbanProps', 'CoreDomainKanbanProps<TEntity, TRow>', G_ENT],
  ['DomainCommandFormProps', 'CoreDomainCommandFormProps<TCommand>', G_CMD],
  ['DomainCommandDialogProps', 'CoreDomainCommandDialogProps<TCommand>', G_CMD],
];

export const nb = (headerComment: string, directive?: TsModuleDirective) =>
  new TsModuleBuilder({ directive, headerComment });

export const gf = (path: string, content: string): GeneratedFile => ({ path, content });
export const json = (value: unknown): string => JSON.stringify(value, null, 2);

export const snapsOf = (ir: CompiledDomainIR) =>
  ir.queries.filter((q) => q.params.every((p) => p.optional));

export const irTypeImports = (ir: CompiledDomainIR): ReadonlyArray<string> => [
  ...ir.queries.flatMap((q) => [`${toPascalCase(q.name)}Input`, `${toPascalCase(q.name)}Row`]),
  ...ir.commands.flatMap((c) => [
    `${toPascalCase(c.name)}ErrorTag`,
    `${toPascalCase(c.name)}Input`,
  ]),
  ...(ir.sagas ?? []).flatMap((s) => {
    const syms = toSagaSymbolNames(s.name);
    return [syms.errorTagType, syms.inputType];
  }),
];

export const cmdJson = (ir: CompiledDomainIR, fn: (c: CompiledCommandIR) => unknown): string =>
  json(Object.fromEntries(ir.commands.map((c) => [c.name, fn(c)])));

/** Strip leading `'use client'` / `'use server'` module directives for non-Next targets. */
export function stripUseDirectives(content: string): string {
  return content.replace(/^(?:['"]use (?:client|server)['"];?\s*\n)+/, '');
}

export function pageEffectiveGuard(page: CompiledPageIR) {
  return page.auth || page.middleware.length > 0 || page.middlewarePolicies?.length
    ? extractEffectiveGuard(page)
    : ({ mode: 'public', roles: [] } as const);
}

/** Emit framework-agnostic `_core/` runtime files for Next.js, TanStack Start, or Standalone. */
export function emitCoreRuntimeFiles(
  ir: CompiledDomainIR,
  options: DomainTargetGenerateOptions,
  channels: ReadonlyArray<RealtimeChannelMeta>,
  targetOptions: {
    readonly baseDir: string;
    readonly includeClient: boolean;
    readonly stripDirectives: boolean;
    readonly includeReact?: boolean;
    readonly includeRealtimeReact?: boolean;
  }
): ReadonlyArray<GeneratedFile> {
  const hasRt = options.effectRuntime !== false;
  const includeReact = targetOptions.includeReact !== false;
  const includeRealtimeReact = targetOptions.includeRealtimeReact !== false;
  const hasOps =
    ir.queries.length > 0 ||
    ir.commands.length > 0 ||
    ir.pages.length > 0 ||
    (ir.sagas?.length ?? 0) > 0;
  const specs: ReadonlyArray<readonly [boolean, string]> = [
    [true, 'runtime.ts'],
    [Boolean(options.bindings), 'remote-bridge.ts'],
    [targetOptions.includeClient && ir.commands.length > 0, 'client.ts'],
    [hasRt && hasOps, 'effects.ts'],
    [hasRt && includeReact && hasOps, 'react.ts'],
    [hasRt && includeReact && ir.entities.length > 0, 'ui.tsx'],
    [includeRealtimeReact && channels.length > 0, 'realtime.ts'],
  ];
  return specs
    .filter(([on]) => on)
    .map(([, tpl]) => {
      const source = NEXTJS_RUNTIME_TEMPLATES[tpl];
      if (!source) throw new Error(`Missing embedded Next.js runtime template '${tpl}'`);
      const normalized = targetOptions.stripDirectives ? stripUseDirectives(source) : source;
      return gf(`${targetOptions.baseDir}${tpl}`, normalized);
    });
}

/** Emit wrapper `runtime.ts` delegating core Effect runtime primitives to `./_core/runtime`. */
export function emitWrapperRuntimeTs(
  ir: CompiledDomainIR,
  headerComment: string,
  bindings?: DomainBindings
): string {
  return nb(headerComment)
    .addReExport('./_core/runtime', CORE_RUNTIME_REEXPORTS)
    .addImport('./_core/runtime', ['type DomainEventBus'])
    .addTypeAlias('IDomainEventBus', 'DomainEventBus')
    .addConst('DOMAIN_ENTITY_BINDINGS', json(bindings?.entities ?? {}), { asConst: true })
    .addConst(
      'DOMAIN_QUERY_ENTITIES',
      json(Object.fromEntries(ir.queries.map((q) => [q.name, q.fromEntity]))),
      { asConst: true }
    )
    .addConst(
      'DOMAIN_COMMAND_INVALIDATIONS',
      cmdJson(ir, (c) => computeCommandAffectedQueries(ir, c)),
      { asConst: true }
    )
    .build();
}

export function collectQueryAliases(
  ir: CompiledDomainIR,
  pred: (field: CompiledDomainIR['entities'][number]['fields'][number] | undefined) => boolean
): Record<string, ReadonlyArray<string>> {
  const entities = new Map(ir.entities.map((e) => [e.name, e] as const));
  return Object.fromEntries(
    ir.queries
      .map(
        (q) =>
          [
            q.name,
            q.select
              .filter((s) =>
                pred(entities.get(s.entity)?.fields.find((f) => f.logicalName === s.field))
              )
              .map((s) => s.alias),
          ] as const
      )
      .filter(([, aliases]) => aliases.length > 0)
  );
}

/** Emit zero-dependency `public-routes.ts` route classifier. */
export function emitSharedPublicRoutesTs(ir: CompiledDomainIR, headerComment: string): string {
  const publicRoutes = ir.pages
    .filter((p) => pageEffectiveGuard(p).mode === 'public')
    .map((p) => p.route);
  const protectedRoutes = ir.pages
    .filter((p) => pageEffectiveGuard(p).mode !== 'public')
    .map((p) => p.route);
  return nb(headerComment)
    .addConst('DOMAIN_PUBLIC_ROUTES', json(publicRoutes), {
      typeAnnotation: 'ReadonlyArray<string>',
    })
    .addConst('DOMAIN_PROTECTED_ROUTES', json(protectedRoutes), {
      typeAnnotation: 'ReadonlyArray<string>',
    })
    .addRaw(
      [
        'function matchesRoutePattern(pathname: string, routePattern: string): boolean {',
        '  if (pathname === routePattern) return true;',
        '  const pathSegs = pathname.replace(/^\\/+|\\/+$/g, "").split("/").filter(Boolean);',
        '  const patSegs = routePattern.replace(/^\\/+|\\/+$/g, "").split("/").filter(Boolean);',
        '  if (pathSegs.length !== patSegs.length) return false;',
        '  return patSegs.every((seg, i) => seg.startsWith(":") || seg === pathSegs[i]);',
        '}',
        '',
        'export function isDomainPublicPath(pathname: string): boolean {',
        '  if (',
        '    pathname === "/login" ||',
        '    pathname.startsWith("/login/") ||',
        '    pathname.startsWith("/auth/") ||',
        '    pathname.startsWith("/api/auth/") ||',
        '    pathname === "/api/beacon" ||',
        '    pathname.startsWith("/api/domain/")',
        '  ) {',
        '    return true;',
        '  }',
        '  return DOMAIN_PUBLIC_ROUTES.some((route) => matchesRoutePattern(pathname, route));',
        '}',
      ].join('\n')
    )
    .build();
}

function extractProfileFieldFromPredicateValue(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Reflect.get(value, '_kind') !== 'AuthActorValueRef') return undefined;
  if (Reflect.get(value, 'source') !== 'profileField') return undefined;
  const field = Reflect.get(value, 'field');
  return typeof field === 'string' && field.length > 0 ? field : undefined;
}

function collectRuleProfileFields(
  rule: NonNullable<CompiledPageIR['middlewarePolicies']>[number]['rules'][number],
  out: Set<string>
): void {
  if (rule.kind === 'allowIf' || rule.kind === 'forbidIf' || rule.kind === 'requireActor') {
    for (const cond of rule.conditions) {
      if (cond.kind === 'actorField' && cond.source === 'profileField' && cond.field) {
        out.add(cond.field);
      }
    }
    return;
  }
  if (rule.kind !== 'requireRecord') return;
  for (const pred of rule.predicates) {
    const field = extractProfileFieldFromPredicateValue(pred.value);
    if (field) out.add(field);
  }
}

function collectPolicyProfileFields(
  policies: ReadonlyArray<NonNullable<CompiledPageIR['middlewarePolicies']>[number]> | undefined,
  out: Set<string>
): void {
  for (const pol of policies ?? []) {
    for (const rule of pol.rules) {
      collectRuleProfileFields(rule, out);
    }
  }
}

export function collectRequiredAuthProfileFields(ir: CompiledDomainIR): ReadonlyArray<string> {
  const fields = new Set<string>();
  if (ir.auth?.roleField) {
    fields.add(ir.auth.roleField);
  }
  const inspectNode = (n: {
    readonly auth?: CompiledPageIR['auth'];
    readonly middlewarePolicies?: CompiledPageIR['middlewarePolicies'];
  }) => {
    collectPolicyProfileFields(n.auth?.policies, fields);
    collectPolicyProfileFields(n.middlewarePolicies, fields);
  };
  for (const q of ir.queries) inspectNode(q);
  for (const c of ir.commands) inspectNode(c);
  for (const s of ir.sagas ?? []) inspectNode(s);
  for (const p of ir.pages) inspectNode(p);
  if (ir.api) inspectNode(ir.api);
  return Array.from(fields).sort((a, b) => a.localeCompare(b));
}

export function buildAuthProfileConfigLiteral(
  ir: CompiledDomainIR,
  bindings?: DomainBindings
): string {
  const profileEntity = ir.auth?.profileEntity;
  const binding = profileEntity ? bindings?.entities[profileEntity] : undefined;
  if (!profileEntity || !binding) return 'null';
  const requiredFields = collectRequiredAuthProfileFields(ir);
  const hydrateFromRemote = requiredFields.length > 0;
  return json({
    tableId: binding.tableId,
    fields: binding.fields,
    requiredFields,
    ...(ir.auth?.roleField ? { roleField: ir.auth.roleField } : {}),
    hydrateFromRemote,
  });
}

export type EffectiveAuthGuardShape = ReturnType<typeof extractEffectiveGuard>;

type EmittedAuthzOperator = 'is' | 'isNot' | 'in' | 'notIn' | 'isSet' | 'isNotSet';

type EmittedAuthzCondition =
  | {
      readonly kind: 'role';
      readonly roles: ReadonlyArray<string>;
    }
  | {
      readonly kind: 'actorField';
      readonly source: 'actorAttr' | 'profileField';
      readonly field: string;
      readonly operator: EmittedAuthzOperator;
      readonly value?: unknown;
    };

type EmittedAuthzRule =
  | {
      readonly kind: 'allowIf' | 'forbidIf' | 'requireActor';
      readonly conditions: ReadonlyArray<EmittedAuthzCondition>;
      readonly message?: string;
    }
  | {
      readonly kind: 'requireRole';
      readonly roles: ReadonlyArray<string>;
      readonly message?: string;
    }
  | {
      readonly kind: 'requireRecord';
      readonly entity?: string;
      readonly conjunction?: 'and' | 'or';
      readonly predicates: ReadonlyArray<unknown>;
      readonly message?: string;
    }
  | {
      readonly kind: 'hideFields';
      readonly fields: ReadonlyArray<string>;
    };

type EmittedAuthzPolicy = {
  readonly name: string;
  readonly targetEntity?: string;
  readonly rules: ReadonlyArray<EmittedAuthzRule>;
};

type NormalizedEffectiveGuard = {
  readonly mode: EffectiveAuthGuardShape['mode'];
  readonly roles: EffectiveAuthGuardShape['roles'];
  readonly policies?: ReadonlyArray<EmittedAuthzPolicy>;
};

function normalizeAuthzOperator(op: string): EmittedAuthzOperator {
  if (op === 'isNotEmpty' || op === 'isSet') return 'isSet';
  if (op === 'isEmpty' || op === 'isNotSet') return 'isNotSet';
  if (op === 'isNot' || op === 'neq') return 'isNot';
  if (op === 'isAnyOf' || op === 'in') return 'in';
  if (op === 'isNoneOf' || op === 'notIn') return 'notIn';
  return 'is';
}

function normalizeAuthzCondition(cond: AuthActorConditionIR): EmittedAuthzCondition {
  if (cond.kind === 'hasRole') {
    return { kind: 'role', roles: [...cond.roles] };
  }
  const source: 'actorAttr' | 'profileField' =
    cond.source === 'profileField' ? 'profileField' : 'actorAttr';
  const field =
    cond.source === 'profileField'
      ? (cond.field ?? 'id')
      : cond.source === 'userId'
        ? 'userId'
        : 'email';
  return {
    kind: 'actorField',
    source,
    field,
    operator: normalizeAuthzOperator(cond.operator),
    ...(cond.value !== undefined ? { value: cond.value } : {}),
  };
}

function normalizeAuthzRule(rule: AuthzPolicyRuleIR): EmittedAuthzRule {
  if (rule.kind === 'allowIf') {
    return { kind: 'allowIf', conditions: rule.conditions.map(normalizeAuthzCondition) };
  }
  if (rule.kind === 'forbidIf') {
    return {
      kind: 'forbidIf',
      conditions: rule.conditions.map(normalizeAuthzCondition),
      ...(rule.message !== undefined ? { message: rule.message } : {}),
    };
  }
  if (rule.kind === 'requireActor') {
    return {
      kind: 'requireActor',
      conditions: rule.conditions.map(normalizeAuthzCondition),
      ...(rule.message !== undefined ? { message: rule.message } : {}),
    };
  }
  if (rule.kind === 'requireRole') {
    return {
      kind: 'requireRole',
      roles: [...rule.roles],
      ...(rule.message !== undefined ? { message: rule.message } : {}),
    };
  }
  if (rule.kind === 'requireRecord') {
    return {
      kind: 'requireRecord',
      ...(rule.entity !== undefined ? { entity: rule.entity } : {}),
      ...(rule.conjunction !== undefined ? { conjunction: rule.conjunction } : {}),
      predicates: rule.predicates,
      ...(rule.message !== undefined ? { message: rule.message } : {}),
    };
  }
  return {
    kind: 'hideFields',
    fields: [...rule.fields],
  };
}

function normalizeAuthzPolicies(
  policies: ReadonlyArray<CompiledAuthzPolicyIR> | undefined
): ReadonlyArray<EmittedAuthzPolicy> | undefined {
  if (!policies || policies.length === 0) return undefined;
  return policies.map((pol) => ({
    name: pol.name,
    ...(pol.targetEntity !== undefined ? { targetEntity: pol.targetEntity } : {}),
    rules: pol.rules.map(normalizeAuthzRule),
  }));
}

function normalizeEffectiveGuard(guard: EffectiveAuthGuardShape): NormalizedEffectiveGuard {
  const policies = normalizeAuthzPolicies(guard.policies);
  return {
    mode: guard.mode,
    roles: guard.roles,
    ...(policies ? { policies } : {}),
  };
}

function countGuardAndPolicyKeys(guards: ReadonlyArray<NormalizedEffectiveGuard>): {
  readonly policyCounts: Map<
    string,
    { readonly policies: ReadonlyArray<EmittedAuthzPolicy>; count: number }
  >;
  readonly guardCounts: Map<string, { readonly guard: NormalizedEffectiveGuard; count: number }>;
} {
  const policyCounts = new Map<
    string,
    { readonly policies: ReadonlyArray<EmittedAuthzPolicy>; count: number }
  >();
  const guardCounts = new Map<
    string,
    { readonly guard: NormalizedEffectiveGuard; count: number }
  >();
  for (const g of guards) {
    if (g.policies && g.policies.length > 0) {
      const pKey = JSON.stringify(g.policies);
      const existingPol = policyCounts.get(pKey);
      if (existingPol) existingPol.count += 1;
      else policyCounts.set(pKey, { policies: g.policies, count: 1 });
    }
    const gKey = JSON.stringify({
      mode: g.mode,
      roles: g.roles,
      ...(g.policies ? { policies: g.policies } : {}),
    });
    const existingGuard = guardCounts.get(gKey);
    if (existingGuard) existingGuard.count += 1;
    else guardCounts.set(gKey, { guard: g, count: 1 });
  }
  return { policyCounts, guardCounts };
}

function formatGuardObjectLiteral(
  g: NormalizedEffectiveGuard,
  policyConstByKey: ReadonlyMap<string, string>,
  extraRoute?: string
): string {
  const policyExpr = g.policies
    ? (policyConstByKey.get(JSON.stringify(g.policies)) ?? json(g.policies))
    : undefined;
  const entries = [
    ...(extraRoute !== undefined ? [`"route": ${JSON.stringify(extraRoute)}`] : []),
    `"mode": ${JSON.stringify(g.mode)}`,
    `"roles": ${JSON.stringify(g.roles)}`,
    ...(policyExpr !== undefined ? [`"policies": ${policyExpr}`] : []),
  ];
  return `{ ${entries.join(', ')} }`;
}

function formatPageGuardsExpr(
  pages: ReadonlyArray<{
    readonly name: string;
    readonly route: string;
    readonly guard: NormalizedEffectiveGuard;
  }>,
  guardConstByKey: ReadonlyMap<string, string>,
  policyConstByKey: ReadonlyMap<string, string>
): string {
  if (pages.length === 0) return '{}';
  const lines = pages.map((p) => {
    const gKey = JSON.stringify({
      mode: p.guard.mode,
      roles: p.guard.roles,
      ...(p.guard.policies ? { policies: p.guard.policies } : {}),
    });
    const guardConst = guardConstByKey.get(gKey);
    const valueExpr = guardConst
      ? `{ "route": ${JSON.stringify(p.route)}, ...${guardConst} }`
      : formatGuardObjectLiteral(p.guard, policyConstByKey, p.route);
    return `  ${JSON.stringify(p.name)}: ${valueExpr},`;
  });
  return `{\n${lines.join('\n')}\n}`;
}

function formatNamedGuardsExpr(
  items: ReadonlyArray<{ readonly name: string; readonly guard: NormalizedEffectiveGuard }>,
  guardConstByKey: ReadonlyMap<string, string>,
  policyConstByKey: ReadonlyMap<string, string>
): string {
  if (items.length === 0) return '{}';
  const lines = items.map((item) => {
    const gKey = JSON.stringify({
      mode: item.guard.mode,
      roles: item.guard.roles,
      ...(item.guard.policies ? { policies: item.guard.policies } : {}),
    });
    const guardConst = guardConstByKey.get(gKey);
    const valueExpr = guardConst ?? formatGuardObjectLiteral(item.guard, policyConstByKey);
    return `  ${JSON.stringify(item.name)}: ${valueExpr},`;
  });
  return `{\n${lines.join('\n')}\n}`;
}

export function buildDeduplicatedAuthGuards(ir: CompiledDomainIR): {
  readonly hasSharedPolicies: boolean;
  readonly policyConsts: ReadonlyArray<{ readonly name: string; readonly expr: string }>;
  readonly guardConsts: ReadonlyArray<{ readonly name: string; readonly expr: string }>;
  readonly pageGuardsExpr: string;
  readonly queryGuardsExpr: string;
  readonly commandGuardsExpr: string;
  readonly sagaGuardsExpr: string;
} {
  const pageItems = ir.pages.map((p) => ({
    name: p.name,
    route: p.route,
    guard: normalizeEffectiveGuard(pageEffectiveGuard(p)),
  }));
  const queryItems = ir.queries.map((q) => ({
    name: q.name,
    guard: normalizeEffectiveGuard(extractEffectiveGuard(q)),
  }));
  const cmdItems = ir.commands.map((c) => ({
    name: c.name,
    guard: normalizeEffectiveGuard(extractEffectiveGuard(c)),
  }));
  const sagaItems = (ir.sagas ?? []).map((s) => ({
    name: s.name,
    guard: normalizeEffectiveGuard(extractEffectiveGuard(s)),
  }));
  const allGuards = [...pageItems, ...queryItems, ...cmdItems, ...sagaItems].map(
    (item) => item.guard
  );
  const { policyCounts, guardCounts } = countGuardAndPolicyKeys(allGuards);

  const policyConstByKey = new Map<string, string>();
  const policyConsts: Array<{ readonly name: string; readonly expr: string }> = [];
  for (const [pKey, entry] of policyCounts) {
    if (entry.count < 2) continue;
    const name = `AUTH_POLICY_${policyConsts.length}`;
    policyConstByKey.set(pKey, name);
    policyConsts.push({ name, expr: json(entry.policies) });
  }

  const guardConstByKey = new Map<string, string>();
  const guardConsts: Array<{ readonly name: string; readonly expr: string }> = [];
  for (const [gKey, entry] of guardCounts) {
    if (entry.count < 2) continue;
    const name = `AUTH_GUARD_${guardConsts.length}`;
    guardConstByKey.set(gKey, name);
    guardConsts.push({ name, expr: formatGuardObjectLiteral(entry.guard, policyConstByKey) });
  }

  return {
    hasSharedPolicies: policyConsts.length > 0,
    policyConsts,
    guardConsts,
    pageGuardsExpr: formatPageGuardsExpr(pageItems, guardConstByKey, policyConstByKey),
    queryGuardsExpr: formatNamedGuardsExpr(queryItems, guardConstByKey, policyConstByKey),
    commandGuardsExpr: formatNamedGuardsExpr(cmdItems, guardConstByKey, policyConstByKey),
    sagaGuardsExpr: formatNamedGuardsExpr(sagaItems, guardConstByKey, policyConstByKey),
  };
}

export function emitSharedAuthMetaTs(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly bindings?: DomainTargetGenerateOptions['bindings'];
  }
): string {
  const guardDefs = buildDeduplicatedAuthGuards(ir);
  const b = nb(options.headerComment).addImport('./runtime', [
    'type AuthGuardMeta',
    ...(guardDefs.hasSharedPolicies ? ['type AuthzPolicyMeta'] : []),
  ]);
  const profileConfigJson = buildAuthProfileConfigLiteral(ir, options.bindings);
  b.addConst('APP_SESSION_COOKIE', '"app_session"').addTypeAlias(
    'PageAuthGuardMeta',
    'AuthGuardMeta & { readonly route: string }'
  );
  for (const pol of guardDefs.policyConsts) {
    b.addConst(pol.name, pol.expr, {
      exported: false,
      typeAnnotation: 'ReadonlyArray<AuthzPolicyMeta>',
    });
  }
  for (const grd of guardDefs.guardConsts) {
    b.addConst(grd.name, grd.expr, { exported: false, typeAnnotation: 'AuthGuardMeta' });
  }
  return b
    .addConst('DOMAIN_PAGE_AUTH_GUARDS', guardDefs.pageGuardsExpr, { asConst: true })
    .addConst('DOMAIN_QUERY_AUTH_GUARDS', guardDefs.queryGuardsExpr, {
      typeAnnotation: 'Readonly<Record<string, AuthGuardMeta>>',
    })
    .addConst('DOMAIN_COMMAND_AUTH_GUARDS', guardDefs.commandGuardsExpr, {
      typeAnnotation: 'Readonly<Record<string, AuthGuardMeta>>',
    })
    .addConst('DOMAIN_SAGA_AUTH_GUARDS', guardDefs.sagaGuardsExpr, {
      typeAnnotation: 'Readonly<Record<string, AuthGuardMeta>>',
    })
    .addConst('DOMAIN_AUTH_PROFILE_CONFIG', profileConfigJson, {
      typeAnnotation:
        '{ readonly tableId: string; readonly fields: Readonly<Record<string, string>>; readonly requiredFields: ReadonlyArray<string>; readonly roleField?: string; readonly hydrateFromRemote: boolean } | null',
    })
    .addTypeAlias('DomainPageAuthName', 'keyof typeof DOMAIN_PAGE_AUTH_GUARDS')
    .build();
}

/** Build shared Web Crypto + platform validation + profile hydration snippet for server auth modules (Layer-based, zero singletons, zero casts). */
export function buildAuthSessionVerificationSnippet(options: {
  readonly readCookieTokenExpr: string;
  readonly readVerifiedHeaderExpr: string;
  readonly wrapPerRequestCache: (asyncFnExpr: string) => string;
  readonly includePageGuardReader?: boolean;
}): string {
  return [
    'function isAuthRecord(value: unknown): value is Readonly<Record<string, unknown>> {',
    '  return typeof value === "object" && value !== null && !Array.isArray(value);',
    '}',
    '',
    'function toAuthRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {',
    '  if (!isAuthRecord(value)) return undefined;',
    '  const out: Record<string, unknown> = {};',
    '  for (const [k, v] of Object.entries(value)) {',
    '    out[k] = v;',
    '  }',
    '  return out;',
    '}',
    '',
    'function readAuthStr(obj: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {',
    '  if (!obj) return undefined;',
    '  const val = obj[key];',
    '  return typeof val === "string" && val.length > 0 ? val : undefined;',
    '}',
    '',
    'function readAuthNum(obj: Readonly<Record<string, unknown>> | undefined, key: string): number | undefined {',
    '  if (!obj) return undefined;',
    '  const val = obj[key];',
    '  return typeof val === "number" && Number.isFinite(val) ? val : undefined;',
    '}',
    '',
    'function decodeAuthUserId(raw: string): DomainSession["userId"] | undefined {',
    '  try {',
    '    return decodeUserId(raw);',
    '  } catch {',
    '    return undefined;',
    '  }',
    '}',
    '',
    ...(options.includePageGuardReader !== false
      ? [
          'function readPageGuard(pageName: string): PageAuthGuardMeta | undefined {',
          '  const entry = Object.prototype.hasOwnProperty.call(DOMAIN_PAGE_AUTH_GUARDS, pageName)',
          '    ? Reflect.get(DOMAIN_PAGE_AUTH_GUARDS, pageName)',
          '    : undefined;',
          '  if (!isAuthRecord(entry)) return undefined;',
          '  const modeRaw = entry["mode"];',
          '  const routeRaw = entry["route"];',
          '  const rolesRaw = entry["roles"];',
          '  const policiesRaw = entry["policies"];',
          '  const mode =',
          '    modeRaw === "public" || modeRaw === "required" || modeRaw === "role"',
          '      ? modeRaw',
          '      : "required";',
          '  const roles = Array.isArray(rolesRaw)',
          '    ? rolesRaw.filter((r): r is string => typeof r === "string")',
          '    : [];',
          '  const route = typeof routeRaw === "string" ? routeRaw : "/";',
          '  const guard: PageAuthGuardMeta = {',
          '    route,',
          '    mode,',
          '    roles,',
          '    ...(Array.isArray(policiesRaw) ? { policies: policiesRaw } : {}),',
          '  };',
          '  return guard;',
          '}',
          '',
        ]
      : []),
    'function normalizeSessionPayload(raw: unknown): DomainSession | null {',
    '  const record = toAuthRecord(raw);',
    '  if (!record) return null;',
    '  const userObj = toAuthRecord(record["user"]);',
    '  const userIdRaw =',
    '    readAuthStr(record, "userId") ?? readAuthStr(record, "sub") ?? readAuthStr(userObj, "id");',
    '  if (!userIdRaw) return null;',
    '  const userId = decodeAuthUserId(userIdRaw);',
    '  if (!userId) return null;',
    '  const emailRaw = record["email"] ?? userObj?.["email"];',
    '  const rawRoles = record["roles"];',
    '  const userRole = readAuthStr(userObj, "role");',
    '  const roles = Array.isArray(rawRoles)',
    '    ? rawRoles.filter((r): r is string => typeof r === "string")',
    '    : userRole',
    '      ? [userRole]',
    '      : [];',
    '  const profile = toAuthRecord(record["profile"] ?? userObj?.["profile"]);',
    '  return {',
    '    userId,',
    '    roles,',
    '    ...(typeof emailRaw === "string" ? { email: emailRaw } : {}),',
    '    ...(profile ? { profile } : {}),',
    '  };',
    '}',
    '',
    'function readServerEnv(key: string): string | undefined {',
    '  const proc = Reflect.get(globalThis, "process");',
    '  if (!isAuthRecord(proc)) return undefined;',
    '  const env = proc["env"];',
    '  if (!isAuthRecord(env)) return undefined;',
    '  const val = env[key];',
    '  return typeof val === "string" ? val : undefined;',
    '}',
    '',
    'function resolveSessionSecret(secret?: string): string {',
    '  return (',
    '    secret ??',
    '    readServerEnv("TEABLE_APP_TOKEN") ??',
    '    readServerEnv("TEABLE_API_TOKEN") ??',
    '    readServerEnv("APP_SESSION_SECRET") ??',
    '    readServerEnv("TEABLE_TOKEN") ??',
    '    ""',
    '  );',
    '}',
    '',
    'function resolvePlatformAuthEnv(): {',
    '  readonly endpoint: string;',
    '  readonly baseId: string;',
    '  readonly appId: string;',
    '  readonly appToken: string;',
    '} | null {',
    '  const endpoint = (readServerEnv("TEABLE_API_URL") ?? readServerEnv("TEABLE_ENDPOINT") ?? "")',
    '    .replace(/\\/+$/, "")',
    '    .replace(/\\/api$/, "");',
    '  const baseId = readServerEnv("TEABLE_BASE_ID");',
    '  const appId = readServerEnv("TEABLE_APP_ID");',
    '  const appToken = readServerEnv("TEABLE_APP_TOKEN") ?? readServerEnv("TEABLE_API_TOKEN");',
    '  if (!endpoint || !baseId || !appId || !appToken) return null;',
    '  return { endpoint, baseId, appId, appToken };',
    '}',
    '',
    'function resolveAppEnvironment(): "development" | "production" {',
    '  return readServerEnv("TEABLE_PREVIEW") === "1" ||',
    '    readServerEnv("NEXT_PUBLIC_TEABLE_PREVIEW") === "1" ||',
    '    readServerEnv("NODE_ENV") === "development"',
    '    ? "development"',
    '    : "production";',
    '}',
    '',
    'function isOpaqueAppSessionToken(token: string | undefined): token is string {',
    '  return Boolean(token && (token.startsWith("aps_") || token.startsWith("apv_")));',
    '}',
    '',
    `const resolveAppSessionCookieTokenCached = ${options.wrapPerRequestCache(`async (): Promise<string | undefined> => {\n  try {\n    return await (${options.readCookieTokenExpr});\n  } catch {\n    return undefined;\n  }\n}`)};`,
    '',
    'export async function resolveAppSessionCookieToken(): Promise<string | undefined> {',
    '  return resolveAppSessionCookieTokenCached();',
    '}',
    '',
    'function resolveProfileRecordEndpoint(): { readonly endpoint: string; readonly token: string } | null {',
    '  const endpoint = (readServerEnv("TEABLE_API_URL") ?? readServerEnv("TEABLE_ENDPOINT") ?? "")',
    '    .replace(/\\/+$/, "")',
    '    .replace(/\\/api$/, "");',
    '  const token =',
    '    readServerEnv("TEABLE_API_TOKEN") ??',
    '    readServerEnv("TEABLE_APP_TOKEN") ??',
    '    readServerEnv("TEABLE_TOKEN") ??',
    '    "";',
    '  if (!endpoint || !token) return null;',
    '  return { endpoint, token };',
    '}',
    '',
    'function decodeProfileFields(',
    '  raw: Readonly<Record<string, unknown>>,',
    '  fieldMap: Readonly<Record<string, string>>',
    '): Record<string, unknown> {',
    '  const nestedFields = toAuthRecord(raw["fields"]);',
    '  const rawFields = nestedFields ?? raw;',
    '  const out: Record<string, unknown> = {};',
    '  for (const [logicalName, fieldId] of Object.entries(fieldMap)) {',
    '    const val = rawFields[fieldId] ?? rawFields[logicalName];',
    '    if (val !== undefined) out[logicalName] = val;',
    '  }',
    '  return out;',
    '}',
    '',
    'function extractRolesFromField(val: unknown): ReadonlyArray<string> {',
    '  if (typeof val === "string" && val.length > 0) return [val];',
    '  if (Array.isArray(val)) return val.filter((v): v is string => typeof v === "string" && v.length > 0);',
    '  return [];',
    '}',
    '',
    'async function hydrateSessionProfile(',
    '  session: DomainSession,',
    '  platformProfile?: Readonly<Record<string, unknown>>,',
    '  fetcher: typeof fetch = globalThis.fetch,',
    '  sessionToken?: string,',
    '  explicitRecordId?: string',
    '): Promise<DomainSession> {',
    '  const cfg = DOMAIN_AUTH_PROFILE_CONFIG;',
    '  if (!cfg) return session;',
    '  const platformDecoded =',
    '    platformProfile ? decodeProfileFields(platformProfile, cfg.fields) : undefined;',
    '  const requiredKeys = cfg.requiredFields;',
    '  const hasRequiredFields =',
    '    requiredKeys.length === 0 ||',
    '    (Boolean(platformDecoded) && requiredKeys.every((k) => platformDecoded![k] !== undefined));',
    '  let decoded: Record<string, unknown> | undefined = platformDecoded;',
    '  if (!hasRequiredFields && cfg.hydrateFromRemote && readServerEnv("DOMAIN_AUTH_OFFLINE_VERIFY") !== "1") {',
    '    const remoteEnv = resolveProfileRecordEndpoint();',
    '    const profileRecId = readAuthStr(session.profile, "recordId");',
    '    const targetRecordId = explicitRecordId ?? profileRecId ?? session.userId;',
    '    if (remoteEnv && targetRecordId) {',
    '      try {',
    '        const res = await fetcher(',
    '          `${remoteEnv.endpoint}/api/table/${encodeURIComponent(cfg.tableId)}/record/${encodeURIComponent(targetRecordId)}?fieldKeyType=id`,',
    '          {',
    '            method: "GET",',
    '            cache: "no-store",',
    '            headers: {',
    '              Authorization: `Bearer ${remoteEnv.token}`,',
    '              "x-teable-app-environment": resolveAppEnvironment(),',
    '              ...(isOpaqueAppSessionToken(sessionToken) ? { "x-teable-app-session": sessionToken } : {}),',
    '            },',
    '          }',
    '        );',
    '        if (res.ok) {',
    '          const rec = toAuthRecord(await res.json().catch(() => null));',
    '          if (rec) {',
    '            const remoteDecoded = decodeProfileFields(rec, cfg.fields);',
    '            decoded = { ...platformDecoded, ...remoteDecoded };',
    '          }',
    '        }',
    '      } catch {',
    '        // preserve existing session if profile lookup fails',
    '      }',
    '    }',
    '  }',
    '  const mergedProfile =',
    '    decoded && Object.keys(decoded).length > 0',
    '      ? { ...session.profile, ...decoded }',
    '      : session.profile;',
    '  const roleVal = cfg.roleField ? mergedProfile?.[cfg.roleField] : undefined;',
    '  const profileRoles = extractRolesFromField(roleVal);',
    '  const mergedRoles =',
    '    profileRoles.length > 0',
    '      ? Array.from(new Set([...session.roles, ...profileRoles]))',
    '      : session.roles;',
    '  if (!mergedProfile && mergedRoles === session.roles) return session;',
    '  return {',
    '    ...session,',
    '    roles: mergedRoles,',
    '    ...(mergedProfile ? { profile: mergedProfile } : {}),',
    '  };',
    '}',
    '',
    'function encodeBase64Url(bytes: Uint8Array): string {',
    '  let binary = "";',
    '  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);',
    '  return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");',
    '}',
    '',
    'function decodeBase64Url(str: string) {',
    '  const padded = str.replace(/-/g, "+").replace(/_/g, "/");',
    '  const padLen = (4 - (padded.length % 4)) % 4;',
    '  const binary = atob(padded + "=".repeat(padLen));',
    '  const bytes = new Uint8Array(binary.length);',
    '  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);',
    '  return bytes;',
    '}',
    '',
    'export async function signDomainSessionToken(',
    '  session: DomainSession & { readonly exp?: number },',
    '  secret?: string',
    '): Promise<string> {',
    '  const resolvedSecret = resolveSessionSecret(secret);',
    '  if (!resolvedSecret) {',
    '    throw new Error("Missing session secret (TEABLE_APP_TOKEN / TEABLE_API_TOKEN / APP_SESSION_SECRET / TEABLE_TOKEN)");',
    '  }',
    '  const encoder = new TextEncoder();',
    '  const header = encodeBase64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));',
    '  const payload = encodeBase64Url(',
    '    encoder.encode(',
    '      JSON.stringify({',
    '        sub: session.userId,',
    '        userId: session.userId,',
    '        roles: session.roles,',
    '        ...(session.email ? { email: session.email } : {}),',
    '        ...(session.profile ? { profile: session.profile } : {}),',
    '        exp: session.exp ?? Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,',
    '      })',
    '    )',
    '  );',
    '  const unsigned = `${header}.${payload}`;',
    '  const key = await crypto.subtle.importKey(',
    '    "raw",',
    '    new Uint8Array(encoder.encode(resolvedSecret)),',
    '    { name: "HMAC", hash: "SHA-256" },',
    '    false,',
    '    ["sign"]',
    '  );',
    '  const sig = await crypto.subtle.sign("HMAC", key, new Uint8Array(encoder.encode(unsigned)));',
    '  return `${unsigned}.${encodeBase64Url(new Uint8Array(sig))}`;',
    '}',
    '',
    'export async function verifyDomainSessionToken(',
    '  token: string,',
    '  secret?: string',
    '): Promise<DomainSession | null> {',
    '  try {',
    '    const [header, body, sig] = token.split(".");',
    '    if (!header || !body || !sig) return null;',
    '    const resolvedSecret = resolveSessionSecret(secret);',
    '    if (!resolvedSecret) return null;',
    '    const encoder = new TextEncoder();',
    '    const key = await crypto.subtle.importKey(',
    '      "raw",',
    '      new Uint8Array(encoder.encode(resolvedSecret)),',
    '      { name: "HMAC", hash: "SHA-256" },',
    '      false,',
    '      ["verify"]',
    '    );',
    '    const valid = await crypto.subtle.verify(',
    '      "HMAC",',
    '      key,',
    '      decodeBase64Url(sig),',
    '      new Uint8Array(encoder.encode(`${header}.${body}`))',
    '    );',
    '    if (!valid) return null;',
    '    const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(body)));',
    '    const payload = toAuthRecord(parsed);',
    '    if (!payload) return null;',
    '    const exp = readAuthNum(payload, "exp");',
    '    if (exp !== undefined && exp < Date.now() / 1000) {',
    '      return null;',
    '    }',
    '    return normalizeSessionPayload(payload);',
    '  } catch {',
    '    return null;',
    '  }',
    '}',
    '',
    'export type PlatformSessionMetadata = {',
    '  readonly principalId?: string;',
    '  readonly recordId?: string;',
    '  readonly identityId?: string;',
    '  readonly provider?: string;',
    '  readonly sessionId?: string;',
    '  readonly expiresTime?: number;',
    '};',
    '',
    'export type PlatformPreviewMetadata = {',
    '  readonly sessionId?: string;',
    '  readonly expiresTime?: number;',
    '};',
    '',
    'export type PlatformSessionValidationResult = {',
    '  readonly id: string;',
    '  readonly email: string;',
    '  readonly profile?: Readonly<Record<string, unknown>>;',
    '  readonly session?: PlatformSessionMetadata;',
    '  readonly preview?: PlatformPreviewMetadata;',
    '};',
    '',
    'function parsePlatformSessionMeta(raw: unknown): PlatformSessionMetadata | undefined {',
    '  const obj = toAuthRecord(raw);',
    '  if (!obj) return undefined;',
    '  const principalId = readAuthStr(obj, "principalId");',
    '  const recordId = readAuthStr(obj, "recordId");',
    '  const identityId = readAuthStr(obj, "identityId");',
    '  const provider = readAuthStr(obj, "provider");',
    '  const sessionId = readAuthStr(obj, "sessionId");',
    '  const expiresTime = readAuthNum(obj, "expiresTime");',
    '  if (!principalId && !recordId && !identityId && !provider && !sessionId && expiresTime === undefined) {',
    '    return undefined;',
    '  }',
    '  return {',
    '    ...(principalId ? { principalId } : {}),',
    '    ...(recordId ? { recordId } : {}),',
    '    ...(identityId ? { identityId } : {}),',
    '    ...(provider ? { provider } : {}),',
    '    ...(sessionId ? { sessionId } : {}),',
    '    ...(expiresTime !== undefined ? { expiresTime } : {}),',
    '  };',
    '}',
    '',
    'function parsePlatformPreviewMeta(raw: unknown): PlatformPreviewMetadata | undefined {',
    '  const obj = toAuthRecord(raw);',
    '  if (!obj) return undefined;',
    '  const sessionId = readAuthStr(obj, "sessionId");',
    '  const expiresTime = readAuthNum(obj, "expiresTime");',
    '  if (!sessionId && expiresTime === undefined) return undefined;',
    '  return {',
    '    ...(sessionId ? { sessionId } : {}),',
    '    ...(expiresTime !== undefined ? { expiresTime } : {}),',
    '  };',
    '}',
    '',
    'function toValidationResult(raw: unknown): PlatformSessionValidationResult | null {',
    '  const data = toAuthRecord(raw);',
    '  if (!data) return null;',
    '  const user = toAuthRecord(data["user"]);',
    '  const id = readAuthStr(user, "id");',
    '  if (!user || !id) return null;',
    '  const email = typeof user["email"] === "string" ? user["email"] : "";',
    '  const profile = toAuthRecord(user["profile"]);',
    '  const session = parsePlatformSessionMeta(data["session"]);',
    '  const preview = parsePlatformPreviewMeta(data["preview"]);',
    '  return {',
    '    id,',
    '    email,',
    '    ...(profile ? { profile } : {}),',
    '    ...(session ? { session } : {}),',
    '    ...(preview ? { preview } : {}),',
    '  };',
    '}',
    '',
    'export async function validatePlatformSessionToken(',
    '  token: string,',
    '  fetcher: typeof fetch = globalThis.fetch',
    '): Promise<PlatformSessionValidationResult | null> {',
    '  const env = resolvePlatformAuthEnv();',
    '  if (!env) return null;',
    '  try {',
    '    const environment = resolveAppEnvironment();',
    '    const res = await fetcher(',
    '      `${env.endpoint}/api/base/${encodeURIComponent(env.baseId)}/app/${encodeURIComponent(env.appId)}/auth/validate-session`,',
    '      {',
    '        method: "POST",',
    '        cache: "no-store",',
    '        headers: {',
    '          Authorization: `Bearer ${env.appToken}`,',
    '          "Content-Type": "application/json",',
    '          "x-teable-app-environment": environment,',
    '        },',
    '        body: JSON.stringify({ token, environment }),',
    '      }',
    '    );',
    '    if (!res.ok) return null;',
    '    const parsed = toValidationResult(await res.json().catch(() => null));',
    '    if (!parsed || typeof parsed.email !== "string") return null;',
    '    return parsed;',
    '  } catch {',
    '    return null;',
    '  }',
    '}',
    '',
    'async function verifyForwardedSessionHeader(',
    '  token: string',
    '): Promise<PlatformSessionValidationResult | null> {',
    '  if (!token) return null;',
    '  const secret = readServerEnv("TEABLE_APP_TOKEN") || readServerEnv("TEABLE_API_TOKEN") || "";',
    '  if (!secret) return null;',
    '  try {',
    `    const headerValue = await (${options.readVerifiedHeaderExpr});`,
    '    if (!headerValue) return null;',
    '    const parts = headerValue.split(".");',
    '    if (parts.length !== 3) return null;',
    '    const [expStr, payloadB64, sigB64] = parts;',
    '    if (!expStr || !payloadB64 || !sigB64 || !/^\\d+$/.test(expStr)) return null;',
    '    const exp = Number(expStr);',
    '    const now = Date.now();',
    '    if (!Number.isFinite(exp) || exp <= now || exp > now + 60_000) return null;',
    '    const encoder = new TextEncoder();',
    '    const key = await crypto.subtle.importKey(',
    '      "raw",',
    '      new Uint8Array(encoder.encode(secret)),',
    '      { name: "HMAC", hash: "SHA-256" },',
    '      false,',
    '      ["sign"]',
    '    );',
    '    const sigBuf = await crypto.subtle.sign(',
    '      "HMAC",',
    '      key,',
    '      new Uint8Array(encoder.encode(`${token}.${expStr}.${payloadB64}`))',
    '    );',
    '    const expectedSigB64 = encodeBase64Url(new Uint8Array(sigBuf));',
    '    if (expectedSigB64.length !== sigB64.length) return null;',
    '    let diff = 0;',
    '    for (let i = 0; i < expectedSigB64.length; i += 1) {',
    '      diff |= expectedSigB64.charCodeAt(i) ^ sigB64.charCodeAt(i);',
    '    }',
    '    if (diff !== 0) return null;',
    '    const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(payloadB64)));',
    '    return toValidationResult(parsed);',
    '  } catch {',
    '    return null;',
    '  }',
    '}',
    '',
    `const resolveDomainAuthSessionCached = ${options.wrapPerRequestCache(`async (): Promise<DomainSession | null> => {
  if (isPlatformAuthDisabled()) return null;
  try {
    const token = await resolveAppSessionCookieToken();
    if (!token) return null;
    const isOpaque = isOpaqueAppSessionToken(token);
    const localSession = isOpaque ? null : await verifyDomainSessionToken(token);
    if (!isOpaque && !localSession) return null;
    const offline = readServerEnv("DOMAIN_AUTH_OFFLINE_VERIFY") === "1";
    if (!offline && resolvePlatformAuthEnv()) {
      const validated =
        (await verifyForwardedSessionHeader(token)) ??
        (await validatePlatformSessionToken(token));
      if (!validated) return null;
      const userId = decodeAuthUserId(validated.id);
      if (!userId) return null;
      const sessionMeta = validated.session;
      const previewMeta = validated.preview;
      const sessionId = sessionMeta?.sessionId ?? previewMeta?.sessionId;
      const isPreview = Boolean(previewMeta) || token.startsWith("apv_");
      const extraProfile: Record<string, unknown> = {
        ...localSession?.profile,
        ...(sessionMeta?.principalId ? { principalId: sessionMeta.principalId } : {}),
        ...(sessionMeta?.recordId ? { recordId: sessionMeta.recordId } : {}),
        ...(sessionMeta?.identityId ? { identityId: sessionMeta.identityId } : {}),
        ...(sessionMeta?.provider ? { provider: sessionMeta.provider } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(isPreview ? { isPreview: true } : {}),
      };
      const baseSession: DomainSession = {
        userId,
        email: validated.email,
        roles: localSession?.roles ?? [],
        ...(Object.keys(extraProfile).length > 0 ? { profile: extraProfile } : {}),
      };
      return hydrateSessionProfile(
        baseSession,
        validated.profile,
        globalThis.fetch,
        token,
        sessionMeta?.recordId
      );
    }
    if (!localSession) return null;
    return hydrateSessionProfile(localSession, undefined, globalThis.fetch, token);
  } catch {
    return null;
  }
}`)};`,
    '',
    'export async function resolveDomainAuthSession(): Promise<DomainSession | null> {',
    '  return resolveDomainAuthSessionCached();',
    '}',
    '',
    'export const domainAuthLayer = makeDomainAuthLayer({',
    '  getSession: resolveDomainAuthSession,',
    '  getSessionToken: resolveAppSessionCookieToken,',
    '  isCustomResolver: false,',
    '});',
    '',
    'export function makeAppDomainAuthLayer(',
    '  adapter?:',
    '    | DomainAuthAdapter',
    '    | {',
    '        readonly getSession?: () => Promise<DomainSession | null>;',
    '        readonly getSessionToken?: () => Promise<string | undefined>;',
    '        readonly isCustomResolver?: boolean;',
    '      }',
    ') {',
    '  if (adapter && "resolveSession" in adapter) {',
    '    return makeDomainAuthLayer(adapter);',
    '  }',
    '  const customGetSession = adapter && "getSession" in adapter ? adapter.getSession : undefined;',
    '  const customGetSessionToken =',
    '    adapter && "getSessionToken" in adapter ? adapter.getSessionToken : undefined;',
    '  const customIsCustomResolver =',
    '    adapter && "isCustomResolver" in adapter ? adapter.isCustomResolver : undefined;',
    '  return makeDomainAuthLayer({',
    '    getSession: customGetSession ?? resolveDomainAuthSession,',
    '    getSessionToken: customGetSessionToken ?? resolveAppSessionCookieToken,',
    '    isCustomResolver: customIsCustomResolver ?? Boolean(customGetSession),',
    '  });',
    '}',
  ].join('\n');
}

/** Emit `remote-bridge.ts` wired via Effect `Layer` (`makeRemoteTeableRepositoryLayer`), zero singletons & zero casts. */
export function emitSharedRemoteBridgeTs(
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  options: {
    readonly headerComment: string;
    readonly authImportPath: string;
    readonly hasModel?: boolean;
  }
): string {
  const defs = emitDataQueryManifest(ir, bindings).definitions;
  const cmdMeta = cmdJson(ir, (c) => ({
    ...(!options.hasModel && requiresModelDecide(c) ? { requiresDecideHandler: true } : {}),
    kind: c.kind,
    targetEntity: c.targetEntity,
    ...(c.patch ? { patch: c.patch } : {}),
    ...(c.guard?.length ? { guard: c.guard } : {}),
    ...(c.rejects.length ? { rejects: c.rejects } : {}),
    ...(c.transition ? { transition: c.transition } : {}),
  }));
  const entityInvariantsObj = Object.fromEntries(
    ir.entities
      .map((e) => {
        const compareInvs = (e.invariants ?? []).filter((inv) => Boolean(inv.compare));
        return compareInvs.length > 0 ? ([e.name, compareInvs] as const) : undefined;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
  );
  const hasEntityInvariants = Object.keys(entityInvariantsObj).length > 0;
  const linkAliases = collectQueryAliases(ir, (f) => f?.type === 'link');
  const scalarAliases = collectQueryAliases(ir, (f) =>
    Boolean(
      f &&
      COMPUTED_KINDS.has(f.type) &&
      f.inferredValueType &&
      SCALAR_INFERRED.has(f.inferredValueType)
    )
  );
  const aliasType = 'Readonly<Record<string, ReadonlyArray<string>>>';
  const rbImports = csv(
    'createTeableRemoteBridge,listRemoteEntityRecords,makeRemoteTeableRepositoryLayer,type RemoteTeableBridgeConfig,type TeableRemoteBridgeConfig'
  );
  const b = nb(options.headerComment)
    .addImport('./runtime', [
      'DOMAIN_ENTITY_BINDINGS',
      'DOMAIN_QUERY_ENTITIES',
      'type DomainServerBridge',
    ])
    .addImport(options.authImportPath, [
      'DOMAIN_COMMAND_AUTH_GUARDS',
      'DOMAIN_QUERY_AUTH_GUARDS',
      'resolveAppSessionCookieToken',
      ...(ir.auth ? ['resolveDomainAuthSession'] : []),
    ])
    .addImport('./_core/remote-bridge', rbImports)
    .addReExport('./_core/remote-bridge', [
      'makeRemoteTeableAppLayer',
      'makeRemoteTeableRepositoryLayer',
      'type RemoteTeableBridgeConfig',
    ])
    .addConst('DOMAIN_QUERY_DEFINITIONS', json(defs), { asConst: true })
    .addConst('DOMAIN_QUERY_LINK_ALIASES', json(linkAliases), { typeAnnotation: aliasType })
    .addConst('DOMAIN_QUERY_SCALAR_COMPUTED_ALIASES', json(scalarAliases), {
      typeAnnotation: aliasType,
    })
    .addConst('DOMAIN_COMMAND_TARGETS', cmdMeta, { asConst: true });
  if (hasEntityInvariants) {
    b.addConst('DOMAIN_ENTITY_INVARIANTS', json(entityInvariantsObj), {
      exported: true,
      asConst: true,
    });
  }
  return b
    .addRaw(
      [
        'function readRemoteBridgeEnv(keys: ReadonlyArray<string>): string | undefined {',
        '  const proc: unknown = Reflect.get(globalThis, "process");',
        '  if (typeof proc !== "object" || proc === null) return undefined;',
        '  const env: unknown = Reflect.get(proc, "env");',
        '  if (typeof env !== "object" || env === null) return undefined;',
        '  for (const key of keys) {',
        '    const val: unknown = Reflect.get(env, key);',
        '    if (typeof val === "string" && val.trim().length > 0) return val.trim();',
        '  }',
        '  return undefined;',
        '}',
      ].join('\n')
    )
    .addConst(
      'REMOTE_BRIDGE_CONFIG',
      [
        '{',
        '  get endpoint() {',
        '    return readRemoteBridgeEnv(["TEABLE_ENDPOINT", "TEABLE_API_URL", "TEABLE_BASE_URL", "NEXT_PUBLIC_TEABLE_URL"]);',
        '  },',
        '  get token() {',
        '    return readRemoteBridgeEnv(["TEABLE_TOKEN", "TEABLE_API_TOKEN", "TEABLE_APP_TOKEN", "TEABLE_PAT"]);',
        '  },',
        '  entities: DOMAIN_ENTITY_BINDINGS,',
        ...(hasEntityInvariants ? ['  entityInvariants: DOMAIN_ENTITY_INVARIANTS,'] : []),
        '  queryDefinitions: DOMAIN_QUERY_DEFINITIONS,',
        '  queryLinkAliases: DOMAIN_QUERY_LINK_ALIASES,',
        '  queryScalarComputedAliases: DOMAIN_QUERY_SCALAR_COMPUTED_ALIASES,',
        '  queryGuards: DOMAIN_QUERY_AUTH_GUARDS,',
        '  queryEntities: DOMAIN_QUERY_ENTITIES,',
        '  commands: DOMAIN_COMMAND_TARGETS,',
        '  commandGuards: DOMAIN_COMMAND_AUTH_GUARDS,',
        `  hasAuth: ${Boolean(ir.auth)},`,
        '  getSessionToken: resolveAppSessionCookieToken,',
        ...(ir.auth ? ['  getSession: resolveDomainAuthSession,', '  requireSession: true,'] : []),
        '}',
      ].join('\n'),
      {
        exported: true,
        typeAnnotation: "Omit<TeableRemoteBridgeConfig, 'fetch'>",
      }
    )
    .addConst('remoteRepositoryLayer', 'makeRemoteTeableRepositoryLayer(REMOTE_BRIDGE_CONFIG)')
    .addRaw(
      [
        'export async function listEntityRecords(',
        '  entityName: string,',
        '  opts?: Partial<RemoteTeableBridgeConfig> & { readonly take?: number }',
        '): Promise<ReadonlyArray<Record<string, unknown>>> {',
        '  return listRemoteEntityRecords({ ...REMOTE_BRIDGE_CONFIG, ...opts }, entityName, opts);',
        '}',
        '',
        'export function createRemoteTeableBridge(',
        '  config?: Partial<RemoteTeableBridgeConfig>',
        '): DomainServerBridge {',
        '  return createTeableRemoteBridge({ ...REMOTE_BRIDGE_CONFIG, ...config });',
        '}',
      ].join('\n')
    )
    .build();
}

function buildDomainHooksImportsSnippet(
  domainImportPath: string,
  hasLiveServiceGlue = false
): ReadonlyArray<string> {
  return [
    `import * as domainModelModule from ${JSON.stringify(domainImportPath)};`,
    "import * as Option from 'effect/Option';",
    "import * as Ref from 'effect/Ref';",
    "import * as Schema from 'effect/Schema';",
    'import {',
    ...(hasLiveServiceGlue ? ['  buildAutoExternalServicesLayers,'] : []),
    '  buildAutoEmailServiceLayer,',
    '  buildLiveDomainServicesLayer,',
    '  createDomainModelEngine,',
    '  CurrentActor,',
    '  DomainEmailService,',
    '  DomainEventBus,',
    '  DomainRepository,',
    '  DomainServiceError,',
    '  EmailSchema,',
    ...(hasLiveServiceGlue ? ['  mergeLiveDomainServicesOverrides,'] : []),
    '  RecordIdSchema,',
    '  RoleNameSchema,',
    '  withActorHelpers,',
    '  type DomainActor as CoreDomainActor,',
    '  type DomainBusEvent,',
    '  type DomainModelDef,',
    '  type DomainRepositoryShape as EngineRepositoryShape,',
    '  type DomainStoredRecord,',
    '  type LiveDomainServicesOverrides,',
    "} from '@teable/v2-domain';",
    ...(hasLiveServiceGlue
      ? ["import { getCustomDomainServicesOverrides } from './services-custom';"]
      : []),
  ];
}

function buildDomainHooksBodySnippet(
  hasLiveServiceGlue = false,
  hasSagas = false,
  scriptRegistry?: string
): ReadonlyArray<string> {
  return [
    'function readHookObjStr(obj: unknown, key: string): string | undefined {',
    '  if (typeof obj !== "object" || obj === null) return undefined;',
    '  const val = Reflect.get(obj, key);',
    '  return typeof val === "string" && val.length > 0 ? val : undefined;',
    '}',
    '',
    'function readHookObjNum(obj: unknown, key: string): number | undefined {',
    '  if (typeof obj !== "object" || obj === null) return undefined;',
    '  const val = Reflect.get(obj, key);',
    '  return typeof val === "number" && Number.isFinite(val) ? val : undefined;',
    '}',
    '',
    'function isHookRecord(val: unknown): val is Readonly<Record<string, unknown>> {',
    '  return typeof val === "object" && val !== null && !Array.isArray(val);',
    '}',
    '',
    'function toEngineStoredRecord(',
    '  row: Readonly<Record<string, unknown>>,',
    '  fallbackId = "rec_unknown"',
    '): DomainStoredRecord {',
    '  const idStr = readHookObjStr(row, "id") ?? fallbackId;',
    '  const id = Schema.decodeUnknownSync(RecordIdSchema)(idStr);',
    '  return { ...row, id };',
    '}',
    '',
    'function toPlainHookRecord(val: unknown): Readonly<Record<string, unknown>> {',
    '  if (!isHookRecord(val)) return {};',
    '  const out: Record<string, unknown> = {};',
    '  for (const [k, v] of Object.entries(val)) out[k] = v;',
    '  return out;',
    '}',
    '',
    'function toDomainCommandOutput(value: unknown): DomainCommandOutput {',
    '  if (value === null) return null;',
    '  if (value === undefined) return undefined;',
    '  if (typeof value === "string") return value;',
    '  if (typeof value === "number") return value;',
    '  if (typeof value === "boolean") return value;',
    '  if (typeof value === "bigint") return String(value);',
    '  if (value instanceof Date) return value.toISOString();',
    '  if (Array.isArray(value)) return value.map(toDomainCommandOutput);',
    '  if (typeof value === "object") {',
    '    const out: Record<string, DomainCommandOutput> = {};',
    '    for (const [k, v] of Object.entries(value)) {',
    '      if (v !== undefined) out[k] = toDomainCommandOutput(v);',
    '    }',
    '    return out;',
    '  }',
    '  return String(value);',
    '}',
    '',
    'function toDomainSagaExecutionResult(result: {',
    '  readonly ok: boolean;',
    '  readonly output?: unknown;',
    '  readonly completedSteps: ReadonlyArray<string>;',
    '  readonly receipts?: ReadonlyArray<{',
    '    readonly step: string;',
    '    readonly result: unknown;',
    '    readonly durationMs: number;',
    '  }>;',
    '  readonly failedStep?: string;',
    '  readonly errorTag?: string;',
    '  readonly errorMessage?: string;',
    '  readonly compensatedSteps?: ReadonlyArray<string>;',
    '  readonly compensationErrors?: ReadonlyArray<DomainSagaCompensationError>;',
    '}): DomainSagaExecutionResult {',
    '  if (result.ok) {',
    '    return {',
    '      ok: true,',
    '      output: toDomainCommandOutput(result.output),',
    '      completedSteps: [...result.completedSteps],',
    '      receipts: (result.receipts ?? []).map(',
    '        (r): DomainSagaStepReceipt => ({',
    '          step: r.step,',
    '          result: toDomainCommandOutput(r.result),',
    '          durationMs: toNonNegativeAmount(r.durationMs),',
    '        })',
    '      ),',
    '    };',
    '  }',
    '  return {',
    '    ok: false,',
    '    failedStep: result.failedStep ?? "saga",',
    '    errorTag: result.errorTag ?? "SagaError",',
    '    errorMessage: result.errorMessage ?? "Saga execution failed",',
    '    completedSteps: [...result.completedSteps],',
    '    compensatedSteps: [...(result.compensatedSteps ?? [])],',
    '    compensationErrors: [...(result.compensationErrors ?? [])],',
    '  };',
    '}',
    '',
    'function toCoreActorSession(actor: DomainSession | null): CoreDomainActor | null {',
    '  if (!actor) return null;',
    '  const roles = actor.roles.flatMap((r) => {',
    '    const opt = Schema.decodeUnknownOption(RoleNameSchema)(r);',
    '    return Option.isSome(opt) ? [opt.value] : [];',
    '  });',
    '  const emailOpt = actor.email ? Schema.decodeUnknownOption(EmailSchema)(actor.email) : Option.none();',
    '  return withActorHelpers({',
    '    userId: actor.userId,',
    '    roles,',
    '    ...(Option.isSome(emailOpt) ? { email: emailOpt.value } : {}),',
    '    ...(actor.profile ? { profile: actor.profile } : {}),',
    '  });',
    '}',
    '',
    'function isDomainModelDefLike(value: unknown): value is DomainModelDef {',
    '  if (typeof value !== "object" || value === null) return false;',
    '  return (',
    '    typeof Reflect.get(value, "name") === "string" &&',
    '    Array.isArray(Reflect.get(value, "entities")) &&',
    '    Array.isArray(Reflect.get(value, "commands"))',
    '  );',
    '}',
    '',
    'function findLoadedDomainModel(mod: object): DomainModelDef | undefined {',
    '  for (const value of Object.values(mod)) {',
    '    if (isDomainModelDefLike(value)) return value;',
    '  }',
    '  return undefined;',
    '}',
    '',
    'function mapEngineError(err: unknown): DomainRuntimeError {',
    '  const tag = readHookObjStr(err, "_tag") ?? "DomainError";',
    '  const message = err instanceof Error ? err.message : (readHookObjStr(err, "message") ?? String(err));',
    '  if (tag === "Unauthorized" || tag === "Forbidden") {',
    '    return new DomainAccessError(tag, message);',
    '  }',
    '  if (tag === "ValidationError" || tag === "Validation") {',
    '    return new DomainValidationError({',
    '      message,',
    '      ...(readHookObjStr(err, "field") ? { field: readHookObjStr(err, "field") } : {}),',
    '    });',
    '  }',
    '  const resolvedTag =',
    '    tag === "Rejection" || tag === "RejectionError"',
    '      ? (readHookObjStr(err, "tag") ?? "DomainError")',
    '      : tag;',
    '  const httpStatus = readHookObjNum(err, "httpStatus") ?? (tag === "NotFound" ? 404 : 409);',
    '  return new DomainOperationError({',
    '    tag: resolvedTag,',
    '    message,',
    '    httpStatus,',
    '  });',
    '}',
    '',
    'export function buildDomainModelHooksLayer(options?: {',
    '  readonly services?: LiveDomainServicesOverrides;',
    '}): Layer.Layer<DomainModelHooksService> {',
    '  const model = findLoadedDomainModel(domainModelModule);',
    `  if (!model) return ${hasSagas ? 'makeCustomSagaHooksLayer(getCustomDomainSagaHandlers())' : 'NoopDomainModelHooksLayer'};`,
    '  const engine = createDomainModelEngine(model, { workflowExecutionMode: "domainEventsOnly"' +
      (scriptRegistry ? ', workflowScripts: ' + scriptRegistry : '') +
      ' });',
    '  const findCmd = (kind: "create" | "update" | "delete", entity: string) =>',
    '    model.commands.find((c) => c.target.name === entity && c.kind === kind);',
    '  const buildEngineExecLayer = (',
    '    actor: DomainSession | null,',
    '    repository: DomainRepositoryShape,',
    '    eventsRef: Ref.Ref<ReadonlyArray<DomainBusEvent>>',
    '  ) => {',
    '    const toRepoErr = (cause: unknown) =>',
    '      new DomainServiceError(',
    '        "DomainRepository",',
    '        cause instanceof Error ? cause.message : String(cause),',
    '        { cause }',
    '      );',
    '    const repoBridge: EngineRepositoryShape = {',
    '      load: (entity, id) =>',
    '        (repository.getEntityRecord',
    '          ? repository.getEntityRecord(entity, String(id))',
    '          : Effect.succeed(undefined)',
    '        ).pipe(',
    '          Effect.map((rec) => (rec ? toEngineStoredRecord(rec, String(id)) : undefined)),',
    '          Effect.mapError(toRepoErr)',
    '        ),',
    '      list: (entity, opts) =>',
    '        repository.listEntityRecords ? repository.listEntityRecords(entity, opts).pipe(',
    '          Effect.map((rows) => rows.map((row) => toEngineStoredRecord(row))),',
    '          Effect.mapError(toRepoErr)',
    '        ) : Effect.fail(new DomainServiceError("DomainRepository", "listEntityRecords is required for " + entity)),',
    '      query: (queryIr, params) =>',
    '        repository.executeQuery(queryIr.name, params, actor).pipe(',
    '          Effect.map((rows) => ({ rows, total: rows.length })),',
    '          Effect.mapError(toRepoErr)',
    '        ),',
    '      insert: (entity, data) => {',
    '        const cmd = findCmd("create", entity);',
    '        if (!cmd) {',
    '          if (repository.createEntityRecord) return repository.createEntityRecord(entity,data).pipe(Effect.map(row=>toEngineStoredRecord(row)),Effect.mapError(toRepoErr));',
    '          return Effect.fail(new DomainServiceError("DomainRepository", `No create command configured for entity ${entity}`));',
    '        }',
    '        return repository.executeCommand(cmd.name, data, actor).pipe(',
    '          Effect.map((res) => toEngineStoredRecord(toPlainHookRecord(res))),',
    '          Effect.mapError(toRepoErr)',
    '        );',
    '      },',
    '      patch: (entity, id, patch) => {',
    '        const cmd = findCmd("update", entity);',
    '        if (!cmd) {',
    '          if (repository.updateEntityRecord) return repository.updateEntityRecord(entity,String(id),patch).pipe(Effect.map(row=>toEngineStoredRecord(row,String(id))),Effect.mapError(toRepoErr));',
    '          return Effect.fail(new DomainServiceError("DomainRepository", `No update command configured for entity ${entity}`));',
    '        }',
    '        return repository.executeCommand(cmd.name, { ...patch, id: String(id) }, actor).pipe(',
    '          Effect.map((res) => toEngineStoredRecord(toPlainHookRecord(res), String(id))),',
    '          Effect.mapError(toRepoErr)',
    '        );',
    '      },',
    '      remove: (entity, id) => {',
    '        const cmd = findCmd("delete", entity);',
    '        if (!cmd) {',
    '          if (repository.deleteEntityRecord) return repository.deleteEntityRecord(entity,String(id)).pipe(Effect.asVoid,Effect.mapError(toRepoErr));',
    '          return Effect.fail(new DomainServiceError("DomainRepository", `No delete command configured for entity ${entity}`));',
    '        }',
    '        return repository.executeCommand(cmd.name, { id: String(id) }, actor).pipe(',
    '          Effect.asVoid,',
    '          Effect.mapError(toRepoErr)',
    '        );',
    '      },',
    '      uploadAttachment: () =>',
    '        Effect.fail(new DomainServiceError("DomainRepository", "Use HTTP attachment upload")),',
    '    };',
    '    const busBridge = {',
    '      publish: (event: DomainBusEvent) => Ref.update(eventsRef, (prev) => [...prev, event]),',
    '      subscribe: () => Effect.succeed(() => Effect.void),',
    '      published: () => Ref.get(eventsRef),',
    '    };',
    ...(hasLiveServiceGlue
      ? [
          '    const autoLayers = buildAutoExternalServicesLayers(model.externalServices);',
          '    const autoServices = autoLayers.length > 0 ? { layers: autoLayers } : undefined;',
          '    const withCustomServices = mergeLiveDomainServicesOverrides(',
          '      autoServices,',
          '      getCustomDomainServicesOverrides()',
          '    );',
          '    const resolvedServices = mergeLiveDomainServicesOverrides(',
          '      withCustomServices,',
          '      options?.services',
          '    );',
        ]
      : []),
    '    const services = ' + (hasLiveServiceGlue ? 'resolvedServices;' : 'options?.services;'),
    '    const autoEmailLayer = buildAutoEmailServiceLayer(model.integrations);',
    '    const liveLayer = autoEmailLayer',
    '      ? buildLiveDomainServicesLayer({ ...services, layers: [autoEmailLayer, ...(services?.layers ?? [])] })',
    hasLiveServiceGlue
      ? '      : buildLiveDomainServicesLayer(services);'
      : '      : buildLiveDomainServicesLayer(options?.services);',
    '    return Layer.mergeAll(',
    '      CurrentActor.live(toCoreActorSession(actor)),',
    '      DomainRepository.live(repoBridge),',
    '      DomainEventBus.live(busBridge),',
    '      services?.email ? Layer.merge(liveLayer, DomainEmailService.live(services.email)) : liveLayer',
    '    );',
    '  };',
    '',
    '  const baseHooks: DomainModelHooksShape = {',
    '    runCommand: ({ commandName, input, actor, repository }) => {',
    '      const hasCmd = model.commands.some((c) => c.name === commandName);',
    '      if (!hasCmd) {',
    '        return Effect.succeed({ handled: false } satisfies DomainModelHookResult);',
    '      }',
    '      return Effect.gen(function* () {',
    '        const eventsRef = yield* Ref.make<ReadonlyArray<DomainBusEvent>>([]);',
    '        const execLayer = buildEngineExecLayer(actor, repository, eventsRef);',
    '        const outcome = yield* engine.executeCommand(commandName, input).pipe(',
    '          Effect.provide(execLayer),',
    '          Effect.mapError(mapEngineError)',
    '        );',
    '        const events = outcome.emittedEvents.map((ev) => ({',
    '          channel: ev.channel ?? `event:${ev.name}`,',
    '          payload: ev.payload,',
    '        }));',
    '        return { handled: true, data: toDomainCommandOutput(outcome.value), events } satisfies DomainModelHookResult;',
    '      });',
    '    },',
    '    runSaga: ({ sagaName, input, actor, repository, eventBus }) => {',
    '      const hasSaga = (model.sagas ?? []).some((s) => s.name === sagaName);',
    '      if (!hasSaga) {',
    '        return Effect.fail(',
    '          new DomainOperationError({',
    '            tag: "NotFound",',
    '            message: `Saga "${sagaName}" is not registered on domain model "${model.name}"`,',
    '            httpStatus: 404,',
    '          })',
    '        );',
    '      }',
    '      return Effect.gen(function* () {',
    '        const eventsRef = yield* Ref.make<ReadonlyArray<DomainBusEvent>>([]);',
    '        const execLayer = buildEngineExecLayer(actor, repository, eventsRef);',
    '        const outcome = yield* engine.executeSaga(sagaName, input).pipe(',
    '          Effect.provide(execLayer),',
    '          Effect.mapError(mapEngineError)',
    '        );',
    '        const published = yield* Ref.get(eventsRef);',
    '        for (const ev of published) {',
    '          yield* eventBus.publish(ev.channel ?? `event:${ev.name}`, toPlainHookRecord(ev.payload));',
    '        }',
    '        return toDomainSagaExecutionResult(outcome);',
    '      });',
    '    },',
    '  };',
    hasSagas
      ? '  return makeCustomSagaHooksLayer(getCustomDomainSagaHandlers(), baseHooks);'
      : '  return makeDomainModelHooksLayer(baseHooks);',
    '}',
    '',
    'export const domainModelHooksLayer: Layer.Layer<DomainModelHooksService> = buildDomainModelHooksLayer();',
  ];
}

export function getReactiveRules(ir: CompiledDomainIR, hasBindings: boolean) {
  const triggers = new Map(ir.events.map((e) => [e.name, e.triggerKind]));
  const policiesByName = new Map(ir.policies?.map((p) => [p.name, p]));
  const policies = (ir.policies ?? []).filter(
    (p) =>
      p.active !== false && isAppReactiveTrigger(triggers.get(p.event), hasBindings, p.dispatches)
  );
  const workflows = ir.workflows.filter(
    (w) =>
      w.active !== false &&
      !policiesByName.has(w.name) &&
      isAppReactiveTrigger(triggers.get(w.event), hasBindings)
  );
  return { policies, workflows };
}
export function hasReactiveDomainWorkflows(ir: CompiledDomainIR): boolean {
  const { policies, workflows } = getReactiveRules(ir, false);
  return policies.length + workflows.length > 0;
}
export function findAutoEmailIntegration(ir: CompiledDomainIR) {
  return ir.integrations?.find(isEmailCapableIntegration);
}
export function hasLiveServiceGlue(ir: CompiledDomainIR): boolean {
  return (
    hasReactiveDomainWorkflows(ir) ||
    (ir.secrets?.length ?? 0) > 0 ||
    (ir.integrations?.length ?? 0) > 0 ||
    (ir.externalServices?.length ?? 0) > 0
  );
}

const SAFE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatServicePropKey(key: string): string {
  return SAFE_IDENT_RE.test(key) ? key : JSON.stringify(key);
}

/** Emit `services-live.ts` wiring declared `Secret.ref` and `Integration.use` to self-contained Teable runtime credential helpers. */
export function emitSharedServicesLiveTs(
  ir: CompiledDomainIR,
  options: { readonly headerComment: string }
): string {
  const secrets = ir.secrets ?? [];
  const integrations = ir.integrations ?? [];
  const externalServices = ir.externalServices ?? [];
  const autoServices = externalServices.filter((s) => s.integration?.selfContainedSynthesizable);
  const emailIntegration = findAutoEmailIntegration(ir);
  const emailSpec = emailIntegration && resolveEmailIntegrationSpec(emailIntegration);
  const autoHasAction =
    Boolean(emailSpec) ||
    autoServices.some((s) => s.operations.some((o) => o.binding?.kind === 'action'));
  const autoHasEndpoint = autoServices.some((s) =>
    s.operations.some((o) => o.binding?.kind === 'endpoint')
  );

  const needsRequiredSecret = secrets.some((s) => s.required);
  const needsOptionalSecret = secrets.some((s) => !s.required);
  const needsToken = integrations.some((i) => i.source === 'native' || i.source === 'any');
  const needsCall =
    integrations.some((i) => i.source === 'composio' || i.source === 'any') ||
    autoHasEndpoint ||
    autoHasAction;
  const needsAction =
    integrations.some(
      (i) => (i.source === 'composio' || i.source === 'any') && i.actions.length > 0
    ) || autoHasAction;
  const needsRemoteCreds = needsToken || needsCall || needsAction;
  const needsEffect =
    needsRequiredSecret || needsOptionalSecret || needsRemoteCreds || autoServices.length > 0;
  const needsEnvReader = needsRequiredSecret || needsOptionalSecret || needsRemoteCreds;

  const lines: string[] = [
    `// ${options.headerComment}`,
    '// Auto-generated self-contained live credential helpers for declared Secret.ref, Integration.use, and ExternalService assets.',
    ...(autoServices.length > 0 || emailSpec ? ["import * as Context from 'effect/Context';"] : []),
    ...(emailSpec ? ["import {emailIntegrationArguments,emailSendResult} from './runtime';"] : []),
    needsEffect
      ? "import * as Effect from 'effect/Effect';"
      : "import type * as Effect from 'effect/Effect';",
    ...(autoServices.length > 0 || emailSpec
      ? ["import * as Layer from 'effect/Layer';"]
      : ["import type * as Layer from 'effect/Layer';"]),
    "import * as Schema from 'effect/Schema';",
    '',
    'type EmailMessage = { readonly to:string | readonly string[]; readonly from?:string; readonly cc?:string | readonly string[]; readonly bcc?:string | readonly string[]; readonly replyTo?:string; readonly subject:string; readonly body:string };',
    'export type LiveDomainServicesOverrides = {',
    '  readonly email?: {readonly send:(mail:EmailMessage)=>Effect.Effect<{readonly messageId:string;readonly accepted:boolean},DomainServiceError>};',
    '  readonly layers?: ReadonlyArray<Layer.Any>;',
    '};',
    '',
  ];

  lines.push(
    'export class DomainServiceError extends Schema.TaggedError<DomainServiceError>(',
    "  'DomainServiceError'",
    ")('DomainServiceError', {",
    '  service: Schema.String,',
    '  message: Schema.String,',
    '}) {',
    '  static readonly httpStatus = 502;',
    '  constructor(',
    '    service: string,',
    '    message: string,',
    '    options?: { readonly cause?: unknown }',
    '  ) {',
    '    super({ service, message: `[${service}] ${message}` });',
    '    if (options?.cause !== undefined) {',
    "      Object.defineProperty(this, 'cause', {",
    '        value: options.cause,',
    '        enumerable: false,',
    '        writable: true,',
    '        configurable: true,',
    '      });',
    '    }',
    '  }',
    '}',
    ''
  );

  if (needsEnvReader) {
    lines.push(
      'function isCredentialRecord(value: unknown): value is Record<string, unknown> {',
      "  return typeof value === 'object' && value !== null && !Array.isArray(value);",
      '}',
      '',
      'function readServiceRuntimeEnv(key: string): string | undefined {',
      "  const proc: unknown = Reflect.get(globalThis, 'process');",
      '  if (!isCredentialRecord(proc)) return undefined;',
      "  const env: unknown = proc['env'];",
      '  if (!isCredentialRecord(env)) return undefined;',
      '  const raw = env[key];',
      "  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;",
      '}',
      ''
    );
  }

  if (needsOptionalSecret) {
    lines.push(
      'export function readOptionalDomainSecret(alias: string): Effect.Effect<string | undefined> {',
      '  return Effect.sync(() => readServiceRuntimeEnv(alias));',
      '}',
      ''
    );
  }

  if (needsRequiredSecret) {
    lines.push(
      'export function readRequiredDomainSecret(',
      '  alias: string,',
      '  description?: string',
      '): Effect.Effect<string, DomainServiceError> {',
      '  return Effect.suspend(() => {',
      '    const val = readServiceRuntimeEnv(alias);',
      '    if (val !== undefined) return Effect.succeed(val);',
      '    const descSuffix = description ? ` (${description})` : "";',
      '    return Effect.fail(',
      '      new DomainServiceError(',
      "        'DomainSecret',",
      "        `Required secret '${alias}'${descSuffix} is not set in server process.env.${alias}. Grant the secret on Teable App settings or configure process.env.${alias}.`",
      '      )',
      '    );',
      '  });',
      '}',
      ''
    );
  }

  if (needsRemoteCreds) {
    lines.push(
      'export type TeableConnectionErrorCode =',
      "  | 'not_granted'",
      "  | 'reauth_required'",
      "  | 'no_token'",
      "  | 'missing_config'",
      "  | 'unknown';",
      '',
      'export type TeableCredentialsConfig = {',
      '  readonly baseUrl?: string;',
      '  readonly token?: string;',
      '  readonly appId?: string;',
      '  readonly fetchImpl?: typeof fetch;',
      '};',
      '',
      'export type TeableConnectionToken = {',
      '  readonly accessToken: string;',
      '  readonly provider: string;',
      '  readonly credentialId: string;',
      '  readonly alias: string;',
      '};',
      '',
      'export type TeableConnectionCallParam = {',
      '  readonly name: string;',
      '  readonly value: string;',
      '  readonly in: string;',
      '};',
      '',
      'export type TeableConnectionCallRequest =',
      '  | {',
      '      readonly endpoint: string;',
      '      readonly method?: string;',
      '      readonly body?: unknown;',
      '      readonly parameters?: ReadonlyArray<TeableConnectionCallParam>;',
      '    }',
      '  | {',
      '      readonly toolSlug: string;',
      '      readonly arguments?: Readonly<Record<string, unknown>>;',
      '    };',
      '',
      'export type TeableConnectionCallResult<T = unknown> = {',
      '  readonly data: T;',
      '  readonly error: string | null;',
      '  readonly logId?: string;',
      '};',
      '',
      'function trimTrailingSlashes(raw: string): string {',
      '  let end = raw.length;',
      '  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;',
      '  return raw.slice(0, end);',
      '}',
      '',
      'function readCredentialErrorBody(raw: unknown): {',
      '  readonly message?: string;',
      '  readonly serverCode?: string;',
      '} {',
      '  if (!isCredentialRecord(raw)) return {};',
      "  const msg = typeof raw['message'] === 'string' ? raw['message'] : undefined;",
      "  const data = isCredentialRecord(raw['data']) ? raw['data'] : undefined;",
      "  const dataCode = data && typeof data['code'] === 'string' ? data['code'] : undefined;",
      "  const topCode = typeof raw['code'] === 'string' ? raw['code'] : undefined;",
      '  const serverCode = dataCode ?? topCode;',
      '  return {',
      '    ...(msg !== undefined ? { message: msg } : {}),',
      '    ...(serverCode !== undefined ? { serverCode } : {}),',
      '  };',
      '}',
      '',
      'function resolveTeableCredentialsRuntime(config?: TeableCredentialsConfig): Effect.Effect<',
      '  {',
      '    readonly baseUrl: string;',
      '    readonly token: string;',
      '    readonly appId: string;',
      '    readonly fetchImpl: typeof fetch;',
      '  },',
      '  DomainServiceError',
      '> {',
      '  const baseUrlRaw =',
      '    config?.baseUrl ??',
      "    readServiceRuntimeEnv('TEABLE_API_URL') ??",
      "    readServiceRuntimeEnv('PUBLIC_ORIGIN') ??",
      "    readServiceRuntimeEnv('NEXT_PUBLIC_TEABLE_API_URL');",
      '  const token =',
      '    config?.token ??',
      "    readServiceRuntimeEnv('TEABLE_APP_TOKEN') ??",
      "    readServiceRuntimeEnv('TEABLE_API_TOKEN') ??",
      "    readServiceRuntimeEnv('TEABLE_TOKEN');",
      "  const appId = config?.appId ?? readServiceRuntimeEnv('TEABLE_APP_ID');",
      '  const missing: string[] = [];',
      "  if (!baseUrlRaw) missing.push('TEABLE_API_URL');",
      "  if (!token) missing.push('TEABLE_APP_TOKEN');",
      "  if (!appId) missing.push('TEABLE_APP_ID');",
      '  if (missing.length > 0 || !baseUrlRaw || !token || !appId) {',
      '    return Effect.fail(',
      '      new DomainServiceError(',
      "        'TeableCredentials',",
      "        `[missing_config] Missing Teable credential environment variable(s): ${missing.join(', ')}`,",
      "        { cause: { code: 'missing_config', missing } }",
      '      )',
      '    );',
      '  }',
      '  const fetchImpl = config?.fetchImpl ?? globalThis.fetch;',
      "  if (typeof fetchImpl !== 'function') {",
      '    return Effect.fail(',
      '      new DomainServiceError(',
      "        'TeableCredentials',",
      "        '[missing_config] globalThis.fetch is unavailable for Teable credential request',",
      "        { cause: { code: 'missing_config' } }",
      '      )',
      '    );',
      '  }',
      '  return Effect.succeed({',
      '    baseUrl: trimTrailingSlashes(baseUrlRaw),',
      '    token,',
      '    appId,',
      '    fetchImpl,',
      '  });',
      '}',
      ''
    );
  }

  if (needsToken) {
    lines.push(
      'function mapConnectionFailureCode(',
      '  status: number,',
      '  serverCode: string | undefined',
      '): TeableConnectionErrorCode {',
      "  if (status === 404) return 'not_granted';",
      "  if (serverCode === 'CONNECTION_REAUTH_REQUIRED') return 'reauth_required';",
      "  if (serverCode === 'CONNECTION_HAS_NO_TOKEN') return 'no_token';",
      "  return 'unknown';",
      '}',
      '',
      'export function getTeableConnectionToken(',
      '  alias: string,',
      '  config?: TeableCredentialsConfig',
      '): Effect.Effect<TeableConnectionToken, DomainServiceError> {',
      '  return Effect.gen(function* () {',
      '    const cfg = yield* resolveTeableCredentialsRuntime(config);',
      '    const url = `${cfg.baseUrl}/api/credential/resource/app/${encodeURIComponent(cfg.appId)}/connection-token`;',
      '    const res = yield* Effect.tryPromise({',
      '      try: async () => {',
      '        const response = await cfg.fetchImpl(url, {',
      "          method: 'POST',",
      "          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },",
      '          body: JSON.stringify({ alias }),',
      "          cache: 'no-store',",
      '        });',
      '        const rawBody: unknown = await response.json().catch(() => ({}));',
      '        return { ok: response.ok, status: response.status, rawBody };',
      '      },',
      '      catch: (err) =>',
      '        new DomainServiceError(',
      "          'TeableCredentials',",
      "          `[unknown] Failed to fetch connection token for '${alias}': ${err instanceof Error ? err.message : String(err)}`,",
      '          { cause: err }',
      '        ),',
      '    });',
      '    if (!res.ok) {',
      '      const errBody = readCredentialErrorBody(res.rawBody);',
      '      const code = mapConnectionFailureCode(res.status, errBody.serverCode);',
      '      const baseMsg = errBody.message ?? `Connection ${alias}: HTTP ${res.status}`;',
      '      const hint =',
      "        code === 'no_token'",
      "          ? ` Call callTeableConnection('${alias}', ...) or invokeTeableIntegrationAction('${alias}', ...) instead.`",
      "          : code === 'reauth_required'",
      "            ? ' Owner must reconnect this integration in Teable Settings > Integrations.'",
      "            : '';",
      '      return yield* Effect.fail(',
      "        new DomainServiceError('TeableCredentials', `[${code}] ${baseMsg}${hint}`, {",
      '          cause: { code, alias, status: res.status, serverCode: errBody.serverCode },',
      '        })',
      '      );',
      '    }',
      '    const obj = isCredentialRecord(res.rawBody) ? res.rawBody : {};',
      "    const accessToken = typeof obj['accessToken'] === 'string' ? obj['accessToken'] : '';",
      "    const provider = typeof obj['provider'] === 'string' ? obj['provider'] : '';",
      "    const credentialId = typeof obj['credentialId'] === 'string' ? obj['credentialId'] : '';",
      "    const resolvedAlias = typeof obj['alias'] === 'string' ? obj['alias'] : alias;",
      '    if (!accessToken) {',
      '      return yield* Effect.fail(',
      '        new DomainServiceError(',
      "          'TeableCredentials',",
      "          `[unknown] Connection '${alias}' token response did not contain accessToken`,",
      "          { cause: { code: 'unknown', alias, rawBody: res.rawBody } }",
      '        )',
      '      );',
      '    }',
      '    return { accessToken, provider, credentialId, alias: resolvedAlias };',
      '  });',
      '}',
      ''
    );
  }

  if (needsCall || needsAction) {
    lines.push(
      'function decodeTypedCredentialData<T>(value: unknown): T;',
      'function decodeTypedCredentialData(value: unknown): unknown {',
      '  return value;',
      '}',
      '',
      'export function callTeableConnection<T = unknown>(',
      '  alias: string,',
      '  request: TeableConnectionCallRequest,',
      '  config?: TeableCredentialsConfig',
      '): Effect.Effect<TeableConnectionCallResult<T>, DomainServiceError> {',
      '  return Effect.gen(function* () {',
      '    const cfg = yield* resolveTeableCredentialsRuntime(config);',
      '    const url = `${cfg.baseUrl}/api/credential/resource/app/${encodeURIComponent(cfg.appId)}/composio-call`;',
      '    const res = yield* Effect.tryPromise({',
      '      try: async () => {',
      '        const response = await cfg.fetchImpl(url, {',
      "          method: 'POST',",
      "          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },",
      '          body: JSON.stringify({ alias, ...request }),',
      "          cache: 'no-store',",
      '        });',
      '        const rawBody: unknown = await response.json().catch(() => ({}));',
      '        return { ok: response.ok, status: response.status, rawBody };',
      '      },',
      '      catch: (err) =>',
      '        new DomainServiceError(',
      "          'TeableCredentials',",
      "          `[unknown] Failed to invoke connection '${alias}': ${err instanceof Error ? err.message : String(err)}`,",
      '          { cause: err }',
      '        ),',
      '    });',
      '    if (!res.ok) {',
      '      const errBody = readCredentialErrorBody(res.rawBody);',
      "      const code = res.status === 404 ? 'not_granted' : 'unknown';",
      '      const baseMsg = errBody.message ?? `Connection ${alias}: HTTP ${res.status}`;',
      '      return yield* Effect.fail(',
      "        new DomainServiceError('TeableCredentials', `[${code}] ${baseMsg}`, {",
      '          cause: { code, alias, status: res.status, serverCode: errBody.serverCode },',
      '        })',
      '      );',
      '    }',
      '    const obj = isCredentialRecord(res.rawBody) ? res.rawBody : {};',
      "    const errorVal = typeof obj['error'] === 'string' ? obj['error'] : null;",
      "    const logIdVal = typeof obj['logId'] === 'string' ? obj['logId'] : undefined;",
      '    return {',
      "      data: decodeTypedCredentialData<T>(obj['data']),",
      '      error: errorVal,',
      '      ...(logIdVal !== undefined ? { logId: logIdVal } : {}),',
      '    };',
      '  });',
      '}',
      ''
    );
  }

  if (needsAction) {
    lines.push(
      'export function invokeTeableIntegrationAction<T = unknown>(',
      '  alias: string,',
      '  toolSlug: string,',
      '  args?: Readonly<Record<string, unknown>>,',
      '  config?: TeableCredentialsConfig',
      '): Effect.Effect<T, DomainServiceError> {',
      '  return Effect.gen(function* () {',
      '    const res = yield* callTeableConnection<T>(',
      '      alias,',
      '      {',
      '        toolSlug,',
      '        ...(args !== undefined ? { arguments: args } : {}),',
      '      },',
      '      config',
      '    );',
      '    if (res.error) {',
      '      return yield* Effect.fail(',
      '        new DomainServiceError(',
      "          'TeableCredentials',",
      "          `Connection '${alias}' action '${toolSlug}' failed: ${res.error}`,",
      '          { cause: { alias, toolSlug, logId: res.logId, error: res.error } }',
      '        )',
      '      );',
      '    }',
      '    return res.data;',
      '  });',
      '}',
      ''
    );
  }

  if (secrets.length > 0) {
    lines.push('export const domainSecretsMeta = {');
    for (const s of secrets) {
      lines.push(
        `  ${formatServicePropKey(s.alias)}: { alias: ${JSON.stringify(s.alias)}, required: ${String(s.required)}, scope: ${JSON.stringify(s.scope)}${s.description ? `, description: ${JSON.stringify(s.description)}` : ''} },`
      );
    }
    lines.push('} as const;', '');

    lines.push('export const domainSecrets = {');
    for (const s of secrets) {
      const fnExpr = s.required
        ? `() => readRequiredDomainSecret(${JSON.stringify(s.alias)}${s.description ? `, ${JSON.stringify(s.description)}` : ''})`
        : `() => readOptionalDomainSecret(${JSON.stringify(s.alias)})`;
      lines.push(`  ${formatServicePropKey(s.alias)}: ${fnExpr},`);
    }
    lines.push('} as const;', '');

    lines.push(
      'export function checkDomainSecretsEnv(): { readonly ok: boolean; readonly missing: ReadonlyArray<string> } {',
      "  const proc: unknown = Reflect.get(globalThis, 'process');",
      '  const rawEnv: unknown =',
      "    typeof proc === 'object' && proc !== null ? Reflect.get(proc, 'env') : undefined;",
      "  const envRec = typeof rawEnv === 'object' && rawEnv !== null ? rawEnv : {};",
      '  const missing: string[] = [];',
      '  for (const entry of Object.values(domainSecretsMeta)) {',
      '    if (!entry.required) continue;',
      '    const v: unknown = Reflect.get(envRec, entry.alias);',
      "    if (typeof v !== 'string' || v.trim().length === 0) missing.push(entry.alias);",
      '  }',
      '  return { ok: missing.length === 0, missing };',
      '}',
      ''
    );
  }

  if (integrations.length > 0) {
    lines.push('export const domainIntegrations = {');
    for (const integ of integrations) {
      const prop = formatServicePropKey(integ.alias);
      const aliasLit = JSON.stringify(integ.alias);
      lines.push(
        `  ${prop}: {`,
        `    alias: ${aliasLit},`,
        `    toolkit: ${JSON.stringify(integ.toolkit)},`,
        `    source: ${JSON.stringify(integ.source)},`,
        `    required: ${String(integ.required)},`
      );
      if (integ.source === 'native' || integ.source === 'any') {
        lines.push(
          `    getToken: (config?: TeableCredentialsConfig) => getTeableConnectionToken(${aliasLit}, config),`
        );
      }
      if (integ.source === 'composio' || integ.source === 'any') {
        lines.push(
          `    call: <T = unknown>(request: TeableConnectionCallRequest, config?: TeableCredentialsConfig) => callTeableConnection<T>(${aliasLit}, request, config),`
        );
        const uniqueActions = Array.from(new Set(integ.actions));
        if (uniqueActions.length > 0) {
          lines.push('    actions: {');
          for (const slug of uniqueActions) {
            lines.push(
              `      ${formatServicePropKey(slug)}: <T = unknown>(args?: Readonly<Record<string, unknown>>, config?: TeableCredentialsConfig) => invokeTeableIntegrationAction<T>(${aliasLit}, ${JSON.stringify(slug)}, args, config),`
            );
          }
          lines.push('    },');
        }
      }
      lines.push('  },');
    }
    lines.push('} as const;', '');
  }

  if (externalServices.length > 0) {
    lines.push('export const DOMAIN_EXTERNAL_SERVICES_MANIFEST = [');
    for (const svc of externalServices) {
      const opsLit = svc.operations
        .map((op) => {
          const descPart = op.description ? `, description: ${JSON.stringify(op.description)}` : '';
          const bindPart = op.binding ? `, binding: ${JSON.stringify(op.binding)}` : '';
          return `{ name: ${JSON.stringify(op.name)}${descPart}${bindPart} }`;
        })
        .join(', ');
      const integPart = svc.integration ? `, integration: ${JSON.stringify(svc.integration)}` : '';
      lines.push(
        `  { name: ${JSON.stringify(svc.name)}, key: ${JSON.stringify(svc.key)}${svc.description ? `, description: ${JSON.stringify(svc.description)}` : ''}${integPart}, operations: [${opsLit}] },`
      );
    }
    lines.push('] as const;', '');
  }

  if (autoServices.length > 0) {
    lines.push('export const domainExternalServices = {');
    for (const svc of autoServices) {
      const integ = svc.integration;
      if (!integ) continue;
      const prop = formatServicePropKey(svc.name);
      const aliasLit = JSON.stringify(integ.alias);
      lines.push(`  ${prop}: {`);
      for (const op of svc.operations) {
        const opProp = formatServicePropKey(op.name);
        if (op.binding?.kind === 'action') {
          const slugLit = JSON.stringify(op.binding.toolSlug);
          lines.push(
            `    ${opProp}: <T = unknown>(input?: Readonly<Record<string, unknown>>, config?: TeableCredentialsConfig) => invokeTeableIntegrationAction<T>(${aliasLit}, ${slugLit}, input, config),`
          );
        } else if (op.binding?.kind === 'endpoint') {
          const endpointLit = JSON.stringify(op.binding.endpoint);
          const methodLit = JSON.stringify(op.binding.method);
          lines.push(
            `    ${opProp}: <T = unknown>(input?: unknown, config?: TeableCredentialsConfig) =>`,
            '      Effect.gen(function* () {',
            `        const res = yield* callTeableConnection<T>(${aliasLit}, { endpoint: ${endpointLit}, method: ${methodLit}, ...(input !== undefined ? { body: input } : {}) }, config);`,
            '        if (res.error) {',
            `          return yield* Effect.fail(new DomainServiceError(${JSON.stringify(svc.name)}, \`Integration endpoint '${op.name}' failed: \${res.error}\`, { cause: { alias: ${aliasLit}, endpoint: ${endpointLit}, logId: res.logId } }));`,
            '        }',
            '        return res.data;',
            '      }),'
          );
        }
      }
      lines.push('  },');
    }
    lines.push('} as const;', '');

    lines.push(
      'export function createAutoExternalServiceLayers(',
      '  config?: TeableCredentialsConfig',
      '): ReadonlyArray<Layer.Any> {',
      '  return ['
    );
    for (const svc of autoServices) {
      const prop = formatServicePropKey(svc.name);
      lines.push(
        '    Layer.succeed(',
        `      Context.Service<unknown, Readonly<Record<string, unknown>>>(${JSON.stringify(svc.key)}),`,
        '      {'
      );
      for (const op of svc.operations) {
        const opProp = formatServicePropKey(op.name);
        if (op.binding?.kind === 'action') {
          lines.push(
            `        ${opProp}: (input?: Readonly<Record<string, unknown>>) => domainExternalServices.${prop}.${opProp}(input, config),`
          );
        } else if (op.binding?.kind === 'endpoint') {
          lines.push(
            `        ${opProp}: (input?: unknown) => domainExternalServices.${prop}.${opProp}(input, config),`
          );
        }
      }
      lines.push('      }', '    ),');
    }
    lines.push('  ];', '}', '');
  }

  if (emailSpec)
    lines.push(
      'export const domainEmail = {',
      '  send: (mail:EmailMessage, config?:TeableCredentialsConfig) => invokeTeableIntegrationAction(' +
        JSON.stringify(emailSpec.alias) +
        ',' +
        JSON.stringify(emailSpec.toolSlug) +
        ', emailIntegrationArguments(' +
        JSON.stringify(emailSpec.toolSlug) +
        ',mail),config).pipe(Effect.map(emailSendResult)),',
      '};',
      'export function createAutoEmailServiceLayer(config?:TeableCredentialsConfig) {',
      "  return Layer.succeed(Context.Service<unknown, typeof domainEmail>('@teable/v2-domain/DomainEmailService'), {send: mail=>domainEmail.send(mail,config)});",
      '}'
    );
  lines.push(
    'export function createDomainServicesOverrides(',
    '  overrides: LiveDomainServicesOverrides = {}',
    '): LiveDomainServicesOverrides {',
    '  return overrides;',
    '}',
    ''
  );
  return lines.join('\n');
}

/** Emit starter `services-custom.ts` preserving user/agent ExternalService.live(...) bindings across syncs. */
export function emitSharedServicesCustomTs(
  ir: CompiledDomainIR,
  options: { readonly headerComment: string }
): string {
  const secrets = ir.secrets ?? [];
  const integrations = ir.integrations ?? [];
  const externalServices = ir.externalServices ?? [];
  const lines: string[] = [
    '// @teable-domain-starter-services',
    `// ${options.headerComment}`,
    '// Preserved across `teable domain sync` once customized.',
    '// Wire ExternalService.live(...) Layers and custom email/ai/http/clock overrides below.',
    ...(secrets.length > 0
      ? [
          `// Secrets (import { domainSecrets } from './services-live'): ${secrets.map((s) => s.alias).join(', ')}`,
        ]
      : []),
    ...(integrations.length > 0
      ? [
          `// Integrations (import { domainIntegrations } from './services-live'): ${integrations.map((i) => `${i.alias} (${i.toolkit}, ${i.source})`).join(', ')}`,
        ]
      : []),
    ...(externalServices.length > 0
      ? [
          `// ExternalServices: ${externalServices.map((s) => `${s.name}(${s.operations.map((o) => o.name).join(', ')})${s.integration?.autoSynthesized ? ` [auto-wired via ${s.integration.alias}]` : ''}`).join(', ')}`,
        ]
      : []),
    "import type { LiveDomainServicesOverrides } from './services-live';",
    '',
    'export function getCustomDomainServicesOverrides(): LiveDomainServicesOverrides {',
    '  return {};',
    '}',
    '',
  ];
  return lines.join('\n');
}

/** Emit starter `sagas-custom.ts` preserving user/agent Saga step & compensation handlers across syncs. */
export function emitSharedSagasCustomTs(
  ir: CompiledDomainIR,
  options: { readonly headerComment: string }
): string {
  const sagas = ir.sagas ?? [];
  const lines: string[] = [
    '// @teable-domain-starter-sagas',
    `// ${options.headerComment}`,
    '// Preserved across `teable domain sync` once customized.',
    '// Wire custom Saga handlers below using executeDomainSagaSteps({ steps: [{ name, execute, compensate }], input, context }).',
  ];
  for (const s of sagas) {
    const stepHints =
      s.steps.length > 0
        ? s.steps
            .map((st) =>
              st.hasCompensation ? `${st.name}(execute+compensate)` : `${st.name}(execute)`
            )
            .join(' -> ')
        : `mode=${s.mode}`;
    const inputHint =
      s.inputFields && s.inputFields.length > 0
        ? ` input: { ${s.inputFields.map((f) => `${f.name}${f.optional ? '?' : ''}: ${f.type}`).join(', ')} }`
        : '';
    lines.push(`// Saga ${s.name} [${stepHints}]${inputHint}`);
  }
  lines.push(
    "import { executeDomainSagaSteps, type DomainSagaRegistry } from './runtime';",
    '',
    'export function getCustomDomainSagaHandlers(): DomainSagaRegistry {',
    '  void executeDomainSagaSteps;',
    '  return {};',
    '}',
    ''
  );
  return lines.join('\n');
}

function collectWorkflowScripts(steps: readonly WorkflowStepIR[], scripts: Set<string>) {
  for (const step of steps) {
    if (step.kind === 'script' && step.script !== undefined) scripts.add(step.script);
    for (const nested of [
      step.then,
      step.else,
      step.repeatBody,
      ...(step.elseIf ?? []).map((b) => b.then),
    ])
      if (nested) collectWorkflowScripts(nested, scripts);
  }
}
function emitWorkflowScriptRegistry(
  ir: CompiledDomainIR,
  hasBindings: boolean
): string | undefined {
  const { workflows, policies } = getReactiveRules(ir, hasBindings);
  const scripts = new Set<string>();
  for (const wf of [...workflows, ...policies]) collectWorkflowScripts(wf.steps, scripts);
  if (!scripts.size) return undefined;
  return [
    '{',
    ...Array.from(
      scripts,
      (script) =>
        '  [' +
        JSON.stringify(script) +
        ']: async (input, output) => {\nvoid input; void output;\n' +
        script +
        '\n},'
    ),
    '}',
  ].join('\n');
}
function emitReactiveConfig(ir: CompiledDomainIR, hasBindings: boolean): string[] {
  const email = findAutoEmailIntegration(ir);
  const { workflows, policies } = getReactiveRules(ir, hasBindings);
  const scriptRegistry = emitWorkflowScriptRegistry(ir, hasBindings);
  return [
    "import {getCustomDomainServicesOverrides} from './services-custom';",
    ...(email ? ["import {domainEmail} from './services-live';"] : []),
    'export const DOMAIN_REACTIVE_WORKFLOWS_CONFIG: DomainReactiveWorkflowsConfig = {',
    '  hasRemoteBindings: ' + hasBindings + ',',
    '  commands: ' +
      JSON.stringify(
        ir.commands.map(({ name, kind, targetEntity, emits }) => ({
          name,
          kind,
          targetEntity,
          emits,
        }))
      ) +
      ',',
    '  events: ' +
      JSON.stringify(
        ir.events.map(({ name, entity, triggerKind, when, conjunction, watchFields }) => ({
          name,
          entity,
          triggerKind,
          when,
          conjunction,
          watchFields,
        }))
      ) +
      ',',
    '  workflows: ' +
      JSON.stringify(workflows.map(({ name, event, steps }) => ({ name, event, steps }))) +
      ',',
    '  policies: ' +
      JSON.stringify(
        policies.map(({ name, event, steps, when, dispatches }) => ({
          name,
          event,
          steps,
          when,
          dispatches: dispatches.map(({ commandName, commandKind, stepKey, input }) => ({
            commandName,
            commandKind,
            stepKey,
            input,
          })),
        }))
      ) +
      ',',
    '  sendEmail: mail => {',
    '    const sender = getCustomDomainServicesOverrides().email' +
      (email ? ' ?? domainEmail' : '') +
      ';',
    '    return sender ? sender.send(mail) : Effect.tryPromise({try:()=>sendDomainEmailFromEnv(mail),catch:cause=>new DomainOperationError({tag:"DomainEmailService", message:cause instanceof Error ? cause.message : String(cause)})});',
    '  },',
    ...(scriptRegistry ? ['  scripts: ' + scriptRegistry + ','] : []),
    '};',
  ];
}
/** Emit `runtime-live.ts` assembling `DomainAppLayer` (`makeDomainAppLayer`) + `domainRuntime` (`ManagedRuntime.make`). */
export function emitSharedRuntimeLiveTs(options: {
  readonly headerComment: string;
  readonly hasBindings: boolean;
  readonly authImportPath: string;
  readonly domainImportPath?: string;
  readonly reactiveIR?: CompiledDomainIR;
  readonly hasLiveServiceGlue?: boolean;
  readonly hasSagas?: boolean;
}): string {
  const hasModel = Boolean(options.domainImportPath);
  const hasSagas = Boolean(options.hasSagas);
  const liveGlue = hasModel && Boolean(options.hasLiveServiceGlue);
  const reactive =
    !hasModel && options.reactiveIR && hasReactiveDomainWorkflows(options.reactiveIR)
      ? options.reactiveIR
      : undefined;
  const needsEffect = !options.hasBindings || hasModel || Boolean(reactive);
  const lines: string[] = [
    `// ${options.headerComment}`,
    ...(needsEffect ? ["import * as Effect from 'effect/Effect';"] : []),
    "import * as Layer from 'effect/Layer';",
    ...(options.domainImportPath
      ? buildDomainHooksImportsSnippet(options.domainImportPath, liveGlue)
      : []),
    'import {',
    ...(hasModel ? ['  DomainAccessError,'] : []),
    '  type DomainAppLayerOptions,',
    '  DomainAppServices,',
    '  DomainModelHooksService,',
    ...(needsEffect ? ['  DomainOperationError,'] : []),
    '  DomainRepositoryService,',
    ...(hasModel ? ['  DomainValidationError,'] : []),
    ...(!hasSagas && !reactive ? ['  NoopDomainModelHooksLayer,'] : []),
    ...(reactive
      ? [
          '  type DomainReactiveWorkflowsConfig,',
          '  sendDomainEmailFromEnv,',
          hasSagas
            ? '  makeDeclarativeReactiveHooksShape,'
            : '  makeDeclarativeReactiveHooksLayer,',
        ]
      : []),
    '  createDomainAppRuntime,',
    ...(hasSagas ? ['  makeCustomSagaHooksLayer,'] : []),
    '  makeDomainAppLayer,',
    ...(hasModel && !hasSagas ? ['  makeDomainModelHooksLayer,'] : []),
    ...(hasModel ? ['  toNonNegativeAmount,'] : []),
    ...(hasModel ? ['  type DomainCommandOutput,'] : []),
    ...(hasModel ? ['  type DomainModelHookResult,'] : []),
    ...(hasModel ? ['  type DomainModelHooksShape,'] : []),
    ...(hasModel ? ['  type DomainRepositoryShape,'] : []),
    ...(hasModel ? ['  type DomainRuntimeError,'] : []),
    ...(hasModel ? ['  type DomainSagaCompensationError,'] : []),
    ...(hasModel ? ['  type DomainSagaExecutionResult,'] : []),
    ...(hasModel ? ['  type DomainSagaStepReceipt,'] : []),
    ...(hasModel ? ['  type DomainSession,'] : []),
    "} from './runtime';",
    ...(options.hasBindings ? ["import { remoteRepositoryLayer } from './remote-bridge';"] : []),
    ...(hasSagas ? ["import { getCustomDomainSagaHandlers } from './sagas-custom';"] : []),
    `import { domainAuthLayer } from ${JSON.stringify(options.authImportPath)};`,
    '',
    ...(reactive ? emitReactiveConfig(reactive, options.hasBindings) : []),
    ...(hasModel
      ? buildDomainHooksBodySnippet(
          liveGlue,
          hasSagas,
          options.reactiveIR && emitWorkflowScriptRegistry(options.reactiveIR, true)
        )
      : []),
    ...(options.hasBindings
      ? []
      : [
          'const unconfiguredRepositoryLayer: Layer.Layer<DomainRepositoryService> = Layer.succeed(',
          '  DomainRepositoryService,',
          '  {',
          '    executeQuery: () =>',
          '      Effect.fail(',
          '        new DomainOperationError({',
          '          tag: "ConfigurationError",',
          '          message: "No Teable bindings or DomainRepositoryService Layer configured.",',
          '          httpStatus: 500,',
          '        })',
          '      ),',
          '    executeCommand: () =>',
          '      Effect.fail(',
          '        new DomainOperationError({',
          '          tag: "ConfigurationError",',
          '          message: "No Teable bindings or DomainRepositoryService Layer configured.",',
          '          httpStatus: 500,',
          '        })',
          '      ),',
          '  }',
          ');',
        ]),
    ...(hasModel || !options.hasBindings ? [''] : []),
    `const baseRepositoryLayer: Layer.Layer<DomainRepositoryService> = ${options.hasBindings ? 'remoteRepositoryLayer' : 'unconfiguredRepositoryLayer'};`,
    `const baseModelHooksLayer: Layer.Layer<DomainModelHooksService> = ${
      hasModel
        ? 'domainModelHooksLayer'
        : reactive
          ? hasSagas
            ? 'makeCustomSagaHooksLayer(getCustomDomainSagaHandlers(),makeDeclarativeReactiveHooksShape(DOMAIN_REACTIVE_WORKFLOWS_CONFIG))'
            : 'makeDeclarativeReactiveHooksLayer(DOMAIN_REACTIVE_WORKFLOWS_CONFIG)'
          : hasSagas
            ? 'makeCustomSagaHooksLayer(getCustomDomainSagaHandlers())'
            : 'NoopDomainModelHooksLayer'
    };`,
    '',
    'export const DomainAppLayer = makeDomainAppLayer({',
    '  repositoryLayer: baseRepositoryLayer,',
    '  authLayer: domainAuthLayer,',
    '  modelHooksLayer: baseModelHooksLayer,',
    '});',
    '',
    'export function makeConfiguredDomainAppLayer<',
    '  ERepo = never,',
    '  EAuth = never,',
    '  EBus = never,',
    '  EObs = never,',
    '  EHooks = never,',
    '>(',
    '  overrides?: Partial<DomainAppLayerOptions<ERepo, EAuth, EBus, EObs, EHooks>>',
    '): Layer.Layer<DomainAppServices | DomainModelHooksService, ERepo | EAuth | EBus | EObs | EHooks> {',
    '  return makeDomainAppLayer({',
    '    repositoryLayer: overrides?.repositoryLayer ?? baseRepositoryLayer,',
    '    authLayer: overrides?.authLayer ?? domainAuthLayer,',
    '    eventBusLayer: overrides?.eventBusLayer,',
    '    observerLayer: overrides?.observerLayer,',
    '    modelHooksLayer: overrides?.modelHooksLayer ?? baseModelHooksLayer,',
    '  });',
    '}',
    '',
    'export const domainRuntime = createDomainAppRuntime(DomainAppLayer);',
    '',
  ];
  return lines.join('\n');
}

export function emitSharedQueriesTs(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly hasBindings: boolean;
    readonly authImportPath: string;
    readonly enableNextCache: boolean;
    readonly effectRuntime?: boolean;
  }
): string {
  const b = nb(options.headerComment);
  if (ir.queries.length === 0) {
    return b.addConst('domainQueryHandlers', '{}', { asConst: true }).build();
  }
  const useEffects = options.effectRuntime !== false;
  const publicCacheable = options.enableNextCache
    ? new Set(
        ir.queries
          .filter((q) => {
            const guard = extractEffectiveGuard(q);
            return guard.mode === 'public' && (!guard.policies || guard.policies.length === 0);
          })
          .map((q) => q.name)
      )
    : new Set<string>();
  if (publicCacheable.size > 0) {
    b.addImport('next/cache', ['unstable_cache']);
  }
  b.addImport('./runtime-live', ['domainRuntime']);
  if (useEffects) {
    b.addImport('./effects', [
      'runDomainEffect',
      ...ir.queries.map((q) => `query${toPascalCase(q.name)}Effect`),
    ]);
  }
  if (publicCacheable.size > 0 || !useEffects) {
    b.addNamespaceImport('effect/Effect', 'Effect');
  }
  if (publicCacheable.size > 0) {
    b.addNamespaceImport('effect/Option', 'Option');
    b.addImport('./runtime', ['DomainAuthService', 'isPlatformAuthDisabled']);
  }
  const parameterizedQueries = ir.queries.filter(
    (q) => q.params.length > 0 || q.kind === 'records'
  );
  if (!useEffects || parameterizedQueries.length > 0) {
    b.addNamespaceImport('effect/Schema', 'Schema');
  }
  if (!useEffects) {
    b.addImport(options.authImportPath, ['DOMAIN_QUERY_AUTH_GUARDS']);
    b.addImport('./runtime', ['DomainRepositoryService', 'requireDomainAccessEffect']);
  }
  b.addImport('./runtime', ['type DomainSession']);
  b.addTypeImport(
    './types',
    ir.queries.flatMap((q) => [`${toPascalCase(q.name)}Input`, `${toPascalCase(q.name)}Row`])
  );
  if (!useEffects) {
    b.addImport(
      './types',
      ir.queries.map((q) => `${toPascalCase(q.name)}RowSchema`)
    );
  }
  if (parameterizedQueries.length > 0) {
    b.addImport(
      './types',
      parameterizedQueries.map((q) => `${toPascalCase(q.name)}InputSchema`)
    );
  }
  if (publicCacheable.size > 0) {
    b.addRaw(
      [
        'function stableQueryCacheKey(value: unknown): string {',
        '  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "";',
        '  if (Array.isArray(value)) return `[${value.map(stableQueryCacheKey).join(",")}]`;',
        '  const entries = Object.entries(value)',
        '    .filter(([, v]) => v !== undefined)',
        '    .sort(([a], [b]) => a.localeCompare(b));',
        '  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableQueryCacheKey(v)}`).join(",")}}`;',
        '}',
        '',
        'async function resolveOptionalActorForPublicQuery(): Promise<DomainSession | null> {',
        '  return domainRuntime.runPromise(',
        '    Effect.gen(function* () {',
        '      const authOpt = yield* Effect.serviceOption(DomainAuthService);',
        '      if (Option.isNone(authOpt)) return null;',
        '      if (!authOpt.value.isCustomResolver && isPlatformAuthDisabled()) return null;',
        '      return yield* authOpt.value.resolveSession();',
        '    })',
        '  );',
        '}',
        '',
        'async function runTaggedPublicQuery<T>(',
        '  queryName: string,',
        '  entityName: string,',
        '  input: object | undefined,',
        '  fn: () => Promise<T>',
        '): Promise<T> {',
        '  if (typeof unstable_cache !== "function") return fn();',
        '  try {',
        '    const cached = unstable_cache(',
        '      fn,',
        '      ["domain-query", queryName, stableQueryCacheKey(input ?? {})],',
        '      { tags: [`domain:${queryName}`, `domain:${entityName}`], revalidate: 60 }',
        '    );',
        '    return await cached();',
        '  } catch (err) {',
        '    const msg = err instanceof Error ? err.message : String(err);',
        '    if (msg.includes("incrementalCache missing") || msg.includes("outside a request") || msg.includes("DYNAMIC_SERVER_USAGE")) {',
        '      return fn();',
        '    }',
        '    throw err;',
        '  }',
        '}',
      ].join('\n')
    );
  }
  for (const q of ir.queries) {
    const p = toPascalCase(q.name);
    const inputParam = q.params.every((pr) => pr.optional)
      ? `input: ${p}Input = {}`
      : `input: ${p}Input`;
    const runWithActor = (actorExpr: string) =>
      useEffects
        ? `runDomainEffect(query${p}Effect(input, ${actorExpr}), domainRuntime)`
        : [
            `domainRuntime.runPromise(Effect.gen(function* () {`,
            `  const actor = yield* requireDomainAccessEffect(DOMAIN_QUERY_AUTH_GUARDS[${JSON.stringify(q.name)}]!, ${actorExpr});`,
            '  const repo = yield* DomainRepositoryService;',
            `  const rows = yield* repo.executeQuery(${JSON.stringify(q.name)}, input, actor);`,
            `  return Schema.decodeUnknownSync(Schema.Array(${p}RowSchema))(rows);`,
            '}))',
          ].join('\n  ');
    const body = publicCacheable.has(q.name)
      ? [
          'const resolvedActor = actorOverride !== undefined ? actorOverride : await resolveOptionalActorForPublicQuery();',
          'if (resolvedActor !== null) {',
          `  return ${runWithActor('{ actor: resolvedActor }')};`,
          '}',
          `return runTaggedPublicQuery(${JSON.stringify(q.name)}, ${JSON.stringify(q.fromEntity)}, input, () => ${runWithActor('{ actor: null }')});`,
        ]
      : [
          `return ${runWithActor('actorOverride !== undefined ? { actor: actorOverride } : undefined')};`,
        ];
    b.addFunction({
      name: `query${p}`,
      async: true,
      params: `${inputParam}, actorOverride?: DomainSession | null`,
      returnType: `Promise<ReadonlyArray<${p}Row>>`,
      body,
    });
  }
  if (parameterizedQueries.length > 0) {
    b.addRaw(
      [
        'function parseQuerySearchInput<T>(',
        '  raw: Readonly<Record<string, string>>,',
        '  schema: Schema.Decoder<T>,',
        '  numKeys: ReadonlyArray<string>,',
        '  boolKeys: ReadonlyArray<string>',
        '): T {',
        '  const out: Record<string, unknown> = {};',
        '  const numSet = new Set(numKeys);',
        '  const boolSet = new Set(boolKeys);',
        '  for (const [k, v] of Object.entries(raw)) {',
        '    if (numSet.has(k)) {',
        '      const n = Number(v);',
        '      if (v.trim() !== "" && Number.isFinite(n)) out[k] = n;',
        '    } else if (boolSet.has(k)) {',
        '      if (v === "true" || v === "1") out[k] = true;',
        '      else if (v === "false" || v === "0") out[k] = false;',
        '    } else {',
        '      out[k] = v;',
        '    }',
        '  }',
        '  return Schema.decodeUnknownSync(schema)(out);',
        '}',
      ].join('\n')
    );
  }
  return b
    .addBlock(
      'export const domainQueryHandlers = {',
      ir.queries.map((q) => {
        const p = toPascalCase(q.name);
        if (q.params.length === 0 && q.kind !== 'records') {
          return `${JSON.stringify(q.name)}: (_input: Readonly<Record<string, string>>) => query${p}(),`;
        }
        const numKeys = Array.from(
          new Set([
            ...q.params.filter((pr) => pr.type === 'number').map((pr) => pr.name),
            ...(q.kind === 'records' ? ['limit', 'offset'] : []),
          ])
        );
        const boolKeys = q.params.filter((pr) => pr.type === 'boolean').map((pr) => pr.name);
        return `${JSON.stringify(q.name)}: (input: Readonly<Record<string, string>>) => query${p}(parseQuerySearchInput(input, ${p}InputSchema, ${JSON.stringify(numKeys)}, ${JSON.stringify(boolKeys)})),`;
      }),
      '} as const;'
    )
    .build();
}

export function emitSharedActionsTs(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly directive?: TsModuleDirective;
    readonly hasBindings: boolean;
    readonly authImportPath: string;
    readonly useNextRevalidate: boolean;
    readonly effectRuntime?: boolean;
  }
): string {
  const sagas = ir.sagas ?? [];
  const hasC = ir.commands.length > 0;
  const hasS = sagas.length > 0;
  if (!hasC && !hasS) return nb(options.headerComment).addRaw('export {};').build();
  const useEffects = options.effectRuntime !== false;
  const b = nb(options.headerComment, options.directive);
  const sagaRevalidateTags = options.useNextRevalidate
    ? Array.from(new Set([...ir.entities.map((e) => e.name), ...ir.queries.map((q) => q.name)]))
    : [];
  const hasAnyRevalidateTags =
    options.useNextRevalidate &&
    ((hasC &&
      ir.commands.some(
        (c) =>
          computeCommandAffectedEntities(ir, c).length > 0 ||
          computeCommandAffectedQueries(ir, c).length > 0
      )) ||
      (hasS && sagaRevalidateTags.length > 0));
  if (hasAnyRevalidateTags) {
    b.addImport('next/cache', ['revalidateTag']);
  }
  b.addNamespaceImport('effect/Schema', 'Schema')
    .addImport('./runtime-live', ['domainRuntime'])
    .addImport('./runtime', [
      'normalizeDomainError',
      'type DomainActionResult',
      ...(hasC ? ['type DomainCommandOutput'] : []),
      ...(hasS ? ['type DomainSagaExecutionResult'] : []),
    ]);
  if (useEffects) {
    b.addImport('./effects', [
      'runDomainAction',
      ...ir.commands.map((c) => `${c.name}Effect`),
      ...sagas.map((s) => toSagaSymbolNames(s.name).effectFn),
    ]);
  } else {
    b.addNamespaceImport('effect/Effect', 'Effect')
      .addNamespaceImport('effect/Exit', 'Exit')
      .addNamespaceImport('effect/Cause', 'Cause')
      .addNamespaceImport('effect/Option', 'Option')
      .addImport(options.authImportPath, [
        ...(hasC ? ['DOMAIN_COMMAND_AUTH_GUARDS'] : []),
        ...(hasS ? ['DOMAIN_SAGA_AUTH_GUARDS'] : []),
      ])
      .addImport('./runtime', [
        'DomainEventBusService',
        ...(hasS
          ? ['DomainModelHooksService', 'DomainOperationError', 'isDomainSagaExecutionResult']
          : []),
        'DomainRepositoryService',
        'requireDomainAccessEffect',
      ]);
  }
  b.addImport('./types', [
    ...ir.commands.flatMap((c) => [
      `${toPascalCase(c.name)}ErrorTagSchema`,
      `${toPascalCase(c.name)}InputSchema`,
      `type ${toPascalCase(c.name)}ErrorTag`,
      `type ${toPascalCase(c.name)}Input`,
    ]),
    ...sagas.flatMap((s) => {
      const syms = toSagaSymbolNames(s.name);
      return [
        syms.errorTagSchema,
        syms.inputSchema,
        `type ${syms.errorTagType}`,
        `type ${syms.inputType}`,
      ];
    }),
  ]);
  for (const c of ir.commands) {
    const p = toPascalCase(c.name);
    const tags = options.useNextRevalidate
      ? new Set([...computeCommandAffectedEntities(ir, c), ...computeCommandAffectedQueries(ir, c)])
      : new Set<string>();
    const revalidateLines = Array.from(
      tags,
      (t) => `  revalidateTag(${JSON.stringify(`domain:${t}`)}, 'max');`
    );
    const body: ReadonlyArray<string> = useEffects
      ? [
          `const result = await runDomainAction(domainRuntime, ${c.name}Effect(input), {`,
          '  fallbackTag: "DomainError",',
          `  errorTagSchema: ${p}ErrorTagSchema,`,
          `  name: ${JSON.stringify(c.name)},`,
          '  kind: "command",',
          '});',
          ...(revalidateLines.length > 0
            ? ['if (result.ok) {', ...revalidateLines.map((l) => `  ${l}`), '}']
            : []),
          'return result;',
        ]
      : [
          'const exit = await domainRuntime.runPromiseExit(',
          '  Effect.gen(function* () {',
          `    const actor = yield* requireDomainAccessEffect(DOMAIN_COMMAND_AUTH_GUARDS[${JSON.stringify(c.name)}]!);`,
          '    const repo = yield* DomainRepositoryService;',
          `    const data: DomainCommandOutput = yield* repo.executeCommand(${JSON.stringify(c.name)}, input, actor);`,
          ...(c.emits?.length
            ? [
                '    const bus = yield* DomainEventBusService;',
                ...(c.emits ?? []).map(
                  (ev) =>
                    `    yield* bus.publish(${JSON.stringify(`event:${ev}`)}, { command: ${JSON.stringify(c.name)}, data });`
                ),
              ]
            : []),
          '    return data;',
          '  })',
          ');',
          'if (Exit.isSuccess(exit)) {',
          ...revalidateLines,
          '  return { ok: true, data: exit.value };',
          '}',
          'const errOpt = Cause.findErrorOption(exit.cause);',
          'const rawErr: unknown = Option.isSome(errOpt) ? errOpt.value : Cause.squash(exit.cause);',
          'const norm = normalizeDomainError(rawErr, "DomainError");',
          `const tagOpt = Schema.decodeUnknownOption(${p}ErrorTagSchema)(norm._tag);`,
          'const resolvedTag: ' +
            `${p}ErrorTag` +
            ' = Option.isSome(tagOpt) ? tagOpt.value : "DomainError";',
          'return { ok: false, error: { ...norm, _tag: resolvedTag } };',
        ];
    b.addFunction({
      name: `${c.name}Action`,
      async: true,
      params: `input: ${p}Input`,
      returnType: `Promise<DomainActionResult<DomainCommandOutput, ${p}ErrorTag>>`,
      body,
    });
  }
  if (hasC) {
    const switchCases = ir.commands.flatMap((c) => {
      const p = toPascalCase(c.name);
      return [
        `    case ${JSON.stringify(c.name)}: {`,
        `      try {`,
        `        const parsed = Schema.decodeUnknownSync(${p}InputSchema)(rawInput);`,
        `        return ${c.name}Action(parsed);`,
        '      } catch (err) {',
        '        return { ok: false, error: { ...normalizeDomainError(err, "ValidationError"), _tag: "ValidationError", httpStatus: 400 } };',
        '      }',
        '    }',
      ];
    });
    b.addFunction({
      name: 'dispatchDomainCommandAction',
      async: true,
      params: 'commandName: string, rawInput: unknown',
      returnType: 'Promise<DomainActionResult<DomainCommandOutput, string> | undefined>',
      body: [
        'switch (commandName) {',
        ...switchCases,
        '  default:',
        '    return undefined;',
        '}',
      ].map((l) => l.replace(/^ {4}/, '  ')),
    });
  }
  if (hasS) {
    const sagaRevalidateLines = sagaRevalidateTags.map(
      (t) => `revalidateTag(${JSON.stringify(`domain:${t}`)}, 'max');`
    );
    for (const s of sagas) {
      const syms = toSagaSymbolNames(s.name);
      const body: ReadonlyArray<string> = useEffects
        ? [
            `const result = await runDomainAction(domainRuntime, ${syms.effectFn}(input), {`,
            '  fallbackTag: "DomainError",',
            `  errorTagSchema: ${syms.errorTagSchema},`,
            `  name: ${JSON.stringify(s.name)},`,
            '  kind: "saga",',
            '});',
            ...(sagaRevalidateLines.length > 0
              ? ['if (result.ok) {', ...sagaRevalidateLines.map((l) => `  ${l}`), '}']
              : []),
            'return result;',
          ]
        : [
            'const exit = await domainRuntime.runPromiseExit(',
            '  Effect.gen(function* () {',
            `    const actor = yield* requireDomainAccessEffect(DOMAIN_SAGA_AUTH_GUARDS[${JSON.stringify(s.name)}]!);`,
            '    const repo = yield* DomainRepositoryService;',
            '    const eventBus = yield* DomainEventBusService;',
            '    const hooksOpt = yield* Effect.serviceOption(DomainModelHooksService);',
            '    if (Option.isNone(hooksOpt) || !hooksOpt.value.runSaga) {',
            '      return yield* Effect.fail(',
            '        new DomainOperationError({',
            '          tag: "ConfigurationError",',
            `          message: ${JSON.stringify(`Saga "${s.name}" has no registered DomainModelHooksService.runSaga handler.`)},`,
            '          httpStatus: 501,',
            '        })',
            '      );',
            '    }',
            '    const rawOutcome = yield* hooksOpt.value.runSaga({',
            `      sagaName: ${JSON.stringify(s.name)},`,
            '      input,',
            '      actor,',
            '      repository: repo,',
            '      eventBus,',
            '    });',
            '    if (isDomainSagaExecutionResult(rawOutcome)) {',
            '      return rawOutcome;',
            '    }',
            '    return {',
            '      ok: true as const,',
            '      output: rawOutcome,',
            '      completedSteps: [],',
            '      receipts: [],',
            '    } satisfies DomainSagaExecutionResult;',
            '  })',
            ');',
            'if (Exit.isSuccess(exit)) {',
            ...sagaRevalidateLines.map((l) => `  ${l}`),
            '  return { ok: true, data: exit.value };',
            '}',
            'const errOpt = Cause.findErrorOption(exit.cause);',
            'const rawErr: unknown = Option.isSome(errOpt) ? errOpt.value : Cause.squash(exit.cause);',
            'const norm = normalizeDomainError(rawErr, "DomainError");',
            `const tagOpt = Schema.decodeUnknownOption(${syms.errorTagSchema})(norm._tag);`,
            `const resolvedTag: ${syms.errorTagType} = Option.isSome(tagOpt) ? tagOpt.value : "DomainError";`,
            'return { ok: false, error: { ...norm, _tag: resolvedTag } };',
          ];
      b.addFunction({
        name: syms.actionFn,
        async: true,
        params: `input: ${syms.inputType}`,
        returnType: `Promise<DomainActionResult<DomainSagaExecutionResult, ${syms.errorTagType}>>`,
        body,
      });
    }
    const sagaSwitchCases = sagas.flatMap((s) => {
      const syms = toSagaSymbolNames(s.name);
      return [
        `    case ${JSON.stringify(s.name)}: {`,
        '      try {',
        `        const parsed = Schema.decodeUnknownSync(${syms.inputSchema})(rawInput);`,
        `        return ${syms.actionFn}(parsed);`,
        '      } catch (err) {',
        '        return { ok: false, error: { ...normalizeDomainError(err, "ValidationError"), _tag: "ValidationError", httpStatus: 400 } };',
        '      }',
        '    }',
      ];
    });
    b.addFunction({
      name: 'dispatchDomainSagaAction',
      async: true,
      params: 'sagaName: string, rawInput: unknown',
      returnType: 'Promise<DomainActionResult<DomainSagaExecutionResult, string> | undefined>',
      body: [
        'switch (sagaName) {',
        ...sagaSwitchCases,
        '  default:',
        '    return undefined;',
        '}',
      ].map((l) => l.replace(/^ {4}/, '  ')),
    });
  }
  return b.build();
}

export function buildPageQueryCallExpr(
  q: CompiledPageIR['queries'][number],
  page: CompiledPageIR,
  queryParamSet: ReadonlyMap<string, ReadonlySet<string>>,
  fnBuilder: (queryName: string, argExpr: string) => string
): string {
  const qParams = queryParamSet.get(q.queryName) ?? new Set<string>();
  const matching = page.params
    .filter((p) => qParams.has(p.name))
    .map((p) => `${p.name}: params.${p.name}`);
  const qPascal = toPascalCase(q.queryName);
  const argExpr =
    matching.length > 0
      ? `Schema.decodeUnknownSync(${qPascal}InputSchema)({ ${matching.join(', ')} })`
      : '';
  return fnBuilder(q.queryName, argExpr);
}

export function pageParamsUsage(
  page: CompiledPageIR,
  queryParamSet: ReadonlyMap<string, ReadonlySet<string>>
): string {
  const pascal = toPascalCase(page.name);
  if (page.params.length === 0) return `_params: ${pascal}RouteParams = {}`;
  const usesParams = page.queries.some((q) => {
    const qParams = queryParamSet.get(q.queryName);
    return qParams ? page.params.some((p) => qParams.has(p.name)) : false;
  });
  return `${usesParams ? 'params' : '_params'}: ${pascal}RouteParams`;
}

function pageNeedsInputSchema(
  page: CompiledPageIR,
  queryParamSet: ReadonlyMap<string, ReadonlySet<string>>
): ReadonlyArray<string> {
  const needed: string[] = [];
  for (const q of page.queries) {
    const qParams = queryParamSet.get(q.queryName);
    if (qParams && page.params.some((p) => qParams.has(p.name))) {
      needed.push(`${toPascalCase(q.queryName)}InputSchema`);
    }
  }
  return needed;
}

function addPageLoader(
  b: TsModuleBuilder,
  page: CompiledPageIR,
  queryParamSet: ReadonlyMap<string, ReadonlySet<string>>,
  queryGuardMap: ReadonlyMap<string, EffectiveAuthGuardShape>
): void {
  const pascal = toPascalCase(page.name);
  b.addBlock(
    `export const ${page.name}PageContract = {`,
    [
      `name: ${JSON.stringify(page.name)},`,
      `route: ${JSON.stringify(page.route)},`,
      `subscriptions: ${JSON.stringify(page.subscriptions)},`,
    ],
    '} as const;'
  );
  const pGuard = pageEffectiveGuard(page);
  const isPublicPage = pGuard.mode === 'public' && !pGuard.policies?.length;
  const fnCall = (q: CompiledPageIR['queries'][number]) => {
    const qGuard = queryGuardMap.get(q.queryName);
    const qNeedsAuth = Boolean(qGuard && (qGuard.mode !== 'public' || qGuard.policies?.length));
    const actorExpr = isPublicPage && qNeedsAuth ? 'actor ?? undefined' : 'actor';
    return buildPageQueryCallExpr(
      q,
      page,
      queryParamSet,
      (name, arg) => `query${toPascalCase(name)}(${arg || 'undefined'}, ${actorExpr})`
    );
  };
  const bodyLines = [
    `const actor = await domainRuntime.runPromise(requireDomainAccessEffect(DOMAIN_PAGE_AUTH_GUARDS[${JSON.stringify(page.name)}]!, { resolvePublicSession: ${!isPublicPage} }));`,
  ];
  if (page.queries.length === 0) {
    bodyLines.push('return {};');
  } else if (page.queries.length === 1) {
    const q = page.queries[0]!;
    bodyLines.push(`const ${q.alias} = await ${fnCall(q)};`, `return { ${q.alias} };`);
  } else {
    const calls = page.queries.map((q) => `  ${fnCall(q)},`);
    const aliases = page.queries.map((q) => q.alias).join(', ');
    bodyLines.push(
      `const [${aliases}] = await Promise.all([\n${calls.join('\n')}\n]);`,
      `return { ${aliases} };`
    );
  }
  b.addFunction({
    name: `load${pascal}Data`,
    async: true,
    params: pageParamsUsage(page, queryParamSet),
    body: bodyLines,
  }).addTypeAlias(`${pascal}PageData`, `Awaited<ReturnType<typeof load${pascal}Data>>`);
}

export function emitSharedPagesTs(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly hasBindings: boolean;
    readonly authImportPath: string;
  }
): string {
  const snaps = snapsOf(ir);
  const b = nb(options.headerComment);
  if (ir.pages.length === 0 && snaps.length === 0) return b.addRaw('export {};').build();
  const queryParamSet = new Map(
    ir.queries.map((q) => [q.name, new Set(q.params.map((p) => p.name))] as const)
  );
  const queryGuardMap = new Map(ir.queries.map((q) => [q.name, extractEffectiveGuard(q)] as const));
  const snapsNeedAuth = snaps.some((q) => {
    const g = queryGuardMap.get(q.name);
    return Boolean(g && (g.mode !== 'public' || g.policies?.length));
  });
  const parameterizedPages = ir.pages.filter((p) => p.params.length > 0);
  const neededSchemas = Array.from(
    new Set([
      ...ir.pages.flatMap((page) => pageNeedsInputSchema(page, queryParamSet)),
      ...parameterizedPages.map((p) => `${toPascalCase(p.name)}RouteParamsSchema`),
    ])
  );
  if (neededSchemas.length > 0) {
    b.addNamespaceImport('effect/Schema', 'Schema');
  }
  if (ir.pages.length > 0 || snapsNeedAuth) {
    b.addImport('./runtime-live', ['domainRuntime']);
  }
  if (ir.pages.length > 0) {
    b.addImport(options.authImportPath, ['DOMAIN_PAGE_AUTH_GUARDS'])
      .addImport('./runtime', ['requireDomainAccessEffect'])
      .addTypeImport(
        './types',
        ir.pages.map((p) => `${toPascalCase(p.name)}RouteParams`)
      );
  }
  if (neededSchemas.length > 0) {
    b.addImport('./types', neededSchemas);
  }
  if (snapsNeedAuth) {
    b.addNamespaceImport('effect/Effect', 'Effect')
      .addNamespaceImport('effect/Option', 'Option')
      .addImport('./runtime', ['DomainAuthService', 'isPlatformAuthDisabled']);
  }
  const uniqueQueries = [
    ...ir.pages.flatMap((p) => p.queries.map((q) => `query${toPascalCase(q.queryName)}`)),
    ...snaps.map((q) => `query${toPascalCase(q.name)}`),
  ];
  if (uniqueQueries.length > 0) b.addImport('./queries', uniqueQueries);
  for (const page of ir.pages) addPageLoader(b, page, queryParamSet, queryGuardMap);
  if (ir.pages.length > 0) {
    b.addBlock(
      'export const domainPageHandlers = {',
      ir.pages.map((p) => {
        const pascal = toPascalCase(p.name);
        return p.params.length === 0
          ? `${JSON.stringify(p.name)}: (_input: Readonly<Record<string, string>>) => load${pascal}Data(),`
          : `${JSON.stringify(p.name)}: (input: Readonly<Record<string, string>>) => load${pascal}Data(Schema.decodeUnknownSync(${pascal}RouteParamsSchema)(input)),`;
      }),
      '} as const;'
    );
  }
  if (snaps.length > 0) {
    const vars = snaps.map((_, i) => `r${i}`);
    const key = (n: string) =>
      /^[a-z_$][\w$]*$/i.test(n) && !JS_RESERVED.has(n) ? n : JSON.stringify(n);
    const snapCall = (q: CompiledQueryIR) =>
      snapsNeedAuth
        ? `query${toPascalCase(q.name)}(undefined, actor)`
        : `query${toPascalCase(q.name)}()`;
    const snapFetchLines =
      snaps.length === 1
        ? [`const r0 = await ${snapCall(snaps[0]!)};`]
        : [
            `const [${vars.join(', ')}] = await Promise.all([\n${snaps.map((q) => `  ${snapCall(q)},`).join('\n')}\n]);`,
          ];
    const snapReturnLine = `return {\n${snaps.map((q, i) => `  ${key(q.name)}: ${vars[i]},`).join('\n')}\n};`;
    const bodyLines = snapsNeedAuth
      ? [
          'const actor = await domainRuntime.runPromise(',
          '  Effect.gen(function* () {',
          '    const authOpt = yield* Effect.serviceOption(DomainAuthService);',
          '    if (Option.isNone(authOpt)) return null;',
          '    if (!authOpt.value.isCustomResolver && isPlatformAuthDisabled()) return null;',
          '    return yield* authOpt.value.resolveSession();',
          '  })',
          ');',
          ...snapFetchLines,
          snapReturnLine,
        ]
      : [...snapFetchLines, snapReturnLine];
    b.addFunction({
      name: 'loadDomainSnapshot',
      async: true,
      body: bodyLines,
    }).addTypeAlias('DomainSnapshot', 'Awaited<ReturnType<typeof loadDomainSnapshot>>');
  }
  return b.build();
}

function addEffectsQueries(
  b: TsModuleBuilder,
  ir: CompiledDomainIR,
  snaps: ReadonlyArray<CompiledQueryIR>,
  authMetaImportPath: string
): void {
  if (ir.queries.length === 0) return;
  b.addImport('./_core/effects', ['createQueryEffect', 'type DomainQueryError'])
    .addImport('./runtime', ['type DomainSession'])
    .addImport(authMetaImportPath, ['DOMAIN_QUERY_AUTH_GUARDS'])
    .addImport(
      './types',
      ir.queries.flatMap((q) => {
        const p = toPascalCase(q.name);
        return [`${p}InputSchema`, `${p}RowSchema`];
      })
    );
  for (const q of ir.queries) {
    const p = toPascalCase(q.name);
    b.addFunction({
      name: `query${p}Effect`,
      params: q.params.every((pr) => pr.optional)
        ? `input: ${p}Input = {}, options?: { readonly actor?: DomainSession | null }`
        : `input: ${p}Input, options?: { readonly actor?: DomainSession | null }`,
      returnType: `Effect.Effect<ReadonlyArray<${p}Row>, DomainQueryError, DomainRuntime>`,
      body: `return createQueryEffect<${p}Row, ${p}Input>(${JSON.stringify(q.name)}, DOMAIN_QUERY_AUTH_GUARDS[${JSON.stringify(q.name)}]!, input, { inputSchema: ${p}InputSchema, rowSchema: ${p}RowSchema, ...(options?.actor !== undefined ? { actor: options.actor } : {}) });`,
    });
  }
  b.addBlock(
    'export const domainQueryEffects = {',
    ir.queries.map((q) => `${JSON.stringify(q.name)}: query${toPascalCase(q.name)}Effect,`),
    '} as const;'
  );
  if (snaps.length > 0) {
    b.addFunction({
      name: 'loadDomainSnapshotEffect',
      body: `return Effect.all(\n  {\n${snaps.map((q) => `    ${JSON.stringify(q.name)}: query${toPascalCase(q.name)}Effect(),`).join('\n')}\n  },\n  { concurrency: 'unbounded' }\n);`,
    });
  }
}

function addEffectsCommands(
  b: TsModuleBuilder,
  ir: CompiledDomainIR,
  authMetaImportPath: string
): void {
  if (ir.commands.length === 0) return;
  b.addImport('./_core/effects', ['createCommandEffect', 'type TypedCommandError'])
    .addImport('./runtime', ['type DomainCommandOutput', 'type DomainSession'])
    .addImport(authMetaImportPath, ['DOMAIN_COMMAND_AUTH_GUARDS'])
    .addImport(
      './types',
      ir.commands.flatMap((c) => {
        const p = toPascalCase(c.name);
        return [`${p}ErrorTagSchema`, `${p}InputSchema`];
      })
    );
  for (const c of ir.commands) {
    const p = toPascalCase(c.name);
    const emits = (c.emits ?? []).map((ev) => `event:${ev}`);
    const emitsArg = emits.length > 0 ? JSON.stringify(emits) : 'undefined';
    b.addFunction({
      name: `${c.name}Effect`,
      params: `input: ${p}Input, options?: { readonly actor?: DomainSession | null }`,
      returnType: `Effect.Effect<DomainCommandOutput, TypedCommandError<${p}ErrorTag>, DomainRuntime>`,
      body: `return createCommandEffect<${p}ErrorTag, ${p}Input>(${JSON.stringify(c.name)}, DOMAIN_COMMAND_AUTH_GUARDS[${JSON.stringify(c.name)}]!, input, ${emitsArg}, { inputSchema: ${p}InputSchema, fallbackTag: 'DomainError', errorTagSchema: ${p}ErrorTagSchema, ...(options?.actor !== undefined ? { actor: options.actor } : {}) });`,
    });
  }
  b.addBlock(
    'export const domainCommandEffects = {',
    ir.commands.map((c) => `${JSON.stringify(c.name)}: ${c.name}Effect,`),
    '} as const;'
  );
}

function addEffectsPages(b: TsModuleBuilder, ir: CompiledDomainIR): void {
  if (ir.pages.length === 0) return;
  const queryParamSet = new Map(
    ir.queries.map((q) => [q.name, new Set(q.params.map((p) => p.name))] as const)
  );
  const neededSchemas = Array.from(
    new Set(ir.pages.flatMap((page) => pageNeedsInputSchema(page, queryParamSet)))
  );
  if (neededSchemas.length > 0) {
    b.addNamespaceImport('effect/Schema', 'Schema').addImport('./types', neededSchemas);
  }
  b.addTypeImport(
    './types',
    ir.pages.map((p) => `${toPascalCase(p.name)}RouteParams`)
  );
  for (const page of ir.pages) {
    const pascal = toPascalCase(page.name);
    const effCall = (q: CompiledPageIR['queries'][number]) =>
      buildPageQueryCallExpr(
        q,
        page,
        queryParamSet,
        (name, arg) => `query${toPascalCase(name)}Effect(${arg})`
      );
    let body: string;
    if (page.queries.length === 0) {
      body = 'return Effect.succeed({});';
    } else if (page.queries.length === 1) {
      const q = page.queries[0]!;
      body = `return ${effCall(q)}.pipe(Effect.map((${q.alias}) => ({ ${q.alias} })));`;
    } else {
      const entries = page.queries.map((q) => `    ${JSON.stringify(q.alias)}: ${effCall(q)},`);
      body = `return Effect.all(\n  {\n${entries.join('\n')}\n  },\n  { concurrency: 'unbounded' }\n);`;
    }
    b.addFunction({
      name: `load${pascal}DataEffect`,
      params: pageParamsUsage(page, queryParamSet),
      body,
    });
  }
}

function addEffectsSagas(
  b: TsModuleBuilder,
  ir: CompiledDomainIR,
  authMetaImportPath: string
): void {
  const sagas = ir.sagas ?? [];
  if (sagas.length === 0) return;
  b.addImport('./_core/effects', ['createSagaEffect', 'type TypedSagaError'])
    .addImport('./runtime', [
      'type DomainCommandOutput',
      'type DomainSagaExecutionResult',
      'type DomainSession',
    ])
    .addImport(authMetaImportPath, ['DOMAIN_SAGA_AUTH_GUARDS'])
    .addImport(
      './types',
      sagas.flatMap((s) => {
        const syms = toSagaSymbolNames(s.name);
        return [syms.errorTagSchema, syms.inputSchema];
      })
    );
  for (const s of sagas) {
    const syms = toSagaSymbolNames(s.name);
    b.addFunction({
      name: syms.effectFn,
      params: `input: ${syms.inputType}, options?: { readonly actor?: DomainSession | null }`,
      returnType: `Effect.Effect<DomainSagaExecutionResult<DomainCommandOutput>, TypedSagaError<${syms.errorTagType}>, DomainRuntime>`,
      body: `return createSagaEffect<${syms.errorTagType}, ${syms.inputType}>(${JSON.stringify(s.name)}, DOMAIN_SAGA_AUTH_GUARDS[${JSON.stringify(s.name)}]!, input, { inputSchema: ${syms.inputSchema}, fallbackTag: 'DomainError', errorTagSchema: ${syms.errorTagSchema}, ...(options?.actor !== undefined ? { actor: options.actor } : {}) });`,
    });
  }
  b.addBlock(
    'export const domainSagaEffects = {',
    sagas.map((s) => `${JSON.stringify(s.name)}: ${toSagaSymbolNames(s.name).effectFn},`),
    '} as const;'
  );
}

export function emitSharedEffectsTs(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly hasBindings: boolean;
    readonly importRemoteBridge: boolean;
    readonly authMetaImportPath: string;
  }
): string {
  const b = nb(options.headerComment);
  const hasSagas = (ir.sagas?.length ?? 0) > 0;
  if (ir.queries.length === 0 && ir.commands.length === 0 && ir.pages.length === 0 && !hasSagas) {
    return b.addRaw('export {};').build();
  }
  const snaps = snapsOf(ir);
  const needsEffectValue = snaps.length > 0 || ir.pages.length > 0;
  b.addNamespaceImport('effect/Effect', 'Effect', !needsEffectValue);
  if (ir.queries.length > 0 || ir.commands.length > 0 || hasSagas) {
    b.addImport('./_core/effects', ['type DomainRuntime']);
  }
  b.addReExport('./_core/effects', CORE_EFFECTS_REEXPORTS).addTypeImport(
    './types',
    irTypeImports(ir)
  );
  addEffectsQueries(b, ir, snaps, options.authMetaImportPath);
  addEffectsPages(b, ir);
  addEffectsCommands(b, ir, options.authMetaImportPath);
  addEffectsSagas(b, ir, options.authMetaImportPath);
  return b.build();
}

export function needsComputedRefresh(ir: CompiledDomainIR, cmd: CompiledCommandIR): boolean {
  const affected = new Set(computeCommandAffectedEntities(ir, cmd));
  return ir.entities.some(
    (e) => affected.has(e.name) && e.fields.some((f) => COMPUTED_KINDS.has(f.type))
  );
}

function addReactQueryPart(
  b: TsModuleBuilder,
  ir: CompiledDomainIR,
  snaps: ReadonlyArray<CompiledQueryIR>
): void {
  if (ir.queries.length === 0) return;
  const coreImports = csv(
    'createDomainQueryOptions,fetchDomainQueryEffect as coreFetchDomainQueryEffect,type ClientDomainError'
  );
  b.addImport('@tanstack/react-query', ['useQuery'])
    .addImport('./_core/react', coreImports)
    .addNamespaceImport('effect/Effect', 'Effect', true)
    .addFunction({
      name: 'fetchDomainQueryEffect',
      typeParams: 'TRow',
      params: 'queryName: DomainQueryName, input?: object',
      returnType: 'Effect.Effect<ReadonlyArray<TRow>, ClientDomainError>',
      body: 'return coreFetchDomainQueryEffect<TRow>(queryName, input);',
    });
  for (const q of ir.queries) {
    const p = toPascalCase(q.name);
    const optParam = q.params.every((pr) => pr.optional) ? `input?: ${p}Input` : `input: ${p}Input`;
    b.addFunction({
      name: `${q.name}QueryOptions`,
      params: optParam,
      body: `return createDomainQueryOptions<${p}Row>(${JSON.stringify(q.name)}, input);`,
    }).addFunction({
      name: `use${p}Query`,
      params: `${optParam}, options?: { readonly initialData?: ReadonlyArray<${p}Row>; readonly enabled?: boolean }`,
      body: `const opts = ${q.name}QueryOptions(input);\nreturn useQuery({ ...opts, ...(options?.initialData !== undefined ? { initialData: options.initialData } : {}), ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}) });`,
    });
  }
  if (snaps.length > 0) {
    b.addImport('./_core/react', ['createUseDomainSnapshot'])
      .addTypeImport('./pages', ['DomainSnapshot'])
      .addConst(
        'useDomainSnapshot',
        `createUseDomainSnapshot<DomainSnapshot>(${JSON.stringify(snaps.map((q) => q.name))})`
      );
  }
}

function addReactPagePart(b: TsModuleBuilder, ir: CompiledDomainIR): void {
  if (ir.pages.length === 0) return;
  b.addImport('@tanstack/react-query', ['useQuery'])
    .addImport('./_core/react', ['createDomainPageQueryOptions'])
    .addTypeImport(
      './pages',
      ir.pages.map((p) => `${toPascalCase(p.name)}PageData`)
    )
    .addTypeImport(
      './types',
      ir.pages.map((p) => `${toPascalCase(p.name)}RouteParams`)
    );
  for (const page of ir.pages) {
    const pascal = toPascalCase(page.name);
    const camel = toCamelCase(page.name);
    const optParam = page.params.every((pr) => pr.optional)
      ? `params?: ${pascal}RouteParams`
      : `params: ${pascal}RouteParams`;
    b.addFunction({
      name: `${camel}PageQueryOptions`,
      params: optParam,
      body: `return createDomainPageQueryOptions<${pascal}PageData>(${JSON.stringify(page.name)}, params);`,
    }).addFunction({
      name: `use${pascal}PageData`,
      params: `${optParam}, options?: { readonly initialData?: ${pascal}PageData; readonly enabled?: boolean }`,
      body: `const opts = ${camel}PageQueryOptions(params);\nreturn useQuery({ ...opts, ...(options?.initialData !== undefined ? { initialData: options.initialData } : {}), ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}) });`,
    });
  }
}

function addReactCommandPart(
  b: TsModuleBuilder,
  ir: CompiledDomainIR,
  options: { readonly useServerFns: boolean }
): void {
  if (ir.commands.length === 0) return;
  const cmdMapBlock = (suffix: string) =>
    `{\n${ir.commands.map((c) => `  readonly ${JSON.stringify(c.name)}: ${toPascalCase(c.name)}${suffix};`).join('\n')}\n}`;
  const invalidates = cmdJson(ir, (c) => computeCommandAffectedQueries(ir, c));
  const delays = cmdJson(ir, (c) => (needsComputedRefresh(ir, c) ? [600, 1500] : []));
  const hasP = ir.pages.length > 0;
  const pageInvalidates = hasP
    ? cmdJson(ir, (c) => {
        const affectedQueries = new Set(computeCommandAffectedQueries(ir, c));
        return ir.pages
          .filter((p) => p.queries.some((pq) => affectedQueries.has(pq.queryName)))
          .map((p) => p.name);
      })
    : undefined;
  const rawConsts = [
    `export const DOMAIN_COMMAND_INVALIDATES: Readonly<Record<DomainCommandName, ReadonlyArray<DomainQueryName>>> = ${invalidates};`,
    ...(pageInvalidates
      ? [
          `export const DOMAIN_COMMAND_INVALIDATES_PAGES: Readonly<Record<DomainCommandName, ReadonlyArray<DomainPageName>>> = ${pageInvalidates};`,
        ]
      : []),
    `export const DOMAIN_COMMAND_COMPUTED_DELAYS: Readonly<Record<DomainCommandName, ReadonlyArray<number>>> = ${delays};`,
    hasP
      ? 'export const useDomainMutation = createDomainMutationHook<DomainQueryName, DomainCommandName, DomainPageName>(DOMAIN_COMMAND_INVALIDATES, DOMAIN_COMMAND_COMPUTED_DELAYS, DOMAIN_COMMAND_INVALIDATES_PAGES);'
      : 'export const useDomainMutation = createDomainMutationHook<DomainQueryName, DomainCommandName>(DOMAIN_COMMAND_INVALIDATES, DOMAIN_COMMAND_COMPUTED_DELAYS);',
  ].join('\n\n');
  b.addNamespaceImport('effect/Schema', 'Schema')
    .addImport('./_core/react', [
      'createDomainCommandHook',
      'createDomainMutationHook',
      'actionToEffect',
      'useEffectMutation',
    ])
    .addImport('./_core/ui', ['type DomainUiCommandHookResult'])
    .addImport('./runtime', [
      'normalizeDomainError',
      'type DomainActionResult',
      'type DomainCommandOutput',
    ])
    .addImport(
      './types',
      ir.commands.map((c) => `${toPascalCase(c.name)}InputSchema`)
    );
  if (options.useServerFns) {
    b.addImport(
      './server-fns',
      ir.commands.map((c) => `${c.name}ServerFn`)
    );
  } else {
    b.addImport(
      './actions',
      ir.commands.map((c) => `${c.name}Action`)
    );
  }
  b.addRaw(rawConsts)
    .addTypeAlias('DomainCommandInputMap', cmdMapBlock('Input'))
    .addTypeAlias('DomainCommandErrorTagMap', cmdMapBlock('ErrorTag'));
  const actionExpr = (c: CompiledCommandIR) =>
    options.useServerFns
      ? `(input: ${toPascalCase(c.name)}Input) => ${c.name}ServerFn({ data: input })`
      : `${c.name}Action`;
  b.addBlock(
    'const domainCommandActions = {',
    ir.commands.map((c) => `${JSON.stringify(c.name)}: ${actionExpr(c)},`),
    '} as const;'
  ).addConst(
    'useDomainCommand',
    hasP
      ? 'createDomainCommandHook<DomainQueryName, DomainCommandInputMap, DomainCommandErrorTagMap, DomainPageName>(domainCommandActions, useDomainMutation)'
      : 'createDomainCommandHook<DomainQueryName, DomainCommandInputMap, DomainCommandErrorTagMap>(domainCommandActions, useDomainMutation)'
  );
  const switchCases = ir.commands.flatMap((c) => {
    const p = toPascalCase(c.name);
    const callTarget = options.useServerFns
      ? `${c.name}ServerFn({ data: parsed })`
      : `${c.name}Action(parsed)`;
    return [
      `        case ${JSON.stringify(c.name)}: {`,
      `          const parsed = Schema.decodeUnknownSync(${p}InputSchema)(rawInput);`,
      `          return ${callTarget};`,
      '        }',
    ];
  });
  b.addFunction({
    name: 'dispatchUiCommand',
    async: true,
    params: 'command: DomainCommandName, rawInput: Readonly<Record<string, unknown>>',
    returnType: 'Promise<DomainActionResult<DomainCommandOutput, string>>',
    body: [
      'try {',
      '  switch (command) {',
      ...switchCases.map((l) => l.replace(/^ {6}/, '')),
      '  }',
      '} catch (err) {',
      '  return { ok: false, error: { ...normalizeDomainError(err, "ValidationError"), _tag: "ValidationError", httpStatus: 400 } };',
      '}',
    ],
  }).addFunction({
    name: 'useDomainUiCommand',
    params:
      'command: DomainCommandName, options?: { readonly onSuccess?: (data: unknown) => void }',
    returnType: 'DomainUiCommandHookResult',
    body: [
      'const mutation = useEffectMutation<Readonly<Record<string, unknown>>, DomainCommandOutput, string>(',
      '  (input) => actionToEffect((raw) => dispatchUiCommand(command, raw), input),',
      '  {',
      '    invalidates: DOMAIN_COMMAND_INVALIDATES[command],',
      ...(hasP ? ['    invalidatesPages: DOMAIN_COMMAND_INVALIDATES_PAGES[command],'] : []),
      '    waitComputedMs: DOMAIN_COMMAND_COMPUTED_DELAYS[command],',
      '    onSuccess: options?.onSuccess,',
      '  }',
      ');',
      'return {',
      '  isPending: mutation.isPending,',
      '  error: mutation.error,',
      '  execute: (input) => mutation.execute(input),',
      '};',
    ],
  });
  for (const c of ir.commands) {
    const p = toPascalCase(c.name);
    b.addFunction({
      name: `use${p}`,
      params: `options?: UseEffectMutationOptions<${p}Input, unknown, ${p}ErrorTag>`,
      body: `return useDomainMutation(${JSON.stringify(c.name)}, domainCommandActions[${JSON.stringify(c.name)}], options);`,
    });
  }
}

export type ApiRouteCapabilities = {
  readonly hasQ: boolean;
  readonly hasP: boolean;
  readonly hasC: boolean;
  readonly hasS: boolean;
  readonly hasRealtime: boolean;
  readonly hasUpload: boolean;
  readonly hasGet: boolean;
  readonly hasPost: boolean;
  readonly needsAuthWrapper: boolean;
};

export function resolveApiRouteCapabilities(
  ir: CompiledDomainIR,
  hasRealtime: boolean,
  _hasBindings: boolean
): ApiRouteCapabilities {
  const hasQ = ir.queries.length > 0;
  const hasP = ir.pages.length > 0;
  const hasC = ir.commands.length > 0;
  const hasS = (ir.sagas?.length ?? 0) > 0;
  const hasUpload = ir.entities.length > 0;
  const hasGet = hasQ || hasP || hasRealtime;
  const hasPost = hasC || hasS || hasUpload;
  return {
    hasQ,
    hasP,
    hasC,
    hasS,
    hasRealtime,
    hasUpload,
    hasGet,
    hasPost,
    needsAuthWrapper: hasGet || hasC || hasS,
  };
}

export function collectApiRouteAuthImports(
  caps: ApiRouteCapabilities,
  wrapperName: string
): ReadonlyArray<string> {
  const items: ReadonlyArray<readonly [boolean, string]> = [
    [caps.hasP, 'DOMAIN_PAGE_AUTH_GUARDS'],
    [caps.hasQ, 'DOMAIN_QUERY_AUTH_GUARDS'],
    [caps.hasC || caps.hasUpload, 'DOMAIN_COMMAND_AUTH_GUARDS'],
    [caps.hasS, 'DOMAIN_SAGA_AUTH_GUARDS'],
  ];
  const guards = items.filter(([on]) => on).map(([, name]) => name);
  return guards.length > 0 && caps.needsAuthWrapper ? [...guards, wrapperName] : guards;
}

export function collectApiRouteRuntimeImports(caps: ApiRouteCapabilities): ReadonlyArray<string> {
  const items: ReadonlyArray<readonly [boolean, string]> = [
    [caps.hasQ, 'handleDomainQueryGet'],
    [caps.hasP, 'handleDomainPageGet'],
    [caps.hasRealtime, 'createDomainSseResponse'],
    [caps.hasC || caps.hasS, 'domainErrorHttpStatus'],
    [caps.hasUpload, 'handleDomainAttachmentUpload'],
  ];
  return items.filter(([on]) => on).map(([, name]) => name);
}

export function buildAttachmentUploadPostLines(
  ir: CompiledDomainIR,
  options: {
    readonly requestExpr: string;
    readonly jsonResponseFn: string;
  }
): ReadonlyArray<string> {
  const publicCmds = ir.commands
    .filter(
      (c) =>
        c.auth?.mode === 'public' && !c.middlewareRoles?.length && !c.middlewarePolicies?.length
    )
    .map((c) => c.name);
  return [
    "if (op[0] === 'attachment' && op[1] === 'upload' && op.length === 2) {",
    `  const res = await handleDomainAttachmentUpload(${options.requestExpr}, {`,
    '    entityMeta: DOMAIN_META,',
    '    bindings: DOMAIN_ENTITY_BINDINGS,',
    '    runtime: domainRuntime,',
    '    commandGuards: DOMAIN_COMMAND_AUTH_GUARDS,',
    '    commandsMeta: DOMAIN_COMMAND_META,',
    `    hasAuth: ${Boolean(ir.auth)},`,
    ...(publicCmds.length > 0 ? [`    publicCommands: ${JSON.stringify(publicCmds)},`] : []),
    '  });',
    `  return ${options.jsonResponseFn}(res.body, { status: res.status });`,
    '}',
  ];
}

export function appendUploadDomainAttachmentClient(b: TsModuleBuilder): TsModuleBuilder {
  return b
    .addNamespaceImport('effect/Schema', 'Schema')
    .addTypeImport('./meta', ['DomainEntityName'])
    .addImport('./types', ['DomainAttachmentItemSchema', 'type DomainAttachmentItem'])
    .addRaw(
      [
        'export type UploadDomainAttachmentOptions = {',
        '  readonly entity: DomainEntityName | (string & NonNullable<unknown>);',
        '  readonly field: string;',
        '  readonly file: File | Blob;',
        '  readonly fileName?: string;',
        '  readonly recordId?: string;',
        '  readonly existingCount?: number;',
        '};',
        'export type UploadDomainAttachmentParams = UploadDomainAttachmentOptions;',
        '',
        'export async function uploadDomainAttachment(',
        '  params: UploadDomainAttachmentOptions',
        '): Promise<DomainAttachmentItem> {',
        '  const formData = new FormData();',
        '  formData.append("entity", String(params.entity));',
        '  formData.append("field", params.field);',
        '  if (params.recordId) formData.append("recordId", params.recordId);',
        '  if (params.existingCount !== undefined) {',
        '    formData.append("existingCount", String(params.existingCount));',
        '  }',
        '  if (params.fileName) {',
        '    formData.append("file", params.file, params.fileName);',
        '  } else {',
        '    formData.append("file", params.file);',
        '  }',
        '  const res = await fetch("/api/domain/attachment/upload", {',
        '    method: "POST",',
        '    body: formData,',
        '  });',
        '  const rawBody: unknown = await res.json().catch(() => null);',
        '  const bodyObj = typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody) ? rawBody : undefined;',
        '  const okFlag = bodyObj ? Reflect.get(bodyObj, "ok") : undefined;',
        '  const errObj = bodyObj ? Reflect.get(bodyObj, "error") : undefined;',
        '  const errMsg = typeof errObj === "object" && errObj !== null ? Reflect.get(errObj, "message") : undefined;',
        '  const attObj = bodyObj ? Reflect.get(bodyObj, "attachment") : undefined;',
        '  if (!res.ok || okFlag === false || !attObj) {',
        '    throw new Error(typeof errMsg === "string" ? errMsg : `Attachment upload failed (${res.status})`);',
        '  }',
        '  return Schema.decodeUnknownSync(DomainAttachmentItemSchema)(attObj);',
        '}',
      ].join('\n')
    );
}

function addReactSagaPart(
  b: TsModuleBuilder,
  ir: CompiledDomainIR,
  options: { readonly useServerFns: boolean }
): void {
  const sagas = ir.sagas ?? [];
  if (sagas.length === 0) return;
  const sagaMapBlock = (suffixFn: (s: NonNullable<CompiledDomainIR['sagas']>[number]) => string) =>
    `{\n${sagas.map((s) => `  readonly ${JSON.stringify(s.name)}: ${suffixFn(s)};`).join('\n')}\n}`;
  const queryList = ir.queries.map((q) => q.name);
  const invalidates = json(Object.fromEntries(sagas.map((s) => [s.name, queryList])));
  const hasP = ir.pages.length > 0;
  const pageList = ir.pages.map((p) => p.name);
  const pageInvalidates = hasP
    ? json(Object.fromEntries(sagas.map((s) => [s.name, pageList])))
    : undefined;

  b.addNamespaceImport('effect/Schema', 'Schema')
    .addImport('./_core/react', [
      'actionToEffect',
      'useEffectMutation',
      'type UseEffectMutationResult',
    ])
    .addImport('./runtime', [
      'normalizeDomainError',
      'type DomainActionResult',
      'type DomainSagaExecutionResult',
    ])
    .addImport(
      './types',
      sagas.map((s) => toSagaSymbolNames(s.name).inputSchema)
    );
  if (options.useServerFns) {
    b.addImport(
      './server-fns',
      sagas.map((s) => toSagaSymbolNames(s.name).serverFn)
    );
  } else {
    b.addImport(
      './actions',
      sagas.map((s) => toSagaSymbolNames(s.name).actionFn)
    );
  }

  b.addRaw(
    [
      `export const DOMAIN_SAGA_INVALIDATES: Readonly<Record<DomainSagaName, ReadonlyArray<DomainQueryName>>> = ${invalidates};`,
      ...(pageInvalidates
        ? [
            `export const DOMAIN_SAGA_INVALIDATES_PAGES: Readonly<Record<DomainSagaName, ReadonlyArray<DomainPageName>>> = ${pageInvalidates};`,
          ]
        : []),
    ].join('\n\n')
  )
    .addTypeAlias(
      'DomainSagaInputMap',
      sagaMapBlock((s) => toSagaSymbolNames(s.name).inputType)
    )
    .addTypeAlias(
      'DomainSagaErrorTagMap',
      sagaMapBlock((s) => toSagaSymbolNames(s.name).errorTagType)
    );

  const actionExpr = (s: NonNullable<CompiledDomainIR['sagas']>[number]) => {
    const syms = toSagaSymbolNames(s.name);
    return options.useServerFns
      ? `(input: ${syms.inputType}) => ${syms.serverFn}({ data: input })`
      : syms.actionFn;
  };
  b.addBlock(
    'const domainSagaActions: { readonly [K in DomainSagaName]: (input: DomainSagaInputMap[K]) => Promise<DomainActionResult<DomainSagaExecutionResult, DomainSagaErrorTagMap[K]>> } = {',
    sagas.map((s) => `${JSON.stringify(s.name)}: ${actionExpr(s)},`),
    '};'
  );

  const switchCases = sagas.flatMap((s) => {
    const syms = toSagaSymbolNames(s.name);
    const callTarget = options.useServerFns
      ? `${syms.serverFn}({ data: parsed })`
      : `${syms.actionFn}(parsed)`;
    return [
      `        case ${JSON.stringify(s.name)}: {`,
      `          const parsed = Schema.decodeUnknownSync(${syms.inputSchema})(rawInput);`,
      `          return ${callTarget};`,
      '        }',
    ];
  });
  b.addFunction({
    name: 'dispatchUiSaga',
    async: true,
    params: 'saga: DomainSagaName, rawInput: Readonly<Record<string, unknown>>',
    returnType: 'Promise<DomainActionResult<DomainSagaExecutionResult, string>>',
    body: [
      'try {',
      '  switch (saga) {',
      ...switchCases.map((l) => l.replace(/^ {6}/, '')),
      '  }',
      '} catch (err) {',
      '  return { ok: false, error: { ...normalizeDomainError(err, "ValidationError"), _tag: "ValidationError", httpStatus: 400 } };',
      '}',
    ],
  })
    .addFunction({
      name: 'useDomainUiSaga',
      params:
        'saga: DomainSagaName, options?: UseEffectMutationOptions<Readonly<Record<string, unknown>>, DomainSagaExecutionResult, string>',
      returnType:
        'UseEffectMutationResult<Readonly<Record<string, unknown>>, DomainSagaExecutionResult, string>',
      body: [
        'return useEffectMutation<Readonly<Record<string, unknown>>, DomainSagaExecutionResult, string, DomainQueryName' +
          (hasP ? ', DomainPageName' : '') +
          '>(',
        '  (input) => actionToEffect((raw) => dispatchUiSaga(saga, raw), input),',
        '  {',
        '    invalidates: DOMAIN_SAGA_INVALIDATES[saga],',
        ...(hasP ? ['    invalidatesPages: DOMAIN_SAGA_INVALIDATES_PAGES[saga],'] : []),
        '    ...options,',
        '  }',
        ');',
      ],
    })
    .addFunction({
      name: 'useDomainSaga',
      typeParams: 'K extends DomainSagaName',
      params:
        'sagaName: K, options?: UseEffectMutationOptions<DomainSagaInputMap[K], DomainSagaExecutionResult, DomainSagaErrorTagMap[K]>',
      returnType:
        'UseEffectMutationResult<DomainSagaInputMap[K], DomainSagaExecutionResult, DomainSagaErrorTagMap[K]>',
      body: [
        `return useEffectMutation<DomainSagaInputMap[K], DomainSagaExecutionResult, DomainSagaErrorTagMap[K], DomainQueryName${hasP ? ', DomainPageName' : ''}>(`,
        '  (input: DomainSagaInputMap[K]) => actionToEffect(domainSagaActions[sagaName], input),',
        '  {',
        '    invalidates: DOMAIN_SAGA_INVALIDATES[sagaName],',
        ...(hasP ? ['    invalidatesPages: DOMAIN_SAGA_INVALIDATES_PAGES[sagaName],'] : []),
        '    ...options,',
        '  }',
        ');',
      ],
    });
  for (const s of sagas) {
    const syms = toSagaSymbolNames(s.name);
    b.addFunction({
      name: syms.hookFn,
      params: `options?: UseEffectMutationOptions<${syms.inputType}, DomainSagaExecutionResult, ${syms.errorTagType}>`,
      returnType: `UseEffectMutationResult<${syms.inputType}, DomainSagaExecutionResult, ${syms.errorTagType}>`,
      body: `return useDomainSaga(${JSON.stringify(s.name)}, options);`,
    });
  }
}

export function emitSharedReactTs(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly directive?: TsModuleDirective;
    readonly useServerFns: boolean;
  }
): string {
  const hasQ = ir.queries.length > 0;
  const hasC = ir.commands.length > 0;
  const hasP = ir.pages.length > 0;
  const sagas = ir.sagas ?? [];
  const hasS = sagas.length > 0;
  if (!hasQ && !hasC && !hasP && !hasS)
    return nb(options.headerComment).addRaw('export {};').build();
  const b = nb(options.headerComment, options.directive)
    .addReExport('@tanstack/react-query', ['useQueryClient'])
    .addImport('./_core/react', [
      'domainQueryKeys as coreDomainQueryKeys',
      'type UseEffectMutationOptions as CoreUseEffectMutationOptions',
    ])
    .addReExport('./_core/react', CORE_REACT_REEXPORTS)
    .addTypeAlias(
      'DomainQueryName',
      hasQ ? ir.queries.map((q) => JSON.stringify(q.name)).join(' | ') : 'string'
    );
  if (hasP) {
    b.addTypeAlias('DomainPageName', ir.pages.map((p) => JSON.stringify(p.name)).join(' | '));
  }
  if (hasC) {
    b.addTypeAlias('DomainCommandName', ir.commands.map((c) => JSON.stringify(c.name)).join(' | '));
  }
  if (hasS) {
    b.addTypeAlias('DomainSagaName', sagas.map((s) => JSON.stringify(s.name)).join(' | '));
  }
  const pageKeyType = hasP ? 'DomainPageName' : 'string';
  b.addTypeAlias(
    'UseEffectMutationOptions',
    hasP
      ? 'CoreUseEffectMutationOptions<TInput, TData, TError, DomainQueryName, DomainPageName>'
      : 'CoreUseEffectMutationOptions<TInput, TData, TError, DomainQueryName>',
    { typeParams: 'TInput = unknown, TData = unknown, TError extends string = string' }
  )
    .addBlock(
      'export const domainQueryKeys = {',
      [
        'all: coreDomainQueryKeys.all,',
        "queries: ['domain', 'query'] as const,",
        'query: (name: DomainQueryName | (string & NonNullable<unknown>), input?: unknown) => coreDomainQueryKeys.query(name, input),',
        "pages: ['domain', 'page'] as const,",
        `page: (name: ${pageKeyType} | (string & NonNullable<unknown>), params?: unknown) => coreDomainQueryKeys.page(name, params),`,
        "entity: (entityName: string) => ['domain', 'entity', entityName] as const,",
      ],
      '} as const;'
    )
    .addTypeImport('./types', irTypeImports(ir));
  addReactQueryPart(b, ir, snapsOf(ir));
  addReactPagePart(b, ir);
  addReactCommandPart(b, ir, { useServerFns: options.useServerFns });
  addReactSagaPart(b, ir, { useServerFns: options.useServerFns });
  appendUploadDomainAttachmentClient(b);
  return b.build();
}

function resolveSharedUiReactImports(
  hasReactRuntime: boolean,
  hasSnapshot: boolean,
  hasCommands: boolean
): ReadonlyArray<string> {
  return [
    ...(hasReactRuntime ? ['DomainQueryProvider'] : []),
    ...(hasReactRuntime && hasCommands ? ['domainQueryKeys'] : []),
    ...(hasSnapshot ? ['useDomainSnapshot'] : []),
    ...(hasCommands ? ['useDomainUiCommand'] : []),
  ];
}

function buildSharedUiCreateCallLines(options: {
  readonly navigationAdapterExpr: string;
  readonly hasSnapshot: boolean;
  readonly hasReactRuntime: boolean;
  readonly hasCommands: boolean;
  readonly useInvalidateCommandExpr: string | undefined;
}): ReadonlyArray<string> {
  const { hasSnapshot, hasReactRuntime, hasCommands, useInvalidateCommandExpr } = options;
  return [
    `createDomainUi<DomainEntityName, DomainCommandMetaName, DomainAppSnapshotData, ${hasSnapshot ? 'true' : 'false'}, DomainPageMetaName>({`,
    '  meta: DOMAIN_META,\n  commandMeta: DOMAIN_COMMAND_META,\n  queryMeta: DOMAIN_QUERY_META,\n  pageMeta: DOMAIN_PAGE_META,',
    `  navigation: ${options.navigationAdapterExpr},`,
    ...(hasReactRuntime ? ['  QueryProvider: DomainQueryProvider,'] : []),
    ...(hasSnapshot ? ['  useSnapshot: useDomainSnapshot,'] : []),
    ...(hasCommands ? ['  useCommand: useDomainUiCommand,'] : []),
    ...(hasReactRuntime && hasCommands && useInvalidateCommandExpr
      ? [`  useInvalidateCommand: ${useInvalidateCommandExpr},`]
      : []),
    '})',
  ];
}

export function emitSharedUiTsx(
  ir: CompiledDomainIR,
  options: {
    readonly headerComment: string;
    readonly directive?: TsModuleDirective;
    readonly extraCoreUiImports?: ReadonlyArray<string>;
    readonly applyNavImports: (b: TsModuleBuilder) => void;
    readonly navigationAdapterSnippet: string;
    readonly navigationAdapterExpr: string;
    readonly commandInvalidatorSnippet: (
      hasReactRuntime: boolean,
      hasCommands: boolean
    ) => string | undefined;
    readonly useInvalidateCommandExpr: string | undefined;
  }
): string {
  const hasReactRuntime = ir.queries.length > 0 || ir.commands.length > 0 || ir.pages.length > 0;
  const hasSnapshot = snapsOf(ir).length > 0;
  const hasCommands = ir.commands.length > 0;
  const b = nb(options.headerComment, options.directive);
  options.applyNavImports(b);
  b.addImport('./_core/ui', [
    'createDomainUi',
    ...(options.extraCoreUiImports ?? []),
    'type DomainUiNavigationAdapter as CoreDomainUiNavigationAdapter',
    ...UI_ALIASES.map(([a]) => `type ${a} as Core${a}`),
  ])
    .addReExport('./_core/ui', UI_REEXPORTS)
    .addReExport('./meta', ['DomainEntityName', 'DomainCommandMetaName as DomainCommandName'], true)
    .addImport(
      './meta',
      csv(
        'DOMAIN_COMMAND_META,DOMAIN_META,DOMAIN_PAGE_META,DOMAIN_QUERY_META,type DomainCommandMetaName,type DomainEntityName,type DomainPageMetaName'
      )
    );
  const reactImports = resolveSharedUiReactImports(hasReactRuntime, hasSnapshot, hasCommands);
  if (reactImports.length > 0) b.addImport('./react', reactImports);
  if (hasReactRuntime && hasCommands) {
    b.addImport('@tanstack/react-query', ['useQueryClient']).addImport('./runtime', [
      'DOMAIN_COMMAND_INVALIDATIONS',
    ]);
  }
  if (hasSnapshot) b.addTypeImport('./pages', ['DomainSnapshot']);
  b.addTypeAlias(
    'DomainAppSnapshotData',
    hasSnapshot
      ? 'DomainSnapshot'
      : 'Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>'
  );
  for (const [name, expr, typeParams] of UI_ALIASES) b.addTypeAlias(name, expr, { typeParams });
  const invSnippet = options.commandInvalidatorSnippet(hasReactRuntime, hasCommands);
  b.addRaw([options.navigationAdapterSnippet, ...(invSnippet ? [invSnippet] : [])].join('\n\n'));
  b.addConst(
    'domainUi',
    buildSharedUiCreateCallLines({
      navigationAdapterExpr: options.navigationAdapterExpr,
      hasSnapshot,
      hasReactRuntime,
      hasCommands,
      useInvalidateCommandExpr: options.useInvalidateCommandExpr,
    }).join('\n'),
    { exported: false }
  );
  for (const exportName of UI_EXPORTS) {
    b.addRaw(`export const ${exportName} = domainUi.${exportName};`);
  }
  return b.build();
}

export function emitSharedQueryLibraryTs(
  assets: ReadonlyArray<CompiledQueryLibraryIR>,
  bindings?: DomainBindings
): string {
  const snippet = emitQueryLibraryRuntimeSnippet(assets, {
    proxyPath: '/api/domain/query-library',
  });
  const boundMap = Object.fromEntries(
    assets.map((item) => {
      const bound = bindings?.queryLibrary?.[item.name];
      return [item.name, { id: bound?.id ?? '', revision: bound?.revision ?? 1 }];
    })
  );
  const extra = [
    '',
    `export const DOMAIN_QUERY_LIBRARY_BINDINGS: QueryLibraryBindingsMap = ${json(boundMap)} as const;`,
    '',
    'export function createBoundQueryLibraryClient(config: Omit<QueryLibraryRuntimeConfig, "baseId"> & { readonly baseId?: string } = {}) {',
    '  return createQueryLibraryClient(',
    '    { proxyPath: "/api/domain/query-library", baseId: config.baseId ?? "", ...config },',
    '    DOMAIN_QUERY_LIBRARY_BINDINGS',
    '  );',
    '}',
    '',
  ].join('\n');
  return `${snippet}\n${extra}`;
}

export function emitSharedQueryLibraryClientTs(
  assets: ReadonlyArray<CompiledQueryLibraryIR>,
  headerComment: string,
  directive?: TsModuleDirective
): string {
  const b = nb(headerComment, directive)
    .addImport('@tanstack/react-query', ['useQuery'])
    .addImport('./query-library', [
      'createBoundQueryLibraryClient',
      ...assets.map((item) => `type ${toPascalCase(item.name)}Params`),
      'type QueryLibraryRunResponse',
    ]);
  for (const item of assets) {
    const pascal = toPascalCase(item.name);
    const camel = toCamelCase(item.name);
    const allOptional = item.params.every((p) => p.optional);
    const paramArg = allOptional ? `params?: ${pascal}Params` : `params: ${pascal}Params`;
    const clientCall = item.params.length > 0 ? `${camel}<TRow>(params)` : `${camel}<TRow>()`;
    b.addFunction({
      name: `use${pascal}LibraryQuery`,
      typeParams: 'TRow = Record<string, unknown>',
      params: `${paramArg}, options?: { readonly enabled?: boolean; readonly baseId?: string }`,
      body: [
        'return useQuery<QueryLibraryRunResponse<TRow>>({',
        `  queryKey: ['domain', 'query-library', ${JSON.stringify(item.name)}, params ?? null],`,
        `  queryFn: () => createBoundQueryLibraryClient(options?.baseId ? { baseId: options.baseId } : {}).${clientCall},`,
        '  ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}),',
        '});',
      ],
    });
  }
  return b.build();
}

export function hasDomainTreeOutputs(ir: CompiledDomainIR, bindings?: DomainBindings): boolean {
  return Boolean(
    (ir.trees && ir.trees.length > 0) ||
    (ir.artifacts && ir.artifacts.length > 0) ||
    (bindings?.tree && Object.keys(bindings.tree).length > 0)
  );
}

function resolveEmittedTreeNodeResourceId(
  node: CompiledTreeNodeIR,
  bindings: DomainBindings | undefined
): string | undefined {
  const boundTree = bindings?.tree?.[node.path];
  if (boundTree?.resourceId) return boundTree.resourceId;
  const targetName = node.targetName ?? node.label;
  switch (node.nodeKind) {
    case 'entity':
      return bindings?.entities[targetName]?.tableId;
    case 'workflow':
      return bindings?.workflows[targetName];
    case 'routine':
      return bindings?.routines[targetName];
    case 'dashboard':
      return bindings?.dashboards?.[targetName]?.id;
    case 'folder':
      return (
        bindings?.folders?.[node.path]?.resourceId ?? bindings?.folders?.[node.label]?.resourceId
      );
    default:
      return undefined;
  }
}

function collectEmittedTreeBindings(
  ir: CompiledDomainIR,
  bindings: DomainBindings | undefined
): Record<string, TreeNodeBindingMeta> {
  const out: Record<string, TreeNodeBindingMeta> = {};

  const visit = (treeName: string, node: CompiledTreeNodeIR, parentPath: string | null): void => {
    const existing = bindings?.tree?.[node.path];
    const resourceId = resolveEmittedTreeNodeResourceId(node, bindings);
    const nodeId =
      existing?.nodeId ??
      (node.nodeKind === 'folder'
        ? (bindings?.folders?.[node.path]?.nodeId ?? bindings?.folders?.[node.label]?.nodeId)
        : undefined);
    out[node.path] = {
      treeName: existing?.treeName ?? treeName,
      path: node.path,
      nodeKind: node.nodeKind,
      resourceType: node.resourceType,
      label: existing?.label ?? node.label,
      ...(node.targetName !== undefined ? { targetName: node.targetName } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(resourceId !== undefined ? { resourceId } : {}),
      parentPath: existing?.parentPath !== undefined ? existing.parentPath : parentPath,
      ...(existing?.hash !== undefined ? { hash: existing.hash } : {}),
      ...(existing?.syncedAt !== undefined ? { syncedAt: existing.syncedAt } : {}),
    };
    for (const child of node.children ?? []) {
      visit(treeName, child, node.path);
    }
  };

  for (const tree of ir.trees ?? []) {
    for (const root of tree.nodes) {
      visit(tree.name, root, null);
    }
  }

  for (const [path, meta] of Object.entries(bindings?.tree ?? {})) {
    if (!out[path]) {
      out[path] = meta;
    }
  }

  return out;
}

export function emitSharedTreeTs(
  ir: CompiledDomainIR,
  bindings?: DomainBindings,
  options?: { readonly headerComment?: string }
): string {
  const b = nb(
    options?.headerComment ??
      'Generated by @teable/v2-domain (self-contained tree & artifact manifest). Do not edit manually.'
  );
  const treeBindings = collectEmittedTreeBindings(ir, bindings);
  const trees = ir.trees ?? [];
  const artifacts = ir.artifacts ?? [];

  b.addTypeAlias(
    'DomainTreeNode',
    [
      '{',
      '  readonly key: string;',
      '  readonly path: string;',
      '  readonly nodeKind: string;',
      '  readonly resourceType: string;',
      '  readonly label: string;',
      '  readonly targetName?: string;',
      '  readonly icon?: string;',
      '  readonly description?: string;',
      '  readonly metadata?: Readonly<Record<string, unknown>>;',
      '  readonly children?: ReadonlyArray<DomainTreeNode>;',
      '}',
    ].join('\n')
  )
    .addTypeAlias(
      'DomainTreeDef',
      [
        '{',
        '  readonly name: string;',
        '  readonly description?: string;',
        '  readonly nodes: ReadonlyArray<DomainTreeNode>;',
        '}',
      ].join('\n')
    )
    .addTypeAlias(
      'DomainTreeNodeBinding',
      [
        '{',
        '  readonly treeName?: string;',
        '  readonly path: string;',
        '  readonly nodeKind: string;',
        '  readonly resourceType: string;',
        '  readonly label?: string;',
        '  readonly targetName?: string;',
        '  readonly nodeId?: string;',
        '  readonly resourceId?: string;',
        '  readonly parentPath?: string | null;',
        '  readonly hash?: string;',
        '  readonly syncedAt?: string;',
        '}',
      ].join('\n')
    )
    .addTypeAlias(
      'DomainArtifactDef',
      [
        '{',
        '  readonly name: string;',
        '  readonly kind: string;',
        '  readonly title?: string;',
        '  readonly content?: string;',
        '  readonly sourcePath?: string;',
        '  readonly description?: string;',
        '  readonly tags?: ReadonlyArray<string>;',
        '  readonly metadata?: Readonly<Record<string, unknown>>;',
        '}',
      ].join('\n')
    )
    .addConst('DOMAIN_TREES', json(trees), { typeAnnotation: 'ReadonlyArray<DomainTreeDef>' })
    .addConst('DOMAIN_TREE_BINDINGS', json(treeBindings), {
      typeAnnotation: 'Readonly<Record<string, DomainTreeNodeBinding>>',
    })
    .addConst('DOMAIN_ARTIFACTS', json(artifacts), {
      typeAnnotation: 'ReadonlyArray<DomainArtifactDef>',
    })
    .addFunction({
      name: 'getTreeNodeBinding',
      params: 'path: string',
      returnType: 'DomainTreeNodeBinding | undefined',
      body: ['return DOMAIN_TREE_BINDINGS[path];'],
    });

  return b.build();
}
