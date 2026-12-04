import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { primary, rollup } from './core/annotations';
import {
  compileInvariantIR,
  entityId,
  evaluateCompareRule,
  evaluateEntityInvariants,
  extractRejectionMeta,
  Invariant,
  isEntityInvariantDef,
  isRejectionClass,
  makeEntityIdSchema,
  Rejection,
  resolveRejectionHttpStatus,
  type CompiledInvariantIR,
  type EntityId,
} from './core/branded-invariants';
import { compileDomainSync } from './core/compiler';
import { Api, Command, Entity, Event, Model, Projection, Query, Workflow } from './core/dsl';
import { QueryLibrary } from './core/platform-assets-dsl';
import { extractBrandFromSchema, extractEntityIdBrand } from './core/schema-ast';
import { createMemoryStoryRunner } from './core/story';
import {
  canExecuteTransition,
  classifyDomainReadWriteBoundaries,
  defineTransitionCommand,
  evaluateTransitionGuard,
  InvalidTransitionRejection,
  isPolicyDef,
  isTransitionCommandDef,
  Policy,
  resolvePolicyDispatches,
} from './core/transition-policy';
import { createCachedDomainTypechecker } from './typecheck';

describe('Alchemy Wave A Slice 2: Branded IDs, Rejections, Invariants, FSM Transitions & Policies', () => {
  // -------------------------------------------------------------------------
  // 1. Branded Entity IDs
  // -------------------------------------------------------------------------
  describe('Branded Entity IDs (makeEntityIdSchema / EntityId / entityId)', () => {
    it('decodes Teable rec... strings, rejects non-strings, and preserves brand metadata for schema-ast', () => {
      const AccountId = makeEntityIdSchema('Account');
      const DealId = makeEntityIdSchema('Deal');

      expect(extractBrandFromSchema(AccountId)).toBe('AccountId');
      expect(extractBrandFromSchema(DealId)).toBe('DealId');
      expect(extractBrandFromSchema(makeEntityIdSchema('DealId'))).toBe('DealId');

      const decoded = Schema.decodeUnknownSync(DealId)('recDeal001');
      expect(decoded).toBe('recDeal001');

      const failed = Schema.decodeUnknownResult(DealId)(12345);
      expect(Result.isFailure(failed)).toBe(true);

      const Account = Entity('Account', {
        id: AccountId,
        name: Schema.NonEmptyString.pipe(primary),
      });
      const Deal = Entity('Deal', {
        title: Schema.NonEmptyString.pipe(primary),
        account: AccountId,
      });

      const typedDealId: EntityId<typeof Deal> = Schema.decodeUnknownSync(entityId(Deal))(
        'recDeal002'
      );
      expect(typedDealId).toBe('recDeal002');

      expect(extractEntityIdBrand(Account.fields)).toEqual({
        idFieldName: 'id',
        brandName: 'AccountId',
      });
      expect(entityId(Account)).toBe(AccountId);
      expect(extractBrandFromSchema(entityId(Deal))).toBe('DealId');

      const customSchema = makeEntityIdSchema('CustomDeal');
      const DealWithIdSchema = { ...Deal, idSchema: customSchema };
      expect(entityId(DealWithIdSchema)).toBe(customSchema);

      const ir = compileDomainSync(Model('BrandedCRM', { entities: [Account, Deal] }));
      const dealEntity = ir.entities.find((e) => e.name === 'Deal')!;
      expect(dealEntity.fields.find((f) => f.logicalName === 'account')?.type).toBe('link');
      expect(dealEntity.fields.find((f) => f.logicalName === 'account')?.link?.targetEntity).toBe(
        'Account'
      );
    });

    it('enforces nominal distinction between EntityId<typeof Account> and EntityId<typeof Deal> at typecheck time', () => {
      const checker = createCachedDomainTypechecker();
      try {
        const pkgRoot = resolve(__dirname, '..');
        const validFile = resolve(pkgRoot, 'src/__virtual_branded_valid.ts');
        const validDiags = checker.checkSource(
          validFile,
          `
import * as Schema from 'effect/Schema';
import { Entity } from './core/dsl';
import { entityId, makeEntityIdSchema, type EntityId } from './core/branded-invariants';

const Account = Entity('Account', { name: Schema.NonEmptyString });
const Deal = Entity('Deal', { title: Schema.NonEmptyString });

const acceptAccount = (id: EntityId<typeof Account>): string => id;
const acceptDeal = (id: EntityId<typeof Deal>): string => id;

const accId = Schema.decodeUnknownSync(entityId(Account))('recAcc1');
const dealId = Schema.decodeUnknownSync(makeEntityIdSchema('Deal'))('recDeal1');

export const outA = acceptAccount(accId);
export const outD = acceptDeal(dealId);
`
        );
        expect(validDiags).toEqual([]);

        const invalidFile = resolve(pkgRoot, 'src/__virtual_branded_invalid.ts');
        const invalidDiags = checker.checkSource(
          invalidFile,
          `
import * as Schema from 'effect/Schema';
import { Entity } from './core/dsl';
import { entityId, type EntityId } from './core/branded-invariants';

const Account = Entity('Account', { name: Schema.NonEmptyString });
const Deal = Entity('Deal', { title: Schema.NonEmptyString });

const acceptDeal = (id: EntityId<typeof Deal>): string => id;
const accId = Schema.decodeUnknownSync(entityId(Account))('recAcc1');

// Nominal mismatch: AccountId must NOT be assignable to DealId
export const badCrossAssign = acceptDeal(accId);
// Plain string must NOT be assignable to DealId
export const badRawString = acceptDeal('recDeal1');
`
        );
        expect(invalidDiags.length).toBeGreaterThanOrEqual(2);
        expect(invalidDiags.every((d) => d.code === 'TS2345')).toBe(true);

        // Also ensure our two new core modules themselves typecheck cleanly with zero diagnostics
        expect(checker.checkFile(resolve(pkgRoot, 'src/core/branded-invariants.ts'))).toEqual([]);
        expect(checker.checkFile(resolve(pkgRoot, 'src/core/transition-policy.ts'))).toEqual([]);
      } finally {
        checker.dispose();
      }
    }, 30_000);
  });

  // -------------------------------------------------------------------------
  // 2. First-Class Rejection Catalog
  // -------------------------------------------------------------------------
  describe('First-Class Rejection Catalog (Rejection.define)', () => {
    it('creates Effect v4 Schema.TaggedError classes with static rejectionMeta, HTTP status, and Story compatibility', async () => {
      const BudgetExceeded = Rejection.define(
        'BudgetExceeded',
        {
          requested: Schema.Number,
          available: Schema.Number,
        },
        {
          httpStatus: 409,
          message: 'Requested amount exceeds available budget',
        }
      );

      const DealIdSchema = Schema.String.pipe(Schema.brand('DealId'));
      const DealLocked = Rejection.define('DealLocked', Schema.Struct({ dealId: DealIdSchema }), {
        httpStatus: 423,
        description: 'Deal is locked for editing',
      });

      const AlreadyArchived = Rejection.define('AlreadyArchived', undefined, {
        httpStatus: 410,
        message: 'Record was already archived',
      });

      const DefaultStatusErr = Rejection.define('ValidationFailed', { field: Schema.String });

      expect(isRejectionClass(BudgetExceeded)).toBe(true);
      expect(BudgetExceeded.name).toBe('BudgetExceeded');
      expect(BudgetExceeded._tag).toBe('BudgetExceeded');
      expect(BudgetExceeded.rejectionMeta).toMatchObject({
        tag: 'BudgetExceeded',
        httpStatus: 409,
        description: 'Requested amount exceeds available budget',
        message: 'Requested amount exceeds available budget',
      });
      expect(BudgetExceeded.rejectionMeta.fields?.map((f) => f.name)).toEqual([
        'requested',
        'available',
      ]);

      expect(DealLocked.rejectionMeta).toMatchObject({
        tag: 'DealLocked',
        httpStatus: 423,
        description: 'Deal is locked for editing',
      });
      expect(AlreadyArchived.rejectionMeta).toMatchObject({
        tag: 'AlreadyArchived',
        httpStatus: 410,
        message: 'Record was already archived',
      });
      expect(DefaultStatusErr.rejectionMeta.httpStatus).toBe(422);

      const instance = new BudgetExceeded({ requested: 500, available: 100 });
      expect(instance).toBeInstanceOf(Error);
      expect(instance._tag).toBe('BudgetExceeded');
      expect(instance.requested).toBe(500);
      expect(instance.available).toBe(100);
      expect(instance.message).toBe('Requested amount exceeds available budget');
      expect(resolveRejectionHttpStatus(instance)).toBe(409);
      expect(resolveRejectionHttpStatus(BudgetExceeded)).toBe(409);

      const emptyInstance = new AlreadyArchived();
      expect(emptyInstance._tag).toBe('AlreadyArchived');
      expect(emptyInstance.message).toBe('Record was already archived');

      // Yieldable inside Effect.gen
      const caught = await Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            return yield* new BudgetExceeded({ requested: 200, available: 50 });
          })
        )
      );
      expect(caught._tag).toBe('BudgetExceeded');
      expect(caught.requested).toBe(200);

      // Compatible with Command.update rejects and legacy Schema.TaggedError
      class LegacyErr extends Schema.TaggedError<LegacyErr>()('LegacyErr', {
        code: Schema.String,
      }) {}
      expect(extractRejectionMeta(LegacyErr)).toEqual({ tag: 'LegacyErr', httpStatus: 422 });
      expect(extractRejectionMeta(BudgetExceeded).httpStatus).toBe(409);

      const Budget = Entity('Budget', {
        name: Schema.NonEmptyString,
        remaining: Schema.Number,
      });
      const Spend = Command.update('spend', {
        target: Budget,
        guard: (f) => f.remaining.gt(0),
        rejects: [BudgetExceeded],
      });
      expect(Spend.toIR().rejects).toEqual(['BudgetExceeded']);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Entity-Level Cross-Field Invariants
  // -------------------------------------------------------------------------
  describe('Entity-Level Cross-Field Invariants (Invariant.define / Invariant.compare)', () => {
    it('evaluates numeric and Date/ISO-string comparisons and serializes CompiledInvariantIR cleanly', () => {
      const InvalidDateRange = Rejection.define('InvalidDateRange', undefined, {
        httpStatus: 422,
        message: 'endDate must be on or after startDate',
      });
      const OverpaidRejection = Rejection.define('OverpaidInvoice', undefined, {
        httpStatus: 409,
        message: 'paidTotal cannot exceed invoice amount',
      });

      const Project = Entity('Project', {
        name: Schema.NonEmptyString,
        startDate: Schema.DateFromString,
        endDate: Schema.optional(Schema.DateFromString),
        amount: Schema.Number,
        paidTotal: Schema.Number,
      });

      const dateOrder = Invariant.compare(Project.f.endDate, 'gte', Project.f.startDate, {
        name: 'validDateRange',
        message: 'End date must be >= start date',
        rejection: InvalidDateRange,
      });

      const paymentCap = Invariant.compare('paidTotal', 'lte', 'amount', {
        message: 'Paid total must be <= amount',
        rejection: OverpaidRejection,
      });

      const customCheck = Invariant.define('nonZeroAmountWhenPaid', {
        message: 'Paid total requires positive amount',
        fields: [Project.f.amount, 'paidTotal'],
        rejection: 'InvalidPaymentState',
        check: (rec) => Number(rec.paidTotal ?? 0) === 0 || Number(rec.amount ?? 0) > 0,
      });

      expect(isEntityInvariantDef(dateOrder)).toBe(true);
      const irList: ReadonlyArray<CompiledInvariantIR> = [dateOrder, paymentCap, customCheck].map(
        compileInvariantIR
      );
      const roundTrippedRaw: unknown = JSON.parse(JSON.stringify(irList));
      expect(Array.isArray(roundTrippedRaw)).toBe(true);
      const roundTripped = Array.isArray(roundTrippedRaw) ? roundTrippedRaw : [];

      expect(roundTripped[0]).toEqual({
        name: 'validDateRange',
        message: 'End date must be >= start date',
        rejectionTag: 'InvalidDateRange',
        httpStatus: 422,
        fields: ['endDate', 'startDate'],
        compare: { fieldA: 'endDate', op: 'gte', fieldB: 'startDate' },
      });
      expect(roundTripped[1]).toMatchObject({
        name: 'paidTotal_lte_amount',
        rejectionTag: 'OverpaidInvoice',
        httpStatus: 409,
        fields: ['paidTotal', 'amount'],
        compare: { fieldA: 'paidTotal', op: 'lte', fieldB: 'amount' },
      });
      expect(roundTripped[2]).toEqual({
        name: 'nonZeroAmountWhenPaid',
        message: 'Paid total requires positive amount',
        rejectionTag: 'InvalidPaymentState',
        fields: ['amount', 'paidTotal'],
      });

      // Valid record with ISO date strings
      expect(
        evaluateEntityInvariants([dateOrder, paymentCap, customCheck], {
          startDate: '2026-05-01',
          endDate: '2026-05-15',
          amount: 1000,
          paidTotal: 400,
        })
      ).toEqual({ ok: true });

      // Valid record mixing Date object and ISO string
      expect(
        evaluateEntityInvariants([dateOrder], {
          startDate: new Date('2026-05-01T00:00:00Z'),
          endDate: '2026-05-01T12:00:00Z',
        })
      ).toEqual({ ok: true });

      // Optional endDate missing skips ordering rule by default
      expect(
        evaluateEntityInvariants([dateOrder], {
          startDate: '2026-05-01',
          endDate: undefined,
        })
      ).toEqual({ ok: true });

      // Invalid date range fails with structured rejection info
      expect(
        evaluateEntityInvariants([dateOrder, paymentCap], {
          startDate: '2026-05-20',
          endDate: '2026-05-10',
          amount: 1000,
          paidTotal: 500,
        })
      ).toEqual({
        ok: false,
        name: 'validDateRange',
        tag: 'InvalidDateRange',
        message: 'End date must be >= start date',
        fields: ['endDate', 'startDate'],
        httpStatus: 422,
      });

      // Serialized CompiledInvariantIR (no JS closure) still evaluates declarative compare rules
      expect(
        evaluateEntityInvariants(roundTripped, {
          startDate: '2026-05-01',
          endDate: '2026-05-10',
          amount: 100,
          paidTotal: 150,
        })
      ).toEqual({
        ok: false,
        name: 'paidTotal_lte_amount',
        tag: 'OverpaidInvoice',
        message: 'Paid total must be <= amount',
        fields: ['paidTotal', 'amount'],
        httpStatus: 409,
      });

      // Custom predicate invariant failure
      expect(
        evaluateEntityInvariants([customCheck], {
          amount: 0,
          paidTotal: 50,
        })
      ).toEqual({
        ok: false,
        name: 'nonZeroAmountWhenPaid',
        tag: 'InvalidPaymentState',
        message: 'Paid total requires positive amount',
        fields: ['amount', 'paidTotal'],
      });

      // All compare operators + nullBehavior: 'fail'
      expect(evaluateCompareRule({ fieldA: 'a', op: 'eq', fieldB: 'b' }, { a: 5, b: 5 })).toBe(
        true
      );
      expect(evaluateCompareRule({ fieldA: 'a', op: 'neq', fieldB: 'b' }, { a: 5, b: 6 })).toBe(
        true
      );
      expect(evaluateCompareRule({ fieldA: 'a', op: 'gt', fieldB: 'b' }, { a: 6, b: 5 })).toBe(
        true
      );
      expect(evaluateCompareRule({ fieldA: 'a', op: 'lt', fieldB: 'b' }, { a: 4, b: 5 })).toBe(
        true
      );
      expect(
        evaluateCompareRule(
          { fieldA: 'endDate', op: 'gte', fieldB: 'startDate', nullBehavior: 'fail' },
          { startDate: '2026-05-01', endDate: undefined }
        )
      ).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Finite-State-Machine `Command.transition`
  // -------------------------------------------------------------------------
  describe('Finite-State-Machine Command.transition (defineTransitionCommand)', () => {
    it('enforces valid/invalid state transitions, applies extra patches, emits events, and compiles cleanly', async () => {
      const DealId = makeEntityIdSchema('Deal');
      const DealStage = Schema.Literals(['Lead', 'Qualified', 'Proposal', 'Won', 'Lost']);
      const Deal = Entity('Deal', {
        id: DealId,
        title: Schema.NonEmptyString.pipe(primary),
        stage: DealStage,
        amount: Schema.Number,
        closeNote: Schema.optional(Schema.String),
      });

      const DealStats = Entity('DealStats', {
        bucket: Schema.String,
        wonCount: Schema.Int,
      });

      const DealWonEvent = Event.domain('DealWon', Deal);
      const DealAmountTooSmall = Rejection.define('DealAmountTooSmall', undefined, {
        httpStatus: 422,
        message: 'Deal amount must be positive to win',
      });

      const AdvanceToProposal = defineTransitionCommand('advanceToProposal', {
        target: Deal,
        field: Deal.f.stage,
        from: ['Lead', 'Qualified'],
        to: 'Proposal',
        patch: { closeNote: 'Entered proposal' },
      });

      const WinDeal = defineTransitionCommand('winDeal', {
        target: Deal,
        field: 'stage',
        from: 'Proposal',
        to: 'Won',
        input: Schema.Struct({
          id: DealId,
          closeNote: Schema.optional(Schema.String),
        }),
        guard: (f) => f.amount.gt(0),
        rejects: [DealAmountTooSmall],
        emits: [DealWonEvent],
      });

      expect(isTransitionCommandDef(AdvanceToProposal)).toBe(true);
      expect(AdvanceToProposal.transitionMeta).toEqual({
        commandName: 'advanceToProposal',
        entity: 'Deal',
        field: 'stage',
        from: ['Lead', 'Qualified'],
        to: 'Proposal',
      });
      expect(AdvanceToProposal.patch).toEqual({
        closeNote: 'Entered proposal',
        stage: 'Proposal',
      });
      expect(AdvanceToProposal.toIR().rejects).toContain('InvalidTransition');
      expect(AdvanceToProposal.toIR().transitionMeta).toEqual(AdvanceToProposal.transitionMeta);

      // Single-`from` transition also emits an exact `is` guard predicate for remote-bridge
      expect(WinDeal.guard).toEqual([
        { entity: 'Deal', field: 'stage', operator: 'is', value: 'Proposal' },
        { entity: 'Deal', field: 'amount', operator: 'isGreater', value: 0 },
      ]);

      // UI auto-disable helper checks
      expect(canExecuteTransition(AdvanceToProposal.transitionMeta, { stage: 'Lead' })).toBe(true);
      expect(canExecuteTransition(AdvanceToProposal.transitionMeta, { stage: 'Won' })).toBe(false);
      expect(
        evaluateTransitionGuard(AdvanceToProposal.transitionMeta, { stage: 'Lost' })
      ).toMatchObject({
        ok: false,
        tag: 'InvalidTransition',
        current: 'Lost',
        allowedFrom: ['Lead', 'Qualified'],
        to: 'Proposal',
      });

      const WonStatsProj = Projection.on('WonStatsProj', {
        onEvent: DealWonEvent,
        writesTo: DealStats,
        apply: (store) => {
          store.upsertIncrement({ bucket: 'all' }, { wonCount: 1 });
        },
      });

      const model = Model('SalesFSM', {
        entities: [Deal, DealStats],
        commands: [AdvanceToProposal, WinDeal],
        events: [DealWonEvent],
        projections: [WonStatsProj],
        api: Api('SalesApi', { commands: [AdvanceToProposal, WinDeal] }),
      });

      const ir = compileDomainSync(model);
      expect(ir.commands.map((c) => c.name)).toEqual(['advanceToProposal', 'winDeal']);

      const story = createMemoryStoryRunner(model).seed(Deal, [
        { id: 'rec_lead', title: 'Acme', stage: 'Lead', amount: 50000 },
        { id: 'rec_zero', title: 'Zero', stage: 'Proposal', amount: 0 },
      ]);

      // Invalid transition directly from Lead -> Won must reject with InvalidTransition
      const badWin = await story.execute(WinDeal, { id: 'rec_lead' });
      expect(badWin.ok).toBe(false);
      expect(badWin.errorTag).toBe('InvalidTransition');

      // Valid transition Lead -> Proposal
      const advanced = await story.execute(AdvanceToProposal, { id: 'rec_lead' });
      expect(advanced.ok).toBe(true);
      expect(story.getRecord(Deal, 'rec_lead')).toMatchObject({
        stage: 'Proposal',
        closeNote: 'Entered proposal',
      });

      // Repeating AdvanceToProposal from Proposal must fail with InvalidTransition
      const repeatFail = await story.execute(AdvanceToProposal, { id: 'rec_lead' });
      expect(repeatFail.ok).toBe(false);
      expect(repeatFail.errorTag).toBe('InvalidTransition');

      // User guard failure rejects with custom DealAmountTooSmall
      const zeroGuardFail = await story.execute(WinDeal, { id: 'rec_zero' });
      expect(zeroGuardFail.ok).toBe(false);
      expect(zeroGuardFail.errorTag).toBe('DealAmountTooSmall');

      // Valid transition Proposal -> Won updates record, applies input, emits DealWon & updates Projection
      const won = await story.execute(WinDeal, { id: 'rec_lead', closeNote: 'Signed PO' });
      expect(won.ok).toBe(true);
      expect(won.emittedEvents.map((e) => e.name)).toEqual(['DealWon']);
      expect(story.getRecord(Deal, 'rec_lead')).toMatchObject({
        stage: 'Won',
        closeNote: 'Signed PO',
      });
      expect(story.listRecords(DealStats)[0]).toMatchObject({ bucket: 'all', wonCount: 1 });

      // Missing record rejects with NotFound
      const missing = await story.execute(WinDeal, { id: 'rec_missing' });
      expect(missing.ok).toBe(false);
      expect(missing.errorTag).toBe('NotFound');
      expect(InvalidTransitionRejection.rejectionMeta.httpStatus).toBe(409);

      // Dynamic patch function + Policy dispatching a transition command compiles to updateRecord
      const LoseDeal = defineTransitionCommand('loseDeal', {
        target: Deal,
        field: 'stage',
        from: ['Lead', 'Qualified', 'Proposal'],
        to: 'Lost',
        input: Schema.Struct({ id: DealId, reason: Schema.String }),
        patch: (inp, cur) => ({ closeNote: `Lost (${cur.stage}): ${inp.reason}` }),
      });

      const loseModel = Model('LoseFSM', { entities: [Deal], commands: [LoseDeal] });
      const loseStory = createMemoryStoryRunner(loseModel).seed(Deal, [
        { id: 'rec_q', title: 'Beta', stage: 'Qualified', amount: 2000 },
      ]);
      const lostRes = await loseStory.execute(LoseDeal, { id: 'rec_q', reason: 'Budget cut' });
      expect(lostRes.ok).toBe(true);
      expect(loseStory.getRecord(Deal, 'rec_q')).toMatchObject({
        stage: 'Lost',
        closeNote: 'Lost (Qualified): Budget cut',
      });

      const StaleDealEvent = Event.recordUpdated('StaleDealEvent', Deal);
      const AutoClosePolicy = Policy.on('AutoClosePolicy', {
        event: StaleDealEvent,
        run: (ctx) =>
          Effect.gen(function* () {
            yield* ctx.dispatch(AdvanceToProposal, { id: ctx.trigger.id });
          }),
      });
      expect(AutoClosePolicy.dispatches[0]).toMatchObject({
        commandName: 'advanceToProposal',
        compiledStepKind: 'updateRecord',
        targetEntity: 'Deal',
      });
      expect(AutoClosePolicy.steps[0]).toMatchObject({
        kind: 'updateRecord',
        targetEntity: 'Deal',
        fields: { closeNote: 'Entered proposal', stage: 'Proposal' },
      });
    });
  });

  // -------------------------------------------------------------------------
  // 5. Policy vs Projection Separation
  // -------------------------------------------------------------------------
  describe('Policy.on & classifyDomainReadWriteBoundaries', () => {
    it('compiles Policy.on with `when` guard and `ctx.dispatch` into WorkflowIR and resolves Story dispatches', async () => {
      const DealId = makeEntityIdSchema('Deal');
      const Deal = Entity('Deal', {
        id: DealId,
        title: Schema.NonEmptyString.pipe(primary),
        stage: Schema.Literals(['Proposal', 'Won', 'Lost']),
        amount: Schema.Number,
      });
      const Invoice = Entity(
        'Invoice',
        {
          invoiceNumber: Schema.NonEmptyString.pipe(primary),
          deal: DealId,
          amount: Schema.Number,
          status: Schema.Literals(['Draft', 'Issued']),
        },
        { writeMode: 'command-only' }
      );

      const CreateInvoice = Command.create('createInvoice', {
        target: Invoice,
        input: Schema.Struct({
          invoiceNumber: Schema.NonEmptyString,
          deal: DealId,
          amount: Schema.Number,
          status: Schema.Literals(['Draft', 'Issued']),
        }),
      });

      const DealUpdated = Event.recordUpdated('DealUpdated', Deal, {
        watch: (f) => [f.stage],
      });

      const AutoIssueInvoicePolicy = Policy.on('AutoIssueInvoicePolicy', {
        event: DealUpdated,
        description: 'Automatically create a Draft invoice when a high-value deal is won',
        when: (t) => [t.stage.eq('Won'), t.amount.gte(10000)],
        run: (ctx) =>
          Effect.gen(function* () {
            yield* ctx.dispatch(CreateInvoice, {
              invoiceNumber: ctx.tpl`INV-${ctx.trigger.title}`,
              deal: ctx.trigger.id,
              amount: ctx.trigger.amount,
              status: 'Draft',
            });
          }),
      });

      expect(isPolicyDef(AutoIssueInvoicePolicy)).toBe(true);
      const policyIR = AutoIssueInvoicePolicy.toIR();
      expect(policyIR.policyKind).toBe('Policy');
      expect(policyIR.dispatches).toHaveLength(1);
      expect(policyIR.dispatches[0]).toMatchObject({
        commandName: 'createInvoice',
        commandKind: 'create',
        targetEntity: 'Invoice',
        compiledStepKind: 'createRecord',
      });
      // Compiled WorkflowStepIR has top-level `condition` step wrapping the compiled `createRecord`
      expect(policyIR.steps).toHaveLength(1);
      expect(policyIR.steps[0]?.kind).toBe('condition');
      expect(policyIR.steps[0]?.then?.[0]?.kind).toBe('createRecord');
      expect(policyIR.steps[0]?.then?.[0]?.targetEntity).toBe('Invoice');

      // Compiles cleanly inside a DomainModelDef with compileDomainSync
      const model = Model('Billing', {
        entities: [Deal, Invoice],
        commands: [CreateInvoice],
        events: [DealUpdated],
        workflows: [AutoIssueInvoicePolicy],
      });
      const ir = compileDomainSync(model);
      expect(ir.workflows).toHaveLength(1);

      // Clean boundary check: Policy dispatches CreateInvoice onto command-only Invoice -> NO violation
      const boundary = classifyDomainReadWriteBoundaries(ir);
      expect(boundary.valid).toBe(true);
      expect(boundary.violations).toEqual([]);
      expect(boundary.policies[0]).toMatchObject({
        kind: 'policy',
        name: 'AutoIssueInvoicePolicy',
        dispatchedCommands: ['createInvoice'],
        mutatesEntities: ['Invoice'],
      });

      // Story verification of Policy dispatch resolution
      const skipped = resolvePolicyDispatches(AutoIssueInvoicePolicy, {
        id: 'rec_small',
        title: 'Small',
        stage: 'Won',
        amount: 500,
      });
      expect(skipped.matched).toBe(false);
      expect(skipped.dispatches).toEqual([]);

      const matched = resolvePolicyDispatches(AutoIssueInvoicePolicy, {
        id: 'rec_big',
        title: 'Enterprise',
        stage: 'Won',
        amount: 50000,
      });
      expect(matched.matched).toBe(true);
      expect(matched.dispatches).toHaveLength(1);
      expect(matched.dispatches[0]?.input).toEqual({
        invoiceNumber: 'INV-Enterprise',
        deal: 'rec_big',
        amount: 50000,
        status: 'Draft',
      });

      const story = createMemoryStoryRunner(model);
      const execRes = await story.execute(CreateInvoice, matched.dispatches[0]!.input);
      expect(execRes.ok).toBe(true);
      expect(story.listRecords(Invoice)[0]).toMatchObject({
        invoiceNumber: 'INV-Enterprise',
        deal: 'rec_big',
        amount: 50000,
        status: 'Draft',
      });
    });

    it('classifies pure Projections vs reactive Policies and flags CQRS boundary violations', () => {
      const AccountId = makeEntityIdSchema('Account');
      const Account = Entity('Account', {
        id: AccountId,
        name: Schema.NonEmptyString.pipe(primary),
      });
      const Deal = Entity(
        'Deal',
        {
          title: Schema.NonEmptyString.pipe(primary),
          account: AccountId,
          amount: Schema.Number,
        },
        { writeMode: 'command-only' }
      );
      const AccountWithRollup = Account.computed((_f, e) => ({
        totalDealAmount: rollup(e.from(Deal, 'account').amount, 'sum'),
      }));
      const RevenueSummary = Entity('RevenueSummary', {
        month: Schema.String,
        total: Schema.Number,
      });

      const DealCreated = Event.recordCreated('DealCreated', Deal);
      const CreateDeal = Command.create('createDeal', { target: Deal });
      const ListDeals = Query.records('listDeals', { from: Deal });
      const RevenueQueryLib = QueryLibrary.define('revenueReport', {
        definition: (q) => ({
          source: q.table(Deal),
          sql: 'SELECT title, amount FROM deals',
        }),
      });

      // Clean separation model
      const CleanProj = Projection.on('RevenueProj', {
        onEvent: DealCreated,
        writesTo: RevenueSummary,
        apply: () => undefined,
      });
      const CleanPolicy = Policy.on('NotifyNewDeal', {
        event: DealCreated,
        run: (ctx) =>
          Effect.gen(function* () {
            yield* ctx.sendEmail({ to: 'ops@acme.com', subject: ctx.trigger.title });
          }),
      });

      const cleanIR = compileDomainSync(
        Model('CleanCQRS', {
          entities: [AccountWithRollup, Deal, RevenueSummary],
          queries: [ListDeals],
          queryLibrary: [RevenueQueryLib],
          commands: [CreateDeal],
          events: [DealCreated],
          projections: [CleanProj],
          workflows: [CleanPolicy],
        })
      );

      const cleanReport = classifyDomainReadWriteBoundaries(cleanIR);
      expect(cleanReport.valid).toBe(true);
      expect(cleanReport.violations).toEqual([]);
      expect(cleanReport.projections.map((p) => `${p.kind}:${p.name}`)).toEqual(
        expect.arrayContaining([
          'computedField:Account.totalDealAmount',
          'query:listDeals',
          'queryLibrary:revenueReport',
          'materializedProjection:RevenueProj',
        ])
      );
      expect(cleanReport.policies).toHaveLength(1);
      expect(cleanReport.policies[0]?.kind).toBe('policy');

      // Violating model:
      // 1) Projection writes into command-only aggregate entity Deal
      // 2) Raw Workflow mutates command-only Deal directly without Policy dispatch
      // 3) Policy mutates projection-owned RevenueSummary
      // 4) QueryLibrary contains mutating SQL
      const BadProj = Projection.on('BadProjOnDeal', {
        onEvent: DealCreated,
        writesTo: Deal,
        apply: () => undefined,
      });
      const BypassWorkflow = Workflow.on('BypassDealWorkflow', DealCreated, (ctx) =>
        Effect.gen(function* () {
          yield* ctx.updateRecord(Deal, { amount: 999 });
          yield* ctx.createRecord(RevenueSummary, { month: '2026-11', total: 999 });
        })
      );
      const MutatingQueryLib = QueryLibrary.define('mutatingSql', {
        definition: () => ({ sql: 'DELETE FROM deals WHERE amount < 0' }),
      });

      const badIR = compileDomainSync(
        Model('DirtyCQRS', {
          entities: [AccountWithRollup, Deal, RevenueSummary],
          queries: [ListDeals],
          queryLibrary: [MutatingQueryLib],
          commands: [CreateDeal],
          events: [DealCreated],
          projections: [CleanProj, BadProj],
          workflows: [BypassWorkflow],
        })
      );

      const badReport = classifyDomainReadWriteBoundaries(badIR);
      expect(badReport.valid).toBe(false);
      const codes = badReport.violations.map((v) => v.code);
      expect(codes).toContain('QUERY_LIBRARY_MUTATING_SQL');
      expect(codes).toContain('PROJECTION_TARGETS_COMMAND_ONLY_ENTITY');
      expect(codes).toContain('POLICY_BYPASSES_COMMAND_ONLY_ENTITY');
      expect(codes).toContain('POLICY_MUTATES_PROJECTION_ENTITY');
    });
  });
});
