import { describe, expect, it } from 'vitest';
import { exportViewShareMeta, importViewShareMeta } from './base-export-view-share';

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

describe('importViewShareMeta', () => {
  it('keeps the share settings of an older file and drops its password', () => {
    const inFile = { password: 'share-pass', includeRecords: true, allowCopy: false };
    expect(JSON.parse(importViewShareMeta(inFile)!)).toEqual({
      includeRecords: true,
      allowCopy: false,
    });
  });

  it('takes only the settings it knows, whatever the password looks like', () => {
    const inFile = { password: 1, includeRecords: true, submit: { requireLogin: true }, other: 1 };
    expect(JSON.parse(importViewShareMeta(inFile)!)).toEqual({
      includeRecords: true,
      submit: { requireLogin: true },
    });
  });

  it.each(['{"includeRecords":true}', ['includeRecords'], 1, { includeRecords: 'yes' }])(
    'is null for settings of another shape (%j)',
    (inFile) => {
      expect(importViewShareMeta(inFile)).toBeNull();
    }
  );

  it.each([null, undefined, {}, { password: 'share-pass' }])(
    'is null when the file has no other setting (%j)',
    (inFile) => {
      expect(importViewShareMeta(inFile)).toBeNull();
    }
  );
});
