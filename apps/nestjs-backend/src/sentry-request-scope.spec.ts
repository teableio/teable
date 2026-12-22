/* eslint-disable @typescript-eslint/naming-convention */
import { Logger } from '@nestjs/common';
import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import * as Sentry from '@sentry/nestjs';
import type { NextFunction, Request, Response } from 'express';
import { emitV2Attribution } from './features/canary/v2-attribution';
import { ColdStorageUnavailableError } from './features/cold-archive/cold-errors';
import { TableQuerySearchMetricsService } from './features/v2/table-query-search-observability';
import { GlobalExceptionFilter } from './filter/global-exception.filter';
import { sentryRequestScopeMiddleware } from './sentry-request-scope';

const events: Sentry.ErrorEvent[] = [];
let client: Sentry.NodeClient;
const contextManager = new AsyncLocalStorageContextManager();

const filter = new GlobalExceptionFilter({
  getOrThrow: () => ({ enableGlobalErrorLogging: false }),
  get: () => undefined,
} as never);
const host = {
  switchToHttp: () => ({
    getRequest: () => ({ url: '/api/test' }),
    getResponse: () => {
      const response = { headersSent: false, status: () => response, json: () => response };
      return response;
    },
  }),
};

const runRequest = (handler: () => Promise<void>) =>
  new Promise<void>((resolve, reject) => {
    sentryRequestScopeMiddleware(
      {} as Request,
      {} as Response,
      (() => {
        handler().then(resolve, reject);
      }) as NextFunction
    );
  });

const tableQuery = (tableId: string) => ({
  tableId,
  queryKind: 'search' as const,
  querySource: 'v2.list_records' as const,
  searchMode: 'trigram' as const,
  accessPath: 'trigram' as const,
});

const v2Attribution = { useV2: true, v2Reason: 'native_only', v2Feature: 'getRecords' } as const;

const eventFor = (message: string) => {
  const event = events.find((item) => item.exception?.values?.[0]?.value === message);
  if (!event) throw new Error(`no Sentry event for ${message}`);
  return event;
};

const teableTags = (event: Sentry.ErrorEvent) =>
  Object.keys(event.tags ?? {}).filter((key) => key.startsWith('teable.'));

describe('Sentry request scope', () => {
  beforeAll(() => {
    context.setGlobalContextManager(contextManager.enable());
    client = new Sentry.NodeClient({
      dsn: 'https://public@sentry.invalid/1',
      integrations: [Sentry.openTelemetryIntegration()],
      stackParser: Sentry.defaultStackParser,
      sendClientReports: false,
      transport: () => ({
        send: () => Promise.resolve({ statusCode: 200 }),
        flush: () => Promise.resolve(true),
      }),
      beforeSend: (event) => {
        events.push(event);
        return null;
      },
    });
    Sentry.getCurrentScope().setClient(client);
    client.init();
  });

  afterAll(async () => {
    await client.close(2_000);
    context.disable();
  });

  beforeEach(() => {
    events.length = 0;
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  it('tags each request event with only the query and v2 attribution of that request', async () => {
    const metrics = new TableQuerySearchMetricsService({ tableIdMetricAllowlist: new Set() });
    const span = trace.wrapSpanContext({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: TraceFlags.SAMPLED,
    });
    let queried!: () => void;
    const aQueried = new Promise<void>((resolve) => (queried = resolve));
    let reported!: () => void;
    const bReported = new Promise<void>((resolve) => (reported = resolve));

    await Promise.all([
      runRequest(async () => {
        metrics.recordRequest(tableQuery('tblRequestA'));
        emitV2Attribution(undefined, v2Attribution);
        queried();
        await bReported;
        filter.catch(new ColdStorageUnavailableError('request A failed'), host as never);
      }),
      runRequest(() =>
        context.with(trace.setSpan(context.active(), span), async () => {
          await aQueried;
          filter.catch(new ColdStorageUnavailableError('request B failed'), host as never);
          reported();
        })
      ),
    ]);
    await client.flush(2_000);

    const eventA = eventFor('request A failed');
    expect(eventA.tags).toMatchObject({
      'teable.table_id': 'tblRequestA',
      'teable.query.kind': 'search',
      'teable.query.source': 'v2.list_records',
      'teable.search.mode': 'trigram',
      'teable.search.access_path': 'trigram',
      'teable.version': 'v2',
      'teable.v2.feature': 'getRecords',
    });
    expect(eventA.contexts?.table_query_search).toMatchObject({ tableId: 'tblRequestA' });

    const eventB = eventFor('request B failed');
    expect(teableTags(eventB)).toEqual([]);
    expect(eventB.contexts).not.toHaveProperty('table_query_search');
    expect(eventB.contexts?.trace?.trace_id).toBe(span.spanContext().traceId);
  });

  it('keeps queries and v2 attribution recorded outside a request off later request events', async () => {
    const metrics = new TableQuerySearchMetricsService({ tableIdMetricAllowlist: new Set() });
    metrics.recordRequest(tableQuery('tblBackground'));
    emitV2Attribution(undefined, v2Attribution);

    await runRequest(async () => {
      filter.catch(new ColdStorageUnavailableError('request failed'), host as never);
    });
    await client.flush(2_000);

    const event = eventFor('request failed');
    expect(teableTags(event)).toEqual([]);
    expect(event.contexts).not.toHaveProperty('table_query_search');
  });
});
