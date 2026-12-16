import { context, SpanKind, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { createUndoRedoCommand, ok, TableId } from '@teable/v2-core';
import type { UndoEntry } from '@teable/v2-core';
import type { Response } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUndoAdmissionFixture,
  type UndoAdmissionFixture,
} from '../../../../test/utils/undo-admission-fixture';
import { TEABLE_REQUEST_ATTRIBUTION } from '../../canary/v2-attribution';
import { UndoRedoController } from './undo-redo.controller';
import { UndoRedoService, X_TEABLE_UNDO_REDO_ENGINE_HEADER } from './undo-redo.service';

const tableId = `tbl${'a'.repeat(16)}`;
const windowId = 'window';

// This package targets ES2022, before Promise.withResolvers is in the TS library.
const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
};

// Exercise the real service's v2 replay wrapper and the real controller's
// SSE writer. Only persistence and replay payload execution are replaced.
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

  const fixture = (v2Present: boolean) => {
    const store: Record<string, unknown> = {
      useV2: false,
      v2Reason: 'disabled',
      v2Feature: 'undoRedo',
      ['user.id']: 'actor',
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
    const entry: UndoEntry = {
      scope: {
        actorId: 'actor' as never,
        tableId: TableId.create(tableId)._unsafeUnwrap(),
        windowId,
      },
      undoCommand: createUndoRedoCommand('DeleteRecords', { tableId, recordIds: [] }),
      redoCommand: createUndoRedoCommand('DeleteRecords', { tableId, recordIds: [] }),
      createdAt: new Date().toISOString(),
    };
    const v2Replay = vi.fn(
      async (
        _ctx: unknown,
        _tableId: unknown,
        _windowId: unknown,
        options?: {
          onProgress?: (progress: {
            phase: 'undoing';
            totalEntries: number;
            executedEntries: number;
          }) => void;
        }
      ) => {
        if (v2Present) {
          options?.onProgress?.({ phase: 'undoing', totalEntries: 1, executedEntries: 1 });
        }
        return ok(v2Present ? entry : null);
      }
    );
    const service = new UndoRedoService(
      {
        getContainerForTable: vi.fn(async () =>
          admission.container({ applyUndo: v2Replay, applyRedo: v2Replay })
        ),
      } as never,
      { createContext: vi.fn().mockResolvedValue({ actorId: 'actor' }) } as never,
      cls as never,
      {} as never,
      {} as never,
      { validPermissions: vi.fn().mockResolvedValue([]) } as never
    );
    return {
      controller: new UndoRedoController(service, cls as never),
      response,
      headers,
      writes,
      store,
      v2Replay,
    };
  };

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
      expect(f.store.useV2).toBe(true);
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
      const replay = deferred<ReturnType<typeof ok<UndoEntry>>>();
      f.v2Replay.mockImplementation(async (_ctx, _tableId, _windowId, options) => {
        options?.onProgress?.({ phase: 'undoing', totalEntries: 1, executedEntries: 0 });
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

      replay.resolve(ok({} as UndoEntry));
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
