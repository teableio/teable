import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { IDomainContext } from '../../domain/shared/DomainContext';
import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import type { Field } from '../../domain/table/fields/Field';
import {
  FieldCreationSideEffectVisitor,
  type FieldCreationSideEffectContext,
} from '../../domain/table/fields/visitors/FieldCreationSideEffectVisitor';
import type { Table } from '../../domain/table/Table';
import * as ExecutionContextPort from '../../ports/ExecutionContext';
import { v2CoreTokens } from '../../ports/tokens';
import { TraceSpan } from '../../ports/TraceSpan';
import { completeFieldSideEffectUpdate } from './completeFieldSideEffectUpdate';
import { TableUpdateFlow } from './TableUpdateFlow';

export type FieldCreationSideEffectServiceInput = {
  table: Table;
  fields: ReadonlyArray<Field>;
  foreignTables: ReadonlyArray<Table>;
  tableState?: ReadonlyMap<string, Table>;
  domainContext?: IDomainContext;
  newFieldColumnMeta?: FieldCreationSideEffectContext['newFieldColumnMeta'];
  restoreSymmetricField?: FieldCreationSideEffectContext['restoreSymmetricField'];
};

export type FieldCreationSideEffectServiceResult = {
  events: ReadonlyArray<IDomainEvent>;
  tableState: ReadonlyMap<string, Table>;
};

@injectable()
// Application service: coordinates repositories and update flow for cross-table side effects .
// Domain logic lives in visitors/specs; this class only orchestrates persistence and events.
export class FieldCreationSideEffectService {
  constructor(
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow
  ) {}

  @TraceSpan()
  async preview(
    input: FieldCreationSideEffectServiceInput
  ): Promise<Result<ReadonlyMap<string, Table>, DomainError>> {
    const foreignTableState = input.tableState
      ? new Map<string, Table>(input.tableState)
      : new Map<string, Table>(
          input.foreignTables.map((foreignTable) => [foreignTable.id().toString(), foreignTable])
        );
    const table = input.tableState?.get(input.table.id().toString()) ?? input.table;
    foreignTableState.set(table.id().toString(), table);

    if (input.fields.length === 0) {
      return ok(foreignTableState);
    }

    const sideEffectsResult = FieldCreationSideEffectVisitor.collect(input.fields, {
      table,
      foreignTables: [...foreignTableState.values()],
      domainContext: input.domainContext,
      newFieldColumnMeta: input.newFieldColumnMeta,
      restoreSymmetricField: input.restoreSymmetricField,
    });
    if (sideEffectsResult.isErr()) {
      return err(sideEffectsResult.error);
    }

    for (const sideEffect of sideEffectsResult.value) {
      const foreignTable = foreignTableState.get(sideEffect.foreignTable.id().toString());
      if (!foreignTable) {
        return err(domainError.notFound({ message: 'Foreign table not found in state' }));
      }

      const previewResult = sideEffect.mutateSpec.mutate(foreignTable);
      if (previewResult.isErr()) {
        return err(previewResult.error);
      }

      foreignTableState.set(previewResult.value.id().toString(), previewResult.value);
    }

    return ok(foreignTableState);
  }

  @TraceSpan()
  async execute(
    context: ExecutionContextPort.IExecutionContext,
    input: FieldCreationSideEffectServiceInput
  ): Promise<Result<FieldCreationSideEffectServiceResult, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const result = await safeTry<FieldCreationSideEffectServiceResult, DomainError>(
      async function* () {
        const foreignTableState = input.tableState
          ? new Map<string, Table>(input.tableState)
          : new Map<string, Table>(
              input.foreignTables.map((foreignTable) => [
                foreignTable.id().toString(),
                foreignTable,
              ])
            );
        const table = input.tableState?.get(input.table.id().toString()) ?? input.table;
        foreignTableState.set(table.id().toString(), table);

        if (input.fields.length === 0) {
          return ok({ events: [], tableState: foreignTableState });
        }

        const sideEffects = yield* FieldCreationSideEffectVisitor.collect(input.fields, {
          table,
          foreignTables: [...foreignTableState.values()],
          domainContext: input.domainContext,
          newFieldColumnMeta: input.newFieldColumnMeta,
          restoreSymmetricField: input.restoreSymmetricField,
        });
        if (sideEffects.length === 0) return ok({ events: [], tableState: foreignTableState });

        const events: IDomainEvent[] = [];

        for (const sideEffect of sideEffects) {
          const foreignTable = foreignTableState.get(sideEffect.foreignTable.id().toString());
          if (!foreignTable)
            return err(domainError.notFound({ message: 'Foreign table not found in state' }));

          const updateResult = yield* await service.tableUpdateFlow.execute(
            context,
            { table: foreignTable },
            (candidate) =>
              sideEffect.mutateSpec
                .mutate(candidate)
                .andThen((updated) =>
                  completeFieldSideEffectUpdate(updated, sideEffect.mutateSpec)
                ),
            { publishEvents: false }
          );
          foreignTableState.set(updateResult.table.id().toString(), updateResult.table);
          events.push(...updateResult.events);
        }

        return ok({ events, tableState: foreignTableState });
      }
    );
    return result;
  }
}
