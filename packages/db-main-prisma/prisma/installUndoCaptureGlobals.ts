import { autoNumberCounterGlobalStatements } from '../../v2/adapter-table-repository-postgres/src/shared/autoNumberCounterGlobalsSql';
import { regexpValidationSql } from '../../v2/adapter-table-repository-postgres/src/shared/regexpValidationSql';
import { undoCaptureGlobalStatements } from '../../v2/adapter-table-repository-postgres/src/shared/undoCaptureGlobalsSql';

type IRawSqlExecutor = {
  $executeRawUnsafe(query: string): Promise<unknown>;
};

export async function installUndoCaptureGlobals(
  prisma: IRawSqlExecutor,
  driver: string
): Promise<void> {
  if (driver !== 'postgresql') {
    return;
  }

  // E2E databases are bootstrapped from seeds instead of the full migration
  // pipeline, so install the migration-owned globals explicitly here.
  for (const statement of [
    ...undoCaptureGlobalStatements,
    ...autoNumberCounterGlobalStatements,
    regexpValidationSql,
  ]) {
    await prisma.$executeRawUnsafe(statement);
  }
}
