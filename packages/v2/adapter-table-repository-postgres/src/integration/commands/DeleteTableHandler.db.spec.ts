/* eslint-disable @typescript-eslint/naming-convention */
import { v2PostgresDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  createV2PostgresPgliteDb,
  registerV2PostgresPgliteDb,
  v2DataDbTokens,
} from '@teable/v2-adapter-db-postgres-pglite';
import { createV2NodeTestContainer } from '@teable/v2-container-node-test';
import {
  ActorId,
  CreateRecordCommand,
  type CreateRecordResult,
  domainError,
  err,
  ok,
  CreateTableCommand,
  DeleteTableCommand,
  FieldId,
  type LinkField,
  Table,
  TableId,
  type CreateTableResult,
  type DeleteTableResult,
  type ICommandBus,
  type ITableMapper,
  type ITableRepository,
  type ITableSchemaRepository,
  v2CoreTokens,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureV1MetaSchema } from '../../../../adapter-repository-postgres/src/db/schema';
import { getV2NodeTestContainer, setV2NodeTestContainer } from '../testkit/v2NodeTestContainer';

const relationExists = async (
  db: Kysely<V1TeableDatabase>,
  qualifiedName: string
): Promise<boolean> => {
  const [schema, tableName] = qualifiedName.split('.');
  const result = await sql<{ exists: boolean }>`
    SELECT to_regclass(${`"${schema}"."${tableName}"`}) IS NOT NULL AS exists
  `.execute(db);
  return result.rows[0]?.exists ?? false;
};

const byodbSchema = 'teable_0123456789abcdef';

/**
 * Meta and data live in separate PGlite databases, matching the BYODB routing the
 * deletion intent has to survive on its own.
 */
const createSplitTestContainer = async (dataSchema = 'public') => {
  await getV2NodeTestContainer().dispose();
  const test = await createV2NodeTestContainer({
    connectionString: 'memory://',
    registerDb: async (container, config) => {
      await registerV2PostgresPgliteDb(container, config);
      const connection = await createV2PostgresPgliteDb<V1TeableDatabase>(config);
      await connection.schema.createSchema(dataSchema).ifNotExists().execute();
      await connection.transaction().execute(async (tx) => {
        await sql`SET LOCAL search_path TO ${sql.id(dataSchema)}, public`.execute(tx);
        await ensureV1MetaSchema(tx);
      });
      // Match the production data pool: only query builders carry the schema outside a transaction.
      const dataDb = connection.withSchema(dataSchema);
      // Distinct identities are required: equal configs deliberately share a
      // transaction even when the adapter receives different DB objects.
      const dataConfig = {
        ...config,
        pg: { ...config.pg, connectionString: 'memory://data', schema: dataSchema },
      };
      container.registerInstance(v2DataDbTokens.db, dataDb);
      container.registerInstance(v2DataDbTokens.config, dataConfig);
      container.registerInstance(v2PostgresDbTokens.db, dataDb);
      container.registerInstance(v2PostgresDbTokens.config, dataConfig);
    },
  });
  setV2NodeTestContainer(test);
  return test;
};

const markInterruptedDeletion = async (
  metaDb: Kysely<V1TeableDatabase>,
  tableId: string,
  baseId: string,
  deletionId: string | null
) => {
  await sql`UPDATE table_meta SET provision_state = 'deleting' WHERE id = ${tableId}`.execute(
    metaDb
  );
  const payload = JSON.stringify(deletionId ? { mode: 'soft', deletionId } : { mode: 'soft' });
  await sql`
    INSERT INTO schema_operation (
      id, type, status, phase, resource_type, resource_id, base_id, table_id,
      idempotency_key, payload, attempts, max_attempts, next_run_at, created_time, created_by
    ) VALUES (
      ${`sgo${deletionId ?? 'pre-upgrade'}`}, 'table.delete', 'pending', 'deleting',
      'table', ${tableId}, ${baseId}, ${tableId},
      ${`${deletionId ?? 'pre-upgrade'}:table:${tableId}`}, ${payload}::jsonb,
      0, 8, now(), now(), 'system'
    )
  `.execute(metaDb);
};

/** A split-database table whose deletion intent committed without its data. */
const createInterruptedTarget = async (deletionId: string | null) => {
  const test = await createSplitTestContainer(byodbSchema);
  const { container, baseId, metaDb, dataDb } = test;
  expect(await relationExists(dataDb, 'public.table_trash')).toBe(false);
  const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
  const context = {
    operationAttribution: startOperationAttribution(),
    actorId: ActorId.create('system')._unsafeUnwrap(),
  };
  const created = await commandBus.execute<CreateTableCommand, CreateTableResult>(
    context,
    CreateTableCommand.create({
      baseId: baseId.toString(),
      name: 'Interrupted',
      fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
    })._unsafeUnwrap()
  );
  const table = created._unsafeUnwrap().table;
  const tableId = table.id().toString();
  await markInterruptedDeletion(metaDb, tableId, baseId.toString(), deletionId);
  return { commandBus, context, baseId, metaDb, dataDb, tableId, deletionId };
};

describe('DeleteTableHandler (db)', () => {
  beforeEach(async () => {
    setV2NodeTestContainer(await createV2NodeTestContainer());
  });

  it.each([
    { relationship: 'manyMany', isOneWay: false, label: 'symmetric many-many' },
    { relationship: 'oneMany', isOneWay: true, label: 'one-way one-many' },
  ] as const)(
    'permanently deletes a table with a self $label link and its owned junction',
    async ({ relationship, isOneWay }) => {
      const { container, baseId } = getV2NodeTestContainer();
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
      const context = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      };

      const unrelatedResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
        context,
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'Unrelated table',
          fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        })._unsafeUnwrap()
      );
      const unrelatedTable = unrelatedResult._unsafeUnwrap().table;

      const tableId = TableId.generate()._unsafeUnwrap();
      const primaryFieldId = FieldId.generate()._unsafeUnwrap();
      const selfLinkFieldId = FieldId.generate()._unsafeUnwrap();
      const createResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
        context,
        CreateTableCommand.create({
          baseId: baseId.toString(),
          tableId: tableId.toString(),
          name: 'Self links',
          fields: [
            {
              type: 'singleLineText',
              id: primaryFieldId.toString(),
              name: 'Name',
              isPrimary: true,
            },
            {
              type: 'link',
              id: selfLinkFieldId.toString(),
              name: 'Related records',
              options: {
                relationship,
                foreignTableId: tableId.toString(),
                lookupFieldId: primaryFieldId.toString(),
                isOneWay,
              },
            },
          ],
        })._unsafeUnwrap()
      );
      const table = createResult._unsafeUnwrap().table;
      const selfLink = table
        .getField((field) => field.id().equals(selfLinkFieldId))
        ._unsafeUnwrap();
      expect(selfLink.type().toString()).toBe('link');
      const junctionName = (selfLink as LinkField).fkHostTableNameString()._unsafeUnwrap();
      const tableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
      const unrelatedTableName = unrelatedTable
        .dbTableName()
        ._unsafeUnwrap()
        .value()
        ._unsafeUnwrap();

      expect(await relationExists(db, tableName)).toBe(true);
      expect(await relationExists(db, junctionName)).toBe(true);
      expect(await relationExists(db, unrelatedTableName)).toBe(true);

      const deleteResult = await commandBus.execute<DeleteTableCommand, DeleteTableResult>(
        context,
        DeleteTableCommand.create({
          baseId: baseId.toString(),
          tableId: tableId.toString(),
          mode: 'permanent',
        })._unsafeUnwrap()
      );
      deleteResult._unsafeUnwrap();

      expect(await relationExists(db, tableName)).toBe(false);
      expect(await relationExists(db, junctionName)).toBe(false);
      expect(await relationExists(db, unrelatedTableName)).toBe(true);
    }
  );

  it('refuses to cascade from owned junction storage into an external view', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const tableId = TableId.generate()._unsafeUnwrap();
    const primaryFieldId = FieldId.generate()._unsafeUnwrap();
    const selfLinkFieldId = FieldId.generate()._unsafeUnwrap();

    const createResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
      context,
      CreateTableCommand.create({
        baseId: baseId.toString(),
        tableId: tableId.toString(),
        name: 'Protected self links',
        fields: [
          {
            type: 'singleLineText',
            id: primaryFieldId.toString(),
            name: 'Name',
            isPrimary: true,
          },
          {
            type: 'link',
            id: selfLinkFieldId.toString(),
            name: 'Related records',
            options: {
              relationship: 'manyMany',
              foreignTableId: tableId.toString(),
              lookupFieldId: primaryFieldId.toString(),
              isOneWay: true,
            },
          },
        ],
      })._unsafeUnwrap()
    );
    const table = createResult._unsafeUnwrap().table;
    const selfLink = table
      .getField((field) => field.id().equals(selfLinkFieldId))
      ._unsafeUnwrap() as LinkField;
    const junctionName = selfLink.fkHostTableNameString()._unsafeUnwrap();
    const tableName = table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const [junctionSchema, junctionTable] = junctionName.split('.');
    const externalViewName = `external_${tableId.toString()}`;
    await sql
      .raw(
        `CREATE VIEW "${junctionSchema}"."${externalViewName}" AS SELECT * FROM "${junctionSchema}"."${junctionTable}"`
      )
      .execute(db);
    const externalView = `${junctionSchema}.${externalViewName}`;

    const incomingLinkId = FieldId.generate()._unsafeUnwrap();
    const referencingResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
      context,
      CreateTableCommand.create({
        baseId: baseId.toString(),
        name: 'Incoming reference',
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          {
            type: 'link',
            id: incomingLinkId.toString(),
            name: 'Protected target',
            options: {
              relationship: 'manyMany',
              foreignTableId: tableId.toString(),
              lookupFieldId: primaryFieldId.toString(),
              isOneWay: true,
            },
          },
        ],
      })._unsafeUnwrap()
    );
    const referencingTable = referencingResult._unsafeUnwrap().table;
    const incomingLink = referencingTable
      .getField((field) => field.id().equals(incomingLinkId))
      ._unsafeUnwrap() as LinkField;
    const incomingJunction = incomingLink.fkHostTableNameString()._unsafeUnwrap();
    const referencingPhysicalTable = referencingTable
      .dbTableName()
      ._unsafeUnwrap()
      .value()
      ._unsafeUnwrap();
    const tableRepository = container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
    const mapper = container.resolve<ITableMapper>(v2CoreTokens.tableMapper);
    const referencingSpec = Table.specs(baseId).byId(referencingTable.id()).build()._unsafeUnwrap();
    const readReferencingField = async () => {
      const currentTable = (
        await tableRepository.findOne(context, referencingSpec)
      )._unsafeUnwrap();
      return mapper
        .toDTO(currentTable)
        ._unsafeUnwrap()
        .fields.find((field) => field.id === incomingLinkId.toString());
    };
    const readIncomingStorage = async () => {
      const fieldRow = await db
        .selectFrom('field')
        .select(['type', 'options', 'meta', 'db_field_name', 'db_field_type'])
        .where('id', '=', incomingLinkId.toString())
        .executeTakeFirstOrThrow();
      const [tableSchema, physicalTableName] = referencingPhysicalTable.split('.');
      const column = await sql<{ data_type: string }>`
        SELECT data_type
        FROM information_schema.columns
        WHERE table_schema = ${tableSchema}
          AND table_name = ${physicalTableName}
          AND column_name = ${fieldRow.db_field_name}
      `.execute(db);
      return { fieldRow, column: column.rows[0] };
    };
    const beforeField = await readReferencingField();
    const beforeStorage = await readIncomingStorage();
    expect(beforeField).toMatchObject({
      type: 'link',
      options: {
        foreignTableId: tableId.toString(),
        relationship: 'manyMany',
        isOneWay: true,
      },
    });
    expect(beforeStorage.fieldRow).toMatchObject({ type: 'link', db_field_type: 'JSON' });
    expect(beforeStorage.column).toEqual({ data_type: 'jsonb' });
    expect(await relationExists(db, referencingPhysicalTable)).toBe(true);
    expect(await relationExists(db, incomingJunction)).toBe(true);

    const deleteResult = await commandBus.execute<DeleteTableCommand, DeleteTableResult>(
      context,
      DeleteTableCommand.create({
        baseId: baseId.toString(),
        tableId: tableId.toString(),
        mode: 'permanent',
      })._unsafeUnwrap()
    );

    expect(deleteResult.isErr()).toBe(true);
    expect(await relationExists(db, tableName)).toBe(true);
    expect(await relationExists(db, junctionName)).toBe(true);
    expect(await relationExists(db, externalView)).toBe(true);
    expect(await readReferencingField()).toEqual(beforeField);
    expect(await readIncomingStorage()).toEqual(beforeStorage);
    expect(await relationExists(db, referencingPhysicalTable)).toBe(true);
    expect(await relationExists(db, incomingJunction)).toBe(true);
  });

  it.each(['junction drop', 'metadata settlement'] as const)(
    'keeps split database operations atomic when %s fails',
    async (fault) => {
      const test = await createSplitTestContainer();
      const { container, baseId, metaDb, dataDb } = test;
      expect(metaDb).not.toBe(dataDb);
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const tableRepository = container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
      const schemaRepository = container.resolve<ITableSchemaRepository>(
        v2CoreTokens.tableSchemaRepository
      );
      const context = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      };
      const targetResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
        context,
        CreateTableCommand.create({
          baseId: baseId.toString(),
          name: 'A',
          fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        })._unsafeUnwrap()
      );
      expect(targetResult.isErr() ? targetResult.error : undefined).toBeUndefined();
      const target = targetResult._unsafeUnwrap().table;
      const references = [];
      for (const name of ['B', 'C']) {
        const fieldId = FieldId.generate()._unsafeUnwrap();
        const tableResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
          context,
          CreateTableCommand.create({
            baseId: baseId.toString(),
            name,
            fields: [
              { type: 'singleLineText', name: 'Name', isPrimary: true },
              {
                type: 'link',
                id: fieldId.toString(),
                name: 'A link',
                options: {
                  relationship: 'manyMany',
                  foreignTableId: target.id().toString(),
                  lookupFieldId: target.primaryFieldId().toString(),
                  isOneWay: true,
                },
              },
            ],
          })._unsafeUnwrap()
        );
        expect(tableResult.isErr() ? tableResult.error : undefined).toBeUndefined();
        const table = tableResult._unsafeUnwrap().table;
        const link = table
          .getField((field) => field.id().equals(fieldId))
          ._unsafeUnwrap() as LinkField;
        references.push({
          table,
          fieldId,
          junction: link.fkHostTableNameString()._unsafeUnwrap(),
          physicalTable: table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap(),
        });
      }
      const [first, second] = references;
      if (fault === 'metadata settlement') {
        const insert = async (table: Table, fields: Record<string, unknown>) => {
          const result = await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
            context,
            CreateRecordCommand.create({
              tableId: table.id().toString(),
              fields,
            })._unsafeUnwrap()
          );
          return result._unsafeUnwrap().record.id().toString();
        };
        const originalIds = [
          await insert(target, { [target.primaryFieldId().toString()]: 'Same title' }),
          await insert(target, { [target.primaryFieldId().toString()]: 'Same title' }),
        ];
        await insert(first.table, {
          [first.fieldId.toString()]: originalIds.map((id) => ({ id })),
        });
        const normal = tableRepository.setProvisionState!.bind(tableRepository);
        let injected = false;
        const interrupted = vi
          .spyOn(tableRepository, 'setProvisionState')
          .mockImplementation((ctx, table, state, op) => {
            if (
              !injected &&
              table.id().equals(target.id()) &&
              state === 'ready' &&
              op?.operationType === 'table.delete'
            ) {
              injected = true;
              return Promise.resolve(
                err(domainError.infrastructure({ message: 'split settlement interrupted' }))
              );
            }
            return normal(ctx, table, state, op);
          });
        try {
          const result = await commandBus.execute(
            context,
            DeleteTableCommand.create({
              baseId: baseId.toString(),
              tableId: target.id().toString(),
              mode: 'soft',
            })._unsafeUnwrap()
          );
          expect(result._unsafeUnwrapErr().message).toContain('split settlement interrupted');
        } finally {
          interrupted.mockRestore();
        }
        // The settlement is staged before the data commit, so its statement failure rolls the
        // data side back: no receipt, no snapshot and no converted links survive.
        const receipt = await sql<{ id: string }>`SELECT id FROM table_trash
        WHERE table_id = ${target.id().toString()} AND resource_type = 'deleteLinkRecovery'`.execute(
          dataDb
        );
        expect(receipt.rows).toEqual([]);
        expect(await relationExists(dataDb, first.junction)).toBe(true);
        const afterFailure = await sql<{ provision_state: string; deleted_time: Date | null }>`
        SELECT provision_state, deleted_time FROM table_meta WHERE id = ${target.id().toString()}
      `.execute(metaDb);
        expect(afterFailure.rows).toEqual([{ provision_state: 'ready', deleted_time: null }]);
        const retried = await commandBus.execute(
          context,
          DeleteTableCommand.create({
            baseId: baseId.toString(),
            tableId: target.id().toString(),
            mode: 'soft',
          })._unsafeUnwrap()
        );
        expect(retried.isErr() ? retried.error : undefined).toBeUndefined();
        const afterRetry = await sql<{ deleted_time: Date | null }>`
        SELECT deleted_time FROM table_meta WHERE id = ${target.id().toString()}
      `.execute(metaDb);
        expect(afterRetry.rows[0]?.deleted_time).not.toBeNull();
        // The retried deletion snapshots the pre-conversion inbound edges, including
        // both same-title targets, before the link fields lose their storage.
        const receipts = await sql<{ target_id: string }>`
        SELECT snapshot::jsonb->>'targetId' AS target_id FROM table_trash
        WHERE table_id = ${target.id().toString()} AND resource_type = 'deleteLinkRecovery'
          AND snapshot::jsonb->>'fieldId' = ${first.fieldId.toString()}
      `.execute(dataDb);
        expect(receipts.rows.map(({ target_id }) => target_id).sort()).toEqual(originalIds.sort());
        return;
      }
      const [junctionSchema, junctionTable] = second.junction.split('.');
      const viewName = `external_${target.id().toString()}`;
      await sql`CREATE VIEW ${sql.id(junctionSchema, viewName)} AS SELECT * FROM ${sql.id(junctionSchema, junctionTable)}`.execute(
        dataDb
      );

      // Query ordering is not a storage contract. Pin B before C while retaining
      // the real repository query and the real metadata/schema conversion paths.
      const find = tableRepository.find.bind(tableRepository);
      vi.spyOn(tableRepository, 'find').mockImplementation(async (...args) =>
        (await find(...args)).map((tables) =>
          [...tables].sort((left, right) =>
            left.name().toString().localeCompare(right.name().toString())
          )
        )
      );
      const conversions: Array<{ tableId: string; succeeded: boolean }> = [];
      const update = schemaRepository.update.bind(schemaRepository);
      vi.spyOn(schemaRepository, 'update').mockImplementation(async (...args) => {
        const result = await update(...args);
        conversions.push({ tableId: args[1].id().toString(), succeeded: result.isOk() });
        return result;
      });
      const readStorage = async () => {
        const snapshots = [];
        for (const reference of references) {
          const field = await metaDb
            .selectFrom('field')
            .select(['type', 'options', 'meta', 'db_field_name', 'db_field_type'])
            .where('id', '=', reference.fieldId.toString())
            .executeTakeFirstOrThrow();
          const [schema, table] = reference.physicalTable.split('.');
          const columns = await sql<{ data_type: string }>`
          SELECT data_type FROM information_schema.columns
          WHERE table_schema = ${schema} AND table_name = ${table}
            AND column_name = ${field.db_field_name}
        `.execute(dataDb);
          snapshots.push({ field, column: columns.rows[0] });
        }
        return snapshots;
      };
      const before = await readStorage();
      for (const snapshot of before) {
        expect(snapshot.field).toMatchObject({ type: 'link', db_field_type: 'JSON' });
        expect(snapshot.column).toEqual({ data_type: 'jsonb' });
      }
      const deleteCommand = DeleteTableCommand.create({
        baseId: baseId.toString(),
        tableId: target.id().toString(),
        mode: 'permanent',
      })._unsafeUnwrap();
      const failedDelete = await commandBus.execute(context, deleteCommand);
      expect(failedDelete.isErr()).toBe(true);
      expect(conversions).toEqual([
        { tableId: first.table.id().toString(), succeeded: true },
        { tableId: second.table.id().toString(), succeeded: false },
      ]);
      expect(await readStorage()).toEqual(before);
      const targetPhysical = target.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
      expect(await relationExists(dataDb, targetPhysical)).toBe(true);
      expect(await relationExists(dataDb, `${junctionSchema}.${viewName}`)).toBe(true);
      for (const reference of references) {
        expect(await relationExists(dataDb, reference.physicalTable)).toBe(true);
        expect(await relationExists(dataDb, reference.junction)).toBe(true);
      }

      await sql`DROP VIEW ${sql.id(junctionSchema, viewName)}`.execute(dataDb);
      expect(await readStorage()).toEqual(before);
      for (const reference of references) {
        expect(await relationExists(dataDb, reference.junction)).toBe(true);
      }
      const rejectDeleteFunction = `reject_delete_${target.id().toString()}`;
      const rejectDeleteTrigger = `reject_delete_trigger_${target.id().toString()}`;
      await sql`
      CREATE FUNCTION ${sql.id(rejectDeleteFunction)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture target metadata delete failure'; END;
      $$
    `.execute(metaDb);
      await sql`
      CREATE TRIGGER ${sql.id(rejectDeleteTrigger)}
      BEFORE DELETE ON table_meta
      FOR EACH ROW WHEN (OLD.id = ${sql.lit(target.id().toString())})
      EXECUTE FUNCTION ${sql.id(rejectDeleteFunction)}()
    `.execute(metaDb);
      try {
        const rejectedMetadataDelete = await commandBus.execute(context, deleteCommand);
        expect(rejectedMetadataDelete.isErr()).toBe(true);
        expect(await readStorage()).toEqual(before);
        expect(await relationExists(dataDb, targetPhysical)).toBe(true);
        for (const reference of references) {
          expect(await relationExists(dataDb, reference.physicalTable)).toBe(true);
          expect(await relationExists(dataDb, reference.junction)).toBe(true);
        }
      } finally {
        await sql`DROP TRIGGER ${sql.id(rejectDeleteTrigger)} ON table_meta`.execute(metaDb);
        await sql`DROP FUNCTION ${sql.id(rejectDeleteFunction)}()`.execute(metaDb);
      }
      const retry = await commandBus.execute(context, deleteCommand);
      expect(retry.isErr() ? retry.error : undefined).toBeUndefined();
      expect(await relationExists(dataDb, targetPhysical)).toBe(false);
      for (const snapshot of await readStorage()) {
        expect(snapshot.field).toMatchObject({ type: 'singleLineText', db_field_type: 'TEXT' });
        expect(snapshot.column).toEqual({ data_type: 'text' });
      }
      for (const reference of references) {
        expect(await relationExists(dataDb, reference.physicalTable)).toBe(true);
        expect(await relationExists(dataDb, reference.junction)).toBe(false);
      }
    }
  );

  it.each([
    ['a pre-upgrade intent without a deletion id', null],
    ['an intent whose data transaction never committed', 'deletion-rolled-back'],
  ] as const)('retries a split database delete after %s', async (_, deletionId) => {
    const { commandBus, context, baseId, metaDb, dataDb, tableId } =
      await createInterruptedTarget(deletionId);

    const retried = await commandBus.execute(
      context,
      DeleteTableCommand.create({
        baseId: baseId.toString(),
        tableId,
        mode: 'soft',
      })._unsafeUnwrap()
    );
    expect(retried.isErr() ? retried.error : undefined).toBeUndefined();

    const meta = await sql<{ provision_state: string; deleted_time: Date | null }>`
      SELECT provision_state, deleted_time FROM table_meta WHERE id = ${tableId}
    `.execute(metaDb);
    expect(meta.rows[0]?.provision_state).toBe('ready');
    expect(meta.rows[0]?.deleted_time).not.toBeNull();
    const intent = await sql<{ status: string }>`
      SELECT status FROM schema_operation
      WHERE idempotency_key = ${`${deletionId ?? 'pre-upgrade'}:table:${tableId}`}
    `.execute(metaDb);
    expect(intent.rows[0]?.status).toBe('dead');
    // The committed deletion leaves its data-side receipt behind.
    const receipt = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM ${sql.id(byodbSchema, 'table_trash')}
      WHERE table_id = ${tableId} AND resource_type = 'deleteLinkRecovery'
    `.execute(dataDb);
    expect(Number(receipt.rows[0]?.count)).toBe(1);
  });

  it('keeps the conflict when an interrupted split database delete committed its data', async () => {
    const deletionId = 'deletion-committed';
    const { commandBus, context, baseId, metaDb, dataDb, tableId } =
      await createInterruptedTarget(deletionId);
    await sql`
      INSERT INTO ${sql.id(byodbSchema, 'table_trash')} (id, table_id, resource_type, snapshot, created_by)
      VALUES ('trash-committed', ${tableId}, 'deleteLinkRecovery',
        ${JSON.stringify({ deletionId })}, 'system')
    `.execute(dataDb);

    const result = await commandBus.execute(
      context,
      DeleteTableCommand.create({
        baseId: baseId.toString(),
        tableId,
        mode: 'soft',
      })._unsafeUnwrap()
    );

    expect(result._unsafeUnwrapErr().code).toBe('table.delete_outcome_unknown');
    const meta = await sql<{ provision_state: string; deleted_time: Date | null }>`
      SELECT provision_state, deleted_time FROM table_meta WHERE id = ${tableId}
    `.execute(metaDb);
    expect(meta.rows).toEqual([{ provision_state: 'deleting', deleted_time: null }]);
    const data = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM ${sql.id(byodbSchema, 'table_trash')}
      WHERE table_id = ${tableId} AND resource_type = 'deleteLinkRecovery'
    `.execute(dataDb);
    expect(Number(data.rows[0]?.count)).toBe(1);
  });

  it('keeps a data-committed delete decidable when the metadata commit fails', async () => {
    const test = await createSplitTestContainer();
    const { container, baseId, metaDb, dataDb } = test;
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const targetResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
      context,
      CreateTableCommand.create({
        baseId: baseId.toString(),
        name: 'Target',
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      })._unsafeUnwrap()
    );
    const target = targetResult._unsafeUnwrap().table;
    const targetId = target.id().toString();
    const linkFieldId = FieldId.generate()._unsafeUnwrap();
    const childResult = await commandBus.execute<CreateTableCommand, CreateTableResult>(
      context,
      CreateTableCommand.create({
        baseId: baseId.toString(),
        name: 'Child',
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          {
            type: 'link',
            id: linkFieldId.toString(),
            name: 'Target link',
            options: {
              relationship: 'manyMany',
              foreignTableId: targetId,
              lookupFieldId: target.primaryFieldId().toString(),
              isOneWay: true,
            },
          },
        ],
      })._unsafeUnwrap()
    );
    const child = childResult._unsafeUnwrap().table;
    const link = child
      .getField((field) => field.id().equals(linkFieldId))
      ._unsafeUnwrap() as LinkField;
    const junction = link.fkHostTableNameString()._unsafeUnwrap();
    const insertRecord = async (table: Table, fields: Record<string, unknown>) => {
      const result = await commandBus.execute<CreateRecordCommand, CreateRecordResult>(
        context,
        CreateRecordCommand.create({ tableId: table.id().toString(), fields })._unsafeUnwrap()
      );
      return result._unsafeUnwrap().record.id().toString();
    };
    const targetRecordId = await insertRecord(target, {
      [target.primaryFieldId().toString()]: 'Target A',
    });
    const childRecordId = await insertRecord(child, {
      [linkFieldId.toString()]: [{ id: targetRecordId }],
    });
    const childPhysical = child.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const [childSchema, childTable] = childPhysical.split('.');
    const beforeField = await metaDb
      .selectFrom('field')
      .select(['type', 'options', 'db_field_name', 'db_field_type'])
      .where('id', '=', linkFieldId.toString())
      .executeTakeFirstOrThrow();
    expect(beforeField.type).toBe('link');
    expect(beforeField.db_field_name).not.toBeNull();

    // The failure lands at the metadata COMMIT, after the data transaction committed.
    const functionName = `reject_commit_${targetId}`;
    const triggerName = `reject_commit_trigger_${targetId}`;
    await sql`CREATE FUNCTION ${sql.id(functionName)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'metadata commit interrupted'; END;
    $$`.execute(metaDb);
    await sql`CREATE CONSTRAINT TRIGGER ${sql.id(triggerName)} AFTER UPDATE ON table_meta
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (NEW.id = ${sql.lit(targetId)} AND NEW.provision_state = 'ready')
      EXECUTE FUNCTION ${sql.id(functionName)}()
    `.execute(metaDb);

    const deleteCommand = DeleteTableCommand.create({
      baseId: baseId.toString(),
      tableId: targetId,
      mode: 'soft',
    })._unsafeUnwrap();
    let failure: string | undefined;
    try {
      const result = await commandBus.execute(context, deleteCommand);
      failure = result.isErr() ? result.error.message : undefined;
    } finally {
      await sql`DROP TRIGGER ${sql.id(triggerName)} ON table_meta`.execute(metaDb);
      await sql`DROP FUNCTION ${sql.id(functionName)}()`.execute(metaDb);
    }

    expect(failure).toContain('metadata commit interrupted');
    // The data side committed: the receipt, the edge snapshot and the converted
    // storage are durable, while the source column now holds the target title.
    const receipts = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM table_trash
      WHERE table_id = ${targetId} AND resource_type = 'deleteLinkRecovery'
    `.execute(dataDb);
    expect(Number(receipts.rows[0]?.count)).toBe(2);
    const edges = await sql<{ source_id: string; target_id: string }>`
      SELECT snapshot::jsonb->>'sourceId' AS source_id,
        snapshot::jsonb->>'targetId' AS target_id
      FROM table_trash
      WHERE table_id = ${targetId} AND resource_type = 'deleteLinkRecovery'
        AND snapshot::jsonb->>'fieldId' = ${linkFieldId.toString()}
    `.execute(dataDb);
    expect(edges.rows).toEqual([{ source_id: childRecordId, target_id: targetRecordId }]);
    expect(await relationExists(dataDb, junction)).toBe(false);
    const convertedColumn = await sql<{ data_type: string }>`
      SELECT data_type FROM information_schema.columns
      WHERE table_schema = ${childSchema} AND table_name = ${childTable}
        AND column_name = ${beforeField.db_field_name}
    `.execute(dataDb);
    expect(convertedColumn.rows[0]?.data_type).toBe('text');
    const convertedValue = await sql<{ value: string | null }>`
      SELECT ${sql.id(beforeField.db_field_name!)}::text AS value
      FROM ${sql.id(childSchema, childTable)}
      WHERE __id = ${childRecordId}
    `.execute(dataDb);
    expect(convertedValue.rows[0]?.value).toBe('Target A');
    // The metadata side rolled back with the intent still recorded.
    const meta = await sql<{ provision_state: string; deleted_time: Date | null }>`
      SELECT provision_state, deleted_time FROM table_meta WHERE id = ${targetId}
    `.execute(metaDb);
    expect(meta.rows).toEqual([{ provision_state: 'deleting', deleted_time: null }]);
    const afterField = await metaDb
      .selectFrom('field')
      .select(['type', 'options', 'db_field_name', 'db_field_type'])
      .where('id', '=', linkFieldId.toString())
      .executeTakeFirstOrThrow();
    // The field still declares a link to the deleted table; only the physical
    // storage changed, so link reads return the title and writes need the
    // missing junction.
    expect(afterField).toEqual(beforeField);
    expect(afterField.type).toBe('link');
    const trash = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM trash WHERE resource_id = ${targetId}
    `.execute(metaDb);
    expect(Number(trash.rows[0]?.count)).toBe(0);
    // The retry cannot decide this outcome automatically and stays a manual conflict.
    const retried = await commandBus.execute(context, deleteCommand);
    expect(retried._unsafeUnwrapErr().code).toBe('table.delete_outcome_unknown');

    // Feasibility probe for a minimal repair: replaying only the metadata half of the
    // conversion against the committed physical storage yields the converted field,
    // because the conversion spec carries the old column name. This is the building
    // block a repair would need; it does not cover dependent lookups/formulas or the
    // target settlement, so it is not a recovery path by itself.
    const tableRepository = container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
    const reaction = link
      .onTableDeleted(target, {
        table: child,
        hooks: {
          createFieldUpdateAfterPersistHook: () => async () => ok({ events: [], table: child }),
        },
      })
      ._unsafeUnwrap();
    expect(reaction).toBeDefined();
    const repairedTable = reaction!.spec.mutate(child)._unsafeUnwrap();
    (await tableRepository.updateOne(context, repairedTable, reaction!.spec))._unsafeUnwrap();
    const repairedField = await metaDb
      .selectFrom('field')
      .select(['type', 'options', 'db_field_name', 'db_field_type'])
      .where('id', '=', linkFieldId.toString())
      .executeTakeFirstOrThrow();
    expect(repairedField).toMatchObject({
      type: 'singleLineText',
      db_field_name: beforeField.db_field_name,
      db_field_type: 'TEXT',
    });
    expect(JSON.parse(repairedField.options ?? '{}')).toEqual({});
  });
});
