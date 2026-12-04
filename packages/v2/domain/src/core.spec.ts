import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { select as remoteSelect, validateDomainTablesWithV2Core } from './remote';
import {
  Api,
  applyDomainSourcePatch,
  assembleModel,
  Auth,
  Authority,
  Command,
  compileDomainSync,
  count,
  createCachedDomainTypechecker,
  createMemoryStoryRunner,
  CurrentActor,
  DomainCompileError,
  emitAuthManifest,
  emitDataQueryManifest,
  Entity,
  entityId,
  Event,
  expr,
  fn,
  ForbiddenError,
  Formula,
  formula,
  label,
  linkOptions,
  longText,
  lookup,
  Middleware,
  Model,
  Module,
  NonNegativeAmount,
  Page,
  planDomainChanges,
  PositiveInt,
  primary,
  Projection,
  Query,
  rating,
  ref,
  refMany,
  renamedFrom,
  rollup,
  Routine,
  runDomainStories,
  Seed,
  select,
  selfRef,
  Story,
  validateDomainDataQueries,
  view,
  user,
  Workflow,
  type DomainBindings,
  type WorkflowFactHandle,
  type WorkflowRunContext,
} from './index';

describe('@teable/v2-domain/core', () => {
  it('compiles native Effect SchemaAST into Teable entities, links, formulas, queries, and stories', async () => {
    const CustomerId = Schema.String.pipe(Schema.brand('CustomerId'));
    const DealStage = Schema.Literals(['Lead', 'Qualified', 'Proposal', 'Won', 'Lost']);

    const Customer = Entity('Customer', {
      id: CustomerId,
      name: Schema.NonEmptyString.pipe(primary),
      tier: Schema.Literals(['SMB', 'MidMarket', 'Enterprise']),
    });

    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString,
        customer: CustomerId,
        amount: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
        stage: DealStage,
        weightedAmount: Schema.Number.pipe(formula("IF({stage}='Won',{amount},{amount}*0.5)")),
        expectedCloseDate: Schema.optional(Schema.DateFromString),
      },
      { views: { Board: view.kanban('stage') } }
    );

    const PipelineByStage = Query.aggregate('pipelineByStage', {
      from: Deal,
      input: Schema.Struct({ minAmount: Schema.optional(Schema.Number) }),
      where: (f) => [f.stage.neq('Lost'), f.amount.gteParam('minAmount', true)],
      groupBy: (f) => [f.stage],
      metrics: (f) => ({ totalAmount: f.amount.sum(), dealCount: count() }),
    });

    class InvalidStageTransition extends Schema.TaggedError<InvalidStageTransition>()(
      'InvalidStageTransition',
      { current: Schema.optional(DealStage) }
    ) {}

    const MarkDealWon = Command.update('markDealWon', {
      target: Deal,
      guard: (f) => f.stage.eq('Proposal'),
      rejects: [InvalidStageTransition],
      patch: { stage: 'Won' },
    });

    const BigDealWon = Event.recordMatches('BigDealWon', Deal, (f) => [
      f.stage.eq('Won'),
      f.amount.gte(100000),
    ]);
    const NotifyBigWin = Workflow.on('NotifyBigWin', BigDealWon, [
      Workflow.sendEmail({ to: 'sales@acme.com', subject: 'Big deal won!' }),
    ]);
    const WeeklyBrief = Routine.schedule('WeeklyBrief', {
      cron: '0 9 * * 1',
      reads: [PipelineByStage],
      goal: 'Summarize stalled deals',
    });

    const crmModel = Model('CRM', {
      entities: [Customer, Deal],
      queries: [PipelineByStage],
      commands: [MarkDealWon],
      workflows: [NotifyBigWin],
      routines: [WeeklyBrief],
      api: Api('CrmApi', { queries: [PipelineByStage], commands: [MarkDealWon] }),
    });

    const ir = compileDomainSync(crmModel);
    expect(ir.creationOrder).toEqual(['Customer', 'Deal']);
    const dealEntity = ir.entities.find((e) => e.name === 'Deal')!;
    expect(dealEntity.fields.find((f) => f.logicalName === 'customer')?.type).toBe('link');
    expect(dealEntity.fields.find((f) => f.logicalName === 'stage')?.choices).toEqual([
      'Lead',
      'Qualified',
      'Proposal',
      'Won',
      'Lost',
    ]);
    expect(dealEntity.fields.find((f) => f.logicalName === 'expectedCloseDate')).toMatchObject({
      type: 'date',
      optional: true,
    });

    const story = createMemoryStoryRunner(crmModel).seed(Deal, [
      { id: 'rec_1', title: 'Deal 1', amount: 150000, stage: 'Proposal' },
      { id: 'rec_2', title: 'Deal 2', amount: 50000, stage: 'Lead' },
    ]);

    const rejected = await story.execute(MarkDealWon, { id: 'rec_2' });
    expect(rejected.ok).toBe(false);
    expect(rejected.errorTag).toBe('InvalidStageTransition');

    const accepted = await story.execute(MarkDealWon, { id: 'rec_1' });
    expect(accepted.ok).toBe(true);
    expect(story.summary().getRecord('Deal', 'rec_1')?.stage).toBe('Won');
  });

  it('rejects broken formula references and undeclared query fields with structured diagnostics', () => {
    const Bad = Entity('Bad', {
      name: Schema.NonEmptyString,
      badFormula: Schema.Number.pipe(formula('{nonExistent} * 2')),
    });

    expect(() => compileDomainSync(Model('BadModel', { entities: [Bad] }))).toThrow(
      DomainCompileError
    );
  });

  it('runs Layer 2 Middleware + Command.decide + Projection stories in memory', async () => {
    const BudgetId = Schema.String.pipe(Schema.brand('BudgetId'));
    const Budget = Entity(
      'Budget',
      { id: BudgetId, dept: Schema.NonEmptyString, remaining: Schema.Number },
      { writeMode: 'command-only' }
    );
    const CostAnalytics = Entity('CostAnalytics', {
      month: Schema.String,
      dept: Schema.String,
      totalSpend: Schema.Number,
      count: Schema.Int,
    });

    class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()('BudgetExceeded', {
      requested: Schema.Number,
      available: Schema.Number,
    }) {}

    const FinanceAdmin = Middleware.role('FinanceAdmin', ['finance_admin']);
    const ExpenseApproved = Event.domain('ExpenseApproved', Budget);

    const ApproveExpense = Command.custom('approveExpense', {
      target: Budget,
      middleware: [FinanceAdmin],
      rejects: [BudgetExceeded],
      input: Schema.Struct({ budgetId: BudgetId, amount: Schema.Number }),
      decide: (ctx, input: { budgetId: string; amount: number }) =>
        Effect.gen(function* () {
          const b = yield* ctx.load('Budget', input.budgetId);
          const rem = Number(b?.remaining ?? 0);
          if (input.amount > rem) {
            return yield* Effect.fail(
              new BudgetExceeded({ requested: input.amount, available: rem })
            );
          }
          yield* ctx.patch('Budget', input.budgetId, { remaining: rem - input.amount });
          yield* ctx.emit('ExpenseApproved', { dept: b?.dept, amount: input.amount });
        }),
    });

    const CostProj = Projection.on('CostProj', {
      onEvent: ExpenseApproved,
      writesTo: CostAnalytics,
      apply: (store, payload) => {
        store.upsertIncrement(
          { month: '2026-11', dept: payload.dept },
          { totalSpend: Number(payload.amount), count: 1 }
        );
      },
    });

    const finModel = Model('Finance', {
      entities: [Budget, CostAnalytics],
      commands: [ApproveExpense],
      events: [ExpenseApproved],
      projections: [CostProj],
    });

    const story = createMemoryStoryRunner(finModel).seed(Budget, [
      { id: 'bgt_1', dept: 'Eng', remaining: 50000 },
    ]);

    const denied = await story.execute(
      ApproveExpense,
      { budgetId: 'bgt_1', amount: 1000 },
      { userId: 'u1', roles: ['member'] }
    );
    expect(denied.errorTag).toBe('Forbidden');

    const over = await story.execute(
      ApproveExpense,
      { budgetId: 'bgt_1', amount: 80000 },
      { userId: 'u2', roles: ['finance_admin'] }
    );
    expect(over.errorTag).toBe('BudgetExceeded');

    const okRes = await story.execute(
      ApproveExpense,
      { budgetId: 'bgt_1', amount: 12000 },
      { userId: 'u2', roles: ['finance_admin'] }
    );
    expect(okRes.ok).toBe(true);
    expect(story.summary().getRecord('Budget', 'bgt_1')?.remaining).toBe(38000);
    expect(story.summary().listRecords('CostAnalytics')[0]).toMatchObject({
      dept: 'Eng',
      totalSpend: 12000,
      count: 1,
    });
  });

  it('classifies L0 / L1 / L2 (rename & breaking) / L3 (UI drift) in planDomainChanges', () => {
    const V1 = Entity('Deal', {
      title: Schema.NonEmptyString,
      stage: Schema.Literals(['Lead', 'Won']),
      amount: Schema.Number,
    });
    compileDomainSync(Model('M', { entities: [V1] }));
    const prevBindings = {
      modelName: 'M',
      entities: {
        Deal: {
          tableId: 'tbl1',
          primaryFieldId: 'fld1',
          writeMode: 'open' as const,
          fields: { title: 'fld1', stage: 'fld2', amount: 'fld3' },
          fieldMeta: {
            title: { type: 'singleLineText' as const },
            stage: { type: 'singleSelect' as const, choices: ['Lead', 'Won'] },
            amount: { type: 'number' as const },
          },
          views: { Grid: 'viw1' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const V2 = Entity('Deal', {
      subject: Schema.NonEmptyString.pipe(renamedFrom('title')),
      stage: Schema.Literals(['Lead', 'Proposal', 'Won']),
      amount: Schema.String,
      priority: Schema.Literals(['High', 'Low']),
    });
    const ir2 = compileDomainSync(Model('M', { entities: [V2] }));
    const plan = planDomainChanges(ir2, prevBindings, {
      tbl1: {
        tableId: 'tbl1',
        name: 'Deal',
        fields: [
          { fieldId: 'fld1', name: 'title', type: 'singleLineText' },
          { fieldId: 'fld2', name: 'stage', type: 'singleSelect', choices: ['Lead', 'Won'] },
          { fieldId: 'fld3', name: 'amount', type: 'number' },
          { fieldId: 'fld_ui_99', name: 'userNotes', type: 'singleLineText' },
        ],
      },
    });

    expect(
      plan.items.some((i) => i.level === 'L2' && i.action === 'rename' && i.fieldName === 'subject')
    ).toBe(true);
    expect(
      plan.items.some((i) => i.level === 'L1' && i.action === 'update' && i.fieldName === 'stage')
    ).toBe(true);
    expect(
      plan.items.some(
        (i) => i.level === 'L1' && i.action === 'create' && i.fieldName === 'priority'
      )
    ).toBe(true);
    expect(
      plan.items.some(
        (i) => i.level === 'L2' && i.action === 'breaking' && i.fieldName === 'amount'
      )
    ).toBe(true);
    expect(
      plan.items.some(
        (i) => i.level === 'L3' && i.action === 'preserve' && i.fieldName === 'userNotes'
      )
    ).toBe(true);
  });

  it('preserves Teable annotations piped onto Schema.optional PropertySignature fields', () => {
    const CandId = Schema.String.pipe(Schema.brand('CandId'));
    const Cand = Entity('Candidate', {
      id: CandId,
      name: Schema.NonEmptyString.pipe(primary),
      avgScore: Schema.optional(Schema.Number).pipe(rollup('interviews', 'score', 'average')),
    });
    const Intv = Entity('Interview', {
      notes: Schema.NonEmptyString.pipe(primary),
      candidate: CandId,
      score: Schema.Int,
    });
    const ir = compileDomainSync(Model('HrOptRollup', { entities: [Cand, Intv] }));
    const avg = ir.entities
      .find((e) => e.name === 'Candidate')
      ?.fields.find((f) => f.logicalName === 'avgScore');
    expect(avg?.type).toBe('rollup');
    expect(avg?.optional).toBe(true);
    expect(avg?.rollup).toEqual({
      relationField: 'interviews',
      targetField: 'score',
      expression: 'average({values})',
    });
  });

  it('compiles self-links, optional M:N arrays, multi-type query params, multiple reverse rollups, and typed CommandDecideContext', async () => {
    const MemberId = Schema.String.pipe(Schema.brand('MemberId'));
    const LabelId = Schema.String.pipe(Schema.brand('LabelId'));
    const IssueId = Schema.String.pipe(Schema.brand('IssueId'));

    const Member = Entity('Member', {
      id: MemberId,
      name: Schema.NonEmptyString.pipe(primary),
      email: Schema.NonEmptyString,
      role: Schema.Literals(['Admin', 'Member', 'Lead']),
      assignedCount: Schema.Int.pipe(rollup('assignedIssues', 'title', 'countall')),
      reportedCount: Schema.Int.pipe(rollup('reportedIssues', 'title', 'countall')),
    });

    const Label = Entity('Label', {
      id: LabelId,
      name: Schema.NonEmptyString.pipe(primary),
      color: Schema.String,
    });

    const Issue = Entity('Issue', {
      id: IssueId,
      title: Schema.NonEmptyString.pipe(primary),
      assignee: Schema.optional(MemberId).pipe(linkOptions({ inverseName: 'assignedIssues' })),
      reporter: Schema.optional(MemberId).pipe(linkOptions({ inverseName: 'reportedIssues' })),
      parentIssue: Schema.optional(IssueId).pipe(linkOptions({ inverseName: 'subIssues' })),
      labels: Schema.optional(Schema.Array(LabelId)).pipe(linkOptions({ inverseName: 'issues' })),
      status: Schema.Literals(['Backlog', 'Todo', 'InProgress', 'Blocked', 'Done']),
      points: Schema.Int,
      resolved: Schema.Boolean,
      loggedHours: Schema.Number.pipe(rollup('timelogs', 'hours', 'sum')),
      commentCount: Schema.Int.pipe(rollup('comments', 'body', 'countall')),
      subIssueCount: Schema.Int.pipe(rollup('subIssues', 'title', 'countall')),
    });

    const Comment = Entity('Comment', {
      body: Schema.NonEmptyString.pipe(primary),
      issue: IssueId,
      author: MemberId,
    });

    const TimeLog = Entity('TimeLog', {
      summary: Schema.NonEmptyString.pipe(primary),
      issue: IssueId,
      member: MemberId,
      hours: Schema.Number,
    });

    const AppAuth = Auth.identity({
      providers: ['emailOtp', 'google'],
      profile: Member,
      attribution: [Issue, Comment],
    });

    const SearchIssues = Query.records('searchIssues', {
      from: Issue,
      input: Schema.Struct({
        status: Schema.String,
        resolved: Schema.optional(Schema.Boolean),
        minPoints: Schema.optional(Schema.Number),
        updatedSince: Schema.optional(Schema.DateFromString),
      }),
      select: (f, e) => [
        f.title,
        f.status,
        e.via('assignee', Member).name,
        e.via('reporter', Member).email,
      ],
      where: (f) => [
        f.status.eqParam('status'),
        f.resolved.eqParam('resolved', true),
        f.points.gteParam('minPoints', true),
        f.parentIssue.isNotEmpty(),
      ],
      sort: (f) => [{ field: f.points, order: 'desc' }],
      limit: 25,
      auth: Auth.required(AppAuth),
    });

    const PublicCatalog = Query.records('publicLabels', {
      from: Label,
      select: (f) => [f.name, f.color],
      auth: Auth.public(),
    });

    class BlockedIssueCannotComplete extends Schema.TaggedError<BlockedIssueCannotComplete>()(
      'BlockedIssueCannotComplete',
      { issueId: IssueId }
    ) {}

    const TransitionIssue = Command.custom('transitionIssueStatus', {
      target: Issue,
      input: Schema.Struct({
        issueId: IssueId,
        nextStatus: Schema.Literals(['Backlog', 'Todo', 'InProgress', 'Blocked', 'Done']),
      }),
      auth: Auth.role(AppAuth, ['Lead', 'Admin']),
      rejects: [BlockedIssueCannotComplete],
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const row = yield* ctx.load(Issue, input.issueId);
          if (row?.status === 'Blocked' && input.nextStatus === 'Done') {
            return yield* Effect.fail(new BlockedIssueCannotComplete({ issueId: input.issueId }));
          }
          yield* ctx.patchRecord(Issue, input.issueId, { status: input.nextStatus });
          yield* ctx.emit('IssueTransitioned', { issueId: input.issueId, to: input.nextStatus });
        }),
    });

    const model = Model('LinearCore', {
      entities: [Member, Label, Issue, Comment, TimeLog],
      queries: [SearchIssues, PublicCatalog],
      commands: [TransitionIssue],
      auth: AppAuth,
      seeds: Seed.dataset([
        Seed.entity(Member, [{ $id: 'm1', name: 'Alice', email: 'alice@acme.com', role: 'Lead' }]),
        Seed.entity(Label, [{ $id: 'l1', name: 'bug', color: '#f00' }]),
      ]),
    });

    const ir = compileDomainSync(model);
    expect(ir.creationOrder).toContain('Issue');
    expect(ir.creationOrder.indexOf('Label')).toBeLessThan(ir.creationOrder.indexOf('Issue'));

    const issueIr = ir.entities.find((e) => e.name === 'Issue')!;
    expect(issueIr.fields.find((f) => f.logicalName === 'parentIssue')).toMatchObject({
      type: 'link',
      optional: true,
      link: { targetEntity: 'Issue', relationship: 'manyOne' },
    });
    expect(issueIr.fields.find((f) => f.logicalName === 'labels')).toMatchObject({
      type: 'link',
      optional: true,
      link: { targetEntity: 'Label', relationship: 'manyMany', inverseName: 'issues' },
    });

    const searchIr = ir.queries.find((q) => q.name === 'searchIssues')!;
    expect(searchIr.params).toEqual([
      { name: 'status', type: 'string', optional: false },
      { name: 'resolved', type: 'boolean', optional: true },
      { name: 'minPoints', type: 'number', optional: true },
      { name: 'updatedSince', type: 'date', optional: true },
    ]);

    const fakeBindings: DomainBindings = {
      modelName: 'LinearCore',
      entities: {
        Member: {
          tableId: 'tblMember0000000001',
          primaryFieldId: 'fldMemName00000001',
          writeMode: 'open',
          fields: {
            name: 'fldMemName00000001',
            email: 'fldMemEmail0000001',
            role: 'fldMemRole00000001',
          },
          fieldMeta: {},
          views: { Grid: 'viw1' },
        },
        Issue: {
          tableId: 'tblIssue00000000001',
          primaryFieldId: 'fldIssTitle0000001',
          writeMode: 'open',
          fields: { title: 'fldIssTitle0000001' },
          fieldMeta: {},
          views: { Grid: 'viw2' },
        },
        Comment: {
          tableId: 'tblComment000000001',
          primaryFieldId: 'fldComBody00000001',
          writeMode: 'open',
          fields: { body: 'fldComBody00000001' },
          fieldMeta: {},
          views: { Grid: 'viw3' },
        },
      },
      queries: { searchIssues: 'searchIssues', publicLabels: 'publicLabels' },
      workflows: {},
      routines: {},
    };

    const authManifest = emitAuthManifest(ir, fakeBindings);
    expect(authManifest.enabled).toBe(true);
    expect(authManifest.loginConfig).toEqual({
      enabled: true,
      userTableId: 'tblMember0000000001',
      emailFieldId: 'fldMemEmail0000001',
      providers: [{ type: 'email-otp' }, { type: 'google' }],
    });
    expect(authManifest.attributionTableIds).toEqual([
      'tblIssue00000000001',
      'tblComment000000001',
    ]);
    expect(authManifest.queries.searchIssues?.mode).toBe('required');
    expect(authManifest.queries.publicLabels?.mode).toBe('public');
    expect(authManifest.commands.transitionIssueStatus).toMatchObject({
      mode: 'role',
      roles: ['Lead', 'Admin'],
    });

    const story = createMemoryStoryRunner(model).seed(Issue, [
      { id: 'iss_blocked', title: 'Blocked', status: 'Blocked', points: 5, resolved: false },
      { id: 'iss_todo', title: 'Todo', status: 'Todo', points: 3, resolved: false },
    ]);
    const deniedRole = await story.execute(
      TransitionIssue,
      { issueId: 'iss_todo', nextStatus: 'InProgress' },
      { userId: 'u1', roles: ['Member'] }
    );
    expect(deniedRole.errorTag).toBe('Forbidden');

    const blockedErr = await story.execute(
      TransitionIssue,
      { issueId: 'iss_blocked', nextStatus: 'Done' },
      { userId: 'u2', roles: ['Lead'] }
    );
    expect(blockedErr.errorTag).toBe('BlockedIssueCannotComplete');

    const okTransition = await story.execute(
      TransitionIssue,
      { issueId: 'iss_todo', nextStatus: 'InProgress' },
      { userId: 'u2', roles: ['Lead'] }
    );
    expect(okTransition.ok).toBe(true);
    expect(story.summary().getRecord('Issue', 'iss_todo')?.status).toBe('InProgress');
  });

  it('emits AUTH_MISMATCH diagnostic when public API exposes protected query or public guard has role middleware', () => {
    const MemberId = Schema.String.pipe(Schema.brand('MemberId'));
    const Member = Entity('Member', {
      id: MemberId,
      name: Schema.NonEmptyString.pipe(primary),
      email: Schema.NonEmptyString,
    });
    const identity = Auth.identity({
      providers: ['teable', 'emailOtp', 'google', 'oidc'],
      profile: Member,
    });
    expect(identity.toIR().providers).toEqual(['teable', 'email-otp', 'google', 'oidc']);
    const SecretQuery = Query.records('secretMembers', {
      from: Member,
      select: (f) => [f.name],
      auth: Auth.role(identity, ['Admin']),
    });
    const ContradictionModel = Model('BadAuth', {
      entities: [Member],
      queries: [SecretQuery],
      auth: identity,
      api: Api('PublicApi', { queries: [SecretQuery], auth: Auth.public() }),
    });

    try {
      compileDomainSync(ContradictionModel);
      expect.unreachable('Expected AUTH_MISMATCH DomainCompileError');
    } catch (err) {
      expect(err).toBeInstanceOf(DomainCompileError);
      if (!(err instanceof DomainCompileError)) throw err;
      expect(err.diagnostics.some((d) => d.code === 'AUTH_MISMATCH')).toBe(true);
    }
  });

  it('accepts Schema.Struct directly in Entity(...) identically to field record maps', () => {
    const ItemId = Schema.String.pipe(Schema.brand('ItemId'));
    const ItemFields = Schema.Struct({
      id: ItemId,
      name: Schema.NonEmptyString.pipe(primary),
      price: Schema.Number,
    });
    const ItemA = Entity('Item', ItemFields);
    const ItemB = Entity('Item', ItemFields.fields);
    const irA = compileDomainSync(Model('M1', { entities: [ItemA] }));
    const irB = compileDomainSync(Model('M2', { entities: [ItemB] }));
    expect(irA.entities[0]).toEqual(irB.entities[0]);
  });

  it('applies incremental multi-hunk patches unambiguously and rejects missing or duplicate matches', () => {
    const base = `export const Stage = Schema.Literals(['Lead', 'Won']);\nexport const x = 1;\n`;
    const ok = applyDomainSourcePatch(base, [
      {
        search: "Schema.Literals(['Lead', 'Won'])",
        replace: "Schema.Literals(['Lead', 'Triage', 'Won'])",
      },
      { search: 'const x = 1;', replace: 'const x = 2;' },
    ]);
    expect(ok.ok).toBe(true);
    expect(ok.appliedCount).toBe(2);
    expect(ok.source).toContain("'Triage'");
    expect(ok.source).toContain('const x = 2;');

    const missing = applyDomainSourcePatch(base, [{ search: 'notFound()', replace: 'x()' }]);
    expect(missing.ok).toBe(false);
    expect(missing.errors[0]).toContain('not found');

    const dup = applyDomainSourcePatch('export const a = 1;\nexport const b = 1;\n', [
      { search: '= 1;', replace: '= 2;' },
    ]);
    expect(dup.ok).toBe(false);
    expect(dup.errors[0]).toContain('matched 2 times');
  });

  it('caches TypeScript checking across warm source updates in LanguageService', () => {
    const checker = createCachedDomainTypechecker();
    try {
      const virtualPath = `${process.cwd()}/.__test-virtual-domain__.ts`;
      const bad = checker.checkSource(
        virtualPath,
        "import * as Teable from '@teable/v2-domain/core'; const x: number = 'oops'; export default Teable.Model('V', { entities: [] });"
      );
      expect(bad.length).toBeGreaterThan(0);

      const good = checker.checkSource(
        virtualPath,
        "import * as Teable from '@teable/v2-domain/core'; export default Teable.Model('V', { entities: [] });"
      );
      expect(good).toEqual([]);

      const warmAgain = checker.checkSource(
        virtualPath,
        "import { Schema } from 'effect'; import * as Teable from '@teable/v2-domain/core'; const Item = Teable.Entity('Item', Schema.Struct({ name: Schema.NonEmptyString })); export default Teable.Model('V2', { entities: [Item] });"
      );
      expect(warmAgain).toEqual([]);
    } finally {
      checker.dispose();
    }
  });

  it('composes modular domains with shared entity deduplication, merged seeds, and duplicate-name checks', () => {
    const TeamId = Schema.String.pipe(Schema.brand('TeamId'));
    const IssueId = Schema.String.pipe(Schema.brand('IssueId'));
    const Team = Entity('Team', { id: TeamId, name: Schema.NonEmptyString.pipe(primary) });
    const Issue = Entity('Issue', {
      id: IssueId,
      title: Schema.NonEmptyString.pipe(primary),
      team: TeamId,
    });
    const listIssues = Query.records('listIssues', {
      from: Issue,
      select: (f, e) => [f.title, e.via('team', Team).name],
    });
    const coreMod = Module('Core', {
      entities: [Team],
      seeds: Seed.dataset([Seed.entity(Team, [{ $id: 't1', name: 'Core' }])]),
    });
    const issueMod = Module('Issues', {
      modules: [coreMod],
      entities: [Team, Issue],
      queries: [listIssues],
      seeds: Seed.dataset([Seed.entity(Issue, [{ title: 'Init', team: 't1' }])]),
    });

    const composed = Model('WorkspaceApp', { modules: [coreMod, issueMod] });
    const ir = compileDomainSync(composed);
    expect(ir.modules).toEqual(['Core', 'Issues']);
    expect(ir.entities.map((e) => e.name)).toEqual(['Team', 'Issue']);
    expect(ir.creationOrder).toEqual(['Team', 'Issue']);
    const teamSeeds = composed.seeds ? Reflect.get(composed.seeds, 'Team') : undefined;
    expect(Array.isArray(teamSeeds)).toBe(true);

    const DuplicateTeam = Entity('Team', { id: TeamId, name: Schema.NonEmptyString });
    expect(() =>
      compileDomainSync(
        Model('DupMod', {
          modules: [coreMod, Module('Other', { entities: [DuplicateTeam] })],
        })
      )
    ).toThrow(/Duplicate entity 'Team'/);
  });

  it('compiles Page route/query/action/subscription bindings and rejects invalid page contracts', () => {
    const ItemId = Schema.String.pipe(Schema.brand('ItemId'));
    const Item = Entity('Item', { id: ItemId, name: Schema.NonEmptyString.pipe(primary) });
    const allItems = Query.records('allItems', { from: Item, select: (f) => [f.name] });
    const createItem = Command.create('createItem', { target: Item });
    const itemChanged = Event.domain('itemChanged', Item);
    const syncWf = Workflow.define('SyncItems', {
      on: itemChanged,
      steps: [],
      async: true,
    });

    const okModel = Model('PageApp', {
      entities: [Item],
      queries: [allItems],
      commands: [createItem],
      workflows: [syncWf],
      pages: [
        Page('ItemDetail', {
          route: '/items/:itemId',
          params: Schema.Struct({ itemId: ItemId }),
          queries: { items: allItems },
          actions: { create: createItem },
          subscriptions: {
            live: { on: syncWf, transport: 'sse', invalidates: [allItems] },
          },
        }),
      ],
    });
    const ir = compileDomainSync(okModel);
    expect(ir.pages[0]?.subscriptions[0]).toEqual({
      alias: 'live',
      sourceKind: 'workflow',
      sourceName: 'SyncItems',
      channel: 'workflow:SyncItems',
      transport: 'sse',
      invalidates: ['allItems'],
    });

    const badQuery = Query.records('unregisteredQ', { from: Item, select: (f) => [f.name] });
    const badModel = Model('BadPageApp', {
      entities: [Item],
      queries: [allItems],
      pages: [
        Page('BadPage', {
          route: 'no-slash/:missing',
          queries: { missingQ: badQuery },
          subscriptions: { bad: { on: syncWf, invalidates: ['nope'] } },
        }),
      ],
    });
    try {
      compileDomainSync(badModel);
      expect.unreachable('Expected page diagnostics');
    } catch (err) {
      if (!(err instanceof DomainCompileError)) throw err;
      const codes = err.diagnostics.map((d) => d.code);
      expect(codes).toEqual(
        expect.arrayContaining([
          'INVALID_PAGE_ROUTE',
          'PAGE_ROUTE_PARAM_MISSING',
          'UNKNOWN_PAGE_QUERY',
          'UNKNOWN_PAGE_SUBSCRIPTION_WORKFLOW',
          'UNKNOWN_PAGE_INVALIDATE_QUERY',
        ])
      );
    }
  });

  it('validates cross-file imports cleanly with checkFiles and evicts virtual files', () => {
    const checker = createCachedDomainTypechecker();
    try {
      const dir = `${process.cwd()}/.__test-multi-file__`;
      const modA = `${dir}/shared.ts`;
      const modB = `${dir}/index.ts`;
      const diags = checker.checkFiles([
        {
          filePath: modA,
          sourceText:
            "import { Schema } from 'effect'; import * as Teable from '@teable/v2-domain/core'; export const TaskId = Schema.String.pipe(Schema.brand('TaskId')); export const Task = Teable.Entity('Task', { id: TaskId, title: Schema.NonEmptyString.pipe(Teable.primary) }); export const coreMod = Teable.Module('Core', { entities: [Task] });",
        },
        {
          filePath: modB,
          sourceText:
            "import * as Teable from '@teable/v2-domain/core'; import { coreMod } from './shared'; export default Teable.Model('App', { modules: [coreMod] });",
        },
      ]);
      expect(diags).toEqual([]);

      const badDiags = checker.checkFiles(
        [
          {
            filePath: modB,
            sourceText:
              "import * as Teable from '@teable/v2-domain/core'; import { missingSymbol } from './shared'; export default Teable.Model('App', { modules: [] });",
          },
        ],
        [modB]
      );
      expect(badDiags.length).toBeGreaterThan(0);
      checker.evictFiles([modA, modB]);
    } finally {
      checker.dispose();
    }
  });

  it('supports zero-string .computed() formulas/rollups/lookups, typed p.param, typed Event emit & Story formula eval', async () => {
    const AccountId = Schema.String.pipe(Schema.brand('AccountId'));
    const TxId = Schema.String.pipe(Schema.brand('TxId'));

    const AccountBase = Entity('Account', {
      id: AccountId,
      name: Schema.NonEmptyString.pipe(primary),
      tier: Schema.Literals(['Free', 'Pro']),
    });

    const Transfer = Entity(
      'Transfer',
      {
        id: TxId,
        ref: Schema.NonEmptyString.pipe(primary),
        fromAccount: AccountId,
        toAccount: AccountId,
        amount: Schema.Number,
        status: Schema.Literals(['Pending', 'Settled']),
      },
      { views: (f) => ({ Board: view.kanban(f.status) }) }
    ).computed((f, e) => ({
      fee: fn.if(f.amount.gt(100), f.amount.mul(0.05), 1),
      senderTier: lookup(e.via('fromAccount', AccountBase).tier),
      summaryLabel: expr<string>`CONCATENATE(${f.ref}, ' · ', ${f.status})`,
    }));

    const Account = AccountBase.computed((_f, e) => ({
      outgoingTotal: rollup(e.from(Transfer, 'fromAccount').amount, 'sum'),
      incomingTotal: rollup(e.from(Transfer, 'toAccount').amount, 'sum'),
    }));

    const TransferSettled = Event.domain('TransferSettled', Transfer);
    const listPending = Query.records('listPending', {
      from: Transfer,
      input: Schema.Struct({ minAmount: Schema.optional(Schema.Number) }),
      select: (f, e) => [f.ref, f.fee, e.via('fromAccount', Account).name],
      where: (f, _e, p) => [f.status.eq('Pending'), f.amount.gte(p.minAmount)],
    });
    const settleTransfer = Command.update('settleTransfer', {
      target: Transfer,
      patch: { status: 'Settled' },
      emits: [TransferSettled],
    });

    const typedModel = Model('Ledger', {
      entities: [Account, Transfer],
      queries: [listPending],
      commands: [settleTransfer],
      events: [TransferSettled],
    });

    const ir = compileDomainSync(typedModel);
    const transferIr = ir.entities.find((e) => e.name === 'Transfer')!;
    const feeIr = transferIr.fields.find((f) => f.logicalName === 'fee')!;
    expect(feeIr.formula?.expression).toBe('IF({amount}>100,{amount}*0.05,1)');
    expect(feeIr.formula?.referencedFields).toEqual(['amount']);
    expect(transferIr.fields.find((f) => f.logicalName === 'senderTier')?.lookup).toMatchObject({
      relationField: 'fromAccount',
      targetField: 'tier',
    });
    const acctIr = ir.entities.find((e) => e.name === 'Account')!;
    expect(acctIr.fields.find((f) => f.logicalName === 'outgoingTotal')?.rollup).toMatchObject({
      inverseSourceEntity: 'Transfer',
      inverseLinkField: 'fromAccount',
      targetField: 'amount',
    });
    expect(ir.queries[0]?.where).toContainEqual({
      entity: 'Transfer',
      field: 'amount',
      operator: 'isGreaterEqual',
      paramName: 'minAmount',
      optional: true,
    });

    // Story runner evaluates typed fn.if + f.amount.mul(...) in memory without Postgres
    const runner = createMemoryStoryRunner(typedModel).seed(Transfer, [
      {
        id: 'tx_small',
        ref: 'T-1',
        fromAccount: 'a1',
        toAccount: 'a2',
        amount: 50,
        status: 'Pending',
      },
      {
        id: 'tx_big',
        ref: 'T-2',
        fromAccount: 'a1',
        toAccount: 'a2',
        amount: 200,
        status: 'Pending',
      },
    ]);
    expect(runner.summary().getRecord(Transfer, 'tx_small')?.fee).toBe(1);
    expect(runner.summary().getRecord(Transfer, 'tx_big')?.fee).toBe(10);
    const chained = Transfer.f.amount.mul(2).add(10);
    expect(chained.expression).toBe('({amount}*2)+10');
    expect(chained.evaluate?.({ amount: 50 })).toBe(110);
    await runner.execute(settleTransfer, { id: 'tx_small' });
    expect(runner.summary().getRecord(Transfer, 'tx_small')?.status).toBe('Settled');

    // Compiler rejects raw {field} braces inside Teable.expr`...`
    const RawEntity = Entity('RawBad', {
      name: Schema.NonEmptyString.pipe(primary),
      qty: Schema.Int,
    }).computed(() => ({
      broken: expr`{qty}*2`,
    }));
    expect(() => compileDomainSync(Model('RawFail', { entities: [RawEntity] }))).toThrow(
      /RAW_FORMULA_FIELD_REF/
    );

    // TypeScript compiler rejects typos across formula refs, non-numeric ops, p.param, and e.from
    const checker = createCachedDomainTypechecker();
    try {
      const badSnippets = [
        "const E = Teable.Entity('E', { name: Schema.NonEmptyString.pipe(Teable.primary) }).computed((f) => ({ x: Teable.expr`${f.missing}` }));",
        "const E = Teable.Entity('E', { name: Schema.NonEmptyString.pipe(Teable.primary) }).computed((f) => ({ x: f.name.mul(4) }));",
        "const E = Teable.Entity('E', { name: Schema.NonEmptyString.pipe(Teable.primary) }); const q = Teable.Query.records('q', { from: E, input: Schema.Struct({ ok: Schema.String }), select: (f) => [f.name], where: (f, _e, p) => [f.name.eq(p.badParam)] });",
        "const Child = Teable.Entity('Child', { name: Schema.NonEmptyString.pipe(Teable.primary) }); const Parent = Teable.Entity('Parent', { name: Schema.NonEmptyString.pipe(Teable.primary) }).computed((_f, e) => ({ c: Teable.rollup(e.from(Child, 'badFk').name, 'countall') }));",
      ];
      for (const snippet of badSnippets) {
        const diags = checker.checkSource(
          `${process.cwd()}/.__test-negative__.ts`,
          `import { Schema } from 'effect'; import * as Teable from '@teable/v2-domain/core'; ${snippet}`
        );
        expect(diags.length).toBeGreaterThan(0);
      }
    } finally {
      checker.dispose();
    }
  });

  it('supports zero-plumbing Teable.ref / selfRef / refMany and assembleModel merging downstream computed() without TS7022', () => {
    const Faction = Entity('Faction', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Trait = Entity('Trait', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Character = Entity('Character', {
      name: Schema.NonEmptyString.pipe(primary),
      faction: ref(Faction),
      mentor: Schema.optional(selfRef()),
      traits: refMany(Trait),
    });
    const FactionWithRollups = Faction.computed((_f, e) => ({
      memberCount: rollup(e.from(Character, 'faction').name, 'countall'),
    }));
    const factionRoster = Query.records('factionRoster', {
      from: FactionWithRollups,
      select: (f) => [f.name, f.memberCount],
    });

    const assembled = assembleModel('ZeroPlumb', [
      { Faction, Trait },
      { Character, FactionWithRollups },
      { factionRoster },
    ]);
    const ir = compileDomainSync(assembled);
    expect(ir.entities).toHaveLength(3);
    const facIr = ir.entities.find((e) => e.name === 'Faction')!;
    expect(facIr.fields.some((f) => f.logicalName === 'memberCount' && f.type === 'rollup')).toBe(
      true
    );
    const charIr = ir.entities.find((e) => e.name === 'Character')!;
    expect(charIr.fields.find((f) => f.logicalName === 'faction')?.link?.targetEntity).toBe(
      'Faction'
    );
    expect(charIr.fields.find((f) => f.logicalName === 'mentor')?.link?.targetEntity).toBe(
      'Character'
    );
    expect(charIr.fields.find((f) => f.logicalName === 'traits')?.link).toMatchObject({
      targetEntity: 'Trait',
      relationship: 'manyMany',
    });

    // Two distinct Entity('Faction', ...) definitions must still trigger DUPLICATE_ENTITY
    const DupFaction = Entity('Faction', { title: Schema.NonEmptyString.pipe(primary) });
    expect(() => compileDomainSync(assembleModel('DupApp', [{ Faction }, { DupFaction }]))).toThrow(
      /DUPLICATE_ENTITY/
    );

    // Multi-file TS LanguageService check with zero TS7022 diagnostics
    const checker = createCachedDomainTypechecker();
    const worldPath = `${process.cwd()}/.__zp_world__.ts`;
    const charPath = `${process.cwd()}/.__zp_char__.ts`;
    const queryPath = `${process.cwd()}/.__zp_queries__.ts`;
    try {
      const diags = checker.checkFiles([
        {
          filePath: worldPath,
          sourceText: `
            import { Schema } from 'effect';
            import * as Teable from '@teable/v2-domain/core';
            export const Faction = Teable.Entity('Faction', { name: Schema.NonEmptyString.pipe(Teable.primary) });
            export const Trait = Teable.Entity('Trait', { name: Schema.NonEmptyString.pipe(Teable.primary) });
          `,
        },
        {
          filePath: charPath,
          sourceText: `
            import { Schema } from 'effect';
            import * as Teable from '@teable/v2-domain/core';
            import { Faction, Trait } from './.__zp_world__';
            export const Character = Teable.Entity('Character', {
              name: Schema.NonEmptyString.pipe(Teable.primary),
              faction: Teable.ref(Faction),
              mentor: Schema.optional(Teable.selfRef()),
              traits: Teable.refMany(Trait),
            });
            export const FactionWithRollups = Faction.computed((_f, e) => ({
              memberCount: Teable.rollup(e.from(Character, 'faction').name, 'countall'),
            }));
          `,
        },
        {
          filePath: queryPath,
          sourceText: `
            import * as Teable from '@teable/v2-domain/core';
            import { FactionWithRollups } from './.__zp_char__';
            export const roster = Teable.Query.records('roster', {
              from: FactionWithRollups,
              select: (f) => [f.name, f.memberCount],
            });
          `,
        },
      ]);
      expect(diags).toEqual([]);
    } finally {
      checker.evictFiles([worldPath, charPath, queryPath]);
      checker.dispose();
    }
  });

  it('deduplicates array-wrapped Seed.dataset exports in assembleModel', () => {
    const Tag = Entity('Tag', { name: Schema.NonEmptyString.pipe(primary) });
    const seeds = Seed.dataset([Seed.entity(Tag, [{ name: 'Alpha' }, { name: 'Beta' }])]);
    const model = assembleModel('SeedDedup', [{ Tag, seeds }]);
    const tagSeeds = model.seeds ? Reflect.get(model.seeds, 'Tag') : undefined;
    expect(Array.isArray(tagSeeds) ? tagSeeds : []).toHaveLength(2);
  });

  it('rejects queries referencing more than 4 relations with TOO_MANY_QUERY_RELATIONS', () => {
    const A = Entity('A', { name: Schema.NonEmptyString.pipe(primary) });
    const B = Entity('B', { name: Schema.NonEmptyString.pipe(primary) });
    const C = Entity('C', { name: Schema.NonEmptyString.pipe(primary) });
    const D = Entity('D', { name: Schema.NonEmptyString.pipe(primary) });
    const E = Entity('E', { name: Schema.NonEmptyString.pipe(primary) });
    const Root = Entity('Root', {
      name: Schema.NonEmptyString.pipe(primary),
      a: ref(A),
      b: ref(B),
      c: ref(C),
      d: ref(D),
      e: ref(E),
    });
    const overRel = Query.records('overRel', {
      from: Root,
      select: (f, e) => [
        f.name,
        e.via('a', A).name,
        e.via('b', B).name,
        e.via('c', C).name,
        e.via('d', D).name,
        e.via('e', E).name,
      ],
    });
    expect(() =>
      compileDomainSync(
        Model('OverRelModel', { entities: [A, B, C, D, E, Root], queries: [overRel] })
      )
    ).toThrow(/TOO_MANY_QUERY_RELATIONS/);
  });

  it('supports optional Query.records select, EMPTY_QUERY_SELECT diagnostic, Query.all, .average(), and assembleModel flattening', () => {
    const Company = Entity(
      'Company',
      {
        name: Schema.NonEmptyString.pipe(primary, label('公司名称')),
        industry: Schema.Literals(['SaaS', 'Fintech']),
      },
      { displayName: '客户公司' }
    );
    const DealBase = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机标题')),
      company: ref(Company),
      amount: Schema.Number,
      stage: Schema.Literals(['Lead', 'Won']),
      notes: Schema.optional(Schema.String).pipe(longText, label('备注')),
    });
    const Deal = DealBase.computed((f, e) => ({
      companyIndustry: lookup(e.via('company', Company).industry),
      weighted: fn.if(f.stage.eq('Won'), f.amount, f.amount.mul(0.5)),
    }));
    const CompanyComputed = Company.computed((_f, e) => ({
      dealCount: rollup(e.from(Deal, 'company').title, 'countall'),
      avgDealAmount: rollup(e.from(Deal, 'company').amount, 'average'),
    }));

    const queries = Query.all({ deals: Deal, companies: CompanyComputed }, { limit: 50 });
    const avgQuery = Query.aggregate('dealAverages', {
      from: Deal,
      metrics: (f) => ({ avgAmount: f.amount.average() }),
    });
    const dealOps = Command.crud(Deal);

    const model = assembleModel('ZeroBoilerplate', [
      { Company, Deal, CompanyComputed, queries, avgQuery, dealOps },
    ]);
    const ir = compileDomainSync(model);

    const dealsQueryIr = ir.queries.find((q) => q.name === 'deals')!;
    expect(dealsQueryIr.limit).toBe(50);
    expect(dealsQueryIr.select.map((s) => s.field)).toEqual([
      'title',
      'company',
      'amount',
      'stage',
      'notes',
      'companyIndustry',
      'weighted',
    ]);

    const avgQueryIr = ir.queries.find((q) => q.name === 'dealAverages')!;
    expect(avgQueryIr.aggregates).toEqual([
      { alias: 'avgAmount', func: 'average', field: 'amount' },
    ]);

    expect(ir.commands.map((c) => `${c.name}:${c.kind}`)).toEqual([
      'createDeal:create',
      'updateDeal:update',
      'deleteDeal:delete',
    ]);

    const companyIr = ir.entities.find((e) => e.name === 'Company')!;
    expect(companyIr.displayName).toBe('客户公司');
    expect(companyIr.fields.find((f) => f.logicalName === 'name')?.displayName).toBe('公司名称');
    expect(companyIr.fields.find((f) => f.logicalName === 'industry')?.displayName).toBe(
      'industry'
    );
    expect(
      ir.entities.find((e) => e.name === 'Deal')?.fields.find((f) => f.logicalName === 'notes')
        ?.displayName
    ).toBe('备注');

    const emptySelectQuery = Query.records('brokenEmpty', {
      from: Deal,
      select: (f) => Object.values(f),
    });
    try {
      compileDomainSync(
        Model('EmptySelectModel', { entities: [Company, Deal], queries: [emptySelectQuery] })
      );
      expect.unreachable('Expected EMPTY_QUERY_SELECT');
    } catch (err) {
      expect(err).toBeInstanceOf(DomainCompileError);
      if (!(err instanceof DomainCompileError)) throw err;
      expect(err.diagnostics).toContainEqual({
        code: 'EMPTY_QUERY_SELECT',
        path: 'brokenEmpty',
        message:
          "Query 'brokenEmpty' select() returned 0 fields (avoid Object.values(f) on a Proxy; omit select to include all fields or return [f.field1, ...])",
      });
    }
  });

  it('supports Command.delete/remove, Command.crud(opts.prefix), doesNotContain, and story execution', async () => {
    const Tag = Entity('Tag', { name: Schema.NonEmptyString.pipe(primary) });
    const Item = Entity('Item', {
      title: Schema.NonEmptyString.pipe(primary),
      tag: ref(Tag),
      status: Schema.Literals(['Draft', 'Locked']),
      notes: Schema.optional(Schema.String),
      score: Schema.Number.pipe(formula('IF({title}, 1, 0)')),
    });

    const ItemIdSchema = Schema.String.pipe(Schema.brand('ItemId'));
    class LockedItemError extends Schema.TaggedError<LockedItemError>()('LockedItemError', {
      id: ItemIdSchema,
    }) {}

    expect(Command.remove).toBe(Command.delete);
    const deleteItem = Command.remove('removeItem', {
      target: Item,
      guard: (f) => [f.status.neq('Locked'), f.title.doesNotContain('PROTECTED')],
      rejects: [LockedItemError],
    });
    const prefixedCrud = Command.crud(Item, { prefix: 'admin' });
    expect(prefixedCrud.create.name).toBe('adminCreateItem');
    expect(prefixedCrud.update.name).toBe('adminUpdateItem');
    expect(prefixedCrud.delete.name).toBe('adminDeleteItem');

    const ir = compileDomainSync(
      Model('CrudModel', {
        entities: [Tag, Item],
        commands: [deleteItem, prefixedCrud.create, prefixedCrud.update, prefixedCrud.delete],
      })
    );
    const createIr = ir.commands.find((c) => c.name === 'adminCreateItem')!;
    expect(createIr.inputFields?.map((f) => f.name)).toEqual(['title', 'tag', 'status', 'notes']);
    const updateIr = ir.commands.find((c) => c.name === 'adminUpdateItem')!;
    expect(updateIr.inputFields?.find((f) => f.name === 'id')?.optional).toBe(false);
    expect(updateIr.inputFields?.find((f) => f.name === 'title')?.optional).toBe(true);
    const delIr = ir.commands.find((c) => c.name === 'removeItem')!;
    expect(delIr.kind).toBe('delete');
    expect(delIr.inputFields).toEqual([
      { name: 'id', type: 'string', optional: false, idBrand: 'ItemId' },
    ]);

    const story = createMemoryStoryRunner(
      Model('CrudStory', {
        entities: [Tag, Item],
        commands: [deleteItem, prefixedCrud.create, prefixedCrud.update, prefixedCrud.delete],
      })
    );
    const created = await story.execute(prefixedCrud.create, {
      id: 'itm_1',
      title: 'Initial',
      tag: 't1',
      status: 'Draft',
    });
    expect(created.ok).toBe(true);

    const updated = await story.execute(prefixedCrud.update, {
      id: 'itm_1',
      title: 'PROTECTED item',
    });
    expect(updated.ok).toBe(true);
    expect(story.summary().getRecord(Item, 'itm_1')?.title).toBe('PROTECTED item');

    const blocked = await story.execute(deleteItem, { id: 'itm_1' });
    expect(blocked.ok).toBe(false);
    expect(blocked.errorTag).toBe('LockedItemError');

    const deleted = await story.execute(prefixedCrud.delete, { id: 'itm_1' });
    expect(deleted.ok).toBe(true);
    expect(story.summary().getRecord(Item, 'itm_1')).toBeUndefined();

    const missing = await story.execute(prefixedCrud.delete, { id: 'itm_1' });
    expect(missing.ok).toBe(false);
    expect(missing.errorTag).toBe('NotFound');
  });

  it('normalizes optional query predicates across p.param, eqParam, and doesNotContain', () => {
    const OptDealStage = Schema.Literals(['Lead', 'Won']);
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      stage: OptDealStage,
      amount: Schema.Number,
    });
    const searchDeals = Query.records('searchDeals', {
      from: Deal,
      input: Schema.Struct({
        stage: Schema.optional(OptDealStage),
        minAmount: Schema.optional(Schema.Number),
        excludeText: Schema.optional(Schema.String),
        unusedParam: Schema.optional(Schema.String),
      }),
      where: (f, _e, p) => [
        f.stage.eq(p.stage),
        f.amount.gteParam('minAmount'),
        f.title.doesNotContain(p.excludeText),
      ],
    });
    const ir = compileDomainSync(
      Model('OptParamsModel', { entities: [Deal], queries: [searchDeals] })
    );
    expect(ir.queries[0]?.where).toEqual([
      { entity: 'Deal', field: 'stage', operator: 'is', paramName: 'stage', optional: true },
      {
        entity: 'Deal',
        field: 'amount',
        operator: 'isGreaterEqual',
        paramName: 'minAmount',
        optional: true,
      },
      {
        entity: 'Deal',
        field: 'title',
        operator: 'doesNotContain',
        paramName: 'excludeText',
        optional: true,
      },
    ]);

    const manifest = emitDataQueryManifest(ir, {
      modelName: 'OptParamsModel',
      entities: {
        Deal: {
          tableId: 'tblDeal000000000001',
          primaryFieldId: 'fldTitle00000000001',
          writeMode: 'open',
          fields: {
            title: 'fldTitle00000000001',
            stage: 'fldStage00000000001',
            amount: 'fldAmount0000000001',
          },
          fieldMeta: {},
          views: {},
        },
      },
      queries: { searchDeals: 'searchDeals' },
      workflows: {},
      routines: {},
    });
    const def = manifest.definitions.searchDeals;
    expect(def).toBeDefined();
    const defParams = def ? Reflect.get(def, 'parameters') : undefined;
    expect(
      typeof defParams === 'object' && defParams !== null ? Object.keys(defParams) : []
    ).toEqual(['stage', 'minAmount', 'excludeText']);
    const defFilter = def ? Reflect.get(def, 'filter') : undefined;
    const defFilterItems =
      typeof defFilter === 'object' && defFilter !== null
        ? Reflect.get(defFilter, 'items')
        : undefined;
    expect(
      Array.isArray(defFilterItems) &&
        defFilterItems.every(
          (item) =>
            typeof item === 'object' && item !== null && Reflect.get(item, 'optional') === true
        )
    ).toBe(true);
  });

  it('lints unsupported formula functions offline and infers computed field value types', () => {
    const Parent = Entity('Parent', {
      name: Schema.NonEmptyString.pipe(primary),
      budget: Schema.Number,
      dueDate: Schema.DateFromString,
      done: Schema.Boolean,
    });
    const ChildBase = Entity('Child', {
      title: Schema.NonEmptyString.pipe(primary),
      parent: ref(Parent),
      hours: Schema.Number,
      loggedAt: Schema.DateFromString,
      active: Schema.Boolean,
    });
    const Child = ChildBase.computed((f, e) => ({
      parentBudget: lookup(e.via('parent', Parent).budget),
      parentDue: lookup(e.via('parent', Parent).dueDate),
      parentName: lookup(e.via('parent', Parent).name),
      weighted: fn.if(f.active.eq(true), f.hours.mul(2), 0),
      doubled: f.hours.add(10),
      isHeavy: fn.and(f.active.eq(true), f.hours.gte(8)),
      strLabel: expr`CONCATENATE(${f.title}, ' - ', UPPER(${f.title}))`,
      daysAgo: expr`DATETIME_DIFF(NOW(), ${f.loggedAt}, 'day')`,
      ifStr: expr`IF(${f.active}, 'Yes', 'No')`,
      validKitchenSink: expr`IF(AND(OR(${f.active}, NOT(${f.active})), COUNTA(${f.title})>0, COUNTALL(${f.title})>0, IS_BEFORE(${f.loggedAt}, DATE_ADD(NOW(), 1, 'day')), IS_AFTER(${f.loggedAt}, NOW())), SWITCH(LOWER(SUBSTITUTE(${f.title}, 'a', 'b')), 'x', ROUND(ABS(SUM(${f.hours}, AVERAGE(${f.hours}), MIN(${f.hours}), MAX(${f.hours}), VALUE('1'), LEN(FIND('x', ${f.title}) & ''))), 0), BLANK()), BLANK())`,
    }));
    const ParentWithRollups = Parent.computed((_f, e) => ({
      totalHours: rollup(e.from(Child, 'parent').hours, 'sum'),
      childCount: rollup(e.from(Child, 'parent').title, 'countall'),
      latestLog: rollup(e.from(Child, 'parent').loggedAt, 'max'),
      childTitles: lookup(e.from(Child, 'parent').title),
      childHoursList: lookup(e.from(Child, 'parent').hours),
    }));

    const ir = compileDomainSync(Model('ComputedTypes', { entities: [ParentWithRollups, Child] }));
    const childIr = ir.entities.find((e) => e.name === 'Child')!;
    const parentIr = ir.entities.find((e) => e.name === 'Parent')!;
    const getInferred = (ent: typeof childIr, name: string) =>
      ent.fields.find((f) => f.logicalName === name)?.inferredValueType;

    expect(getInferred(childIr, 'parentBudget')).toBe('number');
    expect(getInferred(childIr, 'parentDue')).toBe('date');
    expect(getInferred(childIr, 'parentName')).toBe('string');
    expect(getInferred(childIr, 'weighted')).toBe('number');
    expect(getInferred(childIr, 'doubled')).toBe('number');
    expect(getInferred(childIr, 'isHeavy')).toBe('boolean');
    expect(getInferred(childIr, 'strLabel')).toBe('string');
    expect(getInferred(childIr, 'daysAgo')).toBe('number');
    expect(getInferred(childIr, 'ifStr')).toBe('string');
    expect(getInferred(parentIr, 'totalHours')).toBe('number');
    expect(getInferred(parentIr, 'childCount')).toBe('number');
    expect(getInferred(parentIr, 'latestLog')).toBe('date');
    expect(getInferred(parentIr, 'childTitles')).toBe('string[]');
    expect(getInferred(parentIr, 'childHoursList')).toBe('number[]');

    const BadFormulas = Entity('BadFormulas', {
      title: Schema.NonEmptyString.pipe(primary),
      notes: Schema.optional(Schema.String),
    }).computed((f) => ({
      badEmpty: expr`IF(IS_EMPTY(${f.notes}), 'none', ${f.notes})`,
      badCoalesce: expr`COALESCE(${f.notes}, 'fallback')`,
      quotedSafe: expr`IF(${f.title} = 'IS_EMPTY(x)', 'ok', 'no')`,
    }));

    try {
      compileDomainSync(Model('BadFormulaModel', { entities: [BadFormulas] }));
      expect.unreachable('Expected UNSUPPORTED_FORMULA_FUNCTION');
    } catch (err) {
      if (!(err instanceof DomainCompileError)) throw err;
      const diags = err.diagnostics.filter((d) => d.code === 'UNSUPPORTED_FORMULA_FUNCTION');
      expect(diags).toHaveLength(2);
      expect(
        diags.some((d) => d.path === 'BadFormulas.badEmpty' && d.message.includes('COUNTA'))
      ).toBe(true);
      expect(
        diags.some((d) => d.path === 'BadFormulas.badCoalesce' && d.message.includes('IF('))
      ).toBe(true);
    }
  });

  it('rejects incompatible or invalid rollups and infers multi-layer v2-core computed chains', () => {
    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary),
      stage: Schema.Literals(['Lead', 'Won']),
    });
    const Entry = Entity('Entry', {
      title: Schema.NonEmptyString.pipe(primary),
      account: ref(Account),
      amount: Schema.Number,
      score: Schema.Number.pipe(rating(5)),
    })
      .computed((f, e) => ({
        accountStage: lookup(e.via('account', Account).stage),
        doubledScore: f.score.mul(2),
      }))
      .computed((f) => ({
        flagged: fn.if(f.doubledScore.gt(6), f.title, 'low'),
      }));
    const AccountAgg = Account.computed((_f, e) => ({
      totalDoubledScore: rollup(e.from(Entry, 'account').doubledScore, 'sum'),
      uniqueAmounts: rollup(e.from(Entry, 'account').amount, 'array_unique({values})'),
      joinedFlags: rollup(e.from(Entry, 'account').flagged, 'array_join({values})'),
      entryAmounts: lookup(e.from(Entry, 'account').amount),
      entryTitles: lookup(e.from(Entry, 'account').title),
    }))
      .computed((f) => ({
        bonusPool: f.totalDoubledScore.add(100),
      }))
      .computed((f) => ({
        isLargePool: expr`${f.bonusPool} > 1000`,
      }));

    const ir = compileDomainSync(Model('MultiLayerV2Core', { entities: [AccountAgg, Entry] }));
    const entryIr = ir.entities.find((e) => e.name === 'Entry')!;
    const accountIr = ir.entities.find((e) => e.name === 'Account')!;
    const inferred = (ent: typeof entryIr, field: string) =>
      ent.fields.find((f) => f.logicalName === field)?.inferredValueType;

    expect(inferred(entryIr, 'accountStage')).toBe('string');
    expect(inferred(entryIr, 'doubledScore')).toBe('number');
    expect(inferred(entryIr, 'flagged')).toBe('string');
    expect(inferred(accountIr, 'totalDoubledScore')).toBe('number');
    expect(inferred(accountIr, 'uniqueAmounts')).toBe('number[]');
    expect(inferred(accountIr, 'joinedFlags')).toBe('string');
    expect(inferred(accountIr, 'entryAmounts')).toBe('number[]');
    expect(inferred(accountIr, 'entryTitles')).toBe('string[]');
    expect(inferred(accountIr, 'bonusPool')).toBe('number');
    expect(inferred(accountIr, 'isLargePool')).toBe('boolean');

    expect(validateDomainTablesWithV2Core(ir)).toEqual([]);

    const Owner = Entity('Owner', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const LinkedItem = Entity('LinkedItem', {
      title: Schema.NonEmptyString.pipe(primary),
      owner: ref(Owner),
      category: Schema.Literals(['A', 'B']),
    });
    const BadRollupOwner = Owner.computed((_f, e) => ({
      badSumSelect: rollup(e.from(LinkedItem, 'owner').category, 'sum'),
      badAvgText: rollup(e.from(LinkedItem, 'owner').title, 'average'),
      // @ts-expect-error: 'median' is rejected by RollupExpressionInput
      badExpr: rollup(e.from(LinkedItem, 'owner').title, 'median'),
    }));

    try {
      compileDomainSync(Model('BadRollupModel', { entities: [BadRollupOwner, LinkedItem] }));
      expect.unreachable('Expected rollup diagnostics');
    } catch (err) {
      if (!(err instanceof DomainCompileError)) throw err;
      const diags = err.diagnostics;
      expect(
        diags.some(
          (d) =>
            d.code === 'INCOMPATIBLE_ROLLUP_FIELD_TYPE' &&
            d.path === 'Owner.badSumSelect' &&
            d.message.includes('sum({values})')
        )
      ).toBe(true);
      expect(
        diags.some(
          (d) => d.code === 'INCOMPATIBLE_ROLLUP_FIELD_TYPE' && d.path === 'Owner.badAvgText'
        )
      ).toBe(true);
      expect(
        diags.some((d) => d.code === 'INVALID_ROLLUP_EXPRESSION' && d.path === 'Owner.badExpr')
      ).toBe(true);
    }

    const BadCaseRollupOwner = Owner.computed((_f, e) => ({
      // @ts-expect-error: uppercase 'SUM' is rejected by RollupExpressionInput
      badUppercaseSum: rollup(e.from(LinkedItem, 'owner').title, 'SUM'),
    }));

    try {
      compileDomainSync(
        Model('BadCaseRollupModel', { entities: [BadCaseRollupOwner, LinkedItem] })
      );
      expect.unreachable('Expected INVALID_ROLLUP_EXPRESSION for uppercase SUM');
    } catch (err) {
      if (!(err instanceof DomainCompileError)) throw err;
      expect(
        err.diagnostics.some(
          (d) => d.code === 'INVALID_ROLLUP_EXPRESSION' && d.path === 'Owner.badUppercaseSum'
        )
      ).toBe(true);
    }
  });

  it('validates compiled IR tables against v2-core CreateTablesCommand schema offline', () => {
    const BadRating = Entity('BadRating', {
      name: Schema.NonEmptyString.pipe(primary),
      stars: Schema.Number.pipe(rating(99)),
    });
    const badRatingIr = compileDomainSync(Model('BadRatingModel', { entities: [BadRating] }));
    const diags = validateDomainTablesWithV2Core(badRatingIr);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.code).toBe('INVALID_V2_TABLE_SCHEMA');
    expect(diags[0]?.path).toBe('BadRatingModel');

    const EmptyDisplayName = Entity(
      'BlankName',
      {
        name: Schema.NonEmptyString.pipe(primary),
      },
      { displayName: '   ' }
    );
    const blankNameIr = compileDomainSync(
      Model('BlankNameModel', { entities: [EmptyDisplayName] })
    );
    const blankDiags = validateDomainTablesWithV2Core(blankNameIr);
    expect(blankDiags).toHaveLength(1);
    expect(blankDiags[0]?.code).toBe('INVALID_V2_TABLE_SCHEMA');
  });

  it('compiles Effect v4 select, brands, NonEmptyString, Int, DateFromString, and validates v4 typecheck', () => {
    const TaskId = Schema.String.pipe(Schema.brand('TaskId'));
    const TagId = Schema.String.pipe(Schema.brand('TagId'));

    const Tag = Entity('Tag', {
      id: TagId,
      name: Schema.NonEmptyString.pipe(primary),
    });

    const Task = Entity('Task', {
      id: TaskId,
      title: Schema.NonEmptyString.pipe(primary, label('Task Title')),
      status: select(['Todo', 'Doing', 'Done']),
      labels: Schema.optional(Schema.Array(remoteSelect(['Bug', 'Feature']))),
      estimate: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
      dueDate: Schema.DateFromString,
      optionalDueDate: Schema.optional(Schema.DateFromString),
      parentTask: Schema.optional(TaskId).pipe(linkOptions({ inverseName: 'subTasks' })),
      tags: Schema.optional(Schema.Array(TagId)).pipe(linkOptions({ inverseName: 'tasks' })),
    });

    const ir = compileDomainSync(Model('Effect4Model', { entities: [Tag, Task] }));
    const taskIr = ir.entities.find((e) => e.name === 'Task')!;

    expect(taskIr.primaryFieldName).toBe('title');
    expect(taskIr.fields.find((f) => f.logicalName === 'id')).toBeUndefined();
    expect(taskIr.fields.find((f) => f.logicalName === 'title')).toMatchObject({
      type: 'singleLineText',
      notNull: true,
      isPrimary: true,
      displayName: 'Task Title',
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'status')).toMatchObject({
      type: 'singleSelect',
      choices: ['Todo', 'Doing', 'Done'],
      notNull: true,
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'labels')).toMatchObject({
      type: 'multipleSelect',
      choices: ['Bug', 'Feature'],
      optional: true,
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'estimate')).toMatchObject({
      type: 'number',
      precision: 0,
      notNull: true,
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'dueDate')).toMatchObject({
      type: 'date',
      optional: false,
      notNull: true,
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'optionalDueDate')).toMatchObject({
      type: 'date',
      optional: true,
      notNull: false,
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'parentTask')).toMatchObject({
      type: 'link',
      optional: true,
      link: {
        brandName: 'TaskId',
        targetEntity: 'Task',
        relationship: 'manyOne',
        inverseName: 'subTasks',
      },
    });
    expect(taskIr.fields.find((f) => f.logicalName === 'tags')).toMatchObject({
      type: 'link',
      optional: true,
      link: {
        brandName: 'TagId',
        targetEntity: 'Tag',
        relationship: 'manyMany',
        inverseName: 'tasks',
      },
    });

    const checker = createCachedDomainTypechecker();
    try {
      const diags = checker.checkSource(
        `${process.cwd()}/.__effect4-check__.ts`,
        `
          import { Effect, Schema } from 'effect';
          import * as Teable from '@teable/v2-domain/core';
          const TaskId = Schema.String.pipe(Schema.brand('TaskId'));
          const Task = Teable.Entity('Task', {
            id: TaskId,
            title: Schema.NonEmptyString.pipe(Teable.primary),
            status: Teable.select(['Open', 'Closed']),
            points: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
            due: Schema.DateFromString,
          });
          class ClosedErr extends Schema.TaggedError<ClosedErr>()('ClosedErr', { id: TaskId }) {}
          const closeTask = Teable.Command.update('closeTask', {
            target: Task,
            rejects: [ClosedErr],
            patch: { status: 'Closed' },
          });
          export default Teable.Model('Effect4Check', { entities: [Task], commands: [closeTask] });
        `
      );
      expect(diags).toEqual([]);
    } finally {
      checker.dispose();
    }
  });

  it('allows string and Date values in ctx.patch, ctx.patchRecord, and ctx.insert for Schema.DateFromString fields', () => {
    const checker = createCachedDomainTypechecker();
    try {
      const diags = checker.checkSource(
        `${process.cwd()}/.__date-patch-check__.ts`,
        `
          import { Effect, Schema } from 'effect';
          import * as Teable from '@teable/v2-domain/core';
          const TaskId = Schema.String.pipe(Schema.brand('TaskId'));
          const TaskWithDate = Teable.Entity('TaskWithDate', {
            id: TaskId,
            title: Schema.NonEmptyString.pipe(Teable.primary),
            dueDate: Schema.DateFromString,
            optionalDueDate: Schema.optional(Schema.DateFromString),
          });
          export const scheduleWithString = Teable.Command.custom('scheduleWithString', {
            target: TaskWithDate,
            input: Schema.Struct({ id: TaskId }),
            decide: (ctx, input) =>
              Effect.gen(function* () {
                const now = yield* ctx.now();
                yield* ctx.patch(TaskWithDate, input.id, { dueDate: '2026-12-01' });
                yield* ctx.patchRecord(TaskWithDate, input.id, { optionalDueDate: '2026-12-02' });
                yield* ctx.patch(TaskWithDate, input.id, { dueDate: now });
                yield* ctx.insert(TaskWithDate, { title: 'New', dueDate: '2026-12-03' });
                yield* ctx.insert(TaskWithDate, { title: 'New2', dueDate: now });
              }),
          });
          export default Teable.Model('DatePatchCheck', {
            entities: [TaskWithDate],
            commands: [scheduleWithString],
          });
        `
      );
      expect(diags).toEqual([]);
    } finally {
      checker.dispose();
    }
  });

  it('compiles v4 Query.aggregate with metric-local where, relation aggregates, relation groupBy, limit, and rejects invalid metric filters', () => {
    const Company = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary),
      tier: select(['SMB', 'Enterprise']),
      score: Schema.Number,
    });
    const Owner = Entity('Owner', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      company: ref(Company),
      owner: ref(Owner),
      amount: Schema.Number,
      stage: select(['Open', 'Won', 'Lost']),
    });

    const dealKpis = Query.aggregate('dealKpis', {
      from: Deal,
      input: Schema.Struct({
        minWon: Schema.optional(Schema.Number),
      }),
      where: (f) => [f.amount.gte(0)],
      groupBy: (_f, e) => [
        e.via('company', Company).tier,
        { ref: e.via('company', Company).name, alias: 'companyName' },
      ],
      metrics: (f, e, p) => {
        const companyRel = e.via('company', Company);
        return {
          totalDeals: count(),
          wonDeals: count({ where: [f.stage.eq('Won')] }),
          activePipeline: f.amount.sum({
            where: [f.stage.neq('Won'), f.stage.neq('Lost')],
          }),
          bigWonAmount: f.amount.sum({
            where: [f.stage.eq('Won'), f.amount.gte(p.minWon)],
          }),
          companyCount: companyRel.name.count(),
          entCompanyScore: companyRel.score.sum({
            where: [companyRel.tier.eq('Enterprise')],
          }),
          altCompanyScore: companyRel.score.avg({
            where: [Company.f.tier.eq('SMB')],
          }),
        };
      },
      limit: 25,
    });

    const relGroupOnly = Query.aggregate('dealsByOwner', {
      from: Deal,
      groupBy: (_f, e) => [e.via('owner', Owner).name],
      metrics: () => ({ dealCount: count() }),
    });

    const ir = compileDomainSync(
      Model('CompositeAgg', {
        entities: [Company, Owner, Deal],
        queries: [dealKpis, relGroupOnly],
      })
    );

    expect(validateDomainDataQueries(ir)).toEqual([]);

    const kpiIr = ir.queries.find((q) => q.name === 'dealKpis')!;
    expect(kpiIr.limit).toBe(25);
    expect(kpiIr.groupBy).toEqual([
      { field: 'tier', alias: 'company_tier', relation: 'company', entity: 'Company' },
      { field: 'name', alias: 'companyName', relation: 'company', entity: 'Company' },
    ]);
    const bigWon = kpiIr.aggregates.find((a) => a.alias === 'bigWonAmount')!;
    expect(bigWon.filter).toEqual([
      { entity: 'Deal', field: 'stage', operator: 'is', value: 'Won' },
      {
        entity: 'Deal',
        field: 'amount',
        operator: 'isGreaterEqual',
        paramName: 'minWon',
        optional: true,
      },
    ]);

    const bindings: DomainBindings = {
      modelName: 'CompositeAgg',
      entities: {
        Company: {
          tableId: 'tblCompany000000001',
          primaryFieldId: 'fldCompName00000001',
          writeMode: 'open',
          fields: {
            name: 'fldCompName00000001',
            tier: 'fldCompTier00000001',
            score: 'fldCompScore0000001',
          },
          fieldMeta: {},
          views: {},
        },
        Owner: {
          tableId: 'tblOwner00000000001',
          primaryFieldId: 'fldOwnName000000001',
          writeMode: 'open',
          fields: { name: 'fldOwnName000000001' },
          fieldMeta: {},
          views: {},
        },
        Deal: {
          tableId: 'tblDeal000000000001',
          primaryFieldId: 'fldDealTitle0000001',
          writeMode: 'open',
          fields: {
            title: 'fldDealTitle0000001',
            company: 'fldDealComp00000001',
            owner: 'fldDealOwn000000001',
            amount: 'fldDealAmt000000001',
            stage: 'fldDealStage0000001',
          },
          fieldMeta: {},
          views: {},
        },
      },
      queries: { dealKpis: 'dealKpis', dealsByOwner: 'dealsByOwner' },
      workflows: {},
      routines: {},
    };

    const manifest = emitDataQueryManifest(ir, bindings);
    const kpiDef = manifest.definitions.dealKpis;
    if (!kpiDef || kpiDef.kind !== 'aggregate') {
      throw new Error('Expected aggregate definition for dealKpis');
    }
    const kpiParams = Reflect.get(kpiDef, 'parameters');
    const kpiRelations = Reflect.get(kpiDef, 'relations');
    const kpiAggregatesRaw = Reflect.get(kpiDef, 'aggregates');
    const kpiAggregates = Array.isArray(kpiAggregatesRaw) ? kpiAggregatesRaw : [];
    const findAgg = (alias: string): unknown =>
      kpiAggregates.find(
        (item) => typeof item === 'object' && item !== null && Reflect.get(item, 'alias') === alias
      );
    expect(kpiDef.version).toBe(4);
    expect(kpiDef.kind).toBe('aggregate');
    expect(Reflect.get(kpiDef, 'page')).toEqual({ limit: 25 });
    expect(
      typeof kpiParams === 'object' && kpiParams !== null ? Object.keys(kpiParams) : []
    ).toEqual(['minWon']);
    expect(
      typeof kpiRelations === 'object' && kpiRelations !== null ? Object.keys(kpiRelations) : []
    ).toEqual(['company']);
    expect(Reflect.get(kpiDef, 'groupBy')).toEqual([
      { source: 'company', fieldId: 'fldCompTier00000001', alias: 'company_tier' },
      { source: 'company', fieldId: 'fldCompName00000001', alias: 'companyName' },
    ]);
    expect(findAgg('wonDeals')).toMatchObject({
      filter: {
        fieldId: 'fldDealStage0000001',
        operator: 'is',
        value: 'Won',
      },
    });
    expect(findAgg('activePipeline')).toMatchObject({
      filter: {
        conjunction: 'and',
        items: [
          { fieldId: 'fldDealStage0000001', operator: 'isNot', value: 'Won' },
          { fieldId: 'fldDealStage0000001', operator: 'isNot', value: 'Lost' },
        ],
      },
    });
    expect(findAgg('companyCount')).toEqual({
      source: 'company',
      statisticFunc: 'count',
      alias: 'companyCount',
    });
    expect(findAgg('entCompanyScore')).toEqual({
      source: 'company',
      fieldId: 'fldCompScore0000001',
      statisticFunc: 'sum',
      alias: 'entCompanyScore',
      filter: { fieldId: 'fldCompTier00000001', operator: 'is', value: 'Enterprise' },
    });

    const relGroupDef = manifest.definitions.dealsByOwner;
    expect(relGroupDef?.version).toBe(2);

    const badNestedRelQuery = Query.aggregate('badNestedMetricFilter', {
      from: Deal,
      metrics: (f, e) => ({
        badRootRel: f.amount.sum({ where: [e.via('company', Company).tier.eq('Enterprise')] }),
        badCrossRel: e.via('company', Company).score.sum({
          where: [e.via('owner', Owner).name.eq('Alice')],
        }),
        badEntityPred: e.via('company', Company).score.sum({
          where: [f.stage.eq('Won')],
        }),
      }),
    });
    try {
      compileDomainSync(
        Model('BadMetricFilter', { entities: [Company, Owner, Deal], queries: [badNestedRelQuery] })
      );
      expect.unreachable('Expected INVALID_METRIC_FILTER');
    } catch (err) {
      expect(err).toBeInstanceOf(DomainCompileError);
      if (!(err instanceof DomainCompileError)) throw err;
      const metricDiags = err.diagnostics.filter((d) => d.code === 'INVALID_METRIC_FILTER');
      expect(metricDiags).toHaveLength(3);
    }
  });

  it('supports .label() and .pipe(label(...)) on computed formula/lookup/rollup fields and compiles displayName', () => {
    const Company = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary, label('公司名称')),
    });
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机标题')),
      amount: Schema.Number.pipe(label('金额')),
      cost: Schema.Number.pipe(label('成本')),
      company: ref(Company, { relationship: 'manyOne' }),
    }).computed((f, e) => ({
      grossMargin: fn.round(f.amount.sub(f.cost), 2).pipe(label('净毛利')),
      unitDiff: expr`${f.amount} - ${f.cost}`.pipe(label('毛利差额')),
      companyTitle: lookup(e.via('company', Company).name).label('客户公司名'),
      rawMargin: f.amount.sub(f.cost),
    }));
    const CompanyWithRollup = Company.computed((_f, e) => ({
      dealRevenue: rollup(e.from(Deal, 'company').amount, 'sum').pipe(label('营收总额')),
    }));

    const ir = compileDomainSync(Model('ComputedLabels', { entities: [CompanyWithRollup, Deal] }));
    const dealIr = ir.entities.find((item) => item.name === 'Deal')!;
    const companyIr = ir.entities.find((item) => item.name === 'Company')!;

    expect(dealIr.fields.find((f) => f.logicalName === 'grossMargin')?.displayName).toBe('净毛利');
    expect(dealIr.fields.find((f) => f.logicalName === 'unitDiff')?.displayName).toBe('毛利差额');
    expect(dealIr.fields.find((f) => f.logicalName === 'companyTitle')?.displayName).toBe(
      '客户公司名'
    );
    expect(dealIr.fields.find((f) => f.logicalName === 'rawMargin')?.displayName).toBe('rawMargin');
    expect(companyIr.fields.find((f) => f.logicalName === 'dealRevenue')?.displayName).toBe(
      '营收总额'
    );

    const labelled = fn.round(Deal.f.amount.mul(1), 2).pipe(label('测试'));
    expect(labelled.displayName).toBe('测试');
    expect(labelled.evaluate?.({ amount: 12.345 })).toBe(12.35);
    expect(expr`${Deal.f.amount}`.pipe(label('表达式')).displayName).toBe('表达式');
  });

  it('planDomainChanges detects removed entity and removed fields with structured delete details', () => {
    const Company = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Campaign = Entity('Campaign', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const DealV1 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      amount: Schema.Number,
      company: ref(Company, { relationship: 'manyOne' }),
      campaign: ref(Campaign, { relationship: 'manyOne' }),
    }).computed((f) => ({
      margin: f.amount.mul(0.2).pipe(label('提成')),
    }));
    const v1Ir = compileDomainSync(
      Model('EvolutionCheck', { entities: [Company, Campaign, DealV1] })
    );

    const DealV2 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      amount: Schema.Number,
      company: ref(Company, { relationship: 'manyOne' }),
    });
    const v2Ir = compileDomainSync(Model('EvolutionCheck', { entities: [Company, DealV2] }));

    const prevBindings: DomainBindings = {
      modelName: 'EvolutionCheck',
      entities: Object.fromEntries(
        v1Ir.entities.map((e, idx) => [
          e.name,
          {
            tableId: `tbl${e.name}${idx}`,
            primaryFieldId: `fldPrim${idx}`,
            writeMode: 'open',
            fields: Object.fromEntries(
              e.fields.map((f, fIdx) => [f.logicalName, `fld${idx}_${fIdx}`])
            ),
            fieldMeta: Object.fromEntries(
              e.fields.map((f) => [
                f.logicalName,
                {
                  type: f.type,
                  ...(f.formula ? { formulaExpression: f.formula.expression } : {}),
                },
              ])
            ),
            views: {},
          },
        ])
      ),
      queries: {},
      workflows: {},
      routines: {},
    };

    const plan = planDomainChanges(v2Ir, prevBindings);
    expect(plan.hasBreaking).toBe(true);

    const removedEntityItem = plan.items.find(
      (i) => i.action === 'breaking' && i.target === 'Campaign'
    );
    expect(removedEntityItem).toEqual({
      level: 'L2',
      action: 'breaking',
      target: 'Campaign',
      entityName: 'Campaign',
      summary: "Entity 'Campaign' removed from domain model (breaking check)",
      detail: { kind: 'deleteEntity' },
    });

    const removedMarginItem = plan.items.find(
      (i) => i.action === 'breaking' && i.target === 'Deal.margin'
    );
    expect(removedMarginItem).toEqual({
      level: 'L2',
      action: 'breaking',
      target: 'Deal.margin',
      entityName: 'Deal',
      fieldName: 'margin',
      summary: "Field 'margin' removed from domain model (breaking check)",
      detail: { kind: 'deleteField', fieldType: 'formula' },
    });

    const removedCampaignLinkItem = plan.items.find(
      (i) => i.action === 'breaking' && i.target === 'Deal.campaign'
    );
    expect(removedCampaignLinkItem?.detail).toEqual({ kind: 'deleteField', fieldType: 'link' });
  });

  it('planDomainChanges supports convergent liveSnapshots diff, RemovalPolicy retain, displayName/rollupExpression/select/type details, and blocks L3 conflicts', () => {
    const Archive = Entity(
      'Archive',
      { title: Schema.NonEmptyString.pipe(primary, label('归档标题')) },
      { removalPolicy: 'retain' }
    );
    const Parent = Entity('Parent', { name: Schema.NonEmptyString.pipe(primary) });
    const Child = Entity('Child', {
      title: Schema.NonEmptyString.pipe(primary, label('旧标题')),
      status: Schema.Literals(['Open', 'Closed', 'Archived']).pipe(label('状态')),
      code: Schema.String,
      amount: Schema.Number,
      parent: ref(Parent, { relationship: 'manyOne' }),
      dropMe: Schema.optional(Schema.String),
    });
    const ParentWithRollup = Parent.computed((_f, e) => ({
      totalAmt: rollup(e.from(Child, 'parent').amount, 'sum').label('总金额'),
    }));
    const ir1 = compileDomainSync(
      Model('ConvergentCore', { entities: [ParentWithRollup, Child, Archive] })
    );
    expect(ir1.entities.find((e) => e.name === 'Archive')?.removalPolicy).toBe('retain');

    const prevBindings: DomainBindings = {
      modelName: 'ConvergentCore',
      entities: {
        Parent: {
          tableId: 'tblParent01',
          primaryFieldId: 'fldPName',
          writeMode: 'open',
          fields: { name: 'fldPName', totalAmt: 'fldPTotal' },
          fieldMeta: {
            name: { type: 'singleLineText', displayName: 'name' },
            totalAmt: {
              type: 'rollup',
              displayName: '总金额',
              rollupExpression: 'sum({values})',
            },
          },
          views: {},
        },
        Child: {
          tableId: 'tblChild01',
          primaryFieldId: 'fldCTitle',
          writeMode: 'open',
          fields: {
            title: 'fldCTitle',
            status: 'fldCStatus',
            code: 'fldCCode',
            amount: 'fldCAmt',
            parent: 'fldCParent',
            dropMe: 'fldCDrop',
          },
          fieldMeta: {
            title: { type: 'singleLineText', displayName: '旧标题' },
            status: {
              type: 'singleSelect',
              displayName: '状态',
              choices: ['Open', 'Closed', 'Archived'],
            },
            code: { type: 'singleLineText', displayName: 'code' },
            amount: { type: 'number', displayName: 'amount' },
            parent: { type: 'link', displayName: 'parent' },
            dropMe: { type: 'singleLineText', displayName: 'dropMe' },
          },
          views: {},
        },
        Archive: {
          tableId: 'tblArchive01',
          primaryFieldId: 'fldATitle',
          writeMode: 'open',
          removalPolicy: 'retain',
          fields: { title: 'fldATitle' },
          fieldMeta: { title: { type: 'singleLineText', displayName: '归档标题' } },
          views: {},
        },
        GhostGone: {
          tableId: 'tblGhostGone',
          primaryFieldId: 'fldG1',
          writeMode: 'open',
          fields: { name: 'fldG1' },
          fieldMeta: { name: { type: 'singleLineText', displayName: 'name' } },
          views: {},
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const ParentV2 = Entity('Parent', { name: Schema.NonEmptyString.pipe(primary) }).computed(
      (_f, e) => ({
        totalAmt: rollup(e.from(Child, 'parent').amount, 'average').label('总金额'),
      })
    );
    const ChildV2 = Entity('Child', {
      title: Schema.NonEmptyString.pipe(primary, label('新标题')),
      status: Schema.Literals(['Open', 'Closed']).pipe(label('状态')),
      code: Schema.Number,
      amount: Schema.Number,
      parent: ref(ParentV2, { relationship: 'manyOne' }),
    });
    const ir2 = compileDomainSync(Model('ConvergentCore', { entities: [ParentV2, ChildV2] }));

    // Live snapshots: Parent deleted externally (self-heal create), Child missing dropMe & amount (prune + recreate),
    // Archive still alive (retained), GhostGone missing (noop prune)
    const plan = planDomainChanges(ir2, prevBindings, {
      tblChild01: {
        tableId: 'tblChild01',
        name: 'Child',
        fields: [
          { fieldId: 'fldCTitle', name: '旧标题', type: 'singleLineText' },
          {
            fieldId: 'fldCStatus',
            name: '状态',
            type: 'singleSelect',
            choices: ['Open', 'Closed', 'Archived'],
          },
          { fieldId: 'fldCCode', name: 'code', type: 'singleLineText' },
          { fieldId: 'fldCParent', name: 'parent', type: 'link' },
          { fieldId: 'fldUiOnly', name: 'ManualCol', type: 'singleLineText' },
        ],
      },
      tblArchive01: {
        tableId: 'tblArchive01',
        name: 'Archive',
        fields: [{ fieldId: 'fldATitle', name: '归档标题', type: 'singleLineText' }],
      },
    });

    expect(plan.items.find((i) => i.target === 'Parent')).toMatchObject({
      level: 'L1',
      action: 'create',
      summary: "Recreate missing table 'Parent'",
    });
    expect(plan.items.find((i) => i.target === 'GhostGone')).toMatchObject({
      level: 'L0',
      action: 'noop',
      detail: { kind: 'pruneEntity' },
    });
    expect(plan.items.find((i) => i.target === 'Archive')).toMatchObject({
      level: 'L1',
      action: 'update',
      detail: { kind: 'retainEntity' },
    });
    expect(plan.items.find((i) => i.target === 'Child.amount')).toMatchObject({
      level: 'L1',
      action: 'create',
      fieldName: 'amount',
    });
    expect(plan.items.find((i) => i.target === 'Child.dropMe')).toMatchObject({
      level: 'L0',
      action: 'noop',
      detail: { kind: 'pruneField' },
    });
    expect(plan.items.find((i) => i.target === 'Child.title')).toMatchObject({
      level: 'L1',
      action: 'update',
      fieldName: 'title',
    });
    expect(plan.items.find((i) => i.target === 'Child.status')?.detail).toMatchObject({
      kind: 'removeSelectOptions',
      removed: ['Archived'],
    });
    expect(plan.items.find((i) => i.target === 'Child.code')?.detail).toMatchObject({
      kind: 'changeFieldType',
      previousType: 'singleLineText',
    });
    expect(plan.items.find((i) => i.target === 'Child.ManualCol')).toMatchObject({
      level: 'L3',
      action: 'preserve',
    });

    // Rollup expression diff when Parent exists live
    const rollupPlan = planDomainChanges(ir2, prevBindings, {
      tblParent01: {
        tableId: 'tblParent01',
        name: 'Parent',
        fields: [
          { fieldId: 'fldPName', name: 'name', type: 'singleLineText' },
          { fieldId: 'fldPTotal', name: '总金额', type: 'rollup' },
        ],
      },
      tblChild01: {
        tableId: 'tblChild01',
        name: 'Child',
        fields: [
          { fieldId: 'fldCTitle', name: '旧标题', type: 'singleLineText' },
          {
            fieldId: 'fldCStatus',
            name: '状态',
            type: 'singleSelect',
            choices: ['Open', 'Closed', 'ExtraFromUI'],
          },
          { fieldId: 'fldCCode', name: 'code', type: 'singleLineText' },
          { fieldId: 'fldCAmt', name: 'amount', type: 'number' },
          { fieldId: 'fldCParent', name: 'parent', type: 'link' },
          { fieldId: 'fldCDrop', name: 'dropMe', type: 'singleLineText' },
        ],
      },
      tblArchive01: {
        tableId: 'tblArchive01',
        name: 'Archive',
        fields: [{ fieldId: 'fldATitle', name: '归档标题', type: 'singleLineText' }],
      },
    });
    expect(rollupPlan.items.find((i) => i.target === 'Parent.totalAmt')).toMatchObject({
      level: 'L1',
      action: 'update',
    });
    expect(rollupPlan.hasConflicts).toBe(true);
    expect(rollupPlan.items.find((i) => i.target === 'Child.status')).toMatchObject({
      level: 'L3',
      action: 'conflict',
    });
  });

  it('compiles Effect-native Workflow.define (Effect.gen + sub-flows) and supports dual interpretation', async () => {
    const AccountId = Schema.String.pipe(Schema.brand('AccountId'));
    const DealId = Schema.String.pipe(Schema.brand('DealId'));

    const Account = Entity(
      'Account',
      {
        id: AccountId,
        name: Schema.NonEmptyString.pipe(primary),
        owner: Schema.String.pipe(user()),
        notes: Schema.optional(Schema.String),
      },
      { views: { Active: view.grid() } }
    );

    const Deal = Entity('Deal', {
      id: DealId,
      title: Schema.NonEmptyString.pipe(primary),
      owner: Schema.String.pipe(user()),
      amount: Schema.Number,
      stage: Schema.Literals(['Open', 'Won', 'Lost']),
      closedAt: Schema.DateFromString,
    });

    const onDealUpdated = Event.recordUpdated('DealWonWatch', Deal, {
      watch: (f) => [f.stage, f.amount],
      filter: (f) => f.stage.eq('Won'),
    });

    const onWeeklyTick = Event.scheduled('WeeklyTick', {
      cron: '0 9 * * 1',
      timezone: 'Asia/Shanghai',
    });

    const notifyEscalation = (
      ctx: WorkflowRunContext<typeof Deal>,
      matchedCount: WorkflowFactHandle<number>
    ) =>
      Effect.gen(function* () {
        yield* ctx.sendEmail({
          to: ctx.trigger.owner,
          sender: ctx.actor,
          subject: ctx.tpl`Big win: ${ctx.trigger.title} (${ctx.trigger.closedAt.pipe('formatDate')})`,
          body: ctx.tpl`Record ${ctx.trigger.id} matched ${matchedCount} accounts.`,
        });
      });

    const handleBigWin = Workflow.define('HandleBigWin', {
      on: onDealUpdated,
      description: 'Notify and sync matched accounts on won deals',
      run: (ctx) =>
        Effect.gen(function* () {
          const matched = yield* ctx.getRecords('MatchedAccounts', Account, {
            view: 'Active',
            where: (f) => f.owner.eq(ctx.trigger.owner),
            take: 5,
          });
          yield* ctx.when(ctx.trigger.amount.gte(50000), {
            then: notifyEscalation(ctx, matched.count),
            else: Effect.gen(function* () {
              yield* ctx.httpRequest({
                url: ctx.tpl`https://hooks.example.test/${ctx.trigger.$id}`,
                method: 'POST',
                headers: { 'x-deal': ctx.trigger.title },
                body: { dealId: ctx.trigger.id },
              });
            }),
          });
          yield* ctx.forEach(matched, (acct) =>
            Effect.gen(function* () {
              yield* ctx.updateRecord(Account, acct.id, {
                notes: ctx.tpl`Won deal: ${ctx.trigger.title}`,
              });
            })
          );
        }),
    });

    const weeklyHeartbeat = Workflow.define('WeeklyHeartbeat', {
      on: onWeeklyTick,
      active: false,
      run: (ctx) =>
        Effect.gen(function* () {
          const summary = yield* ctx.aiGenerate({
            prompt: ctx.tpl`Summarize at ${ctx.trigger.scheduledTime}`,
          });
          yield* ctx.script(`console.log(${JSON.stringify(summary.text ? 'ok' : '')})`);
        }),
    });

    const ir = compileDomainSync(
      Model('WorkflowEffectTest', {
        entities: [Account, Deal],
        events: [onDealUpdated, onWeeklyTick],
        workflows: [handleBigWin, weeklyHeartbeat],
      })
    );

    const updatedEv = ir.events.find((e) => e.name === 'DealWonWatch');
    expect(updatedEv?.watchFields).toEqual(['stage', 'amount']);

    const schedEv = ir.events.find((e) => e.name === 'WeeklyTick');
    expect(schedEv?.triggerKind).toBe('scheduledTime');
    expect(schedEv?.schedule?.cron).toBe('0 9 * * 1');

    const wfIr = ir.workflows.find((w) => w.name === 'HandleBigWin')!;
    expect(wfIr.hasRunHandler).toBe(true);
    expect(wfIr.description).toBe('Notify and sync matched accounts on won deals');
    expect(wfIr.steps.map((s) => s.kind)).toEqual(['getRecords', 'condition', 'updateRecord']);

    const getStep = wfIr.steps[0]!;
    expect(getStep.alias).toBe('MatchedAccounts');
    expect(getStep.take).toBe(5);
    expect(getStep.where?.[0]?.value).toMatchObject({
      _kind: 'WorkflowFactRef',
      source: 'trigger',
      field: 'owner',
    });

    const condStep = wfIr.steps[1]!;
    expect(condStep.then?.[0]).toMatchObject({
      kind: 'sendEmail',
      to: { _kind: 'WorkflowFactRef', source: 'trigger', field: 'owner' },
      sender: { _kind: 'WorkflowFactRef', source: 'actor' },
    });
    expect(condStep.else?.[0]).toMatchObject({ kind: 'httpRequest', method: 'post' });

    const loopStep = wfIr.steps[2]!;
    expect(loopStep.loop).toMatchObject({
      _kind: 'WorkflowFactRef',
      source: 'step',
      stepKey: 'MatchedAccounts',
      metaPath: '$.records',
    });

    // Dual interpretation: invoke the exact same handleBigWin.run(ctx) with a runtime interpreter
    const runtimeEvents: string[] = [];
    const mockRuntimeCtx = {
      trigger: {
        $id: 'recDeal99',
        $url: 'https://app.example/recDeal99',
        $name: 'Enterprise ACME',
        $createdTime: '2026-01-01T00:00:00Z',
        $createdBy: 'usr01',
        scheduledTime: '2026-01-01T00:00:00Z',
        id: 'recDeal99',
        title: 'Enterprise ACME',
        owner: 'usrOwner1',
        amount: { gte: (n: number) => 75000 >= n },
        stage: 'Won',
        closedAt: { pipe: () => '2026-05-01' },
      },
      actor: 'usrActor1',
      tpl: (strings: TemplateStringsArray, ...vals: ReadonlyArray<string | number | boolean>) =>
        strings.reduce((acc, s, i) => acc + s + (i < vals.length ? String(vals[i]) : ''), ''),
      getRecords: (alias: string) =>
        Effect.sync(() => {
          runtimeEvents.push(`getRecords:${alias}`);
          const rows = [{ id: 'recAcct1', name: 'ACME' }];
          return {
            _kind: 'GetRecordsStepResult' as const,
            __stepKey: alias,
            __entity: Account,
            records: Object.assign(rows, { length: rows.length }),
            count: rows.length,
          };
        }),
      when: (
        clause: boolean,
        opts: {
          readonly then: Effect.Effect<void, Error>;
          readonly else?: Effect.Effect<void, Error>;
        }
      ): Effect.Effect<void, Error> =>
        Effect.gen(function* () {
          runtimeEvents.push(`when:${String(clause)}`);
          if (clause) yield* opts.then;
          else if (opts.else) yield* opts.else;
        }),
      sendEmail: (opts: { readonly subject: string | number | boolean }) =>
        Effect.sync(() => {
          runtimeEvents.push(`sendEmail:${String(opts.subject)}`);
          return { _kind: 'EmailStepResult' as const, __stepKey: 'email' };
        }),
      forEach: (
        col: { readonly records?: ReadonlyArray<{ readonly id: string }> },
        body: (item: { readonly id: string }) => Effect.Effect<void, Error>
      ): Effect.Effect<void, Error> =>
        Effect.gen(function* () {
          for (const row of col.records ?? []) {
            yield* body({ id: row.id });
          }
        }),
      updateRecord: (_entity: unknown, id: string, fields: { readonly notes?: string }) =>
        Effect.sync(() => {
          runtimeEvents.push(`updateRecord:${id}:${String(fields.notes)}`);
          return { _kind: 'RecordStepResult' as const, __stepKey: 'upd', id, fields: {} };
        }),
    };

    function isVoidEffect(value: unknown): value is Effect.Effect<void, Error> {
      return Effect.isEffect(value);
    }
    const runEffect: unknown = Reflect.apply(handleBigWin.run!, undefined, [mockRuntimeCtx]);
    expect(isVoidEffect(runEffect)).toBe(true);
    if (!isVoidEffect(runEffect)) {
      throw new Error('Expected Effect from handleBigWin.run');
    }
    await Effect.runPromise(runEffect);
    expect(runtimeEvents).toEqual([
      'getRecords:MatchedAccounts',
      'when:true',
      'sendEmail:Big win: Enterprise ACME (2026-05-01)',
      'updateRecord:recAcct1:Won deal: Enterprise ACME',
    ]);
  });

  it('compiles Routine.schedule cron/rrules and typed ctx.prompt interpolations', () => {
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        stage: Schema.Literals(['Open', 'Won', 'Lost']),
        amount: Schema.Number,
      },
      { views: { OpenBoard: view.grid() } }
    );
    const openDeals = Query.records('openDeals', { from: Deal });
    const flagDeal = Command.create('flagDeal', {
      target: Deal,
      input: Schema.Struct({
        title: Schema.String,
        stage: Schema.Literal('Open'),
        amount: Schema.Number,
      }),
    });

    const weeklyAudit = Routine.schedule('WeeklyDealAudit', {
      cron: '0 9 * * 1',
      timezone: 'Asia/Shanghai',
      reads: [openDeals],
      commands: [flagDeal],
      goal: (ctx) =>
        ctx.prompt`Audit ${ctx.table(Deal)} field ${ctx.field(Deal, 'stage')} view ${ctx.view(Deal, 'OpenBoard')} matching ${ctx.filter(Deal, (f) => f.amount.gte(1000))} using ${ctx.query(openDeals)} and ${ctx.command(flagDeal)}.`,
    });

    const draftRoutine = Routine.schedule('CustomRuleRoutine', {
      rrules: ['FREQ=DAILY;BYHOUR=18;BYMINUTE=30'],
      active: false,
      reads: [openDeals],
      goal: 'Plain string routine goal',
    });

    const ir = compileDomainSync(
      Model('RoutineCompileTest', {
        entities: [Deal],
        queries: [openDeals],
        commands: [flagDeal],
        routines: [weeklyAudit, draftRoutine],
      })
    );

    const auditIr = ir.routines.find((r) => r.name === 'WeeklyDealAudit')!;
    expect(auditIr.cron).toBe('0 9 * * 1');
    expect(auditIr.timezone).toBe('Asia/Shanghai');
    expect(auditIr.commands).toEqual(['flagDeal']);
    expect(auditIr.goalParts?.some((p) => p.kind === 'table' && p.entity === 'Deal')).toBe(true);
    expect(auditIr.goalParts?.some((p) => p.kind === 'field' && p.field === 'stage')).toBe(true);
    expect(auditIr.goalParts?.some((p) => p.kind === 'view' && p.viewName === 'OpenBoard')).toBe(
      true
    );
    expect(auditIr.goalParts?.some((p) => p.kind === 'filter')).toBe(true);

    const draftIr = ir.routines.find((r) => r.name === 'CustomRuleRoutine')!;
    expect(draftIr.active).toBe(false);
    expect(draftIr.rrules).toEqual(['FREQ=DAILY;BYHOUR=18;BYMINUTE=30']);
  });

  it('reports compile diagnostics for invalid workflow traces, missing email fields, and sub-hour routine cron', () => {
    const Task = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary),
      notes: Schema.optional(Schema.String),
    });
    const ev = Event.recordCreated('TaskCreated', Task);

    const throwingWf = Workflow.define('ThrowingWf', {
      on: ev,
      run: () => Effect.die(new Error('boom during trace')),
    });
    const badEmailWf = Workflow.define('BadEmailWf', {
      on: ev,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.sendEmail({ subject: '' });
          yield* ctx.when([], { then: Effect.void });
        }),
    });
    const q = Query.all({ tasks: Task });
    const badRoutine = Routine.schedule('TooFrequentRoutine', {
      cron: '* * * * *',
      reads: [q.tasks],
      goal: 'Every minute is rejected',
    });

    let caught: DomainCompileError | undefined;
    try {
      compileDomainSync(
        Model('InvalidAutomationTest', {
          entities: [Task],
          queries: [q.tasks],
          events: [ev],
          workflows: [throwingWf, badEmailWf],
          routines: [badRoutine],
        })
      );
    } catch (err) {
      if (err instanceof DomainCompileError) caught = err;
    }

    expect(caught).toBeInstanceOf(DomainCompileError);
    const codes = new Set(caught!.diagnostics.map((d) => d.code));
    expect(codes.has('WORKFLOW_TRACE_FAILED')).toBe(true);
    expect(codes.has('INVALID_WORKFLOW_SEND_EMAIL')).toBe(true);
    expect(codes.has('INVALID_WORKFLOW_CONDITION')).toBe(true);
    expect(codes.has('INVALID_ROUTINE_SCHEDULE')).toBe(true);
  });

  it('compiles Effect-native Authority.role, Authority.matrix, and conditional Auth.authorize with Story & validation', async () => {
    const Member = Entity('Member', {
      email: Schema.NonEmptyString.pipe(primary),
      name: Schema.NonEmptyString,
      department: Schema.String,
      role: select(['Admin', 'SalesRep', 'Guest']),
      active: Schema.Boolean,
    });
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        ownerEmail: Schema.String,
        assignee: Schema.String.pipe(label('Assignee')),
        department: Schema.String,
        amount: Schema.Number,
        margin: Schema.Number,
        stage: select(['Open', 'Won', 'Lost']),
      },
      { views: { Board: view.kanban('stage') } }
    );
    const onDealCreated = Event.recordCreated('DealCreated', Deal);
    const dealWorkflow = Workflow.define('NotifyDeal', {
      on: onDealCreated,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.sendEmail({
            to: ctx.trigger.ownerEmail,
            subject: ctx.tpl`Deal ${ctx.trigger.title}`,
          });
        }),
    });
    const listDealsQuery = Query.records('listDeals', { from: Deal });
    const auditRoutine = Routine.schedule('AuditDeals', {
      cron: '0 9 * * 1',
      reads: [listDealsQuery],
      goal: (ctx) => ctx.prompt`Audit ${ctx.table(Deal)}`,
    });

    const appAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      roleField: 'role',
      providers: ['teable', 'emailOtp'],
    });

    const SalesRep = Authority.role('SalesRep', {
      description: 'Sees own deals and read-only notes',
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'editor',
            deny: ['table|export', 'record|delete'],
            views: ['Grid', 'Board'],
            where: (f) => f.ownerEmail.eq(ctx.me),
            fields: {
              margin: 'hidden',
              amount: 'read-only',
            },
          });
          yield* ctx.allowNode(dealWorkflow);
          yield* ctx.allowNode(auditRoutine);
          yield* ctx.allowNode('app');
        }),
    });
    const SalesManager = Authority.role('SalesManager', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, { access: 'editor' });
          yield* ctx.denyNode(auditRoutine);
        }),
    });

    // Dual interpretation: role.run can be invoked directly with a custom ctx
    const capturedGrants: string[] = [];
    await Effect.runPromise(
      SalesRep.run({
        me: { _kind: 'AuthorityMeToken', value: 'Me' },
        and: (...items) => ({ _kind: 'AuthorityFilterGroup', conjunction: 'and', items }),
        or: (...items) => ({ _kind: 'AuthorityFilterGroup', conjunction: 'or', items }),
        grant: (ent) => Effect.sync(() => void capturedGrants.push(ent.name)),
        allowNode: () => Effect.void,
        denyNode: () => Effect.void,
      })
    );
    expect(capturedGrants).toEqual(['Deal']);

    const DealOwnerOrManager = Auth.authorize('DealOwnerOrManager', {
      identity: appAuth,
      target: Deal,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.forbidIf(ctx.actor.profile.active.eq(false), 'Suspended account');
          yield* ctx.allowIf(ctx.actor.hasRole([SalesManager, 'Admin']));
          yield* ctx.requireRole([SalesRep, SalesManager]);
          yield* ctx.requireActor(ctx.actor.profile.department.isNotEmpty());
          yield* ctx.requireRecord(
            (f) => [
              f.ownerEmail.eq(ctx.actor.email),
              f.department.eq(ctx.actor.profile.department),
            ],
            { message: 'Only your department own deals can be edited' }
          );
          yield* ctx.hideFields(['margin']);
        }),
    });

    const deptAuditMiddleware = Middleware.authorize('SameDeptRead', {
      identity: appAuth,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
          yield* ctx.requireRecord(Deal, (f) => f.department.eq(ctx.actor.profile.department));
        }),
    });

    const protectedDeals = Query.records('protectedDeals', {
      from: Deal,
      auth: DealOwnerOrManager,
    });
    const updateDeal = Command.update('updateDeal', {
      target: Deal,
      auth: DealOwnerOrManager,
      middleware: [deptAuditMiddleware],
    });
    const matrix = Authority.matrix({
      enabled: true,
      defaultRole: SalesRep,
      admins: ['usrAdmin01'],
      roles: [SalesRep, SalesManager],
    });

    // assembleModel discovers standalone AuthorityMatrix & AuthorityRole exports
    const assembled = assembleModel('AuthzTestModel', [
      {
        Member,
        Deal,
        onDealCreated,
        dealWorkflow,
        listDealsQuery,
        auditRoutine,
        appAuth,
        SalesRep,
        SalesManager,
        protectedDeals,
        updateDeal,
        matrix,
      },
    ]);
    const ir = compileDomainSync(assembled);
    expect(ir.authority?.enabled).toBe(true);
    expect(ir.authority?.defaultRole).toBe('SalesRep');
    expect(ir.authority?.roles).toHaveLength(2);
    const firstWhere = ir.authority?.roles[0]?.grants[0]?.where?.[0];
    expect(firstWhere && 'value' in firstWhere ? firstWhere.value : undefined).toEqual({
      _kind: 'AuthorityMeToken',
      value: 'Me',
    });
    expect(ir.queries.find((q) => q.name === 'protectedDeals')?.auth?.policies?.[0]?.name).toBe(
      'DealOwnerOrManager'
    );
    expect(ir.commands[0]?.middlewarePolicies?.[0]?.name).toBe('SameDeptRead');

    // Story execution enforces conditional AuthZ on commands for external users
    const story = createMemoryStoryRunner(assembled);
    story.seed(Deal, [
      {
        id: 'recDeal1',
        title: 'Alice Deal',
        ownerEmail: 'alice@ext.com',
        assignee: 'usr1',
        department: 'West',
        amount: 500,
        margin: 50,
        stage: 'Open',
      },
      {
        id: 'recDeal2',
        title: 'Bob Deal',
        ownerEmail: 'bob@ext.com',
        assignee: 'usr2',
        department: 'East',
        amount: 900,
        margin: 90,
        stage: 'Open',
      },
    ]);

    const suspendedDeny = await story.execute(
      updateDeal,
      { id: 'recDeal1', amount: 600 },
      {
        userId: 'recM1',
        email: 'alice@ext.com',
        roles: ['SalesRep'],
        profile: { active: false, department: 'West' },
      }
    );
    expect(suspendedDeny.ok).toBe(false);
    expect(suspendedDeny.errorTag).toBe('Forbidden');
    expect(suspendedDeny.errorMessage).toContain('Suspended account');

    const crossOwnerDeny = await story.execute(
      updateDeal,
      { id: 'recDeal2', amount: 950 },
      {
        userId: 'recM1',
        email: 'alice@ext.com',
        roles: ['SalesRep'],
        profile: { active: true, department: 'West' },
      }
    );
    expect(crossOwnerDeny.ok).toBe(false);
    expect(crossOwnerDeny.errorTag).toBe('Forbidden');

    const ownerAllow = await story.execute(
      updateDeal,
      { id: 'recDeal1', amount: 650 },
      {
        userId: 'recM1',
        email: 'alice@ext.com',
        roles: ['SalesRep'],
        profile: { active: true, department: 'West' },
      }
    );
    expect(ownerAllow.ok).toBe(true);

    const managerBypass = await story.execute(
      updateDeal,
      { id: 'recDeal2', amount: 999 },
      {
        userId: 'recMgr',
        email: 'mgr@ext.com',
        roles: ['SalesManager'],
        profile: { active: true, department: 'HQ' },
      }
    );
    // SalesManager bypasses DealOwnerOrManager, then SameDeptRead middleware still applies unless Admin!
    expect(managerBypass.ok).toBe(false);

    const adminBypassAll = await story.execute(
      updateDeal,
      { id: 'recDeal2', amount: 999 },
      {
        userId: 'recAdm',
        email: 'admin@ext.com',
        roles: ['Admin'],
        profile: { active: true, department: 'HQ' },
      }
    );
    expect(adminBypassAll.ok).toBe(true);

    // Compile diagnostics reject invalid Authority.matrix actions & unknown profile fields
    const DisabledDefault = Authority.role('DisabledRole', {
      enabled: false,
      run: () => Effect.void,
    });
    const invalidRoleFields: Record<string, 'hidden'> = { missingCol: 'hidden' };
    const BadRole = Authority.role('BadRole', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, {
            access: 'viewer',
            deny: ['view|read'],
            views: ['MissingView'],
            fields: invalidRoleFields,
          });
          yield* ctx.allowNode(
            Workflow.define('MissingWf', { on: onDealCreated, run: () => Effect.void })
          );
        }),
    });
    const BadPolicy = Auth.authorize('BadPolicy', {
      identity: appAuth,
      target: Deal,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.requireActor(ctx.actor.field('nonExistentProfileCol').eq('x'));
          yield* ctx.hideFields(['nonExistentDealCol']);
        }),
    });

    expect(() =>
      compileDomainSync(
        Model('InvalidAuthzModel', {
          entities: [Member, Deal],
          auth: appAuth,
          events: [onDealCreated],
          queries: [Query.records('badQ', { from: Deal, auth: BadPolicy })],
          authority: Authority.matrix({
            defaultRole: DisabledDefault,
            roles: [DisabledDefault, BadRole],
          }),
        })
      )
    ).toThrow(DomainCompileError);

    try {
      compileDomainSync(
        Model('InvalidAuthzModel2', {
          entities: [Member, Deal],
          auth: appAuth,
          events: [onDealCreated],
          queries: [Query.records('badQ', { from: Deal, auth: BadPolicy })],
          authority: Authority.matrix({
            defaultRole: DisabledDefault,
            roles: [DisabledDefault, BadRole],
          }),
        })
      );
    } catch (err) {
      if (!(err instanceof DomainCompileError)) throw err;
      const codes = new Set(err.diagnostics.map((d) => d.code));
      expect(codes.has('INVALID_AUTHORITY_DEFAULT_ROLE')).toBe(true);
      expect(codes.has('INVALID_AUTHORITY_ACTION')).toBe(true);
      expect(codes.has('UNKNOWN_AUTHORITY_VIEW')).toBe(true);
      expect(codes.has('UNKNOWN_AUTHORITY_FIELD')).toBe(true);
      expect(codes.has('UNKNOWN_AUTHORITY_NODE')).toBe(true);
      expect(codes.has('UNKNOWN_AUTHZ_PROFILE_FIELD')).toBe(true);
      expect(codes.has('UNKNOWN_AUTHZ_FIELD')).toBe(true);
    }
  });

  it('reports at most five redacted actual rows for a failed computed Story assertion', async () => {
    const Budget = Entity('Budget', {
      name: Schema.String.pipe(primary),
      planned: Schema.Number,
      spent: Schema.Number,
    }).computed((f) => ({ balance: expr`${f.planned} - ${f.spent}` }));
    const story = Story.define('Unmatched balance')
      .given(
        Seed.dataset([
          Seed.entity(
            Budget,
            Array.from({ length: 6 }, (_, i) => ({
              name: 'private-' + i,
              planned: 100 + i,
              spent: 40,
            }))
          ),
        ])
      )
      .expectRecord(Budget, (r) => r.balance === 0);
    const model = Model('Budgets', { entities: [Budget], stories: [story] });
    const result = await runDomainStories(model, [story], { mode: 'memory' });
    const detail = result.results[0]?.steps.at(-1)?.detail;
    expect(detail).toContain('"balance":60');
    expect(detail).toContain('"balance":64');
    expect(detail).not.toContain('"balance":65');
    expect(detail).not.toContain('private-');
  });

  it('allows Date and ISO string on SeedFieldValue date fields (TS typecheck + memory/Story/shared seed runtime)', async () => {
    const checker = createCachedDomainTypechecker();
    try {
      const validDiags = checker.checkSource(
        `${process.cwd()}/.__seed-date-valid__.ts`,
        `
          import * as Schema from 'effect/Schema';
          import * as Teable from '@teable/v2-domain/core';

          const Milestone = Teable.Entity('Milestone', {
            name: Schema.NonEmptyString.pipe(Teable.primary),
            dueDate: Schema.Date,
            completedAt: Schema.optional(Schema.Date),
            targetDate: Schema.DateFromString,
            reviewedAt: Schema.optional(Schema.DateFromString),
            archivedAt: Schema.NullOr(Schema.Date),
            publishedAt: Teable.IsoDateTime,
            editedAt: Schema.optional(Teable.IsoDateTime),
          });

          export const seeds = Teable.Seed.dataset([
            Teable.Seed.entity(Milestone, [
              {
                $id: 'm_date',
                name: 'Date Object Row',
                dueDate: new Date('2026-03-12'),
                completedAt: new Date('2026-03-13'),
                targetDate: new Date('2026-03-14'),
                reviewedAt: new Date('2026-03-15'),
                archivedAt: new Date('2026-03-16'),
                publishedAt: new Date('2026-03-17'),
                editedAt: new Date('2026-03-18'),
              },
              {
                $id: 'm_iso',
                name: 'ISO String Row',
                dueDate: '2026-03-12',
                completedAt: '2026-03-13',
                targetDate: '2026-03-14',
                reviewedAt: '2026-03-15',
                archivedAt: '2026-03-16',
                publishedAt: '2026-03-17T00:00:00.000Z',
                editedAt: '2026-03-18T00:00:00.000Z',
              },
              {
                $id: 'm_omitted_optional',
                name: 'Omitted Optional Dates',
                dueDate: new Date('2026-04-01'),
                targetDate: '2026-04-02',
                publishedAt: new Date('2026-04-03'),
              },
            ]),
          ]);
        `
      );
      expect(validDiags).toEqual([]);

      // Negative check: Date must still be rejected on non-date numeric fields
      const badNumberDiags = checker.checkSource(
        `${process.cwd()}/.__seed-date-bad-number__.ts`,
        `
          import * as Schema from 'effect/Schema';
          import * as Teable from '@teable/v2-domain/core';

          const Metric = Teable.Entity('Metric', {
            name: Schema.NonEmptyString.pipe(Teable.primary),
            amount: Schema.Number,
          });

          export const badSeeds = Teable.Seed.entity(Metric, [
            { name: 'Invalid', amount: new Date('2026-03-12') },
          ]);
        `
      );
      expect(badNumberDiags.some((d) => d.code === 'TS2322')).toBe(true);
    } finally {
      checker.dispose();
    }

    // Runtime execution: model seeds + Story.given normalize Date -> ISO string consistently
    const Milestone = Entity('Milestone', {
      name: Schema.NonEmptyString.pipe(primary),
      dueDate: Schema.Date,
      completedAt: Schema.optional(Schema.Date),
    });
    const listMilestones = Query.records('listMilestones', {
      from: Milestone,
      select: (f) => [f.name, f.dueDate, f.completedAt],
      sort: (f) => [{ field: f.dueDate, order: 'asc' }],
    });
    const dateStory = Story.define('Seeds Date and ISO string milestones')
      .given(
        Seed.dataset([
          Seed.entity(Milestone, [
            {
              $id: 'ms_story',
              name: 'Story Milestone',
              dueDate: new Date('2026-03-10'),
              completedAt: new Date('2026-03-11'),
            },
          ]),
        ])
      )
      .query(listMilestones)
      .expectRows((rows) => {
        const storyRow = rows.find((r) => r.name === 'Story Milestone');
        const dateRow = rows.find((r) => r.name === 'Model Date');
        const strRow = rows.find((r) => r.name === 'Model String');
        expect(storyRow?.dueDate).toBe('2026-03-10T00:00:00.000Z');
        expect(storyRow?.completedAt).toBe('2026-03-11T00:00:00.000Z');
        expect(dateRow?.dueDate).toBe('2026-03-12T00:00:00.000Z');
        expect(dateRow?.completedAt).toBe('2026-03-15T00:00:00.000Z');
        expect(strRow?.dueDate).toBe('2026-03-20');
        expect(strRow?.completedAt).toBeUndefined();
      });

    const model = Model('SeedDateRuntimeApp', {
      entities: [Milestone],
      queries: [listMilestones],
      stories: [dateStory],
      seeds: Seed.dataset([
        Seed.entity(Milestone, [
          {
            $id: 'ms_date',
            name: 'Model Date',
            dueDate: new Date('2026-03-12'),
            completedAt: new Date('2026-03-15'),
          },
          {
            $id: 'ms_str',
            name: 'Model String',
            dueDate: '2026-03-20',
          },
        ]),
      ]),
    });

    const ir = compileDomainSync(model);
    expect(ir.entities).toHaveLength(1);

    const storyRun = await runDomainStories(model, [dateStory], { mode: 'memory' });
    expect(storyRun.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(storyRun.passed).toBe(1);
    expect(storyRun.failed).toBe(0);

    // Also verify shared seed payload normalizer (used by pglite + remote HTTP)
    const { prepareRowPayloads } = await import('./adapters/seed-shared');
    const entityIr = ir.entities[0]!;
    const preparedDate = prepareRowPayloads({
      entity: entityIr,
      row: {
        name: 'Shared Date',
        dueDate: new Date('2026-03-12'),
        completedAt: new Date('2026-03-15'),
      },
      fieldIds: { name: 'fldName', dueDate: 'fldDue', completedAt: 'fldComp' },
      maps: { primaryRefs: new Map(), fallbackRefs: new Map() },
    });
    expect(preparedDate.createFields).toEqual({
      fldName: 'Shared Date',
      fldDue: '2026-03-12T00:00:00.000Z',
      fldComp: '2026-03-15T00:00:00.000Z',
    });
  });

  it('provides consistent actor.hasRole and ctx.hasRole in Command.custom (TS typecheck + memory runtime + generated hooks)', async () => {
    const checker = createCachedDomainTypechecker();
    try {
      const diags = checker.checkSource(
        `${process.cwd()}/.__command-custom-actor-has-role__.ts`,
        `
          import { Effect, Schema } from 'effect';
          import * as Teable from '@teable/v2-domain/core';

          const Deal = Teable.Entity('Deal', {
            name: Schema.NonEmptyString.pipe(Teable.primary),
            status: Teable.select(['Open', 'Approved']),
          });
          const SalesManager = Teable.Authority.role('SalesManager', {
            run: (ctx) =>
              Effect.gen(function* () {
                yield* ctx.grant(Deal, { access: 'editor' });
              }),
          });

          export const approveDeal = Teable.Command.custom('approveDeal', {
            target: Deal,
            input: Schema.Struct({ dealId: Teable.id(Deal) }),
            decide: (ctx, input) =>
              Effect.gen(function* () {
                const actor = yield* Teable.CurrentActor;
                const viaCurrentSingle: boolean = Boolean(actor?.hasRole('Admin'));
                const viaCurrentList: boolean = Boolean(actor?.hasRole(['Admin', 'SalesManager']));
                const viaCurrentRoleDef: boolean = Boolean(actor?.hasRole(SalesManager));
                const viaCtxActor: boolean = ctx.actor.hasRole(['Admin', 'SalesManager']);
                const viaCtxHelper: boolean = ctx.hasRole('Admin') || ctx.hasRole([SalesManager]);
                if (!viaCurrentSingle && !viaCurrentList && !viaCurrentRoleDef && !viaCtxActor && !viaCtxHelper) {
                  return yield* Effect.fail(new Teable.ForbiddenError({ message: 'Requires Admin or SalesManager' }));
                }
                return yield* ctx.patch(Deal, input.dealId, { status: 'Approved' });
              }),
          });
        `
      );
      expect(diags).toEqual([]);
    } finally {
      checker.dispose();
    }

    const Deal = Entity('Deal', {
      name: Schema.NonEmptyString.pipe(primary),
      status: select(['Open', 'Approved']),
    });
    const SalesManagerRole = Authority.role('SalesManager', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Deal, { access: 'editor' });
        }),
    });
    const approveDeal = Command.custom('approveDeal', {
      target: Deal,
      input: Schema.Struct({ dealId: entityId(Deal) }),
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const actor = yield* CurrentActor;
          const allowed =
            Boolean(actor?.hasRole('Admin')) ||
            Boolean(actor?.hasRole(['Admin', 'SalesManager'])) ||
            ctx.actor.hasRole([SalesManagerRole]) ||
            ctx.hasRole('Admin');
          if (!allowed) {
            return yield* Effect.fail(
              new ForbiddenError({ message: 'Requires Admin or SalesManager role' })
            );
          }
          return yield* ctx.patch(Deal, input.dealId, { status: 'Approved' });
        }),
    });

    const authStory = Story.define('Command.custom actor.hasRole enforces roles consistently')
      .given(Seed.dataset([Seed.entity(Deal, [{ $id: 'd1', name: 'Acme Deal', status: 'Open' }])]))
      .anonymous()
      .when(approveDeal, { dealId: '$d1' })
      .expectReject('Forbidden')
      .as({ userId: 'u_viewer', roles: ['Viewer'] })
      .when(approveDeal, { dealId: '$d1' })
      .expectReject('Forbidden')
      .as({ userId: 'u_mgr', roles: ['SalesManager'] })
      .when(approveDeal, { dealId: '$d1' })
      .expectOk()
      .expectRecord(Deal, (r) => r.status === 'Approved');

    const model = Model('CustomActorHasRoleApp', {
      entities: [Deal],
      commands: [approveDeal],
      stories: [authStory],
    });

    const storyRun = await runDomainStories(model, [authStory], { mode: 'memory' });
    expect(storyRun.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(storyRun.passed).toBe(1);
    expect(storyRun.failed).toBe(0);

    // Verify generated Next.js hooks adapter wires withActorHelpers onto core actor session
    const { generateTargetArtifacts } = await import('./adapters/target');
    const ir = compileDomainSync(model);
    const nextFiles = generateTargetArtifacts('nextjs', ir, {
      domainImportPath: '../domain.model',
    });
    const runtimeLiveFile = nextFiles.find((f) => f.path.endsWith('runtime-live.ts'));
    expect(runtimeLiveFile?.content).toContain('withActorHelpers');
    expect(runtimeLiveFile?.content).toContain('CoreDomainActor');
  });

  it('allows plain numeric literals on branded number FieldRef comparisons while preserving enum literal safety', () => {
    const Batch = Entity('NumericBrandBatch', {
      code: Schema.NonEmptyString.pipe(primary),
      greenInputKg: NonNegativeAmount,
      batchCount: PositiveInt,
      status: select(['Scheduled', 'Released']),
    });
    const BatchComputed = Batch.computed((f) => ({
      yieldValid: Formula.if(f.greenInputKg.gt(0), 'OK', 'ZERO'),
    }));
    const positiveBatches = Query.records('positiveBatches', {
      from: BatchComputed,
      where: (f) => [f.greenInputKg.gte(10), f.batchCount.eq(1), f.status.eq('Released')],
    });
    const typeCheckEnumGuard = () =>
      Query.records('badStatus', {
        from: BatchComputed,
        // @ts-expect-error select literal union remains strictly checked
        where: (f) => [f.status.eq('Unknown')],
      });
    expect(typeof typeCheckEnumGuard).toBe('function');

    const ir = compileDomainSync(
      Model('NumericBrandCompareModel', {
        entities: [BatchComputed],
        queries: [positiveBatches],
      })
    );
    const batchIr = ir.entities.find((e) => e.name === 'NumericBrandBatch')!;
    expect(batchIr.fields.find((f) => f.logicalName === 'yieldValid')?.formula).toBeTruthy();
    expect(ir.queries[0]?.where?.length).toBe(3);
  });

  it('rejects unsupported isNot operator on checkbox fields in view filters with actionable fix hint', () => {
    const Invoice = Entity(
      'InvoiceCheckboxFilter',
      {
        invoiceNo: Schema.NonEmptyString.pipe(primary),
        paid: Schema.Boolean,
      },
      {
        views: {
          Unpaid: view.grid({
            filter: [{ field: 'paid', operator: 'isNot', value: true }],
          }),
        },
      }
    );
    expect(() =>
      compileDomainSync(Model('CheckboxViewFilterModel', { entities: [Invoice] }))
    ).toThrow(/INVALID_VIEW_FILTER_OPERATOR[\s\S]*operator: 'is', value: false/);
  });
});
