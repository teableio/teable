import { describe, expect, it } from 'vitest';
import { sanitizeMarkdownBreaks } from './utils';

describe('long text markdown utils', () => {
  it('rewrites autolinks in linear time', () => {
    const start = performance.now();
    expect(sanitizeMarkdownBreaks('<http://'.repeat(40_000))).toBe('<http://'.repeat(40_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
