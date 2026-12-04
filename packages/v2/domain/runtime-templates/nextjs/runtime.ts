/**
 * Generated-app runtime foundation for Teable domain packages (`effect@4.1.5`).
 *
 * Pure Effect Schema + Context.Service + Layer + ManagedRuntime implementation:
 * zero `interface` declarations, zero `as` assertions (except `as const`),
 * zero plain `Error` subclasses, and zero mutable module-level singletons.
 */

import {
  sendDomainEmailFromEnv,
  readDomainRuntimeEnv,
  type DomainEmailSendOpts,
  type DomainEmailSendResult,
} from '../../src/shared/email';
export {
  emailIntegrationArguments,
  emailSendResult,
  sendDomainEmailFromEnv,
  type DomainEmailSendOpts,
  type DomainEmailSendResult,
} from '../../src/shared/email';
import {
  evaluateWorkflowConditions,
  resolveWorkflowValue,
  resolveWorkflowBody,
  resolveWorkflowKeyValueMap,
  isAppReactiveTrigger,
  workflowEmailOptions,
  runCompiledWorkflowScript,
  type WorkflowScriptRegistry,
  type WorkflowEvalState,
  type WorkflowStepIR,
  type WorkflowConditionClauseIR,
  type QueryPredicateIR,
} from '../../src/shared/workflow';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as ManagedRuntime from 'effect/ManagedRuntime';
import * as Option from 'effect/Option';
import * as PubSub from 'effect/PubSub';
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import {
  evaluateDomainAuthz,
  isPlatformAuthDisabled,
  matchesAuthzRecordScope,
  matchesFilterOperator,
} from '../../src/shared/authz-eval';
import {
  DomainAccessError,
  DomainOperationError,
  DomainValidationError,
  digestTeableError,
  domainErrorHttpStatus,
  toNormalizedDomainErrorPayload,
  type DomainRuntimeError,
  type DomainTaggedFailure,
} from '../../src/shared/errors';
import {
  AttachmentFieldSpecSchema,
  AttachmentIdSchema,
  AuthGuardMetaSchema,
  AuthzConditionMetaSchema,
  AuthzPolicyMetaSchema,
  AuthzPredicateMetaSchema,
  AuthzRuleMetaSchema,
  BaseIdSchema,
  CommandIdSchema,
  DomainAttachmentInputSchema,
  DomainAttachmentItemSchema,
  DomainAttachmentUploadMetaSchema,
  DomainCommandReceiptSchema,
  DomainErrorCategorySchema,
  DomainSessionSchema,
  DomainTraceEventSchema,
  DomainTraceKindSchema,
  EmailSchema,
  EntityNameSchema,
  FieldIdSchema,
  IdentityIdSchema,
  IsoDateTimeSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  NormalizedDomainErrorPayloadSchema,
  PositiveIntSchema,
  PrincipalIdSchema,
  RecordIdSchema,
  ResolvedAuthzRecordScopeSchema,
  RoleNameSchema,
  SessionIdSchema,
  SpaceIdSchema,
  TableIdSchema,
  UserIdSchema,
  decodeAttachmentId,
  decodeBaseId,
  decodeCommandId,
  decodeDomainSession,
  decodeDomainSessionEffect,
  decodeDomainSessionOption,
  decodeEmail,
  decodeEntityName,
  decodeFieldId,
  decodeIdentityId,
  decodeIsoDateTime,
  decodePrincipalId,
  decodeRecordId,
  decodeRoleName,
  decodeSessionId,
  decodeSpaceId,
  decodeTableId,
  decodeUserId,
  isPlainRecord,
  makeDomainSession,
  toNonNegativeAmount,
  toNonNegativeInt,
  type AttachmentFieldSpec,
  type AttachmentId,
  type AuthGuardMeta,
  type AuthzConditionMeta,
  type AuthzPolicyMeta,
  type AuthzPredicateMeta,
  type AuthzRuleMeta,
  type BaseId,
  type CommandId,
  type DomainActionResult,
  type DomainAttachmentInput,
  type DomainAttachmentItem,
  type DomainAttachmentUploadBytes,
  type DomainAttachmentUploadInput,
  type DomainAttachmentUploadMeta,
  type DomainCommandOutput,
  type DomainCommandReceipt,
  type DomainCommandReceiptBase,
  type DomainErrorCategory,
  type DomainEventBus,
  type DomainEventChannel,
  type DomainEventListener,
  type DomainEventMap,
  type DomainObserver,
  type DomainRecord,
  type DomainSession,
  type DomainTraceEvent,
  type DomainTraceKind,
  type Email,
  type EntityName,
  type EvaluatedAuthzResult,
  type EvaluatedAuthzScopeEntry,
  type EvaluatedAuthzScopePredicate,
  type FieldId,
  type IdentityId,
  type IsoDateTime,
  type NonNegativeAmount,
  type NonNegativeInt,
  type NormalizedDomainErrorPayload,
  type NormalizedDomainErrorPayloadBase,
  type PositiveInt,
  type PrincipalId,
  type RecordId,
  type ResolvedAuthzRecordScope,
  type RoleName,
  type SessionId,
  type SpaceId,
  type TableId,
  type UserId,
} from '../../src/shared/primitives';

export {
  AttachmentFieldSpecSchema,
  AttachmentIdSchema,
  AuthGuardMetaSchema,
  AuthzConditionMetaSchema,
  AuthzPolicyMetaSchema,
  AuthzPredicateMetaSchema,
  AuthzRuleMetaSchema,
  BaseIdSchema,
  CommandIdSchema,
  DomainAccessError,
  DomainAttachmentInputSchema,
  DomainAttachmentItemSchema,
  DomainAttachmentUploadMetaSchema,
  DomainCommandReceiptSchema,
  DomainErrorCategorySchema,
  DomainOperationError,
  DomainSessionSchema,
  DomainTraceEventSchema,
  DomainTraceKindSchema,
  DomainValidationError,
  EmailSchema,
  EntityNameSchema,
  FieldIdSchema,
  IdentityIdSchema,
  IsoDateTimeSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  NormalizedDomainErrorPayloadSchema,
  PositiveIntSchema,
  PrincipalIdSchema,
  RecordIdSchema,
  ResolvedAuthzRecordScopeSchema,
  RoleNameSchema,
  SessionIdSchema,
  SpaceIdSchema,
  TableIdSchema,
  UserIdSchema,
  decodeAttachmentId,
  decodeBaseId,
  decodeCommandId,
  decodeDomainSession,
  decodeDomainSessionEffect,
  decodeDomainSessionOption,
  decodeEmail,
  decodeEntityName,
  decodeFieldId,
  decodeIdentityId,
  decodeIsoDateTime,
  decodePrincipalId,
  decodeRecordId,
  decodeRoleName,
  decodeSessionId,
  decodeSpaceId,
  decodeTableId,
  decodeUserId,
  domainErrorHttpStatus,
  evaluateDomainAuthz,
  isPlatformAuthDisabled,
  makeDomainSession,
  matchesAuthzRecordScope,
  toNonNegativeAmount,
  toNonNegativeInt,
  type AttachmentFieldSpec,
  type AttachmentId,
  type AuthGuardMeta,
  type AuthzConditionMeta,
  type AuthzPolicyMeta,
  type AuthzPredicateMeta,
  type AuthzRuleMeta,
  type BaseId,
  type CommandId,
  type DomainActionResult,
  type DomainAttachmentInput,
  type DomainAttachmentItem,
  type DomainAttachmentUploadBytes,
  type DomainAttachmentUploadInput,
  type DomainAttachmentUploadMeta,
  type DomainCommandOutput,
  type DomainCommandReceipt,
  type DomainCommandReceiptBase,
  type DomainErrorCategory,
  type DomainEventBus,
  type DomainEventChannel,
  type DomainEventListener,
  type DomainEventMap,
  type DomainObserver,
  type DomainRecord,
  type DomainRuntimeError,
  type DomainSession,
  type DomainTaggedFailure,
  type DomainTraceEvent,
  type DomainTraceKind,
  type Email,
  type EntityName,
  type EvaluatedAuthzResult,
  type EvaluatedAuthzScopeEntry,
  type EvaluatedAuthzScopePredicate,
  type FieldId,
  type IdentityId,
  type IsoDateTime,
  type NonNegativeAmount,
  type NonNegativeInt,
  type NormalizedDomainErrorPayload,
  type NormalizedDomainErrorPayloadBase,
  type PositiveInt,
  type PrincipalId,
  type RecordId,
  type ResolvedAuthzRecordScope,
  type RoleName,
  type SessionId,
  type SpaceId,
  type TableId,
  type UserId,
};

// ---------------------------------------------------------------------------
// 1. Effect Context.Service Definitions & Layers
// ---------------------------------------------------------------------------

export type DomainEntityListOptions = {
  readonly take?: number;
  readonly limit?: number;
  readonly offset?: number;
  readonly sort?: readonly { readonly field: string; readonly order: 'asc' | 'desc' }[];
  readonly where?: readonly QueryPredicateIR[];
  readonly conjunction?: 'and' | 'or';
};

export type DomainRepositoryShape = {
  readonly createEntityRecord?: (
    entityName: string,
    fields: DomainRecord
  ) => Effect.Effect<DomainRecord, DomainRuntimeError>;
  readonly updateEntityRecord?: (
    entityName: string,
    id: string,
    fields: DomainRecord
  ) => Effect.Effect<DomainRecord, DomainRuntimeError>;
  readonly deleteEntityRecord?: (
    entityName: string,
    id: string
  ) => Effect.Effect<void, DomainRuntimeError>;
  readonly executeQuery: (
    queryName: string,
    params?: Readonly<Record<string, unknown>>,
    actor?: DomainSession | null
  ) => Effect.Effect<ReadonlyArray<DomainRecord>, DomainRuntimeError>;
  readonly executeCommand: (
    commandName: string,
    input: Readonly<Record<string, unknown>>,
    actor: DomainSession | null
  ) => Effect.Effect<DomainCommandOutput, DomainRuntimeError>;
  readonly uploadAttachment?: (
    input: DomainAttachmentUploadInput
  ) => Effect.Effect<DomainAttachmentItem, DomainRuntimeError>;
  readonly listEntityRecords?: (
    entityName: string,
    options?: DomainEntityListOptions
  ) => Effect.Effect<ReadonlyArray<DomainRecord>, DomainRuntimeError>;
  readonly getEntityRecord?: (
    entityName: string,
    id: string
  ) => Effect.Effect<DomainRecord | undefined, DomainRuntimeError>;
};

export class DomainRepositoryService extends Context.Service<
  DomainRepositoryService,
  DomainRepositoryShape
>()('@teable/domain-runtime/Repository') {}

export type DomainAuthShape = {
  readonly resolveSession: () => Effect.Effect<DomainSession | null, DomainAccessError>;
  readonly resolveSessionToken: () => Effect.Effect<string | undefined, never>;
  readonly isCustomResolver?: boolean;
};

export class DomainAuthService extends Context.Service<DomainAuthService, DomainAuthShape>()(
  '@teable/domain-runtime/Auth'
) {}

export type DomainEventBusShape = {
  readonly publish: (
    channel: DomainEventChannel,
    payload: DomainRecord
  ) => Effect.Effect<void, never>;
  readonly subscribe: (
    channel: DomainEventChannel,
    listener: DomainEventListener
  ) => Effect.Effect<() => Effect.Effect<void, never>, never>;
  readonly subscribePubSub: (
    channel: DomainEventChannel
  ) => Effect.Effect<PubSub.Subscription<DomainRecord>, never, Scope.Scope>;
};

export class DomainEventBusService extends Context.Service<
  DomainEventBusService,
  DomainEventBusShape
>()('@teable/domain-runtime/EventBus') {}

export type DomainObserverShape = {
  readonly register: (
    observer: DomainObserver
  ) => Effect.Effect<() => Effect.Effect<void, never>, never>;
  readonly clear: () => Effect.Effect<void, never>;
  readonly emit: (event: DomainTraceEvent) => Effect.Effect<void, never>;
  readonly listEvents: () => Effect.Effect<ReadonlyArray<DomainTraceEvent>, never>;
};

export class DomainObserverService extends Context.Service<
  DomainObserverService,
  DomainObserverShape
>()('@teable/domain-runtime/Observer') {}

export type DomainModelHookResult = {
  readonly handled: boolean;
  readonly data?: DomainCommandOutput;
  readonly events?: ReadonlyArray<{
    readonly channel: DomainEventChannel;
    readonly payload: DomainRecord;
  }>;
};

export type DomainModelHooksShape = {
  readonly runCommand?: (params: {
    readonly commandName: string;
    readonly input: DomainRecord;
    readonly actor: DomainSession | null;
    readonly repository: DomainRepositoryShape;
    readonly eventBus: DomainEventBusShape;
  }) => Effect.Effect<DomainModelHookResult, DomainRuntimeError>;
  readonly beforeCommand?: (params: {
    readonly commandName: string;
    readonly input: DomainRecord;
    readonly actor: DomainSession | null;
    readonly repository: DomainRepositoryShape;
  }) => Effect.Effect<void, DomainRuntimeError>;
  readonly loadPreviousRecord?: (
    commandName: string,
    input: DomainRecord,
    repo: DomainRepositoryShape
  ) => Effect.Effect<DomainRecord | undefined, DomainRuntimeError>;
  readonly afterCommand?: (params: {
    readonly previous?: DomainRecord;
    readonly commandName: string;
    readonly input: DomainRecord;
    readonly data: DomainCommandOutput;
    readonly actor: DomainSession | null;
    readonly repository: DomainRepositoryShape;
    readonly eventBus: DomainEventBusShape;
  }) => Effect.Effect<void, DomainRuntimeError>;
  readonly checkInvariants?: (params: {
    readonly entityName: string;
    readonly candidate: DomainRecord;
    readonly actor: DomainSession | null;
    readonly repository: DomainRepositoryShape;
  }) => Effect.Effect<void, DomainRuntimeError>;
  readonly runQuery?: (params: {
    readonly queryName: string;
    readonly params?: DomainRecord;
    readonly actor: DomainSession | null;
    readonly repository: DomainRepositoryShape;
  }) => Effect.Effect<
    { readonly handled: boolean; readonly rows?: ReadonlyArray<DomainRecord> },
    DomainRuntimeError
  >;
  readonly runSaga?: (params: {
    readonly sagaName: string;
    readonly input: DomainRecord;
    readonly actor: DomainSession | null;
    readonly repository: DomainRepositoryShape;
    readonly eventBus: DomainEventBusShape;
  }) => Effect.Effect<DomainSagaExecutionResult | DomainCommandOutput, DomainRuntimeError>;
};

export const DomainSagaStepReceiptSchema = Schema.Struct({
  step: Schema.NonEmptyString,
  result: Schema.Unknown,
  durationMs: NonNegativeAmountSchema,
});
export type DomainSagaStepReceiptBase = Schema.Schema.Type<typeof DomainSagaStepReceiptSchema>;
export type DomainSagaStepReceipt<TResult = unknown> = Omit<DomainSagaStepReceiptBase, 'result'> & {
  readonly result: TResult;
};

export const DomainSagaCompensationErrorSchema = Schema.Struct({
  step: Schema.NonEmptyString,
  errorTag: Schema.String,
  errorMessage: Schema.String,
});
export type DomainSagaCompensationError = Schema.Schema.Type<
  typeof DomainSagaCompensationErrorSchema
>;

export type DomainSagaSuccessResult<TOutput = DomainCommandOutput> = {
  readonly ok: true;
  readonly output: TOutput;
  readonly completedSteps: ReadonlyArray<string>;
  readonly receipts: ReadonlyArray<DomainSagaStepReceipt>;
};

export type DomainSagaFailureResult = {
  readonly ok: false;
  readonly failedStep: string;
  readonly errorTag: string;
  readonly errorMessage: string;
  readonly completedSteps: ReadonlyArray<string>;
  readonly compensatedSteps: ReadonlyArray<string>;
  readonly compensationErrors: ReadonlyArray<DomainSagaCompensationError>;
};

export type DomainSagaExecutionResult<TOutput = DomainCommandOutput> =
  | DomainSagaSuccessResult<TOutput>
  | DomainSagaFailureResult;

export function isDomainSagaExecutionResult(value: unknown): value is DomainSagaExecutionResult {
  if (!isPlainRecord(value) || typeof value['ok'] !== 'boolean') {
    return false;
  }
  if (value['ok'] === true) {
    return Array.isArray(value['completedSteps']) && Array.isArray(value['receipts']);
  }
  return (
    typeof value['failedStep'] === 'string' &&
    typeof value['errorTag'] === 'string' &&
    typeof value['errorMessage'] === 'string' &&
    Array.isArray(value['completedSteps']) &&
    Array.isArray(value['compensatedSteps']) &&
    Array.isArray(value['compensationErrors'])
  );
}

export type DomainSagaHandlerContext<TInput = DomainRecord> = {
  readonly sagaName: string;
  readonly input: TInput;
  readonly actor: DomainSession | null;
  readonly repository: DomainRepositoryShape;
  readonly eventBus: DomainEventBusShape;
};

export type DomainSagaStepDef<
  TInput = DomainRecord,
  TResult = unknown,
  TState extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TCtx = DomainSagaHandlerContext<TInput>,
  E = DomainRuntimeError,
  R = never,
> = {
  readonly name: string;
  readonly execute: (ctx: TCtx, input: TInput, state: TState) => Effect.Effect<TResult, E, R>;
  readonly compensate?: (
    ctx: TCtx,
    stepResult: TResult,
    input: TInput,
    state: TState
  ) => Effect.Effect<void, E, R>;
};

export type DomainSagaHandler<TInput = DomainRecord, TOutput = DomainCommandOutput> = (
  ctx: DomainSagaHandlerContext<TInput>
) => Effect.Effect<DomainSagaExecutionResult<TOutput> | TOutput, DomainRuntimeError>;

export type DomainSagaRegistry = Readonly<Record<string, DomainSagaHandler>>;

export class DomainModelHooksService extends Context.Service<
  DomainModelHooksService,
  DomainModelHooksShape
>()('@teable/domain-runtime/ModelHooks') {}

export type DomainAppServices =
  | DomainRepositoryService
  | DomainAuthService
  | DomainEventBusService
  | DomainObserverService;

export type DomainPromiseRepositoryAdapter = {
  readonly createEntityRecord?: (entityName: string, fields: DomainRecord) => Promise<DomainRecord>;
  readonly updateEntityRecord?: (
    entityName: string,
    id: string,
    fields: DomainRecord
  ) => Promise<DomainRecord>;
  readonly deleteEntityRecord?: (entityName: string, id: string) => Promise<void>;
  readonly getSession: () => Promise<DomainSession | null>;
  readonly getSessionToken?: () => Promise<string | undefined>;
  readonly executeQuery: (
    queryName: string,
    params?: Readonly<Record<string, unknown>>,
    actor?: DomainSession | null
  ) => Promise<ReadonlyArray<DomainRecord>>;
  readonly executeCommand: (
    commandName: string,
    input: Readonly<Record<string, unknown>>,
    actor: DomainSession | null
  ) => Promise<DomainCommandOutput>;
  readonly uploadAttachment?: (input: DomainAttachmentUploadInput) => Promise<DomainAttachmentItem>;
  readonly listEntityRecords?: (
    entityName: string,
    options?: DomainEntityListOptions
  ) => Promise<ReadonlyArray<DomainRecord>>;
  readonly getEntityRecord?: (entityName: string, id: string) => Promise<DomainRecord | undefined>;
};

export type DomainServerBridge = DomainPromiseRepositoryAdapter;
export type IDomainServerBridge = DomainPromiseRepositoryAdapter;

export type DomainAuthAdapter =
  | DomainAuthShape
  | {
      readonly getSession: () => Promise<DomainSession | null>;
      readonly getSessionToken?: () => Promise<string | undefined>;
      readonly isCustomResolver?: boolean;
    };

// ---------------------------------------------------------------------------
// 2. Runtime Error & Adapter Type Guards
// ---------------------------------------------------------------------------

export function normalizeDomainError(
  error: unknown,
  fallbackTag = 'DomainError'
): NormalizedDomainErrorPayload {
  return toNormalizedDomainErrorPayload(digestTeableError(error, { fallbackTag }));
}

function toRuntimeError(err: unknown): DomainRuntimeError {
  if (
    err instanceof DomainAccessError ||
    err instanceof DomainValidationError ||
    err instanceof DomainOperationError
  ) {
    return err;
  }
  const normalized = normalizeDomainError(err, 'DomainError');
  return new DomainOperationError({
    tag: normalized._tag,
    message: normalized.message,
    code: normalized.code,
    category: normalized.category,
    httpStatus: normalized.httpStatus,
    retryable: normalized.retryable,
    sourceCode: normalized.sourceCode,
    feature: normalized.feature,
    limit: normalized.limit,
    current: normalized.current,
    field: normalized.field,
    fieldId: normalized.fieldId,
    fieldType: normalized.fieldType,
    suggestion: normalized.suggestion,
  });
}

function isDomainAuthShape(value: unknown): value is DomainAuthShape {
  return (
    isPlainRecord(value) &&
    typeof value['resolveSession'] === 'function' &&
    typeof value['resolveSessionToken'] === 'function'
  );
}

function isManagedRuntimeCandidate(value: unknown): value is {
  readonly runPromise: <A, E, R>(eff: Effect.Effect<A, E, R>) => Promise<A>;
  readonly runPromiseExit: <A, E, R>(eff: Effect.Effect<A, E, R>) => Promise<unknown>;
} {
  return (
    isPlainRecord(value) &&
    typeof value['runPromise'] === 'function' &&
    typeof value['runPromiseExit'] === 'function'
  );
}

// ---------------------------------------------------------------------------
// 3. Layer Builders & ManagedRuntime Factory
// ---------------------------------------------------------------------------

export function makePromiseDomainRepositoryLayer(
  adapter: DomainPromiseRepositoryAdapter
): Layer.Layer<DomainRepositoryService> {
  const { createEntityRecord, updateEntityRecord, deleteEntityRecord } = adapter;
  return Layer.succeed(DomainRepositoryService, {
    createEntityRecord: createEntityRecord
      ? (entityName: string, fields: DomainRecord) =>
          Effect.tryPromise({
            try: () => createEntityRecord.call(adapter, entityName, fields),
            catch: toRuntimeError,
          })
      : undefined,
    updateEntityRecord: updateEntityRecord
      ? (entityName: string, id: string, fields: DomainRecord) =>
          Effect.tryPromise({
            try: () => updateEntityRecord.call(adapter, entityName, id, fields),
            catch: toRuntimeError,
          })
      : undefined,
    deleteEntityRecord: deleteEntityRecord
      ? (entityName: string, id: string) =>
          Effect.tryPromise({
            try: () => deleteEntityRecord.call(adapter, entityName, id),
            catch: toRuntimeError,
          })
      : undefined,
    executeQuery: (
      queryName: string,
      params?: Readonly<Record<string, unknown>>,
      actor?: DomainSession | null
    ) =>
      Effect.tryPromise({
        try: () => adapter.executeQuery(queryName, params, actor),
        catch: toRuntimeError,
      }),
    executeCommand: (
      commandName: string,
      input: Readonly<Record<string, unknown>>,
      actor: DomainSession | null
    ) =>
      Effect.tryPromise({
        try: () => adapter.executeCommand(commandName, input, actor),
        catch: toRuntimeError,
      }),
    uploadAttachment: adapter.uploadAttachment
      ? (input: DomainAttachmentUploadInput) => {
          const uploadFn = adapter.uploadAttachment;
          return Effect.tryPromise({
            try: () =>
              uploadFn
                ? uploadFn(input)
                : Promise.reject(
                    new DomainOperationError({
                      tag: 'UnsupportedOperation',
                      message: 'Repository uploadAttachment is not configured',
                      httpStatus: 501,
                    })
                  ),
            catch: toRuntimeError,
          });
        }
      : undefined,
    listEntityRecords: adapter.listEntityRecords
      ? (entityName: string, options?: DomainEntityListOptions) => {
          const listFn = adapter.listEntityRecords;
          return Effect.tryPromise({
            try: () => (listFn ? listFn(entityName, options) : Promise.resolve([])),
            catch: toRuntimeError,
          });
        }
      : undefined,
    getEntityRecord: adapter.getEntityRecord
      ? (entityName: string, id: string) => {
          const getFn = adapter.getEntityRecord;
          return Effect.tryPromise({
            try: () => (getFn ? getFn(entityName, id) : Promise.resolve(undefined)),
            catch: toRuntimeError,
          });
        }
      : undefined,
  });
}

export function makeDomainAuthLayer(adapter: DomainAuthAdapter): Layer.Layer<DomainAuthService> {
  if (isDomainAuthShape(adapter)) {
    return Layer.succeed(DomainAuthService, adapter);
  }
  return Layer.succeed(DomainAuthService, {
    isCustomResolver: adapter.isCustomResolver,
    resolveSession: () =>
      Effect.tryPromise({
        try: () => adapter.getSession(),
        catch: (err) =>
          err instanceof DomainAccessError
            ? err
            : new DomainAccessError(
                'Unauthorized',
                err instanceof Error ? err.message : 'Session resolution failed'
              ),
      }),
    resolveSessionToken: () =>
      Effect.tryPromise({
        try: () =>
          adapter.getSessionToken ? adapter.getSessionToken() : Promise.resolve(undefined),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(undefined))),
  });
}

export function makeStaticDomainAuthLayer(
  session: DomainSession | null,
  sessionToken?: string
): Layer.Layer<DomainAuthService> {
  return Layer.succeed(DomainAuthService, {
    resolveSession: () => Effect.succeed(session),
    resolveSessionToken: () => Effect.succeed(sessionToken),
    isCustomResolver: session !== null,
  });
}

export const AnonymousDomainAuthLayer: Layer.Layer<DomainAuthService> = Layer.succeed(
  DomainAuthService,
  {
    resolveSession: () => Effect.succeed(null),
    resolveSessionToken: () => Effect.succeed(undefined),
    isCustomResolver: false,
  }
);

export function createInProcessEventBus(): DomainEventBus {
  const channels = new Map<DomainEventChannel, Set<DomainEventListener>>();
  return {
    publish(channel: DomainEventChannel, payload: DomainRecord): void {
      const listeners = channels.get(channel);
      if (!listeners || listeners.size === 0) return;
      for (const listener of listeners) {
        try {
          listener(payload);
        } catch {
          // Listener isolation
        }
      }
    },
    subscribe(channel: DomainEventChannel, listener: DomainEventListener): () => void {
      let listeners = channels.get(channel);
      if (!listeners) {
        listeners = new Set();
        channels.set(channel, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = channels.get(channel);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          channels.delete(channel);
        }
      };
    },
  };
}

export function makeInMemoryDomainEventBusLayer(): Layer.Layer<DomainEventBusService> {
  return Layer.effect(
    DomainEventBusService,
    Effect.gen(function* () {
      const listenersRef = yield* Ref.make(new Map<DomainEventChannel, Set<DomainEventListener>>());
      const pubsubsRef = yield* Ref.make(
        new Map<DomainEventChannel, PubSub.PubSub<DomainRecord>>()
      );

      const getOrCreatePubSub = (
        channel: DomainEventChannel
      ): Effect.Effect<PubSub.PubSub<DomainRecord>, never> =>
        Effect.gen(function* () {
          const map = yield* Ref.get(pubsubsRef);
          const existing = map.get(channel);
          if (existing) return existing;
          const created = yield* PubSub.unbounded<DomainRecord>();
          yield* Ref.update(pubsubsRef, (prev) => {
            const next = new Map(prev);
            next.set(channel, created);
            return next;
          });
          return created;
        });

      return {
        publish: (channel, payload) =>
          Effect.gen(function* () {
            const listenersMap = yield* Ref.get(listenersRef);
            const set = listenersMap.get(channel);
            if (set && set.size > 0) {
              for (const listener of set) {
                try {
                  listener(payload);
                } catch {
                  // Listener isolation
                }
              }
            }
            const pubsubsMap = yield* Ref.get(pubsubsRef);
            const pubsub = pubsubsMap.get(channel);
            if (pubsub) {
              yield* PubSub.publish(pubsub, payload);
            }
          }),
        subscribe: (channel, listener) =>
          Effect.gen(function* () {
            yield* Ref.update(listenersRef, (prev) => {
              const next = new Map(prev);
              const existing = next.get(channel);
              const updated = existing ? new Set(existing) : new Set<DomainEventListener>();
              updated.add(listener);
              next.set(channel, updated);
              return next;
            });
            return () =>
              Ref.update(listenersRef, (prev) => {
                const existing = prev.get(channel);
                if (!existing) return prev;
                const next = new Map(prev);
                const updated = new Set(existing);
                updated.delete(listener);
                if (updated.size === 0) {
                  next.delete(channel);
                } else {
                  next.set(channel, updated);
                }
                return next;
              });
          }),
        subscribePubSub: (channel) =>
          Effect.gen(function* () {
            const pubsub = yield* getOrCreatePubSub(channel);
            return yield* PubSub.subscribe(pubsub);
          }),
      };
    })
  );
}

export const InMemoryDomainEventBusLayer: Layer.Layer<DomainEventBusService> =
  makeInMemoryDomainEventBusLayer();

export function makeDomainObserverLayer(
  initialObservers: ReadonlyArray<DomainObserver> = []
): Layer.Layer<DomainObserverService> {
  return Layer.effect(
    DomainObserverService,
    Effect.gen(function* () {
      const observersRef = yield* Ref.make(new Set<DomainObserver>(initialObservers));
      const eventsRef = yield* Ref.make<ReadonlyArray<DomainTraceEvent>>([]);
      return {
        register: (observer) =>
          Effect.gen(function* () {
            yield* Ref.update(observersRef, (prev) => {
              const next = new Set(prev);
              next.add(observer);
              return next;
            });
            return () =>
              Ref.update(observersRef, (prev) => {
                const next = new Set(prev);
                next.delete(observer);
                return next;
              });
          }),
        clear: () =>
          Effect.all([Ref.set(observersRef, new Set()), Ref.set(eventsRef, [])], {
            discard: true,
          }),
        emit: (event) =>
          Effect.gen(function* () {
            yield* Ref.update(eventsRef, (prev) => [...prev, event]);
            const observers = yield* Ref.get(observersRef);
            for (const obs of observers) {
              if (!obs.onTrace) continue;
              try {
                obs.onTrace(event);
              } catch {
                // Observer telemetry must never break domain execution
              }
            }
          }),
        listEvents: () => Ref.get(eventsRef),
      };
    })
  );
}

export function createObserverChannel(): {
  readonly register: (observer: DomainObserver) => () => void;
  readonly clear: () => void;
  readonly emit: (event: DomainTraceEvent) => void;
} {
  const observers = new Set<DomainObserver>();
  return {
    register(observer: DomainObserver): () => void {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    clear(): void {
      observers.clear();
    },
    emit(event: DomainTraceEvent): void {
      for (const observer of observers) {
        if (!observer.onTrace) continue;
        try {
          observer.onTrace(event);
        } catch {
          // Observer isolation
        }
      }
    },
  };
}

export function emitDomainTraceEffect(event: DomainTraceEvent): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const obsOpt = yield* Effect.serviceOption(DomainObserverService);
    if (Option.isSome(obsOpt)) {
      yield* obsOpt.value.emit(event);
    }
  });
}

export function makeDomainModelHooksLayer(
  impl: DomainModelHooksShape
): Layer.Layer<DomainModelHooksService> {
  return Layer.succeed(DomainModelHooksService, impl);
}

type ReactiveCommand = {
  readonly name: string;
  readonly kind: string;
  readonly targetEntity: string;
  readonly emits?: readonly string[];
};
type ReactiveEvent = {
  readonly name: string;
  readonly entity: string;
  readonly triggerKind: string;
  readonly when?: readonly QueryPredicateIR[];
  readonly conjunction?: 'and' | 'or';
  readonly watchFields?: readonly string[];
};
type ReactiveWorkflow = {
  readonly name: string;
  readonly event: string;
  readonly steps: readonly WorkflowStepIR[];
  readonly active?: boolean;
};
type ReactivePolicy = ReactiveWorkflow & {
  readonly when?: readonly WorkflowConditionClauseIR[];
  readonly dispatches: readonly {
    readonly commandName: string;
    readonly commandKind: string;
    readonly stepKey: string;
    readonly input: DomainRecord;
  }[];
};
export type DomainReactiveWorkflowsConfig = {
  readonly hasRemoteBindings: boolean;
  readonly commands: readonly ReactiveCommand[];
  readonly events: readonly ReactiveEvent[];
  readonly workflows: readonly ReactiveWorkflow[];
  readonly policies: readonly ReactivePolicy[];
  readonly sendEmail?: (mail: DomainEmailSendOpts) => Effect.Effect<DomainEmailSendResult, Error>;
  readonly scripts?: WorkflowScriptRegistry;
};
type ReactiveCommandContext = Parameters<NonNullable<DomainModelHooksShape['afterCommand']>>[0];
function reactiveError(message: string) {
  return new DomainOperationError({ tag: 'WorkflowError', message });
}
function criteriaMatch(
  record: DomainRecord,
  clauses: readonly QueryPredicateIR[],
  conjunction?: 'and' | 'or'
) {
  const matches = (p: QueryPredicateIR) =>
    matchesFilterOperator(record[p.field], p.operator, p.value);
  return (
    clauses.length === 0 || (conjunction === 'or' ? clauses.some(matches) : clauses.every(matches))
  );
}
function matchesReactiveEvent(
  event: ReactiveEvent,
  cmd: ReactiveCommand,
  record: DomainRecord,
  previous?: DomainRecord
) {
  if (event.triggerKind === 'domainEvent') return cmd.emits?.includes(event.name);
  if (event.entity !== cmd.targetEntity || !['create', 'update'].includes(cmd.kind)) return false;
  const matches = (row: DomainRecord) => criteriaMatch(row, event.when ?? [], event.conjunction);
  if (!matches(record)) return false;
  switch (event.triggerKind) {
    case 'recordCreated':
      return cmd.kind === 'create';
    case 'recordUpdated':
      return (
        cmd.kind === 'update' &&
        (!previous ||
          !event.watchFields?.length ||
          event.watchFields.some((field) => record[field] !== previous[field]))
      );
    case 'recordMatches':
      return cmd.kind === 'create' || !previous || !matches(previous);
    default:
      return false;
  }
}
function reactiveNeedsPrevious(config: DomainReactiveWorkflowsConfig, cmd: ReactiveCommand) {
  if (cmd.kind !== 'update') return false;
  return config.events.some(
    (e) =>
      e.entity === cmd.targetEntity &&
      (e.triggerKind === 'recordMatches' || e.watchFields?.length) &&
      ((!config.hasRemoteBindings &&
        config.workflows.some((w) => w.active !== false && w.event === e.name)) ||
        config.policies.some(
          (p) =>
            p.active !== false &&
            p.event === e.name &&
            (!config.hasRemoteBindings || p.dispatches.some((d) => d.commandKind === 'delete'))
        ))
  );
}
function loadReactivePrevious(
  config: DomainReactiveWorkflowsConfig,
  name: string,
  input: DomainRecord,
  repo: DomainRepositoryShape
) {
  const cmd = config.commands.find((c) => c.name === name);
  return cmd &&
    reactiveNeedsPrevious(config, cmd) &&
    typeof input.id === 'string' &&
    repo.getEntityRecord
    ? repo.getEntityRecord(cmd.targetEntity, input.id)
    : Effect.succeed(undefined);
}
function reactiveRecord(data: DomainCommandOutput, input: DomainRecord) {
  return isPlainRecord(data) ? { ...input, ...data } : input;
}
function workflowFetch(url: string, init: RequestInit) {
  return Effect.tryPromise({
    try: async () => {
      const response = await fetch(url, init);
      const body = await response.text();
      if (!response.ok) throw reactiveError('Workflow HTTP ' + response.status);
      let data: unknown = body;
      try {
        data = JSON.parse(body);
      } catch {
        /* Text responses are valid. */
      }
      return { status: response.status, body, data };
    },
    catch: toRuntimeError,
  });
}
function runReactiveSteps(
  steps: readonly WorkflowStepIR[],
  state: WorkflowEvalState,
  config: DomainReactiveWorkflowsConfig,
  ctx: ReactiveCommandContext,
  dispatchStep?: (
    key: string,
    state: WorkflowEvalState
  ) => Effect.Effect<void, DomainRuntimeError> | undefined
): Effect.Effect<void, DomainRuntimeError> {
  const resolve = (v: unknown) => resolveWorkflowValue(v, state);
  const repo = ctx.repository;
  return Effect.gen(function* () {
    for (const step of steps) {
      state.actions.push(step.kind);
      const key = step.alias ?? 'step_' + state.actions.length;
      const dispatch = step.alias && dispatchStep?.(step.alias, state);
      if (dispatch) {
        yield* dispatch;
        continue;
      }
      const save = (value: DomainRecord) => state.stepOutputs.set(key, value);
      switch (step.kind) {
        case 'sendEmail': {
          const mail = workflowEmailOptions(step, state);
          const result = yield* config.sendEmail
            ? config.sendEmail(mail).pipe(Effect.mapError(toRuntimeError))
            : Effect.tryPromise({ try: () => sendDomainEmailFromEnv(mail), catch: toRuntimeError });
          save(result);
          break;
        }
        case 'condition': {
          const nested = evaluateWorkflowConditions(step.when ?? [], step.match, state)
            ? step.then
            : (step.elseIf?.find((branch) =>
                evaluateWorkflowConditions(branch.when, branch.match, state)
              )?.then ?? step.else);
          yield* runReactiveSteps(nested ?? [], state, config, ctx, dispatchStep);
          break;
        }
        case 'repeat': {
          const items: unknown = resolve(step.items);
          if (Array.isArray(items))
            for (const [index, item] of items.entries())
              yield* runReactiveSteps(
                step.repeatBody ?? [],
                {
                  ...state,
                  repeatItem: isPlainRecord(item) ? item : { value: item },
                  repeatIndex: index,
                },
                config,
                ctx,
                dispatchStep
              );
          break;
        }
        case 'getRecords': {
          if (!repo.listEntityRecords || !step.targetEntity)
            return yield* Effect.fail(
              reactiveError('getRecords requires listEntityRecords and a target entity')
            );
          const where = (step.where ?? []).map((p) => ({ ...p, value: resolve(p.value) }));
          const skip = Number(resolve(step.skip) ?? 0),
            take = resolve(step.take);
          const rows = (yield* repo.listEntityRecords(step.targetEntity))
            .filter((r) => criteriaMatch(r, where, step.conjunction))
            .slice(skip, take == null ? undefined : skip + Number(take));
          save({ records: rows, count: rows.length });
          break;
        }
        case 'createRecord':
        case 'updateRecord': {
          const entity = step.targetEntity;
          if (!entity) return yield* Effect.fail(reactiveError('Missing workflow target entity'));
          const fields = Object.fromEntries(
            Object.entries(step.fields ?? {}).map(([k, v]) => [k, resolve(v)])
          );
          const create = step.kind === 'createRecord';
          const id = String(resolve(step.recordId) ?? state.triggerRecord.id ?? '');
          const command = config.commands.find(
            (c) => c.targetEntity === entity && c.kind === (create ? 'create' : 'update')
          );
          const input = create ? fields : { ...fields, id };
          const result = yield* create && repo.createEntityRecord
            ? repo.createEntityRecord(entity, fields)
            : !create && repo.updateEntityRecord
              ? repo.updateEntityRecord(entity, id, fields)
              : command
                ? repo.executeCommand(command.name, input, ctx.actor)
                : Effect.fail(
                    reactiveError('Missing repository operation ' + step.kind + ' for ' + entity)
                  );
          const row = reactiveRecord(result, input);
          save({ id: row.id, fields: row });
          break;
        }
        case 'httpRequest': {
          const body = resolveWorkflowBody(step.body, state);
          const headers = resolveWorkflowKeyValueMap(step.headers, state);
          const result = yield* workflowFetch(String(resolve(step.url)), {
            method: step.method ?? 'GET',
            headers: {
              ...(body !== undefined
                ? { 'content-type': step.contentType ?? 'application/json' }
                : {}),
              ...headers,
            },
            body: typeof body === 'string' ? body : JSON.stringify(body),
          });
          save(result);
          break;
        }
        case 'aiGenerate': {
          const base = readDomainRuntimeEnv('TEABLE_AI_API_BASE_URL'),
            token = readDomainRuntimeEnv('TEABLE_AI_API_KEY');
          if (!base || !token)
            return yield* Effect.fail(
              reactiveError('DomainAiService requires TEABLE_AI_API_BASE_URL and TEABLE_AI_API_KEY')
            );
          const res = yield* workflowFetch(base.replace(/\/+$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
            body: JSON.stringify({
              model: step.model ?? 'openai/gpt-4o-mini',
              temperature: step.temperature,
              messages: [{ role: 'user', content: String(resolve(step.prompt) ?? '') }],
            }),
          });
          const choices = isPlainRecord(res.data) ? res.data.choices : undefined;
          const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
          const text =
            isPlainRecord(first) && isPlainRecord(first.message)
              ? first.message.content
              : undefined;
          if (typeof text !== 'string')
            return yield* Effect.fail(reactiveError('Invalid AI completion'));
          let data: unknown = text;
          if (step.outputType === 'object') {
            try {
              data = JSON.parse(text);
            } catch {
              /* Preserve unstructured completions. */
            }
          }
          save({ text, data });
          break;
        }
        case 'script': {
          save(
            yield* Effect.tryPromise({
              try: () => runCompiledWorkflowScript(config.scripts, step, state.triggerRecord),
              catch: toRuntimeError,
            })
          );
          break;
        }
      }
    }
  });
}
export function executeDomainReactiveAfterCommand(
  config: DomainReactiveWorkflowsConfig,
  ctx: ReactiveCommandContext,
  depth = 0
): Effect.Effect<void, DomainRuntimeError> {
  return Effect.gen(function* () {
    const command = config.commands.find((c) => c.name === ctx.commandName);
    if (!command) return;
    const record = reactiveRecord(ctx.data, ctx.input);
    const run = (wf: ReactiveWorkflow, policy?: ReactivePolicy) =>
      Effect.gen(function* () {
        const event = config.events.find((e) => e.name === wf.event);
        if (
          !event ||
          wf.active === false ||
          !isAppReactiveTrigger(event.triggerKind, config.hasRemoteBindings, policy?.dispatches) ||
          !matchesReactiveEvent(event, command, record, ctx.previous)
        )
          return;
        const state: WorkflowEvalState = {
          triggerRecord: record,
          actor: ctx.actor ?? { userId: 'anonymous' },
          actions: [],
          stepOutputs: new Map(),
        };
        if (!evaluateWorkflowConditions(policy?.when ?? [], 'all', state)) return;
        const dispatches = new Map(policy?.dispatches.map((d) => [d.stepKey, d]));
        const dispatchStep = (key: string, current: WorkflowEvalState) => {
          const d = dispatches.get(key);
          if (!d) return undefined;
          return Effect.gen(function* () {
            const input = Object.fromEntries(
              Object.entries(d.input).map(([k, v]) => [k, resolveWorkflowValue(v, current)])
            );
            const previous = yield* loadReactivePrevious(
              config,
              d.commandName,
              input,
              ctx.repository
            );
            const data = yield* ctx.repository.executeCommand(d.commandName, input, ctx.actor);
            const row = reactiveRecord(data, input);
            for (const name of config.commands.find((c) => c.name === d.commandName)?.emits ?? [])
              yield* ctx.eventBus.publish('event:' + name, row);
            current.stepOutputs.set(d.stepKey, { id: row.id, fields: row });
            yield* executeDomainReactiveAfterCommand(
              config,
              { ...ctx, previous, commandName: d.commandName, input, data },
              depth + 1
            );
          });
        };
        yield* runReactiveSteps(wf.steps, state, config, ctx, dispatchStep);
      });
    if (depth < 16) for (const policy of config.policies) yield* run(policy, policy);
    for (const wf of config.workflows)
      if (!config.policies.some((p) => p.name === wf.name)) yield* run(wf);
  });
}
export function makeDeclarativeReactiveHooksShape(
  config: DomainReactiveWorkflowsConfig
): DomainModelHooksShape {
  return {
    loadPreviousRecord: (name, input, repo) => loadReactivePrevious(config, name, input, repo),
    afterCommand: (ctx) => executeDomainReactiveAfterCommand(config, ctx),
  };
}
export function makeDeclarativeReactiveHooksLayer(config: DomainReactiveWorkflowsConfig) {
  return makeDomainModelHooksLayer(makeDeclarativeReactiveHooksShape(config));
}

export const NoopDomainModelHooksLayer: Layer.Layer<DomainModelHooksService> = Layer.succeed(
  DomainModelHooksService,
  {}
);

export type ExecuteDomainSagaStepsOptions<
  TInput = DomainRecord,
  TOutput = DomainCommandOutput,
  TCtx = DomainSagaHandlerContext<TInput>,
  E = DomainRuntimeError,
  R = never,
> = {
  readonly steps: ReadonlyArray<
    DomainSagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
  >;
  readonly input?: TInput;
  readonly context?: TCtx;
  readonly ctx?: TCtx;
  readonly finalize?: (state: Readonly<Record<string, unknown>>, input: TInput) => TOutput;
};

type TrackedDomainSagaStep<E, R> = {
  readonly name: string;
  readonly result: unknown;
  readonly durationMs: NonNegativeAmount;
  readonly compensate?: () => Effect.Effect<void, E, R>;
};

function domainNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function extractDomainSagaCauseError(
  cause: Cause.Cause<unknown>,
  fallbackTag = 'SagaError'
): { readonly errorTag: string; readonly errorMessage: string } {
  const errOpt = Cause.findErrorOption(cause);
  const underlying: unknown = Option.isSome(errOpt) ? errOpt.value : Cause.squash(cause);
  const normalized = normalizeDomainError(underlying, fallbackTag);
  return {
    errorTag: normalized._tag,
    errorMessage: normalized.message,
  };
}

function runDomainSagaLifoCompensations<E, R>(
  completed: ReadonlyArray<TrackedDomainSagaStep<E, R>>
): Effect.Effect<
  {
    readonly compensatedSteps: ReadonlyArray<string>;
    readonly compensationErrors: ReadonlyArray<DomainSagaCompensationError>;
  },
  never,
  R
> {
  return Effect.gen(function* () {
    const compensatedSteps: string[] = [];
    const compensationErrors: DomainSagaCompensationError[] = [];
    for (let i = completed.length - 1; i >= 0; i -= 1) {
      const entry = completed[i];
      if (!entry?.compensate) continue;
      const outcome = yield* Effect.matchCause(entry.compensate(), {
        onFailure: (cause) => ({
          ok: false as const,
          ...extractDomainSagaCauseError(cause, 'CompensationError'),
        }),
        onSuccess: () => ({ ok: true as const }),
      });
      if ('errorTag' in outcome) {
        compensationErrors.push({
          step: entry.name,
          errorTag: outcome.errorTag,
          errorMessage: outcome.errorMessage,
        });
      } else {
        compensatedSteps.push(entry.name);
      }
    }
    return { compensatedSteps, compensationErrors };
  });
}

function resolveDomainSagaStepOutput<TInput, TOutput>(
  finalize: ((state: Readonly<Record<string, unknown>>, input: TInput) => TOutput) | undefined,
  completed: ReadonlyArray<{ readonly result: unknown }>,
  state: Readonly<Record<string, unknown>>,
  input: TInput
): TOutput;
function resolveDomainSagaStepOutput(
  finalize: ((state: Readonly<Record<string, unknown>>, input: unknown) => unknown) | undefined,
  completed: ReadonlyArray<{ readonly result: unknown }>,
  state: Readonly<Record<string, unknown>>,
  input: unknown
): unknown {
  if (finalize) {
    return finalize({ ...state }, input);
  }
  return completed.length > 0 ? completed[completed.length - 1]?.result : undefined;
}

function buildDomainSagaReceipts<E, R>(
  completed: ReadonlyArray<TrackedDomainSagaStep<E, R>>
): ReadonlyArray<DomainSagaStepReceipt> {
  return completed.map((entry) => ({
    step: entry.name,
    result: entry.result,
    durationMs: entry.durationMs,
  }));
}

function createFallbackDomainSagaContext<TInput>(input: TInput): DomainSagaHandlerContext<TInput> {
  return {
    sagaName: 'saga',
    input,
    actor: null,
    repository: {
      executeQuery: () => Effect.succeed([]),
      executeCommand: () => Effect.succeed(undefined),
    },
    eventBus: {
      publish: () => Effect.void,
      subscribe: () => Effect.succeed(() => Effect.void),
      subscribePubSub: () =>
        PubSub.unbounded<DomainRecord>().pipe(Effect.flatMap(PubSub.subscribe)),
    },
  };
}

function resolveSagaInputFromContext<TInput>(
  explicitInput: TInput | undefined,
  context: unknown
): TInput;
function resolveSagaInputFromContext(explicitInput: unknown, context: unknown): unknown {
  if (explicitInput !== undefined) return explicitInput;
  if (isPlainRecord(context) && 'input' in context) {
    return context['input'];
  }
  return {};
}

function coerceFallbackSagaContext<TInput, TCtx>(input: TInput): TCtx;
function coerceFallbackSagaContext(input: unknown): unknown {
  return createFallbackDomainSagaContext(input);
}

function isSagaStepsArray<TInput, TOutput, TCtx, E, R>(
  value:
    | ExecuteDomainSagaStepsOptions<TInput, TOutput, TCtx, E, R>
    | ReadonlyArray<
        DomainSagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
      >
): value is ReadonlyArray<
  DomainSagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
> {
  return Array.isArray(value);
}

export function executeDomainSagaSteps<
  TInput = DomainRecord,
  TOutput = DomainCommandOutput,
  TCtx = DomainSagaHandlerContext<TInput>,
  E = DomainRuntimeError,
  R = never,
>(
  options: ExecuteDomainSagaStepsOptions<TInput, TOutput, TCtx, E, R>
): Effect.Effect<DomainSagaExecutionResult<TOutput>, never, R>;
export function executeDomainSagaSteps<
  TInput = DomainRecord,
  TOutput = DomainCommandOutput,
  TCtx = DomainSagaHandlerContext<TInput>,
  E = DomainRuntimeError,
  R = never,
>(
  steps: ReadonlyArray<
    DomainSagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
  >,
  input: TInput,
  context: TCtx,
  finalize?: (state: Readonly<Record<string, unknown>>, input: TInput) => TOutput
): Effect.Effect<DomainSagaExecutionResult<TOutput>, never, R>;
export function executeDomainSagaSteps<
  TInput = DomainRecord,
  TOutput = DomainCommandOutput,
  TCtx = DomainSagaHandlerContext<TInput>,
  E = DomainRuntimeError,
  R = never,
>(
  stepsOrOptions:
    | ExecuteDomainSagaStepsOptions<TInput, TOutput, TCtx, E, R>
    | ReadonlyArray<
        DomainSagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
      >,
  positionalInput?: TInput,
  positionalContext?: TCtx,
  positionalFinalize?: (state: Readonly<Record<string, unknown>>, input: TInput) => TOutput
): Effect.Effect<DomainSagaExecutionResult<TOutput>, never, R> {
  const steps = isSagaStepsArray(stepsOrOptions) ? stepsOrOptions : stepsOrOptions.steps;
  const rawContext = isSagaStepsArray(stepsOrOptions)
    ? positionalContext
    : (stepsOrOptions.context ?? stepsOrOptions.ctx);
  const rawInput = isSagaStepsArray(stepsOrOptions) ? positionalInput : stepsOrOptions.input;
  const finalize = isSagaStepsArray(stepsOrOptions) ? positionalFinalize : stepsOrOptions.finalize;

  const resolvedInput = resolveSagaInputFromContext<TInput>(rawInput, rawContext);
  const resolvedCtx: TCtx =
    rawContext !== undefined ? rawContext : coerceFallbackSagaContext<TInput, TCtx>(resolvedInput);

  return Effect.gen(function* () {
    const state: Record<string, unknown> = {};
    const completedRef = yield* Ref.make<Array<TrackedDomainSagaStep<E, R>>>([]);
    const failedStepRef = yield* Ref.make<string>('steps');

    const runAllSteps: Effect.Effect<DomainSagaSuccessResult<TOutput>, E, R> = Effect.gen(
      function* () {
        for (const step of steps) {
          const stepName = step.name || 'step';
          yield* Ref.set(failedStepRef, stepName);
          const stepStarted = domainNowMs();
          const stepResult = yield* step.execute(resolvedCtx, resolvedInput, { ...state });
          state[stepName] = stepResult;
          const snapshotAfterStep = { ...state };
          const compFn = step.compensate;
          yield* Ref.update(completedRef, (prev) => [
            ...prev,
            {
              name: stepName,
              result: stepResult,
              durationMs: toNonNegativeAmount(Math.max(0, domainNowMs() - stepStarted)),
              compensate: compFn
                ? () => compFn(resolvedCtx, stepResult, resolvedInput, snapshotAfterStep)
                : undefined,
            },
          ]);
        }
        const completed = yield* Ref.get(completedRef);
        const output: TOutput = resolveDomainSagaStepOutput<TInput, TOutput>(
          finalize,
          completed,
          state,
          resolvedInput
        );
        return {
          ok: true as const,
          output,
          completedSteps: completed.map((entry) => entry.name),
          receipts: buildDomainSagaReceipts(completed),
        };
      }
    );

    return yield* Effect.matchCauseEffect(runAllSteps, {
      onFailure: (cause) =>
        Effect.gen(function* () {
          const completed = yield* Ref.get(completedRef);
          const failedStep = yield* Ref.get(failedStepRef);
          const rollback = yield* runDomainSagaLifoCompensations(completed);
          const errInfo = extractDomainSagaCauseError(cause);
          return {
            ok: false as const,
            failedStep,
            errorTag: errInfo.errorTag,
            errorMessage: errInfo.errorMessage,
            completedSteps: completed.map((entry) => entry.name),
            compensatedSteps: rollback.compensatedSteps,
            compensationErrors: rollback.compensationErrors,
          };
        }),
      onSuccess: (res) => Effect.succeed(res),
    });
  });
}

export function makeCustomSagaHooksLayer(
  handlers: DomainSagaRegistry,
  fallbackHooks?: DomainModelHooksShape
): Layer.Layer<DomainModelHooksService> {
  return Layer.succeed(DomainModelHooksService, {
    ...(fallbackHooks?.runCommand ? { runCommand: fallbackHooks.runCommand } : {}),
    ...(fallbackHooks?.beforeCommand ? { beforeCommand: fallbackHooks.beforeCommand } : {}),
    ...(fallbackHooks?.loadPreviousRecord
      ? { loadPreviousRecord: fallbackHooks.loadPreviousRecord }
      : {}),
    ...(fallbackHooks?.afterCommand ? { afterCommand: fallbackHooks.afterCommand } : {}),
    ...(fallbackHooks?.checkInvariants ? { checkInvariants: fallbackHooks.checkInvariants } : {}),
    ...(fallbackHooks?.runQuery ? { runQuery: fallbackHooks.runQuery } : {}),
    runSaga: (params) => {
      const handler = Object.prototype.hasOwnProperty.call(handlers, params.sagaName)
        ? handlers[params.sagaName]
        : undefined;
      if (handler) {
        return handler(params);
      }
      if (fallbackHooks?.runSaga) {
        return fallbackHooks.runSaga(params);
      }
      return Effect.fail(
        new DomainOperationError({
          tag: 'ConfigurationError',
          message: `Saga "${params.sagaName}" has no registered handler. Implement it in sagas-custom.ts or configure domainImportPath.`,
          httpStatus: 501,
        })
      );
    },
  });
}

export type DomainAppLayerOptions<
  ERepo = never,
  EAuth = never,
  EBus = never,
  EObs = never,
  EHooks = never,
> = {
  readonly repositoryLayer: Layer.Layer<DomainRepositoryService, ERepo>;
  readonly authLayer?: Layer.Layer<DomainAuthService, EAuth>;
  readonly eventBusLayer?: Layer.Layer<DomainEventBusService, EBus>;
  readonly observerLayer?: Layer.Layer<DomainObserverService, EObs>;
  readonly modelHooksLayer?: Layer.Layer<DomainModelHooksService, EHooks>;
};

export function makeDomainAppLayer<
  ERepo = never,
  EAuth = never,
  EBus = never,
  EObs = never,
>(options: {
  readonly repositoryLayer: Layer.Layer<DomainRepositoryService, ERepo>;
  readonly authLayer?: Layer.Layer<DomainAuthService, EAuth>;
  readonly eventBusLayer?: Layer.Layer<DomainEventBusService, EBus>;
  readonly observerLayer?: Layer.Layer<DomainObserverService, EObs>;
  readonly modelHooksLayer?: undefined;
}): Layer.Layer<DomainAppServices, ERepo | EAuth | EBus | EObs>;
export function makeDomainAppLayer<
  ERepo = never,
  EAuth = never,
  EBus = never,
  EObs = never,
  EHooks = never,
>(options: {
  readonly repositoryLayer: Layer.Layer<DomainRepositoryService, ERepo>;
  readonly authLayer?: Layer.Layer<DomainAuthService, EAuth>;
  readonly eventBusLayer?: Layer.Layer<DomainEventBusService, EBus>;
  readonly observerLayer?: Layer.Layer<DomainObserverService, EObs>;
  readonly modelHooksLayer: Layer.Layer<DomainModelHooksService, EHooks>;
}): Layer.Layer<DomainAppServices | DomainModelHooksService, ERepo | EAuth | EBus | EObs | EHooks>;
export function makeDomainAppLayer<
  ERepo = never,
  EAuth = never,
  EBus = never,
  EObs = never,
  EHooks = never,
>(
  options: DomainAppLayerOptions<ERepo, EAuth, EBus, EObs, EHooks>
): Layer.Layer<DomainAppServices | DomainModelHooksService, ERepo | EAuth | EBus | EObs | EHooks> {
  const authLayer = options.authLayer ?? AnonymousDomainAuthLayer;
  const eventBusLayer = options.eventBusLayer ?? makeInMemoryDomainEventBusLayer();
  const observerLayer = options.observerLayer ?? makeDomainObserverLayer();
  const hooksLayer = options.modelHooksLayer ?? NoopDomainModelHooksLayer;
  return Layer.mergeAll(
    options.repositoryLayer,
    authLayer,
    eventBusLayer,
    observerLayer,
    hooksLayer
  );
}

export type DomainAppRuntime<
  R = DomainAppServices | DomainModelHooksService,
  E = DomainRuntimeError | never,
> = ManagedRuntime.ManagedRuntime<R, E>;

export function createDomainAppRuntime<R, E>(
  layer: Layer.Layer<R, E>
): ManagedRuntime.ManagedRuntime<R, E> {
  return ManagedRuntime.make(layer);
}

// ---------------------------------------------------------------------------
// 4. AuthN & AuthZ Access Enforcement
// ---------------------------------------------------------------------------

export type RequireDomainAccessOptions = {
  readonly resolvePublicSession?: boolean;
  readonly enforceAuthz?: boolean;
  readonly actor?: DomainSession | null;
  readonly record?: Readonly<Record<string, unknown>>;
};

function enforceGuardOnActor(
  actor: DomainSession | null,
  guard: AuthGuardMeta,
  options?: RequireDomainAccessOptions
): Effect.Effect<DomainSession | null, DomainAccessError> {
  if (isPlatformAuthDisabled()) {
    return Effect.succeed(null);
  }
  const hasPolicies = Boolean(guard.policies && guard.policies.length > 0);
  if (guard.mode === 'public' && !hasPolicies) {
    return Effect.succeed(actor);
  }
  if (!actor && guard.mode !== 'public') {
    return Effect.fail(new DomainAccessError('Unauthorized', 'Authentication required'));
  }
  if (actor && options?.enforceAuthz !== false) {
    const authz = evaluateDomainAuthz(actor, guard, options?.record);
    if (!authz.allowed) {
      return Effect.fail(new DomainAccessError('Forbidden', authz.reason ?? 'Forbidden'));
    }
  }
  return Effect.succeed(actor);
}

export function requireDomainAccessEffect(
  guard: AuthGuardMeta,
  options?: RequireDomainAccessOptions
): Effect.Effect<DomainSession | null, DomainAccessError, DomainAuthService> {
  return Effect.gen(function* () {
    if (isPlatformAuthDisabled()) {
      return null;
    }
    if (options !== undefined && 'actor' in options) {
      return yield* enforceGuardOnActor(options.actor ?? null, guard, options);
    }
    const hasPolicies = Boolean(guard.policies && guard.policies.length > 0);
    if (guard.mode === 'public' && !hasPolicies && !options?.resolvePublicSession) {
      return null;
    }
    const auth = yield* DomainAuthService;
    const actor = yield* auth.resolveSession();
    return yield* enforceGuardOnActor(actor, guard, options);
  });
}

export async function requireDomainAccess<ER = unknown>(
  authOrRuntime:
    | ManagedRuntime.ManagedRuntime<DomainAuthService, ER>
    | DomainAuthShape
    | DomainPromiseRepositoryAdapter
    | { readonly getSession: () => Promise<DomainSession | null> },
  guard: AuthGuardMeta,
  options?: RequireDomainAccessOptions
): Promise<DomainSession | null> {
  if (isPlatformAuthDisabled()) {
    return null;
  }
  if (options !== undefined && 'actor' in options) {
    return await Effect.runPromise(enforceGuardOnActor(options.actor ?? null, guard, options));
  }
  const hasPolicies = Boolean(guard.policies && guard.policies.length > 0);
  if (guard.mode === 'public' && !hasPolicies && !options?.resolvePublicSession) {
    return null;
  }
  if (isManagedRuntimeCandidate(authOrRuntime)) {
    const eff: Effect.Effect<DomainSession | null, DomainAccessError, DomainAuthService> =
      requireDomainAccessEffect(guard, options);
    return await authOrRuntime.runPromise(eff);
  }
  if (isDomainAuthShape(authOrRuntime)) {
    return await Effect.runPromise(
      requireDomainAccessEffect(guard, options).pipe(
        Effect.provideService(DomainAuthService, authOrRuntime)
      )
    );
  }
  const getSessionFn = Reflect.get(authOrRuntime, 'getSession');
  const actor =
    typeof getSessionFn === 'function'
      ? await Effect.runPromise(
          Effect.tryPromise({
            try: () =>
              Promise.resolve(Reflect.apply(getSessionFn, authOrRuntime, [])).then((s) =>
                decodeDomainSessionOption(s).pipe(Option.getOrNull)
              ),
            catch: (err) =>
              err instanceof DomainAccessError
                ? err
                : new DomainAccessError(
                    'Unauthorized',
                    err instanceof Error ? err.message : 'Unauthorized'
                  ),
          })
        )
      : null;
  return await Effect.runPromise(enforceGuardOnActor(actor, guard, options));
}

export function resolveDefaultDomainAccessEffect(
  options?: RequireDomainAccessOptions & { readonly roles?: ReadonlyArray<string> }
): Effect.Effect<DomainSession | null, DomainAccessError, DomainAuthService> {
  return Effect.gen(function* () {
    const auth = yield* Effect.serviceOption(DomainAuthService);
    const hasCustom = Option.isSome(auth) && auth.value.isCustomResolver === true;
    const mode: 'public' | 'required' | 'role' =
      options?.roles && options.roles.length > 0
        ? 'role'
        : !hasCustom && isPlatformAuthDisabled()
          ? 'public'
          : 'required';
    return yield* requireDomainAccessEffect({ mode, roles: options?.roles ?? [] }, options);
  });
}

export async function resolveDefaultDomainAccess<ER = unknown>(
  authOrRuntime:
    | ManagedRuntime.ManagedRuntime<DomainAuthService, ER>
    | DomainAuthShape
    | DomainPromiseRepositoryAdapter
    | {
        readonly getSession: () => Promise<DomainSession | null>;
        readonly isCustomResolver?: boolean;
      },
  options?: RequireDomainAccessOptions & { readonly roles?: ReadonlyArray<string> }
): Promise<DomainSession | null> {
  if (isManagedRuntimeCandidate(authOrRuntime)) {
    const eff: Effect.Effect<DomainSession | null, DomainAccessError, DomainAuthService> =
      resolveDefaultDomainAccessEffect(options);
    return await authOrRuntime.runPromise(eff);
  }
  const authLayer = isDomainAuthShape(authOrRuntime)
    ? Layer.succeed(DomainAuthService, authOrRuntime)
    : makeDomainAuthLayer({
        resolveSession: () =>
          Effect.tryPromise({
            try: async () => {
              const fn = Reflect.get(authOrRuntime, 'getSession');
              if (typeof fn !== 'function') return null;
              const raw: unknown = await Reflect.apply(fn, authOrRuntime, []);
              return decodeDomainSessionOption(raw).pipe(Option.getOrNull);
            },
            catch: (err) =>
              err instanceof DomainAccessError
                ? err
                : new DomainAccessError(
                    'Unauthorized',
                    err instanceof Error ? err.message : 'Unauthorized'
                  ),
          }),
        resolveSessionToken: () =>
          Effect.tryPromise({
            try: async () => {
              const fn = Reflect.get(authOrRuntime, 'getSessionToken');
              if (typeof fn !== 'function') return undefined;
              const raw: unknown = await Reflect.apply(fn, authOrRuntime, []);
              return typeof raw === 'string' ? raw : undefined;
            },
            catch: () => undefined,
          }).pipe(Effect.catch(() => Effect.succeed(undefined))),
        isCustomResolver: Reflect.get(authOrRuntime, 'isCustomResolver') === true,
      });
  return await Effect.runPromise(
    resolveDefaultDomainAccessEffect(options).pipe(Effect.provide(authLayer))
  );
}

// ---------------------------------------------------------------------------
// 5. Query / Page HTTP Handlers, Attachment Validation & Upload, SSE
// ---------------------------------------------------------------------------

export type DomainGetHandler = {
  handle(input: Record<string, string>): Promise<unknown>;
}['handle'];

async function executeDomainGetOp(
  op: ReadonlyArray<string>,
  kind: 'query' | 'page',
  searchParams: Iterable<readonly [string, string]>,
  handlers: Readonly<Record<string, DomainGetHandler>>
): Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> }> {
  if (op[0] !== kind || !op[1]) {
    return {
      status: 404,
      body: {
        ok: false,
        error: { _tag: 'NotFound', message: `Expected /api/domain/${kind}/<name>` },
      },
    };
  }
  const handler = Object.prototype.hasOwnProperty.call(handlers, op[1])
    ? handlers[op[1]]
    : undefined;
  if (!handler) {
    return {
      status: 404,
      body: {
        ok: false,
        error: { _tag: 'NotFound', message: `Unknown ${kind}: ${op[1]}` },
      },
    };
  }
  try {
    const rawParams: Record<string, string> = Object.fromEntries(searchParams);
    const data = await handler(rawParams);
    return { status: 200, body: { ok: true, data } };
  } catch (err) {
    const norm = normalizeDomainError(err);
    return { status: domainErrorHttpStatus(norm), body: { ok: false, error: norm } };
  }
}

export async function handleDomainQueryGet(
  op: ReadonlyArray<string>,
  searchParams: Iterable<readonly [string, string]>,
  handlers: Readonly<Record<string, DomainGetHandler>>
): Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> }> {
  return executeDomainGetOp(op, 'query', searchParams, handlers);
}

export async function handleDomainPageGet(
  op: ReadonlyArray<string>,
  searchParams: Iterable<readonly [string, string]>,
  handlers: Readonly<Record<string, DomainGetHandler>>
): Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> }> {
  return executeDomainGetOp(op, 'page', searchParams, handlers);
}

export type DomainAttachmentValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 400 | 413 | 415;
      readonly _tag: 'ValidationError' | 'PayloadTooLarge' | 'UnsupportedMediaType';
      readonly code: string;
      readonly message: string;
    };

export type AttachmentValidationResult = DomainAttachmentValidationResult;

function matchesAcceptPattern(pattern: string, filename: string, contentType: string): boolean {
  const normalizedPattern = pattern.trim().toLowerCase();
  if (!normalizedPattern) return false;
  if (normalizedPattern === '*/*') return true;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalizedPattern.startsWith('.')) {
    return filename.trim().toLowerCase().endsWith(normalizedPattern);
  }
  if (normalizedPattern.endsWith('/*')) {
    const prefix = normalizedPattern.slice(0, -1);
    return mime.startsWith(prefix);
  }
  return mime === normalizedPattern;
}

export function validateDomainAttachment(
  spec: AttachmentFieldSpec | undefined,
  file: { readonly name: string; readonly contentType: string; readonly size: number },
  existingCount = 0
): DomainAttachmentValidationResult {
  if (!file.name.trim()) {
    return {
      ok: false,
      status: 400,
      _tag: 'ValidationError',
      code: 'VALIDATION_ERROR',
      message: 'Attachment file name must not be empty',
    };
  }
  if (file.size < 0 || !Number.isFinite(file.size)) {
    return {
      ok: false,
      status: 400,
      _tag: 'ValidationError',
      code: 'VALIDATION_ERROR',
      message: 'Attachment file size must be a valid non-negative byte count',
    };
  }
  if (spec?.maxFiles !== undefined && existingCount + 1 > spec.maxFiles) {
    return {
      ok: false,
      status: 400,
      _tag: 'ValidationError',
      code: 'VALIDATION_ERROR',
      message: `Maximum number of attachments (${spec.maxFiles}) exceeded`,
    };
  }
  if (spec?.maxSizeMb !== undefined) {
    const maxBytes = spec.maxSizeMb * 1024 * 1024;
    if (file.size > maxBytes) {
      return {
        ok: false,
        status: 413,
        _tag: 'PayloadTooLarge',
        code: 'PAYLOAD_TOO_LARGE',
        message: `File "${file.name}" exceeds maxSizeMb (${spec.maxSizeMb} MB)`,
      };
    }
  }
  if (spec?.accept && spec.accept.length > 0) {
    const matches = spec.accept.some((pattern) =>
      matchesAcceptPattern(pattern, file.name, file.contentType)
    );
    if (!matches) {
      return {
        ok: false,
        status: 415,
        _tag: 'UnsupportedMediaType',
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: `File "${file.name}" (${file.contentType}) is not allowed (expected: ${spec.accept.join(', ')})`,
      };
    }
  }
  return { ok: true };
}

export type DomainAttachmentUploadEntityMeta = {
  readonly fields: Readonly<
    Record<
      string,
      {
        readonly type?: string;
        readonly attachment?: AttachmentFieldSpec;
        readonly accept?: ReadonlyArray<string>;
        readonly maxSizeMb?: number;
        readonly maxFiles?: number;
      }
    >
  >;
};

export type DomainAttachmentUploadBinding = {
  readonly tableId: string;
  readonly baseId?: string;
  readonly fields: Readonly<Record<string, string>>;
};

export type DomainAttachmentUploadCommandMeta = {
  readonly kind?: string;
  readonly targetEntity?: string;
  readonly fields?: ReadonlyArray<{ readonly name: string }>;
};

export type DomainAttachmentUploadHandlerOptions<ER = unknown> = {
  readonly runtime?: ManagedRuntime.ManagedRuntime<DomainRepositoryService | DomainAuthService, ER>;
  readonly bridge?: DomainPromiseRepositoryAdapter;
  readonly entityMeta: Readonly<Record<string, DomainAttachmentUploadEntityMeta>>;
  readonly bindings: Readonly<Record<string, DomainAttachmentUploadBinding>>;
  readonly commandGuards?: Readonly<Record<string, AuthGuardMeta>>;
  readonly commandsMeta?: Readonly<Record<string, DomainAttachmentUploadCommandMeta>>;
  readonly authGuardResolver?: (ctx: {
    readonly entity: string;
    readonly field: string;
    readonly recordId?: string;
  }) => AuthGuardMeta | undefined;
  readonly hasAuth?: boolean;
  readonly publicCommands?: ReadonlyArray<string>;
};

export type DomainAttachmentUploadOptions<ER = unknown> = DomainAttachmentUploadHandlerOptions<ER>;

function scoreUploadCommandCandidate(
  meta: DomainAttachmentUploadCommandMeta,
  field: string,
  isUpdate: boolean
): number {
  let score = 0;
  if (isUpdate) {
    score = meta.kind === 'update' ? 3 : meta.kind === 'custom' ? 2 : 1;
  } else {
    score = meta.kind === 'create' ? 3 : meta.kind === 'custom' ? 2 : 1;
  }
  if (Array.isArray(meta.fields) && meta.fields.some((f) => f.name === field)) {
    score += 10;
  }
  return score;
}

function findMatchingCommandNameFromMeta(
  commandsMeta: Readonly<Record<string, DomainAttachmentUploadCommandMeta>>,
  entity: string,
  field: string,
  isUpdate: boolean
): string | undefined {
  let bestName: string | undefined;
  let bestScore = -1;
  for (const [name, meta] of Object.entries(commandsMeta)) {
    if (meta.targetEntity !== entity || meta.kind === 'delete') continue;
    const score = scoreUploadCommandCandidate(meta, field, isUpdate);
    if (score > bestScore) {
      bestScore = score;
      bestName = name;
    }
  }
  return bestName;
}

function findConventionalGuardKey(
  commandGuards: Readonly<Record<string, AuthGuardMeta>>,
  entity: string,
  isUpdate: boolean
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(commandGuards, entity)) return entity;
  const lowerEntity = entity.toLowerCase();
  const preferredPrefix = isUpdate ? 'update' : 'create';
  const fallbackPrefix = isUpdate ? 'create' : 'update';
  let fallbackMatch: string | undefined;
  for (const key of Object.keys(commandGuards)) {
    const lowerKey = key.toLowerCase();
    if (!lowerKey.endsWith(lowerEntity)) continue;
    if (lowerKey.startsWith(preferredPrefix)) return key;
    if (lowerKey.startsWith(fallbackPrefix) && !fallbackMatch) fallbackMatch = key;
  }
  return fallbackMatch;
}

function selectResolvedGuard(
  cmdName: string | undefined,
  commandGuards: Readonly<Record<string, AuthGuardMeta>> | undefined,
  options: DomainAttachmentUploadHandlerOptions<unknown>
): AuthGuardMeta | undefined {
  if (!cmdName || !commandGuards) return undefined;
  const guard = commandGuards[cmdName];
  if (!guard) return undefined;
  if (guard.mode !== 'public' || Boolean(guard.policies?.length)) return guard;
  if (options.publicCommands?.includes(cmdName) || !options.hasAuth) return guard;
  return undefined;
}

function resolveAttachmentUploadGuard(
  entity: string,
  field: string,
  recordId: string | undefined,
  options: DomainAttachmentUploadHandlerOptions<unknown>
): AuthGuardMeta {
  const custom = options.authGuardResolver?.({ entity, field, recordId });
  if (custom) return custom;
  const isUpdate = Boolean(recordId);
  const metaCmd = options.commandsMeta
    ? findMatchingCommandNameFromMeta(options.commandsMeta, entity, field, isUpdate)
    : undefined;
  const fromMeta = selectResolvedGuard(metaCmd, options.commandGuards, options);
  if (fromMeta) return fromMeta;
  const convCmd = options.commandGuards
    ? findConventionalGuardKey(options.commandGuards, entity, isUpdate)
    : undefined;
  const fromConv = selectResolvedGuard(convCmd, options.commandGuards, options);
  if (fromConv) return fromConv;
  return options.hasAuth ? { mode: 'required', roles: [] } : { mode: 'public', roles: [] };
}

function isFileLike(value: unknown): value is {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    'arrayBuffer' in value &&
    typeof value.arrayBuffer === 'function' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'size' in value &&
    typeof value.size === 'number'
  );
}

function isAttachmentValidationFailure(result: DomainAttachmentValidationResult): result is {
  readonly ok: false;
  readonly status: 400 | 413 | 415;
  readonly _tag: 'ValidationError' | 'PayloadTooLarge' | 'UnsupportedMediaType';
  readonly code: string;
  readonly message: string;
} {
  return result.ok === false && 'status' in result;
}

export async function handleDomainAttachmentUpload<ER = unknown>(
  req: Request,
  options: DomainAttachmentUploadHandlerOptions<ER>
): Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> }> {
  try {
    const formData = await req.formData();
    const rawEntity = formData.get('entity');
    const rawField = formData.get('field');
    const rawRecordId = formData.get('recordId');
    const rawExistingCount = formData.get('existingCount');
    const rawFile = formData.get('file');

    const entityName = typeof rawEntity === 'string' ? rawEntity.trim() : '';
    const fieldName = typeof rawField === 'string' ? rawField.trim() : '';
    const recordIdStr =
      typeof rawRecordId === 'string' && rawRecordId.trim().length > 0
        ? rawRecordId.trim()
        : undefined;

    if (!entityName || !fieldName || !isFileLike(rawFile)) {
      return {
        status: 400,
        body: {
          ok: false,
          error: normalizeDomainError(
            new DomainValidationError({
              message: 'Multipart form requires "entity", "field", and "file" entries',
            })
          ),
        },
      };
    }

    const entity = options.entityMeta[entityName];
    const binding = options.bindings[entityName];
    if (!entity || !binding) {
      return {
        status: 400,
        body: {
          ok: false,
          error: normalizeDomainError(
            new DomainValidationError({
              message: `Unknown entity "${entityName}"`,
            })
          ),
        },
      };
    }

    const guard = resolveAttachmentUploadGuard(entityName, fieldName, recordIdStr, options);
    const authSource = options.runtime ?? options.bridge;
    if (!authSource) {
      return {
        status: 500,
        body: {
          ok: false,
          error: normalizeDomainError(
            new DomainOperationError({
              tag: 'ConfigurationError',
              message: 'Attachment upload requires a runtime or repository bridge',
              httpStatus: 500,
            })
          ),
        },
      };
    }

    await requireDomainAccess(authSource, guard);

    const fieldMeta = entity.fields[fieldName];
    const mappedFieldId = binding.fields[fieldName];
    if (!fieldMeta || fieldMeta.type !== 'attachment' || !mappedFieldId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: normalizeDomainError(
            new DomainValidationError({
              message: `Unknown or non-attachment field "${entityName}.${fieldName}"`,
              field: fieldName,
            })
          ),
        },
      };
    }

    const existingCount =
      typeof rawExistingCount === 'string' && rawExistingCount.trim() !== ''
        ? Number.parseInt(rawExistingCount, 10)
        : 0;
    const contentType = rawFile.type || 'application/octet-stream';
    const attachmentSpec: AttachmentFieldSpec | undefined = fieldMeta.attachment ?? {
      accept: fieldMeta.accept,
      maxSizeMb: fieldMeta.maxSizeMb,
      maxFiles: fieldMeta.maxFiles,
    };
    const validation = validateDomainAttachment(
      attachmentSpec,
      {
        name: rawFile.name,
        contentType,
        size: rawFile.size,
      },
      Number.isFinite(existingCount) ? existingCount : 0
    );
    if (isAttachmentValidationFailure(validation)) {
      return {
        status: validation.status,
        body: {
          ok: false,
          error: {
            _tag: validation._tag,
            code: validation.code,
            category: 'validation',
            message: validation.message,
            httpStatus: validation.status,
            retryable: false,
            field: fieldName,
          },
        },
      };
    }

    const bytes = new Uint8Array(await rawFile.arrayBuffer());
    const fileName = rawFile.name || 'upload.bin';
    const uploadInput: DomainAttachmentUploadInput = {
      tableId: decodeTableId(binding.tableId),
      ...(binding.baseId ? { baseId: decodeBaseId(binding.baseId) } : {}),
      fieldId: decodeFieldId(mappedFieldId),
      ...(recordIdStr ? { recordId: decodeRecordId(recordIdStr) } : {}),
      name: fileName,
      filename: fileName,
      contentType,
      bytes,
    };

    const uploaded = options.runtime
      ? await options.runtime.runPromise(
          Effect.gen(function* () {
            const repo = yield* DomainRepositoryService;
            if (!repo.uploadAttachment) {
              return yield* Effect.fail(
                new DomainOperationError({
                  tag: 'UnsupportedOperation',
                  message: 'Repository does not support uploadAttachment',
                  httpStatus: 501,
                })
              );
            }
            return yield* repo.uploadAttachment(uploadInput);
          })
        )
      : options.bridge?.uploadAttachment
        ? await options.bridge.uploadAttachment(uploadInput)
        : await Effect.runPromise(
            Effect.fail(
              new DomainOperationError({
                tag: 'UnsupportedOperation',
                message: 'Bridge does not support uploadAttachment',
                httpStatus: 501,
              })
            )
          );

    return { status: 200, body: { ok: true, attachment: uploaded } };
  } catch (err) {
    const normalized = normalizeDomainError(err, 'AttachmentUploadError');
    return {
      status: normalized.httpStatus || domainErrorHttpStatus(err),
      body: { ok: false, error: normalized },
    };
  }
}

export function createDomainSseResponse<ER = unknown>(
  req: Request,
  channels: DomainEventChannel | ReadonlyArray<DomainEventChannel>,
  eventBusOrRuntime?:
    | DomainEventBus
    | DomainEventBusShape
    | ManagedRuntime.ManagedRuntime<DomainEventBusService, ER>
): Response {
  const encoder = new TextEncoder();
  const channelList = Array.isArray(channels) ? channels : [channels];
  const targetChannels = channelList.length > 0 ? channelList : ['*'];

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const unsubscribes: Array<() => void> = [];

      const safeEnqueue = (chunk: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        for (const unsub of unsubscribes) {
          try {
            unsub();
          } catch {
            // ignore
          }
        }
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      const heartbeat = setInterval(() => {
        safeEnqueue(': heartbeat\n\n');
      }, 15_000);

      safeEnqueue(`event: connected\ndata: ${JSON.stringify({ channels: targetChannels })}\n\n`);

      const onMessage = (channel: DomainEventChannel) => (payload: unknown) => {
        safeEnqueue(`event: ${channel}\ndata: ${JSON.stringify(payload ?? {})}\n\n`);
      };

      if (eventBusOrRuntime) {
        if (isManagedRuntimeCandidate(eventBusOrRuntime)) {
          for (const ch of targetChannels) {
            void eventBusOrRuntime
              .runPromise(
                Effect.gen(function* () {
                  const bus = yield* DomainEventBusService;
                  return yield* bus.subscribe(ch, onMessage(ch));
                })
              )
              .then((unsubEff) => {
                if (closed) {
                  void eventBusOrRuntime.runPromise(unsubEff()).catch(() => undefined);
                  return;
                }
                unsubscribes.push(() => {
                  void eventBusOrRuntime.runPromise(unsubEff()).catch(() => undefined);
                });
              })
              .catch(() => undefined);
          }
        } else if (
          'subscribe' in eventBusOrRuntime &&
          typeof eventBusOrRuntime.subscribe === 'function'
        ) {
          for (const ch of targetChannels) {
            const subResult = eventBusOrRuntime.subscribe(ch, onMessage(ch));
            if (typeof subResult === 'function') {
              unsubscribes.push(subResult);
            } else {
              void Effect.runPromise(subResult)
                .then((unsubFn) => {
                  if (closed) {
                    void Effect.runPromise(unsubFn()).catch(() => undefined);
                    return;
                  }
                  unsubscribes.push(() => {
                    void Effect.runPromise(unsubFn()).catch(() => undefined);
                  });
                })
                .catch(() => undefined);
            }
          }
        }
      }

      if (req.signal) {
        if (req.signal.aborted) {
          cleanup();
        } else {
          req.signal.addEventListener('abort', cleanup, { once: true });
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
