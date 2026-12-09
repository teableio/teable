import { describe, expect, it } from 'vitest';
import {
  decideProvisionReconciliation,
  type IProvisionReconciliationCandidate,
} from './provision-reconciliation-decision';

const staleBefore = new Date('2026-12-02T00:00:00.000Z');
const staleTime = new Date('2026-12-01T20:00:00.000Z');
const freshTime = new Date('2026-12-02T01:00:00.000Z');

const candidate = (
  overrides: Partial<IProvisionReconciliationCandidate> = {}
): IProvisionReconciliationCandidate => ({
  resourceType: 'table',
  resourceId: 'tblCandidate',
  baseId: 'bseCandidate',
  deletedTime: null,
  createdTime: staleTime,
  lastModifiedTime: staleTime,
  attemptStartedTime: staleTime,
  hasSchemaOperation: false,
  staleBefore,
  ...overrides,
});

describe('decideProvisionReconciliation', () => {
  it('ignores a resource that is already out of the pending state or trashed', () => {
    expect(decideProvisionReconciliation(candidate({ deletedTime: staleTime }))).toBe(
      'ignored_deleted'
    );
  });

  it('ignores a resource whose metadata moved inside the staleness window', () => {
    expect(decideProvisionReconciliation(candidate({ lastModifiedTime: freshTime }))).toBe(
      'ignored_not_stale'
    );
    expect(
      decideProvisionReconciliation(candidate({ lastModifiedTime: null, createdTime: freshTime }))
    ).toBe('ignored_not_stale');
  });

  it('alerts instead of converging a pending row with no attempt (stock or foreign owner)', () => {
    expect(decideProvisionReconciliation(candidate({ attemptStartedTime: null }))).toBe(
      'alert_unknown_owner'
    );
  });

  it('ignores a fresh attempt because its writer may still be working', () => {
    expect(decideProvisionReconciliation(candidate({ attemptStartedTime: freshTime }))).toBe(
      'ignored_fresh_attempt'
    );
  });

  it('alerts instead of converging a resource the v2 runner owns', () => {
    expect(decideProvisionReconciliation(candidate({ hasSchemaOperation: true }))).toBe(
      'alert_schema_operation'
    );
  });

  it('asks for the routed storage probe before deciding', () => {
    expect(decideProvisionReconciliation(candidate())).toBe('alert_probe_unavailable');
  });

  it('alerts and never publishes storage that may hold a partial copy', () => {
    expect(decideProvisionReconciliation(candidate(), { exists: true, writerActive: false })).toBe(
      'alert_storage_present'
    );
  });

  it('alerts while a provisioning statement is still visible on the routed database', () => {
    expect(decideProvisionReconciliation(candidate(), { exists: false, writerActive: true })).toBe(
      'alert_writer_activity'
    );
  });

  it('signals a likely orphan only when storage is missing and no writer is active', () => {
    expect(decideProvisionReconciliation(candidate(), { exists: false, writerActive: false })).toBe(
      'alert_termination_observed'
    );
  });

  it('keeps a v2-owned operation out of reach of the storage probe', () => {
    expect(
      decideProvisionReconciliation(candidate({ hasSchemaOperation: true }), {
        exists: true,
        writerActive: true,
      })
    ).toBe('alert_schema_operation');
  });
});
