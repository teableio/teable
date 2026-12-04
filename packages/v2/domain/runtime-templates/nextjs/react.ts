'use client';

import {
  QueryClient,
  QueryClientProvider,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import * as Cause from 'effect/Cause';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  type DomainActionResult,
  type DomainCommandOutput,
  type DomainRecord,
  type FieldId,
  FieldIdSchema,
  type NormalizedDomainErrorPayload,
  NormalizedDomainErrorPayloadSchema,
} from './runtime';

export { useQueryClient };

// ---------------------------------------------------------------------------
// 1. Browser QueryClient Management (WeakMap-scoped, zero module `let`)
// ---------------------------------------------------------------------------

const browserQueryClients = new WeakMap<object, QueryClient>();

function createDomainQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: false,
      },
    },
  });
}

export function getDomainQueryClient(): QueryClient {
  if (typeof window === 'undefined') {
    return createDomainQueryClient();
  }
  const existing = browserQueryClients.get(window);
  if (existing) {
    return existing;
  }
  const created = createDomainQueryClient();
  browserQueryClients.set(window, created);
  return created;
}

export function resetBrowserDomainQueryClient(): void {
  if (typeof window === 'undefined') return;
  const existing = browserQueryClients.get(window);
  if (!existing) return;
  const clearFn = Reflect.get(existing, 'clear');
  if (typeof clearFn === 'function') {
    Reflect.apply(clearFn, existing, []);
  }
  browserQueryClients.delete(window);
}

export function DomainQueryProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const [client] = useState(() => getDomainQueryClient());
  return createElement(QueryClientProvider, { client }, children);
}

// ---------------------------------------------------------------------------
// 2. Typed ClientDomainError (Schema.TaggedError, zero plain Error extends)
// ---------------------------------------------------------------------------

export class ClientDomainError extends Schema.TaggedError<ClientDomainError>('ClientDomainError')(
  'ClientDomainError',
  {
    code: Schema.NonEmptyString,
    message: Schema.String,
    category: Schema.optional(Schema.String),
    httpStatus: Schema.optional(Schema.Int),
    retryable: Schema.optional(Schema.Boolean),
    field: Schema.optional(Schema.String),
    fieldId: Schema.optional(FieldIdSchema),
    fieldType: Schema.optional(Schema.String),
    feature: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Finite),
    current: Schema.optional(Schema.Finite),
    sourceCode: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Unknown),
    payload: Schema.optional(NormalizedDomainErrorPayloadSchema),
  }
) {}

class TypedClientDomainErrorImpl<TError extends string = string> extends ClientDomainError {
  override readonly code: TError;
  readonly typedPayload: NormalizedDomainErrorPayload<TError>;

  constructor(
    payload: NormalizedDomainErrorPayload<TError>,
    extras: {
      readonly category?: string;
      readonly httpStatus?: number;
      readonly retryable?: boolean;
      readonly field?: string;
      readonly fieldId?: FieldId;
      readonly fieldType?: string;
      readonly feature?: string;
      readonly limit?: number;
      readonly current?: number;
      readonly sourceCode?: string;
    }
  ) {
    super({
      code: payload._tag,
      message: payload.message,
      payload,
      ...extras,
    });
    this.code = payload._tag;
    this.typedPayload = payload;
  }
}

export type TypedClientDomainError<TError extends string = string> = ClientDomainError & {
  readonly code: TError;
  readonly typedPayload?: NormalizedDomainErrorPayload<TError>;
};

// ---------------------------------------------------------------------------
// 3. Query Keys & Value Readers (Cast-Free)
// ---------------------------------------------------------------------------

export const domainQueryKeys = {
  all: ['domain'] as const,
  query: <K extends string>(name: K, input?: unknown) =>
    input === undefined
      ? (['domain', 'query', name] as const)
      : (['domain', 'query', name, input] as const),
  page: <K extends string>(name: K, params?: unknown) =>
    params === undefined
      ? (['domain', 'page', name] as const)
      : (['domain', 'page', name, params] as const),
} as const;

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

function readNum(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function readBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = obj[key];
  return typeof v === 'boolean' ? v : undefined;
}

function toOptionalFieldId(raw: string | undefined): FieldId | undefined {
  if (!raw) return undefined;
  const opt = Schema.decodeUnknownOption(FieldIdSchema)(raw);
  return Option.isSome(opt) ? opt.value : undefined;
}

function toPlainRecord(obj?: object): Readonly<Record<string, unknown>> | undefined {
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = v;
  }
  return out;
}

function buildDomainGetUrl(
  kind: 'query' | 'page',
  name: string,
  input?: Readonly<Record<string, unknown>>
): string {
  const params = new URLSearchParams();
  if (input) {
    for (const [k, v] of Object.entries(input)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
  }
  const qs = params.toString();
  const base = `/api/domain/${kind}/${encodeURIComponent(name)}`;
  return qs ? `${base}?${qs}` : base;
}

function pickClientErrorExtras(src: {
  readonly category?: string;
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly field?: string;
  readonly fieldId?: FieldId;
  readonly fieldType?: string;
  readonly feature?: string;
  readonly limit?: number;
  readonly current?: number;
  readonly sourceCode?: string;
}) {
  return {
    ...(src.category !== undefined ? { category: src.category } : {}),
    ...(src.httpStatus !== undefined ? { httpStatus: src.httpStatus } : {}),
    ...(src.retryable !== undefined ? { retryable: src.retryable } : {}),
    ...(src.field !== undefined ? { field: src.field } : {}),
    ...(src.fieldId !== undefined ? { fieldId: src.fieldId } : {}),
    ...(src.fieldType !== undefined ? { fieldType: src.fieldType } : {}),
    ...(src.feature !== undefined ? { feature: src.feature } : {}),
    ...(src.limit !== undefined ? { limit: src.limit } : {}),
    ...(src.current !== undefined ? { current: src.current } : {}),
    ...(src.sourceCode !== undefined ? { sourceCode: src.sourceCode } : {}),
  };
}

function fetchDomainGetEffect<TResult>(
  kind: 'query' | 'page',
  name: string,
  input: Readonly<Record<string, unknown>> | undefined,
  isValidData: (data: unknown) => data is TResult
): Effect.Effect<TResult, ClientDomainError> {
  const label = kind === 'page' ? 'Page' : 'Query';
  const url = buildDomainGetUrl(kind, name, input);
  return Effect.tryPromise({
    try: async (signal) => {
      const res = await globalThis.fetch(url, { method: 'GET', signal });
      const rawJson: unknown = await res.json().catch(() => null);
      const payload = isRec(rawJson) ? rawJson : undefined;
      const okFlag = payload ? readBool(payload, 'ok') === true : false;
      const rawData = payload ? payload['data'] : undefined;
      if (!res.ok || !okFlag || !isValidData(rawData)) {
        const errRec = payload && isRec(payload['error']) ? payload['error'] : undefined;
        const code =
          (errRec ? (readStr(errRec, '_tag') ?? readStr(errRec, 'code')) : undefined) ??
          `${label}Failed`;
        const message =
          (errRec ? readStr(errRec, 'message') : undefined) ??
          `${label} '${name}' failed (HTTP ${res.status})`;
        throw new ClientDomainError({
          code,
          message,
          ...pickClientErrorExtras({
            category: errRec ? readStr(errRec, 'category') : undefined,
            httpStatus: (errRec ? readNum(errRec, 'httpStatus') : undefined) ?? res.status,
            retryable:
              (errRec ? readBool(errRec, 'retryable') : undefined) ??
              (res.status >= 500 || res.status === 429),
            field: errRec ? readStr(errRec, 'field') : undefined,
            fieldId: toOptionalFieldId(errRec ? readStr(errRec, 'fieldId') : undefined),
            fieldType: errRec ? readStr(errRec, 'fieldType') : undefined,
            feature: errRec ? readStr(errRec, 'feature') : undefined,
            limit: errRec ? readNum(errRec, 'limit') : undefined,
            current: errRec ? readNum(errRec, 'current') : undefined,
            sourceCode: errRec ? readStr(errRec, 'sourceCode') : undefined,
          }),
        });
      }
      return rawData;
    },
    catch: (cause) =>
      cause instanceof ClientDomainError
        ? cause
        : new ClientDomainError({
            code: 'NetworkError',
            message: cause instanceof Error ? cause.message : String(cause),
            retryable: true,
            cause,
          }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(15),
      orElse: () =>
        Effect.fail(
          new ClientDomainError({
            code: 'TimeoutError',
            message: `${label} '${name}' timed out`,
            retryable: true,
          })
        ),
    }),
    Effect.retry({
      times: 1,
      schedule: Schedule.exponential(Duration.millis(150)),
      while: (err) => Boolean(err.retryable),
    })
  );
}

export function fetchDomainQueryEffect<TRow = DomainRecord>(
  queryName: string,
  input?: object
): Effect.Effect<ReadonlyArray<TRow>, ClientDomainError> {
  return fetchDomainGetEffect(
    'query',
    queryName,
    toPlainRecord(input),
    (data): data is ReadonlyArray<TRow> => Array.isArray(data)
  );
}

export function fetchDomainPageEffect<TData = DomainRecord>(
  pageName: string,
  params?: object
): Effect.Effect<TData, ClientDomainError> {
  return fetchDomainGetEffect(
    'page',
    pageName,
    toPlainRecord(params),
    (data): data is TData => data !== undefined && data !== null
  );
}

// ---------------------------------------------------------------------------
// 4. Action -> Effect Bridge & Computed Consistency Waiter
// ---------------------------------------------------------------------------

function isActionFailure<TData, TError extends string>(
  res: DomainActionResult<TData, TError>
): res is { readonly ok: false; readonly error: NormalizedDomainErrorPayload<TError> } {
  return res.ok === false && 'error' in res;
}

export function actionToEffect<TInput, TData = DomainCommandOutput, TError extends string = string>(
  action: (input: TInput) => Promise<DomainActionResult<TData, TError>>,
  input: TInput
): Effect.Effect<TData, TypedClientDomainError<TError> | ClientDomainError> {
  return Effect.tryPromise({
    try: async () => {
      const res = await action(input);
      if (isActionFailure(res)) {
        throw new TypedClientDomainErrorImpl<TError>(
          res.error,
          pickClientErrorExtras({ ...res.error, retryable: res.error.retryable ?? false })
        );
      }
      return res.data;
    },
    catch: (cause): TypedClientDomainError<TError> | ClientDomainError =>
      cause instanceof ClientDomainError
        ? cause
        : new ClientDomainError({
            code: 'ActionError',
            message: cause instanceof Error ? cause.message : String(cause),
            retryable: true,
            cause,
          }),
  });
}

export type WaitUntilComputedOptions<TRow = DomainRecord> = {
  readonly fetchRow: (
    attempt: number
  ) => Promise<TRow | null | undefined> | TRow | null | undefined;
  readonly predicate: (row: TRow | null | undefined) => boolean;
  readonly delaysMs?: ReadonlyArray<number>;
  readonly maxAttempts?: number;
};

export type ComputedConsistencyResult<TRow = DomainRecord> = {
  readonly converged: boolean;
  readonly row: TRow | null | undefined;
  readonly attempts: number;
  readonly elapsedMs: number;
};

export async function waitForComputedConsistency<TRow = DomainRecord>(
  options: WaitUntilComputedOptions<TRow> & { readonly signal?: AbortSignal }
): Promise<ComputedConsistencyResult<TRow>> {
  const delays = options.delaysMs ?? [120, 250, 500];
  const totalAttempts =
    options.maxAttempts !== undefined
      ? Math.max(1, Math.floor(options.maxAttempts))
      : 1 + delays.length;
  const startedAt = Date.now();
  let lastRow: TRow | null | undefined = undefined;
  let attempts = 0;
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    if (options.signal?.aborted) break;
    attempts = attempt;
    lastRow = await Promise.resolve(options.fetchRow(attempt));
    if (options.predicate(lastRow)) {
      return { converged: true, row: lastRow, attempts, elapsedMs: Date.now() - startedAt };
    }
    if (attempt >= totalAttempts || options.signal?.aborted) break;
    const ms = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
    if (ms > 0) {
      await new Promise<void>((resolve) => {
        const timer = globalThis.setTimeout(resolve, ms);
        options.signal?.addEventListener(
          'abort',
          () => {
            globalThis.clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
    }
  }
  return { converged: false, row: lastRow, attempts, elapsedMs: Date.now() - startedAt };
}

// ---------------------------------------------------------------------------
// 5. Mutation & Query Options & Snapshot Hooks
// ---------------------------------------------------------------------------

export type UseEffectMutationOptions<
  TInput = unknown,
  TData = DomainCommandOutput,
  TError extends string = string,
  TQueryName extends string = string,
  TPageName extends string = string,
> = {
  readonly invalidates?: ReadonlyArray<TQueryName>;
  readonly invalidatesPages?: ReadonlyArray<TPageName>;
  readonly waitComputedMs?: ReadonlyArray<number>;
  readonly commandId?: string | ((input: TInput) => string);
  readonly waitUntil?: WaitUntilComputedOptions<unknown>;
  readonly optimisticUpdate?: (queryClient: QueryClient, input: TInput) => (() => void) | void;
  readonly fallbackErrorTag?: TError;
  readonly onSuccess?: (data: TData, input: TInput) => void;
  readonly onError?: (err: NormalizedDomainErrorPayload<TError>, input: TInput) => void;
};

export type UseEffectMutationResult<
  TInput = unknown,
  TData = DomainCommandOutput,
  TError extends string = string,
> = {
  readonly execute: (input: TInput) => Promise<DomainActionResult<TData, TError>>;
  readonly mutate: (input: TInput) => void;
  readonly mutateAsync: (input: TInput) => Promise<TData>;
  readonly isPending: boolean;
  readonly error: NormalizedDomainErrorPayload<TError | 'ActionError'> | null;
  readonly data: TData | null;
  readonly reset: () => void;
};

function makeFallbackActionErrorPayload(
  caught: unknown
): NormalizedDomainErrorPayload<'ActionError'> {
  const message =
    caught instanceof Error
      ? caught.message
      : isRec(caught)
        ? (readStr(caught, 'message') ?? String(caught))
        : String(caught);
  const httpStatus = isRec(caught) ? (readNum(caught, 'httpStatus') ?? 500) : 500;
  const retryable = isRec(caught) ? (readBool(caught, 'retryable') ?? false) : false;
  return {
    _tag: 'ActionError',
    code: isRec(caught) ? (readStr(caught, 'code') ?? 'ACTION_ERROR') : 'ACTION_ERROR',
    category: 'internal',
    httpStatus,
    retryable,
    message,
  };
}

function isTypedDomainPayloadError<TError extends string>(
  value: unknown
): value is TypedClientDomainErrorImpl<TError> {
  return value instanceof TypedClientDomainErrorImpl;
}

function interruptFiberRef(fiberRef: { current: Fiber.Fiber<void, never> | null }): void {
  if (!fiberRef.current) return;
  void Effect.runFork(Fiber.interrupt(fiberRef.current));
  fiberRef.current = null;
}

function scheduleComputedRefresh<TQueryName extends string, TPageName extends string>(
  delays: ReadonlyArray<number>,
  fiberRef: { current: Fiber.Fiber<void, never> | null },
  invalidateTargets: (
    targets?: ReadonlyArray<TQueryName>,
    pageTargets?: ReadonlyArray<TPageName>
  ) => void
): void {
  if (delays.length === 0) return;
  interruptFiberRef(fiberRef);
  const task = Effect.forEach(
    delays,
    (ms) =>
      typeof ms === 'number' && Number.isFinite(ms) && ms > 0
        ? Effect.sleep(Duration.millis(ms)).pipe(
            Effect.andThen(Effect.sync(() => invalidateTargets()))
          )
        : Effect.void,
    { concurrency: 1, discard: true }
  );
  fiberRef.current = Effect.runFork(task);
}

async function runMutationEffect<TData, TError extends string>(
  eff: Effect.Effect<TData, TypedClientDomainError<TError> | ClientDomainError>
): Promise<TData> {
  const exit = await Effect.runPromiseExit(eff);
  if (Exit.isSuccess(exit)) return exit.value;
  const failed = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failed)) {
    throw failed.value;
  }
  throw Cause.squash(exit.cause);
}

export function useEffectMutation<
  TInput = unknown,
  TData = DomainCommandOutput,
  TError extends string = string,
  TQueryName extends string = string,
  TPageName extends string = string,
>(
  buildEffect: (
    input: TInput
  ) => Effect.Effect<TData, TypedClientDomainError<TError> | ClientDomainError>,
  options?: UseEffectMutationOptions<TInput, TData, TError, TQueryName, TPageName>
): UseEffectMutationResult<TInput, TData, TError> {
  const queryClient = useQueryClient();
  const [error, setError] = useState<NormalizedDomainErrorPayload<TError | 'ActionError'> | null>(
    null
  );
  const [data, setData] = useState<TData | null>(null);
  const fiberRef = useRef<Fiber.Fiber<void, never> | null>(null);
  const waitAbortRef = useRef<AbortController | null>(null);
  const optionsRef = useRef<
    UseEffectMutationOptions<TInput, TData, TError, TQueryName, TPageName> | undefined
  >(options);

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  useEffect(() => {
    return () => {
      interruptFiberRef(fiberRef);
      waitAbortRef.current?.abort();
      waitAbortRef.current = null;
    };
  }, []);

  const invalidateTargets = useCallback(
    (targets?: ReadonlyArray<TQueryName>, pageTargets?: ReadonlyArray<TPageName>) => {
      const queryList = targets ?? optionsRef.current?.invalidates;
      const pageList = pageTargets ?? optionsRef.current?.invalidatesPages;
      const hasQueries = Boolean(queryList && queryList.length > 0);
      const hasPages = Boolean(pageList && pageList.length > 0);
      if (!hasQueries && !hasPages) {
        void queryClient.invalidateQueries({ queryKey: domainQueryKeys.all });
        return;
      }
      for (const queryName of queryList ?? []) {
        void queryClient.invalidateQueries({ queryKey: domainQueryKeys.query(queryName) });
      }
      for (const pageName of pageList ?? []) {
        void queryClient.invalidateQueries({ queryKey: domainQueryKeys.page(pageName) });
      }
    },
    [queryClient]
  );

  const {
    mutate,
    mutateAsync,
    isPending,
    reset: resetMutation,
  } = useMutation<TData, unknown, TInput, (() => void) | undefined>({
    onMutate: (input: TInput) => {
      setError(null);
      const rollback = optionsRef.current?.optimisticUpdate?.(queryClient, input);
      return typeof rollback === 'function' ? rollback : undefined;
    },
    mutationFn: (input: TInput) => runMutationEffect<TData, TError>(buildEffect(input)),
    onError: (err: unknown, input: TInput, rollback: (() => void) | undefined) => {
      rollback?.();
      if (isTypedDomainPayloadError<TError>(err)) {
        setError(err.typedPayload);
        optionsRef.current?.onError?.(err.typedPayload, input);
        return;
      }
      const fallback = makeFallbackActionErrorPayload(err);
      const fallbackTag = optionsRef.current?.fallbackErrorTag;
      if (fallbackTag !== undefined) {
        const typedErr: NormalizedDomainErrorPayload<TError> = {
          ...fallback,
          _tag: fallbackTag,
        };
        setError(typedErr);
        optionsRef.current?.onError?.(typedErr, input);
        return;
      }
      setError(fallback);
    },
    onSuccess: (result: TData, input: TInput) => {
      setData(result);
      invalidateTargets();
      scheduleComputedRefresh(
        optionsRef.current?.waitComputedMs ?? [],
        fiberRef,
        invalidateTargets
      );
      const waitUntil = optionsRef.current?.waitUntil;
      if (waitUntil) {
        waitAbortRef.current?.abort();
        const controller = new AbortController();
        waitAbortRef.current = controller;
        void waitForComputedConsistency({ ...waitUntil, signal: controller.signal }).then(() => {
          if (!controller.signal.aborted) invalidateTargets();
        });
      }
      optionsRef.current?.onSuccess?.(result, input);
    },
  });

  const reset = useCallback(() => {
    resetMutation();
    setError(null);
    setData(null);
  }, [resetMutation]);

  const execute = useCallback(
    async (input: TInput): Promise<DomainActionResult<TData, TError>> => {
      try {
        const value = await mutateAsync(input);
        return { ok: true, data: value };
      } catch (err) {
        if (isTypedDomainPayloadError<TError>(err)) {
          return { ok: false, error: err.typedPayload };
        }
        const fallbackTag = optionsRef.current?.fallbackErrorTag;
        if (fallbackTag !== undefined) {
          const fallback = makeFallbackActionErrorPayload(err);
          return {
            ok: false,
            error: {
              ...fallback,
              _tag: fallbackTag,
            },
          };
        }
        throw err;
      }
    },
    [mutateAsync]
  );

  return {
    execute,
    mutate,
    mutateAsync,
    isPending,
    error,
    data,
    reset,
  };
}

export function createDomainQueryOptions<TRow = DomainRecord>(queryName: string, input?: object) {
  return queryOptions({
    queryKey: domainQueryKeys.query(queryName, input),
    queryFn: () => Effect.runPromise(fetchDomainQueryEffect<TRow>(queryName, input)),
  });
}

export function createDomainPageQueryOptions<TData = DomainRecord>(
  pageName: string,
  params?: object
) {
  return queryOptions({
    queryKey: domainQueryKeys.page(pageName, params),
    queryFn: () => Effect.runPromise(fetchDomainPageEffect<TData>(pageName, params)),
  });
}

function nextInvocationCommandId(): string {
  const gCrypto = globalThis.crypto;
  if (gCrypto && typeof gCrypto.randomUUID === 'function') return gCrypto.randomUUID();
  return `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function attachInvocationCommandId<TInput>(
  input: TInput,
  commandIdOpt?: string | ((input: TInput) => string)
): TInput {
  if (!isRec(input)) return input;
  const existingCmdId = readStr(input, '__commandId');
  if (existingCmdId && existingCmdId.length > 0) return input;
  const resolved =
    typeof commandIdOpt === 'function'
      ? commandIdOpt(input)
      : typeof commandIdOpt === 'string' && commandIdOpt.length > 0
        ? commandIdOpt
        : nextInvocationCommandId();
  return Object.assign({}, input, { __commandId: resolved });
}

export function createDomainMutationHook<
  TQueryName extends string = string,
  TCommandName extends string = string,
  TPageName extends string = string,
>(
  invalidatesMap: Readonly<Record<TCommandName, ReadonlyArray<TQueryName>>>,
  computedDelaysMap: Readonly<Record<TCommandName, ReadonlyArray<number>>>,
  invalidatesPagesMap?: Readonly<Record<TCommandName, ReadonlyArray<TPageName>>>
) {
  return function useDomainMutation<
    TInput = unknown,
    TData = DomainCommandOutput,
    TError extends string = string,
  >(
    commandName: TCommandName,
    action: (input: TInput) => Promise<DomainActionResult<TData, TError>>,
    options?: UseEffectMutationOptions<TInput, TData, TError, TQueryName, TPageName>
  ): UseEffectMutationResult<TInput, TData, TError> {
    return useEffectMutation(
      (input: TInput) =>
        actionToEffect(action, attachInvocationCommandId(input, options?.commandId)),
      {
        invalidates: invalidatesMap[commandName],
        invalidatesPages: invalidatesPagesMap?.[commandName],
        waitComputedMs: computedDelaysMap[commandName],
        ...options,
      }
    );
  };
}

export function createUseDomainSnapshot<TSnapshot extends object>(
  queryNames: ReadonlyArray<keyof TSnapshot & string>
) {
  const fixedNames = [...queryNames];
  function useDomainSnapshot(initialSnapshot: TSnapshot): {
    readonly data: TSnapshot;
    readonly isFetching: boolean;
    readonly refetchAll: () => Promise<void>;
  };
  function useDomainSnapshot(): {
    readonly data: Readonly<Partial<Record<keyof TSnapshot & string, ReadonlyArray<unknown>>>>;
    readonly isFetching: boolean;
    readonly refetchAll: () => Promise<void>;
  };
  function useDomainSnapshot(initialSnapshot?: TSnapshot): {
    readonly data:
      | TSnapshot
      | Readonly<Partial<Record<keyof TSnapshot & string, ReadonlyArray<unknown>>>>;
    readonly isFetching: boolean;
    readonly refetchAll: () => Promise<void>;
  } {
    const queryClient = useQueryClient();
    const [hydratedAt] = useState(() => Date.now());
    const base = initialSnapshot ? Object.assign({}, initialSnapshot) : undefined;
    const entries: Partial<Record<keyof TSnapshot & string, ReadonlyArray<unknown>>> = {};
    let isFetching = false;
    for (const name of fixedNames) {
      const rawInit = initialSnapshot ? initialSnapshot[name] : undefined;
      const initRows = Array.isArray(rawInit) ? rawInit : undefined;
      // oxlint-disable-next-line react/rules-of-hooks
      const q = useQuery({
        ...createDomainQueryOptions<unknown>(name),
        ...(initRows !== undefined
          ? { initialData: initRows, initialDataUpdatedAt: hydratedAt }
          : {}),
      });
      const rows = q.data ?? initRows ?? [];
      entries[name] = rows;
      if (base) {
        Reflect.set(base, name, rows);
      }
      if (q.isFetching) isFetching = true;
    }
    const refetchAll = useCallback(
      () => queryClient.invalidateQueries({ queryKey: domainQueryKeys.all }),
      [queryClient]
    );
    return { data: base ?? entries, isFetching, refetchAll };
  }
  return useDomainSnapshot;
}

export function createDomainCommandHook<
  TQueryName extends string,
  TInputMap extends object,
  TErrorMap extends { readonly [K in keyof TInputMap]: string },
  TPageName extends string = string,
>(
  actions: {
    readonly [K in keyof TInputMap]: (
      input: TInputMap[K]
    ) => Promise<DomainActionResult<DomainCommandOutput, TErrorMap[K]>>;
  },
  useMutationHook: <TInput = unknown, TData = DomainCommandOutput, TError extends string = string>(
    commandName: keyof TInputMap & string,
    action: (input: TInput) => Promise<DomainActionResult<TData, TError>>,
    options?: UseEffectMutationOptions<TInput, TData, TError, TQueryName, TPageName>
  ) => UseEffectMutationResult<TInput, TData, TError>
) {
  return function useDomainCommand<K extends keyof TInputMap & string>(
    commandName: K,
    options?: UseEffectMutationOptions<
      TInputMap[K],
      DomainCommandOutput,
      TErrorMap[K],
      TQueryName,
      TPageName
    >
  ): UseEffectMutationResult<TInputMap[K], DomainCommandOutput, TErrorMap[K]> {
    return useMutationHook<TInputMap[K], DomainCommandOutput, TErrorMap[K]>(
      commandName,
      actions[commandName],
      options
    );
  };
}
