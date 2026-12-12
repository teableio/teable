import { PostgresUnitOfWorkTransaction } from '@teable/v2-adapter-db-postgres-shared';
import {
  ActorId,
  BaseId,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  FormulaExpression,
  Table,
  TableName,
  domainError,
  startOperationAttribution,
} from '@teable/v2-core';
import { Pg16TypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import { err } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createPGliteDb,
  type PGliteTestDb,
} from '../../schema/visitors/__tests__/helpers/createPGliteDb';
import { BackfillStageQueue } from './BackfillStageQueue';
import { ComputedFieldBackfillService } from './ComputedFieldBackfillService';

const nameId = `fld${'a'.repeat(16)}`;

const makeTable = () => {
  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap())
    .withDbTableName(DbTableName.rehydrate('public.notes')._unsafeUnwrap())
    .withName(TableName.create('Notes')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(FieldId.create(nameId)._unsafeUnwrap())
    .withName(FieldName.create('Name')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .formula()
    .withName(FieldName.create('Upper')._unsafeUnwrap())
    .withExpression(FormulaExpression.create(`UPPER({${nameId}})`)._unsafeUnwrap())
    .done();
  builder.view().defaultGrid().done();
  const table = builder.build()._unsafeUnwrap({ withStackTrace: true });
  for (const [index, column] of ['name', 'upper'].entries()) {
    table
      .getFields()
      [index]!.setDbFieldName(DbFieldName.rehydrate(column)._unsafeUnwrap())
      ._unsafeUnwrap();
  }
  return { table, formula: table.getFields()[1]! };
};

/** A queued stage is written to the outbox only after the rest of its cascade (T8826). */
describe('field backfill queue after a failed backfill', () => {
  let data: PGliteTestDb;

  beforeEach(async () => {
    data = await createPGliteDb();
    await data.pglite.exec(`
      CREATE TABLE notes (__id text PRIMARY KEY, __version integer, name text, upper text);
      INSERT INTO notes VALUES ('rec0000000000000001', 1, 'one');
    `);
  });

  afterEach(() => data.db.destroy());

  const backfillInTransaction = async (
    prepare: (service: ComputedFieldBackfillService) => void = () => undefined
  ) => {
    const { table, formula } = makeTable();
    const service = new ComputedFieldBackfillService(
      { find: vi.fn() } as never,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      {} as never,
      data.db,
      {} as never,
      {} as never,
      { mode: 'sync', hybridThreshold: 10000 },
      new Pg16TypeValidationStrategy()
    );
    prepare(service);
    const queue = new BackfillStageQueue([]);
    const transaction = await data.db.startTransaction().execute();
    try {
      const result = await service.backfillMany(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
          transaction: new PostgresUnitOfWorkTransaction(transaction, 'data'),
        },
        { table, fields: [formula], queue }
      );
      return { result, queue };
    } finally {
      await transaction.rollback().execute();
    }
  };

  it('returns the error that broke the transaction, which decides about its retry', async () => {
    await data.pglite.exec(`
      CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$;
      CREATE TRIGGER fail BEFORE UPDATE ON notes FOR EACH ROW EXECUTE FUNCTION fail();
    `);

    const { result, queue } = await backfillInTransaction();

    expect(result._unsafeUnwrapErr()).toMatchObject({
      message: expect.stringContaining('deadlock detected'),
      details: { pgCode: '40P01' },
    });
    expect(queue.chains).toEqual([]);
  });

  it('queues the stage while the transaction can still write', async () => {
    const { result, queue } = await backfillInTransaction((service) => {
      vi.spyOn(service, 'executeSyncMany').mockResolvedValue(
        err(domainError.infrastructure({ message: 'metadata database is not reachable' }))
      );
    });

    expect(result.isOk()).toBe(true);
    expect(queue.chains).toHaveLength(1);
  });
});
