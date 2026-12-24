import type { IImportAirtableIssue } from '@teable/openapi';
import { describe, expect, it } from 'vitest';
import { issueI18nKey, MAX_ISSUE_LOGS, splitIssuesForLog } from './issue-logs';

const viewWarning = (index: number): IImportAirtableIssue => ({
  code: 'viewConfigDegraded',
  tableName: 'Tasks',
  viewName: `View ${index}`,
  reason: 'filter dropped',
});
const renamed: IImportAirtableIssue = {
  code: 'fieldRenamed',
  tableName: 'Projects',
  fieldName: 'Tasks',
  keptName: 'Tasks 2',
};
const dropped: IImportAirtableIssue = {
  code: 'valuesDropped',
  tableName: 'Tasks',
  fieldName: 'Files',
  count: 3,
  reason: 'attachment download failed',
};

describe('splitIssuesForLog', () => {
  it('folds nothing when everything fits', () => {
    const { shown, folded } = splitIssuesForLog([viewWarning(0), renamed, viewWarning(1)]);
    expect(shown).toEqual([viewWarning(0), viewWarning(1), renamed]);
    expect(folded).toEqual([]);
  });

  it('never folds lost data behind notes that arrived earlier', () => {
    // The server reports in import order: view and link notes come before the
    // record phase, so a dropped value is the last issue of a long list.
    const issues = [
      ...Array.from({ length: MAX_ISSUE_LOGS - 1 }, (_, i) => viewWarning(i)),
      renamed,
      dropped,
    ];

    const { shown, folded } = splitIssuesForLog(issues);

    expect(shown).toHaveLength(MAX_ISSUE_LOGS);
    expect(shown[0]).toBe(dropped);
    // Nothing is lost: what does not fit is folded, to be shown on demand.
    expect(folded).toEqual([renamed]);
    expect([...shown, ...folded]).toHaveLength(issues.length);
  });

  it('orders by what was lost, keeping the server order within one kind', () => {
    const skipped: IImportAirtableIssue = {
      code: 'fieldSkipped',
      tableName: 'Tasks',
      fieldName: 'Button',
      fromType: 'button',
      reason: 'unsupported',
    };
    const { shown } = splitIssuesForLog([
      renamed,
      viewWarning(0),
      skipped,
      viewWarning(1),
      dropped,
    ]);
    expect(shown).toEqual([dropped, skipped, viewWarning(0), viewWarning(1), renamed]);
  });

  it('puts an issue code this page does not know last instead of dropping it', () => {
    const unknown = { code: 'somethingNew', tableName: 'Tasks' } as unknown as IImportAirtableIssue;
    expect(splitIssuesForLog([unknown, dropped]).shown).toEqual([dropped, unknown]);
  });
});

describe('issueI18nKey', () => {
  it('says which name a field kept when its own was taken', () => {
    expect(issueI18nKey(renamed)).toBe('space:airtableImport.issue.fieldRenamed');
  });

  it('gives the reported reason for any other failed rename', () => {
    expect(issueI18nKey({ ...renamed, reason: 'boom' })).toBe(
      'space:airtableImport.issue.fieldRenamedWithReason'
    );
    expect(
      issueI18nKey({ code: 'fieldRenamed', tableName: 'Projects', fieldName: 'Tasks', reason: 'x' })
    ).toBe('space:airtableImport.issue.fieldRenamedWithReason');
  });

  it('adds the reason to a skipped view only when there is one', () => {
    const skippedView: IImportAirtableIssue = {
      code: 'viewSkipped',
      tableName: 'Tasks',
      viewName: 'Timeline',
      fromType: 'timeline',
    };
    expect(issueI18nKey(skippedView)).toBe('space:airtableImport.issue.viewSkipped');
    expect(issueI18nKey({ ...skippedView, reason: 'limit' })).toBe(
      'space:airtableImport.issue.viewSkippedWithReason'
    );
  });
});
