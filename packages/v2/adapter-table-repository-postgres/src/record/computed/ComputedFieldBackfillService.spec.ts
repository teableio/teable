import {
  BaseId,
  CellValueMultiplicity,
  CellValueType,
  DbFieldName,
  FieldId,
  FieldName,
  FormulaExpression,
  FormulaMeta,
  TableId,
  createFormulaField,
  domainError,
  type Field,
  type IExecutionContext,
  type Table,
} from '@teable/v2-core';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { BackfillStageQueue } from './BackfillStageQueue';
import {
  collectBackfillLockTableNames,
  ComputedFieldBackfillService,
  defaultFieldBackfillConfig,
  type FieldBackfillConfig,
} from './ComputedFieldBackfillService';

const BASE_ID = `bse${'a'.repeat(16)}`;
const HOST_TABLE_ID = `tbl${'b'.repeat(16)}`;
const FOREIGN_TABLE_ID = `tbl${'c'.repeat(16)}`;
const FOREIGN_TABLE_DB_NAME = 'table2_216';
const FIELD_ID = `fld${'d'.repeat(16)}`;
const SYMMETRIC_FIELD_ID = `fld${'f'.repeat(16)}`;
const LINK_VALUE_COLUMN = 'Link_value';

const createTestTable = (tableId = HOST_TABLE_ID, inBase = BASE_ID): Table => {
  const id = TableId.create(tableId)._unsafeUnwrap();
  const baseId = BaseId.create(inBase)._unsafeUnwrap();
  return {
    id: () => id,
    baseId: () => baseId,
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

const createService = (config: FieldBackfillConfig = { mode: 'sync', hybridThreshold: 5000 }) =>
  new ComputedFieldBackfillService(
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
    {} as never,
    {
      enqueueFieldBackfill: vi.fn(async () => ok({ taskId: 'cuo_test', merged: false })),
    } as never,
    {} as never,
    config,
    {} as never
  );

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

  it('enqueues multi-field transaction backfills instead of building one wide sync query', async () => {
    const service = createService();
    const table = createTestTable();
    const fieldA = createComputedField(`fld${'g'.repeat(16)}`);
    const fieldB = createComputedField(`fld${'h'.repeat(16)}`);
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

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).not.toHaveBeenCalled();
    expect((service as any).logger.info).toHaveBeenCalledWith(
      'computed:backfillMany:transaction_enqueue',
      expect.objectContaining({
        tableId: HOST_TABLE_ID,
        fieldIds: [`fld${'g'.repeat(16)}`, `fld${'h'.repeat(16)}`],
      })
    );
    expect((service as any).outbox.enqueueFieldBackfill).toHaveBeenCalledTimes(1);
  });

  it('keeps hybrid field backfill synchronous for small tables', async () => {
    const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
    const table = createTestTable();
    const field = createComputedField();
    const estimateTableRowCount = vi.spyOn(service as any, 'estimateTableRowCount');
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    estimateTableRowCount.mockResolvedValueOnce(10);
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
    const estimateTableRowCount = vi.spyOn(service as any, 'estimateTableRowCount');
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    estimateTableRowCount.mockResolvedValueOnce(5001);

    const result = await service.backfillMany({} as IExecutionContext, {
      table,
      fields: [field],
    });

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).not.toHaveBeenCalled();
    expect((service as any).outbox.enqueueFieldBackfill).toHaveBeenCalledTimes(1);
  });

  it('enqueues hybrid transaction backfill when table row estimate is unavailable', async () => {
    const service = createService({ mode: 'hybrid', hybridThreshold: 5000 });
    const table = createTestTable();
    const field = createComputedField();
    const estimateTableRowCount = vi.spyOn(service as any, 'estimateTableRowCount');
    const executeSyncMany = vi.spyOn(service, 'executeSyncMany');

    estimateTableRowCount.mockResolvedValueOnce(undefined);

    const result = await service.backfillMany(
      {
        transaction: { kind: 'unitOfWorkTransaction' },
      } as IExecutionContext,
      {
        table,
        fields: [field],
      }
    );

    expect(result.isOk()).toBe(true);
    expect(executeSyncMany).not.toHaveBeenCalled();
    expect((service as any).logger.warn).toHaveBeenCalledWith(
      'computed:backfill:row_count_estimate_unavailable',
      expect.objectContaining({
        tableId: HOST_TABLE_ID,
        mode: 'hybrid',
        fallback: 'async',
        inTransaction: true,
      })
    );
    expect((service as any).outbox.enqueueFieldBackfill).toHaveBeenCalledTimes(1);
  });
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
    vi.spyOn(service as any, 'estimateTableRowCount').mockResolvedValue(5001);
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
