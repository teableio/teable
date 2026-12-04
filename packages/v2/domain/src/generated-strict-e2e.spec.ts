import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { AMBIENT_ALL_FRAMEWORKS_DTS } from './__test-helpers__/ambient-framework-shims';
import * as TeableDomainModule from './index';
import {
  Auth,
  Command,
  compileDomainSync,
  createDomainModelEngine,
  CurrentActor,
  DomainEventBus,
  DomainRepository,
  DomainServiceError,
  Entity,
  Event,
  ExternalService,
  generateTargetArtifacts,
  id,
  Invariant,
  Model,
  Page,
  Policy,
  primary,
  Query,
  ref,
  Rejection,
  RoleNameSchema,
  runDomainStories,
  Saga,
  select,
  Seed,
  Story,
  type DomainBindings,
  type DomainRepositoryShape as CoreDomainRepositoryShape,
  type DomainSession as CoreDomainSession,
  type GeneratedFile,
} from './index';
import { runOxlintDomainCheck } from './core/domain-lint';

const nodeRequire = createRequire(import.meta.url);
const PKG_ROOT = resolve(import.meta.dirname, '..');
const TS_NOCHECK_MARKER = ['@ts-', 'nocheck'].join('');
const FORBIDDEN_SNIPPETS: ReadonlyArray<{ readonly label: string; readonly needle: string }> = [
  { label: 'ts-nocheck', needle: ['@ts-', 'nocheck'].join('') },
  { label: 'ts-ignore', needle: ['@ts-', 'ignore'].join('') },
  { label: 'export interface', needle: ['export ', 'interface '].join('') },
  { label: 'as unknown', needle: [' as ', 'unknown'].join('') },
  { label: 'as never', needle: [' as ', 'never'].join('') },
  { label: 'legacyBridgeSingleton', needle: ['let registered', 'Bridge'].join('') },
  { label: 'legacyBusSingleton', needle: ['let registered', 'Bus'].join('') },
  { label: 'legacySessionSingleton', needle: ['let ', 'custom', 'SessionResolver'].join('') },
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function getSpecFn(
  obj: Readonly<Record<string, unknown>>,
  name: string
): (...args: unknown[]) => unknown {
  const fnVal = obj[name];
  if (typeof fnVal !== 'function') {
    throw new Error(`Expected exported function "${name}"`);
  }
  return (...args: unknown[]) => Reflect.apply(fnVal, obj, args);
}

function decodeTestRecordId(raw: string): typeof import('./core/primitives').RecordIdSchema.Type {
  return Schema.decodeUnknownSync(Schema.NonEmptyString.pipe(Schema.brand('RecordId')))(raw);
}

function decodeTestUserId(raw: string): typeof import('./core/primitives').UserIdSchema.Type {
  return Schema.decodeUnknownSync(Schema.NonEmptyString.pipe(Schema.brand('UserId')))(raw);
}

function createStrictE2eDomain() {
  const sagaTrace: string[] = [];

  const Account = Entity('Account', {
    name: Schema.NonEmptyString.pipe(primary),
    tier: select(['Enterprise', 'Growth']),
  });
  const AccountIdSchema = id(Account);

  const Member = Entity('Member', {
    email: Schema.NonEmptyString.pipe(primary),
    displayName: Schema.NonEmptyString,
    role: select(['Admin', 'SalesRep']),
  });

  const DealStageSchema = select(['Draft', 'Proposal', 'Won']);

  const DealRejected = Rejection.define(
    'DealRejected',
    {
      dealId: Schema.String.pipe(Schema.brand('DealId')),
      reason: Schema.String,
    },
    {
      httpStatus: 409,
      message: 'Deal approval rejected',
    }
  );

  const BudgetTooLow = Rejection.define(
    'BudgetTooLow',
    {
      dealId: Schema.optional(Schema.String.pipe(Schema.brand('DealId'))),
    },
    {
      httpStatus: 422,
      message: 'Won deals require amount >= 100',
    }
  );

  const PositiveWonAmount = Invariant.define('PositiveWonAmount', {
    message: 'Won deals require amount >= 100',
    rejection: BudgetTooLow,
    fields: ['stage', 'amount'],
    check: (rec) => rec.stage !== 'Won' || (typeof rec.amount === 'number' && rec.amount >= 100),
  });

  const Deal = Entity(
    'Deal',
    {
      title: Schema.NonEmptyString.pipe(primary),
      account: ref(Account),
      owner: ref(Member),
      ownerEmail: Schema.String,
      amount: Schema.Number,
      stage: DealStageSchema,
      locked: Schema.Boolean,
      secretMargin: Schema.optional(Schema.String),
      approvalNote: Schema.optional(Schema.String),
    },
    {
      invariants: [PositiveWonAmount],
    }
  );
  const DealIdSchema = id(Deal);

  const AuditEntry = Entity('AuditEntry', {
    summary: Schema.NonEmptyString.pipe(primary),
    dealId: DealIdSchema,
  });

  const BillingGateway = ExternalService.define('BillingGateway', {
    operations: {
      authorize: {
        input: Schema.Struct({ dealId: DealIdSchema, amount: Schema.Number }),
        output: Schema.Struct({ authCode: Schema.NonEmptyString }),
      },
    },
  });

  const DealApprovedEvent = Event.domain(
    'DealApprovedEvent',
    Deal,
    Schema.Struct({
      id: DealIdSchema,
      title: Schema.NonEmptyString,
      amount: Schema.Number,
    })
  );

  const AppAuth = Auth.identity({
    profile: Member,
    emailField: 'email',
    roleField: 'role',
    providers: ['teable'],
  });

  const DealPolicy = Auth.authorize('DealPolicy', {
    identity: AppAuth,
    target: Deal,
    roles: ['Admin', 'SalesRep'],
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.hideFields(['secretMargin'], { forAllActors: true });
        yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
        yield* ctx.requireRecord((f) => f.ownerEmail.eq(ctx.actor.email));
      }),
  });

  const createDeal = Command.create('createDeal', {
    target: Deal,
    input: Schema.Struct({
      title: Schema.NonEmptyString,
      account: AccountIdSchema,
      owner: id(Member),
      ownerEmail: Schema.String,
      amount: Schema.Number,
      stage: DealStageSchema,
      locked: Schema.Boolean,
      secretMargin: Schema.optional(Schema.String),
    }),
    rejects: [BudgetTooLow],
  });

  const updateDeal = Command.update('updateDeal', {
    target: Deal,
    input: Schema.Struct({
      id: DealIdSchema,
      title: Schema.optional(Schema.NonEmptyString),
      amount: Schema.optional(Schema.Number),
      stage: Schema.optional(DealStageSchema),
      locked: Schema.optional(Schema.Boolean),
      approvalNote: Schema.optional(Schema.String),
    }),
    rejects: [BudgetTooLow],
  });

  const submitDeal = Command.transition('submitDeal', {
    target: Deal,
    field: 'stage',
    from: ['Draft'],
    to: 'Proposal',
  });

  const approveDeal = Command.custom('approveDeal', {
    target: Deal,
    auth: DealPolicy,
    input: Schema.Struct({
      id: DealIdSchema,
      overrideAmount: Schema.optional(Schema.Number),
    }),
    emits: [DealApprovedEvent],
    rejects: [DealRejected, BudgetTooLow],
    decide: (ctx, input) =>
      Effect.gen(function* () {
        const actor = yield* CurrentActor;
        if (!actor) {
          return yield* Effect.fail(
            new DealRejected({ dealId: input.id, reason: 'Authenticated actor required' })
          );
        }
        const row = yield* ctx.load(Deal, input.id);
        if (!row) {
          return yield* Effect.fail(
            new DealRejected({ dealId: input.id, reason: 'Deal not found' })
          );
        }
        if (row.locked === true) {
          return yield* Effect.fail(
            new DealRejected({ dealId: input.id, reason: 'Deal is locked' })
          );
        }
        const gwOpt = yield* Effect.serviceOption(BillingGateway.tag);
        const targetAmount =
          input.overrideAmount ?? (typeof row.amount === 'number' ? row.amount : 0);
        const receipt =
          gwOpt._tag === 'Some'
            ? yield* gwOpt.value.authorize({ dealId: input.id, amount: targetAmount })
            : { authCode: `AUTH_${input.id}` };
        const updated = yield* ctx.patch(Deal, input.id, {
          stage: 'Won',
          amount: targetAmount,
          approvalNote: `${actor.userId}:${receipt.authCode}`,
        });
        yield* ctx.emit(DealApprovedEvent, {
          id: input.id,
          title: typeof row.title === 'string' ? row.title : 'Deal',
          amount: targetAmount,
        });
        return updated;
      }),
  });

  const createAudit = Command.create('createAudit', {
    target: AuditEntry,
    input: Schema.Struct({
      summary: Schema.NonEmptyString,
      dealId: DealIdSchema,
    }),
  });

  const AuditOnDealApproved = Policy.on('AuditOnDealApproved', {
    event: DealApprovedEvent,
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.dispatch(createAudit, {
          summary: ctx.tpl`approved:${ctx.trigger.title}`,
          dealId: ctx.trigger.id,
        });
      }),
  });

  const ReserveCreditSaga = Saga.define('ReserveCreditSaga', {
    input: Schema.Struct({
      dealId: DealIdSchema,
      shouldFailGateway: Schema.Boolean,
    }),
    rejects: [DealRejected],
    run: (ctx, input) =>
      Effect.gen(function* () {
        yield* ctx.step(
          'reserveBudget',
          Effect.sync(() => {
            sagaTrace.push('exec:reserveBudget');
            return { slotId: `slot_${input.dealId}` };
          }),
          () =>
            Effect.sync(() => {
              sagaTrace.push('comp:reserveBudget');
            })
        );
        yield* ctx.step(
          'lockCredit',
          Effect.sync(() => {
            sagaTrace.push('exec:lockCredit');
            return { lockId: `lock_${input.dealId}` };
          }),
          () =>
            Effect.sync(() => {
              sagaTrace.push('comp:lockCredit');
            })
        );
        yield* ctx.step(
          'captureGateway',
          input.shouldFailGateway
            ? Effect.fail(
                new DealRejected({ dealId: input.dealId, reason: 'Gateway payment declined' })
              )
            : Effect.sync(() => {
                sagaTrace.push('exec:captureGateway');
                return { captured: true };
              })
        );
        return { dealId: input.dealId, ok: true };
      }),
  });

  const listDeals = Query.records('listDeals', {
    from: Deal,
    auth: DealPolicy,
    select: (f) => [f.title, f.account, f.owner, f.amount, f.stage, f.locked, f.secretMargin],
  });

  const listAudits = Query.records('listAudits', {
    from: AuditEntry,
    select: (f) => [f.summary, f.dealId],
  });

  const DealsPage = Page('DealsPage', {
    route: '/deals',
    title: 'Strict Deals Workspace',
    auth: DealPolicy,
    queries: { deals: listDeals },
    actions: { createDeal, submitDeal, approveDeal },
  });

  const strictStory = Story.define('Rep visits DealsPage and approves unlocked deal', {
    feature: 'Strict Deals Lifecycle',
    actor: 'SalesRep',
    goal: 'Verify page authz, hidden field masking, BillingGateway external mock, and Command.decide',
  })
    .given(
      Seed.dataset([
        Seed.entity(Account, [{ $id: 'acct1', name: 'Acme Inc', tier: 'Enterprise' }]),
        Seed.entity(Member, [
          {
            $id: 'memAlice',
            email: 'alice@acme.test',
            displayName: 'Alice Rep',
            role: 'SalesRep',
          },
          {
            $id: 'memBob',
            email: 'bob@acme.test',
            displayName: 'Bob Rep',
            role: 'SalesRep',
          },
        ]),
        Seed.entity(Deal, [
          {
            $id: 'dealAlice',
            title: 'Alice Proposal',
            account: Seed.ref('acct1'),
            owner: Seed.ref('memAlice'),
            ownerEmail: 'alice@acme.test',
            amount: 500,
            stage: 'Proposal',
            locked: false,
            secretMargin: '32%',
          },
          {
            $id: 'dealBob',
            title: 'Bob Draft',
            account: Seed.ref('acct1'),
            owner: Seed.ref('memBob'),
            ownerEmail: 'bob@acme.test',
            amount: 900,
            stage: 'Draft',
            locked: true,
            secretMargin: '19%',
          },
        ]),
      ])
    )
    .stubExternal(BillingGateway, 'authorize', ({ dealId }) => ({
      authCode: `EXT_${dealId}`,
    }))
    .anonymous()
    .visitPage(DealsPage)
    .expectPageDenied('Unauthorized')
    .as({ userId: 'memAlice', roles: ['SalesRep'], email: 'alice@acme.test' })
    .visitPage(DealsPage)
    .expectPageAllowed()
    .expectHidden(['secretMargin'])
    .expectPageData('deals', (res) => {
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]?.title).toBe('Alice Proposal');
    })
    .when(approveDeal, { id: '$dealAlice' })
    .expectOk()
    .expectRecord(Deal, (r) => r.stage === 'Won')
    .expectPolicy(AuditOnDealApproved);

  const model = Model('StrictE2eDomain', {
    entities: [Account, Member, Deal, AuditEntry],
    auth: AppAuth,
    events: [DealApprovedEvent],
    queries: [listDeals, listAudits],
    commands: [createDeal, updateDeal, submitDeal, approveDeal, createAudit],
    policies: [AuditOnDealApproved],
    sagas: [ReserveCreditSaga],
    pages: [DealsPage],
    stories: [strictStory],
  });

  const ir = compileDomainSync(model);
  const bindings: DomainBindings = {
    modelName: ir.modelName,
    entities: {
      Account: {
        tableId: 'tblStrictAccount001',
        primaryFieldId: 'fldAcctName00000001',
        writeMode: 'open',
        fields: { name: 'fldAcctName00000001', tier: 'fldAcctTier00000002' },
        fieldMeta: {
          name: { type: 'singleLineText' },
          tier: { type: 'singleSelect', choices: ['Enterprise', 'Growth'] },
        },
        views: { Grid: 'viwStrictAcct000001' },
      },
      Member: {
        tableId: 'tblStrictMember0002',
        primaryFieldId: 'fldMemEmail00000001',
        writeMode: 'open',
        fields: {
          email: 'fldMemEmail00000001',
          displayName: 'fldMemName000000002',
          role: 'fldMemRole000000003',
        },
        fieldMeta: {
          email: { type: 'singleLineText' },
          displayName: { type: 'singleLineText' },
          role: { type: 'singleSelect', choices: ['Admin', 'SalesRep'] },
        },
        views: { Grid: 'viwStrictMem0000002' },
      },
      Deal: {
        tableId: 'tblStrictDeal000003',
        primaryFieldId: 'fldDealTitle0000001',
        writeMode: 'open',
        fields: {
          title: 'fldDealTitle0000001',
          account: 'fldDealAccount00002',
          owner: 'fldDealOwner0000003',
          ownerEmail: 'fldDealOwnerEmail04',
          amount: 'fldDealAmount000005',
          stage: 'fldDealStage0000006',
          locked: 'fldDealLocked000007',
          secretMargin: 'fldDealMargin000008',
          approvalNote: 'fldDealNote00000009',
        },
        fieldMeta: {
          title: { type: 'singleLineText' },
          account: { type: 'link' },
          owner: { type: 'link' },
          ownerEmail: { type: 'singleLineText' },
          amount: { type: 'number' },
          stage: { type: 'singleSelect', choices: ['Draft', 'Proposal', 'Won'] },
          locked: { type: 'checkbox' },
          secretMargin: { type: 'singleLineText' },
          approvalNote: { type: 'singleLineText' },
        },
        views: { Grid: 'viwStrictDeal000003' },
      },
      AuditEntry: {
        tableId: 'tblStrictAudit00004',
        primaryFieldId: 'fldAudSum0000000001',
        writeMode: 'open',
        fields: {
          summary: 'fldAudSum0000000001',
          dealId: 'fldAudDealId0000002',
        },
        fieldMeta: {
          summary: { type: 'singleLineText' },
          dealId: { type: 'singleLineText' },
        },
        views: { Grid: 'viwStrictAudit00004' },
      },
    },
    queries: {
      listDeals: 'listDeals',
      listAudits: 'listAudits',
    },
    workflows: {},
    routines: {},
  };

  return {
    model,
    ir,
    bindings,
    sagaTrace,
    strictStory,
    DealIdSchema,
    AccountIdSchema,
    DealRejected,
    BudgetTooLow,
    ReserveCreditSaga,
    AuditOnDealApproved,
  };
}

const cachedTypecheckSourceFiles = new Map<string, ts.SourceFile>();

function typecheckVirtualTargetFiles(options: {
  readonly targetTag: string;
  readonly files: ReadonlyArray<GeneratedFile>;
  readonly prefix?: string;
  readonly extraPaths?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly compilerOptions?: Partial<ts.CompilerOptions>;
}): ReadonlyArray<string> {
  const virtualRoot = resolve(PKG_ROOT, `.virtual-strict-e2e-${options.targetTag}`);
  const virtualMap = new Map<string, string>();
  const rootNames: string[] = [];

  const ambientPath = resolve(virtualRoot, 'ambient-framework.d.ts');
  virtualMap.set(ambientPath, AMBIENT_ALL_FRAMEWORKS_DTS);
  rootNames.push(ambientPath);

  for (const file of options.files) {
    if (!file.path.endsWith('.ts') && !file.path.endsWith('.tsx') && !file.path.endsWith('.d.ts')) {
      continue;
    }
    if (options.prefix && !file.path.startsWith(options.prefix)) continue;
    const abs = resolve(virtualRoot, file.path);
    virtualMap.set(abs, file.content);
    rootNames.push(abs);
  }

  const tsOpts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    paths: {
      '@teable/v2-domain': [resolve(PKG_ROOT, 'src/index.ts')],
      ...(options.extraPaths
        ? Object.fromEntries(
            Object.entries(options.extraPaths).map(([k, v]) => [
              k,
              v.map((p) => resolve(virtualRoot, p)),
            ])
          )
        : undefined),
    },
    ...options.compilerOptions,
  };

  const dirs = new Set<string>();
  for (const abs of virtualMap.keys()) {
    let cur = dirname(abs);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const host = ts.createCompilerHost(tsOpts, true);
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  const origDirExists = host.directoryExists?.bind(host);

  host.getSourceFile = (fileName, lang, onErr) => {
    const resolvedName = resolve(fileName);
    const v = virtualMap.get(resolvedName);
    if (v !== undefined) {
      return ts.createSourceFile(
        fileName,
        v,
        lang,
        undefined,
        fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      );
    }
    const cached = cachedTypecheckSourceFiles.get(resolvedName);
    if (cached !== undefined) return cached;
    const sf = origGet(fileName, lang, onErr);
    if (sf && resolvedName.includes('/node_modules/')) {
      cachedTypecheckSourceFiles.set(resolvedName, sf);
    }
    return sf;
  };
  host.fileExists = (fileName) => virtualMap.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => virtualMap.get(resolve(fileName)) ?? origRead(fileName);
  host.directoryExists = (dirName) =>
    dirs.has(resolve(dirName)) || Boolean(origDirExists?.(dirName));

  const program = ts.createProgram(rootNames, tsOpts, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || virtualMap.has(resolve(d.file.fileName)))
    .filter((d) => !d.file || !resolve(d.file.fileName).endsWith('.d.ts'))
    .map((d) => {
      const pos =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      const loc = d.file ? `${d.file.fileName}:${(pos?.line ?? 0) + 1}` : 'global';
      return `${loc}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
}

describe('strict generated e2e across built-in target adapters', () => {
  it('emits zero forbidden patterns, passes real domain-strict oxlint and strict tsc --noEmit across built-in targets', async () => {
    const { ir, bindings, strictStory, model } = createStrictE2eDomain();

    // Verify Story.define with visitPage + external mock passes end-to-end
    const storyRes = await runDomainStories(model, [strictStory]);
    expect(storyRes.passed).toBe(1);
    expect(storyRes.failed).toBe(0);

    const targets = ['nextjs', 'tanstack', 'standalone'] as const;
    const diskDir = makeTempDir('teable-strict-e2e-');

    for (const target of targets) {
      const files = generateTargetArtifacts(target, ir, {
        bindings,
        includePageStubs: true,
        domainImportPath: './strict-domain-stub',
      });
      expect(files.length).toBeGreaterThan(5);

      const forbiddenHits: string[] = [];
      for (const f of files) {
        for (const check of FORBIDDEN_SNIPPETS) {
          if (f.content.includes(check.needle)) {
            forbiddenHits.push(`${target}:${f.path} contains ${check.label}`);
          }
        }
      }
      expect(forbiddenHits).toEqual([]);

      // Write generated TS/TSX files for real oxlint CLI verification via domain-strict plugin
      const targetDir = join(diskDir, target);
      const lintPaths: string[] = [];
      for (const f of files) {
        if (!f.path.endsWith('.ts') && !f.path.endsWith('.tsx')) continue;
        const abs = join(targetDir, f.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, f.content, 'utf8');
        lintPaths.push(abs);
      }

      const oxlintRes = runOxlintDomainCheck(lintPaths);
      expect({ target, ok: oxlintRes.ok, diagnostics: oxlintRes.diagnostics }).toEqual({
        target,
        ok: true,
        diagnostics: [],
      });

      // Strict tsc --noEmit verification (with virtual stub for domainImportPath)
      const stubFiles: GeneratedFile[] = [
        ...files,
        {
          path:
            target === 'nextjs'
              ? 'lib/domain/strict-domain-stub.ts'
              : target === 'tanstack'
                ? 'src/domain/strict-domain-stub.ts'
                : 'server/strict-domain-stub.ts',
          content: [
            "import { Model } from '@teable/v2-domain';",
            "export const StrictE2eModel = Model('StrictE2eDomain', { entities: [] });",
          ].join('\n'),
        },
      ];

      if (target === 'nextjs' || target === 'tanstack') {
        expect(typecheckVirtualTargetFiles({ targetTag: target, files: stubFiles })).toEqual([]);
      } else {
        expect(
          typecheckVirtualTargetFiles({
            targetTag: `${target}-server`,
            files: stubFiles,
            prefix: 'server/',
          })
        ).toEqual([]);
        expect(
          typecheckVirtualTargetFiles({
            targetTag: `${target}-client`,
            files: stubFiles,
            prefix: 'client/',
          })
        ).toEqual([]);
      }
    }
  }, 120_000);

  it('executes Command.decide, custom Invariant.define({ check }), Policy.on, and Saga.define LIFO through generated DomainModelHooksService, makeDomainAppLayer, and createDomainAppRuntime', async () => {
    const domain = createStrictE2eDomain();
    const { ir, bindings, model, sagaTrace, DealIdSchema } = domain;

    const files = generateTargetArtifacts('nextjs', ir, {
      bindings,
      domainImportPath: './strict-domain-module',
    });

    const transpileCjs = (filePath: string) => {
      const file = files.find((f) => f.path === filePath);
      if (!file) throw new Error(`Missing generated file: ${filePath}`);
      const stripped = file.content
        .split('\n')
        .filter((line) => !line.startsWith(`// ${TS_NOCHECK_MARKER}`))
        .join('\n');
      return ts.transpileModule(stripped, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }).outputText;
    };

    const strictDomainExports: Record<string, unknown> = { StrictE2eDomain: model };
    const moduleCache = new Map<string, Record<string, unknown>>();
    const loadGeneratedModule = (
      filePath: string,
      customMocks: Readonly<Record<string, unknown>> = {}
    ): Record<string, unknown> => {
      const cached = moduleCache.get(filePath);
      if (cached && Object.keys(customMocks).length === 0) return cached;
      const modExports: Record<string, unknown> = {};
      const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';

      const resolveRelTs = (spec: string): string | undefined => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
        const parts = `${dir}/${spec}`.split('/');
        const stack: string[] = [];
        for (const part of parts) {
          if (!part || part === '.') continue;
          if (part === '..') stack.pop();
          else stack.push(part);
        }
        return `${stack.join('/')}.ts`;
      };

      new Function('exports', 'module', 'require', transpileCjs(filePath))(
        modExports,
        { exports: modExports },
        (id: string) => {
          if (id in customMocks) return customMocks[id];
          if (id === './strict-domain-module') return strictDomainExports;
          if (id === '@teable/v2-domain') return TeableDomainModule;
          if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
          if (id === 'next/headers') {
            return {
              cookies: async () => ({ get: () => undefined }),
              headers: async () => ({ get: () => null }),
            };
          }
          if (id === 'next/navigation') return { redirect: () => {} };
          if (id === 'next/server') {
            return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
          }
          if (id === 'next/cache') {
            return { revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn };
          }
          if (id === 'react') {
            return { cache: (fn: unknown) => fn };
          }
          const relTarget = resolveRelTs(id);
          if (relTarget && files.some((f) => f.path === relTarget)) {
            return loadGeneratedModule(relTarget);
          }
          throw new Error(`Unexpected import in ${filePath}: ${id}`);
        }
      );

      if (Object.keys(customMocks).length === 0) {
        moduleCache.set(filePath, modExports);
      }
      return modExports;
    };

    const runtimeExports = loadGeneratedModule('lib/domain/runtime.ts');
    const runtimeLiveExports = loadGeneratedModule('lib/domain/runtime-live.ts');
    const effectsExports = loadGeneratedModule('lib/domain/effects.ts');

    // In-memory store backing DomainRepositoryService for end-to-end generated hooks execution
    const dealIdLocked = Schema.decodeUnknownSync(DealIdSchema)('recDealLocked1');
    const dealIdOpen = Schema.decodeUnknownSync(DealIdSchema)('recDealOpen1');
    const stores: Record<string, Map<string, Record<string, unknown>>> = {
      Deal: new Map([
        [
          dealIdLocked,
          {
            id: dealIdLocked,
            title: 'Locked Enterprise Deal',
            account: 'recAcct1',
            owner: 'recMemAlice',
            ownerEmail: 'alice@acme.test',
            amount: 500,
            stage: 'Proposal',
            locked: true,
            secretMargin: '28%',
          },
        ],
        [
          dealIdOpen,
          {
            id: dealIdOpen,
            title: 'Open Enterprise Deal',
            account: 'recAcct1',
            owner: 'recMemAlice',
            ownerEmail: 'alice@acme.test',
            amount: 750,
            stage: 'Proposal',
            locked: false,
            secretMargin: '30%',
          },
        ],
      ]),
      AuditEntry: new Map(),
      Account: new Map([['recAcct1', { id: 'recAcct1', name: 'Acme Inc', tier: 'Enterprise' }]]),
      Member: new Map([
        [
          'recMemAlice',
          {
            id: 'recMemAlice',
            email: 'alice@acme.test',
            displayName: 'Alice Rep',
            role: 'SalesRep',
          },
        ],
      ]),
    };
    let seq = 1;

    const repoService = runtimeExports['DomainRepositoryService'];
    const hooksService = runtimeExports['DomainModelHooksService'];
    const busService = runtimeExports['DomainEventBusService'];
    const makeStaticDomainAuthLayer = getSpecFn(runtimeExports, 'makeStaticDomainAuthLayer');
    const makeDomainAppLayer = getSpecFn(runtimeExports, 'makeDomainAppLayer');
    const createDomainAppRuntime = getSpecFn(runtimeExports, 'createDomainAppRuntime');
    const makeDomainModelHooksLayer = getSpecFn(runtimeExports, 'makeDomainModelHooksLayer');
    const domainModelHooksLayer = runtimeLiveExports['domainModelHooksLayer'];

    const repositoryLayer = Reflect.apply(Layer.succeed, Layer, [
      repoService,
      {
        getEntityRecord: (entity: string, recordId: string) =>
          Effect.sync(() => stores[entity]?.get(recordId)),
        listEntityRecords: (entity: string) =>
          Effect.sync(() => Array.from(stores[entity]?.values() ?? [])),
        executeQuery: (queryName: string) =>
          Effect.sync(() => {
            if (queryName === 'listAudits') {
              return Array.from(stores['AuditEntry']?.values() ?? []);
            }
            return Array.from(stores['Deal']?.values() ?? []);
          }),
        executeCommand: (commandName: string, input: Record<string, unknown>) =>
          Effect.sync(() => {
            if (commandName === 'createDeal') {
              const nextId = `recDealCreated${seq++}`;
              const rec = { ...input, id: nextId };
              stores['Deal']?.set(nextId, rec);
              return rec;
            }
            if (commandName === 'updateDeal') {
              const targetId = typeof input['id'] === 'string' ? input['id'] : '';
              const existing = stores['Deal']?.get(targetId) ?? { id: targetId };
              const updated = { ...existing, ...input, id: targetId };
              stores['Deal']?.set(targetId, updated);
              return updated;
            }
            if (commandName === 'createAudit') {
              const nextId = `recAudit${seq++}`;
              const rec = { ...input, id: nextId };
              stores['AuditEntry']?.set(nextId, rec);
              return rec;
            }
            return { ...input };
          }),
      },
    ]);

    const aliceSession = {
      userId: decodeTestUserId('recMemAlice'),
      email: 'alice@acme.test',
      roles: ['SalesRep'],
      profile: {
        email: 'alice@acme.test',
        displayName: 'Alice Rep',
        role: 'SalesRep',
      },
    };
    const authLayer = makeStaticDomainAuthLayer(aliceSession);

    const toRecordIdOrFallback = (raw: unknown, fallback: string) =>
      decodeTestRecordId(typeof raw === 'string' && raw.length > 0 ? raw : fallback);

    const toEffectObj = (
      val: unknown
    ): Effect.Effect<Record<string, unknown> | undefined, DomainServiceError> =>
      Effect.tryPromise({
        try: () =>
          Effect.isEffect(val)
            ? Promise.resolve(Reflect.apply(Effect.runPromise, Effect, [val]))
            : Promise.resolve(val),
        catch: (e) => new DomainServiceError('DomainRepository', String(e)),
      }).pipe(Effect.map((r) => (isPlainRecord(r) ? r : undefined)));

    const toEffectRows = (
      val: unknown
    ): Effect.Effect<ReadonlyArray<Record<string, unknown>>, DomainServiceError> =>
      Effect.tryPromise({
        try: () =>
          Effect.isEffect(val)
            ? Promise.resolve(Reflect.apply(Effect.runPromise, Effect, [val]))
            : Promise.resolve(val),
        catch: (e) => new DomainServiceError('DomainRepository', String(e)),
      }).pipe(Effect.map((rows) => (Array.isArray(rows) ? rows.filter(isPlainRecord) : [])));

    // Wire generated domainModelHooksLayer alongside runSaga backed by createDomainModelEngine(model)
    const engine = createDomainModelEngine(model);
    const extractHooksEff = Effect.gen(function* () {
      return yield* Reflect.apply(Reflect.get(Effect, 'service') ?? Effect.succeed, Effect, [
        hooksService,
      ]);
    });
    const engineHooks =
      domainModelHooksLayer !== undefined && domainModelHooksLayer !== null
        ? Effect.runSync(
            Reflect.apply(Effect.provide, Effect, [extractHooksEff, domainModelHooksLayer])
          )
        : {};

    const toEngineRepo = (
      repo: Readonly<Record<string, unknown>>,
      actor: unknown
    ): CoreDomainRepositoryShape => ({
      load: (entity, idVal) =>
        toEffectObj(getSpecFn(repo, 'getEntityRecord')(entity, String(idVal))).pipe(
          Effect.map((r) =>
            r ? { ...r, id: toRecordIdOrFallback(r['id'], String(idVal)) } : undefined
          )
        ),
      list: (entity, opts) =>
        toEffectRows(getSpecFn(repo, 'listEntityRecords')(entity, opts)).pipe(
          Effect.map((rows) =>
            rows.map((r, i) => ({
              ...r,
              id: toRecordIdOrFallback(r['id'], `rec_${i}`),
            }))
          )
        ),
      query: (qIr, params) =>
        toEffectRows(getSpecFn(repo, 'executeQuery')(qIr.name, params, actor)).pipe(
          Effect.map((rows) => ({ rows, total: rows.length }))
        ),
      insert: (entity, data) =>
        toEffectObj(
          getSpecFn(repo, 'executeCommand')(
            entity === 'AuditEntry' ? 'createAudit' : 'createDeal',
            data,
            actor
          )
        ).pipe(Effect.map((r) => ({ ...r, id: toRecordIdOrFallback(r?.['id'], 'rec_new') }))),
      patch: (entity, idVal, patch) =>
        toEffectObj(
          getSpecFn(repo, 'executeCommand')(
            entity === 'Deal' ? 'updateDeal' : 'updateDeal',
            { ...patch, id: String(idVal) },
            actor
          )
        ).pipe(Effect.map((r) => ({ ...r, id: toRecordIdOrFallback(r?.['id'], String(idVal)) }))),
      remove: () => Effect.void,
      uploadAttachment: () =>
        Effect.fail(new DomainServiceError('DomainRepository', 'Not used in test')),
    });

    const toCoreActor = (actor: unknown): CoreDomainSession | null => {
      if (!isPlainRecord(actor)) return null;
      return {
        userId: decodeTestUserId(typeof actor['userId'] === 'string' ? actor['userId'] : 'anon'),
        roles: Array.isArray(actor['roles'])
          ? actor['roles']
              .filter((r): r is string => typeof r === 'string')
              .map((r) => Schema.decodeUnknownSync(RoleNameSchema)(r))
          : [],
      };
    };

    const combinedHooksLayer = makeDomainModelHooksLayer({
      ...(isPlainRecord(engineHooks) ? engineHooks : {}),
      runSaga: (params: unknown) => {
        if (!isPlainRecord(params)) {
          return Effect.die(new Error('Expected saga params'));
        }
        const sagaName = typeof params['sagaName'] === 'string' ? params['sagaName'] : '';
        const repoObj = isPlainRecord(params['repository']) ? params['repository'] : {};
        const actorObj = toCoreActor(params['actor']);
        return engine.executeSaga(sagaName, params['input']).pipe(
          Effect.provide(
            Layer.mergeAll(
              CurrentActor.live(actorObj),
              DomainRepository.live(toEngineRepo(repoObj, params['actor'])),
              DomainEventBus.live({
                publish: () => Effect.void,
                subscribe: () => Effect.succeed(() => Effect.void),
                published: () => Effect.succeed([]),
              })
            )
          )
        );
      },
    });

    const appLayer = makeDomainAppLayer({
      repositoryLayer,
      authLayer,
      modelHooksLayer: combinedHooksLayer,
    });
    const appRuntimeRaw = createDomainAppRuntime(appLayer);
    if (!isPlainRecord(appRuntimeRaw)) {
      throw new Error('Expected appRuntime object');
    }
    const runPromise = (eff: unknown): Promise<unknown> =>
      Promise.resolve(getSpecFn(appRuntimeRaw, 'runPromise')(eff));
    const disposeRuntime = (): Promise<void> =>
      Promise.resolve(getSpecFn(appRuntimeRaw, 'dispose')()).then(() => undefined);

    const approveDealEffect = getSpecFn(effectsExports, 'approveDealEffect');
    const createDealEffect = getSpecFn(effectsExports, 'createDealEffect');
    const runDomainAction = getSpecFn(effectsExports, 'runDomainAction');

    try {
      // 1. Custom Command.decide failing with declared Rejection (DealLockedError)
      const lockedRes = await Promise.resolve(
        runDomainAction(appRuntimeRaw, approveDealEffect({ id: dealIdLocked }))
      );
      expect(lockedRes).toMatchObject({
        ok: false,
        error: {
          message: 'Deal approval rejected',
          httpStatus: 409,
        },
      });

      // 2. Custom Invariant.define({ check }) rejecting Won deal with amount < 100
      const invalidInvRes = await Promise.resolve(
        runDomainAction(
          appRuntimeRaw,
          createDealEffect({
            title: 'Invalid Won Deal',
            account: Schema.decodeUnknownSync(domain.AccountIdSchema)('recAcct1'),
            owner: Schema.decodeUnknownSync(Schema.NonEmptyString.pipe(Schema.brand('MemberId')))(
              'recMemAlice'
            ),
            ownerEmail: 'alice@acme.test',
            amount: 50,
            stage: 'Won',
            locked: false,
          })
        )
      );
      expect(invalidInvRes).toMatchObject({
        ok: false,
        error: {
          message: 'Won deals require amount >= 100',
        },
      });

      // 3. Subscribe on DomainEventBusService then run Command.decide yielding CurrentActor + emitting Event + triggering Policy.on
      const receivedBusEvents: Array<Record<string, unknown>> = [];
      await runPromise(
        Effect.gen(function* () {
          const busSvc = yield* Reflect.apply(
            Reflect.get(Effect, 'service') ?? Effect.succeed,
            Effect,
            [busService]
          );
          const bus = isPlainRecord(busSvc) ? busSvc : {};
          const subEff = getSpecFn(bus, 'subscribe')('DealApprovedEvent', (payload: unknown) => {
            if (isPlainRecord(payload)) {
              receivedBusEvents.push(payload);
            }
          });
          if (Effect.isEffect(subEff)) {
            return yield* subEff;
          }
          return undefined;
        })
      );

      const okApproveRes = await Promise.resolve(
        runDomainAction(appRuntimeRaw, approveDealEffect({ id: dealIdOpen }))
      );
      expect(okApproveRes).toMatchObject({
        ok: true,
        data: {
          id: dealIdOpen,
          stage: 'Won',
          approvalNote: `recMemAlice:AUTH_${dealIdOpen}`,
        },
      });

      // Verify Policy.on created reactive AuditEntry via repository
      const auditRows = Array.from(stores['AuditEntry']?.values() ?? []);
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.summary).toBe('approved:Open Enterprise Deal');
      expect(auditRows[0]?.dealId).toBe(dealIdOpen);

      // Verify DomainEventBusService delivered DealApprovedEvent
      expect(receivedBusEvents).toHaveLength(1);
      expect(receivedBusEvents[0]).toMatchObject({
        id: dealIdOpen,
        title: 'Open Enterprise Deal',
        amount: 750,
      });

      // 4. Saga.define executed through DomainModelHooksService.runSaga with LIFO compensation verification
      const runHookSaga = (input: {
        readonly dealId: typeof dealIdOpen;
        readonly shouldFailGateway: boolean;
      }): Promise<unknown> =>
        runPromise(
          Effect.gen(function* () {
            const hooksSvc = yield* Reflect.apply(
              Reflect.get(Effect, 'service') ?? Effect.succeed,
              Effect,
              [hooksService]
            );
            const repoSvc = yield* Reflect.apply(
              Reflect.get(Effect, 'service') ?? Effect.succeed,
              Effect,
              [repoService]
            );
            const busSvc = yield* Reflect.apply(
              Reflect.get(Effect, 'service') ?? Effect.succeed,
              Effect,
              [busService]
            );
            const hooks = isPlainRecord(hooksSvc) ? hooksSvc : {};
            const sagaEff = getSpecFn(
              hooks,
              'runSaga'
            )({
              sagaName: 'ReserveCreditSaga',
              input,
              actor: aliceSession,
              repository: repoSvc,
              eventBus: busSvc,
            });
            if (Effect.isEffect(sagaEff)) {
              return yield* sagaEff;
            }
            return sagaEff;
          })
        );

      sagaTrace.length = 0;
      const sagaFailRes = await runHookSaga({ dealId: dealIdOpen, shouldFailGateway: true });
      expect(sagaFailRes).toMatchObject({
        ok: false,
        failedStep: 'captureGateway',
        compensatedSteps: ['lockCredit', 'reserveBudget'],
      });
      expect(sagaTrace).toEqual([
        'exec:reserveBudget',
        'exec:lockCredit',
        'comp:lockCredit',
        'comp:reserveBudget',
      ]);

      sagaTrace.length = 0;
      const sagaOkRes = await runHookSaga({ dealId: dealIdOpen, shouldFailGateway: false });
      expect(sagaOkRes).toMatchObject({
        ok: true,
        output: { dealId: dealIdOpen, ok: true },
        completedSteps: ['reserveBudget', 'lockCredit', 'captureGateway'],
      });
      expect(sagaTrace).toEqual(['exec:reserveBudget', 'exec:lockCredit', 'exec:captureGateway']);
    } finally {
      await disposeRuntime();
    }
  });
});
