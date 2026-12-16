import { describe, expect, it } from 'vitest';
import { exportViewShareMeta } from './base-export-view-share';

describe('exportViewShareMeta', () => {
  it('keeps the share settings and drops the password', () => {
    const stored = JSON.stringify({
      includeRecords: true,
      password: 'share-pass',
      submit: { requireLogin: true },
    });
    expect(exportViewShareMeta(stored)).toEqual({
      includeRecords: true,
      submit: { requireLogin: true },
    });
  });

  it.each([null, undefined, '', 'null'])('is null for a view never shared (%j)', (stored) => {
    expect(exportViewShareMeta(stored)).toBeNull();
  });
});
