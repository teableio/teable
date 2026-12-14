export type PostgresShortTxSlotRelease = () => void;
export type PostgresShortTxSlotAcquirer = () => PostgresShortTxSlotRelease | undefined;

const poolShortTxSlotAcquirers = new WeakMap<object, PostgresShortTxSlotAcquirer>();

/**
 * Registers an atomic non-blocking slot acquirer for a PostgreSQL Kysely root
 * handle. Callers running inside an open transaction call this before borrowing
 * an independent short-transaction connection from the same pool so concurrent
 * transactions cannot TOCTOU-oversubscribe the pool or self-deadlock on max=1 /
 * saturated pools. Unregistered handles fail closed (return `undefined`).
 */
export const registerPostgresPoolShortTxSlotAcquirer = (
  db: object,
  acquire: PostgresShortTxSlotAcquirer
): void => {
  poolShortTxSlotAcquirers.set(db, acquire);
};

export const tryAcquirePostgresPoolShortTxSlot = (
  db: object
): PostgresShortTxSlotRelease | undefined => {
  const acquire = poolShortTxSlotAcquirers.get(db);
  return acquire ? acquire() : undefined;
};
