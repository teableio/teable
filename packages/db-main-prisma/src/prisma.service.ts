import type { OnModuleInit } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { nanoid } from 'nanoid';
import type { ClsService, Terminal } from 'nestjs-cls';
import type { IDatabaseTarget } from './database-url';
import type { IPgPoolLease } from './pg-pool-registry';
import { createPrismaPgAdapter } from './prisma-pg-adapter';
import { TimeoutHttpException } from './utils';

interface ITx {
  // Terminal: nestjs-cls would otherwise type a dot path for every member of every model delegate,
  // more than the compiler takes.
  client?: Terminal<Prisma.TransactionClient>;
  timeStr?: string;
  id?: string;
  rawOpMaps?: unknown;
  completionCallbacks?: Array<() => Promise<void>>;
  afterCommitCallbacks?: Array<() => Promise<void>>;
  schemaLeaseChecks?: Set<() => Promise<void>>;
}

type ITxStoreKey = 'tx' | 'dataTx';

/**
 * The model methods that write; reads skip the extension and pay nothing for it. Prisma 6.2.1 and
 * 7.10.1 have these nine; check the list when upgrading Prisma, as a new write method would not
 * reach the hooks.
 */
export const modelWriteOperations = [
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'upsert',
  'delete',
  'deleteMany',
] as const;

export type IModelWriteOperation = (typeof modelWriteOperations)[number];

/** A top-level model write about to run on the service or on one of its transaction clients. */
export interface IModelWriteEvent {
  model: Prisma.ModelName;
  /** The model method that wrote (`update`, `createMany`, ...). */
  operation: IModelWriteOperation;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any;
  /**
   * A `$tx` transaction of this service is open in the current CLS context. The write itself may
   * not be part of it: a write through the root client while `$tx` is open is marked too, so work
   * deferred to the commit is dropped if that transaction rolls back. Inside `$tx`, write through
   * the transaction client or `txClient()`.
   */
  inTransaction: boolean;
}

/** Runs after the write succeeds. */
export type IAfterModelWrite = () => Promise<void> | void;

/**
 * Runs before the write; read `args` here, and return what to do once the write succeeds. A hook
 * that throws stops the write, as a `$use` middleware did when it threw before calling `next`.
 */
export type IModelWriteHook = (event: IModelWriteEvent) => IAfterModelWrite | void;

function proxyClient(tx: Prisma.TransactionClient) {
  return new Proxy(tx, {
    get(target, p) {
      if (p === '$queryRawUnsafe' || p === '$executeRawUnsafe') {
        return async function (query: string, ...args: unknown[]) {
          try {
            return await target[p](query, ...args);
          } catch (e: unknown) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2028') {
              throw new TimeoutHttpException();
            }
            throw e;
          }
        };
      }
      return target[p as keyof typeof target];
    },
  });
}

@Injectable()
class NamedPrismaService
  extends PrismaClient<Prisma.PrismaClientOptions, 'query'>
  implements OnModuleInit
{
  private readonly logger: Logger;

  private afterTxCb?: () => void;

  private readonly modelWriteHooks = new Map<string, IModelWriteHook[]>();

  // Default transaction options from environment variables
  // Prisma's built-in defaults: timeout=5000ms, maxWait=2000ms
  private readonly defaultTxTimeout = Number(process.env.PRISMA_TRANSACTION_TIMEOUT ?? 5000);
  private readonly defaultTxMaxWait = Number(process.env.PRISMA_TRANSACTION_MAX_WAIT ?? 2000);

  constructor(
    private readonly cls: ClsService<Record<ITxStoreKey, ITx>>,
    target: IDatabaseTarget,
    private readonly txStoreKey: ITxStoreKey,
    private readonly poolLease: IPgPoolLease,
    schema?: string
  ) {
    const logConfig = {
      log: [
        // {
        //   level: 'query',
        //   emit: 'event',
        // },
        {
          level: 'error',
          emit: 'stdout',
        },
        // {
        //   level: 'info',
        //   emit: 'stdout',
        // },
        // {
        //   level: 'warn',
        //   emit: 'stdout',
        // },
      ],
    };
    const initialConfig = process.env.NODE_ENV === 'production' ? {} : { ...logConfig };

    super({
      ...initialConfig,
      adapter: createPrismaPgAdapter(poolLease.pool, schema),
    });

    this.logger = new Logger(target === 'meta' ? MetaPrismaService.name : DataPrismaService.name);

    // Log transaction timeout configuration on startup (must be after super())
    console.log(
      `[${target} PrismaService] Transaction defaults: timeout=${this.defaultTxTimeout}ms, maxWait=${this.defaultTxMaxWait}ms (from env: PRISMA_TRANSACTION_TIMEOUT=${process.env.PRISMA_TRANSACTION_TIMEOUT}, PRISMA_TRANSACTION_MAX_WAIT=${process.env.PRISMA_TRANSACTION_MAX_WAIT})`
    );

    // The extended client returned below has no `$on`, so subscribe here.
    if (process.env.NODE_ENV !== 'production') {
      this.$on('query', async (e) => {
        this.logger.debug({
          Query: e.query,
          Params: e.params,
          Duration: `${e.duration} ms`,
        });
      });
    }

    // Prisma 6.14 removed `$use` middleware; a query extension replaces it. `$extends` returns a
    // new client instead of changing this one, so the service hands that client back as itself:
    // injection, `txClient()` and the transactions `$tx` opens all run through the extension.
    // Class methods and fields still resolve through it, but `instanceof` no longer holds.
    // Listing the keys of a transaction client opened on an extended client throws unless
    // patches/@prisma__client@7.10.1.patch is applied.
    return this.withModelWriteHooks();
  }

  private withModelWriteHooks(): this {
    const hooks = this.modelWriteHooks;
    const cls = this.cls;
    const txClientKey = `${this.txStoreKey}.client` as const;
    const runWriteHooks = async ({
      model,
      operation,
      args,
      query,
    }: {
      model: Prisma.ModelName;
      operation: IModelWriteOperation;
      args: IModelWriteEvent['args'];
      query: (args: IModelWriteEvent['args']) => Promise<unknown>;
    }) => {
      const modelHooks = hooks.get(model);
      if (!modelHooks?.length) return query(args);
      const event: IModelWriteEvent = {
        model,
        operation,
        args,
        inTransaction: cls.isActive() && Boolean(cls.get(txClientKey)),
      };
      // Every hook reads the args before the write, so a bad argument fails before anything is
      // written; the work they return runs only after the write succeeds.
      const afterWrite = modelHooks.map((hook) => hook(event));
      const result = await query(args);
      for (const after of afterWrite) await after?.();
      return result;
    };
    // Prisma looks query callbacks up by operation, so registering only the writes leaves every
    // read on the fast path, without the argument copy an extension costs.
    return this.$extends({
      name: 'teable-model-write-hooks',
      query: {
        $allModels: Object.fromEntries(modelWriteOperations.map((op) => [op, runWriteHooks])),
      },
    }) as unknown as this;
  }

  /**
   * Runs `hook` before each top-level write on `model`, made through this service, `txClient()` or
   * a `$tx` transaction client, and what it returns after the write succeeds. A failed write skips
   * that part, and the caller sees either part's own failure. Nested writes
   * (`space.create({ data: { collaborators: ... } })`) do not trigger it, as they did not trigger
   * `$use`.
   */
  onModelWrite(model: Prisma.ModelName, hook: IModelWriteHook): void {
    const modelHooks = this.modelWriteHooks.get(model) ?? [];
    modelHooks.push(hook);
    this.modelWriteHooks.set(model, modelHooks);
  }

  /** Subscribes to query events; the service is an extended client, which has no `$on`. */
  onQueryEvent(listener: (event: Prisma.QueryEvent) => void): void {
    super.$on('query', listener);
  }

  /** Compare the registry-owned pool itself, including its connection role and options. */
  usesPgPool(pool: IPgPoolLease['pool']): boolean {
    return this.poolLease.pool === pool;
  }

  bindAfterTransaction(fn: () => void) {
    this.afterTxCb = fn;
  }

  /** Runs the registered post-commit hook after an externally owned transaction commits. */
  async flushAfterTransaction(): Promise<void> {
    await this.afterTxCb?.();
  }

  /** Registers only while a real transaction is active; never runs after rollback. */
  afterCommit(callback: () => Promise<void>): boolean {
    const callbacks = this.cls.get(`${this.txStoreKey}.afterCommitCallbacks`);
    if (!callbacks || !this.cls.get(`${this.txStoreKey}.client`)) return false;
    callbacks.push(callback);
    return true;
  }

  /** Lazily attaches rollback work to the existing transaction completion queue. */
  afterRollback(callback: () => Promise<void>): boolean {
    const completion = this.cls.get(`${this.txStoreKey}.completionCallbacks`);
    const afterCommit = this.cls.get(`${this.txStoreKey}.afterCommitCallbacks`);
    if (!completion || !afterCommit || !this.cls.get(`${this.txStoreKey}.client`)) return false;
    let committed = false;
    // Mark the acknowledged commit before any fallible user after-commit callback.
    afterCommit.unshift(async () => {
      committed = true;
    });
    completion.push(async () => {
      if (!committed) await callback();
    });
    return true;
  }

  /**
   * Executes a transaction using the provided function and options.
   * If a transaction client is already defined in the current context, the function is executed using it.
   * Otherwise, a new transaction is created and the function is executed using it.
   * @param fn The function to execute within the transaction.
   * @param options The options to use when creating the transaction.
   * @returns The result of the executed function.
   */
  async $tx<R = unknown>(
    fn: (prisma: Prisma.TransactionClient) => Promise<R>,
    options?: {
      maxWait?: number;
      timeout?: number;
      isolationLevel?: Prisma.TransactionIsolationLevel;
    }
  ): Promise<R> {
    let result: R = undefined as R;
    const txClient = this.cls.get(`${this.txStoreKey}.client`);
    if (txClient) {
      return await fn(txClient);
    }

    // Apply default timeout and maxWait from environment if not explicitly provided
    const txOptions = {
      timeout: options?.timeout ?? this.defaultTxTimeout,
      maxWait: options?.maxWait ?? this.defaultTxMaxWait,
      ...(options?.isolationLevel && { isolationLevel: options.isolationLevel }),
    };

    await this.cls.runWith(this.cls.get(), async () => {
      const completionCallbacks: Array<() => Promise<void>> = [];
      const afterCommitCallbacks: Array<() => Promise<void>> = [];
      try {
        result = await super.$transaction<R>(async (prisma) => {
          prisma = proxyClient(prisma);
          // Assign the typed slot directly so CLS does not expand every generated
          // Prisma delegate while inferring a recursive property path.
          const store = this.cls.get<Record<ITxStoreKey, ITx>>();
          const tx: ITx = (store[this.txStoreKey] ??= {});
          tx.client = prisma;
          tx.id = nanoid();
          tx.timeStr = new Date().toISOString();
          tx.completionCallbacks = completionCallbacks;
          tx.afterCommitCallbacks = afterCommitCallbacks;
          try {
            const value = await fn(prisma);
            for (const check of tx.schemaLeaseChecks ?? []) {
              await check();
            }
            return value;
          } finally {
            tx.client = undefined;
            tx.id = undefined;
            tx.timeStr = undefined;
            tx.completionCallbacks = undefined;
            tx.afterCommitCallbacks = undefined;
            tx.schemaLeaseChecks = undefined;
          }
        }, txOptions);
        for (const callback of afterCommitCallbacks) await callback();
        this.afterTxCb?.();
      } finally {
        // Schema leases protect until PostgreSQL has acknowledged commit or rollback,
        // not merely until the inner mutation callback returned.
        for (const release of completionCallbacks.reverse()) await release();
      }
    });

    return result;
  }

  txClient(): Prisma.TransactionClient {
    const txClient = this.cls.get(`${this.txStoreKey}.client`);
    if (!txClient) {
      // console.log('transactionId', 'none');
      return this;
    }
    // const id = this.cls.get('tx.id');
    // console.log('transactionId', id);
    return txClient;
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    try {
      await this.$disconnect();
    } finally {
      await this.poolLease.release();
    }
  }
}

@Injectable()
export class MetaPrismaService extends NamedPrismaService {
  constructor(cls: ClsService<Record<ITxStoreKey, ITx>>, poolLease: IPgPoolLease, schema?: string) {
    super(cls, 'meta', 'tx', poolLease, schema);
  }
}

@Injectable()
export class PrismaService extends MetaPrismaService {}

@Injectable()
export class DataPrismaService extends NamedPrismaService {
  constructor(cls: ClsService<Record<ITxStoreKey, ITx>>, poolLease: IPgPoolLease, schema?: string) {
    super(cls, 'data', 'dataTx', poolLease, schema);
  }
}
