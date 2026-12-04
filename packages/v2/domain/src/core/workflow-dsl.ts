import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Entity, resolveEntityComputedSpecs, type EntityDef, type EventDef } from './dsl';
import { extractEntityIdBrand, extractTypedStructFields } from './schema-ast';
import {
  DomainCompileError,
  type CompiledEventIR,
  type CompiledScheduledTriggerIR,
  type FieldRef,
  type FilterOp,
  type QueryPredicateIR,
  type RoutinePromptExprIR,
  type RoutinePromptPartIR,
  type TypedStructFieldIR,
  type WorkflowConditionClauseIR,
  type WorkflowDatePipeOptions,
  type WorkflowFactRefIR,
  type WorkflowPipeName,
  type WorkflowStepIR,
  type WorkflowTemplateIR,
  type WorkflowTemplatePartIR,
  type WorkflowValueIR,
} from './types';

export function isReadonlyArray<T>(value: unknown): value is ReadonlyArray<T> {
  return Array.isArray(value);
}

function normalizeArrayOrSingle<T>(
  raw: ReadonlyArray<T> | T | undefined
): ReadonlyArray<T> | undefined {
  if (!raw) return undefined;
  return isReadonlyArray<T>(raw) ? raw : [raw];
}

export type ExtendedTriggerKind =
  | 'buttonClick'
  | 'formSubmitted'
  | 'webhook'
  | 'connectorEvent'
  | 'emailReceived';

export type AnyTriggerKind = CompiledEventIR['triggerKind'] | ExtendedTriggerKind;

export type WebhookResponseConfigIR =
  | { readonly mode: 'default' }
  | {
      readonly mode: 'custom';
      readonly statusCode?: number;
      readonly contentType?: 'application/json' | 'text/plain';
      readonly body?: string;
    };

export type ButtonClickTriggerIR = {
  readonly buttonField: string;
};

export type FormSubmittedTriggerIR = {
  readonly formView: string;
};

export type WebhookTriggerIR = {
  readonly authorizationType: 'none' | 'bearer';
  readonly secret?: string;
  readonly payload?: ReadonlyArray<TypedStructFieldIR>;
  readonly response?: WebhookResponseConfigIR;
};

export type ConnectorEventTriggerIR = {
  readonly toolkit: string;
  readonly eventType: string;
  readonly alias?: string;
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly eventConfig?: Readonly<Record<string, unknown>>;
};

export type EmailReceivedFilterIR = {
  readonly from?: string;
  readonly to?: string;
  readonly subjectContains?: string;
  readonly hasAttachment?: boolean;
  readonly mailbox?: string;
};

export type EmailSecretBindingIR = {
  readonly type: 'secret';
  readonly alias: string;
};

export type EmailReceivedConnectionIR = {
  readonly connectionType: 'imap';
  readonly host: string;
  readonly port?: number;
  readonly secure?: boolean;
  readonly user: string;
  readonly password: string | EmailSecretBindingIR;
  readonly mailbox?: string;
  readonly pollIntervalMinutes?: number;
};

export type EmailReceivedTriggerIR = {
  readonly filter?: EmailReceivedFilterIR;
  readonly connection?: EmailReceivedConnectionIR;
  readonly mailbox?: string;
  readonly pollIntervalMinutes?: number;
};

export type CompiledExtendedEventIR = {
  readonly name: string;
  readonly triggerKind: AnyTriggerKind;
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

export type ExtendedEventDef<E extends EntityDef = EntityDef> = {
  readonly _kind: 'Event';
  readonly name: string;
  readonly triggerKind: AnyTriggerKind;
  readonly entity: E;
  readonly when?: ReadonlyArray<QueryPredicateIR>;
  readonly conjunction?: 'and' | 'or';
  readonly watchFields?: ReadonlyArray<string>;
  readonly schedule?: CompiledScheduledTriggerIR;
  readonly buttonClick?: ButtonClickTriggerIR;
  readonly formSubmitted?: FormSubmittedTriggerIR;
  readonly webhook?: WebhookTriggerIR;
  readonly connectorEvent?: ConnectorEventTriggerIR;
  readonly emailReceived?: EmailReceivedTriggerIR;
  readonly toIR: () => CompiledExtendedEventIR;
};

export type ButtonClickEventOpts<E extends EntityDef> = {
  readonly filter?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
  readonly conjunction?: 'and' | 'or';
};

export type WebhookEventSpec = {
  readonly secret?: string;
  readonly payloadSchema?: Schema.Top | ReadonlyArray<TypedStructFieldIR>;
  readonly response?: WebhookResponseConfigIR;
};

export type ConnectorEventSpec = {
  readonly toolkit: string;
  readonly eventType: string;
  readonly alias?: string;
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly eventConfig?: Readonly<Record<string, unknown>>;
};

export type EmailReceivedEventSpec = {
  readonly filter?: EmailReceivedFilterIR;
  readonly connection?: EmailReceivedConnectionIR;
  readonly mailbox?: string;
  readonly pollIntervalMinutes?: number;
};

export type RepeatWorkflowStepIR = {
  readonly kind: 'repeat';
  readonly alias?: string;
  readonly name?: string;
  readonly description?: string;
  readonly items: WorkflowFactRefIR;
  readonly targetEntity?: string;
  readonly body: ReadonlyArray<ExtendedWorkflowStepIR>;
};

export type ExtendedConditionWorkflowStepIR = Omit<WorkflowStepIR, 'kind' | 'then' | 'else'> & {
  readonly kind: 'condition';
  readonly then?: ReadonlyArray<ExtendedWorkflowStepIR>;
  readonly else?: ReadonlyArray<ExtendedWorkflowStepIR>;
};

export type ExtendedWorkflowStepIR =
  | Exclude<WorkflowStepIR, { readonly kind: 'condition' }>
  | ExtendedConditionWorkflowStepIR
  | RepeatWorkflowStepIR;

export function isRepeatWorkflowStep(
  step: ExtendedWorkflowStepIR | WorkflowStepIR
): step is RepeatWorkflowStepIR {
  return step.kind === 'repeat';
}

export type WorkflowElseIfBranchSpec = {
  readonly _kind: 'WorkflowElseIfBranch';
  readonly when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR;
  readonly then: Effect.Effect<void, never>;
  readonly match?: 'all' | 'any';
  readonly name?: string;
  readonly description?: string;
};

export type WorkflowElseIfOpts = {
  readonly match?: 'all' | 'any';
  readonly name?: string;
  readonly description?: string;
};

export function elseIf<AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
  when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR,
  thenEffect: Effect.Effect<AThen, never>,
  opts?: WorkflowElseIfOpts
): WorkflowElseIfBranchSpec {
  return {
    _kind: 'WorkflowElseIfBranch',
    when,
    then: Effect.asVoid(thenEffect),
    ...(opts?.match ? { match: opts.match } : {}),
    ...(opts?.name ? { name: opts.name } : {}),
    ...(opts?.description ? { description: opts.description } : {}),
  };
}

export type RepeatStepOpts = {
  readonly alias?: string;
  readonly name?: string;
  readonly description?: string;
};

export type RepeatStepResult = {
  readonly _kind: 'RepeatStepResult';
  readonly __stepKey: string;
};

export type RepeatItemProxy<E extends EntityDef | undefined = undefined> = [E] extends [EntityDef]
  ? WorkflowRecordFieldsProxy<E['fields']> & WorkflowFactHandle<unknown>
  : WorkflowFactHandle<unknown> & Readonly<Record<string, WorkflowFactHandle<unknown>>>;

export type ConditionalBranchBuilder = {
  elseIf<AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR,
    thenEffect: Effect.Effect<AThen, never>,
    opts?: WorkflowElseIfOpts
  ): ConditionalBranchBuilder;
  else<AElse extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    elseEffect: Effect.Effect<AElse, never>
  ): Effect.Effect<void>;
  end(): Effect.Effect<void>;
};

export const WORKFLOW_FACT_PLACEHOLDER_PREFIX = '__teable_fact__:';

export function makeWorkflowFactPlaceholder(key: string): string {
  return `${WORKFLOW_FACT_PLACEHOLDER_PREFIX}${key}`;
}

export type WorkflowValueInput<T = unknown> =
  | T
  | WorkflowFactRefIR
  | WorkflowTemplateIR
  | null
  | undefined;

export type WorkflowBranchOutcome = void | {
  readonly _kind:
    | 'GetRecordsStepResult'
    | 'RecordStepResult'
    | 'HttpStepResult'
    | 'AiStepResult'
    | 'ScriptStepResult'
    | 'EmailStepResult'
    | 'RepeatStepResult';
  readonly __stepKey: string;
};

export type WorkflowFactHandle<T = unknown> = WorkflowFactRefIR & {
  pipe(name: WorkflowPipeName, opts?: WorkflowDatePipeOptions): WorkflowFactHandle<string>;
  eq(value: WorkflowValueInput<T>): WorkflowConditionClauseIR;
  neq(value: WorkflowValueInput<T>): WorkflowConditionClauseIR;
  gt(value: WorkflowValueInput<T>): WorkflowConditionClauseIR;
  gte(value: WorkflowValueInput<T>): WorkflowConditionClauseIR;
  lt(value: WorkflowValueInput<T>): WorkflowConditionClauseIR;
  lte(value: WorkflowValueInput<T>): WorkflowConditionClauseIR;
  contains(value: WorkflowValueInput<string>): WorkflowConditionClauseIR;
  doesNotContain(value: WorkflowValueInput<string>): WorkflowConditionClauseIR;
  in(values: ReadonlyArray<WorkflowValueInput<T>>): WorkflowConditionClauseIR;
  notIn(values: ReadonlyArray<WorkflowValueInput<T>>): WorkflowConditionClauseIR;
  isEmpty(): WorkflowConditionClauseIR;
  isNotEmpty(): WorkflowConditionClauseIR;
  readonly email: WorkflowFactHandle<string>;
  readonly title: WorkflowFactHandle<string>;
  readonly id: WorkflowFactHandle<string>;
  readonly avatarUrl: WorkflowFactHandle<string>;
  readonly url: WorkflowFactHandle<string>;
  readonly name: WorkflowFactHandle<string>;
  readonly presignedUrl: WorkflowFactHandle<string>;
  readonly mimetype: WorkflowFactHandle<string>;
  readonly size: WorkflowFactHandle<number>;
};

export type WorkflowRecordFieldsProxy<F extends Record<string, Schema.Top>> = {
  readonly id: WorkflowFactHandle<string>;
  readonly url: WorkflowFactHandle<string>;
  readonly name: WorkflowFactHandle<string>;
  readonly createdTime: WorkflowFactHandle<string>;
  readonly createdBy: WorkflowFactHandle<string>;
  readonly $id: WorkflowFactHandle<string>;
  readonly $url: WorkflowFactHandle<string>;
  readonly $name: WorkflowFactHandle<string>;
  readonly $createdTime: WorkflowFactHandle<string>;
  readonly $createdBy: WorkflowFactHandle<string>;
} & ([string] extends [keyof F & string]
  ? Readonly<Record<string, WorkflowFactHandle<unknown>>>
  : {
      readonly [K in keyof F & string]: WorkflowFactHandle<Schema.Schema.Type<F[K]>>;
    });

type WorkflowRepeatBodyFn<
  E extends EntityDef,
  Item extends EntityDef | undefined,
  ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome,
> = {
  bivarianceHack(itemCtx: WorkflowRepeatItemContext<E, Item>): Effect.Effect<ABody, never>;
}['bivarianceHack'];

export type WorkflowActorProxy = WorkflowFactRefIR & {
  readonly id: WorkflowFactHandle<string>;
  readonly name: WorkflowFactHandle<string>;
  readonly email: WorkflowFactHandle<string>;
};

export type WorkflowScheduledTriggerProxy = {
  readonly actualTriggeredTime: WorkflowFactHandle<string>;
  readonly expectTriggerTime: WorkflowFactHandle<string>;
  readonly nextTriggerTime: WorkflowFactHandle<string>;
};

export type GetRecordsStepResult<E extends EntityDef = EntityDef> = {
  readonly _kind: 'GetRecordsStepResult';
  readonly __stepKey: string;
  readonly __entity: E;
  readonly records: WorkflowFactHandle<ReadonlyArray<unknown>>;
  readonly count: WorkflowFactHandle<number>;
  readonly items: WorkflowRecordFieldsProxy<E['fields']>;
};

export type RecordStepResult<E extends EntityDef = EntityDef> = {
  readonly _kind: 'RecordStepResult';
  readonly __stepKey: string;
  readonly id: WorkflowFactHandle<string>;
  readonly url: WorkflowFactHandle<string>;
  readonly fields: WorkflowRecordFieldsProxy<E['fields']>;
};

export type HttpStepResult = {
  readonly _kind: 'HttpStepResult';
  readonly __stepKey: string;
  readonly status: WorkflowFactHandle<number>;
  readonly data: WorkflowFactHandle<unknown>;
  readonly body: WorkflowFactHandle<unknown>;
};

export type AiStepResult = {
  readonly _kind: 'AiStepResult';
  readonly __stepKey: string;
  readonly text: WorkflowFactHandle<string>;
  readonly data: WorkflowFactHandle<unknown>;
};

export type ScriptStepResult = {
  readonly _kind: 'ScriptStepResult';
  readonly __stepKey: string;
  readonly data: WorkflowFactHandle<unknown>;
  readonly output: WorkflowFactHandle<unknown>;
};

export type EmailStepResult = {
  readonly _kind: 'EmailStepResult';
  readonly __stepKey: string;
};

export type WorkflowStepCommonOpts = {
  readonly alias?: string;
  readonly name?: string;
  readonly description?: string;
  readonly loop?: WorkflowFactRefIR;
};

export type WorkflowSendEmailOpts = WorkflowStepCommonOpts & {
  readonly to?: WorkflowValueInput<string>;
  readonly cc?: WorkflowValueInput<string>;
  readonly bcc?: WorkflowValueInput<string>;
  readonly sender?: WorkflowValueInput<string>;
  readonly senderName?: WorkflowValueInput<string>;
  readonly replyTo?: WorkflowValueInput<string>;
  readonly subject: WorkflowValueInput<string>;
  readonly body?: WorkflowValueInput<string>;
};

export type WorkflowGetRecordsOpts<E extends EntityDef> = WorkflowStepCommonOpts & {
  readonly view?: string;
  readonly where?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
  readonly conjunction?: 'and' | 'or';
  readonly skip?: WorkflowValueInput<number | string>;
  readonly take?: WorkflowValueInput<number | string>;
};

export type WorkflowFieldPatch<E extends EntityDef> = {
  readonly [K in keyof E['fields'] & string]?: WorkflowValueInput<
    Schema.Schema.Type<E['fields'][K]>
  >;
};

export type WorkflowHttpRequestOpts = WorkflowStepCommonOpts & {
  readonly url: WorkflowValueInput<string>;
  readonly method?: string;
  readonly contentType?: string;
  readonly headers?:
    | Readonly<Record<string, WorkflowValueInput<string>>>
    | ReadonlyArray<{
        readonly key: WorkflowValueInput<string>;
        readonly value: WorkflowValueInput<string>;
      }>;
  readonly body?:
    | WorkflowValueInput<string>
    | Readonly<Record<string, WorkflowValueInput<unknown>>>
    | ReadonlyArray<{
        readonly key: WorkflowValueInput<string>;
        readonly value: WorkflowValueInput<unknown>;
      }>;
  readonly arrayKey?: WorkflowFactRefIR;
};

export type WorkflowAiGenerateOpts = WorkflowStepCommonOpts & {
  readonly prompt: WorkflowValueInput<string>;
  readonly model?: string;
  readonly temperature?: number;
  readonly outputType?: 'string' | 'object';
};

export type WorkflowScriptOpts = WorkflowStepCommonOpts & {
  readonly code: string;
  readonly dependencies?: ReadonlyArray<{ readonly name: string; readonly version: string }>;
};

export type WorkflowWhenOpts<
  AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome,
  AElse extends WorkflowBranchOutcome = WorkflowBranchOutcome,
> = {
  readonly name?: string;
  readonly description?: string;
  readonly match?: 'all' | 'any';
  readonly then: Effect.Effect<AThen, never>;
  readonly elseIf?: ReadonlyArray<WorkflowElseIfBranchSpec>;
  readonly else?: Effect.Effect<AElse, never>;
};

export type ExtendedWorkflowWhenOpts<
  AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome,
  AElse extends WorkflowBranchOutcome = WorkflowBranchOutcome,
> = WorkflowWhenOpts<AThen, AElse> & {
  readonly elseIf?: ReadonlyArray<WorkflowElseIfBranchSpec>;
};

export type WorkflowRepeatItemContext<
  TriggerEntity extends EntityDef = EntityDef,
  ItemEntity extends EntityDef | undefined = undefined,
> = WorkflowRunContext<TriggerEntity> & {
  readonly item: RepeatItemProxy<ItemEntity>;
  readonly index: WorkflowFactHandle<number>;
  readonly repeatStepKey: string;
};

export type RepeatItemContext<
  TriggerEntity extends EntityDef = EntityDef,
  ItemEntity extends EntityDef | undefined = undefined,
> = ExtendedWorkflowRunContext<TriggerEntity> & {
  readonly item: RepeatItemProxy<ItemEntity>;
  readonly index: WorkflowFactHandle<number>;
  readonly repeatStepKey: string;
};

type WorkflowRunContextCommon<E extends EntityDef = EntityDef> = {
  readonly trigger: WorkflowRecordTriggerOrScheduledProxy<E>;
  readonly actor: WorkflowActorProxy;
  readonly tpl: typeof tpl;
  getRecords<T extends EntityDef>(
    alias: string,
    target: T,
    opts?: WorkflowGetRecordsOpts<T>
  ): Effect.Effect<GetRecordsStepResult<T>>;
  getRecords<T extends EntityDef>(
    target: T,
    opts?: WorkflowGetRecordsOpts<T>
  ): Effect.Effect<GetRecordsStepResult<T>>;
  sendEmail(opts: WorkflowSendEmailOpts): Effect.Effect<EmailStepResult>;
  createRecord<T extends EntityDef>(
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  createRecord<T extends EntityDef>(
    alias: string,
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  updateRecord<T extends EntityDef>(
    target: T,
    recordId: WorkflowValueInput<string>,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  updateRecord<T extends EntityDef>(
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  updateRecord<T extends EntityDef>(
    alias: string,
    target: T,
    recordId: WorkflowValueInput<string>,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  updateRecord<T extends EntityDef>(
    alias: string,
    target: T,
    spec: {
      readonly id?: WorkflowValueInput<string>;
      readonly recordId?: WorkflowValueInput<string>;
      readonly fields: WorkflowFieldPatch<T>;
    },
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  updateRecord<T extends EntityDef>(
    alias: string,
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  updateRecord<T extends EntityDef>(
    target: T,
    spec: {
      readonly id?: WorkflowValueInput<string>;
      readonly recordId?: WorkflowValueInput<string>;
      readonly fields: WorkflowFieldPatch<T>;
    },
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  httpRequest(opts: WorkflowHttpRequestOpts): Effect.Effect<HttpStepResult>;
  aiGenerate(opts: WorkflowAiGenerateOpts): Effect.Effect<AiStepResult>;
  script(codeOrOpts: string | WorkflowScriptOpts): Effect.Effect<ScriptStepResult>;
  when<
    AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome,
    AElse extends WorkflowBranchOutcome = WorkflowBranchOutcome,
  >(
    when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR,
    opts: WorkflowWhenOpts<AThen, AElse>
  ): Effect.Effect<void>;
  elseIf<AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR,
    thenEffect: Effect.Effect<AThen, never>,
    opts?: WorkflowElseIfOpts
  ): WorkflowElseIfBranchSpec;
  ifWhen<AThen extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR,
    thenEffect: Effect.Effect<AThen, never>,
    opts?: WorkflowElseIfOpts
  ): ConditionalBranchBuilder;
};

export type WorkflowRunContext<E extends EntityDef = EntityDef> = WorkflowRunContextCommon<E> & {
  forEach<T extends EntityDef, ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    collection: GetRecordsStepResult<T> | WorkflowFactHandle<ReadonlyArray<unknown>>,
    body: (item: WorkflowRecordFieldsProxy<T['fields']>) => Effect.Effect<ABody, never>
  ): Effect.Effect<void>;
  repeat<T extends EntityDef, ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    itemsFact: GetRecordsStepResult<T>,
    body: (itemCtx: WorkflowRepeatItemContext<E, T>) => Effect.Effect<ABody, never>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult>;
  repeat<ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    itemsFact: WorkflowFactHandle<ReadonlyArray<unknown>> | WorkflowFactRefIR,
    body: (itemCtx: WorkflowRepeatItemContext<E, undefined>) => Effect.Effect<ABody, never>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult>;
};

export type ExtendedWorkflowRunContext<E extends EntityDef = EntityDef> =
  WorkflowRunContextCommon<E> & {
    repeat<T extends EntityDef, ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
      itemsFact: GetRecordsStepResult<T>,
      body: (itemCtx: RepeatItemContext<E, T>) => Effect.Effect<ABody, never>,
      opts?: RepeatStepOpts
    ): Effect.Effect<RepeatStepResult>;
    repeat<ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
      itemsFact: WorkflowFactHandle<ReadonlyArray<unknown>> | WorkflowFactRefIR,
      body: (itemCtx: RepeatItemContext<E, undefined>) => Effect.Effect<ABody, never>,
      opts?: RepeatStepOpts
    ): Effect.Effect<RepeatStepResult>;
  };

export type WorkflowRecordTriggerOrScheduledProxy<E extends EntityDef> = WorkflowRecordFieldsProxy<
  E['fields']
> &
  WorkflowScheduledTriggerProxy;

export type WorkflowRunFn<E extends EntityDef = EntityDef> = {
  bivarianceHack(ctx: WorkflowRunContext<E>): Effect.Effect<WorkflowBranchOutcome, never>;
}['bivarianceHack'];

export type ExtendedWorkflowRunFn<E extends EntityDef = EntityDef> = {
  bivarianceHack(ctx: ExtendedWorkflowRunContext<E>): Effect.Effect<WorkflowBranchOutcome, never>;
}['bivarianceHack'];

export type CompiledExtendedWorkflowIR = {
  readonly name: string;
  readonly event: string;
  readonly description?: string;
  readonly active?: boolean;
  readonly hasRunHandler?: boolean;
  readonly traceError?: string;
  readonly steps: ReadonlyArray<ExtendedWorkflowStepIR>;
  readonly emits?: ReadonlyArray<string>;
  readonly async?: boolean;
};

export type ExtendedWorkflowDef<E extends EntityDef = EntityDef> = {
  readonly _kind: 'Workflow';
  readonly name: string;
  readonly event: EventDef<E> | ExtendedEventDef<E>;
  readonly description?: string;
  readonly active?: boolean;
  readonly run?: {
    bivarianceHack(ctx: ExtendedWorkflowRunContext<E>): Effect.Effect<WorkflowBranchOutcome, never>;
  }['bivarianceHack'];
  readonly steps: ReadonlyArray<ExtendedWorkflowStepIR>;
  readonly emits?: ReadonlyArray<EventDef | ExtendedEventDef>;
  readonly async?: boolean;
  readonly toIR: () => CompiledExtendedWorkflowIR;
};

const EMPTY_TRIGGER_ENTITY_CACHE: { entity?: EntityDef } = {};

function getEmptyTriggerEntity(): EntityDef {
  EMPTY_TRIGGER_ENTITY_CACHE.entity ??= Entity('__Trigger__', {});
  return EMPTY_TRIGGER_ENTITY_CACHE.entity;
}

function extractWebhookPayloadFields(
  payloadSchema: WebhookEventSpec['payloadSchema']
): ReadonlyArray<TypedStructFieldIR> | undefined {
  if (!payloadSchema) return undefined;
  if (Array.isArray(payloadSchema)) {
    return [...payloadSchema];
  }
  if (Schema.isSchema(payloadSchema)) {
    return extractTypedStructFields(payloadSchema);
  }
  return undefined;
}

export function buttonClick<E extends EntityDef>(
  name: string,
  entity: E,
  buttonField: (keyof E['fields'] & string) | FieldRef<unknown>,
  opts?: ButtonClickEventOpts<E>
): ExtendedEventDef<E> {
  const fieldName = typeof buttonField === 'string' ? buttonField : buttonField.__field;
  const when = opts?.filter ? normalizeArrayOrSingle(opts.filter(entity.f)) : undefined;
  const buttonClickMeta: ButtonClickTriggerIR = { buttonField: fieldName };

  return {
    _kind: 'Event',
    name,
    triggerKind: 'buttonClick',
    entity,
    ...(when ? { when } : {}),
    ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
    watchFields: [fieldName],
    buttonClick: buttonClickMeta,
    toIR: () => ({
      name,
      triggerKind: 'buttonClick',
      entity: entity.name,
      ...(when ? { when } : {}),
      ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      watchFields: [fieldName],
      buttonClick: buttonClickMeta,
    }),
  };
}

export function formSubmitted<E extends EntityDef>(
  name: string,
  entity: E,
  formView: string
): ExtendedEventDef<E> {
  const formSubmittedMeta: FormSubmittedTriggerIR = { formView };
  return {
    _kind: 'Event',
    name,
    triggerKind: 'formSubmitted',
    entity,
    formSubmitted: formSubmittedMeta,
    toIR: () => ({
      name,
      triggerKind: 'formSubmitted',
      entity: entity.name,
      formSubmitted: formSubmittedMeta,
    }),
  };
}

export function webhook(name: string, opts?: WebhookEventSpec): ExtendedEventDef<EntityDef> {
  const payload = extractWebhookPayloadFields(opts?.payloadSchema);
  const webhookMeta: WebhookTriggerIR = {
    authorizationType: opts?.secret ? 'bearer' : 'none',
    ...(opts?.secret ? { secret: opts.secret } : {}),
    ...(payload ? { payload } : {}),
    ...(opts?.response ? { response: opts.response } : {}),
  };

  return {
    _kind: 'Event',
    name,
    triggerKind: 'webhook',
    entity: getEmptyTriggerEntity(),
    webhook: webhookMeta,
    toIR: () => ({
      name,
      triggerKind: 'webhook',
      entity: '',
      ...(payload ? { payload } : {}),
      webhook: webhookMeta,
    }),
  };
}

export function connectorEvent(
  name: string,
  spec: ConnectorEventSpec
): ExtendedEventDef<EntityDef> {
  const connectorMeta: ConnectorEventTriggerIR = {
    toolkit: spec.toolkit,
    eventType: spec.eventType,
    ...(spec.alias ? { alias: spec.alias } : {}),
    ...(spec.filter ? { filter: { ...spec.filter } } : {}),
    ...(spec.eventConfig ? { eventConfig: { ...spec.eventConfig } } : {}),
  };

  return {
    _kind: 'Event',
    name,
    triggerKind: 'connectorEvent',
    entity: getEmptyTriggerEntity(),
    connectorEvent: connectorMeta,
    toIR: () => ({
      name,
      triggerKind: 'connectorEvent',
      entity: '',
      connectorEvent: connectorMeta,
    }),
  };
}

export function emailReceived(
  name: string,
  opts?: EmailReceivedEventSpec
): ExtendedEventDef<EntityDef> {
  const emailMeta: EmailReceivedTriggerIR = {
    ...(opts?.filter ? { filter: { ...opts.filter } } : {}),
    ...(opts?.connection ? { connection: { ...opts.connection } } : {}),
    ...(opts?.mailbox ? { mailbox: opts.mailbox } : {}),
    ...(opts?.pollIntervalMinutes !== undefined
      ? { pollIntervalMinutes: opts.pollIntervalMinutes }
      : {}),
  };

  return {
    _kind: 'Event',
    name,
    triggerKind: 'emailReceived',
    entity: getEmptyTriggerEntity(),
    emailReceived: emailMeta,
    toIR: () => ({
      name,
      triggerKind: 'emailReceived',
      entity: '',
      emailReceived: emailMeta,
    }),
  };
}

export const ExtendedEvent = {
  buttonClick,
  formSubmitted,
  webhook,
  connectorEvent,
  emailReceived,
} as const;

export type RoutinePromptContext = {
  prompt(
    strings: TemplateStringsArray,
    ...values: ReadonlyArray<string | number | boolean | RoutinePromptPartIR | RoutinePromptExprIR>
  ): RoutinePromptExprIR;
  table(entity: EntityDef): RoutinePromptPartIR;
  field(ref: FieldRef<unknown>): RoutinePromptPartIR;
  field<E extends EntityDef>(entity: E, fieldName: keyof E['fields'] & string): RoutinePromptPartIR;
  view(entity: EntityDef, viewName: string): RoutinePromptPartIR;
  filter<E extends EntityDef>(
    entity: E,
    where: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR,
    conjunction?: 'and' | 'or'
  ): RoutinePromptPartIR;
  query(q: { readonly name: string }): RoutinePromptPartIR;
  command(c: { readonly name: string }): RoutinePromptPartIR;
};

import { isWorkflowFactRef, isWorkflowTemplate } from '../shared/workflow';
export { isWorkflowFactRef, isWorkflowTemplate } from '../shared/workflow';

export function isRoutinePromptExpr(value: unknown): value is RoutinePromptExprIR {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'RoutinePrompt'
  );
}

export function normalizeFactRefIR(raw: WorkflowFactRefIR): WorkflowFactRefIR {
  return {
    _kind: 'WorkflowFactRef',
    source: raw.source,
    ...(raw.stepKey !== undefined ? { stepKey: raw.stepKey } : {}),
    ...(raw.entity !== undefined ? { entity: raw.entity } : {}),
    ...(raw.field !== undefined ? { field: raw.field } : {}),
    ...(raw.subPath !== undefined ? { subPath: raw.subPath } : {}),
    ...(raw.metaPath !== undefined ? { metaPath: raw.metaPath } : {}),
    ...(raw.isArrayItem ? { isArrayItem: true } : {}),
    ...(raw.pipes && raw.pipes.length > 0 ? { pipes: [...raw.pipes] } : {}),
    ...(raw.pipeOptions ? { pipeOptions: raw.pipeOptions } : {}),
  };
}

export function normalizeWorkflowValue(value: WorkflowValueInput): WorkflowValueIR | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (isWorkflowFactRef(value)) return normalizeFactRefIR(value);
  if (isWorkflowTemplate(value)) {
    return {
      _kind: 'WorkflowTemplate',
      parts: value.parts.map((part) =>
        part.kind === 'fact' ? { kind: 'fact', ref: normalizeFactRefIR(part.ref) } : part
      ),
    };
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return String(value);
}

function appendTemplatePart(
  parts: WorkflowTemplatePartIR[],
  raw: WorkflowValueInput<unknown>
): void {
  if (raw === undefined || raw === null) return;
  if (isWorkflowFactRef(raw)) {
    parts.push({ kind: 'fact', ref: normalizeFactRefIR(raw) });
    return;
  }
  if (isWorkflowTemplate(raw)) {
    for (const inner of raw.parts) {
      if (inner.kind === 'fact') {
        parts.push({ kind: 'fact', ref: normalizeFactRefIR(inner.ref) });
      } else {
        parts.push(inner);
      }
    }
    return;
  }
  const str = String(raw);
  if (str.length > 0) {
    parts.push({ kind: 'literal', value: str });
  }
}

export function tpl(
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<WorkflowValueInput<unknown>>
): WorkflowTemplateIR {
  const parts: WorkflowTemplatePartIR[] = [];
  for (let i = 0; i < strings.length; i += 1) {
    const lit = strings[i]!;
    if (lit.length > 0) {
      parts.push({ kind: 'literal', value: lit });
    }
    if (i < values.length) {
      appendTemplatePart(parts, values[i]);
    }
  }
  return { _kind: 'WorkflowTemplate', parts };
}

class WorkflowFactHandleImpl<T = unknown> {
  readonly _kind = 'WorkflowFactRef' as const;
  declare readonly source: WorkflowFactRefIR['source'];
  declare readonly stepKey?: string;
  declare readonly entity?: string;
  declare readonly field?: string;
  declare readonly subPath?: WorkflowFactRefIR['subPath'];
  declare readonly metaPath?: string;
  declare readonly isArrayItem?: boolean;
  declare readonly pipes?: WorkflowFactRefIR['pipes'];
  declare readonly pipeOptions?: WorkflowFactRefIR['pipeOptions'];
  declare readonly __phantom?: (value: T) => void;

  constructor(data: WorkflowFactRefIR) {
    Object.assign(this, data);
  }

  private toFactData(): WorkflowFactRefIR {
    return normalizeFactRefIR(this);
  }

  private clause(
    operator: FilterOp,
    value?: WorkflowValueInput<unknown>
  ): WorkflowConditionClauseIR {
    return {
      left: this.toFactData(),
      operator,
      ...(value !== undefined ? { value: normalizeWorkflowValue(value) } : {}),
    };
  }

  private subProp<U>(subPath: WorkflowFactRefIR['subPath']): WorkflowFactHandle<U> {
    if (this.subPath) {
      return new WorkflowFactHandleImpl<U>(this.toFactData());
    }
    return new WorkflowFactHandleImpl<U>({ ...this.toFactData(), subPath });
  }

  pipe(pipeName: WorkflowPipeName, opts?: WorkflowDatePipeOptions): WorkflowFactHandle<string> {
    const data = this.toFactData();
    const nextPipes = [...(data.pipes ?? []), pipeName];
    const nextOptions =
      pipeName === 'formatDate'
        ? {
            ...data.pipeOptions,
            formatDate: {
              date: 'YYYY-MM-DD',
              time: 'None' as const,
              timeZone: 'UTC',
              ...data.pipeOptions?.formatDate,
              ...opts,
            },
          }
        : data.pipeOptions;
    return makeWorkflowFactHandle<string>({
      ...data,
      pipes: nextPipes,
      ...(nextOptions ? { pipeOptions: nextOptions } : {}),
    });
  }

  eq(value: WorkflowValueInput<T>): WorkflowConditionClauseIR {
    return this.clause('is', value);
  }
  neq(value: WorkflowValueInput<T>): WorkflowConditionClauseIR {
    return this.clause('isNot', value);
  }
  gt(value: WorkflowValueInput<T>): WorkflowConditionClauseIR {
    return this.clause('isGreater', value);
  }
  gte(value: WorkflowValueInput<T>): WorkflowConditionClauseIR {
    return this.clause('isGreaterEqual', value);
  }
  lt(value: WorkflowValueInput<T>): WorkflowConditionClauseIR {
    return this.clause('isLess', value);
  }
  lte(value: WorkflowValueInput<T>): WorkflowConditionClauseIR {
    return this.clause('isLessEqual', value);
  }
  contains(value: WorkflowValueInput<string>): WorkflowConditionClauseIR {
    return this.clause('contains', value);
  }
  doesNotContain(value: WorkflowValueInput<string>): WorkflowConditionClauseIR {
    return this.clause('doesNotContain', value);
  }
  in(values: ReadonlyArray<WorkflowValueInput<T>>): WorkflowConditionClauseIR {
    return this.clause('isAnyOf', [...values]);
  }
  notIn(values: ReadonlyArray<WorkflowValueInput<T>>): WorkflowConditionClauseIR {
    return this.clause('isNoneOf', [...values]);
  }
  isEmpty(): WorkflowConditionClauseIR {
    return this.clause('isEmpty');
  }
  isNotEmpty(): WorkflowConditionClauseIR {
    return this.clause('isNotEmpty');
  }

  get email(): WorkflowFactHandle<string> {
    return this.subProp<string>('email');
  }
  get title(): WorkflowFactHandle<string> {
    return this.subProp<string>('title');
  }
  get id(): WorkflowFactHandle<string> {
    return this.subProp<string>('id');
  }
  get avatarUrl(): WorkflowFactHandle<string> {
    return this.subProp<string>('avatarUrl');
  }
  get url(): WorkflowFactHandle<string> {
    return this.subProp<string>('url');
  }
  get name(): WorkflowFactHandle<string> {
    return this.subProp<string>('name');
  }
  get presignedUrl(): WorkflowFactHandle<string> {
    return this.subProp<string>('presignedUrl');
  }
  get mimetype(): WorkflowFactHandle<string> {
    return this.subProp<string>('mimetype');
  }
  get size(): WorkflowFactHandle<number> {
    return this.subProp<number>('size');
  }
}

export function makeWorkflowFactHandle<T = unknown>(raw: WorkflowFactRefIR): WorkflowFactHandle<T> {
  return new WorkflowFactHandleImpl<T>(normalizeFactRefIR(raw));
}

const TRIGGER_RECORD_META_KEYS: Readonly<Record<string, string>> = {
  $id: '$.record.id',
  $url: '$.record.url',
  $name: '$.record.name',
  $createdTime: '$.record.createdTime',
  $createdBy: '$.record.createdBy',
};

const TRIGGER_SCHEDULE_META_KEYS: Readonly<Record<string, string>> = {
  actualTriggeredTime: '$.actualTriggeredTime',
  expectTriggerTime: '$.expectTriggerTime',
  nextTriggerTime: '$.nextTriggerTime',
};

function getEntityColumnFieldSet(entity: EntityDef | undefined): Set<string> {
  if (!entity) return new Set();
  const idBrand = extractEntityIdBrand(entity.fields);
  const cols = new Set<string>(Object.keys(entity.fields));
  if (idBrand) cols.delete(idBrand.idFieldName);
  for (const computedName of Object.keys(resolveEntityComputedSpecs(entity))) {
    cols.add(computedName);
  }
  return cols;
}

const NON_ENTITY_TRIGGER_KINDS = new Set([
  'scheduledTime',
  'webhook',
  'connectorEvent',
  'emailReceived',
]);

type WorkflowRecordProxyTarget = Record<string, WorkflowFactHandle<unknown>> & {
  readonly id: WorkflowFactHandle<string>;
  readonly url: WorkflowFactHandle<string>;
  readonly name: WorkflowFactHandle<string>;
  readonly createdTime: WorkflowFactHandle<string>;
  readonly createdBy: WorkflowFactHandle<string>;
  readonly $id: WorkflowFactHandle<string>;
  readonly $url: WorkflowFactHandle<string>;
  readonly $name: WorkflowFactHandle<string>;
  readonly $createdTime: WorkflowFactHandle<string>;
  readonly $createdBy: WorkflowFactHandle<string>;
  readonly actualTriggeredTime: WorkflowFactHandle<string>;
  readonly expectTriggerTime: WorkflowFactHandle<string>;
  readonly nextTriggerTime: WorkflowFactHandle<string>;
};

function makeWorkflowRecordProxyTarget(): WorkflowRecordProxyTarget {
  const placeholder = makeWorkflowFactHandle<string>({
    _kind: 'WorkflowFactRef',
    source: 'trigger',
    metaPath: '$.record.id',
  });
  const base: Record<string, WorkflowFactHandle<unknown>> = {};
  return Object.assign(base, {
    id: placeholder,
    url: placeholder,
    name: placeholder,
    createdTime: placeholder,
    createdBy: placeholder,
    $id: placeholder,
    $url: placeholder,
    $name: placeholder,
    $createdTime: placeholder,
    $createdBy: placeholder,
    actualTriggeredTime: placeholder,
    expectTriggerTime: placeholder,
    nextTriggerTime: placeholder,
  });
}

function makeTriggerProxy<E extends EntityDef>(params: {
  readonly triggerKind: string;
  readonly entity?: E;
}): WorkflowRecordTriggerOrScheduledProxy<E>;
function makeTriggerProxy(params: {
  readonly triggerKind: string;
  readonly entity?: EntityDef;
}): WorkflowRecordTriggerOrScheduledProxy<EntityDef> {
  const { triggerKind, entity } = params;
  const isScheduled = triggerKind === 'scheduledTime';
  const isNonEntity = NON_ENTITY_TRIGGER_KINDS.has(triggerKind);
  const knownFields = isNonEntity ? new Set<string>() : getEntityColumnFieldSet(entity);
  const idFieldName =
    !isNonEntity && entity ? extractEntityIdBrand(entity.fields)?.idFieldName : undefined;
  const target = makeWorkflowRecordProxyTarget();
  return new Proxy(target, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (isScheduled && prop in TRIGGER_SCHEDULE_META_KEYS) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'trigger',
          metaPath: TRIGGER_SCHEDULE_META_KEYS[prop],
        });
      }
      if (isNonEntity) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'trigger',
          metaPath: `$.${prop}`,
        });
      }
      if (prop in TRIGGER_RECORD_META_KEYS) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'trigger',
          metaPath: TRIGGER_RECORD_META_KEYS[prop],
        });
      }
      if (idFieldName && prop === idFieldName) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'trigger',
          metaPath: '$.record.id',
        });
      }
      if (
        entity &&
        (knownFields.has(prop) || !['id', 'url', 'name', 'createdTime', 'createdBy'].includes(prop))
      ) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'trigger',
          entity: entity.name,
          field: prop,
        });
      }
      return makeWorkflowFactHandle({
        _kind: 'WorkflowFactRef',
        source: 'trigger',
        metaPath: `$.record.${prop}`,
      });
    },
  });
}

function makeStepRecordFieldsProxy<E extends EntityDef>(params: {
  readonly stepKey: string;
  readonly entity: E;
  readonly isArrayItem: boolean;
}): WorkflowRecordFieldsProxy<E['fields']>;
function makeStepRecordFieldsProxy(params: {
  readonly stepKey: string;
  readonly entity: EntityDef;
  readonly isArrayItem: boolean;
}): WorkflowRecordFieldsProxy<EntityDef['fields']> {
  const { stepKey, entity, isArrayItem } = params;
  const prefix = isArrayItem ? '$.records.*' : '$';
  const knownFields = getEntityColumnFieldSet(entity);
  const idFieldName = extractEntityIdBrand(entity.fields)?.idFieldName;
  const target = makeWorkflowRecordProxyTarget();
  return new Proxy(target, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (idFieldName && prop === idFieldName) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          isArrayItem,
          metaPath: `${prefix}.id`,
        });
      }
      if (
        prop.startsWith('$') &&
        prop.slice(1) in { id: 1, url: 1, name: 1, createdTime: 1, createdBy: 1 }
      ) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          isArrayItem,
          metaPath: `${prefix}.${prop.slice(1)}`,
        });
      }
      if (
        !knownFields.has(prop) &&
        prop in { id: 1, url: 1, name: 1, createdTime: 1, createdBy: 1 }
      ) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          isArrayItem,
          metaPath: `${prefix}.${prop}`,
        });
      }
      return makeWorkflowFactHandle({
        _kind: 'WorkflowFactRef',
        source: 'step',
        stepKey,
        entity: entity.name,
        field: prop,
        isArrayItem,
      });
    },
  });
}

function makeActorProxy(): WorkflowActorProxy {
  return {
    _kind: 'WorkflowFactRef',
    source: 'actor',
    metaPath: '$.user.name',
    get id() {
      return makeWorkflowFactHandle<string>({
        _kind: 'WorkflowFactRef',
        source: 'actor',
        metaPath: '$.user.id',
      });
    },
    get name() {
      return makeWorkflowFactHandle<string>({
        _kind: 'WorkflowFactRef',
        source: 'actor',
        metaPath: '$.user.name',
      });
    },
    get email() {
      return makeWorkflowFactHandle<string>({
        _kind: 'WorkflowFactRef',
        source: 'actor',
        metaPath: '$.user.email',
      });
    },
  };
}

function normalizeHttpKeyValueList(
  raw:
    | Readonly<Record<string, WorkflowValueInput<unknown>>>
    | ReadonlyArray<{
        readonly key: WorkflowValueInput<unknown>;
        readonly value: WorkflowValueInput<unknown>;
      }>
): ReadonlyArray<{ readonly key: WorkflowValueIR; readonly value: WorkflowValueIR }> {
  if (Array.isArray(raw)) {
    return raw.map((entry) => ({
      key: normalizeWorkflowValue(entry.key) ?? '',
      value: normalizeWorkflowValue(entry.value) ?? '',
    }));
  }
  const out: Array<{ readonly key: WorkflowValueIR; readonly value: WorkflowValueIR }> = [];
  for (const k of Object.keys(raw)) {
    const v: unknown = Object.getOwnPropertyDescriptor(raw, k)?.value;
    out.push({ key: k, value: normalizeWorkflowValue(v) ?? '' });
  }
  return out;
}

function normalizeFieldsMap(fields: object): Readonly<Record<string, WorkflowValueIR | null>> {
  const out: Record<string, WorkflowValueIR | null> = {};
  for (const k of Object.keys(fields)) {
    const rawVal: unknown = Object.getOwnPropertyDescriptor(fields, k)?.value;
    const norm = normalizeWorkflowValue(rawVal);
    if (norm !== undefined) out[k] = norm;
  }
  return out;
}

function makeStepMeta<T extends WorkflowStepCommonOpts>(
  opts: T | undefined,
  defaultKey: string,
  activeLoop: WorkflowFactRefIR | undefined
) {
  const stepKey = opts?.alias ?? defaultKey;
  const loop = opts?.loop ?? activeLoop;
  return {
    stepKey,
    common: {
      alias: stepKey,
      ...(opts?.name ? { name: opts.name } : {}),
      ...(opts?.description ? { description: opts.description } : {}),
      ...(loop ? { loop: normalizeFactRefIR(loop) } : {}),
    },
  };
}

function defaultTriggerRecordIdRef(): WorkflowFactRefIR {
  return { _kind: 'WorkflowFactRef', source: 'trigger', metaPath: '$.record.id' };
}

function isEntityDefArg(value: unknown): value is EntityDef {
  return (
    typeof value === 'object' && value !== null && '_kind' in value && value._kind === 'Entity'
  );
}

function isTargetEntity<T extends EntityDef>(value: unknown): value is T {
  return isEntityDefArg(value);
}

function isPlainRecordObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStepCommonOpts(value: unknown): value is WorkflowStepCommonOpts {
  return isPlainRecordObject(value);
}

function isRecordIdValueArg(value: unknown): boolean {
  if (typeof value === 'string') return true;
  if (isWorkflowFactRef(value) || isWorkflowTemplate(value)) return true;
  return false;
}

function extractFieldsWrapperSpec(
  target: EntityDef,
  rawPatch: unknown
): { readonly id?: unknown; readonly fields: object } | undefined {
  if ('fields' in target.fields || !isPlainRecordObject(rawPatch)) {
    return undefined;
  }
  if (!('fields' in rawPatch) || !isPlainRecordObject(rawPatch.fields)) {
    return undefined;
  }
  const id =
    'id' in rawPatch && rawPatch.id !== undefined
      ? rawPatch.id
      : 'recordId' in rawPatch
        ? rawPatch.recordId
        : undefined;
  return { id, fields: rawPatch.fields };
}

export function resolveUpdateRecordCallArgs<T extends EntityDef = EntityDef>(
  args: readonly [unknown, unknown?, unknown?, unknown?, unknown?]
): {
  readonly target: T;
  readonly recordId: WorkflowValueIR | undefined;
  readonly fields: Readonly<Record<string, WorkflowValueIR | null>>;
  readonly opts: WorkflowStepCommonOpts | undefined;
} {
  const [arg1, arg2, arg3, arg4, arg5] = args;
  const hasAlias = typeof arg1 === 'string' && isEntityDefArg(arg2);
  const alias = hasAlias ? arg1.trim() : undefined;
  const target = hasAlias ? arg2 : arg1;
  if (!isTargetEntity<T>(target)) {
    throw new DomainCompileError([
      {
        code: 'WORKFLOW_UPDATE_RECORD_INVALID_ENTITY',
        path: 'workflow.updateRecord',
        message: 'Workflow updateRecord requires an Entity as its first argument',
      },
    ]);
  }
  const [rem1, rem2, rem3] = hasAlias ? [arg3, arg4, arg5] : [arg2, arg3, arg4];
  const hasExplicitRecordId = isRecordIdValueArg(rem1) && rem2 !== undefined;
  const wrapper = hasExplicitRecordId ? undefined : extractFieldsWrapperSpec(target, rem1);
  const rawRecordId = hasExplicitRecordId ? rem1 : wrapper?.id;
  const rawPatchCandidate = wrapper ? wrapper.fields : hasExplicitRecordId ? rem2 : rem1;
  const rawPatch = isPlainRecordObject(rawPatchCandidate) ? rawPatchCandidate : {};
  const rawOptsCandidate = hasExplicitRecordId ? rem3 : rem2;
  const rawOpts = isStepCommonOpts(rawOptsCandidate) ? rawOptsCandidate : undefined;
  const recordId =
    rawRecordId !== undefined ? normalizeWorkflowValue(rawRecordId) : defaultTriggerRecordIdRef();
  const opts = alias && !rawOpts?.name ? { ...rawOpts, name: alias } : rawOpts;

  return {
    target,
    recordId,
    fields: normalizeFieldsMap(rawPatch),
    opts,
  };
}

function makeRepeatItemProxyInternal<T extends EntityDef | undefined = undefined>(params: {
  readonly repeatStepKey: string;
  readonly entity?: T;
}): RepeatItemProxy<T>;
function makeRepeatItemProxyInternal(params: {
  readonly repeatStepKey: string;
  readonly entity?: EntityDef;
}): WorkflowRecordProxyTarget & WorkflowFactHandle<unknown> {
  const { repeatStepKey, entity } = params;
  const baseHandle = makeWorkflowFactHandle({
    _kind: 'WorkflowFactRef',
    source: 'step',
    stepKey: repeatStepKey,
    ...(entity ? { entity: entity.name } : {}),
    metaPath: '$.item',
    isArrayItem: true,
  });
  const metaKeys = new Set(['id', 'url', 'name', 'createdTime', 'createdBy']);

  if (entity) {
    const knownFields = getEntityColumnFieldSet(entity);
    const idFieldName = extractEntityIdBrand(entity.fields)?.idFieldName;
    const targetSeed = makeWorkflowRecordProxyTarget();
    const proxyTarget = Object.assign(targetSeed, baseHandle);
    return new Proxy(proxyTarget, {
      get(_target, prop, receiver) {
        if (typeof prop !== 'string') return Reflect.get(baseHandle, prop, receiver);
        if (prop in baseHandle && !knownFields.has(prop) && !metaKeys.has(prop)) {
          return Reflect.get(baseHandle, prop, receiver);
        }
        if (idFieldName && prop === idFieldName) {
          return makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey: repeatStepKey,
            entity: entity.name,
            metaPath: '$.item.id',
            isArrayItem: true,
          });
        }
        if (prop.startsWith('$') && metaKeys.has(prop.slice(1))) {
          return makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey: repeatStepKey,
            entity: entity.name,
            metaPath: `$.item.${prop.slice(1)}`,
            isArrayItem: true,
          });
        }
        if (!knownFields.has(prop) && metaKeys.has(prop)) {
          return makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey: repeatStepKey,
            entity: entity.name,
            metaPath: `$.item.${prop}`,
            isArrayItem: true,
          });
        }
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey: repeatStepKey,
          entity: entity.name,
          field: prop,
          isArrayItem: true,
        });
      },
    });
  }

  const reserved = new Set([
    '_kind',
    'source',
    'stepKey',
    'entity',
    'field',
    'subPath',
    'metaPath',
    'isArrayItem',
    'pipes',
    'pipeOptions',
    'pipe',
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'contains',
    'doesNotContain',
    'in',
    'notIn',
    'isEmpty',
    'isNotEmpty',
  ]);
  const targetSeed = makeWorkflowRecordProxyTarget();
  const proxyTarget = Object.assign(targetSeed, baseHandle);
  return new Proxy(proxyTarget, {
    get(_target, prop, receiver) {
      if (typeof prop !== 'string') return Reflect.get(baseHandle, prop, receiver);
      if (reserved.has(prop) || prop in Object.prototype) {
        return Reflect.get(baseHandle, prop, receiver);
      }
      return makeWorkflowFactHandle({
        _kind: 'WorkflowFactRef',
        source: 'step',
        stepKey: repeatStepKey,
        metaPath: `$.item.${prop}`,
        isArrayItem: true,
      });
    },
  });
}

export type ConditionChainBranchIR = {
  readonly stepKey: string;
  readonly name?: string;
  readonly description?: string;
  readonly match?: 'all' | 'any';
  readonly when: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly then: ReadonlyArray<ExtendedWorkflowStepIR>;
};

type ConditionBranchSpec<TStep> = {
  readonly stepKey: string;
  readonly name?: string;
  readonly description?: string;
  readonly match?: 'all' | 'any';
  readonly when: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly then: ReadonlyArray<TStep>;
};

function normalizeConditionClauses(
  whenInput: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR
): ReadonlyArray<WorkflowConditionClauseIR> {
  const list = isReadonlyArray<WorkflowConditionClauseIR>(whenInput) ? whenInput : [whenInput];
  return list.map((c) => ({
    left: normalizeFactRefIR(c.left),
    operator: c.operator,
    ...(c.value !== undefined ? { value: normalizeWorkflowValue(c.value) } : {}),
  }));
}

function buildRightNestedConditionChain<TStep, TCond extends TStep>(
  branches: ReadonlyArray<ConditionBranchSpec<TStep>>,
  elseSteps: ReadonlyArray<TStep>,
  errorPath: string,
  makeNode: (branch: ConditionBranchSpec<TStep>, elseTail: ReadonlyArray<TStep>) => TCond
): TCond {
  if (branches.length === 0) {
    throw new DomainCompileError([
      {
        code: 'WORKFLOW_EMPTY_CONDITION_BRANCHES',
        path: errorPath,
        message: 'buildConditionChainStep requires at least one branch',
      },
    ]);
  }
  let tail: ReadonlyArray<TStep> = elseSteps;
  let rootStep: TCond | undefined;
  for (let i = branches.length - 1; i >= 0; i -= 1) {
    const branch = branches[i]!;
    const step = makeNode(branch, tail);
    rootStep = step;
    tail = [step];
  }
  return rootStep!;
}

/**
 * Compiles a multi-branch `if / elseIf* / else` list into right-nested binary
 * `condition` steps fully compatible with Teable's native `when(...)` graphs.
 */
export function buildConditionChainStep(
  branches: ReadonlyArray<ConditionChainBranchIR>,
  elseSteps: ReadonlyArray<ExtendedWorkflowStepIR> = []
): ExtendedConditionWorkflowStepIR {
  return buildRightNestedConditionChain<ExtendedWorkflowStepIR, ExtendedConditionWorkflowStepIR>(
    branches,
    elseSteps,
    'extendedWorkflow.condition',
    (branch, tail) => ({
      kind: 'condition',
      alias: branch.stepKey,
      ...(branch.name ? { name: branch.name } : {}),
      ...(branch.description ? { description: branch.description } : {}),
      match: branch.match ?? 'all',
      when: branch.when,
      then: branch.then,
      ...(tail.length > 0 ? { else: tail } : {}),
    })
  );
}

function buildWorkflowConditionChainStep(
  branches: ReadonlyArray<ConditionBranchSpec<WorkflowStepIR>>,
  elseSteps: ReadonlyArray<WorkflowStepIR>
): WorkflowStepIR {
  return buildRightNestedConditionChain<WorkflowStepIR, WorkflowStepIR>(
    branches,
    elseSteps,
    'workflow.condition',
    (branch, tail) => ({
      kind: 'condition',
      alias: branch.stepKey,
      ...(branch.name ? { name: branch.name } : {}),
      ...(branch.description ? { description: branch.description } : {}),
      match: branch.match ?? 'all',
      when: branch.when,
      then: branch.then,
      ...(tail.length > 0 ? { else: tail } : {}),
    })
  );
}

function isGetRecordsStep<T extends EntityDef>(
  value: GetRecordsStepResult<T> | WorkflowFactHandle<ReadonlyArray<unknown>> | WorkflowFactRefIR
): value is GetRecordsStepResult<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'GetRecordsStepResult'
  );
}

function makeRecordStepResult<T extends EntityDef>(
  stepKey: string,
  target: T
): RecordStepResult<T> {
  return {
    _kind: 'RecordStepResult',
    __stepKey: stepKey,
    id: makeWorkflowFactHandle<string>({
      _kind: 'WorkflowFactRef',
      source: 'step',
      stepKey,
      metaPath: '$.id',
    }),
    url: makeWorkflowFactHandle<string>({
      _kind: 'WorkflowFactRef',
      source: 'step',
      stepKey,
      metaPath: '$.url',
    }),
    fields: makeStepRecordFieldsProxy({ stepKey, entity: target, isArrayItem: false }),
  };
}

function buildRepeatStepBase(data: {
  readonly stepKey: string;
  readonly opts?: RepeatStepOpts;
  readonly items: WorkflowFactRefIR;
  readonly targetEntity?: string;
}) {
  return {
    kind: 'repeat' as const,
    alias: data.stepKey,
    ...(data.opts?.name ? { name: data.opts.name } : {}),
    ...(data.opts?.description ? { description: data.opts.description } : {}),
    items: data.items,
    ...(data.targetEntity ? { targetEntity: data.targetEntity } : {}),
  };
}

function executeRepeatStep<TStep, TCtx>(params: {
  readonly itemsFact:
    | GetRecordsStepResult<EntityDef>
    | WorkflowFactHandle<ReadonlyArray<unknown>>
    | WorkflowFactRefIR;
  readonly opts: RepeatStepOpts | undefined;
  readonly nextStepKey: () => string;
  readonly captureSteps: <A, Err>(eff: Effect.Effect<A, Err>) => TStep[];
  readonly buildItemCtx: (extras: {
    readonly item: RepeatItemProxy<EntityDef>;
    readonly index: WorkflowFactHandle<number>;
    readonly repeatStepKey: string;
  }) => TCtx;
  readonly runBody: (itemCtx: TCtx) => Effect.Effect<WorkflowBranchOutcome, never>;
  readonly onPushRepeat: (repeatData: {
    readonly stepKey: string;
    readonly opts?: RepeatStepOpts;
    readonly items: WorkflowFactRefIR;
    readonly targetEntity?: string;
    readonly bodySteps: ReadonlyArray<TStep>;
  }) => void;
}): Effect.Effect<RepeatStepResult> {
  return Effect.sync(() => {
    const stepKey = params.opts?.alias ?? params.nextStepKey();
    const isStep = isGetRecordsStep(params.itemsFact);
    const itemEntity = isStep ? params.itemsFact.__entity : undefined;
    const items = isStep
      ? normalizeFactRefIR(params.itemsFact.records)
      : normalizeFactRefIR(params.itemsFact);
    const item = makeRepeatItemProxyInternal<EntityDef>({
      repeatStepKey: stepKey,
      entity: itemEntity,
    });
    const index = makeWorkflowFactHandle<number>({
      _kind: 'WorkflowFactRef',
      source: 'step',
      stepKey,
      metaPath: '$.index',
    });
    const itemCtx = params.buildItemCtx({ item, index, repeatStepKey: stepKey });
    const bodySteps = params.captureSteps(params.runBody(itemCtx));
    params.onPushRepeat({
      stepKey,
      opts: params.opts,
      items,
      ...(itemEntity ? { targetEntity: itemEntity.name } : {}),
      bodySteps,
    });
    return { _kind: 'RepeatStepResult' as const, __stepKey: stepKey };
  });
}

function createWorkflowBaseContext<E extends EntityDef, TStep>(params: {
  readonly triggerKind: string;
  readonly entity?: E;
  readonly errorPrefix: 'workflow' | 'extendedWorkflow';
  readonly entityLabel: 'Workflow' | 'ExtendedWorkflow';
  readonly getActiveLoop?: () => WorkflowFactRefIR | undefined;
  readonly pushActionStep: (buffer: TStep[], step: WorkflowStepIR) => void;
  readonly buildConditionStep: (
    branches: ReadonlyArray<ConditionBranchSpec<TStep>>,
    elseSteps: ReadonlyArray<TStep>
  ) => TStep;
}): {
  readonly bufferStack: TStep[][];
  readonly currentBuffer: () => TStep[];
  readonly nextStepKey: () => string;
  readonly captureSteps: <A, Err>(eff: Effect.Effect<A, Err>) => TStep[];
  readonly baseCtx: WorkflowRunContextCommon<E>;
} {
  const bufferStack: TStep[][] = [[]];
  let seq = 0;

  const currentBuffer = () => bufferStack[bufferStack.length - 1]!;
  const currentLoopRef = () => params.getActiveLoop?.();
  const nextStepKey = () => {
    const key = `step_${seq}`;
    seq += 1;
    return key;
  };
  const captureSteps = <A, Err>(eff: Effect.Effect<A, Err>): TStep[] => {
    const buf: TStep[] = [];
    bufferStack.push(buf);
    try {
      Effect.runSync(eff);
    } finally {
      bufferStack.pop();
    }
    return buf;
  };

  const emitConditionBranches = (
    branches: ReadonlyArray<{
      readonly when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR;
      readonly then: Effect.Effect<WorkflowBranchOutcome, never>;
      readonly match?: 'all' | 'any';
      readonly name?: string;
      readonly description?: string;
    }>,
    elseEffect?: Effect.Effect<WorkflowBranchOutcome, never>
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      const tracedBranches = branches.map((b) => {
        const stepKey = nextStepKey();
        const thenSteps = captureSteps(b.then);
        return {
          stepKey,
          ...(b.name ? { name: b.name } : {}),
          ...(b.description ? { description: b.description } : {}),
          match: b.match ?? 'all',
          when: normalizeConditionClauses(b.when),
          then: thenSteps,
        };
      });
      const elseSteps = elseEffect ? captureSteps(elseEffect) : [];
      currentBuffer().push(params.buildConditionStep(tracedBranches, elseSteps));
    });

  function getRecordsImpl<T extends EntityDef>(
    alias: string,
    target: T,
    opts?: WorkflowGetRecordsOpts<T>
  ): Effect.Effect<GetRecordsStepResult<T>>;
  function getRecordsImpl<T extends EntityDef>(
    target: T,
    opts?: WorkflowGetRecordsOpts<T>
  ): Effect.Effect<GetRecordsStepResult<T>>;
  function getRecordsImpl<T extends EntityDef>(
    arg1: string | T,
    arg2?: T | WorkflowGetRecordsOpts<T>,
    arg3?: WorkflowGetRecordsOpts<T>
  ): Effect.Effect<GetRecordsStepResult<T>> {
    return Effect.sync(() => {
      const aliasArg = typeof arg1 === 'string' ? arg1 : undefined;
      const target = typeof arg1 === 'string' ? (isTargetEntity<T>(arg2) ? arg2 : undefined) : arg1;
      if (!target) {
        throw new DomainCompileError([
          {
            code: 'WORKFLOW_GET_RECORDS_INVALID_ENTITY',
            path: `${params.errorPrefix}.getRecords`,
            message: `${params.entityLabel} getRecords requires an Entity argument`,
          },
        ]);
      }
      const opts = typeof arg1 === 'string' ? arg3 : isTargetEntity<T>(arg2) ? undefined : arg2;
      const { stepKey, common } = makeStepMeta(
        opts ? { ...opts, alias: aliasArg ?? opts.alias } : { alias: aliasArg },
        nextStepKey(),
        currentLoopRef()
      );
      const rawWhere = opts?.where ? opts.where(target.f) : undefined;
      const where = normalizeArrayOrSingle(rawWhere);
      params.pushActionStep(currentBuffer(), {
        kind: 'getRecords',
        ...common,
        targetEntity: target.name,
        ...(opts?.view ? { view: opts.view } : {}),
        ...(where ? { where } : {}),
        ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
        ...(opts?.skip !== undefined ? { skip: normalizeWorkflowValue(opts.skip) } : {}),
        ...(opts?.take !== undefined ? { take: normalizeWorkflowValue(opts.take) } : {}),
      });
      return {
        _kind: 'GetRecordsStepResult',
        __stepKey: stepKey,
        __entity: target,
        records: makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          entity: target.name,
          metaPath: '$.records',
        }),
        count: makeWorkflowFactHandle<number>({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          entity: target.name,
          metaPath: '$.records.length',
        }),
        items: makeStepRecordFieldsProxy({ stepKey, entity: target, isArrayItem: true }),
      };
    });
  }

  function createRecordImpl<T extends EntityDef>(
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function createRecordImpl<T extends EntityDef>(
    alias: string,
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function createRecordImpl<T extends EntityDef>(
    arg1: string | T,
    arg2: T | WorkflowFieldPatch<T>,
    arg3?: WorkflowFieldPatch<T> | WorkflowStepCommonOpts,
    arg4?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>> {
    return Effect.sync(() => {
      const aliasArg = typeof arg1 === 'string' ? arg1 : undefined;
      const target = typeof arg1 === 'string' ? (isTargetEntity<T>(arg2) ? arg2 : undefined) : arg1;
      if (!target) {
        throw new DomainCompileError([
          {
            code: 'WORKFLOW_CREATE_RECORD_INVALID_ENTITY',
            path: `${params.errorPrefix}.createRecord`,
            message: `${params.entityLabel} createRecord requires an Entity argument`,
          },
        ]);
      }
      const fieldsRaw = typeof arg1 === 'string' ? arg3 : arg2;
      const fieldsObj = isPlainRecordObject(fieldsRaw) ? fieldsRaw : {};
      const optsCandidate = typeof arg1 === 'string' ? arg4 : arg3;
      const opts = isStepCommonOpts(optsCandidate) ? optsCandidate : undefined;
      const { stepKey, common } = makeStepMeta(
        opts ? { ...opts, alias: aliasArg ?? opts.alias } : { alias: aliasArg },
        nextStepKey(),
        currentLoopRef()
      );
      params.pushActionStep(currentBuffer(), {
        kind: 'createRecord',
        ...common,
        targetEntity: target.name,
        fields: normalizeFieldsMap(fieldsObj),
      });
      return makeRecordStepResult(stepKey, target);
    });
  }

  function updateRecordImpl<T extends EntityDef>(
    target: T,
    recordId: WorkflowValueInput<string>,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function updateRecordImpl<T extends EntityDef>(
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function updateRecordImpl<T extends EntityDef>(
    alias: string,
    target: T,
    recordId: WorkflowValueInput<string>,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function updateRecordImpl<T extends EntityDef>(
    alias: string,
    target: T,
    spec: {
      readonly id?: WorkflowValueInput<string>;
      readonly recordId?: WorkflowValueInput<string>;
      readonly fields: WorkflowFieldPatch<T>;
    },
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function updateRecordImpl<T extends EntityDef>(
    alias: string,
    target: T,
    fields: WorkflowFieldPatch<T>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function updateRecordImpl<T extends EntityDef>(
    target: T,
    spec: {
      readonly id?: WorkflowValueInput<string>;
      readonly recordId?: WorkflowValueInput<string>;
      readonly fields: WorkflowFieldPatch<T>;
    },
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<T>>;
  function updateRecordImpl<T extends EntityDef>(
    arg1: unknown,
    arg2?: unknown,
    arg3?: unknown,
    arg4?: unknown,
    arg5?: unknown
  ): Effect.Effect<RecordStepResult<T>> {
    return Effect.sync(() => {
      const { target, recordId, fields, opts } = resolveUpdateRecordCallArgs<T>([
        arg1,
        arg2,
        arg3,
        arg4,
        arg5,
      ]);
      const { stepKey, common } = makeStepMeta(opts, nextStepKey(), currentLoopRef());
      params.pushActionStep(currentBuffer(), {
        kind: 'updateRecord',
        ...common,
        targetEntity: target.name,
        recordId,
        fields,
      });
      return makeRecordStepResult(stepKey, target);
    });
  }

  const baseCtx: WorkflowRunContextCommon<E> = {
    trigger: makeTriggerProxy({
      triggerKind: params.triggerKind,
      entity: NON_ENTITY_TRIGGER_KINDS.has(params.triggerKind) ? undefined : params.entity,
    }),
    actor: makeActorProxy(),
    tpl,
    elseIf,
    getRecords: getRecordsImpl,
    sendEmail(opts) {
      return Effect.sync(() => {
        const { stepKey, common } = makeStepMeta(opts, nextStepKey(), currentLoopRef());
        params.pushActionStep(currentBuffer(), {
          kind: 'sendEmail',
          ...common,
          ...(opts.to !== undefined ? { to: normalizeWorkflowValue(opts.to) } : {}),
          ...(opts.cc !== undefined ? { cc: normalizeWorkflowValue(opts.cc) } : {}),
          ...(opts.bcc !== undefined ? { bcc: normalizeWorkflowValue(opts.bcc) } : {}),
          ...(opts.sender !== undefined ? { sender: normalizeWorkflowValue(opts.sender) } : {}),
          ...(opts.senderName !== undefined
            ? { senderName: normalizeWorkflowValue(opts.senderName) }
            : {}),
          ...(opts.replyTo !== undefined ? { replyTo: normalizeWorkflowValue(opts.replyTo) } : {}),
          subject: normalizeWorkflowValue(opts.subject) ?? '',
          ...(opts.body !== undefined ? { body: normalizeWorkflowValue(opts.body) } : {}),
        });
        return { _kind: 'EmailStepResult', __stepKey: stepKey };
      });
    },
    createRecord: createRecordImpl,
    updateRecord: updateRecordImpl,
    httpRequest(opts) {
      return Effect.sync(() => {
        const { stepKey, common } = makeStepMeta(opts, nextStepKey(), currentLoopRef());
        const body =
          opts.body === undefined
            ? undefined
            : isWorkflowFactRef(opts.body) ||
                isWorkflowTemplate(opts.body) ||
                typeof opts.body !== 'object' ||
                opts.body === null
              ? normalizeWorkflowValue(opts.body)
              : normalizeHttpKeyValueList(opts.body);
        params.pushActionStep(currentBuffer(), {
          kind: 'httpRequest',
          ...common,
          url: normalizeWorkflowValue(opts.url) ?? '',
          ...(opts.method ? { method: opts.method.toLowerCase() } : {}),
          ...(opts.contentType ? { contentType: opts.contentType } : {}),
          ...(opts.headers ? { headers: normalizeHttpKeyValueList(opts.headers) } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(opts.arrayKey ? { arrayKey: normalizeFactRefIR(opts.arrayKey) } : {}),
        });
        return {
          _kind: 'HttpStepResult',
          __stepKey: stepKey,
          status: makeWorkflowFactHandle<number>({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey,
            metaPath: '$.status',
          }),
          data: makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey,
            metaPath: '$.data',
          }),
          body: makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey,
            metaPath: '$.body',
          }),
        };
      });
    },
    aiGenerate(opts) {
      return Effect.sync(() => {
        const { stepKey, common } = makeStepMeta(opts, nextStepKey(), currentLoopRef());
        params.pushActionStep(currentBuffer(), {
          kind: 'aiGenerate',
          ...common,
          prompt: normalizeWorkflowValue(opts.prompt) ?? '',
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
          ...(opts.outputType ? { outputType: opts.outputType } : {}),
        });
        return {
          _kind: 'AiStepResult',
          __stepKey: stepKey,
          text: makeWorkflowFactHandle<string>({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey,
            metaPath: '$',
          }),
          data: makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey,
            metaPath: '$',
          }),
        };
      });
    },
    script(codeOrOpts) {
      return Effect.sync(() => {
        const opts: WorkflowScriptOpts =
          typeof codeOrOpts === 'string' ? { code: codeOrOpts } : codeOrOpts;
        const { stepKey, common } = makeStepMeta(opts, nextStepKey(), currentLoopRef());
        params.pushActionStep(currentBuffer(), {
          kind: 'script',
          ...common,
          script: opts.code,
          ...(opts.dependencies ? { dependencies: opts.dependencies } : {}),
        });
        const resultRef = (field: 'data' | 'output') =>
          makeWorkflowFactHandle({
            _kind: 'WorkflowFactRef',
            source: 'step',
            stepKey,
            field,
            metaPath: '$',
          });
        return {
          _kind: 'ScriptStepResult',
          __stepKey: stepKey,
          data: resultRef('data'),
          output: resultRef('output'),
        };
      });
    },
    when(whenInput, opts) {
      return emitConditionBranches(
        [
          {
            when: whenInput,
            then: Effect.asVoid(opts.then),
            match: opts.match,
            name: opts.name,
            description: opts.description,
          },
          ...(opts.elseIf ?? []),
        ],
        opts.else ? Effect.asVoid(opts.else) : undefined
      );
    },
    ifWhen(whenInput, thenEffect, opts) {
      const collected: Array<{
        readonly when: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR;
        readonly then: Effect.Effect<WorkflowBranchOutcome, never>;
        readonly match?: 'all' | 'any';
        readonly name?: string;
        readonly description?: string;
      }> = [{ when: whenInput, then: Effect.asVoid(thenEffect), ...opts }];

      const builder: ConditionalBranchBuilder = {
        elseIf(nextWhen, nextThen, nextOpts) {
          collected.push({ when: nextWhen, then: Effect.asVoid(nextThen), ...nextOpts });
          return builder;
        },
        else(elseEffect) {
          return emitConditionBranches(collected, Effect.asVoid(elseEffect));
        },
        end() {
          return emitConditionBranches(collected);
        },
      };
      return builder;
    },
  };

  return { bufferStack, currentBuffer, nextStepKey, captureSteps, baseCtx };
}

function makeForEachProxy<T extends EntityDef>(params: {
  readonly stepKey: string;
  readonly entity?: EntityDef;
  readonly fallbackEntityName: string;
}): WorkflowRecordFieldsProxy<T['fields']>;
function makeForEachProxy(params: {
  readonly stepKey: string;
  readonly entity?: EntityDef;
  readonly fallbackEntityName: string;
}): WorkflowRecordFieldsProxy<EntityDef['fields']> {
  const { stepKey, entity, fallbackEntityName } = params;
  if (entity) {
    return makeStepRecordFieldsProxy({ stepKey, entity, isArrayItem: true });
  }
  return new Proxy(makeWorkflowRecordProxyTarget(), {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      if (
        prop.startsWith('$') &&
        prop.slice(1) in { id: 1, url: 1, name: 1, createdTime: 1, createdBy: 1 }
      ) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          isArrayItem: true,
          metaPath: `$.records.*.${prop.slice(1)}`,
        });
      }
      if (prop in { id: 1, url: 1, name: 1, createdTime: 1, createdBy: 1 }) {
        return makeWorkflowFactHandle({
          _kind: 'WorkflowFactRef',
          source: 'step',
          stepKey,
          isArrayItem: true,
          metaPath: `$.records.*.${prop}`,
        });
      }
      return makeWorkflowFactHandle({
        _kind: 'WorkflowFactRef',
        source: 'step',
        stepKey,
        entity: fallbackEntityName,
        field: prop,
        isArrayItem: true,
      });
    },
  });
}

function traceWorkflowRun<TStep, TCtx>(
  bufferStack: TStep[][],
  run: (ctx: TCtx) => Effect.Effect<WorkflowBranchOutcome, never>,
  ctx: TCtx
): { readonly steps: ReadonlyArray<TStep>; readonly error?: string } {
  try {
    Effect.runSync(run(ctx));
    return { steps: bufferStack[0]! };
  } catch (err) {
    return {
      steps: bufferStack[0]!,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function traceWorkflowEffect<E extends EntityDef>(params: {
  readonly triggerKind: string;
  readonly entity?: E;
  readonly run: WorkflowRunFn<E>;
}): { readonly steps: ReadonlyArray<WorkflowStepIR>; readonly error?: string } {
  const loopStack: Array<{
    readonly ref: WorkflowFactRefIR;
    readonly entity?: EntityDef;
    readonly stepKey: string;
  }> = [];

  const { bufferStack, currentBuffer, nextStepKey, captureSteps, baseCtx } =
    createWorkflowBaseContext<E, WorkflowStepIR>({
      triggerKind: params.triggerKind,
      entity: params.entity,
      errorPrefix: 'workflow',
      entityLabel: 'Workflow',
      getActiveLoop: () => loopStack[loopStack.length - 1]?.ref,
      pushActionStep: (buf, step) => buf.push(step),
      buildConditionStep: buildWorkflowConditionChainStep,
    });

  function repeatImpl<
    T extends EntityDef,
    ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome,
  >(
    itemsFact: GetRecordsStepResult<T>,
    body: WorkflowRepeatBodyFn<E, T, ABody>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult>;
  function repeatImpl<ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    itemsFact: WorkflowFactHandle<ReadonlyArray<unknown>> | WorkflowFactRefIR,
    body: WorkflowRepeatBodyFn<E, undefined, ABody>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult>;
  function repeatImpl(
    itemsFact:
      | GetRecordsStepResult<EntityDef>
      | WorkflowFactHandle<ReadonlyArray<unknown>>
      | WorkflowFactRefIR,
    body: WorkflowRepeatBodyFn<E, EntityDef, WorkflowBranchOutcome>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult> {
    return executeRepeatStep<WorkflowStepIR, WorkflowRepeatItemContext<E, EntityDef>>({
      itemsFact,
      opts,
      nextStepKey,
      captureSteps,
      buildItemCtx: (extras) => ({ ...ctx, ...extras }),
      runBody: body,
      onPushRepeat: (data) => {
        currentBuffer().push({
          ...buildRepeatStepBase(data),
          repeatBody: data.bodySteps,
        });
      },
    });
  }

  const ctx: WorkflowRunContext<E> = {
    ...baseCtx,
    forEach<T extends EntityDef, ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
      collection: GetRecordsStepResult<T> | WorkflowFactHandle<ReadonlyArray<unknown>>,
      body: (item: WorkflowRecordFieldsProxy<T['fields']>) => Effect.Effect<ABody, never>
    ) {
      return Effect.sync(() => {
        const isStep = isGetRecordsStep(collection);
        const stepKey = isStep ? collection.__stepKey : (collection.stepKey ?? '');
        const entity = isStep ? collection.__entity : undefined;
        const loopRef = isStep
          ? normalizeFactRefIR(collection.records)
          : normalizeFactRefIR(collection);
        const itemProxy = makeForEachProxy<T>({
          stepKey,
          entity,
          fallbackEntityName: loopRef.entity ?? '',
        });
        loopStack.push({ ref: loopRef, entity, stepKey });
        try {
          Effect.runSync(body(itemProxy));
        } finally {
          loopStack.pop();
        }
      });
    },
    repeat: repeatImpl,
  };

  return traceWorkflowRun(bufferStack, params.run, ctx);
}

type ExtendedRepeatBodyFn<
  E extends EntityDef,
  Item extends EntityDef | undefined,
  ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome,
> = {
  bivarianceHack(itemCtx: RepeatItemContext<E, Item>): Effect.Effect<ABody, never>;
}['bivarianceHack'];

export function traceExtendedWorkflowEffect<E extends EntityDef>(params: {
  readonly triggerKind: string;
  readonly entity?: E;
  readonly run: ExtendedWorkflowRunFn<E>;
}): { readonly steps: ReadonlyArray<ExtendedWorkflowStepIR>; readonly error?: string } {
  const { bufferStack, currentBuffer, nextStepKey, captureSteps, baseCtx } =
    createWorkflowBaseContext<E, ExtendedWorkflowStepIR>({
      triggerKind: params.triggerKind,
      entity: params.entity,
      errorPrefix: 'extendedWorkflow',
      entityLabel: 'ExtendedWorkflow',
      pushActionStep: (buf, step) => buf.push(step),
      buildConditionStep: buildConditionChainStep,
    });

  function repeatImpl<
    T extends EntityDef,
    ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome,
  >(
    itemsFact: GetRecordsStepResult<T>,
    body: ExtendedRepeatBodyFn<E, T, ABody>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult>;
  function repeatImpl<ABody extends WorkflowBranchOutcome = WorkflowBranchOutcome>(
    itemsFact: WorkflowFactHandle<ReadonlyArray<unknown>> | WorkflowFactRefIR,
    body: ExtendedRepeatBodyFn<E, undefined, ABody>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult>;
  function repeatImpl(
    itemsFact:
      | GetRecordsStepResult<EntityDef>
      | WorkflowFactHandle<ReadonlyArray<unknown>>
      | WorkflowFactRefIR,
    body: ExtendedRepeatBodyFn<E, EntityDef, WorkflowBranchOutcome>,
    opts?: RepeatStepOpts
  ): Effect.Effect<RepeatStepResult> {
    return executeRepeatStep<ExtendedWorkflowStepIR, RepeatItemContext<E, EntityDef>>({
      itemsFact,
      opts,
      nextStepKey,
      captureSteps,
      buildItemCtx: (extras) => ({ ...ctx, ...extras }),
      runBody: body,
      onPushRepeat: (data) => {
        currentBuffer().push({
          ...buildRepeatStepBase(data),
          body: data.bodySteps,
        });
      },
    });
  }

  const ctx: ExtendedWorkflowRunContext<E> = {
    ...baseCtx,
    repeat: repeatImpl,
  };

  return traceWorkflowRun(bufferStack, params.run, ctx);
}

export const ExtendedWorkflow = {
  on<E extends EntityDef>(
    name: string,
    event: EventDef<E> | ExtendedEventDef<E>,
    runOrSteps: ExtendedWorkflowRunFn<E> | ReadonlyArray<ExtendedWorkflowStepIR>,
    options?: {
      readonly description?: string;
      readonly active?: boolean;
      readonly emits?: ReadonlyArray<EventDef | ExtendedEventDef>;
      readonly async?: boolean;
    }
  ): ExtendedWorkflowDef<E> {
    const isRunFn = typeof runOrSteps === 'function';
    const traced = isRunFn
      ? traceExtendedWorkflowEffect({
          triggerKind: event.triggerKind,
          entity: NON_ENTITY_TRIGGER_KINDS.has(event.triggerKind) ? undefined : event.entity,
          run: runOrSteps,
        })
      : undefined;
    const steps = traced ? traced.steps : typeof runOrSteps === 'function' ? [] : runOrSteps;
    const emits =
      options?.emits && options.emits.length > 0 ? options.emits.map((e) => e.name) : undefined;

    return {
      _kind: 'Workflow',
      name,
      event,
      ...(options?.description ? { description: options.description } : {}),
      ...(options?.active !== undefined ? { active: options.active } : {}),
      ...(isRunFn ? { run: runOrSteps } : {}),
      steps,
      emits: options?.emits,
      async: options?.async,
      toIR: () => ({
        name,
        event: event.name,
        ...(options?.description ? { description: options.description } : {}),
        ...(options?.active !== undefined ? { active: options.active } : {}),
        ...(isRunFn ? { hasRunHandler: true } : {}),
        ...(traced?.error ? { traceError: traced.error } : {}),
        steps,
        ...(emits ? { emits } : {}),
        ...(options?.async !== undefined ? { async: options.async } : {}),
      }),
    };
  },

  define<E extends EntityDef>(
    name: string,
    spec: {
      readonly on: EventDef<E> | ExtendedEventDef<E>;
      readonly description?: string;
      readonly active?: boolean;
      readonly run?: {
        bivarianceHack(
          ctx: ExtendedWorkflowRunContext<E>
        ): Effect.Effect<WorkflowBranchOutcome, never>;
      }['bivarianceHack'];
      readonly steps?: ReadonlyArray<ExtendedWorkflowStepIR>;
      readonly emits?: ReadonlyArray<EventDef | ExtendedEventDef>;
      readonly async?: boolean;
    }
  ): ExtendedWorkflowDef<E> {
    return ExtendedWorkflow.on(name, spec.on, spec.run ?? spec.steps ?? [], {
      description: spec.description,
      active: spec.active,
      emits: spec.emits,
      async: spec.async,
    });
  },
} as const;

function appendRoutinePromptValue(
  parts: RoutinePromptPartIR[],
  v: string | number | boolean | RoutinePromptPartIR | RoutinePromptExprIR
): void {
  if (isRoutinePromptExpr(v)) {
    parts.push(...v.parts);
    return;
  }
  if (typeof v === 'object' && v !== null) {
    parts.push(v);
    return;
  }
  const s = String(v);
  if (s.length > 0) parts.push({ kind: 'text', value: s });
}

export function createRoutinePromptContext(): RoutinePromptContext {
  function fieldPart(ref: FieldRef<unknown>): RoutinePromptPartIR;
  function fieldPart<E extends EntityDef>(
    entity: E,
    fieldName: keyof E['fields'] & string
  ): RoutinePromptPartIR;
  function fieldPart(
    entityOrRef: EntityDef | FieldRef<unknown>,
    fieldName?: string
  ): RoutinePromptPartIR {
    if (isEntityDefArg(entityOrRef)) {
      return { kind: 'field', entity: entityOrRef.name, field: fieldName ?? '' };
    }
    return { kind: 'field', entity: entityOrRef.__entity, field: entityOrRef.__field };
  }

  return {
    prompt(strings, ...values) {
      const parts: RoutinePromptPartIR[] = [];
      for (let i = 0; i < strings.length; i += 1) {
        const txt = strings[i]!;
        if (txt.length > 0) parts.push({ kind: 'text', value: txt });
        if (i < values.length && values[i] !== undefined) {
          appendRoutinePromptValue(parts, values[i]!);
        }
      }
      return { _kind: 'RoutinePrompt', parts };
    },
    table(entity) {
      return { kind: 'table', entity: entity.name };
    },
    field: fieldPart,
    view(entity, viewName) {
      return { kind: 'view', entity: entity.name, viewName };
    },
    filter(entity, where, conjunction = 'and') {
      const raw = where(entity.f);
      const predicates = Array.isArray(raw) ? raw : [raw];
      return { kind: 'filter', entity: entity.name, predicates, conjunction };
    },
    query(q) {
      return { kind: 'query', queryName: q.name };
    },
    command(c) {
      return { kind: 'command', commandName: c.name };
    },
  };
}

export function renderFallbackRoutinePrompt(parts: ReadonlyArray<RoutinePromptPartIR>): string {
  return parts
    .map((part) => {
      switch (part.kind) {
        case 'text':
          return part.value;
        case 'table':
          return part.entity;
        case 'field':
          return `${part.entity}.${part.field}`;
        case 'view':
          return `${part.entity}.${part.viewName}`;
        case 'filter':
          return JSON.stringify({
            conjunction: part.conjunction ?? 'and',
            filterSet: part.predicates.map((p) => ({
              field: p.field,
              operator: p.operator,
              value: p.value ?? null,
            })),
          });
        case 'query':
          return part.queryName;
        case 'command':
          return part.commandName;
      }
    })
    .join('')
    .trim();
}

export type CompiledScheduleSpecInput = CompiledScheduledTriggerIR;
