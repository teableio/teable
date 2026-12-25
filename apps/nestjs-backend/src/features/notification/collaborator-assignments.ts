export type IAssignments = {
  fieldId: string;
  recordIds: string[];
  fieldNamesByRecord?: Record<string, string>;
  /** All notifying User field ids that assigned the user on each record, in first-seen order. */
  fieldIdsByRecord?: Record<string, string[]>;
};

/**
 * Records one notifying field assignment once per (user, record, field). The record keeps its
 * first notifying field for the default label, while every candidate field id is kept so field
 * read permissions can still fall back to another readable field on the same row.
 */
export const appendCollaboratorAssignment = (
  acc: Record<string, IAssignments>,
  userId: string,
  fieldId: string,
  recordId: string,
  fieldName: string
): void => {
  const entry = (acc[userId] ??= { fieldId, recordIds: [] });
  const fieldsByRecord = (entry.fieldIdsByRecord ??= {});
  const fieldsForRecord = (fieldsByRecord[recordId] ??= []);
  if (fieldsForRecord.includes(fieldId)) return;
  if (!fieldsForRecord.length && entry.fieldId !== fieldId) {
    (entry.fieldNamesByRecord ??= {})[recordId] = fieldName;
  }
  fieldsForRecord.push(fieldId);
  if (!entry.recordIds.includes(recordId)) {
    entry.recordIds.push(recordId);
  }
};
