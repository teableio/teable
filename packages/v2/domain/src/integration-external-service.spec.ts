import {
  getExportFn,
  loadGeneratedNextFiles,
  typecheckVirtualTargetFiles,
} from './__test-helpers__/generated-target';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';

import { describe, expect, it } from 'vitest';

import {
  assembleModel,
  Command,
  compileDomainSync,
  DomainCompileError,
  DomainCredentialsService,
  DomainServiceError,
  emitDomainContractSummary,
  emitDomainHandoff,
  Entity,
  ExternalService,
  generateTargetArtifacts,
  id,
  Integration,
  Model,
  primary,
  runDomainStories,
  Story,
} from './index';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function provideUnknownLayer(layer: unknown) {
  return <A, E, EOut = DomainServiceError>(
    eff: Effect.Effect<A, E, unknown>
  ): Effect.Effect<A, E | EOut | Error, never> => {
    const provided: unknown = Reflect.apply(Effect.provide, Effect, [eff, layer]);
    return isEffectForTest<A, E | EOut | Error>(provided)
      ? provided
      : Effect.fail(new Error('Expected Effect from Effect.provide'));
  };
}

function isEffectForTest<A, E>(val: unknown): val is Effect.Effect<A, E> {
  return Effect.isEffect(val);
}

describe('Integration.use + ExternalService auto-synthesized Live Layer & L2 Codegen', () => {
  it('executes ExternalService.fromIntegration (action, endpoint, execute, mappers) via autoLiveLayer and DomainCredentialsService.mock', async () => {
    const SlackConn = Integration.use('slack', {
      alias: 'SLACK_NOTIFY',
      source: 'composio',
    });
    const GoogleConn = Integration.use('googlecalendar', {
      alias: 'GCAL_SYNC',
      source: 'native',
    });

    const SlackNotifier = ExternalService.fromIntegration('SlackNotifier', SlackConn, {
      description: 'Auto-synthesized Slack action + proxy REST client',
      operations: {
        postAlert: {
          action: 'SLACK_SENDS_A_MESSAGE',
          input: Schema.Struct({ channel: Schema.String, text: Schema.String }),
          output: Schema.Struct({ messageTs: Schema.String }),
          mapInput: (input: { readonly channel: string; readonly text: string }) => ({
            channel_id: input.channel,
            message: input.text,
          }),
          mapOutput: (raw) => {
            const obj = isPlainRecord(raw) ? raw : {};
            return { messageTs: String(obj['ts'] ?? 'missing') };
          },
        },
        lookupUser: {
          endpoint: '/api/users.lookupByEmail',
          method: 'get',
          input: Schema.Struct({ email: Schema.String }),
          output: Schema.Struct({ memberCode: Schema.String }),
          mapInput: () => undefined,
          mapParameters: (input: { readonly email: string }) => [
            { name: 'email', value: input.email, in: 'query' },
          ],
          mapOutput: (raw) => {
            const obj = isPlainRecord(raw) ? raw : {};
            const user = isPlainRecord(obj['user']) ? obj['user'] : {};
            return { memberCode: String(user['id'] ?? 'unknown') };
          },
        },
      },
    });

    const CalendarClient = ExternalService.define('CalendarClient', {
      integration: GoogleConn,
      operations: {
        listPrimary: {
          input: Schema.Struct({ maxResults: Schema.Number }),
          output: Schema.Struct({ provider: Schema.String, count: Schema.Number }),
          execute: (input: { readonly maxResults: number }, ctx) =>
            Effect.gen(function* () {
              const tok = yield* ctx.getToken();
              return { provider: `${tok.provider}:${ctx.alias}`, count: input.maxResults };
            }),
        },
      },
    });

    // 1. Live fetchImpl execution
    const seenRequests: Array<{ readonly url: string; readonly body: unknown }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const parsedBody: unknown =
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      seenRequests.push({ url: String(url), body: parsedBody });
      if (isPlainRecord(parsedBody) && parsedBody['toolSlug'] === 'SLACK_SENDS_A_MESSAGE') {
        return new Response(JSON.stringify({ data: { ts: '1700000123.45' }, error: null }), {
          status: 200,
        });
      }
      if (isPlainRecord(parsedBody) && parsedBody['endpoint'] === '/api/users.lookupByEmail') {
        return new Response(JSON.stringify({ data: { user: { id: 'U_ALICE_42' } }, error: null }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          accessToken: 'oauth-test-token-gcal',
          provider: 'googlecalendar',
          credentialId: 'crd_1',
          alias: 'GCAL_SYNC',
        }),
        { status: 200 }
      );
    };

    const credsCfg = {
      baseUrl: 'https://teable.test/',
      token: 'app_tok_1',
      appId: 'app_123',
      fetchImpl,
    };

    const slackRes = await Effect.runPromise(
      Effect.gen(function* () {
        const posted = yield* SlackNotifier.use((s) =>
          s.postAlert({ channel: '#alerts', text: 'Deploy OK' })
        );
        const user = yield* SlackNotifier.use((s) => s.lookupUser({ email: 'alice@co.io' }));
        return { posted, user };
      }).pipe(Effect.provide(SlackNotifier.autoLiveLayer(credsCfg)))
    );

    expect(slackRes.posted).toEqual({ messageTs: '1700000123.45' });
    expect(slackRes.user).toEqual({ memberCode: 'U_ALICE_42' });
    expect(seenRequests).toEqual([
      {
        url: 'https://teable.test/api/credential/resource/app/app_123/composio-call',
        body: {
          alias: 'SLACK_NOTIFY',
          toolSlug: 'SLACK_SENDS_A_MESSAGE',
          arguments: { channel_id: '#alerts', message: 'Deploy OK' },
        },
      },
      {
        url: 'https://teable.test/api/credential/resource/app/app_123/composio-call',
        body: {
          alias: 'SLACK_NOTIFY',
          endpoint: '/api/users.lookupByEmail',
          method: 'GET',
          parameters: [{ name: 'email', value: 'alice@co.io', in: 'query' }],
        },
      },
    ]);

    // 2. Native execute via DomainCredentialsService.mock
    const calLayer = CalendarClient.autoLiveLayer?.().pipe(
      Layer.provide(
        DomainCredentialsService.mock({
          getConnectionToken: (alias) =>
            Effect.succeed({
              accessToken: 'mock-oauth-tok',
              provider: 'google',
              credentialId: 'crd_mock',
              alias,
            }),
        })
      )
    );
    expect(calLayer).toBeDefined();
    const calOut = await Effect.runPromise(
      CalendarClient.use((c) => c.listPrimary({ maxResults: 7 })).pipe(Effect.provide(calLayer!))
    );
    expect(calOut).toEqual({ provider: 'google:GCAL_SYNC', count: 7 });

    // 3. endpoint error normalizes cleanly to DomainServiceError
    const failingLayer = SlackNotifier.autoLiveLayer({
      baseUrl: 'https://teable.test/',
      token: 'app_tok_1',
      appId: 'app_123',
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: null, error: 'user_not_found', logId: 'log_99' }), {
          status: 200,
        }),
    });
    const failedOutcome = await Effect.runPromise(
      Effect.result(
        SlackNotifier.use((s) => s.lookupUser({ email: 'missing@co.io' })).pipe(
          Effect.provide(failingLayer)
        )
      )
    );
    expect(Result.isFailure(failedOutcome)).toBe(true);
    if (Result.isFailure(failedOutcome)) {
      expect(failedOutcome.failure).toBeInstanceOf(DomainServiceError);
      expect(String(failedOutcome.failure.message)).toContain('user_not_found');
    }

    // 4. Compatible with Story.stubExternal + Story.expectExternalCall
    const Incident = Entity('Incident', {
      title: Schema.NonEmptyString.pipe(primary),
      slackTs: Schema.optional(Schema.String),
    });
    const notifyIncident = Command.custom('notifyIncident', {
      target: Incident,
      input: Schema.Struct({ id: id(Incident), channel: Schema.String }),
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const rec = yield* ctx.load(Incident, input.id);
          const sent = yield* SlackNotifier.use((s) =>
            s.postAlert({ channel: input.channel, text: rec?.title ?? '' })
          );
          return yield* ctx.patch(Incident, input.id, { slackTs: sent.messageTs });
        }),
    });
    const story = Story.define('notify-incident-via-slack-integration')
      .given({ Incident: [{ id: 'inc1', title: 'DB Spike' }] })
      .stubExternal(SlackNotifier, 'postAlert', { messageTs: '1700009999.00' })
      .when(notifyIncident, { id: '$inc1', channel: '#ops' })
      .expectOk()
      .expectExternalCall(SlackNotifier, 'postAlert');
    const model = assembleModel('SlackIncidentApp', {
      Incident,
      notifyIncident,
      SlackNotifier,
      story,
    });
    const summary = await runDomainStories(model, [story], { mode: 'memory' });
    expect(summary.total).toBe(1);
    expect(summary.passed).toBe(1);
  });

  it('auto-discovers bound Integration.use, merges action slugs, and rejects invalid bindings in compiler', () => {
    const SlackConn = Integration.use('slack', {
      alias: 'SLACK_AUTO',
      source: 'composio',
      actions: ['SLACK_LIST_CHANNELS'],
    });
    const SlackSvc = ExternalService.fromIntegration('SlackSvc', SlackConn, {
      operations: {
        sendMessage: {
          action: 'SLACK_SENDS_A_MESSAGE',
          input: Schema.Struct({ channel: Schema.String, text: Schema.String }),
        },
        postWebhook: {
          endpoint: '/chat.postMessage',
          input: Schema.Struct({ channel: Schema.String, text: Schema.String }),
        },
      },
    });
    const Task = Entity('BoundTask', { title: Schema.NonEmptyString.pipe(primary) });
    // Note: SlackConn is NOT passed directly into assembleModel — auto-discovered from SlackSvc!
    const assembled = assembleModel('AutoDiscoverApp', { Task, SlackSvc });
    expect(assembled.integrations).toHaveLength(1);
    const ir = compileDomainSync(assembled);
    expect(ir.integrations).toEqual([
      expect.objectContaining({
        toolkit: 'slack',
        alias: 'SLACK_AUTO',
        actions: ['SLACK_LIST_CHANNELS', 'SLACK_SENDS_A_MESSAGE'],
      }),
    ]);
    expect(ir.externalServices).toEqual([
      expect.objectContaining({
        name: 'SlackSvc',
        integration: {
          toolkit: 'slack',
          alias: 'SLACK_AUTO',
          source: 'composio',
          autoSynthesized: true,
          selfContainedSynthesizable: true,
        },
        operations: [
          {
            name: 'sendMessage',
            binding: { kind: 'action', toolSlug: 'SLACK_SENDS_A_MESSAGE' },
          },
          {
            name: 'postWebhook',
            binding: { kind: 'endpoint', endpoint: '/chat.postMessage', method: 'POST' },
          },
        ],
      }),
    ]);

    // Compiler catches native integration using composio action
    const NativeConn = Integration.use('googlecalendar', { alias: 'GCAL_ONLY', source: 'native' });
    const BadNativeSvc = ExternalService.fromIntegration('BadNativeSvc', NativeConn, {
      operations: {
        badAction: { action: 'GCAL_CREATE_EVENT' },
      },
    });
    expect(() =>
      compileDomainSync(
        Model('BadNativeModel', { entities: [Task], externalServices: [BadNativeSvc] })
      )
    ).toThrow(DomainCompileError);

    // Compiler catches duplicate alias across distinct toolkits
    const OtherToolkit = Integration.use('github', { alias: 'SLACK_AUTO', source: 'composio' });
    expect(() =>
      compileDomainSync(
        Model('AliasConflict', {
          entities: [Task],
          integrations: [OtherToolkit],
          externalServices: [SlackSvc],
        })
      )
    ).toThrow(DomainCompileError);
  });

  it('generates self-contained domainExternalServices & createAutoExternalServiceLayers across targets, auto-wires Mode A runtime-live, and respects services-custom precedence', async () => {
    const SlackConn = Integration.use('slack', {
      alias: 'SLACK_OPS',
      source: 'composio',
    });
    const SlackBot = ExternalService.fromIntegration('SlackBot', SlackConn, {
      operations: {
        sendMessage: {
          action: 'SLACK_SENDS_A_MESSAGE',
          input: Schema.Struct({ channel: Schema.String, text: Schema.String }),
          output: Schema.Struct({ ts: Schema.String }),
        },
        pingApi: {
          endpoint: '/api.test',
          method: 'POST',
          input: Schema.Struct({ foo: Schema.String }),
          output: Schema.Struct({ ok: Schema.Boolean }),
        },
      },
    });
    const NativeConn = Integration.use('notion', { alias: 'NOTION_OAUTH', source: 'native' });
    const NotionCustom = ExternalService.fromIntegration('NotionCustom', NativeConn, {
      operations: {
        whoAmI: {
          output: Schema.Struct({ botName: Schema.String }),
          execute: (_input, ctx) =>
            Effect.map(ctx.getToken(), (tok) => ({ botName: `tok:${tok.accessToken}` })),
        },
      },
    });
    const UnboundSvc = ExternalService.define('ManualAudit', {
      operations: { record: { input: Schema.Struct({ msg: Schema.String }) } },
    });

    const Ticket = Entity('OpsTicket', {
      title: Schema.NonEmptyString.pipe(primary),
      slackTs: Schema.optional(Schema.String),
    });
    const TicketIdSchema = id(Ticket);
    const updateTicket = Command.update('updateOpsTicket', {
      target: Ticket,
      input: Schema.Struct({
        id: TicketIdSchema,
        slackTs: Schema.optional(Schema.String),
      }),
    });
    const postTicketAlert = Command.custom('postTicketAlert', {
      target: Ticket,
      input: Schema.Struct({ id: TicketIdSchema, channel: Schema.String }),
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const rec = yield* ctx.load(Ticket, input.id);
          const sent = yield* SlackBot.use((s) =>
            s.sendMessage({ channel: input.channel, text: rec?.title ?? '' })
          );
          return yield* ctx.patch(Ticket, input.id, { slackTs: sent.ts });
        }),
    });

    const model = assembleModel('AutoGlueTargets', {
      Ticket,
      updateTicket,
      postTicketAlert,
      SlackBot,
      NotionCustom,
      UnboundSvc,
    });
    const ir = compileDomainSync(model);

    const virtualModelTs = [
      "import * as Effect from 'effect/Effect';",
      "import * as Schema from 'effect/Schema';",
      "import { assembleModel, Command, Entity, ExternalService, id, Integration, primary } from '@teable/v2-domain';",
      "const Ticket = Entity('OpsTicket', {",
      '  title: Schema.NonEmptyString.pipe(primary),',
      '  slackTs: Schema.optional(Schema.String),',
      '});',
      "const SlackConn = Integration.use('slack', { alias: 'SLACK_OPS', source: 'composio' });",
      "export const SlackBot = ExternalService.fromIntegration('SlackBot', SlackConn, {",
      '  operations: {',
      '    sendMessage: {',
      "      action: 'SLACK_SENDS_A_MESSAGE',",
      '      input: Schema.Struct({ channel: Schema.String, text: Schema.String }),',
      '      output: Schema.Struct({ ts: Schema.String }),',
      '    },',
      '    pingApi: {',
      "      endpoint: '/api.test',",
      "      method: 'POST',",
      '      input: Schema.Struct({ foo: Schema.String }),',
      '      output: Schema.Struct({ ok: Schema.Boolean }),',
      '    },',
      '  },',
      '});',
      "const NativeConn = Integration.use('notion', { alias: 'NOTION_OAUTH', source: 'native' });",
      "const NotionCustom = ExternalService.fromIntegration('NotionCustom', NativeConn, {",
      '  operations: {',
      '    whoAmI: {',
      '      output: Schema.Struct({ botName: Schema.String }),',
      '      execute: (_input, ctx) => Effect.map(ctx.getToken(), (t) => ({ botName: t.accessToken })),',
      '    },',
      '  },',
      '});',
      "export const UnboundSvc = ExternalService.define('ManualAudit', {",
      '  operations: { record: { input: Schema.Struct({ msg: Schema.String }) } },',
      '});',
      "const updateTicket = Command.update('updateOpsTicket', {",
      '  target: Ticket,',
      '  input: Schema.Struct({ id: id(Ticket), slackTs: Schema.optional(Schema.String) }),',
      '});',
      "const postTicketAlert = Command.custom('postTicketAlert', {",
      '  target: Ticket,',
      '  input: Schema.Struct({ id: id(Ticket), channel: Schema.String }),',
      '  decide: (ctx, input) => Effect.gen(function* () {',
      '    const rec = yield* ctx.load(Ticket, input.id);',
      "    const sent = yield* SlackBot.use((s) => s.sendMessage({ channel: input.channel, text: rec?.title ?? '' }));",
      '    return yield* ctx.patch(Ticket, input.id, { slackTs: sent.ts });',
      '  }),',
      '});',
      "export const model = assembleModel('AutoGlueTargets', { Ticket, updateTicket, postTicketAlert, SlackBot, NotionCustom, UnboundSvc });",
    ].join('\n');

    const nextFiles = generateTargetArtifacts('nextjs', ir, {
      domainImportPath: './domain-model',
    });
    const tanFiles = generateTargetArtifacts('tanstack', ir, {
      domainImportPath: './domain-model',
    });
    const standaloneFiles = generateTargetArtifacts('standalone', ir, {
      domainImportPath: './domain-model',
    });

    expect(
      typecheckVirtualTargetFiles({
        tag: 'nextjs',
        files: [...nextFiles, { path: 'lib/domain/domain-model.ts', content: virtualModelTs }],
      })
    ).toEqual([]);
    expect(
      typecheckVirtualTargetFiles({
        tag: 'tanstack',
        files: [...tanFiles, { path: 'src/domain/domain-model.ts', content: virtualModelTs }],
      })
    ).toEqual([]);
    expect(
      typecheckVirtualTargetFiles({
        tag: 'standalone',
        files: [...standaloneFiles, { path: 'server/domain-model.ts', content: virtualModelTs }],
      })
    ).toEqual([]);

    // Self-contained Mode B runtime check: createAutoExternalServiceLayers satisfies SlackBot.use by key!
    const servicesLiveFile = nextFiles.find((f) => f.path === 'lib/domain/services-live.ts')!;
    expect(servicesLiveFile.content).not.toMatch(/from\s+['"]@teable\/v2-domain['"]/);
    expect(servicesLiveFile.content).toContain('export const domainExternalServices =');
    expect(servicesLiveFile.content).toContain('export function createAutoExternalServiceLayers(');

    const domainExports: Record<string, unknown> = { model, SlackBot };
    const loadDefault = loadGeneratedNextFiles(nextFiles, {}, domainExports);
    const servicesLiveMod = loadDefault('lib/domain/services-live.ts');
    const createAutoLayers = getExportFn(servicesLiveMod, 'createAutoExternalServiceLayers');
    const modeBCalls: Array<unknown> = [];
    const modeBFetch: typeof fetch = async (_url, init) => {
      const parsed: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      modeBCalls.push(parsed);
      if (isPlainRecord(parsed) && parsed['endpoint'] === '/api.test') {
        return new Response(JSON.stringify({ data: { ok: true }, error: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { ts: 'ts_mode_b_9' }, error: null }), {
        status: 200,
      });
    };
    const modeBLayers = createAutoLayers({
      baseUrl: 'https://teable.test',
      token: 'tok_b',
      appId: 'app_b',
      fetchImpl: modeBFetch,
    });
    expect(Array.isArray(modeBLayers)).toBe(true);
    const firstLayer = Array.isArray(modeBLayers) ? modeBLayers[0] : undefined;
    expect(firstLayer).toBeDefined();
    const modeBOut = await Effect.runPromise(
      Effect.gen(function* () {
        const a = yield* SlackBot.use((s) => s.sendMessage({ channel: '#deploy', text: 'mode-b' }));
        const b = yield* SlackBot.use((s) => s.pingApi({ foo: 'bar' }));
        return { a, b };
      }).pipe(provideUnknownLayer(firstLayer))
    );
    expect(modeBOut).toEqual({ a: { ts: 'ts_mode_b_9' }, b: { ok: true } });
    expect(modeBCalls).toHaveLength(2);

    // Mode A runtime-live auto-wires SlackBot via buildAutoExternalServicesLayers (with ZERO custom code in services-custom.ts)
    const runtimeLiveFile = nextFiles.find((f) => f.path === 'lib/domain/runtime-live.ts')!;
    const servicesCustomFile = nextFiles.find((f) => f.path === 'lib/domain/services-custom.ts')!;
    expect(runtimeLiveFile.content).toContain('buildAutoExternalServicesLayers');
    expect(servicesCustomFile.content).toContain('[auto-wired via SLACK_OPS]');

    const prevEnv = {
      TEABLE_API_URL: process.env['TEABLE_API_URL'],
      TEABLE_APP_TOKEN: process.env['TEABLE_APP_TOKEN'],
      TEABLE_APP_ID: process.env['TEABLE_APP_ID'],
      fetch: globalThis.fetch,
    };
    const modeAFetchBodies: Array<unknown> = [];
    process.env['TEABLE_API_URL'] = 'https://app.teable.test';
    process.env['TEABLE_APP_TOKEN'] = 'app_tok_mode_a';
    process.env['TEABLE_APP_ID'] = 'app_mode_a';
    globalThis.fetch = async (_input, init) => {
      const parsed: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      modeAFetchBodies.push(parsed);
      return new Response(
        JSON.stringify({ data: { ts: 'auto_ts:Cache eviction spike' }, error: null }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      const runtimeExports = loadDefault('lib/domain/runtime.ts');
      const runtimeLiveExports = loadDefault('lib/domain/runtime-live.ts');
      const effectsExports = loadDefault('lib/domain/effects.ts');
      const ticketId = Schema.decodeUnknownSync(TicketIdSchema)('recTkt1');
      const patchedRecords: Array<Record<string, unknown>> = [];
      const stubRepo = {
        getEntityRecord: (entity: string, recordId: string) =>
          Effect.succeed(
            entity === 'OpsTicket' && recordId === ticketId
              ? { id: recordId, title: 'Cache eviction spike' }
              : undefined
          ),
        listEntityRecords: () => Effect.succeed([]),
        executeQuery: () => Effect.succeed([]),
        executeCommand: (_cmd: string, input: Record<string, unknown>) => {
          patchedRecords.push(input);
          return Effect.succeed({ id: ticketId, ...input });
        },
      };
      const repoTag = runtimeExports['DomainRepositoryService'];
      const configuredDefaultLayer = getExportFn(
        runtimeLiveExports,
        'makeConfiguredDomainAppLayer'
      )({
        repositoryLayer: Reflect.apply(Layer.succeed, Layer, [repoTag, stubRepo]),
        authLayer: runtimeExports['AnonymousDomainAuthLayer'],
      });
      const rtDefault = getExportFn(
        runtimeExports,
        'createDomainAppRuntime'
      )(configuredDefaultLayer);
      const runDomainAction = getExportFn(effectsExports, 'runDomainAction');
      const postTicketAlertEffect = getExportFn(effectsExports, 'postTicketAlertEffect');
      const autoRes = await Promise.resolve(
        runDomainAction(rtDefault, postTicketAlertEffect({ id: ticketId, channel: '#inc' }))
      );
      expect(autoRes).toMatchObject({ ok: true });
      expect(patchedRecords[0]).toMatchObject({ slackTs: 'auto_ts:Cache eviction spike' });
      expect(modeAFetchBodies).toEqual([
        {
          alias: 'SLACK_OPS',
          toolSlug: 'SLACK_SENDS_A_MESSAGE',
          arguments: { channel: '#inc', text: 'Cache eviction spike' },
        },
      ]);

      // Custom services-custom.ts override takes precedence over auto-synthesized layer
      const customOverrideSrc = [
        "import * as Effect from 'effect/Effect';",
        "import type { LiveDomainServicesOverrides } from './services-live';",
        "import { SlackBot } from './domain-model';",
        'export function getCustomDomainServicesOverrides(): LiveDomainServicesOverrides {',
        '  return {',
        '    layers: [',
        '      SlackBot.live({',
        '        sendMessage: ({ channel }) => Effect.succeed({ ts: `custom_override:${channel}` }),',
        '        pingApi: () => Effect.succeed({ ok: true }),',
        '      }),',
        '    ],',
        '  };',
        '}',
      ].join('\n');
      const loadOverride = loadGeneratedNextFiles(
        nextFiles,
        { 'lib/domain/services-custom.ts': customOverrideSrc },
        domainExports
      );
      const rtExportsOv = loadOverride('lib/domain/runtime.ts');
      const rtLiveExportsOv = loadOverride('lib/domain/runtime-live.ts');
      const effectsExportsOv = loadOverride('lib/domain/effects.ts');
      const configuredOverrideLayer = getExportFn(
        rtLiveExportsOv,
        'makeConfiguredDomainAppLayer'
      )({
        repositoryLayer: Reflect.apply(Layer.succeed, Layer, [
          rtExportsOv['DomainRepositoryService'],
          stubRepo,
        ]),
        authLayer: rtExportsOv['AnonymousDomainAuthLayer'],
      });
      const rtOverride = getExportFn(
        rtExportsOv,
        'createDomainAppRuntime'
      )(configuredOverrideLayer);
      const overrideRes = await Promise.resolve(
        getExportFn(effectsExportsOv, 'runDomainAction')(
          rtOverride,
          getExportFn(
            effectsExportsOv,
            'postTicketAlertEffect'
          )({
            id: ticketId,
            channel: '#vip',
          })
        )
      );
      expect(overrideRes).toMatchObject({ ok: true });
      expect(patchedRecords[1]).toMatchObject({ slackTs: 'custom_override:#vip' });
    } finally {
      if (prevEnv.TEABLE_API_URL === undefined) delete process.env['TEABLE_API_URL'];
      else process.env['TEABLE_API_URL'] = prevEnv.TEABLE_API_URL;
      if (prevEnv.TEABLE_APP_TOKEN === undefined) delete process.env['TEABLE_APP_TOKEN'];
      else process.env['TEABLE_APP_TOKEN'] = prevEnv.TEABLE_APP_TOKEN;
      if (prevEnv.TEABLE_APP_ID === undefined) delete process.env['TEABLE_APP_ID'];
      else process.env['TEABLE_APP_ID'] = prevEnv.TEABLE_APP_ID;
      globalThis.fetch = prevEnv.fetch;
    }

    // Handoff boundaries:
    // - Mode A (hasDomainImportPath: true): both SlackBot & NotionCustom are `info`, UnboundSvc is `required`
    // - Mode B (hasDomainImportPath: false): SlackBot (action/endpoint) is `info`, NotionCustom (custom execute) & UnboundSvc are `required`
    const modeAHandoff = emitDomainHandoff(ir, { target: 'nextjs', hasDomainImportPath: true });
    expect(
      modeAHandoff.report.obligations.find((o) => o.id === 'externalService:SlackBot')?.severity
    ).toBe('info');
    expect(
      modeAHandoff.report.obligations.find((o) => o.id === 'externalService:NotionCustom')?.severity
    ).toBe('info');
    expect(
      modeAHandoff.report.obligations.find((o) => o.id === 'externalService:ManualAudit')?.severity
    ).toBe('required');

    const modeBHandoff = emitDomainHandoff(ir, { target: 'nextjs', hasDomainImportPath: false });
    expect(
      modeBHandoff.report.obligations.find((o) => o.id === 'externalService:SlackBot')?.severity
    ).toBe('info');
    expect(
      modeBHandoff.report.obligations.find((o) => o.id === 'externalService:NotionCustom')?.severity
    ).toBe('required');
    expect(
      modeBHandoff.report.obligations.find((o) => o.id === 'externalService:ManualAudit')?.severity
    ).toBe('required');

    const contractSummary = emitDomainContractSummary(ir, {
      handoff: { target: 'nextjs', hasDomainImportPath: true },
    });
    expect(contractSummary).toContain('## External Services');
    expect(contractSummary).toContain('[auto-wired via `SLACK_OPS` (slack)]');
    expect(contractSummary).toContain('**ManualAudit** [manual]');
  }, 45_000);
});
