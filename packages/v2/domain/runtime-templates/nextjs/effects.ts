/**
 * Effect v4 (`effect@4.1.5`) execution wrappers for queries, commands, and actions.
 *
 * Pure Effect Schema + Context.Service + Layer + ManagedRuntime execution:
 * zero `as` assertions, zero `Effect<unknown, unknown>`, and zero singletons.
 */

import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import type * as Layer from 'effect/Layer';
import type * as ManagedRuntime from 'effect/ManagedRuntime';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  type AuthGuardMeta,
  type DomainActionResult,
  type DomainAppServices,
  DomainAccessError,
  type DomainCommandOutput,
  DomainEventBusService,
  DomainModelHooksService,
  DomainOperationError,
  type DomainRecord,
  DomainRepositoryService,
  type DomainRuntimeError,
  type DomainSagaExecutionResult,
  type DomainSession,
  emitDomainTraceEffect,
  FieldIdSchema,
  isDomainSagaExecutionResult,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  normalizeDomainError,
  type NormalizedDomainErrorPayload,
  NormalizedDomainErrorPayloadSchema,
  type RequireDomainAccessOptions,
  requireDomainAccessEffect,
  UserIdSchema,
} from './runtime';

// ---------------------------------------------------------------------------
// 1. Runtime Services Type & Typed Tagged Errors
// ---------------------------------------------------------------------------

export type DomainRuntime = DomainAppServices;
export type { DomainSagaExecutionResult };

export class DomainQueryError extends Schema.TaggedError<DomainQueryError>('DomainQueryError')(
  'DomainQueryError',
  {
    query: Schema.String,
    code: Schema.NonEmptyString,
    message: Schema.String,
    httpStatus: Schema.optional(Schema.Int),
    normalized: Schema.optional(NormalizedDomainErrorPayloadSchema),
  }
) {}

export class DomainCommandError extends Schema.TaggedError<DomainCommandError>(
  'DomainCommandError'
)('DomainCommandError', {
  command: Schema.optional(Schema.String),
  code: Schema.NonEmptyString,
  message: Schema.String,
  httpStatus: Schema.optional(Schema.Int),
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  normalized: Schema.optional(NormalizedDomainErrorPayloadSchema),
}) {}

export class TypedCommandError<TError extends string = string> extends DomainCommandError {
  readonly errorTag: TError;

  constructor(
    tag: TError,
    message: string,
    normalized?: NormalizedDomainErrorPayload,
    command?: string
  ) {
    super({
      command,
      code: normalized?.code ?? tag,
      message,
      httpStatus: normalized?.httpStatus,
      field: normalized?.field,
      fieldId: normalized?.fieldId,
      normalized,
    });
    this.errorTag = tag;
  }
}

export class DomainSagaError extends Schema.TaggedError<DomainSagaError>('DomainSagaError')(
  'DomainSagaError',
  {
    saga: Schema.optional(Schema.String),
    code: Schema.NonEmptyString,
    message: Schema.String,
    httpStatus: Schema.optional(Schema.Int),
    field: Schema.optional(Schema.String),
    fieldId: Schema.optional(FieldIdSchema),
    normalized: Schema.optional(NormalizedDomainErrorPayloadSchema),
  }
) {}

export class TypedSagaError<TError extends string = string> extends DomainSagaError {
  readonly errorTag: TError;

  constructor(
    tag: TError,
    message: string,
    normalized?: NormalizedDomainErrorPayload,
    saga?: string
  ) {
    super({
      saga,
      code: normalized?.code ?? tag,
      message,
      httpStatus: normalized?.httpStatus,
      field: normalized?.field,
      fieldId: normalized?.fieldId,
      normalized,
    });
    this.errorTag = tag;
  }
}

export const defaultRetryOptions = {
  maxAttempts: 2,
  baseDelayMs: 50,
} as const;

// ---------------------------------------------------------------------------
// 2. Narrowing Helpers (Cast-Free)
// ---------------------------------------------------------------------------

function isRecordObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isManagedRuntimeLike<R, ER>(
  value: ManagedRuntime.ManagedRuntime<R, ER> | Layer.Layer<R, ER>
): value is ManagedRuntime.ManagedRuntime<R, ER> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'runPromiseExit' in value &&
    typeof value.runPromiseExit === 'function'
  );
}

function resolveErrorTag<TError extends string>(
  rawTag: string,
  options: {
    readonly fallbackTag: TError;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
  }
): TError {
  if (options.errorTagSchema) {
    const decoded = Schema.decodeUnknownOption(options.errorTagSchema)(rawTag);
    if (Option.isSome(decoded)) {
      return decoded.value;
    }
  }
  if (options.isErrorTag && options.isErrorTag(rawTag)) {
    return rawTag;
  }
  return options.fallbackTag;
}

function toCommandErrorTag<TError extends string = string>(
  err: unknown,
  commandName: string,
  options?: {
    readonly fallbackTag?: TError;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
  }
): TypedCommandError<TError> | DomainCommandError {
  const normalized = normalizeDomainError(err, 'DomainCommandError');
  if (options?.fallbackTag !== undefined) {
    const narrowedTag = resolveErrorTag(normalized._tag, {
      fallbackTag: options.fallbackTag,
      errorTagSchema: options.errorTagSchema,
      isErrorTag: options.isErrorTag,
    });
    return new TypedCommandError<TError>(narrowedTag, normalized.message, normalized, commandName);
  }
  return new DomainCommandError({
    command: commandName,
    code: normalized.code,
    message: normalized.message,
    httpStatus: normalized.httpStatus,
    field: normalized.field,
    fieldId: normalized.fieldId,
    normalized,
  });
}

function toSagaErrorTag<TError extends string = string>(
  err: unknown,
  sagaName: string,
  options?: {
    readonly fallbackTag?: TError;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
  }
): TypedSagaError<TError> | DomainSagaError {
  const normalized = normalizeDomainError(err, 'DomainSagaError');
  if (options?.fallbackTag !== undefined) {
    const narrowedTag = resolveErrorTag(normalized._tag, {
      fallbackTag: options.fallbackTag,
      errorTagSchema: options.errorTagSchema,
      isErrorTag: options.isErrorTag,
    });
    return new TypedSagaError<TError>(narrowedTag, normalized.message, normalized, sagaName);
  }
  return new DomainSagaError({
    saga: sagaName,
    code: normalized.code,
    message: normalized.message,
    httpStatus: normalized.httpStatus,
    field: normalized.field,
    fieldId: normalized.fieldId,
    normalized,
  });
}

function toActorUserId(actor: DomainSession | null) {
  if (!actor) return undefined;
  const decoded = Schema.decodeUnknownOption(UserIdSchema)(actor.userId);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

function validateInputWithOptionalSchema<TInput>(
  rawInput: unknown,
  schema?: Schema.Decoder<TInput>
): Effect.Effect<DomainRecord, DomainRuntimeError> {
  if (!schema) {
    return Effect.succeed(isRecordObj(rawInput) ? rawInput : {});
  }
  return Schema.decodeUnknownEffect(schema)(rawInput).pipe(
    Effect.map((decoded) => (isRecordObj(decoded) ? decoded : {})),
    Effect.mapError(
      (schemaErr) =>
        new DomainAccessError('Forbidden', `Invalid domain input: ${String(schemaErr)}`)
    )
  );
}

// ---------------------------------------------------------------------------
// 3. Query & Command Effects
// ---------------------------------------------------------------------------

export type CreateQueryEffectOptions<
  TRow = DomainRecord,
  TInput = Readonly<Record<string, unknown>>,
> = RequireDomainAccessOptions & {
  readonly inputSchema?: Schema.Decoder<TInput>;
  readonly rowSchema?: Schema.Decoder<TRow>;
};

export function createQueryEffect<TRow, TInput = Readonly<Record<string, unknown>>>(
  queryName: string,
  guard: AuthGuardMeta,
  input: TInput | undefined,
  options: CreateQueryEffectOptions<TRow, TInput> & {
    readonly rowSchema: Schema.Decoder<TRow>;
  }
): Effect.Effect<ReadonlyArray<TRow>, DomainQueryError, DomainRuntime>;
export function createQueryEffect<TInput = Readonly<Record<string, unknown>>>(
  queryName: string,
  guard: AuthGuardMeta,
  input?: TInput,
  options?: CreateQueryEffectOptions<DomainRecord, TInput>
): Effect.Effect<ReadonlyArray<DomainRecord>, DomainQueryError, DomainRuntime>;
export function createQueryEffect<TRow = DomainRecord, TInput = Readonly<Record<string, unknown>>>(
  queryName: string,
  guard: AuthGuardMeta,
  input?: TInput,
  options?: CreateQueryEffectOptions<TRow, TInput>
): Effect.Effect<
  ReadonlyArray<TRow> | ReadonlyArray<DomainRecord>,
  DomainQueryError,
  DomainRuntime
> {
  return Effect.gen(function* () {
    const startedAt = Date.now();
    const toQueryErr = (err: unknown): DomainQueryError => {
      const norm = normalizeDomainError(err, 'DomainQueryError');
      return new DomainQueryError({
        query: queryName,
        code: norm.code,
        message: norm.message,
        httpStatus: norm.httpStatus,
        normalized: norm,
      });
    };

    const actor = yield* requireDomainAccessEffect(guard, options).pipe(
      Effect.mapError(toQueryErr)
    );

    const decodedParams = options?.inputSchema
      ? yield* Schema.decodeUnknownEffect(options.inputSchema)(input ?? {}).pipe(
          Effect.map((v) => (isRecordObj(v) ? v : {})),
          Effect.mapError(
            (schemaErr) =>
              new DomainQueryError({
                query: queryName,
                code: 'VALIDATION_ERROR',
                message: `Invalid query parameters for "${queryName}": ${String(schemaErr)}`,
                httpStatus: 400,
              })
          )
        )
      : isRecordObj(input)
        ? input
        : {};

    const repo = yield* DomainRepositoryService;
    const hooksOpt = yield* Effect.serviceOption(DomainModelHooksService);

    let rawRows: ReadonlyArray<DomainRecord> | undefined;
    if (Option.isSome(hooksOpt) && hooksOpt.value.runQuery) {
      const hookResult = yield* hooksOpt.value
        .runQuery({
          queryName,
          params: decodedParams,
          actor,
          repository: repo,
        })
        .pipe(Effect.mapError(toQueryErr));
      if (hookResult.handled) {
        rawRows = hookResult.rows ?? [];
      }
    }

    const baseRows =
      rawRows ??
      (yield* repo.executeQuery(queryName, decodedParams, actor).pipe(Effect.mapError(toQueryErr)));

    const durationMs = Schema.decodeUnknownSync(NonNegativeAmountSchema)(
      Math.max(0, Date.now() - startedAt)
    );
    yield* emitDomainTraceEffect({
      kind: 'query',
      name: queryName,
      durationMs,
      ok: true,
      actorUserId: toActorUserId(actor),
    });

    if (options?.rowSchema) {
      return yield* Schema.decodeUnknownEffect(Schema.Array(options.rowSchema))(baseRows).pipe(
        Effect.mapError(
          (schemaErr) =>
            new DomainQueryError({
              query: queryName,
              code: 'VALIDATION_ERROR',
              message: `Invalid query output for "${queryName}": ${String(schemaErr)}`,
              httpStatus: 500,
            })
        )
      );
    }

    return baseRows;
  }).pipe(Effect.withSpan(`domain.query.${queryName}`));
}

export type CreateCommandEffectOptions<
  TData = DomainCommandOutput,
  TError extends string = string,
  TInput = Readonly<Record<string, unknown>>,
> = RequireDomainAccessOptions & {
  readonly inputSchema?: Schema.Decoder<TInput>;
  readonly outputSchema?: Schema.Decoder<TData>;
  readonly fallbackTag?: TError;
  readonly errorTagSchema?: Schema.Decoder<TError>;
  readonly isErrorTag?: (tag: string) => tag is TError;
};

export function createCommandEffect<
  TData,
  TError extends string,
  TInput = Readonly<Record<string, unknown>>,
>(
  commandName: string,
  guard: AuthGuardMeta,
  input: TInput,
  emits: ReadonlyArray<string> | undefined,
  options: CreateCommandEffectOptions<TData, TError, TInput> & {
    readonly fallbackTag: TError;
    readonly outputSchema: Schema.Decoder<TData>;
  }
): Effect.Effect<TData, TypedCommandError<TError>, DomainRuntime>;
export function createCommandEffect<TData, TInput = Readonly<Record<string, unknown>>>(
  commandName: string,
  guard: AuthGuardMeta,
  input: TInput,
  emits: ReadonlyArray<string> | undefined,
  options: CreateCommandEffectOptions<TData, string, TInput> & {
    readonly outputSchema: Schema.Decoder<TData>;
  }
): Effect.Effect<TData, DomainCommandError, DomainRuntime>;
export function createCommandEffect<
  TError extends string,
  TInput = Readonly<Record<string, unknown>>,
>(
  commandName: string,
  guard: AuthGuardMeta,
  input: TInput,
  emits: ReadonlyArray<string> | undefined,
  options: CreateCommandEffectOptions<DomainCommandOutput, TError, TInput> & {
    readonly fallbackTag: TError;
  }
): Effect.Effect<DomainCommandOutput, TypedCommandError<TError>, DomainRuntime>;
export function createCommandEffect<TInput = Readonly<Record<string, unknown>>>(
  commandName: string,
  guard: AuthGuardMeta,
  input: TInput,
  emits?: ReadonlyArray<string>,
  options?: CreateCommandEffectOptions<DomainCommandOutput, string, TInput>
): Effect.Effect<DomainCommandOutput, DomainCommandError, DomainRuntime>;
export function createCommandEffect<
  TData = DomainCommandOutput,
  TError extends string = string,
  TInput = Readonly<Record<string, unknown>>,
>(
  commandName: string,
  guard: AuthGuardMeta,
  input: TInput,
  emits?: ReadonlyArray<string>,
  options?: CreateCommandEffectOptions<TData, TError, TInput>
): Effect.Effect<
  TData | DomainCommandOutput,
  TypedCommandError<TError> | DomainCommandError,
  DomainRuntime
> {
  return Effect.gen(function* () {
    const startedAt = Date.now();
    const mapCmdErr = (err: unknown): TypedCommandError<TError> | DomainCommandError =>
      toCommandErrorTag(err, commandName, options);

    const actor = yield* requireDomainAccessEffect(guard, options).pipe(Effect.mapError(mapCmdErr));

    const decodedInput = yield* validateInputWithOptionalSchema(input, options?.inputSchema).pipe(
      Effect.mapError((err) => {
        const norm = normalizeDomainError(err, 'ValidationError');
        return mapCmdErr({
          _tag: 'ValidationError',
          code: 'VALIDATION_ERROR',
          category: 'validation',
          httpStatus: 400,
          message: norm.message,
        });
      })
    );

    const repo = yield* DomainRepositoryService;
    const eventBus = yield* DomainEventBusService;
    const hooksOpt = yield* Effect.serviceOption(DomainModelHooksService);

    let rawResult: DomainCommandOutput;
    let hookEvents: ReadonlyArray<{ readonly channel: string; readonly payload: DomainRecord }> =
      [];

    if (Option.isSome(hooksOpt)) {
      const hooks = hooksOpt.value;
      if (hooks.beforeCommand) {
        yield* hooks
          .beforeCommand({
            commandName,
            input: decodedInput,
            actor,
            repository: repo,
          })
          .pipe(Effect.mapError(mapCmdErr));
      }

      const previous = hooks.loadPreviousRecord
        ? yield* hooks
            .loadPreviousRecord(commandName, decodedInput, repo)
            .pipe(Effect.mapError(mapCmdErr))
        : undefined;
      if (hooks.runCommand) {
        const hookOutcome = yield* hooks
          .runCommand({
            commandName,
            input: decodedInput,
            actor,
            repository: repo,
            eventBus,
          })
          .pipe(Effect.mapError(mapCmdErr));

        if (hookOutcome.handled) {
          hookEvents = hookOutcome.events ?? [];
          rawResult = hookOutcome.data;
        } else {
          rawResult = yield* repo
            .executeCommand(commandName, decodedInput, actor)
            .pipe(Effect.mapError(mapCmdErr));
        }
      } else {
        rawResult = yield* repo
          .executeCommand(commandName, decodedInput, actor)
          .pipe(Effect.mapError(mapCmdErr));
      }

      if (hooks.afterCommand) {
        yield* hooks
          .afterCommand({
            previous,
            commandName,
            input: decodedInput,
            data: rawResult,
            actor,
            repository: repo,
            eventBus,
          })
          .pipe(Effect.mapError(mapCmdErr));
      }
    } else {
      rawResult = yield* repo
        .executeCommand(commandName, decodedInput, actor)
        .pipe(Effect.mapError(mapCmdErr));
    }

    const resultData: TData | DomainCommandOutput = options?.outputSchema
      ? yield* Schema.decodeUnknownEffect(options.outputSchema)(rawResult).pipe(
          Effect.mapError((schemaErr) =>
            mapCmdErr({
              _tag: 'ValidationError',
              code: 'VALIDATION_ERROR',
              category: 'validation',
              httpStatus: 500,
              message: `Invalid command output for "${commandName}": ${String(schemaErr)}`,
            })
          )
        )
      : rawResult;

    const resultRecord: DomainRecord = isRecordObj(resultData)
      ? resultData
      : { result: resultData };

    for (const evt of hookEvents) {
      yield* eventBus.publish(evt.channel, evt.payload);
    }

    if (emits && emits.length > 0) {
      const payload: DomainRecord = {
        command: commandName,
        input: decodedInput,
        data: resultRecord,
        result: resultRecord,
        actorUserId: actor?.userId ?? null,
        ts: Date.now(),
      };
      for (const channel of emits) {
        yield* eventBus.publish(channel, payload);
      }
    }

    const durationMs = Schema.decodeUnknownSync(NonNegativeAmountSchema)(
      Math.max(0, Date.now() - startedAt)
    );
    yield* emitDomainTraceEffect({
      kind: 'command',
      name: commandName,
      durationMs,
      ok: true,
      actorUserId: toActorUserId(actor),
    });

    return resultData;
  }).pipe(Effect.withSpan(`domain.command.${commandName}`));
}

export type CreateSagaEffectOptions<
  TOutput = DomainCommandOutput,
  TError extends string = string,
  TInput = Readonly<Record<string, unknown>>,
> = RequireDomainAccessOptions & {
  readonly inputSchema?: Schema.Decoder<TInput>;
  readonly outputSchema?: Schema.Decoder<TOutput>;
  readonly fallbackTag?: TError;
  readonly errorTagSchema?: Schema.Decoder<TError>;
  readonly isErrorTag?: (tag: string) => tag is TError;
};

export function createSagaEffect<
  TOutput,
  TError extends string,
  TInput = Readonly<Record<string, unknown>>,
>(
  sagaName: string,
  guard: AuthGuardMeta,
  input: TInput,
  options: CreateSagaEffectOptions<TOutput, TError, TInput> & {
    readonly fallbackTag: TError;
    readonly outputSchema: Schema.Decoder<TOutput>;
  }
): Effect.Effect<DomainSagaExecutionResult<TOutput>, TypedSagaError<TError>, DomainRuntime>;
export function createSagaEffect<TOutput, TInput = Readonly<Record<string, unknown>>>(
  sagaName: string,
  guard: AuthGuardMeta,
  input: TInput,
  options: CreateSagaEffectOptions<TOutput, string, TInput> & {
    readonly outputSchema: Schema.Decoder<TOutput>;
  }
): Effect.Effect<DomainSagaExecutionResult<TOutput>, DomainSagaError, DomainRuntime>;
export function createSagaEffect<TError extends string, TInput = Readonly<Record<string, unknown>>>(
  sagaName: string,
  guard: AuthGuardMeta,
  input: TInput,
  options: CreateSagaEffectOptions<DomainCommandOutput, TError, TInput> & {
    readonly fallbackTag: TError;
  }
): Effect.Effect<
  DomainSagaExecutionResult<DomainCommandOutput>,
  TypedSagaError<TError>,
  DomainRuntime
>;
export function createSagaEffect<TInput = Readonly<Record<string, unknown>>>(
  sagaName: string,
  guard: AuthGuardMeta,
  input: TInput,
  options?: CreateSagaEffectOptions<DomainCommandOutput, string, TInput>
): Effect.Effect<DomainSagaExecutionResult<DomainCommandOutput>, DomainSagaError, DomainRuntime>;
export function createSagaEffect<
  TOutput = DomainCommandOutput,
  TError extends string = string,
  TInput = Readonly<Record<string, unknown>>,
>(
  sagaName: string,
  guard: AuthGuardMeta,
  input: TInput,
  options?: CreateSagaEffectOptions<TOutput, TError, TInput>
): Effect.Effect<
  DomainSagaExecutionResult<TOutput | DomainCommandOutput>,
  TypedSagaError<TError> | DomainSagaError,
  DomainRuntime
> {
  return Effect.gen(function* () {
    const startedAt = Date.now();
    const mapSagaErr = (err: unknown): TypedSagaError<TError> | DomainSagaError =>
      toSagaErrorTag(err, sagaName, options);

    const actor = yield* requireDomainAccessEffect(guard, options).pipe(
      Effect.mapError(mapSagaErr)
    );

    const decodedInput = yield* validateInputWithOptionalSchema(input, options?.inputSchema).pipe(
      Effect.mapError((err) => {
        const norm = normalizeDomainError(err, 'ValidationError');
        return mapSagaErr({
          _tag: 'ValidationError',
          code: 'VALIDATION_ERROR',
          category: 'validation',
          httpStatus: 400,
          message: norm.message,
        });
      })
    );

    const repo = yield* DomainRepositoryService;
    const eventBus = yield* DomainEventBusService;
    const hooksOpt = yield* Effect.serviceOption(DomainModelHooksService);

    if (Option.isNone(hooksOpt) || !hooksOpt.value.runSaga) {
      return yield* Effect.fail(
        mapSagaErr(
          new DomainOperationError({
            tag: 'ConfigurationError',
            message: `Saga "${sagaName}" has no registered DomainModelHooksService.runSaga handler.`,
            httpStatus: 501,
          })
        )
      );
    }

    const rawOutcome = yield* hooksOpt.value
      .runSaga({
        sagaName,
        input: decodedInput,
        actor,
        repository: repo,
        eventBus,
      })
      .pipe(Effect.mapError(mapSagaErr));

    let normalizedResult: DomainSagaExecutionResult<TOutput | DomainCommandOutput>;
    if (isDomainSagaExecutionResult(rawOutcome)) {
      if ('receipts' in rawOutcome && rawOutcome.ok && options?.outputSchema) {
        const decodedOutput = yield* Schema.decodeUnknownEffect(options.outputSchema)(
          rawOutcome.output
        ).pipe(
          Effect.mapError((schemaErr) =>
            mapSagaErr({
              _tag: 'ValidationError',
              code: 'VALIDATION_ERROR',
              category: 'validation',
              httpStatus: 500,
              message: `Invalid saga output for "${sagaName}": ${String(schemaErr)}`,
            })
          )
        );
        normalizedResult = {
          ok: true,
          output: decodedOutput,
          completedSteps: rawOutcome.completedSteps,
          receipts: rawOutcome.receipts,
        };
      } else {
        normalizedResult = rawOutcome;
      }
    } else {
      const resultData: TOutput | DomainCommandOutput = options?.outputSchema
        ? yield* Schema.decodeUnknownEffect(options.outputSchema)(rawOutcome).pipe(
            Effect.mapError((schemaErr) =>
              mapSagaErr({
                _tag: 'ValidationError',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                httpStatus: 500,
                message: `Invalid saga output for "${sagaName}": ${String(schemaErr)}`,
              })
            )
          )
        : rawOutcome;
      normalizedResult = {
        ok: true,
        output: resultData,
        completedSteps: [],
        receipts: [],
      };
    }

    const durationMs = Schema.decodeUnknownSync(NonNegativeAmountSchema)(
      Math.max(0, Date.now() - startedAt)
    );
    const traceErrorTag =
      !normalizedResult.ok && 'errorTag' in normalizedResult && normalizedResult.errorTag.length > 0
        ? normalizedResult.errorTag
        : undefined;
    yield* emitDomainTraceEffect({
      kind: 'saga',
      name: sagaName,
      durationMs,
      ok: normalizedResult.ok,
      ...(traceErrorTag ? { errorTag: traceErrorTag } : {}),
      actorUserId: toActorUserId(actor),
      stepCount: Schema.decodeUnknownSync(NonNegativeIntSchema)(
        normalizedResult.completedSteps.length
      ),
    });

    return normalizedResult;
  }).pipe(Effect.withSpan(`domain.saga.${sagaName}`));
}

// ---------------------------------------------------------------------------
// 4. Exit Normalization & Runtime Execution Helpers
// ---------------------------------------------------------------------------

export function toDomainActionResult<
  TData,
  TError extends string,
  EExit = DomainRuntimeError | DomainQueryError | DomainCommandError | DomainSagaError | Error,
>(
  exit: Exit.Exit<TData, EExit>,
  options: {
    readonly fallbackTag: TError;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
  }
): DomainActionResult<TData, TError>;
export function toDomainActionResult<
  TData,
  EExit = DomainRuntimeError | DomainQueryError | DomainCommandError | DomainSagaError | Error,
>(
  exit: Exit.Exit<TData, EExit>,
  options?: { readonly fallbackTag?: string }
): DomainActionResult<TData, string>;
export function toDomainActionResult<
  TData,
  TError extends string = string,
  EExit = DomainRuntimeError | DomainQueryError | DomainCommandError | DomainSagaError | Error,
>(
  exit: Exit.Exit<TData, EExit>,
  options?: {
    readonly fallbackTag?: TError | string;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
  }
): DomainActionResult<TData, TError | string> {
  if (Exit.isSuccess(exit)) {
    return { ok: true, data: exit.value };
  }
  const errOpt = Cause.findErrorOption(exit.cause);
  const rawErr: unknown = Option.isSome(errOpt) ? errOpt.value : Cause.squash(exit.cause);
  const normalized = normalizeDomainError(rawErr, 'DomainCommandError');

  if (options?.fallbackTag !== undefined) {
    const fallback = options.fallbackTag;
    if (options.errorTagSchema) {
      const decoded = Schema.decodeUnknownOption(options.errorTagSchema)(normalized._tag);
      if (Option.isSome(decoded)) {
        return {
          ok: false,
          error: {
            ...normalized,
            _tag: decoded.value,
          },
        };
      }
    }
    if (options.isErrorTag && options.isErrorTag(normalized._tag)) {
      return {
        ok: false,
        error: {
          ...normalized,
          _tag: normalized._tag,
        },
      };
    }
    return {
      ok: false,
      error: {
        ...normalized,
        _tag: fallback,
      },
    };
  }

  return {
    ok: false,
    error: normalized,
  };
}

export function runDomainEffect<A, E>(effect: Effect.Effect<A, E, never>): Promise<A>;
export function runDomainEffect<A, E, R, ER>(
  effect: Effect.Effect<A, E, R>,
  runtimeOrLayer: ManagedRuntime.ManagedRuntime<R, ER> | Layer.Layer<R, ER>
): Promise<A>;
export async function runDomainEffect<A, E, R = never, ER = never>(
  ...args:
    | readonly [effect: Effect.Effect<A, E, never>]
    | readonly [
        effect: Effect.Effect<A, E, R>,
        runtimeOrLayer: ManagedRuntime.ManagedRuntime<R, ER> | Layer.Layer<R, ER>,
      ]
): Promise<A> {
  if (args.length === 1) {
    return await Effect.runPromise(args[0]);
  }
  const [effect, runtimeOrLayer] = args;
  if (isManagedRuntimeLike(runtimeOrLayer)) {
    return await runtimeOrLayer.runPromise(effect);
  }
  return await Effect.runPromise(effect.pipe(Effect.provide(runtimeOrLayer)));
}

export async function runDomainAction<
  TData,
  E extends DomainRuntimeError | DomainQueryError | DomainCommandError | DomainSagaError | Error,
  R,
  ER,
  TError extends string,
>(
  runtimeOrLayer: ManagedRuntime.ManagedRuntime<R, ER> | Layer.Layer<R, ER>,
  effect: Effect.Effect<TData, E, R>,
  options: {
    readonly fallbackTag: TError;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
    readonly name?: string;
    readonly kind?: 'query' | 'command' | 'saga';
  }
): Promise<DomainActionResult<TData, TError>>;
export async function runDomainAction<
  TData,
  E extends DomainRuntimeError | DomainQueryError | DomainCommandError | DomainSagaError | Error,
  R,
  ER,
>(
  runtimeOrLayer: ManagedRuntime.ManagedRuntime<R, ER> | Layer.Layer<R, ER>,
  effect: Effect.Effect<TData, E, R>,
  options?: {
    readonly fallbackTag?: string;
    readonly name?: string;
    readonly kind?: 'query' | 'command' | 'saga';
  }
): Promise<DomainActionResult<TData, string>>;
export async function runDomainAction<
  TData,
  E extends DomainRuntimeError | DomainQueryError | DomainCommandError | DomainSagaError | Error,
  R,
  ER,
  TError extends string = string,
>(
  runtimeOrLayer: ManagedRuntime.ManagedRuntime<R, ER> | Layer.Layer<R, ER>,
  effect: Effect.Effect<TData, E, R>,
  options?: {
    readonly fallbackTag?: TError | string;
    readonly errorTagSchema?: Schema.Decoder<TError>;
    readonly isErrorTag?: (tag: string) => tag is TError;
    readonly name?: string;
    readonly kind?: 'query' | 'command' | 'saga';
  }
): Promise<DomainActionResult<TData, TError | string>> {
  const exit = isManagedRuntimeLike(runtimeOrLayer)
    ? await runtimeOrLayer.runPromiseExit(effect)
    : await Effect.runPromiseExit(effect.pipe(Effect.provide(runtimeOrLayer)));

  if (options?.fallbackTag !== undefined) {
    return toDomainActionResult(exit, {
      fallbackTag: options.fallbackTag,
      errorTagSchema: options.errorTagSchema,
      isErrorTag: options.isErrorTag,
    });
  }
  return toDomainActionResult(exit);
}
