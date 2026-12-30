import type { Prisma } from '@teable/db-main-prisma';
import { PrincipalType } from '@teable/openapi';
import type { Knex } from 'knex';

/**
 * Who a caller is to the collaborator table: themselves, and the departments they are in.
 *
 * A collaborator row names its principal by type and id together. The id alone is not enough, as
 * the id of a department can be chosen by whoever creates it. So a user id only ever matches a user
 * row and a department id a department row; never put both in one list of ids.
 */
type IDepartmentIds = readonly string[] | null | undefined;

/** Prisma filter for the collaborator rows the user holds, in person or through a department. */
export const collaboratorHeldBy = (userId: string, departmentIds?: IDepartmentIds) =>
  ({
    OR: [
      // `in`, not equality: Prisma drops an undefined equality, which would match every user.
      { principalType: PrincipalType.User, principalId: { in: [userId] } },
      ...(departmentIds?.length
        ? [{ principalType: PrincipalType.Department, principalId: { in: [...departmentIds] } }]
        : []),
    ],
  }) satisfies Prisma.CollaboratorWhereInput;

/** `collaboratorHeldBy` for rows that are already read. */
export const isCollaboratorHeldBy = (
  row: { principalId: string; principalType: string },
  userId: string,
  departmentIds?: IDepartmentIds
) =>
  row.principalType === PrincipalType.Department
    ? Boolean(departmentIds?.includes(row.principalId))
    : row.principalType === PrincipalType.User && row.principalId === userId;

/** `collaboratorHeldBy` for a knex query, on the collaborator table under `alias`. */
export const whereCollaboratorHeldBy =
  (alias: string, userId: string, departmentIds?: IDepartmentIds) =>
  (builder: Knex.QueryBuilder) => {
    builder.where((own) =>
      own
        .where(`${alias}.principal_type`, PrincipalType.User)
        .where(`${alias}.principal_id`, userId)
    );
    if (departmentIds?.length) {
      builder.orWhere((department) =>
        department
          .where(`${alias}.principal_type`, PrincipalType.Department)
          .whereIn(`${alias}.principal_id`, [...departmentIds])
      );
    }
  };
