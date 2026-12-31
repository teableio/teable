import { BaseId } from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import { collectMatchSources } from './ComputedConditionalMatch';
import type { FieldChangeData } from './ComputedFieldUpdater';

const inputs = new Map([
  ['key', 'Key'],
  ['date', 'Date'],
]);
const step = (changes: FieldChangeData[], tableId = 'source') => ({
  baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
  tableId,
  recordChanges: [{ recordId: 'row', oldVersion: 1, changes }],
});

describe('conditional change evidence', () => {
  it('retains the earliest old key including null when a later step also changes the range', () => {
    const sources = collectMatchSources(
      {
        changesByStep: [
          step([{ fieldId: 'key', oldValue: null, newValue: 'a' }]),
          step([
            { fieldId: 'key', oldValue: 'a', newValue: 'b' },
            { fieldId: 'date', oldValue: 2, newValue: 3 },
          ]),
        ],
      },
      'source',
      inputs
    );
    expect(sources?.get('row')).toEqual({ Key: null, Date: 2 });
  });

  it('does not propagate a stable key or changes on an unrelated table or field', () => {
    const sources = collectMatchSources(
      {
        changesByStep: [
          step([{ fieldId: 'key', oldValue: 'a', newValue: 'b' }], 'other'),
          step([
            { fieldId: 'key', oldValue: 'a', newValue: 'a' },
            { fieldId: 'other', newValue: 3 },
          ]),
        ],
      },
      'source',
      inputs
    );
    expect(sources?.size).toBe(0);
  });

  it('rejects partial evidence even after a known change', () => {
    const sources = collectMatchSources(
      {
        changesByStep: [
          step([{ fieldId: 'key', oldValue: 'a', newValue: 'b' }]),
          step([{ fieldId: 'date', newValue: 3 }]),
        ],
      },
      'source',
      inputs
    );
    expect(sources).toBeUndefined();
  });
});
