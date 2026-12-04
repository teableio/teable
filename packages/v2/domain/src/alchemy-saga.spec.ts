import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearDomainObservers,
  CommandIdSchema,
  createCommandIdempotencyCache,
  createDomainCommandReceipt,
  DEFAULT_COMPUTED_CONSISTENCY_DELAYS_MS,
  emitDomainTrace,
  EntityNameSchema,
  getDomainObserverCount,
  isDomainCommandReceipt,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  RecordIdSchema,
  registerDomainObserver,
  UserIdSchema,
  waitForComputedConsistency,
  type DomainCommandReceipt,
  type DomainTraceEvent,
} from './adapters/idempotency-telemetry';
import { Auth, Entity, Middleware } from './core/dsl';
import { RoleNameSchema } from './core/primitives';
import { compileSagaIR, executeSaga, isSagaDef, Saga } from './core/saga';

const OrderIdSchema = Schema.String.pipe(Schema.brand('OrderId'));
const PayoutIdSchema = Schema.NonEmptyString.pipe(Schema.brand('PayoutId'));
const toOrderId = Schema.decodeUnknownSync(OrderIdSchema);
const toPayoutId = Schema.decodeUnknownSync(PayoutIdSchema);
const toUserId = Schema.decodeUnknownSync(UserIdSchema);
const toRoleName = Schema.decodeUnknownSync(RoleNameSchema);
const toCommandId = Schema.decodeUnknownSync(CommandIdSchema);
const toEntityName = Schema.decodeUnknownSync(EntityNameSchema);
const toRecordId = Schema.decodeUnknownSync(RecordIdSchema);
const toNonNegativeInt = Schema.decodeUnknownSync(NonNegativeIntSchema);
const toNonNegativeAmount = Schema.decodeUnknownSync(NonNegativeAmountSchema);
const ReservationIdSchema = Schema.String.pipe(Schema.brand('ReservationId'));
const ChargeIdSchema = Schema.String.pipe(Schema.brand('ChargeId'));
const HoldIdSchema = Schema.String.pipe(Schema.brand('HoldId'));
const decodeReservation = Schema.decodeUnknownSync(
  Schema.Struct({ reservationId: ReservationIdSchema })
);
const decodeCharge = Schema.decodeUnknownSync(Schema.Struct({ chargeId: ChargeIdSchema }));
const decodeHold = Schema.decodeUnknownSync(Schema.Struct({ holdId: HoldIdSchema }));

class InsufficientFundsError extends Schema.TaggedError<InsufficientFundsError>()(
  'InsufficientFunds',
  { message: Schema.String }
) {}

class LedgerLockError extends Schema.TaggedError<LedgerLockError>()('LedgerLocked', {
  message: Schema.String,
}) {}

describe('Alchemy Saga, Command Idempotency, Computed Consistency & DomainObserver', () => {
  afterEach(() => {
    clearDomainObservers();
  });

  describe('Saga — Declarative Steps & Effect.gen', () => {
    it('executes happy-path multi-step declarative Saga and collects receipts in order', async () => {
      const log: string[] = [];
      const orderInput = Schema.Struct({
        orderId: OrderIdSchema,
        amount: Schema.Number,
      });

      const fulfillOrder = Saga.define('fulfillOrder', {
        input: orderInput,
        rejects: [InsufficientFundsError, LedgerLockError],
        steps: [
          {
            name: 'reserveInventory',
            execute: (_ctx, input) =>
              Effect.sync(() => {
                log.push(`reserve:${input.orderId}`);
                return { reservationId: `res_${input.orderId}` };
              }),
            compensate: (_ctx, res) =>
              Effect.sync(() => {
                log.push(`release:${decodeReservation(res).reservationId}`);
              }),
          },
          {
            name: 'chargePayment',
            execute: (_ctx, input) =>
              Effect.promise(async () => {
                log.push(`charge:${input.amount}`);
                return { chargeId: `chg_${input.orderId}` };
              }),
            compensate: (_ctx, res) =>
              Effect.promise(async () => {
                log.push(`refund:${decodeCharge(res).chargeId}`);
              }),
          },
          {
            name: 'createShipment',
            execute: (_ctx, input, state) =>
              Effect.sync(() => {
                const reservation = decodeReservation(state.reserveInventory);
                log.push(`ship:${reservation.reservationId}`);
                return {
                  shipmentId: `shp_${input.orderId}`,
                  reservationId: reservation.reservationId,
                };
              }),
          },
        ],
      });

      expect(isSagaDef(fulfillOrder)).toBe(true);
      expect(isSagaDef({ _kind: 'Command' })).toBe(false);

      const traces: DomainTraceEvent[] = [];
      const result = await executeSaga(
        fulfillOrder,
        { orderId: toOrderId('ord_1'), amount: 250 },
        {
          actor: { userId: toUserId('usr_1'), roles: [toRoleName('Operator')] },
          commandId: toCommandId('cmd_ord_1'),
          onTrace: (ev) => traces.push(ev),
        }
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.completedSteps).toEqual([
        'reserveInventory',
        'chargePayment',
        'createShipment',
      ]);
      expect(result.receipts).toHaveLength(3);
      expect(result.receipts[0]?.step).toBe('reserveInventory');
      expect(result.receipts[0]?.result).toEqual({ reservationId: 'res_ord_1' });
      expect(result.receipts[1]?.result).toEqual({ chargeId: 'chg_ord_1' });
      expect(result.output).toEqual({ shipmentId: 'shp_ord_1', reservationId: 'res_ord_1' });
      expect(log).toEqual(['reserve:ord_1', 'charge:250', 'ship:res_ord_1']);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        kind: 'saga',
        name: 'fulfillOrder',
        ok: true,
        commandId: 'cmd_ord_1',
        actorUserId: 'usr_1',
        stepCount: 3,
      });
    });

    it('runs LIFO compensation on step 3 failure and continues best-effort when one compensation throws', async () => {
      const order: string[] = [];

      const checkoutSaga = Saga.define('checkoutSaga', {
        rejects: [InsufficientFundsError, LedgerLockError],
        steps: [
          {
            name: 'step1_holdStock',
            execute: () =>
              Effect.sync(() => {
                order.push('exec:step1');
                return { holdId: 'h1' };
              }),
            compensate: (_ctx, res) =>
              Effect.sync(() => {
                order.push(`comp:step1:${decodeHold(res).holdId}`);
              }),
          },
          {
            name: 'step2_debitWallet',
            execute: () =>
              Effect.sync(() => {
                order.push('exec:step2');
                return { txId: 'tx2' };
              }),
            compensate: (): Effect.Effect<void, InsufficientFundsError | LedgerLockError> => {
              order.push('comp:step2:throw');
              return Effect.fail(new LedgerLockError({ message: 'Ledger temporarily locked' }));
            },
          },
          {
            name: 'step3_issueInvoice',
            execute: (): Effect.Effect<never, InsufficientFundsError | LedgerLockError> => {
              order.push('exec:step3');
              return Effect.fail(
                new InsufficientFundsError({ message: 'Invoice balance mismatch' })
              );
            },
            compensate: () =>
              Effect.sync(() => {
                order.push('comp:step3:should-not-run');
              }),
          },
        ],
      });

      const result = await executeSaga(checkoutSaga, { orderId: 'o2' });
      expect(result.ok).toBe(false);
      if (result.ok) return;

      expect(result.failedStep).toBe('step3_issueInvoice');
      expect(result.errorTag).toBe('InsufficientFunds');
      expect(result.errorMessage).toContain('Invoice balance mismatch');
      expect(result.completedSteps).toEqual(['step1_holdStock', 'step2_debitWallet']);
      // step2 compensation failed, yet step1 compensation STILL ran in strict LIFO order!
      expect(order).toEqual([
        'exec:step1',
        'exec:step2',
        'exec:step3',
        'comp:step2:throw',
        'comp:step1:h1',
      ]);
      expect(result.compensatedSteps).toEqual(['step1_holdStock']);
      expect(result.compensationErrors).toEqual([
        {
          step: 'step2_debitWallet',
          errorTag: 'LedgerLocked',
          errorMessage: 'Ledger temporarily locked',
        },
      ]);
    });

    it('supports Effect.gen run mode with ctx.step and strict LIFO compensation', async () => {
      const events: string[] = [];

      const transferSaga = Saga.define('transferFunds', {
        input: Schema.Struct({ from: Schema.String, to: Schema.String, amount: Schema.Number }),
        run: (ctx, input) =>
          Effect.gen(function* () {
            const debit = yield* ctx.step(
              'debitSource',
              () =>
                Effect.sync(() => {
                  events.push(`debit:${input.from}:${input.amount}`);
                  return { debitId: 'd_1' };
                }),
              (res) =>
                Effect.sync(() => {
                  events.push(`undoDebit:${res.debitId}`);
                })
            );

            const reserve = yield* ctx.step(
              'reserveTarget',
              () =>
                Effect.promise(async () => {
                  events.push(`reserve:${input.to}`);
                  return { slot: 's_2' };
                }),
              (res) =>
                Effect.promise(async () => {
                  events.push(`undoReserve:${res.slot}`);
                })
            );

            if (input.amount > 1000) {
              yield* ctx.step('complianceCheck', () =>
                Effect.fail(new InsufficientFundsError({ message: 'Exceeds transfer limit' }))
              );
            }

            return { debitId: debit.debitId, slot: reserve.slot };
          }),
      });

      const okRes = await executeSaga(transferSaga, { from: 'A', to: 'B', amount: 100 });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.output).toEqual({ debitId: 'd_1', slot: 's_2' });
        expect(okRes.completedSteps).toEqual(['debitSource', 'reserveTarget']);
      }

      events.length = 0;
      const failRes = await executeSaga(transferSaga, { from: 'A', to: 'B', amount: 5000 });
      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.failedStep).toBe('complianceCheck');
        expect(failRes.errorTag).toBe('InsufficientFunds');
        expect(failRes.compensatedSteps).toEqual(['reserveTarget', 'debitSource']);
        expect(failRes.compensationErrors).toEqual([]);
        expect(events).toEqual(['debit:A:5000', 'reserve:B', 'undoReserve:s_2', 'undoDebit:d_1']);
      }
    });

    it('enforces AuthZ guards, middleware roles/policies, and input validation before running steps', async () => {
      const UserProfile = Entity('UserProfile', {
        email: Schema.String,
        department: Schema.String,
        role: Schema.String,
      });
      const appAuth = Auth.identity({
        providers: ['email-otp'],
        profile: UserProfile,
        emailField: 'email',
        roleField: 'role',
      });

      const financeOnly = Auth.authorize('financeOnly', {
        identity: appAuth,
        run: (ctx) =>
          Effect.gen(function* () {
            yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
            yield* ctx.requireActor(ctx.actor.profile.department.eq('Finance'), 'Finance only');
          }),
      });

      const approverMiddleware = Middleware.role('approverRole', ['Approver', 'Admin']);

      let executed = false;
      const approvePayout = Saga.define('approvePayout', {
        input: Schema.Struct({ payoutId: PayoutIdSchema }),
        auth: financeOnly,
        middleware: [approverMiddleware],
        steps: [
          {
            name: 'markApproved',
            execute: (_ctx, input) =>
              Effect.sync(() => {
                executed = true;
                return { approved: input.payoutId };
              }),
          },
        ],
      });

      // 1. Missing actor -> Unauthorized
      const unauth = await executeSaga(approvePayout, { payoutId: toPayoutId('p1') });
      expect(unauth.ok).toBe(false);
      if (!unauth.ok) {
        expect(unauth.failedStep).toBe('auth');
        expect(unauth.errorTag).toBe('Unauthorized');
      }
      expect(executed).toBe(false);

      // 2. Wrong role -> Forbidden by middleware
      const wrongRole = await executeSaga(
        approvePayout,
        { payoutId: toPayoutId('p1') },
        {
          actor: {
            userId: toUserId('u1'),
            roles: [toRoleName('Viewer')],
            profile: { department: 'Finance' },
          },
        }
      );
      expect(wrongRole.ok).toBe(false);
      if (!wrongRole.ok) {
        expect(wrongRole.failedStep).toBe('auth');
        expect(wrongRole.errorTag).toBe('Forbidden');
      }

      // 3. Approver in wrong department -> Forbidden by policy
      const wrongDept = await executeSaga(
        approvePayout,
        { payoutId: toPayoutId('p1') },
        {
          actor: {
            userId: toUserId('u2'),
            roles: [toRoleName('Approver')],
            profile: { department: 'Sales' },
          },
        }
      );
      expect(wrongDept.ok).toBe(false);
      if (!wrongDept.ok) {
        expect(wrongDept.errorTag).toBe('Forbidden');
        expect(wrongDept.errorMessage).toBe('Finance only');
      }

      // 4. Valid actor, invalid input -> ValidationError
      const badInput: unknown = await Reflect.apply(executeSaga, undefined, [
        approvePayout,
        { payoutId: '' },
        {
          actor: {
            userId: toUserId('u3'),
            roles: [toRoleName('Approver')],
            profile: { department: 'Finance' },
          },
        },
      ]);
      expect(badInput).toMatchObject({
        ok: false,
        failedStep: 'input',
        errorTag: 'ValidationError',
      });
      expect(executed).toBe(false);

      // 5. Admin bypasses department policy via allowIf and passes middleware -> succeeds
      const allowed = await executeSaga(
        approvePayout,
        { payoutId: toPayoutId('p1') },
        {
          actor: {
            userId: toUserId('u4'),
            roles: [toRoleName('Admin')],
            profile: { department: 'Ops' },
          },
        }
      );
      expect(allowed.ok).toBe(true);
      expect(executed).toBe(true);
    });

    it('compiles CompiledSagaIR with steps, hasCompensation, auth, middleware, and rejects', () => {
      const appAuth = Auth.identity({ providers: ['teable'] });
      const saga = Saga.define('onboardTenant', {
        input: Schema.Struct({ tenantName: Schema.String, seats: Schema.Number }),
        auth: Auth.role(appAuth, ['Admin']),
        middleware: [Middleware.role('tenantProvisioner', ['Admin', 'Ops'])],
        rejects: [InsufficientFundsError, 'QuotaExceeded'],
        steps: [
          {
            name: 'createSpace',
            execute: () => Effect.succeed({ spaceId: 'spc_1' }),
            compensate: () => Effect.void,
          },
          {
            name: 'sendWelcome',
            execute: () => Effect.succeed({ sent: true }),
          },
        ],
      });

      const ir = compileSagaIR(saga);
      expect(ir.name).toBe('onboardTenant');
      expect(ir.mode).toBe('steps');
      expect(ir.steps).toEqual([
        { name: 'createSpace', hasCompensation: true },
        { name: 'sendWelcome', hasCompensation: false },
      ]);
      expect(ir.auth?.mode).toBe('role');
      expect(ir.auth?.roles).toEqual(['Admin']);
      expect(ir.middleware).toEqual(['tenantProvisioner']);
      expect(ir.middlewareRoles).toEqual(['Admin', 'Ops']);
      expect(ir.rejects).toEqual(['InsufficientFundsError', 'QuotaExceeded']);
      expect(ir.inputFields?.map((f) => f.name)).toEqual(['tenantName', 'seats']);
      expect(saga.toIR()).toEqual(ir);
    });
  });

  describe('createCommandIdempotencyCache', () => {
    it('deduplicates committed commands without re-running executeFn', async () => {
      const cache = createCommandIdempotencyCache({ maxEntries: 10, ttlMs: 60_000 });
      let executions = 0;

      const makeReceipt = (commandId: string): DomainCommandReceipt<{ readonly total: number }> =>
        createDomainCommandReceipt({
          commandId: toCommandId(commandId),
          commandName: 'createOrder',
          targetEntity: toEntityName('Order'),
          recordId: toRecordId('rec_ord_1'),
          version: toNonNegativeInt(1),
          data: { total: 420 },
        });

      const first = await cache.runOnce('cmd_1', 'createOrder', async () => {
        executions += 1;
        return makeReceipt('cmd_1');
      });
      expect(first.deduplicated).toBe(false);
      expect(isDomainCommandReceipt(first.receipt)).toBe(true);
      expect(first.receipt.recordId).toBe('rec_ord_1');

      const second = await cache.runOnce('cmd_1', 'createOrder', async () => {
        executions += 1;
        return makeReceipt('cmd_1');
      });
      expect(second.deduplicated).toBe(true);
      expect(second.receipt).toEqual(first.receipt);
      expect(executions).toBe(1);
    });

    it('coalesces concurrent in-flight promises for the same commandId', async () => {
      const cache = createCommandIdempotencyCache();
      let executions = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const p1 = cache.runOnce('cmd_concurrent', 'approveDeal', async () => {
        executions += 1;
        await gate;
        return createDomainCommandReceipt({
          commandId: toCommandId('cmd_concurrent'),
          commandName: 'approveDeal',
          targetEntity: toEntityName('Deal'),
          recordId: toRecordId('rec_deal_9'),
          version: toNonNegativeInt(2),
          data: { status: 'Won' },
        });
      });

      const p2 = cache.runOnce('cmd_concurrent', 'approveDeal', async () => {
        executions += 1;
        return createDomainCommandReceipt({
          commandId: toCommandId('cmd_concurrent'),
          commandName: 'approveDeal',
          targetEntity: toEntityName('Deal'),
          data: { status: 'ShouldNeverRun' },
        });
      });

      release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(executions).toBe(1);
      expect(r1.deduplicated).toBe(false);
      expect(r2.deduplicated).toBe(true);
      expect(r2.receipt).toEqual(r1.receipt);
    });

    it('evicts failed attempts so legitimate retries can recover', async () => {
      const cache = createCommandIdempotencyCache();
      let attempts = 0;

      await expect(
        cache.runOnce('cmd_retry', 'chargeCard', async () => {
          attempts += 1;
          throw new Error('Transient gateway timeout');
        })
      ).rejects.toThrow('Transient gateway timeout');

      expect(cache.has('cmd_retry')).toBe(false);

      const recovered = await cache.runOnce('cmd_retry', 'chargeCard', async () => {
        attempts += 1;
        return createDomainCommandReceipt({
          commandId: toCommandId('cmd_retry'),
          commandName: 'chargeCard',
          targetEntity: toEntityName('Payment'),
          recordId: toRecordId('rec_pay_1'),
          version: toNonNegativeInt(1),
          data: { paid: true },
        });
      });

      expect(attempts).toBe(2);
      expect(recovered.deduplicated).toBe(false);
      expect(recovered.receipt.data).toEqual({ paid: true });
      expect(cache.has('cmd_retry')).toBe(true);
    });

    it('enforces TTL expiration and LRU eviction cleanly', async () => {
      let clock = 1_000;
      const cache = createCommandIdempotencyCache({
        maxEntries: 2,
        ttlMs: 500,
        now: () => clock,
      });

      const mk = (id: string) =>
        createDomainCommandReceipt({
          commandId: toCommandId(id),
          commandName: 'updateItem',
          targetEntity: toEntityName('Item'),
          data: { id },
        });

      await cache.runOnce('c1', 'updateItem', () => mk('c1'));
      await cache.runOnce('c2', 'updateItem', () => mk('c2'));
      // Touch c1 so c2 becomes least recently used
      expect(cache.get('c1')?.commandId).toBe('c1');

      await cache.runOnce('c3', 'updateItem', () => mk('c3'));
      expect(cache.has('c2')).toBe(false);
      expect(cache.has('c1')).toBe(true);
      expect(cache.has('c3')).toBe(true);
      expect(cache.size()).toBe(2);

      // Advance clock past TTL -> entries expire and re-execute cleanly
      clock += 600;
      expect(cache.has('c1')).toBe(false);
      expect(cache.size()).toBe(0);

      let reExecuted = false;
      const fresh = await cache.runOnce('c1', 'updateItem', () => {
        reExecuted = true;
        return mk('c1');
      });
      expect(reExecuted).toBe(true);
      expect(fresh.deduplicated).toBe(false);
    });
  });

  describe('waitForComputedConsistency', () => {
    it('polls with bounded delays until predicate converges', async () => {
      const slept: number[] = [];
      const rows = [
        { id: 'rec_1', rollupTotal: 0 },
        { id: 'rec_1', rollupTotal: 0 },
        { id: 'rec_1', rollupTotal: 350 },
      ];

      const res = await waitForComputedConsistency({
        fetchRow: (attempt) => rows[attempt - 1],
        predicate: (row) => Boolean(row && row.rollupTotal >= 350),
        sleep: async (ms) => {
          slept.push(ms);
        },
      });

      expect(res.converged).toBe(true);
      expect(res.attempts).toBe(3);
      expect(res.row).toEqual({ id: 'rec_1', rollupTotal: 350 });
      expect(slept).toEqual([120, 250]);
      expect(DEFAULT_COMPUTED_CONSISTENCY_DELAYS_MS).toEqual([120, 250, 500]);
    });

    it('returns converged: false gracefully after exhausting maxAttempts', async () => {
      const slept: number[] = [];
      const res = await waitForComputedConsistency({
        fetchRow: () => ({ id: 'rec_2', status: 'Pending' }),
        predicate: (row) => row?.status === 'Synced',
        delaysMs: [50, 100],
        maxAttempts: 4,
        sleep: async (ms) => {
          slept.push(ms);
        },
      });

      expect(res.converged).toBe(false);
      expect(res.attempts).toBe(4);
      expect(res.row).toEqual({ id: 'rec_2', status: 'Pending' });
      // Reuses last delay (100) for attempt 3 -> 4
      expect(slept).toEqual([50, 100, 100]);
    });

    it('converges immediately on attempt 1 with zero sleeps and respects AbortSignal', async () => {
      const slept: number[] = [];
      const immediate = await waitForComputedConsistency({
        fetchRow: () => ({ id: 'rec_fast', total: 99 }),
        predicate: (row) => row?.total === 99,
        sleep: async (ms) => {
          slept.push(ms);
        },
      });
      expect(immediate.converged).toBe(true);
      expect(immediate.attempts).toBe(1);
      expect(slept).toEqual([]);

      const controller = new AbortController();
      const aborted = await waitForComputedConsistency({
        fetchRow: (attempt) => {
          if (attempt === 1) controller.abort();
          return { id: 'rec_abort', ready: false };
        },
        predicate: (row) => Boolean(row?.ready),
        signal: controller.signal,
        sleep: async (ms) => {
          slept.push(ms);
        },
      });
      expect(aborted.converged).toBe(false);
      expect(aborted.attempts).toBe(1);
      expect(slept).toEqual([]);
    });
  });

  describe('DomainObserver Telemetry Hub', () => {
    it('delivers trace events to function and object observers and never throws when an observer fails', () => {
      const capturedFn: DomainTraceEvent[] = [];
      const capturedObj: DomainTraceEvent[] = [];

      const unsubBadSync = registerDomainObserver(() => {
        throw new Error('broken observer');
      });
      const unsubBadAsync = registerDomainObserver(async () => {
        throw new Error('broken async observer');
      });
      const unsubGoodFn = registerDomainObserver((ev) => {
        capturedFn.push(ev);
      });
      const unsubGoodObj = registerDomainObserver({
        onEvent(ev) {
          capturedObj.push(ev);
        },
      });

      expect(getDomainObserverCount()).toBe(4);

      const sampleEvent: DomainTraceEvent = {
        kind: 'command',
        name: 'approveInvoice',
        durationMs: toNonNegativeAmount(14),
        ok: true,
        commandId: toCommandId('cmd_inv_1'),
        actorUserId: toUserId('usr_9'),
        recordId: toRecordId('rec_inv_1'),
        metadata: { deduplicated: false },
      };

      expect(() => emitDomainTrace(sampleEvent)).not.toThrow();
      expect(capturedFn).toEqual([sampleEvent]);
      expect(capturedObj).toEqual([sampleEvent]);

      unsubBadSync();
      unsubBadAsync();
      unsubGoodFn();
      expect(getDomainObserverCount()).toBe(1);

      const policyEvent: DomainTraceEvent = {
        kind: 'policy',
        name: 'notifyBigDeal',
        durationMs: toNonNegativeAmount(4),
        ok: false,
        errorTag: 'EmailServiceUnavailable',
      };
      emitDomainTrace(policyEvent);
      expect(capturedFn).toHaveLength(1);
      expect(capturedObj).toEqual([sampleEvent, policyEvent]);

      unsubGoodObj();
      expect(getDomainObserverCount()).toBe(0);
    });
  });
});
