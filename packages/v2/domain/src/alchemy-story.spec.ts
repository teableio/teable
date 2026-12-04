import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { runDomainCli } from './cli';
import {
  assembleModel,
  Auth,
  buildStoriesReport,
  Command,
  compileDomainSync,
  count,
  createMemoryStoryRunner,
  CurrentActor,
  DomainClockService,
  Entity,
  entityId,
  Event,
  ExternalService,
  ForbiddenError,
  Formula,
  Invariant,
  Model,
  Page,
  parseStoryDurationMs,
  Policy,
  primary,
  Projection,
  Query,
  ref,
  Rejection,
  renderStoriesMarkdown,
  rollup,
  Routine,
  runDomainStories,
  Saga,
  Seed,
  select,
  Story,
  UnauthorizedRoleError,
  view,
  Workflow,
} from './index';

// ---------------------------------------------------------------------------
// 1. Legacy Runner Compatibility + Custom Service Tags
// ---------------------------------------------------------------------------

class StoryAuditSink extends Context.Service<
  StoryAuditSink,
  { readonly recordEvent: (msg: string) => Effect.Effect<void, never> }
>()('@test/StoryAuditSink') {}

describe('Declarative Story Runner & Legacy Memory Runner Compatibility', () => {
  it('supports UnauthorizedRoleError, Command.decide, guards, Policy.on, and rollups via unified runner', async () => {
    const err = new UnauthorizedRoleError(['Manager'], ['Viewer']);
    expect(err._tag).toBe('Forbidden');
    expect(err.message).toContain('Manager');

    const CustomerIdSchema = Schema.NonEmptyString.pipe(Schema.brand('CustomerId'));
    const DealIdSchema = Schema.NonEmptyString.pipe(Schema.brand('DealId'));
    type CustomerId = Schema.Schema.Type<typeof CustomerIdSchema>;
    type DealId = Schema.Schema.Type<typeof DealIdSchema>;

    const InvalidStageTransition = Rejection.define('InvalidStageTransition', {
      httpStatus: 409,
      message: 'Guard rejected stage transition',
    });

    const CustomerBase = Entity('Customer', {
      id: CustomerIdSchema,
      name: Schema.NonEmptyString.pipe(primary),
    });

    const Deal = Entity('Deal', {
      id: DealIdSchema,
      title: Schema.NonEmptyString.pipe(primary),
      customer: CustomerIdSchema,
      amount: Schema.Number.check(Schema.isGreaterThan(0)),
      stage: select(['Lead', 'Proposal', 'Won', 'Lost']),
    }).computed((f) => ({
      weightedAmount: f.amount.mul(0.5),
      wonAmount: Formula.if(f.stage.eq('Won'), f.amount, 0),
    }));

    const Customer = CustomerBase.computed((_f, e) => ({
      totalWon: rollup(e.from(Deal, 'customer').wonAmount, 'sum'),
    }));

    const AuditEntry = Entity('AuditEntry', {
      title: Schema.NonEmptyString.pipe(primary),
      dealId: DealIdSchema,
    });

    const DealWon = Event.domain(
      'DealWon',
      Deal,
      Schema.Struct({ id: DealIdSchema, dealId: DealIdSchema, amount: Schema.Number })
    );

    const MarkDealWon = Command.update('MarkDealWon', {
      target: Deal,
      guard: (f) => f.stage.eq('Proposal'),
      patch: { stage: 'Won' },
      rejects: [InvalidStageTransition],
    });

    const CloseDealDecide = Command.custom('CloseDealDecide', {
      target: Deal,
      input: Schema.Struct({ id: DealIdSchema }),
      emits: [DealWon],
      rejects: [InvalidStageTransition],
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const deal = yield* ctx.load(Deal, input.id);
          if (!deal || deal.stage !== 'Proposal') {
            return yield* Effect.fail(new InvalidStageTransition());
          }
          const updated = yield* ctx.patch(Deal, input.id, { stage: 'Won' });
          yield* ctx.emit(DealWon, {
            id: input.id,
            dealId: input.id,
            amount: Number(deal.amount),
          });
          return updated;
        }),
    });

    const RecordAuditOnWon = Policy.on('RecordAuditOnWon', {
      event: DealWon,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.createRecord(AuditEntry, {
            title: 'Deal won audit',
            dealId: ctx.trigger.id,
          });
        }),
    });

    const model = Model('LegacyCompatModel', {
      entities: [Customer, Deal, AuditEntry],
      commands: [MarkDealWon, CloseDealDecide],
      events: [DealWon],
      workflows: [RecordAuditOnWon],
    });

    const runner = createMemoryStoryRunner(model);
    const acmeId: CustomerId = Schema.decodeUnknownSync(CustomerIdSchema)('cust_acme');
    const dealLeadId: DealId = Schema.decodeUnknownSync(DealIdSchema)('deal_lead');
    const dealPropId: DealId = Schema.decodeUnknownSync(DealIdSchema)('deal_prop');

    runner.seed(Customer, [{ id: acmeId, name: 'Acme' }]);
    runner.seed(Deal, [
      { id: dealLeadId, title: 'Early Deal', customer: acmeId, amount: 1000, stage: 'Lead' },
      { id: dealPropId, title: 'Ready Deal', customer: acmeId, amount: 5000, stage: 'Proposal' },
    ]);

    const rejected = await runner.execute(MarkDealWon, { id: dealLeadId });
    expect(rejected.ok).toBe(false);
    expect(rejected.errorTag).toBe('InvalidStageTransition');

    const accepted = await runner.execute(CloseDealDecide, { id: dealPropId });
    expect(accepted.ok).toBe(true);
    expect(accepted.emittedEvents.some((e) => e.name === 'DealWon')).toBe(true);

    const dealRec = runner.summary().getRecord(Deal, dealPropId);
    expect(dealRec?.stage).toBe('Won');
    expect(dealRec?.weightedAmount).toBe(2500);
    const custRec = runner.summary().getRecord(Customer, acmeId);
    expect(custRec?.totalWon).toBe(5000);
    const audits = runner.summary().listRecords(AuditEntry);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.dealId).toBe(dealPropId);

    await runner.dispose();
  });
});

// ---------------------------------------------------------------------------
// 2. Full-Featured Business Story Fixture (Memory + PGlite + HTTP + Type Tests)
// ---------------------------------------------------------------------------

function createAlchemyCrmFixture() {
  const CustomerIdSchema = Schema.NonEmptyString.pipe(Schema.brand('CustomerId'));
  const DealIdSchema = Schema.NonEmptyString.pipe(Schema.brand('DealId'));
  const InvoiceIdSchema = Schema.NonEmptyString.pipe(Schema.brand('InvoiceId'));
  const UserIdSchema = Schema.NonEmptyString.pipe(Schema.brand('UserId'));
  const StageSchema = Schema.Literals(['Lead', 'Proposal', 'Won', 'Lost']);

  const repUserId = Schema.decodeUnknownSync(UserIdSchema)('u_rep');
  const otherUserId = Schema.decodeUnknownSync(UserIdSchema)('u_other');
  const mgrUserId = Schema.decodeUnknownSync(UserIdSchema)('u_mgr');

  const DealClosed = Rejection.define('DealClosed', {
    dealId: DealIdSchema,
    reason: Schema.String,
  });
  const BudgetTooLow = Rejection.define('BudgetTooLow', {
    httpStatus: 422,
    message: 'Minimum deal amount is 100',
  });
  const WrongRejection = Rejection.define('WrongRejection', {
    httpStatus: 400,
    message: 'Unrelated error',
  });

  const MinAmountInvariant = Invariant.define('MinDealAmount', {
    message: 'Deal amount must be at least 100',
    check: (rec) => Number(rec.amount ?? 0) >= 100,
    rejection: BudgetTooLow,
  });

  const CustomerBase = Entity('Customer', {
    id: CustomerIdSchema,
    name: Schema.NonEmptyString.pipe(primary),
    email: Schema.String,
  });

  const Deal = Entity(
    'Deal',
    {
      id: DealIdSchema,
      title: Schema.NonEmptyString.pipe(primary),
      customer: CustomerIdSchema,
      amount: Schema.Number.check(Schema.isGreaterThan(0)),
      stage: StageSchema,
      ownerId: UserIdSchema,
      secretNote: Schema.optional(Schema.String),
      closedAt: Schema.optional(Schema.String),
    },
    { invariants: [MinAmountInvariant] }
  ).computed((f) => ({
    wonRevenue: Formula.if(f.stage.eq('Won'), f.amount, 0),
  }));

  const Customer = CustomerBase.computed((_f, e) => ({
    totalWon: rollup(e.from(Deal, 'customer').wonRevenue, 'sum'),
  }));

  const Invoice = Entity('Invoice', {
    id: InvoiceIdSchema,
    invoiceNo: Schema.NonEmptyString.pipe(primary),
    dealId: DealIdSchema,
    amount: Schema.Number,
  });

  const AuditLog = Entity('AuditLog', {
    title: Schema.NonEmptyString.pipe(primary),
    kind: Schema.String,
    detail: Schema.optional(Schema.String),
  });

  const WinReceiptSchema = Schema.Struct({
    id: DealIdSchema,
    title: Schema.NonEmptyString,
    customer: CustomerIdSchema,
    amount: Schema.Number,
    invoiceNo: Schema.String,
  });
  const DealWonEvent = Event.domain('DealWonEvent', Deal, WinReceiptSchema);

  const HourlySweepEvent = Event.scheduled('HourlySweepEvent', { cron: '0 * * * *' });

  const ExternalBilling = ExternalService.define('ExternalBilling', {
    operations: {
      issueInvoice: {
        input: Schema.Struct({ dealId: DealIdSchema, amount: Schema.Number }),
        output: Schema.Struct({ invoiceNo: Schema.NonEmptyString }),
      },
      refundInvoice: {
        input: Schema.Struct({ invoiceNo: Schema.String }),
        output: Schema.Struct({ refunded: Schema.Boolean }),
      },
    },
  });

  const managerOnly = Auth.authorize('ManagerOnly', {
    roles: ['manager'],
  });

  const dealBoardAuth = Auth.authorize('DealBoardAuth', {
    target: Deal,
    roles: ['manager', 'rep'],
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.hideFields(['secretNote'], { forAllActors: true });
        yield* ctx.allowIf(ctx.actor.hasRole('manager'));
        yield* ctx.requireRecord((f) => f.ownerId.eq(ctx.actor.userId));
      }),
  });

  const CreateDeal = Command.create('CreateDeal', {
    target: Deal,
    auth: dealBoardAuth,
    input: Schema.Struct({
      title: Schema.NonEmptyString,
      customer: CustomerIdSchema,
      amount: Schema.Number,
      stage: StageSchema,
      ownerId: UserIdSchema,
      secretNote: Schema.optional(Schema.String),
    }),
    rejects: [BudgetTooLow],
  });

  const AdvanceToProposal = Command.transition('AdvanceToProposal', {
    target: Deal,
    field: 'stage',
    from: ['Lead'],
    to: 'Proposal',
  });

  const CreateInvoice = Command.create('CreateInvoice', {
    target: Invoice,
    input: Schema.Struct({
      invoiceNo: Schema.NonEmptyString,
      dealId: DealIdSchema,
      amount: Schema.Number,
    }),
  });

  const CloseWonWithBilling = Command.custom('CloseWonWithBilling', {
    target: Deal,
    auth: managerOnly,
    input: Schema.Struct({ id: DealIdSchema }),
    emits: [DealWonEvent],
    rejects: [DealClosed],
    decide: (ctx, input) =>
      Effect.gen(function* () {
        const deal = yield* ctx.load(Deal, input.id);
        if (!deal) {
          return yield* Effect.fail(new DealClosed({ dealId: input.id, reason: 'Missing deal' }));
        }
        if (deal.stage === 'Won' || deal.stage === 'Lost') {
          return yield* Effect.fail(
            new DealClosed({ dealId: input.id, reason: `Already ${String(deal.stage)}` })
          );
        }
        const clock = yield* DomainClockService;
        const now = yield* clock.now();
        const invoice = yield* ExternalBilling.use((b) =>
          b.issueInvoice({ dealId: input.id, amount: Number(deal.amount) })
        );
        const sinkOpt = yield* Effect.serviceOption(StoryAuditSink);
        if (sinkOpt._tag === 'Some') {
          yield* sinkOpt.value.recordEvent(`closed:${input.id}`);
        }
        const updated = yield* ctx.patch(Deal, input.id, {
          stage: 'Won',
          closedAt: now.toISOString(),
        });
        yield* ctx.emit(DealWonEvent, {
          id: input.id,
          title: deal.title,
          customer: deal.customer,
          amount: Number(deal.amount),
          invoiceNo: invoice.invoiceNo,
        });
        return updated;
      }),
  });

  const CreateInvoiceOnWonPolicy = Policy.on('CreateInvoiceOnWonPolicy', {
    event: DealWonEvent,
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.dispatch(CreateInvoice, {
          invoiceNo: ctx.tpl`INV-${ctx.trigger.id}`,
          dealId: ctx.trigger.id,
          amount: ctx.trigger.amount,
        });
      }),
  });

  const NotifyBigWinWorkflow = Workflow.define('NotifyBigWinWorkflow', {
    on: DealWonEvent,
    run: (ctx) =>
      Effect.gen(function* () {
        const custs = yield* ctx.getRecords(Customer, {
          where: (f) => f.email.isNotEmpty(),
          take: 1,
        });
        const draft = yield* ctx.aiGenerate({
          prompt: ctx.tpl`Celebrate ${ctx.trigger.amount} deal ${ctx.trigger.title}`,
        });
        yield* ctx.repeat(custs, (itemCtx) =>
          ctx.sendEmail({
            to: itemCtx.item.email,
            subject: ctx.tpl`Invoice ${ctx.trigger.id}`,
            body: draft.text,
          })
        );
        yield* ctx.httpRequest({
          method: 'POST',
          url: 'https://hooks.acme.example/deal-won',
          body: {
            dealId: ctx.trigger.id,
            customerId: ctx.trigger.customer,
          },
        });
      }),
  });

  const HourlySweepWorkflow = Workflow.define('HourlySweepWorkflow', {
    on: HourlySweepEvent,
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.createRecord(AuditLog, {
          title: 'Hourly sweep executed',
          kind: 'sweep',
          detail: 'Automated scheduled tick',
        });
      }),
  });

  const DailyDigestRoutine = Routine.schedule('DailyDigestRoutine', {
    cron: '0 9 * * *',
    goal: 'Summarize daily pipeline activity',
  });

  const compensationTrace: string[] = [];
  const FulfillmentRejected = Rejection.define('FulfillmentRejected', {
    httpStatus: 409,
    message: 'Payment gateway declined',
  });

  const FulfillDealSaga = Saga.define('FulfillDealSaga', {
    input: Schema.Struct({
      dealId: DealIdSchema,
      shouldFailPayment: Schema.optional(Schema.Boolean),
    }),
    rejects: [FulfillmentRejected],
    steps: [
      {
        name: 'reserveSlot',
        execute: (_ctx, inp) => Effect.succeed({ slotId: `slot_${inp.dealId}` }),
        compensate: () =>
          Effect.sync(() => {
            compensationTrace.push('reserveSlot');
          }),
      },
      {
        name: 'createLedger',
        execute: (_ctx, inp) => Effect.succeed({ ledgerId: `ldg_${inp.dealId}` }),
        compensate: () =>
          Effect.sync(() => {
            compensationTrace.push('createLedger');
          }),
      },
      {
        name: 'capturePayment',
        execute: (_ctx, inp) =>
          inp.shouldFailPayment
            ? Effect.fail(new FulfillmentRejected())
            : Effect.succeed({ paid: true }),
        compensate: () =>
          Effect.sync(() => {
            compensationTrace.push('capturePayment');
          }),
      },
    ],
    finalize: (state, inp) => {
      const slot =
        typeof state.reserveSlot === 'object' && state.reserveSlot !== null
          ? Object.getOwnPropertyDescriptor(state.reserveSlot, 'slotId')?.value
          : undefined;
      const ledger =
        typeof state.createLedger === 'object' && state.createLedger !== null
          ? Object.getOwnPropertyDescriptor(state.createLedger, 'ledgerId')?.value
          : undefined;
      return {
        dealId: inp.dealId,
        slotId: typeof slot === 'string' ? slot : '',
        ledgerId: typeof ledger === 'string' ? ledger : '',
        completed: true,
      };
    },
  });

  const DealQueryFilterSchema = Schema.Struct({
    stage: Schema.optional(StageSchema),
    minAmount: Schema.optional(Schema.Number),
  });

  const VisibleDealsQuery = Query.records('VisibleDeals', {
    from: Deal,
    auth: dealBoardAuth,
    input: DealQueryFilterSchema,
    select: (f) => [f.title, f.customer, f.amount, f.stage, f.ownerId, f.secretNote],
    where: (f) => [f.stage.eqParam('stage', true), f.amount.gteParam('minAmount', true)],
  });

  const PipelineByStageQuery = Query.aggregate('PipelineByStage', {
    from: Deal,
    groupBy: (f) => [f.stage],
    metrics: (f) => ({ dealCount: count(), totalAmount: f.amount.sum() }),
  });

  const DealBoardPage = Page('DealBoardPage', {
    route: '/deals',
    title: 'Deals Board',
    auth: dealBoardAuth,
    params: Schema.Struct({ stage: Schema.optional(StageSchema) }),
    queries: {
      deals: VisibleDealsQuery,
      summary: PipelineByStageQuery,
    },
    actions: {
      createDeal: CreateDeal,
      closeDeal: CloseWonWithBilling,
    },
  });

  const WonProjectionEntity = Entity('WonProjection', {
    key: Schema.NonEmptyString.pipe(primary),
    wonTotal: Schema.Number,
  });

  const WonProjection = Projection.on('WonProjection', {
    onEvent: DealWonEvent,
    writesTo: WonProjectionEntity,
    apply: (store, payload) => {
      store.upsertIncrement(
        { key: String(payload.customer) },
        { wonTotal: Number(payload.amount) }
      );
    },
  });

  const model = assembleModel('AlchemyCrm', [
    {
      CustomerIdSchema,
      DealIdSchema,
      InvoiceIdSchema,
      DealClosed,
      BudgetTooLow,
      WrongRejection,
      Customer,
      Deal,
      Invoice,
      AuditLog,
      WonProjectionEntity,
      DealWonEvent,
      HourlySweepEvent,
      ExternalBilling,
      CreateDeal,
      AdvanceToProposal,
      CreateInvoice,
      CloseWonWithBilling,
      CreateInvoiceOnWonPolicy,
      NotifyBigWinWorkflow,
      HourlySweepWorkflow,
      DailyDigestRoutine,
      FulfillDealSaga,
      VisibleDealsQuery,
      PipelineByStageQuery,
      DealBoardPage,
      WonProjection,
    },
  ]);

  return {
    model,
    CustomerIdSchema,
    DealIdSchema,
    InvoiceIdSchema,
    UserIdSchema,
    repUserId,
    otherUserId,
    mgrUserId,
    DealClosed,
    BudgetTooLow,
    WrongRejection,
    FulfillmentRejected,
    Customer,
    Deal,
    Invoice,
    AuditLog,
    DealWonEvent,
    ExternalBilling,
    CreateDeal,
    AdvanceToProposal,
    CloseWonWithBilling,
    CreateInvoiceOnWonPolicy,
    NotifyBigWinWorkflow,
    HourlySweepWorkflow,
    DailyDigestRoutine,
    FulfillDealSaga,
    VisibleDealsQuery,
    PipelineByStageQuery,
    DealBoardPage,
    compensationTrace,
  };
}

// ---------------------------------------------------------------------------
// 3. Unified Story Engine Verification: Memory + PGlite + HTTP + Reports
// ---------------------------------------------------------------------------

describe('Unified User-Business Story Engine across memory, pglite, and http', () => {
  it('runs full business stories with Page auth, decide, custom Invariant, Policy, Workflow, ExternalService, Saga LIFO, advanceTime, and report generation in memory mode', async () => {
    const f = createAlchemyCrmFixture();
    const auditEvents: string[] = [];

    const coreLifecycleStory = Story.define(
      'Manager closes proposal deal -> issues invoice, runs policy & workflow, updates rollup',
      {
        feature: 'Deal Closing',
        actor: 'Sales Manager',
        goal: 'Close qualified proposals cleanly with automated billing and notifications',
        tags: ['crm', 'billing', 'smoke'],
        acceptanceCriteria: [
          'Anonymous visitors cannot load DealBoardPage (401)',
          'Sales reps only see owned deals and secretNote is masked',
          'Closing a proposal emits DealWonEvent, triggers Policy + Workflow, and rolls up Customer.totalWon',
        ],
      }
    )
      .given(
        Seed.dataset([
          Seed.entity(f.Customer, [
            { $id: 'acme', name: 'Acme Corp', email: 'buyer@acme.example' },
          ]),
          Seed.entity(f.Deal, [
            {
              $id: 'd_rep',
              title: 'Rep Proposal',
              customer: Seed.ref('acme'),
              amount: 2500,
              stage: 'Proposal',
              ownerId: f.repUserId,
              secretNote: 'Internal discount cap 12%',
            },
            {
              $id: 'd_other',
              title: 'Other Rep Deal',
              customer: Seed.ref('acme'),
              amount: 4000,
              stage: 'Lead',
              ownerId: f.otherUserId,
              secretNote: 'Competitor intel',
            },
          ]),
        ])
      )
      .withMocks({
        clock: { initialTime: '2026-06-01T08:00:00.000Z' },
        ai: { defaultResponse: 'Congratulations on closing the deal!' },
        http: {
          responses: { 'hooks.acme.example/deal-won': { status: 202, body: { accepted: true } } },
        },
      })
      .provide(StoryAuditSink, {
        recordEvent: (msg) =>
          Effect.sync(() => {
            auditEvents.push(msg);
          }),
      })
      .stubExternal(f.ExternalBilling, 'issueInvoice', ({ dealId }) => ({
        invoiceNo: `INV-${dealId}`,
      }))
      .anonymous()
      .visitPage(f.DealBoardPage)
      .expectPageDenied('Unauthorized')
      .as({ userId: 'u_rep', roles: ['rep'], email: 'rep@acme.example' })
      .visitPage(f.DealBoardPage)
      .expectPageAllowed()
      .expectPageData('deals', (res) => {
        expect(res.rows).toHaveLength(1);
        expect(res.rows[0]?.title).toBe('Rep Proposal');
      })
      .expectHidden(['secretNote'])
      .as({ userId: 'u_mgr', roles: ['manager'], email: 'mgr@acme.example' })
      .when(f.CreateDeal, {
        title: 'Low Budget Deal',
        customer: '$acme',
        amount: 20,
        stage: 'Lead',
        ownerId: f.mgrUserId,
      })
      .expectReject(f.BudgetTooLow)
      .when(f.CloseWonWithBilling, { id: '$d_rep' })
      .expectOk()
      .expectReplied((reply) => {
        expect(reply).toMatchObject({ stage: 'Won' });
      })
      .expectEmitted(f.DealWonEvent, (payload) => payload.amount === 2500)
      .expectExternalCall(
        f.ExternalBilling,
        'issueInvoice',
        (call) => call.operation === 'issueInvoice'
      )
      .expectPolicy(f.CreateInvoiceOnWonPolicy, { fired: true })
      .expectWorkflow(f.NotifyBigWinWorkflow, {
        fired: true,
        actions: ['getRecords', 'aiGenerate', 'sendEmail', 'httpRequest'],
      })
      .expectEmailSent((e) => e.to === 'buyer@acme.example' && e.subject.includes('Invoice d_rep'))
      .expectHttpCalled((req) => req.url.includes('hooks.acme.example/deal-won'))
      .expectAiCalled((c) => c.prompt.includes('2500'))
      .expectRecord(f.Customer, '$acme', (cust) => expect(cust.totalWon).toBe(2500))
      .when(f.CloseWonWithBilling, { id: '$d_rep' })
      .expectReject(f.DealClosed, (err) => {
        expect(err._tag).toBe('DealClosed');
        expect(err.reason).toContain('Already Won');
      });

    const sagaAndClockStory = Story.define(
      'Fulfillment saga LIFO compensation + advanceTime scheduled workflows & routines',
      {
        feature: 'Fulfillment & Automation',
        actor: 'System Operator',
        goal: 'Compensate failed sagas in LIFO order and execute scheduled sweeps when time advances',
        tags: ['saga', 'clock'],
        acceptanceCriteria: [
          'Failed saga compensates completed steps in strict reverse LIFO order',
          'Advancing clock by 2h executes HourlySweepWorkflow and DailyDigestRoutine',
        ],
      }
    )
      .given(
        Seed.dataset([
          Seed.entity(f.Customer, [{ $id: 'c1', name: 'Beta LLC', email: 'ops@beta.example' }]),
          Seed.entity(f.Deal, [
            {
              $id: 'd1',
              title: 'Enterprise Plan',
              customer: Seed.ref('c1'),
              amount: 9000,
              stage: 'Lead',
              ownerId: f.mgrUserId,
            },
          ]),
        ])
      )
      .withMocks({
        clock: { initialTime: '2026-06-01T08:00:00.000Z' },
        ai: { defaultResponse: 'Daily pipeline summary generated' },
      })
      .as({ userId: 'u_mgr', roles: ['manager'] })
      .whenSaga(f.FulfillDealSaga, { dealId: '$d1', shouldFailPayment: true })
      .expectReject(f.FulfillmentRejected)
      .expectSagaCompensated(f.FulfillDealSaga, ['createLedger', 'reserveSlot'])
      .whenSaga(f.FulfillDealSaga, { dealId: '$d1', shouldFailPayment: false })
      .expectReplied((out) => {
        expect(out.completed).toBe(true);
        expect(out.slotId).toContain('slot_');
      })
      .when(f.AdvanceToProposal, { id: '$d1' })
      .expectOk()
      .when(f.AdvanceToProposal, { id: '$d1' })
      .expectReject('InvalidTransition')
      .advanceTime('2h')
      .expectWorkflow(f.HourlySweepWorkflow, { fired: true, minCount: 2 })
      .expectWorkflow(f.DailyDigestRoutine, { fired: true, minCount: 1 })
      .expectRecord(f.AuditLog, (r) => r.kind === 'sweep')
      .expectAiCalled((c) => c.prompt.includes('Summarize daily pipeline'));

    const summary = await runDomainStories(f.model, [coreLifecycleStory, sagaAndClockStory], {
      mode: 'memory',
    });

    expect(summary.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(2);
    expect(summary.mode).toBe('memory');
    expect(auditEvents).toEqual(['closed:d_rep']);
    expect(f.compensationTrace).toEqual(['createLedger', 'reserveSlot']);

    const report = buildStoriesReport(summary);
    expect(report.total).toBe(2);
    expect(report.passed).toBe(2);
    expect(report.passRate).toBe(1);
    expect(report.features).toHaveLength(2);
    expect(report.tags.crm).toBe(1);
    expect(report.tags.saga).toBe(1);

    const md = renderStoriesMarkdown('AlchemyCrm', summary);
    expect(md).toContain('# AlchemyCrm — Stories Verification Report');
    expect(md).toContain('## Feature: Deal Closing (1/1)');
    expect(md).toContain('- [x] Anonymous visitors cannot load DealBoardPage (401)');
  });

  it('executes the same stories cleanly against embedded PGlite Postgres (mode: pglite)', async () => {
    const f = createAlchemyCrmFixture();

    const pgliteStory = Story.define(
      'PGlite executes Page auth, Command.decide, DataQueryService, Policy.on, Saga, and advanceTime',
      {
        feature: 'PGlite End-to-End',
        actor: 'Sales Manager',
        goal: 'Verify full database persistence and SQL DataQuery filtering via PGlite layer',
        tags: ['pglite', 'integration'],
      }
    )
      .given(
        Seed.dataset([
          Seed.entity(f.Customer, [{ $id: 'pg_acme', name: 'PG Acme', email: 'pg@acme.example' }]),
          Seed.entity(f.Deal, [
            {
              $id: 'pg_d1',
              title: 'PG Proposal',
              customer: Seed.ref('pg_acme'),
              amount: 3200,
              stage: 'Proposal',
              ownerId: f.repUserId,
              secretNote: 'Confidential PG note',
            },
            {
              $id: 'pg_d2',
              title: 'PG Other Deal',
              customer: Seed.ref('pg_acme'),
              amount: 1500,
              stage: 'Lead',
              ownerId: f.otherUserId,
              secretNote: 'Other secret',
            },
          ]),
        ])
      )
      .withMocks({
        clock: { initialTime: '2026-06-01T08:00:00.000Z' },
        ai: { defaultResponse: 'PG AI message' },
        http: { responses: { 'hooks.acme.example/deal-won': { status: 200, body: { ok: true } } } },
      })
      .stubExternal(f.ExternalBilling, 'issueInvoice', ({ dealId }) => ({
        invoiceNo: `PGINV-${dealId}`,
      }))
      .as({ userId: 'u_rep', roles: ['rep'], email: 'rep@acme.example' })
      .visitPage(f.DealBoardPage)
      .expectPageAllowed()
      .expectPageData('deals', (res) => {
        expect(res.rows).toHaveLength(1);
        expect(res.rows[0]?.title).toBe('PG Proposal');
      })
      .expectHidden(['secretNote'])
      .query(f.VisibleDealsQuery, { stage: 'Proposal' })
      .expectRows((rows) => {
        expect(rows).toHaveLength(1);
        expect(rows[0]?.amount).toBe(3200);
      })
      .expectHidden(['secretNote'])
      .as({ userId: 'u_mgr', roles: ['manager'], email: 'mgr@acme.example' })
      .when(f.CloseWonWithBilling, { id: '$pg_d1' })
      .expectOk()
      .expectPolicy(f.CreateInvoiceOnWonPolicy, { fired: true })
      .expectWorkflow(f.NotifyBigWinWorkflow, { fired: true })
      .expectRecord(f.Customer, '$pg_acme', (c) => expect(c.totalWon).toBe(3200))
      .whenSaga(f.FulfillDealSaga, { dealId: '$pg_d2', shouldFailPayment: true })
      .expectSagaCompensated(f.FulfillDealSaga, ['createLedger', 'reserveSlot'])
      .advanceTime('2h')
      .expectWorkflow(f.HourlySweepWorkflow, { fired: true, minCount: 2 })
      .expectRecord(f.AuditLog, (r) => r.kind === 'sweep');

    const summary = await runDomainStories(f.model, [pgliteStory], { mode: 'pglite' });
    expect(summary.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(1);
    expect(summary.mode).toBe('pglite');
  }, 120_000);

  it('executes visitPage, when, query, and signed app_session cookies against an HTTP handler (mode: http)', async () => {
    const f = createAlchemyCrmFixture();
    const secret = 'test-http-story-secret-123';
    const deals = new Map<string, Record<string, unknown>>([
      [
        'deal_http_1',
        {
          id: 'deal_http_1',
          title: 'HTTP Proposal',
          customer: 'cust_http_1',
          amount: 4500,
          stage: 'Proposal',
          ownerId: 'u_rep',
          secretNote: 'Top secret HTTP note',
        },
      ],
      [
        'deal_http_2',
        {
          id: 'deal_http_2',
          title: 'HTTP Other Deal',
          customer: 'cust_http_1',
          amount: 800,
          stage: 'Lead',
          ownerId: 'u_other',
          secretNote: 'Other secret',
        },
      ],
    ]);

    function decodeB64Url(str: string): Uint8Array {
      const padded = str.replace(/-/g, '+').replace(/_/g, '/');
      const pad = (4 - (padded.length % 4)) % 4;
      const bin = atob(padded + '='.repeat(pad));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }

    async function verifyRequestJwt(
      req: Request
    ): Promise<{ readonly userId: string; readonly roles: ReadonlyArray<string> } | null> {
      const cookieHeader = req.headers.get('cookie') ?? '';
      let token = '';
      for (const seg of cookieHeader.split(';')) {
        const eq = seg.indexOf('=');
        if (eq > 0 && seg.slice(0, eq).trim() === 'app_session') {
          token = decodeURIComponent(seg.slice(eq + 1).trim());
        }
      }
      if (!token) {
        const auth = req.headers.get('authorization') ?? '';
        if (auth.startsWith('Bearer ')) token = auth.slice(7).trim();
      }
      if (!token) return null;
      const [h, p, s] = token.split('.');
      if (!h || !p || !s) return null;
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(enc.encode(secret)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify']
      );
      const sigBytes = decodeB64Url(s);
      const valid = await crypto.subtle.verify(
        'HMAC',
        key,
        new Uint8Array(sigBytes),
        new Uint8Array(enc.encode(`${h}.${p}`))
      );
      if (!valid) return null;
      const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeB64Url(p)));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const userId = 'userId' in parsed && typeof parsed.userId === 'string' ? parsed.userId : '';
      const rawRoles = 'roles' in parsed && Array.isArray(parsed.roles) ? parsed.roles : [];
      const roles = rawRoles.filter((r): r is string => typeof r === 'string');
      return userId ? { userId, roles } : null;
    }

    const fetchHandler = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      const session = await verifyRequestJwt(req);
      if (!session) {
        return Response.json(
          { ok: false, error: { _tag: 'Unauthorized', message: 'Authentication required' } },
          { status: 401 }
        );
      }
      if (url.pathname === '/api/domain/page/DealBoardPage') {
        if (!session.roles.includes('manager') && !session.roles.includes('rep')) {
          return Response.json(
            { ok: false, error: { _tag: 'Forbidden', message: 'Requires manager or rep role' } },
            { status: 403 }
          );
        }
        const visible = Array.from(deals.values())
          .filter((d) => session.roles.includes('manager') || d.ownerId === session.userId)
          .map(({ secretNote: _hidden, ...rest }) => rest);
        return Response.json({
          ok: true,
          data: {
            page: 'DealBoardPage',
            route: '/deals',
            data: {
              deals: {
                query: 'VisibleDeals',
                rows: visible,
                total: visible.length,
                hiddenFields: ['secretNote'],
              },
            },
            hiddenFields: ['secretNote'],
          },
        });
      }
      if (url.pathname === '/api/domain/query/VisibleDeals') {
        const stageParam = url.searchParams.get('stage');
        const visible = Array.from(deals.values())
          .filter(
            (d) =>
              (session.roles.includes('manager') || d.ownerId === session.userId) &&
              (!stageParam || d.stage === stageParam)
          )
          .map(({ secretNote: _hidden, ...rest }) => rest);
        return Response.json({ ok: true, data: visible, hiddenFields: ['secretNote'] });
      }
      if (req.method === 'POST' && url.pathname === '/api/domain/command/CloseWonWithBilling') {
        if (!session.roles.includes('manager')) {
          return Response.json(
            { ok: false, error: { _tag: 'Forbidden', message: 'Only managers allowed' } },
            { status: 403 }
          );
        }
        const rawBody: unknown = await req.json();
        const recId =
          rawBody &&
          typeof rawBody === 'object' &&
          'id' in rawBody &&
          typeof rawBody.id === 'string'
            ? rawBody.id
            : '';
        const existing = deals.get(recId);
        if (!existing) {
          return Response.json(
            { ok: false, error: { _tag: 'NotFound', message: 'Missing deal' } },
            { status: 404 }
          );
        }
        if (existing.stage === 'Won') {
          return Response.json(
            { ok: false, error: { _tag: 'DealClosed', message: 'Already Won' } },
            { status: 422 }
          );
        }
        const updated = { ...existing, stage: 'Won' };
        deals.set(recId, updated);
        return Response.json({
          ok: true,
          data: updated,
          emittedEvents: [
            {
              name: 'DealWonEvent',
              payload: {
                id: recId,
                title: String(existing.title),
                customer: String(existing.customer),
                amount: existing.amount,
                invoiceNo: 'HTTP-INV-1',
              },
            },
          ],
        });
      }
      if (url.pathname.startsWith('/api/domain/record/Deal/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/domain/record/Deal/'.length));
        const rec = deals.get(id);
        return rec
          ? Response.json({ ok: true, data: rec })
          : Response.json(
              { ok: false, error: { _tag: 'NotFound', message: 'Not found' } },
              { status: 404 }
            );
      }
      return Response.json(
        { ok: false, error: { _tag: 'NotFound', message: 'Not found' } },
        { status: 404 }
      );
    };

    const httpStory = Story.define(
      'HTTP handler verifies signed JWT sessions, pages, queries, and commands',
      {
        feature: 'HTTP Transport Verification',
        actor: 'Browser & API Client',
        goal: 'Verify end-to-end signed app_session authentication and routes',
        tags: ['http'],
      }
    )
      .anonymous()
      .visitPage(f.DealBoardPage)
      .expectPageDenied('Unauthorized')
      .as({ userId: 'u_guest', roles: ['viewer'] })
      .visitPage(f.DealBoardPage)
      .expectPageDenied('Forbidden')
      .as({ userId: 'u_rep', roles: ['rep'] })
      .visitPage(f.DealBoardPage)
      .expectPageAllowed()
      .expectPageData('deals', (res) => {
        expect(res.rows).toHaveLength(1);
        expect(res.rows[0]?.title).toBe('HTTP Proposal');
      })
      .expectHidden(['secretNote'])
      .when(f.CloseWonWithBilling, { id: '$deal_http_1' })
      .expectReject('Forbidden')
      .as({ userId: 'u_mgr', roles: ['manager'] })
      .when(f.CloseWonWithBilling, { id: '$deal_http_1' })
      .expectOk()
      .expectReplied((r) => {
        expect(r).toMatchObject({ stage: 'Won' });
      })
      .expectEmitted(f.DealWonEvent, (p) => p.amount === 4500)
      .query(f.VisibleDealsQuery, { stage: 'Won' })
      .expectRows((rows) => {
        expect(rows).toHaveLength(1);
        expect(rows[0]?.title).toBe('HTTP Proposal');
      })
      .expectHidden(['secretNote'])
      .expectRecord(f.Deal, '$deal_http_1', (rec) => expect(rec.stage).toBe('Won'))
      .when(f.CloseWonWithBilling, { id: '$deal_http_1' })
      .expectReject(f.DealClosed);

    const summary = await runDomainStories(f.model, [httpStory], {
      mode: 'http',
      http: {
        handler: fetchHandler,
        sessionSecret: secret,
      },
    });
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(1);
    expect(summary.mode).toBe('http');
  });

  it('enforces compile-time safety against cross-entity Branded ID swaps, invalid Story inputs, and undeclared Rejections', () => {
    const f = createAlchemyCrmFixture();
    const customerId = Schema.decodeUnknownSync(f.CustomerIdSchema)('cust_1');
    const dealId = Schema.decodeUnknownSync(f.DealIdSchema)('deal_1');

    // Static compile-time check block verified by tsc --noEmit
    const verifyCompileTimeSafety = () => {
      // 1. Cross-entity Branded ID swaps fail tsc
      // @ts-expect-error: CustomerId cannot be passed to a command expecting DealId
      Story.when(f.CloseWonWithBilling, { id: customerId });

      Story.when(f.CreateDeal, {
        title: 'Bad',
        // @ts-expect-error: DealId cannot be passed to CreateDeal customer (CustomerId)
        customer: dealId,
        amount: 500,
        stage: 'Lead',
        ownerId: f.mgrUserId,
      });

      // @ts-expect-error: CustomerId cannot be passed to Story.expectRecord(Deal, ...)
      Story.expectRecord(f.Deal, customerId);

      // @ts-expect-error: Typed Customer ref cannot be passed to Story.expectRecord(Deal, ...)
      Story.expectRecord(f.Deal, Story.ref(f.Customer, 'acme'));

      // @ts-expect-error: CustomerId cannot be passed to FulfillDealSaga expecting DealId
      Story.whenSaga(f.FulfillDealSaga, { dealId: customerId });

      // 2. Invalid Story inputs fail tsc
      Story.when(f.CreateDeal, {
        title: 'Bad amount',
        customer: customerId,
        // @ts-expect-error: amount must be number, not string
        amount: 'five-hundred',
        stage: 'Lead',
        ownerId: f.mgrUserId,
      });

      // @ts-expect-error: invalid stage enum value on VisibleDealsQuery
      Story.query(f.VisibleDealsQuery, { stage: 'NonExistentStage' });

      Story.define('bad-page-alias')
        .visitPage(f.DealBoardPage)
        // @ts-expect-error: invalid query alias on DealBoardPage
        .expectPageData('nonExistentAlias', () => {});

      // 3. Undeclared Rejection assertions fail tsc
      Story.define('bad-reject-tag')
        .when(f.CloseWonWithBilling, { id: dealId })
        // @ts-expect-error: undeclared string tag rejected on command chain
        .expectReject('TotallyUndeclaredRejection');

      Story.define('bad-reject-class')
        .when(f.CloseWonWithBilling, { id: dealId })
        // @ts-expect-error: WrongRejection was not declared in CloseWonWithBilling.rejects
        .expectReject(f.WrongRejection);

      // @ts-expect-error: standalone expectReject rejects arbitrary undeclared string tags
      Story.expectReject('BogusUntypedTag');

      Story.define('bad-reply-prop')
        .when(f.CloseWonWithBilling, { id: dealId })
        .expectReplied((reply) => {
          // @ts-expect-error: nonexistent field on CloseWonWithBilling reply (Deal)
          return reply.nonExistentField;
        });

      Story.define('bad-row-prop')
        .query(f.VisibleDealsQuery, { stage: 'Won' })
        .expectRows((rows) => {
          // @ts-expect-error: nonexistent column on VisibleDealsQuery row
          return rows[0]?.nonExistentColumn;
        });
    };

    expect(typeof verifyCompileTimeSafety).toBe('function');

    // Verify valid compile-time IR compilation succeeds cleanly
    const ir = compileDomainSync(f.model);
    expect(ir.commands.length).toBeGreaterThanOrEqual(4);
    expect(ir.pages.some((p) => p.name === 'DealBoardPage')).toBe(true);
  });

  it('executes cli check and story (--mode memory|pglite, --report) with domain-strict lint enforcement', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'v2-domain-cli-story-'));
    try {
      const indexEntry = resolve(import.meta.dirname, 'index');
      const rawRelEntry = relative(tempDir, indexEntry).replace(/\\/g, '/');
      const relIndexEntry =
        rawRelEntry.startsWith('./') || rawRelEntry.startsWith('../')
          ? rawRelEntry
          : `./${rawRelEntry}`;
      const goodFile = join(tempDir, 'good.domain.ts');
      const badFile = join(tempDir, 'bad.domain.ts');
      const reportMdPath = join(tempDir, 'STORIES.md');
      const reportJsonPath = join(tempDir, 'stories-report.json');

      writeFileSync(
        goodFile,
        `import * as Schema from 'effect/Schema';
import { assembleModel, Command, Entity, primary, Seed, Story } from ${JSON.stringify(relIndexEntry)};

export const TicketIdSchema = Schema.NonEmptyString.pipe(Schema.brand('TicketId'));
export const Ticket = Entity('Ticket', {
  id: TicketIdSchema,
  title: Schema.NonEmptyString.pipe(primary),
  done: Schema.Boolean,
});
export const CreateTicket = Command.create('CreateTicket', { target: Ticket });
export const model = assembleModel('CliSmokeApp', [{ TicketIdSchema, Ticket, CreateTicket }]);
export const ticketStory = Story.define('Creates a ticket via CLI runner', {
  feature: 'Tickets',
  actor: 'Operator',
})
  .given(Seed.dataset([]))
  .when(CreateTicket, { title: 'Verify CLI', done: true })
  .expectOk((reply) => {
    if (reply.title !== 'Verify CLI') throw new Error('Unexpected title');
  });
`,
        'utf8'
      );

      writeFileSync(
        badFile,
        `export interface DisallowedInterface { readonly id: string; }\n`,
        'utf8'
      );

      const checkOk = await runDomainCli(['check', goodFile]);
      expect(checkOk).toBe(0);

      const memCode = await runDomainCli([
        'story',
        goodFile,
        '--mode',
        'memory',
        '--report',
        reportMdPath,
      ]);
      expect(memCode).toBe(0);
      const mdContent = readFileSync(reportMdPath, 'utf8');
      expect(mdContent).toContain('# CliSmokeApp — Stories Verification Report');
      expect(mdContent).toContain('Creates a ticket via CLI runner');

      const pgCode = await runDomainCli([
        'story',
        goodFile,
        '--mode',
        'pglite',
        '--report',
        reportJsonPath,
      ]);
      expect(pgCode).toBe(0);
      const jsonReportRaw: unknown = JSON.parse(readFileSync(reportJsonPath, 'utf8'));
      expect(jsonReportRaw).toMatchObject({
        mode: 'pglite',
        total: 1,
        passed: 1,
        failed: 0,
      });

      const lintFailCode = await runDomainCli(['check', badFile]);
      expect(lintFailCode).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("supports plural and long duration units in advanceTime('30 days'), advancing both DomainClockService.now() and ctx.now(), and records HTTP advanceTime detail", async () => {
    expect(parseStoryDurationMs('500 milliseconds')).toBe(500);
    expect(parseStoryDurationMs('10 seconds')).toBe(10_000);
    expect(parseStoryDurationMs('5 minutes')).toBe(300_000);
    expect(parseStoryDurationMs('2 hours')).toBe(7_200_000);
    expect(parseStoryDurationMs('30 days')).toBe(30 * 86_400_000);
    expect(parseStoryDurationMs('2 weeks')).toBe(2 * 604_800_000);

    const VoucherIdSchema = Schema.NonEmptyString.pipe(Schema.brand('VoucherId'));
    const VoucherExpired = Rejection.define(
      'VoucherExpired',
      {
        voucherId: VoucherIdSchema,
        serviceNow: Schema.String,
        ctxNow: Schema.String,
      },
      { httpStatus: 422 }
    );

    const Voucher = Entity('Voucher', {
      id: VoucherIdSchema,
      code: Schema.NonEmptyString.pipe(primary),
      expiresAt: Schema.String,
      redeemedAt: Schema.optional(Schema.String),
      serviceCheckedAt: Schema.optional(Schema.String),
    });

    const redeemVoucher = Command.custom('redeemVoucher', {
      target: Voucher,
      input: Schema.Struct({ id: VoucherIdSchema }),
      rejects: [VoucherExpired],
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const clock = yield* DomainClockService;
          const serviceNow = yield* clock.now();
          const ctxNow = yield* ctx.now();
          const voucher = yield* ctx.load(Voucher, input.id);
          if (!voucher) {
            return yield* Effect.fail(
              new VoucherExpired({
                voucherId: input.id,
                serviceNow: serviceNow.toISOString(),
                ctxNow: ctxNow.toISOString(),
              })
            );
          }
          const expMs = Date.parse(String(voucher.expiresAt));
          if (serviceNow.getTime() > expMs || ctxNow.getTime() > expMs) {
            return yield* Effect.fail(
              new VoucherExpired({
                voucherId: input.id,
                serviceNow: serviceNow.toISOString(),
                ctxNow: ctxNow.toISOString(),
              })
            );
          }
          return yield* ctx.patch(Voucher, input.id, {
            redeemedAt: ctxNow.toISOString(),
            serviceCheckedAt: serviceNow.toISOString(),
          });
        }),
    });

    const expiryModel = assembleModel('VoucherExpiryApp', [
      { VoucherIdSchema, VoucherExpired, Voucher, redeemVoucher },
    ]);

    const expiryStory = Story.define(
      'Redeem before expiry, then advanceTime 30 days triggers rejection',
      {
        feature: 'Voucher Expiry',
        actor: 'Shopper',
      }
    )
      .given(
        Seed.dataset([
          Seed.entity(Voucher, [
            { $id: 'v1', code: 'MAY-DEAL', expiresAt: '2026-05-15T00:00:00.000Z' },
          ]),
        ])
      )
      .withMocks({
        clock: { initialTime: '2026-05-01T00:00:00.000Z' },
      })
      .when(redeemVoucher, { id: '$v1' })
      .expectOk((reply) => {
        expect(reply.redeemedAt).toBe('2026-05-01T00:00:00.000Z');
        expect(reply.serviceCheckedAt).toBe('2026-05-01T00:00:00.000Z');
      })
      .advanceTime('30 days')
      .when(redeemVoucher, { id: '$v1' })
      .expectReject(VoucherExpired, (err) => {
        expect(err._tag).toBe('VoucherExpired');
        expect(err.serviceNow).toBe('2026-05-31T00:00:00.000Z');
        expect(err.ctxNow).toBe('2026-05-31T00:00:00.000Z');
      });

    const memSummary = await runDomainStories(expiryModel, [expiryStory], { mode: 'memory' });
    expect(memSummary.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(memSummary.passed).toBe(1);
    expect(memSummary.failed).toBe(0);

    const httpAdvanceStory = Story.define(
      'HTTP mode reports explicit advanceTime detail'
    ).advanceTime('30 days');
    const httpSummary = await runDomainStories(expiryModel, [httpAdvanceStory], {
      mode: 'http',
      http: {
        handler: () => Response.json({ ok: true }),
      },
    });
    expect(httpSummary.passed).toBe(1);
    const advanceStep = httpSummary.results[0]?.steps.find((s) => s.kind === 'advanceTime');
    expect(advanceStep?.ok).toBe(true);
    expect(advanceStep?.detail).toContain('HTTP mode does not mock remote wall-clock');
  });

  it('executes Seed.entity Date normalization and Command.custom actor.hasRole on PGlite Postgres', async () => {
    const Contract = Entity('Contract', {
      title: Schema.NonEmptyString.pipe(primary),
      effectiveDate: Schema.Date,
      signedDate: Schema.optional(Schema.Date),
      status: select(['Draft', 'Active']),
    });
    const activateContract = Command.custom('activateContract', {
      target: Contract,
      input: Schema.Struct({ id: entityId(Contract) }),
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const actor = yield* CurrentActor;
          if (!actor?.hasRole(['Admin', 'Legal']) || !ctx.actor.hasRole('Legal')) {
            return yield* Effect.fail(new ForbiddenError({ message: 'Legal role required' }));
          }
          return yield* ctx.patch(Contract, input.id, { status: 'Active' });
        }),
    });
    const listContracts = Query.records('listContracts', {
      from: Contract,
      select: (f) => [f.title, f.effectiveDate, f.signedDate, f.status],
    });
    const model = Model('PGliteDateAndHasRoleApp', {
      entities: [Contract],
      commands: [activateContract],
      queries: [listContracts],
    });

    const pgStory = Story.define('PGlite seeds Date instances and enforces actor.hasRole')
      .given(
        Seed.dataset([
          Seed.entity(Contract, [
            {
              $id: 'c_date',
              title: 'MSA 2026',
              effectiveDate: new Date('2026-03-12'),
              signedDate: new Date('2026-03-15'),
              status: 'Draft',
            },
            {
              $id: 'c_iso',
              title: 'NDA 2026',
              effectiveDate: '2026-04-01',
              status: 'Draft',
            },
          ]),
        ])
      )
      .query(listContracts)
      .expectRows((rows) => {
        expect(rows).toHaveLength(2);
        const dateRow = rows.find((r) => r.title === 'MSA 2026');
        const isoRow = rows.find((r) => r.title === 'NDA 2026');
        expect(typeof dateRow?.effectiveDate).toBe('string');
        expect(String(dateRow?.effectiveDate)).toContain('2026-03-12');
        expect(String(dateRow?.signedDate)).toContain('2026-03-15');
        expect(String(isoRow?.effectiveDate)).toContain('2026-04-01');
      })
      .as({ userId: 'u_guest', roles: ['Viewer'] })
      .when(activateContract, { id: '$c_date' })
      .expectReject('Forbidden')
      .as({ userId: 'u_legal', roles: ['Legal'] })
      .when(activateContract, { id: '$c_date' })
      .expectOk()
      .expectRecord(Contract, '$c_date', (c) => expect(c.status).toBe('Active'));

    const summary = await runDomainStories(model, [pgStory], { mode: 'pglite' });
    expect(summary.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(0);
  }, 60_000);
});

describe('External Workflow Trigger Steps in Story Engine (memory & pglite)', () => {
  it('executes clickButton, submitForm, triggerWebhook, triggerConnectorEvent, and receiveEmail in memory and pglite modes', async () => {
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        stage: select(['Lead', 'Proposal', 'Won']),
        amount: Schema.Number,
        approveBtn: Schema.optional(Schema.String),
      },
      {
        views: {
          IntakeForm: view.form(),
        },
      }
    );

    const AuditEntry = Entity('AuditEntry', {
      summary: Schema.NonEmptyString.pipe(primary),
      source: Schema.String,
    });

    const onApproveClick = Event.buttonClick('OnApproveClick', Deal, 'approveBtn', {
      filter: (f) => f.stage.eq('Proposal'),
    });
    const onForm = Event.formSubmitted('DealIntakeSubmitted', Deal, 'IntakeForm');
    const WebhookEventIdSchema = Schema.String.pipe(Schema.brand('WebhookEventId'));
    const onWebhook = Event.webhook('StripeWebhook', {
      secret: 'whsec_test_123',
      payloadSchema: Schema.Struct({
        eventId: WebhookEventIdSchema,
        amount: Schema.Number,
      }),
    });
    const onConnector = Event.connectorEvent('GitHubIssueOpened', {
      toolkit: 'github',
      eventType: 'GITHUB_ISSUE_ADDED_EVENT',
      alias: 'gh_bot',
      filter: { repo: 'teableio/teable', label: 'bug' },
    });
    const onEmail = Event.emailReceived('SupportInbox', {
      filter: {
        from: 'vip@acme.com',
        subjectContains: '[Urgent]',
        mailbox: 'Support',
        hasAttachment: true,
      },
    });

    const ApproveDealWorkflow = Workflow.define('ApproveDealWorkflow', {
      on: onApproveClick,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.updateRecord(Deal, { stage: 'Won' });
          yield* ctx.sendEmail({
            to: 'finance@acme.example',
            subject: ctx.tpl`Approved ${ctx.trigger.title}`,
            body: ctx.tpl`Deal ${ctx.trigger.title} moved to Won`,
          });
        }),
    });

    const OnFormWorkflow = Workflow.define('OnFormWorkflow', {
      on: onForm,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.createRecord(AuditEntry, {
            summary: ctx.tpl`form:${ctx.trigger.title}`,
            source: 'formSubmitted',
          });
        }),
    });

    const StripeWebhookWorkflow = Workflow.define('StripeWebhookWorkflow', {
      on: onWebhook,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.createRecord(AuditEntry, {
            summary: ctx.tpl`webhook:${ctx.trigger.eventId}`,
            source: 'webhook',
          });
        }),
    });

    const GitHubConnectorWorkflow = Workflow.define('GitHubConnectorWorkflow', {
      on: onConnector,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.createRecord(AuditEntry, {
            summary: ctx.tpl`connector:${ctx.trigger.issueKey}`,
            source: 'connectorEvent',
          });
        }),
    });

    const SupportEmailWorkflow = Workflow.define('SupportEmailWorkflow', {
      on: onEmail,
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.createRecord(AuditEntry, {
            summary: ctx.tpl`email:${ctx.trigger.subject}`,
            source: 'emailReceived',
          });
        }),
    });

    const moveToProposal = Command.update('moveToProposal', {
      target: Deal,
      patch: { stage: 'Proposal' },
    });

    const model = Model('ExternalTriggersModel', {
      entities: [Deal, AuditEntry],
      commands: [moveToProposal],
      events: [onApproveClick, onForm, onWebhook, onConnector, onEmail],
      workflows: [
        ApproveDealWorkflow,
        OnFormWorkflow,
        StripeWebhookWorkflow,
        GitHubConnectorWorkflow,
        SupportEmailWorkflow,
      ],
    });

    const externalTriggersStory = Story.define('All external workflow triggers work end to end', {
      feature: 'External Workflow Triggers',
    })
      .given(
        Seed.dataset([
          Seed.entity(Deal, [{ $id: 'd_lead', title: 'Alpha Deal', stage: 'Lead', amount: 5000 }]),
        ])
      )
      // 1) buttonClick ignores filtered record, fires after stage matches Proposal
      .clickButton(Deal, '$d_lead', 'approveBtn')
      .expectWorkflow(ApproveDealWorkflow, { fired: false })
      .when(moveToProposal, { id: '$d_lead' })
      .expectOk()
      .clickButton(Deal, '$d_lead', 'approveBtn')
      .expectWorkflow(ApproveDealWorkflow, {
        fired: true,
        actions: ['updateRecord', 'sendEmail'],
      })
      .expectRecord(Deal, '$d_lead', (d) => expect(d.stage).toBe('Won'))
      .expectEmailSent((e) => e.to === 'finance@acme.example' && e.subject.includes('Alpha Deal'))
      // 2) submitForm creates record, preserves alias, and runs formSubmitted workflow
      .submitForm(Deal, 'IntakeForm', {
        $id: 'd_form',
        title: 'Inbound Enterprise',
        stage: 'Lead',
        amount: 8800,
      })
      .expectWorkflow(OnFormWorkflow, { fired: true, actions: ['createRecord'] })
      .expectRecord(Deal, '$d_form', (d) => expect(d.amount).toBe(8800))
      .expectRecord(AuditEntry, (r) => r.summary === 'form:Inbound Enterprise')
      // 3) triggerWebhook checks bearer secret before firing
      .triggerWebhook(onWebhook, { eventId: 'evt_bad', amount: 100 }, { secret: 'wrong_secret' })
      .expectWorkflow(StripeWebhookWorkflow, { fired: false })
      .triggerWebhook(
        onWebhook,
        { eventId: 'evt_ok', amount: 420 },
        { headers: { Authorization: 'Bearer whsec_test_123' } }
      )
      .expectWorkflow(StripeWebhookWorkflow, { fired: true, actions: ['createRecord'] })
      .expectRecord(AuditEntry, (r) => r.summary === 'webhook:evt_ok')
      // 4) triggerConnectorEvent validates connector filter
      .triggerConnectorEvent(onConnector, {
        repo: 'other/repo',
        label: 'bug',
        issueKey: 'GH-0',
      })
      .expectWorkflow(GitHubConnectorWorkflow, { fired: false })
      .triggerConnectorEvent(
        { toolkit: 'github', eventType: 'GITHUB_ISSUE_ADDED_EVENT', alias: 'gh_bot' },
        { repo: 'teableio/teable', label: ['bug', 'p1'], issueKey: 'GH-42' }
      )
      .expectWorkflow(GitHubConnectorWorkflow, { fired: true })
      .expectRecord(AuditEntry, (r) => r.summary === 'connector:GH-42')
      // 5) receiveEmail evaluates sender, subjectContains, mailbox, and hasAttachment
      .receiveEmail({
        from: 'someone@acme.com',
        subject: 'Weekly newsletter',
        mailbox: 'Support',
        hasAttachment: true,
      })
      .expectWorkflow(SupportEmailWorkflow, { fired: false })
      .receiveEmail({
        from: 'vip@acme.com',
        subject: '[Urgent] Billing failure',
        mailbox: 'support',
        body: 'See invoice attached',
        attachments: [{ name: 'invoice.pdf' }],
      })
      .expectWorkflow(SupportEmailWorkflow, { fired: true })
      .expectRecord(
        AuditEntry,
        (r) => r.summary === 'email:[Urgent] Billing failure' && r.source === 'emailReceived'
      );

    for (const mode of ['memory', 'pglite'] as const) {
      const summary = await runDomainStories(model, [externalTriggersStory], { mode });
      expect(summary.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
      expect(summary.passed).toBe(1);
      expect(summary.failed).toBe(0);
    }
  }, 60_000);

  it('enforces compile-time safety on Story.clickButton ID and field arguments', () => {
    const Deal = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary),
      approveBtn: Schema.optional(Schema.String),
    });
    const Other = Entity('Other', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const OtherId = entityId(Other);

    const checkTypes = () => {
      const badOtherId = Schema.decodeUnknownSync(OtherId)('oth_1');
      return (
        Story.define('type-check-click-button')
          // @ts-expect-error cross-entity Branded ID is rejected on clickButton
          .clickButton(Deal, badOtherId, 'approveBtn')
          // @ts-expect-error non-existent field on Deal is rejected
          .clickButton(Deal, '$d1', 'nonExistentButton')
      );
    };
    expect(typeof checkTypes).toBe('function');
  });

  it('honors schedule timezone in Story.advanceTime and rejects unresolved Seed.ref in memory mode', async () => {
    const Target = Entity('TargetItem', {
      title: Schema.NonEmptyString.pipe(primary),
    });
    const BriefingLog = Entity('BriefingLog', {
      title: Schema.NonEmptyString.pipe(primary),
      target: Schema.optional(ref(Target)),
    });
    const morningRoutine = Routine.schedule('morningBriefing', {
      cron: '0 8 * * 1-5',
      timezone: 'Asia/Shanghai',
      goal: 'Send 08:00 Asia/Shanghai briefing',
    });
    const appendLog = Command.create('appendBriefingLog', {
      target: BriefingLog,
      input: Schema.Struct({ title: Schema.NonEmptyString }),
    });

    const tzModel = Model('TimezoneRoutineStoryModel', {
      entities: [Target, BriefingLog],
      commands: [appendLog],
      routines: [morningRoutine],
    });

    // 2026-05-03T23:00:00Z is 2026-05-04T07:00:00+08:00 (Monday morning in Asia/Shanghai)
    const shanghaiMorningStory = Story.define('fires at 08:00 Asia/Shanghai on weekday')
      .withMocks({
        clock: { initialTime: '2026-05-03T23:00:00Z' },
        ai: { defaultResponse: 'briefing ok' },
      })
      .advanceTime('2h')
      .expectWorkflow(morningRoutine, { fired: true });

    // 2026-05-04T07:00:00Z is 15:00+08:00 (should NOT fire at 08:00 UTC)
    const afternoonNoFireStory = Story.define(
      'does not fire at UTC 08:00 when timezone is Asia/Shanghai'
    )
      .withMocks({
        clock: { initialTime: '2026-05-04T07:00:00Z' },
        ai: { defaultResponse: 'briefing ok' },
      })
      .advanceTime('2h')
      .expectWorkflow(morningRoutine, { fired: false });

    const tzRun = await runDomainStories(tzModel, [shanghaiMorningStory, afternoonNoFireStory], {
      mode: 'memory',
    });
    expect(tzRun.results.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
    expect(tzRun.passed).toBe(2);

    // Unresolved Seed.ref in memory mode must fail loudly rather than leaving dangling refs
    const brokenSeedStory = Story.define('dangling Seed.ref fails fast in memory mode').given(
      Seed.dataset([
        Seed.entity(BriefingLog, [
          { $id: 'log1', title: 'Missing target ref', target: Seed.ref('missingTarget', Target) },
        ]),
      ])
    );
    const brokenRun = await runDomainStories(tzModel, [brokenSeedStory], { mode: 'memory' });
    expect(brokenRun.failed).toBe(1);
    expect(brokenRun.results[0]?.error).toMatch(/Unresolved seed ref/i);
  });
});
