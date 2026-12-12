/* eslint-disable @typescript-eslint/naming-convention */
import {
  createFieldOkResponseSchema,
  duplicateFieldOkResponseSchema,
} from '@teable/v2-contract-http';
import {
  ActorId,
  CreateFieldsCommand,
  v2CoreTokens,
  type CreateFieldsResult,
  type ICommandBus,
  type IExecutionContext,
  startOperationAttribution,
} from '@teable/v2-core';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

type LinkRow = {
  id: string;
  name: string;
  db_field_name: string;
  relationship: string;
  is_one_way: string | null;
  symmetric_id: string | null;
  fk_host: string;
  self_key: string;
  foreign_key: string;
};

type LegacyPairFixture = {
  hostId: string;
  hostPrimaryId: string;
  hostLegacyName: string;
  hostRecordIds: string[];
  foreignId: string;
  foreignPrimaryId: string;
  foreignLegacyName: string;
  foreignRecordIds: string[];
};

describe('v2 createField / createFields / duplicateField on legacy physical host tables (T8973)', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  }, 120_000);

  const relationExists = async (name: string) => {
    const result = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${ctx.baseId} AND c.relname = ${name}
      ) AS "exists"
    `.execute(ctx.testContainer.db);
    return result.rows[0]!.exists;
  };

  const readLinkField = async (tableId: string, fieldId: string): Promise<LinkRow> => {
    const result = await sql<LinkRow>`
      SELECT "id", "name", "db_field_name",
        options::jsonb->>'relationship' AS "relationship",
        options::jsonb->>'isOneWay' AS "is_one_way",
        options::jsonb->>'symmetricFieldId' AS "symmetric_id",
        options::jsonb->>'fkHostTableName' AS "fk_host",
        options::jsonb->>'selfKeyName' AS "self_key",
        options::jsonb->>'foreignKeyName' AS "foreign_key"
      FROM "field"
      WHERE "table_id" = ${tableId} AND "id" = ${fieldId} AND "deleted_time" IS NULL
    `.execute(ctx.testContainer.db);
    expect(result.rows).toHaveLength(1);
    return result.rows[0]!;
  };

  const columnExists = async (tableName: string, columnName: string) => {
    const result = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE "table_schema" = ${ctx.baseId}
          AND "table_name" = ${tableName}
          AND "column_name" = ${columnName}
      ) AS "exists"
    `.execute(ctx.testContainer.db);
    return result.rows[0]!.exists;
  };

  const renameToLegacy = async (tableId: string, legacyName: string) => {
    await sql`
      ALTER TABLE ${sql.id(ctx.baseId, tableId)}
      RENAME TO ${sql.id(legacyName)}
    `.execute(ctx.testContainer.db);
    await sql`
      UPDATE "table_meta" SET "db_table_name" = ${`${ctx.baseId}.${legacyName}`}
      WHERE "id" = ${tableId}
    `.execute(ctx.testContainer.db);
    expect(await relationExists(legacyName)).toBe(true);
    expect(await relationExists(tableId)).toBe(false);
  };

  const restoreFromLegacy = async (tableId: string, legacyName: string) => {
    if (await relationExists(legacyName)) {
      // If a regression created a ghost table named after tableId, remove the
      // fixture-owned ghost first so restoring the real relation cannot mask
      // the test assertion.
      if (await relationExists(tableId)) {
        await sql`DROP TABLE ${sql.id(ctx.baseId, tableId)} CASCADE`.execute(ctx.testContainer.db);
      }
      await sql`
        ALTER TABLE ${sql.id(ctx.baseId, legacyName)}
        RENAME TO ${sql.id(tableId)}
      `.execute(ctx.testContainer.db);
    }
    await sql`
      UPDATE "table_meta" SET "db_table_name" = ${`${ctx.baseId}.${tableId}`}
      WHERE "id" = ${tableId}
    `.execute(ctx.testContainer.db);
    await sql`
      UPDATE "field"
      SET "options" = jsonb_set(
        options::jsonb,
        '{fkHostTableName}',
        to_jsonb(${`${ctx.baseId}.${tableId}`}::text)
      )::text
      WHERE "type" = 'link'
        AND options::jsonb->>'fkHostTableName' = ${`${ctx.baseId}.${legacyName}`}
    `.execute(ctx.testContainer.db);
  };

  const withLegacyPair = async (
    options: { renameForeign?: boolean },
    run: (fixture: LegacyPairFixture) => Promise<void>
  ) => {
    let hostId: string | undefined;
    let hostLegacyName: string | undefined;
    let foreignId: string | undefined;
    let foreignLegacyName: string | undefined;
    let failed = false;
    try {
      const host = await ctx.createTable({
        baseId: ctx.baseId,
        name: `Legacy Host ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostId = host.id;
      hostLegacyName = `Legacy_Host_${host.id}`;

      const foreign = await ctx.createTable({
        baseId: ctx.baseId,
        name: `Legacy Foreign ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Foreign Name', isPrimary: true }],
      });
      foreignId = foreign.id;
      foreignLegacyName = `Legacy_Foreign_${foreign.id}`;

      const hostPrimaryId = host.fields.find((f) => f.isPrimary)!.id;
      const foreignPrimaryId = foreign.fields.find((f) => f.isPrimary)!.id;

      const fixture: LegacyPairFixture = {
        hostId: host.id,
        hostPrimaryId,
        hostLegacyName,
        hostRecordIds: [],
        foreignId: foreign.id,
        foreignPrimaryId,
        foreignLegacyName,
        foreignRecordIds: [],
      };

      for (const label of ['Host A', 'Host B']) {
        const rec = await ctx.createRecord(host.id, { [hostPrimaryId]: label });
        fixture.hostRecordIds.push(rec.id);
      }
      for (const label of ['Foreign 1', 'Foreign 2']) {
        const rec = await ctx.createRecord(foreign.id, { [foreignPrimaryId]: label });
        fixture.foreignRecordIds.push(rec.id);
      }
      await ctx.drainOutbox();

      await renameToLegacy(fixture.hostId, fixture.hostLegacyName);
      if (options.renameForeign) {
        await renameToLegacy(fixture.foreignId, fixture.foreignLegacyName);
      }

      await run(fixture);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      const runCleanup = async (fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      };
      if (hostId && hostLegacyName) {
        await runCleanup(() => restoreFromLegacy(hostId!, hostLegacyName!));
      }
      if (options.renameForeign && foreignId && foreignLegacyName) {
        await runCleanup(() => restoreFromLegacy(foreignId!, foreignLegacyName!));
      }
      if (hostId) {
        await runCleanup(() => ctx.deleteTable(hostId!, { mode: 'permanent' }));
      }
      if (foreignId) {
        await runCleanup(() => ctx.deleteTable(foreignId!, { mode: 'permanent' }));
      }
      if (!failed && cleanupErrors.length > 0) {
        throw cleanupErrors[0];
      }
    }
  };

  const createFieldViaHttp = async (
    tableId: string,
    field: Record<string, unknown>
  ): Promise<{ fieldId: string }> => {
    const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId,
        field,
      }),
    });
    const body: unknown = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    const parsed = createFieldOkResponseSchema.parse(body);
    expect(parsed.ok).toBe(true);
    const created = parsed.data.table.fields.find((f) => f.name === field.name);
    expect(created).toBeDefined();
    return { fieldId: created!.id };
  };

  it(
    'creates one-way and two-way manyOne, oneOne, and two-way oneMany link fields via v2 createField on legacy physical tables',
    { timeout: 180_000 },
    async () => {
      await withLegacyPair({ renameForeign: true }, async (fixture) => {
        const expectedHostTable = `${ctx.baseId}.${fixture.hostLegacyName}`;
        const expectedForeignTable = `${ctx.baseId}.${fixture.foreignLegacyName}`;

        // 1. One-way manyOne (exact CN production Sentry BACKEND-CN-1CP shape)
        const { fieldId: oneWayManyOneId } = await createFieldViaHttp(fixture.hostId, {
          type: 'link',
          name: 'OneWay ManyOne',
          options: {
            relationship: 'manyOne',
            foreignTableId: fixture.foreignId,
            lookupFieldId: fixture.foreignPrimaryId,
            isOneWay: true,
          },
        });
        const oneWayManyOne = await readLinkField(fixture.hostId, oneWayManyOneId);
        expect(oneWayManyOne.fk_host).toBe(expectedHostTable);
        expect(await columnExists(fixture.hostLegacyName, oneWayManyOne.foreign_key)).toBe(true);
        expect(await relationExists(fixture.hostId)).toBe(false);

        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[0]!, {
          [oneWayManyOneId]: { id: fixture.foreignRecordIds[0]! },
        });
        const hostRowsAfterOneWay = await ctx.listRecords(fixture.hostId);
        expect(
          hostRowsAfterOneWay.find((r) => r.id === fixture.hostRecordIds[0])?.fields[
            oneWayManyOneId
          ]
        ).toEqual({ id: fixture.foreignRecordIds[0], title: 'Foreign 1' });

        // 2. Two-way manyOne: both host and reciprocal oneMany must point at legacy host table
        const { fieldId: twoWayManyOneId } = await createFieldViaHttp(fixture.hostId, {
          type: 'link',
          name: 'TwoWay ManyOne',
          options: {
            relationship: 'manyOne',
            foreignTableId: fixture.foreignId,
            lookupFieldId: fixture.foreignPrimaryId,
            isOneWay: false,
          },
        });
        const twoWayManyOne = await readLinkField(fixture.hostId, twoWayManyOneId);
        expect(twoWayManyOne.fk_host).toBe(expectedHostTable);
        expect(twoWayManyOne.symmetric_id).toBeTruthy();
        const reciprocalOneMany = await readLinkField(
          fixture.foreignId,
          twoWayManyOne.symmetric_id!
        );
        expect(reciprocalOneMany.relationship).toBe('oneMany');
        expect(reciprocalOneMany.fk_host).toBe(expectedHostTable);
        expect(await columnExists(fixture.hostLegacyName, twoWayManyOne.foreign_key)).toBe(true);

        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[1]!, {
          [twoWayManyOneId]: { id: fixture.foreignRecordIds[1]! },
        });
        const foreignRowsAfterTwoWay = await ctx.listRecords(fixture.foreignId);
        expect(
          foreignRowsAfterTwoWay.find((r) => r.id === fixture.foreignRecordIds[1])?.fields[
            reciprocalOneMany.id
          ]
        ).toEqual([{ id: fixture.hostRecordIds[1], title: 'Host B' }]);

        // Reverse writes through the reciprocal oneMany field: release Host B
        // from Foreign 2 first (oneMany exclusivity), then claim Host B on Foreign 1.
        await ctx.updateRecord(fixture.foreignId, fixture.foreignRecordIds[1]!, {
          [reciprocalOneMany.id]: null,
        });
        await ctx.updateRecord(fixture.foreignId, fixture.foreignRecordIds[0]!, {
          [reciprocalOneMany.id]: [{ id: fixture.hostRecordIds[1]! }],
        });
        const hostRowsAfterReverseManyOne = await ctx.listRecords(fixture.hostId);
        const movedHostB = hostRowsAfterReverseManyOne.find(
          (r) => r.id === fixture.hostRecordIds[1]
        );
        expect(movedHostB).toBeDefined();
        expect(movedHostB!.fields[twoWayManyOneId]).toEqual({
          id: fixture.foreignRecordIds[0],
          title: 'Foreign 1',
        });
        const foreignRowsAfterReverseManyOne = await ctx.listRecords(fixture.foreignId);
        const clearedForeign2 = foreignRowsAfterReverseManyOne.find(
          (r) => r.id === fixture.foreignRecordIds[1]
        );
        expect(clearedForeign2).toBeDefined();
        expect(clearedForeign2!.fields[reciprocalOneMany.id] ?? null).toBeNull();
        // 3. Two-way oneOne: hosting side on legacy host AND non-hosting symmetric side on legacy foreign
        // must both reference legacy host table (symmetric side must NOT rewrite to foreign table)
        const { fieldId: twoWayOneOneId } = await createFieldViaHttp(fixture.hostId, {
          type: 'link',
          name: 'TwoWay OneOne',
          options: {
            relationship: 'oneOne',
            foreignTableId: fixture.foreignId,
            lookupFieldId: fixture.foreignPrimaryId,
            isOneWay: false,
          },
        });
        const twoWayOneOne = await readLinkField(fixture.hostId, twoWayOneOneId);
        expect(twoWayOneOne.fk_host).toBe(expectedHostTable);
        expect(twoWayOneOne.symmetric_id).toBeTruthy();
        const reciprocalOneOne = await readLinkField(fixture.foreignId, twoWayOneOne.symmetric_id!);
        expect(reciprocalOneOne.relationship).toBe('oneOne');
        expect(reciprocalOneOne.fk_host).toBe(expectedHostTable);
        expect(reciprocalOneOne.foreign_key).toBe('__id');
        expect(await columnExists(fixture.hostLegacyName, twoWayOneOne.foreign_key)).toBe(true);

        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[0]!, {
          [twoWayOneOneId]: { id: fixture.foreignRecordIds[0]! },
        });
        const foreignRowsAfterOneOne = await ctx.listRecords(fixture.foreignId);
        expect(
          foreignRowsAfterOneOne.find((r) => r.id === fixture.foreignRecordIds[0])?.fields[
            reciprocalOneOne.id
          ]
        ).toEqual({ id: fixture.hostRecordIds[0], title: 'Host A' });

        // Reverse write through the non-hosting reciprocal oneOne field
        await ctx.updateRecord(fixture.foreignId, fixture.foreignRecordIds[0]!, {
          [reciprocalOneOne.id]: { id: fixture.hostRecordIds[1]! },
        });
        const hostRowsAfterReverseOneOne = await ctx.listRecords(fixture.hostId);
        const clearedHostAOneOne = hostRowsAfterReverseOneOne.find(
          (r) => r.id === fixture.hostRecordIds[0]
        );
        const linkedHostBOneOne = hostRowsAfterReverseOneOne.find(
          (r) => r.id === fixture.hostRecordIds[1]
        );
        expect(clearedHostAOneOne).toBeDefined();
        expect(clearedHostAOneOne!.fields[twoWayOneOneId] ?? null).toBeNull();
        expect(linkedHostBOneOne).toBeDefined();
        expect(linkedHostBOneOne!.fields[twoWayOneOneId]).toEqual({
          id: fixture.foreignRecordIds[0],
          title: 'Foreign 1',
        });
        // 4. Two-way oneMany from legacy host pointing to legacy foreign: FK lives on legacy foreign
        const { fieldId: twoWayOneManyId } = await createFieldViaHttp(fixture.hostId, {
          type: 'link',
          name: 'TwoWay OneMany',
          options: {
            relationship: 'oneMany',
            foreignTableId: fixture.foreignId,
            lookupFieldId: fixture.foreignPrimaryId,
            isOneWay: false,
          },
        });
        const twoWayOneMany = await readLinkField(fixture.hostId, twoWayOneManyId);
        expect(twoWayOneMany.fk_host).toBe(expectedForeignTable);
        expect(twoWayOneMany.symmetric_id).toBeTruthy();
        const reciprocalManyOne = await readLinkField(
          fixture.foreignId,
          twoWayOneMany.symmetric_id!
        );
        expect(reciprocalManyOne.relationship).toBe('manyOne');
        expect(reciprocalManyOne.fk_host).toBe(expectedForeignTable);
        expect(await columnExists(fixture.foreignLegacyName, twoWayOneMany.self_key)).toBe(true);

        // Forward write on host oneMany, then reverse reassign via reciprocal manyOne
        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[0]!, {
          [twoWayOneManyId]: [{ id: fixture.foreignRecordIds[0]! }],
        });
        const foreignAfterOneManyForward = await ctx.listRecords(fixture.foreignId);
        expect(
          foreignAfterOneManyForward.find((r) => r.id === fixture.foreignRecordIds[0])?.fields[
            reciprocalManyOne.id
          ]
        ).toEqual({ id: fixture.hostRecordIds[0], title: 'Host A' });

        await ctx.updateRecord(fixture.foreignId, fixture.foreignRecordIds[0]!, {
          [reciprocalManyOne.id]: { id: fixture.hostRecordIds[1]! },
        });
        const hostAfterOneManyReverse = await ctx.listRecords(fixture.hostId);
        const clearedHostAOneMany = hostAfterOneManyReverse.find(
          (r) => r.id === fixture.hostRecordIds[0]
        );
        const linkedHostBOneMany = hostAfterOneManyReverse.find(
          (r) => r.id === fixture.hostRecordIds[1]
        );
        expect(clearedHostAOneMany).toBeDefined();
        expect(clearedHostAOneMany!.fields[twoWayOneManyId] ?? null).toBeNull();
        expect(linkedHostBOneMany).toBeDefined();
        expect(linkedHostBOneMany!.fields[twoWayOneManyId]).toEqual([
          { id: fixture.foreignRecordIds[0], title: 'Foreign 1' },
        ]);
        // No table-id-named ghost relations were created
        expect(await relationExists(fixture.hostId)).toBe(false);
        expect(await relationExists(fixture.foreignId)).toBe(false);
      });
    }
  );

  it(
    'creates one-way manyOne and one-way oneOne links via v2 createField from a legacy host to a standard foreign table',
    { timeout: 180_000 },
    async () => {
      await withLegacyPair({ renameForeign: false }, async (fixture) => {
        const expectedHostTable = `${ctx.baseId}.${fixture.hostLegacyName}`;

        const { fieldId: oneWayManyOneId } = await createFieldViaHttp(fixture.hostId, {
          type: 'link',
          name: 'Standard Target ManyOne',
          options: {
            relationship: 'manyOne',
            foreignTableId: fixture.foreignId,
            lookupFieldId: fixture.foreignPrimaryId,
            isOneWay: true,
          },
        });
        const { fieldId: oneWayOneOneId } = await createFieldViaHttp(fixture.hostId, {
          type: 'link',
          name: 'Standard Target OneOne',
          options: {
            relationship: 'oneOne',
            foreignTableId: fixture.foreignId,
            lookupFieldId: fixture.foreignPrimaryId,
            isOneWay: true,
          },
        });

        const manyOneRow = await readLinkField(fixture.hostId, oneWayManyOneId);
        const oneOneRow = await readLinkField(fixture.hostId, oneWayOneOneId);
        expect(manyOneRow.fk_host).toBe(expectedHostTable);
        expect(manyOneRow.is_one_way).toBe('true');
        expect(manyOneRow.symmetric_id).toBeNull();
        expect(oneOneRow.fk_host).toBe(expectedHostTable);
        expect(oneOneRow.is_one_way).toBe('true');
        expect(oneOneRow.symmetric_id).toBeNull();
        expect(await columnExists(fixture.hostLegacyName, manyOneRow.foreign_key)).toBe(true);
        expect(await columnExists(fixture.hostLegacyName, oneOneRow.foreign_key)).toBe(true);

        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[0]!, {
          [oneWayManyOneId]: { id: fixture.foreignRecordIds[0]! },
          [oneWayOneOneId]: { id: fixture.foreignRecordIds[1]! },
        });
        const hostRows = await ctx.listRecords(fixture.hostId);
        const updatedHost = hostRows.find((r) => r.id === fixture.hostRecordIds[0]);
        expect(updatedHost?.fields[oneWayManyOneId]).toEqual({
          id: fixture.foreignRecordIds[0],
          title: 'Foreign 1',
        });
        expect(updatedHost?.fields[oneWayOneOneId]).toEqual({
          id: fixture.foreignRecordIds[1],
          title: 'Foreign 2',
        });
        expect(await relationExists(fixture.hostId)).toBe(false);
        expect(await relationExists(fixture.foreignId)).toBe(true);
      });
    }
  );

  it(
    'creates batch link fields via CreateFieldsCommand and duplicates a manyOne link via duplicateField on a legacy host table',
    { timeout: 180_000 },
    async () => {
      await withLegacyPair({ renameForeign: true }, async (fixture) => {
        const expectedHostTable = `${ctx.baseId}.${fixture.hostLegacyName}`;
        const expectedForeignTable = `${ctx.baseId}.${fixture.foreignLegacyName}`;

        const commandBus = ctx.testContainer.container.resolve<ICommandBus>(
          v2CoreTokens.commandBus
        );
        const context: IExecutionContext = {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('system')._unsafeUnwrap(),
          requestId: `e2e-create-fields-legacy-${fixture.hostId}`,
        };

        const batchCommand = CreateFieldsCommand.create({
          baseId: ctx.baseId,
          tableId: fixture.hostId,
          fields: [
            {
              type: 'link',
              name: 'Batch ManyOne',
              options: {
                relationship: 'manyOne',
                foreignTableId: fixture.foreignId,
                lookupFieldId: fixture.foreignPrimaryId,
                isOneWay: true,
              },
            },
            {
              type: 'link',
              name: 'Batch OneOne',
              options: {
                relationship: 'oneOne',
                foreignTableId: fixture.foreignId,
                lookupFieldId: fixture.foreignPrimaryId,
                isOneWay: true,
              },
            },
            {
              type: 'link',
              name: 'Batch TwoWay OneMany',
              options: {
                relationship: 'oneMany',
                foreignTableId: fixture.foreignId,
                lookupFieldId: fixture.foreignPrimaryId,
                isOneWay: false,
              },
            },
          ],
        })._unsafeUnwrap();

        const batchResult = (
          await commandBus.execute<CreateFieldsCommand, CreateFieldsResult>(context, batchCommand)
        )._unsafeUnwrap();
        expect(batchResult.fields).toHaveLength(3);

        const batchManyOneId = batchResult.fields[0]!.id().toString();
        const batchOneOneId = batchResult.fields[1]!.id().toString();
        const batchOneManyId = batchResult.fields[2]!.id().toString();

        const batchManyOne = await readLinkField(fixture.hostId, batchManyOneId);
        const batchOneOne = await readLinkField(fixture.hostId, batchOneOneId);
        const batchOneMany = await readLinkField(fixture.hostId, batchOneManyId);

        expect(batchManyOne.fk_host).toBe(expectedHostTable);
        expect(batchOneOne.fk_host).toBe(expectedHostTable);
        expect(batchOneMany.fk_host).toBe(expectedForeignTable);
        expect(await columnExists(fixture.hostLegacyName, batchManyOne.foreign_key)).toBe(true);
        expect(await columnExists(fixture.hostLegacyName, batchOneOne.foreign_key)).toBe(true);
        expect(await columnExists(fixture.foreignLegacyName, batchOneMany.self_key)).toBe(true);

        // Populate a value on the legacy host link, then duplicate with values via v2 HTTP
        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[0]!, {
          [batchManyOneId]: { id: fixture.foreignRecordIds[0]! },
        });

        const dupRes = await fetch(`${ctx.baseUrl}/tables/duplicateField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseId: ctx.baseId,
            tableId: fixture.hostId,
            fieldId: batchManyOneId,
            includeRecordValues: true,
            newFieldName: 'Batch ManyOne Copy',
          }),
        });
        const dupBody: unknown = await dupRes.json();
        expect(dupRes.status, JSON.stringify(dupBody)).toBe(200);
        const dupParsed = duplicateFieldOkResponseSchema.parse(dupBody);
        expect(dupParsed.ok).toBe(true);
        const duplicatedField = await readLinkField(fixture.hostId, dupParsed.data.newFieldId);
        expect(duplicatedField.fk_host).toBe(expectedHostTable);
        expect(await columnExists(fixture.hostLegacyName, duplicatedField.foreign_key)).toBe(true);

        const rowsAfterDup = await ctx.listRecords(fixture.hostId);
        expect(
          rowsAfterDup.find((r) => r.id === fixture.hostRecordIds[0])?.fields[duplicatedField.id]
        ).toEqual({ id: fixture.foreignRecordIds[0], title: 'Foreign 1' });

        // Verify the physical FK column on the seeded row was also copied
        const duplicatedFkRow = await sql<{ fk_value: string | null }>`
          SELECT ${sql.id(duplicatedField.foreign_key)} AS "fk_value"
          FROM ${sql.id(ctx.baseId, fixture.hostLegacyName)}
          WHERE "__id" = ${fixture.hostRecordIds[0]!}
        `.execute(ctx.testContainer.db);
        expect(duplicatedFkRow.rows[0]?.fk_value).toBe(fixture.foreignRecordIds[0]);

        await ctx.updateRecord(fixture.hostId, fixture.hostRecordIds[1]!, {
          [duplicatedField.id]: { id: fixture.foreignRecordIds[1]! },
        });
        const rowsAfterUpdate = await ctx.listRecords(fixture.hostId);
        expect(
          rowsAfterUpdate.find((r) => r.id === fixture.hostRecordIds[1])?.fields[duplicatedField.id]
        ).toEqual({ id: fixture.foreignRecordIds[1], title: 'Foreign 2' });
        expect(await relationExists(fixture.hostId)).toBe(false);
        expect(await relationExists(fixture.foreignId)).toBe(false);
      });
    }
  );
});
