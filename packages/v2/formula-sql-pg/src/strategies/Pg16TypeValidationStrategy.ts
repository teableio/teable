import { sqlText, type FormulaCompileBudget } from '../FormulaCompileBudget';
import {
  validationSchemaSql,
  type IPgTypeValidationStrategy,
  type PgValidationType,
} from '../PgTypeValidationStrategy';

/**
 * PostgreSQL 16+ type validation strategy.
 *
 * Uses the native `pg_input_is_valid` function introduced in PostgreSQL 16.
 * This function returns TRUE if the input can be safely cast to the specified type.
 */
export class Pg16TypeValidationStrategy implements IPgTypeValidationStrategy {
  readonly schemaSql: string;

  constructor(dataSchema?: string) {
    this.schemaSql = validationSchemaSql(dataSchema);
  }

  isValidForType(
    valueSql: string,
    typeName: PgValidationType,
    budget?: FormulaCompileBudget
  ): string {
    return (budget?.sql ?? sqlText)`pg_input_is_valid(${valueSql}, '${typeName}')`;
  }
}
