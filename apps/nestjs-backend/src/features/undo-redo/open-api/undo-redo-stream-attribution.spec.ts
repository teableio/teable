import { context, SpanKind, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { HttpErrorCode } from '@teable/core';
import {
  ActorId,
  createUndoRedoCommand,
  MemoryUndoRedoStore,
  ok,
  TableId,
  UndoRedoStackService,
} from '@teable/v2-core';
import type { DomainError, UndoEntry, UndoRedoReplayResult } from '@teable/v2-core';
import type { Response } from 'express';
import type { Result } from 'neverthrow';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomHttpException } from '../../../custom.exception';
import {
  createUndoAdmissionFixture,
  type UndoAdmissionFixture,
} from '../../../../test/utils/undo-admission-fixture';
import { TEABLE_REQUEST_ATTRIBUTION } from '../../canary/v2-attribution';
import { UndoRedoController } from './undo-redo.controller';
import { UndoRedoService, X_TEABLE_UNDO_REDO_ENGINE_HEADER } from './undo-redo.service';

const { sentryScope } = vi.hoisted(() => ({ sentryScope: { setTag: vi.fn() } }));

vi.mock('@sentry/nestjs', () => ({
  getCurrentScope: () => sentryScope,
  getIsolationScope: () => sentryScope,
  getCurrentHub: () => ({ getScope: () => sentryScope }),
}));

const tableId = `tbl${'a'.repeat(16)}`;
const windowId = 'window';
const actorId = ActorId.create('usrxxx')._unsafeUnwrap();

// This package targets ES2022, before Promise.withResolvers is in the TS library.
const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
};

// Exercise the service's v2 replay wrapper and the controller's SSE writer.
// The permission case also runs the stack's real reservation and preflight.
describe('undo/redo stream selected replay-stack attribution', () => {
  let admission: UndoAdmissionFixture;
  beforeAll(async () => {
    admission = await createUndoAdmissionFixture();
  });
  beforeEach(async () => {
    await admission.clear();
  });
  afterAll(async () => {
    await admission?.close();
  });
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let manager: AsyncLocalStorageContextManager;

  beforeEach(() => {
    sentryScope.setTag.mockClear();
    trace.disable();
    context.disable();
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await provider.shutdown();
    manager.disable();
    trace.disable();
    context.disable();
    vi.restoreAllMocks();
  });

  const fixture = (v2Present: boolean, undoStore = new MemoryUndoRedoStore()) => {
    const store: Record<string, unknown> = {
      useV2: false,
      v2Reason: 'disabled',
      v2Feature: 'undoRedo',
      v2ExecutionAttribution: {},
      ['user.id']: actorId.toString(),
    };
    const cls = {
      get: (key: string) => store[key],
      set: (key: string, value: unknown) => {
        store[key] = value;
      },
    };
    const headers: Record<string, string> = {};
    const writes: string[] = [];
    const response = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      status: vi.fn(),
      setHeader: vi.fn((key: string, value: string) => {
        headers[key] = value;
      }),
      flushHeaders: vi.fn(() => {
        response.headersSent = true;
      }),
      on: vi.fn(),
      write: vi.fn((data: string) => {
        writes.push(data);
        return true;
      }),
      end: vi.fn(() => {
        response.writableEnded = true;
      }),
    };
    const v2Replay = vi.fn<UndoRedoStackService['applyUndo']>(
      async (_ctx, _tableId, _windowId, options) => {
        if (v2Present) {
          options?.onProgress?.({ phase: 'replaying', totalCount: 1, processedCount: 1 });
        }
        return ok(v2Present ? { entryCount: 1 } : null);
      }
    );
    const validPermissions = vi.fn().mockResolvedValue([]);
    const service = new UndoRedoService(
      {
        getContainerForTable: vi.fn(async () =>
          admission.container({ applyUndo: v2Replay, applyRedo: v2Replay }, undoStore)
        ),
      } as never,
      { createContext: vi.fn().mockResolvedValue({ actorId }) } as never,
      cls as never,
      {} as never,
      {} as never,
      { validPermissions } as never
    );
    return {
      controller: new UndoRedoController(service, cls as never),
      response,
      headers,
      writes,
      store,
      undoStore,
      v2Replay,
      validPermissions,
    };
  };

  it('leaves ordinary and streamed permission vetoes unattributed', async () => {
    const undoStore = new MemoryUndoRedoStore();
    const f = fixture(false, undoStore);
    const recordId = `rec${'a'.repeat(16)}`;
    const entry: UndoEntry = {
      scope: { actorId, tableId: TableId.create(tableId)._unsafeUnwrap(), windowId },
      undoCommand: createUndoRedoCommand('RestoreRecords', {
        tableId,
        records: [{ recordId, fields: {} }],
      }),
      redoCommand: createUndoRedoCommand('DeleteRecords', { tableId, recordIds: [recordId] }),
      createdAt: new Date().toISOString(),
    };
    (await undoStore.append(entry.scope, entry))._unsafeUnwrap();
    const execute = vi.fn();
    const stack = new UndoRedoStackService(undoStore, { execute } as never);
    f.v2Replay.mockImplementation(stack.applyUndo.bind(stack));
    const message = `not allowed to operate record|create on ${tableId}`;
    const code = HttpErrorCode.RESTRICTED_RESOURCE;
    const localization = { i18nKey: 'httpErrors.permission.notAllowedOperation' } as const;
    f.validPermissions.mockRejectedValue(new CustomHttpException(message, code, { localization }));

    const response = f.response as unknown as Response;
    await trace.getTracer('test').startActiveSpan('HTTP undo', async (span) => {
      await expect(f.controller.undo(windowId, tableId, response)).rejects.toMatchObject({
        status: 403,
        code,
        message,
      });
      span.end();
    });
    expect(f.headers).toEqual({});

    await trace.getTracer('test').startActiveSpan('HTTP undo stream', async (span) => {
      await f.controller.undoStream(windowId, tableId, response);
      span.end();
    });
    expect(f.response.status).toHaveBeenCalledWith(200);
    expect(f.response.end).toHaveBeenCalledOnce();
    expect(f.writes.map((write) => JSON.parse(write.slice('data: '.length)))).toEqual([
      { id: 'error', mode: 'undo', message, code, localization },
    ]);
    expect(f.headers).toEqual({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    expect(sentryScope.setTag).not.toHaveBeenCalled();
    expect(f.store.v2ExecutionAttribution).toEqual({});
    expect(
      exporter.getFinishedSpans().map((span) => span.attributes[TEABLE_REQUEST_ATTRIBUTION])
    ).toEqual([undefined, undefined]);
    expect(execute).not.toHaveBeenCalled();
    expect((await undoStore.list(entry.scope))._unsafeUnwrap()).toEqual([entry]);
  });

  it('attributes a restricted-resource error thrown by replay to v2 before opening the stream', async () => {
    const f = fixture(true);
    const message = 'replay failed';
    const code = HttpErrorCode.RESTRICTED_RESOURCE;
    f.v2Replay.mockRejectedValue(new CustomHttpException(message, code));

    await trace.getTracer('test').startActiveSpan('HTTP replay failure', async (span) => {
      await f.controller.undoStream(windowId, tableId, f.response as unknown as Response);
      span.end();
    });

    expect(f.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(f.headers['x-teable-v2-reason']).toBe('undo_redo_engine');
    expect(sentryScope.setTag).toHaveBeenCalledWith(TEABLE_REQUEST_ATTRIBUTION, 'v2');
    expect(exporter.getFinishedSpans()[0].attributes[TEABLE_REQUEST_ATTRIBUTION]).toBe('v2');
    expect(f.writes.map((write) => JSON.parse(write.slice('data: '.length)))).toEqual([
      { id: 'error', mode: 'undo', engine: 'v2', message, code },
    ]);
  });

  it.each(['undoStream', 'redoStream'] as const)(
    'corrects %s v1->v2 when v2 replay runs on a non-v2 canary context',
    async (method) => {
      const f = fixture(true);
      await trace
        .getTracer('test')
        .startActiveSpan('HTTP stream', { kind: SpanKind.SERVER }, async (span) => {
          await f.controller[method](windowId, tableId, f.response as unknown as Response);
          span.end();
        });
      expect(f.v2Replay).toHaveBeenCalledOnce();
      expect(f.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      expect(f.headers['x-teable-v2']).toBe('true');
      expect(f.headers['x-teable-v2-reason']).toBe('undo_redo_engine');
      expect(f.store.useV2).toBe(false);
      expect(f.headers['x-teable-v2-feature']).toBe('undoRedo');
      expect(exporter.getFinishedSpans()[0].attributes[TEABLE_REQUEST_ATTRIBUTION]).toBe('v2');
      expect(f.writes.join('')).toContain('"engine":"v2"');
    }
  );

  it.each(['undoStream', 'redoStream'] as const)(
    'opens heartbeat-capable SSE after progress and before deferred v2 %s resolves',
    async (method) => {
      vi.useFakeTimers();
      const f = fixture(true);
      const replayStarted = deferred<void>();
      const replay = deferred<Result<UndoRedoReplayResult | null, DomainError>>();
      f.v2Replay.mockImplementation(async (_ctx, _tableId, _windowId, options) => {
        options?.onProgress?.({ phase: 'replaying', totalCount: 1, processedCount: 0 });
        replayStarted.resolve();
        return replay.promise;
      });

      const pending = f.controller[method](windowId, tableId, f.response as unknown as Response);
      await replayStarted.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.response.flushHeaders).toHaveBeenCalledOnce();
      expect(f.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      expect(f.headers['x-teable-v2']).toBe('true');

      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.writes).toContain(': ping\n\n');
      expect(f.response.end).not.toHaveBeenCalled();

      replay.resolve(ok({ entryCount: 1 }));
      await pending;
      expect(f.response.end).toHaveBeenCalledOnce();
      expect(f.writes.join('')).toContain('"status":"fulfilled"');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.writes.filter((write) => write === ': ping\n\n')).toHaveLength(1);
    }
  );

  it('does not claim execution of either engine for an empty stream', async () => {
    const f = fixture(false);
    await trace.getTracer('test').startActiveSpan('HTTP empty stream', async (span) => {
      await f.controller.undoStream(windowId, tableId, f.response as unknown as Response);
      span.end();
    });
    expect(f.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBeUndefined();
    expect(f.headers['x-teable-v2-reason']).toBeUndefined();
    expect(exporter.getFinishedSpans()[0].attributes[TEABLE_REQUEST_ATTRIBUTION]).toBeUndefined();
    expect(f.writes.join('')).toContain('"status":"empty"');
  });
});
