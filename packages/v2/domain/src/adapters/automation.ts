import { isAppReactiveTrigger } from '../shared/workflow';
import { compileCronToRrules, compileCronToScheduleTiming } from '../core/cron';
import type {
  CompiledDomainIR,
  CompiledEventIR,
  CompiledFieldIR,
  CompiledWorkflowIR,
  DomainBindings,
  QueryPredicateIR,
  RoutinePromptPartIR,
  ScheduledTimingIR,
  WorkflowConditionClauseIR,
  WorkflowElseIfStepBranchIR,
  WorkflowFactRefIR,
  WorkflowStepIR,
  WorkflowValueIR,
} from '../core/types';
import {
  isRepeatWorkflowStep,
  isWorkflowFactRef,
  isWorkflowTemplate,
  makeWorkflowFactPlaceholder,
  WORKFLOW_FACT_PLACEHOLDER_PREFIX,
  type AnyTriggerKind,
  type CompiledExtendedEventIR,
  type CompiledExtendedWorkflowIR,
  type ExtendedWorkflowStepIR,
  type RepeatWorkflowStepIR,
} from '../core/workflow-dsl';
import { compileTeableMembershipFilter } from './authority';

export type WorkflowBlueprint = {
  readonly name: string;
  readonly trigger: {
    readonly type: string;
    readonly config: Record<string, unknown>;
  };
  readonly actions: ReadonlyArray<{
    readonly type: string;
    readonly config: Record<string, unknown>;
  }>;
};

export type RoutineBlueprint = {
  readonly name: string;
  readonly trigger: {
    readonly type: 'Schedule';
    readonly config: { readonly cron: string };
  };
  readonly allowedQueries: ReadonlyArray<string>;
  readonly allowedCommands: ReadonlyArray<string>;
  readonly prompt: string;
};

export type AutomationBlueprints = {
  readonly workflows: ReadonlyArray<WorkflowBlueprint>;
  readonly routines: ReadonlyArray<RoutineBlueprint>;
};

export { makeWorkflowFactPlaceholder, WORKFLOW_FACT_PLACEHOLDER_PREFIX };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function substituteWorkflowFactPlaceholders<T>(
  value: T,
  idMap: Readonly<Record<string, string>>
): T;
export function substituteWorkflowFactPlaceholders(
  value: unknown,
  idMap: Readonly<Record<string, string>>
): unknown {
  if (typeof value === 'string') {
    if (value.startsWith(WORKFLOW_FACT_PLACEHOLDER_PREFIX)) {
      const key = value.slice(WORKFLOW_FACT_PLACEHOLDER_PREFIX.length);
      const resolved = idMap[key];
      if (!resolved) {
        throw new Error(`Missing runtime node id for workflow fact reference '${key}'`);
      }
      return resolved;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteWorkflowFactPlaceholders(item, idMap));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteWorkflowFactPlaceholders(v, idMap);
    }
    return out;
  }
  return value;
}

export type ResolvableLiteralNode = {
  readonly resolvable: true;
  readonly type: 'literal';
  readonly value: unknown;
};

export type ResolvableFactNode = {
  readonly resolvable: true;
  readonly type: 'fact';
  readonly fact: string;
  readonly path?: string;
  readonly params?: {
    readonly pipes?: ReadonlyArray<string>;
    readonly pipeOptions?: {
      readonly formatDate?: {
        readonly date?: string;
        readonly time?: string;
        readonly timeZone?: string;
      };
    };
  };
};

export type ResolvableArrayNode = {
  readonly resolvable: true;
  readonly type: 'array';
  readonly nodes: ReadonlyArray<ResolvableLiteralNode | ResolvableFactNode>;
};

export type ResolvableMixTextInput =
  | ResolvableLiteralNode
  | ResolvableFactNode
  | ResolvableArrayNode;

export type ButtonWorkflowOptionsPatch = {
  readonly workflow: {
    readonly id: string;
    readonly name: string;
    readonly isActive: boolean;
  };
};

export type ButtonWorkflowLinkDescriptor = {
  readonly entity: string;
  readonly tableId: string;
  readonly buttonField: string;
  readonly fieldId: string;
  readonly workflowName: string;
  readonly isActive: boolean;
  readonly optionsPatchTemplate: {
    readonly workflow: {
      readonly id?: string;
      readonly name: string;
      readonly isActive: boolean;
    };
  };
};

/**
 * Builds the exact `options.workflow` patch for a Teable Button field once the
 * remote workflow ID is known during sync.
 */
export function buildButtonWorkflowOptionsPatch(
  link: ButtonWorkflowLinkDescriptor,
  workflowId: string,
  activeOverride?: boolean
): ButtonWorkflowOptionsPatch {
  return {
    workflow: {
      id: workflowId,
      name: link.workflowName,
      isActive: activeOverride ?? link.isActive,
    },
  };
}

export type CompiledExtendedTriggerType =
  | 'recordCreated'
  | 'recordUpdated'
  | 'recordMatchesConditions'
  | 'scheduledTime'
  | 'buttonClick'
  | 'formSubmitted'
  | 'webhook'
  | 'connectorEvent'
  | 'emailReceived';

export type CompiledExtendedTriggerSpec = {
  readonly type: CompiledExtendedTriggerType;
  readonly config: Record<string, unknown>;
  readonly buttonWorkflowLink?: ButtonWorkflowLinkDescriptor;
  readonly requiresConnectionBinding?: boolean;
};

export type CompiledWorkflowEdgeSpec = {
  readonly source: string;
  readonly target: string;
};

export type CompiledRemoteWorkflowActionNode = {
  readonly kind: 'action';
  readonly stepKey: string;
  readonly type:
    | 'sendEmail'
    | 'getRecords'
    | 'createRecord'
    | 'updateRecord'
    | 'httpRequest'
    | 'aiGenerate'
    | 'script';
  readonly name?: string;
  readonly description?: string;
  readonly config: Record<string, unknown>;
};

export type CompiledRemoteExtendedActionNode = CompiledRemoteWorkflowActionNode & {
  readonly category: 'action';
};

export type CompiledWorkflowConditionBranchControl = {
  readonly category: 'control';
  readonly type: 'conditionBranch';
  readonly stepKey: string;
  readonly config: {
    readonly truthy: boolean;
    readonly sourceNodeId: string;
  };
};

export type CompiledWorkflowGroupEndControl = {
  readonly category: 'control';
  readonly type: 'conditionEnd' | 'repeatEnd';
  readonly stepKey: string;
  readonly config: {
    readonly sourceNodeId: string;
  };
};

export type CompiledRemoteExtendedConditionNode = {
  readonly kind: 'condition';
  readonly category: 'logic';
  readonly type: 'condition';
  readonly stepKey: string;
  readonly name?: string;
  readonly description?: string;
  readonly config: Record<string, unknown>;
  readonly thenNodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
  readonly elseNodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
  readonly branchControls: {
    readonly trueBranch: CompiledWorkflowConditionBranchControl;
    readonly falseBranch: CompiledWorkflowConditionBranchControl;
  };
  readonly endControl: CompiledWorkflowGroupEndControl;
  readonly edges: ReadonlyArray<CompiledWorkflowEdgeSpec>;
};

export type CompiledRemoteRepeatNode = {
  readonly kind: 'repeat';
  readonly category: 'logic';
  readonly type: 'repeat';
  readonly openapiType: 'Repeat';
  readonly stepKey: string;
  readonly name?: string;
  readonly description?: string;
  readonly config: {
    readonly fact: ResolvableMixTextInput;
  };
  readonly bodyNodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
  readonly endControl: CompiledWorkflowGroupEndControl;
  readonly edges: ReadonlyArray<CompiledWorkflowEdgeSpec>;
};

export type CompiledExtendedWorkflowNodeSpec =
  | CompiledRemoteExtendedActionNode
  | CompiledRemoteExtendedConditionNode
  | CompiledRemoteRepeatNode;

export type FlatWorkflowGraphNode = {
  readonly stepKey: string;
  readonly category: 'trigger' | 'action' | 'logic' | 'control';
  readonly type: string;
  readonly name?: string;
  readonly description?: string;
  readonly config: Record<string, unknown>;
};

export type CompiledWorkflowGraph = {
  readonly nodes: ReadonlyArray<FlatWorkflowGraphNode>;
  readonly edges: ReadonlyArray<CompiledWorkflowEdgeSpec>;
};

export type CompiledExtendedRemoteWorkflowSpec = {
  readonly name: string;
  readonly description?: string;
  readonly active: boolean;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly buttonWorkflowLink?: ButtonWorkflowLinkDescriptor;
  readonly nodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
  readonly graph: CompiledWorkflowGraph;
  readonly hashInput: unknown;
};

export type CompiledExtendedAutomationPlan = {
  readonly workflows: ReadonlyArray<CompiledExtendedRemoteWorkflowSpec>;
  readonly skippedWorkflows: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
};

export type CompiledRemoteWorkflowConditionNode = {
  readonly kind: 'condition';
  readonly stepKey: string;
  readonly name?: string;
  readonly description?: string;
  readonly config: Record<string, unknown>;
  readonly thenNodes: ReadonlyArray<CompiledRemoteWorkflowNodeSpec>;
  readonly elseNodes: ReadonlyArray<CompiledRemoteWorkflowNodeSpec>;
};

export type CompiledRemoteWorkflowNodeSpec =
  | CompiledRemoteWorkflowActionNode
  | CompiledRemoteWorkflowConditionNode
  | CompiledRemoteRepeatNode;

export type CompiledRemoteWorkflowSpec = {
  readonly name: string;
  readonly description?: string;
  readonly active: boolean;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly buttonWorkflowLink?: ButtonWorkflowLinkDescriptor;
  readonly requiresConnectionBinding?: boolean;
  readonly nodes: ReadonlyArray<CompiledRemoteWorkflowNodeSpec>;
  readonly hashInput: unknown;
};

export type CompiledRemoteRoutineSpec = {
  readonly name: string;
  readonly active: boolean;
  readonly config: {
    readonly prompt: string;
    readonly model?: string;
    readonly effort?: 'low' | 'medium' | 'high' | 'max';
    readonly chatMode?: 'new' | 'continue';
    readonly trigger: {
      readonly type: 'schedule';
      readonly rrules: ReadonlyArray<string>;
      readonly timezone: string;
      readonly starting?: string;
      readonly ending?: string;
    };
  };
  readonly hashInput: unknown;
};

export type CompiledAutomationPlan = {
  readonly workflows: ReadonlyArray<CompiledRemoteWorkflowSpec>;
  readonly skippedWorkflows: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  readonly routines: ReadonlyArray<CompiledRemoteRoutineSpec>;
};

type FactContextHint = 'default' | 'email' | 'title' | 'id';

type ActionCompileCtx = {
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly repeatStepKeys?: ReadonlySet<string>;
};

function findFieldMeta(
  ir: CompiledDomainIR,
  entityName: string | undefined,
  fieldName: string | undefined
): CompiledFieldIR | undefined {
  if (!entityName || !fieldName) return undefined;
  return ir.entities
    .find((e) => e.name === entityName)
    ?.fields.find((f) => f.logicalName === fieldName);
}

function isMultiIdTargetField(fieldIR: CompiledFieldIR | undefined): boolean {
  if (!fieldIR) return false;
  if (fieldIR.userIsMultiple) return true;
  return fieldIR.type === 'link' && Boolean(fieldIR.link?.relationship.endsWith('Many'));
}

function resolveSubPathSuffix(
  ref: WorkflowFactRefIR,
  fieldIR: CompiledFieldIR | undefined,
  contextHint: FactContextHint
): string | undefined {
  const isUser = fieldIR?.type === 'user';
  if (ref.subPath) {
    if (isUser && fieldIR.userIsMultiple && !ref.subPath.startsWith('*.')) {
      return `*.${ref.subPath}`;
    }
    return ref.subPath;
  }
  if (isUser && (contextHint === 'email' || contextHint === 'title')) {
    return `${fieldIR.userIsMultiple ? '*.' : ''}${contextHint}`;
  }
  if (contextHint === 'id' && (isUser || fieldIR?.type === 'link')) {
    return isMultiIdTargetField(fieldIR) ? '*.id' : 'id';
  }
  return undefined;
}

function resolveFactPath(params: {
  readonly ref: WorkflowFactRefIR;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly contextHint?: FactContextHint;
  readonly repeatStepKeys?: ReadonlySet<string>;
}): string {
  const { ref, ir, bindings, contextHint = 'default', repeatStepKeys } = params;
  if (ref.metaPath) {
    return ref.subPath ? `${ref.metaPath}.${ref.subPath}` : ref.metaPath;
  }
  if (!ref.field) return '$';

  const entBinding = ref.entity ? bindings.entities[ref.entity] : undefined;
  const fieldId = entBinding?.fields[ref.field] ?? ref.field;
  const fieldIR = findFieldMeta(ir, ref.entity, ref.field);
  let basePath = `$.fields.${fieldId}`;
  if (ref.source === 'trigger') {
    basePath = `$.record.fields.${fieldId}`;
  } else if (ref.stepKey && repeatStepKeys?.has(ref.stepKey)) {
    basePath = `$.item.fields.${fieldId}`;
  } else if (ref.isArrayItem) {
    basePath = `$.records.*.fields.${fieldId}`;
  }

  const suffix = resolveSubPathSuffix(ref, fieldIR, contextHint);
  return suffix ? `${basePath}.${suffix}` : basePath;
}

function compileFactNode(params: {
  readonly ref: WorkflowFactRefIR;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly contextHint?: FactContextHint;
  readonly repeatStepKeys?: ReadonlySet<string>;
}): ResolvableFactNode {
  const { ref, ir, bindings, contextHint, repeatStepKeys } = params;
  const factKey = ref.source === 'step' && ref.stepKey ? ref.stepKey : 'trigger';
  const path = resolveFactPath({ ref, ir, bindings, contextHint, repeatStepKeys });
  return {
    resolvable: true,
    type: 'fact',
    fact: makeWorkflowFactPlaceholder(factKey),
    path,
    ...(ref.pipes?.length
      ? {
          params: {
            pipes: [...ref.pipes],
            ...(ref.pipeOptions ? { pipeOptions: ref.pipeOptions } : {}),
          },
        }
      : {}),
  };
}

function literalNode(value: unknown): ResolvableLiteralNode {
  return { resolvable: true, type: 'literal', value };
}

function compileMixTextInput(params: {
  readonly value: WorkflowValueIR | undefined;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly contextHint?: FactContextHint;
  readonly repeatStepKeys?: ReadonlySet<string>;
}): ResolvableMixTextInput {
  const { value, ir, bindings, contextHint, repeatStepKeys } = params;
  if (value === undefined || value === null) return literalNode('');
  if (isWorkflowFactRef(value)) {
    return compileFactNode({ ref: value, ir, bindings, contextHint, repeatStepKeys });
  }
  if (isWorkflowTemplate(value)) {
    if (value.parts.length === 0) return literalNode('');
    if (value.parts.length === 1) {
      const only = value.parts[0]!;
      return only.kind === 'fact'
        ? compileFactNode({ ref: only.ref, ir, bindings, contextHint, repeatStepKeys })
        : literalNode(only.value);
    }
    return {
      resolvable: true,
      type: 'array',
      nodes: value.parts.map((part) =>
        part.kind === 'fact'
          ? compileFactNode({ ref: part.ref, ir, bindings, contextHint, repeatStepKeys })
          : literalNode(part.value)
      ),
    };
  }
  return literalNode(value);
}

function compileFilterValueNode(params: {
  readonly value: unknown;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly contextHint: FactContextHint;
  readonly repeatStepKeys?: ReadonlySet<string>;
}): unknown {
  const { value, ir, bindings, contextHint, repeatStepKeys } = params;
  if (isWorkflowFactRef(value)) {
    return compileFactNode({ ref: value, ir, bindings, contextHint, repeatStepKeys });
  }
  if (isWorkflowTemplate(value)) {
    return compileMixTextInput({ value, ir, bindings, contextHint, repeatStepKeys });
  }
  return value;
}

function buildAutomationFilter(params: {
  readonly entityName: string;
  readonly predicates: ReadonlyArray<QueryPredicateIR> | undefined;
  readonly conjunction: 'and' | 'or' | undefined;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly repeatStepKeys?: ReadonlySet<string>;
}):
  | {
      readonly conjunction: 'and' | 'or';
      readonly filterSet: ReadonlyArray<Record<string, unknown>>;
    }
  | undefined {
  const { entityName, predicates, conjunction, ir, bindings, repeatStepKeys } = params;
  if (!predicates || predicates.length === 0) return undefined;
  const entityBinding = bindings.entities[entityName];
  const filterSet = predicates.map((pred) => {
    const fieldId = entityBinding?.fields[pred.field] ?? pred.field;
    const targetFieldIR = findFieldMeta(ir, entityName, pred.field);
    const contextHint: FactContextHint =
      targetFieldIR?.type === 'user' || targetFieldIR?.type === 'link' ? 'id' : 'default';
    if (
      (pred.operator === 'isAnyOf' || pred.operator === 'isNoneOf') &&
      Array.isArray(pred.value)
    ) {
      const compiledValues = pred.value.map((item) =>
        compileFilterValueNode({ value: item, ir, bindings, contextHint, repeatStepKeys })
      );
      return compileTeableMembershipFilter({
        fieldId,
        operator: pred.operator,
        values: compiledValues,
        fieldIr: targetFieldIR,
      });
    }
    const rawVal = pred.value;
    const compiledValue =
      pred.operator === 'isEmpty' || pred.operator === 'isNotEmpty'
        ? null
        : isWorkflowFactRef(rawVal) || isWorkflowTemplate(rawVal)
          ? compileFilterValueNode({ value: rawVal, ir, bindings, contextHint, repeatStepKeys })
          : (rawVal ?? null);
    return {
      fieldId,
      operator: pred.operator,
      value: compiledValue,
    };
  });
  return {
    conjunction: conjunction ?? 'and',
    filterSet,
  };
}

function compileScheduledTrigger(
  wfName: string,
  event: CompiledEventIR | CompiledExtendedEventIR
): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  let timing: ScheduledTimingIR | undefined = event.schedule?.timing;
  if (!timing && event.schedule?.cron) {
    const compiled = compileCronToScheduleTiming(event.schedule.cron);
    if (!compiled.ok) throw new Error(`Workflow '${wfName}': ${compiled.error}`);
    timing = compiled.timing;
  }
  if (!timing) {
    throw new Error(`Workflow '${wfName}' scheduled trigger missing timing`);
  }
  const cfg: Record<string, unknown> = {
    tz: event.schedule?.timezone ?? 'UTC',
    timing,
    ...(event.schedule?.starting ? { starting: event.schedule.starting } : {}),
    ...(event.schedule?.ending ? { ending: event.schedule.ending } : {}),
  };
  return {
    ok: true,
    trigger: { type: 'scheduledTime', config: cfg },
    hashTriggerConfig: cfg,
  };
}

function compileButtonClickTrigger(params: {
  readonly wf: CompiledWorkflowIR | CompiledExtendedWorkflowIR;
  readonly event: CompiledEventIR | CompiledExtendedEventIR;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
}): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  const { wf, event, ir, bindings } = params;
  const entityBinding = bindings.entities[event.entity];
  const tableId = entityBinding?.tableId ?? event.entity;
  const buttonField = event.buttonClick?.buttonField ?? event.watchFields?.[0] ?? '';
  const fieldId = entityBinding?.fields[buttonField] ?? buttonField;
  const filter = buildAutomationFilter({
    entityName: event.entity,
    predicates: event.when,
    conjunction: event.conjunction,
    ir,
    bindings,
  });

  const cfg: Record<string, unknown> = {
    tableId,
    watchFieldIds: fieldId ? [fieldId] : [],
    ...(filter ? { filter } : {}),
  };
  const isActive = wf.active ?? true;
  const buttonWorkflowLink: ButtonWorkflowLinkDescriptor = {
    entity: event.entity,
    tableId,
    buttonField,
    fieldId,
    workflowName: wf.name,
    isActive,
    optionsPatchTemplate: {
      workflow: {
        name: wf.name,
        isActive,
      },
    },
  };

  return {
    ok: true,
    trigger: {
      type: 'buttonClick',
      config: cfg,
      buttonWorkflowLink,
    },
    hashTriggerConfig: cfg,
  };
}

function compileFormSubmittedTrigger(
  event: CompiledEventIR | CompiledExtendedEventIR,
  bindings: DomainBindings
): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  const entityBinding = bindings.entities[event.entity];
  const tableId = entityBinding?.tableId ?? event.entity;
  const formView = event.formSubmitted?.formView ?? '';
  const formId = entityBinding?.views[formView] ?? formView;
  const cfg: Record<string, unknown> = { tableId, formId };
  return {
    ok: true,
    trigger: { type: 'formSubmitted', config: cfg },
    hashTriggerConfig: cfg,
  };
}

function compileWebhookTrigger(event: CompiledEventIR | CompiledExtendedEventIR): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  const meta = event.webhook;
  const hasSecret = Boolean(meta?.secret);
  const authorization = hasSecret
    ? { type: 'bearer' as const, secret: meta!.secret! }
    : { type: 'none' as const };
  const cfg: Record<string, unknown> = {
    authorization,
    ...(meta?.response ? { response: meta.response } : {}),
  };
  const hashCfg: Record<string, unknown> = {
    authorization: hasSecret ? { type: 'bearer', hasSecret: true } : { type: 'none' },
    ...(meta?.response ? { response: meta.response } : {}),
    ...(meta?.payload ? { payload: meta.payload } : {}),
  };
  return {
    ok: true,
    trigger: { type: 'webhook', config: cfg },
    hashTriggerConfig: hashCfg,
  };
}

function compileConnectorEventTrigger(event: CompiledEventIR | CompiledExtendedEventIR): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  const meta = event.connectorEvent;
  const eventConfig: Record<string, unknown> = {
    ...meta?.filter,
    ...meta?.eventConfig,
  };
  const cfg: Record<string, unknown> = {
    toolkit: meta?.toolkit ?? '',
    eventType: meta?.eventType ?? '',
    ...(meta?.alias ? { alias: meta.alias } : {}),
    eventConfig,
  };
  return {
    ok: true,
    trigger: { type: 'connectorEvent', config: cfg },
    hashTriggerConfig: cfg,
  };
}

function compileEmailReceivedTrigger(event: CompiledEventIR | CompiledExtendedEventIR): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  const meta = event.emailReceived;
  const conn = meta?.connection;
  const mailbox = conn?.mailbox ?? meta?.mailbox ?? meta?.filter?.mailbox ?? 'INBOX';
  const pollIntervalMinutes = conn?.pollIntervalMinutes ?? meta?.pollIntervalMinutes ?? 10;

  if (conn) {
    const cfg: Record<string, unknown> = {
      connectionType: 'imap',
      host: conn.host,
      port: conn.port ?? 993,
      secure: conn.secure ?? true,
      user: conn.user,
      password: conn.password,
      mailbox,
      pollIntervalMinutes,
      ...(meta?.filter ? { filter: meta.filter } : {}),
    };
    const hashCfg: Record<string, unknown> = {
      connectionType: 'imap',
      host: conn.host,
      port: conn.port ?? 993,
      secure: conn.secure ?? true,
      user: conn.user,
      password: typeof conn.password === 'string' ? { type: 'inline-secret' } : conn.password,
      mailbox,
      pollIntervalMinutes,
      ...(meta?.filter ? { filter: meta.filter } : {}),
    };
    return {
      ok: true,
      trigger: { type: 'emailReceived', config: cfg },
      hashTriggerConfig: hashCfg,
    };
  }

  const cfg: Record<string, unknown> = {
    connectionType: 'imap',
    mailbox,
    pollIntervalMinutes,
    ...(meta?.filter ? { filter: meta.filter } : {}),
  };
  return {
    ok: true,
    trigger: {
      type: 'emailReceived',
      config: cfg,
      requiresConnectionBinding: true,
    },
    hashTriggerConfig: cfg,
  };
}

function compileRecordEntityTrigger(params: {
  readonly event: CompiledEventIR | CompiledExtendedEventIR;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
}): {
  readonly ok: true;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly hashTriggerConfig: Record<string, unknown>;
} {
  const { event, ir, bindings } = params;
  const entityBinding = bindings.entities[event.entity];
  const tableId = entityBinding?.tableId ?? event.entity;
  const filter = buildAutomationFilter({
    entityName: event.entity,
    predicates: event.when,
    conjunction: event.conjunction,
    ir,
    bindings,
  });

  if (event.triggerKind === 'recordCreated') {
    const cfg = { tableId, ...(filter ? { filter } : {}) };
    return { ok: true, trigger: { type: 'recordCreated', config: cfg }, hashTriggerConfig: cfg };
  }
  if (event.triggerKind === 'recordUpdated') {
    const watchFieldIds = event.watchFields?.length
      ? event.watchFields.map((fName) => entityBinding?.fields[fName] ?? fName)
      : ['all'];
    const cfg = { tableId, watchFieldIds, ...(filter ? { filter } : {}) };
    return { ok: true, trigger: { type: 'recordUpdated', config: cfg }, hashTriggerConfig: cfg };
  }
  const cfg = { tableId, filter: filter ?? { conjunction: 'and', filterSet: [] } };
  return {
    ok: true,
    trigger: { type: 'recordMatchesConditions', config: cfg },
    hashTriggerConfig: cfg,
  };
}

export function compileExtendedTriggerSpec(params: {
  readonly wf: CompiledWorkflowIR | CompiledExtendedWorkflowIR;
  readonly event: CompiledEventIR | CompiledExtendedEventIR | undefined;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
}):
  | {
      readonly ok: true;
      readonly trigger: CompiledExtendedTriggerSpec;
      readonly hashTriggerConfig: Record<string, unknown>;
    }
  | { readonly ok: false; readonly reason: string } {
  const { wf, event, ir, bindings } = params;
  if (!event) {
    return { ok: false, reason: `Missing event '${wf.event}'` };
  }

  const kind: AnyTriggerKind = event.triggerKind;
  if (
    kind !== 'domainEvent' &&
    isAppReactiveTrigger(kind, true, ir.policies?.find((p) => p.name === wf.name)?.dispatches)
  )
    return { ok: false, reason: 'Policy delete dispatch is handled by the app runtime' };
  switch (kind) {
    case 'domainEvent':
      return {
        ok: false,
        reason: `Trigger kind 'domainEvent' is handled by app runtime rather than remote automation`,
      };
    case 'scheduledTime':
      return compileScheduledTrigger(wf.name, event);
    case 'buttonClick':
      return compileButtonClickTrigger({ wf, event, ir, bindings });
    case 'formSubmitted':
      return compileFormSubmittedTrigger(event, bindings);
    case 'webhook':
      return compileWebhookTrigger(event);
    case 'connectorEvent':
      return compileConnectorEventTrigger(event);
    case 'emailReceived':
      return compileEmailReceivedTrigger(event);
    case 'recordCreated':
    case 'recordUpdated':
    case 'recordMatches':
      return compileRecordEntityTrigger({ event, ir, bindings });
  }
}

function isKeyValueBodyList(
  value: unknown
): value is ReadonlyArray<{ readonly key: WorkflowValueIR; readonly value: WorkflowValueIR }> {
  return Array.isArray(value);
}

function compileSendEmailSenderName(step: WorkflowStepIR, ctxOpts: ActionCompileCtx): unknown {
  if (step.senderName !== undefined) {
    return compileMixTextInput({ value: step.senderName, ...ctxOpts, contextHint: 'title' });
  }
  if (step.sender === undefined) return undefined;
  if (isWorkflowFactRef(step.sender) && step.sender.source === 'actor') {
    return compileFactNode({
      ref: { _kind: 'WorkflowFactRef', source: 'actor', metaPath: '$.user.name' },
      ...ctxOpts,
    });
  }
  return compileMixTextInput({ value: step.sender, ...ctxOpts, contextHint: 'title' });
}

function compileSendEmailReplyTo(step: WorkflowStepIR, ctxOpts: ActionCompileCtx): unknown {
  if (step.replyTo !== undefined) {
    return compileMixTextInput({ value: step.replyTo, ...ctxOpts, contextHint: 'email' });
  }
  if (step.sender === undefined || !isWorkflowFactRef(step.sender)) return undefined;
  if (step.sender.source === 'actor') {
    return compileFactNode({
      ref: { _kind: 'WorkflowFactRef', source: 'actor', metaPath: '$.user.email' },
      ...ctxOpts,
    });
  }
  const senderField = findFieldMeta(ctxOpts.ir, step.sender.entity, step.sender.field);
  if (senderField?.type === 'user' && !step.sender.subPath) {
    return compileFactNode({ ref: step.sender, ...ctxOpts, contextHint: 'email' });
  }
  return undefined;
}

function compileSendEmailConfig(
  step: WorkflowStepIR,
  ctxOpts: ActionCompileCtx
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (step.loop) out.loopKey = compileFactNode({ ref: step.loop, ...ctxOpts });
  if (step.to !== undefined) {
    out.to = compileMixTextInput({ value: step.to, ...ctxOpts, contextHint: 'email' });
  }
  if (step.cc !== undefined) {
    out.cc = compileMixTextInput({ value: step.cc, ...ctxOpts, contextHint: 'email' });
  }
  if (step.bcc !== undefined) {
    out.bcc = compileMixTextInput({ value: step.bcc, ...ctxOpts, contextHint: 'email' });
  }
  const senderName = compileSendEmailSenderName(step, ctxOpts);
  if (senderName !== undefined) out.senderName = senderName;
  const replyTo = compileSendEmailReplyTo(step, ctxOpts);
  if (replyTo !== undefined) out.replyTo = replyTo;

  const subjectNode = compileMixTextInput({ value: step.subject ?? '', ...ctxOpts });
  out.subject = subjectNode;
  out.body =
    step.body !== undefined && !isKeyValueBodyList(step.body)
      ? compileMixTextInput({ value: step.body, ...ctxOpts })
      : subjectNode;
  return out;
}

function compileRecordMutationFields(
  entityName: string,
  fields: Readonly<Record<string, WorkflowValueIR | null>> | undefined,
  allowNull: boolean,
  ctxOpts: ActionCompileCtx
): Record<string, unknown> {
  const entityBinding = ctxOpts.bindings.entities[entityName];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    const fieldId = entityBinding?.fields[k] ?? k;
    if (v === null) {
      if (allowNull) out[fieldId] = null;
      continue;
    }
    const targetFieldIR = findFieldMeta(ctxOpts.ir, entityName, k);
    const hint: FactContextHint =
      targetFieldIR?.type === 'user' || targetFieldIR?.type === 'link' ? 'id' : 'default';
    out[fieldId] = compileMixTextInput({ value: v, ...ctxOpts, contextHint: hint });
  }
  return out;
}

function compileGetRecordsConfig(
  step: WorkflowStepIR,
  ctxOpts: ActionCompileCtx
): Record<string, unknown> {
  const entityName = step.targetEntity ?? '';
  const entityBinding = ctxOpts.bindings.entities[entityName];
  const tableId = entityBinding?.tableId ?? entityName;
  const viewId = step.view ? (entityBinding?.views[step.view] ?? step.view) : undefined;
  const filter = buildAutomationFilter({
    entityName,
    predicates: step.where,
    conjunction: step.conjunction,
    ...ctxOpts,
  });
  return {
    tableId,
    ...(viewId ? { viewId } : {}),
    ...(filter ? { filter } : {}),
    ...(step.skip !== undefined
      ? { skip: compileMixTextInput({ value: step.skip, ...ctxOpts }) }
      : {}),
    ...(step.take !== undefined
      ? { take: compileMixTextInput({ value: step.take, ...ctxOpts }) }
      : {}),
  };
}

function compileRecordMutationConfig(
  step: WorkflowStepIR,
  isUpdate: boolean,
  ctxOpts: ActionCompileCtx
): Record<string, unknown> {
  const entityName = step.targetEntity ?? '';
  const tableId = ctxOpts.bindings.entities[entityName]?.tableId ?? entityName;
  const fields = compileRecordMutationFields(entityName, step.fields, isUpdate, ctxOpts);
  const cfg: Record<string, unknown> = {
    tableId,
    ...(step.loop ? { loopKey: compileFactNode({ ref: step.loop, ...ctxOpts }) } : {}),
    fields,
  };
  if (isUpdate) {
    cfg.recordId =
      step.recordId !== undefined
        ? compileMixTextInput({ value: step.recordId, ...ctxOpts })
        : {
            resolvable: true,
            type: 'fact',
            fact: makeWorkflowFactPlaceholder('trigger'),
            path: '$.record.id',
          };
  }
  return cfg;
}

function compileHttpRequestBody(body: WorkflowStepIR['body'], ctxOpts: ActionCompileCtx): unknown {
  if (body === undefined) return undefined;
  if (isKeyValueBodyList(body)) {
    return body.map((b) => ({
      key: compileMixTextInput({ value: b.key, ...ctxOpts }),
      value: compileMixTextInput({ value: b.value, ...ctxOpts }),
    }));
  }
  return compileMixTextInput({ value: body, ...ctxOpts });
}

function compileHttpRequestConfig(
  step: WorkflowStepIR,
  ctxOpts: ActionCompileCtx
): Record<string, unknown> {
  const compiledBody = compileHttpRequestBody(step.body, ctxOpts);
  return {
    url: compileMixTextInput({
      value: Array.isArray(step.url) ? '' : (step.url ?? ''),
      ...ctxOpts,
    }),
    method: (step.method ?? 'post').toLowerCase(),
    ...(step.contentType ? { contentType: step.contentType } : {}),
    ...(step.loop ? { loopKey: compileFactNode({ ref: step.loop, ...ctxOpts }) } : {}),
    ...(step.arrayKey ? { arrayKey: compileFactNode({ ref: step.arrayKey, ...ctxOpts }) } : {}),
    ...(step.headers
      ? {
          headers: step.headers.map((h) => ({
            key: compileMixTextInput({ value: h.key, ...ctxOpts }),
            value: compileMixTextInput({ value: h.value, ...ctxOpts }),
          })),
        }
      : {}),
    ...(compiledBody !== undefined ? { body: compiledBody } : {}),
  };
}

function compileAiGenerateConfig(
  step: WorkflowStepIR,
  ctxOpts: ActionCompileCtx
): Record<string, unknown> {
  return {
    prompt: compileMixTextInput({ value: step.prompt ?? '', ...ctxOpts }),
    ...(step.model ? { model: step.model } : {}),
    ...(step.temperature !== undefined ? { temperature: step.temperature } : {}),
    ...(step.outputType ? { outputType: step.outputType } : {}),
    ...(step.loop ? { loopKey: compileFactNode({ ref: step.loop, ...ctxOpts }) } : {}),
  };
}

function compileActionTypeAndConfig(params: {
  readonly step: WorkflowStepIR;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly repeatStepKeys?: ReadonlySet<string>;
}): {
  readonly type: CompiledRemoteWorkflowActionNode['type'];
  readonly config: Record<string, unknown>;
} {
  const { step, ir, bindings, repeatStepKeys } = params;
  const ctxOpts: ActionCompileCtx = { ir, bindings, repeatStepKeys };
  switch (step.kind) {
    case 'sendEmail':
      return { type: 'sendEmail', config: compileSendEmailConfig(step, ctxOpts) };
    case 'getRecords':
      return { type: 'getRecords', config: compileGetRecordsConfig(step, ctxOpts) };
    case 'createRecord':
      return {
        type: 'createRecord',
        config: compileRecordMutationConfig(step, false, ctxOpts),
      };
    case 'updateRecord':
      return {
        type: 'updateRecord',
        config: compileRecordMutationConfig(step, true, ctxOpts),
      };
    case 'httpRequest':
      return { type: 'httpRequest', config: compileHttpRequestConfig(step, ctxOpts) };
    case 'aiGenerate':
      return { type: 'aiGenerate', config: compileAiGenerateConfig(step, ctxOpts) };
    default:
      return {
        type: 'script',
        config: {
          code: step.script ?? '',
          ...(step.dependencies ? { dependencies: step.dependencies } : {}),
        },
      };
  }
}

function compileConditionClause(
  clause: WorkflowConditionClauseIR,
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  repeatStepKeys?: ReadonlySet<string>
): Record<string, unknown> {
  const leftFact = compileFactNode({ ref: clause.left, ir, bindings, repeatStepKeys });
  const condBase: Record<string, unknown> = {
    fact: leftFact.fact,
    path: leftFact.path,
    ...(leftFact.params ? { params: leftFact.params } : {}),
    operator: clause.operator,
  };
  if (clause.value !== undefined) {
    if (isWorkflowFactRef(clause.value)) {
      condBase.value = compileFactNode({ ref: clause.value, ir, bindings, repeatStepKeys });
    } else if (isWorkflowTemplate(clause.value)) {
      condBase.value = clause.value.parts
        .map((p) => (p.kind === 'literal' ? String(p.value) : ''))
        .join('');
    } else {
      condBase.value = clause.value;
    }
  }
  return condBase;
}

const THEN_BRANCH_KEY = 'then' as const;

function isStepRecordCandidate(value: unknown): value is WorkflowStepIR {
  return (
    typeof value === 'object' && value !== null && 'kind' in value && typeof value.kind === 'string'
  );
}

function toExtendedRepeatStep(
  step: WorkflowStepIR & { readonly items: WorkflowFactRefIR }
): RepeatWorkflowStepIR {
  return {
    kind: 'repeat',
    ...(step.alias ? { alias: step.alias } : {}),
    ...(step.name ? { name: step.name } : {}),
    ...(step.description ? { description: step.description } : {}),
    items: step.items,
    ...(step.targetEntity ? { targetEntity: step.targetEntity } : {}),
    body: (step.repeatBody ?? []).map((child) => toExtendedStepForRepeat(child)),
  };
}

function toNormalizedRepeatStep(
  step: ExtendedWorkflowStepIR | WorkflowStepIR
): RepeatWorkflowStepIR | undefined {
  if (!isRepeatWorkflowStep(step) || !step.items) return undefined;
  const rawBody: unknown = 'body' in step ? step.body : undefined;
  if (Array.isArray(rawBody)) {
    const body: ExtendedWorkflowStepIR[] = [];
    let valid = true;
    for (const item of rawBody) {
      if (!isStepRecordCandidate(item)) {
        valid = false;
        break;
      }
      body.push(item);
    }
    if (valid) {
      return {
        kind: 'repeat',
        ...(step.alias ? { alias: step.alias } : {}),
        ...(step.name ? { name: step.name } : {}),
        ...(step.description ? { description: step.description } : {}),
        items: step.items,
        ...(step.targetEntity ? { targetEntity: step.targetEntity } : {}),
        body,
      };
    }
  }
  const rawRepeatBody: unknown = 'repeatBody' in step ? step.repeatBody : undefined;
  const repeatBody: WorkflowStepIR[] = [];
  if (Array.isArray(rawRepeatBody)) {
    for (const item of rawRepeatBody) {
      if (isStepRecordCandidate(item)) repeatBody.push(item);
    }
  }
  return toExtendedRepeatStep({
    kind: 'repeat',
    ...(step.alias ? { alias: step.alias } : {}),
    ...(step.name ? { name: step.name } : {}),
    ...(step.description ? { description: step.description } : {}),
    items: step.items,
    ...(step.targetEntity ? { targetEntity: step.targetEntity } : {}),
    repeatBody,
  });
}

function toExtendedStepForRepeat(step: WorkflowStepIR): ExtendedWorkflowStepIR {
  if (step.kind === 'repeat') {
    const normalized = toNormalizedRepeatStep(step);
    if (!normalized) {
      throw new Error(`Repeat step '${step.alias ?? step.name ?? 'repeat'}' requires items`);
    }
    return normalized;
  }
  if (step.kind === 'condition') {
    return {
      ...step,
      kind: 'condition',
      [THEN_BRANCH_KEY]: (step.then ?? []).map((child) => toExtendedStepForRepeat(child)),
      else: (step.else ?? []).map((child) => toExtendedStepForRepeat(child)),
    };
  }
  return { ...step, kind: step.kind };
}

function nodeExitKey(node: CompiledExtendedWorkflowNodeSpec): string {
  if (node.kind === 'condition' || node.kind === 'repeat') {
    return node.endControl.stepKey;
  }
  return node.stepKey;
}

function wireSequentialChain(
  entryKey: string,
  nodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>,
  exitKey?: string
): CompiledWorkflowEdgeSpec[] {
  const edges: CompiledWorkflowEdgeSpec[] = [];
  let cursor = entryKey;
  for (const node of nodes) {
    edges.push({ source: cursor, target: node.stepKey });
    if (node.kind === 'condition' || node.kind === 'repeat') {
      edges.push(...node.edges);
    }
    cursor = nodeExitKey(node);
  }
  if (exitKey) {
    edges.push({ source: cursor, target: exitKey });
  }
  return edges;
}

function compileConditionBranchesConfig(
  match: 'all' | 'any' | undefined,
  when: ReadonlyArray<WorkflowConditionClauseIR> | undefined,
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  repeatStepKeys: ReadonlySet<string>
): Record<string, unknown> {
  const matchKey = match === 'any' ? 'any' : 'all';
  const clauses = (when ?? []).map((c) => compileConditionClause(c, ir, bindings, repeatStepKeys));
  return { conditions: { [matchKey]: clauses } };
}

type ConditionStepLike<TStep> = {
  readonly name?: string;
  readonly description?: string;
  readonly match?: 'all' | 'any';
  readonly when?: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly then?: ReadonlyArray<TStep>;
  readonly else?: ReadonlyArray<TStep>;
  readonly elseIf?: ReadonlyArray<WorkflowElseIfStepBranchIR>;
};

function compileConditionTree<TStep, TNode>(opts: {
  readonly step: ConditionStepLike<TStep>;
  readonly stepKey: string;
  readonly ir: CompiledDomainIR;
  readonly bindings: DomainBindings;
  readonly repeatStepKeys: ReadonlySet<string>;
  readonly compileChild: (
    child: TStep,
    index: number,
    repeatStepKeys: ReadonlySet<string>
  ) => TNode;
  readonly compileElseIfChild: (
    child: WorkflowStepIR,
    index: number,
    repeatStepKeys: ReadonlySet<string>
  ) => TNode;
  readonly buildNode: (data: {
    readonly stepKey: string;
    readonly name?: string;
    readonly description?: string;
    readonly config: Record<string, unknown>;
    readonly thenNodes: ReadonlyArray<TNode>;
    readonly elseNodes: ReadonlyArray<TNode>;
  }) => TNode;
}): TNode {
  const {
    step,
    stepKey,
    ir,
    bindings,
    repeatStepKeys,
    compileChild,
    compileElseIfChild,
    buildNode,
  } = opts;
  const stepThen = step.then ?? [];
  const stepElse = step.else ?? [];
  let elseNodes: TNode[] = stepElse.map((s, idx) => compileChild(s, idx, repeatStepKeys));

  for (let i = (step.elseIf?.length ?? 0) - 1; i >= 0; i -= 1) {
    const branch = step.elseIf![i]!;
    elseNodes = [
      buildNode({
        stepKey: `${stepKey}_elseif_${i}`,
        config: compileConditionBranchesConfig(
          branch.match,
          branch.when,
          ir,
          bindings,
          repeatStepKeys
        ),
        thenNodes: branch.then.map((s, idx) => compileElseIfChild(s, idx, repeatStepKeys)),
        elseNodes,
      }),
    ];
  }

  return buildNode({
    stepKey,
    ...(step.name ? { name: step.name } : {}),
    ...(step.description ? { description: step.description } : {}),
    config: compileConditionBranchesConfig(step.match, step.when, ir, bindings, repeatStepKeys),
    thenNodes: stepThen.map((s, idx) => compileChild(s, idx, repeatStepKeys)),
    elseNodes,
  });
}

function buildExtendedConditionNode(data: {
  readonly stepKey: string;
  readonly name?: string;
  readonly description?: string;
  readonly config: Record<string, unknown>;
  readonly thenNodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
  readonly elseNodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
}): CompiledRemoteExtendedConditionNode {
  const { stepKey, name, description, config, thenNodes, elseNodes } = data;
  const sourcePlaceholder = makeWorkflowFactPlaceholder(stepKey);
  const trueBranch: CompiledWorkflowConditionBranchControl = {
    category: 'control',
    type: 'conditionBranch',
    stepKey: `${stepKey}_true`,
    config: { truthy: true, sourceNodeId: sourcePlaceholder },
  };
  const falseBranch: CompiledWorkflowConditionBranchControl = {
    category: 'control',
    type: 'conditionBranch',
    stepKey: `${stepKey}_false`,
    config: { truthy: false, sourceNodeId: sourcePlaceholder },
  };
  const endControl: CompiledWorkflowGroupEndControl = {
    category: 'control',
    type: 'conditionEnd',
    stepKey: `${stepKey}_end`,
    config: { sourceNodeId: sourcePlaceholder },
  };
  const edges: CompiledWorkflowEdgeSpec[] = [
    { source: stepKey, target: trueBranch.stepKey },
    ...wireSequentialChain(trueBranch.stepKey, thenNodes, endControl.stepKey),
    { source: stepKey, target: falseBranch.stepKey },
    ...wireSequentialChain(falseBranch.stepKey, elseNodes, endControl.stepKey),
  ];

  return {
    kind: 'condition',
    category: 'logic',
    type: 'condition',
    stepKey,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    config,
    thenNodes,
    elseNodes,
    branchControls: { trueBranch, falseBranch },
    endControl,
    edges,
  };
}

export function compileRepeatStepNode(
  step: RepeatWorkflowStepIR,
  stepKey: string,
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  repeatStepKeys: ReadonlySet<string> = new Set()
): CompiledRemoteRepeatNode {
  const factNode = compileFactNode({ ref: step.items, ir, bindings, repeatStepKeys });
  const nestedRepeatKeys = new Set(repeatStepKeys);
  nestedRepeatKeys.add(stepKey);

  const bodyNodes = step.body.map((child, idx) =>
    compileExtendedWorkflowStepNode(child, idx, ir, bindings, nestedRepeatKeys)
  );
  const endStepKey = `${stepKey}_end`;
  const endControl: CompiledWorkflowGroupEndControl = {
    category: 'control',
    type: 'repeatEnd',
    stepKey: endStepKey,
    config: { sourceNodeId: makeWorkflowFactPlaceholder(stepKey) },
  };
  const edges = wireSequentialChain(stepKey, bodyNodes, endStepKey);

  return {
    kind: 'repeat',
    category: 'logic',
    type: 'repeat',
    openapiType: 'Repeat',
    stepKey,
    ...(step.name ? { name: step.name } : {}),
    ...(step.description ? { description: step.description } : {}),
    config: { fact: factNode },
    bodyNodes,
    endControl,
    edges,
  };
}

export function compileExtendedWorkflowStepNode(
  step: ExtendedWorkflowStepIR,
  index: number,
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  repeatStepKeys: ReadonlySet<string> = new Set()
): CompiledExtendedWorkflowNodeSpec {
  const stepKey = step.alias ?? `step_${index}`;

  if (step.kind === 'repeat') {
    const normalized = toNormalizedRepeatStep(step);
    if (!normalized) {
      throw new Error(`Repeat step '${stepKey}' requires items`);
    }
    return compileRepeatStepNode(normalized, stepKey, ir, bindings, repeatStepKeys);
  }

  if (step.kind === 'condition') {
    return compileConditionTree<ExtendedWorkflowStepIR, CompiledExtendedWorkflowNodeSpec>({
      step,
      stepKey,
      ir,
      bindings,
      repeatStepKeys,
      compileChild: (child, idx, keys) =>
        compileExtendedWorkflowStepNode(child, idx, ir, bindings, keys),
      compileElseIfChild: (child, idx, keys) =>
        compileExtendedWorkflowStepNode(child, idx, ir, bindings, keys),
      buildNode: buildExtendedConditionNode,
    });
  }

  return {
    kind: 'action',
    category: 'action',
    stepKey,
    ...(step.name ? { name: step.name } : {}),
    ...(step.description ? { description: step.description } : {}),
    ...compileActionTypeAndConfig({ step, ir, bindings, repeatStepKeys }),
  };
}

function compileWorkflowStepNode(
  step: WorkflowStepIR,
  index: number,
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  repeatStepKeys: ReadonlySet<string> = new Set()
): CompiledRemoteWorkflowNodeSpec {
  const stepKey = step.alias ?? `step_${index}`;

  if (step.kind === 'repeat' && step.items) {
    return compileRepeatStepNode(
      toExtendedRepeatStep({ ...step, items: step.items }),
      stepKey,
      ir,
      bindings,
      repeatStepKeys
    );
  }

  if (step.kind === 'condition') {
    return compileConditionTree<WorkflowStepIR, CompiledRemoteWorkflowNodeSpec>({
      step,
      stepKey,
      ir,
      bindings,
      repeatStepKeys,
      compileChild: (child, idx, keys) => compileWorkflowStepNode(child, idx, ir, bindings, keys),
      compileElseIfChild: (child, idx, keys) =>
        compileWorkflowStepNode(child, idx, ir, bindings, keys),
      buildNode: (data) => ({
        kind: 'condition',
        stepKey: data.stepKey,
        ...(data.name ? { name: data.name } : {}),
        ...(data.description ? { description: data.description } : {}),
        config: data.config,
        thenNodes: data.thenNodes,
        elseNodes: data.elseNodes,
      }),
    });
  }

  return {
    kind: 'action',
    stepKey,
    ...(step.name ? { name: step.name } : {}),
    ...(step.description ? { description: step.description } : {}),
    ...compileActionTypeAndConfig({ step, ir, bindings, repeatStepKeys }),
  };
}

function toConfigRecord(config: unknown): Record<string, unknown> {
  if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
    return Object.fromEntries(Object.entries(config));
  }
  return {};
}

function toFlatLogicOrActionNode(
  node: Pick<
    CompiledExtendedWorkflowNodeSpec,
    'stepKey' | 'category' | 'type' | 'name' | 'description'
  > & {
    readonly config: unknown;
  }
): FlatWorkflowGraphNode {
  return {
    stepKey: node.stepKey,
    category: node.category,
    type: node.type,
    ...(node.name ? { name: node.name } : {}),
    ...(node.description ? { description: node.description } : {}),
    config: toConfigRecord(node.config),
  };
}

function toFlatControlNode(
  control: CompiledWorkflowConditionBranchControl | CompiledWorkflowGroupEndControl
): FlatWorkflowGraphNode {
  return {
    stepKey: control.stepKey,
    category: 'control',
    type: control.type,
    config: toConfigRecord(control.config),
  };
}

function flattenSingleNodeInto(
  node: CompiledExtendedWorkflowNodeSpec,
  out: FlatWorkflowGraphNode[]
): void {
  out.push(toFlatLogicOrActionNode(node));
  if (node.kind === 'repeat') {
    flattenNodesInto(node.bodyNodes, out);
    out.push(toFlatControlNode(node.endControl));
    return;
  }
  if (node.kind === 'condition') {
    out.push(toFlatControlNode(node.branchControls.trueBranch));
    flattenNodesInto(node.thenNodes, out);
    out.push(toFlatControlNode(node.branchControls.falseBranch));
    flattenNodesInto(node.elseNodes, out);
    out.push(toFlatControlNode(node.endControl));
  }
}

function flattenNodesInto(
  nodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>,
  out: FlatWorkflowGraphNode[]
): void {
  for (const node of nodes) {
    flattenSingleNodeInto(node, out);
  }
}

export function buildCompiledWorkflowGraph(params: {
  readonly triggerKey?: string;
  readonly trigger: CompiledExtendedTriggerSpec;
  readonly nodes: ReadonlyArray<CompiledExtendedWorkflowNodeSpec>;
}): CompiledWorkflowGraph {
  const triggerKey = params.triggerKey ?? 'trigger';
  const flatNodes: FlatWorkflowGraphNode[] = [
    {
      stepKey: triggerKey,
      category: 'trigger',
      type: params.trigger.type,
      config: params.trigger.config,
    },
  ];
  flattenNodesInto(params.nodes, flatNodes);
  const edges = wireSequentialChain(triggerKey, params.nodes);
  return { nodes: flatNodes, edges };
}

export function emitExtendedAutomationPlan(
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  extra?: {
    readonly events?: ReadonlyArray<CompiledExtendedEventIR>;
    readonly workflows?: ReadonlyArray<CompiledExtendedWorkflowIR>;
  }
): CompiledExtendedAutomationPlan {
  const eventMap = new Map<string, CompiledEventIR | CompiledExtendedEventIR>();
  for (const ev of ir.events) {
    eventMap.set(ev.name, ev);
  }
  for (const ev of extra?.events ?? []) {
    eventMap.set(ev.name, ev);
  }

  const allWorkflows: ReadonlyArray<CompiledWorkflowIR | CompiledExtendedWorkflowIR> = [
    ...ir.workflows,
    ...(extra?.workflows ?? []),
  ];

  const workflows: CompiledExtendedRemoteWorkflowSpec[] = [];
  const skippedWorkflows: Array<{ readonly name: string; readonly reason: string }> = [];

  for (const wf of allWorkflows) {
    const trigRes = compileExtendedTriggerSpec({
      wf,
      event: eventMap.get(wf.event),
      ir,
      bindings,
    });
    if (!trigRes.ok) {
      skippedWorkflows.push({ name: wf.name, reason: trigRes.reason });
      continue;
    }
    const nodes = wf.steps.map((s, idx) => compileExtendedWorkflowStepNode(s, idx, ir, bindings));
    const graph = buildCompiledWorkflowGraph({ trigger: trigRes.trigger, nodes });
    const active = wf.active ?? true;
    workflows.push({
      name: wf.name,
      ...(wf.description ? { description: wf.description } : {}),
      active,
      trigger: trigRes.trigger,
      ...(trigRes.trigger.buttonWorkflowLink
        ? { buttonWorkflowLink: trigRes.trigger.buttonWorkflowLink }
        : {}),
      nodes,
      graph,
      hashInput: {
        name: wf.name,
        ...(wf.description ? { description: wf.description } : {}),
        trigger: { type: trigRes.trigger.type, config: trigRes.hashTriggerConfig },
        nodes,
      },
    });
  }

  return { workflows, skippedWorkflows };
}

function renderBoundEntityOrRefPart(
  label: string,
  idKind: string,
  resolvedId: string | undefined
): string {
  return resolvedId ? `${label} (${idKind}: ${resolvedId})` : label;
}

function renderBoundRoutinePromptPart(
  part: RoutinePromptPartIR,
  ir: CompiledDomainIR,
  bindings: DomainBindings
): string {
  switch (part.kind) {
    case 'text':
      return part.value;
    case 'table': {
      const entity = ir.entities.find((e) => e.name === part.entity);
      return renderBoundEntityOrRefPart(
        entity?.displayName ?? part.entity,
        'tableId',
        bindings.entities[part.entity]?.tableId
      );
    }
    case 'field': {
      const fieldMeta = findFieldMeta(ir, part.entity, part.field);
      return renderBoundEntityOrRefPart(
        fieldMeta?.displayName ?? part.field,
        'fieldId',
        bindings.entities[part.entity]?.fields[part.field]
      );
    }
    case 'view': {
      const viewId = bindings.entities[part.entity]?.views[part.viewName];
      return renderBoundEntityOrRefPart(
        viewId ? part.viewName : `${part.entity}.${part.viewName}`,
        'viewId',
        viewId
      );
    }
    case 'filter': {
      const filter = buildAutomationFilter({
        entityName: part.entity,
        predicates: part.predicates,
        conjunction: part.conjunction,
        ir,
        bindings,
      });
      return JSON.stringify(filter ?? { conjunction: part.conjunction ?? 'and', filterSet: [] });
    }
    case 'query': {
      const q = ir.queries.find((cand) => cand.name === part.queryName);
      const tableId = q ? bindings.entities[q.fromEntity]?.tableId : undefined;
      return tableId
        ? `query '${part.queryName}' on table ${tableId}`
        : `query '${part.queryName}'`;
    }
    case 'command': {
      const c = ir.commands.find((cand) => cand.name === part.commandName);
      const tableId = c ? bindings.entities[c.targetEntity]?.tableId : undefined;
      return tableId
        ? `command '${part.commandName}' on table ${tableId}`
        : `command '${part.commandName}'`;
    }
  }
}

export function emitAutomationPlan(
  ir: CompiledDomainIR,
  bindings: DomainBindings
): CompiledAutomationPlan {
  const eventMap = new Map(ir.events.map((e) => [e.name, e]));
  const workflows: CompiledRemoteWorkflowSpec[] = [];
  const skippedWorkflows: Array<{ readonly name: string; readonly reason: string }> = [];

  for (const wf of ir.workflows) {
    const trigRes = compileExtendedTriggerSpec({ wf, event: eventMap.get(wf.event), ir, bindings });
    if (!trigRes.ok) {
      skippedWorkflows.push({ name: wf.name, reason: trigRes.reason });
      continue;
    }
    const nodes = wf.steps.map((s, idx) => compileWorkflowStepNode(s, idx, ir, bindings));
    const active = wf.active ?? true;
    workflows.push({
      name: wf.name,
      ...(wf.description ? { description: wf.description } : {}),
      active,
      trigger: trigRes.trigger,
      ...(trigRes.trigger.buttonWorkflowLink
        ? { buttonWorkflowLink: trigRes.trigger.buttonWorkflowLink }
        : {}),
      ...(trigRes.trigger.requiresConnectionBinding
        ? { requiresConnectionBinding: trigRes.trigger.requiresConnectionBinding }
        : {}),
      nodes,
      hashInput: {
        name: wf.name,
        ...(wf.description ? { description: wf.description } : {}),
        trigger: { type: trigRes.trigger.type, config: trigRes.hashTriggerConfig },
        nodes,
      },
    });
  }

  const routines: CompiledRemoteRoutineSpec[] = ir.routines.map((r) => {
    let rrules = r.rrules;
    if ((!rrules || rrules.length === 0) && r.cron) {
      const compiled = compileCronToRrules(r.cron);
      if (!compiled.ok) throw new Error(`Routine '${r.name}': ${compiled.error}`);
      rrules = compiled.rrules;
    }
    const prompt = r.goalParts
      ? r.goalParts
          .map((part) => renderBoundRoutinePromptPart(part, ir, bindings))
          .join('')
          .trim()
      : r.goal;
    const timezone = r.timezone ?? 'UTC';
    const active = r.active ?? true;
    const hashTrigger = {
      type: 'schedule' as const,
      rrules: rrules ?? [],
      timezone,
      ...(r.starting ? { starting: r.starting } : {}),
      ...(r.ending ? { ending: r.ending } : {}),
    };
    return {
      name: r.name,
      active,
      config: {
        prompt,
        ...(r.model ? { model: r.model } : {}),
        ...(r.effort ? { effort: r.effort } : {}),
        ...(r.chatMode ? { chatMode: r.chatMode } : {}),
        trigger: hashTrigger,
      },
      hashInput: {
        name: r.name,
        prompt,
        ...(r.model ? { model: r.model } : {}),
        ...(r.effort ? { effort: r.effort } : {}),
        ...(r.chatMode ? { chatMode: r.chatMode } : {}),
        trigger: hashTrigger,
      },
    };
  });

  return { workflows, skippedWorkflows, routines };
}

const BLUEPRINT_TRIGGER_TYPE_MAP: Readonly<Record<string, string>> = {
  recordCreated: 'RecordCreated',
  recordUpdated: 'RecordUpdated',
  scheduledTime: 'ScheduledTime',
  buttonClick: 'ButtonClick',
  formSubmitted: 'FormSubmitted',
  webhook: 'Webhook',
  connectorEvent: 'ConnectorEvent',
  emailReceived: 'EmailReceived',
};

function mapBlueprintStepAction(
  step: WorkflowStepIR,
  bindings: DomainBindings
): { readonly type: string; readonly config: Record<string, unknown> } {
  if (step.kind === 'sendEmail') {
    return {
      type: 'SendEmail',
      config: { to: step.to, subject: step.subject, ...(step.body ? { body: step.body } : {}) },
    };
  }
  if (step.kind === 'createRecord' || step.kind === 'updateRecord') {
    const targetBinding = step.targetEntity ? bindings.entities[step.targetEntity] : undefined;
    const mappedFields = Object.fromEntries(
      Object.entries(step.fields ?? {}).map(([k, v]) => [targetBinding?.fields[k] ?? k, v])
    );
    return {
      type: step.kind === 'createRecord' ? 'CreateRecord' : 'UpdateRecord',
      config: {
        tableId: targetBinding?.tableId ?? step.targetEntity,
        fields: mappedFields,
      },
    };
  }
  if (step.kind === 'httpRequest') {
    return { type: 'HttpRequest', config: { url: step.url } };
  }
  return { type: 'Script', config: { code: step.script ?? '' } };
}

export function emitAutomationBlueprints(
  ir: CompiledDomainIR,
  bindings: DomainBindings
): AutomationBlueprints {
  const eventMap = new Map(ir.events.map((e) => [e.name, e]));

  const workflows: WorkflowBlueprint[] = ir.workflows.map((wf) => {
    const ev = eventMap.get(wf.event);
    const entityBinding = ev?.entity ? bindings.entities[ev.entity] : undefined;
    const triggerType =
      (ev?.triggerKind ? BLUEPRINT_TRIGGER_TYPE_MAP[ev.triggerKind] : undefined) ??
      'RecordMatchesConditions';

    const filterItems = (ev?.when ?? []).map((pred) => ({
      fieldId: entityBinding?.fields[pred.field] ?? pred.field,
      operator: pred.operator,
      value: pred.value,
    }));

    return {
      name: wf.name,
      trigger: {
        type: triggerType,
        config: {
          tableId: entityBinding?.tableId ?? ev?.entity,
          ...(filterItems.length > 0
            ? { filter: { conjunction: 'and', filterSet: filterItems } }
            : {}),
        },
      },
      actions: wf.steps.map((step) => mapBlueprintStepAction(step, bindings)),
    };
  });

  const routines: RoutineBlueprint[] = ir.routines.map((r) => ({
    name: r.name,
    trigger: {
      type: 'Schedule',
      config: { cron: r.cron ?? r.rrules?.join(';') ?? '' },
    },
    allowedQueries: r.reads,
    allowedCommands: r.commands,
    prompt: r.goal,
  }));

  return { workflows, routines };
}
