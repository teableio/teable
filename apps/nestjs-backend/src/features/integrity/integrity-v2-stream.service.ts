import { BadRequestException, Injectable } from '@nestjs/common';
import type {
  IIntegrityIssue,
  IV2SchemaIntegrityCheckResult,
  IV2SchemaIntegrityFilterStatus,
  IV2SchemaIntegrityRepairResult,
  IV2SchemaIntegrityRepairRo,
} from '@teable/openapi';
import { IntegrityIssueType } from '@teable/openapi';
import { SYSTEM_RULE_FIELD_ID } from '@teable/v2-adapter-table-repository-postgres';
import { IntegrityV2Service } from './integrity-v2.service';
import type { IntegrityScope, IntegrityTable } from './link-integrity.service';
import { LinkIntegrityService } from './link-integrity.service';

const storageRulePrefix = 'storage_integrity:';
const deferredStorageRules = new Set([
  IntegrityIssueType.MissingRecordReference,
  IntegrityIssueType.InvalidLinkReference,
  IntegrityIssueType.EmptyString,
]);

type StreamScope = IntegrityScope & { emptyStringTableId?: string | null };
type StorageRepair = { table: IntegrityTable; issue: IIntegrityIssue };

/** Adds checks on raw persisted state that the hydrated V2 schema cannot see. */
@Injectable()
export class IntegrityV2StreamService {
  constructor(
    private readonly schema: IntegrityV2Service,
    private readonly storage: LinkIntegrityService
  ) {}

  async *check(scope: StreamScope, statuses?: IV2SchemaIntegrityFilterStatus[]) {
    const rawMissingPrimaries = new Set<string>();
    if (this.includesStatus(statuses, 'error')) {
      for await (const { table, issues } of this.storage.checkSupplementalIntegrity(scope, {
        emptyStringTableId: scope.emptyStringTableId,
      })) {
        for (const issue of issues) {
          if (issue.type === IntegrityIssueType.MissingPrimary) rawMissingPrimaries.add(table.id);
          const blocked = await this.storage.getRepairBlocker(table.id, issue);
          yield this.describeIssue(table, issue, blocked);
        }
      }
    }
    const native =
      'tableId' in scope
        ? await this.schema.createCheckStream(scope.tableId, statuses)
        : await this.schema.createBaseCheckStream(scope.baseId, statuses);
    for await (const result of native) {
      // The raw check supplies actionable repair for primary metadata preflight failures.
      if (
        result.ruleId === 'table_missing_primary_field' &&
        result.tableId &&
        rawMissingPrimaries.has(result.tableId)
      ) {
        continue;
      }
      yield result;
    }
  }

  async createRepair(
    scope: StreamScope,
    repair: IV2SchemaIntegrityRepairRo
  ): Promise<AsyncGenerator<IV2SchemaIntegrityRepairResult>> {
    let type: IntegrityIssueType | undefined;
    if ('tableId' in scope && repair.ruleId) {
      if (!repair.ruleId.startsWith(storageRulePrefix)) {
        if (
          repair.fieldId &&
          (repair.ruleId === `junction_table:${repair.fieldId}` ||
            repair.ruleId === `fk_column:${repair.fieldId}`)
        ) {
          await this.storage.assertBackfillAccess(scope.tableId, repair.fieldId);
        }
        return this.schema.createRepairStream(scope.tableId, repair);
      }
      type = Object.values(IntegrityIssueType).find(
        (candidate) =>
          `${storageRulePrefix}${candidate}` === repair.ruleId &&
          Object.hasOwn(descriptions, candidate)
      );
      if (!type) throw new BadRequestException('Unknown storage integrity rule');
      if (!repair.fieldId) {
        throw new BadRequestException('fieldId is required when ruleId is provided');
      }
    }

    await this.storage.assertTargetExists(scope, scope.emptyStringTableId);
    const includeStorage =
      !repair.targetStatuses?.length || repair.targetStatuses.includes('error');
    const scheduled = includeStorage
      ? await this.preflightStorageRepairs(scope, repair.fieldId, type)
      : [];
    return this.repair(scope, repair, scheduled, includeStorage);
  }

  private async preflightStorageRepairs(
    scope: StreamScope,
    fieldId?: string,
    type?: IntegrityIssueType
  ): Promise<StorageRepair[]> {
    const scheduled: StorageRepair[] = [];
    for await (const { table, issues } of this.storage.checkSupplementalIntegrity(scope, {
      type,
      fieldId,
      emptyStringTableId: scope.emptyStringTableId,
      // Bulk native repair can create the missing payload column. Authorize the resulting
      // record rewrite even though the field has no stored JSON to inspect yet.
      missingPayloadAsEmpty: !type,
      requireOrphanReadAccess: Boolean(type),
      preflightBackfill: !type,
    })) {
      for (const issue of issues) {
        // Reject denied repairs before the controller audits or any native repair can run.
        await this.storage.assertRepairAccess(table.id, issue);
        if (type || !deferredStorageRules.has(issue.type)) scheduled.push({ table, issue });
      }
    }
    return scheduled;
  }

  private async *repair(
    scope: StreamScope,
    repair: IV2SchemaIntegrityRepairRo,
    scheduled: StorageRepair[],
    includeStorage: boolean
  ): AsyncGenerator<IV2SchemaIntegrityRepairResult> {
    // Restore metadata needed to hydrate native schema targets before resolving the native stream.
    for (const { table, issue } of scheduled) {
      const result = await this.repairIssue(table, issue, repair.dryRun);
      if (this.includesStatus(repair.statuses, result.status)) yield result;
    }

    if ('tableId' in scope && repair.ruleId) {
      if (!scheduled.length && this.includesStatus(repair.statuses, 'skipped')) {
        yield {
          id: `${scope.tableId}:${repair.fieldId}:${repair.ruleId}`,
          tableId: scope.tableId,
          fieldId: repair.fieldId ?? '',
          fieldName: repair.fieldId ?? '',
          ruleId: repair.ruleId,
          ruleDescription: 'Persisted integrity repair',
          status: 'skipped',
          outcome: 'skipped',
          message: 'No matching issue with the requested repair status was found.',
          required: true,
          timestamp: Date.now(),
        };
      }
      return;
    }

    // Observe native failures independently of the client's display filter. If the native
    // iterator throws, the controller reports the error and reconciliation never starts.
    const nativeRepair = includeStorage ? { ...repair, statuses: undefined } : repair;
    const native =
      'tableId' in scope
        ? await this.schema.createRepairStream(scope.tableId, nativeRepair)
        : await this.schema.createBaseRepairStream(scope.baseId, nativeRepair);
    if (!includeStorage) {
      yield* native;
      return;
    }

    const failedTargets = yield* this.trackNativeFailures(native, repair.statuses);
    if (failedTargets.has('')) return;

    // Reconcile against repaired storage only. An incomplete backfill can leave an empty
    // relation table whose contents must not replace the original, recoverable payload.
    for await (const { table, issues } of this.storage.checkSupplementalIntegrity(scope, {
      types: deferredStorageRules,
      fieldId: repair.fieldId,
      emptyStringTableId: scope.emptyStringTableId,
      skipRecordsFor: (tableId, fieldId) =>
        failedTargets.has(tableId) || failedTargets.has(fieldId),
    })) {
      for (const issue of issues) {
        const result = await this.repairIssue(table, issue, repair.dryRun);
        if (this.includesStatus(repair.statuses, result.status)) yield result;
      }
    }
  }

  private async *trackNativeFailures(
    native: AsyncGenerator<IV2SchemaIntegrityRepairResult>,
    statuses?: IV2SchemaIntegrityFilterStatus[]
  ): AsyncGenerator<IV2SchemaIntegrityRepairResult, Set<string>> {
    const failedTargets = new Set<string>();
    const unfinished = new Map<string, IV2SchemaIntegrityRepairResult>();
    for await (const result of native) {
      const unconfirmedSuccess = result.status === 'success' && !result.outcome;
      if (unconfirmedSuccess || result.status === 'pending' || result.status === 'running') {
        unfinished.set(result.id, result);
      } else {
        unfinished.delete(result.id);
      }
      // A skipped rule was excluded by targetStatuses or had a skipped or failed dependency.
      // Track the actual failure at its source; the supplemental scan checks physical storage.
      if (result.status === 'error' || result.status === 'warn') {
        failedTargets.add(this.nativeFailureTarget(result));
      }
      if (!unconfirmedSuccess && this.includesStatus(statuses, result.status)) yield result;
    }
    for (const result of unfinished.values()) {
      failedTargets.add(this.nativeFailureTarget(result));
      if (this.includesStatus(statuses, 'error')) {
        yield {
          ...result,
          status: 'error',
          message:
            'Native repair ended without a confirmed result. Supplemental repair was skipped.',
        };
      }
    }
    return failedTargets;
  }

  private nativeFailureTarget(result: IV2SchemaIntegrityRepairResult): string {
    if (!result.tableId) return '';
    if (!result.fieldId || result.fieldId === SYSTEM_RULE_FIELD_ID) return result.tableId;
    return result.fieldId;
  }

  private async repairIssue(
    table: IntegrityTable,
    issue: IIntegrityIssue,
    dryRun?: boolean
  ): Promise<IV2SchemaIntegrityRepairResult> {
    await this.storage.assertRepairAccess(table.id, issue);
    const blocked = await this.storage.getRepairBlocker(table.id, issue);
    const row = this.describeIssue(table, issue, blocked);
    if (blocked) return { ...row, status: 'warn', outcome: 'manual', message: blocked };
    try {
      if (dryRun) {
        return {
          ...row,
          status: 'success',
          outcome: 'unchanged',
          preview: 'operation',
          message: `Dry run: ${row.ruleDescription}. ${issue.message}`,
        };
      }
      const result = await this.storage.repairIssue(table.id, issue);
      return {
        ...row,
        status: 'success',
        outcome: result ? 'repaired' : 'unchanged',
        message: result?.message ?? 'The issue is no longer present.',
      };
    } catch (error) {
      return {
        ...row,
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private describeIssue(
    table: IntegrityTable,
    issue: IIntegrityIssue,
    blocked?: string
  ): IV2SchemaIntegrityCheckResult {
    const ruleId = `${storageRulePrefix}${issue.type}`;
    return {
      id: `${table.id}:${issue.fieldId}:${ruleId}`,
      baseId: table.baseId,
      tableId: table.id,
      tableName: table.name,
      fieldId: issue.fieldId,
      fieldName: issue.fieldId === table.id ? table.name : issue.fieldId,
      ruleId,
      ruleDescription: descriptions[issue.type] ?? issue.type,
      status: 'error',
      message: issue.message,
      repair: {
        mode: 'auto',
        available: !blocked,
        reason: blocked ? { fallback: blocked } : undefined,
      },
      required: true,
      timestamp: Date.now(),
      dependencies: [],
      depth: 0,
    };
  }

  private includesStatus(
    statuses: IV2SchemaIntegrityFilterStatus[] | undefined,
    status: IV2SchemaIntegrityRepairResult['status']
  ) {
    return (
      !statuses?.length ||
      (status !== 'pending' && status !== 'running' && statuses.includes(status))
    );
  }
}

const descriptions: Partial<Record<IntegrityIssueType, string>> = {
  [IntegrityIssueType.InvalidLinkReference]:
    'Stored link values must match the underlying relations',
  [IntegrityIssueType.MissingRecordReference]: 'Remove references to missing linked records',
  [IntegrityIssueType.ReferenceFieldNotFound]: 'Dependencies must refer to existing fields',
  [IntegrityIssueType.EmptyString]: 'Blank text cells must be stored as null',
  [IntegrityIssueType.SymmetricFieldNotFound]: 'A two-way link must have a paired field',
  [IntegrityIssueType.InvalidFilterOperator]:
    'Filter operators must match the referenced field type',
  [IntegrityIssueType.InvalidPrimaryLookup]: 'A primary field cannot be a lookup',
  [IntegrityIssueType.InvalidPrimaryType]: 'A primary field must have a supported type',
  [IntegrityIssueType.MissingPrimary]: 'A table must have a primary field',
};
