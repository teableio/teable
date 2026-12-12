import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type { UndoRedoStackService } from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { FieldDeleted } from '../domain/table/events/FieldDeleted';
import { DbFieldName } from '../domain/table/fields/DbFieldName';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { FieldHasError } from '../domain/table/fields/types/FieldHasError';
import { FormulaExpression } from '../domain/table/fields/types/FormulaExpression';
import { FormulaField } from '../domain/table/fields/types/FormulaField';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { LinkFieldConfig } from '../domain/table/fields/types/LinkFieldConfig';
import { LookupField } from '../domain/table/fields/types/LookupField';
import { LookupOptions } from '../domain/table/fields/types/LookupOptions';
import { SingleLineTextField } from '../domain/table/fields/types/SingleLineTextField';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { ICommandBus } from '../ports/CommandBus';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import {
  FieldOperationKind,
  FieldOperationTargetKind,
  type IFieldOperationPlugin,
} from '../ports/FieldOperationPlugin';
import type { FieldTrashSnapshot, IFieldTrashRepository } from '../ports/FieldTrashRepository';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { ITableRecordQueryRepository } from '../ports/TableRecordQueryRepository';
import type { ITableRecordRepository } from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { CreateFieldsCommand } from './CreateFieldsCommand';
import { CreateFieldsHandler } from './CreateFieldsHandler';
import { createFieldOperationPluginRunner } from './fieldOperationPluginRunnerTestUtils';
import {
  extractDeferredFieldConstraints,
  extractRestoreFieldColumnMeta,
  extractRestoreFieldReferences,
  toRestoreFieldCreateInput,
} from './RestoreFieldSnapshotInput';
import { RestoreFieldStreamCommand } from './RestoreFieldStreamCommand';
import {
  RestoreFieldStreamApplicationService,
  type RestoreFieldStreamEvent,
} from './RestoreFieldStreamHandler';

describe('toRestoreFieldCreateInput', () => {
  it('normalizes legacy link field trash snapshots for CreateFieldsCommand', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldSource0000000000',
      name: 'restore link',
      type: 'link',
      description: null,
      options: {
        relationship: 'manyMany',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldLookup000000000',
        fkHostTableName: '_junction',
        selfKeyName: '__fk_symmetric',
        foreignKeyName: '__fk_source',
        symmetricFieldId: 'fldSymmetric000000',
        filter: null,
      },
      cellValueType: 'string',
      dbFieldType: 'json',
      dbFieldName: 'fld_source',
      isComputed: false,
      isPending: false,
      hasError: false,
      isMultipleCellValue: true,
      recordRead: true,
      recordCreate: true,
      columnMeta: {},
      references: ['fldSymmetric000000'],
    });

    expect(result.isOk()).toBe(true);
    const field = result._unsafeUnwrap();
    expect(field).toEqual({
      id: 'fldSource0000000000',
      name: 'restore link',
      type: 'link',
      description: null,
      dbFieldName: 'fld_source',
      options: {
        relationship: 'manyMany',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldLookup000000000',
        fkHostTableName: '_junction',
        selfKeyName: '__fk_symmetric',
        foreignKeyName: '__fk_source',
        symmetricFieldId: 'fldSymmetric000000',
        filter: null,
      },
    });
  });

  it('normalizes legacy conditional lookup snapshots to conditionalLookup create input', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldCondLookup00000',
      name: 'IGThumbnail',
      type: 'singleLineText',
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
        isUnique: true,
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: 'fldFilter000000000',
              operator: 'is',
              value: { type: 'field', fieldId: 'fldRef00000000000' },
            },
          ],
        },
      },
      options: {},
      cellValueType: 'string',
      isMultipleCellValue: false,
      dbFieldType: 'text',
      dbFieldName: 'fld_cond_lookup',
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldCondLookup00000',
      name: 'IGThumbnail',
      type: 'conditionalLookup',
      dbFieldName: 'fld_cond_lookup',
      options: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
        isUnique: true,
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: 'fldFilter000000000',
                operator: 'is',
                value: { type: 'field', fieldId: 'fldRef00000000000' },
              },
            ],
          },
        },
      },
      innerOptions: {},
      isMultipleCellValue: false,
    });
  });

  it('normalizes link-less lookup snapshots without the isConditionalLookup flag', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldCondLookup00001',
      name: 'conditional lookup',
      type: 'number',
      isLookup: true,
      lookupOptions: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldAmount00000000',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus00000000', operator: 'is', value: 'done' }],
        },
        sort: { fieldId: 'fldAmount00000000', order: 'desc' },
        limit: 5,
      },
      options: {},
      cellValueType: 'number',
      isMultipleCellValue: true,
      dbFieldType: 'json',
      dbFieldName: 'fld_cond_lookup_1',
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldCondLookup00001',
      name: 'conditional lookup',
      type: 'conditionalLookup',
      dbFieldName: 'fld_cond_lookup_1',
      options: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldAmount00000000',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus00000000', operator: 'is', value: 'done' }],
          },
          sort: { fieldId: 'fldAmount00000000', order: 'desc' },
          limit: 5,
        },
      },
      innerOptions: {},
      isMultipleCellValue: true,
    });
  });

  it('normalizes enriched legacy lookup snapshots to lookup create input', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldLookup000000000',
      name: 'lookup',
      type: 'singleLineText',
      isLookup: true,
      lookupOptions: {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
        relationship: 'manyMany',
        fkHostTableName: '_junction',
        selfKeyName: '__fk_symmetric',
        foreignKeyName: '__fk_source',
        filter: null,
      },
      options: {
        showAs: { type: 'url' },
      },
      cellValueType: 'string',
      isMultipleCellValue: true,
      dbFieldType: 'json',
      dbFieldName: 'fld_lookup',
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldLookup000000000',
      name: 'lookup',
      type: 'lookup',
      dbFieldName: 'fld_lookup',
      options: {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
        filter: null,
      },
      innerOptions: {
        showAs: { type: 'url' },
      },
      isMultipleCellValue: true,
    });
  });

  it('restores an attachment field private', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldFiles0000000000',
      name: 'Files',
      type: 'attachment',
      options: { isPublic: true },
      dbFieldName: 'fld_files',
    });

    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldFiles0000000000',
      name: 'Files',
      type: 'attachment',
      dbFieldName: 'fld_files',
      options: {},
    });
  });

  it('normalizes legacy rollup snapshots from lookupOptions into config', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldRollup000000000',
      name: 'Total',
      type: 'rollup',
      dbFieldName: 'fld_rollup',
      options: {
        expression: 'sum({values})',
        formatting: { type: 'decimal', precision: 2 },
        extraLegacyKey: true,
      },
      lookupOptions: {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldAmount00000000',
        relationship: 'manyMany',
        fkHostTableName: '_junction',
      },
      cellValueType: 'number',
      isMultipleCellValue: false,
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldRollup000000000',
      name: 'Total',
      type: 'rollup',
      dbFieldName: 'fld_rollup',
      options: {
        expression: 'sum({values})',
        formatting: { type: 'decimal', precision: 2 },
      },
      config: {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldAmount00000000',
      },
      cellValueType: 'number',
      isMultipleCellValue: false,
    });
  });

  it('normalizes legacy flat conditionalRollup snapshots into options + config', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldCondRollup00000',
      name: 'Filtered Sum',
      type: 'conditionalRollup',
      dbFieldName: 'fld_cond_rollup',
      options: {
        expression: 'sum({values})',
        baseId: 'bseForeign00000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldAmount00000000',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus00000000', operator: 'is', value: 'paid' }],
        },
        sort: { fieldId: 'fldAmount00000000', order: 'desc' },
        limit: 10,
      },
      cellValueType: 'number',
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldCondRollup00000',
      name: 'Filtered Sum',
      type: 'conditionalRollup',
      dbFieldName: 'fld_cond_rollup',
      options: {
        expression: 'sum({values})',
      },
      config: {
        baseId: 'bseForeign00000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldAmount00000000',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus00000000', operator: 'is', value: 'paid' }],
          },
          sort: { fieldId: 'fldAmount00000000', order: 'desc' },
          limit: 10,
        },
      },
    });
  });

  it('normalizes legacy lookup snapshots missing isLookup when lookupOptions is present', () => {
    const result = toRestoreFieldCreateInput({
      id: 'fldLookupLegacy000',
      name: 'Legacy Lookup',
      type: 'singleLineText',
      dbFieldName: 'legacy_lookup',
      lookupOptions: {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldTitle000000000',
      },
      options: {},
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({
      id: 'fldLookupLegacy000',
      name: 'Legacy Lookup',
      type: 'lookup',
      dbFieldName: 'legacy_lookup',
      options: {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldTitle000000000',
      },
      innerOptions: {},
    });
  });

  it('preserves baseId on legacy conditionalLookup snapshots and strips extra link keys', () => {
    const condResult = toRestoreFieldCreateInput({
      id: 'fldCondLookup00002',
      name: 'Cross Base Lookup',
      type: 'singleLineText',
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        baseId: 'bseOther0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldKey00000000000', operator: 'is', value: 'abc' }],
        },
      },
      options: {},
    });
    expect(condResult.isOk()).toBe(true);
    expect(condResult._unsafeUnwrap()).toMatchObject({
      type: 'conditionalLookup',
      options: {
        baseId: 'bseOther0000000000',
        foreignTableId: 'tblForeign00000000',
      },
    });

    const linkResult = toRestoreFieldCreateInput({
      id: 'fldLinkExtra000000',
      name: 'Link',
      type: 'link',
      options: {
        relationship: 'manyMany',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
        hasOrderColumn: true,
        derivedName: 'ignored',
      },
    });
    expect(linkResult.isOk()).toBe(true);
    expect(linkResult._unsafeUnwrap()).toMatchObject({
      type: 'link',
      options: {
        relationship: 'manyMany',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldName0000000000',
      },
    });
  });

  it('defers notNull and unique constraints when requested and extracts metadata helpers', () => {
    const fieldId = `fld${'1'.repeat(16)}`;
    const viewId = `viw${'2'.repeat(16)}`;
    const refFieldId = `fld${'3'.repeat(16)}`;
    const rawFields = [
      {
        id: fieldId,
        name: 'Required Code',
        type: 'singleLineText',
        notNull: true,
        unique: true,
        columnMeta: {
          [viewId]: { order: 2, hidden: true, width: 180 },
          badViewKey: { order: 1 },
        },
        references: [fieldId, refFieldId, 'not-a-field-id'],
      },
    ];

    const deferred = toRestoreFieldCreateInput(rawFields[0], { deferConstraints: true });
    expect(deferred.isOk()).toBe(true);
    expect(deferred._unsafeUnwrap()).toMatchObject({
      id: fieldId,
      notNull: false,
      unique: false,
    });
    expect(extractDeferredFieldConstraints(rawFields)).toEqual([
      { fieldId, notNull: true, unique: true },
    ]);
    expect(extractRestoreFieldColumnMeta(rawFields)).toEqual({
      [fieldId]: {
        [viewId]: { order: 2, hidden: true, width: 180 },
      },
    });
    expect(extractRestoreFieldReferences(rawFields)).toEqual([refFieldId]);
  });
});

class InMemoryTableRepo implements ITableRepository {
  tables: Table[] = [];

  async insert(_context: IExecutionContext, table: Table) {
    this.tables.push(table);
    return ok(table);
  }

  async insertMany(_context: IExecutionContext, tables: ReadonlyArray<Table>) {
    this.tables.push(...tables);
    return ok([...tables]);
  }

  async findOne(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    const match = this.tables.find((table) => spec.isSatisfiedBy(table));
    return match ? ok(match) : err(domainError.notFound({ message: 'Table not found' }));
  }

  async find(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    _options?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok(this.tables.filter((table) => spec.isSatisfiedBy(table)));
  }

  async updateOne(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index === -1) return err(domainError.notFound({ message: 'Table not found' }));
    this.tables[index] = table;
    return ok(undefined);
  }

  async restore(_context: IExecutionContext, _table: Table) {
    return ok(undefined);
  }

  async delete(_context: IExecutionContext, _table: Table) {
    return ok(undefined);
  }
}

class NoopSchemaRepo implements ITableSchemaRepository {
  async ensureActorColumns() {
    return ok(undefined);
  }
  async insert() {
    return ok(undefined);
  }
  async insertMany() {
    return ok(undefined);
  }
  async update(_ctx: IExecutionContext, table: Table) {
    return ok(table);
  }
  async delete() {
    return ok(undefined);
  }
}

class NoopEventBus implements IEventBus {
  async publish() {
    return ok(undefined);
  }
  async publishMany() {
    return ok(undefined);
  }
}

class InlineUnitOfWork implements IUnitOfWork {
  async withTransaction<T>(context: IExecutionContext, work: UnitOfWorkOperation<T>) {
    const tx: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    return work({ ...context, transaction: tx });
  }
}

describe('RestoreFieldStreamApplicationService', () => {
  const createContext = (): IExecutionContext => ({
    operationAttribution: startOperationAttribution(),
    actorId: ActorId.create('usrRestore00000001')._unsafeUnwrap(),
  });

  const collectEvents = async (
    stream: AsyncIterable<RestoreFieldStreamEvent>
  ): Promise<RestoreFieldStreamEvent[]> => {
    const events: RestoreFieldStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }
    return events;
  };

  it('restores view columnMeta, record values, deferred constraints, and recovers valid same-table and cross-table dependents', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableAId = `tbl${'a'.repeat(16)}`;
    const tableBId = `tbl${'b'.repeat(16)}`;
    const primaryAId = `fld${'1'.repeat(16)}`;
    const restoredPriceId = `fld${'2'.repeat(16)}`;
    const restoredNoteId = `fld${'3'.repeat(16)}`;
    const survivingFormula1Id = `fld${'4'.repeat(16)}`;
    const survivingFormula2Id = `fld${'5'.repeat(16)}`;
    const missingOtherFieldId = `fld${'6'.repeat(16)}`;
    const partiallyBrokenFormulaId = `fld${'7'.repeat(16)}`;
    const primaryBId = `fld${'8'.repeat(16)}`;
    const linkBToAId = `fld${'9'.repeat(16)}`;
    const lookupPriceOnBId = `fld${'a'.repeat(16)}`;
    const filteredLinkMissingFieldOnBId = `fld${'b'.repeat(16)}`;
    const filteredLinkRecoveredOnBId = `fld${'c'.repeat(16)}`;
    const rec1Id = `rec${'1'.repeat(16)}`;
    const recDeletedId = `rec${'2'.repeat(16)}`;

    const tableRepo = new InMemoryTableRepo();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepo,
      new NoopSchemaRepo(),
      new NoopEventBus(),
      new InlineUnitOfWork()
    );
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepo);
    const createFieldsHandler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      foreignTableLoaderService,
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(
        new DefaultTableMapper(),
        {} as unknown as ITableRecordQueryRepository
      ),
      createFieldOperationPluginRunner()
    );

    // Table A: has primary, surviving errored formulas (direct, transitive, and partially broken)
    const builderA = Table.builder()
      .withId(TableId.create(tableAId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Orders')._unsafeUnwrap());
    builderA
      .field()
      .singleLineText()
      .withId(FieldId.create(primaryAId)._unsafeUnwrap())
      .withName(FieldName.create('Order')._unsafeUnwrap())
      .primary()
      .done();
    builderA.view().defaultGrid().done();
    const baseTableA = builderA.build()._unsafeUnwrap();
    const viewAId = baseTableA.views()[0]!.id().toString();

    const formula1 = FormulaField.create({
      id: FieldId.create(survivingFormula1Id)._unsafeUnwrap(),
      name: FieldName.create('Double Price')._unsafeUnwrap(),
      expression: FormulaExpression.create(`{${restoredPriceId}} * 2`)._unsafeUnwrap(),
      dependencies: [],
    })._unsafeUnwrap();
    formula1.setHasError(FieldHasError.error());
    formula1.setDbFieldName(DbFieldName.rehydrate('double_price')._unsafeUnwrap())._unsafeUnwrap();

    const formula2 = FormulaField.create({
      id: FieldId.create(survivingFormula2Id)._unsafeUnwrap(),
      name: FieldName.create('Triple Summary')._unsafeUnwrap(),
      expression: FormulaExpression.create(`{${survivingFormula1Id}} + 10`)._unsafeUnwrap(),
      dependencies: [],
    })._unsafeUnwrap();
    formula2.setHasError(FieldHasError.error());
    formula2
      .setDbFieldName(DbFieldName.rehydrate('triple_summary')._unsafeUnwrap())
      ._unsafeUnwrap();

    const partialFormula = FormulaField.create({
      id: FieldId.create(partiallyBrokenFormulaId)._unsafeUnwrap(),
      name: FieldName.create('Still Broken')._unsafeUnwrap(),
      expression: FormulaExpression.create(
        `{${restoredPriceId}} + {${missingOtherFieldId}}`
      )._unsafeUnwrap(),
      dependencies: [],
    })._unsafeUnwrap();
    partialFormula.setHasError(FieldHasError.error());
    partialFormula
      .setDbFieldName(DbFieldName.rehydrate('still_broken')._unsafeUnwrap())
      ._unsafeUnwrap();

    const tableA = Table.rehydrate({
      id: baseTableA.id(),
      baseId: baseTableA.baseId(),
      name: baseTableA.name(),
      fields: [...baseTableA.getFields(), formula1, formula2, partialFormula],
      views: baseTableA.views(),
      primaryFieldId: baseTableA.primaryFieldId(),
    })._unsafeUnwrap();

    // Table B: links to Table A and has a surviving errored LookupField targeting restoredPriceId
    const primaryB = SingleLineTextField.create({
      id: FieldId.create(primaryBId)._unsafeUnwrap(),
      name: FieldName.create('Invoice')._unsafeUnwrap(),
    })._unsafeUnwrap();
    primaryB.setDbFieldName(DbFieldName.rehydrate('invoice')._unsafeUnwrap())._unsafeUnwrap();

    const linkConfig = LinkFieldConfig.create({
      relationship: 'manyOne',
      foreignTableId: tableAId,
      lookupFieldId: primaryAId,
      isOneWay: true,
      fkHostTableName: 'table_b',
      selfKeyName: '__id',
      foreignKeyName: '__fk_order',
    })._unsafeUnwrap();
    const linkBToA = LinkField.create({
      id: FieldId.create(linkBToAId)._unsafeUnwrap(),
      name: FieldName.create('Order Link')._unsafeUnwrap(),
      config: linkConfig,
    })._unsafeUnwrap();
    linkBToA.setDbFieldName(DbFieldName.rehydrate('order_link')._unsafeUnwrap())._unsafeUnwrap();

    const lookupOptions = LookupOptions.create({
      linkFieldId: linkBToAId,
      foreignTableId: tableAId,
      lookupFieldId: restoredPriceId,
    })._unsafeUnwrap();
    const lookupPriceOnB = LookupField.createPending({
      id: FieldId.create(lookupPriceOnBId)._unsafeUnwrap(),
      name: FieldName.create('Order Price')._unsafeUnwrap(),
      lookupOptions,
    })._unsafeUnwrap();
    lookupPriceOnB.setHasError(FieldHasError.error());
    lookupPriceOnB
      .setDbFieldName(DbFieldName.rehydrate('order_price')._unsafeUnwrap())
      ._unsafeUnwrap();

    const filteredLinkMissingFieldOnB = LinkField.create({
      id: FieldId.create(filteredLinkMissingFieldOnBId)._unsafeUnwrap(),
      name: FieldName.create('Filtered Order Missing')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: tableAId,
        lookupFieldId: primaryAId,
        isOneWay: true,
        fkHostTableName: 'table_b',
        selfKeyName: '__id',
        foreignKeyName: '__fk_order_missing',
        filter: {
          conjunction: 'and',
          filterSet: [
            { fieldId: restoredPriceId, operator: 'isGreater', value: 0 },
            { fieldId: missingOtherFieldId, operator: 'isNotEmpty', value: null },
          ],
        },
      })._unsafeUnwrap(),
    })._unsafeUnwrap();
    filteredLinkMissingFieldOnB.setHasError(FieldHasError.error());
    filteredLinkMissingFieldOnB
      .setDbFieldName(DbFieldName.rehydrate('filtered_order_missing')._unsafeUnwrap())
      ._unsafeUnwrap();

    const filteredLinkRecoveredOnB = LinkField.create({
      id: FieldId.create(filteredLinkRecoveredOnBId)._unsafeUnwrap(),
      name: FieldName.create('Filtered Order Ready')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: tableAId,
        lookupFieldId: primaryAId,
        isOneWay: true,
        fkHostTableName: 'table_b',
        selfKeyName: '__id',
        foreignKeyName: '__fk_order_ready',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: restoredPriceId, operator: 'isGreater', value: 0 }],
        },
      })._unsafeUnwrap(),
    })._unsafeUnwrap();
    filteredLinkRecoveredOnB.setHasError(FieldHasError.error());
    filteredLinkRecoveredOnB
      .setDbFieldName(DbFieldName.rehydrate('filtered_order_ready')._unsafeUnwrap())
      ._unsafeUnwrap();

    const tableB = Table.rehydrate({
      id: TableId.create(tableBId)._unsafeUnwrap(),
      baseId: BaseId.create(baseId)._unsafeUnwrap(),
      name: TableName.create('Invoices')._unsafeUnwrap(),
      fields: [
        primaryB,
        linkBToA,
        lookupPriceOnB,
        filteredLinkMissingFieldOnB,
        filteredLinkRecoveredOnB,
      ],
      views: [],
      primaryFieldId: FieldId.create(primaryBId)._unsafeUnwrap(),
    })._unsafeUnwrap();

    tableRepo.tables.push(tableA, tableB);

    const generation = 'gen-1';
    const deletedTrashCalls: Array<{
      tableId: string;
      trashId: string;
      expectedGeneration?: string;
    }> = [];
    const trashSnapshot: FieldTrashSnapshot = {
      trashId: 'oprRestore0000001',
      tableId: tableAId,
      generation,
      fields: [
        {
          id: restoredNoteId,
          name: 'Note',
          type: 'singleLineText',
          dbFieldName: 'note_col',
          notNull: true,
          columnMeta: {
            [viewAId]: { order: 0.75, hidden: true, width: 220 },
          },
        },
        {
          id: restoredPriceId,
          name: 'Price',
          type: 'number',
          dbFieldName: 'price_col',
          columnMeta: {
            [viewAId]: { order: 0.5, width: 160 },
          },
          references: [restoredPriceId, survivingFormula1Id, lookupPriceOnBId],
        },
      ],
      records: [
        { id: rec1Id, fields: { [restoredPriceId]: 42, [restoredNoteId]: 'ok' } },
        { id: recDeletedId, fields: { [restoredPriceId]: 99 } },
      ],
    };

    const fieldTrashRepository: IFieldTrashRepository = {
      getFieldTrash: async () => ok(trashSnapshot),
      deleteFieldTrash: async (_ctx, tid, trashId, expectedGeneration) => {
        deletedTrashCalls.push({ tableId: tid, trashId, expectedGeneration });
        return ok(undefined);
      },
    };

    const updatedBatches: Array<Array<{ id: string; fields: Record<string, unknown> }>> = [];
    const findOptionsCalls: Array<unknown> = [];
    const tableRecordQueryRepository = {
      find: async (_ctx: unknown, _table: unknown, _spec: unknown, options: unknown) => {
        findOptionsCalls.push(options);
        return ok({ records: [{ id: rec1Id, fields: {}, version: 1 }], total: 1 });
      },
    } as unknown as ITableRecordQueryRepository;

    const tableRecordRepository = {
      updateManyStream: async (
        _ctx: IExecutionContext,
        _table: Table,
        batches: Iterable<
          Result<
            ReadonlyArray<{
              record: {
                id(): { toString(): string };
                fields(): {
                  entries(): ReadonlyArray<{
                    fieldId: { toString(): string };
                    value: { toValue(): unknown };
                  }>;
                };
              };
            }>,
            DomainError
          >
        >,
        options?: { onBatchUpdated?: (progress: { updatedCount: number }) => void }
      ) => {
        for (const batchResult of batches) {
          if (batchResult.isErr()) return err(batchResult.error);
          const rows = batchResult.value.map((item) => ({
            id: item.record.id().toString(),
            fields: Object.fromEntries(
              item.record
                .fields()
                .entries()
                .map((entry) => [entry.fieldId.toString(), entry.value.toValue()])
            ),
          }));
          updatedBatches.push(rows);
          options?.onBatchUpdated?.({ updatedCount: rows.length });
        }
        return ok({ totalUpdated: 1, updatedRecords: [] });
      },
    } as unknown as ITableRecordRepository;

    const commandBus = {
      execute: async (ctx: IExecutionContext, cmd: unknown) => {
        if (cmd instanceof CreateFieldsCommand) {
          return createFieldsHandler.handle(ctx, cmd);
        }
        return err(domainError.unexpected({ message: 'Unexpected command' }));
      },
    } as unknown as ICommandBus;

    const service = new RestoreFieldStreamApplicationService(
      new TableQueryService(tableRepo),
      commandBus,
      fieldTrashRepository,
      tableRecordQueryRepository,
      tableRecordRepository,
      new InlineUnitOfWork(),
      tableRepo,
      tableUpdateFlow,
      foreignTableLoaderService
    );

    const command = RestoreFieldStreamCommand.create({
      tableId: tableAId,
      trashId: 'oprRestore0000001',
    })._unsafeUnwrap();
    const events = await collectEvents(service.createStream(createContext(), command));

    expect(events.find((event) => event.id === 'error')).toBeUndefined();
    expect(events.at(-1)).toEqual({
      id: 'done',
      totalCount: 1,
      updatedCount: 1,
    });

    // Record values restored only for surviving record
    expect(updatedBatches).toHaveLength(1);
    expect(updatedBatches[0]).toEqual([
      {
        id: rec1Id,
        fields: {
          [restoredPriceId]: 42,
          [restoredNoteId]: 'ok',
        },
      },
    ]);

    // Table A: fields restored with columnMeta and deferred notNull constraint re-applied
    const finalTableA = tableRepo.tables.find((t) => t.id().toString() === tableAId)!;
    const restoredNote = finalTableA
      .getField((f) => f.id().toString() === restoredNoteId)
      ._unsafeUnwrap();
    expect(restoredNote.notNull().toBoolean()).toBe(true);
    const viewAMeta = finalTableA.views()[0]!.columnMeta()._unsafeUnwrap().toDto();
    expect(viewAMeta[restoredNoteId]).toEqual({ order: 0.75, hidden: true, width: 220 });
    expect(viewAMeta[restoredPriceId]).toEqual({ order: 0.5, width: 160 });

    // Table A: direct & transitive formulas recovered; partially broken formula stays errored
    expect(
      finalTableA
        .getField((f) => f.id().toString() === survivingFormula1Id)
        ._unsafeUnwrap()
        .hasError()
        .isError()
    ).toBe(false);
    expect(
      finalTableA
        .getField((f) => f.id().toString() === survivingFormula2Id)
        ._unsafeUnwrap()
        .hasError()
        .isError()
    ).toBe(false);
    expect(
      finalTableA
        .getField((f) => f.id().toString() === partiallyBrokenFormulaId)
        ._unsafeUnwrap()
        .hasError()
        .isError()
    ).toBe(true);

    // Table B: cross-table lookup and valid filtered link recovered; filtered link referencing a still-missing field stays errored
    const finalTableB = tableRepo.tables.find((t) => t.id().toString() === tableBId)!;
    expect(
      finalTableB
        .getField((f) => f.id().toString() === lookupPriceOnBId)
        ._unsafeUnwrap()
        .hasError()
        .isError()
    ).toBe(false);
    expect(
      finalTableB
        .getField((f) => f.id().toString() === filteredLinkRecoveredOnBId)
        ._unsafeUnwrap()
        .hasError()
        .isError()
    ).toBe(false);
    expect(
      finalTableB
        .getField((f) => f.id().toString() === filteredLinkMissingFieldOnBId)
        ._unsafeUnwrap()
        .hasError()
        .isError()
    ).toBe(true);

    // Trash row deleted with exact snapshot generation and idsOnly used for record existence lookup
    expect(deletedTrashCalls).toEqual([
      { tableId: tableAId, trashId: 'oprRestore0000001', expectedGeneration: generation },
    ]);
    expect(findOptionsCalls.every((opt) => (opt as { idsOnly?: boolean })?.idsOnly === true)).toBe(
      true
    );
  });

  it('restores lookup (without isLookup), rollup, and legacy flat conditionalRollup through real CreateFieldsHandler', async () => {
    const baseId = `bse${'d'.repeat(16)}`;
    const hostTableId = `tbl${'d'.repeat(16)}`;
    const foreignTableId = `tbl${'e'.repeat(16)}`;
    const hostPrimaryId = `fld${'1'.repeat(16)}`;
    const linkFieldId = `fld${'2'.repeat(16)}`;
    const foreignPrimaryId = `fld${'3'.repeat(16)}`;
    const foreignAmountId = `fld${'4'.repeat(16)}`;
    const foreignStatusId = `fld${'5'.repeat(16)}`;
    const restoredLookupId = `fld${'6'.repeat(16)}`;
    const restoredRollupId = `fld${'7'.repeat(16)}`;
    const restoredCondRollupId = `fld${'8'.repeat(16)}`;

    const tableRepo = new InMemoryTableRepo();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepo,
      new NoopSchemaRepo(),
      new NoopEventBus(),
      new InlineUnitOfWork()
    );
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepo);
    const createFieldsHandler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      foreignTableLoaderService,
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(
        new DefaultTableMapper(),
        {} as unknown as ITableRecordQueryRepository
      ),
      createFieldOperationPluginRunner()
    );

    const foreignBuilder = Table.builder()
      .withId(TableId.create(foreignTableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Foreign')._unsafeUnwrap());
    foreignBuilder
      .field()
      .singleLineText()
      .withId(FieldId.create(foreignPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    foreignBuilder
      .field()
      .number()
      .withId(FieldId.create(foreignAmountId)._unsafeUnwrap())
      .withName(FieldName.create('Amount')._unsafeUnwrap())
      .done();
    foreignBuilder
      .field()
      .singleLineText()
      .withId(FieldId.create(foreignStatusId)._unsafeUnwrap())
      .withName(FieldName.create('Status')._unsafeUnwrap())
      .done();
    foreignBuilder.view().defaultGrid().done();
    const foreignTable = foreignBuilder.build()._unsafeUnwrap();

    const hostPrimary = SingleLineTextField.create({
      id: FieldId.create(hostPrimaryId)._unsafeUnwrap(),
      name: FieldName.create('Host')._unsafeUnwrap(),
    })._unsafeUnwrap();
    hostPrimary
      .setDbFieldName(DbFieldName.rehydrate('host_primary')._unsafeUnwrap())
      ._unsafeUnwrap();
    const linkField = LinkField.create({
      id: FieldId.create(linkFieldId)._unsafeUnwrap(),
      name: FieldName.create('Foreign Link')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId,
        lookupFieldId: foreignPrimaryId,
        isOneWay: true,
        fkHostTableName: 'host_table',
        selfKeyName: '__id',
        foreignKeyName: '__fk_foreign',
      })._unsafeUnwrap(),
    })._unsafeUnwrap();
    linkField.setDbFieldName(DbFieldName.rehydrate('foreign_link')._unsafeUnwrap())._unsafeUnwrap();

    const hostTable = Table.rehydrate({
      id: TableId.create(hostTableId)._unsafeUnwrap(),
      baseId: BaseId.create(baseId)._unsafeUnwrap(),
      name: TableName.create('Host')._unsafeUnwrap(),
      fields: [hostPrimary, linkField],
      views: [],
      primaryFieldId: FieldId.create(hostPrimaryId)._unsafeUnwrap(),
    })._unsafeUnwrap();

    tableRepo.tables.push(hostTable, foreignTable);

    const trashSnapshot: FieldTrashSnapshot = {
      trashId: 'oprRestoreComp001',
      tableId: hostTableId,
      generation: 'gen-comp',
      fields: [
        // Backwards-compat lookup snapshot with isLookup omitted
        {
          id: restoredLookupId,
          name: 'Looked Up Title',
          type: 'singleLineText',
          dbFieldName: 'looked_up_title',
          lookupOptions: {
            linkFieldId,
            foreignTableId,
            lookupFieldId: foreignPrimaryId,
          },
          options: {},
        },
        // Rollup snapshot carrying config
        {
          id: restoredRollupId,
          name: 'Total Amount',
          type: 'rollup',
          dbFieldName: 'total_amount',
          options: { expression: 'sum({values})' },
          config: {
            linkFieldId,
            foreignTableId,
            lookupFieldId: foreignAmountId,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
        // Legacy flat conditionalRollup with lone cellValueType and omitted isMultipleCellValue
        {
          id: restoredCondRollupId,
          name: 'Active Amount',
          type: 'conditionalRollup',
          dbFieldName: 'active_amount',
          options: {
            expression: 'sum({values})',
            foreignTableId,
            lookupFieldId: foreignAmountId,
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: foreignStatusId, operator: 'is', value: 'active' }],
            },
          },
          cellValueType: 'number',
        },
      ],
      records: [],
    };

    const service = new RestoreFieldStreamApplicationService(
      new TableQueryService(tableRepo),
      {
        execute: async (ctx: IExecutionContext, cmd: unknown) =>
          cmd instanceof CreateFieldsCommand
            ? createFieldsHandler.handle(ctx, cmd)
            : err(domainError.unexpected({ message: 'Unexpected command' })),
      } as unknown as ICommandBus,
      {
        getFieldTrash: async () => ok(trashSnapshot),
        deleteFieldTrash: async () => ok(undefined),
      },
      {
        find: async () => ok({ records: [], total: 0 }),
      } as unknown as ITableRecordQueryRepository,
      {
        updateManyStream: async () => ok({ totalUpdated: 0, updatedRecords: [] }),
      } as unknown as ITableRecordRepository,
      new InlineUnitOfWork(),
      tableRepo,
      tableUpdateFlow,
      foreignTableLoaderService
    );

    const events = await collectEvents(
      service.createStream(
        createContext(),
        RestoreFieldStreamCommand.create({
          tableId: hostTableId,
          trashId: 'oprRestoreComp001',
        })._unsafeUnwrap()
      )
    );

    expect(events.find((e) => e.id === 'error')).toBeUndefined();
    expect(events.at(-1)).toEqual({ id: 'done', totalCount: 0, updatedCount: 0 });

    const finalHost = tableRepo.tables.find((t) => t.id().toString() === hostTableId)!;
    const restoredLookup = finalHost
      .getField((f) => f.id().toString() === restoredLookupId)
      ._unsafeUnwrap();
    expect(restoredLookup).toBeInstanceOf(LookupField);
    expect(
      finalHost
        .getField((f) => f.id().toString() === restoredRollupId)
        ._unsafeUnwrap()
        .type()
        .toString()
    ).toBe('rollup');
    expect(
      finalHost
        .getField((f) => f.id().toString() === restoredCondRollupId)
        ._unsafeUnwrap()
        .type()
        .toString()
    ).toBe('conditionalRollup');
  });

  it('rejects notNull and unique violations before creating fields, leaving table and trash clean', async () => {
    const baseId = `bse${'f'.repeat(16)}`;
    const tableId = `tbl${'f'.repeat(16)}`;
    const primaryId = `fld${'1'.repeat(16)}`;
    const notNullFieldId = `fld${'2'.repeat(16)}`;
    const uniqueFieldId = `fld${'3'.repeat(16)}`;
    const rec1Id = `rec${'1'.repeat(16)}`;
    const rec2Id = `rec${'2'.repeat(16)}`;

    const runCase = async (params: {
      trashFields: ReadonlyArray<unknown>;
      trashRecords: ReadonlyArray<{ id: string; fields: Record<string, unknown> }>;
      totalRows: number;
      existingIds: ReadonlyArray<string>;
    }) => {
      const tableRepo = new InMemoryTableRepo();
      const builder = Table.builder()
        .withId(TableId.create(tableId)._unsafeUnwrap())
        .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
        .withName(TableName.create('Constrained')._unsafeUnwrap());
      builder
        .field()
        .singleLineText()
        .withId(FieldId.create(primaryId)._unsafeUnwrap())
        .withName(FieldName.create('Name')._unsafeUnwrap())
        .primary()
        .done();
      builder.view().defaultGrid().done();
      tableRepo.tables.push(builder.build()._unsafeUnwrap());

      const tableUpdateFlow = new TableUpdateFlow(
        tableRepo,
        new NoopSchemaRepo(),
        new NoopEventBus(),
        new InlineUnitOfWork()
      );
      const foreignTableLoaderService = new ForeignTableLoaderService(tableRepo);
      const createFieldsHandler = new CreateFieldsHandler(
        tableUpdateFlow,
        new FieldCreationSideEffectService(tableUpdateFlow),
        foreignTableLoaderService,
        { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
        new FieldUndoRedoSnapshotService(
          new DefaultTableMapper(),
          {} as unknown as ITableRecordQueryRepository
        ),
        createFieldOperationPluginRunner()
      );
      let deletedTrash = false;
      const service = new RestoreFieldStreamApplicationService(
        new TableQueryService(tableRepo),
        {
          execute: async (ctx: IExecutionContext, cmd: unknown) =>
            cmd instanceof CreateFieldsCommand
              ? createFieldsHandler.handle(ctx, cmd)
              : err(domainError.unexpected({ message: 'Unexpected command' })),
        } as unknown as ICommandBus,
        {
          getFieldTrash: async () =>
            ok({
              trashId: 'oprConstraint0001',
              tableId,
              generation: 'gen-1',
              fields: params.trashFields,
              records: params.trashRecords,
            }),
          deleteFieldTrash: async () => {
            deletedTrash = true;
            return ok(undefined);
          },
        },
        {
          find: async () =>
            ok({
              records: params.existingIds.map((id) => ({ id, fields: {}, version: 1 })),
              total: params.totalRows,
            }),
        } as unknown as ITableRecordQueryRepository,
        {
          updateManyStream: async () => ok({ totalUpdated: 0, updatedRecords: [] }),
        } as unknown as ITableRecordRepository,
        new InlineUnitOfWork(),
        tableRepo,
        tableUpdateFlow,
        foreignTableLoaderService
      );

      const events = await collectEvents(
        service.createStream(
          createContext(),
          RestoreFieldStreamCommand.create({
            tableId,
            trashId: 'oprConstraint0001',
          })._unsafeUnwrap()
        )
      );
      return { events, table: tableRepo.tables[0]!, deletedTrash };
    };

    // 1. notNull with an empty post-delete row (2 surviving rows, only 1 in snapshot)
    const notNullResult = await runCase({
      trashFields: [
        {
          id: notNullFieldId,
          name: 'Required Col',
          type: 'singleLineText',
          dbFieldName: 'req_col',
          notNull: true,
        },
      ],
      trashRecords: [{ id: rec1Id, fields: { [notNullFieldId]: 'filled' } }],
      totalRows: 2,
      existingIds: [rec1Id],
    });
    expect(notNullResult.events.at(-1)).toMatchObject({
      id: 'error',
      code: 'validation.field.required_existing_values',
    });
    expect(notNullResult.table.getFields()).toHaveLength(1);
    expect(notNullResult.deletedTrash).toBe(false);

    // 2. unique with duplicate values across surviving rows
    const uniqueResult = await runCase({
      trashFields: [
        {
          id: uniqueFieldId,
          name: 'Unique Col',
          type: 'singleLineText',
          dbFieldName: 'uniq_col',
          unique: true,
        },
      ],
      trashRecords: [
        { id: rec1Id, fields: { [uniqueFieldId]: 'dup' } },
        { id: rec2Id, fields: { [uniqueFieldId]: 'dup' } },
      ],
      totalRows: 2,
      existingIds: [rec1Id, rec2Id],
    });
    expect(uniqueResult.events.at(-1)).toMatchObject({
      id: 'error',
      code: 'validation.field.unique_existing_values',
    });
    expect(uniqueResult.table.getFields()).toHaveLength(1);
    expect(uniqueResult.deletedTrash).toBe(false);
  });

  it('compensates host and reciprocal link fields and publishes deletions after a deferred constraint fails', async () => {
    const baseId = `bse${'g'.repeat(16)}`;
    const tableId = `tbl${'g'.repeat(16)}`;
    const primaryId = `fld${'1'.repeat(16)}`;
    const notNullFieldId = `fld${'2'.repeat(16)}`;
    const rec1Id = `rec${'1'.repeat(16)}`;
    const foreignId = `tbl${'f'.repeat(16)}`;
    const linkId = `fld${'3'.repeat(16)}`;
    const symmetricId = `fld${'4'.repeat(16)}`;
    const foreignPrimaryId = `fld${'5'.repeat(16)}`;

    const tableRepo = new InMemoryTableRepo();
    const builder = Table.builder()
      .withId(TableId.create(tableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Race')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(FieldId.create(primaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();
    tableRepo.tables.push(builder.build()._unsafeUnwrap());
    const foreign = Table.builder()
      .withId(TableId.create(foreignId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Foreign')._unsafeUnwrap());
    foreign
      .field()
      .singleLineText()
      .withId(FieldId.create(foreignPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    foreign.view().defaultGrid().done();
    tableRepo.tables.push(foreign.build()._unsafeUnwrap());

    const failingOnConstraintSchemaRepo: ITableSchemaRepository = {
      ensureActorColumns: async () => ok(undefined),
      insert: async () => ok(undefined),
      insertMany: async () => ok(undefined),
      update: async (_ctx, table) => {
        const required = table.getField((field) => field.id().toString() === notNullFieldId);
        if (required.isOk() && required.value.notNull().toBoolean()) {
          return err(
            domainError.validation({
              code: 'validation.field.required_existing_values',
              message: 'Concurrent empty row added',
            })
          );
        }
        return ok(table);
      },
      delete: async () => ok(undefined),
    };

    const published: IDomainEvent[] = [];
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepo,
      failingOnConstraintSchemaRepo,
      {
        publish: async () => ok(undefined),
        publishMany: async (_ctx, events) => {
          published.push(...events);
          return ok(undefined);
        },
      },
      new InlineUnitOfWork()
    );
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepo);
    const createFieldsHandler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      foreignTableLoaderService,
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(
        new DefaultTableMapper(),
        {} as unknown as ITableRecordQueryRepository
      ),
      createFieldOperationPluginRunner()
    );
    let deletedTrash = false;
    const service = new RestoreFieldStreamApplicationService(
      new TableQueryService(tableRepo),
      {
        execute: async (ctx: IExecutionContext, cmd: unknown) =>
          cmd instanceof CreateFieldsCommand
            ? createFieldsHandler.handle(ctx, cmd)
            : err(domainError.unexpected({ message: 'Unexpected command' })),
      } as unknown as ICommandBus,
      {
        getFieldTrash: async () =>
          ok({
            trashId: 'oprRace0000000001',
            tableId,
            generation: 'gen-race',
            fields: [
              {
                id: linkId,
                type: 'link',
                name: 'Related',
                options: {
                  relationship: 'manyOne',
                  foreignTableId: foreignId,
                  lookupFieldId: foreignPrimaryId,
                  symmetricFieldId: symmetricId,
                },
              },
              {
                id: notNullFieldId,
                name: 'Required Col',
                type: 'singleLineText',
                dbFieldName: 'req_col',
                notNull: true,
              },
            ],
            records: [{ id: rec1Id, fields: { [notNullFieldId]: 'ok' } }],
          }),
        deleteFieldTrash: async () => {
          deletedTrash = true;
          return ok(undefined);
        },
      },
      {
        find: async () => ok({ records: [{ id: rec1Id, fields: {}, version: 1 }], total: 1 }),
      } as unknown as ITableRecordQueryRepository,
      {
        updateManyStream: async () => ok({ totalUpdated: 1, updatedRecords: [] }),
      } as unknown as ITableRecordRepository,
      new InlineUnitOfWork(),
      tableRepo,
      tableUpdateFlow,
      foreignTableLoaderService
    );

    const events = await collectEvents(
      service.createStream(
        createContext(),
        RestoreFieldStreamCommand.create({ tableId, trashId: 'oprRace0000000001' })._unsafeUnwrap()
      )
    );

    expect(events.at(-1)).toMatchObject({
      id: 'error',
      code: 'validation.field.required_existing_values',
    });
    expect(tableRepo.tables[0]!.getFields().map((field) => field.id().toString())).toEqual([
      primaryId,
    ]);
    expect(tableRepo.tables[1]!.getFields().map((field) => field.id().toString())).toEqual([
      foreignPrimaryId,
    ]);
    expect(
      published
        .filter((event) => event instanceof FieldDeleted)
        .map((event) => event.fieldId.toString())
        .sort()
    ).toEqual([notNullFieldId, linkId, symmetricId].sort());
    expect(deletedTrash).toBe(false);
  });

  it('blocks field restore when direct authority matrix plugin denies field creation', async () => {
    const baseId = `bse${'h'.repeat(16)}`;
    const tableId = `tbl${'h'.repeat(16)}`;
    const primaryId = `fld${'1'.repeat(16)}`;
    const fieldId = `fld${'2'.repeat(16)}`;

    const tableRepo = new InMemoryTableRepo();
    const builder = Table.builder()
      .withId(TableId.create(tableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Authz')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(FieldId.create(primaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();
    tableRepo.tables.push(builder.build()._unsafeUnwrap());

    const tableUpdateFlow = new TableUpdateFlow(
      tableRepo,
      new NoopSchemaRepo(),
      new NoopEventBus(),
      new InlineUnitOfWork()
    );
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepo);
    const denyAuthorityPlugin: IFieldOperationPlugin<boolean> = {
      name: 'eeAuthorityMatrixFieldOperationAuthz',
      supports: (op) => op === FieldOperationKind.create,
      prepare: () => ok(false),
      guard: (ctx, allowed) =>
        ctx.target.kind === FieldOperationTargetKind.direct && !allowed
          ? err(
              domainError.forbidden({
                code: 'authority_matrix.field_operation_forbidden',
                message: 'You do not have permission to modify columns in this table.',
              })
            )
          : ok(undefined),
    };
    const createFieldsHandler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      foreignTableLoaderService,
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(
        new DefaultTableMapper(),
        {} as unknown as ITableRecordQueryRepository
      ),
      createFieldOperationPluginRunner([denyAuthorityPlugin])
    );

    let deletedTrash = false;
    const service = new RestoreFieldStreamApplicationService(
      new TableQueryService(tableRepo),
      {
        execute: async (ctx: IExecutionContext, cmd: unknown) =>
          cmd instanceof CreateFieldsCommand
            ? createFieldsHandler.handle(ctx, cmd)
            : err(domainError.unexpected({ message: 'Unexpected command' })),
      } as unknown as ICommandBus,
      {
        getFieldTrash: async () =>
          ok({
            trashId: 'oprAuthz000000001',
            tableId,
            generation: 'gen-authz',
            fields: [{ id: fieldId, name: 'Blocked', type: 'singleLineText' }],
            records: [],
          }),
        deleteFieldTrash: async () => {
          deletedTrash = true;
          return ok(undefined);
        },
      },
      {
        find: async () => ok({ records: [], total: 0 }),
      } as unknown as ITableRecordQueryRepository,
      {
        updateManyStream: async () => ok({ totalUpdated: 0, updatedRecords: [] }),
      } as unknown as ITableRecordRepository,
      new InlineUnitOfWork(),
      tableRepo,
      tableUpdateFlow,
      foreignTableLoaderService
    );

    const events = await collectEvents(
      service.createStream(
        createContext(),
        RestoreFieldStreamCommand.create({ tableId, trashId: 'oprAuthz000000001' })._unsafeUnwrap()
      )
    );

    expect(events.at(-1)).toMatchObject({
      id: 'error',
      code: 'authority_matrix.field_operation_forbidden',
    });
    expect(tableRepo.tables[0]!.getField((f) => f.id().toString() === fieldId).isErr()).toBe(true);
    expect(deletedTrash).toBe(false);
  });
});
