import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  assembleModel,
  Command,
  compileDomainSync,
  emitDomainHandoff,
  createDomainModelEngine,
  createInMemoryDomainLayer,
  Entity,
  Event,
  Policy,
  Projection,
  Query,
  Story,
  Workflow,
  primary,
  runDomainStories,
} from './index';

function notificationModel() {
  const Audit = Entity('Audit', { title: Schema.String.pipe(primary) });
  const received = Event.webhook('Received', {
    payloadSchema: Schema.Struct({ title: Schema.String }),
  });
  const created = Event.domain('Created', Audit, Schema.Struct({ title: Schema.String }));
  const write = Command.create('write', { target: Audit, emits: [created] });
  const notify = Policy.on('Notify', {
    event: received,
    when: {
      left: { _kind: 'WorkflowFactRef', source: 'trigger', metaPath: '$.title' },
      operator: 'is',
      value: 'approved',
    },
    run: (ctx) =>
      Effect.gen(function* () {
        const saved = yield* ctx.dispatch(write, { title: 'accepted' });
        yield* ctx.sendEmail({
          to: 'ops@example.test',
          subject: ctx.tpl`Saved ${saved.fields.title}`,
        });
      }),
  });
  const followed = Workflow.define('Followed', {
    on: created,
    run: (ctx) => ctx.sendEmail({ to: 'subscriber@example.test', subject: 'created' }),
  });
  const model = assembleModel('ExternalPolicy', {
    Audit,
    received,
    created,
    write,
    notify,
    followed,
  });
  return { model, received, created, notify, followed, write };
}

describe('externally triggered policy stories', () => {
  it.each(['memory', 'pglite'] satisfies Array<'memory' | 'pglite'>)(
    'records only matching steps, dispatched events and emails in %s',
    async (mode) => {
      const { model, received, created, notify, followed, write } = notificationModel();
      const story = Story.define('Webhook audit')
        .triggerWebhook(received, { title: 'ignored' })
        .expectPolicy(notify, { fired: false })
        .when(write, { title: 'earlier' })
        .expectOk()
        .triggerWebhook(received, { title: 'approved' })
        .expectPolicy(notify, { actions: ['createRecord', 'sendEmail'] })
        .expectWorkflow(followed, { minCount: 2 })
        .expectEmitted(created, (p) => p.title === 'accepted')
        .expectEmailSent(
          (email) => email.to === 'ops@example.test' && email.subject === 'Saved accepted'
        );
      // Model.policies can be declared separately or also appear in Model.workflows.
      const storyModel =
        mode === 'pglite'
          ? { ...model, workflows: model.workflows.filter((w) => w !== notify) }
          : model;
      const sent: string[] = [];
      const result = await runDomainStories(storyModel, [story], {
        mode,
        mocks: {
          email: {
            onSend: (msg) => {
              sent.push(msg.subject);
              return { messageId: String(sent.length), accepted: true };
            },
          },
        },
      });
      expect(result.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
      expect(sent).toEqual(['created', 'created', 'Saved accepted']);
    },
    30000
  );
});

it('uses the supplied script handler for an external trigger and fails clearly when it is missing', async () => {
  const Note = Entity('Note', { title: Schema.String.pipe(primary) });
  const input = Event.webhook('ScriptInput', {
    payloadSchema: Schema.Struct({ title: Schema.String }),
  });
  const code = "output.set('title', input.title)";
  const notify = Policy.on('ScriptNotice', {
    event: input,
    run: (ctx) =>
      Effect.gen(function* () {
        const result = yield* ctx.script({ alias: 'message', code });
        yield* ctx.sendEmail({ to: 'test@example.test', subject: result.output.title });
      }),
  });
  const model = assembleModel('ScriptStory', { Note, input, notify });
  const story = Story.define('Script receipt')
    .triggerWebhook(input, { title: 'receipt' })
    .expectEmailSent((mail) => mail.subject === 'receipt');
  const missing = await runDomainStories(model, [story]);
  expect(missing.results[0]?.error).toContain('Missing compiled Workflow script');
  const configured = await runDomainStories(model, [story], {
    workflowScripts: { [code]: async (payload, output) => output.set('title', payload.title) },
  });
  expect(configured.results[0]?.ok).toBe(true);
});

function capabilityModel() {
  const Ledger = Entity('Ledger', { title: Schema.String.pipe(primary) });
  const created = Event.domain('Added', Ledger, Schema.Struct({ title: Schema.String }));
  const done = Event.domain('Done', Ledger, Schema.Struct({ title: Schema.String }));
  const saved = Event.recordCreated('Saved', Ledger);
  const tally = Projection.on('Tally', { onEvent: created, writesTo: Ledger, apply: () => {} });
  const read = Query.records('report', { from: Ledger, waitsFor: [tally] });
  const write = Command.create('add', { target: Ledger, emits: [created] });
  const react = Workflow.define('React', {
    on: created,
    async: true,
    emits: [done],
    run: (ctx) => ctx.sendEmail({ to: 'test@example.test', subject: 'copy' }),
  });
  const remote = Workflow.define('Remote', {
    on: saved,
    async: true,
    run: (ctx) => ctx.sendEmail({ to: 'ops@example.test', subject: 'saved' }),
  });
  const silent = Workflow.define('Disabled', {
    on: created,
    async: true,
    emits: [done],
    active: false,
    run: (ctx) => ctx.createRecord(Ledger, { title: 'disabled' }),
  });
  return assembleModel('CapabilityReport', {
    Ledger,
    created,
    done,
    saved,
    tally,
    read,
    write,
    react,
    remote,
    silent,
  });
}
describe('handoff for declared execution guarantees', () => {
  it.each([true, false])(
    'reports an unimplemented read barrier and deferred workflow delivery (model import %s)',
    (hasDomainImportPath) => {
      const ir = compileDomainSync(capabilityModel());
      const { report, handoffMd } = emitDomainHandoff(ir, { hasDomainImportPath });
      for (const [id, assets] of [
        ['query:report:waitsFor', ['Tally']],
        ['workflow:React:async', ['Added']],
        ['workflow:React:emits', ['Done']],
      ] satisfies Array<[string, string[]]>) {
        expect(report.obligations.find((o) => o.id === id)).toMatchObject({
          severity: 'required',
          relatedAssets: assets,
        });
        expect(handoffMd).toContain(id);
      }
      expect(
        report.obligations.some(
          (o) => o.id.startsWith('workflow:Disabled:') || o.id === 'command:add:emits'
        )
      ).toBe(false);
    }
  );
  it('exposes stored rows and waits for inline workflow effects before the command returns', async () => {
    const model = capabilityModel();
    const engine = createDomainModelEngine(model, { workflowExecutionMode: 'domainEventsOnly' });
    const order: string[] = [];
    const layer = createInMemoryDomainLayer(model, {
      mocks: {
        email: {
          onSend: () =>
            Effect.sync(() => {
              order.push('workflow');
              return { messageId: '1', accepted: true };
            }),
        },
      },
    });
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        // A declared projection dependency with no checkpoint does not block a fresh read.
        const initial = yield* engine.executeQuery('report');
        const added = yield* engine.executeCommand('add', { title: 'entry' });
        order.push('command returned');
        return {
          rows: initial.rows,
          events: added.emittedEvents.map((e) => e.name),
          reactions: added.workflowsFired.map((w) => w.workflowName),
        };
      }).pipe(Effect.provide(layer))
    );
    expect(order).toEqual(['workflow', 'command returned']);
    expect(observed).toEqual({ rows: [], events: ['Added'], reactions: ['React'] });
  });
  it('recognizes the bound record Automation as the asynchronous owner', () => {
    const ir = compileDomainSync(capabilityModel());
    const options = {
      hasDomainImportPath: false,
      bindings: {
        modelName: ir.modelName,
        entities: {},
        queries: {},
        workflows: { Remote: 'wflRemote' },
        routines: {},
      },
    };
    const status = (skippedWorkflows: ReadonlyArray<{ name: string; reason: string }>) =>
      emitDomainHandoff(ir, { ...options, skippedWorkflows }).report.obligations.find(
        (o) => o.id === 'workflow:Remote:async'
      )?.severity;
    expect(status([])).toBe('info');
    expect(status([{ name: 'Remote', reason: 'missing trigger binding' }])).toBe('required');
  });
});
