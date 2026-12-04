import * as Schema from 'effect/Schema';
import {
  CommandIdSchema,
  DomainCommandReceiptSchema,
  DomainTraceEventSchema,
  DomainTraceKindSchema,
  EntityNameSchema,
  IsoDateTimeSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  RecordIdSchema,
  UserIdSchema,
  type CommandId,
  type DomainCommandReceipt,
  type DomainCommandReceiptBase,
  type DomainTraceEvent,
  type DomainTraceKind,
  type EntityName,
  type IsoDateTime,
  type NonNegativeAmount,
  type NonNegativeInt,
  type RecordId,
  type UserId,
} from '../core/primitives';

export {
  CommandIdSchema,
  DomainCommandReceiptSchema,
  DomainTraceEventSchema,
  DomainTraceKindSchema,
  EntityNameSchema,
  IsoDateTimeSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  RecordIdSchema,
  UserIdSchema,
  type CommandId,
  type DomainCommandReceipt,
  type DomainCommandReceiptBase,
  type DomainTraceEvent,
  type DomainTraceKind,
  type EntityName,
  type IsoDateTime,
  type NonNegativeAmount,
  type NonNegativeInt,
  type RecordId,
  type UserId,
};

export const CreateDomainCommandReceiptInputSchema = Schema.Struct({
  commandId: CommandIdSchema,
  commandName: Schema.NonEmptyString,
  targetEntity: EntityNameSchema,
  recordId: Schema.optional(RecordIdSchema),
  version: Schema.optional(NonNegativeIntSchema),
  committedAt: Schema.optional(IsoDateTimeSchema),
  data: Schema.Unknown,
});

export type CreateDomainCommandReceiptInput<TData = unknown> = Omit<
  Schema.Schema.Type<typeof CreateDomainCommandReceiptInputSchema>,
  'data'
> & {
  readonly data: TData;
};

export function createDomainCommandReceipt<TData = unknown>(
  input: CreateDomainCommandReceiptInput<TData>
): DomainCommandReceipt<TData> {
  const version = input.version ?? Schema.decodeUnknownSync(NonNegativeIntSchema)(1);
  const committedAt =
    input.committedAt ?? Schema.decodeUnknownSync(IsoDateTimeSchema)(new Date().toISOString());
  return {
    commandId: input.commandId,
    commandName: input.commandName,
    targetEntity: input.targetEntity,
    ...(input.recordId !== undefined ? { recordId: input.recordId } : {}),
    version,
    committedAt,
    data: input.data,
  };
}

export function isDomainCommandReceipt(value: unknown): value is DomainCommandReceipt {
  return Schema.is(DomainCommandReceiptSchema)(value);
}

export type CommandIdempotencyCacheOptions = {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
};

export type CommandIdempotencyRunResult<TData = unknown> = {
  readonly receipt: DomainCommandReceipt<TData>;
  readonly deduplicated: boolean;
};

export type CommandIdempotencyCache = {
  runOnce<TData = unknown>(
    commandId: string,
    commandName: string,
    executeFn: () => Promise<DomainCommandReceipt<TData>> | DomainCommandReceipt<TData>
  ): Promise<CommandIdempotencyRunResult<TData>>;
  get<TData = unknown>(commandId: string): DomainCommandReceipt<TData> | undefined;
  has(commandId: string): boolean;
  delete(commandId: string): boolean;
  clear(): void;
  size(): number;
};

type CachedReceiptEntry = {
  readonly commandName: string;
  readonly receipt: DomainCommandReceipt;
  readonly expiresAt: number;
};

type InFlightReceiptEntry = {
  readonly commandName: string;
  readonly promise: Promise<DomainCommandReceipt>;
};

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_TTL_MS = 5 * 60 * 1000;

function bindReceiptType<TData>(
  receipt: DomainCommandReceipt
): receipt is DomainCommandReceipt<TData> {
  return typeof receipt === 'object' && receipt !== null && 'data' in receipt;
}

export function createCommandIdempotencyCache(
  options?: CommandIdempotencyCacheOptions
): CommandIdempotencyCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const committed = new Map<string, CachedReceiptEntry>();
  const inFlight = new Map<string, InFlightReceiptEntry>();

  const pruneExpired = (timestamp: number): void => {
    for (const [key, entry] of committed.entries()) {
      if (timestamp >= entry.expiresAt) {
        committed.delete(key);
      }
    }
  };

  const readCommitted = <TData>(commandId: string): DomainCommandReceipt<TData> | undefined => {
    const entry = committed.get(commandId);
    if (!entry) return undefined;
    if (now() >= entry.expiresAt) {
      committed.delete(commandId);
      return undefined;
    }
    // Refresh LRU order on read
    committed.delete(commandId);
    committed.set(commandId, entry);
    return bindReceiptType<TData>(entry.receipt) ? entry.receipt : undefined;
  };

  const storeCommitted = (
    commandId: string,
    commandName: string,
    receipt: DomainCommandReceipt
  ): void => {
    if (maxEntries <= 0 || ttlMs <= 0) return;
    const ts = now();
    pruneExpired(ts);
    if (committed.has(commandId)) {
      committed.delete(commandId);
    }
    while (committed.size >= maxEntries) {
      const oldestKey = committed.keys().next().value;
      if (oldestKey === undefined) break;
      committed.delete(oldestKey);
    }
    committed.set(commandId, {
      commandName,
      receipt,
      expiresAt: ts + ttlMs,
    });
  };

  return {
    async runOnce<TData = unknown>(
      commandId: string,
      commandName: string,
      executeFn: () => Promise<DomainCommandReceipt<TData>> | DomainCommandReceipt<TData>
    ): Promise<CommandIdempotencyRunResult<TData>> {
      const existing = readCommitted<TData>(commandId);
      if (existing) {
        return { receipt: existing, deduplicated: true };
      }

      const active = inFlight.get(commandId);
      if (active) {
        const activeReceipt = await active.promise;
        if (!bindReceiptType<TData>(activeReceipt)) {
          return Promise.reject(new Error(`Invalid cached command receipt for '${commandId}'`));
        }
        return { receipt: activeReceipt, deduplicated: true };
      }

      const executionPromise = Promise.resolve().then(() => executeFn());
      inFlight.set(commandId, { commandName, promise: executionPromise });

      try {
        const receipt = await executionPromise;
        inFlight.delete(commandId);
        storeCommitted(commandId, commandName, receipt);
        return { receipt, deduplicated: false };
      } catch (err) {
        inFlight.delete(commandId);
        committed.delete(commandId);
        throw err;
      }
    },

    get<TData = unknown>(commandId: string): DomainCommandReceipt<TData> | undefined {
      return readCommitted<TData>(commandId);
    },

    has(commandId: string): boolean {
      return readCommitted(commandId) !== undefined;
    },

    delete(commandId: string): boolean {
      return committed.delete(commandId);
    },

    clear(): void {
      committed.clear();
      inFlight.clear();
    },

    size(): number {
      pruneExpired(now());
      return committed.size;
    },
  };
}

export const DEFAULT_COMPUTED_CONSISTENCY_DELAYS_MS: ReadonlyArray<number> = [120, 250, 500];

export type WaitForComputedConsistencyOptions<TRow> = {
  readonly fetchRow: (
    attempt: number
  ) => Promise<TRow | null | undefined> | TRow | null | undefined;
  readonly predicate: (row: TRow | null | undefined) => boolean;
  readonly delaysMs?: ReadonlyArray<number>;
  readonly maxAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
};

export type ComputedConsistencyResult<TRow> = {
  readonly converged: boolean;
  readonly row: TRow | null | undefined;
  readonly attempts: number;
  readonly elapsedMs: number;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function currentTimeMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function resolveDelayForRetry(delays: ReadonlyArray<number>, retryIndex: number): number {
  if (delays.length === 0) return 0;
  const candidate = delays[Math.min(retryIndex, delays.length - 1)] ?? 0;
  return Number.isFinite(candidate) && candidate > 0 ? candidate : 0;
}

export async function waitForComputedConsistency<TRow>(
  options: WaitForComputedConsistencyOptions<TRow>
): Promise<ComputedConsistencyResult<TRow>> {
  const { fetchRow, predicate, signal } = options;
  const delays = options.delaysMs ?? DEFAULT_COMPUTED_CONSISTENCY_DELAYS_MS;
  const totalAttempts =
    options.maxAttempts !== undefined
      ? Math.max(1, Math.floor(options.maxAttempts))
      : 1 + delays.length;
  const sleepFn = options.sleep ?? ((ms: number) => defaultSleep(ms, signal));
  const startedAt = currentTimeMs();
  let lastRow: TRow | null | undefined = undefined;
  let attempts = 0;

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    if (signal?.aborted) break;
    attempts = attempt;
    lastRow = await Promise.resolve(fetchRow(attempt));
    if (predicate(lastRow)) {
      return {
        converged: true,
        row: lastRow,
        attempts,
        elapsedMs: Math.max(0, currentTimeMs() - startedAt),
      };
    }
    if (attempt >= totalAttempts || signal?.aborted) break;
    const delayMs = resolveDelayForRetry(delays, attempt - 1);
    if (delayMs > 0) {
      await sleepFn(delayMs);
    }
  }

  return {
    converged: false,
    row: lastRow,
    attempts,
    elapsedMs: Math.max(0, currentTimeMs() - startedAt),
  };
}

export type DomainObserver =
  | ((event: DomainTraceEvent) => void)
  | {
      readonly onEvent: (event: DomainTraceEvent) => void;
    };

const domainObservers = new Set<DomainObserver>();

export function registerDomainObserver(observer: DomainObserver): () => void {
  domainObservers.add(observer);
  return () => {
    domainObservers.delete(observer);
  };
}

export function clearDomainObservers(): void {
  domainObservers.clear();
}

export function getDomainObserverCount(): number {
  return domainObservers.size;
}

function hasCatchMethod(
  value: unknown
): value is { readonly catch: (onRejected: () => void) => unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'catch' in value &&
    typeof value.catch === 'function'
  );
}

function invokeObserverSafely(observer: DomainObserver, event: DomainTraceEvent): void {
  try {
    const outcome: unknown =
      typeof observer === 'function' ? observer(event) : observer.onEvent(event);
    if (hasCatchMethod(outcome)) {
      outcome.catch(() => {
        // Zero-throw observer hub suppresses async observer rejections
      });
    }
  } catch {
    // Zero-throw observer hub isolates observer failures
  }
}

export function emitDomainTrace(event: DomainTraceEvent): void {
  if (domainObservers.size === 0) return;
  for (const observer of Array.from(domainObservers)) {
    invokeObserverSafely(observer, event);
  }
}
