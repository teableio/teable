import { Logger } from '@nestjs/common';
import { domainError } from '@teable/v2-core';
import type { Job } from 'bullmq';
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIELD_TRASH_UNDO_TYPE, SWEEP_HELD_FIELD_TRASH_SQL } from '../field-trash-record';
import { FieldTrashUndoCleanupProcessor } from './field-trash-undo-cleanup.processor';
import type { IFieldTrashUndoCleanupJob } from './field-trash-undo-cleanup.service';
import { FieldTrashUndoCleanupService } from './field-trash-undo-cleanup.service';

describe('field trash undo cleanup', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('booking', () => {
    it('books a job for after the values expired, with time for the hold to commit', () => {
      const add = vi.fn().mockResolvedValue({});
      new FieldTrashUndoCleanupService({ add } as never).schedule('tbl1', 60);

      expect(add).toHaveBeenCalledExactlyOnceWith(
        'field-trash-undo-cleanup',
        { tableId: 'tbl1' },
        expect.objectContaining({ delay: (60 + 300) * 1000, attempts: 8 })
      );
      // A shared id would drop the booking while an earlier job of the table is running.
      expect(add.mock.calls[0]![2]).not.toHaveProperty('jobId');
    });

    it('does not fail what held the values when the queue is unreachable', async () => {
      const add = vi.fn().mockRejectedValue(new Error('queue unreachable'));
      new FieldTrashUndoCleanupService({ add } as never).schedule('tbl1', 60);

      await vi.waitFor(() =>
        expect(Logger.prototype.warn).toHaveBeenCalledWith(
          expect.stringContaining('queue unreachable')
        )
      );
    });
  });

  describe('run', () => {
    const job = { data: { tableId: 'tbl1' } } as Job<IFieldTrashUndoCleanupJob>;
    const setup = (undoExpirationTime = 86400) => {
      const findUnique = vi.fn().mockResolvedValue({ id: 'tbl1' });
      const assertTableWritable = vi.fn().mockResolvedValue(undefined);
      const execute = vi.fn().mockResolvedValue(2);
      const dataPrismaTransactionForTable = vi.fn(
        async (_tableId: string, fn: (prisma: unknown) => Promise<number>) =>
          fn({ $executeRawUnsafe: execute })
      );
      const release = vi.fn().mockResolvedValue(undefined);
      const acquire = vi.fn().mockResolvedValue(ok({ tableIds: ['tbl1'], release }));
      const processor = new FieldTrashUndoCleanupProcessor(
        { tableMeta: { findUnique } } as never,
        { dataPrismaTransactionForTable } as never,
        { assertTableWritable } as never,
        { getContainerForTable: async () => ({ resolve: () => ({ acquire }) }) } as never,
        { undoExpirationTime, bigTransactionTimeout: 1000 } as never
      );
      return {
        processor,
        findUnique,
        assertTableWritable,
        execute,
        dataPrismaTransactionForTable,
        acquire,
        release,
      };
    };

    it.each([
      ['what no undo can read any more', 86400, 86700],
      ['all that a former setting held', 0, 0],
    ])('removes %s, in the database of the table', async (_what, undoExpirationTime, seconds) => {
      const { processor, execute, dataPrismaTransactionForTable } = setup(undoExpirationTime);

      expect(await processor.process(job)).toBe(2);
      expect(dataPrismaTransactionForTable.mock.calls[0]![0]).toBe('tbl1');
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        SWEEP_HELD_FIELD_TRASH_SQL,
        'tbl1',
        FIELD_TRASH_UNDO_TYPE,
        seconds
      );
    });

    it('has nothing to do for a table deleted for good', async () => {
      const { processor, findUnique, assertTableWritable, execute } = setup();
      findUnique.mockResolvedValue(null);

      expect(await processor.process(job)).toBe(0);
      expect(assertTableWritable).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it('leaves a table that is moving to another database to a later attempt', async () => {
      const { processor, assertTableWritable, execute } = setup();
      assertTableWritable.mockRejectedValue(new Error('moving'));

      await expect(processor.process(job)).rejects.toThrow('moving');
      expect(execute).not.toHaveBeenCalled();
    });

    it('removes nothing while an undo restores fields of the table', async () => {
      const { processor, acquire, dataPrismaTransactionForTable, execute, release } = setup();
      acquire.mockResolvedValueOnce(err(domainError.conflict({ message: 'busy' })));

      await expect(processor.process(job)).rejects.toThrow('busy');
      expect(execute).not.toHaveBeenCalled();

      // A later attempt keeps the next undo waiting until it is through.
      expect(await processor.process(job)).toBe(2);
      expect(acquire.mock.lastCall!.slice(1, 3)).toEqual([['tbl1'], 'shared']);
      expect(acquire).toHaveBeenCalledBefore(dataPrismaTransactionForTable);
      expect(release).toHaveBeenCalledAfter(execute);
    });
  });
});
