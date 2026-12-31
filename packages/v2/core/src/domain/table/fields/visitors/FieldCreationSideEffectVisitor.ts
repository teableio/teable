import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { IDomainContext } from '../../../shared/DomainContext';
import { domainError, type DomainError } from '../../../shared/DomainError';
import { composeAndSpecs } from '../../../shared/specification/composeAndSpecs';
import type { ISpecification } from '../../../shared/specification/ISpecification';
import { ForeignTable } from '../../ForeignTable';
import type { ITableSpecVisitor } from '../../specs/ITableSpecVisitor';
import { TableAddFieldSpec } from '../../specs/TableAddFieldSpec';
import {
  TableUpdateViewColumnMetaSpec,
  type TableViewColumnMetaUpdate,
} from '../../specs/TableUpdateViewColumnMetaSpec';
import type { Table } from '../../Table';
import type { TableId } from '../../TableId';
import {
  orderedViewColumns,
  ViewColumnMeta,
  type ViewColumnMetaEntry,
  type ViewColumnMetaValue,
} from '../../views/ViewColumnMeta';
import { DbFieldName } from '../DbFieldName';
import type { Field } from '../Field';
import { isOtherEndOfLink, symmetricFieldIdConflict } from '../reciprocalLinks';
import type { AttachmentField } from '../types/AttachmentField';
import type { AutoNumberField } from '../types/AutoNumberField';
import type { ButtonField } from '../types/ButtonField';
import type { CheckboxField } from '../types/CheckboxField';
import type { ConditionalLookupField } from '../types/ConditionalLookupField';
import type { ConditionalRollupField } from '../types/ConditionalRollupField';
import type { CreatedByField } from '../types/CreatedByField';
import type { CreatedTimeField } from '../types/CreatedTimeField';
import type { DateField } from '../types/DateField';
import type { FormulaField } from '../types/FormulaField';
import type { LastModifiedByField } from '../types/LastModifiedByField';
import type { LastModifiedTimeField } from '../types/LastModifiedTimeField';
import type { LinkField } from '../types/LinkField';
import type { LongTextField } from '../types/LongTextField';
import type { LookupField } from '../types/LookupField';
import type { MultipleSelectField } from '../types/MultipleSelectField';
import type { NumberField } from '../types/NumberField';
import type { RatingField } from '../types/RatingField';
import type { RollupField } from '../types/RollupField';
import type { SingleLineTextField } from '../types/SingleLineTextField';
import type { SingleSelectField } from '../types/SingleSelectField';
import type { UserField } from '../types/UserField';
import type { IFieldVisitor } from './IFieldVisitor';

export type FieldCreationSideEffect = {
  foreignTable: Table;
  mutateSpec: ISpecification<Table, ITableSpecVisitor>;
};

export type FieldCreationSideEffects = ReadonlyArray<FieldCreationSideEffect>;

export type SymmetricFieldRestore = {
  readonly id: string;
  readonly name: string;
  readonly dbFieldName?: string;
  readonly description: string | null;
  readonly views: ReadonlyArray<{
    readonly viewId: string;
    readonly columnMeta: ViewColumnMetaEntry | null;
    readonly previousFieldId?: string;
    readonly nextFieldId?: string;
    readonly position: number;
  }>;
};

const restoredColumnOrder = (
  table: Table,
  raw: ViewColumnMetaValue,
  saved: SymmetricFieldRestore['views'][number]
): number => {
  // Ignore stale keys and prefer a surviving neighbour over the old index.
  const ordered = orderedViewColumns(table.getFields(), table.primaryFieldId(), raw);
  const previous = ordered.findIndex(({ id }) => id === saved.previousFieldId);
  let position = previous + 1;
  if (previous < 0) {
    const next = ordered.findIndex(({ id }) => id === saved.nextFieldId);
    position = next >= 0 ? next : Math.min(saved.position, ordered.length);
  }
  const left = ordered[position - 1]?.order;
  const right = ordered[position]?.order;
  const original = saved.columnMeta?.order;
  if (
    original != null &&
    (left == null || left < original) &&
    (right == null || original < right)
  ) {
    return original;
  }
  if (left == null) return (right ?? 1) - 1;
  if (right == null) return left + 1;
  const midpoint = (left + right) / 2;
  if (left < midpoint && midpoint < right) return midpoint;

  // Only ties or exhausted floating-point precision require renumbering.
  ordered.forEach(({ id }, index) => {
    raw[id]!.order = index < position ? index : index + 1;
  });
  return position;
};

export const restoreSymmetricColumn = (
  table: Table,
  raw: ViewColumnMetaValue,
  id: string,
  saved: SymmetricFieldRestore['views'][number]
): void => {
  // A batch may already have appended the column. It cannot be its own neighbour.
  delete raw[id];
  if (saved.columnMeta) {
    const order = restoredColumnOrder(table, raw, saved);
    raw[id] = { ...saved.columnMeta, order };
  }
};

export type FieldCreationSideEffectContext = {
  table: Table;
  foreignTables: ReadonlyArray<Table>;
  domainContext?: IDomainContext;
  // An explicit entry replaces inherited visibility; undefined keeps append defaults.
  newFieldColumnMeta?: Readonly<{ hidden?: boolean; visible?: boolean }>;
  restoreSymmetricField?: SymmetricFieldRestore;
};

export class FieldCreationSideEffectVisitor implements IFieldVisitor<FieldCreationSideEffects> {
  private constructor(
    private readonly table: Table,
    private readonly foreignTablesById: ReadonlyMap<string, Table>,
    private readonly domainContext?: IDomainContext,
    private readonly newFieldColumnMeta?: FieldCreationSideEffectContext['newFieldColumnMeta'],
    private readonly restoreSymmetricField?: SymmetricFieldRestore
  ) {}

  static collect(
    fields: ReadonlyArray<Field>,
    context: FieldCreationSideEffectContext
  ): Result<FieldCreationSideEffects, DomainError> {
    const tableState = new Map<string, Table>(
      context.foreignTables.map((table) => [table.id().toString(), table])
    );
    tableState.set(context.table.id().toString(), context.table);

    const effects: FieldCreationSideEffect[] = [];
    for (const field of fields) {
      const table = tableState.get(context.table.id().toString());
      if (!table) return err(domainError.invariant({ message: 'Host table not loaded' }));

      const nextEffectsResult = field.accept(
        FieldCreationSideEffectVisitor.create({
          table,
          foreignTables: [...tableState.values()],
          domainContext: context.domainContext,
          newFieldColumnMeta: context.newFieldColumnMeta,
          restoreSymmetricField: context.restoreSymmetricField,
        })
      );
      if (nextEffectsResult.isErr()) return err(nextEffectsResult.error);

      for (const effect of nextEffectsResult.value) {
        // Keep planning state current so later fields can avoid names reserved by earlier effects.
        const foreignTableId = effect.foreignTable.id().toString();
        const foreignTable = tableState.get(foreignTableId);
        if (!foreignTable) {
          return err(domainError.invariant({ message: 'Foreign table not loaded' }));
        }

        const previewResult = effect.mutateSpec.mutate(foreignTable);
        if (previewResult.isErr()) return err(previewResult.error);
        tableState.set(foreignTableId, previewResult.value);
        effects.push(effect);
      }
    }

    return ok(effects);
  }

  static create(context: FieldCreationSideEffectContext): FieldCreationSideEffectVisitor {
    const foreignTablesById = new Map<string, Table>();
    for (const table of context.foreignTables) {
      foreignTablesById.set(table.id().toString(), table);
    }
    return new FieldCreationSideEffectVisitor(
      context.table,
      foreignTablesById,
      context.domainContext,
      context.newFieldColumnMeta,
      context.restoreSymmetricField
    );
  }

  visitSingleLineTextField(_: SingleLineTextField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitLongTextField(_: LongTextField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitNumberField(_: NumberField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitRatingField(_: RatingField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitFormulaField(_: FormulaField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitRollupField(_: RollupField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitSingleSelectField(_: SingleSelectField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitMultipleSelectField(_: MultipleSelectField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitCheckboxField(_: CheckboxField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitAttachmentField(_: AttachmentField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitDateField(_: DateField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitCreatedTimeField(_: CreatedTimeField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitLastModifiedTimeField(
    _: LastModifiedTimeField
  ): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitUserField(_: UserField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitCreatedByField(_: CreatedByField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitLastModifiedByField(_: LastModifiedByField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitAutoNumberField(_: AutoNumberField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitButtonField(_: ButtonField): Result<FieldCreationSideEffects, DomainError> {
    return ok([]);
  }

  visitLinkField(field: LinkField): Result<FieldCreationSideEffects, DomainError> {
    if (field.isOneWay()) return ok([]);

    const foreignTableResult = this.foreignTable(field.foreignTableId());
    if (foreignTableResult.isErr()) return err(foreignTableResult.error);
    const resolvedForeignTable = foreignTableResult.value;
    const foreignTable = resolvedForeignTable.id().equals(this.table.id())
      ? this.table
      : resolvedForeignTable;

    const symmetricFieldId = field.symmetricFieldId();
    if (symmetricFieldId) {
      const existingResult = ForeignTable.from(foreignTable).fieldById(symmetricFieldId);
      if (existingResult.isOk()) {
        // An import or restore may already have supplied both ends of this link.
        return isOtherEndOfLink(field, this.table.id(), existingResult.value)
          ? ok([])
          : err(symmetricFieldIdConflict());
      }
    }

    const visitor = this;
    return safeTry(function* () {
      const restore = visitor.restoreSymmetricField;
      if (restore && restore.id !== symmetricFieldId?.toString()) {
        return err(domainError.invariant({ message: 'Mismatched symmetric field snapshot' }));
      }
      const symmetricField = yield* field.buildSymmetricField({
        foreignTable: ForeignTable.from(foreignTable),
        hostTable: visitor.table,
        name: restore?.name,
      });
      if (restore) {
        if (restore.dbFieldName) {
          yield* symmetricField.setDbFieldName(yield* DbFieldName.rehydrate(restore.dbFieldName));
        }
        yield* symmetricField.setDescription(restore.description);
      }
      const addSpec = TableAddFieldSpec.create(symmetricField, {
        domainContext: visitor.domainContext,
      });
      if (restore) {
        const updates: TableViewColumnMetaUpdate[] = [];
        const savedViews = new Map(restore.views.map((view) => [view.viewId, view]));
        for (const view of foreignTable.views()) {
          const saved = savedViews.get(view.id().toString());
          if (!saved) continue;
          const raw = (yield* view.columnMeta()).toDto();
          restoreSymmetricColumn(foreignTable, raw, restore.id, saved);
          const columnMeta = yield* ViewColumnMeta.create(raw);
          updates.push({ viewId: view.id(), fieldId: symmetricField.id(), columnMeta });
        }
        if (!updates.length) return ok([{ foreignTable, mutateSpec: addSpec }]);
        const mutateSpec = yield* composeAndSpecs([
          addSpec,
          TableUpdateViewColumnMetaSpec.create(foreignTable, updates),
        ]);
        return ok([{ foreignTable, mutateSpec }]);
      }
      if (!visitor.newFieldColumnMeta) return ok([{ foreignTable, mutateSpec: addSpec }]);

      const updates: TableViewColumnMetaUpdate[] = [];
      for (const view of foreignTable.views()) {
        const raw = (yield* view.columnMeta()).toDto();
        let maxOrder: number | undefined;
        for (const fieldId in raw) {
          const order = raw[fieldId]!.order;
          if (typeof order === 'number') {
            maxOrder = maxOrder === undefined ? order : Math.max(maxOrder, order);
          }
        }
        raw[symmetricField.id().toString()] = {
          ...visitor.newFieldColumnMeta,
          order: (maxOrder ?? -1) + 1,
        };
        const columnMeta = yield* ViewColumnMeta.create(raw);
        updates.push({ viewId: view.id(), fieldId: symmetricField.id(), columnMeta });
      }
      const mutateSpec = yield* composeAndSpecs([
        addSpec,
        TableUpdateViewColumnMetaSpec.create(foreignTable, updates),
      ]);
      return ok([{ foreignTable, mutateSpec }]);
    });
  }

  visitLookupField(_: LookupField): Result<FieldCreationSideEffects, DomainError> {
    // Lookup fields don't have creation side effects
    // They reference link fields which handle their own side effects
    return ok([]);
  }

  visitConditionalRollupField(
    _: ConditionalRollupField
  ): Result<FieldCreationSideEffects, DomainError> {
    // Conditional rollup fields don't have creation side effects
    return ok([]);
  }

  visitConditionalLookupField(
    _: ConditionalLookupField
  ): Result<FieldCreationSideEffects, DomainError> {
    // Conditional lookup fields don't have creation side effects
    return ok([]);
  }

  private foreignTable(tableId: TableId): Result<Table, DomainError> {
    const table = this.foreignTablesById.get(tableId.toString());
    if (!table) return err(domainError.invariant({ message: 'Foreign table not loaded' }));
    return ok(table);
  }
}
