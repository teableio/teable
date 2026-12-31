import { Prisma } from '@teable/db-main-prisma';

/** What Prisma throws from update, delete and find…OrThrow when no row matches. */
const ROW_NOT_FOUND = 'P2025';

/**
 * For the `.catch` of a query that needs its row to exist: a missing row becomes the error given
 * here. Any other error stays as it is, so that a failing database still answers with a 500.
 */
export const rowNotFoundAs =
  (notFound: () => Error) =>
  (error: unknown): never => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === ROW_NOT_FOUND) {
      throw notFound();
    }
    throw error;
  };
