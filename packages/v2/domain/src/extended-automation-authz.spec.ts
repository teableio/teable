import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  compileRowFilterToIFilterSet,
  emitExtendedAuthorityPlan,
  type ExtendedAuthorityBindings,
} from './adapters/authority';
import {
  buildButtonWorkflowOptionsPatch,
  emitExtendedAutomationPlan,
  substituteWorkflowFactPlaceholders,
} from './adapters/automation';
import { primary, user } from './core/annotations';
import {
  ExtendedAuthority,
  and,
  captureDeferredAuthorityRole,
  materializeDeferredAuthorityRole,
  or,
  type AuthorityDashboardRefLike,
  type AuthorityFolderRefLike,
} from './core/authority-dsl';
import { compileDomainSync } from './core/compiler';
import { Auth, Entity, Event, Model, Query, Routine, Workflow, view } from './core/dsl';
import { createCachedDomainTypechecker } from './typecheck';
import type { DomainBindings } from './core/types';
import {
  ExtendedEvent,
  ExtendedWorkflow,
  buttonClick,
  connectorEvent,
  elseIf,
  emailReceived,
  formSubmitted,
  webhook,
} from './core/workflow-dsl';

function makeTestDomain() {
  const Deal = Entity(
    'Deal',
    {
      title: Schema.NonEmptyString.pipe(primary),
      stage: Schema.Literals(['Lead', 'Qualified', 'Proposal', 'Won', 'Lost']),
      amount: Schema.Number,
      region: Schema.String,
      notes: Schema.optional(Schema.String),
      owner: Schema.String.pipe(user()),
      watchers: Schema.Array(Schema.String).pipe(user(true)),
      approveBtn: Schema.optional(Schema.String),
    },
    {
      views: {
        Grid: view.grid(),
        Board: view.kanban('stage'),
        IntakeForm: view.form(),
      },
    }
  );

  const Task = Entity('Task', {
    title: Schema.NonEmptyString.pipe(primary),
    assigneeEmail: Schema.String,
    status: Schema.Literals(['Todo', 'Done']),
    priority: Schema.Number,
  });

  const model = Model('SalesOps', { entities: [Deal, Task] });
  const ir = compileDomainSync(model);

  const bindings: ExtendedAuthorityBindings = {
    modelName: 'SalesOps',
    entities: {
      Deal: {
        tableId: 'tblDeal000000000001',
        primaryFieldId: 'fldDealTitle0000001',
        writeMode: 'open',
        fields: {
          title: 'fldDealTitle0000001',
          stage: 'fldDealStage0000002',
          amount: 'fldDealAmount000003',
          region: 'fldDealRegion000004',
          notes: 'fldDealNotes0000005',
          owner: 'fldDealOwner0000006',
          watchers: 'fldDealWatch0000007',
          approveBtn: 'fldDealApproveBtn08',
        },
        fieldMeta: {},
        views: {
          Grid: 'viwDealGrid00000001',
          Board: 'viwDealBoard0000002',
          IntakeForm: 'viwDealForm00000003',
        },
      },
      Task: {
        tableId: 'tblTask000000000002',
        primaryFieldId: 'fldTaskTitle0000001',
        writeMode: 'open',
        fields: {
          title: 'fldTaskTitle0000001',
          assigneeEmail: 'fldTaskEmail0000002',
          status: 'fldTaskStatus000003',
          priority: 'fldTaskPrio00000004',
        },
        fieldMeta: {},
        views: {
          All: 'viwTaskAll000000001',
        },
      },
    },
    queries: {},
    workflows: {
      ApproveDealWorkflow: 'wflApprove000000001',
      EscalationWorkflow: 'wflEscalate00000002',
    },
    routines: {
      NightlySweep: 'rouNightly000000001',
    },
    folders: {
      SalesFolder: 'fldNodeSales0000001',
      OpsFolder: 'fldNodeOps000000002',
    },
    dashboards: {
      ExecutiveDashboard: 'dshExec000000000001',
      PipelineDashboard: 'dshPipe000000000002',
    },
    departments: {
      SalesAPAC: 'depApac000000000001',
      EnterpriseSales: 'depEnt0000000000002',
    },
  };

  const automationBindings: DomainBindings = {
    modelName: bindings.modelName,
    entities: bindings.entities,
    queries: bindings.queries,
    workflows: bindings.workflows,
    routines: bindings.routines,
  };

  return { Deal, Task, ir, bindings, automationBindings };
}

describe('Extended Workflow Triggers', () => {
  it('compiles buttonClick trigger with buttonWorkflowLink and options.workflow patch', () => {
    const { Deal, ir, automationBindings } = makeTestDomain();

    const onApproveClick = buttonClick('OnApproveClick', Deal, Deal.f.approveBtn, {
      filter: (f) => f.stage.eq('Proposal'),
    });
    const wf = ExtendedWorkflow.on(
      'ApproveDealWorkflow',
      onApproveClick,
      (ctx) =>
        Effect.gen(function* () {
          yield* ctx.updateRecord(Deal, { stage: 'Won' });
        }),
      { active: true, description: 'Approve deal on button click' }
    );

    const plan = emitExtendedAutomationPlan(ir, automationBindings, {
      events: [onApproveClick.toIR()],
      workflows: [wf.toIR()],
    });

    expect(plan.skippedWorkflows).toEqual([]);
    expect(plan.workflows).toHaveLength(1);

    const compiled = plan.workflows[0]!;
    expect(compiled.trigger.type).toBe('buttonClick');
    expect(compiled.trigger.config).toEqual({
      tableId: 'tblDeal000000000001',
      watchFieldIds: ['fldDealApproveBtn08'],
      filter: {
        conjunction: 'and',
        filterSet: [{ fieldId: 'fldDealStage0000002', operator: 'is', value: 'Proposal' }],
      },
    });
    expect(compiled.buttonWorkflowLink).toEqual({
      entity: 'Deal',
      tableId: 'tblDeal000000000001',
      buttonField: 'approveBtn',
      fieldId: 'fldDealApproveBtn08',
      workflowName: 'ApproveDealWorkflow',
      isActive: true,
      optionsPatchTemplate: {
        workflow: {
          name: 'ApproveDealWorkflow',
          isActive: true,
        },
      },
    });

    const patch = buildButtonWorkflowOptionsPatch(
      compiled.buttonWorkflowLink!,
      'wflApprove000000001'
    );
    expect(patch).toEqual({
      workflow: {
        id: 'wflApprove000000001',
        name: 'ApproveDealWorkflow',
        isActive: true,
      },
    });

    const deactivatedPatch = buildButtonWorkflowOptionsPatch(
      compiled.buttonWorkflowLink!,
      'wflApprove000000001',
      false
    );
    expect(deactivatedPatch.workflow.isActive).toBe(false);
  });

  it('compiles formSubmitted, webhook, connectorEvent, and emailReceived triggers to OpenAPI schemas', () => {
    const { Deal, ir, automationBindings } = makeTestDomain();

    const onForm = formSubmitted('DealIntakeSubmitted', Deal, 'IntakeForm');
    const EventIdSchema = Schema.String.pipe(Schema.brand('EventId'));
    const onWebhookWithSecret = webhook('StripeWebhook', {
      secret: 'whsec_test_placeholder',
      payloadSchema: Schema.Struct({
        eventId: EventIdSchema,
        amount: Schema.Number,
      }),
      response: {
        mode: 'custom',
        statusCode: 200,
        contentType: 'application/json',
        body: '{"ok":true}',
      },
    });
    const onWebhookOpen = ExtendedEvent.webhook('PublicPing');
    const onGitHub = connectorEvent('GitHubIssueOpened', {
      toolkit: 'github',
      eventType: 'GITHUB_ISSUE_ADDED_EVENT',
      alias: 'gh_bot',
      filter: { repo: 'teableio/teable', label: 'bug' },
    });
    const onEmailFilterOnly = emailReceived('SupportInboxFilter', {
      filter: { from: 'vip@acme.com', subjectContains: '[Urgent]', mailbox: 'Support' },
    });
    const onEmailImap = emailReceived('SupportInboxImap', {
      filter: { subjectContains: '[Invoice]' },
      connection: {
        connectionType: 'imap',
        host: 'imap.example.com',
        port: 993,
        secure: true,
        user: 'billing@example.com',
        password: { type: 'secret', alias: 'imap_billing_pw' },
        mailbox: 'INBOX',
        pollIntervalMinutes: 5,
      },
    });

    const events = [
      onForm.toIR(),
      onWebhookWithSecret.toIR(),
      onWebhookOpen.toIR(),
      onGitHub.toIR(),
      onEmailFilterOnly.toIR(),
      onEmailImap.toIR(),
    ];

    expect(onWebhookWithSecret.toIR().payload).toEqual([
      { name: 'eventId', type: 'string', optional: false, idBrand: 'EventId' },
      { name: 'amount', type: 'number', optional: false },
    ]);

    const workflows = [
      ExtendedWorkflow.on('WfForm', onForm, (ctx) =>
        ctx.sendEmail({ to: 'ops@acme.com', subject: ctx.trigger.title })
      ).toIR(),
      ExtendedWorkflow.on('WfWebhookSecret', onWebhookWithSecret, (ctx) =>
        ctx.script('return true;')
      ).toIR(),
      ExtendedWorkflow.on('WfWebhookOpen', onWebhookOpen, (ctx) =>
        ctx.script('return true;')
      ).toIR(),
      ExtendedWorkflow.on('WfConnector', onGitHub, (ctx) =>
        ctx.sendEmail({ to: 'eng@acme.com', subject: 'New issue' })
      ).toIR(),
      ExtendedWorkflow.on('WfEmailFilter', onEmailFilterOnly, (ctx) =>
        ctx.script('return true;')
      ).toIR(),
      ExtendedWorkflow.on('WfEmailImap', onEmailImap, (ctx) => ctx.script('return true;')).toIR(),
    ];

    const plan = emitExtendedAutomationPlan(ir, automationBindings, { events, workflows });
    expect(plan.skippedWorkflows).toEqual([]);
    expect(plan.workflows).toHaveLength(6);

    const byName = new Map(plan.workflows.map((w) => [w.name, w]));

    expect(byName.get('WfForm')!.trigger).toEqual({
      type: 'formSubmitted',
      config: {
        tableId: 'tblDeal000000000001',
        formId: 'viwDealForm00000003',
      },
    });

    expect(byName.get('WfWebhookSecret')!.trigger).toEqual({
      type: 'webhook',
      config: {
        authorization: { type: 'bearer', secret: 'whsec_test_placeholder' },
        response: {
          mode: 'custom',
          statusCode: 200,
          contentType: 'application/json',
          body: '{"ok":true}',
        },
      },
    });
    expect(JSON.stringify(byName.get('WfWebhookSecret')!.hashInput)).not.toContain(
      'whsec_test_placeholder'
    );

    expect(byName.get('WfWebhookOpen')!.trigger).toEqual({
      type: 'webhook',
      config: {
        authorization: { type: 'none' },
      },
    });

    expect(byName.get('WfConnector')!.trigger).toEqual({
      type: 'connectorEvent',
      config: {
        toolkit: 'github',
        eventType: 'GITHUB_ISSUE_ADDED_EVENT',
        alias: 'gh_bot',
        eventConfig: { repo: 'teableio/teable', label: 'bug' },
      },
    });

    expect(byName.get('WfEmailFilter')!.trigger).toEqual({
      type: 'emailReceived',
      requiresConnectionBinding: true,
      config: {
        connectionType: 'imap',
        mailbox: 'Support',
        pollIntervalMinutes: 10,
        filter: { from: 'vip@acme.com', subjectContains: '[Urgent]', mailbox: 'Support' },
      },
    });

    expect(byName.get('WfEmailImap')!.trigger).toEqual({
      type: 'emailReceived',
      config: {
        connectionType: 'imap',
        host: 'imap.example.com',
        port: 993,
        secure: true,
        user: 'billing@example.com',
        password: { type: 'secret', alias: 'imap_billing_pw' },
        mailbox: 'INBOX',
        pollIntervalMinutes: 5,
        filter: { subjectContains: '[Invoice]' },
      },
    });
  });
});

describe('Extended Workflow Logic (repeat & elseIf)', () => {
  it('compiles repeat(itemsFact, body) into logic repeat node with nested body nodes, repeatEnd control, and edges', () => {
    const { Deal, Task, ir, automationBindings } = makeTestDomain();
    const triggerEvent = ExtendedEvent.buttonClick('RunTaskBatch', Deal, 'approveBtn');

    const wf = ExtendedWorkflow.on('NotifyOpenTasks', triggerEvent, (ctx) =>
      Effect.gen(function* () {
        const openTasks = yield* ctx.getRecords('openTasks', Task, {
          where: (f) => f.status.eq('Todo'),
        });

        yield* ctx.repeat(
          openTasks,
          (itemCtx) =>
            Effect.gen(function* () {
              yield* itemCtx.sendEmail({
                alias: 'notifyItem',
                to: itemCtx.item.assigneeEmail,
                subject: itemCtx.tpl`Task #${itemCtx.index}: ${itemCtx.item.title}`,
              });
              yield* itemCtx.updateRecord(
                Task,
                itemCtx.item.id,
                { status: 'Done' },
                { alias: 'closeItem' }
              );
            }),
          { alias: 'taskLoop', name: 'For each open task' }
        );

        yield* ctx.script({ alias: 'finish', code: 'return "done";' });
      })
    );

    const plan = emitExtendedAutomationPlan(ir, automationBindings, {
      events: [triggerEvent.toIR()],
      workflows: [wf.toIR()],
    });

    const compiled = plan.workflows[0]!;
    expect(compiled.nodes).toHaveLength(3);

    const repeatNode = compiled.nodes[1];
    if (!repeatNode || repeatNode.kind !== 'repeat') {
      throw new Error('Expected repeat node at nodes[1]');
    }
    expect(repeatNode.kind).toBe('repeat');
    expect(repeatNode.category).toBe('logic');
    expect(repeatNode.type).toBe('repeat');
    expect(repeatNode.openapiType).toBe('Repeat');
    expect(repeatNode.name).toBe('For each open task');
    expect(repeatNode.config).toEqual({
      fact: {
        resolvable: true,
        type: 'fact',
        fact: '__teable_fact__:openTasks',
        path: '$.records',
      },
    });

    expect(repeatNode.bodyNodes).toHaveLength(2);
    expect(repeatNode.bodyNodes[0]).toMatchObject({
      kind: 'action',
      category: 'action',
      stepKey: 'notifyItem',
      type: 'sendEmail',
      config: {
        to: {
          resolvable: true,
          type: 'fact',
          fact: '__teable_fact__:taskLoop',
          path: '$.item.fields.fldTaskEmail0000002',
        },
      },
    });
    expect(repeatNode.bodyNodes[1]).toMatchObject({
      kind: 'action',
      category: 'action',
      stepKey: 'closeItem',
      type: 'updateRecord',
      config: {
        tableId: 'tblTask000000000002',
        recordId: {
          resolvable: true,
          type: 'fact',
          fact: '__teable_fact__:taskLoop',
          path: '$.item.id',
        },
        fields: {
          fldTaskStatus000003: { resolvable: true, type: 'literal', value: 'Done' },
        },
      },
    });

    expect(repeatNode.endControl).toEqual({
      category: 'control',
      type: 'repeatEnd',
      stepKey: 'taskLoop_end',
      config: { sourceNodeId: '__teable_fact__:taskLoop' },
    });

    expect(repeatNode.edges).toEqual([
      { source: 'taskLoop', target: 'notifyItem' },
      { source: 'notifyItem', target: 'closeItem' },
      { source: 'closeItem', target: 'taskLoop_end' },
    ]);

    expect(compiled.graph.edges).toEqual([
      { source: 'trigger', target: 'openTasks' },
      { source: 'openTasks', target: 'taskLoop' },
      { source: 'taskLoop', target: 'notifyItem' },
      { source: 'notifyItem', target: 'closeItem' },
      { source: 'closeItem', target: 'taskLoop_end' },
      { source: 'taskLoop_end', target: 'finish' },
    ]);

    const resolvedConfig = substituteWorkflowFactPlaceholders(repeatNode.config, {
      openTasks: 'wfn_get_1',
    });
    expect(resolvedConfig.fact).toMatchObject({ fact: 'wfn_get_1', path: '$.records' });
  });

  it('compiles empty repeat loops and generic fact repeat items cleanly', () => {
    const { ir, automationBindings } = makeTestDomain();
    const hook = webhook('BatchWebhook', {
      payloadSchema: Schema.Struct({
        items: Schema.Array(Schema.Unknown),
        emptyList: Schema.Array(Schema.Unknown),
      }),
    });

    const wf = ExtendedWorkflow.on('GenericRepeat', hook, (ctx) =>
      Effect.gen(function* () {
        yield* ctx.repeat(
          ctx.trigger.items,
          (itemCtx) =>
            itemCtx.httpRequest({
              alias: 'postItem',
              url: itemCtx.tpl`https://hooks.example.com/${itemCtx.item.id}`,
            }),
          { alias: 'hookLoop' }
        );
        yield* ctx.repeat(ctx.trigger.emptyList, () => Effect.void, {
          alias: 'emptyLoop',
        });
      })
    );

    const plan = emitExtendedAutomationPlan(ir, automationBindings, {
      events: [hook.toIR()],
      workflows: [wf.toIR()],
    });
    const compiled = plan.workflows[0]!;
    const hookLoop = compiled.nodes[0];
    const emptyLoop = compiled.nodes[1];
    if (!hookLoop || hookLoop.kind !== 'repeat' || !emptyLoop || emptyLoop.kind !== 'repeat') {
      throw new Error('Expected repeat nodes');
    }

    expect(hookLoop.config.fact).toMatchObject({
      fact: '__teable_fact__:trigger',
      path: '$.items',
    });
    expect(hookLoop.bodyNodes[0]).toMatchObject({
      stepKey: 'postItem',
      config: {
        url: {
          resolvable: true,
          type: 'array',
          nodes: [
            { resolvable: true, type: 'literal', value: 'https://hooks.example.com/' },
            { resolvable: true, type: 'fact', fact: '__teable_fact__:hookLoop', path: '$.item.id' },
          ],
        },
      },
    });
    expect(emptyLoop.edges).toEqual([{ source: 'emptyLoop', target: 'emptyLoop_end' }]);
  });

  it('compiles multi-branch elseIf chains (both opts.elseIf and fluent ifWhen) into nested binary condition graphs', () => {
    const { Deal, ir, automationBindings } = makeTestDomain();
    const ev = buttonClick('ScoreDeal', Deal, 'approveBtn');

    const wfOptsStyle = ExtendedWorkflow.on('TierRouterOpts', ev, (ctx) =>
      ctx.when(ctx.trigger.amount.gte(100000), {
        name: 'EnterpriseTier',
        then: ctx.sendEmail({ alias: 'sendEnt', to: 'vp@acme.com', subject: 'Enterprise' }),
        elseIf: [
          elseIf(
            ctx.trigger.amount.gte(20000),
            ctx.sendEmail({ alias: 'sendMid', to: 'mgr@acme.com', subject: 'MidMarket' }),
            { name: 'MidTier' }
          ),
          elseIf(
            ctx.trigger.amount.gte(5000),
            ctx.sendEmail({ alias: 'sendSmb', to: 'rep@acme.com', subject: 'SMB' }),
            { name: 'SmbTier' }
          ),
        ],
        else: ctx.sendEmail({ alias: 'sendSelf', to: 'ops@acme.com', subject: 'SelfServe' }),
      })
    );

    const wfFluentStyle = ExtendedWorkflow.on('TierRouterFluent', ev, (ctx) =>
      ctx
        .ifWhen(
          ctx.trigger.stage.eq('Won'),
          ctx.sendEmail({ alias: 'wonMail', to: 'a@acme.com', subject: 'Won' }),
          { name: 'IsWon' }
        )
        .elseIf(
          ctx.trigger.stage.eq('Lost'),
          ctx.sendEmail({ alias: 'lostMail', to: 'b@acme.com', subject: 'Lost' }),
          { name: 'IsLost' }
        )
        .else(ctx.sendEmail({ alias: 'otherMail', to: 'c@acme.com', subject: 'Other' }))
    );

    const plan = emitExtendedAutomationPlan(ir, automationBindings, {
      events: [ev.toIR()],
      workflows: [wfOptsStyle.toIR(), wfFluentStyle.toIR()],
    });

    const optsWf = plan.workflows[0]!;
    const rootCond = optsWf.nodes[0];
    if (!rootCond || rootCond.kind !== 'condition') throw new Error('Expected condition node');
    expect(rootCond.kind).toBe('condition');
    expect(rootCond.category).toBe('logic');
    expect(rootCond.name).toBe('EnterpriseTier');
    expect(rootCond.thenNodes).toHaveLength(1);
    expect(rootCond.thenNodes[0]!.stepKey).toBe('sendEnt');

    expect(rootCond.elseNodes).toHaveLength(1);
    const midCond = rootCond.elseNodes[0];
    if (!midCond || midCond.kind !== 'condition') throw new Error('Expected condition node');
    expect(midCond.kind).toBe('condition');
    expect(midCond.name).toBe('MidTier');
    expect(midCond.thenNodes[0]!.stepKey).toBe('sendMid');

    const smbCond = midCond.elseNodes[0];
    if (!smbCond || smbCond.kind !== 'condition') throw new Error('Expected condition node');
    expect(smbCond.kind).toBe('condition');
    expect(smbCond.name).toBe('SmbTier');
    expect(smbCond.thenNodes[0]!.stepKey).toBe('sendSmb');
    expect(smbCond.elseNodes[0]!.stepKey).toBe('sendSelf');

    const fluentWf = plan.workflows[1]!;
    const wonCond = fluentWf.nodes[0];
    if (!wonCond || wonCond.kind !== 'condition') throw new Error('Expected condition node');
    expect(wonCond.name).toBe('IsWon');
    expect(wonCond.thenNodes[0]!.stepKey).toBe('wonMail');
    const lostCond = wonCond.elseNodes[0];
    if (!lostCond || lostCond.kind !== 'condition') throw new Error('Expected condition node');
    expect(lostCond.name).toBe('IsLost');
    expect(lostCond.thenNodes[0]!.stepKey).toBe('lostMail');
    expect(lostCond.elseNodes[0]!.stepKey).toBe('otherMail');
    expect(fluentWf.graph.edges).toContainEqual({
      source: wonCond.stepKey,
      target: `${wonCond.stepKey}_true`,
    });
    expect(fluentWf.graph.edges).toContainEqual({
      source: `${wonCond.stepKey}_false`,
      target: lostCond.stepKey,
    });
    expect(fluentWf.graph.edges).toContainEqual({
      source: `${lostCond.stepKey}_end`,
      target: `${wonCond.stepKey}_end`,
    });
  });
});

describe('Lazy Authority Node References (TDZ-safe)', () => {
  it('traces roles declared BEFORE workflows, routines, folders, and dashboards without TDZ ReferenceError', () => {
    const { Deal } = makeTestDomain();

    // Role is declared FIRST in this block scope — before ALL referenced constants.
    // Eager tracing would throw `ReferenceError: Cannot access '...' before initialization`.
    const SalesRole = ExtendedAuthority.role('SalesRep', {
      description: 'Declared before downstream resources',
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, { access: 'editor' });
          // Both lazy thunks AND direct refs inside the deferred run handler work with zero TDZ!
          yield* ctx.allowNode(() => LaterWorkflow);
          yield* ctx.allowNode(() => LaterRoutine);
          yield* ctx.allowNode(() => LaterFolder);
          yield* ctx.allowNode(() => LaterDashboard);
          yield* ctx.denyNode(LaterDirectWorkflow);
          yield* ctx.allowNode(() => 'app');
        }),
    });

    // Resources declared AFTER SalesRole (TDZ zone above this point)
    const LaterEvent = buttonClick('LaterClick', Deal, 'approveBtn');
    const LaterCoreEvent = Event.recordCreated('DealCreatedForEscalation', Deal);
    const LaterWorkflow = ExtendedWorkflow.on('ApproveDealWorkflow', LaterEvent, []);
    const LaterDirectWorkflow = Workflow.on('EscalationWorkflow', LaterCoreEvent, []);
    const LaterRoutine = Routine.schedule('NightlySweep', {
      cron: '0 2 * * *',
      goal: 'Sweep stale deals',
    });
    const LaterFolder: AuthorityFolderRefLike = { _kind: 'Folder', name: 'SalesFolder' };
    const LaterDashboard: AuthorityDashboardRefLike = {
      _kind: 'Dashboard',
      name: 'ExecutiveDashboard',
    };

    const roleIR = SalesRole.toIR();
    expect(roleIR.traceError).toBeUndefined();
    expect(roleIR.nodes).toEqual([
      { nodeType: 'workflow', targetName: 'ApproveDealWorkflow' },
      { nodeType: 'routine', targetName: 'NightlySweep' },
      { nodeType: 'folder', targetName: 'SalesFolder' },
      { nodeType: 'dashboard', targetName: 'ExecutiveDashboard' },
      { nodeType: 'workflow', targetName: 'EscalationWorkflow', enabled: false },
      { nodeType: 'app' },
    ]);
    expect(SalesRole.nodes).toEqual(roleIR.nodes);
  });

  it('supports two-stage captureDeferredAuthorityRole + materializeDeferredAuthorityRole and reports thunk errors', () => {
    // Capture BEFORE LaterFolder is initialized — thunks are NOT called during capture!
    const captured = captureDeferredAuthorityRole((ctx) =>
      Effect.gen(function* () {
        yield* ctx.allowNode(() => LaterFolder);
        yield* ctx.denyNode(() => LaterDashboard);
      })
    );

    const LaterFolder: AuthorityFolderRefLike = { _kind: 'Folder', name: 'OpsFolder' };
    const LaterDashboard: AuthorityDashboardRefLike = {
      _kind: 'Dashboard',
      name: 'PipelineDashboard',
    };

    const materialized = materializeDeferredAuthorityRole(captured);
    expect(materialized.error).toBeUndefined();
    expect(materialized.nodes).toEqual([
      { nodeType: 'folder', targetName: 'OpsFolder' },
      { nodeType: 'dashboard', targetName: 'PipelineDashboard', enabled: false },
    ]);

    const brokenRole = ExtendedAuthority.role('Broken', {
      run: (ctx) =>
        ctx.allowNode(() => {
          throw new Error('target missing');
        }),
    });
    expect(brokenRole.toIR().traceError).toContain('target missing');
  });
});

describe('Rich EE Authority Matrix (views, general rowFilter IFilterSet, departments, Folder/Dashboard nodes)', () => {
  it('compiles enabledViewIds, complex nested IFilterSet recordFilter with Me token, departments, and Folder/Dashboard nodes', () => {
    const { Deal, Task, ir, bindings } = makeTestDomain();

    const SalesFolder: AuthorityFolderRefLike = { _kind: 'Folder', name: 'SalesFolder' };
    const ExecDashboard: AuthorityDashboardRefLike = {
      _kind: 'Dashboard',
      name: 'ExecutiveDashboard',
    };
    const ApproveEvent = buttonClick('ApproveClick', Deal, 'approveBtn');
    const ApproveWf = ExtendedWorkflow.on('ApproveDealWorkflow', ApproveEvent, []);
    const SweepRoutine = Routine.schedule('NightlySweep', {
      cron: '0 3 * * *',
      goal: 'Nightly check',
    });

    const SalesRep = ExtendedAuthority.role('SalesRep', {
      description: 'Regional sales representative',
      users: ['usr_alice', 'usr_alice'],
      departments: ['SalesAPAC', 'depRaw0000000000003', 'SalesAPAC'],
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'editor',
            deny: ['record|delete'],
            views: ['Grid', 'Board', 'viwDirectCustom0001'],
            fields: { amount: 'read-only' },
            rowFilter: (f, { me, and: allOf, or: anyOf }) =>
              anyOf(
                f.owner.eq(me),
                f.watchers.eq(me),
                allOf(
                  f.region.eq('APAC'),
                  f.stage.neq('Lost'),
                  f.amount.gt(1000),
                  f.amount.gte(5000),
                  f.amount.lt(500000),
                  f.amount.lte(400000),
                  f.title.contains('Enterprise'),
                  f.title.doesNotContain('Test'),
                  f.notes.isNotEmpty()
                )
              ),
          });
          yield* ctx.grant(Task, {
            access: 'viewer',
            views: [],
            rowFilter: (f) => f.title.isEmpty(),
          });
          yield* ctx.allowNode(() => ApproveWf);
          yield* ctx.allowNode(() => SweepRoutine);
          yield* ctx.allowNode(() => SalesFolder);
          yield* ctx.allowNode(() => ExecDashboard);
          yield* ctx.allowNode('app');
          yield* ctx.denyNode({ type: 'dashboard', id: 'dshRestricted000001' });
        }),
    });

    const matrix = ExtendedAuthority.matrix({
      enabled: true,
      defaultRole: SalesRep,
      admins: ['usr_admin'],
      prune: true,
      roles: [SalesRep],
    });

    const plan = emitExtendedAuthorityPlan(ir, bindings, {
      appId: 'appSalesPortal00001',
      authority: matrix.toIR(),
    })!;

    expect(plan.enabled).toBe(true);
    expect(plan.prune).toBe(true);
    expect(plan.warnings).toEqual([]);
    expect(plan.config.defaultRole).toBe('SalesRep');
    expect(plan.config.admins).toEqual(['usr_admin']);

    const roleCfg = plan.config.roles[0]!;
    expect(roleCfg.members).toEqual({
      users: ['usr_alice'],
      departments: ['depApac000000000001', 'depRaw0000000000003'],
    });
    expect(roleCfg.memberSyncPayload).toEqual({
      userIds: ['usr_alice'],
      departmentIds: ['depApac000000000001', 'depRaw0000000000003'],
    });

    const dealGrant = roleCfg.permissions[0]!;
    expect(dealGrant.tableId).toBe('tblDeal000000000001');
    expect(dealGrant.views).toEqual([
      'viwDealGrid00000001',
      'viwDealBoard0000002',
      'viwDirectCustom0001',
    ]);
    expect(dealGrant.enabledViewIds).toEqual([
      'viwDealGrid00000001',
      'viwDealBoard0000002',
      'viwDirectCustom0001',
    ]);
    expect(dealGrant.fields).toEqual({ fldDealAmount000003: 'read-only' });
    expect(dealGrant.recordFilter).toEqual({
      conjunction: 'or',
      filterSet: [
        { fieldId: 'fldDealOwner0000006', operator: 'is', value: 'Me' },
        { fieldId: 'fldDealWatch0000007', operator: 'hasAnyOf', value: ['Me'] },
        {
          conjunction: 'and',
          filterSet: [
            { fieldId: 'fldDealRegion000004', operator: 'is', value: 'APAC' },
            { fieldId: 'fldDealStage0000002', operator: 'isNot', value: 'Lost' },
            { fieldId: 'fldDealAmount000003', operator: 'isGreater', value: 1000 },
            { fieldId: 'fldDealAmount000003', operator: 'isGreaterEqual', value: 5000 },
            { fieldId: 'fldDealAmount000003', operator: 'isLess', value: 500000 },
            { fieldId: 'fldDealAmount000003', operator: 'isLessEqual', value: 400000 },
            { fieldId: 'fldDealTitle0000001', operator: 'contains', value: 'Enterprise' },
            { fieldId: 'fldDealTitle0000001', operator: 'doesNotContain', value: 'Test' },
            { fieldId: 'fldDealNotes0000005', operator: 'isNotEmpty', value: null },
          ],
        },
      ],
    });
    expect(dealGrant.rowFilter).toEqual(dealGrant.recordFilter);

    // Explicit views: [] must remain [] (no views visible), distinct from undefined (all views)
    const taskGrant = roleCfg.permissions[1]!;
    expect(taskGrant.enabledViewIds).toEqual([]);
    expect(taskGrant.recordFilter).toEqual({
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldTaskTitle0000001', operator: 'isEmpty', value: null }],
    });

    expect(roleCfg.nodes).toEqual([
      { nodeType: 'workflow', nodeId: 'wflApprove000000001' },
      { nodeType: 'routine', nodeId: 'rouNightly000000001' },
      { nodeType: 'folder', nodeId: 'fldNodeSales0000001' },
      { nodeType: 'dashboard', nodeId: 'dshExec000000000001' },
      { nodeType: 'app', nodeId: 'appSalesPortal00001' },
      { nodeType: 'dashboard', nodeId: 'dshRestricted000001', enabled: false },
    ]);
  });

  it('emits clear warnings for unknown views, missing fields, and unresolved Folder/Dashboard nodes and supports multi-user neq(Me)', () => {
    const { Deal, ir, bindings } = makeTestDomain();
    const dealIr = ir.entities.find((e) => e.name === 'Deal')!;

    const warnings: string[] = [];
    const compiledFilter = compileRowFilterToIFilterSet({
      entityName: 'Deal',
      rowFilter: and(
        Deal.f.watchers.neq({ _kind: 'AuthorityMeToken', value: 'Me' }),
        or(
          { entity: 'Deal', field: 'nonexistent', operator: 'is', value: 'x' },
          Deal.f.stage.eq('Won')
        )
      ),
      entityBinding: bindings.entities.Deal!,
      entityIr: dealIr,
      warnings,
    });

    expect(compiledFilter).toEqual({
      conjunction: 'and',
      filterSet: [
        { fieldId: 'fldDealWatch0000007', operator: 'hasNoneOf', value: ['Me'] },
        {
          conjunction: 'or',
          filterSet: [{ fieldId: 'fldDealStage0000002', operator: 'is', value: 'Won' }],
        },
      ],
    });
    expect(warnings).toContain("Missing bound field 'Deal.nonexistent' in authority rowFilter");

    const GhostFolder: AuthorityFolderRefLike = { _kind: 'Folder', name: 'MissingFolder' };
    const GhostDashboard: AuthorityDashboardRefLike = { _kind: 'Dashboard', name: 'MissingDash' };

    const role = ExtendedAuthority.role('Restricted', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'viewer',
            views: ['NoSuchView'],
          });
          yield* ctx.allowNode(() => GhostFolder);
          yield* ctx.allowNode(() => GhostDashboard);
        }),
    });

    const minimalBindings: ExtendedAuthorityBindings = {
      modelName: 'SalesOps',
      entities: bindings.entities,
      queries: {},
      workflows: {},
      routines: {},
    };

    const plan = emitExtendedAuthorityPlan(ir, minimalBindings, {
      authority: ExtendedAuthority.matrix({ roles: [role] }).toIR(),
    })!;

    expect(plan.warnings).toEqual([
      "Unknown bound view 'Deal.NoSuchView' in authority views grant",
      "Role 'Restricted': skipping unresolved folder node (MissingFolder)",
      "Role 'Restricted': skipping unresolved dashboard node (MissingDash)",
    ]);
    expect(plan.config.roles[0]!.permissions[0]!.enabledViewIds).toEqual([]);
    expect(plan.config.roles[0]!.nodes).toEqual([]);
  });
});

describe('Effect compile-time AuthZ, View field typecheck, and TS7022 guards', () => {
  it('exposes onboarding self-lockout, bad view fields, and circular TS7022 hints at typecheck time', () => {
    const checker = createCachedDomainTypechecker();
    try {
      const checkVirt = (name: string, src: string) =>
        checker.checkSource(`/virtual/${name}.ts`, src);

      const diagsActiveTrue = checkVirt(
        'authz-active-true',
        `import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Auth, Entity, primary } from '@teable/v2-domain';
const Member = Entity('Member', { email: Schema.NonEmptyString.pipe(primary), active: Schema.Boolean });
const Deal = Entity('Deal', { title: Schema.NonEmptyString.pipe(primary), ownerEmail: Schema.String });
const AppAuth = Auth.identity({ profile: Member, emailField: 'email', providers: ['teable'] });
export const Bad = Auth.authorize('Bad', {
  identity: AppAuth,
  target: Deal,
  run: (ctx) => Effect.gen(function* () {
    yield* ctx.requireActor(ctx.actor.profile.active.eq(true));
  }),
});`
      );
      expect(
        diagsActiveTrue.some(
          (d) =>
            (d.code === 'TS2322' || d.code === 'TS2719') &&
            d.message.includes('AuthzOnboardingLockout')
        )
      ).toBe(true);

      const diagsRoleNotEmpty = checkVirt(
        'authz-role-not-empty',
        `import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Auth, Entity, primary } from '@teable/v2-domain';
const Member = Entity('Member', { email: Schema.NonEmptyString.pipe(primary), role: Schema.String });
const Deal = Entity('Deal', { title: Schema.NonEmptyString.pipe(primary) });
const AppAuth = Auth.identity({ profile: Member, emailField: 'email', providers: ['teable'] });
export const BadRole = Auth.authorize('BadRole', {
  identity: AppAuth,
  target: Deal,
  run: (ctx) => Effect.gen(function* () {
    yield* ctx.requireActor(ctx.actor.profile.role.isNotEmpty());
  }),
});`
      );
      expect(
        diagsRoleNotEmpty.some(
          (d) =>
            (d.code === 'TS2322' || d.code === 'TS2719') &&
            d.message.includes('AuthzOnboardingLockout')
        )
      ).toBe(true);

      const diagsForbidRoleEmpty = checkVirt(
        'authz-forbid-role-empty',
        `import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Auth, Entity, primary } from '@teable/v2-domain';
const Member = Entity('Member', { email: Schema.NonEmptyString.pipe(primary), role: Schema.String });
const Deal = Entity('Deal', { title: Schema.NonEmptyString.pipe(primary) });
const AppAuth = Auth.identity({ profile: Member, emailField: 'email', providers: ['teable'] });
export const BadForbid = Auth.authorize('BadForbid', {
  identity: AppAuth,
  target: Deal,
  run: (ctx) => Effect.gen(function* () {
    yield* ctx.forbidIf(ctx.actor.profile.role.isEmpty());
  }),
});`
      );
      expect(
        diagsForbidRoleEmpty.some(
          (d) =>
            (d.code === 'TS2322' || d.code === 'TS2719') &&
            d.message.includes('AuthzOnboardingLockout')
        )
      ).toBe(true);

      const diagsSafe = checkVirt(
        'authz-safe-optout',
        `import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Auth, Entity, primary } from '@teable/v2-domain';
const Member = Entity('Member', { email: Schema.NonEmptyString.pipe(primary), active: Schema.Boolean, status: Schema.String });
const Deal = Entity('Deal', { title: Schema.NonEmptyString.pipe(primary), internalMargin: Schema.Number, ownerEmail: Schema.String });
const AppAuth = Auth.identity({ profile: Member, emailField: 'email', providers: ['teable'] });
export const Good = Auth.authorize('Good', {
  identity: AppAuth,
  target: Deal,
  run: (ctx) => Effect.gen(function* () {
    yield* ctx.forbidIf(ctx.actor.profile.active.eq(false), 'Inactive');
    yield* ctx.forbidIf(ctx.actor.profile.status.eq('Disabled'), 'Disabled');
    yield* ctx.allowIf(ctx.actor.hasRole(['SalesManager', 'Admin']));
    yield* ctx.hideFields(['internalMargin']);
    yield* ctx.requireRecord((f) => f.ownerEmail.eq(ctx.actor.email));
  }),
});`
      );
      expect(diagsSafe).toEqual([]);

      const diagsBadKanban = checkVirt(
        'view-bad-kanban',
        `import * as Schema from 'effect/Schema';
import { Entity, primary, select, view } from '@teable/v2-domain';
export const Deal = Entity('Deal', {
  title: Schema.NonEmptyString.pipe(primary),
  stage: select(['Discovery', 'ClosedWon', 'ClosedLost']),
  amount: Schema.Number,
}, {
  views: {
    Board: view.kanban('StageTypo'),
  },
});`
      );
      expect(diagsBadKanban.some((d) => d.message.includes('StageTypo'))).toBe(true);

      const diagsBadGridFilter = checkVirt(
        'view-bad-grid-filter',
        `import * as Schema from 'effect/Schema';
import { Entity, primary, select, view } from '@teable/v2-domain';
export const Deal = Entity('Deal', {
  title: Schema.NonEmptyString.pipe(primary),
  stage: select(['Discovery', 'ClosedWon', 'ClosedLost']),
  amount: Schema.Number,
}, {
  views: {
    Active: view.grid({ filter: [{ field: 'statusTypo', operator: 'isNot', value: 'ClosedLost' }] }),
  },
});`
      );
      expect(diagsBadGridFilter.some((d) => d.message.includes('statusTypo'))).toBe(true);

      const diagsCircularHint = checkVirt(
        'circular-ts7022',
        `import * as Schema from 'effect/Schema';
import { Entity, primary, ref, rollup } from '@teable/v2-domain';
export const Account = Entity('Account', {
  name: Schema.NonEmptyString.pipe(primary),
}, {
  computed: () => ({ total: rollup(Deal.f.amount, 'sum') }),
});
export const Deal = Entity('Deal', {
  title: Schema.NonEmptyString.pipe(primary),
  account: ref(Account),
  amount: Schema.Number,
});`
      );
      expect(
        diagsCircularHint.some(
          (d) => d.code === 'TS7022' && d.message.includes('ParentBase.computed')
        )
      ).toBe(true);
    } finally {
      checker.dispose();
    }
  }, 60_000);

  it('rejects hideFields before allowIf and requireRecord before allowIf at compile time unless forAllActors is set', () => {
    const Member = Entity('Member', {
      email: Schema.NonEmptyString.pipe(primary),
      role: Schema.String,
    });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      ownerEmail: Schema.String,
      internalMargin: Schema.Number,
    });
    const appAuth = Auth.identity({ profile: Member, emailField: 'email', providers: ['teable'] });

    const BadOrder = Auth.authorize('BadOrder', {
      identity: appAuth,
      target: Deal,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.hideFields(['internalMargin']);
          yield* ctx.requireRecord((f) => f.ownerEmail.eq(ctx.actor.email));
          yield* ctx.allowIf(ctx.actor.hasRole(['SalesManager', 'Admin']));
        }),
    });

    expect(() =>
      compileDomainSync(
        Model('BadOrderModel', {
          entities: [Member, Deal],
          auth: appAuth,
          queries: [Query.records('deals', { from: Deal, auth: BadOrder })],
        })
      )
    ).toThrow(/AUTHZ_HIDE_FIELDS_BEFORE_ALLOW_IF/);

    const ExplicitAllActors = Auth.authorize('ExplicitAllActors', {
      identity: appAuth,
      target: Deal,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.hideFields(['internalMargin'], { forAllActors: true });
          yield* ctx.allowIf(ctx.actor.hasRole(['SalesManager', 'Admin']));
        }),
    });
    expect(() =>
      compileDomainSync(
        Model('ExplicitAllModel', {
          entities: [Member, Deal],
          auth: appAuth,
          queries: [Query.records('deals', { from: Deal, auth: ExplicitAllActors })],
        })
      )
    ).not.toThrow();
  });
});
