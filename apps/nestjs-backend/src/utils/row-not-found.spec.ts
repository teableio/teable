import { Prisma } from '@teable/db-main-prisma';
import { describe, expect, it } from 'vitest';
import { rowNotFoundAs } from './row-not-found';

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('query failed', { code, clientVersion: 'test' });

describe('rowNotFoundAs', () => {
  const notFound = new Error('Token not found');
  const handle = rowNotFoundAs(() => notFound);

  it('turns a missing row into the error given', async () => {
    await expect(Promise.reject(prismaError('P2025')).catch(handle)).rejects.toBe(notFound);
  });

  it.each([
    ['another database error', prismaError('P2002')],
    ['an error of its own', new Error('connection lost')],
    ['an error that only carries the code', Object.assign(new Error('fake'), { code: 'P2025' })],
  ])('leaves %s as it is', async (_name, error) => {
    await expect(Promise.reject(error).catch(handle)).rejects.toBe(error);
  });

  it('leaves the row that was found', async () => {
    await expect(Promise.resolve({ id: 'one' }).catch(handle)).resolves.toEqual({ id: 'one' });
  });
});
