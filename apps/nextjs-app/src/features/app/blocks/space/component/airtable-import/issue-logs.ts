import type { IImportAirtableIssue } from '@teable/openapi';

/** How many adjustments the import log lists before folding the rest away. */
export const MAX_ISSUE_LOGS = 30;

const ISSUE_I18N_MAP: Record<IImportAirtableIssue['code'], string> = {
  fieldDegraded: 'space:airtableImport.issue.fieldDegraded',
  fieldSkipped: 'space:airtableImport.issue.fieldSkipped',
  viewSkipped: 'space:airtableImport.issue.viewSkipped',
  valuesDropped: 'space:airtableImport.issue.valuesDropped',
  viewConfigDegraded: 'space:airtableImport.issue.viewConfigDegraded',
  fieldRenamed: 'space:airtableImport.issue.fieldRenamed',
};

export const issueI18nKey = (issue: IImportAirtableIssue) => {
  // A view skipped for a reason (table view limit, creation error) says why;
  // one skipped for an unsupported Airtable view type has no reason to show.
  if (issue.code === 'viewSkipped' && issue.reason) {
    return 'space:airtableImport.issue.viewSkippedWithReason';
  }
  // A field that kept another name because its own was taken says which name;
  // any other cause comes with the reason it was reported with.
  if (issue.code === 'fieldRenamed' && (issue.reason || !issue.keptName)) {
    return 'space:airtableImport.issue.fieldRenamedWithReason';
  }
  return ISSUE_I18N_MAP[issue.code];
};

// Lost data first, then what was left out, then what only changed shape or
// name: the fold must never hide a loss behind a cosmetic note.
const ISSUE_ORDER: Record<IImportAirtableIssue['code'], number> = {
  valuesDropped: 0,
  fieldSkipped: 1,
  viewSkipped: 2,
  fieldDegraded: 3,
  viewConfigDegraded: 4,
  fieldRenamed: 5,
};
// A code from a newer server than this page.
const unknownIssueOrder = Object.keys(ISSUE_ORDER).length;

/**
 * Orders the issues for the import log and splits off what does not fit. The
 * order within one kind is the server's.
 */
export const splitIssuesForLog = (issues: IImportAirtableIssue[], limit = MAX_ISSUE_LOGS) => {
  const ordered = issues
    .map((issue, index) => ({ issue, index, order: ISSUE_ORDER[issue.code] ?? unknownIssueOrder }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ issue }) => issue);
  return { shown: ordered.slice(0, limit), folded: ordered.slice(limit) };
};
