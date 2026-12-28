import { HttpErrorCode } from '@teable/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { duplicateBaseStream } from './duplicate';

const duplicate = (error: object) => {
  const body = `data: ${JSON.stringify({ type: 'error', ...error })}\n\n`;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(body, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    )
  );
  return duplicateBaseStream({ fromBaseId: 'bseSource', spaceId: 'spcTarget' });
};

describe('duplicateBaseStream', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('preserves structured transfer errors for localization', async () => {
    const error = {
      message: 'Missing table',
      status: 400,
      code: HttpErrorCode.VALIDATION_ERROR,
      data: {
        domainCode: 'base.library_transfer_invalid',
        transferMessages: [{ i18nKey: 'httpErrors.base.queryTransfer.missingReferences' }],
      },
    };
    await expect(duplicate(error)).rejects.toMatchObject(error);
  });

  it('keeps message-only errors from older servers', async () => {
    await expect(duplicate({ message: 'Copy failed' })).rejects.toThrow('Copy failed');
  });
});
