import * as Brand from 'effect/Brand';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as ManagedRuntime from 'effect/ManagedRuntime';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import type {
  HttpFetchHandler,
  HttpHandlerDomainLayerHandle,
  HttpHandlerDomainLayerOptions,
  PGliteDomainLayerHandle,
  PGliteDomainLayerOptions,
  StoryVerificationMode,
} from '../adapters/story-layers';
import { EntityId, isRejectionClass, type RejectionClass } from './branded-invariants';
import { compileCronToScheduleTiming } from './cron';
import {
  buildDefaultMockServicesLayer,
  CurrentActor,
  DomainAiService,
  DomainAuthResolver,
  DomainEventBus,
  DomainRepository,
  DomainTelemetryService,
  isExternalServiceDef,
  type DefaultDomainServices,
  type DefaultMockServicesBundle,
  type DefaultMockServicesOverrides,
  type DomainClockMockHandle,
  type DomainStoredRecord,
  type ExternalDefaultOutput,
  type ExternalServiceDef,
  type ExternalServiceMockRecorder,
  type RecordedAiCall,
  type RecordedEmail,
  type RecordedExternalCall,
  type RecordedHttpRequest,
} from './domain-services';
import {
  type CommandDef,
  type CommandInputType,
  type CommandRejectsType,
  type CommandReplyType,
  type CommandReplyValue,
  type DomainModelDef,
  type DomainSeedInput,
  type EntityDef,
  type PageDef,
  type PageParamsType,
  type PageQueriesType,
  type QueryDef,
  type QueryInputType,
  type QueryRowType,
  type RoutineDef,
  type WorkflowDef,
} from './dsl';
import { DomainServiceError, ValidationError } from './errors';
import {
  EmailSchema,
  RecordIdSchema,
  RoleNameSchema,
  UserIdSchema,
  withActorHelpers,
  type DomainActor,
  type DomainSession,
  type RoleName,
} from './primitives';
import type { SagaDef, SagaExecutionResult, SagaRejectSpec, SagaStepContext } from './saga';
import {
  createDomainModelEngine,
  createInMemoryDomainLayer,
  matchesPredicateList,
  type DomainEngineError,
  type DomainModelEngine,
  type DomainModelEngineOptions,
  type DomainPageLoadOutcome,
  type DomainQueryExecutionOutcome,
  type WorkflowExecutionSummary,
} from './runtime-engine';
import { isPolicyDef, type PolicyDef } from './transition-policy';
import type {
  BuiltinCommandRejectTag,
  CompiledScheduledTriggerIR,
  EntityLike,
  EntityRecordType,
  ErrorClass,
  ErrorClassInstance,
  EventDefLike,
  FieldRef,
  ScheduledTimingIR,
} from './types';

export type SagaInputType<S> = S extends { readonly input?: Schema.Decoder<infer TIn> }
  ? unknown extends TIn
    ? S extends { readonly run?: (ctx: SagaStepContext, input: infer TRunIn) => object }
      ? TRunIn
      : unknown
    : TIn
  : S extends { readonly run?: (ctx: SagaStepContext, input: infer TRunIn) => object }
    ? TRunIn
    : unknown;

export type SagaOutputType<S> = S extends {
  readonly run?: (ctx: SagaStepContext, input: never) => Effect.Effect<infer TOut, never, object>;
}
  ? TOut
  : S extends {
        readonly finalize?: (state: Readonly<Record<string, unknown>>, input: never) => infer TFin;
      }
    ? TFin
    : unknown;

// ---------------------------------------------------------------------------
// Public Type Helpers (zero `any`, zero `interface`, Branded-ID preserving)
// ---------------------------------------------------------------------------

export type StoryRefString = `$${string}`;
export type StorySeedRef = { readonly $ref: string; readonly $entity?: string };
export type TypedStorySeedRef<Ent extends string = string> = {
  readonly $ref: string;
  readonly $entity: Ent;
  readonly __storyRefEntity?: Ent;
};

type IsNonRecordValueBrand<T> =
  T extends Brand.Brand<'Email'>
    ? true
    : T extends Brand.Brand<'RoleName'>
      ? true
      : T extends Brand.Brand<'IsoDateTime'>
        ? true
        : T extends Brand.Brand<'NonNegativeAmount'>
          ? true
          : T extends Brand.Brand<'PositiveInt'>
            ? true
            : T extends Brand.Brand<'NonNegativeInt'>
              ? true
              : false;

type MatchingTypedStorySeedRef<B extends string> = B extends `${infer Ent}Id`
  ? TypedStorySeedRef<Ent>
  : TypedStorySeedRef<B>;

type UntypedSeedRefOnly = {
  readonly $ref: string;
  readonly $entity?: string;
  readonly __storyRefEntity?: never;
};

export type AllowStoryRef<T> = [T] extends [string & Brand.Brand<infer B>]
  ? IsNonRecordValueBrand<T> extends true
    ? T
    : T | StoryRefString | UntypedSeedRefOnly | MatchingTypedStorySeedRef<B>
  : T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<AllowStoryRef<Item>>
    : T extends Date
      ? T
      : T extends Readonly<Record<string, unknown>>
        ? { readonly [K in keyof T]: AllowStoryRef<T[K]> }
        : T;

export type StoryCommandInputArg<C> =
  unknown extends CommandInputType<C>
    ? Readonly<Record<string, unknown>>
    : AllowStoryRef<CommandInputType<C>>;

export type StoryQueryParamArg<Q> =
  unknown extends QueryInputType<Q>
    ? Readonly<Record<string, unknown>>
    : AllowStoryRef<QueryInputType<Q>>;

export type StoryPageParamArg<P> =
  unknown extends PageParamsType<P>
    ? Readonly<Record<string, unknown>>
    : AllowStoryRef<PageParamsType<P>>;

export type EventPayloadType<E> =
  E extends EventDefLike<string, infer TPayload> ? TPayload : Readonly<Record<string, unknown>>;

export type StoryActorSpec = {
  readonly userId: string;
  readonly roles: ReadonlyArray<string>;
  readonly email?: string;
  readonly profile?: Readonly<Record<string, unknown>>;
};

export type StorySpecMeta = {
  readonly feature?: string;
  readonly actor?: string;
  readonly goal?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly acceptanceCriteria?: ReadonlyArray<string>;
};

export type StoryRejectedErrorView<TErr = unknown> = {
  readonly _tag: string;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly error: TErr;
};

export type StoryRejectErrorArg<TTag extends string, TTarget> = TTarget extends RejectionClass
  ? ErrorClassInstance<TTarget>
  : TTarget extends ErrorClass<infer E>
    ? E
    : StoryRejectedErrorView<TTag>;

export type StorySagaLike = {
  readonly _kind: 'Saga';
  readonly name: string;
  readonly input?: Schema.Decoder<unknown>;
  readonly rejects?: ReadonlyArray<SagaRejectSpec>;
};

type ExtractSagaRejectSpecTag<Spec> = Spec extends string
  ? Spec
  : Spec extends { readonly _tag: infer Tag extends string }
    ? Tag
    : Spec extends { readonly rejectionMeta: { readonly tag: infer RTag extends string } }
      ? RTag
      : Spec extends { readonly name: infer Name extends string }
        ? Name
        : never;

export type SagaRejectTags<S> = S extends { readonly rejects?: ReadonlyArray<infer Item> }
  ? [Item] extends [never]
    ? BuiltinCommandRejectTag
    : BuiltinCommandRejectTag | ExtractSagaRejectSpecTag<Item>
  : BuiltinCommandRejectTag;

export type StoryRejectionTarget<TTags extends string = BuiltinCommandRejectTag> =
  | TTags
  | RejectionClass<TTags>
  | ErrorClass<Error & { readonly _tag: TTags }>;

export type StoryPageAliasKey<P> = keyof PageQueriesType<P> & string;

export type StoryPageAliasOutcome<P, K extends StoryPageAliasKey<P>> = {
  readonly query: string;
  readonly rows: ReadonlyArray<QueryRowType<PageQueriesType<P>[K]>>;
  readonly total: number;
  readonly hiddenFields: ReadonlyArray<string>;
};

export type ExternalStubArg<Fn> = Fn extends (
  input: infer In
) => Effect.Effect<infer Out, infer Err, object>
  ? ((input: In) => Effect.Effect<Out, Err> | Out | Promise<Out>) | Effect.Effect<Out, Err> | Out
  : unknown;

// ---------------------------------------------------------------------------
// Story Step & Summary AST
// ---------------------------------------------------------------------------

export const StoryReceivedEmailInputSchema = Schema.Struct({
  from: Schema.String,
  to: Schema.optional(Schema.String),
  subject: Schema.String,
  body: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  mailbox: Schema.optional(Schema.String),
  hasAttachment: Schema.optional(Schema.Boolean),
  attachments: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
});

export type StoryReceivedEmailInput = typeof StoryReceivedEmailInputSchema.Type;

export type StoryTriggerWebhookOptions = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly secret?: string;
  readonly description?: string;
};

export type StoryConnectorEventTarget =
  | EventDefLike
  | string
  | {
      readonly toolkit: string;
      readonly eventType: string;
      readonly alias?: string;
    };

export type StoryStepDef =
  | { readonly kind: 'given'; readonly seeds: DomainSeedInput; readonly description?: string }
  | {
      readonly kind: 'as';
      readonly actor: StoryActorSpec | DomainSession;
      readonly description?: string;
    }
  | { readonly kind: 'anonymous'; readonly description?: string }
  | {
      readonly kind: 'provide';
      readonly service: string;
      readonly layer: Layer.Any;
      readonly recorder?: ExternalServiceMockRecorder<object, object>;
      readonly description?: string;
    }
  | {
      readonly kind: 'withMocks';
      readonly mocks: DefaultMockServicesOverrides;
      readonly description?: string;
    }
  | {
      readonly kind: 'visitPage';
      readonly page: PageDef | string;
      readonly params?: Readonly<Record<string, unknown>>;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectPageAllowed';
      readonly predicate?: (outcome: DomainPageLoadOutcome) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectPageDenied';
      readonly errorTag?: 'Unauthorized' | 'Forbidden';
      readonly assertErr?: (err: StoryRejectedErrorView) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectPageData';
      readonly alias: string;
      readonly assertFn: (outcome: DomainQueryExecutionOutcome) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'when';
      readonly command: CommandDef | string;
      readonly input: Readonly<Record<string, unknown>>;
      readonly description?: string;
    }
  | {
      readonly kind: 'whenSaga';
      readonly saga: StorySagaLike | string;
      readonly input: unknown;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectOk';
      readonly assertReply?: (reply: unknown) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectReplied';
      readonly assertReply: (reply: unknown) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectReject';
      readonly errorTag: string;
      readonly pattern?: string | RegExp;
      readonly assertErr?: (err: unknown) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectEmitted';
      readonly event: EventDefLike | string;
      readonly predicate?: (payload: Readonly<Record<string, unknown>>) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'query';
      readonly query: QueryDef | string;
      readonly params?: Readonly<Record<string, unknown>>;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectRows';
      readonly matcher:
        | number
        | ((rows: ReadonlyArray<Readonly<Record<string, unknown>>>) => boolean | void);
      readonly description?: string;
    }
  | {
      readonly kind: 'expectHidden';
      readonly field: string;
      readonly fields: ReadonlyArray<string>;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectRecord';
      readonly entity: EntityLike | string;
      readonly id?: unknown;
      readonly predicate?: (record: Readonly<Record<string, unknown>>) => boolean;
      readonly assertRecord?: (record: Readonly<Record<string, unknown>>) => boolean | void;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectPolicy';
      readonly policy: PolicyDef | string;
      readonly fired?: boolean;
      readonly actions?: ReadonlyArray<string>;
      readonly minCount?: number;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectWorkflow';
      readonly workflowName: string;
      readonly fired?: boolean;
      readonly actions?: ReadonlyArray<string>;
      readonly minCount?: number;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectSagaCompensated';
      readonly saga: StorySagaLike | string;
      readonly steps?: ReadonlyArray<string>;
      readonly description?: string;
    }
  | {
      readonly kind: 'stubExternal';
      readonly service: ExternalServiceDef;
      readonly op: string;
      readonly handlerOrResult: unknown;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectExternalCall';
      readonly service: ExternalServiceDef | string;
      readonly op: string;
      readonly predicate?: (call: RecordedExternalCall) => boolean;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectEmailSent';
      readonly predicate?: (email: RecordedEmail) => boolean;
      readonly minCount?: number;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectHttpCalled';
      readonly predicate?: (req: RecordedHttpRequest) => boolean;
      readonly minCount?: number;
      readonly description?: string;
    }
  | {
      readonly kind: 'expectAiCalled';
      readonly predicate?: (call: RecordedAiCall) => boolean;
      readonly minCount?: number;
      readonly description?: string;
    }
  | {
      readonly kind: 'advanceTime';
      readonly duration: number | string;
      readonly ms: number;
      readonly description?: string;
    }
  | {
      readonly kind: 'clickButton';
      readonly entity: EntityLike | string;
      readonly id: unknown;
      readonly buttonField: string;
      readonly description?: string;
    }
  | {
      readonly kind: 'submitForm';
      readonly entity: EntityLike | string;
      readonly formView: string;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly description?: string;
    }
  | {
      readonly kind: 'triggerWebhook';
      readonly event: EventDefLike | string;
      readonly payload?: Readonly<Record<string, unknown>>;
      readonly headers?: Readonly<Record<string, string>>;
      readonly secret?: string;
      readonly description?: string;
    }
  | {
      readonly kind: 'triggerConnectorEvent';
      readonly event?: EventDefLike | string;
      readonly toolkit?: string;
      readonly eventType?: string;
      readonly alias?: string;
      readonly payload?: Readonly<Record<string, unknown>>;
      readonly description?: string;
    }
  | {
      readonly kind: 'receiveEmail';
      readonly email: StoryReceivedEmailInput;
      readonly description?: string;
    };

export type DeclarativeStoryDef = {
  readonly _kind: 'DeclarativeStory';
  readonly name: string;
  readonly feature?: string;
  readonly actor?: string;
  readonly goal?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly acceptanceCriteria?: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<StoryStepDef>;
};

export type StoryExpectPolicyOptions = {
  readonly fired?: boolean;
  readonly actions?: ReadonlyArray<string>;
  readonly minCount?: number;
  readonly description?: string;
};

export type StoryExpectWorkflowOptions = {
  readonly fired?: boolean;
  readonly actions?: ReadonlyArray<string>;
  readonly minCount?: number;
  readonly description?: string;
};

export type StoryExpectEmailOptions = {
  readonly minCount?: number;
  readonly description?: string;
};

export type StoryExpectHttpOptions = {
  readonly minCount?: number;
  readonly description?: string;
};

export type StoryExpectAiOptions = {
  readonly minCount?: number;
  readonly description?: string;
};

export type DeclarativeStoryBuilder<
  TCmd extends CommandDef = CommandDef<object, unknown, CommandReplyValue, BuiltinCommandRejectTag>,
  TQuery extends QueryDef = QueryDef,
  TPage extends PageDef = PageDef,
  TSaga extends StorySagaLike = StorySagaLike,
  TLastAction extends 'command' | 'saga' | 'page' | 'none' = 'none',
> = DeclarativeStoryDef & {
  readonly meta: (
    meta: StorySpecMeta
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly given: (
    seeds: DomainSeedInput,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly as: (
    actor: StoryActorSpec | DomainSession,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly anonymous: (
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly provide: {
    <Id, Shape>(
      service: Context.Service<Id, Shape>,
      impl: Shape,
      description?: string
    ): DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
    <Name extends string, Shape>(
      service: ExternalServiceDef<Name, Shape>,
      impl: Shape,
      description?: string
    ): DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
    <S>(
      layer: Layer.Layer<S>,
      description?: string
    ): DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  };
  readonly withMocks: (
    mocks: DefaultMockServicesOverrides,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly visitPage: <P extends PageDef>(
    page: P,
    params?: StoryPageParamArg<P>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, P, TSaga, 'page'>;
  readonly expectPageAllowed: (
    predicate?: (outcome: DomainPageLoadOutcome) => boolean | void,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectPageDenied: (
    errorTag?: 'Unauthorized' | 'Forbidden',
    assertErr?: (err: StoryRejectedErrorView) => boolean | void,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectPageData: <K extends StoryPageAliasKey<TPage>>(
    alias: K,
    assertFn: (outcome: StoryPageAliasOutcome<TPage, K>) => boolean | void,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly when: <C extends CommandDef>(
    command: C,
    input: StoryCommandInputArg<C>,
    description?: string
  ) => DeclarativeStoryBuilder<C, TQuery, TPage, TSaga, 'command'>;
  readonly whenSaga: <S extends StorySagaLike>(
    saga: S,
    input: AllowStoryRef<SagaInputType<S>>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, S, 'saga'>;
  readonly expectOk: (
    assertReply?: (
      reply: TLastAction extends 'saga' ? SagaOutputType<TSaga> : CommandReplyType<TCmd>
    ) => boolean | void,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectReplied: (
    assertReply: (
      reply: TLastAction extends 'saga' ? SagaOutputType<TSaga> : CommandReplyType<TCmd>
    ) => boolean | void,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectReject: <
    TTarget extends StoryRejectionTarget<
      TLastAction extends 'saga' ? SagaRejectTags<TSaga> : CommandRejectsType<TCmd>
    >,
  >(
    errorOrTag: TTarget,
    patternOrAssert?:
      | string
      | RegExp
      | ((err: StoryRejectErrorArg<string, TTarget>) => boolean | void),
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectEmitted: <E extends EventDefLike>(
    event: E,
    predicate?: (payload: EventPayloadType<E>) => boolean | void,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly query: <Q extends QueryDef>(
    query: Q,
    params?: StoryQueryParamArg<Q>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, Q, TPage, TSaga, TLastAction>;
  readonly expectRows: (
    matcher: number | ((rows: ReadonlyArray<QueryRowType<TQuery>>) => boolean | void),
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectHidden: (
    fields: string | ReadonlyArray<string>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectRecord: {
    <E extends EntityLike>(
      entity: E,
      predicate: (record: EntityRecordType<E['fields'], E['name']>) => boolean,
      assertRecord?:
        | ((record: EntityRecordType<E['fields'], E['name']>) => boolean | void)
        | string,
      description?: string
    ): DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
    <E extends EntityLike>(
      entity: E,
      id: AllowStoryRef<EntityId<E>>,
      assertRecord?:
        | ((record: EntityRecordType<E['fields'], E['name']>) => boolean | void)
        | string,
      description?: string
    ): DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  };
  readonly expectPolicy: (
    policy: PolicyDef | string,
    opts?: StoryExpectPolicyOptions
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectWorkflow: (
    workflow: WorkflowDef | PolicyDef | RoutineDef | string,
    opts?: StoryExpectWorkflowOptions
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectSagaCompensated: (
    saga?: TSaga | StorySagaLike | string,
    steps?: ReadonlyArray<string>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly stubExternal: <
    Name extends string,
    Shape extends Record<string, unknown>,
    Op extends keyof Shape & string,
  >(
    service: ExternalServiceDef<Name, Shape>,
    op: Op,
    handlerOrResult: ExternalStubArg<Shape[Op]>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectExternalCall: <
    Name extends string,
    Shape extends Record<string, unknown>,
    Op extends keyof Shape & string,
  >(
    service: ExternalServiceDef<Name, Shape> | string,
    op: Op,
    predicate?: (call: RecordedExternalCall) => boolean,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectEmailSent: (
    predicate?: (email: RecordedEmail) => boolean,
    optsOrDescription?: StoryExpectEmailOptions | string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectHttpCalled: (
    predicate?: (req: RecordedHttpRequest) => boolean,
    optsOrDescription?: StoryExpectHttpOptions | string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly expectAiCalled: (
    predicate?: (call: RecordedAiCall) => boolean,
    optsOrDescription?: StoryExpectAiOptions | string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly advanceTime: (
    durationOrMs: number | string,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly clickButton: <E extends EntityLike>(
    entity: E,
    id: AllowStoryRef<EntityId<E>>,
    buttonField: (keyof E['fields'] & string) | FieldRef<unknown>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly submitForm: <E extends EntityLike>(
    entity: E,
    formView: string,
    fields: Readonly<Record<string, unknown>>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly triggerWebhook: (
    event: EventDefLike | string,
    payload?: Readonly<Record<string, unknown>>,
    opts?: StoryTriggerWebhookOptions
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly triggerConnectorEvent: (
    target: StoryConnectorEventTarget,
    payload?: Readonly<Record<string, unknown>>,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
  readonly receiveEmail: (
    email: StoryReceivedEmailInput,
    description?: string
  ) => DeclarativeStoryBuilder<TCmd, TQuery, TPage, TSaga, TLastAction>;
};

export type StoryStepRunReport = {
  readonly index: number;
  readonly kind: StoryStepDef['kind'];
  readonly description: string;
  readonly ok: boolean;
  readonly detail?: string;
};

export type DeclarativeStoryResult = {
  readonly name: string;
  readonly ok: boolean;
  readonly stepsExecuted: number;
  readonly durationMs: number;
  readonly feature?: string;
  readonly actor?: string;
  readonly goal?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly acceptanceCriteria?: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<StoryStepRunReport>;
  readonly error?: string;
};

export type DeclarativeStoriesSummary = {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly mode?: StoryVerificationMode;
  readonly durationMs?: number;
  readonly results: ReadonlyArray<DeclarativeStoryResult>;
};

export type StoryFeatureSummary = {
  readonly feature: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly stories: ReadonlyArray<DeclarativeStoryResult>;
};

export type StoriesReport = {
  readonly generatedAt: string;
  readonly mode: StoryVerificationMode;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly durationMs: number;
  readonly features: ReadonlyArray<StoryFeatureSummary>;
  readonly tags: Readonly<Record<string, number>>;
  readonly stories: ReadonlyArray<DeclarativeStoryResult>;
};

export type RunDomainStoriesOptions = {
  /** Compiled handlers available to script steps in memory and PGlite stories. */
  readonly workflowScripts?: DomainModelEngineOptions['workflowScripts'];
  readonly mode?: StoryVerificationMode;
  readonly seeds?: DomainSeedInput;
  readonly includeModelSeeds?: boolean;
  readonly mocks?: DefaultMockServicesOverrides;
  readonly pglite?: PGliteDomainLayerOptions;
  readonly http?: HttpHandlerDomainLayerOptions & {
    readonly handler?: HttpFetchHandler;
    readonly fetchHandler?: HttpFetchHandler;
    readonly recordResolver?: (
      entityName: string,
      id: string,
      actor: DomainSession | null
    ) => Promise<Readonly<Record<string, unknown>> | undefined>;
  };
  readonly extraLayers?: ReadonlyArray<Layer.Any>;
};

// ---------------------------------------------------------------------------
// Utility & Narrowing Helpers (zero `as` casts)
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStorySpecMeta(value: unknown): value is StorySpecMeta {
  if (!isPlainRecord(value) || Array.isArray(value)) return false;
  if ('kind' in value || '_kind' in value) return false;
  return (
    typeof value.feature === 'string' ||
    typeof value.actor === 'string' ||
    typeof value.goal === 'string' ||
    Array.isArray(value.tags) ||
    Array.isArray(value.acceptanceCriteria) ||
    Object.keys(value).length === 0
  );
}

function isStoryStepValue(value: unknown): value is StoryStepDef {
  return isPlainRecord(value) && typeof value.kind === 'string';
}

export function isDeclarativeStoryDef(value: unknown): value is DeclarativeStoryDef {
  return (
    isPlainRecord(value) &&
    value._kind === 'DeclarativeStory' &&
    typeof value.name === 'string' &&
    Array.isArray(value.steps)
  );
}

function resolveRejectionTagName(target: unknown): string {
  if (typeof target === 'string') return target;
  if (isRejectionClass(target)) {
    return target.rejectionMeta.tag;
  }
  if (isPlainRecord(target) || typeof target === 'function') {
    const descMeta = Object.getOwnPropertyDescriptor(target, 'rejectionMeta')?.value;
    if (isPlainRecord(descMeta) && typeof descMeta.tag === 'string') {
      return descMeta.tag;
    }
    const descTag = Object.getOwnPropertyDescriptor(target, '_tag')?.value;
    if (typeof descTag === 'string' && descTag.length > 0) {
      return descTag;
    }
    const descName = Object.getOwnPropertyDescriptor(target, 'name')?.value;
    if (typeof descName === 'string' && descName.length > 0) {
      return descName;
    }
  }
  return String(target);
}

const STORY_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  msec: 1,
  msecs: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  wk: 604_800_000,
  wks: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

export function parseStoryDurationMs(durationOrMs: number | string): number {
  if (typeof durationOrMs === 'number') {
    if (!Number.isFinite(durationOrMs) || durationOrMs < 0) {
      throw new ValidationError({
        message: `Invalid advanceTime duration '${String(durationOrMs)}'`,
      });
    }
    return durationOrMs;
  }
  const trimmed = durationOrMs.trim();
  const match =
    /^(\d+(?:\.\d+)?)\s*(ms|msec|msecs|millisecond|milliseconds|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/i.exec(
      trimmed
    );
  if (!match) {
    throw new ValidationError({
      message: `Invalid duration string '${durationOrMs}'. Expected e.g. '500ms', '30s', '5m', '2h', '7d', '1w', '30 days'.`,
    });
  }
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const factor = STORY_DURATION_UNIT_MS[unit] ?? 604_800_000;
  return Math.round(value * factor);
}

// ---------------------------------------------------------------------------
// Step Factories & Fluent DeclarativeStoryBuilder
// ---------------------------------------------------------------------------

function makeGivenStep(seeds: DomainSeedInput, description?: string): StoryStepDef {
  return { kind: 'given', seeds, ...(description ? { description } : {}) };
}

function makeAsStep(actor: StoryActorSpec | DomainSession, description?: string): StoryStepDef {
  return { kind: 'as', actor, ...(description ? { description } : {}) };
}

function makeAnonymousStep(description?: string): StoryStepDef {
  return { kind: 'anonymous', ...(description ? { description } : {}) };
}

function toAnyLayer(layer: object): Layer.Any;
function toAnyLayer(layer: object): object {
  return layer;
}

function toTypedPredicate(
  fn: object | undefined
): ((arg: Readonly<Record<string, unknown>>) => boolean) | undefined;
function toTypedPredicate(fn: object | undefined): object | undefined {
  return fn;
}

function toTypedRowArrayAssertion(
  fn: number | object
): number | ((rows: ReadonlyArray<Readonly<Record<string, unknown>>>) => boolean | void);
function toTypedRowArrayAssertion(fn: number | object): number | object {
  return fn;
}

function toTypedRecordAssert(
  fn: object | undefined
): ((rec: Readonly<Record<string, unknown>>) => boolean | void) | undefined;
function toTypedRecordAssert(fn: object | undefined): object | undefined {
  return fn;
}

function toTypedReplyAssert(
  fn: object | undefined
): ((reply: unknown) => boolean | void) | undefined;
function toTypedReplyAssert(fn: object | undefined): object | undefined {
  return fn;
}

function toTypedPageOutcomeAssert(
  fn: object
): (outcome: DomainQueryExecutionOutcome) => boolean | void;
function toTypedPageOutcomeAssert(fn: object): object {
  return fn;
}

function toTypedEventPayloadPredicate(
  fn: object | undefined
): ((payload: Readonly<Record<string, unknown>>) => boolean | void) | undefined;
function toTypedEventPayloadPredicate(fn: object | undefined): object | undefined {
  return fn;
}

function toTypedErrAssert(fn: object | undefined): ((err: unknown) => boolean | void) | undefined;
function toTypedErrAssert(fn: object | undefined): object | undefined {
  return fn;
}

function toGenericCommandDef(cmd: CommandDef | string): CommandDef | string;
function toGenericCommandDef(cmd: object | string): object | string {
  return cmd;
}

function toGenericQueryDef(q: QueryDef | string): QueryDef | string;
function toGenericQueryDef(q: object | string): object | string {
  return q;
}

function toGenericPageDef(p: PageDef | string): PageDef | string;
function toGenericPageDef(p: object | string): object | string {
  return p;
}

function toGenericExternalDef(svc: object): ExternalServiceDef;
function toGenericExternalDef(svc: object): object {
  return svc;
}

function toEngineSagaDef(saga: StorySagaLike): SagaDef;
function toEngineSagaDef(saga: object): object {
  return saga;
}

function toGenericRecorder(rec: object): ExternalServiceMockRecorder<object, object>;
function toGenericRecorder(rec: object): object {
  return rec;
}

function isLayerLike(val: unknown): val is Layer.Any {
  return Layer.isLayer(val);
}

function isContextServiceLike(val: unknown): val is Context.Service<object, object> {
  return isPlainRecord(val) || typeof val === 'function';
}

function makeServiceLayer(svc: object, impl: unknown): Layer.Any {
  return toAnyLayer(Reflect.apply(Layer.succeed, Layer, [svc, impl]));
}

function makeProvideStep(
  serviceOrLayer: unknown,
  implOrDesc?: unknown,
  maybeDesc?: string
): StoryStepDef {
  if (isLayerLike(serviceOrLayer)) {
    const desc = typeof implOrDesc === 'string' ? implOrDesc : undefined;
    return {
      kind: 'provide',
      service: 'Layer',
      layer: serviceOrLayer,
      ...(desc ? { description: desc } : {}),
    };
  }
  if (isExternalServiceDef(serviceOrLayer) && isPlainRecord(implOrDesc)) {
    const recorder = serviceOrLayer.mockWithRecorder(implOrDesc);
    return {
      kind: 'provide',
      service: serviceOrLayer.name,
      layer: toAnyLayer(recorder.layer),
      recorder: toGenericRecorder(recorder),
      ...(maybeDesc ? { description: maybeDesc } : {}),
    };
  }
  if (isContextServiceLike(serviceOrLayer)) {
    const keyVal = Object.getOwnPropertyDescriptor(serviceOrLayer, 'key')?.value;
    const svcName = typeof keyVal === 'string' ? keyVal : 'CustomService';
    const layer = makeServiceLayer(serviceOrLayer, implOrDesc);
    return {
      kind: 'provide',
      service: svcName,
      layer,
      ...(maybeDesc ? { description: maybeDesc } : {}),
    };
  }
  throw new ValidationError({
    message: 'Story.provide expects (Context.Service, impl), (ExternalService, impl), or (Layer)',
  });
}

function makeWithMocksStep(
  mocks: DefaultMockServicesOverrides,
  description?: string
): StoryStepDef {
  return { kind: 'withMocks', mocks, ...(description ? { description } : {}) };
}

function makeVisitPageStep(
  page: PageDef | string,
  params?: unknown,
  description?: string
): StoryStepDef {
  return {
    kind: 'visitPage',
    page: toGenericPageDef(page),
    ...(isPlainRecord(params) ? { params } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectPageAllowedStep(
  predicate?: (outcome: DomainPageLoadOutcome) => boolean | void,
  description?: string
): StoryStepDef {
  return {
    kind: 'expectPageAllowed',
    ...(predicate ? { predicate } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectPageDeniedStep(
  errorTag?: 'Unauthorized' | 'Forbidden',
  assertErr?: (err: StoryRejectedErrorView) => boolean | void,
  description?: string
): StoryStepDef {
  return {
    kind: 'expectPageDenied',
    ...(errorTag ? { errorTag } : {}),
    ...(assertErr ? { assertErr } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectPageDataStep(
  alias: string,
  assertFn: object,
  description?: string
): StoryStepDef {
  return {
    kind: 'expectPageData',
    alias,
    assertFn: toTypedPageOutcomeAssert(assertFn),
    ...(description ? { description } : {}),
  };
}

function makeWhenStep(
  command: CommandDef | string,
  input: unknown,
  description?: string
): StoryStepDef {
  return {
    kind: 'when',
    command: toGenericCommandDef(command),
    input: isPlainRecord(input) ? input : {},
    ...(description ? { description } : {}),
  };
}

function makeWhenSagaStep(
  saga: StorySagaLike | string,
  input: unknown,
  description?: string
): StoryStepDef {
  return {
    kind: 'whenSaga',
    saga,
    input,
    ...(description ? { description } : {}),
  };
}

function makeExpectOkStep(assertReply?: object, description?: string): StoryStepDef {
  return {
    kind: 'expectOk',
    ...(assertReply ? { assertReply: toTypedReplyAssert(assertReply) } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectRepliedStep(assertReply: object, description?: string): StoryStepDef {
  return {
    kind: 'expectReplied',
    assertReply: toTypedReplyAssert(assertReply)!,
    ...(description ? { description } : {}),
  };
}

function makeExpectRejectStep(
  errorOrTag: unknown,
  patternOrAssert?: string | RegExp | object,
  description?: string
): StoryStepDef {
  const errorTag = resolveRejectionTagName(errorOrTag);
  const pattern =
    typeof patternOrAssert === 'string' || patternOrAssert instanceof RegExp
      ? patternOrAssert
      : undefined;
  const assertErr =
    typeof patternOrAssert === 'function' ? toTypedErrAssert(patternOrAssert) : undefined;
  return {
    kind: 'expectReject',
    errorTag,
    ...(pattern !== undefined ? { pattern } : {}),
    ...(assertErr ? { assertErr } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectEmittedStep(
  event: EventDefLike | string,
  predicate?: object,
  description?: string
): StoryStepDef {
  return {
    kind: 'expectEmitted',
    event,
    ...(predicate ? { predicate: toTypedEventPayloadPredicate(predicate) } : {}),
    ...(description ? { description } : {}),
  };
}

function makeQueryStep(
  query: QueryDef | string,
  params?: unknown,
  description?: string
): StoryStepDef {
  return {
    kind: 'query',
    query: toGenericQueryDef(query),
    ...(isPlainRecord(params) ? { params } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectRowsStep(matcher: number | object, description?: string): StoryStepDef {
  return {
    kind: 'expectRows',
    matcher: toTypedRowArrayAssertion(matcher),
    ...(description ? { description } : {}),
  };
}

function makeExpectHiddenStep(
  fields: string | ReadonlyArray<string>,
  description?: string
): StoryStepDef {
  const fieldList = Array.isArray(fields) ? [...fields] : [String(fields)];
  return {
    kind: 'expectHidden',
    field: fieldList.join(', '),
    fields: fieldList,
    ...(description ? { description } : {}),
  };
}

function makeExpectRecordStep(
  entity: EntityLike | string,
  idOrPredicate: unknown,
  assertOrDesc?: unknown,
  maybeDesc?: string
): StoryStepDef {
  const description = typeof assertOrDesc === 'string' ? assertOrDesc : maybeDesc;
  const assertRecord =
    typeof assertOrDesc === 'function' ? toTypedRecordAssert(assertOrDesc) : undefined;
  if (typeof idOrPredicate === 'function') {
    return {
      kind: 'expectRecord',
      entity,
      predicate: toTypedPredicate(idOrPredicate),
      ...(assertRecord ? { assertRecord } : {}),
      ...(description ? { description } : {}),
    };
  }
  return {
    kind: 'expectRecord',
    entity,
    id: idOrPredicate,
    ...(assertRecord ? { assertRecord } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectPolicyStep(
  policy: PolicyDef | string,
  opts: StoryExpectPolicyOptions = {}
): StoryStepDef {
  return {
    kind: 'expectPolicy',
    policy,
    ...(opts.fired !== undefined ? { fired: opts.fired } : {}),
    ...(opts.actions ? { actions: opts.actions } : {}),
    ...(opts.minCount !== undefined ? { minCount: opts.minCount } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };
}

function makeExpectWorkflowStep(
  workflowOrName: WorkflowDef | PolicyDef | RoutineDef | string,
  opts: StoryExpectWorkflowOptions = {}
): StoryStepDef {
  const workflowName = typeof workflowOrName === 'string' ? workflowOrName : workflowOrName.name;
  return {
    kind: 'expectWorkflow',
    workflowName,
    ...(opts.fired !== undefined ? { fired: opts.fired } : {}),
    ...(opts.actions ? { actions: opts.actions } : {}),
    ...(opts.minCount !== undefined ? { minCount: opts.minCount } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };
}

function makeExpectSagaCompensatedStep(
  saga: StorySagaLike | string | undefined,
  steps?: ReadonlyArray<string>,
  description?: string
): StoryStepDef {
  return {
    kind: 'expectSagaCompensated',
    saga: saga ?? '*',
    ...(steps ? { steps } : {}),
    ...(description ? { description } : {}),
  };
}

function makeStubExternalStep(
  service: ExternalServiceDef,
  op: string,
  handlerOrResult: unknown,
  description?: string
): StoryStepDef {
  return {
    kind: 'stubExternal',
    service: toGenericExternalDef(service),
    op,
    handlerOrResult,
    ...(description ? { description } : {}),
  };
}

function makeExpectExternalCallStep(
  service: ExternalServiceDef | string,
  op: string,
  predicate?: (call: RecordedExternalCall) => boolean,
  description?: string
): StoryStepDef {
  return {
    kind: 'expectExternalCall',
    service: typeof service === 'string' ? service : toGenericExternalDef(service),
    op,
    ...(predicate ? { predicate } : {}),
    ...(description ? { description } : {}),
  };
}

function makeExpectEmailSentStep(
  predicate?: (email: RecordedEmail) => boolean,
  optsOrDescription?: StoryExpectEmailOptions | string
): StoryStepDef {
  const opts: StoryExpectEmailOptions =
    typeof optsOrDescription === 'string'
      ? { description: optsOrDescription }
      : (optsOrDescription ?? {});
  return {
    kind: 'expectEmailSent',
    ...(predicate ? { predicate } : {}),
    ...(opts.minCount !== undefined ? { minCount: opts.minCount } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };
}

function makeExpectHttpCalledStep(
  predicate?: (req: RecordedHttpRequest) => boolean,
  optsOrDescription?: StoryExpectHttpOptions | string
): StoryStepDef {
  const opts: StoryExpectHttpOptions =
    typeof optsOrDescription === 'string'
      ? { description: optsOrDescription }
      : (optsOrDescription ?? {});
  return {
    kind: 'expectHttpCalled',
    ...(predicate ? { predicate } : {}),
    ...(opts.minCount !== undefined ? { minCount: opts.minCount } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };
}

function makeExpectAiCalledStep(
  predicate?: (call: RecordedAiCall) => boolean,
  optsOrDescription?: StoryExpectAiOptions | string
): StoryStepDef {
  const opts: StoryExpectAiOptions =
    typeof optsOrDescription === 'string'
      ? { description: optsOrDescription }
      : (optsOrDescription ?? {});
  return {
    kind: 'expectAiCalled',
    ...(predicate ? { predicate } : {}),
    ...(opts.minCount !== undefined ? { minCount: opts.minCount } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };
}

function makeAdvanceTimeStep(durationOrMs: number | string, description?: string): StoryStepDef {
  const ms = parseStoryDurationMs(durationOrMs);
  return {
    kind: 'advanceTime',
    duration: durationOrMs,
    ms,
    ...(description ? { description } : {}),
  };
}

function makeClickButtonStep(
  entity: EntityLike | string,
  id: unknown,
  buttonField: string | FieldRef<unknown>,
  description?: string
): StoryStepDef {
  return {
    kind: 'clickButton',
    entity,
    id,
    buttonField: typeof buttonField === 'string' ? buttonField : buttonField.__field,
    ...(description ? { description } : {}),
  };
}

function makeSubmitFormStep(
  entity: EntityLike | string,
  formView: string,
  fields: Readonly<Record<string, unknown>>,
  description?: string
): StoryStepDef {
  return {
    kind: 'submitForm',
    entity,
    formView,
    fields,
    ...(description ? { description } : {}),
  };
}

function makeTriggerWebhookStep(
  event: EventDefLike | string,
  payload?: Readonly<Record<string, unknown>>,
  opts: StoryTriggerWebhookOptions = {}
): StoryStepDef {
  return {
    kind: 'triggerWebhook',
    event,
    ...(payload ? { payload } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.secret !== undefined ? { secret: opts.secret } : {}),
    ...(opts.description ? { description: opts.description } : {}),
  };
}

function isConnectorEventSpecObject(target: StoryConnectorEventTarget): target is {
  readonly toolkit: string;
  readonly eventType: string;
  readonly alias?: string;
} {
  return (
    typeof target === 'object' &&
    target !== null &&
    'toolkit' in target &&
    'eventType' in target &&
    !('_kind' in target)
  );
}

function makeTriggerConnectorEventStep(
  target: StoryConnectorEventTarget,
  payload?: Readonly<Record<string, unknown>>,
  description?: string
): StoryStepDef {
  if (isConnectorEventSpecObject(target)) {
    return {
      kind: 'triggerConnectorEvent',
      toolkit: target.toolkit,
      eventType: target.eventType,
      ...(target.alias ? { alias: target.alias } : {}),
      ...(payload ? { payload } : {}),
      ...(description ? { description } : {}),
    };
  }
  return {
    kind: 'triggerConnectorEvent',
    event: target,
    ...(payload ? { payload } : {}),
    ...(description ? { description } : {}),
  };
}

function makeReceiveEmailStep(email: StoryReceivedEmailInput, description?: string): StoryStepDef {
  return {
    kind: 'receiveEmail',
    email,
    ...(description ? { description } : {}),
  };
}

function createStoryBuilder(
  name: string,
  meta: StorySpecMeta,
  steps: ReadonlyArray<StoryStepDef>
): DeclarativeStoryBuilder;
function createStoryBuilder(
  name: string,
  meta: StorySpecMeta,
  steps: ReadonlyArray<StoryStepDef>
): object {
  const append = (step: StoryStepDef) => createStoryBuilder(name, meta, [...steps, step]);

  return {
    _kind: 'DeclarativeStory' as const,
    name,
    ...(meta.feature ? { feature: meta.feature } : {}),
    ...(meta.actor ? { actor: meta.actor } : {}),
    ...(meta.goal ? { goal: meta.goal } : {}),
    ...(meta.tags ? { tags: meta.tags } : {}),
    ...(meta.acceptanceCriteria ? { acceptanceCriteria: meta.acceptanceCriteria } : {}),
    steps,
    meta: (nextMeta: StorySpecMeta) => createStoryBuilder(name, { ...meta, ...nextMeta }, steps),
    given: (seeds: DomainSeedInput, desc?: string) => append(makeGivenStep(seeds, desc)),
    as: (actor: StoryActorSpec | DomainSession, desc?: string) => append(makeAsStep(actor, desc)),
    anonymous: (desc?: string) => append(makeAnonymousStep(desc)),
    provide: (svc: unknown, implOrDesc?: unknown, desc?: string) =>
      append(makeProvideStep(svc, implOrDesc, desc)),
    withMocks: (mocks: DefaultMockServicesOverrides, desc?: string) =>
      append(makeWithMocksStep(mocks, desc)),
    visitPage: (page: PageDef | string, params?: unknown, desc?: string) =>
      append(makeVisitPageStep(page, params, desc)),
    expectPageAllowed: (pred?: (outcome: DomainPageLoadOutcome) => boolean | void, desc?: string) =>
      append(makeExpectPageAllowedStep(pred, desc)),
    expectPageDenied: (
      tag?: 'Unauthorized' | 'Forbidden',
      assertErr?: (err: StoryRejectedErrorView) => boolean | void,
      desc?: string
    ) => append(makeExpectPageDeniedStep(tag, assertErr, desc)),
    expectPageData: (alias: string, assertFn: object, desc?: string) =>
      append(makeExpectPageDataStep(alias, assertFn, desc)),
    when: (cmd: CommandDef | string, input: unknown, desc?: string) =>
      append(makeWhenStep(cmd, input, desc)),
    whenSaga: (saga: StorySagaLike | string, input: unknown, desc?: string) =>
      append(makeWhenSagaStep(saga, input, desc)),
    expectOk: (assertReply?: object, desc?: string) => append(makeExpectOkStep(assertReply, desc)),
    expectReplied: (assertReply: object, desc?: string) =>
      append(makeExpectRepliedStep(assertReply, desc)),
    expectReject: (
      errorOrTag: unknown,
      patternOrAssert?: string | RegExp | object,
      desc?: string
    ) => append(makeExpectRejectStep(errorOrTag, patternOrAssert, desc)),
    expectEmitted: (ev: EventDefLike | string, pred?: object, desc?: string) =>
      append(makeExpectEmittedStep(ev, pred, desc)),
    query: (q: QueryDef | string, params?: unknown, desc?: string) =>
      append(makeQueryStep(q, params, desc)),
    expectRows: (matcher: number | object, desc?: string) =>
      append(makeExpectRowsStep(matcher, desc)),
    expectHidden: (fields: string | ReadonlyArray<string>, desc?: string) =>
      append(makeExpectHiddenStep(fields, desc)),
    expectRecord: (
      entity: EntityLike | string,
      idOrPred: unknown,
      assertOrDesc?: unknown,
      desc?: string
    ) => append(makeExpectRecordStep(entity, idOrPred, assertOrDesc, desc)),
    expectPolicy: (policy: PolicyDef | string, opts?: StoryExpectPolicyOptions) =>
      append(makeExpectPolicyStep(policy, opts)),
    expectWorkflow: (
      workflow: WorkflowDef | PolicyDef | RoutineDef | string,
      opts?: StoryExpectWorkflowOptions
    ) => append(makeExpectWorkflowStep(workflow, opts)),
    expectSagaCompensated: (
      saga?: StorySagaLike | string,
      expectedSteps?: ReadonlyArray<string>,
      desc?: string
    ) => append(makeExpectSagaCompensatedStep(saga, expectedSteps, desc)),
    stubExternal: (svc: ExternalServiceDef, op: string, handlerOrRes: unknown, desc?: string) =>
      append(makeStubExternalStep(svc, op, handlerOrRes, desc)),
    expectExternalCall: (
      svc: ExternalServiceDef | string,
      op: string,
      pred?: (c: RecordedExternalCall) => boolean,
      desc?: string
    ) => append(makeExpectExternalCallStep(svc, op, pred, desc)),
    expectEmailSent: (
      pred?: (e: RecordedEmail) => boolean,
      optsOrDesc?: StoryExpectEmailOptions | string
    ) => append(makeExpectEmailSentStep(pred, optsOrDesc)),
    expectHttpCalled: (
      pred?: (r: RecordedHttpRequest) => boolean,
      optsOrDesc?: StoryExpectHttpOptions | string
    ) => append(makeExpectHttpCalledStep(pred, optsOrDesc)),
    expectAiCalled: (
      pred?: (c: RecordedAiCall) => boolean,
      optsOrDesc?: StoryExpectAiOptions | string
    ) => append(makeExpectAiCalledStep(pred, optsOrDesc)),
    advanceTime: (durationOrMs: number | string, desc?: string) =>
      append(makeAdvanceTimeStep(durationOrMs, desc)),
    clickButton: (
      entity: EntityLike | string,
      id: unknown,
      buttonField: string | FieldRef<unknown>,
      desc?: string
    ) => append(makeClickButtonStep(entity, id, buttonField, desc)),
    submitForm: (
      entity: EntityLike | string,
      formView: string,
      fields: Readonly<Record<string, unknown>>,
      desc?: string
    ) => append(makeSubmitFormStep(entity, formView, fields, desc)),
    triggerWebhook: (
      event: EventDefLike | string,
      payload?: Readonly<Record<string, unknown>>,
      opts?: StoryTriggerWebhookOptions
    ) => append(makeTriggerWebhookStep(event, payload, opts)),
    triggerConnectorEvent: (
      target: StoryConnectorEventTarget,
      payload?: Readonly<Record<string, unknown>>,
      desc?: string
    ) => append(makeTriggerConnectorEventStep(target, payload, desc)),
    receiveEmail: (email: StoryReceivedEmailInput, desc?: string) =>
      append(makeReceiveEmailStep(email, desc)),
  };
}

function defineStory(name: string): DeclarativeStoryBuilder;
function defineStory(name: string, meta: StorySpecMeta): DeclarativeStoryBuilder;
function defineStory(name: string, steps: ReadonlyArray<StoryStepDef>): DeclarativeStoryDef;
function defineStory(
  name: string,
  meta: StorySpecMeta,
  steps: ReadonlyArray<StoryStepDef>
): DeclarativeStoryDef;
function defineStory(name: string, ...steps: ReadonlyArray<StoryStepDef>): DeclarativeStoryDef;
function defineStory(
  name: string,
  meta: StorySpecMeta,
  ...steps: ReadonlyArray<StoryStepDef>
): DeclarativeStoryDef;
function defineStory(
  name: string,
  first?: StorySpecMeta | StoryStepDef | ReadonlyArray<StoryStepDef>,
  ...rest: ReadonlyArray<StoryStepDef | ReadonlyArray<StoryStepDef>>
): DeclarativeStoryBuilder | DeclarativeStoryDef {
  let meta: StorySpecMeta = {};
  const collected: StoryStepDef[] = [];

  if (first !== undefined) {
    if (Array.isArray(first)) {
      for (const s of first) {
        if (isStoryStepValue(s)) collected.push(s);
      }
    } else if (isStoryStepValue(first)) {
      collected.push(first);
    } else if (isStorySpecMeta(first)) {
      meta = first;
    }
  }

  for (const item of rest) {
    if (Array.isArray(item)) {
      for (const s of item) {
        if (isStoryStepValue(s)) collected.push(s);
      }
    } else if (isStoryStepValue(item)) {
      collected.push(item);
    }
  }

  if (collected.length === 0) {
    return createStoryBuilder(name, meta, []);
  }

  return {
    _kind: 'DeclarativeStory',
    name,
    ...(meta.feature ? { feature: meta.feature } : {}),
    ...(meta.actor ? { actor: meta.actor } : {}),
    ...(meta.goal ? { goal: meta.goal } : {}),
    ...(meta.tags ? { tags: meta.tags } : {}),
    ...(meta.acceptanceCriteria ? { acceptanceCriteria: meta.acceptanceCriteria } : {}),
    steps: collected,
  };
}

function wrapExpectRejectFn(): {
  <
    C extends CommandDef = CommandDef<object, unknown, CommandReplyValue, BuiltinCommandRejectTag>,
    TTarget extends StoryRejectionTarget<CommandRejectsType<C>> = StoryRejectionTarget<
      CommandRejectsType<C>
    >,
  >(
    errorOrTag: TTarget,
    patternOrAssert?:
      | string
      | RegExp
      | ((err: StoryRejectErrorArg<string, TTarget>) => boolean | void),
    description?: string
  ): StoryStepDef;
};
function wrapExpectRejectFn(): object {
  return makeExpectRejectStep;
}

function wrapExpectRecordFn(): {
  <E extends EntityLike>(
    entity: E,
    predicate: (record: EntityRecordType<E['fields'], E['name']>) => boolean,
    assertRecord?: ((record: EntityRecordType<E['fields'], E['name']>) => boolean | void) | string,
    description?: string
  ): StoryStepDef;
  <E extends EntityLike>(
    entity: E,
    id: AllowStoryRef<EntityId<E>>,
    assertRecord?: ((record: EntityRecordType<E['fields'], E['name']>) => boolean | void) | string,
    description?: string
  ): StoryStepDef;
};
function wrapExpectRecordFn(): object {
  return makeExpectRecordStep;
}

function wrapProvideFn(): {
  <Id, Shape>(service: Context.Service<Id, Shape>, impl: Shape, description?: string): StoryStepDef;
  <Name extends string, Shape>(
    service: ExternalServiceDef<Name, Shape>,
    impl: Shape,
    description?: string
  ): StoryStepDef;
  <S>(layer: Layer.Layer<S>, description?: string): StoryStepDef;
};
function wrapProvideFn(): object {
  return makeProvideStep;
}

export const Story = {
  define: defineStory,
  ref<E extends EntityLike>(entity: E, key: string): TypedStorySeedRef<E['name']> {
    return { $ref: key, $entity: entity.name };
  },
  given(seeds: DomainSeedInput, description?: string): StoryStepDef {
    return makeGivenStep(seeds, description);
  },
  as(actor: StoryActorSpec | DomainSession, description?: string): StoryStepDef {
    return makeAsStep(actor, description);
  },
  anonymous(description?: string): StoryStepDef {
    return makeAnonymousStep(description);
  },
  provide: wrapProvideFn(),
  withMocks(mocks: DefaultMockServicesOverrides, description?: string): StoryStepDef {
    return makeWithMocksStep(mocks, description);
  },
  visitPage<P extends PageDef>(
    page: P,
    params?: StoryPageParamArg<P>,
    description?: string
  ): StoryStepDef {
    return makeVisitPageStep(page, params, description);
  },
  expectPageAllowed(
    predicate?: (outcome: DomainPageLoadOutcome) => boolean | void,
    description?: string
  ): StoryStepDef {
    return makeExpectPageAllowedStep(predicate, description);
  },
  expectPageDenied(
    errorTag?: 'Unauthorized' | 'Forbidden',
    assertErr?: (err: StoryRejectedErrorView) => boolean | void,
    description?: string
  ): StoryStepDef {
    return makeExpectPageDeniedStep(errorTag, assertErr, description);
  },
  expectPageData<
    P extends PageDef = PageDef,
    K extends StoryPageAliasKey<P> = StoryPageAliasKey<P>,
  >(
    alias: K,
    assertFn: (outcome: StoryPageAliasOutcome<P, K>) => boolean | void,
    description?: string
  ): StoryStepDef {
    return makeExpectPageDataStep(alias, assertFn, description);
  },
  when<C extends CommandDef>(
    command: C,
    input: StoryCommandInputArg<C>,
    description?: string
  ): StoryStepDef {
    return makeWhenStep(command, input, description);
  },
  whenSaga<S extends StorySagaLike>(
    saga: S,
    input: AllowStoryRef<SagaInputType<S>>,
    description?: string
  ): StoryStepDef {
    return makeWhenSagaStep(saga, input, description);
  },
  expectOk<C extends CommandDef = CommandDef>(
    assertReply?: (reply: CommandReplyType<C>) => boolean | void,
    description?: string
  ): StoryStepDef {
    return makeExpectOkStep(assertReply, description);
  },
  expectReplied<C extends CommandDef = CommandDef>(
    assertReply: (reply: CommandReplyType<C>) => boolean | void,
    description?: string
  ): StoryStepDef {
    return makeExpectRepliedStep(assertReply, description);
  },
  expectReject: wrapExpectRejectFn(),
  expectEmitted<E extends EventDefLike>(
    event: E,
    predicate?: (payload: EventPayloadType<E>) => boolean | void,
    description?: string
  ): StoryStepDef {
    return makeExpectEmittedStep(event, predicate, description);
  },
  query<Q extends QueryDef>(
    query: Q,
    params?: StoryQueryParamArg<Q>,
    description?: string
  ): StoryStepDef {
    return makeQueryStep(query, params, description);
  },
  expectRows<Q extends QueryDef = QueryDef>(
    matcher: number | ((rows: ReadonlyArray<QueryRowType<Q>>) => boolean | void),
    description?: string
  ): StoryStepDef {
    return makeExpectRowsStep(matcher, description);
  },
  expectHidden(fields: string | ReadonlyArray<string>, description?: string): StoryStepDef {
    return makeExpectHiddenStep(fields, description);
  },
  expectRecord: wrapExpectRecordFn(),
  expectPolicy(policy: PolicyDef | string, opts?: StoryExpectPolicyOptions): StoryStepDef {
    return makeExpectPolicyStep(policy, opts);
  },
  expectWorkflow(
    workflow: WorkflowDef | PolicyDef | RoutineDef | string,
    opts?: StoryExpectWorkflowOptions
  ): StoryStepDef {
    return makeExpectWorkflowStep(workflow, opts);
  },
  expectSagaCompensated(
    saga?: StorySagaLike | string,
    steps?: ReadonlyArray<string>,
    description?: string
  ): StoryStepDef {
    return makeExpectSagaCompensatedStep(saga, steps, description);
  },
  stubExternal<
    Name extends string,
    Shape extends Record<string, unknown>,
    Op extends keyof Shape & string,
  >(
    service: ExternalServiceDef<Name, Shape>,
    op: Op,
    handlerOrResult: ExternalStubArg<Shape[Op]>,
    description?: string
  ): StoryStepDef {
    return makeStubExternalStep(toGenericExternalDef(service), op, handlerOrResult, description);
  },
  expectExternalCall<
    Name extends string,
    Shape extends Record<string, unknown>,
    Op extends keyof Shape & string,
  >(
    service: ExternalServiceDef<Name, Shape> | string,
    op: Op,
    predicate?: (call: RecordedExternalCall) => boolean,
    description?: string
  ): StoryStepDef {
    return makeExpectExternalCallStep(
      typeof service === 'string' ? service : toGenericExternalDef(service),
      op,
      predicate,
      description
    );
  },
  expectEmailSent(
    predicate?: (email: RecordedEmail) => boolean,
    optsOrDescription?: StoryExpectEmailOptions | string
  ): StoryStepDef {
    return makeExpectEmailSentStep(predicate, optsOrDescription);
  },
  expectHttpCalled(
    predicate?: (req: RecordedHttpRequest) => boolean,
    optsOrDescription?: StoryExpectHttpOptions | string
  ): StoryStepDef {
    return makeExpectHttpCalledStep(predicate, optsOrDescription);
  },
  expectAiCalled(
    predicate?: (call: RecordedAiCall) => boolean,
    optsOrDescription?: StoryExpectAiOptions | string
  ): StoryStepDef {
    return makeExpectAiCalledStep(predicate, optsOrDescription);
  },
  advanceTime(durationOrMs: number | string, description?: string): StoryStepDef {
    return makeAdvanceTimeStep(durationOrMs, description);
  },
  clickButton<E extends EntityLike>(
    entity: E,
    id: AllowStoryRef<EntityId<E>>,
    buttonField: (keyof E['fields'] & string) | FieldRef<unknown>,
    description?: string
  ): StoryStepDef {
    return makeClickButtonStep(entity, id, buttonField, description);
  },
  submitForm<E extends EntityLike>(
    entity: E,
    formView: string,
    fields: Readonly<Record<string, unknown>>,
    description?: string
  ): StoryStepDef {
    return makeSubmitFormStep(entity, formView, fields, description);
  },
  triggerWebhook(
    event: EventDefLike | string,
    payload?: Readonly<Record<string, unknown>>,
    opts?: StoryTriggerWebhookOptions
  ): StoryStepDef {
    return makeTriggerWebhookStep(event, payload, opts);
  },
  triggerConnectorEvent(
    target: StoryConnectorEventTarget,
    payload?: Readonly<Record<string, unknown>>,
    description?: string
  ): StoryStepDef {
    return makeTriggerConnectorEventStep(target, payload, description);
  },
  receiveEmail(email: StoryReceivedEmailInput, description?: string): StoryStepDef {
    return makeReceiveEmailStep(email, description);
  },
} as const;

// ---------------------------------------------------------------------------
// Story Execution Internals (Effect-native via createDomainModelEngine)
// ---------------------------------------------------------------------------

function normalizeSession(
  actor: StoryActorSpec | DomainSession | null | undefined
): DomainActor | null {
  if (!actor) return null;
  const uidStr = String(actor.userId);
  const uidRes = Schema.decodeUnknownResult(UserIdSchema)(uidStr);
  const userId = Result.isSuccess(uidRes)
    ? uidRes.success
    : Schema.decodeUnknownSync(UserIdSchema)('user_story');
  const roles: RoleName[] = [];
  for (const rawRole of actor.roles) {
    const rRes = Schema.decodeUnknownResult(RoleNameSchema)(String(rawRole));
    if (Result.isSuccess(rRes)) roles.push(rRes.success);
  }
  const emailRes =
    actor.email !== undefined
      ? Schema.decodeUnknownResult(EmailSchema)(String(actor.email))
      : undefined;
  return withActorHelpers({
    userId,
    roles,
    ...(emailRes && Result.isSuccess(emailRes) ? { email: emailRes.success } : {}),
    ...(actor.profile ? { profile: actor.profile } : {}),
  });
}

function normalizeInMemorySeedValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeInMemorySeedValue);
  return value;
}

function extractSeedEntries(seeds: DomainSeedInput): Array<{
  readonly entityName: string;
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
}> {
  if (Array.isArray(seeds)) {
    const out: Array<{
      readonly entityName: string;
      readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
    }> = [];
    for (const entry of seeds) {
      const rows: Array<Readonly<Record<string, unknown>>> = [];
      for (const r of entry.rows) {
        if (isPlainRecord(r)) rows.push(r);
      }
      out.push({ entityName: entry.entity.name, rows });
    }
    return out;
  }
  return Object.entries(seeds).map(([entityName, rows]) => ({ entityName, rows }));
}

function extractRefInfo(
  raw: unknown
): { readonly ref: string; readonly entity?: string } | undefined {
  if (isPlainRecord(raw) && typeof raw.$ref === 'string' && raw.$ref.length > 0) {
    return {
      ref: raw.$ref,
      ...(typeof raw.$entity === 'string' && raw.$entity.length > 0 ? { entity: raw.$entity } : {}),
    };
  }
  if (typeof raw === 'string' && raw.startsWith('$') && raw.length > 1) {
    return { ref: raw.slice(1) };
  }
  return undefined;
}

function resolvePlaceholderValue(
  raw: unknown,
  aliasByEntity: ReadonlyMap<string, ReadonlyMap<string, string>>,
  preferredEntity?: string
): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) => resolvePlaceholderValue(item, aliasByEntity, preferredEntity));
  }
  const refInfo = extractRefInfo(raw);
  if (!refInfo) {
    if (isPlainRecord(raw) && !('toISOString' in raw)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        out[k] = resolvePlaceholderValue(v, aliasByEntity);
      }
      return out;
    }
    return raw;
  }
  const ent = refInfo.entity ?? preferredEntity;
  if (ent) {
    const hit = aliasByEntity.get(ent)?.get(refInfo.ref);
    if (hit) return hit;
  }
  for (const map of aliasByEntity.values()) {
    const hit = map.get(refInfo.ref);
    if (hit) return hit;
  }
  return refInfo.ref;
}

function resolveRecordWithAliases(
  input: Readonly<Record<string, unknown>>,
  targetEntity: EntityDef | undefined,
  aliasByEntity: ReadonlyMap<string, ReadonlyMap<string, string>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'id' && targetEntity) {
      out[k] = resolvePlaceholderValue(v, aliasByEntity, targetEntity.name);
      continue;
    }
    out[k] = resolvePlaceholderValue(v, aliasByEntity);
  }
  return out;
}

function extractFailureFields<E>(cause: Cause.Cause<E>): StoryRejectedErrorView {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) {
    const val: unknown = errOpt.value;
    const fields: Record<string, unknown> = {};
    let tag = 'CommandError';
    let message = '';
    if (isPlainRecord(val) || (val !== null && typeof val === 'object')) {
      for (const [k, v] of Object.entries(val)) {
        fields[k] = v;
      }
      const rawTag = Object.getOwnPropertyDescriptor(val, '_tag')?.value;
      const rawName =
        val instanceof Error ? val.name : Object.getOwnPropertyDescriptor(val, 'name')?.value;
      const rawMsg =
        val instanceof Error ? val.message : Object.getOwnPropertyDescriptor(val, 'message')?.value;
      if (typeof rawTag === 'string' && rawTag.length > 0) tag = rawTag;
      else if (typeof rawName === 'string' && rawName.length > 0) tag = rawName;
      message = typeof rawMsg === 'string' ? rawMsg : String(val);
    } else {
      message = String(val);
    }
    return { _tag: tag, message, fields, error: val };
  }
  const msg = Cause.pretty(cause);
  return { _tag: 'Defect', message: msg, fields: {}, error: cause };
}

type GenericExternalOpImpl = (
  input: unknown
) => Effect.Effect<ExternalDefaultOutput, DomainServiceError>;

function coerceToExternalOpEffect(
  eff: object
): Effect.Effect<ExternalDefaultOutput, DomainServiceError>;
function coerceToExternalOpEffect(eff: object): object {
  return eff;
}

function coerceToExternalSuccess(value: unknown): ExternalDefaultOutput;
function coerceToExternalSuccess(value: unknown): unknown {
  return value;
}

function mergeExternalStubLayers(steps: ReadonlyArray<StoryStepDef>): {
  readonly layers: ReadonlyArray<Layer.Any>;
  readonly recorders: ReadonlyMap<string, ExternalServiceMockRecorder<object, object>>;
} {
  const stubsByService = new Map<
    string,
    { readonly service: ExternalServiceDef; readonly ops: Map<string, unknown> }
  >();
  const recorders = new Map<string, ExternalServiceMockRecorder<object, object>>();
  const layers: Layer.Any[] = [];

  for (const step of steps) {
    if (step.kind === 'provide') {
      layers.push(step.layer);
      if (step.recorder) {
        recorders.set(step.service, step.recorder);
      }
    }
    if (step.kind === 'stubExternal') {
      const existing = stubsByService.get(step.service.name) ?? {
        service: step.service,
        ops: new Map<string, unknown>(),
      };
      existing.ops.set(step.op, step.handlerOrResult);
      stubsByService.set(step.service.name, existing);
    }
  }

  for (const [svcName, entry] of stubsByService) {
    const impl: Record<string, GenericExternalOpImpl> = {};
    const opNames = new Set<string>([
      ...Object.keys(entry.service.operations ?? {}),
      ...entry.ops.keys(),
    ]);
    for (const opName of opNames) {
      if (!entry.ops.has(opName)) {
        impl[opName] = () =>
          Effect.fail(
            new DomainServiceError({
              service: svcName,
              message: `External operation '${svcName}.${opName}' was not stubbed in story`,
            })
          );
        continue;
      }
      const handlerOrResult = entry.ops.get(opName);
      if (typeof handlerOrResult === 'function') {
        impl[opName] = (input: unknown) => {
          try {
            const raw: unknown = Reflect.apply(handlerOrResult, impl, [input]);
            if (Effect.isEffect(raw)) return coerceToExternalOpEffect(raw);
            if (
              raw !== null &&
              typeof raw === 'object' &&
              'then' in raw &&
              typeof raw.then === 'function'
            ) {
              return Effect.tryPromise({
                try: async () => coerceToExternalSuccess(await Promise.resolve(raw)),
                catch: (err) =>
                  new DomainServiceError({
                    service: svcName,
                    message: err instanceof Error ? err.message : String(err),
                  }),
              });
            }
            return Effect.succeed(coerceToExternalSuccess(raw));
          } catch (err) {
            return Effect.fail(
              new DomainServiceError({
                service: svcName,
                message: err instanceof Error ? err.message : String(err),
              })
            );
          }
        };
      } else if (Effect.isEffect(handlerOrResult)) {
        impl[opName] = () => coerceToExternalOpEffect(handlerOrResult);
      } else {
        impl[opName] = () => Effect.succeed(coerceToExternalSuccess(handlerOrResult));
      }
    }
    const recorder = toGenericRecorder(entry.service.mockWithRecorder(impl));
    recorders.set(svcName, recorder);
    layers.push(toAnyLayer(recorder.layer));
  }

  return { layers, recorders };
}

function collectStoryMocks(
  steps: ReadonlyArray<StoryStepDef>,
  baseMocks?: DefaultMockServicesOverrides
): DefaultMockServicesOverrides {
  let merged: DefaultMockServicesOverrides = baseMocks ? { ...baseMocks } : {};
  const extraLayers: Layer.Any[] = baseMocks?.layers ? [...baseMocks.layers] : [];
  for (const step of steps) {
    if (step.kind !== 'withMocks') continue;
    merged = {
      ...merged,
      ...(step.mocks.email ? { email: step.mocks.email } : {}),
      ...(step.mocks.http ? { http: step.mocks.http } : {}),
      ...(step.mocks.ai ? { ai: step.mocks.ai } : {}),
      ...(step.mocks.clock ? { clock: step.mocks.clock } : {}),
      ...(step.mocks.telemetry ? { telemetry: step.mocks.telemetry } : {}),
    };
    if (step.mocks.layers) extraLayers.push(...step.mocks.layers);
  }
  if (extraLayers.length > 0) {
    merged = { ...merged, layers: extraLayers };
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Scheduled Workflow & Routine Evaluator for Story.advanceTime
// ---------------------------------------------------------------------------

function resolveScheduleTiming(
  schedule: CompiledScheduledTriggerIR | undefined
): ScheduledTimingIR | undefined {
  if (!schedule) return undefined;
  if (schedule.timing) return schedule.timing;
  if (schedule.cron) {
    const compiled = compileCronToScheduleTiming(schedule.cron);
    return compiled.ok ? compiled.timing : undefined;
  }
  return undefined;
}

const SCHEDULE_WEEKDAY_MAP: Readonly<Record<string, string>> = {
  Sun: 'SU',
  Mon: 'MO',
  Tue: 'TU',
  Wed: 'WE',
  Thu: 'TH',
  Fri: 'FR',
  Sat: 'SA',
};

function normalizeScheduleTimeZone(timeZone: string | undefined): string {
  const candidate =
    typeof timeZone === 'string' && timeZone.trim().length > 0 ? timeZone.trim() : 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

function getZonedClockParts(
  ms: number,
  timeZone: string
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly weekdayToken: string;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekdayToken = 'SU';
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') {
      weekdayToken = SCHEDULE_WEEKDAY_MAP[part.value] ?? 'SU';
    }
  }
  return { year, month, day, hour, minute, weekdayToken };
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  if (timeZone === 'UTC') {
    return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  }
  const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = desiredAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const actual = getZonedClockParts(candidate, timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      0,
      0
    );
    const diff = desiredAsUtc - actualAsUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  return candidate;
}

function countDueOccurrences(
  schedule: CompiledScheduledTriggerIR | undefined,
  prevMs: number,
  nextMs: number
): number {
  if (nextMs <= prevMs) return 0;
  const startBound = schedule?.starting ? Date.parse(schedule.starting) : undefined;
  const endBound = schedule?.ending ? Date.parse(schedule.ending) : undefined;
  const effectiveStart =
    startBound !== undefined && Number.isFinite(startBound) ? Math.max(prevMs, startBound) : prevMs;
  const effectiveEnd =
    endBound !== undefined && Number.isFinite(endBound) ? Math.min(nextMs, endBound) : nextMs;
  if (effectiveEnd <= effectiveStart) return 0;

  const timing = resolveScheduleTiming(schedule);
  if (!timing) return 0;
  const maxRuns = 100;
  const timeZone = normalizeScheduleTimeZone(schedule?.timezone);

  switch (timing.type) {
    case 'OneTime': {
      return startBound !== undefined && startBound > prevMs && startBound <= nextMs ? 1 : 0;
    }
    case 'minutes': {
      const stepMs = Math.max(1, timing.interval) * 60_000;
      return Math.min(maxRuns, Math.floor((effectiveEnd - effectiveStart) / stepMs));
    }
    case 'hours': {
      const stepMs = Math.max(1, timing.interval) * 3_600_000;
      return Math.min(maxRuns, Math.floor((effectiveEnd - effectiveStart) / stepMs));
    }
    case 'days': {
      const startParts = getZonedClockParts(effectiveStart, timeZone);
      let dayCursor = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
      let firstCandidate = zonedWallClockToUtcMs(
        startParts.year,
        startParts.month,
        startParts.day,
        timing.triggerTime.hour,
        timing.triggerTime.minute,
        timeZone
      );
      if (firstCandidate <= effectiveStart) {
        dayCursor += 86_400_000;
      }
      let count = 0;
      const stepDays = Math.max(1, timing.interval);
      let guard = 0;
      while (count < maxRuns && guard < 2000) {
        guard += 1;
        const cal = new Date(dayCursor);
        const candidateMs = zonedWallClockToUtcMs(
          cal.getUTCFullYear(),
          cal.getUTCMonth() + 1,
          cal.getUTCDate(),
          timing.triggerTime.hour,
          timing.triggerTime.minute,
          timeZone
        );
        if (candidateMs > effectiveEnd) break;
        if (candidateMs > effectiveStart) {
          count += 1;
        }
        dayCursor += stepDays * 86_400_000;
      }
      return count;
    }
    case 'weeks': {
      const startParts = getZonedClockParts(effectiveStart, timeZone);
      let dayCursor = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
      const firstCandidate = zonedWallClockToUtcMs(
        startParts.year,
        startParts.month,
        startParts.day,
        timing.triggerTime.hour,
        timing.triggerTime.minute,
        timeZone
      );
      if (firstCandidate <= effectiveStart) {
        dayCursor += 86_400_000;
      }
      let count = 0;
      let guard = 0;
      while (count < maxRuns && guard < 1000) {
        guard += 1;
        const cal = new Date(dayCursor);
        const candidateMs = zonedWallClockToUtcMs(
          cal.getUTCFullYear(),
          cal.getUTCMonth() + 1,
          cal.getUTCDate(),
          timing.triggerTime.hour,
          timing.triggerTime.minute,
          timeZone
        );
        if (candidateMs > effectiveEnd) break;
        if (candidateMs > effectiveStart) {
          const zoned = getZonedClockParts(candidateMs, timeZone);
          if (timing.weekdays.some((w) => w === zoned.weekdayToken)) {
            count += 1;
          }
        }
        dayCursor += 86_400_000;
      }
      return count;
    }
    case 'months': {
      const startParts = getZonedClockParts(effectiveStart, timeZone);
      let dayCursor = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
      const firstCandidate = zonedWallClockToUtcMs(
        startParts.year,
        startParts.month,
        startParts.day,
        timing.triggerTime.hour,
        timing.triggerTime.minute,
        timeZone
      );
      if (firstCandidate <= effectiveStart) {
        dayCursor += 86_400_000;
      }
      let count = 0;
      let guard = 0;
      while (count < maxRuns && guard < 2000) {
        guard += 1;
        const cal = new Date(dayCursor);
        const candidateMs = zonedWallClockToUtcMs(
          cal.getUTCFullYear(),
          cal.getUTCMonth() + 1,
          cal.getUTCDate(),
          timing.triggerTime.hour,
          timing.triggerTime.minute,
          timeZone
        );
        if (candidateMs > effectiveEnd) break;
        if (candidateMs > effectiveStart) {
          const zoned = getZonedClockParts(candidateMs, timeZone);
          if (timing.daysOfMonth.includes(zoned.day)) {
            count += 1;
          }
        }
        dayCursor += 86_400_000;
      }
      return count;
    }
  }
}

// ---------------------------------------------------------------------------
// Story Step Assertion & Description Helpers
// ---------------------------------------------------------------------------

function diagnosticRows(rows: readonly Readonly<Record<string, unknown>>[]): string {
  const sample = rows.slice(0, 5).map((row) =>
    Object.fromEntries(
      Object.entries(row)
        .slice(0, 32)
        .map(([key, value]) => {
          const sensitive = /secret|password|token|phone|email|address|credential/i.test(key);
          return [
            key,
            !sensitive && (value == null || typeof value === 'number' || typeof value === 'boolean')
              ? value
              : '[redacted]',
          ];
        })
    )
  );
  return JSON.stringify(sample);
}

function describeStoryStep(step: StoryStepDef): string {
  if (step.description) return step.description;
  switch (step.kind) {
    case 'given':
      return `Given seeded dataset`;
    case 'as':
      return `As ${step.actor.userId} [${step.actor.roles.join(', ')}]`;
    case 'anonymous':
      return `As anonymous visitor`;
    case 'provide':
      return `Provide service ${step.service}`;
    case 'withMocks':
      return `With mocks [${Object.keys(step.mocks).join(', ')}]`;
    case 'visitPage':
      return `Visit page ${typeof step.page === 'string' ? step.page : step.page.name}`;
    case 'expectPageAllowed':
      return `Expect page load allowed`;
    case 'expectPageDenied':
      return `Expect page denied${step.errorTag ? ` (${step.errorTag})` : ''}`;
    case 'expectPageData':
      return `Expect page data '${step.alias}'`;
    case 'when':
      return `When ${typeof step.command === 'string' ? step.command : step.command.name}`;
    case 'whenSaga':
      return `When saga ${typeof step.saga === 'string' ? step.saga : step.saga.name}`;
    case 'expectOk':
      return `Expect succeeded`;
    case 'expectReplied':
      return `Expect replied`;
    case 'expectReject':
      return `Expect reject ${step.errorTag}`;
    case 'expectEmitted':
      return `Expect emitted ${typeof step.event === 'string' ? step.event : step.event.name}`;
    case 'query':
      return `Query ${typeof step.query === 'string' ? step.query : step.query.name}`;
    case 'expectRows':
      return `Expect rows (${typeof step.matcher === 'number' ? step.matcher : 'predicate'})`;
    case 'expectHidden':
      return `Expect hidden [${step.fields.join(', ')}]`;
    case 'expectRecord':
      return `Expect record ${typeof step.entity === 'string' ? step.entity : step.entity.name}`;
    case 'expectPolicy':
      return `Expect policy ${typeof step.policy === 'string' ? step.policy : step.policy.name}`;
    case 'expectWorkflow':
      return `Expect workflow ${step.workflowName}`;
    case 'expectSagaCompensated':
      return `Expect saga compensated`;
    case 'stubExternal':
      return `Stub ${step.service.name}.${step.op}`;
    case 'expectExternalCall':
      return `Expect external call ${typeof step.service === 'string' ? step.service : step.service.name}.${step.op}`;
    case 'expectEmailSent':
      return `Expect email sent`;
    case 'expectHttpCalled':
      return `Expect HTTP called`;
    case 'expectAiCalled':
      return `Expect AI called`;
    case 'advanceTime':
      return `Advance time ${String(step.duration)}`;
    case 'clickButton':
      return `Click button ${typeof step.entity === 'string' ? step.entity : step.entity.name}.${step.buttonField}`;
    case 'submitForm':
      return `Submit form ${typeof step.entity === 'string' ? step.entity : step.entity.name}.${step.formView}`;
    case 'triggerWebhook':
      return `Trigger webhook ${typeof step.event === 'string' ? step.event : step.event.name}`;
    case 'triggerConnectorEvent':
      return `Trigger connector ${step.event ? (typeof step.event === 'string' ? step.event : step.event.name) : `${step.toolkit ?? 'connector'}:${step.eventType ?? 'event'}`}`;
    case 'receiveEmail':
      return `Receive email '${step.email.subject}'`;
  }
}

function hasMatchingWebhookSecret(
  wf: WorkflowDef,
  providedSecret: string | undefined,
  headers: Readonly<Record<string, string>> | undefined
): boolean {
  const webhookMeta = wf.event.webhook;
  if (!webhookMeta || webhookMeta.authorizationType !== 'bearer' || !webhookMeta.secret) {
    return true;
  }
  if (providedSecret === webhookMeta.secret) return true;
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'authorization' && v === `Bearer ${webhookMeta.secret}`) {
        return true;
      }
    }
  }
  return false;
}

function matchesConnectorFilter(
  wf: WorkflowDef,
  payload: Readonly<Record<string, unknown>>
): boolean {
  const filter = wf.event.connectorEvent?.filter;
  if (!filter) return true;
  for (const [key, expected] of Object.entries(filter)) {
    const actual = payload[key];
    if (Array.isArray(actual)) {
      if (!actual.includes(expected)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function matchesReceivedEmailFilter(
  wf: WorkflowDef,
  email: StoryReceivedEmailInput,
  mailbox: string,
  hasAttachment: boolean
): boolean {
  const emailMeta = wf.event.emailReceived;
  if (!emailMeta) return true;
  const filter = emailMeta.filter;
  const expectedMailbox = filter?.mailbox ?? emailMeta.mailbox;
  if (expectedMailbox !== undefined && mailbox.toLowerCase() !== expectedMailbox.toLowerCase()) {
    return false;
  }
  if (filter?.from !== undefined && !email.from.toLowerCase().includes(filter.from.toLowerCase())) {
    return false;
  }
  if (
    filter?.to !== undefined &&
    !(email.to ?? '').toLowerCase().includes(filter.to.toLowerCase())
  ) {
    return false;
  }
  if (
    filter?.subjectContains !== undefined &&
    !email.subject.toLowerCase().includes(filter.subjectContains.toLowerCase())
  ) {
    return false;
  }
  if (filter?.hasAttachment !== undefined && hasAttachment !== filter.hasAttachment) {
    return false;
  }
  return true;
}

function assertAssertionCallback(
  fn: ((arg: never) => boolean | void) | undefined,
  arg: unknown,
  label: string
): void {
  if (!fn) return;
  const result = Reflect.apply(fn, undefined, [arg]);
  if (result === false) {
    throw new ValidationError({ message: `${label} predicate returned false` });
  }
}

function toRecordAssertionArg(fn: object): (arg: never) => boolean | void;
function toRecordAssertionArg(fn: object): object {
  return fn;
}

// ---------------------------------------------------------------------------
// Engine-Backed Runner ('memory' | 'pglite') and HTTP Transport Runner
// ---------------------------------------------------------------------------

type StoryLastActionState =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'command';
      readonly name: string;
      readonly ok: true;
      readonly reply: unknown;
      readonly emittedEvents: ReadonlyArray<{
        readonly name: string;
        readonly payload: Readonly<Record<string, unknown>>;
      }>;
      readonly hiddenFields: ReadonlyArray<string>;
    }
  | {
      readonly kind: 'command';
      readonly name: string;
      readonly ok: false;
      readonly rejection: StoryRejectedErrorView;
    }
  | {
      readonly kind: 'saga';
      readonly name: string;
      readonly ok: true;
      readonly reply: unknown;
      readonly sagaResult: SagaExecutionResult<unknown>;
    }
  | {
      readonly kind: 'saga';
      readonly name: string;
      readonly ok: false;
      readonly rejection: StoryRejectedErrorView;
      readonly sagaResult?: SagaExecutionResult<unknown>;
    }
  | {
      readonly kind: 'page';
      readonly name: string;
      readonly ok: true;
      readonly outcome: DomainPageLoadOutcome;
    }
  | {
      readonly kind: 'page';
      readonly name: string;
      readonly ok: false;
      readonly rejection: StoryRejectedErrorView;
    };

function mergeLayerList(
  base: Layer.Layer<
    CurrentActor | DomainRepository | DomainAuthResolver | DefaultDomainServices | DomainEventBus
  >,
  extras: ReadonlyArray<Layer.Any>
): Layer.Layer<
  CurrentActor | DomainRepository | DomainAuthResolver | DefaultDomainServices | DomainEventBus
>;
function mergeLayerList(base: object, extras: ReadonlyArray<object>): object {
  let acc = base;
  for (const extra of extras) {
    acc = Reflect.apply(Layer.merge, Layer, [acc, extra]);
  }
  return acc;
}

function runCommandOnEngine(
  engine: DomainModelEngine,
  cmd: CommandDef | string,
  input: Readonly<Record<string, unknown>>
): Effect.Effect<
  import('./runtime-engine').DomainCommandExecutionOutcome,
  DomainEngineError,
  DomainRepository | import('./domain-services').DomainEventBus | CurrentActor
>;
function runCommandOnEngine(
  engine: DomainModelEngine,
  cmd: CommandDef | string,
  input: Readonly<Record<string, unknown>>
): object {
  return engine.executeCommand(cmd, input);
}

function runSagaOnEngine(
  engine: DomainModelEngine,
  saga: StorySagaLike | string,
  input: unknown
): Effect.Effect<SagaExecutionResult<unknown>, DomainEngineError, CurrentActor>;
function runSagaOnEngine(
  engine: DomainModelEngine,
  saga: StorySagaLike | string,
  input: unknown
): object {
  const arg = typeof saga === 'string' ? saga : toEngineSagaDef(saga);
  return engine.executeSaga(arg, input);
}

function resolvePageOutcomeData(
  rawData: unknown
): Readonly<Record<string, DomainQueryExecutionOutcome>> {
  if (!isPlainRecord(rawData)) return {};
  const nested = isPlainRecord(rawData.data) ? rawData.data : rawData;
  const out: Record<string, DomainQueryExecutionOutcome> = {};
  for (const [alias, val] of Object.entries(nested)) {
    if (isPlainRecord(val) && Array.isArray(val.rows)) {
      const rows: Array<Readonly<Record<string, unknown>>> = [];
      for (const r of val.rows) {
        if (isPlainRecord(r)) rows.push(r);
      }
      const hidden: string[] = [];
      if (Array.isArray(val.hiddenFields)) {
        for (const h of val.hiddenFields) {
          if (typeof h === 'string') hidden.push(h);
        }
      }
      out[alias] = {
        query: typeof val.query === 'string' ? val.query : alias,
        rows,
        total: typeof val.total === 'number' ? val.total : rows.length,
        hiddenFields: hidden,
      };
    }
  }
  return out;
}

async function runSingleEngineStory(params: {
  readonly model: DomainModelDef;
  readonly story: DeclarativeStoryDef;
  readonly mode: 'memory' | 'pglite';
  readonly options: RunDomainStoriesOptions;
}): Promise<DeclarativeStoryResult> {
  const { model, story, mode, options } = params;
  const startedAt = Date.now();
  const stepReports: StoryStepRunReport[] = [];
  const entityByName = new Map(model.entities.map((e) => [e.name, e] as const));
  const triggerWorkflows = new Set<WorkflowDef>([...model.workflows, ...(model.policies ?? [])]);
  const aliasByEntity = new Map<string, Map<string, string>>();
  const ensureAliasMap = (entityName: string): Map<string, string> => {
    let map = aliasByEntity.get(entityName);
    if (!map) {
      map = new Map<string, string>();
      aliasByEntity.set(entityName, map);
    }
    return map;
  };

  const mergedMocks = collectStoryMocks(story.steps, options.mocks);
  const mockBundle: DefaultMockServicesBundle = buildDefaultMockServicesLayer({
    ...(mergedMocks.email ? { email: mergedMocks.email } : {}),
    ...(mergedMocks.http ? { http: mergedMocks.http } : {}),
    ...(mergedMocks.ai ? { ai: mergedMocks.ai } : {}),
    ...(mergedMocks.clock ? { clock: mergedMocks.clock } : {}),
    ...(mergedMocks.telemetry ? { telemetry: mergedMocks.telemetry } : {}),
  });
  const { layers: providedAndStubLayers, recorders } = mergeExternalStubLayers(story.steps);
  const allExtras: Layer.Any[] = [
    ...(options.extraLayers ?? []),
    ...(mergedMocks.layers ?? []),
    ...providedAndStubLayers,
  ];

  let pgliteHandle: PGliteDomainLayerHandle | undefined;
  let runtime:
    | ManagedRuntime.ManagedRuntime<
        | CurrentActor
        | DomainRepository
        | import('./domain-services').DomainEventBus
        | import('./domain-services').DomainAuthResolver
        | DefaultDomainServices,
        never
      >
    | undefined;

  try {
    const mockOverridesForLayer: DefaultMockServicesOverrides = {
      email: mockBundle.email.service,
      http: mockBundle.http.service,
      ai: mockBundle.ai.service,
      clock: mockBundle.clock.service,
      telemetry: mockBundle.telemetry.service,
    };

    if (mode === 'pglite') {
      const layersMod = await import('../adapters/story-layers');
      const pgliteOpts: PGliteDomainLayerOptions = {
        ...(options.pglite ? options.pglite : {}),
        ...(options.seeds && !options.pglite?.seeds ? { seeds: options.seeds } : {}),
        mocks: mockOverridesForLayer,
        extraLayers: allExtras,
      };
      pgliteHandle = await layersMod.createPGliteDomainLayer(model, pgliteOpts);
      for (const [entName, mapObj] of Object.entries(pgliteHandle.getAliasMap())) {
        const targetMap = ensureAliasMap(entName);
        for (const [alias, realId] of Object.entries(mapObj)) {
          targetMap.set(alias, realId);
        }
      }
      runtime = ManagedRuntime.make(pgliteHandle.layer);
    } else {
      const baseLayer = createInMemoryDomainLayer(model, {
        includeModelSeeds: options.includeModelSeeds ?? true,
        ...(options.seeds ? { seeds: options.seeds } : {}),
        mocks: mockOverridesForLayer,
      });
      const finalLayer = allExtras.length > 0 ? mergeLayerList(baseLayer, allExtras) : baseLayer;
      runtime = ManagedRuntime.make(finalLayer);
    }

    const engine = createDomainModelEngine(model, { workflowScripts: options.workflowScripts });
    let currentSession: DomainActor | null = null;
    let lastAction: StoryLastActionState = { kind: 'none' };
    let lastQueryOutcome: DomainQueryExecutionOutcome | undefined;
    let lastHiddenFields: ReadonlyArray<string> = [];
    const allWorkflowsFired: WorkflowExecutionSummary[] = [];
    const allEmittedEvents: Array<{
      readonly name: string;
      readonly payload: Readonly<Record<string, unknown>>;
    }> = [];

    const resolveWorkflowActor = (): DomainActor =>
      currentSession ??
      withActorHelpers({
        userId: Schema.decodeUnknownSync(UserIdSchema)('system'),
        roles: [],
      });

    const activeRuntime = runtime;
    let triggerEventsFrom: number | undefined;
    const executeMatchedWorkflowOrPolicy = async (
      wf: WorkflowDef,
      triggerRecord: Readonly<Record<string, unknown>>,
      actor: DomainActor
    ): Promise<void> => {
      const outcome = await activeRuntime.runPromise(
        engine
          .executeTriggeredWorkflow(wf, triggerRecord)
          .pipe(Effect.provideService(CurrentActor, actor))
      );
      allWorkflowsFired.push(...outcome.workflowsFired);
      allEmittedEvents.push(...outcome.emittedEvents);
    };

    for (let i = 0; i < story.steps.length; i += 1) {
      const step = story.steps[i]!;
      const desc = describeStoryStep(step);
      let snapshot: readonly Readonly<Record<string, unknown>>[] | undefined;
      try {
        if (
          [
            'advanceTime',
            'clickButton',
            'submitForm',
            'triggerWebhook',
            'triggerConnectorEvent',
            'receiveEmail',
          ].includes(step.kind)
        )
          triggerEventsFrom = allEmittedEvents.length;
        else if (['when', 'whenSaga', 'visitPage'].includes(step.kind))
          triggerEventsFrom = undefined;
        switch (step.kind) {
          case 'as': {
            currentSession = normalizeSession(step.actor);
            break;
          }
          case 'anonymous': {
            currentSession = null;
            break;
          }
          case 'provide':
          case 'withMocks':
          case 'stubExternal': {
            break;
          }
          case 'given': {
            if (pgliteHandle) {
              const seededIds = await pgliteHandle.seed(step.seeds);
              for (const [entName, mapObj] of Object.entries(seededIds)) {
                const targetMap = ensureAliasMap(entName);
                for (const [alias, realId] of Object.entries(mapObj)) {
                  targetMap.set(alias, realId);
                }
              }
            } else {
              const entries = extractSeedEntries(step.seeds);
              const byEntity = new Map<string, ReadonlyArray<Readonly<Record<string, unknown>>>>();
              for (const entry of entries) {
                const existing = byEntity.get(entry.entityName) ?? [];
                byEntity.set(entry.entityName, [...existing, ...entry.rows]);
              }
              const orderedNames = [
                ...model.entities.map((e) => e.name),
                ...Array.from(byEntity.keys()).filter((n) => !entityByName.has(n)),
              ];
              const seenNames = new Set<string>();
              const deferredPatches: Array<{
                readonly entityName: string;
                readonly recordId: string;
                readonly links: Record<string, unknown>;
              }> = [];

              await runtime.runPromise(
                Effect.gen(function* () {
                  const repo = yield* DomainRepository;
                  for (const entName of orderedNames) {
                    if (seenNames.has(entName)) continue;
                    seenNames.add(entName);
                    const rows = byEntity.get(entName);
                    if (!rows || rows.length === 0) continue;
                    const ent = entityByName.get(entName);
                    const entAliases = ensureAliasMap(entName);
                    for (const row of rows) {
                      const alias =
                        typeof row.$id === 'string' && row.$id.length > 0 ? row.$id : undefined;
                      const explicitId =
                        typeof row.id === 'string' && row.id.length > 0 ? row.id : alias;
                      const clean: Record<string, unknown> = {};
                      const unresolvedLinks: Record<string, unknown> = {};
                      for (const [fieldKey, rawVal] of Object.entries(row)) {
                        if (fieldKey === '$id') continue;
                        const refInfo = extractRefInfo(rawVal);
                        if (refInfo) {
                          const resolved = resolvePlaceholderValue(
                            rawVal,
                            aliasByEntity,
                            refInfo.entity
                          );
                          const hasHit =
                            (refInfo.entity &&
                              aliasByEntity.get(refInfo.entity)?.has(refInfo.ref)) ||
                            Array.from(aliasByEntity.values()).some((m) => m.has(refInfo.ref));
                          if (hasHit) {
                            clean[fieldKey] = resolved;
                          } else {
                            unresolvedLinks[fieldKey] = rawVal;
                          }
                        } else if (
                          Array.isArray(rawVal) &&
                          rawVal.some((item) => Boolean(extractRefInfo(item)))
                        ) {
                          unresolvedLinks[fieldKey] = rawVal;
                        } else {
                          clean[fieldKey] = normalizeInMemorySeedValue(
                            resolvePlaceholderValue(rawVal, aliasByEntity)
                          );
                        }
                      }
                      if (explicitId) clean.id = explicitId;
                      const inserted = yield* repo.insert(entName, clean);
                      if (alias) entAliases.set(alias, inserted.id);
                      if (explicitId) entAliases.set(explicitId, inserted.id);
                      if (
                        ent &&
                        typeof clean[ent.fields ? (Object.keys(ent.fields)[0] ?? '') : ''] ===
                          'string'
                      ) {
                        // no-op; alias map already registered explicit keys
                      }
                      if (Object.keys(unresolvedLinks).length > 0) {
                        deferredPatches.push({
                          entityName: entName,
                          recordId: inserted.id,
                          links: unresolvedLinks,
                        });
                      }
                    }
                  }
                  for (const def of deferredPatches) {
                    const resolvedPatch: Record<string, unknown> = {};
                    for (const [k, v] of Object.entries(def.links)) {
                      const refItems = Array.isArray(v) ? v : [v];
                      for (const refItem of refItems) {
                        const refInfo = extractRefInfo(refItem);
                        if (!refInfo) continue;
                        const hasHit =
                          (refInfo.entity && aliasByEntity.get(refInfo.entity)?.has(refInfo.ref)) ||
                          Array.from(aliasByEntity.values()).some((m) => m.has(refInfo.ref));
                        if (!hasHit) {
                          return yield* Effect.fail(
                            new ValidationError({
                              message: `Unresolved seed ref "${refInfo.ref}" on ${def.entityName}.${k}: include the referenced entity seed in .given(...)`,
                            })
                          );
                        }
                      }
                      resolvedPatch[k] = normalizeInMemorySeedValue(
                        resolvePlaceholderValue(v, aliasByEntity)
                      );
                    }
                    yield* repo.patch(def.entityName, def.recordId, resolvedPatch);
                  }
                })
              );
            }
            break;
          }
          case 'visitPage': {
            const resolvedParams = resolveRecordWithAliases(
              step.params ?? {},
              undefined,
              aliasByEntity
            );
            const exit = await runtime.runPromiseExit(
              engine
                .loadPage(step.page, resolvedParams)
                .pipe(Effect.provideService(CurrentActor, currentSession))
            );
            const pageName = typeof step.page === 'string' ? step.page : step.page.name;
            if (Exit.isSuccess(exit)) {
              lastAction = {
                kind: 'page',
                name: pageName,
                ok: true,
                outcome: exit.value,
              };
              lastHiddenFields = exit.value.hiddenFields;
            } else {
              lastAction = {
                kind: 'page',
                name: pageName,
                ok: false,
                rejection: extractFailureFields(exit.cause),
              };
            }
            break;
          }
          case 'expectPageAllowed': {
            if (lastAction.kind !== 'page') {
              throw new ValidationError({
                message: 'expectPageAllowed must follow visitPage',
              });
            }
            if (!lastAction.ok) {
              throw new ValidationError({
                message: `Expected page '${lastAction.name}' to be allowed, but failed with ${lastAction.rejection._tag}: ${lastAction.rejection.message}`,
              });
            }
            if (step.predicate) {
              assertAssertionCallback(
                toRecordAssertionArg(step.predicate),
                lastAction.outcome,
                'expectPageAllowed'
              );
            }
            break;
          }
          case 'expectPageDenied': {
            if (lastAction.kind !== 'page') {
              throw new ValidationError({
                message: 'expectPageDenied must follow visitPage',
              });
            }
            if (lastAction.ok) {
              throw new ValidationError({
                message: `Expected page '${lastAction.name}' to be denied, but access succeeded`,
              });
            }
            if (step.errorTag && lastAction.rejection._tag !== step.errorTag) {
              throw new ValidationError({
                message: `Expected page denial '${step.errorTag}', got '${lastAction.rejection._tag}' (${lastAction.rejection.message})`,
              });
            }
            if (step.assertErr) {
              assertAssertionCallback(
                toRecordAssertionArg(step.assertErr),
                lastAction.rejection,
                'expectPageDenied'
              );
            }
            break;
          }
          case 'expectPageData': {
            if (lastAction.kind !== 'page') {
              throw new ValidationError({
                message: 'expectPageData must follow visitPage',
              });
            }
            if (!lastAction.ok) {
              throw new ValidationError({
                message: `Cannot check expectPageData('${step.alias}'): page '${lastAction.name}' failed (${lastAction.rejection._tag})`,
              });
            }
            const aliasOutcome = lastAction.outcome.data[step.alias];
            if (!aliasOutcome) {
              throw new ValidationError({
                message: `Page '${lastAction.name}' did not return query alias '${step.alias}'. Available: [${Object.keys(lastAction.outcome.data).join(', ')}]`,
              });
            }
            assertAssertionCallback(
              toRecordAssertionArg(step.assertFn),
              aliasOutcome,
              `expectPageData('${step.alias}')`
            );
            break;
          }
          case 'when': {
            const cmdDef =
              typeof step.command === 'string'
                ? model.commands.find((c) => c.name === step.command)
                : step.command;
            const cmdName = typeof step.command === 'string' ? step.command : step.command.name;
            const resolvedInput = resolveRecordWithAliases(
              step.input,
              cmdDef?.target,
              aliasByEntity
            );
            const exit = await runtime.runPromiseExit(
              runCommandOnEngine(engine, step.command, resolvedInput).pipe(
                Effect.provideService(CurrentActor, currentSession)
              )
            );
            if (Exit.isSuccess(exit)) {
              const outcome = exit.value;
              const events = outcome.emittedEvents.map((ev) => ({
                name: ev.name,
                payload: { ...ev.payload },
              }));
              allEmittedEvents.push(...events);
              allWorkflowsFired.push(...outcome.workflowsFired);
              lastHiddenFields = outcome.hiddenFields;
              if (
                cmdDef &&
                typeof resolvedInput.id === 'string' &&
                isPlainRecord(outcome.value) &&
                typeof outcome.value.id === 'string'
              ) {
                ensureAliasMap(cmdDef.target.name).set(resolvedInput.id, outcome.value.id);
              }
              lastAction = {
                kind: 'command',
                name: cmdName,
                ok: true,
                reply: outcome.value,
                emittedEvents: events,
                hiddenFields: outcome.hiddenFields,
              };
            } else {
              lastAction = {
                kind: 'command',
                name: cmdName,
                ok: false,
                rejection: extractFailureFields(exit.cause),
              };
            }
            break;
          }
          case 'whenSaga': {
            const sagaName = typeof step.saga === 'string' ? step.saga : step.saga.name;
            const resolvedInput = isPlainRecord(step.input)
              ? resolveRecordWithAliases(step.input, undefined, aliasByEntity)
              : resolvePlaceholderValue(step.input, aliasByEntity);
            const exit = await runtime.runPromiseExit(
              runSagaOnEngine(engine, step.saga, resolvedInput).pipe(
                Effect.provideService(CurrentActor, currentSession)
              )
            );
            if (Exit.isSuccess(exit)) {
              const sagaRes = exit.value;
              if (sagaRes.ok) {
                lastAction = {
                  kind: 'saga',
                  name: sagaName,
                  ok: true,
                  reply: sagaRes.output,
                  sagaResult: sagaRes,
                };
              } else {
                lastAction = {
                  kind: 'saga',
                  name: sagaName,
                  ok: false,
                  rejection: {
                    _tag: sagaRes.errorTag,
                    message: sagaRes.errorMessage,
                    fields: {
                      failedStep: sagaRes.failedStep,
                      compensatedSteps: sagaRes.compensatedSteps,
                    },
                    error: sagaRes,
                  },
                  sagaResult: sagaRes,
                };
              }
            } else {
              lastAction = {
                kind: 'saga',
                name: sagaName,
                ok: false,
                rejection: extractFailureFields(exit.cause),
              };
            }
            break;
          }
          case 'expectOk':
          case 'expectReplied': {
            if (
              lastAction.kind !== 'command' &&
              lastAction.kind !== 'saga' &&
              lastAction.kind !== 'page'
            ) {
              throw new ValidationError({
                message: `${step.kind} must follow when, whenSaga, or visitPage`,
              });
            }
            if (!lastAction.ok) {
              throw new ValidationError({
                message: `Expected '${lastAction.name}' to succeed, got [${lastAction.rejection._tag}]: ${lastAction.rejection.message}`,
              });
            }
            const replyVal = lastAction.kind === 'page' ? lastAction.outcome : lastAction.reply;
            if (step.assertReply) {
              assertAssertionCallback(toRecordAssertionArg(step.assertReply), replyVal, step.kind);
            }
            break;
          }
          case 'expectReject': {
            if (
              lastAction.kind !== 'command' &&
              lastAction.kind !== 'saga' &&
              lastAction.kind !== 'page'
            ) {
              throw new ValidationError({
                message: `expectReject('${step.errorTag}') must follow when, whenSaga, or visitPage`,
              });
            }
            if (lastAction.ok) {
              throw new ValidationError({
                message: `Expected '${lastAction.name}' to reject with '${step.errorTag}', but it succeeded`,
              });
            }
            if (lastAction.rejection._tag !== step.errorTag) {
              throw new ValidationError({
                message: `Expected rejection '${step.errorTag}', got '${lastAction.rejection._tag}': ${lastAction.rejection.message}`,
              });
            }
            if (step.pattern !== undefined) {
              const matched =
                typeof step.pattern === 'string'
                  ? lastAction.rejection.message.includes(step.pattern)
                  : step.pattern.test(lastAction.rejection.message);
              if (!matched) {
                throw new ValidationError({
                  message: `Rejection message '${lastAction.rejection.message}' did not match ${String(step.pattern)}`,
                });
              }
            }
            if (step.assertErr) {
              const errArg =
                lastAction.rejection.error instanceof Error ||
                isPlainRecord(lastAction.rejection.error)
                  ? lastAction.rejection.error
                  : lastAction.rejection;
              assertAssertionCallback(
                toRecordAssertionArg(step.assertErr),
                errArg,
                `expectReject('${step.errorTag}')`
              );
            }
            break;
          }
          case 'expectEmitted': {
            const evName = typeof step.event === 'string' ? step.event : step.event.name;
            const pool =
              triggerEventsFrom !== undefined
                ? allEmittedEvents.slice(triggerEventsFrom)
                : lastAction.kind === 'command' && lastAction.ok
                  ? lastAction.emittedEvents
                  : allEmittedEvents;
            const candidates = pool.filter((ev) => ev.name === evName);
            if (candidates.length === 0) {
              throw new ValidationError({
                message: `Expected event '${evName}' to be emitted, but found [${pool.map((e) => e.name).join(', ')}]`,
              });
            }
            if (step.predicate) {
              const pred = step.predicate;
              const matched = candidates.some((ev) => pred(ev.payload) !== false);
              if (!matched) {
                throw new ValidationError({
                  message: `Emitted event '${evName}' payload did not satisfy predicate`,
                });
              }
            }
            break;
          }
          case 'query': {
            const qName = typeof step.query === 'string' ? step.query : step.query.name;
            const resolvedParams = resolveRecordWithAliases(
              step.params ?? {},
              undefined,
              aliasByEntity
            );
            const exit = await runtime.runPromiseExit(
              engine
                .executeQuery(step.query, resolvedParams)
                .pipe(Effect.provideService(CurrentActor, currentSession))
            );
            if (Exit.isFailure(exit)) {
              const failInfo = extractFailureFields(exit.cause);
              throw new ValidationError({
                message: `Query '${qName}' failed [${failInfo._tag}]: ${failInfo.message}`,
              });
            }
            lastQueryOutcome = exit.value;
            lastHiddenFields = exit.value.hiddenFields;
            break;
          }
          case 'expectRows': {
            snapshot = lastQueryOutcome?.rows;
            if (!lastQueryOutcome) {
              throw new ValidationError({ message: 'expectRows must follow query' });
            }
            if (typeof step.matcher === 'number') {
              if (lastQueryOutcome.rows.length !== step.matcher) {
                throw new ValidationError({
                  message: `Expected ${step.matcher} query rows, got ${lastQueryOutcome.rows.length}`,
                });
              }
            } else {
              assertAssertionCallback(
                toRecordAssertionArg(step.matcher),
                lastQueryOutcome.rows,
                'expectRows'
              );
            }
            break;
          }
          case 'expectHidden': {
            const actualHidden = new Set(lastHiddenFields);
            for (const fName of step.fields) {
              if (!actualHidden.has(fName)) {
                throw new ValidationError({
                  message: `Expected field '${fName}' to be hidden, visible hiddenFields=[${Array.from(actualHidden).join(', ')}]`,
                });
              }
              if (
                lastQueryOutcome?.rows.some((r) => Object.prototype.hasOwnProperty.call(r, fName))
              ) {
                throw new ValidationError({
                  message: `Expected field '${fName}' to be stripped from query rows`,
                });
              }
              if (lastAction.kind === 'page' && lastAction.ok) {
                for (const aliasOutcome of Object.values(lastAction.outcome.data)) {
                  if (
                    aliasOutcome.rows.some((r) => Object.prototype.hasOwnProperty.call(r, fName))
                  ) {
                    throw new ValidationError({
                      message: `Expected field '${fName}' to be stripped from page alias '${aliasOutcome.query}'`,
                    });
                  }
                }
              }
            }
            break;
          }
          case 'expectRecord': {
            const entName = typeof step.entity === 'string' ? step.entity : step.entity.name;
            let matchedRecord: DomainStoredRecord | undefined;
            if (step.id !== undefined) {
              const resolvedIdVal = resolvePlaceholderValue(step.id, aliasByEntity, entName);
              const resolvedId =
                typeof resolvedIdVal === 'string' ? resolvedIdVal : String(resolvedIdVal);
              matchedRecord = await runtime.runPromise(
                Effect.gen(function* () {
                  const repo = yield* DomainRepository;
                  return yield* repo.load(entName, resolvedId);
                })
              );
              if (!matchedRecord) {
                snapshot = await runtime.runPromise(
                  Effect.gen(function* () {
                    const repo = yield* DomainRepository;
                    return yield* repo.list(entName, { limit: 5 });
                  })
                );
                throw new ValidationError({
                  message: `Expected ${entName}('${resolvedId}') to exist, but record was not found`,
                });
              }
            } else {
              const allRows = await runtime.runPromise(
                Effect.gen(function* () {
                  const repo = yield* DomainRepository;
                  return yield* repo.list(entName);
                })
              );
              snapshot = allRows;
              matchedRecord = step.predicate ? allRows.find((r) => step.predicate!(r)) : allRows[0];
              if (!matchedRecord) {
                throw new ValidationError({
                  message: `Expected matching record on ${entName}, none found (${allRows.length} total)`,
                });
              }
            }
            snapshot = [matchedRecord];
            if (step.assertRecord) {
              assertAssertionCallback(
                toRecordAssertionArg(step.assertRecord),
                matchedRecord,
                `expectRecord(${entName})`
              );
            }
            break;
          }
          case 'expectPolicy': {
            const policyName = typeof step.policy === 'string' ? step.policy : step.policy.name;
            const matches = allWorkflowsFired.filter((w) => w.workflowName === policyName);
            const expectedFired = step.fired ?? true;
            if (expectedFired && matches.length === 0) {
              throw new ValidationError({
                message: `Expected policy '${policyName}' to fire, fired=[${allWorkflowsFired.map((w) => w.workflowName).join(', ')}]`,
              });
            }
            if (!expectedFired && matches.length > 0) {
              throw new ValidationError({
                message: `Expected policy '${policyName}' NOT to fire, but it fired ${matches.length} time(s)`,
              });
            }
            if (step.minCount !== undefined && matches.length < step.minCount) {
              throw new ValidationError({
                message: `Expected policy '${policyName}' to fire >= ${step.minCount} time(s), got ${matches.length}`,
              });
            }
            if (step.actions) {
              const lastMatch = matches[matches.length - 1];
              for (const act of step.actions) {
                if (!lastMatch?.actions.some((a) => a === act)) {
                  throw new ValidationError({
                    message: `Policy '${policyName}' did not execute action '${act}'`,
                  });
                }
              }
            }
            break;
          }
          case 'expectWorkflow': {
            const matches = allWorkflowsFired.filter((w) => w.workflowName === step.workflowName);
            const expectedFired = step.fired ?? true;
            if (expectedFired && matches.length === 0) {
              throw new ValidationError({
                message: `Expected workflow '${step.workflowName}' to fire, fired=[${allWorkflowsFired.map((w) => w.workflowName).join(', ')}]`,
              });
            }
            if (!expectedFired && matches.length > 0) {
              throw new ValidationError({
                message: `Expected workflow '${step.workflowName}' NOT to fire, but it fired ${matches.length} time(s)`,
              });
            }
            if (step.minCount !== undefined && matches.length < step.minCount) {
              throw new ValidationError({
                message: `Expected workflow '${step.workflowName}' to fire >= ${step.minCount} time(s), got ${matches.length}`,
              });
            }
            if (step.actions) {
              const lastMatch = matches[matches.length - 1];
              for (const act of step.actions) {
                if (!lastMatch?.actions.some((a) => a === act)) {
                  throw new ValidationError({
                    message: `Workflow '${step.workflowName}' did not execute action '${act}'`,
                  });
                }
              }
            }
            break;
          }
          case 'expectSagaCompensated': {
            if (lastAction.kind !== 'saga') {
              throw new ValidationError({
                message: 'expectSagaCompensated must follow whenSaga',
              });
            }
            const targetName =
              typeof step.saga === 'string'
                ? step.saga === '*'
                  ? lastAction.name
                  : step.saga
                : step.saga.name;
            if (lastAction.name !== targetName) {
              throw new ValidationError({
                message: `Expected saga '${targetName}', last executed saga was '${lastAction.name}'`,
              });
            }
            const sagaRes = lastAction.sagaResult;
            if (!sagaRes || sagaRes.ok) {
              throw new ValidationError({
                message: `Expected saga '${targetName}' to fail and compensate, but it succeeded`,
              });
            }
            if (step.steps) {
              const actual = sagaRes.compensatedSteps;
              if (
                actual.length !== step.steps.length ||
                step.steps.some((sName, idx) => actual[idx] !== sName)
              ) {
                throw new ValidationError({
                  message: `Expected compensated steps [${step.steps.join(', ')}], got [${actual.join(', ')}]`,
                });
              }
            } else if (sagaRes.compensatedSteps.length === 0) {
              throw new ValidationError({
                message: `Expected saga '${targetName}' to execute compensations, but compensatedSteps was empty`,
              });
            }
            break;
          }
          case 'expectExternalCall': {
            const svcName = typeof step.service === 'string' ? step.service : step.service.name;
            const recorder = recorders.get(svcName);
            if (!recorder) {
              throw new ValidationError({
                message: `No recorded external calls for '${svcName}'. Use Story.stubExternal(${svcName}, ...) or Story.provide(${svcName}, impl).`,
              });
            }
            const calls = recorder.getCalls().filter((c) => c.operation === step.op);
            if (calls.length === 0) {
              throw new ValidationError({
                message: `Expected call to '${svcName}.${step.op}', none recorded`,
              });
            }
            if (step.predicate && !calls.some((c) => step.predicate!(c))) {
              throw new ValidationError({
                message: `External call '${svcName}.${step.op}' did not satisfy predicate`,
              });
            }
            break;
          }
          case 'expectEmailSent': {
            const emails = mockBundle.email.getSentEmails();
            const matching = step.predicate ? emails.filter((e) => step.predicate!(e)) : emails;
            const min = step.minCount ?? 1;
            if (matching.length < min) {
              throw new ValidationError({
                message: `Expected at least ${min} matching sent email(s), got ${matching.length} (total sent: ${emails.length})`,
              });
            }
            break;
          }
          case 'expectHttpCalled': {
            const reqs = mockBundle.http.getRequests();
            const matching = step.predicate ? reqs.filter((r) => step.predicate!(r)) : reqs;
            const min = step.minCount ?? 1;
            if (matching.length < min) {
              throw new ValidationError({
                message: `Expected at least ${min} matching HTTP call(s), got ${matching.length} (total calls: ${reqs.length})`,
              });
            }
            break;
          }
          case 'expectAiCalled': {
            const calls = mockBundle.ai.getCalls();
            const matching = step.predicate ? calls.filter((c) => step.predicate!(c)) : calls;
            const min = step.minCount ?? 1;
            if (matching.length < min) {
              throw new ValidationError({
                message: `Expected at least ${min} matching AI call(s), got ${matching.length} (total calls: ${calls.length})`,
              });
            }
            break;
          }
          case 'advanceTime': {
            const prevDate = mockBundle.clock.nowSync();
            const nextDate = mockBundle.clock.advanceByMs(step.ms);
            const prevMs = prevDate.getTime();
            const nextMs = nextDate.getTime();
            const sessionForEval = resolveWorkflowActor();

            for (const wf of triggerWorkflows) {
              if (wf.active === false || wf.event.triggerKind !== 'scheduledTime') continue;
              const runs = countDueOccurrences(wf.event.schedule, prevMs, nextMs);
              for (let r = 0; r < runs; r += 1) {
                const triggerRec = isPolicyDef(wf)
                  ? {
                      id: Schema.decodeUnknownSync(RecordIdSchema)(`sched_${r + 1}`),
                      now: nextDate.toISOString(),
                    }
                  : { scheduledAt: nextDate.toISOString(), runIndex: r };
                await executeMatchedWorkflowOrPolicy(wf, triggerRec, sessionForEval);
              }
            }

            for (const routine of model.routines) {
              if (routine.active === false) continue;
              const schedule: CompiledScheduledTriggerIR = {
                ...(routine.cron ? { cron: routine.cron } : {}),
                ...(routine.timezone ? { timezone: routine.timezone } : {}),
                ...(routine.starting ? { starting: routine.starting } : {}),
                ...(routine.ending ? { ending: routine.ending } : {}),
              };
              const runs = countDueOccurrences(schedule, prevMs, nextMs);
              for (let r = 0; r < runs; r += 1) {
                await runtime.runPromise(
                  Effect.gen(function* () {
                    const aiOpt = yield* Effect.serviceOption(DomainAiService);
                    if (Option.isSome(aiOpt)) {
                      yield* aiOpt.value.generate({
                        prompt: routine.goal,
                        ...(routine.model ? { model: routine.model } : {}),
                      });
                    }
                    const telOpt = yield* Effect.serviceOption(DomainTelemetryService);
                    if (Option.isSome(telOpt)) {
                      yield* telOpt.value.emit({
                        kind: 'workflow',
                        name: routine.name,
                        ok: true,
                        durationMs: 0,
                        detail: { triggerKind: 'scheduledTime' },
                      });
                    }
                  })
                );
                allWorkflowsFired.push({
                  workflowName: routine.name,
                  eventName: 'scheduledTime',
                  triggerKind: 'scheduledTime',
                  actions: ['aiGenerate'],
                  stepCount: 1,
                });
              }
            }

            if (pgliteHandle) {
              await pgliteHandle.processOutbox();
            }
            break;
          }
          case 'clickButton': {
            const entName = typeof step.entity === 'string' ? step.entity : step.entity.name;
            const resolvedIdVal = resolvePlaceholderValue(step.id, aliasByEntity, entName);
            const recordId =
              typeof resolvedIdVal === 'string' ? resolvedIdVal : String(resolvedIdVal);
            const loadedRecord = await runtime.runPromise(
              Effect.gen(function* () {
                const repo = yield* DomainRepository;
                return yield* repo.load(entName, recordId);
              })
            );
            if (!loadedRecord) {
              throw new ValidationError({
                message: `Cannot click button '${step.buttonField}' on ${entName}('${recordId}'): record not found`,
              });
            }
            const sessionForEval = resolveWorkflowActor();
            for (const wf of triggerWorkflows) {
              if (wf.active === false || wf.event.triggerKind !== 'buttonClick') continue;
              if (wf.event.entity.name !== entName) continue;
              const targetField = wf.event.buttonClick?.buttonField ?? wf.event.watchFields?.[0];
              if (targetField !== step.buttonField) continue;
              if (
                wf.event.when &&
                wf.event.when.length > 0 &&
                !matchesPredicateList(loadedRecord, wf.event.when, wf.event.conjunction)
              ) {
                continue;
              }
              await executeMatchedWorkflowOrPolicy(wf, loadedRecord, sessionForEval);
            }
            if (pgliteHandle) {
              await pgliteHandle.processOutbox();
            }
            break;
          }
          case 'submitForm': {
            const entName = typeof step.entity === 'string' ? step.entity : step.entity.name;
            const alias =
              typeof step.fields.$id === 'string' && step.fields.$id.length > 0
                ? step.fields.$id
                : undefined;
            const clean: Record<string, unknown> = {};
            for (const [k, rawVal] of Object.entries(step.fields)) {
              if (k === '$id') continue;
              clean[k] = normalizeInMemorySeedValue(resolvePlaceholderValue(rawVal, aliasByEntity));
            }
            const inserted = await runtime.runPromise(
              Effect.gen(function* () {
                const repo = yield* DomainRepository;
                return yield* repo.insert(entName, clean);
              })
            );
            if (alias) {
              ensureAliasMap(entName).set(alias, inserted.id);
              if (pgliteHandle) {
                pgliteHandle.recordAlias(entName, alias, inserted.id);
              }
            }
            const sessionForEval = resolveWorkflowActor();
            for (const wf of triggerWorkflows) {
              if (wf.active === false || wf.event.entity.name !== entName) continue;
              const isFormMatch =
                wf.event.triggerKind === 'formSubmitted' &&
                (!wf.event.formSubmitted?.formView ||
                  wf.event.formSubmitted.formView === step.formView);
              const isRecordMatch =
                (wf.event.triggerKind === 'recordCreated' ||
                  wf.event.triggerKind === 'recordMatches') &&
                (!wf.event.when ||
                  wf.event.when.length === 0 ||
                  matchesPredicateList(inserted, wf.event.when, wf.event.conjunction));
              if (!isFormMatch && !isRecordMatch) continue;
              await executeMatchedWorkflowOrPolicy(wf, inserted, sessionForEval);
            }
            if (pgliteHandle) {
              await pgliteHandle.processOutbox();
            }
            break;
          }
          case 'triggerWebhook': {
            const eventName = typeof step.event === 'string' ? step.event : step.event.name;
            const resolvedPayload = step.payload
              ? resolveRecordWithAliases(step.payload, undefined, aliasByEntity)
              : {};
            const triggerRec: Record<string, unknown> = {
              ...resolvedPayload,
              body: resolvedPayload,
              headers: step.headers ?? {},
            };
            const sessionForEval = resolveWorkflowActor();
            for (const wf of triggerWorkflows) {
              if (wf.active === false || wf.event.triggerKind !== 'webhook') continue;
              if (wf.event.name !== eventName) continue;
              if (!hasMatchingWebhookSecret(wf, step.secret, step.headers)) continue;
              await executeMatchedWorkflowOrPolicy(wf, triggerRec, sessionForEval);
            }
            if (pgliteHandle) {
              await pgliteHandle.processOutbox();
            }
            break;
          }
          case 'triggerConnectorEvent': {
            const targetEventName = step.event
              ? typeof step.event === 'string'
                ? step.event
                : step.event.name
              : undefined;
            const resolvedPayload = step.payload
              ? resolveRecordWithAliases(step.payload, undefined, aliasByEntity)
              : {};
            const triggerRec: Record<string, unknown> = {
              ...resolvedPayload,
              payload: resolvedPayload,
            };
            const sessionForEval = resolveWorkflowActor();
            for (const wf of triggerWorkflows) {
              if (wf.active === false || wf.event.triggerKind !== 'connectorEvent') continue;
              if (targetEventName !== undefined) {
                if (wf.event.name !== targetEventName) continue;
              } else {
                const meta = wf.event.connectorEvent;
                if (!meta) continue;
                if (meta.toolkit !== step.toolkit || meta.eventType !== step.eventType) continue;
                if (meta.alias && step.alias && meta.alias !== step.alias) continue;
              }
              if (!matchesConnectorFilter(wf, resolvedPayload)) continue;
              await executeMatchedWorkflowOrPolicy(wf, triggerRec, sessionForEval);
            }
            if (pgliteHandle) {
              await pgliteHandle.processOutbox();
            }
            break;
          }
          case 'receiveEmail': {
            const hasAttachment = Boolean(
              step.email.hasAttachment ||
              (step.email.attachments && step.email.attachments.length > 0)
            );
            const mailbox = step.email.mailbox ?? 'INBOX';
            const bodyText = step.email.body ?? step.email.text ?? '';
            const plainText = step.email.text ?? step.email.body ?? '';
            const triggerRec: Record<string, unknown> = {
              from: step.email.from,
              to: step.email.to ?? '',
              subject: step.email.subject,
              body: bodyText,
              text: plainText,
              mailbox,
              hasAttachment,
              attachments: step.email.attachments ?? [],
            };
            const sessionForEval = resolveWorkflowActor();
            for (const wf of triggerWorkflows) {
              if (wf.active === false || wf.event.triggerKind !== 'emailReceived') continue;
              if (!matchesReceivedEmailFilter(wf, step.email, mailbox, hasAttachment)) continue;
              await executeMatchedWorkflowOrPolicy(wf, triggerRec, sessionForEval);
            }
            if (pgliteHandle) {
              await pgliteHandle.processOutbox();
            }
            break;
          }
        }
        stepReports.push({ index: i, kind: step.kind, description: desc, ok: true });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const message = snapshot ? `${detail}. Actual rows: ${diagnosticRows(snapshot)}` : detail;
        stepReports.push({
          index: i,
          kind: step.kind,
          description: desc,
          ok: false,
          detail: message,
        });
        return {
          name: story.name,
          ok: false,
          stepsExecuted: i + 1,
          durationMs: Date.now() - startedAt,
          ...(story.feature ? { feature: story.feature } : {}),
          ...(story.actor ? { actor: story.actor } : {}),
          ...(story.goal ? { goal: story.goal } : {}),
          ...(story.tags ? { tags: story.tags } : {}),
          ...(story.acceptanceCriteria ? { acceptanceCriteria: story.acceptanceCriteria } : {}),
          steps: stepReports,
          error: `Step #${i} (${desc}): ${message}`,
        };
      }
    }

    return {
      name: story.name,
      ok: true,
      stepsExecuted: story.steps.length,
      durationMs: Date.now() - startedAt,
      ...(story.feature ? { feature: story.feature } : {}),
      ...(story.actor ? { actor: story.actor } : {}),
      ...(story.goal ? { goal: story.goal } : {}),
      ...(story.tags ? { tags: story.tags } : {}),
      ...(story.acceptanceCriteria ? { acceptanceCriteria: story.acceptanceCriteria } : {}),
      steps: stepReports,
    };
  } finally {
    if (runtime) await runtime.dispose();
    if (pgliteHandle && !options.pglite?.container) {
      await pgliteHandle.dispose();
    }
  }
}

async function runSingleHttpStory(params: {
  readonly story: DeclarativeStoryDef;
  readonly httpHandle: HttpHandlerDomainLayerHandle;
  readonly recordResolver?: (
    entityName: string,
    id: string,
    actor: DomainSession | null
  ) => Promise<Readonly<Record<string, unknown>> | undefined>;
}): Promise<DeclarativeStoryResult> {
  const { story, httpHandle, recordResolver } = params;
  const startedAt = Date.now();
  const stepReports: StoryStepRunReport[] = [];
  let currentSession: DomainSession | null = null;
  let lastAction: StoryLastActionState = { kind: 'none' };
  let lastQueryOutcome: DomainQueryExecutionOutcome | undefined;
  let lastHiddenFields: ReadonlyArray<string> = [];
  const aliasByEntity = new Map<string, Map<string, string>>();

  for (let i = 0; i < story.steps.length; i += 1) {
    const step = story.steps[i]!;
    const desc = describeStoryStep(step);
    let stepDetail: string | undefined;
    try {
      switch (step.kind) {
        case 'as': {
          currentSession = normalizeSession(step.actor);
          break;
        }
        case 'anonymous': {
          currentSession = null;
          break;
        }
        case 'given':
        case 'provide':
        case 'withMocks':
        case 'stubExternal': {
          break;
        }
        case 'visitPage': {
          const pageName = typeof step.page === 'string' ? step.page : step.page.name;
          const resolvedParams = resolveRecordWithAliases(
            step.params ?? {},
            undefined,
            aliasByEntity
          );
          const res = await httpHandle.visitPage(pageName, resolvedParams, currentSession);
          if (res.ok) {
            const pageDataMap = resolvePageOutcomeData(res.data);
            lastHiddenFields = res.hiddenFields;
            lastAction = {
              kind: 'page',
              name: pageName,
              ok: true,
              outcome: {
                page: pageName,
                route: `/${pageName}`,
                data: pageDataMap,
                hiddenFields: res.hiddenFields,
              },
            };
          } else {
            lastAction = {
              kind: 'page',
              name: pageName,
              ok: false,
              rejection: {
                _tag: res.errorTag,
                message: res.message,
                fields: res.error ?? {},
                error: res.error ?? res,
              },
            };
          }
          break;
        }
        case 'expectPageAllowed': {
          if (lastAction.kind !== 'page' || !lastAction.ok) {
            throw new ValidationError({
              message:
                lastAction.kind === 'page'
                  ? `Expected page '${lastAction.name}' allowed, failed with ${lastAction.rejection._tag}: ${lastAction.rejection.message}`
                  : 'expectPageAllowed must follow visitPage',
            });
          }
          if (step.predicate) {
            assertAssertionCallback(
              toRecordAssertionArg(step.predicate),
              lastAction.outcome,
              'expectPageAllowed'
            );
          }
          break;
        }
        case 'expectPageDenied': {
          if (lastAction.kind !== 'page' || lastAction.ok) {
            throw new ValidationError({
              message:
                lastAction.kind === 'page'
                  ? `Expected page '${lastAction.name}' denied, but access succeeded`
                  : 'expectPageDenied must follow visitPage',
            });
          }
          if (step.errorTag && lastAction.rejection._tag !== step.errorTag) {
            throw new ValidationError({
              message: `Expected page denial '${step.errorTag}', got '${lastAction.rejection._tag}'`,
            });
          }
          if (step.assertErr) {
            assertAssertionCallback(
              toRecordAssertionArg(step.assertErr),
              lastAction.rejection,
              'expectPageDenied'
            );
          }
          break;
        }
        case 'expectPageData': {
          if (lastAction.kind !== 'page' || !lastAction.ok) {
            throw new ValidationError({
              message: `expectPageData('${step.alias}') failed: no successful page outcome`,
            });
          }
          const aliasOutcome = lastAction.outcome.data[step.alias];
          if (!aliasOutcome) {
            throw new ValidationError({
              message: `Page '${lastAction.name}' missing alias '${step.alias}'`,
            });
          }
          assertAssertionCallback(
            toRecordAssertionArg(step.assertFn),
            aliasOutcome,
            `expectPageData('${step.alias}')`
          );
          break;
        }
        case 'when': {
          const cmdName = typeof step.command === 'string' ? step.command : step.command.name;
          const cmdDef = typeof step.command === 'string' ? undefined : step.command;
          const resolvedInput = resolveRecordWithAliases(step.input, cmdDef?.target, aliasByEntity);
          const res = await httpHandle.executeCommand(cmdName, resolvedInput, currentSession);
          if (res.ok) {
            lastHiddenFields = res.hiddenFields;
            if (
              cmdDef &&
              typeof resolvedInput.id === 'string' &&
              isPlainRecord(res.data) &&
              typeof res.data.id === 'string'
            ) {
              let map = aliasByEntity.get(cmdDef.target.name);
              if (!map) {
                map = new Map();
                aliasByEntity.set(cmdDef.target.name, map);
              }
              map.set(resolvedInput.id, res.data.id);
            }
            lastAction = {
              kind: 'command',
              name: cmdName,
              ok: true,
              reply: res.data,
              emittedEvents: res.emittedEvents,
              hiddenFields: res.hiddenFields,
            };
          } else {
            lastAction = {
              kind: 'command',
              name: cmdName,
              ok: false,
              rejection: {
                _tag: res.errorTag,
                message: res.message,
                fields: res.error ?? {},
                error: res.error ?? res,
              },
            };
          }
          break;
        }
        case 'expectOk':
        case 'expectReplied': {
          if (lastAction.kind !== 'command' && lastAction.kind !== 'page') {
            throw new ValidationError({ message: `${step.kind} must follow when or visitPage` });
          }
          if (!lastAction.ok) {
            throw new ValidationError({
              message: `Expected '${lastAction.name}' ok, got [${lastAction.rejection._tag}]: ${lastAction.rejection.message}`,
            });
          }
          const replyVal = lastAction.kind === 'page' ? lastAction.outcome : lastAction.reply;
          if (step.assertReply) {
            assertAssertionCallback(toRecordAssertionArg(step.assertReply), replyVal, step.kind);
          }
          break;
        }
        case 'expectReject': {
          if (lastAction.kind !== 'command' && lastAction.kind !== 'page') {
            throw new ValidationError({ message: `expectReject must follow when or visitPage` });
          }
          if (lastAction.ok) {
            throw new ValidationError({
              message: `Expected '${lastAction.name}' rejection '${step.errorTag}', but succeeded`,
            });
          }
          if (lastAction.rejection._tag !== step.errorTag) {
            throw new ValidationError({
              message: `Expected rejection '${step.errorTag}', got '${lastAction.rejection._tag}' (${lastAction.rejection.message})`,
            });
          }
          if (step.pattern !== undefined) {
            const matched =
              typeof step.pattern === 'string'
                ? lastAction.rejection.message.includes(step.pattern)
                : step.pattern.test(lastAction.rejection.message);
            if (!matched) {
              throw new ValidationError({
                message: `Rejection message '${lastAction.rejection.message}' did not match ${String(step.pattern)}`,
              });
            }
          }
          if (step.assertErr) {
            assertAssertionCallback(
              toRecordAssertionArg(step.assertErr),
              lastAction.rejection,
              `expectReject('${step.errorTag}')`
            );
          }
          break;
        }
        case 'query': {
          const qName = typeof step.query === 'string' ? step.query : step.query.name;
          const resolvedParams = resolveRecordWithAliases(
            step.params ?? {},
            undefined,
            aliasByEntity
          );
          const res = await httpHandle.executeQuery(qName, resolvedParams, currentSession);
          if (!res.ok) {
            throw new ValidationError({
              message: `HTTP query '${qName}' failed [${res.errorTag}]: ${res.message}`,
            });
          }
          lastHiddenFields = res.hiddenFields;
          lastQueryOutcome = {
            query: qName,
            rows: res.data,
            total: res.data.length,
            hiddenFields: res.hiddenFields,
          };
          break;
        }
        case 'expectRows': {
          if (!lastQueryOutcome) {
            throw new ValidationError({ message: 'expectRows must follow query' });
          }
          if (typeof step.matcher === 'number') {
            if (lastQueryOutcome.rows.length !== step.matcher) {
              throw new ValidationError({
                message: `Expected ${step.matcher} query rows, got ${lastQueryOutcome.rows.length}`,
              });
            }
          } else {
            assertAssertionCallback(
              toRecordAssertionArg(step.matcher),
              lastQueryOutcome.rows,
              'expectRows'
            );
          }
          break;
        }
        case 'expectHidden': {
          const actualHidden = new Set(lastHiddenFields);
          for (const fName of step.fields) {
            if (
              lastQueryOutcome?.rows.some((r) => Object.prototype.hasOwnProperty.call(r, fName))
            ) {
              throw new ValidationError({
                message: `Expected field '${fName}' to be stripped from HTTP query rows`,
              });
            }
            if (actualHidden.size > 0 && !actualHidden.has(fName)) {
              throw new ValidationError({
                message: `Expected field '${fName}' in HTTP hiddenFields`,
              });
            }
          }
          break;
        }
        case 'expectRecord': {
          const entName = typeof step.entity === 'string' ? step.entity : step.entity.name;
          if (step.id !== undefined) {
            const resolvedIdVal = resolvePlaceholderValue(step.id, aliasByEntity, entName);
            const recId = typeof resolvedIdVal === 'string' ? resolvedIdVal : String(resolvedIdVal);
            let rec: Readonly<Record<string, unknown>> | undefined;
            if (recordResolver) {
              rec = await recordResolver(entName, recId, currentSession);
            } else if (httpHandle.fetchRecord) {
              const fetchRes = await httpHandle.fetchRecord(entName, recId, currentSession);
              if (fetchRes.ok) rec = fetchRes.data;
            }
            if (!rec) {
              throw new ValidationError({
                message: `HTTP record lookup for ${entName}('${recId}') returned no record`,
              });
            }
            if (step.assertRecord) {
              assertAssertionCallback(
                toRecordAssertionArg(step.assertRecord),
                rec,
                `expectRecord(${entName})`
              );
            }
          }
          break;
        }
        case 'expectEmitted': {
          if (
            lastAction.kind === 'command' &&
            lastAction.ok &&
            lastAction.emittedEvents.length > 0
          ) {
            const evName = typeof step.event === 'string' ? step.event : step.event.name;
            const candidates = lastAction.emittedEvents.filter((ev) => ev.name === evName);
            if (candidates.length === 0) {
              throw new ValidationError({
                message: `Expected event '${evName}' from HTTP command response`,
              });
            }
            if (step.predicate && !candidates.some((ev) => step.predicate!(ev.payload) !== false)) {
              throw new ValidationError({
                message: `HTTP event '${evName}' payload did not satisfy predicate`,
              });
            }
          }
          break;
        }
        case 'whenSaga':
        case 'expectPolicy':
        case 'expectWorkflow':
        case 'expectSagaCompensated':
        case 'expectExternalCall':
        case 'expectEmailSent':
        case 'expectHttpCalled':
        case 'expectAiCalled': {
          break;
        }
        case 'advanceTime': {
          stepDetail =
            'HTTP mode does not mock remote wall-clock; time advancement is enforced in memory/pglite modes';
          break;
        }
        case 'clickButton':
        case 'submitForm':
        case 'triggerWebhook':
        case 'triggerConnectorEvent':
        case 'receiveEmail': {
          stepDetail =
            'HTTP mode does not simulate external workflow triggers locally; enforced in memory/pglite modes';
          break;
        }
      }
      stepReports.push({
        index: i,
        kind: step.kind,
        description: desc,
        ok: true,
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stepReports.push({
        index: i,
        kind: step.kind,
        description: desc,
        ok: false,
        detail: message,
      });
      return {
        name: story.name,
        ok: false,
        stepsExecuted: i + 1,
        durationMs: Date.now() - startedAt,
        ...(story.feature ? { feature: story.feature } : {}),
        ...(story.actor ? { actor: story.actor } : {}),
        ...(story.goal ? { goal: story.goal } : {}),
        ...(story.tags ? { tags: story.tags } : {}),
        ...(story.acceptanceCriteria ? { acceptanceCriteria: story.acceptanceCriteria } : {}),
        steps: stepReports,
        error: `Step #${i} (${desc}): ${message}`,
      };
    }
  }

  return {
    name: story.name,
    ok: true,
    stepsExecuted: story.steps.length,
    durationMs: Date.now() - startedAt,
    ...(story.feature ? { feature: story.feature } : {}),
    ...(story.actor ? { actor: story.actor } : {}),
    ...(story.goal ? { goal: story.goal } : {}),
    ...(story.tags ? { tags: story.tags } : {}),
    ...(story.acceptanceCriteria ? { acceptanceCriteria: story.acceptanceCriteria } : {}),
    steps: stepReports,
  };
}

export async function runDomainStories(
  model: DomainModelDef,
  stories: ReadonlyArray<DeclarativeStoryDef>,
  options: RunDomainStoriesOptions = {}
): Promise<DeclarativeStoriesSummary> {
  const mode: StoryVerificationMode = options.mode ?? 'memory';
  const totalStart = Date.now();
  const results: DeclarativeStoryResult[] = [];

  if (mode === 'http') {
    const fetchHandler = options.http?.handler ?? options.http?.fetchHandler;
    if (!fetchHandler) {
      throw new ValidationError({
        message:
          "runDomainStories({ mode: 'http' }) requires options.http.handler (or fetchHandler)",
      });
    }
    const layersMod = await import('../adapters/story-layers');
    const httpHandle = layersMod.createHttpHandlerDomainLayer(fetchHandler, options.http);
    for (const story of stories) {
      results.push(
        await runSingleHttpStory({
          story,
          httpHandle,
          ...(options.http?.recordResolver ? { recordResolver: options.http.recordResolver } : {}),
        })
      );
    }
  } else {
    for (const story of stories) {
      results.push(
        await runSingleEngineStory({
          model,
          story,
          mode,
          options,
        })
      );
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    total: results.length,
    passed,
    failed,
    mode,
    durationMs: Date.now() - totalStart,
    results,
  };
}

// ---------------------------------------------------------------------------
// Acceptance Report Builders (JSON & STORIES.md)
// ---------------------------------------------------------------------------

export function buildStoriesReport(summary: DeclarativeStoriesSummary): StoriesReport {
  const byFeature = new Map<string, DeclarativeStoryResult[]>();
  const tagCounts: Record<string, number> = {};
  let totalDurationMs = summary.durationMs ?? 0;
  let computedDuration = 0;

  for (const story of summary.results) {
    const feat = story.feature ?? 'General';
    const list = byFeature.get(feat) ?? [];
    list.push(story);
    byFeature.set(feat, list);
    for (const tag of story.tags ?? []) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
    computedDuration += story.durationMs;
  }
  if (summary.durationMs === undefined) {
    totalDurationMs = computedDuration;
  }

  const features: StoryFeatureSummary[] = Array.from(byFeature.entries()).map(([feature, list]) => {
    const passed = list.filter((s) => s.ok).length;
    const criteriaSet = new Set<string>();
    for (const s of list) {
      for (const c of s.acceptanceCriteria ?? []) {
        criteriaSet.add(c);
      }
    }
    return {
      feature,
      total: list.length,
      passed,
      failed: list.length - passed,
      acceptanceCriteria: Array.from(criteriaSet),
      stories: list,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    mode: summary.mode ?? 'memory',
    total: summary.total,
    passed: summary.passed,
    failed: summary.failed,
    passRate: summary.total > 0 ? Number((summary.passed / summary.total).toFixed(4)) : 1,
    durationMs: totalDurationMs,
    features,
    tags: tagCounts,
    stories: summary.results,
  };
}

export function renderStoriesMarkdown(
  modelName: string,
  summary: DeclarativeStoriesSummary
): string {
  const report = buildStoriesReport(summary);
  const pct = Math.round(report.passRate * 100);
  const lines: string[] = [
    `# ${modelName} — Stories Verification Report`,
    '',
    `- **Mode**: \`${report.mode}\``,
    `- **Status**: ${report.failed === 0 ? 'PASS' : 'FAIL'} (${report.passed}/${report.total} passed, ${pct}%)`,
    `- **Duration**: ${report.durationMs}ms`,
    '',
  ];

  const tagEntries = Object.entries(report.tags);
  if (tagEntries.length > 0) {
    lines.push(`- **Tags**: ${tagEntries.map(([t, n]) => `\`${t}\` (${n})`).join(', ')}`, '');
  }

  for (const feat of report.features) {
    lines.push(`## Feature: ${feat.feature} (${feat.passed}/${feat.total})`, '');
    for (const story of feat.stories) {
      const badge = story.ok ? 'PASS' : 'FAIL';
      lines.push(`### [${badge}] ${story.name}`, '');
      if (story.actor) lines.push(`- **Actor**: ${story.actor}`);
      if (story.goal) lines.push(`- **Goal**: ${story.goal}`);
      if (story.tags && story.tags.length > 0) {
        lines.push(`- **Tags**: ${story.tags.map((t) => `\`${t}\``).join(', ')}`);
      }
      if (story.acceptanceCriteria && story.acceptanceCriteria.length > 0) {
        lines.push('- **Acceptance Criteria**:');
        for (const ac of story.acceptanceCriteria) {
          lines.push(`  - [${story.ok ? 'x' : ' '}] ${ac}`);
        }
      }
      lines.push(`- **Steps** (${story.stepsExecuted}, ${story.durationMs}ms):`);
      for (const s of story.steps) {
        lines.push(
          `  ${s.index + 1}. [${s.ok ? 'PASS' : 'FAIL'}] ${s.description}${s.detail ? ` — ${s.detail}` : ''}`
        );
      }
      if (story.error) {
        lines.push('', `> **Failure**: ${story.error}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export { type DomainClockMockHandle };
