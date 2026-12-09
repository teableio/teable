import { domainError } from '@teable/v2-core';

export const fieldlessTableHistoryConflict = () =>
  domainError.conflict({
    code: 'vcs.fieldless_table_trash_blocked',
    message:
      'Version history is enabled or being enabled. Restore a primary field before moving this table to trash.',
  });
