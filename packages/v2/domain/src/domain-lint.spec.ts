import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { afterEach, describe, expect, it } from 'vitest';
import { lintDomainFiles, lintDomainSource, runOxlintDomainCheck } from './core/domain-lint';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'teable-domain-lint-'));
  tempDirs.push(dir);
  return dir;
}

function buildSuppressDirective(kind: 'nocheck' | 'ignore'): string {
  return `@ts-${kind}`;
}

function buildSingletonSnippet(varName: string): string {
  return ['let', ` ${varName}: unknown = undefined;`].join('');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('domain-strict oxlint plugin & domain-lint AST checker', () => {
  it('passes valid Effect v4 Branded Schema, TaggedError, Context.Service, Layer, and `as const` patterns in both lintDomainSource and oxlint CLI', () => {
    const dir = makeTempDir();
    const validDomainFile = join(dir, 'crm.domain.ts');
    const validHelperFile = join(dir, 'helpers.ts');

    const validDomainSource = [
      "import type * as Brand from 'effect/Brand';",
      "import * as Context from 'effect/Context';",
      "import * as Effect from 'effect/Effect';",
      "import * as Layer from 'effect/Layer';",
      "import * as Schema from 'effect/Schema';",
      '',
      "export const DealId = Schema.String.pipe(Schema.brand('DealId'));",
      'export type DealId = typeof DealId.Type;',
      "export const AccountId = Schema.String.pipe(Schema.brand('AccountId'));",
      'export type AccountId = typeof AccountId.Type;',
      "export const Email = Schema.NonEmptyString.pipe(Schema.brand('Email'));",
      'export type Email = typeof Email.Type;',
      '',
      'export const DealSchema = Schema.Struct({',
      '  id: DealId,',
      '  accountId: AccountId,',
      '  ownerEmail: Schema.optional(Email),',
      '});',
      'export type DealEntity = typeof DealSchema.Type;',
      '',
      'export const STAGES = ["Open", "Won"] as const;',
      '',
      'export class DealLockedError extends Schema.TaggedError<DealLockedError>()(',
      "  'DealLockedError',",
      '  { dealId: DealId }',
      ') {}',
      '',
      'export type DealClockShape = {',
      '  readonly nowIso: () => Effect.Effect<string, never>;',
      '};',
      '',
      'export class DealClock extends Context.Service<DealClock, DealClockShape>()(',
      "  '@test/DealClock'",
      ') {}',
      '',
      'export const DealClockLive = Layer.succeed(DealClock, {',
      '  nowIso: () => Effect.succeed("2026-01-01T00:00:00.000Z"),',
      '});',
      '',
      'export function touchDeal(',
      '  dealId: DealId',
      '): Effect.Effect<DealId, DealLockedError, DealClock> {',
      '  return Effect.gen(function* () {',
      '    const clock = yield* DealClock;',
      '    const ts = yield* clock.nowIso();',
      '    if (ts.length === 0) {',
      '      return yield* Effect.fail(new DealLockedError({ dealId }));',
      '    }',
      '    return dealId;',
      '  });',
      '}',
      '',
      'export type MetadataBag = Readonly<Record<string, unknown>>;',
      'export type BrandedRef = string & Brand.Brand<"Ref">;',
      '',
    ].join('\n');

    const validHelperSource = [
      'export type ParseNode = {',
      '  readonly id: string;',
      '  readonly line: number;',
      '};',
      '',
      'export function formatId(id: string): string {',
      '  let localBusCount = 0;',
      '  localBusCount += 1;',
      '  return `${id}:${localBusCount}`;',
      '}',
      '',
      'export const CONFIG = { mode: "strict" } as const;',
      'export const CHECKED = { count: 1 } satisfies { readonly count: number };',
      '',
    ].join('\n');

    writeFileSync(validDomainFile, validDomainSource, 'utf8');
    writeFileSync(validHelperFile, validHelperSource, 'utf8');

    expect(lintDomainSource(validDomainFile, validDomainSource)).toEqual([]);
    expect(lintDomainSource(validHelperFile, validHelperSource)).toEqual([]);

    const oxlintResult = runOxlintDomainCheck([validDomainFile, validHelperFile]);
    expect(oxlintResult.diagnostics).toEqual([]);
    expect(oxlintResult.ok).toBe(true);
  });

  it('executes real Effect v4 Branded Schema, TaggedError, Context.Service, and Layer runtime semantics cleanly', async () => {
    const OrderId = Schema.String.pipe(Schema.brand('OrderId'));
    type OrderIdType = typeof OrderId.Type;

    class MissingOrderError extends Schema.TaggedError<MissingOrderError>()('MissingOrderError', {
      orderId: OrderId,
    }) {}

    type OrderClockShape = {
      readonly prefix: Effect.Effect<string, never>;
    };

    class OrderClock extends Context.Service<OrderClock, OrderClockShape>()('@test/OrderClock') {}

    const decoded = Schema.decodeUnknownSync(OrderId)('rec_001');
    const program: Effect.Effect<OrderIdType, MissingOrderError, OrderClock> = Effect.gen(
      function* () {
        const clock = yield* OrderClock;
        const pfx = yield* clock.prefix;
        if (!pfx) {
          return yield* Effect.fail(new MissingOrderError({ orderId: decoded }));
        }
        return decoded;
      }
    );

    const out = await Effect.runPromise(
      program.pipe(Effect.provide(Layer.succeed(OrderClock, { prefix: Effect.succeed('ok') })))
    );
    expect(out).toBe('rec_001');
  });

  it('triggers domain-strict/no-interface on interfaces and skips .d.ts declarations', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-interface.ts');
    const dtsSubdir = join(dir, 'dts-case');
    mkdirSync(dtsSubdir, { recursive: true });
    const dtsFile = join(dtsSubdir, 'ambient.d.ts');
    const cleanFile = join(dtsSubdir, 'clean.ts');
    const badSrc = 'export interface BadContract { readonly ok: boolean; }\n';
    const dtsSrc = 'export interface AmbientWindow { readonly ok: boolean; }\n';

    writeFileSync(badFile, badSrc, 'utf8');
    writeFileSync(dtsFile, dtsSrc, 'utf8');
    writeFileSync(cleanFile, 'export const OK = true;\n', 'utf8');

    const sourceDiags = lintDomainSource(badFile, badSrc);
    expect(sourceDiags.map((d) => d.code)).toContain('domain-strict/no-interface');
    expect(lintDomainSource(dtsFile, dtsSrc)).toEqual([]);

    const oxlintBad = runOxlintDomainCheck([badFile]);
    expect(oxlintBad.ok).toBe(false);
    expect(oxlintBad.diagnostics.map((d) => d.code)).toContain('domain-strict(no-interface)');

    const oxlintDts = runOxlintDomainCheck([dtsFile]);
    expect(oxlintDts.ok).toBe(true);
    expect(oxlintDts.diagnostics).toEqual([]);

    const oxlintDirWithDts = runOxlintDomainCheck([dtsSubdir]);
    expect(oxlintDirWithDts.ok).toBe(true);
    expect(oxlintDirWithDts.diagnostics).toEqual([]);

    const pkgRoot = resolve(__dirname, '..');
    const envDts = resolve(pkgRoot, 'runtime-templates/nextjs/env.d.ts');
    const selfLint = resolve(pkgRoot, 'src/core/domain-lint.ts');
    const oxlintPkgDts = runOxlintDomainCheck([envDts, selfLint]);
    expect(oxlintPkgDts.ok).toBe(true);
    expect(oxlintPkgDts.diagnostics).toEqual([]);
  });

  it('triggers domain-strict/no-type-assertion on `as T` and `<T>x` while allowing `as const`', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-cast.ts');
    const badSrc = [
      'export const goodConst = ["a", "b"] as const;',
      'export const badAs = ("x" as unknown) as number;',
      'export const badAngle = <string>goodConst[0];',
      '',
    ].join('\n');

    writeFileSync(badFile, badSrc, 'utf8');

    const sourceDiags = lintDomainSource(badFile, badSrc);
    expect(
      sourceDiags.filter((d) => d.code === 'domain-strict/no-type-assertion').length
    ).toBeGreaterThanOrEqual(3);

    const oxlintRes = runOxlintDomainCheck([badFile]);
    expect(oxlintRes.ok).toBe(false);
    expect(
      oxlintRes.diagnostics.filter((d) => d.code === 'domain-strict(no-type-assertion)').length
    ).toBeGreaterThanOrEqual(3);
  });

  it('triggers domain-strict/no-ts-nocheck on comments and codegen string/template literals', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-suppress.ts');
    const nocheck = buildSuppressDirective('nocheck');
    const ignore = buildSuppressDirective('ignore');
    const badSrc = [
      `// ${nocheck}`,
      `/* ${ignore} */`,
      `export const codegenHeader = "// ${nocheck}\\nexport const a = 1;";`,
      `export const codegenTpl = \`// ${ignore}\\nexport const b = 2;\`;`,
      '',
    ].join('\n');

    writeFileSync(badFile, badSrc, 'utf8');

    const sourceDiags = lintDomainSource(badFile, badSrc);
    expect(
      sourceDiags.filter((d) => d.code === 'domain-strict/no-ts-nocheck').length
    ).toBeGreaterThanOrEqual(4);

    const oxlintRes = runOxlintDomainCheck([badFile]);
    expect(oxlintRes.ok).toBe(false);
    expect(oxlintRes.diagnostics.map((d) => d.code)).toContain('domain-strict(no-ts-nocheck)');
  });

  it('triggers domain-strict/no-unbranded-id across Schema, Entity, Rejection, Command, Boundary Types, and types.ts', () => {
    const dir = makeTempDir();
    const badSchemaFile = join(dir, 'bad-ids.ts');
    const emittedDir = join(dir, 'generated-app');
    mkdirSync(emittedDir, { recursive: true });
    const badEmittedTypes = join(emittedDir, 'types.ts');

    const badSchemaSrc = [
      "import * as Schema from 'effect/Schema';",
      'declare const Teable: any;',
      '',
      'export const BadStruct = Schema.Struct({',
      '  id: Schema.String,',
      '  userId: Schema.optional(Schema.NonEmptyString),',
      '  recordId: Schema.String.pipe(Schema.minLength(1)),',
      '});',
      '',
      'export class BadTaggedErr extends Schema.TaggedError<BadTaggedErr>()(',
      "  'BadTaggedErr',",
      '  { issueId: Schema.String }',
      ') {}',
      '',
      "export const BadEntity = Teable.Entity('Deal', {",
      '  id: Schema.String,',
      '  ownerId: Schema.String,',
      '});',
      '',
      "export const BadRejection = Teable.Rejection.define('Denied', {",
      '  actorId: Schema.String,',
      '});',
      '',
      "export const BadCommand = Teable.Command.custom('act', {",
      '  target: BadEntity,',
      '  input: { tableId: Schema.String },',
      '});',
      '',
      'export type DealRecord = {',
      '  readonly id: string;',
      '  readonly spaceId: string;',
      '};',
      '',
    ].join('\n');

    const badEmittedSrc = [
      'export type EmittedSession = {',
      '  readonly baseId: string;',
      '};',
      '',
    ].join('\n');

    writeFileSync(badSchemaFile, badSchemaSrc, 'utf8');
    writeFileSync(badEmittedTypes, badEmittedSrc, 'utf8');

    const schemaDiags = lintDomainSource(badSchemaFile, badSchemaSrc);
    expect(
      schemaDiags.filter((d) => d.code === 'domain-strict/no-unbranded-id').length
    ).toBeGreaterThanOrEqual(9);
    expect(schemaDiags.map((d) => d.code)).toContain('typescript/no-explicit-any');

    const emittedDiags = lintDomainSource(badEmittedTypes, badEmittedSrc);
    expect(emittedDiags.map((d) => d.code)).toContain('domain-strict/no-unbranded-id');

    const oxlintRes = runOxlintDomainCheck([badSchemaFile, badEmittedTypes]);
    expect(oxlintRes.ok).toBe(false);
    expect(
      oxlintRes.diagnostics.filter((d) => d.code === 'domain-strict(no-unbranded-id)').length
    ).toBeGreaterThanOrEqual(10);
    expect(oxlintRes.diagnostics.map((d) => d.code)).toContain('typescript(no-explicit-any)');
  });

  it('triggers domain-strict/no-raw-primitive-type on boundary types, types.ts, and user domain*.ts files', () => {
    const dir = makeTempDir();
    const badBoundaryFile = join(dir, 'bad-primitives.ts');
    const badDomainFile = join(dir, 'billing.domain.ts');
    const emittedDir = join(dir, 'app');
    mkdirSync(emittedDir, { recursive: true });
    const badTypesFile = join(emittedDir, 'types.ts');

    const badBoundarySrc = [
      'export type DealInput = {',
      '  readonly title: string;',
      '  readonly amount: number;',
      '  readonly active: boolean;',
      '};',
      'export type PaymentReceipt = {',
      '  readonly ok: boolean;',
      '};',
      '',
    ].join('\n');

    const badDomainSrc = [
      'export type CustomerProfile = {',
      '  readonly email: string;',
      '};',
      '',
    ].join('\n');

    const badTypesSrc = [
      'export type RowView = {',
      '  readonly label: string;',
      '  readonly score: number;',
      '};',
      '',
    ].join('\n');

    writeFileSync(badBoundaryFile, badBoundarySrc, 'utf8');
    writeFileSync(badDomainFile, badDomainSrc, 'utf8');
    writeFileSync(badTypesFile, badTypesSrc, 'utf8');

    expect(
      lintDomainSource(badBoundaryFile, badBoundarySrc).filter(
        (d) => d.code === 'domain-strict/no-raw-primitive-type'
      )
    ).toHaveLength(4);
    expect(
      lintDomainSource(badDomainFile, badDomainSrc).filter(
        (d) => d.code === 'domain-strict/no-raw-primitive-type'
      )
    ).toHaveLength(1);
    expect(
      lintDomainSource(badTypesFile, badTypesSrc).filter(
        (d) => d.code === 'domain-strict/no-raw-primitive-type'
      )
    ).toHaveLength(2);

    const oxlintRes = runOxlintDomainCheck([badBoundaryFile, badDomainFile, badTypesFile]);
    expect(oxlintRes.ok).toBe(false);
    expect(
      oxlintRes.diagnostics.filter((d) => d.code === 'domain-strict(no-raw-primitive-type)')
    ).toHaveLength(7);
  });

  it('triggers domain-strict/no-plain-error-class on `extends Error` and `throw { ... }`', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-errors.ts');
    const badSrc = [
      'export class LegacyDomainError extends Error {}',
      'export function failRaw(): never {',
      "  throw { _tag: 'Forbidden', message: 'nope' };",
      '}',
      '',
    ].join('\n');

    writeFileSync(badFile, badSrc, 'utf8');

    const sourceDiags = lintDomainSource(badFile, badSrc);
    expect(sourceDiags.filter((d) => d.code === 'domain-strict/no-plain-error-class')).toHaveLength(
      2
    );

    const oxlintRes = runOxlintDomainCheck([badFile]);
    expect(oxlintRes.ok).toBe(false);
    expect(
      oxlintRes.diagnostics.filter((d) => d.code === 'domain-strict(no-plain-error-class)')
    ).toHaveLength(2);
  });

  it('triggers domain-strict/no-module-singleton-state on module-level singletons and codegen strings', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-singleton.ts');
    const singletonA = buildSingletonSnippet('registeredBridge');
    const singletonB = buildSingletonSnippet('registeredBus');
    const singletonC = buildSingletonSnippet('customSessionResolver');
    const badSrc = [singletonA, singletonB, `export const tpl = "${singletonC}";`, ''].join('\n');

    writeFileSync(badFile, badSrc, 'utf8');

    const sourceDiags = lintDomainSource(badFile, badSrc);
    expect(
      sourceDiags.filter((d) => d.code === 'domain-strict/no-module-singleton-state')
    ).toHaveLength(3);

    const oxlintRes = runOxlintDomainCheck([badFile]);
    expect(oxlintRes.ok).toBe(false);
    expect(
      oxlintRes.diagnostics.filter((d) => d.code === 'domain-strict(no-module-singleton-state)')
    ).toHaveLength(3);
  });

  it('triggers domain-strict/no-untyped-effect on Effect<unknown, unknown> and Effect<any, ...>', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-effect.ts');
    const badSrc = [
      "import type * as Effect from 'effect/Effect';",
      'export type UntypedBoth = Effect.Effect<unknown, unknown>;',
      'export type UntypedAny = Effect.Effect<any, never>;',
      'export type UntypedErr = Effect.Effect<void, unknown>;',
      '',
    ].join('\n');

    writeFileSync(badFile, badSrc, 'utf8');

    const sourceDiags = lintDomainSource(badFile, badSrc);
    expect(sourceDiags.filter((d) => d.code === 'domain-strict/no-untyped-effect')).toHaveLength(3);

    const oxlintRes = runOxlintDomainCheck([badFile]);
    expect(oxlintRes.ok).toBe(false);
    expect(
      oxlintRes.diagnostics.filter((d) => d.code === 'domain-strict(no-untyped-effect)')
    ).toHaveLength(3);
  });

  it('triggers domain-strict/no-impure-clock-random on bare new Date(), Date.now(), and Math.random() while allowing explicit new Date(...), ctx.now(), and DomainClockService', () => {
    const dir = makeTempDir();
    const badFile = join(dir, 'bad-clock.domain.ts');
    const validFile = join(dir, 'valid-clock.domain.ts');

    const badSrc = [
      'export function impureTimeAndEntropy() {',
      '  const a = new Date();',
      '  const b = new globalThis.Date();',
      '  const c = Date.now();',
      '  const d = globalThis.Date.now();',
      '  const e = Math.random();',
      '  const f = globalThis.Math.random();',
      '  return { a, b, c, d, e, f };',
      '}',
      '',
    ].join('\n');

    const validSrc = [
      "import * as Context from 'effect/Context';",
      "import * as Effect from 'effect/Effect';",
      'declare const DomainClockService: Context.Service<unknown, { readonly now: () => Effect.Effect<Date, never> }>;',
      'type DecideCtx = { readonly now: () => Effect.Effect<Date, never> };',
      '',
      "export const FIXED_DATE = new Date('2026-04-06');",
      'export const EPOCH_DATE = new Date(1700000000000);',
      'export const EXPLICIT_GLOBAL_DATE = new globalThis.Date(2026, 3, 6);',
      '',
      'export function runWithCtx(ctx: DecideCtx): Effect.Effect<Date, never> {',
      '  return Effect.gen(function* () {',
      '    return yield* ctx.now();',
      '  });',
      '}',
      '',
      'export function runWithService(): Effect.Effect<Date, never, unknown> {',
      '  return Effect.gen(function* () {',
      '    const clock = yield* DomainClockService;',
      '    return yield* clock.now();',
      '  });',
      '}',
      '',
    ].join('\n');

    writeFileSync(badFile, badSrc, 'utf8');
    writeFileSync(validFile, validSrc, 'utf8');

    const badSourceDiags = lintDomainSource(badFile, badSrc).filter(
      (d) => d.code === 'domain-strict/no-impure-clock-random'
    );
    expect(badSourceDiags).toHaveLength(6);
    expect(badSourceDiags[0]?.message).toContain('ctx.now()');
    expect(badSourceDiags[0]?.message).toContain('Teable.DomainClock');

    expect(lintDomainSource(validFile, validSrc)).toEqual([]);

    const oxlintBad = runOxlintDomainCheck([badFile]);
    expect(oxlintBad.ok).toBe(false);
    const oxlintBadDiags = oxlintBad.diagnostics.filter(
      (d) => d.code === 'domain-strict(no-impure-clock-random)'
    );
    expect(oxlintBadDiags).toHaveLength(6);
    expect(oxlintBadDiags[0]?.message).toContain('ctx.now()');
    expect(oxlintBadDiags[0]?.message).toContain('Teable.DomainClock');

    const oxlintValid = runOxlintDomainCheck([validFile]);
    expect(oxlintValid.ok).toBe(true);
    expect(oxlintValid.diagnostics).toEqual([]);

    // Package internals (e.g. DomainClockService.live()) are exempt from no-impure-clock-random.
    const pkgRoot = resolve(__dirname, '..');
    const domainServicesPath = resolve(pkgRoot, 'src/core/domain-services.ts');
    expect(lintDomainSource('src/core/domain-services.ts', badSrc)).toEqual([]);
    const oxlintInternal = runOxlintDomainCheck([domainServicesPath]);
    expect(oxlintInternal.ok).toBe(true);
    expect(oxlintInternal.diagnostics).toEqual([]);
  });

  it('enforces domain-strict/no-impure-import whitelist on user domain files while allowing effect/*, @teable/v2-domain/*, relative imports, and services-custom.ts', () => {
    const dir = makeTempDir();
    const badDomainFile = join(dir, 'bad-imports.domain.ts');
    const validDomainFile = join(dir, 'domain.ts');
    const validSiblingFile = join(dir, 'company.ts');
    const customServicesFile = join(dir, 'services-custom.ts');

    const badSrc = [
      "import fs from 'node:fs';",
      "import axios from 'axios';",
      "import got from 'got';",
      "export { readFileSync } from 'fs';",
      "export * from 'lodash';",
      "export async function loadDynamic() { return await import('node:crypto'); }",
      'export const KEEP = { fs, axios, got };',
      '',
    ].join('\n');

    const validDomainSrc = [
      "import * as Schema from 'effect/Schema';",
      "import { Effect } from 'effect';",
      "import * as Teable from '@teable/v2-domain';",
      "import { Entity } from '@teable/v2-domain/core';",
      "import { CompanyRef } from './company';",
      "export { CompanyRef } from './company';",
      'export const DomainFlag = Schema.Boolean;',
      'export type DomainFlag = typeof DomainFlag.Type;',
      'export const keepRefs = { Effect, Teable, Entity, CompanyRef };',
      '',
    ].join('\n');

    const customServicesSrc = [
      "import fs from 'node:fs';",
      "import axios from 'axios';",
      'export const CUSTOM_CLIENT = { fs, axios };',
      '',
    ].join('\n');

    writeFileSync(badDomainFile, badSrc, 'utf8');
    writeFileSync(validDomainFile, validDomainSrc, 'utf8');
    writeFileSync(validSiblingFile, 'export const CompanyRef = 1;\n', 'utf8');
    writeFileSync(customServicesFile, customServicesSrc, 'utf8');

    const badSourceDiags = lintDomainSource(badDomainFile, badSrc).filter(
      (d) => d.code === 'domain-strict/no-impure-import'
    );
    expect(badSourceDiags).toHaveLength(6);
    expect(badSourceDiags[0]?.message).toContain('services-custom.ts');
    expect(badSourceDiags[0]?.message).toContain('ExternalService.live');

    expect(lintDomainSource(validDomainFile, validDomainSrc)).toEqual([]);
    expect(lintDomainSource(customServicesFile, customServicesSrc)).toEqual([]);
    // Non-domain helper files are not subject to the domain file import whitelist.
    expect(
      lintDomainSource(join(dir, 'helper.ts'), "import axios from 'axios';\nexport { axios };\n")
    ).toEqual([]);

    const oxlintBad = runOxlintDomainCheck([badDomainFile]);
    expect(oxlintBad.ok).toBe(false);
    const oxlintBadDiags = oxlintBad.diagnostics.filter(
      (d) => d.code === 'domain-strict(no-impure-import)'
    );
    expect(oxlintBadDiags).toHaveLength(6);
    expect(oxlintBadDiags[0]?.message).toContain('services-custom.ts');

    const oxlintValid = runOxlintDomainCheck([validDomainFile, customServicesFile]);
    expect(oxlintValid.ok).toBe(true);
    expect(oxlintValid.diagnostics).toEqual([]);
  });

  it('enforces domain-strict/no-impure-io on fetch, timers, crypto.randomUUID, and process.env while skipping services-custom.ts and services-live.ts', () => {
    const dir = makeTempDir();
    const badIoFile = join(dir, 'bad-io.domain.ts');
    const validIoFile = join(dir, 'valid-io.domain.ts');
    const customServicesFile = join(dir, 'services-custom.ts');
    const liveServicesFile = join(dir, 'services-live.ts');

    const badIoSrc = [
      'export async function runImpureIo() {',
      "  const a = await fetch('https://example.com');",
      "  const b = await globalThis.fetch('https://example.com');",
      '  const c = setTimeout(() => {}, 10);',
      '  const d = globalThis.setTimeout(() => {}, 10);',
      '  const e = setInterval(() => {}, 10);',
      '  const f = globalThis.setInterval(() => {}, 10);',
      '  const g = crypto.randomUUID();',
      '  const h = globalThis.crypto.randomUUID();',
      '  const i = process.env.API_KEY;',
      '  const j = globalThis.process.env;',
      '  return { a, b, c, d, e, f, g, h, i, j };',
      '}',
      '',
    ].join('\n');

    const validIoSrc = [
      "import * as Context from 'effect/Context';",
      "import * as Effect from 'effect/Effect';",
      'declare const DomainHttpService: Context.Service<unknown, { readonly get: (u: string) => Effect.Effect<string, never> }>;',
      'export function runPureEffect(): Effect.Effect<string, never, unknown> {',
      '  return Effect.gen(function* () {',
      '    const http = yield* DomainHttpService;',
      "    return yield* http.get('/ok');",
      '  });',
      '}',
      '',
    ].join('\n');

    const servicesSrc = [
      'export async function callExternal() {',
      "  const key = process.env.STRIPE_API_KEY ?? '';",
      '  const id = crypto.randomUUID();',
      '  setTimeout(() => {}, 0);',
      "  return await fetch('https://api.stripe.com', { headers: { Authorization: key, 'Idempotency-Key': id } });",
      '}',
      '',
    ].join('\n');

    writeFileSync(badIoFile, badIoSrc, 'utf8');
    writeFileSync(validIoFile, validIoSrc, 'utf8');
    writeFileSync(customServicesFile, servicesSrc, 'utf8');
    writeFileSync(liveServicesFile, servicesSrc, 'utf8');

    const badSourceDiags = lintDomainSource(badIoFile, badIoSrc).filter(
      (d) => d.code === 'domain-strict/no-impure-io'
    );
    expect(badSourceDiags).toHaveLength(10);
    expect(badSourceDiags.some((d) => d.message.includes('DomainHttpService'))).toBe(true);
    expect(badSourceDiags.some((d) => d.message.includes('Secret.ref'))).toBe(true);

    expect(lintDomainSource(validIoFile, validIoSrc)).toEqual([]);
    expect(lintDomainSource(customServicesFile, servicesSrc)).toEqual([]);
    expect(lintDomainSource(liveServicesFile, servicesSrc)).toEqual([]);

    const oxlintBad = runOxlintDomainCheck([badIoFile]);
    expect(oxlintBad.ok).toBe(false);
    const oxlintBadDiags = oxlintBad.diagnostics.filter(
      (d) => d.code === 'domain-strict(no-impure-io)'
    );
    expect(oxlintBadDiags).toHaveLength(10);
    expect(oxlintBadDiags.some((d) => d.message.includes('DomainHttpService'))).toBe(true);
    expect(oxlintBadDiags.some((d) => d.message.includes('Secret.ref'))).toBe(true);

    const oxlintAllowed = runOxlintDomainCheck([validIoFile, customServicesFile, liveServicesFile]);
    expect(oxlintAllowed.ok).toBe(true);
    expect(oxlintAllowed.diagnostics).toEqual([]);
  });

  it('supports lintDomainFiles and reports missing files cleanly', () => {
    const dir = makeTempDir();
    const okFile = join(dir, 'clean.ts');
    writeFileSync(okFile, 'export const OK = true;\n', 'utf8');
    const missingFile = join(dir, 'missing.ts');

    const diags = lintDomainFiles([okFile, missingFile]);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.code).toBe('DOMAIN_LINT_FILE_NOT_FOUND');
    expect(diags[0]?.path).toBe(resolve(missingFile));
  });
});
