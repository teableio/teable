import { HttpErrorCode } from '@teable/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentOpenApiService } from './comment-open-api.service';

describe('CommentOpenApiService subscribeComment', () => {
  const commentSubscription = { createMany: vi.fn(), count: vi.fn() };
  const service = new CommentOpenApiService(
    {} as never,
    {} as never,
    { getExistingRecordIds: async () => new Set(['rec1']) } as never,
    { commentSubscription } as never,
    { get: () => 'usr1' } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('succeeds once the subscription is written, even if it is removed right after', async () => {
    commentSubscription.createMany.mockResolvedValue({ count: 1 });
    commentSubscription.count.mockResolvedValue(0);

    await expect(service.subscribeComment('tbl1', 'rec1')).resolves.toBeUndefined();
  });

  it('succeeds when the user is subscribed already', async () => {
    commentSubscription.createMany.mockResolvedValue({ count: 0 });
    commentSubscription.count.mockResolvedValue(1);

    await expect(service.subscribeComment('tbl1', 'rec1')).resolves.toBeUndefined();
    expect(commentSubscription.count).toHaveBeenCalledWith({
      where: { tableId: 'tbl1', recordId: 'rec1', createdBy: 'usr1' },
    });
  });

  it('answers 409 when the place was taken by someone else', async () => {
    commentSubscription.createMany.mockResolvedValue({ count: 0 });
    commentSubscription.count.mockResolvedValue(0);

    await expect(service.subscribeComment('tbl1', 'rec1')).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
    });
  });
});
