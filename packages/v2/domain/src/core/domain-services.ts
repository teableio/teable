import {
  readDomainRuntimeEnv as readServiceRuntimeEnv,
  emailIntegrationArguments,
  emailSendResult,
  sendDomainEmailToWebhook,
  sendDomainEmailToResend,
  sendDomainEmailFromEnv,
  type DomainEmailSendOpts,
  type DomainEmailSendResult,
  type EmailTransportOptions,
  type EmailWebhookOptions,
  type EmailResendOptions,
} from '../shared/email';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Ref from 'effect/Ref';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  DomainCompileError,
  DomainServiceError,
  ForbiddenError,
  UnauthorizedError,
  type DomainRepoError,
} from './errors';
import type { IntegrationProviderSource, IntegrationUseDef } from './platform-assets-dsl';
import {
  RecordIdSchema,
  withActorHelpers,
  type DomainActor,
  type DomainAttachmentInput,
  type DomainAttachmentItem,
  type DomainSession,
  type RecordId,
} from './primitives';
import type { CompiledQueryIR, QueryPredicateIR } from './types';

export { DomainServiceError };

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Shared Trace & Repository Boundary Types
// ---------------------------------------------------------------------------

export type DomainServiceTraceKind =
  | 'command'
  | 'query'
  | 'workflow'
  | 'email'
  | 'http'
  | 'ai'
  | 'clock'
  | 'external'
  | 'story'
  | (string & Record<never, never>);

export type DomainServiceTraceEvent = {
  readonly kind: DomainServiceTraceKind;
  readonly name: string;
  readonly timestamp?: string;
  readonly ok?: boolean;
  readonly durationMs?: number;
  readonly detail?: Readonly<Record<string, unknown>>;
};

export type DomainStoredRecord = {
  readonly id: RecordId;
} & Readonly<Record<string, unknown>>;

export type DomainRepositoryListOptions = {
  readonly limit?: number;
  readonly offset?: number;
  readonly sort?: ReadonlyArray<{ readonly field: string; readonly order: 'asc' | 'desc' }>;
  readonly where?: ReadonlyArray<QueryPredicateIR>;
  readonly conjunction?: 'and' | 'or';
};

export type DomainQueryScope = {
  readonly where?: ReadonlyArray<QueryPredicateIR>;
  readonly conjunction?: 'and' | 'or';
  readonly hiddenFields?: ReadonlyArray<string>;
};

export type DomainRepositoryQueryResult = {
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly total: number;
};

export type DomainBusEvent = {
  readonly name: string;
  readonly channel?: string;
  readonly entity?: string;
  readonly recordId?: RecordId;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly emittedAt: string;
};

export type DomainAuthResolveSpec = {
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly session?: DomainSession | null;
};

// ---------------------------------------------------------------------------
// 0. CurrentActor, DomainRepository, DomainEventBus, DomainAuthResolver
// ---------------------------------------------------------------------------

export class CurrentActor extends Context.Service<CurrentActor, DomainActor | null>()(
  '@teable/v2-domain/CurrentActor'
) {
  static live(session: DomainSession | DomainActor | null): Layer.Layer<CurrentActor> {
    return Layer.succeed(CurrentActor, withActorHelpers(session));
  }

  static readonly anonymous: Layer.Layer<CurrentActor> = Layer.succeed(CurrentActor, null);

  static mock(session: DomainSession | DomainActor | null): Layer.Layer<CurrentActor> {
    return Layer.succeed(CurrentActor, withActorHelpers(session));
  }
}

export type DomainRepositoryShape = {
  readonly load: (
    entity: string,
    id: RecordId | string
  ) => Effect.Effect<DomainStoredRecord | undefined, DomainRepoError>;
  readonly list: (
    entity: string,
    opts?: DomainRepositoryListOptions
  ) => Effect.Effect<ReadonlyArray<DomainStoredRecord>, DomainRepoError>;
  readonly query: (
    queryIr: CompiledQueryIR,
    params?: Readonly<Record<string, unknown>>,
    scope?: DomainQueryScope
  ) => Effect.Effect<DomainRepositoryQueryResult, DomainRepoError>;
  readonly insert: (
    entity: string,
    data: Readonly<Record<string, unknown>>
  ) => Effect.Effect<DomainStoredRecord, DomainRepoError>;
  readonly patch: (
    entity: string,
    id: RecordId | string,
    patch: Readonly<Record<string, unknown>>
  ) => Effect.Effect<DomainStoredRecord, DomainRepoError>;
  readonly remove: (entity: string, id: RecordId | string) => Effect.Effect<void, DomainRepoError>;
  readonly uploadAttachment: (
    input: DomainAttachmentInput
  ) => Effect.Effect<DomainAttachmentItem, DomainRepoError>;
};

export class DomainRepository extends Context.Service<DomainRepository, DomainRepositoryShape>()(
  '@teable/v2-domain/DomainRepository'
) {
  static live(impl: DomainRepositoryShape): Layer.Layer<DomainRepository> {
    return Layer.succeed(DomainRepository, impl);
  }
}

export type DomainEventBusShape = {
  readonly publish: (event: DomainBusEvent) => Effect.Effect<void, never>;
  readonly subscribe: (
    handler: (event: DomainBusEvent) => Effect.Effect<void, never>
  ) => Effect.Effect<() => Effect.Effect<void, never>, never>;
  readonly published: () => Effect.Effect<ReadonlyArray<DomainBusEvent>, never>;
};

export class DomainEventBus extends Context.Service<DomainEventBus, DomainEventBusShape>()(
  '@teable/v2-domain/DomainEventBus'
) {
  static live(impl: DomainEventBusShape): Layer.Layer<DomainEventBus> {
    return Layer.succeed(DomainEventBus, impl);
  }

  static inMemory(): Layer.Layer<DomainEventBus> {
    return makeInMemoryEventBusLayer();
  }
}

export function makeInMemoryEventBus(): Effect.Effect<DomainEventBusShape, never> {
  return Effect.gen(function* () {
    const eventsRef = yield* Ref.make<ReadonlyArray<DomainBusEvent>>([]);
    const subscribersRef = yield* Ref.make<
      ReadonlyArray<(event: DomainBusEvent) => Effect.Effect<void, never>>
    >([]);

    const service: DomainEventBusShape = {
      publish(event) {
        return Effect.gen(function* () {
          yield* Ref.update(eventsRef, (prev) => [...prev, event]);
          const handlers = yield* Ref.get(subscribersRef);
          for (const handler of handlers) {
            yield* handler(event);
          }
        });
      },
      subscribe(handler) {
        return Effect.gen(function* () {
          yield* Ref.update(subscribersRef, (prev) => [...prev, handler]);
          return () =>
            Ref.update(subscribersRef, (prev) => prev.filter((item) => item !== handler));
        });
      },
      published() {
        return Ref.get(eventsRef);
      },
    };

    return service;
  });
}

export function makeInMemoryEventBusLayer(): Layer.Layer<DomainEventBus> {
  return Layer.effect(DomainEventBus, makeInMemoryEventBus());
}

export type DomainAuthResolverShape = {
  readonly resolve: (
    spec?: DomainAuthResolveSpec
  ) => Effect.Effect<DomainSession | null, UnauthorizedError | ForbiddenError | DomainServiceError>;
};

export class DomainAuthResolver extends Context.Service<
  DomainAuthResolver,
  DomainAuthResolverShape
>()('@teable/v2-domain/DomainAuthResolver') {
  static live(impl: DomainAuthResolverShape): Layer.Layer<DomainAuthResolver> {
    return Layer.succeed(DomainAuthResolver, impl);
  }

  static mock(session: DomainSession | null): Layer.Layer<DomainAuthResolver> {
    return Layer.succeed(DomainAuthResolver, {
      resolve: (spec) => Effect.succeed(spec?.session !== undefined ? spec.session : session),
    });
  }
}

// ---------------------------------------------------------------------------
// 1. DomainEmailService
// ---------------------------------------------------------------------------

export type { DomainEmailSendOpts, DomainEmailSendResult } from '../shared/email';

type EmailIntegration = Pick<IntegrationUseDef, 'toolkit' | 'alias' | 'actions' | 'source'>;
export const EMAIL_INTEGRATION_TOOLKIT_PRESETS: Readonly<Record<string, string>> = {
  gmail: 'GMAIL_SEND_EMAIL',
  resend: 'RESEND_SEND_EMAIL',
  sendgrid: 'SENDGRID_SEND_EMAIL',
  outlook: 'OUTLOOK_SEND_MAIL',
  'microsoft-outlook': 'OUTLOOK_SEND_MAIL',
};
export function resolveEmailIntegrationSpec(integration: EmailIntegration) {
  const toolSlug = EMAIL_INTEGRATION_TOOLKIT_PRESETS[integration.toolkit.toLowerCase()];
  if (
    integration.source === 'native' ||
    typeof toolSlug !== 'string' ||
    (integration.actions.length && !integration.actions.includes(toolSlug))
  )
    return undefined;
  return { alias: integration.alias, toolSlug };
}
export function isEmailCapableIntegration(integration: EmailIntegration): boolean {
  return Boolean(resolveEmailIntegrationSpec(integration));
}
type EmailTraceOptions = { readonly onTrace?: (event: DomainServiceTraceEvent) => void };
function emailTransportLayer(
  send: (mail: DomainEmailSendOpts) => Promise<DomainEmailSendResult>,
  opts?: EmailTraceOptions
) {
  return DomainEmailService.live({
    send: (mail) =>
      Effect.tryPromise({
        try: () => send(mail),
        catch: (cause) =>
          new DomainServiceError(
            'DomainEmailService',
            cause instanceof Error ? cause.message : String(cause),
            { cause }
          ),
      }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => opts?.onTrace?.({ kind: 'email', name: 'send', ok: result.accepted }))
        )
      ),
  });
}
export function emailFromWebhook(opts: EmailWebhookOptions & EmailTraceOptions) {
  return emailTransportLayer((mail) => sendDomainEmailToWebhook(mail, opts), opts);
}
export function emailFromResend(opts: EmailResendOptions & EmailTraceOptions) {
  return emailTransportLayer((mail) => sendDomainEmailToResend(mail, opts), opts);
}
export function liveEmailFromEnv(opts?: EmailTransportOptions & EmailTraceOptions) {
  return emailTransportLayer((mail) => sendDomainEmailFromEnv(mail, opts), opts);
}
export function emailFromIntegration(
  integration: EmailIntegration,
  config?: TeableCredentialsConfig
) {
  return Layer.effect(
    DomainEmailService,
    Effect.gen(function* () {
      const layerCreds = yield* resolveRuntimeCredentialsService();
      const spec = resolveEmailIntegrationSpec(integration);
      return {
        send: (mail: DomainEmailSendOpts) =>
          Effect.gen(function* () {
            if (!spec)
              return yield* Effect.fail(
                new DomainServiceError(
                  'DomainEmailService',
                  'No email action configured for ' + integration.alias
                )
              );
            const creds = (yield* resolveRuntimeCredentialsService()) ?? layerCreds;
            const invoke = creds?.invokeAction ?? invokeTeableIntegrationAction;
            return emailSendResult(
              yield* invoke(
                spec.alias,
                spec.toolSlug,
                emailIntegrationArguments(spec.toolSlug, mail),
                config
              )
            );
          }),
      };
    })
  );
}
export function buildAutoEmailServiceLayer(
  integrations: ReadonlyArray<EmailIntegration> | undefined,
  config?: TeableCredentialsConfig
) {
  const integration = integrations?.find(isEmailCapableIntegration);
  return integration ? emailFromIntegration(integration, config) : undefined;
}

export type RecordedEmail = DomainEmailSendOpts & {
  readonly messageId: string;
  readonly sentAt: string;
};

export type DomainEmailServiceShape = {
  readonly send: (
    opts: DomainEmailSendOpts
  ) => Effect.Effect<DomainEmailSendResult, DomainServiceError>;
};

export class DomainEmailService extends Context.Service<
  DomainEmailService,
  DomainEmailServiceShape
>()('@teable/v2-domain/DomainEmailService') {
  static live(impl: DomainEmailServiceShape): Layer.Layer<DomainEmailService> {
    return Layer.succeed(DomainEmailService, impl);
  }

  static readonly fromIntegration = emailFromIntegration;
  static readonly fromWebhook = emailFromWebhook;
  static readonly fromResend = emailFromResend;
  static readonly liveFromEnv = liveEmailFromEnv;

  static unconfigured(): Layer.Layer<DomainEmailService> {
    return Layer.succeed(DomainEmailService, makeUnconfiguredEmailService());
  }

  static mock(opts?: DomainEmailMockOptions): DomainEmailMockHandle {
    return makeMockEmailService(opts);
  }
}

export function makeUnconfiguredEmailService(): DomainEmailServiceShape {
  return {
    send() {
      return Effect.fail(
        new DomainServiceError(
          'DomainEmailService',
          'Direct DomainEmailService is not configured in app runtime. Send business emails via a synced Teable Automation Workflow (Workflow.on), or provide a live DomainEmailService Layer (e.g. via lib/credentials.ts callConnection or SMTP) in buildDomainModelHooksLayer({ services: { email } }).'
        )
      );
    },
  };
}

export type DomainEmailMockOptions = {
  readonly onSend?: (
    opts: DomainEmailSendOpts
  ) => DomainEmailSendResult | Effect.Effect<DomainEmailSendResult, DomainServiceError>;
  readonly failWith?: string | DomainServiceError;
  readonly now?: () => Date;
  readonly onTrace?: (event: DomainServiceTraceEvent) => void;
};

export type DomainEmailMockHandle = {
  readonly service: DomainEmailServiceShape;
  readonly layer: Layer.Layer<DomainEmailService>;
  readonly getSentEmails: () => ReadonlyArray<RecordedEmail>;
  readonly clear: () => void;
};

function isDomainEmailServiceShape(value: unknown): value is DomainEmailServiceShape {
  return isObjectRecord(value) && typeof value.send === 'function';
}

export function makeMockEmailService(opts: DomainEmailMockOptions = {}): DomainEmailMockHandle {
  const sent: RecordedEmail[] = [];
  let seq = 1;
  const getNow = opts.now ?? (() => new Date());

  const service: DomainEmailServiceShape = {
    send(sendOpts) {
      if (opts.failWith !== undefined) {
        const err =
          opts.failWith instanceof DomainServiceError
            ? opts.failWith
            : new DomainServiceError('DomainEmailService', opts.failWith);
        opts.onTrace?.({
          kind: 'email',
          name: 'send',
          timestamp: getNow().toISOString(),
          ok: false,
          detail: { to: sendOpts.to, subject: sendOpts.subject, error: err.message },
        });
        return Effect.fail(err);
      }

      const defaultResult: DomainEmailSendResult = {
        messageId: `mock_msg_${seq++}`,
        accepted: true,
      };
      const raw = opts.onSend ? opts.onSend(sendOpts) : defaultResult;
      const eff = Effect.isEffect(raw) ? raw : Effect.succeed(raw);

      return Effect.tap(eff, (res) =>
        Effect.sync(() => {
          const sentAt = getNow().toISOString();
          sent.push({ ...sendOpts, messageId: res.messageId, sentAt });
          opts.onTrace?.({
            kind: 'email',
            name: 'send',
            timestamp: sentAt,
            ok: res.accepted,
            detail: { to: sendOpts.to, subject: sendOpts.subject, messageId: res.messageId },
          });
        })
      );
    },
  };

  return {
    service,
    layer: Layer.succeed(DomainEmailService, service),
    getSentEmails: () => [...sent],
    clear: () => {
      sent.length = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// 2. DomainHttpService
// ---------------------------------------------------------------------------

export type DomainHttpRequestOpts = {
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
};

export type DomainHttpResponse = {
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly data: unknown;
};

export type RecordedHttpRequest = DomainHttpRequestOpts & {
  readonly requestedAt: string;
  readonly response: DomainHttpResponse;
};

export type DomainHttpMockResponseSpec =
  | Partial<DomainHttpResponse>
  | ((
      req: DomainHttpRequestOpts
    ) =>
      | Partial<DomainHttpResponse>
      | Effect.Effect<Partial<DomainHttpResponse>, DomainServiceError>);

export type DomainHttpMockRoute = {
  readonly match: string | RegExp | ((req: DomainHttpRequestOpts) => boolean);
  readonly method?: string;
  readonly response: DomainHttpMockResponseSpec;
};

export type DomainHttpServiceShape = {
  readonly request: (
    opts: DomainHttpRequestOpts
  ) => Effect.Effect<DomainHttpResponse, DomainServiceError>;
};

export type DomainHttpLiveOptions = {
  readonly fetch?: typeof fetch;
  readonly onTrace?: (event: DomainServiceTraceEvent) => void;
};

export class DomainHttpService extends Context.Service<DomainHttpService, DomainHttpServiceShape>()(
  '@teable/v2-domain/DomainHttpService'
) {
  static live(impl: DomainHttpServiceShape): Layer.Layer<DomainHttpService> {
    return Layer.succeed(DomainHttpService, impl);
  }

  static liveFetch(opts?: DomainHttpLiveOptions): Layer.Layer<DomainHttpService> {
    return Layer.succeed(DomainHttpService, makeLiveHttpService(opts));
  }

  static mock(opts?: DomainHttpMockOptions): DomainHttpMockHandle {
    return makeMockHttpService(opts);
  }
}

function collectResponseHeadersMap(headers: Headers): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function hasHeaderIgnoreCase(
  headers: Readonly<Record<string, string>> | undefined,
  targetName: string
): boolean {
  if (!headers) return false;
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function parseHttpBodyPayload(rawText: string, contentType: string | null): unknown {
  if (!rawText) return '';
  const looksJson =
    (contentType !== null && contentType.toLowerCase().includes('json')) ||
    rawText.trimStart().startsWith('{') ||
    rawText.trimStart().startsWith('[');
  if (!looksJson) return rawText;
  try {
    const parsed: unknown = JSON.parse(rawText);
    return parsed;
  } catch {
    return rawText;
  }
}

export function makeLiveHttpService(opts: DomainHttpLiveOptions = {}): DomainHttpServiceShape {
  return {
    request(reqOpts) {
      const fetchImpl = opts.fetch ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') {
        return Effect.fail(
          new DomainServiceError('DomainHttpService', 'globalThis.fetch is unavailable')
        );
      }
      const method = reqOpts.method.toUpperCase();
      const headers: Record<string, string> = { ...reqOpts.headers };
      let serializedBody: string | undefined;
      if (reqOpts.body !== undefined) {
        if (typeof reqOpts.body === 'string') {
          serializedBody = reqOpts.body;
        } else {
          serializedBody = JSON.stringify(reqOpts.body);
          if (!hasHeaderIgnoreCase(headers, 'content-type')) {
            headers['content-type'] = 'application/json';
          }
        }
      }

      return Effect.tryPromise({
        try: async () => {
          const response = await fetchImpl(reqOpts.url, {
            method,
            headers,
            ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          });
          const rawText = await response.text();
          const parsed = parseHttpBodyPayload(rawText, response.headers.get('content-type'));
          const result: DomainHttpResponse = {
            status: response.status,
            ok: response.ok,
            headers: collectResponseHeadersMap(response.headers),
            body: parsed,
            data: parsed,
          };
          opts.onTrace?.({
            kind: 'http',
            name: `${method} ${reqOpts.url}`,
            timestamp: new Date().toISOString(),
            ok: response.ok,
            detail: { status: response.status, url: reqOpts.url, method },
          });
          return result;
        },
        catch: (cause) =>
          new DomainServiceError(
            'DomainHttpService',
            cause instanceof Error ? cause.message : String(cause),
            { cause }
          ),
      });
    },
  };
}

export type DomainHttpMockOptions = {
  readonly routes?: ReadonlyArray<DomainHttpMockRoute>;
  readonly responses?: Readonly<Record<string, DomainHttpMockResponseSpec>>;
  readonly handler?: (
    req: DomainHttpRequestOpts
  ) => Partial<DomainHttpResponse> | Effect.Effect<Partial<DomainHttpResponse>, DomainServiceError>;
  readonly defaultResponse?: Partial<DomainHttpResponse>;
  readonly now?: () => Date;
  readonly onTrace?: (event: DomainServiceTraceEvent) => void;
};

export type DomainHttpMockHandle = {
  readonly service: DomainHttpServiceShape;
  readonly layer: Layer.Layer<DomainHttpService>;
  readonly getRequests: () => ReadonlyArray<RecordedHttpRequest>;
  readonly clear: () => void;
};

function isDomainHttpServiceShape(value: unknown): value is DomainHttpServiceShape {
  return isObjectRecord(value) && typeof value.request === 'function';
}

function normalizeHttpResponse(raw: Partial<DomainHttpResponse> | undefined): DomainHttpResponse {
  const status = raw?.status ?? 200;
  const ok = raw?.ok ?? (status >= 200 && status < 300);
  const body = raw?.body !== undefined ? raw.body : (raw?.data ?? {});
  const data = raw?.data !== undefined ? raw.data : body;
  return {
    status,
    ok,
    ...(raw?.headers ? { headers: raw.headers } : {}),
    body,
    data,
  };
}

function matchesHttpRoute(route: DomainHttpMockRoute, req: DomainHttpRequestOpts): boolean {
  if (route.method && route.method.toUpperCase() !== req.method.toUpperCase()) {
    return false;
  }
  if (typeof route.match === 'string') {
    return req.url === route.match || req.url.includes(route.match);
  }
  if (route.match instanceof RegExp) {
    return route.match.test(req.url);
  }
  return route.match(req);
}

function lookupHttpResponseSpec(
  opts: DomainHttpMockOptions,
  req: DomainHttpRequestOpts
): DomainHttpMockResponseSpec | undefined {
  for (const route of opts.routes ?? []) {
    if (matchesHttpRoute(route, req)) return route.response;
  }
  if (opts.responses) {
    const methodUrlKey = `${req.method.toUpperCase()} ${req.url}`;
    if (methodUrlKey in opts.responses) return opts.responses[methodUrlKey];
    if (req.url in opts.responses) return opts.responses[req.url];
    for (const [pattern, spec] of Object.entries(opts.responses)) {
      if (req.url.includes(pattern)) return spec;
    }
  }
  return opts.handler;
}

export function makeMockHttpService(opts: DomainHttpMockOptions = {}): DomainHttpMockHandle {
  const requests: RecordedHttpRequest[] = [];
  const getNow = opts.now ?? (() => new Date());

  const service: DomainHttpServiceShape = {
    request(reqOpts) {
      const normalizedReq: DomainHttpRequestOpts = {
        ...reqOpts,
        method: reqOpts.method.toUpperCase(),
      };
      const matchedSpec = lookupHttpResponseSpec(opts, normalizedReq);
      const rawRes =
        typeof matchedSpec === 'function'
          ? matchedSpec(normalizedReq)
          : (matchedSpec ?? opts.defaultResponse);
      const eff = Effect.isEffect(rawRes) ? rawRes : Effect.succeed(rawRes);

      return Effect.map(eff, (partial) => {
        const response = normalizeHttpResponse(partial);
        const requestedAt = getNow().toISOString();
        requests.push({ ...normalizedReq, requestedAt, response });
        opts.onTrace?.({
          kind: 'http',
          name: `${normalizedReq.method} ${normalizedReq.url}`,
          timestamp: requestedAt,
          ok: response.ok,
          detail: { status: response.status, url: normalizedReq.url, method: normalizedReq.method },
        });
        return response;
      });
    },
  };

  return {
    service,
    layer: Layer.succeed(DomainHttpService, service),
    getRequests: () => [...requests],
    clear: () => {
      requests.length = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// 3. DomainAiService
// ---------------------------------------------------------------------------

export type DomainAiGenerateOpts = {
  readonly prompt: string;
  readonly model?: string;
  readonly temperature?: number;
  readonly outputSchema?: Schema.Top;
  readonly outputType?: 'string' | 'object';
};

export type DomainAiGenerateResult = {
  readonly text: string;
  readonly data: unknown;
  readonly model: string;
};

export type RecordedAiCall = DomainAiGenerateOpts & {
  readonly calledAt: string;
  readonly result: DomainAiGenerateResult;
};

export type DomainAiMockResponseSpec =
  | string
  | Partial<DomainAiGenerateResult>
  | ((
      opts: DomainAiGenerateOpts
    ) =>
      | string
      | Partial<DomainAiGenerateResult>
      | Effect.Effect<string | Partial<DomainAiGenerateResult>, DomainServiceError>);

export type DomainAiMockRoute = {
  readonly match: string | RegExp | ((opts: DomainAiGenerateOpts) => boolean);
  readonly response: DomainAiMockResponseSpec;
};

export type DomainAiServiceShape = {
  readonly generate: (
    opts: DomainAiGenerateOpts
  ) => Effect.Effect<DomainAiGenerateResult, DomainServiceError>;
};

export type DomainAiLiveOptions = {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly defaultModel?: string;
  readonly fetch?: typeof fetch;
  readonly onTrace?: (event: DomainServiceTraceEvent) => void;
};

export class DomainAiService extends Context.Service<DomainAiService, DomainAiServiceShape>()(
  '@teable/v2-domain/DomainAiService'
) {
  static live(impl: DomainAiServiceShape): Layer.Layer<DomainAiService> {
    return Layer.succeed(DomainAiService, impl);
  }

  static liveFromEnv(opts?: DomainAiLiveOptions): Layer.Layer<DomainAiService> {
    return Layer.succeed(DomainAiService, makeLiveAiService(opts));
  }

  static mock(opts?: DomainAiMockOptions): DomainAiMockHandle {
    return makeMockAiService(opts);
  }
}

function extractChatCompletionText(payload: unknown): string {
  if (!isObjectRecord(payload)) return '';
  const choices = payload['choices'];
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0];
  if (!isObjectRecord(first)) return '';
  const msg = first['message'];
  if (!isObjectRecord(msg)) return '';
  const content = msg['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isObjectRecord(part) && typeof part['text'] === 'string') {
        parts.push(part['text']);
      }
    }
    return parts.join('');
  }
  return '';
}

function extractChatCompletionError(payload: unknown, rawText: string, status: number): string {
  if (isObjectRecord(payload)) {
    const errObj = payload['error'];
    if (isObjectRecord(errObj) && typeof errObj['message'] === 'string') {
      return `AI Proxy HTTP ${status}: ${errObj['message']}`;
    }
    if (typeof payload['message'] === 'string') {
      return `AI Proxy HTTP ${status}: ${payload['message']}`;
    }
  }
  return `AI Proxy HTTP ${status}: ${rawText.slice(0, 240)}`;
}

function parseAiStructuredObjectText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? (fenced[1] ?? '').trim() : trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    return parsed;
  } catch {
    return text;
  }
}

export function makeLiveAiService(opts: DomainAiLiveOptions = {}): DomainAiServiceShape {
  return {
    generate(genOpts) {
      const baseUrl = opts.baseUrl ?? readServiceRuntimeEnv('TEABLE_AI_API_BASE_URL');
      const apiKey = opts.apiKey ?? readServiceRuntimeEnv('TEABLE_AI_API_KEY');
      if (!baseUrl || !apiKey) {
        return Effect.fail(
          new DomainServiceError(
            'DomainAiService',
            'TEABLE_AI_API_BASE_URL / TEABLE_AI_API_KEY is not configured. Enable App AI access (teable app ai-enable) or override DomainAiService via buildDomainModelHooksLayer({ services: { ai } }).'
          )
        );
      }
      const fetchImpl = opts.fetch ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') {
        return Effect.fail(
          new DomainServiceError('DomainAiService', 'globalThis.fetch is unavailable')
        );
      }

      const model = genOpts.model ?? opts.defaultModel ?? 'openai/gpt-4o-mini';
      const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
      return Effect.tryPromise({
        try: async () => {
          const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages: [{ role: 'user', content: genOpts.prompt }],
              ...(genOpts.temperature !== undefined ? { temperature: genOpts.temperature } : {}),
            }),
          });
          const rawText = await response.text();
          let payload: unknown = undefined;
          try {
            payload = rawText ? JSON.parse(rawText) : undefined;
          } catch {
            payload = undefined;
          }
          if (!response.ok) {
            throw new DomainServiceError(
              'DomainAiService',
              extractChatCompletionError(payload, rawText, response.status)
            );
          }
          const text = extractChatCompletionText(payload);
          const data: unknown =
            genOpts.outputType === 'object' ? parseAiStructuredObjectText(text) : text;
          const resolvedModel =
            isObjectRecord(payload) && typeof payload['model'] === 'string'
              ? payload['model']
              : model;
          opts.onTrace?.({
            kind: 'ai',
            name: 'generate',
            timestamp: new Date().toISOString(),
            ok: true,
            detail: { model: resolvedModel, promptLength: genOpts.prompt.length },
          });
          return { text, data, model: resolvedModel };
        },
        catch: (cause) =>
          cause instanceof DomainServiceError
            ? cause
            : new DomainServiceError(
                'DomainAiService',
                cause instanceof Error ? cause.message : String(cause),
                { cause }
              ),
      });
    },
  };
}

export type DomainAiMockOptions = {
  readonly routes?: ReadonlyArray<DomainAiMockRoute>;
  readonly responses?: Readonly<Record<string, DomainAiMockResponseSpec>>;
  readonly handler?: (
    opts: DomainAiGenerateOpts
  ) =>
    | string
    | Partial<DomainAiGenerateResult>
    | Effect.Effect<string | Partial<DomainAiGenerateResult>, DomainServiceError>;
  readonly defaultResponse?: string | Partial<DomainAiGenerateResult>;
  readonly now?: () => Date;
  readonly onTrace?: (event: DomainServiceTraceEvent) => void;
};

export type DomainAiMockHandle = {
  readonly service: DomainAiServiceShape;
  readonly layer: Layer.Layer<DomainAiService>;
  readonly getCalls: () => ReadonlyArray<RecordedAiCall>;
  readonly clear: () => void;
};

function isDomainAiServiceShape(value: unknown): value is DomainAiServiceShape {
  return isObjectRecord(value) && typeof value.generate === 'function';
}

function normalizeAiResult(
  raw: string | Partial<DomainAiGenerateResult> | undefined,
  req: DomainAiGenerateOpts
): DomainAiGenerateResult {
  const model = (typeof raw === 'object' && raw?.model) || req.model || 'mock-ai';
  if (typeof raw === 'string') {
    return { text: raw, data: raw, model };
  }
  const text = raw?.text ?? (raw?.data !== undefined ? JSON.stringify(raw.data) : 'mock-response');
  const data = raw?.data !== undefined ? raw.data : text;
  return { text, data, model };
}

function matchesAiRoute(route: DomainAiMockRoute, req: DomainAiGenerateOpts): boolean {
  if (typeof route.match === 'string') return req.prompt.includes(route.match);
  if (route.match instanceof RegExp) return route.match.test(req.prompt);
  return route.match(req);
}

function lookupAiResponseSpec(
  opts: DomainAiMockOptions,
  req: DomainAiGenerateOpts
): DomainAiMockResponseSpec | undefined {
  for (const route of opts.routes ?? []) {
    if (matchesAiRoute(route, req)) return route.response;
  }
  if (opts.responses) {
    if (req.prompt in opts.responses) return opts.responses[req.prompt];
    for (const [pattern, spec] of Object.entries(opts.responses)) {
      if (req.prompt.includes(pattern)) return spec;
    }
  }
  return opts.handler;
}

export function makeMockAiService(opts: DomainAiMockOptions = {}): DomainAiMockHandle {
  const calls: RecordedAiCall[] = [];
  const getNow = opts.now ?? (() => new Date());

  const service: DomainAiServiceShape = {
    generate(genOpts) {
      const matchedSpec = lookupAiResponseSpec(opts, genOpts);
      const rawRes =
        typeof matchedSpec === 'function'
          ? matchedSpec(genOpts)
          : (matchedSpec ?? opts.defaultResponse);
      const eff = Effect.isEffect(rawRes) ? rawRes : Effect.succeed(rawRes);

      return Effect.map(eff, (resolved) => {
        const result = normalizeAiResult(resolved, genOpts);
        const calledAt = getNow().toISOString();
        calls.push({ ...genOpts, calledAt, result });
        opts.onTrace?.({
          kind: 'ai',
          name: 'generate',
          timestamp: calledAt,
          ok: true,
          detail: { model: result.model, promptLength: genOpts.prompt.length },
        });
        return result;
      });
    },
  };

  return {
    service,
    layer: Layer.succeed(DomainAiService, service),
    getCalls: () => [...calls],
    clear: () => {
      calls.length = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// 4. DomainClockService / DomainClock
// ---------------------------------------------------------------------------

export type DomainClockServiceShape = {
  readonly now: () => Effect.Effect<Date, never>;
  readonly nowDate?: () => Effect.Effect<Date, never>;
  readonly sleep?: (ms: number) => Effect.Effect<void, never>;
  readonly advanceByMs?: (deltaMs: number) => Effect.Effect<Date, never>;
};

export class DomainClockService extends Context.Service<
  DomainClockService,
  DomainClockServiceShape
>()('@teable/v2-domain/DomainClockService') {
  static live(): Layer.Layer<DomainClockService> {
    return Layer.succeed(DomainClockService, {
      now: () => Effect.sync(() => new Date()),
      nowDate: () => Effect.sync(() => new Date()),
      sleep: (ms) => Effect.sleep(Math.max(0, ms)),
      advanceByMs: () => Effect.sync(() => new Date()),
    });
  }

  static mock(opts?: DomainClockMockOptions): DomainClockMockHandle {
    return makeMockClockService(opts);
  }
}

export const DomainClock = DomainClockService;
export type DomainClock = DomainClockService;

export type DomainClockMockOptions = {
  readonly initialTime?: Date | string | number;
};

export type DomainClockMockHandle = {
  readonly service: DomainClockServiceShape;
  readonly layer: Layer.Layer<DomainClockService>;
  readonly nowSync: () => Date;
  readonly setTime: (next: Date | string | number) => Date;
  readonly advanceByMs: (deltaMs: number) => Date;
};

const DEFAULT_MOCK_CLOCK_EPOCH_MS = Date.parse('2026-01-01T00:00:00.000Z');

function isDomainClockServiceShape(value: unknown): value is DomainClockServiceShape {
  return isObjectRecord(value) && typeof value.now === 'function';
}

function toEpochMs(input: Date | string | number): number {
  if (input instanceof Date) return input.getTime();
  if (typeof input === 'number') return input;
  return Date.parse(input);
}

export function makeMockClockService(opts: DomainClockMockOptions = {}): DomainClockMockHandle {
  let currentMs =
    opts.initialTime !== undefined ? toEpochMs(opts.initialTime) : DEFAULT_MOCK_CLOCK_EPOCH_MS;

  const service: DomainClockServiceShape = {
    now: () => Effect.sync(() => new Date(currentMs)),
    nowDate: () => Effect.sync(() => new Date(currentMs)),
    sleep: (ms) =>
      Effect.sync(() => {
        if (Number.isFinite(ms) && ms > 0) {
          currentMs += ms;
        }
      }),
    advanceByMs: (deltaMs) =>
      Effect.sync(() => {
        currentMs += deltaMs;
        return new Date(currentMs);
      }),
  };

  return {
    service,
    layer: Layer.succeed(DomainClockService, service),
    nowSync: () => new Date(currentMs),
    setTime(next) {
      currentMs = toEpochMs(next);
      return new Date(currentMs);
    },
    advanceByMs(deltaMs) {
      currentMs += deltaMs;
      return new Date(currentMs);
    },
  };
}

export function makeMockClockLayer(
  opts: DomainClockMockOptions = {}
): Layer.Layer<DomainClockService> {
  const initialMs =
    opts.initialTime !== undefined ? toEpochMs(opts.initialTime) : DEFAULT_MOCK_CLOCK_EPOCH_MS;
  return Layer.effect(
    DomainClockService,
    Effect.gen(function* () {
      const timeRef = yield* Ref.make(initialMs);
      return {
        now: () => Effect.map(Ref.get(timeRef), (ms) => new Date(ms)),
        nowDate: () => Effect.map(Ref.get(timeRef), (ms) => new Date(ms)),
        sleep: (ms) =>
          Number.isFinite(ms) && ms > 0 ? Ref.update(timeRef, (cur) => cur + ms) : Effect.void,
        advanceByMs: (deltaMs) =>
          Ref.updateAndGet(timeRef, (cur) => cur + deltaMs).pipe(Effect.map((ms) => new Date(ms))),
      };
    })
  );
}

export const TestClockLayer: Layer.Layer<DomainClockService> = makeMockClockLayer();

// ---------------------------------------------------------------------------
// 5. DomainTelemetryService / DomainTelemetry
// ---------------------------------------------------------------------------

export type DomainTelemetryServiceShape = {
  readonly emit: (event: DomainServiceTraceEvent) => Effect.Effect<void, never>;
};

export class DomainTelemetryService extends Context.Service<
  DomainTelemetryService,
  DomainTelemetryServiceShape
>()('@teable/v2-domain/DomainTelemetryService') {
  static live(impl: DomainTelemetryServiceShape): Layer.Layer<DomainTelemetryService> {
    return Layer.succeed(DomainTelemetryService, impl);
  }

  static mock(opts?: DomainTelemetryMockOptions): DomainTelemetryMockHandle {
    return makeMockTelemetryService(opts);
  }
}

export const DomainTelemetry = DomainTelemetryService;
export type DomainTelemetry = DomainTelemetryService;

export type DomainTelemetryMockOptions = {
  readonly onEmit?: (event: DomainServiceTraceEvent) => void;
  readonly now?: () => Date;
};

export type DomainTelemetryMockHandle = {
  readonly service: DomainTelemetryServiceShape;
  readonly layer: Layer.Layer<DomainTelemetryService>;
  readonly getTraces: () => ReadonlyArray<DomainServiceTraceEvent>;
  readonly clear: () => void;
};

function isDomainTelemetryServiceShape(value: unknown): value is DomainTelemetryServiceShape {
  return isObjectRecord(value) && typeof value.emit === 'function';
}

export type DomainTelemetryLiveOptions = {
  readonly onEmit?: (event: DomainServiceTraceEvent) => void;
};

export function makeLiveTelemetryService(
  opts: DomainTelemetryLiveOptions = {}
): DomainTelemetryServiceShape {
  return {
    emit(event) {
      return Effect.sync(() => {
        if (!opts.onEmit) return;
        opts.onEmit({
          ...event,
          timestamp: event.timestamp ?? new Date().toISOString(),
        });
      });
    },
  };
}

export function makeMockTelemetryService(
  opts: DomainTelemetryMockOptions = {}
): DomainTelemetryMockHandle {
  const traces: DomainServiceTraceEvent[] = [];
  const getNow = opts.now ?? (() => new Date());

  const recordTrace = (event: DomainServiceTraceEvent) => {
    const normalized: DomainServiceTraceEvent = {
      ...event,
      timestamp: event.timestamp ?? getNow().toISOString(),
    };
    traces.push(normalized);
    opts.onEmit?.(normalized);
  };

  const service: DomainTelemetryServiceShape = {
    emit(event) {
      return Effect.sync(() => {
        recordTrace(event);
      });
    },
  };

  return {
    service,
    layer: Layer.succeed(DomainTelemetryService, service),
    getTraces: () => [...traces],
    clear: () => {
      traces.length = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// 6. ExternalService.define(name, spec)
// ---------------------------------------------------------------------------

export type ExternalOperationIntegrationContext = {
  readonly alias: string;
  readonly toolkit: string;
  readonly source: IntegrationProviderSource;
  readonly getToken: (
    config?: TeableCredentialsConfig
  ) => Effect.Effect<TeableConnectionToken, DomainServiceError>;
  readonly call: <T = unknown>(
    request: TeableConnectionCallRequest,
    config?: TeableCredentialsConfig
  ) => Effect.Effect<TeableConnectionCallResult<T>, DomainServiceError>;
  readonly invokeAction: <T = unknown>(
    toolSlug: string,
    args?: Readonly<Record<string, unknown>>,
    config?: TeableCredentialsConfig
  ) => Effect.Effect<T, DomainServiceError>;
};

type BivariantMapInput<In> = {
  bivarianceHack(input: In): unknown;
}['bivarianceHack'];

type BivariantMapParams<In> = {
  bivarianceHack(input: In): ReadonlyArray<TeableConnectionCallParam>;
}['bivarianceHack'];

type BivariantExecuteOp<In, Out, Err> = {
  bivarianceHack(
    input: In,
    ctx: ExternalOperationIntegrationContext
  ): Effect.Effect<Out, Err> | Promise<Out> | Out;
}['bivarianceHack'];

export type ExternalOperationSpec<
  TIn extends Schema.Top = Schema.Top,
  TOut extends Schema.Top = Schema.Top,
  TErr extends Schema.Top = Schema.Top,
> = {
  readonly input?: TIn;
  readonly output?: TOut;
  readonly error?: TErr;
  readonly errors?: ReadonlyArray<TErr>;
  readonly description?: string;
  readonly action?: string;
  readonly endpoint?: string;
  readonly method?: string;
  readonly mapInput?: BivariantMapInput<
    [TIn] extends [Schema.Top] ? Schema.Schema.Type<TIn> : unknown
  >;
  readonly mapParameters?: BivariantMapParams<
    [TIn] extends [Schema.Top] ? Schema.Schema.Type<TIn> : unknown
  >;
  readonly mapOutput?: (data: unknown) => unknown;
  readonly execute?: BivariantExecuteOp<
    [TIn] extends [Schema.Top] ? Schema.Schema.Type<TIn> : unknown,
    [TOut] extends [Schema.Top] ? Schema.Schema.Type<TOut> : ExternalDefaultOutput,
    DomainServiceError | Schema.Schema.Type<TErr> | unknown
  >;
};

export type BoundExternalOperationSpec<
  TIn extends Schema.Top = Schema.Top,
  TOut extends Schema.Top = Schema.Top,
  TErr extends Schema.Top = Schema.Top,
> = ExternalOperationSpec<TIn, TOut, TErr> &
  (
    | { readonly action: string }
    | { readonly endpoint: string }
    | {
        readonly execute: NonNullable<ExternalOperationSpec<TIn, TOut, TErr>['execute']>;
      }
  );

type InferExternalOpError<Spec> = Spec extends { readonly error: infer E extends Schema.Top }
  ? Schema.Schema.Type<E> | DomainServiceError
  : Spec extends { readonly errors: ReadonlyArray<infer E extends Schema.Top> }
    ? Schema.Schema.Type<E> | DomainServiceError
    : DomainServiceError;

export type ExternalDefaultOutput =
  | string
  | number
  | boolean
  | null
  | undefined
  | void
  | Readonly<Record<string, unknown>>
  | ReadonlyArray<unknown>;

export type InferExternalOperationFn<Spec> = Spec extends {
  readonly input?: infer TIn;
  readonly output?: infer TOut;
}
  ? (
      input: [TIn] extends [Schema.Top] ? Schema.Schema.Type<TIn> : unknown
    ) => Effect.Effect<
      [TOut] extends [Schema.Top] ? Schema.Schema.Type<TOut> : ExternalDefaultOutput,
      InferExternalOpError<Spec>
    >
  : (input: unknown) => Effect.Effect<ExternalDefaultOutput, DomainServiceError>;

export type InferExternalServiceShape<Ops extends Record<string, ExternalOperationSpec>> = {
  readonly [K in keyof Ops]: InferExternalOperationFn<Ops[K]>;
};

export type ExternalServiceId<Name extends string, Shape> = {
  readonly _externalServiceName: Name;
  readonly _shape: Shape;
};

export type RecordedExternalCall = {
  readonly service: string;
  readonly operation: string;
  readonly args: ReadonlyArray<unknown>;
};

export type ExternalServiceMockRecorder<Id, Shape> = {
  readonly service: Shape;
  readonly layer: Layer.Layer<Id>;
  readonly getCalls: () => ReadonlyArray<RecordedExternalCall>;
  readonly clear: () => void;
};

export type ExternalServiceDef<Name extends string = string, Shape = Record<string, unknown>> = {
  readonly _kind: 'ExternalService';
  readonly name: Name;
  readonly key: string;
  readonly description?: string;
  readonly operations?: Readonly<Record<string, ExternalOperationSpec>>;
  readonly integration?: IntegrationUseDef;
  readonly tag: Context.Service<ExternalServiceId<Name, Shape>, Shape>;
  readonly use: <A, E, R>(
    f: (service: Shape) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R | ExternalServiceId<Name, Shape>>;
  readonly live: (impl: Shape) => Layer.Layer<ExternalServiceId<Name, Shape>>;
  readonly liveEffect: <E, R>(
    eff: Effect.Effect<Shape, E, R>
  ) => Layer.Layer<ExternalServiceId<Name, Shape>, E, R>;
  readonly autoLiveLayer?: (
    config?: TeableCredentialsConfig
  ) => Layer.Layer<ExternalServiceId<Name, Shape>>;
  readonly mock: (impl: Shape) => Layer.Layer<ExternalServiceId<Name, Shape>>;
  readonly stubLayer: (impl: Shape) => Layer.Layer<ExternalServiceId<Name, Shape>>;
  readonly mockWithRecorder: (
    impl: Shape
  ) => ExternalServiceMockRecorder<ExternalServiceId<Name, Shape>, Shape>;
};

type BivariantExternalStubFn = {
  bivarianceHack(impl: Readonly<Record<string, unknown>>): Layer.Any;
}['bivarianceHack'];

export type AnyExternalServiceMockRecorder = {
  readonly service: unknown;
  readonly layer: Layer.Any;
  readonly getCalls: () => ReadonlyArray<RecordedExternalCall>;
  readonly clear: () => void;
};

type BivariantExternalRecorderFn = {
  bivarianceHack(impl: Readonly<Record<string, unknown>>): AnyExternalServiceMockRecorder;
}['bivarianceHack'];

export type AnyExternalServiceDef = {
  readonly _kind: 'ExternalService';
  readonly name: string;
  readonly key: string;
  readonly description?: string;
  readonly operations?: Readonly<Record<string, ExternalOperationSpec>>;
  readonly integration?: IntegrationUseDef;
  readonly live: BivariantExternalStubFn;
  readonly autoLiveLayer?: (config?: TeableCredentialsConfig) => Layer.Any | undefined;
  readonly mock: BivariantExternalStubFn;
  readonly stubLayer: BivariantExternalStubFn;
  readonly mockWithRecorder: BivariantExternalRecorderFn;
};

export function isExternalServiceDef(value: unknown): value is AnyExternalServiceDef {
  return isObjectRecord(value) && value._kind === 'ExternalService';
}

function toRuntimeDecoder<A>(schema: Schema.Top): Schema.Decoder<A>;
function toRuntimeDecoder(schema: Schema.Top): object {
  return schema;
}

function decodeSchemaForService<A>(
  serviceName: string,
  opName: string,
  phase: 'input' | 'output',
  schema: Schema.Top,
  value: unknown
): Effect.Effect<A, DomainServiceError> {
  const result = Schema.decodeUnknownResult(toRuntimeDecoder<A>(schema))(value);
  if (Result.isSuccess(result)) {
    return Effect.succeed(result.success);
  }
  return Effect.fail(
    new DomainServiceError(
      serviceName,
      `External operation '${opName}' ${phase} validation failed: ${String(result.failure)}`
    )
  );
}

function matchesAnyErrorSchema(err: unknown, opSpec: ExternalOperationSpec | undefined): boolean {
  const candidates: Schema.Top[] = [];
  if (opSpec?.error) candidates.push(opSpec.error);
  if (opSpec?.errors) candidates.push(...opSpec.errors);
  if (candidates.length === 0) return false;
  return candidates.some((schema) =>
    Result.isSuccess(Schema.decodeUnknownResult(toRuntimeDecoder(schema))(err))
  );
}

function wrapValidatedOperation(params: {
  readonly serviceName: string;
  readonly opName: string;
  readonly member: (...args: ReadonlyArray<unknown>) => unknown;
  readonly impl: object;
  readonly opSpec: ExternalOperationSpec | undefined;
  readonly calls: RecordedExternalCall[] | undefined;
}) {
  const { serviceName, opName, member, impl, opSpec, calls } = params;
  return (...args: ReadonlyArray<unknown>) => {
    calls?.push({ service: serviceName, operation: opName, args });
    const runValidated = Effect.gen(function* () {
      const validatedArgs = [...args];
      if (opSpec?.input) {
        validatedArgs[0] = yield* decodeSchemaForService(
          serviceName,
          opName,
          'input',
          opSpec.input,
          args[0]
        );
      }
      const rawOutcome = Reflect.apply(member, impl, validatedArgs);
      const effOutcome = Effect.isEffect(rawOutcome) ? rawOutcome : Effect.succeed(rawOutcome);
      const outputValue = yield* Effect.catch(effOutcome, (err) => {
        if (err instanceof DomainServiceError || matchesAnyErrorSchema(err, opSpec)) {
          return Effect.fail(err);
        }
        return Effect.fail(
          new DomainServiceError(serviceName, `Operation '${opName}' failed: ${String(err)}`, {
            cause: err,
          })
        );
      });
      if (opSpec?.output) {
        return yield* decodeSchemaForService(
          serviceName,
          opName,
          'output',
          opSpec.output,
          outputValue
        );
      }
      return outputValue;
    });
    return runValidated;
  };
}

function wrapExternalServiceImpl<Shape>(
  serviceName: string,
  impl: Shape,
  operations: Readonly<Record<string, ExternalOperationSpec>> | undefined,
  calls: RecordedExternalCall[] | undefined
): Shape;
function wrapExternalServiceImpl(
  serviceName: string,
  impl: unknown,
  operations: Readonly<Record<string, ExternalOperationSpec>> | undefined,
  calls: RecordedExternalCall[] | undefined
): unknown {
  if (!isObjectRecord(impl)) return impl;
  const wrapped: Record<string, unknown> = {};
  for (const [opName, member] of Object.entries(impl)) {
    if (typeof member === 'function') {
      const memberFn = (...args: ReadonlyArray<unknown>): unknown =>
        Reflect.apply(member, impl, args);
      wrapped[opName] = wrapValidatedOperation({
        serviceName,
        opName,
        member: memberFn,
        impl,
        opSpec: operations?.[opName],
        calls,
      });
    } else {
      wrapped[opName] = member;
    }
  }
  return wrapped;
}

function isBoundExternalOperationSpec(op: ExternalOperationSpec): boolean {
  const hasAction = typeof op.action === 'string' && op.action.trim().length > 0;
  const hasEndpoint = typeof op.endpoint === 'string' && op.endpoint.trim().length > 0;
  const hasExecute = typeof op.execute === 'function';
  return hasAction || hasEndpoint || hasExecute;
}

function isDomainEffectValue<A = ExternalDefaultOutput, E = DomainServiceError>(
  value: unknown
): value is Effect.Effect<A, E> {
  return Effect.isEffect(value);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof Reflect.get(value, 'then') === 'function'
  );
}

function resolveRuntimeCredentialsService(): Effect.Effect<
  DomainCredentialsServiceShape | undefined
> {
  return Effect.serviceOption(DomainCredentialsService).pipe(
    Effect.map((opt) => (Option.isSome(opt) ? opt.value : undefined))
  );
}

function synthesizeExternalOperationFn(
  serviceName: string,
  opName: string,
  opSpec: ExternalOperationSpec,
  integration: IntegrationUseDef,
  defaultConfig?: TeableCredentialsConfig,
  layerCreds?: DomainCredentialsServiceShape
) {
  return (input: unknown) =>
    Effect.gen(function* () {
      const creds = (yield* resolveRuntimeCredentialsService()) ?? layerCreds;
      const getToken = (cfg?: TeableCredentialsConfig) =>
        creds
          ? creds.getConnectionToken(integration.alias, cfg ?? defaultConfig)
          : getTeableConnectionToken(integration.alias, cfg ?? defaultConfig);
      const callConn = <T = unknown>(
        req: TeableConnectionCallRequest,
        cfg?: TeableCredentialsConfig
      ) =>
        creds
          ? creds.callConnection<T>(integration.alias, req, cfg ?? defaultConfig)
          : callTeableConnection<T>(integration.alias, req, cfg ?? defaultConfig);
      const invokeAction = <T = unknown>(
        toolSlug: string,
        args?: Readonly<Record<string, unknown>>,
        cfg?: TeableCredentialsConfig
      ) =>
        creds
          ? creds.invokeAction<T>(integration.alias, toolSlug, args, cfg ?? defaultConfig)
          : invokeTeableIntegrationAction<T>(
              integration.alias,
              toolSlug,
              args,
              cfg ?? defaultConfig
            );

      if (typeof opSpec.execute === 'function') {
        const ctx: ExternalOperationIntegrationContext = {
          alias: integration.alias,
          toolkit: integration.toolkit,
          source: integration.source,
          getToken,
          call: callConn,
          invokeAction,
        };
        const raw: unknown = opSpec.execute(input, ctx);
        const value = isDomainEffectValue(raw)
          ? yield* raw
          : isPromiseLike(raw)
            ? yield* Effect.tryPromise({
                try: () => Promise.resolve(raw),
                catch: (err) =>
                  err instanceof DomainServiceError || matchesAnyErrorSchema(err, opSpec)
                    ? err
                    : new DomainServiceError(
                        serviceName,
                        `Integration operation '${opName}' failed: ${err instanceof Error ? err.message : String(err)}`,
                        { cause: err }
                      ),
              })
            : raw;
        return opSpec.mapOutput ? opSpec.mapOutput(value) : value;
      }

      if (typeof opSpec.action === 'string' && opSpec.action.trim().length > 0) {
        const slug = opSpec.action.trim();
        const mapped = opSpec.mapInput ? opSpec.mapInput(input) : input;
        if (mapped !== undefined && !isObjectRecord(mapped)) {
          return yield* Effect.fail(
            new DomainServiceError(
              serviceName,
              `Integration action '${opName}' (${slug}) expects plain object arguments or undefined`
            )
          );
        }
        const rawData = yield* invokeAction<unknown>(slug, mapped, defaultConfig);
        return opSpec.mapOutput ? opSpec.mapOutput(rawData) : rawData;
      }

      if (typeof opSpec.endpoint === 'string' && opSpec.endpoint.trim().length > 0) {
        const endpoint = opSpec.endpoint.trim();
        const method = (opSpec.method ?? 'POST').toUpperCase();
        const mappedBody = opSpec.mapInput ? opSpec.mapInput(input) : input;
        const mappedParams = opSpec.mapParameters ? opSpec.mapParameters(input) : undefined;
        const res = yield* callConn<unknown>(
          {
            endpoint,
            method,
            ...(mappedBody !== undefined ? { body: mappedBody } : {}),
            ...(mappedParams && mappedParams.length > 0 ? { parameters: mappedParams } : {}),
          },
          defaultConfig
        );
        if (res.error) {
          return yield* Effect.fail(
            new DomainServiceError(
              serviceName,
              `Integration endpoint '${opName}' (${method} ${endpoint}) failed: ${res.error}`,
              { cause: { alias: integration.alias, endpoint, method, logId: res.logId } }
            )
          );
        }
        return opSpec.mapOutput ? opSpec.mapOutput(res.data) : res.data;
      }

      return yield* Effect.fail(
        new DomainServiceError(
          serviceName,
          `Operation '${opName}' has no action, endpoint, or execute binding for integration '${integration.alias}'`
        )
      );
    });
}

function buildSynthesizedIntegrationImpl(
  serviceName: string,
  operations: Readonly<Record<string, ExternalOperationSpec>> | undefined,
  integration: IntegrationUseDef | undefined,
  config?: TeableCredentialsConfig,
  layerCreds?: DomainCredentialsServiceShape
): Record<string, unknown> | undefined {
  if (!integration || !operations) return undefined;
  const entries = Object.entries(operations);
  if (entries.length === 0 || !entries.every(([, op]) => isBoundExternalOperationSpec(op))) {
    return undefined;
  }
  const impl: Record<string, unknown> = {};
  for (const [opName, opSpec] of entries) {
    impl[opName] = synthesizeExternalOperationFn(
      serviceName,
      opName,
      opSpec,
      integration,
      config,
      layerCreds
    );
  }
  return impl;
}

export function synthesizeIntegrationServiceLayer(
  svc: AnyExternalServiceDef,
  config?: TeableCredentialsConfig
): Layer.Any | undefined {
  if (svc.autoLiveLayer) {
    return svc.autoLiveLayer(config);
  }
  const impl = buildSynthesizedIntegrationImpl(svc.name, svc.operations, svc.integration, config);
  if (!impl) return undefined;
  return svc.live(impl);
}

export function buildAutoExternalServicesLayers(
  externalServices: ReadonlyArray<AnyExternalServiceDef> | undefined,
  config?: TeableCredentialsConfig
): ReadonlyArray<Layer.Any> {
  if (!externalServices || externalServices.length === 0) return [];
  const layers: Layer.Any[] = [];
  for (const svc of externalServices) {
    const layer = svc.autoLiveLayer
      ? svc.autoLiveLayer(config)
      : synthesizeIntegrationServiceLayer(svc, config);
    if (layer) layers.push(layer);
  }
  return layers;
}

function defineExternalService<
  Name extends string,
  Ops extends Record<string, ExternalOperationSpec>,
>(
  name: Name,
  spec: {
    readonly description?: string;
    readonly integration?: IntegrationUseDef;
    readonly operations: Ops;
  }
): ExternalServiceDef<Name, InferExternalServiceShape<Ops>>;
function defineExternalService<Shape, Name extends string = string>(
  name: Name,
  spec?: {
    readonly description?: string;
    readonly integration?: IntegrationUseDef;
    readonly operations?: Readonly<Record<string, ExternalOperationSpec>>;
  }
): ExternalServiceDef<Name, Shape>;
function defineExternalService<Shape, Name extends string = string>(
  name: Name,
  spec?: {
    readonly description?: string;
    readonly integration?: IntegrationUseDef;
    readonly operations?: Readonly<Record<string, ExternalOperationSpec>>;
  }
): ExternalServiceDef<Name, Shape> {
  const key = `@teable/v2-domain/ExternalService/${name}`;
  const tag = Context.Service<ExternalServiceId<Name, Shape>, Shape>(key);
  const ops = spec?.operations;
  const integration = spec?.integration;
  const live = (impl: Shape) =>
    Layer.succeed(tag, wrapExternalServiceImpl(name, impl, ops, undefined));
  const liveEffect: ExternalServiceDef<Name, Shape>['liveEffect'] = (eff) =>
    Layer.effect(
      tag,
      Effect.map(eff, (impl) => wrapExternalServiceImpl(name, impl, ops, undefined))
    );
  const hasAutoSynthesis =
    Boolean(integration) &&
    Boolean(ops) &&
    Object.keys(ops ?? {}).length > 0 &&
    Object.values(ops ?? {}).every(isBoundExternalOperationSpec);

  const decodeSynthesizedShape = (impl: Record<string, unknown>): Shape => {
    const out: unknown = impl;
    return Reflect.apply(tag.of, tag, [out]);
  };

  return {
    _kind: 'ExternalService',
    name,
    key,
    ...(spec?.description ? { description: spec.description } : {}),
    ...(ops ? { operations: ops } : {}),
    ...(integration ? { integration } : {}),
    tag,
    use: (f) => tag.use(f),
    live,
    liveEffect,
    ...(hasAutoSynthesis && integration
      ? {
          autoLiveLayer: (config?: TeableCredentialsConfig) =>
            liveEffect(
              Effect.flatMap(resolveRuntimeCredentialsService(), (layerCreds) => {
                const impl = buildSynthesizedIntegrationImpl(
                  name,
                  ops,
                  integration,
                  config,
                  layerCreds
                );
                if (!impl) {
                  return Effect.fail(
                    new DomainServiceError(
                      name,
                      `ExternalService '${name}' could not synthesize live layer from integration '${integration.alias}'`
                    )
                  );
                }
                return Effect.succeed(decodeSynthesizedShape(impl));
              }).pipe(Effect.orDie)
            ),
        }
      : {}),
    mock: (impl) => Layer.succeed(tag, wrapExternalServiceImpl(name, impl, ops, undefined)),
    stubLayer: (impl) => Layer.succeed(tag, wrapExternalServiceImpl(name, impl, ops, undefined)),
    mockWithRecorder(impl) {
      const calls: RecordedExternalCall[] = [];
      const wrapped = wrapExternalServiceImpl(name, impl, ops, calls);
      return {
        service: wrapped,
        layer: Layer.succeed(tag, wrapped),
        getCalls: () => [...calls],
        clear: () => {
          calls.length = 0;
        },
      };
    },
  };
}

export type ExternalServiceFromIntegrationDef<
  Name extends string,
  Ops extends Record<string, BoundExternalOperationSpec>,
> = ExternalServiceDef<Name, InferExternalServiceShape<Ops>> & {
  readonly integration: IntegrationUseDef;
  readonly autoLiveLayer: (
    config?: TeableCredentialsConfig
  ) => Layer.Layer<ExternalServiceId<Name, InferExternalServiceShape<Ops>>>;
};

function defineExternalServiceFromIntegration<
  Name extends string,
  Ops extends Record<string, BoundExternalOperationSpec>,
>(
  name: Name,
  integration: IntegrationUseDef,
  spec: {
    readonly description?: string;
    readonly operations: Ops;
  }
): ExternalServiceFromIntegrationDef<Name, Ops> {
  const entries = Object.entries(spec.operations);
  if (entries.length === 0) {
    throw new DomainCompileError([
      {
        code: 'INVALID_EXTERNAL_OPERATION_BINDING',
        path: `ExternalService.fromIntegration('${name}')`,
        message: `ExternalService.fromIntegration('${name}') requires at least one bound operation`,
      },
    ]);
  }
  for (const [opName, opSpec] of entries) {
    if (!isBoundExternalOperationSpec(opSpec)) {
      throw new DomainCompileError([
        {
          code: 'INVALID_EXTERNAL_OPERATION_BINDING',
          path: `ExternalService.fromIntegration('${name}').operations.${opName}`,
          message: `Operation '${opName}' on ExternalService '${name}' must declare action, endpoint, or execute`,
        },
      ]);
    }
  }
  const def = defineExternalService<Name, Ops>(name, {
    ...(spec.description ? { description: spec.description } : {}),
    integration,
    operations: spec.operations,
  });
  return {
    ...def,
    integration,
    autoLiveLayer: (config?: TeableCredentialsConfig) => {
      if (!def.autoLiveLayer) {
        throw new DomainCompileError([
          {
            code: 'INVALID_EXTERNAL_OPERATION_BINDING',
            path: `ExternalService.fromIntegration('${name}')`,
            message: `ExternalService '${name}' missing autoLiveLayer synthesizer`,
          },
        ]);
      }
      return def.autoLiveLayer(config);
    },
  };
}

export const ExternalService = {
  define: defineExternalService,
  fromIntegration: defineExternalServiceFromIntegration,
} as const;

// ---------------------------------------------------------------------------
// 7. Default Mock Services Bundle
// ---------------------------------------------------------------------------

export type DefaultDomainServices =
  | DomainEmailService
  | DomainHttpService
  | DomainAiService
  | DomainClockService
  | DomainTelemetryService;

export type DefaultMockServicesOverrides = {
  readonly email?: DomainEmailMockOptions | DomainEmailServiceShape;
  readonly http?: DomainHttpMockOptions | DomainHttpServiceShape;
  readonly ai?: DomainAiMockOptions | DomainAiServiceShape;
  readonly clock?: DomainClockMockOptions | DomainClockServiceShape;
  readonly telemetry?: DomainTelemetryMockOptions | DomainTelemetryServiceShape;
  readonly layers?: ReadonlyArray<Layer.Any>;
};

export type DefaultMockServicesBundle = {
  readonly layer: Layer.Layer<DefaultDomainServices>;
  readonly email: DomainEmailMockHandle;
  readonly http: DomainHttpMockHandle;
  readonly ai: DomainAiMockHandle;
  readonly clock: DomainClockMockHandle;
  readonly telemetry: DomainTelemetryMockHandle;
  readonly resetAll: () => void;
};

function buildClockHandle(override: DefaultMockServicesOverrides['clock']): DomainClockMockHandle {
  if (isDomainClockServiceShape(override)) {
    return {
      service: override,
      layer: Layer.succeed(DomainClockService, override),
      nowSync: () => Effect.runSync(override.now()),
      setTime: () => Effect.runSync(override.now()),
      advanceByMs: (delta) =>
        override.advanceByMs
          ? Effect.runSync(override.advanceByMs(delta))
          : Effect.runSync(override.now()),
    };
  }
  return makeMockClockService(override);
}

function buildTelemetryHandle(
  override: DefaultMockServicesOverrides['telemetry'],
  now: () => Date
): DomainTelemetryMockHandle {
  if (isDomainTelemetryServiceShape(override)) {
    const traces: DomainServiceTraceEvent[] = [];
    const wrapped: DomainTelemetryServiceShape = {
      emit(event) {
        const normalized: DomainServiceTraceEvent = {
          ...event,
          timestamp: event.timestamp ?? now().toISOString(),
        };
        traces.push(normalized);
        return override.emit(normalized);
      },
    };
    return {
      service: wrapped,
      layer: Layer.succeed(DomainTelemetryService, wrapped),
      getTraces: () => [...traces],
      clear: () => {
        traces.length = 0;
      },
    };
  }
  return makeMockTelemetryService({ now, ...override });
}

function buildEmailHandle(
  override: DefaultMockServicesOverrides['email'],
  now: () => Date,
  onTrace: (event: DomainServiceTraceEvent) => void
): DomainEmailMockHandle {
  if (isDomainEmailServiceShape(override)) {
    return makeMockEmailService({
      now,
      onTrace,
      onSend: (sendOpts) => override.send(sendOpts),
    });
  }
  return makeMockEmailService({ now, onTrace, ...override });
}

function buildHttpHandle(
  override: DefaultMockServicesOverrides['http'],
  now: () => Date,
  onTrace: (event: DomainServiceTraceEvent) => void
): DomainHttpMockHandle {
  if (isDomainHttpServiceShape(override)) {
    return makeMockHttpService({
      now,
      onTrace,
      handler: (reqOpts) => override.request(reqOpts),
    });
  }
  return makeMockHttpService({ now, onTrace, ...override });
}

function buildAiHandle(
  override: DefaultMockServicesOverrides['ai'],
  now: () => Date,
  onTrace: (event: DomainServiceTraceEvent) => void
): DomainAiMockHandle {
  if (isDomainAiServiceShape(override)) {
    return makeMockAiService({
      now,
      onTrace,
      handler: (genOpts) => override.generate(genOpts),
    });
  }
  return makeMockAiService({ now, onTrace, ...override });
}

function mergeExtraServiceLayers(
  base: Layer.Layer<DefaultDomainServices>,
  extras: ReadonlyArray<Layer.Any>
): Layer.Layer<DefaultDomainServices>;
function mergeExtraServiceLayers(
  base: Layer.Layer<DefaultDomainServices>,
  extras: ReadonlyArray<object>
): Layer.Layer<DefaultDomainServices> {
  let combined = base;
  for (const extra of extras) {
    combined = Reflect.apply(Layer.merge, Layer, [combined, extra]);
  }
  return combined;
}

export function buildDefaultMockServicesLayer(
  overrides: DefaultMockServicesOverrides = {}
): DefaultMockServicesBundle {
  const clock = buildClockHandle(overrides.clock);
  const now = () => clock.nowSync();
  const telemetry = buildTelemetryHandle(overrides.telemetry, now);
  const emitTrace = (event: DomainServiceTraceEvent) => {
    Effect.runSync(telemetry.service.emit(event));
  };
  const email = buildEmailHandle(overrides.email, now, emitTrace);
  const http = buildHttpHandle(overrides.http, now, emitTrace);
  const ai = buildAiHandle(overrides.ai, now, emitTrace);

  const baseLayer: Layer.Layer<DefaultDomainServices> = Layer.mergeAll(
    email.layer,
    http.layer,
    ai.layer,
    clock.layer,
    telemetry.layer
  );
  const combined =
    overrides.layers && overrides.layers.length > 0
      ? mergeExtraServiceLayers(baseLayer, overrides.layers)
      : baseLayer;

  return {
    layer: combined,
    email,
    http,
    ai,
    clock,
    telemetry,
    resetAll() {
      email.clear();
      http.clear();
      ai.clear();
      telemetry.clear();
    },
  };
}

export type LiveDomainServicesOverrides = {
  readonly email?: DomainEmailServiceShape;
  readonly http?: DomainHttpLiveOptions | DomainHttpServiceShape;
  readonly ai?: DomainAiLiveOptions | DomainAiServiceShape;
  readonly clock?: DomainClockServiceShape;
  readonly telemetry?: DomainTelemetryLiveOptions | DomainTelemetryServiceShape;
  readonly layers?: ReadonlyArray<Layer.Any>;
};

export function buildLiveDomainServicesLayer(
  overrides: LiveDomainServicesOverrides = {}
): Layer.Layer<DefaultDomainServices> {
  const clockLayer = overrides.clock
    ? Layer.succeed(DomainClockService, overrides.clock)
    : DomainClockService.live();
  const httpLayer = isDomainHttpServiceShape(overrides.http)
    ? DomainHttpService.live(overrides.http)
    : DomainHttpService.live(makeLiveHttpService(overrides.http));
  const aiLayer = isDomainAiServiceShape(overrides.ai)
    ? DomainAiService.live(overrides.ai)
    : DomainAiService.live(makeLiveAiService(overrides.ai));
  const emailLayer = overrides.email
    ? DomainEmailService.live(overrides.email)
    : DomainEmailService.liveFromEnv();
  const telemetryLayer = isDomainTelemetryServiceShape(overrides.telemetry)
    ? DomainTelemetryService.live(overrides.telemetry)
    : DomainTelemetryService.live(makeLiveTelemetryService(overrides.telemetry));

  const baseLayer: Layer.Layer<DefaultDomainServices> = Layer.mergeAll(
    clockLayer,
    httpLayer,
    aiLayer,
    emailLayer,
    telemetryLayer
  );
  return overrides.layers && overrides.layers.length > 0
    ? mergeExtraServiceLayers(baseLayer, overrides.layers)
    : baseLayer;
}

export type TeableConnectionErrorCode =
  | 'not_granted'
  | 'reauth_required'
  | 'no_token'
  | 'missing_config'
  | 'unknown';

export type TeableCredentialsConfig = {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly appId?: string;
  readonly fetchImpl?: typeof fetch;
};

export type TeableConnectionToken = {
  readonly accessToken: string;
  readonly provider: string;
  readonly credentialId: string;
  readonly alias: string;
};

export type TeableConnectionCallParam = {
  readonly name: string;
  readonly value: string;
  readonly in: string;
};

export type TeableConnectionCallRequest =
  | {
      readonly endpoint: string;
      readonly method?: string;
      readonly body?: unknown;
      readonly parameters?: ReadonlyArray<TeableConnectionCallParam>;
    }
  | {
      readonly toolSlug: string;
      readonly arguments?: Readonly<Record<string, unknown>>;
    };

export type TeableConnectionCallResult<T = unknown> = {
  readonly data: T;
  readonly error: string | null;
  readonly logId?: string;
};

export type DomainCredentialsServiceShape = {
  readonly readRequiredSecret: (
    alias: string,
    description?: string
  ) => Effect.Effect<string, DomainServiceError>;
  readonly readOptionalSecret: (alias: string) => Effect.Effect<string | undefined>;
  readonly getConnectionToken: (
    alias: string,
    config?: TeableCredentialsConfig
  ) => Effect.Effect<TeableConnectionToken, DomainServiceError>;
  readonly callConnection: <T = unknown>(
    alias: string,
    request: TeableConnectionCallRequest,
    config?: TeableCredentialsConfig
  ) => Effect.Effect<TeableConnectionCallResult<T>, DomainServiceError>;
  readonly invokeAction: <T = unknown>(
    alias: string,
    toolSlug: string,
    args?: Readonly<Record<string, unknown>>,
    config?: TeableCredentialsConfig
  ) => Effect.Effect<T, DomainServiceError>;
};

function decodeTypedCredentialData<T>(value: unknown): T;
function decodeTypedCredentialData(value: unknown): unknown {
  return value;
}

function trimTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return raw.slice(0, end);
}

function readCredentialErrorBody(raw: unknown): {
  readonly message?: string;
  readonly serverCode?: string;
} {
  if (!isObjectRecord(raw)) return {};
  const msg = typeof raw['message'] === 'string' ? raw['message'] : undefined;
  const data = isObjectRecord(raw['data']) ? raw['data'] : undefined;
  const dataCode = data && typeof data['code'] === 'string' ? data['code'] : undefined;
  const topCode = typeof raw['code'] === 'string' ? raw['code'] : undefined;
  const serverCode = dataCode ?? topCode;
  return {
    ...(msg !== undefined ? { message: msg } : {}),
    ...(serverCode !== undefined ? { serverCode } : {}),
  };
}

function mapConnectionFailureCode(
  status: number,
  serverCode: string | undefined
): TeableConnectionErrorCode {
  if (status === 404) return 'not_granted';
  if (serverCode === 'CONNECTION_REAUTH_REQUIRED') return 'reauth_required';
  if (serverCode === 'CONNECTION_HAS_NO_TOKEN') return 'no_token';
  return 'unknown';
}

function resolveTeableCredentialsRuntime(config?: TeableCredentialsConfig): Effect.Effect<
  {
    readonly baseUrl: string;
    readonly token: string;
    readonly appId: string;
    readonly fetchImpl: typeof fetch;
  },
  DomainServiceError
> {
  const baseUrlRaw =
    config?.baseUrl ??
    readServiceRuntimeEnv('TEABLE_API_URL') ??
    readServiceRuntimeEnv('PUBLIC_ORIGIN') ??
    readServiceRuntimeEnv('NEXT_PUBLIC_TEABLE_API_URL');
  const token =
    config?.token ??
    readServiceRuntimeEnv('TEABLE_APP_TOKEN') ??
    readServiceRuntimeEnv('TEABLE_API_TOKEN') ??
    readServiceRuntimeEnv('TEABLE_TOKEN');
  const appId = config?.appId ?? readServiceRuntimeEnv('TEABLE_APP_ID');
  const missing: string[] = [];
  if (!baseUrlRaw) missing.push('TEABLE_API_URL');
  if (!token) missing.push('TEABLE_APP_TOKEN');
  if (!appId) missing.push('TEABLE_APP_ID');
  if (missing.length > 0 || !baseUrlRaw || !token || !appId) {
    return Effect.fail(
      new DomainServiceError(
        'TeableCredentials',
        `[missing_config] Missing Teable credential environment variable(s): ${missing.join(', ')}`,
        { cause: { code: 'missing_config', missing } }
      )
    );
  }
  const fetchImpl = config?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return Effect.fail(
      new DomainServiceError(
        'TeableCredentials',
        '[missing_config] globalThis.fetch is unavailable for Teable credential request',
        { cause: { code: 'missing_config' } }
      )
    );
  }
  return Effect.succeed({
    baseUrl: trimTrailingSlashes(baseUrlRaw),
    token,
    appId,
    fetchImpl,
  });
}

export function readOptionalDomainSecret(alias: string): Effect.Effect<string | undefined> {
  return Effect.sync(() => readServiceRuntimeEnv(alias));
}

export function readRequiredDomainSecret(
  alias: string,
  description?: string
): Effect.Effect<string, DomainServiceError> {
  return Effect.suspend(() => {
    const val = readServiceRuntimeEnv(alias);
    if (val !== undefined) return Effect.succeed(val);
    const descSuffix = description ? ` (${description})` : '';
    return Effect.fail(
      new DomainServiceError(
        'DomainSecret',
        `Required secret '${alias}'${descSuffix} is not set in server process.env.${alias}. Grant the secret on Teable App settings or configure process.env.${alias}.`
      )
    );
  });
}

export function getTeableConnectionToken(
  alias: string,
  config?: TeableCredentialsConfig
): Effect.Effect<TeableConnectionToken, DomainServiceError> {
  return Effect.gen(function* () {
    const cfg = yield* resolveTeableCredentialsRuntime(config);
    const url = `${cfg.baseUrl}/api/credential/resource/app/${encodeURIComponent(cfg.appId)}/connection-token`;
    const res = yield* Effect.tryPromise({
      try: async () => {
        const response = await cfg.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({ alias }),
          cache: 'no-store',
        });
        const rawBody: unknown = await response.json().catch(() => ({}));
        return { ok: response.ok, status: response.status, rawBody };
      },
      catch: (err) =>
        new DomainServiceError(
          'TeableCredentials',
          `[unknown] Failed to fetch connection token for '${alias}': ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        ),
    });
    if (!res.ok) {
      const errBody = readCredentialErrorBody(res.rawBody);
      const code = mapConnectionFailureCode(res.status, errBody.serverCode);
      const baseMsg = errBody.message ?? `Connection ${alias}: HTTP ${res.status}`;
      const hint =
        code === 'no_token'
          ? ` Call callTeableConnection('${alias}', ...) or invokeTeableIntegrationAction('${alias}', ...) instead.`
          : code === 'reauth_required'
            ? ' Owner must reconnect this integration in Teable Settings > Integrations.'
            : '';
      return yield* Effect.fail(
        new DomainServiceError('TeableCredentials', `[${code}] ${baseMsg}${hint}`, {
          cause: { code, alias, status: res.status, serverCode: errBody.serverCode },
        })
      );
    }
    const obj = isObjectRecord(res.rawBody) ? res.rawBody : {};
    const accessToken = typeof obj['accessToken'] === 'string' ? obj['accessToken'] : '';
    const provider = typeof obj['provider'] === 'string' ? obj['provider'] : '';
    const credentialId = typeof obj['credentialId'] === 'string' ? obj['credentialId'] : '';
    const resolvedAlias = typeof obj['alias'] === 'string' ? obj['alias'] : alias;
    if (!accessToken) {
      return yield* Effect.fail(
        new DomainServiceError(
          'TeableCredentials',
          `[unknown] Connection '${alias}' token response did not contain accessToken`,
          { cause: { code: 'unknown', alias, rawBody: res.rawBody } }
        )
      );
    }
    return {
      accessToken,
      provider,
      credentialId,
      alias: resolvedAlias,
    };
  });
}

export function callTeableConnection<T = unknown>(
  alias: string,
  request: TeableConnectionCallRequest,
  config?: TeableCredentialsConfig
): Effect.Effect<TeableConnectionCallResult<T>, DomainServiceError> {
  return Effect.gen(function* () {
    const cfg = yield* resolveTeableCredentialsRuntime(config);
    const url = `${cfg.baseUrl}/api/credential/resource/app/${encodeURIComponent(cfg.appId)}/composio-call`;
    const res = yield* Effect.tryPromise({
      try: async () => {
        const response = await cfg.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({ alias, ...request }),
          cache: 'no-store',
        });
        const rawBody: unknown = await response.json().catch(() => ({}));
        return { ok: response.ok, status: response.status, rawBody };
      },
      catch: (err) =>
        new DomainServiceError(
          'TeableCredentials',
          `[unknown] Failed to invoke connection '${alias}': ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        ),
    });
    if (!res.ok) {
      const errBody = readCredentialErrorBody(res.rawBody);
      const code = res.status === 404 ? 'not_granted' : 'unknown';
      const baseMsg = errBody.message ?? `Connection ${alias}: HTTP ${res.status}`;
      return yield* Effect.fail(
        new DomainServiceError('TeableCredentials', `[${code}] ${baseMsg}`, {
          cause: { code, alias, status: res.status, serverCode: errBody.serverCode },
        })
      );
    }
    const obj = isObjectRecord(res.rawBody) ? res.rawBody : {};
    const errorVal = typeof obj['error'] === 'string' ? obj['error'] : null;
    const logIdVal = typeof obj['logId'] === 'string' ? obj['logId'] : undefined;
    return {
      data: decodeTypedCredentialData<T>(obj['data']),
      error: errorVal,
      ...(logIdVal !== undefined ? { logId: logIdVal } : {}),
    };
  });
}

export function invokeTeableIntegrationAction<T = unknown>(
  alias: string,
  toolSlug: string,
  args?: Readonly<Record<string, unknown>>,
  config?: TeableCredentialsConfig
): Effect.Effect<T, DomainServiceError> {
  return Effect.gen(function* () {
    const res = yield* callTeableConnection<T>(
      alias,
      {
        toolSlug,
        ...(args !== undefined ? { arguments: args } : {}),
      },
      config
    );
    if (res.error) {
      return yield* Effect.fail(
        new DomainServiceError(
          'TeableCredentials',
          `Connection '${alias}' action '${toolSlug}' failed: ${res.error}`,
          { cause: { alias, toolSlug, logId: res.logId, error: res.error } }
        )
      );
    }
    return res.data;
  });
}

export class DomainCredentialsService extends Context.Service<
  DomainCredentialsService,
  DomainCredentialsServiceShape
>()('@teable/v2-domain/DomainCredentialsService') {
  static live(defaultConfig?: TeableCredentialsConfig): Layer.Layer<DomainCredentialsService> {
    return Layer.succeed(DomainCredentialsService, {
      readRequiredSecret: readRequiredDomainSecret,
      readOptionalSecret: readOptionalDomainSecret,
      getConnectionToken: (alias, cfg) => getTeableConnectionToken(alias, cfg ?? defaultConfig),
      callConnection: (alias, req, cfg) => callTeableConnection(alias, req, cfg ?? defaultConfig),
      invokeAction: (alias, slug, args, cfg) =>
        invokeTeableIntegrationAction(alias, slug, args, cfg ?? defaultConfig),
    });
  }

  static mock(
    impl: Partial<DomainCredentialsServiceShape> = {}
  ): Layer.Layer<DomainCredentialsService> {
    return Layer.succeed(DomainCredentialsService, {
      readRequiredSecret:
        impl.readRequiredSecret ??
        ((alias, description) => readRequiredDomainSecret(alias, description)),
      readOptionalSecret: impl.readOptionalSecret ?? readOptionalDomainSecret,
      getConnectionToken:
        impl.getConnectionToken ??
        ((alias) =>
          Effect.fail(
            new DomainServiceError(
              'TeableCredentials',
              `Mock DomainCredentialsService has no getConnectionToken handler for '${alias}'`
            )
          )),
      callConnection:
        impl.callConnection ??
        ((alias) =>
          Effect.fail(
            new DomainServiceError(
              'TeableCredentials',
              `Mock DomainCredentialsService has no callConnection handler for '${alias}'`
            )
          )),
      invokeAction:
        impl.invokeAction ??
        ((alias, toolSlug) =>
          Effect.fail(
            new DomainServiceError(
              'TeableCredentials',
              `Mock DomainCredentialsService has no invokeAction handler for '${alias}' / '${toolSlug}'`
            )
          )),
    });
  }
}

export function mergeLiveDomainServicesOverrides(
  base?: LiveDomainServicesOverrides,
  extra?: LiveDomainServicesOverrides
): LiveDomainServicesOverrides {
  const layers: Layer.Any[] = [];
  if (base?.layers) layers.push(...base.layers);
  if (extra?.layers) layers.push(...extra.layers);
  const email = extra?.email ?? base?.email;
  const http = extra?.http ?? base?.http;
  const ai = extra?.ai ?? base?.ai;
  const clock = extra?.clock ?? base?.clock;
  const telemetry = extra?.telemetry ?? base?.telemetry;
  return {
    ...(email ? { email } : {}),
    ...(http ? { http } : {}),
    ...(ai ? { ai } : {}),
    ...(clock ? { clock } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(layers.length > 0 ? { layers } : {}),
  };
}

export { RecordIdSchema, type RecordId };
