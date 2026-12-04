import type { LinkRelationshipValue } from '@teable/v2-core';
import type * as Brand from 'effect/Brand';
import type * as Cause from 'effect/Cause';
import type * as Effect from 'effect/Effect';
import type * as Schema from 'effect/Schema';
import type {
  CompiledInvariantIR,
  EntityId,
  EntityIdBrandName,
  RejectionMeta,
} from './branded-invariants';
import {
  DomainCompileError,
  DomainDiagnosticSchema,
  type DomainDiagnostic,
  type DomainRepoError,
} from './errors';
import type { AuthorityFilterExprIR } from './authority-dsl';
import type {
  ButtonClickTriggerIR,
  ConnectorEventTriggerIR,
  EmailReceivedTriggerIR,
  FormSubmittedTriggerIR,
  WebhookTriggerIR,
} from './workflow-dsl';
export type { AuthorityFilterExprIR };
import type {
  ButtonFieldSpec,
  CalendarRichViewDef,
  FieldFormattingSpec,
  FormRichViewDef,
  GalleryRichViewDef,
  GridRichViewDef,
  KanbanRichViewDef,
  LogicalFieldAiConfig,
  NormalizedLogicalCondition,
  NormalizedLogicalFilterGroup,
  NormalizedLogicalViewGroupItem,
  NormalizedLogicalViewSort,
  NormalizedSystemFieldOptions,
  ViewShareSpec,
} from './extended-fields-dsl';
import type {
  CrossBaseDependencyIR,
  EntityOwnershipKind,
  ExternalSourceMeta,
} from './external-entity';
import type { FormulaExpr, NumericOperand } from './formula';
import type {
  CompiledDashboardIR,
  CompiledFolderIR,
  CompiledIntegrationUseIR,
  CompiledQueryLibraryIR,
  CompiledSecretRefIR,
  IntegrationProviderSource,
} from './platform-assets-dsl';
import type {
  ActorRoleCheckInput,
  DomainActor,
  DomainAttachmentInput,
  DomainAttachmentItem,
  DomainSession,
} from './primitives';
import type {
  QueryPredicateIR,
  WorkflowFactRefIR,
  FilterOp,
  WorkflowStepIR,
} from '../shared/workflow';
export type {
  FilterOp,
  QueryPredicateIR,
  WorkflowPipeName,
  WorkflowDatePipeOptions,
  WorkflowFactRefIR,
  WorkflowTemplatePartIR,
  WorkflowTemplateIR,
  WorkflowValueIR,
  WorkflowConditionClauseIR,
  WorkflowElseIfStepBranchIR,
  WorkflowStepIR,
} from '../shared/workflow';
import type { CompiledSagaIR } from './saga';
import type { CompiledPolicyIR, TransitionMetaIR } from './transition-policy';
import type { CompiledArtifactIR, CompiledTreeIR, TreeNodeKind } from './tree-dsl';

export { DomainCompileError, DomainDiagnosticSchema, type DomainDiagnostic };
export type {
  ActorRoleCheckInput,
  DomainActor,
  DomainAttachmentInput,
  DomainAttachmentItem,
  DomainSession,
};

export type TeableFieldKind =
  | 'singleLineText'
  | 'longText'
  | 'number'
  | 'rating'
  | 'singleSelect'
  | 'multipleSelect'
  | 'checkbox'
  | 'date'
  | 'attachment'
  | 'user'
  | 'link'
  | 'formula'
  | 'rollup'
  | 'lookup'
  | 'createdTime'
  | 'lastModifiedTime'
  | 'createdBy'
  | 'lastModifiedBy'
  | 'autoNumber'
  | 'button'
  | 'conditionalRollup'
  | 'conditionalLookup';

export type TeableLinkRelationship = LinkRelationshipValue;

export type TeableWriteMode = 'open' | 'command-only';

export type TeableViewKind = 'grid' | 'kanban' | 'calendar' | 'gallery' | 'form';

export type TeableViewDef = {
  readonly name: string;
  readonly type: TeableViewKind;
  readonly groupBy?: string;
  readonly description?: string;
  readonly isLocked?: boolean;
  readonly startDateField?: string;
  readonly endDateField?: string | null;
  readonly titleField?: string | null;
  readonly coverField?: string | null;
  readonly title?: string;
  readonly filter?: NormalizedLogicalFilterGroup;
  readonly sort?: NormalizedLogicalViewSort;
  readonly group?: ReadonlyArray<NormalizedLogicalViewGroupItem>;
  readonly hiddenFields?: ReadonlyArray<string>;
  readonly share?: ViewShareSpec;
  readonly gridOptions?: GridRichViewDef['gridOptions'];
  readonly kanbanOptions?: KanbanRichViewDef['kanbanOptions'];
  readonly calendarOptions?: CalendarRichViewDef['calendarOptions'];
  readonly galleryOptions?: GalleryRichViewDef['galleryOptions'];
  readonly formOptions?: FormRichViewDef['formOptions'];
};

export type AuthProviderKind = 'emailOtp' | 'email-otp' | 'google' | 'teable' | 'oidc';
export type NormalizedAuthProviderKind = 'email-otp' | 'google' | 'teable' | 'oidc';
export type AuthAccessMode = 'open' | 'domain' | 'existing-only';

export type CompiledAuthIdentityIR = {
  readonly providers: ReadonlyArray<NormalizedAuthProviderKind>;
  readonly profileEntity?: string;
  readonly emailField?: string;
  readonly roleField?: string;
  readonly nameField?: string;
  readonly avatarField?: string;
  readonly attributionEntities: ReadonlyArray<string>;
  readonly access?: {
    readonly mode: AuthAccessMode;
    readonly domains?: ReadonlyArray<string>;
  };
};

export type AuthorityAccessLevel = 'editor' | 'commenter' | 'viewer';
export type AuthorityFieldMode = 'hidden' | 'read-only';
export type AuthorityDisabledFieldAction = 'record|read' | 'record|update' | 'record|create';
export type AuthorityFieldRestriction =
  | AuthorityFieldMode
  | ReadonlyArray<AuthorityDisabledFieldAction>;

export type AuthorityMeTokenIR = {
  readonly _kind: 'AuthorityMeToken';
  readonly value: 'Me';
};

export type AuthorityTableGrantIR = {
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

export type AuthorityNodeGrantIR = {
  readonly nodeType: TreeNodeKind;
  readonly resourceType?: string;
  readonly targetName?: string;
  readonly targetPath?: string;
  readonly nodeId?: string;
  readonly enabled?: boolean;
};

export type CompiledAuthorityRoleIR = {
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly users?: ReadonlyArray<string>;
  readonly departments?: ReadonlyArray<string>;
  readonly grants: ReadonlyArray<AuthorityTableGrantIR>;
  readonly nodes: ReadonlyArray<AuthorityNodeGrantIR>;
  readonly hasRunHandler?: boolean;
  readonly traceError?: string;
};

export type CompiledAuthorityMatrixIR = {
  readonly enabled: boolean;
  readonly defaultRole?: string | null;
  readonly admins?: ReadonlyArray<string>;
  readonly prune?: boolean;
  readonly roles: ReadonlyArray<CompiledAuthorityRoleIR>;
};

export type AuthActorValueRefIR = {
  readonly _kind: 'AuthActorValueRef';
  readonly source: 'userId' | 'email' | 'profileField';
  readonly field?: string;
};

export type AuthActorConditionIR =
  | {
      readonly kind: 'hasRole';
      readonly roles: ReadonlyArray<string>;
    }
  | {
      readonly kind: 'actorField';
      readonly source: 'userId' | 'email' | 'profileField';
      readonly field?: string;
      readonly operator: FilterOp | 'in';
      readonly value?: unknown;
    };

export type AuthzPolicyRuleIR =
  | {
      readonly kind: 'allowIf';
      readonly conditions: ReadonlyArray<AuthActorConditionIR>;
    }
  | {
      readonly kind: 'forbidIf';
      readonly conditions: ReadonlyArray<AuthActorConditionIR>;
      readonly message?: string;
    }
  | {
      readonly kind: 'requireRole';
      readonly roles: ReadonlyArray<string>;
      readonly message?: string;
    }
  | {
      readonly kind: 'requireActor';
      readonly conditions: ReadonlyArray<AuthActorConditionIR>;
      readonly message?: string;
    }
  | {
      readonly kind: 'requireRecord';
      readonly entity?: string;
      readonly conjunction?: 'and' | 'or';
      readonly predicates: ReadonlyArray<QueryPredicateIR>;
      readonly message?: string;
    }
  | {
      readonly kind: 'hideFields';
      readonly fields: ReadonlyArray<string>;
      readonly forAllActors?: boolean;
    };

export type CompiledAuthzPolicyIR = {
  readonly name: string;
  readonly targetEntity?: string;
  readonly rules: ReadonlyArray<AuthzPolicyRuleIR>;
  readonly traceError?: string;
};

export type CompiledAuthGuardIR = {
  readonly mode: 'public' | 'required' | 'role';
  readonly roles?: ReadonlyArray<string>;
  readonly identity?: CompiledAuthIdentityIR;
  readonly policies?: ReadonlyArray<CompiledAuthzPolicyIR>;
};

export type AttachmentFieldSpec = {
  readonly accept?: ReadonlyArray<string>;
  readonly maxFiles?: number;
  readonly maxSizeMb?: number;
};

export type CompiledFieldIR = {
  readonly logicalName: string;
  readonly displayName: string;
  readonly type: TeableFieldKind;
  readonly inferredValueType?:
    | 'number'
    | 'string'
    | 'boolean'
    | 'date'
    | 'string[]'
    | 'number[]'
    | 'unknown';
  readonly isPrimary: boolean;
  readonly isIdField: boolean;
  readonly idBrand?: string;
  readonly targetIdBrand?: string;
  readonly optional: boolean;
  readonly notNull: boolean;
  readonly unique: boolean;
  readonly description?: string;
  readonly showAs?: import('./annotations').TextShowAs;
  readonly renamedFrom?: string;
  readonly precision?: number;
  readonly ratingMax?: number;
  readonly userIsMultiple?: boolean;
  readonly attachment?: AttachmentFieldSpec;
  readonly choices?: ReadonlyArray<string>;
  readonly link?: {
    readonly brandName: string;
    readonly targetEntity: string;
    readonly relationship: TeableLinkRelationship;
    readonly isOneWay: boolean;
    readonly inverseName?: string;
  };
  readonly formula?: {
    readonly expression: string;
    readonly referencedFields: ReadonlyArray<string>;
    readonly precision?: number;
    readonly hasRawBraces?: boolean;
  };
  readonly rollup?: {
    readonly relationField: string;
    readonly targetField: string;
    readonly expression: string;
    readonly filter?: NormalizedLogicalFilterGroup;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  };
  readonly lookup?: {
    readonly relationField: string;
    readonly targetField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  };
  readonly readOnlySystemField?: boolean;
  readonly systemOptions?: NormalizedSystemFieldOptions;
  readonly button?: ButtonFieldSpec;
  readonly conditionalRollup?: {
    readonly targetEntity: string;
    readonly targetField: string;
    readonly expression: string;
    readonly condition: NormalizedLogicalCondition;
    readonly baseId?: string;
    readonly timeZone?: string;
    readonly formatting?: FieldFormattingSpec;
  };
  readonly conditionalLookup?: {
    readonly targetEntity: string;
    readonly targetField: string;
    readonly condition: NormalizedLogicalCondition;
    readonly baseId?: string;
    readonly isUnique?: boolean;
  };
  readonly aiConfig?: LogicalFieldAiConfig;
  readonly formatting?: FieldFormattingSpec;
};

export type RemovalPolicy = 'destroy' | 'retain';

export type CompiledEntityIR = {
  readonly name: string;
  readonly displayName?: string;
  readonly brandName?: string;
  readonly idBrand?: string;
  readonly idFieldName?: string;
  readonly writeMode: TeableWriteMode;
  readonly removalPolicy?: RemovalPolicy;
  readonly ownership?: EntityOwnershipKind;
  readonly externalSource?: ExternalSourceMeta;
  readonly renamedFrom?: string;
  readonly description?: string;
  readonly primaryFieldName: string;
  readonly fields: ReadonlyArray<CompiledFieldIR>;
  readonly views: ReadonlyArray<TeableViewDef>;
  readonly invariants?: ReadonlyArray<CompiledInvariantIR>;
};

export type QuerySelectIR = {
  readonly entity: string;
  readonly field: string;
  readonly relation?: string;
  readonly alias: string;
};

export type AggregateFunc = 'sum' | 'average' | 'min' | 'max' | 'count';

export type MetricFilterOptions = {
  readonly where?: ReadonlyArray<QueryPredicateIR>;
};

export type QueryAggregateIR = {
  readonly alias: string;
  readonly func: AggregateFunc;
  readonly field?: string;
  readonly relation?: string;
  readonly entity?: string;
  readonly filter?: ReadonlyArray<QueryPredicateIR>;
};

export type QueryParamIR = {
  readonly name: string;
  readonly type: 'string' | 'number' | 'boolean' | 'date';
  readonly optional: boolean;
};

export type CompiledQueryIR = {
  readonly name: string;
  readonly kind: 'records' | 'aggregate';
  readonly fromEntity: string;
  readonly params: ReadonlyArray<QueryParamIR>;
  readonly select: ReadonlyArray<QuerySelectIR>;
  readonly where: ReadonlyArray<QueryPredicateIR>;
  readonly groupBy: ReadonlyArray<{
    readonly field: string;
    readonly alias: string;
    readonly relation?: string;
    readonly entity?: string;
  }>;
  readonly aggregates: ReadonlyArray<QueryAggregateIR>;
  readonly sort: ReadonlyArray<{
    readonly field: string;
    readonly relation?: string;
    readonly order: 'asc' | 'desc';
  }>;
  readonly limit?: number;
  readonly middleware: ReadonlyArray<string>;
  readonly middlewareRoles?: ReadonlyArray<string>;
  readonly middlewarePolicies?: ReadonlyArray<CompiledAuthzPolicyIR>;
  readonly auth?: CompiledAuthGuardIR;
  readonly waitsFor: ReadonlyArray<string>;
  readonly emptySelect?: boolean;
};

export type TypedStructFieldIR = {
  readonly name: string;
  readonly type: 'string' | 'number' | 'boolean' | 'date' | 'string[]' | 'attachment' | 'unknown';
  readonly optional: boolean;
  readonly idBrand?: string;
  readonly targetIdBrand?: string;
  readonly choices?: ReadonlyArray<string>;
};

export type CompiledCommandIR = {
  readonly name: string;
  readonly kind: 'create' | 'update' | 'delete' | 'custom';
  readonly targetEntity: string;
  readonly middleware: ReadonlyArray<string>;
  readonly middlewareRoles?: ReadonlyArray<string>;
  readonly middlewarePolicies?: ReadonlyArray<CompiledAuthzPolicyIR>;
  readonly auth?: CompiledAuthGuardIR;
  readonly rejects: ReadonlyArray<string>;
  readonly guard?: ReadonlyArray<QueryPredicateIR>;
  readonly patch?: Readonly<Record<string, unknown>>;
  readonly hasDecideHandler: boolean;
  readonly requiresModelDecide?: boolean;
  readonly inputSchema?: Schema.Decoder<unknown>;
  readonly inputFields?: ReadonlyArray<TypedStructFieldIR>;
  readonly emits?: ReadonlyArray<string>;
  readonly transition?: TransitionMetaIR;
};

export type ScheduledWeekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

export type ScheduledTimingIR =
  | { readonly type: 'minutes'; readonly interval: number }
  | { readonly type: 'hours'; readonly interval: number }
  | {
      readonly type: 'days';
      readonly interval: number;
      readonly triggerTime: { readonly hour: number; readonly minute: number };
    }
  | {
      readonly type: 'weeks';
      readonly interval: number;
      readonly weekdays: ReadonlyArray<ScheduledWeekday>;
      readonly triggerTime: { readonly hour: number; readonly minute: number };
    }
  | {
      readonly type: 'months';
      readonly interval: number;
      readonly daysOfMonth: ReadonlyArray<number>;
      readonly triggerTime: { readonly hour: number; readonly minute: number };
    }
  | { readonly type: 'OneTime' };

export type CompiledScheduledTriggerIR = {
  readonly cron?: string;
  readonly timing?: ScheduledTimingIR;
  readonly timezone?: string;
  readonly starting?: string;
  readonly ending?: string;
};

export type CompiledEventIR = {
  readonly name: string;
  readonly triggerKind:
    | 'recordCreated'
    | 'recordUpdated'
    | 'recordMatches'
    | 'scheduledTime'
    | 'buttonClick'
    | 'formSubmitted'
    | 'webhook'
    | 'connectorEvent'
    | 'emailReceived'
    | 'domainEvent';
  readonly entity: string;
  readonly when?: ReadonlyArray<QueryPredicateIR>;
  readonly conjunction?: 'and' | 'or';
  readonly watchFields?: ReadonlyArray<string>;
  readonly schedule?: CompiledScheduledTriggerIR;
  readonly payload?: ReadonlyArray<TypedStructFieldIR>;
  readonly channel?: string;
  readonly buttonClick?: ButtonClickTriggerIR;
  readonly formSubmitted?: FormSubmittedTriggerIR;
  readonly webhook?: WebhookTriggerIR;
  readonly connectorEvent?: ConnectorEventTriggerIR;
  readonly emailReceived?: EmailReceivedTriggerIR;
};

export type CompiledWorkflowIR = {
  readonly name: string;
  readonly event: string;
  readonly description?: string;
  readonly active?: boolean;
  readonly hasRunHandler?: boolean;
  readonly traceError?: string;
  readonly steps: ReadonlyArray<WorkflowStepIR>;
  readonly emits?: ReadonlyArray<string>;
  readonly async?: boolean;
};

export type RoutinePromptPartIR =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'table'; readonly entity: string }
  | { readonly kind: 'field'; readonly entity: string; readonly field: string }
  | { readonly kind: 'view'; readonly entity: string; readonly viewName: string }
  | {
      readonly kind: 'filter';
      readonly entity: string;
      readonly predicates: ReadonlyArray<QueryPredicateIR>;
      readonly conjunction?: 'and' | 'or';
    }
  | { readonly kind: 'query'; readonly queryName: string }
  | { readonly kind: 'command'; readonly commandName: string };

export type RoutinePromptExprIR = {
  readonly _kind: 'RoutinePrompt';
  readonly parts: ReadonlyArray<RoutinePromptPartIR>;
};

export type CompiledRoutineIR = {
  readonly name: string;
  readonly cron?: string;
  readonly rrules?: ReadonlyArray<string>;
  readonly timezone?: string;
  readonly starting?: string;
  readonly ending?: string;
  readonly chatMode?: 'new' | 'continue';
  readonly model?: string;
  readonly effort?: 'low' | 'medium' | 'high' | 'max';
  readonly active?: boolean;
  readonly reads: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<string>;
  readonly goal: string;
  readonly goalParts?: ReadonlyArray<RoutinePromptPartIR>;
};

export type CompiledProjectionIR = {
  readonly name: string;
  readonly version: number;
  readonly onEvent: string;
  readonly writesTo: string;
};

export type CompiledApiIR = {
  readonly name: string;
  readonly queries: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<string>;
  readonly auth?: CompiledAuthGuardIR;
  readonly middlewarePolicies?: ReadonlyArray<CompiledAuthzPolicyIR>;
};

export type RealtimeTransportKind = 'sse' | 'websocket';

export type PageSubscriptionIR = {
  readonly alias: string;
  readonly sourceKind: 'event' | 'workflow';
  readonly sourceName: string;
  readonly channel: string;
  readonly transport: RealtimeTransportKind;
  readonly invalidates: ReadonlyArray<string>;
};

export type CompiledPageIR = {
  readonly name: string;
  readonly route: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly defaultView?: 'auto' | 'table' | 'kanban';
  readonly primaryEntity?: string;
  readonly params: ReadonlyArray<QueryParamIR>;
  readonly auth?: CompiledAuthGuardIR;
  readonly middleware: ReadonlyArray<string>;
  readonly middlewareRoles?: ReadonlyArray<string>;
  readonly middlewarePolicies?: ReadonlyArray<CompiledAuthzPolicyIR>;
  readonly queries: ReadonlyArray<{ readonly alias: string; readonly queryName: string }>;
  readonly actions: ReadonlyArray<{ readonly alias: string; readonly commandName: string }>;
  readonly subscriptions: ReadonlyArray<PageSubscriptionIR>;
};

export type CompiledStoryStepSummaryIR = {
  readonly kind: string;
  readonly target: string;
  readonly label?: string;
};

export type CompiledStoryMetaIR = {
  readonly name: string;
  readonly feature?: string;
  readonly actor?: string;
  readonly goal?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly acceptanceCriteria?: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<CompiledStoryStepSummaryIR>;
};

export type CompiledExternalOperationBindingIR =
  | {
      readonly kind: 'action';
      readonly toolSlug: string;
      readonly hasCustomMapper?: boolean;
    }
  | {
      readonly kind: 'endpoint';
      readonly endpoint: string;
      readonly method: string;
      readonly hasCustomMapper?: boolean;
    }
  | {
      readonly kind: 'custom';
    };

export type CompiledExternalOperationIR = {
  readonly name: string;
  readonly description?: string;
  readonly binding?: CompiledExternalOperationBindingIR;
};

export type CompiledExternalServiceIntegrationIR = {
  readonly toolkit: string;
  readonly alias: string;
  readonly source: IntegrationProviderSource;
  readonly autoSynthesized: boolean;
  readonly selfContainedSynthesizable: boolean;
};

export type CompiledExternalServiceIR = {
  readonly name: string;
  readonly key: string;
  readonly description?: string;
  readonly operations: ReadonlyArray<CompiledExternalOperationIR>;
  readonly integration?: CompiledExternalServiceIntegrationIR;
};

export type CompiledDomainIR = {
  readonly modelName: string;
  readonly modules: ReadonlyArray<string>;
  readonly entities: ReadonlyArray<CompiledEntityIR>;
  readonly creationOrder: ReadonlyArray<string>;
  readonly queries: ReadonlyArray<CompiledQueryIR>;
  readonly commands: ReadonlyArray<CompiledCommandIR>;
  readonly events: ReadonlyArray<CompiledEventIR>;
  readonly workflows: ReadonlyArray<CompiledWorkflowIR>;
  readonly routines: ReadonlyArray<CompiledRoutineIR>;
  readonly projections: ReadonlyArray<CompiledProjectionIR>;
  readonly pages: ReadonlyArray<CompiledPageIR>;
  readonly api?: CompiledApiIR;
  readonly auth?: CompiledAuthIdentityIR;
  readonly authority?: CompiledAuthorityMatrixIR;
  readonly queryLibrary?: ReadonlyArray<CompiledQueryLibraryIR>;
  readonly folders?: ReadonlyArray<CompiledFolderIR>;
  readonly trees?: ReadonlyArray<CompiledTreeIR>;
  readonly artifacts?: ReadonlyArray<CompiledArtifactIR>;
  readonly dashboards?: ReadonlyArray<CompiledDashboardIR>;
  readonly secrets?: ReadonlyArray<CompiledSecretRefIR>;
  readonly integrations?: ReadonlyArray<CompiledIntegrationUseIR>;
  readonly externalServices?: ReadonlyArray<CompiledExternalServiceIR>;
  readonly crossBaseDependencies?: ReadonlyArray<CrossBaseDependencyIR>;
  readonly rejections?: ReadonlyArray<RejectionMeta>;
  readonly policies?: ReadonlyArray<CompiledPolicyIR>;
  readonly sagas?: ReadonlyArray<CompiledSagaIR>;
  readonly stories?: ReadonlyArray<CompiledStoryMetaIR>;
};

export type EntityBinding = {
  readonly tableId: string;
  readonly spaceId?: string;
  readonly baseId?: string;
  readonly ownership?: EntityOwnershipKind;
  readonly sourceDomain?: {
    readonly assetId?: string;
    readonly modelName: string;
    readonly version?: number;
    readonly entityName: string;
  };
  readonly unreadableForeignBase?: boolean;
  readonly displayName?: string;
  readonly primaryFieldId: string;
  readonly writeMode: TeableWriteMode;
  readonly removalPolicy?: RemovalPolicy;
  readonly fields: Readonly<Record<string, string>>;
  readonly fieldMeta: Readonly<
    Record<
      string,
      {
        readonly type: TeableFieldKind;
        readonly choices?: ReadonlyArray<string>;
        readonly formulaExpression?: string;
        readonly displayName?: string;
        readonly rollupExpression?: string;
        readonly rollupFilter?: string;
        readonly lookupTarget?: string;
      }
    >
  >;
  readonly views: Readonly<Record<string, string>>;
  readonly viewMeta?: Readonly<Record<string, string>>;
};

export type QueryLibraryBindingMeta = {
  readonly id: string;
  readonly revision: number;
  readonly stateVersion: number;
  readonly sharedRevision: number | null;
  readonly hash: string;
  readonly syncedAt: string;
};

export type FolderBindingMeta = {
  readonly nodeId: string;
  readonly resourceId: string;
  readonly name: string;
  readonly parentPath: string | null;
  readonly hash: string;
  readonly syncedAt: string;
};

export type TreeNodeBindingMeta = {
  readonly treeName?: string;
  readonly path: string;
  readonly nodeKind: TreeNodeKind;
  readonly resourceType: string;
  readonly label?: string;
  readonly targetName?: string;
  readonly nodeId?: string;
  readonly resourceId?: string;
  readonly parentPath?: string | null;
  readonly hash?: string;
  readonly syncedAt?: string;
};

export type DashboardBindingMeta = {
  readonly id: string;
  readonly widgets: Readonly<Record<string, string>>;
  readonly hash: string;
  readonly syncedAt: string;
};

export type WorkflowBindingMeta = {
  readonly id: string;
  readonly triggerId: string;
  readonly nodeIds: Readonly<Record<string, string>>;
  readonly hash: string;
  readonly active: boolean;
  readonly syncedAt: string;
};

export type RoutineBindingMeta = {
  readonly id: string;
  readonly hash: string;
  readonly active: boolean;
  readonly syncedAt: string;
};

export type AuthorityBindingMeta = {
  readonly enabled: boolean;
  readonly roles: Readonly<Record<string, string>>;
  readonly hash: string;
  readonly syncedAt: string;
};

export type DomainBindings = {
  readonly modelName: string;
  readonly entities: Readonly<Record<string, EntityBinding>>;
  readonly queries: Readonly<Record<string, string>>;
  readonly workflows: Readonly<Record<string, string>>;
  readonly routines: Readonly<Record<string, string>>;
  readonly workflowMeta?: Readonly<Record<string, WorkflowBindingMeta>>;
  readonly routineMeta?: Readonly<Record<string, RoutineBindingMeta>>;
  readonly authority?: AuthorityBindingMeta;
  readonly queryLibrary?: Readonly<Record<string, QueryLibraryBindingMeta>>;
  readonly folders?: Readonly<Record<string, FolderBindingMeta>>;
  readonly tree?: Readonly<Record<string, TreeNodeBindingMeta>>;
  readonly dashboards?: Readonly<Record<string, DashboardBindingMeta>>;
  readonly crossBaseLinks?: ReadonlyArray<CrossBaseDependencyIR>;
  readonly seededHash?: string;
  readonly seededAt?: string;
  readonly authSyncedHash?: string;
  readonly authSyncedAt?: string;
};

export type LiveTableSnapshot = {
  readonly tableId: string;
  readonly name: string;
  readonly fields: ReadonlyArray<{
    readonly fieldId: string;
    readonly name: string;
    readonly type: string;
    readonly choices?: ReadonlyArray<string>;
  }>;
};

export type ReconcileLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type PlanActionKind =
  | 'create'
  | 'update'
  | 'rename'
  | 'breaking'
  | 'preserve'
  | 'conflict'
  | 'noop';

export type PlannedChangeItem = {
  readonly level: ReconcileLevel;
  readonly action: PlanActionKind;
  readonly target: string;
  readonly summary: string;
  readonly entityName?: string;
  readonly fieldName?: string;
  readonly previousName?: string;
  readonly detail?: unknown;
};

export type DomainReconcilePlan = {
  readonly items: ReadonlyArray<PlannedChangeItem>;
  readonly hasBreaking: boolean;
  readonly hasConflicts: boolean;
};

export type ParamRef<T = unknown> = {
  readonly _kind: 'ParamRef';
  readonly name: string;
  readonly optional: boolean;
  readonly _type?: T;
};

export type RelaxedFieldLiteral<T> = [Exclude<T, undefined>] extends [number] ? number : T;

export type FieldCompareValue<T> =
  | RelaxedFieldLiteral<T>
  | FieldRef<T>
  | FormulaExpr<T>
  | ([Exclude<T, undefined>] extends [number] ? FormulaExpr<number> : never)
  | ParamRef<T>
  | ParamRef<T | undefined>
  | WorkflowFactRefIR
  | AuthorityMeTokenIR
  | AuthActorValueRefIR;

export type FieldRef<T = unknown> = {
  readonly __entity: string;
  readonly __field: string;
  readonly __relation?: string;
  readonly __inverseSourceEntity?: string;
  readonly __inverseLinkField?: string;
  readonly __phantom?: T;
  eq(value: FieldCompareValue<T>): QueryPredicateIR;
  neq(value: FieldCompareValue<T>): QueryPredicateIR;
  gt(value: FieldCompareValue<T>): QueryPredicateIR;
  gte(value: FieldCompareValue<T>): QueryPredicateIR;
  lt(value: FieldCompareValue<T>): QueryPredicateIR;
  lte(value: FieldCompareValue<T>): QueryPredicateIR;
  contains(
    value:
      | string
      | ParamRef<string>
      | ParamRef<string | undefined>
      | WorkflowFactRefIR
      | AuthorityMeTokenIR
      | AuthActorValueRefIR
  ): QueryPredicateIR;
  doesNotContain(
    value:
      | string
      | ParamRef<string>
      | ParamRef<string | undefined>
      | WorkflowFactRefIR
      | AuthorityMeTokenIR
      | AuthActorValueRefIR
  ): QueryPredicateIR;
  in(values: ReadonlyArray<RelaxedFieldLiteral<T>>): QueryPredicateIR;
  notIn(values: ReadonlyArray<RelaxedFieldLiteral<T>>): QueryPredicateIR;
  isEmpty(): QueryPredicateIR;
  isNotEmpty(): QueryPredicateIR;
  eqParam(paramName: string, optional?: boolean): QueryPredicateIR;
  neqParam(paramName: string, optional?: boolean): QueryPredicateIR;
  containsParam(paramName: string, optional?: boolean): QueryPredicateIR;
  doesNotContainParam(paramName: string, optional?: boolean): QueryPredicateIR;
  gteParam(paramName: string, optional?: boolean): QueryPredicateIR;
  lteParam(paramName: string, optional?: boolean): QueryPredicateIR;
  add(
    this: [Extract<T, number>] extends [never] ? never : FieldRef<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  sub(
    this: [Extract<T, number>] extends [never] ? never : FieldRef<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  mul(
    this: [Extract<T, number>] extends [never] ? never : FieldRef<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  div(
    this: [Extract<T, number>] extends [never] ? never : FieldRef<T>,
    other: NumericOperand
  ): FormulaExpr<number>;
  sum(opts?: MetricFilterOptions): {
    readonly alias?: string;
    readonly func: 'sum';
    readonly field: string;
    readonly relation?: string;
    readonly entity?: string;
    readonly filter?: ReadonlyArray<QueryPredicateIR>;
  };
  avg(opts?: MetricFilterOptions): {
    readonly alias?: string;
    readonly func: 'average';
    readonly field: string;
    readonly relation?: string;
    readonly entity?: string;
    readonly filter?: ReadonlyArray<QueryPredicateIR>;
  };
  average(opts?: MetricFilterOptions): {
    readonly alias?: string;
    readonly func: 'average';
    readonly field: string;
    readonly relation?: string;
    readonly entity?: string;
    readonly filter?: ReadonlyArray<QueryPredicateIR>;
  };
  min(opts?: MetricFilterOptions): {
    readonly alias?: string;
    readonly func: 'min';
    readonly field: string;
    readonly relation?: string;
    readonly entity?: string;
    readonly filter?: ReadonlyArray<QueryPredicateIR>;
    readonly _valueType?: T;
  };
  max(opts?: MetricFilterOptions): {
    readonly alias?: string;
    readonly func: 'max';
    readonly field: string;
    readonly relation?: string;
    readonly entity?: string;
    readonly filter?: ReadonlyArray<QueryPredicateIR>;
    readonly _valueType?: T;
  };
  count(opts?: MetricFilterOptions): {
    readonly alias?: string;
    readonly func: 'count';
    readonly field: string;
    readonly relation?: string;
    readonly entity?: string;
    readonly filter?: ReadonlyArray<QueryPredicateIR>;
  };
};

export type BuiltinCommandRejectTag =
  | 'Unauthorized'
  | 'Forbidden'
  | 'NotFound'
  | 'ValidationError'
  | 'InvalidTransition'
  | 'InvariantViolation'
  | 'GuardRejected'
  | 'Conflict'
  | 'UniqueViolation'
  | 'NotNullViolation'
  | 'QuotaExceeded'
  | 'RateLimited'
  | 'Timeout'
  | 'ServiceUnavailable';

export type ErrorClass<out E extends Cause.YieldableError | Error = Cause.YieldableError | Error> =
  {
    readonly name: string;
    readonly _tag?: string;
    readonly rejectionMeta?: RejectionMeta;
    new (...args: never): E;
  };

export type ErrorClassInstance<C> = C extends { new (...args: never): infer E }
  ? E
  : C extends ErrorClass<infer E>
    ? E
    : never;

export type ErrorClassTag<C> = C extends { readonly _tag: infer Tag extends string }
  ? Tag
  : ErrorClassInstance<C> extends { readonly _tag: infer Tag extends string }
    ? Tag
    : C extends { readonly name: infer Name extends string }
      ? Name
      : string;

export type ExtractRejectTags<
  TRejects extends ReadonlyArray<ErrorClass> | undefined,
  TExtra extends string = never,
> =
  | BuiltinCommandRejectTag
  | TExtra
  | ([TRejects] extends [ReadonlyArray<ErrorClass>] ? ErrorClassTag<TRejects[number]> : never);

export type EventDefLike<Name extends string = string, TPayload = Record<string, unknown>> = {
  readonly _kind: 'Event';
  readonly name: Name;
  readonly payloadSchema?: Schema.Decoder<TPayload>;
  readonly _payload?: TPayload;
};

export type EventPayloadFor<Events extends EventDefLike, EvOrName> =
  EvOrName extends EventDefLike<string, infer P>
    ? P
    : EvOrName extends string
      ? Extract<Events, { readonly name: EvOrName }> extends EventDefLike<string, infer P>
        ? P
        : Record<string, unknown>
      : Record<string, unknown>;

export type EntityLike<
  F extends Record<string, Schema.Top> = Record<string, Schema.Top>,
  Name extends string = string,
> = {
  readonly _kind: 'Entity';
  readonly name: Name;
  readonly fields: F;
  readonly id?: Schema.Top;
  readonly idSchema?: Schema.Top;
};

export type EntityRecordId<
  F extends Record<string, Schema.Top>,
  Name extends string = string,
> = 'id' extends keyof F
  ? Schema.Schema.Type<F['id']> extends Brand.Brand<string>
    ? Schema.Schema.Type<F['id']>
    : string & Brand.Brand<EntityIdBrandName<Name>>
  : string & Brand.Brand<EntityIdBrandName<Name>>;

export type EntityRecordType<
  F extends Record<string, Schema.Top>,
  Name extends string = string,
> = Omit<{ readonly [K in keyof F & string]: Schema.Schema.Type<F[K]> }, 'id'> & {
  readonly id: EntityRecordId<F, Name>;
};

export type EntityPatchValue<T> = [Extract<T, Date>] extends [never] ? T : T | string;

export type EntityPatchType<F extends Record<string, Schema.Top>> = {
  readonly [K in keyof F & string]?: EntityPatchValue<Schema.Schema.Type<F[K]>>;
};

export type TypedCommandEmitFn<
  TEvents extends ReadonlyArray<EventDefLike> | undefined = undefined,
> = [TEvents] extends [undefined]
  ? (event: string | EventDefLike, payload: Record<string, unknown>) => Effect.Effect<void, never>
  : TEvents extends ReadonlyArray<EventDefLike>
    ? [TEvents['length']] extends [0]
      ? (event: never, payload: never) => Effect.Effect<void, never>
      : <EvOrName extends TEvents[number] | TEvents[number]['name']>(
          event: EvOrName,
          payload: EventPayloadFor<TEvents[number], EvOrName>
        ) => Effect.Effect<void, never>
    : (
        event: string | EventDefLike,
        payload: Record<string, unknown>
      ) => Effect.Effect<void, never>;

export type TypedCommandDecideContext<
  TEntity extends EntityLike = EntityLike,
  TEvents extends ReadonlyArray<EventDefLike> | undefined = undefined,
> = {
  readonly target?: TEntity;
  readonly actor: DomainActor;
  readonly hasRole: (roleOrRoles: ActorRoleCheckInput) => boolean;
  readonly now: () => Effect.Effect<Date, never>;
  readonly load: {
    <E extends EntityLike>(
      entity: E,
      id: EntityId<E>
    ): Effect.Effect<EntityRecordType<E['fields'], E['name']> | undefined, DomainRepoError>;
    <T = Record<string, unknown>>(
      entityName: string,
      id: string
    ): Effect.Effect<T | undefined, DomainRepoError>;
  };
  readonly loadRecord: <E extends EntityLike>(
    entity: E,
    id: EntityId<E>
  ) => Effect.Effect<EntityRecordType<E['fields'], E['name']> | undefined, DomainRepoError>;
  readonly insert: {
    <E extends EntityLike>(
      entity: E,
      record: EntityPatchType<E['fields']> & Record<string, unknown>
    ): Effect.Effect<EntityRecordType<E['fields'], E['name']>, DomainRepoError>;
    (
      entityName: string,
      record: Record<string, unknown>
    ): Effect.Effect<Record<string, unknown>, DomainRepoError>;
  };
  readonly patch: {
    <E extends EntityLike>(
      entity: E,
      id: EntityId<E>,
      patch: EntityPatchType<E['fields']>
    ): Effect.Effect<EntityRecordType<E['fields'], E['name']>, DomainRepoError>;
    (
      entityName: string,
      id: string,
      patch: Record<string, unknown>
    ): Effect.Effect<Record<string, unknown>, DomainRepoError>;
  };
  readonly patchRecord: <E extends EntityLike>(
    entity: E,
    id: EntityId<E>,
    patch: EntityPatchType<E['fields']>
  ) => Effect.Effect<EntityRecordType<E['fields'], E['name']>, DomainRepoError>;
  readonly remove: {
    <E extends EntityLike>(entity: E, id: EntityId<E>): Effect.Effect<void, DomainRepoError>;
    (entityName: string, id: string): Effect.Effect<void, DomainRepoError>;
  };
  readonly emit: TypedCommandEmitFn<TEvents>;
};

export type CommandDecideContext = TypedCommandDecideContext;
