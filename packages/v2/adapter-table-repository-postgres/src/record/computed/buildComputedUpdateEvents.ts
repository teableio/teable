import type { BaseId, IBatchMutationOrchestration } from '@teable/v2-core';
import { RecordsBatchUpdated, TableId } from '@teable/v2-core';

import type { RecordChangeData, StepChangeData } from './ComputedFieldUpdater';
import { collapseRecordChangesByRecordId } from './ComputedFieldUpdater';
import { pushAll } from './pushAll';

/** A single computation can update tables in several bases. Each event belongs to its table. */
export const buildComputedUpdateEvents = (
  changesByStep: ReadonlyArray<StepChangeData>,
  orchestration?: IBatchMutationOrchestration
): RecordsBatchUpdated[] => {
  if (!changesByStep.length) return [];

  const byTable = new Map<string, { baseId: BaseId; changes: RecordChangeData[] }>();
  for (const step of changesByStep) {
    if (!step.recordChanges.length) continue;
    let group = byTable.get(step.tableId);
    if (!group) {
      group = { baseId: step.baseId, changes: [] };
      byTable.set(step.tableId, group);
    }
    pushAll(group.changes, step.recordChanges);
  }

  const events: RecordsBatchUpdated[] = [];
  for (const [id, { baseId, changes }] of byTable) {
    const tableId = TableId.create(id);
    if (tableId.isErr()) continue;
    const updates = collapseRecordChangesByRecordId(changes).map((change) => ({
      recordId: change.recordId,
      oldVersion: change.oldVersion,
      newVersion: change.newVersion ?? change.oldVersion + 1,
      changes: change.changes.map(({ fieldId, oldValue, newValue }) => ({
        fieldId,
        oldValue,
        newValue,
      })),
    }));
    events.push(
      RecordsBatchUpdated.create({
        tableId: tableId.value,
        baseId,
        updates,
        source: 'computed',
        orchestration,
      })
    );
  }
  return events;
};
