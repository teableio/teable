import { matchesFilterOperator } from './authz-eval';
import { isPlainRecord } from './primitives';
import type { DomainEmailSendOpts } from './email';
export type FilterOp =
  | 'is'
  | 'isNot'
  | 'contains'
  | 'doesNotContain'
  | 'isGreater'
  | 'isGreaterEqual'
  | 'isLess'
  | 'isLessEqual'
  | 'isAnyOf'
  | 'isNoneOf'
  | 'isEmpty'
  | 'isNotEmpty';

export type QueryPredicateIR = {
  readonly entity: string;
  readonly field: string;
  readonly relation?: string;
  readonly operator: FilterOp;
  readonly value?: unknown;
  readonly paramName?: string;
  readonly optional?: boolean;
};

export type WorkflowPipeName =
  | 'uppercase'
  | 'lowercase'
  | 'capitalize'
  | 'trim'
  | 'length'
  | 'toString'
  | 'jsonStringify'
  | 'encodeUrlComponent'
  | 'formatDate';

export type WorkflowDatePipeOptions = {
  readonly date?: string;
  readonly time?: string;
  readonly timeZone?: string;
};

export type WorkflowFactRefIR = {
  readonly _kind: 'WorkflowFactRef';
  readonly source: 'trigger' | 'actor' | 'step';
  readonly stepKey?: string;
  readonly entity?: string;
  readonly field?: string;
  readonly subPath?: string;
  readonly metaPath?: string;
  readonly isArrayItem?: boolean;
  readonly pipes?: ReadonlyArray<WorkflowPipeName>;
  readonly pipeOptions?: {
    readonly formatDate?: WorkflowDatePipeOptions;
  };
};

export type WorkflowTemplatePartIR =
  | { readonly kind: 'literal'; readonly value: string | number | boolean }
  | { readonly kind: 'fact'; readonly ref: WorkflowFactRefIR };

export type WorkflowTemplateIR = {
  readonly _kind: 'WorkflowTemplate';
  readonly parts: ReadonlyArray<WorkflowTemplatePartIR>;
};

export type WorkflowValueIR =
  | string
  | number
  | boolean
  | null
  | WorkflowFactRefIR
  | WorkflowTemplateIR;

export type WorkflowConditionClauseIR = {
  readonly left: WorkflowFactRefIR;
  readonly operator: FilterOp;
  readonly value?: WorkflowValueIR;
};

export type WorkflowElseIfStepBranchIR = {
  readonly when: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly match?: 'all' | 'any';
  readonly then: ReadonlyArray<WorkflowStepIR>;
  readonly name?: string;
  readonly description?: string;
};

export type WorkflowStepIR = {
  readonly kind:
    | 'sendEmail'
    | 'getRecords'
    | 'createRecord'
    | 'updateRecord'
    | 'httpRequest'
    | 'aiGenerate'
    | 'script'
    | 'condition'
    | 'repeat';
  readonly alias?: string;
  readonly name?: string;
  readonly description?: string;
  readonly loop?: WorkflowFactRefIR;
  readonly items?: WorkflowFactRefIR;
  readonly repeatBody?: ReadonlyArray<WorkflowStepIR>;
  readonly targetEntity?: string;
  readonly view?: string;
  readonly where?: ReadonlyArray<QueryPredicateIR>;
  readonly conjunction?: 'and' | 'or';
  readonly skip?: WorkflowValueIR;
  readonly take?: WorkflowValueIR;
  readonly recordId?: WorkflowValueIR;
  readonly fields?: Readonly<Record<string, WorkflowValueIR | null>>;
  readonly to?: WorkflowValueIR;
  readonly cc?: WorkflowValueIR;
  readonly bcc?: WorkflowValueIR;
  readonly sender?: WorkflowValueIR;
  readonly senderName?: WorkflowValueIR;
  readonly replyTo?: WorkflowValueIR;
  readonly subject?: WorkflowValueIR;
  readonly body?:
    | WorkflowValueIR
    | ReadonlyArray<{ readonly key: WorkflowValueIR; readonly value: WorkflowValueIR }>;
  readonly url?: WorkflowValueIR;
  readonly method?: string;
  readonly contentType?: string;
  readonly headers?: ReadonlyArray<{
    readonly key: WorkflowValueIR;
    readonly value: WorkflowValueIR;
  }>;
  readonly arrayKey?: WorkflowFactRefIR;
  readonly prompt?: WorkflowValueIR;
  readonly model?: string;
  readonly temperature?: number;
  readonly outputType?: 'string' | 'object';
  readonly script?: string;
  readonly dependencies?: ReadonlyArray<{ readonly name: string; readonly version: string }>;
  readonly match?: 'all' | 'any';
  readonly when?: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly then?: ReadonlyArray<WorkflowStepIR>;
  readonly elseIf?: ReadonlyArray<WorkflowElseIfStepBranchIR>;
  readonly else?: ReadonlyArray<WorkflowStepIR>;
};
export type WorkflowScriptRegistry = Readonly<
  Record<
    string,
    (
      input: Readonly<Record<string, unknown>>,
      output: { set: (name: string, value: unknown) => void }
    ) => Promise<unknown>
  >
>;

export async function runCompiledWorkflowScript(
  scripts: WorkflowScriptRegistry | undefined,
  step: WorkflowStepIR,
  input: Readonly<Record<string, unknown>>
) {
  const source = step.script ?? '';
  const run = scripts && Object.hasOwn(scripts, source) ? scripts[source] : undefined;
  if (!run)
    throw new Error(
      'Missing compiled Workflow script for step ' +
        (step.alias ?? step.name ?? 'script') +
        '. Generate the app runtime or provide workflowScripts to the engine.'
    );
  const output: Record<string, unknown> = Object.create(null);
  const data = await run(input, {
    set: (key, value) => {
      output[key] = value;
    },
  });
  return { data: data ?? output, output };
}

/** Record create/update reactions are owned by remote Automation unless a dispatch requires deletion. */
export function isAppReactiveTrigger(
  triggerKind: string | undefined,
  remoteBindings: boolean,
  dispatches?: ReadonlyArray<{ readonly commandKind: string }>
) {
  if (triggerKind === 'domainEvent') return true;
  const isRecordTrigger =
    triggerKind === 'recordCreated' ||
    triggerKind === 'recordUpdated' ||
    triggerKind === 'recordMatches';
  return (
    isRecordTrigger &&
    (!remoteBindings || Boolean(dispatches?.some((d) => d.commandKind === 'delete')))
  );
}

export function isWorkflowFactRef(value: unknown): value is WorkflowFactRefIR {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'WorkflowFactRef'
  );
}

export function isWorkflowTemplate(value: unknown): value is WorkflowTemplateIR {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'WorkflowTemplate'
  );
}
export type WorkflowEvalState = {
  readonly triggerRecord: Readonly<Record<string, unknown>>;
  readonly actor: {
    readonly userId: string;
    readonly email?: string | null;
    readonly profile?: Readonly<Record<string, unknown>>;
  };
  readonly stepOutputs: Map<string, Readonly<Record<string, unknown>>>;
  readonly repeatItem?: Readonly<Record<string, unknown>>;
  readonly repeatIndex?: number;
  readonly actions: WorkflowStepIR['kind'][];
};
export function applyWorkflowPipe(value: unknown, pipe: WorkflowPipeName): unknown {
  const str = value === null || value === undefined ? '' : String(value);
  switch (pipe) {
    case 'uppercase':
      return str.toUpperCase();
    case 'lowercase':
      return str.toLowerCase();
    case 'capitalize':
      return str.length > 0 ? str.charAt(0).toUpperCase() + str.slice(1) : '';
    case 'trim':
      return str.trim();
    case 'length':
      return Array.isArray(value) ? value.length : str.length;
    case 'toString':
      return str;
    case 'jsonStringify':
      return JSON.stringify(value);
    case 'encodeUrlComponent':
      return encodeURIComponent(str);
    case 'formatDate':
      return str;
  }
}

function resolveTriggerFactRef(
  ref: WorkflowFactRefIR,
  triggerRecord: Readonly<Record<string, unknown>>
): unknown {
  if (ref.field) return triggerRecord[ref.field];
  if (ref.metaPath === '$.record.id') return triggerRecord.id;
  if (ref.metaPath?.startsWith('$.record.')) {
    return triggerRecord[ref.metaPath.slice('$.record.'.length)];
  }
  if (ref.metaPath?.startsWith('$.')) {
    return triggerRecord[ref.metaPath.slice(2)];
  }
  return undefined;
}

function resolveActorFactRef(ref: WorkflowFactRefIR, actor: WorkflowEvalState['actor']): unknown {
  if (ref.metaPath === '$.user.id' || ref.metaPath === '$.actor.userId') return actor.userId;
  if (ref.metaPath === '$.user.email' || ref.metaPath === '$.actor.email') return actor.email ?? '';
  return actor.profile?.name ?? actor.userId;
}

function resolveStepFactRef(ref: WorkflowFactRefIR, state: WorkflowEvalState): unknown {
  if (ref.isArrayItem && state.repeatItem) {
    return ref.field ? state.repeatItem[ref.field] : state.repeatItem;
  }
  if (!ref.stepKey) return undefined;
  const out = state.stepOutputs.get(ref.stepKey);
  if (!out) return undefined;
  if (ref.field) {
    if (ref.field === 'records' && 'records' in out) return out.records;
    if (ref.field === 'count' && 'count' in out) return out.count;
    if (isPlainRecord(out.fields) && ref.field in out.fields) return out.fields[ref.field];
    return out[ref.field];
  }
  if (ref.metaPath === '$') {
    if ('text' in out) return out.text;
    if ('output' in out && 'data' in out) return out.data;
    return out;
  }
  if (ref.metaPath === '$.index') return state.repeatIndex;
  if (ref.metaPath === '$.records.length') return out.count;
  if (ref.metaPath?.startsWith('$.')) return out[ref.metaPath.slice(2)];
  return out;
}

export function resolveWorkflowFactRef(ref: WorkflowFactRefIR, state: WorkflowEvalState): unknown {
  let raw: unknown;
  if (ref.source === 'trigger') raw = resolveTriggerFactRef(ref, state.triggerRecord);
  else if (ref.source === 'actor') raw = resolveActorFactRef(ref, state.actor);
  else if (ref.source === 'step') raw = resolveStepFactRef(ref, state);

  if (ref.subPath && isPlainRecord(raw)) {
    raw = raw[ref.subPath];
  }
  for (const pipe of ref.pipes ?? []) {
    raw = applyWorkflowPipe(raw, pipe);
  }
  return raw;
}

export function resolveWorkflowValue(val: unknown, state: WorkflowEvalState): unknown {
  if (val === undefined || val === null) return val;
  if (isWorkflowFactRef(val)) return resolveWorkflowFactRef(val, state);
  if (isWorkflowTemplate(val)) {
    return val.parts
      .map((part) => {
        if (part.kind === 'literal') return String(part.value);
        const resolved = resolveWorkflowFactRef(part.ref, state);
        return resolved === undefined || resolved === null ? '' : String(resolved);
      })
      .join('');
  }
  return val;
}

export function evaluateWorkflowConditions(
  clauses: ReadonlyArray<WorkflowConditionClauseIR>,
  match: 'all' | 'any' = 'all',
  state: WorkflowEvalState
): boolean {
  const check = (clause: WorkflowConditionClauseIR) => {
    const left = resolveWorkflowFactRef(clause.left, state);
    const right = resolveWorkflowValue(clause.value, state);
    return matchesFilterOperator(left, clause.operator, right);
  };
  return match === 'any' ? clauses.some(check) : clauses.every(check);
}

export function resolveWorkflowKeyValueMap(
  entries:
    | ReadonlyArray<{ readonly key: WorkflowValueIR; readonly value: WorkflowValueIR }>
    | undefined,
  state: WorkflowEvalState
): Record<string, string> | undefined {
  if (!entries || entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of entries) {
    out[String(resolveWorkflowValue(entry.key, state) ?? '')] = String(
      resolveWorkflowValue(entry.value, state) ?? ''
    );
  }
  return out;
}

export function resolveWorkflowBody(
  rawBody: WorkflowStepIR['body'],
  state: WorkflowEvalState
): unknown {
  if (Array.isArray(rawBody)) {
    const out: Record<string, unknown> = {};
    for (const entry of rawBody) {
      out[String(resolveWorkflowValue(entry.key, state) ?? '')] = resolveWorkflowValue(
        entry.value,
        state
      );
    }
    return out;
  }
  return resolveWorkflowValue(rawBody, state);
}
export function workflowEmailOptions(
  step: WorkflowStepIR,
  state: WorkflowEvalState
): DomainEmailSendOpts {
  const recipients = (value: unknown) =>
    Array.isArray(value) ? value.map(String) : String(value ?? '');
  const resolve = (value: unknown) => resolveWorkflowValue(value, state);
  return {
    to: recipients(resolve(step.to)),
    ...(step.cc ? { cc: recipients(resolve(step.cc)) } : {}),
    ...(step.bcc ? { bcc: recipients(resolve(step.bcc)) } : {}),
    ...(step.replyTo ? { replyTo: String(resolve(step.replyTo) ?? '') } : {}),
    ...(step.sender ? { from: String(resolve(step.sender) ?? '') } : {}),
    subject: String(resolve(step.subject) ?? ''),
    body: String(resolveWorkflowBody(step.body, state) ?? ''),
  };
}
