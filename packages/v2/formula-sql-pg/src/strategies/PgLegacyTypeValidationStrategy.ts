import { sqlText, type FormulaCompileBudget } from '../FormulaCompileBudget';
import type { IPgTypeValidationStrategy, PgValidationType } from '../PgTypeValidationStrategy';

/**
 * PostgreSQL < 16 type validation strategy (legacy).
 *
 * Uses `teable_try_cast_valid` in the configured data schema to validate types.
 * This function must be created in the database via migration.
 *
 * Why not use regex:
 * - '2024-13-99' would match an ISO 8601 regex but ::timestamptz would throw an error
 * - '1e308' might match some numeric regex but would overflow during conversion
 * - Regex can only serve as a pre-filter optimization, not as the final validity check
 *
 * All types use the polyfill to ensure semantic equivalence with `pg_input_is_valid`.
 */
export class PgLegacyTypeValidationStrategy implements IPgTypeValidationStrategy {
  private readonly schemaSql: string;

  constructor(dataSchema = 'public') {
    this.schemaSql = dataSchema === 'public' ? 'public' : `"${dataSchema.replaceAll('"', '""')}"`;
  }

  isValidForType(
    valueSql: string,
    typeName: PgValidationType,
    budget?: FormulaCompileBudget
  ): string {
    return (budget?.sql ?? sqlText)`${this.schemaSql}.teable_try_cast_valid(${valueSql}, '${typeName}')`;
  }
}
