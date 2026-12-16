export type ProvisionResourceType = 'table' | 'base';

const defaultStaleMs = 60 * 60_000;
const defaultLeaseMs = 5 * 60_000;
// Writers renew their lease every ten seconds; a shorter lease would expire
// between two successful renewals.
const minLeaseMs = 60_000;

const parsePositiveInteger = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

/**
 * How long a pending resource may go untouched before it counts as stale, and
 * how long a writer's heartbeat lease stays valid. The reconciler and base
 * transfers (which leave out tables nobody is still provisioning) read the
 * same settings.
 */
export const resolveProvisionWindows = (read: (key: string) => string | undefined) => ({
  staleMs: parsePositiveInteger(read('TABLE_PROVISION_RECONCILIATION_STALE_MS'), defaultStaleMs),
  leaseMs: Math.max(
    minLeaseMs,
    parsePositiveInteger(read('TABLE_PROVISION_RECONCILIATION_LEASE_MS'), defaultLeaseMs)
  ),
});

/**
 * One resource that is still `pending` past the staleness cutoff.
 *
 * `attemptStartedTime` is the durable record of the writer that set the state;
 * `hasSchemaOperation` protects resources the v2 runner already owns.
 */
export interface IProvisionReconciliationCandidate {
  resourceType: ProvisionResourceType;
  resourceId: string;
  baseId?: string | null;
  deletedTime: Date | null;
  createdTime: Date;
  lastModifiedTime: Date | null;
  attemptStartedTime: Date | null;
  hasSchemaOperation: boolean;
  staleBefore: Date;
}

/**
 * What the routed data database reported for one resource.
 *
 * `writerActive` is true when a session on that database is still running or
 * holding a statement that names the resource — an uncommitted `CREATE TABLE`
 * is invisible to `to_regclass`, so existence alone cannot prove the writer is
 * gone.
 */
export interface IProvisionStorageProbe {
  exists: boolean;
  writerActive: boolean;
}

export type ProvisionReconciliationDecision =
  | 'ignored_deleted'
  | 'ignored_not_stale'
  | 'ignored_fresh_attempt'
  | 'alert_unknown_owner'
  | 'alert_schema_operation'
  | 'alert_storage_present'
  | 'alert_writer_activity'
  | 'alert_termination_unconfirmed'
  | 'alert_probe_unavailable'
  | 'alert_termination_observed';

/**
 * Conservative alerting rules for a `pending` resource. The reconciler never
 * changes `provision_state`: a resource whose durable attempt is stale, whose
 * physical storage is absent and whose writer shows no activity is alerted on
 * as a likely orphan (`alert_termination_observed`), but it stays `pending`
 * because a paused-but-live writer cannot be distinguished from a dead one by
 * observation alone. Anything else is ignored or alerted on. Pass the probe
 * only when the routed data database could actually be read — an unreadable
 * database is not evidence of missing storage.
 */
export function decideProvisionReconciliation(
  candidate: IProvisionReconciliationCandidate,
  probe?: IProvisionStorageProbe
): ProvisionReconciliationDecision {
  if (candidate.deletedTime) {
    return 'ignored_deleted';
  }

  if ((candidate.lastModifiedTime ?? candidate.createdTime) >= candidate.staleBefore) {
    return 'ignored_not_stale';
  }

  if (candidate.hasSchemaOperation) {
    return 'alert_schema_operation';
  }

  if (!candidate.attemptStartedTime) {
    // Stock rows and v1 rows written before this release: the owner is unknown,
    // so an alert is the only safe answer for them.
    return 'alert_unknown_owner';
  }

  if (candidate.attemptStartedTime >= candidate.staleBefore) {
    return 'ignored_fresh_attempt';
  }

  if (!probe) {
    return 'alert_probe_unavailable';
  }

  // A physical table means schema creation finished; the row copy may not have,
  // and only the original writer can know. Never publish that as ready or error.
  if (probe.exists) {
    return 'alert_storage_present';
  }

  // An uncommitted DDL leaves no storage but is visible in the database's
  // session activity. A live writer here is not a stale row.
  if (probe.writerActive) {
    return 'alert_writer_activity';
  }

  // The service additionally requires the same generation to have been observed
  // inert in an earlier round before it raises this alert.
  return 'alert_termination_observed';
}
