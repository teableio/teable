import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as ManagedRuntime from 'effect/ManagedRuntime';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { CurrentActor, DomainRepository, type DomainStoredRecord } from './domain-services';
import type { CommandDef, DomainModelDef, EntityDef } from './dsl';
import {
  EmailSchema,
  RoleNameSchema,
  UserIdSchema,
  withActorHelpers,
  type DomainActor,
  type RoleName,
} from './primitives';
import { createDomainModelEngine, createInMemoryDomainLayer } from './runtime-engine';
import type { EntityLike, EntityRecordType } from './types';

export type StoryActor = {
  readonly userId: string;
  readonly roles: ReadonlyArray<string>;
  readonly email?: string;
  readonly profile?: Readonly<Record<string, unknown>>;
};

export type StoryStepResult = {
  readonly command: string;
  readonly ok: boolean;
  readonly errorTag?: string;
  readonly errorMessage?: string;
  readonly emittedEvents: ReadonlyArray<{
    readonly name: string;
    readonly payload: Record<string, unknown>;
  }>;
};

export type StoryRunSummary = {
  readonly steps: ReadonlyArray<StoryStepResult>;
  readonly getRecord: {
    (entityName: string, id: string): Record<string, unknown> | undefined;
    <F extends Record<string, Schema.Top>>(
      entity: EntityLike<F>,
      id: string
    ): EntityRecordType<F> | undefined;
  };
  readonly listRecords: {
    (entityName: string): ReadonlyArray<Record<string, unknown>>;
    <F extends Record<string, Schema.Top>>(
      entity: EntityLike<F>
    ): ReadonlyArray<EntityRecordType<F>>;
  };
};

export class UnauthorizedRoleError extends Schema.TaggedError<UnauthorizedRoleError>('Forbidden')(
  'Forbidden',
  {
    message: Schema.String,
    required: Schema.Array(Schema.String),
    actual: Schema.Array(Schema.String),
  }
) {
  constructor(required: ReadonlyArray<string>, actual: ReadonlyArray<string>) {
    super({
      message: `Requires one of roles [${required.join(', ')}], got [${actual.join(', ')}]`,
      required: [...required],
      actual: [...actual],
    });
  }
}

export type MemoryStoryRunner = {
  readonly seed: (
    entity: EntityDef | string,
    records: ReadonlyArray<Record<string, unknown>>
  ) => MemoryStoryRunner;
  readonly execute: (
    cmd: CommandDef | string,
    rawInput: Record<string, unknown>,
    actor?: StoryActor
  ) => Promise<StoryStepResult>;
  readonly getRecord: StoryRunSummary['getRecord'];
  readonly listRecords: StoryRunSummary['listRecords'];
  readonly summary: () => StoryRunSummary;
  readonly dispose: () => Promise<void>;
};

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveEntityName(entityOrName: string | { readonly name: string }): string {
  return typeof entityOrName === 'string' ? entityOrName : entityOrName.name;
}

function toDomainSessionOrNull(actor: StoryActor | undefined): DomainActor | null {
  if (!actor) return null;
  const uidRes = Schema.decodeUnknownResult(UserIdSchema)(actor.userId);
  const userId = Result.isSuccess(uidRes)
    ? uidRes.success
    : Schema.decodeUnknownSync(UserIdSchema)('user_story');
  const roles: RoleName[] = [];
  for (const role of actor.roles) {
    const rRes = Schema.decodeUnknownResult(RoleNameSchema)(role);
    if (Result.isSuccess(rRes)) roles.push(rRes.success);
  }
  const emailRes = actor.email ? Schema.decodeUnknownResult(EmailSchema)(actor.email) : undefined;
  return withActorHelpers({
    userId,
    roles,
    ...(emailRes && Result.isSuccess(emailRes) ? { email: emailRes.success } : {}),
    ...(actor.profile ? { profile: actor.profile } : {}),
  });
}

function extractSeedRefKey(raw: unknown): string | undefined {
  if (isPlainRecord(raw) && typeof raw.$ref === 'string' && raw.$ref.length > 0) {
    return raw.$ref;
  }
  if (typeof raw === 'string' && raw.startsWith('$') && raw.length > 1) {
    return raw.slice(1);
  }
  return undefined;
}

function resolveAliasValue(
  raw: unknown,
  aliasByEntity: ReadonlyMap<string, ReadonlyMap<string, string>>,
  preferredEntity?: string
): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) => resolveAliasValue(item, aliasByEntity, preferredEntity));
  }
  const key = extractSeedRefKey(raw);
  if (!key) return raw;
  if (preferredEntity) {
    const hit = aliasByEntity.get(preferredEntity)?.get(key);
    if (hit) return hit;
  }
  for (const map of aliasByEntity.values()) {
    const hit = map.get(key);
    if (hit) return hit;
  }
  return key;
}

function resolveInputWithAliases(
  input: Readonly<Record<string, unknown>>,
  entity: EntityDef | undefined,
  aliasByEntity: ReadonlyMap<string, ReadonlyMap<string, string>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (key === 'id' && entity) {
      out[key] = resolveAliasValue(val, aliasByEntity, entity.name);
      continue;
    }
    out[key] = resolveAliasValue(val, aliasByEntity);
  }
  return out;
}

function extractErrorInfo<E>(cause: Cause.Cause<E>): {
  readonly errorTag: string;
  readonly errorMessage: string;
} {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) {
    const val: unknown = errOpt.value;
    if (isPlainRecord(val) || (val !== null && typeof val === 'object')) {
      const rec = isPlainRecord(val) ? val : undefined;
      const rawTag =
        rec && typeof rec._tag === 'string'
          ? rec._tag
          : val instanceof Error
            ? val.name
            : undefined;
      const rawMsg =
        rec && typeof rec.message === 'string'
          ? rec.message
          : val instanceof Error
            ? val.message
            : undefined;
      return {
        errorTag: rawTag ?? 'CommandError',
        errorMessage: rawMsg ?? `${rawTag ?? 'CommandError'}`,
      };
    }
    return { errorTag: 'CommandError', errorMessage: String(val) };
  }
  return { errorTag: 'CommandError', errorMessage: Cause.pretty(cause) };
}

function wrapGetRecord(
  fn: (entityOrName: string | EntityLike, id: string) => Record<string, unknown> | undefined
): StoryRunSummary['getRecord'];
function wrapGetRecord(fn: object): object {
  return fn;
}

function wrapListRecords(
  fn: (entityOrName: string | EntityLike) => ReadonlyArray<Record<string, unknown>>
): StoryRunSummary['listRecords'];
function wrapListRecords(fn: object): object {
  return fn;
}

function toPlainRecordCopy(rec: DomainStoredRecord): Record<string, unknown> {
  return { ...rec };
}

/**
 * Legacy imperative Story Runner backed by the unified Effect `createDomainModelEngine`.
 */
export function createMemoryStoryRunner(
  model: DomainModelDef,
  options?: { readonly includeModelSeeds?: boolean }
): MemoryStoryRunner {
  const engine = createDomainModelEngine(model);
  const layer = createInMemoryDomainLayer(model, {
    includeModelSeeds: options?.includeModelSeeds ?? true,
  });
  const runtime = ManagedRuntime.make(layer);
  const entityByName = new Map(model.entities.map((e) => [e.name, e] as const));
  const aliasByEntity = new Map<string, Map<string, string>>();
  const stepResults: StoryStepResult[] = [];

  const getAliasMap = (entityName: string): Map<string, string> => {
    let map = aliasByEntity.get(entityName);
    if (!map) {
      map = new Map<string, string>();
      aliasByEntity.set(entityName, map);
    }
    return map;
  };

  const getRecordImpl = (
    entityOrName: string | EntityLike,
    id: string
  ): Record<string, unknown> | undefined => {
    const entityName = resolveEntityName(entityOrName);
    const resolved = getAliasMap(entityName).get(id) ?? id;
    const loaded = runtime.runSync(
      Effect.gen(function* () {
        const repo = yield* DomainRepository;
        return yield* repo.load(entityName, resolved);
      })
    );
    return loaded ? toPlainRecordCopy(loaded) : undefined;
  };

  const listRecordsImpl = (
    entityOrName: string | EntityLike
  ): ReadonlyArray<Record<string, unknown>> => {
    const entityName = resolveEntityName(entityOrName);
    const rows = runtime.runSync(
      Effect.gen(function* () {
        const repo = yield* DomainRepository;
        return yield* repo.list(entityName);
      })
    );
    return rows.map(toPlainRecordCopy);
  };

  const getRecord = wrapGetRecord(getRecordImpl);
  const listRecords = wrapListRecords(listRecordsImpl);

  const runner: MemoryStoryRunner = {
    seed(entityOrName, records) {
      const entityName = resolveEntityName(entityOrName);
      const entity = entityByName.get(entityName);
      const aliasMap = getAliasMap(entityName);
      runtime.runSync(
        Effect.gen(function* () {
          const repo = yield* DomainRepository;
          for (const row of records) {
            const alias = typeof row.$id === 'string' && row.$id.length > 0 ? row.$id : undefined;
            const explicitId = typeof row.id === 'string' && row.id.length > 0 ? row.id : alias;
            const cleanInput = resolveInputWithAliases(row, entity, aliasByEntity);
            delete cleanInput.$id;
            if (explicitId) cleanInput.id = explicitId;
            const inserted = yield* repo.insert(entityName, cleanInput);
            if (alias) aliasMap.set(alias, inserted.id);
            if (explicitId) aliasMap.set(explicitId, inserted.id);
          }
        })
      );
      return runner;
    },

    async execute(cmd, rawInput, actor) {
      const cmdName = typeof cmd === 'string' ? cmd : cmd.name;
      const targetEntity =
        typeof cmd === 'string' ? model.commands.find((c) => c.name === cmd)?.target : cmd.target;
      const resolvedInput = resolveInputWithAliases(rawInput, targetEntity, aliasByEntity);
      const session = toDomainSessionOrNull(actor);
      const exit = await runtime.runPromiseExit(
        engine.executeCommand(cmd, resolvedInput).pipe(Effect.provideService(CurrentActor, session))
      );

      if (Exit.isSuccess(exit)) {
        const outcome = exit.value;
        const stepRes: StoryStepResult = {
          command: outcome.command,
          ok: true,
          emittedEvents: outcome.emittedEvents.map((ev) => ({
            name: ev.name,
            payload: { ...ev.payload },
          })),
        };
        stepResults.push(stepRes);
        return stepRes;
      }

      const info = extractErrorInfo(exit.cause);
      const failRes: StoryStepResult = {
        command: cmdName,
        ok: false,
        errorTag: info.errorTag,
        errorMessage: info.errorMessage,
        emittedEvents: [],
      };
      stepResults.push(failRes);
      return failRes;
    },

    getRecord,
    listRecords,
    summary: () => ({
      steps: [...stepResults],
      getRecord,
      listRecords,
    }),
    dispose: () => runtime.dispose(),
  };

  return runner;
}
