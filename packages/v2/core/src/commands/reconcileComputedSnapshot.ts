import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import { DateTimeFormatting } from '../domain/table/fields/types/DateTimeFormatting';
import { FormulaExpression } from '../domain/table/fields/types/FormulaExpression';
import { NumberFormatting } from '../domain/table/fields/types/NumberFormatting';
import { NumberShowAs } from '../domain/table/fields/types/NumberShowAs';
import {
  isRollupFunctionSupportedForCellValueType,
  RollupExpression,
} from '../domain/table/fields/types/RollupExpression';
import { SingleLineTextShowAs } from '../domain/table/fields/types/SingleLineTextShowAs';
import {
  FieldValueTypeVisitor,
  type FieldValueType,
} from '../domain/table/fields/visitors/FieldValueTypeVisitor';
import type { Table } from '../domain/table/Table';
import { getFormulaSourceBudget, type IExecutionContext } from '../ports/ExecutionContext';

interface SnapshotInput {
  type?: string;
  options?: unknown;
  config?: unknown;
  innerOptions?: unknown;
  cellValueType?: string;
  isMultipleCellValue?: boolean;
}

const isOptions = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const incompatibleStyle = (
  options: Record<string, unknown>,
  result: FieldValueType,
  lookup = false
): boolean => {
  const { formatting, showAs } = options;
  const type = result.cellValueType.toString();
  if (
    formatting != null &&
    ((type !== 'number' && NumberFormatting.create(formatting).isOk()) ||
      (type !== 'dateTime' && DateTimeFormatting.create(formatting).isOk()))
  )
    return true;
  if (showAs == null) return false;
  const numeric = NumberShowAs.create(showAs);
  if (numeric.isOk()) {
    return (
      type !== 'number' ||
      (!lookup && 'showValue' in numeric.value.toDto() === result.isMultipleCellValue.isMultiple())
    );
  }
  return type !== 'string' && SingleLineTextShowAs.create(showAs).isOk();
};

const withoutStyle = ({
  formatting: _formatting,
  showAs: _showAs,
  ...options
}: Record<string, unknown>) => options;

type Reconciled<T> = { input: T; rollupError?: boolean };

/** Only stored definitions may be stale. Ordinary writes still validate the supplied style. */
export const reconcileComputedSnapshot = <T extends SnapshotInput>(
  input: T,
  host: Table,
  foreignTables: ReadonlyArray<Table>,
  context: IExecutionContext,
  currentExpression?: FormulaExpression
): Result<Reconciled<T>, DomainError> =>
  safeTry<Reconciled<T>, DomainError>(function* () {
    const { type, options } = input;
    if (!isOptions(options)) return ok({ input });
    if (type === 'formula') {
      if (options.formatting == null && options.showAs == null) return ok({ input });
      const expression =
        currentExpression && currentExpression.toString() === options.expression
          ? currentExpression
          : yield* FormulaExpression.create(options.expression, getFormulaSourceBudget(context));
      const ids = yield* expression.getReferencedFieldIds();
      if (!ids.length) return ok({ input });
      const references = new Set(ids.map((id) => id.toString()));
      const dependencies = host.getFields((field) => references.has(field.id().toString()));
      // The normal resolver owns missing references and batch creation order.
      if (dependencies.length !== references.size) return ok({ input });
      const visitor = new FieldValueTypeVisitor();
      const values = [];
      for (const field of dependencies) {
        values.push({ id: field.id(), valueType: yield* field.accept(visitor) });
      }
      const result = yield* expression.getParsedValueType(values);
      return ok({
        input: incompatibleStyle(options, result)
          ? { ...input, options: withoutStyle(options) }
          : input,
      });
    }

    const lookup = type === 'lookup' || type === 'conditionalLookup';
    if (!lookup && type !== 'rollup' && type !== 'conditionalRollup') return ok({ input });
    const config = lookup ? options : input.config;
    if (!isOptions(config)) return ok({ input });
    const table =
      host.id().toString() === config.foreignTableId
        ? host
        : foreignTables.find((candidate) => candidate.id().toString() === config.foreignTableId);
    const source = table?.getField((field) => field.id().toString() === config.lookupFieldId);
    if (!source || source.isErr()) return ok({ input });
    const values = yield* source.value.accept(new FieldValueTypeVisitor());
    if (lookup) {
      // Updates nest the display patch in options, creates store it beside options.
      const inner = input.innerOptions ?? options.innerOptions;
      if (!isOptions(inner) || !incompatibleStyle(inner, values, true)) return ok({ input });
      const { innerOptions: _stale, ...rest } = options;
      return ok({ input: { ...input, options: rest, innerOptions: undefined } });
    }

    const expression = yield* RollupExpression.create(options.expression);
    if (!isRollupFunctionSupportedForCellValueType(expression.toString(), values.cellValueType)) {
      // Keep the last valid column shape, but never backfill an unsupported aggregate.
      return ok({ input, rollupError: true });
    }
    const result = yield* expression.getParsedValueType(values);
    const discardStyle = incompatibleStyle(options, result);
    // Like onDependencyUpdated, only ordinary rollups retry without the old style.
    if (discardStyle && type === 'conditionalRollup') return ok({ input, rollupError: true });
    return ok({
      input: {
        ...input,
        cellValueType: result.cellValueType.toString(),
        isMultipleCellValue: result.isMultipleCellValue.toBoolean(),
        options: discardStyle ? withoutStyle(options) : options,
      },
    });
  });
