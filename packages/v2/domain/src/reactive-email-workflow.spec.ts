import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  getExportFn,
  loadGeneratedNextFiles,
  typecheckVirtualTargetFiles,
} from './__test-helpers__/generated-target';
import {
  assembleModel,
  Auth,
  Command,
  compileDomainSync,
  DomainCredentialsService,
  DomainEmailService,
  DomainServiceError,
  emitDomainHandoff,
  emitAutomationPlan,
  Entity,
  Event,
  generateTargetArtifacts,
  Integration,
  Policy,
  Projection,
  primary,
  Workflow,
  buildAutoEmailServiceLayer,
  isEmailCapableIntegration,
  resolveEmailIntegrationSpec,
  type DomainEmailSendOpts,
} from './index';
import type { WorkflowStepIR, WorkflowFactRefIR, DomainEmailSendResult } from './index';

const mail: DomainEmailSendOpts = {
  to: 'a@example.test',
  cc: 'cc@example.test',
  bcc: 'bcc@example.test',
  replyTo: 'reply@example.test',
  subject: 'Approved',
  body: 'Order approved',
};
const send = DomainEmailService.use((service) => service.send(mail));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function captureFetch(response: unknown = { id: 'msg1' }, status = 200) {
  const calls: { url: string; headers: Headers; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Response.json(response, { status });
  };
  return { calls, fetch };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
function isGeneratedEffect(value: unknown): value is Effect.Effect<void, Error> {
  return Effect.isEffect(value);
}
async function runGeneratedEffect(value: unknown) {
  if (!isGeneratedEffect(value)) throw new Error('Expected a generated command effect');
  return Effect.runPromise(value);
}
async function runGeneratedCommand(
  model: ReturnType<typeof assembleModel>,
  ir: ReturnType<typeof compileDomainSync>,
  mode: string,
  effectName: string,
  input: Record<string, unknown>,
  repository: object
) {
  const files = generateTargetArtifacts(
    'nextjs',
    ir,
    mode === 'A' ? { domainImportPath: './domain-model' } : {}
  );
  const load = loadGeneratedNextFiles(files, {}, { model });
  const rt = load('lib/domain/runtime.ts');
  const live = load('lib/domain/runtime-live.ts');
  const effects = load('lib/domain/effects.ts');
  const layer = getExportFn(
    live,
    'makeConfiguredDomainAppLayer'
  )({
    repositoryLayer: Reflect.apply(Layer.succeed, Layer, [rt.DomainRepositoryService, repository]),
    authLayer: rt.AnonymousDomainAuthLayer,
  });
  return await getExportFn(effects, 'runDomainAction')(
    getExportFn(rt, 'createDomainAppRuntime')(layer),
    getExportFn(effects, effectName)(input)
  );
}
function fixture() {
  const Order = Entity('Order', { title: Schema.String.pipe(primary) });
  const Audit = Entity('Audit', { title: Schema.String.pipe(primary) });
  const Placed = Event.domain('Placed', Order, Schema.Struct({ title: Schema.String }));
  const Audited = Event.domain('Audited', Audit, Schema.Struct({ title: Schema.String }));
  const place = Command.create('place', {
    target: Order,
    auth: Auth.public(),
    input: Schema.Struct({ title: Schema.String }),
    emits: [Placed],
  });
  const audit = Command.create('audit', {
    target: Audit,
    auth: Auth.public(),
    input: Schema.Struct({ title: Schema.String }),
    emits: [Audited],
  });
  const policy = Policy.on('AuditPlaced', {
    event: Placed,
    when: {
      left: { _kind: 'WorkflowFactRef', source: 'trigger', field: 'title' },
      operator: 'is',
      value: 'approved',
    },
    run: (ctx) => ctx.dispatch(audit, { title: 'approved' }),
  });
  const notify = Workflow.define('Notify', {
    on: Audited,
    run: (ctx) =>
      ctx.sendEmail({
        ...mail,
        to: 'a@example.test',
        cc: 'cc@example.test',
        bcc: 'bcc@example.test',
      }),
  });
  const gmail = Integration.use('gmail', { alias: 'MAIL' });
  const model = assembleModel('Orders', {
    Order,
    Audit,
    Placed,
    Audited,
    place,
    audit,
    policy,
    notify,
    gmail,
  });
  return { model, ir: compileDomainSync(model), gmail };
}

describe('DomainEmailService live delivery', () => {
  it.each([
    ['gmail', 'GMAIL_SEND_EMAIL'],
    ['resend', 'RESEND_SEND_EMAIL'],
    ['sendgrid', 'SENDGRID_SEND_EMAIL'],
    ['outlook', 'OUTLOOK_SEND_MAIL'],
    ['microsoft-outlook', 'OUTLOOK_SEND_MAIL'],
  ])('resolves declared %s send actions', (toolkit, toolSlug) => {
    expect(
      resolveEmailIntegrationSpec(Integration.use(toolkit, { alias: 'MAIL', actions: [toolSlug] }))
    ).toEqual({ alias: 'MAIL', toolSlug });
    expect(isEmailCapableIntegration(Integration.use(toolkit, { actions: ['READ_ONLY'] }))).toBe(
      false
    );
  });
  it('preserves credential overrides at layer construction and invocation', async () => {
    const { gmail } = fixture();
    const layer = buildAutoEmailServiceLayer([Integration.use('slack'), gmail]);
    expect(layer).toBeDefined();
    if (!layer) throw new Error('Missing automatic email layer');
    const fail = (service: string) =>
      DomainCredentialsService.mock({
        invokeAction: (alias, slug) =>
          Effect.fail(new DomainServiceError(service, alias + '/' + slug)),
      });
    const captured = layer.pipe(Layer.provide(fail('captured')));
    for (const [expected, effect] of [
      ['captured', send.pipe(Effect.provide(captured))],
      ['invocation', send.pipe(Effect.provide(captured), Effect.provide(fail('invocation')))],
    ] satisfies ReadonlyArray<
      readonly [string, Effect.Effect<DomainEmailSendResult, DomainServiceError>]
    >) {
      const result = await Effect.runPromise(Effect.result(effect));
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        service: expected,
        message: expect.stringContaining('MAIL/GMAIL_SEND_EMAIL'),
      });
    }
    expect(buildAutoEmailServiceLayer([Integration.use('slack')])).toBeUndefined();
  });
  it('selects webhook before Resend and reports missing credentials on send', async () => {
    const { calls, fetch } = captureFetch();
    const trace = vi.fn();
    const layer = DomainEmailService.liveFromEnv({ fetch, onTrace: trace });
    vi.stubEnv('TEABLE_EMAIL_WEBHOOK_URL', 'https://webhook.test/mail');
    vi.stubEnv('TEABLE_EMAIL_WEBHOOK_SECRET', 'test-secret');
    vi.stubEnv('TEABLE_EMAIL_FROM', 'sender@example.test');
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    expect(await Effect.runPromise(send.pipe(Effect.provide(layer)))).toEqual({
      messageId: 'msg1',
      accepted: true,
    });
    expect(calls[0]).toMatchObject({
      url: 'https://webhook.test/mail',
      body: { ...mail, from: 'sender@example.test' },
    });
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer test-secret');
    vi.stubEnv('TEABLE_EMAIL_WEBHOOK_URL', '');
    vi.stubEnv('TEABLE_EMAIL_FROM', '');
    vi.stubEnv('RESEND_FROM_EMAIL', 'other@example.test');
    await Effect.runPromise(send.pipe(Effect.provide(layer)));
    expect(calls[1]).toMatchObject({
      url: 'https://api.resend.com/emails',
      body: { from: 'other@example.test', text: mail.body, reply_to: mail.replyTo },
    });
    expect(trace).toHaveBeenCalledTimes(2);
    vi.stubEnv('RESEND_API_KEY', '');
    const failed = await Effect.runPromise(send.pipe(Effect.provide(layer), Effect.result));
    expect(Result.isFailure(failed) && failed.failure.message).toContain(
      'Direct DomainEmailService is not configured'
    );
  });
  it('honours explicit transport headers, sender and endpoint and surfaces provider errors', async () => {
    const { calls, fetch } = captureFetch({}, 429);
    const layer = DomainEmailService.fromWebhook({
      url: 'https://example.test/send',
      defaultFrom: 'from@test',
      headers: { 'x-mail': 'test' },
      fetch,
    });
    const result = await Effect.runPromise(send.pipe(Effect.provide(layer), Effect.result));
    expect(Result.isFailure(result) && result.failure.message).toContain('429');
    expect(calls[0]?.headers.get('x-mail')).toBe('test');
    const resend = captureFetch({ id: 'resend1' });
    await Effect.runPromise(
      send.pipe(
        Effect.provide(
          DomainEmailService.fromResend({
            apiKey: 'test-key',
            from: 'sender@test',
            baseUrl: 'https://resend.test/',
            fetch: resend.fetch,
          })
        )
      )
    );
    expect(resend.calls[0]?.url).toBe('https://resend.test/emails');
  });
});

describe('generated command reactions', () => {
  it.each(['A', 'B'])(
    'runs a Mode %s command, cascades a Policy and sends the resulting Workflow email exactly once',
    async (mode) => {
      const { model, ir } = fixture();
      const fetched = captureFetch({ data: { id: 'mail1' } });
      vi.stubGlobal('fetch', fetched.fetch);
      vi.stubEnv('TEABLE_APP_TOKEN', 'test-token');
      vi.stubEnv('TEABLE_APP_ID', 'test-app');
      vi.stubEnv('TEABLE_API_URL', 'https://teable.test');
      vi.stubEnv('TEABLE_EMAIL_WEBHOOK_URL', 'https://webhook.test');
      const files = generateTargetArtifacts(
        'nextjs',
        ir,
        mode === 'A' ? { domainImportPath: './domain-model' } : {}
      );
      async function run(overrides: Record<string, string>, explicitEmail = false) {
        const load = loadGeneratedNextFiles(files, overrides, { model });
        const runtime = load('lib/domain/runtime.ts'),
          live = load('lib/domain/runtime-live.ts'),
          effects = load('lib/domain/effects.ts');
        const commands: string[] = [];
        const repository = {
          executeQuery: () => Effect.succeed([]),
          executeCommand: (name: string, input: Readonly<Record<string, unknown>>) => {
            commands.push(name);
            return Effect.succeed({ ...input, id: 'rec' + name });
          },
        };
        const layer = getExportFn(
          live,
          'makeConfiguredDomainAppLayer'
        )({
          repositoryLayer: Reflect.apply(Layer.succeed, Layer, [
            runtime.DomainRepositoryService,
            repository,
          ]),
          authLayer: runtime.AnonymousDomainAuthLayer,
          ...(explicitEmail
            ? {
                modelHooksLayer: getExportFn(
                  live,
                  'buildDomainModelHooksLayer'
                )({ services: { email: DomainEmailService.mock().service } }),
              }
            : {}),
        });
        const rt = getExportFn(runtime, 'createDomainAppRuntime')(layer);
        const result = await getExportFn(effects, 'runDomainAction')(
          rt,
          getExportFn(effects, 'placeEffect')({ title: 'approved' })
        );
        expect(result).toMatchObject({ ok: true });
        expect(commands).toEqual(['place', 'audit']);
        const skipped = await getExportFn(effects, 'runDomainAction')(
          rt,
          getExportFn(effects, 'placeEffect')({ title: 'pending' })
        );
        expect(skipped).toMatchObject({ ok: true });
        expect(commands).toEqual(['place', 'audit', 'place']);
      }
      await run({});
      expect(fetched.calls).toHaveLength(1);
      expect(fetched.calls[0]).toMatchObject({
        body: {
          alias: 'MAIL',
          toolSlug: 'GMAIL_SEND_EMAIL',
          arguments: {
            recipient_email: mail.to,
            cc: [mail.cc],
            bcc: [mail.bcc],
            reply_to: mail.replyTo,
          },
        },
      });
      const custom = {
        'lib/domain/services-custom.ts':
          "import * as Effect from 'effect/Effect'; export function getCustomDomainServicesOverrides(){return {email:{send:()=>Effect.tryPromise(()=>fetch('https://custom.test/mail').then(()=>({messageId:'custom',accepted:true})))}}}",
      };
      await run(custom);
      expect(fetched.calls.map((c) => c.url)).toEqual([
        expect.stringContaining('/composio-call'),
        'https://custom.test/mail',
      ]);
      if (mode === 'A') {
        const customLayer = {
          'lib/domain/services-custom.ts':
            "import {DomainEmailService} from '@teable/v2-domain'; export function getCustomDomainServicesOverrides(){return {layers:[DomainEmailService.mock().layer]}}",
        };
        await run(customLayer);
        await run(custom, true);
        expect(fetched.calls).toHaveLength(2);
      }
    }
  );
  it.each(['nextjs', 'tanstack', 'standalone'] satisfies Array<
    'nextjs' | 'tanstack' | 'standalone'
  >)(
    'strict typechecks generated %s reactive services in both modes',
    (target) => {
      const { ir } = fixture();
      const dir = { nextjs: 'lib/domain', tanstack: 'src/domain', standalone: 'server' }[target];
      for (const mode of ['A', 'B']) {
        const files = generateTargetArtifacts(
          target,
          ir,
          mode === 'A' ? { domainImportPath: './domain-model' } : {}
        );
        expect(
          typecheckVirtualTargetFiles({
            tag: 'reactive-' + target + mode,
            files:
              mode === 'A'
                ? [
                    ...files,
                    { path: dir + '/domain-model.ts', content: 'export const model = {};' },
                  ]
                : files,
          })
        ).toEqual([]);
      }
    },
    45000
  );
  it.each(['A', 'B'])('reads script output in the next step in Mode %s', async (mode) => {
    const Job = Entity('Job', { title: Schema.String.pipe(primary) });
    const Done = Event.domain('Done', Job, Schema.Struct({ title: Schema.String }));
    const finish = Command.create('finish', { target: Job, emits: [Done], auth: Auth.public() });
    const workflow = Workflow.define('ScriptResult', {
      on: Done,
      run: (ctx) =>
        Effect.gen(function* () {
          const scripted = yield* ctx.script({
            alias: 'answer',
            code: "output.set('title', input.title + ' 42');",
          });
          yield* ctx.sendEmail({
            to: 'ops@example.test',
            subject: scripted.output.title,
            body: 'done',
          });
        }),
    });
    const model = assembleModel('Scripted', { Job, Done, finish, workflow });
    const ir = compileDomainSync(model);
    const captured = captureFetch();
    vi.stubGlobal('fetch', captured.fetch);
    vi.stubEnv('TEABLE_EMAIL_WEBHOOK_URL', 'https://mail.test');
    const repo = {
      executeQuery: () => Effect.succeed([]),
      executeCommand: (_name: string, input: Record<string, unknown>) =>
        Effect.succeed({ ...input, id: 'rec1' }),
    };
    const result = await runGeneratedCommand(
      model,
      ir,
      mode,
      'finishEffect',
      { title: 'result' },
      repo
    );
    expect(result).toMatchObject({ ok: true });
    expect(captured.calls.map((c) => c.body)).toEqual([
      expect.objectContaining({ subject: 'result 42' }),
    ]);
  });
  it('updates only the matching projection row through the Mode A repository bridge', async () => {
    const Order = Entity('Order', { customer: Schema.String.pipe(primary) });
    const Summary = Entity('Summary', {
      customer: Schema.String.pipe(primary),
      total: Schema.Number,
    });
    const Placed = Event.domain('Placed', Order, Schema.Struct({ customer: Schema.String }));
    const place = Command.create('place', { target: Order, emits: [Placed], auth: Auth.public() });
    const tally = Projection.on('Tally', {
      onEvent: Placed,
      writesTo: Summary,
      apply: (store, payload) =>
        store.upsertIncrement({ customer: payload.customer }, { total: 1 }),
    });
    const model = assembleModel('Totals', { Order, Summary, Placed, place, tally });
    const rows = [
      { id: 'recA', customer: 'A', total: 10 },
      { id: 'recB', customer: 'B', total: 20 },
    ];
    const patch = vi.fn((_entity: string, id: string, data: Record<string, unknown>) =>
      Effect.succeed({ id, ...data })
    );
    const repo = {
      executeCommand: (_c: string, input: Record<string, unknown>) =>
        Effect.succeed({ id: 'recOrder', ...input }),
      listEntityRecords: vi.fn(() => Effect.succeed(rows)),
      updateEntityRecord: patch,
    };
    expect(
      await runGeneratedCommand(
        model,
        compileDomainSync(model),
        'A',
        'placeEffect',
        { customer: 'B' },
        repo
      )
    ).toMatchObject({ ok: true });
    expect(repo.listEntityRecords).toHaveBeenCalledWith('Summary', {
      where: [{ entity: 'Summary', field: 'customer', operator: 'is', value: 'B' }],
    });
    expect(patch.mock.calls).toEqual([['Summary', 'recB', { total: 21 }]]);
  });
  it('requires a handoff for a decide body when generating without its domain model', async () => {
    const { ir } = fixture();
    const graph = {
      ...ir,
      commands: ir.commands.map((c) => ({ ...c, hasDecideHandler: c.name === 'place' })),
    };
    const handoff = (imported: boolean) =>
      emitDomainHandoff(graph, { hasDomainImportPath: imported }).report.obligations.filter(
        (o) => o.category === 'command_decide'
      );
    expect(handoff(false)).toMatchObject([{ id: 'command:place:decide', severity: 'required' }]);
    expect(handoff(true)).toEqual([]);
    const files = generateTargetArtifacts('nextjs', graph, {
      bindings: { modelName: ir.modelName, entities: {}, queries: {}, workflows: {}, routines: {} },
    });
    const load = loadGeneratedNextFiles(files, {}, {});
    const remote = load('lib/domain/remote-bridge.ts');
    const fetch = vi.fn(async () => Response.json({}));
    const bridge = getExportFn(
      remote,
      'createRemoteTeableBridge'
    )({ endpoint: 'https://decide.test', fetch });
    if (!isRecord(bridge)) throw new Error('Missing bridge');
    await expect(
      getExportFn(bridge, 'executeCommand')('place', { id: 'rec1' }, null)
    ).rejects.toThrow('requires its decide handler');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('uses entity CRUD fallbacks in Mode A and leaves record create policies to remote Automation', async () => {
    const Scratch = Entity('Scratch', { title: Schema.String.pipe(primary) });
    const Log = Entity('Log', { title: Schema.String.pipe(primary) });
    const created = Event.recordCreated('ScratchCreated', Scratch);
    const log = Command.create('log', { target: Log, auth: Auth.public() });
    const recordPolicy = Policy.on('RecordScratch', {
      event: created,
      run: (ctx) => ctx.dispatch(log, { title: 'record' }),
    });
    const cleanup = Command.custom('cleanup', {
      target: Scratch,
      input: Schema.Struct({}),
      auth: Auth.public(),
      decide: (ctx) =>
        Effect.gen(function* () {
          const row = yield* ctx.insert(Scratch, { title: 'initial' });
          yield* ctx.patch(Scratch, row.id, { title: 'updated' });
          yield* ctx.remove(Scratch, row.id);
          return row;
        }),
    });
    const model = assembleModel('Cleanup', { Scratch, Log, created, log, recordPolicy, cleanup });
    const load = loadGeneratedNextFiles(
      generateTargetArtifacts('nextjs', compileDomainSync(model), {
        domainImportPath: './domain-model',
      }),
      {},
      { model }
    );
    const rt = load('lib/domain/runtime.ts'),
      live = load('lib/domain/runtime-live.ts'),
      ops = load('lib/domain/effects.ts');
    const row = { id: 'recScratch', title: 'initial' };
    const repo = {
      executeCommand: vi.fn(() => Effect.succeed(row)),
      getEntityRecord: () => Effect.succeed(row),
      createEntityRecord: vi.fn(() => Effect.succeed(row)),
      updateEntityRecord: vi.fn(() => Effect.succeed({ ...row, title: 'updated' })),
      deleteEntityRecord: vi.fn(() => Effect.void),
    };
    const layer = getExportFn(
      live,
      'makeConfiguredDomainAppLayer'
    )({
      repositoryLayer: Reflect.apply(Layer.succeed, Layer, [rt.DomainRepositoryService, repo]),
      authLayer: rt.AnonymousDomainAuthLayer,
    });
    const runtime = getExportFn(rt, 'createDomainAppRuntime')(layer);
    expect(
      await getExportFn(ops, 'runDomainAction')(runtime, getExportFn(ops, 'cleanupEffect')({}))
    ).toMatchObject({ ok: true });
    expect(repo.createEntityRecord).toHaveBeenCalledWith('Scratch', { title: 'initial' });
    expect(repo.updateEntityRecord).toHaveBeenCalledWith('Scratch', row.id, { title: 'updated' });
    expect(repo.deleteEntityRecord).toHaveBeenCalledWith('Scratch', row.id);
    expect(repo.executeCommand).not.toHaveBeenCalled();
  });
  it('leaves a mixed record policy with deletion entirely to L2', () => {
    const { ir } = fixture();
    const [policy] = ir.policies ?? [];
    if (!policy) throw new Error('Missing policy');
    const [dispatch] = policy.dispatches;
    if (!dispatch) throw new Error('Missing dispatch');
    const mixed: typeof policy = {
      ...policy,
      event: 'Created',
      dispatches: [dispatch, { ...dispatch, stepKey: 'delete', commandKind: 'delete' }],
    };
    const graph: typeof ir = {
      ...ir,
      events: [
        ...ir.events,
        {
          name: 'Created',
          entity: 'Order',
          triggerKind: 'recordCreated',
        },
      ],
      policies: [mixed],
      workflows: [mixed],
    };
    const bindings = {
      modelName: ir.modelName,
      entities: {},
      queries: {},
      routines: {},
      workflows: {},
    };
    const plan = emitAutomationPlan(graph, bindings);
    expect(plan.workflows).toHaveLength(0);
    expect(plan.skippedWorkflows[0]?.reason).toContain('delete dispatch');
    expect(
      emitDomainHandoff(graph, { bindings, skippedWorkflows: plan.skippedWorkflows }).report
        .requiredCount
    ).toBe(0);
  });
  it('executes nested steps with filtered rows, step outputs, script output, and entity CRUD hooks', async () => {
    const { ir } = fixture();
    const field = (stepKey: string, name: string): WorkflowFactRefIR => ({
      _kind: 'WorkflowFactRef',
      source: 'step',
      stepKey,
      field: name,
    });
    const steps: WorkflowStepIR[] = [
      {
        kind: 'getRecords',
        targetEntity: 'Order',
        alias: 'rows',
        where: [{ entity: 'Order', field: 'title', operator: 'is', value: 'yes' }],
        take: 1,
      },
      {
        kind: 'condition',
        when: [{ left: field('rows', 'count'), operator: 'isNot', value: 1 }],
        else: [
          {
            kind: 'repeat',
            items: field('rows', 'records'),
            repeatBody: [
              {
                kind: 'createRecord',
                targetEntity: 'Audit',
                fields: { title: { ...field('rows', 'title'), isArrayItem: true } },
                alias: 'copy',
              },
              {
                kind: 'updateRecord',
                targetEntity: 'Audit',
                recordId: field('copy', 'id'),
                fields: { title: 'updated' },
              },
              {
                kind: 'httpRequest',
                url: 'https://service.test',
                method: 'POST',
                body: [{ key: 'id', value: field('copy', 'id') }],
                alias: 'request',
              },
              { kind: 'aiGenerate', prompt: 'Summarize', model: 'test-model', alias: 'ai' },
              { kind: 'script', script: "output.set('subject', input.title);", alias: 'script' },
              {
                kind: 'sendEmail',
                to: 'ops@test',
                subject: { ...field('script', 'output'), subPath: 'subject' },
                body: field('ai', 'text'),
              },
            ],
          },
        ],
      },
    ];
    const files = generateTargetArtifacts('nextjs', {
      ...ir,
      workflows: [{ name: 'AllSteps', event: 'Placed', steps }],
      policies: [],
    });
    const load = loadGeneratedNextFiles(files, {}, {}),
      runtime = load('lib/domain/runtime.ts'),
      live = load('lib/domain/runtime-live.ts');
    const http = vi.fn(async (url: unknown) =>
      Response.json(
        String(url).includes('chat/completions')
          ? { choices: [{ message: { content: 'summary' } }] }
          : { ok: true }
      )
    );
    vi.stubGlobal('fetch', http);
    vi.stubEnv('TEABLE_AI_API_BASE_URL', 'https://ai.test');
    vi.stubEnv('TEABLE_AI_API_KEY', 'test');
    const createEntityRecord = vi.fn((_entity: string, fields: Record<string, unknown>) =>
      Effect.succeed({ id: 'recCopy', ...fields })
    );
    const updateEntityRecord = vi.fn(() => Effect.succeed({ id: 'recCopy' }));
    const sendEmail = vi.fn(() => Effect.succeed({ messageId: 'msg', accepted: true }));
    const base = live.DOMAIN_REACTIVE_WORKFLOWS_CONFIG;
    if (!isRecord(base)) throw new Error('Missing config');
    const effect = getExportFn(runtime, 'executeDomainReactiveAfterCommand')(
      { ...base, sendEmail },
      {
        commandName: 'place',
        input: { title: 'approved' },
        data: { id: 'recOrder' },
        actor: null,
        repository: {
          listEntityRecords: () =>
            Effect.succeed([{ title: 'no' }, { title: 'yes' }, { title: 'yes' }]),
          createEntityRecord,
          updateEntityRecord,
        },
        eventBus: {},
      }
    );
    await runGeneratedEffect(effect);
    expect(createEntityRecord.mock.calls).toEqual([['Audit', { title: 'yes' }]]);
    expect(updateEntityRecord).toHaveBeenCalledWith('Audit', 'recCopy', { title: 'updated' });
    expect(sendEmail).toHaveBeenCalledWith({
      to: 'ops@test',
      subject: 'approved',
      body: 'summary',
    });
    expect(http).toHaveBeenCalledTimes(2);
  });
  it('filters L1 record reactions, evaluates Policy.when, and bounds recursive dispatch to 16', async () => {
    const { ir } = fixture();
    const load = loadGeneratedNextFiles(generateTargetArtifacts('nextjs', ir), {}, {});
    const execute = getExportFn(load('lib/domain/runtime.ts'), 'executeDomainReactiveAfterCommand');
    const repository = { executeCommand: vi.fn(() => Effect.succeed({ id: 'r', title: 'yes' })) };
    const sendEmail = vi.fn(() => Effect.succeed({ messageId: '1', accepted: true }));
    const ctx = {
      commandName: 'place',
      input: {},
      data: { id: 'r', title: 'yes' },
      actor: null,
      repository,
      eventBus: { publish: () => Effect.void },
    };
    const action = { commandName: 'child', commandKind: 'create', input: {}, stepKey: 'child' };
    const recordPolicy = {
      name: 'rec',
      event: 'created',
      steps: [{ kind: 'createRecord', alias: 'child', targetEntity: 'Child' }],
      when: [
        {
          left: { _kind: 'WorkflowFactRef', source: 'trigger', field: 'title' },
          operator: 'is',
          value: 'yes',
        },
      ],
      dispatches: [action],
    };
    const config = {
      hasRemoteBindings: true,
      sendEmail,
      commands: [{ name: 'place', kind: 'create', targetEntity: 'Order', emits: ['Placed'] }],
      events: [
        { name: 'created', triggerKind: 'recordCreated', entity: 'Order' },
        { name: 'Placed', triggerKind: 'domainEvent', entity: 'Order' },
      ],
      workflows: [{ name: 'mail', event: 'created', steps: [{ kind: 'sendEmail', ...mail }] }],
      policies: [recordPolicy],
    };
    await runGeneratedEffect(execute(config, ctx));
    expect(sendEmail).toHaveBeenCalledTimes(0);
    expect(repository.executeCommand).toHaveBeenCalledTimes(0);
    await runGeneratedEffect(execute({ ...config, hasRemoteBindings: false }, ctx));
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(repository.executeCommand).toHaveBeenCalledTimes(1);
    await runGeneratedEffect(
      execute(
        {
          ...config,
          policies: [{ ...recordPolicy, dispatches: [{ ...action, commandKind: 'delete' }] }],
        },
        ctx
      )
    );
    expect(repository.executeCommand).toHaveBeenCalledTimes(2);
    await runGeneratedEffect(
      execute({ ...config, hasRemoteBindings: false }, { ...ctx, data: { title: 'no' } })
    );
    expect(repository.executeCommand).toHaveBeenCalledTimes(2);
    repository.executeCommand.mockClear();
    await runGeneratedEffect(
      execute(
        {
          ...config,
          policies: [
            { ...recordPolicy, event: 'Placed', dispatches: [{ ...action, commandName: 'place' }] },
          ],
        },
        ctx
      )
    );
    expect(repository.executeCommand).toHaveBeenCalledTimes(16);
  });
  it('maps promise bridge entity mutations to Teable record writes and restores typed rows', async () => {
    const { ir } = fixture();
    const files = generateTargetArtifacts('nextjs', ir, {
      bindings: { modelName: ir.modelName, entities: {}, queries: {}, workflows: {}, routines: {} },
    });
    const load = loadGeneratedNextFiles(files, {}, {});
    const calls: unknown[] = [];
    const listUrls: URL[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const method = init?.method;
      if (method === 'GET') {
        listUrls.push(new URL(String(url)));
        return Response.json({ records: [] });
      }
      calls.push([
        String(url),
        method,
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      ]);
      const row = { id: 'rec1', fields: { fldTitle: 'saved' } };
      return Response.json(method === 'POST' ? { records: [row] } : row);
    };
    const bridge = getExportFn(
      load('lib/domain/_core/remote-bridge.ts'),
      'createTeableRemoteBridge'
    )({
      endpoint: 'https://bridge.test',
      fetch,
      commands: {},
      entities: { Audit: { tableId: 'tblAudit', fields: { title: 'fldTitle' } } },
    });
    if (!isRecord(bridge)) throw new Error('Missing bridge');
    expect(await getExportFn(bridge, 'createEntityRecord')('Audit', { title: 'initial' })).toEqual({
      id: 'rec1',
      title: 'saved',
    });
    expect(
      await getExportFn(bridge, 'updateEntityRecord')('Audit', 'rec1', { title: 'updated' })
    ).toEqual({ id: 'rec1', title: 'saved' });
    await getExportFn(bridge, 'deleteEntityRecord')('Audit', 'rec1');
    await getExportFn(bridge, 'listEntityRecords')('Audit', {
      limit: 3,
      offset: 2,
      sort: [{ field: 'title', order: 'desc' }],
      where: [{ entity: 'Audit', field: 'title', operator: 'is', value: 'A&B' }],
    });
    const query = listUrls[0]?.searchParams;
    expect(query?.get('take')).toBe('3');
    expect(query?.get('skip')).toBe('2');
    expect(JSON.parse(query?.get('filter') ?? 'null')).toEqual({
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldTitle', operator: 'is', value: 'A&B' }],
    });
    expect(JSON.parse(query?.get('orderBy') ?? 'null')).toEqual([
      { fieldId: 'fldTitle', order: 'desc' },
    ]);
    const url = 'https://bridge.test/api/table/tblAudit/record';
    expect(calls).toEqual([
      [url, 'POST', expect.objectContaining({ records: [{ fields: { fldTitle: 'initial' } }] })],
      [
        url + '/rec1',
        'PATCH',
        expect.objectContaining({ record: { fields: { fldTitle: 'updated' } } }),
      ],
      [url + '/rec1', 'DELETE', undefined],
    ]);
  });
  it('reports generated claims, email grants and outstanding configuration accurately', () => {
    const { ir, gmail } = fixture();
    for (const hasDomainImportPath of [false, true]) {
      const { report } = emitDomainHandoff(ir, {
        hasDomainImportPath,
        preflight: { integrations: [{ ...gmail, status: 'present', grantStatus: 'granted' }] },
      });
      expect(report.claimed).toContainEqual(
        expect.objectContaining({ area: 'reactive_workflows_and_policies', count: 2 })
      );
      for (const id of ['workflow:Notify', 'scope:policies', 'integration:MAIL'])
        expect(report.obligations.find((o) => o.id === id)?.severity).toBe('info');
    }
    const noMail = { ...ir, integrations: [] };
    const noSteps = { ...noMail, workflows: ir.workflows.map((w) => ({ ...w, steps: [] })) };
    expect(
      emitDomainHandoff(noSteps, { hasDomainImportPath: false }).report.obligations.find(
        (o) => o.id === 'workflow:Notify'
      )?.severity
    ).toBe('info');
    expect(
      emitDomainHandoff(noMail).report.obligations.find((o) => o.id === 'workflow:Notify')?.severity
    ).toBe('required');
    for (const options of [
      { schemaOnly: true },
      { effectRuntime: false, hasDomainImportPath: false },
    ]) {
      const { report } = emitDomainHandoff(ir, options);
      expect(report.claimed.some((c) => c.area === 'reactive_workflows_and_policies')).toBe(false);
      expect(report.obligations.find((o) => o.id === 'scope:policies')?.severity).toBe('required');
    }
  });
});
