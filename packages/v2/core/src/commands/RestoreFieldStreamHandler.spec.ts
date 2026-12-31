import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type {
  UndoRedoStackEntryInput,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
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
import type { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { ICommandBus } from '../ports/CommandBus';
import type { IDomainWriteTransaction } from '../ports/DomainWriteTransaction';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import {
  FieldOperationKind,
  FieldOperationTargetKind,
  type IFieldOperationPlugin,
} from '../ports/FieldOperationPlugin';
import type {
  FieldTrashIdentity,
  FieldTrashRecordSnapshot,
  FieldTrashSnapshot,
  IFieldTrashRepository,
} from '../ports/FieldTrashRepository';
import { loadedFieldTrashValues } from '../ports/FieldTrashRepository';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { ITableRecordQueryRepository } from '../ports/TableRecordQueryRepository';
import type { ITableRecordRepository } from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import type { ITableSchemaCoordination } from '../ports/TableSchemaCoordination';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import { composeUndoRedoCommands } from '../ports/UndoRedoStore';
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
import { UpdateRecordsCommand } from './UpdateRecordsCommand';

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

  it.each(['rollup', 'conditionalRollup'])(
    'keeps the outer lookup when the archived source type is %s (T16524)',
    (type) => {
      const lookupOptions = {
        linkFieldId: 'fldLink0000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldTotal000000000',
      };
      const options = { expression: 'sum({values})' };
      const restored = toRestoreFieldCreateInput({
        id: 'fldLookupTotal0000',
        name: 'Totals',
        type,
        isLookup: true,
        lookupOptions,
        options,
        isMultipleCellValue: true,
      })._unsafeUnwrap();

      expect(restored).toMatchObject({
        type: 'lookup',
        options: lookupOptions,
        innerOptions: options,
        isMultipleCellValue: true,
      });
    }
  );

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

  it.each(['rollup', 'conditionalRollup'])(
    'restores a lookup over a %s as a lookup, not as the field it shows',
    (type) => {
      const condition = {
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus00000000', operator: 'is', value: 'paid' }],
        },
      };
      // A stored lookup has the type, options and config of the field it shows.
      const stored = {
        id: 'fldLookupTotal0000',
        name: 'Totals',
        type,
        isLookup: true,
        dbFieldName: 'fld_totals',
        options: { expression: 'sum({values})' },
        config: {
          linkFieldId: 'fldOther000000000',
          foreignTableId: 'tblOther0000000000',
          lookupFieldId: 'fldAmount00000000',
        },
        cellValueType: 'number',
        isMultipleCellValue: true,
      };
      const common = { id: stored.id, name: stored.name, dbFieldName: stored.dbFieldName };

      expect(
        toRestoreFieldCreateInput({
          ...stored,
          lookupOptions: {
            linkFieldId: 'fldLink0000000000',
            foreignTableId: 'tblForeign00000000',
            lookupFieldId: 'fldTotal000000000',
          },
        })._unsafeUnwrap()
      ).toEqual({
        ...common,
        type: 'lookup',
        options: {
          linkFieldId: 'fldLink0000000000',
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldTotal000000000',
        },
        innerOptions: { expression: 'sum({values})' },
        isMultipleCellValue: true,
      });
      expect(
        toRestoreFieldCreateInput({
          ...stored,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: 'tblForeign00000000',
            lookupFieldId: 'fldTotal000000000',
            ...condition,
          },
        })._unsafeUnwrap()
      ).toEqual({
        ...common,
        type: 'conditionalLookup',
        options: {
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldTotal000000000',
          condition,
        },
        innerOptions: { expression: 'sum({values})' },
        isMultipleCellValue: true,
      });
    }
  );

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

  it('extracts deferred constraints, column metadata and external references', () => {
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

const inlineBatch: Pick<IDomainWriteTransaction, 'withBatchTransaction'> = {
  withBatchTransaction: (context, work) => work(context),
};

const noUndoHistory: Pick<UndoRedoStackService, 'appendEntry'> = {
  appendEntry: async () => ok(undefined),
};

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
      snapshot: 'stored snapshot',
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
      getFieldTrashSnapshotText: async () => ok(trashSnapshot.snapshot),
      deleteFieldTrash: async () => ok(undefined),
      getFieldTrashRecordValues: async () => ok(loadedFieldTrashValues([])),
      getFieldTrashLaterDeletes: async () => ok(new Map()),
      getFieldTrashRestoredFields: async () => ok(new Map()),
      markFieldTrashFieldRestored: async () => ok(undefined),
      checkFieldTrashRecordValues: async () => ok(undefined),
      noteDeletedFields: async () => ok(undefined),
      deleteFieldTrashIfCurrent: async (
        _ctx,
        { tableId: tid, trashId, generation: expectedGeneration }
      ) => {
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
          expect(cmd.linkStorageMode).toBe('trustedRehydrate');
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
      foreignTableLoaderService,
      inlineBatch,
      noUndoHistory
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
      snapshot: 'stored snapshot',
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
        checkFieldTrashRecordValues: async () => ok(undefined),
        getFieldTrash: async () => ok(trashSnapshot),
        getFieldTrashSnapshotText: async () => ok(trashSnapshot.snapshot),
        getFieldTrashRecordValues: async () => ok(loadedFieldTrashValues([])),
        getFieldTrashLaterDeletes: async () => ok(new Map()),
        getFieldTrashRestoredFields: async () => ok(new Map()),
        markFieldTrashFieldRestored: async () => ok(undefined),
        noteDeletedFields: async () => ok(undefined),
        deleteFieldTrashIfCurrent: async () => ok(undefined),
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
      foreignTableLoaderService,
      inlineBatch,
      noUndoHistory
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
          checkFieldTrashRecordValues: async () => ok(undefined),
          getFieldTrashSnapshotText: async () => ok('stored snapshot'),
          getFieldTrash: async () =>
            ok({
              trashId: 'oprConstraint0001',
              tableId,
              generation: 'gen-1',
              snapshot: 'stored snapshot',
              fields: params.trashFields,
              records: params.trashRecords,
            }),
          deleteFieldTrash: async () => ok(undefined),
          getFieldTrashRecordValues: async () => ok(loadedFieldTrashValues([])),
          getFieldTrashLaterDeletes: async () => ok(new Map()),
          getFieldTrashRestoredFields: async () => ok(new Map()),
          markFieldTrashFieldRestored: async () => ok(undefined),
          noteDeletedFields: async () => ok(undefined),
          deleteFieldTrashIfCurrent: async () => {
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
        foreignTableLoaderService,
        inlineBatch,
        noUndoHistory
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

  it.each([
    ['value write', 'restore.write_failed'],
    ['deferred constraint', 'validation.field.required_existing_values'],
    ['dependent reference restore', 'restore.reference_read_failed'],
  ])(
    'compensates host and reciprocal link fields after a failed %s',
    async (failure, expectedCode) => {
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
          if (
            failure === 'deferred constraint' &&
            required.isOk() &&
            required.value.notNull().toBoolean()
          ) {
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
      // Only the dependent-reference scan uses this repository. The real field creation,
      // deferred constraints and compensation continue using the same in-memory tables.
      const referenceRepo = new InMemoryTableRepo();
      referenceRepo.tables = tableRepo.tables;
      let generation = 'gen-race';
      if (failure === 'dependent reference restore') {
        vi.spyOn(referenceRepo, 'find').mockImplementationOnce(async () => {
          generation = 'replacement';
          return err(
            domainError.infrastructure({ code: expectedCode, message: 'Reference scan failed' })
          );
        });
      }
      const service = new RestoreFieldStreamApplicationService(
        new TableQueryService(tableRepo),
        {
          execute: async (ctx: IExecutionContext, cmd: unknown) =>
            cmd instanceof CreateFieldsCommand
              ? createFieldsHandler.handle(ctx, cmd)
              : err(domainError.unexpected({ message: 'Unexpected command' })),
        } as unknown as ICommandBus,
        {
          checkFieldTrashRecordValues: async () => ok(undefined),
          getFieldTrashSnapshotText: async () => ok('stored snapshot'),
          getFieldTrash: async () =>
            ok({
              trashId: 'oprRace0000000001',
              tableId,
              generation,
              snapshot: 'stored snapshot',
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
          deleteFieldTrash: async () => ok(undefined),
          getFieldTrashRecordValues: async () => ok(loadedFieldTrashValues([])),
          getFieldTrashLaterDeletes: async () => ok(new Map()),
          getFieldTrashRestoredFields: async () => ok(new Map()),
          markFieldTrashFieldRestored: async () => ok(undefined),
          noteDeletedFields: async () => ok(undefined),
          deleteFieldTrashIfCurrent: async (_context, identity) => {
            deletedTrash = identity.generation === generation;
            return ok(undefined);
          },
        },
        {
          find: async () => ok({ records: [{ id: rec1Id, fields: {}, version: 1 }], total: 1 }),
        } as unknown as ITableRecordQueryRepository,
        {
          updateManyStream: async () =>
            failure === 'value write'
              ? err(
                  domainError.unexpected({
                    code: 'restore.write_failed',
                    message: 'Value write failed',
                  })
                )
              : ok({ totalUpdated: 1, updatedRecords: [] }),
        } as unknown as ITableRecordRepository,
        new InlineUnitOfWork(),
        referenceRepo,
        tableUpdateFlow,
        foreignTableLoaderService,
        inlineBatch,
        noUndoHistory
      );

      const restore = () =>
        collectEvents(
          service.createStream(
            createContext(),
            RestoreFieldStreamCommand.create({
              tableId,
              trashId: 'oprRace0000000001',
            })._unsafeUnwrap()
          )
        );
      const events = await restore();

      expect(events.at(-1)).toMatchObject({
        id: 'error',
        code: expectedCode,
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
      if (failure === 'dependent reference restore') {
        expect(generation).toBe('replacement');
        expect((await restore()).at(-1)).toMatchObject({ id: 'done' });
        expect(deletedTrash).toBe(true);
      }
    }
  );

  it.each(['text', 'lookup', 'reciprocal'])('blocks a denied %s restore', async (kind) => {
    const baseId = `bse${'h'.repeat(16)}`;
    const tableId = `tbl${'h'.repeat(16)}`;
    const primaryId = `fld${'1'.repeat(16)}`;
    const fieldId = `fld${'2'.repeat(16)}`;
    const linkId = `fld${'3'.repeat(16)}`;
    const symmetricId = `fld${'4'.repeat(16)}`;
    const blocked = { id: fieldId, name: 'Blocked', type: 'singleLineText' };
    const fields =
      kind === 'text'
        ? [blocked]
        : [
            {
              ...blocked,
              isLookup: true,
              lookupOptions: {
                linkFieldId: symmetricId,
                foreignTableId: tableId,
                lookupFieldId: primaryId,
              },
            },
            {
              id: linkId,
              name: 'Children',
              type: 'link',
              options: {
                relationship: 'manyMany',
                foreignTableId: tableId,
                lookupFieldId: primaryId,
                symmetricFieldId: symmetricId,
              },
            },
          ];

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
      prepare: (ctx) =>
        ok(
          ctx.kind === FieldOperationKind.create &&
            ctx.payload.candidateField?.id().toString() !==
              (kind === 'reciprocal' ? symmetricId : fieldId)
        ),
      guard: (ctx, allowed) =>
        ctx.target.kind ===
          (kind === 'reciprocal'
            ? FieldOperationTargetKind.sideEffect
            : FieldOperationTargetKind.direct) && !allowed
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
        checkFieldTrashRecordValues: async () => ok(undefined),
        getFieldTrashSnapshotText: async () => ok('stored snapshot'),
        getFieldTrash: async () =>
          ok({
            trashId: 'oprAuthz000000001',
            tableId,
            generation: 'gen-authz',
            snapshot: 'stored snapshot',
            fields,
            records: [],
          }),
        deleteFieldTrash: async () => ok(undefined),
        getFieldTrashRecordValues: async () => ok(loadedFieldTrashValues([])),
        getFieldTrashLaterDeletes: async () => ok(new Map()),
        getFieldTrashRestoredFields: async () => ok(new Map()),
        markFieldTrashFieldRestored: async () => ok(undefined),
        noteDeletedFields: async () => ok(undefined),
        deleteFieldTrashIfCurrent: async () => {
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
      foreignTableLoaderService,
      inlineBatch,
      noUndoHistory
    );

    const events = await collectEvents(
      service.createStream(
        createContext(),
        RestoreFieldStreamCommand.create({
          tableId,
          trashId: 'oprAuthz000000001',
        })._unsafeUnwrap()
      )
    );

    expect(events.at(-1)).toMatchObject({
      id: 'error',
      code: 'authority_matrix.field_operation_forbidden',
    });
    expect(tableRepo.tables[0]!.getFields().map((field) => field.id().toString())).toEqual([
      primaryId,
    ]);
    expect(deletedTrash).toBe(false);
  });
});

describe('RestoreFieldStreamApplicationService trash snapshot fence', () => {
  const baseId = BaseId.create(`bse${'r'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'r'.repeat(16)}`)._unsafeUnwrap();
  const restoredFieldId = `fld${'r'.repeat(16)}`;
  const trashId = 'optrhRestoreRace01';
  const recordId = `rec${'r'.repeat(16)}`;
  const restoredFieldSnapshot = {
    id: restoredFieldId,
    name: 'Restored',
    type: 'singleLineText',
    dbFieldName: 'fld_restored',
  };
  const readSnapshot = JSON.stringify({
    fields: [restoredFieldSnapshot],
    records: [],
  });
  const redoSnapshot = JSON.stringify({
    fields: [restoredFieldSnapshot],
    records: [],
    replayOperationId: 'opredoRestoreRace01',
  });

  const createContext = (): IExecutionContext => ({
    actorId: ActorId.create('system')._unsafeUnwrap(),
  });

  const buildTableWithFields = (fieldIds: ReadonlyArray<string>, autoNumberId?: string): Table => {
    const builder = Table.builder()
      .withId(tableId)
      .withBaseId(baseId)
      .withName(TableName.create('Restore Field')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    for (const [index, fieldId] of fieldIds.entries()) {
      builder
        .field()
        .singleLineText()
        .withId(FieldId.create(fieldId)._unsafeUnwrap())
        .withName(
          FieldName.create(
            fieldId === restoredFieldId ? 'Restored' : `Field ${index}`
          )._unsafeUnwrap()
        )
        .done();
    }
    if (autoNumberId) {
      builder
        .field()
        .autoNumber()
        .withId(FieldId.create(autoNumberId)._unsafeUnwrap())
        .withName(FieldName.create('Sequence')._unsafeUnwrap())
        .done();
    }
    builder.view().defaultGrid().done();
    return builder.build()._unsafeUnwrap();
  };

  const undoEntry: UndoRedoStackEntryInput = {
    undoCommand: composeUndoRedoCommands([]),
    redoCommand: composeUndoRedoCommands([]),
  };

  const createHarness = (input: {
    records?: ReadonlyArray<{ id: string; fields: Record<string, unknown> }>;
    replaceGenerationOnFieldWrite?: string;
    replaceSnapshotOnRead?: { readIndex: number; snapshot: string };
    consumeOnRead?: number;
    acquireError?: DomainError;
    consumeError?: DomainError;
    undoHistoryError?: DomainError;
    resumeFields?: FieldTrashSnapshot['resumeFields'];
    storedFields?: Record<string, unknown>;
    liveFieldIds?: ReadonlyArray<string>;
    liveAutoNumberId?: string;
    trashFields?: ReadonlyArray<unknown>;
  }) => {
    let reads = 0;
    const order: string[] = [];
    const state = {
      exists: true,
      generation: 'g1',
      snapshot: readSnapshot,
    };
    const consumed: FieldTrashIdentity[] = [];
    const readRow = (): Result<string, DomainError> => {
      const readIndex = reads;
      reads += 1;
      if (input.replaceSnapshotOnRead?.readIndex === readIndex) {
        state.snapshot = input.replaceSnapshotOnRead.snapshot;
      }
      if (input.consumeOnRead === readIndex) {
        state.exists = false;
      }
      return state.exists
        ? ok(state.snapshot)
        : err(
            domainError.notFound({
              message: 'The field trash was consumed',
              code: 'restore_field_stream.trash_not_found',
            })
          );
    };
    const fieldTrashRepository = {
      getFieldTrash: vi.fn(async () =>
        readRow().map((snapshot): FieldTrashSnapshot => ({
          trashId,
          tableId: tableId.toString(),
          snapshot,
          resumeFields: input.resumeFields,
          generation: state.generation,
          fields: input.trashFields ?? [restoredFieldSnapshot],
          records: input.records ?? [],
        }))
      ),
      getFieldTrashSnapshotText: vi.fn(async () => readRow()),
      getFieldTrashRecordValues: async () => ok(loadedFieldTrashValues([])),
      getFieldTrashLaterDeletes: async () => ok(new Map()),
      getFieldTrashRestoredFields: async () => ok(new Map()),
      markFieldTrashFieldRestored: async () => ok(undefined),
      noteDeletedFields: async () => ok(undefined),
      deleteFieldTrashIfCurrent: vi.fn(
        async (_context: IExecutionContext, identity: FieldTrashIdentity) => {
          order.push('consume');
          if (input.consumeError) return err(input.consumeError);
          consumed.push(identity);
          if (state.exists && state.generation === identity.generation) {
            state.exists = false;
          }
          return ok(undefined);
        }
      ),
      deleteFieldTrash: vi.fn(async () => ok(undefined)),
    } as unknown as IFieldTrashRepository;

    const commandBus = {
      execute: vi.fn(async (_context: IExecutionContext, _command: unknown) => {
        if (_command instanceof UpdateRecordsCommand) {
          order.push('resume');
          return ok({ updatedCount: 1 });
        }
        order.push('fieldWrite');
        if (input.replaceGenerationOnFieldWrite) {
          state.generation = input.replaceGenerationOnFieldWrite;
        }
        return ok({
          table: buildTableWithFields([
            ...new Set([...(input.liveFieldIds ?? []), restoredFieldId]),
          ]),
          fields: [],
          events: [],
          undoEntry: (_command as CreateFieldsCommand).returnsUndoEntry ? undoEntry : undefined,
        });
      }),
    };
    const undoHistory = {
      appendEntry: vi.fn(async () => {
        order.push('undoEntry');
        return input.undoHistoryError ? err(input.undoHistoryError) : ok(undefined);
      }),
    };
    const tableRecordQueryRepository = {
      find: vi.fn(async () =>
        ok({ records: [{ id: recordId, fields: input.storedFields ?? {} }] })
      ),
    };
    const tableRecordRepository = {
      updateManyStream: vi.fn(
        async (
          _context: IExecutionContext,
          _table: Table,
          _batches: unknown,
          options?: { onBatchUpdated?: (progress: unknown) => void }
        ) => {
          options?.onBatchUpdated?.({ batchIndex: 0, updatedCount: 1, totalUpdated: 1 });
          return ok({ totalUpdated: 1, updatedRecords: [] });
        }
      ),
    };
    const unitOfWork = {
      withTransaction: vi.fn(
        async (
          context: IExecutionContext,
          work: (context: IExecutionContext) => Promise<unknown>
        ) => work(context)
      ),
    };

    const release = vi.fn(async () => {
      order.push('release');
    });
    const coordination = {
      acquire: vi.fn(async (_context: IExecutionContext, tableIds: ReadonlyArray<string>) => {
        if (input.acquireError) {
          return err(input.acquireError);
        }
        order.push('acquire');
        return ok({
          mode: 'exclusive' as const,
          tableIds: [...tableIds],
          release,
        });
      }),
    } as unknown as ITableSchemaCoordination;

    const service = new RestoreFieldStreamApplicationService(
      {
        getById: vi.fn(async () =>
          ok(buildTableWithFields(input.liveFieldIds ?? [], input.liveAutoNumberId))
        ),
      } as unknown as TableQueryService,
      commandBus as unknown as ICommandBus,
      fieldTrashRepository,
      tableRecordQueryRepository as unknown as ITableRecordQueryRepository,
      tableRecordRepository as unknown as ITableRecordRepository,
      unitOfWork as unknown as IUnitOfWork,
      new InMemoryTableRepo(),
      {} as TableUpdateFlow,
      {} as ForeignTableLoaderService,
      inlineBatch,
      undoHistory,
      coordination
    );

    return {
      service,
      commandBus,
      coordination,
      fieldTrashRepository,
      tableRecordQueryRepository,
      tableRecordRepository,
      undoHistory,
      order,
      release,
      consumed,
      state,
      reads: () => reads,
    };
  };

  const collect = async (stream: AsyncIterable<RestoreFieldStreamEvent>) => {
    const events: RestoreFieldStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }
    return events;
  };

  const createCommand = () =>
    RestoreFieldStreamCommand.create({
      tableId: tableId.toString(),
      trashId,
    })._unsafeUnwrap();

  it('T8719 keeps a same-payload replacement trash row after a v2 field restore', async () => {
    const harness = createHarness({
      records: [{ id: recordId, fields: { [restoredFieldId]: 'restored value' } }],
      replaceGenerationOnFieldWrite: 'g2',
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.at(-1)).toMatchObject({ id: 'done', totalCount: 1, updatedCount: 1 });
    expect(harness.consumed).toEqual([{ trashId, tableId: tableId.toString(), generation: 'g1' }]);
    expect(harness.state.exists).toBe(true);
    expect(harness.state.generation).toBe('g2');
    expect(harness.order).toEqual(['acquire', 'fieldWrite', 'consume', 'undoEntry', 'release']);
    expect(harness.undoHistory.appendEntry).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stackMode: 'normal' }),
      tableId,
      undoEntry
    );
  });

  it('records nothing to undo when the entry cannot leave the trash', async () => {
    const harness = createHarness({
      consumeError: domainError.unexpected({ message: 'not consumed' }),
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.at(-1)).toMatchObject({ id: 'error', phase: 'finalizing' });
    expect(harness.order).toEqual(['acquire', 'fieldWrite', 'consume', 'release']);
  });

  it('says so when a finished restore cannot be recorded for an undo', async () => {
    const harness = createHarness({
      records: [{ id: recordId, fields: { [restoredFieldId]: 'restored value' } }],
      undoHistoryError: domainError.unexpected({ message: 'not recorded' }),
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.at(-1)).toMatchObject({
      id: 'error',
      phase: 'finalizing',
      message: 'not recorded',
      updatedCount: 1,
    });
    expect(harness.state.exists).toBe(false);
  });

  it('T8719 rejects a v2 field restore whose trash snapshot changed before the field write', async () => {
    const harness = createHarness({
      replaceSnapshotOnRead: { readIndex: 1, snapshot: redoSnapshot },
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.find((event) => event.id === 'error')).toMatchObject({
      id: 'error',
      phase: 'preparing',
      code: 'conflict.restore_field_stream.trash_snapshot_changed',
    });
    expect(harness.commandBus.execute).not.toHaveBeenCalled();
    expect(harness.consumed).toEqual([]);
    expect(harness.order).toEqual(['acquire', 'release']);
  });

  it('T8719 rejects a v2 field restore whose trash row was consumed before the field write', async () => {
    const harness = createHarness({ consumeOnRead: 1 });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.find((event) => event.id === 'error')).toMatchObject({
      id: 'error',
      phase: 'preparing',
      code: 'restore_field_stream.trash_not_found',
    });
    expect(harness.commandBus.execute).not.toHaveBeenCalled();
    expect(harness.consumed).toEqual([]);
    expect(harness.order).toEqual(['acquire', 'release']);
  });

  it('T8719 consumes the v2 trash row only when it still has the generation the restore read', async () => {
    const harness = createHarness({
      records: [{ id: recordId, fields: { [restoredFieldId]: 'restored value' } }],
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.at(-1)).toMatchObject({ id: 'done' });
    // The second read checks the row again; the values are loaded once.
    expect(harness.reads()).toBe(2);
    expect(harness.fieldTrashRepository.getFieldTrash).toHaveBeenCalledTimes(1);
    expect(harness.consumed).toEqual([{ trashId, tableId: tableId.toString(), generation: 'g1' }]);
    expect(harness.state.exists).toBe(false);
    expect(harness.order).toEqual(['acquire', 'fieldWrite', 'consume', 'undoEntry', 'release']);
  });

  it('T8719 restores only the fields a partial undo left missing', async () => {
    const liveFieldId = `fld${'a'.repeat(16)}`;
    const liveFieldSnapshot = {
      id: liveFieldId,
      name: 'Live',
      type: 'singleLineText',
      dbFieldName: 'fld_live',
    };
    const harness = createHarness({
      liveFieldIds: [liveFieldId],
      trashFields: [liveFieldSnapshot, restoredFieldSnapshot],
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.at(-1)).toMatchObject({ id: 'done' });
    const fieldCreateCommand = harness.commandBus.execute.mock.calls[0]?.[1] as {
      fields: ReadonlyArray<{ id?: string }>;
    };
    expect(fieldCreateCommand.fields.map((field) => field.id)).toEqual([restoredFieldId]);
    expect(harness.consumed).toEqual([{ trashId, tableId: tableId.toString(), generation: 'g1' }]);
    expect(harness.order).toEqual(['acquire', 'fieldWrite', 'consume', 'undoEntry', 'release']);
  });

  it.each([
    ['pending', null, 'saved', false, true, true],
    ['equal', 'saved', 'saved', false, true, false],
    ['edited', 'user edit', 'saved', false, false, false],
    ['cleared', null, 'saved', true, false, false],
    ['date', new Date('2026-01-01T00:00:00Z'), '2026-01-01T00:00:00.000Z', false, true, false],
    ['user', { id: 'usr1', title: 'new' }, { id: 'usr1', title: 'old' }, false, true, false],
  ] as const)(
    'T8719 resumes a historical checkpoint with a %s cell',
    async (kind, current, saved, filled, success, writes) => {
      const harness = createHarness({
        liveFieldIds: [restoredFieldId],
        records: [{ id: recordId, fields: { [restoredFieldId]: saved } }],
        storedFields: { [restoredFieldId]: current },
        resumeFields: new Map([
          [restoredFieldId, { type: kind, filledRecordIds: new Set(filled ? [recordId] : []) }],
        ]),
      });
      const events = await collect(harness.service.createStream(createContext(), createCommand()));
      expect(events.at(-1)).toMatchObject(
        success
          ? { id: 'done' }
          : { id: 'error', message: expect.stringContaining('newer cell edits') }
      );
      expect(harness.order).toEqual([
        'acquire',
        ...(writes ? ['resume'] : []),
        ...(success ? ['consume'] : []),
        'release',
      ]);
      expect(harness.state.exists).toBe(!success);
    }
  );

  it('T16589 resumes editable cells without comparing or replaying computed checkpoints', async () => {
    const sequenceId = `fld${'s'.repeat(16)}`;
    const harness = createHarness({
      liveFieldIds: [restoredFieldId],
      liveAutoNumberId: sequenceId,
      trashFields: [restoredFieldSnapshot, { id: sequenceId, type: 'autoNumber' }],
      records: [{ id: recordId, fields: { [restoredFieldId]: 'saved', [sequenceId]: 4 } }],
      storedFields: { [sequenceId]: 8 },
      resumeFields: new Map([
        [restoredFieldId, { type: 'singleLineText', filledRecordIds: new Set<string>() }],
        [sequenceId, { type: 'autoNumber', filledRecordIds: new Set([recordId]) }],
      ]),
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.at(-1)).toEqual({ id: 'done', totalCount: 1, updatedCount: 1 });
    const resume = harness.commandBus.execute.mock.calls[0]?.[1] as UpdateRecordsCommand;
    expect(resume.records?.[0]?.fieldValues).toEqual(new Map([[restoredFieldId, 'saved']]));
    expect(harness.state.exists).toBe(false);
  });

  it('T8719 performs no v2 field write when the table lease is busy', async () => {
    const harness = createHarness({
      acquireError: domainError.conflict({
        message: 'Table schema coordination is busy',
        code: 'schema_coordination.busy',
      }),
    });

    const events = await collect(harness.service.createStream(createContext(), createCommand()));

    expect(events.find((event) => event.id === 'error')).toMatchObject({
      id: 'error',
      phase: 'preparing',
      code: 'schema_coordination.busy',
    });
    expect(harness.fieldTrashRepository.getFieldTrash).not.toHaveBeenCalled();
    expect(harness.commandBus.execute).not.toHaveBeenCalled();
    expect(harness.consumed).toEqual([]);
    expect(harness.release).not.toHaveBeenCalled();
  });

  describe('of an entry with its records apart from the row', () => {
    type Page = Result<ReadonlyArray<FieldTrashRecordSnapshot>, DomainError>;
    const [first, second, third] = ['a', 'b', 'c'].map((letter) => `rec${letter.repeat(16)}`) as [
      string,
      string,
      string,
    ];
    const page = (values: Record<string, unknown>): Page =>
      ok(
        Object.entries(values).map(([id, value]) => ({ id, fields: { [restoredFieldId]: value } }))
      );
    const lost = domainError.unexpected({ message: 'lost' });

    /** The copy of the records has the pages `readCopy` gives, for each time it is read. */
    const createCopyHarness = (
      readCopy: (reading: number) => ReadonlyArray<Page>,
      {
        existing = [first, second, third],
        ...input
      }: Parameters<typeof createHarness>[0] & { existing?: ReadonlyArray<string> } = {}
    ) => {
      const harness = createHarness(input);
      const steps: string[] = [];
      let readings = 0;
      const copyRecords = vi.fn(async (pageSize: number) => {
        steps.push(`copy by ${pageSize}`);
        return ok({
          pages: async function* () {
            for (const [index, copied] of readCopy(readings++).entries()) {
              steps.push(`read ${index}`);
              yield copied;
            }
          },
          dispose: async () => {
            steps.push('dispose');
          },
        });
      });
      const getFieldTrash = harness.fieldTrashRepository.getFieldTrash;
      harness.fieldTrashRepository.getFieldTrash = async (...args) =>
        (await getFieldTrash(...args)).map((trash) => ({ ...trash, copyRecords }));
      harness.tableRecordQueryRepository.find.mockImplementation(async () =>
        ok({ records: existing.map((id) => ({ id, fields: {} })), total: existing.length })
      );
      harness.tableRecordRepository.updateManyStream.mockImplementation(
        async (_context, _table, batches, options) => {
          const [batch] = batches as [Result<ReadonlyArray<RecordUpdateResult>, DomainError>];
          const written = batch._unsafeUnwrap().map(({ record }) => record.id().toString());
          steps.push(`write ${written}`);
          options?.onBatchUpdated?.({ updatedCount: written.length });
          return ok({ totalUpdated: written.length, updatedRecords: [] });
        }
      );
      const restore = () => collect(harness.service.createStream(createContext(), createCommand()));
      return { ...harness, copyRecords, restore, steps };
    };

    it('writes a page before it reads the next one', async () => {
      const harness = createCopyHarness(() => [
        page({ [first]: 1, [second]: 2 }),
        page({ [third]: 3 }),
      ]);

      const events = await harness.restore();

      expect(events.at(-1)).toEqual({ id: 'done', totalCount: 3, updatedCount: 3 });
      expect(harness.steps).toEqual([
        'copy by 500',
        // What there is to write.
        'read 0',
        'read 1',
        'read 0',
        `write ${first},${second}`,
        'read 1',
        `write ${third}`,
        'dispose',
      ]);
    });

    it('leaves out the records that were deleted since', async () => {
      const harness = createCopyHarness(
        () => [page({ [first]: 1 }), page({ [second]: 2, [third]: 3 })],
        { existing: [second] }
      );

      expect((await harness.restore()).at(-1)).toEqual({
        id: 'done',
        totalCount: 1,
        updatedCount: 1,
      });
      expect(harness.steps.filter((step) => step.startsWith('write'))).toEqual([`write ${second}`]);
    });

    it('copies nothing for fields whose values are computed', async () => {
      const harness = createCopyHarness(() => [], {
        trashFields: [{ ...restoredFieldSnapshot, type: 'autoNumber' }],
      });

      expect((await harness.restore()).at(-1)).toEqual({
        id: 'done',
        totalCount: 0,
        updatedCount: 0,
      });
      expect(harness.copyRecords).not.toHaveBeenCalled();
    });

    it.each([
      ['the same value on two pages', { unique: true }, 'validation.field.unique_existing_values'],
      ['no value for a record', { notNull: true }, 'validation.field.required_existing_values'],
    ])('creates no field when its constraints forbid %s', async (_case, constraint, code) => {
      const harness = createCopyHarness(() => [page({ [first]: 1 }), page({ [second]: 1 })], {
        trashFields: [{ ...restoredFieldSnapshot, ...constraint }],
      });

      expect((await harness.restore()).at(-1)).toMatchObject({ id: 'error', code });
      expect(harness.commandBus.execute).not.toHaveBeenCalled();
      expect(harness.steps.at(-1)).toBe('dispose');
    });

    type Harness = ReturnType<typeof createCopyHarness>;
    it.each<[string, (harness: Harness) => unknown, readCopy?: (reading: number) => Page]>([
      ['the copy cannot be read', () => undefined, () => err(lost)],
      [
        'the copy cannot be read again',
        () => undefined,
        (reading) => (reading ? err(lost) : page({})),
      ],
      [
        'the table cannot be asked for the records',
        (harness) => harness.tableRecordQueryRepository.find.mockResolvedValue(err(lost) as never),
      ],
      [
        'the entry left the trash meanwhile',
        ({ fieldTrashRepository }) =>
          vi.mocked(fieldTrashRepository.getFieldTrashSnapshotText).mockResolvedValue(err(lost)),
      ],
      [
        'the field cannot be created',
        (harness) => harness.commandBus.execute.mockResolvedValue(err(lost) as never),
      ],
      [
        'a page cannot be written',
        (harness) =>
          harness.tableRecordRepository.updateManyStream.mockResolvedValue(err(lost) as never),
      ],
      [
        'the entry cannot leave the trash',
        ({ fieldTrashRepository }) =>
          vi.mocked(fieldTrashRepository.deleteFieldTrashIfCurrent).mockResolvedValue(err(lost)),
      ],
    ])('removes the copy when %s', async (_case, fail, readCopy = () => page({ [first]: 1 })) => {
      const harness = createCopyHarness((reading) => [page({ [second]: 2 }), readCopy(reading)]);
      fail(harness);

      expect((await harness.restore()).at(-1)).toMatchObject({ id: 'error', message: 'lost' });
      expect(harness.steps.filter((step) => step === 'dispose')).toHaveLength(1);
      expect(harness.steps.at(-1)).toBe('dispose');
      expect(harness.state.exists).toBe(true);
    });
  });
});
