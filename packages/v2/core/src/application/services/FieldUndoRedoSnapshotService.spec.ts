import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { BaseId } from '../../domain/base/BaseId';
import { ActorId } from '../../domain/shared/ActorId';
import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { Field } from '../../domain/table/fields/Field';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldName } from '../../domain/table/fields/FieldName';
import { CellValueMultiplicity } from '../../domain/table/fields/types/CellValueMultiplicity';
import { CellValueType } from '../../domain/table/fields/types/CellValueType';
import { ConditionalRollupConfig } from '../../domain/table/fields/types/ConditionalRollupConfig';
import { ConditionalRollupField } from '../../domain/table/fields/types/ConditionalRollupField';
import { FormulaExpression } from '../../domain/table/fields/types/FormulaExpression';
import { FormulaField } from '../../domain/table/fields/types/FormulaField';
import { LinkFieldConfig } from '../../domain/table/fields/types/LinkFieldConfig';
import { LinkRelationship } from '../../domain/table/fields/types/LinkRelationship';
import { LookupOptions } from '../../domain/table/fields/types/LookupOptions';
import { NumberField } from '../../domain/table/fields/types/NumberField';
import { RollupExpression } from '../../domain/table/fields/types/RollupExpression';
import { RollupField } from '../../domain/table/fields/types/RollupField';
import { RollupFieldConfig } from '../../domain/table/fields/types/RollupFieldConfig';
import { SingleLineTextField } from '../../domain/table/fields/types/SingleLineTextField';
import { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import { GridView } from '../../domain/table/views/types/GridView';
import { ViewColumnMeta } from '../../domain/table/views/ViewColumnMeta';
import { ViewId } from '../../domain/table/views/ViewId';
import { ViewName } from '../../domain/table/views/ViewName';
import { ViewQueryDefaults } from '../../domain/table/views/ViewQueryDefaults';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { startOperationAttribution } from '../../ports/ExecutionContext';
import { DefaultTableMapper } from '../../ports/mappers/defaults/DefaultTableMapper';
import type {
  ITableRecordQueryOptions,
  ITableRecordQueryRepository,
} from '../../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import type { RecordFilter } from '../../queries/RecordFilterDto';

import { FieldUndoRedoSnapshotService } from './FieldUndoRedoSnapshotService';

const buildContext = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('actor')._unsafeUnwrap(),
  windowId: 'window-1',
});

const createIds = () => ({
  baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
  tableId: TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap(),
  titleFieldId: FieldId.create(`fld${'c'.repeat(16)}`)._unsafeUnwrap(),
  amountFieldId: FieldId.create(`fld${'d'.repeat(16)}`)._unsafeUnwrap(),
  formulaFieldId: FieldId.create(`fld${'e'.repeat(16)}`)._unsafeUnwrap(),
  viewId: ViewId.create(`viw${'f'.repeat(16)}`)._unsafeUnwrap(),
});

const buildTable = (
  mode: 'number' | 'formula',
  filter?: RecordFilter
): { table: Table; targetFieldId: FieldId; titleFieldId: FieldId } => {
  const { baseId, tableId, titleFieldId, amountFieldId, formulaFieldId, viewId } = createIds();
  const titleField = SingleLineTextField.create({
    id: titleFieldId,
    name: FieldName.create('Title')._unsafeUnwrap(),
  })._unsafeUnwrap();

  const targetField =
    mode === 'number'
      ? NumberField.create({
          id: amountFieldId,
          name: FieldName.create('Amount')._unsafeUnwrap(),
        })._unsafeUnwrap()
      : (() => {
          const field = FormulaField.create({
            id: formulaFieldId,
            name: FieldName.create('Title Formula')._unsafeUnwrap(),
            expression: FormulaExpression.create('{Title}')._unsafeUnwrap(),
          })._unsafeUnwrap();
          field
            .setResultType(CellValueType.string(), CellValueMultiplicity.single())
            ._unsafeUnwrap();
          return field;
        })();

  const view = GridView.create({
    id: viewId,
    name: ViewName.create('Grid')._unsafeUnwrap(),
  })._unsafeUnwrap();
  view
    .setColumnMeta(
      ViewColumnMeta.create({
        [titleField.id().toString()]: { order: 1, width: 180 },
        [targetField.id().toString()]: { order: 0, width: 320 },
      })._unsafeUnwrap()
    )
    ._unsafeUnwrap();
  view
    .setQueryDefaults(
      ViewQueryDefaults.create({ ...(filter ? { filter } : {}), manualSort: true })._unsafeUnwrap()
    )
    ._unsafeUnwrap();

  return {
    table: Table.rehydrate({
      id: tableId,
      baseId,
      name: TableName.create('Undo Snapshot')._unsafeUnwrap(),
      fields: [titleField, targetField],
      views: [view],
      primaryFieldId: titleField.id(),
    })._unsafeUnwrap(),
    targetFieldId: targetField.id(),
    titleFieldId,
  };
};

class FakeTableRecordQueryRepository implements ITableRecordQueryRepository {
  calls = 0;
  options: ITableRecordQueryOptions[] = [];
  rows: TableRecordReadModel[] = [];
  error: DomainError | undefined;

  async find(
    _context?: IExecutionContext,
    _table?: Table,
    _spec?: unknown,
    options?: ITableRecordQueryOptions
  ): Promise<Result<{ records: ReadonlyArray<TableRecordReadModel>; total: number }, DomainError>> {
    this.calls += 1;
    if (options) {
      this.options.push(options);
    }
    if (this.error) {
      return err(this.error);
    }
    return ok({ records: this.rows, total: this.rows.length });
  }

  async findOne(): Promise<Result<TableRecordReadModel, DomainError>> {
    throw new Error('Not used in test');
  }

  findStream(): AsyncIterable<Result<TableRecordReadModel, DomainError>> {
    throw new Error('Not used in test');
  }
}

/** A table with a link and a lookup through it that shows `innerField`. */
const buildLookupTable = (innerField: Field) => {
  const linkFieldId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();
  const lookupFieldId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
  const lookupOptions = {
    linkFieldId: linkFieldId.toString(),
    foreignTableId: `tbl${'i'.repeat(16)}`,
    lookupFieldId: `fld${'m'.repeat(16)}`,
    isUnique: true,
  };
  const builder = Table.builder()
    .withId(TableId.create(`tbl${'h'.repeat(16)}`)._unsafeUnwrap())
    .withBaseId(BaseId.create(`bse${'g'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Lookup Undo')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(FieldId.create(`fld${'j'.repeat(16)}`)._unsafeUnwrap())
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .link()
    .withId(linkFieldId)
    .withName(FieldName.create('Link')._unsafeUnwrap())
    .withConfig(
      LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId: lookupOptions.foreignTableId,
        lookupFieldId: lookupOptions.lookupFieldId,
      })._unsafeUnwrap()
    )
    .done();
  builder
    .field()
    .lookup()
    .withId(lookupFieldId)
    .withName(FieldName.create('Lookup Amount')._unsafeUnwrap())
    .withInnerField(innerField)
    .withLookupOptions(LookupOptions.create(lookupOptions)._unsafeUnwrap())
    .withIsMultipleCellValue(false)
    .done();
  builder.view().defaultGrid().done();
  return { table: builder.build()._unsafeUnwrap(), lookupFieldId, lookupOptions };
};

describe('FieldUndoRedoSnapshotService', () => {
  it('keeps what the conditions on each field depend on when a view has a filter', async () => {
    const service = new FieldUndoRedoSnapshotService(
      new DefaultTableMapper(),
      new FakeTableRecordQueryRepository()
    );
    const { titleFieldId, targetFieldId } = buildTable('formula');
    const captured = async (filter?: RecordFilter) => {
      const { table } = buildTable('formula', filter);
      const options = { includeRecords: false };
      return (await service.capture(buildContext(), table, targetFieldId, options))._unsafeUnwrap();
    };
    expect(await captured()).not.toHaveProperty('conditionKinds');
    const filter = { fieldId: titleFieldId.toString(), operator: 'isEmpty' as const, value: null };
    expect((await captured(filter)).conditionKinds).toEqual({
      [titleFieldId.toString()]: 'singleLineText:string',
      [targetFieldId.toString()]: 'formula:string',
    });
  });

  it('captures field snapshots with ordered view metadata and record values', async () => {
    const { table, targetFieldId } = buildTable('number');
    const repository = new FakeTableRecordQueryRepository();
    repository.rows = [
      {
        id: `rec${'1'.repeat(16)}`,
        fields: { [targetFieldId.toString()]: 42 },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
      {
        id: `rec${'2'.repeat(16)}`,
        fields: {},
        version: 2,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const service = new FieldUndoRedoSnapshotService(new DefaultTableMapper(), repository);

    const result = await service.capture(buildContext(), table, targetFieldId);
    const snapshot = result._unsafeUnwrap();

    expect(snapshot.field.id).toBe(targetFieldId.toString());
    expect(snapshot.field.type).toBe('number');
    expect(snapshot.views).toHaveLength(1);
    expect(snapshot.views[0]?.orderedFieldIds).toEqual([
      targetFieldId.toString(),
      table.primaryFieldId().toString(),
    ]);
    expect(snapshot.views[0]?.columnMeta).toMatchObject({ order: 0, width: 320 });
    expect(snapshot.views[0]?.query).toEqual({ manualSort: true });
    expect(snapshot.records).toEqual([
      { recordId: `rec${'1'.repeat(16)}`, value: 42 },
      { recordId: `rec${'2'.repeat(16)}`, value: null },
    ]);
    expect(repository.calls).toBe(1);
    expect(repository.options[0]).toEqual({
      mode: 'stored',
      includeTotal: false,
      projectionFieldIds: [targetFieldId],
      valuesOnly: true,
    });
  });

  it('captures multiple stored field snapshots with one projected record query', async () => {
    const { table, targetFieldId, titleFieldId } = buildTable('number');
    const repository = new FakeTableRecordQueryRepository();
    repository.rows = [
      {
        id: `rec${'1'.repeat(16)}`,
        fields: {
          [titleFieldId.toString()]: 'A',
          [targetFieldId.toString()]: 42,
        },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
      {
        id: `rec${'2'.repeat(16)}`,
        fields: {
          [titleFieldId.toString()]: 'B',
        },
        version: 2,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const service = new FieldUndoRedoSnapshotService(new DefaultTableMapper(), repository);

    const result = await service.captureMany(buildContext(), table, [titleFieldId, targetFieldId]);
    const snapshots = result._unsafeUnwrap();

    expect(repository.calls).toBe(1);
    expect(repository.options[0]?.projectionFieldIds?.map((fieldId) => fieldId.toString())).toEqual(
      [titleFieldId.toString(), targetFieldId.toString()]
    );
    expect(repository.options[0]?.valuesOnly).toBe(true);
    expect(snapshots.map((snapshot) => snapshot.field.id)).toEqual([
      titleFieldId.toString(),
      targetFieldId.toString(),
    ]);
    expect(snapshots[0]?.records).toEqual([
      { recordId: `rec${'1'.repeat(16)}`, value: 'A' },
      { recordId: `rec${'2'.repeat(16)}`, value: 'B' },
    ]);
    expect(snapshots[1]?.records).toEqual([
      { recordId: `rec${'1'.repeat(16)}`, value: 42 },
      { recordId: `rec${'2'.repeat(16)}`, value: null },
    ]);
  });

  it('skips record capture for computed fields and when includeRecords is false', async () => {
    const formulaScenario = buildTable('formula');
    const repository = new FakeTableRecordQueryRepository();
    const service = new FieldUndoRedoSnapshotService(new DefaultTableMapper(), repository);

    const formulaSnapshot = await service.capture(
      buildContext(),
      formulaScenario.table,
      formulaScenario.targetFieldId
    );
    expect(formulaSnapshot._unsafeUnwrap().records).toBeUndefined();
    expect(repository.calls).toBe(0);

    const normalScenario = buildTable('number');
    const normalSnapshot = await service.capture(
      buildContext(),
      normalScenario.table,
      normalScenario.targetFieldId,
      { includeRecords: false }
    );
    expect(normalSnapshot._unsafeUnwrap().records).toBeUndefined();
    expect(repository.calls).toBe(0);
  });

  it('captures a lookup field whose enriched options carry link fk metadata', async () => {
    const { table, lookupFieldId, lookupOptions } = buildLookupTable(
      NumberField.create({
        id: FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap(),
        name: FieldName.create('Amount')._unsafeUnwrap(),
      })._unsafeUnwrap()
    );
    const service = new FieldUndoRedoSnapshotService(
      new DefaultTableMapper(),
      new FakeTableRecordQueryRepository()
    );

    // Regression: the enriched lookupOptions (fk metadata) must be reduced to the strict
    // create-field input schema; otherwise capture fails with "Invalid field undo/redo snapshot input".
    const snapshot = (await service.capture(buildContext(), table, lookupFieldId))._unsafeUnwrap();

    expect(snapshot.field.type).toBe('lookup');
    const options = (snapshot.field as { options?: Record<string, unknown> }).options ?? {};
    expect(options).toEqual(lookupOptions);
    expect(options).not.toHaveProperty('fkHostTableName');
    expect(options).not.toHaveProperty('relationship');
  });

  it.each(['rollup', 'conditionalRollup'] as const)(
    'captures a lookup over a %s as a lookup, not as the field it shows',
    async (type) => {
      const shown = {
        id: FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap(),
        name: FieldName.create('Total')._unsafeUnwrap(),
        expression: RollupExpression.create('sum({values})')._unsafeUnwrap(),
        valuesField: NumberField.create({
          id: FieldId.create(`fld${'o'.repeat(16)}`)._unsafeUnwrap(),
          name: FieldName.create('Amount')._unsafeUnwrap(),
        })._unsafeUnwrap(),
      };
      const reads = {
        foreignTableId: `tbl${'p'.repeat(16)}`,
        lookupFieldId: `fld${'o'.repeat(16)}`,
      };
      const { table, lookupFieldId, lookupOptions } = buildLookupTable(
        type === 'rollup'
          ? RollupField.create({
              ...shown,
              config: RollupFieldConfig.create({
                ...reads,
                linkFieldId: `fld${'q'.repeat(16)}`,
              })._unsafeUnwrap(),
            })._unsafeUnwrap()
          : ConditionalRollupField.create({
              ...shown,
              config: ConditionalRollupConfig.create({
                ...reads,
                condition: { limit: 1 },
              })._unsafeUnwrap(),
            })._unsafeUnwrap()
      );
      const service = new FieldUndoRedoSnapshotService(
        new DefaultTableMapper(),
        new FakeTableRecordQueryRepository()
      );

      const snapshot = await service.capture(buildContext(), table, lookupFieldId);
      expect(snapshot._unsafeUnwrap().field).toMatchObject({
        type: 'lookup',
        options: lookupOptions,
        innerOptions: { expression: 'sum({values})' },
      });
      expect(snapshot._unsafeUnwrap().field).not.toHaveProperty('config');
    }
  );

  it('returns empty record snapshots when the stored column is missing', async () => {
    const { table, targetFieldId } = buildTable('number');
    const repository = new FakeTableRecordQueryRepository();
    repository.error = domainError.infrastructure({
      code: 'db.undefined_column',
      message: 'column does not exist',
    });
    const service = new FieldUndoRedoSnapshotService(new DefaultTableMapper(), repository);

    const result = await service.capture(buildContext(), table, targetFieldId);

    expect(result._unsafeUnwrap().records).toEqual([]);
    expect(repository.calls).toBe(1);
  });
});
