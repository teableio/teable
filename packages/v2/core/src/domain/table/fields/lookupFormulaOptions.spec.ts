import { describe, expect, it } from 'vitest';

import {
  capStoredLookupDisplayOptionsPatch,
  checkLookupDisplayOptionsPatch,
  extractLookupDisplayOptionsPatch,
  inferLookupDisplayOptionsPatch,
} from './lookupFormulaOptions';
import { MAX_DATE_FORMATTING_LENGTH } from './types/DateTimeFormatting';

describe('inferLookupDisplayOptionsPatch', () => {
  it('drops display options mirrored from the source field', () => {
    const formatting = { type: 'currency', precision: 1, symbol: '$' };

    expect(
      inferLookupDisplayOptionsPatch(
        { formatting, showAs: { type: 'url' } },
        { formatting, showAs: { type: 'url' } }
      )
    ).toBeUndefined();
  });

  it('keeps display options that override the source field', () => {
    expect(
      inferLookupDisplayOptionsPatch(
        { formatting: { type: 'currency', precision: 0, symbol: '$' } },
        { formatting: { type: 'decimal', precision: 2 } }
      )
    ).toEqual({ formatting: { type: 'currency', precision: 0, symbol: '$' } });
  });

  it('keeps null tombstones even when the source option is absent', () => {
    expect(inferLookupDisplayOptionsPatch({ showAs: null }, {})).toEqual({ showAs: null });
  });
});

describe('lookup display options and the date pattern limit', () => {
  const longDate = 'Y'.repeat(MAX_DATE_FORMATTING_LENGTH + 1);
  const formatting = { date: longDate, time: 'None', timeZone: 'UTC' };

  it('reads a stored over-long date pattern as ISO', () => {
    expect(extractLookupDisplayOptionsPatch({ formatting, showAs: null })).toEqual({
      formatting: { ...formatting, date: 'YYYY-MM-DD' },
      showAs: null,
    });
    const kept = { formatting: { ...formatting, date: 'YYYY' } };
    expect(capStoredLookupDisplayOptionsPatch(kept)).toBe(kept);
    expect(capStoredLookupDisplayOptionsPatch({ formatting: null })).toEqual({ formatting: null });
  });

  it('rejects a new over-long date pattern', () => {
    expect(checkLookupDisplayOptionsPatch({ formatting })._unsafeUnwrapErr().message).toBe(
      `Date formatting must be at most ${MAX_DATE_FORMATTING_LENGTH} characters`
    );
    expect(
      checkLookupDisplayOptionsPatch({ formatting: { ...formatting, date: 'YYYY' } }).isOk()
    ).toBe(true);
    expect(
      checkLookupDisplayOptionsPatch({ formatting: { type: 'decimal', precision: 2 } }).isOk()
    ).toBe(true);
    expect(checkLookupDisplayOptionsPatch(undefined).isOk()).toBe(true);
  });
});
