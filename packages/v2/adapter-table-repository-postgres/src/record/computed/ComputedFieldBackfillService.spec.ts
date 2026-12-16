import { PostgresUnitOfWork, resolvePostgresDbOrTx } from '@teable/v2-adapter-db-postgres-shared';
import {
  ActorId,
  BaseId,
  CellValueMultiplicity,
  CellValueType,
  ConditionalLookupField,
  ConditionalLookupOptions,
  DbFieldName,
  DefaultTableMapper,
  FieldId,
  FieldName,
  FormulaExpression,
  FormulaMeta,
  TableId,
  createFormulaField,
  createSingleLineTextField,
  domainError,
  recordLatestTableInTransactionScope,
  startOperationAttribution,
  tableProvisionPendingError,
  type Field,
  type IExecutionContext,
  type IUnitOfWork,
  type Table,
} from '@teable/v2-core';
import { Pg16TypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import { sql } from 'kysely';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import {
  createPGliteDb,
  type PGliteTestDb,
} from '../../schema/visitors/__tests__/helpers/createPGliteDb';
import { BackfillStageQueue } from './BackfillStageQueue';
import {
  collectBackfillLockTableNames,
  ComputedFieldBackfillService,
  defaultFieldBackfillConfig,
  type ComputedFieldBackfillBatchResult,
  type FieldBackfillConfig,
} from './ComputedFieldBackfillService';
import * as ComputedFieldRisk from './ComputedFieldRisk';
import * as FieldDurationEstimate from './FieldDurationEstimate';

const BASE_ID = `bse${'a'.repeat(16)}`;
const HOST_TABLE_ID = `tbl${'b'.repeat(16)}`;
const FOREIGN_TABLE_ID = `tbl${'c'.repeat(16)}`;
const FOREIGN_TABLE_DB_NAME = 'table2_216';
const FIELD_ID = `fld${'d'.repeat(16)}`;
const SYMMETRIC_FIELD_ID = `fld${'f'.repeat(16)}`;
const LINK_VALUE_COLUMN = 'Link_value';

const createTestTable = (
  tableId = HOST_TABLE_ID,
  inBase = BASE_ID,
  fields: readonly Field[] = []
): Table => {
  const id = TableId.create(tableId)._unsafeUnwrap();
  const baseId = BaseId.create(inBase)._unsafeUnwrap();
  return {
    id: () => id,
    baseId: () => baseId,
    getFields: () => fields,
    getField: (predicate: (field: Field) => boolean) => {
      const field = fields.find(predicate);
      return field ? ok(field) : err(domainError.notFound({ message: 'Field not found' }));
    },
    dbTableName: () =>
      ok({
        split: () => ok({ schema: BASE_ID, tableName: HOST_TABLE_ID }),
      }),
  } as unknown as Table;
};

const createComputedField = (id = FIELD_ID): Field => {
  const fieldId = FieldId.create(id)._unsafeUnwrap();
  return {
    id: () => fieldId,
    type: () => ({
      toString: () => 'conditionalLookup',
      equals: () => false,
    }),
    computed: () => ({ toBoolean: () => true }),
    dependencies: () => [],
  } as unknown as Field;
};

const createTwoWayOneManyLinkField = () => {
  return {
    id: () => ({ toString: () => FIELD_ID }),
    type: () => ({
      toString: () => 'link',
      equals: () => true,
    }),
    computed: () => ({ toBoolean: () => false }),
    relationship: () => ({ toString: () => 'oneMany' }),
    isOneWay: () => false,
    hasOrderColumn: () => false,
    fkHostTableName: () => ({
      split: () => ok({ schema: BASE_ID, tableName: HOST_TABLE_ID }),
    }),
    dbFieldName: () => ok(DbFieldName.rehydrate(LINK_VALUE_COLUMN)._unsafeUnwrap()),
    selfKeyNameString: () => ok(`__fk_${SYMMETRIC_FIELD_ID}`),
    foreignKeyNameString: () => ok(`__fk_${FIELD_ID}`),
    baseId: () => undefined,
    foreignTableId: () => ({ toString: () => FOREIGN_TABLE_ID }),
    orderColumnName: () => ok(`__fk_${SYMMETRIC_FIELD_ID}_order`),
  };
};

const createManyOneLinkField = () => {
  return {
    id: () => ({ toString: () => FIELD_ID }),
    type: () => ({
      toString: () => 'link',
      equals: () => true,
    }),
    computed: () => ({ toBoolean: () => false }),
    relationship: () => ({ toString: () => 'manyOne' }),
    isOneWay: () => false,
    hasOrderColumn: () => false,
    fkHostTableName: () => ({
      split: () => ok({ schema: BASE_ID, tableName: HOST_TABLE_ID }),
    }),
    dbFieldName: () => ok(DbFieldName.rehydrate(LINK_VALUE_COLUMN)._unsafeUnwrap()),
    selfKeyNameString: () => ok('__id'),
    foreignKeyNameString: () => ok(`__fk_${FIELD_ID}`),
    baseId: () => undefined,
    foreignTableId: () => ({ toString: () => FOREIGN_TABLE_ID }),
    orderColumnName: () => ok(`__fk_${FIELD_ID}_order`),
    accept: () => ok(false),
  };
};

const createSymmetricOneOneLinkField = () => {
  return {
    id: () => ({ toString: () => SYMMETRIC_FIELD_ID }),
    type: () => ({
      toString: () => 'link',
      equals: () => true,
    }),
    computed: () => ({ toBoolean: () => false }),
    relationship: () => ({ toString: () => 'oneOne' }),
    isOneWay: () => false,
    hasOrderColumn: () => false,
    fkHostTableName: () => ({
      split: () => ok({ schema: BASE_ID, tableName: HOST_TABLE_ID }),
    }),
    dbFieldName: () => ok(DbFieldName.rehydrate(LINK_VALUE_COLUMN)._unsafeUnwrap()),
    selfKeyNameString: () => ok(`__fk_${FIELD_ID}`),
    foreignKeyNameString: () => ok('__id'),
    baseId: () => undefined,
    foreignTableId: () => ({ toString: () => HOST_TABLE_ID }),
    orderColumnName: () => ok(`__fk_${FIELD_ID}_order`),
  };
};

const mockRowEstimate = (
  service: ComputedFieldBackfillService,
  estimate: number | null | undefined
) => {
  const probe = service as unknown as {
    readRiskRowCount: () => Promise<number | null | undefined>;
  };
  vi.spyOn(probe, 'readRiskRowCount').mockResolvedValue(estimate);
};

const createService = (
  config: FieldBackfillConfig = { mode: 'sync', hybridThreshold: 5000 },
  options?: { db: PGliteTestDb['db']; metaDb: PGliteTestDb['db']; unitOfWork: IUnitOfWork }
) => {
  const service = new ComputedFieldBackfillService(
    {
      findOne: vi.fn().mockResolvedValue(
        ok({
          dbTableName: () =>
            ok({
              split: () => ok({ schema: BASE_ID, tableName: FOREIGN_TABLE_DB_NAME }),
            }),
        })
      ),
    } as never,
    {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as never,
    { sha256: vi.fn(() => 'hash') } as never,
    options?.db ?? ({} as never),
    {
      enqueueFieldBackfill: vi.fn(async () => ok({ taskId: 'cuo_test', merged: false })),
      findOutstandingFieldBackfillTask: vi.fn(async () => ok(null)),
    } as never,
    {} as never,
    config,
    new Pg16TypeValidationStrategy(),
    undefined,
    options?.metaDb,
    undefined,
    options?.unitOfWork
  );
  // Execution-only fixtures do not have a data plane to size.
  if (!options) mockRowEstimate(service, 1);
  return service;
};

const createConditionalRiskFixture = (sourceId: string) => {
  const labelId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
  const keyId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();
  const label = createSingleLineTextField({
    id: labelId,
    name: FieldName.create('Label')._unsafeUnwrap(),
  })._unsafeUnwrap();
  const hostLabel =
    sourceId === HOST_TABLE_ID
      ? label
      : createSingleLineTextField({
          id: FieldId.create(`fld${'m'.repeat(16)}`)._unsafeUnwrap(),
          name: FieldName.create('Host label')._unsafeUnwrap(),
        })._unsafeUnwrap();
  const key = createFormulaField({
    id: keyId,
    name: FieldName.create('Key')._unsafeUnwrap(),
    expression: FormulaExpression.create(`{${hostLabel.id()}}`)._unsafeUnwrap(),
  })._unsafeUnwrap();
  const table = createTestTable(HOST_TABLE_ID, BASE_ID, [hostLabel, key]);
  const sourceTable =
    sourceId === HOST_TABLE_ID ? table : createTestTable(sourceId, BASE_ID, [label]);
  const field = ConditionalLookupField.createPending({
    id: FieldId.create(FIELD_ID)._unsafeUnwrap(),
    name: FieldName.create('Lookup')._unsafeUnwrap(),
    conditionalLookupOptions: ConditionalLookupOptions.create({
      foreignTableId: sourceId,
      lookupFieldId: labelId.toString(),
      condition: {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: labelId.toString(),
              operator: 'is',
              value: { type: 'field', fieldId: keyId.toString() },
            },
          ],
        },
      },
    })._unsafeUnwrap(),
  })._unsafeUnwrap();
  return { table, sourceTable, field };
};

describe('ComputedFieldBackfillService collectBackfillFields', () => {
  it('defaults new computed field backfills to hybrid mode', () => {
    expect(defaultFieldBackfillConfig).toEqual({
      mode: 'hybrid',
      hybridThreshold: 10000,
    });
  });

  it('backfills formula fields even when legacy meta says generated column', async () => {
    const service = createService();
    const table = createTestTable();
    const field = createFormulaField({
      id: FieldId.create(FIELD_ID)._unsafeUnwrap(),
      name: FieldName.create('Formula')._unsafeUnwrap(),
      expression: FormulaExpression.create('1 + 1')._unsafeUnwrap(),
      meta: FormulaMeta.rehydrate({ persistedAsGeneratedColumn: true })._unsafeUnwrap(),
      resultType: {
        cellValueType: CellValueType.number(),
        isMultipleCellValue: CellValueMultiplicity.single(),
      },
    })._unsafeUnwrap();
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    executeSyncMany.mockResolvedValueOnce(ok({ fields: [field] }));

    const result = await service.backfillMany({} as IExecutionContext, {
      table,
      fields: [field],
    });

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fields: [field] })
    );
  });

  it('uses oneMany foreign-table fallback when self key is absent on fkHost', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createTwoWayOneManyLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(false));
    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(true));

    const result = await (
      service as unknown as {
        collectBackfillFields: (
          context: IExecutionContext,
          input: { table: Table; fields: unknown[]; includeOneManyTwoWay?: boolean }
        ) => Promise<any>;
      }
    ).collectBackfillFields({} as IExecutionContext, {
      table,
      fields: [linkField],
      includeOneManyTwoWay: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toHaveLength(1);
    }
    expect(columnExists).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      LINK_VALUE_COLUMN
    );
    expect(columnExists).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      `__fk_${SYMMETRIC_FIELD_ID}`
    );
    expect(columnExists).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      BASE_ID,
      FOREIGN_TABLE_DB_NAME,
      `__fk_${SYMMETRIC_FIELD_ID}`
    );
    expect(columnExists).toHaveBeenNthCalledWith(
      4,
      expect.anything(),
      BASE_ID,
      FOREIGN_TABLE_DB_NAME,
      `__fk_${FIELD_ID}`
    );
  });

  it('skips oneMany link when self key is absent on both fkHost and foreign table', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createTwoWayOneManyLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(false));
    columnExists.mockResolvedValueOnce(ok(false));

    const result = await (
      service as unknown as {
        collectBackfillFields: (
          context: IExecutionContext,
          input: { table: Table; fields: unknown[]; includeOneManyTwoWay?: boolean }
        ) => Promise<any>;
      }
    ).collectBackfillFields({} as IExecutionContext, {
      table,
      fields: [linkField],
      includeOneManyTwoWay: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toHaveLength(0);
    }
  });

  it('skips manyOne link when its foreign key column is missing on the host table', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createManyOneLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(false));

    const result = await (
      service as unknown as {
        collectBackfillFields: (
          context: IExecutionContext,
          input: { table: Table; fields: unknown[]; includeOneManyTwoWay?: boolean }
        ) => Promise<any>;
      }
    ).collectBackfillFields({} as IExecutionContext, {
      table,
      fields: [linkField],
      includeOneManyTwoWay: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toHaveLength(0);
    }
    expect(columnExists).toHaveBeenCalledWith(
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      `__fk_${FIELD_ID}`
    );
  });

  it('skips symmetric oneOne link when its swapped join column is missing on the fk host', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createSymmetricOneOneLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(false));

    const result = await (
      service as unknown as {
        collectBackfillFields: (
          context: IExecutionContext,
          input: { table: Table; fields: unknown[]; includeOneManyTwoWay?: boolean }
        ) => Promise<any>;
      }
    ).collectBackfillFields({} as IExecutionContext, {
      table,
      fields: [linkField],
      includeOneManyTwoWay: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toHaveLength(0);
    }
    expect(columnExists).toHaveBeenCalledWith(
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      `__fk_${FIELD_ID}`
    );
  });

  it('skips two-way oneMany link when its foreign key column is missing on the fk host', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createTwoWayOneManyLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(false));

    const result = await (
      service as unknown as {
        collectBackfillFields: (
          context: IExecutionContext,
          input: { table: Table; fields: unknown[]; includeOneManyTwoWay?: boolean }
        ) => Promise<any>;
      }
    ).collectBackfillFields({} as IExecutionContext, {
      table,
      fields: [linkField],
      includeOneManyTwoWay: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toHaveLength(0);
    }
    expect(columnExists).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      LINK_VALUE_COLUMN
    );
    expect(columnExists).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      `__fk_${SYMMETRIC_FIELD_ID}`
    );
    expect(columnExists).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      `__fk_${FIELD_ID}`
    );
  });

  it('skips link when its own value column is missing on the host table', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createManyOneLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(false));

    const result = await (
      service as unknown as {
        collectBackfillFields: (
          context: IExecutionContext,
          input: { table: Table; fields: unknown[]; includeOneManyTwoWay?: boolean }
        ) => Promise<any>;
      }
    ).collectBackfillFields({} as IExecutionContext, {
      table,
      fields: [linkField],
      includeOneManyTwoWay: true,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toHaveLength(0);
    }
    expect(columnExists).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      BASE_ID,
      HOST_TABLE_ID,
      LINK_VALUE_COLUMN
    );
    expect(columnExists).toHaveBeenCalledTimes(1);
  });

  it('drops a field whose storage column is gone before executeSyncMany issues SQL', async () => {
    const service = createService();
    const table = createTestTable();
    const linkField = createManyOneLinkField();
    const columnExists = vi.spyOn(service as any, 'columnExists') as any;

    columnExists.mockResolvedValueOnce(ok(true));
    columnExists.mockResolvedValueOnce(ok(false));

    const result = await service.executeSyncMany({} as IExecutionContext, {
      table,
      fields: [linkField],
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.fields).toHaveLength(0);
    }
    expect(columnExists).toHaveBeenCalledTimes(2);
  });

  it('falls back to an outbox task when sync computed backfill fails', async () => {
    const service = createService();
    const table = createTestTable();
    const field = createComputedField();
    const syncFailure = domainError.infrastructure({ message: 'computed query timed out' });
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    executeSyncMany.mockResolvedValueOnce(err(syncFailure));

    const result = await service.backfillMany({} as IExecutionContext, {
      table,
      fields: [field],
    });

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).toHaveBeenCalledTimes(1);
    expect((service as any).logger.warn).toHaveBeenCalledWith(
      'computed:backfillMany:sync_failed_enqueue_fallback',
      expect.objectContaining({
        tableId: HOST_TABLE_ID,
        fieldIds: [FIELD_ID],
        error: 'computed query timed out',
      })
    );
    expect((service as any).outbox.enqueueFieldBackfill).toHaveBeenCalledTimes(1);
  });

  it.each([
    'validation.limit.formula_sql_bytes_max',
    'validation.formula_safety_version_unsupported',
  ])('does not turn formula safety rejection %s into queued success', async (code) => {
    const service = createService();
    const failure = domainError.validation({ code, message: 'Formula safety rejected' });
    vi.spyOn(service, 'executeSync').mockResolvedValueOnce(err(failure));
    const result = await service.backfill({} as IExecutionContext, {
      table: createTestTable(),
      field: createComputedField(),
    });
    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
  });

  it('does not enqueue a batch whose formula compilation exceeded budget', async () => {
    const service = createService();
    const failure = domainError.validation({
      code: 'validation.limit.formula_compile_depth_max',
      message: 'Formula depth exceeded',
      details: { metric: 'astDepth', attempted: 11, max: 10, policyVersion: 1 },
    });
    vi.spyOn(service, 'executeSyncMany').mockResolvedValueOnce(err(failure));
    const result = await service.backfillMany({} as IExecutionContext, {
      table: createTestTable(),
      fields: [createComputedField()],
    });
    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
  });

  it('returns original sync failure when outbox fallback also fails', async () => {
    const service = createService();
    const table = createTestTable();
    const field = createComputedField();
    const syncFailure = domainError.infrastructure({ message: 'operator does not exist' });
    const outboxFailure = domainError.infrastructure({
      message: 'Outbox transaction failed: current transaction is aborted',
    });
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    executeSyncMany.mockResolvedValueOnce(err(syncFailure));
    (service as any).outbox.enqueueFieldBackfill.mockResolvedValueOnce(err(outboxFailure));

    const result = await service.backfillMany({} as IExecutionContext, {
      table,
      fields: [field],
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBe(syncFailure);
      expect(result.error.message).toBe('operator does not exist');
    }
    expect((service as any).logger.warn).toHaveBeenCalledWith(
      'computed:backfillMany:enqueue_fallback_failed',
      expect.objectContaining({
        tableId: HOST_TABLE_ID,
        fieldIds: [FIELD_ID],
        error: 'operator does not exist',
        fallbackError: 'Outbox transaction failed: current transaction is aborted',
      })
    );
  });

  it('preserves bounded transaction batching when forced sync sees high risk', async () => {
    const service = createService();
    const { table, field: fieldA } = createConditionalRiskFixture(HOST_TABLE_ID);
    const fieldB = createComputedField(`fld${'h'.repeat(16)}`);
    mockRowEstimate(service, 1200);
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    const result = await service.backfillMany(
      {
        transaction: { kind: 'unitOfWorkTransaction' },
      } as IExecutionContext,
      {
        table,
        fields: [fieldA, fieldB],
      }
    );

    expect(result._unsafeUnwrap()).toEqual({ fields: [fieldA, fieldB] });
    expect(executeSyncMany).not.toHaveBeenCalled();
    expect(service['outbox'].enqueueFieldBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        tableId: HOST_TABLE_ID,
        fieldIds: [FIELD_ID, fieldB.id().toString()],
      }),
      expect.anything()
    );
  });

  it('keeps hybrid field backfill synchronous for small tables', async () => {
    const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
    const table = createTestTable();
    const field = createComputedField();
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    mockRowEstimate(service, 10);
    executeSyncMany.mockResolvedValueOnce(ok({ fields: [field] }));

    const result = await service.backfillMany({} as IExecutionContext, {
      table,
      fields: [field],
    });

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).toHaveBeenCalledTimes(1);
    expect((service as any).outbox.enqueueFieldBackfill).not.toHaveBeenCalled();
  });

  it('enqueues hybrid field backfill for large tables', async () => {
    const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
    const table = createTestTable();
    const field = createComputedField();
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    mockRowEstimate(service, 5001);

    const result = await service.backfillMany({} as IExecutionContext, {
      table,
      fields: [field],
    });

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).not.toHaveBeenCalled();
    expect((service as any).outbox.enqueueFieldBackfill).toHaveBeenCalledTimes(1);
  });

  it.each([
    { mode: 'hybrid', rows: 1200, level: 'high', execution: 'background' },
    { mode: 'sync', rows: 1200, level: 'high', execution: 'sync' },
    { mode: 'async', rows: 100_000, level: 'critical', execution: 'background' },
    { mode: 'hybrid', rows: 100_000, level: 'critical', execution: 'background' },
    { mode: 'sync', rows: 100_000, level: 'critical', execution: 'blocked' },
  ] as const)(
    'reports and applies $execution for $level risk in $mode mode',
    async ({ mode, rows, level, execution }) => {
      const service = createService({ mode, hybridThreshold: 200_000 });
      const { table, field } = createConditionalRiskFixture(HOST_TABLE_ID);
      mockRowEstimate(service, rows);
      const sync = vi.spyOn(service, 'executeSyncMany').mockResolvedValue(ok({ fields: [field] }));
      const context = {} as IExecutionContext;

      await expect(service.assessComputationRisk(context, table, field)).resolves.toMatchObject({
        strategy: mode === 'sync' ? 'standard' : 'bounded',
        impact: { level, execution, recalculationRows: rows },
      });
      const result = await service.backfillMany(context, { table, fields: [field] });
      const enqueue = service['outbox'].enqueueFieldBackfill;
      const admission = await service.assertCanBackfill(context, { table, field });
      const restricted = await service.isCriticalBackfillBlocked(
        context,
        table,
        field,
        undefined,
        new Map()
      );
      expect(restricted).toBe(execution === 'blocked');
      if (execution === 'blocked') {
        expect(admission._unsafeUnwrapErr().code).toBe(
          'validation.computed_backfill_requires_background'
        );
        expect(result._unsafeUnwrapErr().code).toBe(
          'validation.computed_backfill_requires_background'
        );
        expect(sync).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      } else {
        expect(admission.isOk()).toBe(true);
        expect(result._unsafeUnwrap()).toEqual({ fields: [field] });
        if (execution === 'background') {
          expect(sync).not.toHaveBeenCalled();
          expect(enqueue).toHaveBeenCalledWith(
            expect.objectContaining({ tableId: HOST_TABLE_ID, fieldIds: [FIELD_ID] }),
            context
          );
        } else {
          expect(sync).toHaveBeenCalledTimes(1);
          expect(enqueue).not.toHaveBeenCalled();
        }
      }
    }
  );

  it.each([
    { threshold: 9999, execution: 'background' },
    { threshold: 10_000, execution: 'sync' },
  ])(
    'uses the configured hybrid threshold for medium impact ($execution)',
    async ({ threshold, execution }) => {
      const service = createService({ mode: 'hybrid', hybridThreshold: threshold });
      const table = createTestTable();
      const field = createComputedField();
      const context = {} as IExecutionContext;
      mockRowEstimate(service, 10_000);
      const sync = vi.spyOn(service, 'executeSync').mockResolvedValue(ok(undefined));

      await expect(service.assessComputationRisk(context, table, field)).resolves.toMatchObject({
        reasons: ['largeBackfill'],
        impact: { level: 'medium', execution, recalculationRows: 10_000 },
      });
      (await service.backfill(context, { table, field }))._unsafeUnwrap();
      expect(sync).toHaveBeenCalledTimes(execution === 'sync' ? 1 : 0);
      expect(service['outbox'].enqueueFieldBackfill).toHaveBeenCalledTimes(
        execution === 'background' ? 1 : 0
      );
    }
  );

  it('uses frequent writes to defer hybrid saves and fetches duration only for preview', async () => {
    const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
    const { table, field } = createConditionalRiskFixture(HOST_TABLE_ID);
    mockRowEstimate(service, 500);
    const history = vi.spyOn(ComputedFieldRisk, 'readFrequentFieldWrites').mockResolvedValue(true);
    const duration = vi
      .spyOn(FieldDurationEstimate, 'readFieldDuration')
      .mockResolvedValue({ min: 100, max: 300 });
    const context = {} as IExecutionContext;
    try {
      const preview = await service.assessComputationRisk(context, table, field);
      expect(preview?.impact).not.toHaveProperty('durationMs');
      expect(duration).not.toHaveBeenCalled();

      const eligiblePreview = await service.assessComputationRisk(
        context,
        table,
        field,
        undefined,
        {
          estimateDuration: true,
        }
      );
      expect(eligiblePreview).toMatchObject({
        reasons: expect.arrayContaining(['frequentWrites']),
        impact: { level: 'high', execution: 'background', durationMs: { min: 100, max: 300 } },
      });
      duration.mockClear();

      (await service.backfill(context, { table, field }))._unsafeUnwrap();
      expect(service['outbox'].enqueueFieldBackfill).toHaveBeenCalledWith(
        expect.objectContaining({ tableId: HOST_TABLE_ID, fieldIds: [FIELD_ID] }),
        context
      );
      expect(duration).not.toHaveBeenCalled();
    } finally {
      history.mockRestore();
      duration.mockRestore();
    }
  });

  it.each([
    { entry: 'single', rows: null },
    { entry: 'wide batch', rows: null },
    { entry: 'queued batch', rows: null },
    { entry: 'single', rows: 100_000 },
  ] as const)(
    'rejects a dependency cycle with $rows estimated rows before $entry backfill',
    async ({ entry, rows }) => {
      const service = createService();
      const fieldId = FieldId.create(FIELD_ID)._unsafeUnwrap();
      const sourceId = FieldId.create(`fld${'s'.repeat(16)}`)._unsafeUnwrap();
      const source = createFormulaField({
        id: sourceId,
        name: FieldName.create('Source')._unsafeUnwrap(),
        expression: FormulaExpression.create(`{${fieldId}}`)._unsafeUnwrap(),
      })._unsafeUnwrap();
      const field = createFormulaField({
        id: fieldId,
        name: FieldName.create('Result')._unsafeUnwrap(),
        expression: FormulaExpression.create(`{${sourceId}}`)._unsafeUnwrap(),
      })._unsafeUnwrap();
      const table = createTestTable(HOST_TABLE_ID, BASE_ID, [source, field]);
      const other = createComputedField(`fld${'g'.repeat(16)}`);
      const queue = entry === 'queued batch' ? new BackfillStageQueue([]) : undefined;
      queue?.add({ table, fields: [other] });
      mockRowEstimate(service, rows);
      vi.mocked(service['outbox'].findOutstandingFieldBackfillTask).mockResolvedValue(
        ok({ runIds: ['source_run'], taskIds: ['source_task'] })
      );
      const sync = vi.spyOn(service, 'executeSync').mockResolvedValue(ok(undefined));
      const syncMany = vi
        .spyOn(service, 'executeSyncMany')
        .mockResolvedValue(ok({ fields: [other, field] }));
      const context = {
        transaction: { kind: 'unitOfWorkTransaction' },
        undoRedo: { mode: 'undo' },
      } as IExecutionContext;

      const preview = await service.assessComputationRisk(context, table, field);
      expect(preview?.impact).toMatchObject({ level: 'critical', execution: 'blocked' });
      const admission = await service.assertCanBackfill(context, { table, field });
      expect(admission._unsafeUnwrapErr()).toMatchObject({
        message: expect.stringContaining('Circular dependency detected in fields'),
        localization: { i18nKey: 'httpErrors.field.cycleDetectedCreateFieldGeneric' },
      });

      const result =
        entry === 'single'
          ? await service.backfill(context, { table, field })
          : await service.backfillMany(context, { table, fields: [other, field], queue });

      expect(result._unsafeUnwrapErr().code).toBe(
        'validation.computed_backfill_requires_background'
      );
      expect(service['outbox'].findOutstandingFieldBackfillTask).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(syncMany).not.toHaveBeenCalled();
      expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
      if (queue) expect(queue.chains).toEqual([[{ table, fields: [other] }]]);
    }
  );

  it('rolls back a field save when forced sync requires background recalculation', async () => {
    const { db } = await createPGliteDb();
    try {
      const config = { pg: { connectionString: 'postgresql://localhost/data' } };
      const unitOfWork = new PostgresUnitOfWork(db, db, config, config);
      const service = createService(undefined, { db, metaDb: db, unitOfWork });
      const { table, field } = createConditionalRiskFixture(HOST_TABLE_ID);
      mockRowEstimate(service, 100_000);
      await sql`create table saved_fields (id text primary key)`.execute(db);
      const result = await unitOfWork.withTransaction(
        {
          actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        },
        async (context) => {
          await sql`insert into saved_fields values (${FIELD_ID})`.execute(
            resolvePostgresDbOrTx(db, context)
          );
          return service.backfillMany(context, { table, fields: [field] });
        }
      );

      expect(result._unsafeUnwrapErr().code).toBe(
        'validation.computed_backfill_requires_background'
      );
      expect((await sql`select id from saved_fields`.execute(db)).rows).toEqual([]);
      expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
    } finally {
      await db.destroy();
    }
  });

  it.each([
    { layout: 'split', lookup: 'fails' },
    { layout: 'shared', lookup: 'fails' },
    { layout: 'split', lookup: 'succeeds' },
    { layout: 'shared', lookup: 'succeeds' },
  ])(
    'commits a $layout field save when the foreign metadata probe $lookup',
    async ({ layout, lookup }) => {
      const metaDb = (await createPGliteDb()).db;
      let db = metaDb;
      try {
        if (layout === 'split') db = (await createPGliteDb()).db;
        const unitOfWork = new PostgresUnitOfWork(
          metaDb,
          db,
          { pg: { connectionString: 'postgresql://localhost/meta' } },
          {
            pg: {
              connectionString: `postgresql://localhost/${layout === 'split' ? 'data' : 'meta'}`,
            },
          }
        );
        const service = createService(
          { mode: 'hybrid', hybridThreshold: 5000 },
          { db, metaDb, unitOfWork }
        );
        const { table, sourceTable, field } = createConditionalRiskFixture(FOREIGN_TABLE_ID);
        // With readable metadata this small table can backfill inline.
        mockRowEstimate(service, 100);
        const sync = vi
          .spyOn(service, 'executeSyncMany')
          .mockResolvedValue(ok({ fields: [field] }));
        const enqueue = service['outbox'].enqueueFieldBackfill;

        await sql`create table saved_metadata (id text primary key)`.execute(metaDb);
        await sql`create table saved_data (field_id text primary key)`.execute(db);
        vi.mocked(service['tableRepository'].findOne).mockImplementation(async (context) => {
          const column = lookup === 'fails' ? 'unavailable_column' : 'id';
          try {
            const { rows } = await sql`
              select ${sql.ref(column)} from saved_metadata where id = ${FOREIGN_TABLE_ID}
            `.execute(resolvePostgresDbOrTx(metaDb, context, 'meta'));
            return rows.length
              ? ok(sourceTable)
              : err(domainError.notFound({ message: 'Source metadata is not visible' }));
          } catch {
            return err(domainError.infrastructure({ message: 'Source metadata query failed' }));
          }
        });

        const save = await unitOfWork.withTransaction(
          {
            actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
            operationAttribution: startOperationAttribution(),
          },
          async (metaContext) => {
            const tx = resolvePostgresDbOrTx(metaDb, metaContext, 'meta');
            await sql`insert into saved_metadata values (${FOREIGN_TABLE_ID})`.execute(tx);
            const backfill = await unitOfWork.withTransaction(metaContext, async (dataContext) => {
              const result = await service.backfillMany(dataContext, { table, fields: [field] });
              if (result.isErr()) return result;
              await sql`insert into saved_data values (${FIELD_ID})`.execute(
                resolvePostgresDbOrTx(db, dataContext, 'data')
              );
              return result;
            });
            if (backfill.isErr()) return backfill;
            await sql`insert into saved_metadata values (${FIELD_ID})`.execute(tx);
            return backfill;
          },
          { scope: 'meta' }
        );

        expect(save._unsafeUnwrap({ withStackTrace: true })).toEqual({ fields: [field] });
        const meta = await sql`select id from saved_metadata order by id`.execute(metaDb);
        expect(meta.rows).toEqual([{ id: FIELD_ID }, { id: FOREIGN_TABLE_ID }]);
        const data = await sql`select field_id from saved_data`.execute(db);
        expect(data.rows).toEqual([{ field_id: FIELD_ID }]);
        if (lookup === 'fails') {
          expect(sync).not.toHaveBeenCalled();
          expect(enqueue).toHaveBeenCalledWith(
            expect.objectContaining({ tableId: HOST_TABLE_ID, fieldIds: [FIELD_ID] }),
            expect.anything()
          );
        } else {
          expect(sync).toHaveBeenCalledTimes(1);
          expect(enqueue).not.toHaveBeenCalled();
        }
      } finally {
        await Promise.all(db === metaDb ? [metaDb.destroy()] : [db.destroy(), metaDb.destroy()]);
      }
    }
  );

  it.each([
    { rows: 1, source: 'owned', execution: 'sync' },
    { rows: 100_000, source: 'owned', execution: 'blocked' },
    { rows: undefined, source: 'owned', execution: 'blocked' },
    { rows: 1, source: 'unrelated', execution: 'blocked' },
    { rows: 1, source: 'unavailable', execution: 'blocked' },
  ] as const)(
    'uses $execution backfill with $rows host rows and an $source foreign source',
    async ({ rows, source, execution }) => {
      const service = createService();
      const { table, field } = createConditionalRiskFixture(FOREIGN_TABLE_ID);
      const pendingSource = createTestTable(FOREIGN_TABLE_ID);
      vi.mocked(service['tableRepository'].findOne).mockImplementation(
        async (_context, _spec, options) => {
          if (source === 'unavailable') {
            return err(domainError.infrastructure({ message: 'Foreign metadata unavailable' }));
          }
          return options?.state === 'activeWithPending'
            ? ok(pendingSource)
            : err(tableProvisionPendingError());
        }
      );
      const context = { transaction: { kind: 'unitOfWorkTransaction' } } as IExecutionContext;
      if (source === 'owned') recordLatestTableInTransactionScope(context, pendingSource);
      mockRowEstimate(service, rows);
      const sync = vi.spyOn(service, 'executeSyncMany').mockResolvedValue(ok({ fields: [field] }));
      const result = await service.backfillMany(context, { table, fields: [field] });

      if (execution === 'sync') {
        expect(result._unsafeUnwrap()).toEqual({ fields: [field] });
        expect(sync).toHaveBeenCalledTimes(1);
      } else {
        expect(result._unsafeUnwrapErr().code).toBe(
          'validation.computed_backfill_requires_background'
        );
        expect(sync).not.toHaveBeenCalled();
      }
      expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'enqueues hybrid backfill when table row evidence fails (transaction: %s)',
    async (inTransaction) => {
      const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
      const table = createTestTable();
      const field = createComputedField();
      const executeSyncMany = vi.spyOn(service, 'executeSyncMany');
      mockRowEstimate(service, undefined);
      const context = (
        inTransaction ? { transaction: { kind: 'unitOfWorkTransaction' } } : {}
      ) as IExecutionContext;
      const result = await service.backfillMany(context, { table, fields: [field] });

      expect(result.isOk()).toBe(true);
      expect(executeSyncMany).not.toHaveBeenCalled();
      expect(service['outbox'].enqueueFieldBackfill).toHaveBeenCalledTimes(1);
    }
  );
});

describe('ComputedFieldBackfillService row evidence', () => {
  it.each([
    { mode: 'hybrid', evidence: 'empty', execution: 'sync' },
    { mode: 'sync', evidence: 'empty', execution: 'sync' },
    { mode: 'hybrid', evidence: 'unanalyzed', execution: 'background' },
    { mode: 'sync', evidence: 'stale-empty', execution: 'blocked' },
    { mode: 'hybrid', evidence: 'catalog failure', execution: 'background' },
    { mode: 'sync', evidence: 'capped probe failure', execution: 'blocked' },
  ] as const)(
    'uses $execution writeback in $mode mode when row evidence is $evidence',
    async ({ mode, evidence, execution }) => {
      const { db } = await createPGliteDb();
      try {
        const connection = { pg: { connectionString: 'postgresql://localhost/test' } };
        const unitOfWork = new PostgresUnitOfWork(db, db, connection, connection);
        const service = createService(
          { mode, hybridThreshold: 5000 },
          { db, metaDb: db, unitOfWork }
        );
        const table = createTestTable();
        const field = createComputedField();
        const physicalTable = sql.table(`${BASE_ID}.${HOST_TABLE_ID}`);
        await sql`create schema ${sql.id(BASE_ID)}`.execute(db);
        await sql`create table ${physicalTable} (id text)`.execute(db);
        vi.spyOn(service, 'executeSyncMany').mockResolvedValue(ok({ fields: [field] }));

        const executionContext = {
          actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        };
        const saved = await unitOfWork.withTransaction(executionContext, async (context) => {
          const tx = resolvePostgresDbOrTx(db, context, 'data');
          if (evidence === 'stale-empty') await sql`analyze ${physicalTable}`.execute(tx);
          if (evidence === 'unanalyzed' || evidence === 'stale-empty') {
            const rows = mode === 'sync' ? 100_001 : 5_001;
            await sql`
              insert into ${physicalTable} select i::text from generate_series(1, ${rows}) i
            `.execute(tx);
            const level = mode === 'sync' ? 'critical' : 'medium';
            const preview = await service.assessComputationRisk(context, table, field);
            expect(preview?.impact).toMatchObject({ level, execution });
            if (mode === 'sync') expect(preview?.impact).not.toHaveProperty('recalculationRows');
          } else if (evidence === 'catalog failure' || evidence === 'capped probe failure') {
            if (evidence === 'catalog failure') {
              await sql`create temp table pg_stat_all_tables (relid oid)`.execute(tx);
              await sql`set local search_path to pg_temp, pg_catalog, public`.execute(tx);
            } else {
              await sql`alter table ${physicalTable} rename to moved_records`.execute(tx);
            }
            await expect(service.assessComputationRisk(context, table, field)).rejects.toThrow(
              'Computed field risk evidence unavailable'
            );
          } else {
            await expect(
              service.assessComputationRisk(context, table, field)
            ).resolves.toBeUndefined();
          }
          const admission = await service.assertCanBackfill(context, { table, field });
          const backfill = await service.backfillMany(context, { table, fields: [field] });
          if (execution === 'blocked') {
            expect(admission._unsafeUnwrapErr().code).toBe(
              'validation.computed_backfill_requires_background'
            );
            expect(backfill._unsafeUnwrapErr().code).toBe(
              'validation.computed_backfill_requires_background'
            );
          } else {
            expect(admission.isOk()).toBe(true);
            expect(backfill._unsafeUnwrap()).toEqual({ fields: [field] });
          }
          if (evidence === 'capped probe failure') {
            await sql`
              alter table ${sql.id(BASE_ID, 'moved_records')} rename to ${sql.id(HOST_TABLE_ID)}
            `.execute(tx);
          }
          await sql`insert into ${physicalTable} values (${FIELD_ID})`.execute(tx);
          return ok(undefined);
        });

        expect(saved.isOk()).toBe(true);
        expect(
          (await sql`select id from ${physicalTable} where id = ${FIELD_ID}`.execute(db)).rows
        ).toEqual([{ id: FIELD_ID }]);
        expect(service.executeSyncMany).toHaveBeenCalledTimes(execution === 'sync' ? 1 : 0);
        expect(service['outbox'].enqueueFieldBackfill).toHaveBeenCalledTimes(
          execution === 'background' ? 1 : 0
        );
      } finally {
        await db.destroy();
      }
    }
  );

  it.each([false, true])(
    'reports rows locked independently of the page cursor (last selected row deleted: %s)',
    async (deleteLastSelected) => {
      const { db, pglite } = await createPGliteDb();
      try {
        const [first, second, third] = [1, 2, 3].map((number) => `rec${'0'.repeat(15)}${number}`);
        await sql`create table backfill_records (
          __id text primary key, __version integer not null default 1,
          title text, result double precision
        )`.execute(db);
        await sql`
          insert into backfill_records (__id) values (${first}), (${second}), (${third})
        `.execute(db);
        const table = new DefaultTableMapper()
          .toDomain({
            id: HOST_TABLE_ID,
            baseId: BASE_ID,
            name: 'Records',
            dbTableName: 'public.backfill_records',
            primaryFieldId: `fld${'a'.repeat(16)}`,
            fields: [
              {
                id: `fld${'a'.repeat(16)}`,
                name: 'Title',
                type: 'singleLineText',
                dbFieldName: 'title',
              },
              {
                id: FIELD_ID,
                name: 'Result',
                type: 'formula',
                dbFieldName: 'result',
                options: { expression: '1 + 2' },
                cellValueType: 'number',
                isMultipleCellValue: false,
              },
            ],
            views: [{ id: `viw${'a'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
          })
          ._unsafeUnwrap({ withStackTrace: true });
        const field = table
          .getField((candidate) => candidate.id().toString() === FIELD_ID)
          ._unsafeUnwrap();
        const connection = { pg: { connectionString: 'postgresql://localhost/test' } };
        const unitOfWork = new PostgresUnitOfWork(db, db, connection, connection);
        const service = createService(undefined, { db, metaDb: db, unitOfWork });
        if (deleteLastSelected) {
          const query = pglite.query.bind(pglite);
          vi.spyOn(pglite, 'query').mockImplementation((async (
            statement: string,
            params: unknown[]
          ) => {
            if (statement.includes('for no key update')) {
              await query('delete from backfill_records where __id = $1', [second]);
            }
            return query(statement, params);
          }) as never);
        }
        const executionContext = {
          actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        };
        const result = await unitOfWork.withTransaction<ComputedFieldBackfillBatchResult>(
          executionContext,
          (context) =>
            service.executeSyncMany(context, { table, fields: [field], recordBatch: { size: 2 } })
        );

        expect(result._unsafeUnwrap({ withStackTrace: true }).batch).toEqual({
          recordCount: 2,
          lockedRecordCount: deleteLastSelected ? 1 : 2,
          lastRecordId: second,
          hasMore: true,
        });
        const rows = await sql`select __id, result from backfill_records order by __id`.execute(db);
        expect(rows.rows).toEqual([
          { __id: first, result: 3 },
          ...(deleteLastSelected ? [] : [{ __id: second, result: 3 }]),
          { __id: third, result: null },
        ]);
        const exhausted = await service.executeSyncMany({} as IExecutionContext, {
          table,
          fields: [field],
          recordBatch: { cursor: third, size: 2 },
        });
        expect(exhausted._unsafeUnwrap({ withStackTrace: true }).batch).toMatchObject({
          recordCount: 0,
          lockedRecordCount: 0,
          hasMore: false,
        });
      } finally {
        await db.destroy();
      }
    }
  );
});

describe('ComputedFieldBackfillService with a stage queue', () => {
  const transaction = { transaction: { kind: 'unitOfWorkTransaction' } } as IExecutionContext;
  const fieldIds = ['g', 'h', 'i', 'j'].map((letter) => `fld${letter.repeat(16)}`);
  const [first, second, dependent, unrelated] = fieldIds.map((id) => createComputedField(id));
  const source = createTestTable();
  const target = createTestTable(FOREIGN_TABLE_ID, `bse${'z'.repeat(16)}`);
  const createQueue = () =>
    new BackfillStageQueue([
      {
        fromFieldId: first!.id(),
        toFieldId: dependent!.id(),
        fromTableId: source.id(),
        toTableId: target.id(),
        order: 1,
      },
    ]);

  it('holds back what reads from a queued backfill and runs the rest right away', async () => {
    const service = createService();
    const executeSyncMany = vi
      .spyOn(service, 'executeSyncMany')
      .mockImplementation(async (_context, { fields }) => ok({ fields }));
    const queue = createQueue();

    for (const stage of [
      { table: source, fields: [first!, second!] },
      { table: target, fields: [dependent!] },
      { table: createTestTable(`tbl${'e'.repeat(16)}`), fields: [unrelated!] },
    ]) {
      const result = await service.backfillMany(transaction, { ...stage, queue });
      expect(result._unsafeUnwrap()).toEqual({ fields: stage.fields });
    }

    expect(queue.chains).toEqual([
      [
        { table: source, fields: [first, second] },
        { table: target, fields: [dependent] },
      ],
    ]);
    expect(executeSyncMany.mock.calls.map(([, { fields }]) => fields)).toEqual([[unrelated]]);
    expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
  });

  it('queues large tables too', async () => {
    const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
    mockRowEstimate(service, 5001);
    const queue = createQueue();

    await service.backfillMany(transaction, { table: source, fields: [first!], queue });

    expect(queue.chains).toEqual([[{ table: source, fields: [first] }]]);
    expect(service['outbox'].enqueueFieldBackfill).not.toHaveBeenCalled();
  });

  it('enqueues one task per chain, with the later stages in it', async () => {
    const service = createService();
    const queue = createQueue();
    queue.add({ table: source, fields: [first!, second!] });
    queue.add({ table: target, fields: [dependent!] });
    const other = createTestTable(`tbl${'e'.repeat(16)}`);
    queue.add({ table: other, fields: [unrelated!] });

    expect((await service.enqueueStages(transaction, queue)).isOk()).toBe(true);

    const tasks = vi
      .mocked(service['outbox'].enqueueFieldBackfill)
      .mock.calls.map(([task]) => task);
    expect(tasks).toEqual([
      expect.objectContaining({
        baseId: BASE_ID,
        tableId: HOST_TABLE_ID,
        fieldIds: fieldIds.slice(0, 2),
        stageChain: {
          remainingStages: [
            {
              baseId: `bse${'z'.repeat(16)}`,
              tableId: FOREIGN_TABLE_ID,
              fieldIds: [fieldIds[2]],
            },
          ],
        },
      }),
      expect.objectContaining({ tableId: `tbl${'e'.repeat(16)}`, fieldIds: [fieldIds[3]] }),
    ]);
    expect(tasks[1]).not.toHaveProperty('stageChain');
  });
});

describe('collectBackfillLockTableNames', () => {
  const lockTable = (dbTableName: string, fkHosts: ReadonlyArray<string>) =>
    ({
      dbTableName: () => ok({ value: () => ok(dbTableName) }),
      getFields: () =>
        fkHosts.map((fkHostTableName) => ({
          type: () => ({ equals: () => true }),
          fkHostTableName: () => ({ value: () => ok(fkHostTableName) }),
        })),
    }) as unknown as Table;

  it('locks completed-base link storage and skips a retained foreign-base host', () => {
    const foreignBase = `bse${'z'.repeat(16)}`;
    const table = lockTable(`${BASE_ID}.${HOST_TABLE_ID}`, [
      `${BASE_ID}.${FOREIGN_TABLE_ID}`,
      `${BASE_ID}.junction_${FIELD_ID}_${SYMMETRIC_FIELD_ID}`,
      `${foreignBase}.${FOREIGN_TABLE_ID}`,
    ]);

    expect(collectBackfillLockTableNames([table])).toEqual(
      [
        `${BASE_ID}.${HOST_TABLE_ID}`,
        `${BASE_ID}.${FOREIGN_TABLE_ID}`,
        `${BASE_ID}.junction_${FIELD_ID}_${SYMMETRIC_FIELD_ID}`,
      ].sort()
    );
  });
});
