import {
  ActorId,
  BaseId,
  FieldName,
  Table,
  TableId,
  TableName,
  domainError,
  err,
  ok,
  startOperationAttribution,
} from '@teable/v2-core';
import type { IExecutionContext, ITableRepository } from '@teable/v2-core';
import { describe, expect, it, vi } from 'vitest';

import type { ComputedFieldBackfillService } from '../ComputedFieldBackfillService';
import { ComputedFieldCascadeAfterSchemaUpdate } from '../ComputedFieldCascadeAfterSchemaUpdate';
import type { ComputedUpdatePlan, ComputedUpdatePlanner } from '../ComputedUpdatePlanner';

const createTable = () => {
  const baseId = BaseId.generate()._unsafeUnwrap();
  const tableId = TableId.generate()._unsafeUnwrap();
  const builder = Table.builder()
    .withBaseId(baseId)
    .withId(tableId)
    .withName(TableName.create('CascadeTable')._unsafeUnwrap());

  builder.field().singleLineText().withName(FieldName.create('A')._unsafeUnwrap()).done();
  builder.field().singleLineText().withName(FieldName.create('B')._unsafeUnwrap()).done();
  builder.view().defaultGrid().done();

  return builder.build()._unsafeUnwrap();
};

describe('ComputedFieldCascadeAfterSchemaUpdate', () => {
  it('deduplicates backfill for the same field across self/value/plan stages', async () => {
    const table = createTable();
    const targetFieldId = table.getFields()[0]!.id();

    const plan: ComputedUpdatePlan = {
      baseId: table.baseId(),
      seedTableId: table.id(),
      seedRecordIds: [],
      extraSeedRecords: [],
      steps: [
        {
          tableId: table.id(),
          level: 0,
          fieldIds: [targetFieldId],
        },
      ],
      edges: [],
      estimatedComplexity: 1,
      changeType: 'update',
      sameTableBatches: [],
    };

    const planner: Pick<ComputedUpdatePlanner, 'plan'> = {
      plan: vi.fn(async () => ok(plan)),
    };

    const backfillService: Pick<ComputedFieldBackfillService, 'backfillMany'> = {
      backfillMany: vi.fn(async (_context, input) => ok({ fields: input.fields })),
    };

    const tableRepository: Pick<ITableRepository, 'findOne'> = {
      findOne: vi.fn(),
    };

    const service = new ComputedFieldCascadeAfterSchemaUpdate(
      planner as ComputedUpdatePlanner,
      backfillService as ComputedFieldBackfillService,
      tableRepository as ITableRepository
    );

    const context: IExecutionContext = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('usr_test')._unsafeUnwrap(),
    };

    const result = await service.cascade(context, {
      table,
      selfBackfillFieldIds: [targetFieldId],
      valueChangedFieldIds: [targetFieldId],
      deferredBackfillFieldIds: [],
      hasDbStorageTypeChange: false,
    });

    expect(result.isOk()).toBe(true);
    expect(backfillService.backfillMany).toHaveBeenCalledTimes(1);
  });

  it('backfills downstream planned fields after a changed field was already self-backfilled', async () => {
    const table = createTable();
    const changedFieldId = table.getFields()[0]!.id();
    const downstreamFieldId = table.getFields()[1]!.id();

    const plan: ComputedUpdatePlan = {
      baseId: table.baseId(),
      seedTableId: table.id(),
      seedRecordIds: [],
      extraSeedRecords: [],
      steps: [
        {
          tableId: table.id(),
          level: 0,
          fieldIds: [changedFieldId],
        },
        {
          tableId: table.id(),
          level: 1,
          fieldIds: [downstreamFieldId],
        },
      ],
      edges: [],
      estimatedComplexity: 2,
      changeType: 'update',
      sameTableBatches: [],
    };

    const planner: Pick<ComputedUpdatePlanner, 'plan'> = {
      plan: vi.fn(async () => ok(plan)),
    };

    const backfillService: Pick<ComputedFieldBackfillService, 'backfillMany'> = {
      backfillMany: vi.fn(async (_context, input) => ok({ fields: input.fields })),
    };

    const tableRepository: Pick<ITableRepository, 'findOne'> = {
      findOne: vi.fn(),
    };

    const service = new ComputedFieldCascadeAfterSchemaUpdate(
      planner as ComputedUpdatePlanner,
      backfillService as ComputedFieldBackfillService,
      tableRepository as ITableRepository
    );

    const context: IExecutionContext = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('usr_test')._unsafeUnwrap(),
    };

    const result = await service.cascade(context, {
      table,
      selfBackfillFieldIds: [changedFieldId],
      valueChangedFieldIds: [changedFieldId],
    });

    expect(result.isOk()).toBe(true);
    expect(backfillService.backfillMany).toHaveBeenCalledTimes(2);
    expect(backfillService.backfillMany).toHaveBeenLastCalledWith(
      context,
      expect.objectContaining({
        fields: [table.getFields()[1]],
      })
    );
  });

  it('keeps planned fields when the earlier changed-field backfill skipped them', async () => {
    const table = createTable();
    const changedFieldId = table.getFields()[0]!.id();

    const plan: ComputedUpdatePlan = {
      baseId: table.baseId(),
      seedTableId: table.id(),
      seedRecordIds: [],
      extraSeedRecords: [],
      steps: [
        {
          tableId: table.id(),
          level: 0,
          fieldIds: [changedFieldId],
        },
      ],
      edges: [],
      estimatedComplexity: 1,
      changeType: 'update',
      sameTableBatches: [],
    };

    const planner: Pick<ComputedUpdatePlanner, 'plan'> = {
      plan: vi.fn(async () => ok(plan)),
    };

    const backfillService: Pick<ComputedFieldBackfillService, 'backfillMany'> = {
      backfillMany: vi
        .fn()
        .mockResolvedValueOnce(ok({ fields: [] }))
        .mockImplementation(async (_context, input) => ok({ fields: input.fields })),
    };

    const tableRepository: Pick<ITableRepository, 'findOne'> = {
      findOne: vi.fn(),
    };

    const service = new ComputedFieldCascadeAfterSchemaUpdate(
      planner as ComputedUpdatePlanner,
      backfillService as ComputedFieldBackfillService,
      tableRepository as ITableRepository
    );

    const context: IExecutionContext = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('usr_test')._unsafeUnwrap(),
    };

    const result = await service.cascade(context, {
      table,
      selfBackfillFieldIds: [],
      valueChangedFieldIds: [changedFieldId],
    });

    expect(result.isOk()).toBe(true);
    expect(backfillService.backfillMany).toHaveBeenCalledTimes(2);
    expect(backfillService.backfillMany).toHaveBeenNthCalledWith(
      1,
      context,
      expect.objectContaining({
        fields: [table.getFields()[0]],
      })
    );
    expect(backfillService.backfillMany).toHaveBeenNthCalledWith(
      2,
      context,
      expect.objectContaining({
        fields: [table.getFields()[0]],
      })
    );
  });

  describe('with stages that wait for the outbox', () => {
    const createCascade = (
      table: Table,
      backfillMany: ComputedFieldBackfillService['backfillMany']
    ) => {
      const plan: ComputedUpdatePlan = {
        baseId: table.baseId(),
        seedTableId: table.id(),
        seedRecordIds: [],
        extraSeedRecords: [],
        steps: table
          .getFields()
          .map((field, level) => ({ tableId: table.id(), level, fieldIds: [field.id()] })),
        edges: [],
        estimatedComplexity: 2,
        changeType: 'update',
        sameTableBatches: [],
      };
      const enqueueStages = vi.fn<ComputedFieldBackfillService['enqueueStages']>(async () =>
        ok(undefined)
      );
      const service = new ComputedFieldCascadeAfterSchemaUpdate(
        { plan: vi.fn(async () => ok(plan)) } as unknown as ComputedUpdatePlanner,
        { backfillMany, enqueueStages } as unknown as ComputedFieldBackfillService,
        { findOne: vi.fn() } as unknown as ITableRepository
      );
      const changedFieldId = table.getFields()[0]!.id();
      return {
        enqueueStages,
        cascade: (transaction?: IExecutionContext['transaction']) =>
          service.cascade(
            {
              operationAttribution: startOperationAttribution(),
              actorId: ActorId.create('usr_test')._unsafeUnwrap(),
              transaction,
            },
            { table, selfBackfillFieldIds: [changedFieldId], valueChangedFieldIds: [] }
          ),
      };
    };

    it('enqueues them once, after the last backfill', async () => {
      const table = createTable();
      const backfillMany = vi.fn<ComputedFieldBackfillService['backfillMany']>(
        async (_context, { table, fields, queue }) => {
          queue!.add({ table, fields });
          return ok({ fields });
        }
      );
      const { cascade, enqueueStages } = createCascade(table, backfillMany);

      expect((await cascade()).isOk()).toBe(true);

      expect(backfillMany).toHaveBeenCalledTimes(2);
      expect(enqueueStages).toHaveBeenCalledTimes(1);
      expect(enqueueStages.mock.calls[0]![1].chains).toEqual([
        table.getFields().map((field) => ({ table, fields: [field] })),
      ]);
      expect(enqueueStages.mock.invocationCallOrder[0]).toBeGreaterThan(
        backfillMany.mock.invocationCallOrder[1]!
      );
    });

    it.each([
      { transaction: undefined, enqueued: 1 },
      { transaction: { kind: 'unitOfWorkTransaction' } as const, enqueued: 0 },
    ])(
      'returns the error of a later stage and enqueues $enqueued chain(s) with transaction $transaction',
      async ({ transaction, enqueued }) => {
        const failure = domainError.infrastructure({ message: 'column is missing' });
        const backfillMany = vi
          .fn<ComputedFieldBackfillService['backfillMany']>()
          .mockImplementationOnce(async (_context, { table, fields, queue }) => {
            queue!.add({ table, fields });
            return ok({ fields });
          })
          .mockResolvedValueOnce(err(failure));
        const { cascade, enqueueStages } = createCascade(createTable(), backfillMany);

        expect((await cascade(transaction))._unsafeUnwrapErr()).toBe(failure);

        expect(enqueueStages).toHaveBeenCalledTimes(enqueued);
      }
    );
  });
});
