/* eslint-disable @typescript-eslint/naming-convention */
import {
  createBaseOkResponseSchema,
  deleteTableOkResponseSchema,
  explainOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2HttpClient } from '@teable/v2-contract-http-client';
import {
  ActorId,
  v2CoreTokens,
  type IExecutionContext,
  type SchemaOperationRunnerService,
  startOperationAttribution,
} from '@teable/v2-core';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const getDomainEventName = (event: unknown): string | undefined => {
  if (!isObjectRecord(event)) {
    return undefined;
  }

  const name = event['name'];
  if (!isObjectRecord(name) || typeof name.toString !== 'function') {
    return undefined;
  }

  return name.toString();
};

const getEventTableId = (event: unknown): string | undefined => {
  if (!isObjectRecord(event)) {
    return undefined;
  }

  const tableId = event['tableId'];
  if (!isObjectRecord(tableId) || typeof tableId.toString !== 'function') {
    return undefined;
  }

  return tableId.toString();
};

const getEventResourceIds = (
  event: unknown,
  key: 'fieldIds' | 'viewIds'
): ReadonlyArray<string> => {
  if (!isObjectRecord(event)) {
    return [];
  }

  const ids = event[key];
  if (!Array.isArray(ids)) {
    return [];
  }

  return ids.flatMap((id) => {
    if (!isObjectRecord(id) || typeof id.toString !== 'function') {
      return [];
    }
    return [id.toString()];
  });
};

let nameCounter = 0;
const nextName = (prefix: string) => `${prefix}-${nameCounter++}`;

const insertVersionedArchive = async (
  ctx: SharedTestContext,
  input: { taskId: string; baseId: string; seedTableId: string; recordId: string }
) => {
  const { taskId, baseId, seedTableId, recordId } = input;
  const now = new Date();
  await sql`insert into computed_update_dead_letter
    (id,worker_lane,base_id,seed_table_id,seed_record_ids,change_type,steps,edges,status,
     attempts,max_attempts,next_run_at,estimated_complexity,plan_hash,dirty_stats,run_id,
     origin_run_ids,run_total_steps,run_completed_steps_before,affected_table_ids,
     affected_field_ids,stage_depth,failed_at,created_at,updated_at)
    values(${taskId},'production',${baseId},${seedTableId},null,'update','[]'::jsonb,
      '[]'::jsonb,'dead',1,8,${now},1,${taskId},
      '{"rerunInputs":{"version":1,"complete":true,"seedCount":"1"}}'::jsonb,
      ${taskId},array[${taskId}],0,0,array[${seedTableId}],array[]::text[],0,
      ${now},${now},${now})`.execute(ctx.testContainer.dataDb);
  await sql`insert into computed_update_dead_letter_seed(task_id,table_id,record_id)
    values(${taskId},${seedTableId},${recordId})`.execute(ctx.testContainer.dataDb);
};

const getTableLogEntriesByMessage = (ctx: SharedTestContext, message: string, tableId: string) =>
  ctx.testContainer.spyLogger.getEntriesByMessage(message).filter((entry) => {
    const context = entry.context;
    return isObjectRecord(context) && context['tableId'] === tableId;
  });

const getDbFieldName = async (ctx: SharedTestContext, fieldId: string) => {
  const result = await sql<{ db_field_name: string | null }>`
    SELECT "db_field_name"
    FROM "field"
    WHERE "id" = ${fieldId}
  `.execute(ctx.testContainer.db);

  const dbFieldName = result.rows.at(0)?.db_field_name;
  if (!dbFieldName) {
    throw new Error(`Missing dbFieldName for field ${fieldId}`);
  }

  return dbFieldName;
};

const listRawFieldPairValues = async (
  ctx: SharedTestContext,
  tableId: string,
  firstFieldId: string,
  secondFieldId: string
) => {
  const firstDbFieldName = await getDbFieldName(ctx, firstFieldId);
  const secondDbFieldName = await getDbFieldName(ctx, secondFieldId);

  const result = await sql<{
    __id: string;
    first_value: string | null;
    second_value: string | null;
  }>`
    SELECT
      "__id",
      ${sql.ref(firstDbFieldName)} as "first_value",
      ${sql.ref(secondDbFieldName)} as "second_value"
    FROM ${sql.table(`${ctx.baseId}.${tableId}`)}
    ORDER BY "__auto_number" ASC
  `.execute(ctx.testContainer.db);

  return new Map(
    result.rows.map((row) => [
      row.__id,
      { firstValue: row.first_value, secondValue: row.second_value },
    ])
  );
};

const expectEmptyConvertedCell = (value: unknown) => {
  const isEmpty =
    value === null ||
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && value.length === 0) ||
    value === '[]';
  expect(isEmpty).toBe(true);
};

const physicalTableExists = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM pg_class c
      INNER JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${ctx.baseId}
        AND c.relname = ${tableId}
    ) as "exists"
  `.execute(ctx.testContainer.db);

  return result.rows.at(0)?.exists === true;
};

const dropPhysicalColumn = async (ctx: SharedTestContext, tableId: string, columnName: string) => {
  await sql`
    ALTER TABLE ${sql.table(`${ctx.baseId}.${tableId}`)}
    DROP COLUMN IF EXISTS ${sql.ref(columnName)}
  `.execute(ctx.testContainer.db);
};

const countDeadSchemaOperations = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{ count: number }>`
    SELECT COUNT(*)::int as "count"
    FROM "schema_operation"
    WHERE "table_id" = ${tableId}
      AND "status" = 'dead'
  `.execute(ctx.testContainer.db);

  return result.rows.at(0)?.count ?? 0;
};

const listPhysicalTableIndexes = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{
    name: string;
    is_unique: boolean;
    definition: string;
  }>`
    SELECT
      idx.relname as "name",
      ix.indisunique as "is_unique",
      pg_get_indexdef(idx.oid) as "definition"
    FROM pg_class tbl
    INNER JOIN pg_namespace n ON n.oid = tbl.relnamespace
    INNER JOIN pg_index ix ON ix.indrelid = tbl.oid
    INNER JOIN pg_class idx ON idx.oid = ix.indexrelid
    WHERE n.nspname = ${ctx.baseId}
      AND tbl.relname = ${tableId}
    ORDER BY idx.relname ASC
  `.execute(ctx.testContainer.db);

  return result.rows.map((row) => ({
    name: row.name,
    isUnique: row.is_unique,
    definition: row.definition,
  }));
};

const listPhysicalTableConstraints = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{
    name: string;
    type: string;
    definition: string;
  }>`
    SELECT
      con.conname as "name",
      con.contype as "type",
      pg_get_constraintdef(con.oid) as "definition"
    FROM pg_constraint con
    INNER JOIN pg_class tbl ON tbl.oid = con.conrelid
    INNER JOIN pg_namespace n ON n.oid = tbl.relnamespace
    WHERE n.nspname = ${ctx.baseId}
      AND tbl.relname = ${tableId}
    ORDER BY con.conname ASC
  `.execute(ctx.testContainer.db);

  return result.rows.map((row) => ({
    name: row.name,
    type: row.type,
    definition: row.definition,
  }));
};

const countPhysicalTableRows = async (ctx: SharedTestContext, tableId: string) => {
  if (!(await physicalTableExists(ctx, tableId))) {
    return null;
  }

  const result = await sql<{ count: number }>`
    SELECT COUNT(*)::int as "count"
    FROM ${sql.table(`${ctx.baseId}.${tableId}`)}
  `.execute(ctx.testContainer.db);

  return result.rows.at(0)?.count ?? 0;
};

const countMissingTargetTableDeadLetters = async (
  ctx: SharedTestContext,
  seedTableId: string,
  targetTableId: string
) => {
  const result = await sql<{ count: number }>`
    SELECT COUNT(*)::int as "count"
    FROM "computed_update_dead_letter"
    WHERE "seed_table_id" = ${seedTableId}
      AND "last_error" = ${`Missing target table ${targetTableId}`}
  `.execute(ctx.testContainer.dataDb);

  return result.rows.at(0)?.count ?? 0;
};

const getTableMetaDeleteState = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{
    deleted_time: Date | null;
  }>`
    SELECT "deleted_time"
    FROM "table_meta"
    WHERE "id" = ${tableId}
  `.execute(ctx.testContainer.db);

  const row = result.rows.at(0);
  if (!row) {
    return null;
  }

  return {
    deletedTime: row.deleted_time,
  };
};

const listFieldMetaDeleteStates = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{
    id: string;
    deleted_time: Date | null;
  }>`
    SELECT "id", "deleted_time"
    FROM "field"
    WHERE "table_id" = ${tableId}
    ORDER BY "id" ASC
  `.execute(ctx.testContainer.db);

  return result.rows.map((row) => ({
    id: row.id,
    deletedTime: row.deleted_time,
  }));
};

const listViewMetaDeleteStates = async (ctx: SharedTestContext, tableId: string) => {
  const result = await sql<{
    id: string;
    deleted_time: Date | null;
  }>`
    SELECT "id", "deleted_time"
    FROM "view"
    WHERE "table_id" = ${tableId}
    ORDER BY "id" ASC
  `.execute(ctx.testContainer.db);

  return result.rows.map((row) => ({
    id: row.id,
    deletedTime: row.deleted_time,
  }));
};

const countReferenceRowsForFieldIds = async (
  ctx: SharedTestContext,
  fieldIds: ReadonlyArray<string>
) => {
  if (fieldIds.length === 0) {
    return 0;
  }

  const values = sql.join(fieldIds.map((fieldId) => sql`${fieldId}`));
  const result = await sql<{ count: number }>`
    SELECT COUNT(*)::int as "count"
    FROM "reference"
    WHERE "from_field_id" IN (${values})
       OR "to_field_id" IN (${values})
  `.execute(ctx.testContainer.db);

  return result.rows.at(0)?.count ?? 0;
};

describe('v2 http deleteTable (e2e)', () => {
  let ctx: SharedTestContext;
  let tableId: string;
  let secondTableId: string;
  const createBase = async (name: string) => {
    const response = await fetch(`${ctx.baseUrl}/bases/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, spaceId: ctx.spaceId }),
    });
    const rawBody = await response.json();
    if (response.status !== 201) {
      throw new Error(`CreateBase failed: ${JSON.stringify(rawBody)}`);
    }
    const parsed = createBaseOkResponseSchema.safeParse(rawBody);
    if (!parsed.success || !parsed.data.ok) {
      throw new Error(`CreateBase parse failed: ${JSON.stringify(rawBody)}`);
    }
    return parsed.data.data.base.id;
  };
  const safeDeleteTable = async (targetTableId: string | undefined) => {
    if (!targetTableId) return;
    await ctx.deleteTable(targetTableId).catch(() => undefined);
  };
  const deleteTableWithBaseId = async (
    baseId: string,
    targetTableId: string,
    options?: { mode?: 'soft' | 'permanent' }
  ) => {
    const response = await fetch(`${ctx.baseUrl}/tables/delete`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId,
        tableId: targetTableId,
        mode: options?.mode,
      }),
    });

    if (!response.ok) {
      throw new Error(`DeleteTable failed (${response.status}): ${await response.text()}`);
    }
  };
  const restoreTableWithBaseId = async (baseId: string, targetTableId: string) => {
    const response = await fetch(`${ctx.baseUrl}/tables/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId,
        tableId: targetTableId,
      }),
    });

    if (!response.ok) {
      throw new Error(`RestoreTable failed (${response.status}): ${await response.text()}`);
    }
  };
  const postExplain = async (path: string, payload: Record<string, unknown>) => {
    const response = await fetch(`${ctx.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (response.status !== 200) {
      throw new Error(`Explain request failed (${response.status}): ${await response.text()}`);
    }

    const raw = await response.json();
    const parsed = explainOkResponseSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) {
      throw new Error('Failed to parse explain response');
    }

    return parsed.data.data;
  };

  beforeAll(async () => {
    ctx = await getSharedTestContext();

    const table1 = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Delete Me',
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });
    tableId = table1.id;

    const table2 = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Delete Me Too',
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });
    secondTableId = table2.id;
  });

  it('returns 200 ok and hides deleted tables (fetch)', async () => {
    const response = await fetch(`${ctx.baseUrl}/tables/delete`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId,
      }),
    });

    expect(response.status).toBe(200);

    const rawBody = await response.json();
    const parsed = deleteTableOkResponseSchema.safeParse(rawBody);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const body = parsed.data;

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.id).toBe(tableId);
    expect(body.data.events.some((event) => event.name === 'TableTrashed')).toBe(true);
    expect(await physicalTableExists(ctx, tableId)).toBe(true);

    const getResponse = await fetch(
      `${ctx.baseUrl}/tables/get?baseId=${ctx.baseId}&tableId=${tableId}`
    );
    expect(getResponse.status).toBe(404);

    await ctx.deleteTable(tableId).catch(() => undefined);
  });

  it('returns ok via orpc client', async () => {
    const client = createV2HttpClient({ baseUrl: ctx.baseUrl });

    const body = await client.tables.delete({ baseId: ctx.baseId, tableId: secondTableId });

    expect(body.ok).toBe(true);
    if (!body.ok) return;

    expect(body.data.table.id).toBe(secondTableId);
    expect(body.data.events.some((event) => event.name === 'TableTrashed')).toBe(true);
    await ctx.deleteTable(secondTableId).catch(() => undefined);
  });

  it('supports permanent delete and removes physical storage', async () => {
    const permanentTable = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Delete Permanently',
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });

    const response = await fetch(`${ctx.baseUrl}/tables/delete`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId: permanentTable.id,
        mode: 'permanent',
      }),
    });

    expect(response.status).toBe(200);

    const rawBody = await response.json();
    const parsed = deleteTableOkResponseSchema.safeParse(rawBody);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) return;

    expect(parsed.data.data.events.some((event) => event.name === 'TableDeleted')).toBe(true);
    expect(await physicalTableExists(ctx, permanentTable.id)).toBe(false);
  });

  it('permanently deletes a table whose one-way many-many link to another table owns a junction', async () => {
    let foreignTableId: string | undefined;
    let ownerTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Owned Junction Foreign'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });
      foreignTableId = foreignTable.id;
      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      if (!foreignPrimaryFieldId) {
        throw new Error('Missing owned junction foreign primary field');
      }

      const ownerTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Owned Junction Owner'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });
      ownerTableId = ownerTable.id;
      const withLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: ownerTable.id,
        field: {
          type: 'link',
          name: 'One Way Many Many',
          options: {
            relationship: 'manyMany',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = withLink.fields.find((field) => field.name === 'One Way Many Many')?.id;
      if (!linkFieldId) {
        throw new Error('Missing owned junction link field');
      }

      const storage = await sql<{ fk_host: string }>`
        SELECT options::jsonb->>'fkHostTableName' AS "fk_host"
        FROM "field"
        WHERE "id" = ${linkFieldId}
      `.execute(ctx.testContainer.db);
      const junctionTableName = storage.rows.at(0)?.fk_host.split('.')[1];
      if (!junctionTableName) {
        throw new Error('Missing owned junction table name');
      }
      // The junction keys rows by the owner's id, so the owner cannot be dropped while it stands.
      expect(await physicalTableExists(ctx, junctionTableName)).toBe(true);

      await ctx.deleteTable(ownerTable.id, { mode: 'permanent' });
      ownerTableId = undefined;

      expect(await physicalTableExists(ctx, ownerTable.id)).toBe(false);
      expect(await physicalTableExists(ctx, junctionTableName)).toBe(false);
      expect(await physicalTableExists(ctx, foreignTable.id)).toBe(true);
    } finally {
      await safeDeleteTable(ownerTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('repairs link cleanup rolled back by a failed permanent delete', async () => {
    let targetTableId: string | undefined;
    let hostTableId: string | undefined;
    let dependentViewName: string | undefined;

    try {
      const targetTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Rollback Target'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });
      targetTableId = targetTable.id;
      const targetPrimaryFieldId = targetTable.fields.find((field) => field.isPrimary)?.id;
      if (!targetPrimaryFieldId) {
        throw new Error('Missing rollback target primary field');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Rollback Host'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          {
            type: 'link',
            name: 'Related',
            options: {
              relationship: 'oneMany',
              foreignTableId: targetTable.id,
              lookupFieldId: targetPrimaryFieldId,
              isOneWay: false,
            },
          },
        ],
      });
      hostTableId = hostTable.id;
      dependentViewName = `${targetTable.id}_dependent_view`;

      await sql`
        CREATE VIEW ${sql.table(`${ctx.baseId}.${dependentViewName}`)} AS
        SELECT "__id" FROM ${sql.table(`${ctx.baseId}.${targetTable.id}`)}
      `.execute(ctx.testContainer.db);

      await expect(ctx.deleteTable(targetTable.id, { mode: 'permanent' })).rejects.toThrow(
        'Failed to delete table'
      );

      const operationRows = await sql<{
        id: string;
        status: string;
        phase: string;
        payload: unknown;
        result: unknown;
        last_error: string | null;
      }>`
        SELECT "id", "status", "phase", "payload", "result", "last_error"
        FROM "schema_operation"
        WHERE "table_id" = ${hostTable.id}
          AND "type" = 'table.update'
        ORDER BY "created_time" DESC
        LIMIT 1
      `.execute(ctx.testContainer.db);
      const rolledBackOperation = operationRows.rows.at(0);
      expect(rolledBackOperation).toMatchObject({
        status: 'error',
        phase: 'error',
        last_error: 'Parent transaction rolled back',
      });
      expect(rolledBackOperation?.payload).toBeNull();
      expect(rolledBackOperation?.result).toMatchObject({
        tableUpdateFailure: { code: 'transaction.parent_rolled_back' },
      });

      const runner = ctx.testContainer.container.resolve<SchemaOperationRunnerService>(
        v2CoreTokens.schemaOperationRunnerService
      );
      const runnerContext: IExecutionContext = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
        requestId: 'e2e-parent-rollback-repair',
      };
      const claimNow = new Date(Date.now() + 3_600_000);
      let settledOperation = rolledBackOperation;
      for (let run = 0; run < 20; run += 1) {
        if (settledOperation?.status === 'ready' || settledOperation?.status === 'dead') {
          break;
        }
        await runner.runNext(runnerContext, {
          workerId: 'e2e-parent-rollback-repair',
          now: claimNow,
          staleRunningBefore: new Date(Date.now() - 60_000),
        });
        const rows = await sql<{
          id: string;
          status: string;
          phase: string;
          payload: unknown;
          result: unknown;
          last_error: string | null;
        }>`
          SELECT "id", "status", "phase", "payload", "result", "last_error"
          FROM "schema_operation"
          WHERE "id" = ${rolledBackOperation!.id}
        `.execute(ctx.testContainer.db);
        settledOperation = rows.rows.at(0);
      }

      expect(settledOperation).toMatchObject({
        status: 'ready',
        phase: 'ready',
        last_error: null,
      });
      expect(settledOperation?.result).toMatchObject({
        repaired: 'transaction_rollback',
        tableIds: [hostTable.id],
      });
      expect(await countDeadSchemaOperations(ctx, hostTable.id)).toBe(0);
      await expect(physicalTableExists(ctx, targetTable.id)).resolves.toBe(true);
      const restoredHost = await ctx.getTableById(hostTable.id);
      expect(restoredHost.fields.find((field) => field.name === 'Related')?.type).toBe('link');
    } finally {
      if (dependentViewName) {
        await sql`DROP VIEW IF EXISTS ${sql.table(`${ctx.baseId}.${dependentViewName}`)}`
          .execute(ctx.testContainer.db)
          .catch(() => undefined);
      }
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(targetTableId);
    }
  });

  it('cleans up cross-base incoming references when deleting a foreign table', async () => {
    let foreignBaseId: string | undefined;
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      foreignBaseId = await createBase(nextName('v2-delete-table-foreign-base'));

      const foreignTable = await ctx.createTable({
        baseId: foreignBaseId,
        name: nextName('DeleteTable Cross Base Foreign'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
        records: [{ fields: { Name: 'Cross-A', Value: 'alpha' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing cross-base foreign field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Cross Base Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing cross-base host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Cross Base Link',
          options: {
            baseId: foreignBaseId,
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find(
        (field) => field.name === 'Cross Base Link'
      )?.id;
      if (!linkFieldId) {
        throw new Error('Missing cross-base link field');
      }

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Cross Base Lookup',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const lookupFieldId = tableWithLookup.fields.find(
        (field) => field.name === 'Cross Base Lookup'
      )?.id;
      if (!lookupFieldId) {
        throw new Error('Missing cross-base lookup field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id)).at(0);
      if (!foreignRecord) {
        throw new Error('Missing cross-base foreign record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host Cross',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.drainOutbox();

      await deleteTableWithBaseId(foreignBaseId, foreignTable.id, { mode: 'permanent' });
      await ctx.drainOutbox();

      const refreshedHost = await ctx.getTableById(hostTable.id);
      const refreshedLinkField = refreshedHost.fields.find((field) => field.id === linkFieldId);
      const refreshedLookupField = refreshedHost.fields.find(
        (field) => field.id === lookupFieldId
      ) as { hasError?: boolean; isLookup?: boolean; type?: string } | undefined;
      const hostRecords = await ctx.listRecords(hostTable.id);
      const updatedRecord = hostRecords.find((record) => record.id === hostRecord.id);

      expect(refreshedLinkField?.type).toBe('singleLineText');
      expect(refreshedLookupField?.isLookup).toBe(true);
      expect(refreshedLookupField?.type).toBe('singleLineText');
      expect(refreshedLookupField?.hasError).toBe(true);
      expect(updatedRecord?.fields[linkFieldId]).toBe('Cross-A');
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      if (foreignBaseId && foreignTableId) {
        await deleteTableWithBaseId(foreignBaseId, foreignTableId, { mode: 'permanent' }).catch(
          () => undefined
        );
      }
    }
  });

  it('converts cross-base incoming link fields to text when the foreign table is trashed', async () => {
    let foreignBaseId: string | undefined;
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      foreignBaseId = await createBase(nextName('v2-restore-foreign-cross-base'));

      const foreignTable = await ctx.createTable({
        baseId: foreignBaseId,
        name: nextName('Restore Foreign Cross Base Target'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
        records: [{ fields: { Name: 'Foreign-A', Value: 'alpha' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing restore foreign cross-base field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Restore Foreign Cross Base Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing restore foreign cross-base host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Cross Base Link',
          options: {
            baseId: foreignBaseId,
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find(
        (field) => field.name === 'Cross Base Link'
      )?.id;
      if (!linkFieldId) {
        throw new Error('Missing restore foreign cross-base link field');
      }

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Cross Base Lookup',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const lookupFieldId = tableWithLookup.fields.find(
        (field) => field.name === 'Cross Base Lookup'
      )?.id;
      if (!lookupFieldId) {
        throw new Error('Missing restore foreign cross-base lookup field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id, { baseId: foreignBaseId })).at(
        0
      );
      if (!foreignRecord) {
        throw new Error('Missing restore foreign cross-base record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host Cross',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.drainOutbox();

      await deleteTableWithBaseId(foreignBaseId, foreignTable.id, { mode: 'soft' });
      await ctx.drainOutbox();
      await restoreTableWithBaseId(foreignBaseId, foreignTable.id);
      await ctx.drainOutbox();

      const restoredHost = await ctx.getTableById(hostTable.id);

      expect(restoredHost.fields.find((field) => field.id === linkFieldId)?.type).toBe(
        'singleLineText'
      );
      expect(restoredHost.fields.find((field) => field.id === lookupFieldId)?.hasError).toBe(true);
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      if (foreignBaseId && foreignTableId) {
        await deleteTableWithBaseId(foreignBaseId, foreignTableId, { mode: 'permanent' }).catch(
          () => undefined
        );
      }
    }
  });

  it('[V1 PARITY][trash.e2e-spec.ts] soft delete converts inbound links to text and restore does not relink them', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Restore Same Base Foreign'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
        records: [{ fields: { Name: 'Foreign-A', Value: 'alpha' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing same-base foreign field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Restore Same Base Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing same-base host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Same Base Link',
          options: {
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find((field) => field.name === 'Same Base Link')?.id;
      if (!linkFieldId) {
        throw new Error('Missing same-base link field');
      }

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Same Base Lookup',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const lookupFieldId = tableWithLookup.fields.find(
        (field) => field.name === 'Same Base Lookup'
      )?.id;
      if (!lookupFieldId) {
        throw new Error('Missing same-base lookup field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id)).at(0);
      if (!foreignRecord) {
        throw new Error('Missing same-base foreign record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host Same Base',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.testContainer.processOutbox();

      // v1 parity: trash converts inbound host links to text immediately.
      // Restore brings the foreign table back, but does not reconstruct those
      // converted host fields.
      await ctx.deleteTable(foreignTable.id, { mode: 'soft' });
      await ctx.drainOutbox();
      await expect(ctx.getTableById(foreignTable.id)).rejects.toThrow();

      const hostAfterTrash = await ctx.getTableById(hostTable.id);
      expect(hostAfterTrash.fields.find((field) => field.id === linkFieldId)?.type).toBe(
        'singleLineText'
      );
      expect(hostAfterTrash.fields.find((field) => field.id === lookupFieldId)?.hasError).toBe(
        true
      );

      const restored = await ctx.restoreTable(foreignTable.id);
      expect(restored.id).toBe(foreignTable.id);
      await ctx.testContainer.processOutbox();

      const restoredForeign = await ctx.getTableById(foreignTable.id);
      expect(restoredForeign.fields.map((field) => field.id)).toEqual(
        expect.arrayContaining([foreignPrimaryFieldId, foreignValueFieldId])
      );
      const restoredForeignRecords = await ctx.listRecords(foreignTable.id);
      expect(restoredForeignRecords).toHaveLength(1);
      expect(restoredForeignRecords[0]?.fields[foreignPrimaryFieldId]).toBe('Foreign-A');

      const restoredHost = await ctx.getTableById(hostTable.id);
      expect(restoredHost.fields.find((field) => field.id === linkFieldId)?.type).toBe(
        'singleLineText'
      );
      expect(restoredHost.fields.find((field) => field.id === lookupFieldId)?.hasError).toBe(true);
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('converts inbound oneMany links to text when the host display column is missing', async () => {
    let childTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const childTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Missing Display Child'),
        fields: [{ type: 'singleLineText', name: 'Title', isPrimary: true }],
      });
      childTableId = childTable.id;

      const childPrimaryFieldId = childTable.fields.find((field) => field.isPrimary)?.id;
      if (!childPrimaryFieldId) {
        throw new Error('Missing child primary field id');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Missing Display Host'),
        fields: [
          { type: 'singleLineText', name: 'Title', isPrimary: true },
          {
            type: 'link',
            name: 'Related',
            options: {
              relationship: 'oneMany',
              foreignTableId: childTable.id,
              lookupFieldId: childPrimaryFieldId,
              isOneWay: false,
            },
          },
        ],
      });
      hostTableId = hostTable.id;

      const relatedField = hostTable.fields.find((field) => field.name === 'Related');
      if (!relatedField) {
        throw new Error('Missing host related field');
      }

      const relatedDbFieldName = await getDbFieldName(ctx, relatedField.id);
      await dropPhysicalColumn(ctx, hostTable.id, relatedDbFieldName);

      await ctx.deleteTable(childTable.id, { mode: 'soft' });
      await ctx.drainOutbox();
      await expect(ctx.getTableById(childTable.id)).rejects.toThrow();

      const hostAfterDelete = await ctx.getTableById(hostTable.id);
      expect(hostAfterDelete.fields.find((field) => field.id === relatedField.id)?.type).toBe(
        'singleLineText'
      );
      expect(await countDeadSchemaOperations(ctx, hostTable.id)).toBe(0);
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(childTableId);
    }
  });

  it('clears formula over lookup values when deleting a foreign table', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Formula Foreign'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
        records: [{ fields: { Name: 'Formula-A', Value: 'alpha' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing formula foreign field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Formula Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing formula host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Formula Link',
          options: {
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find((field) => field.name === 'Formula Link')?.id;
      if (!linkFieldId) {
        throw new Error('Missing formula link field');
      }

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Formula Lookup',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const lookupFieldId = tableWithLookup.fields.find(
        (field) => field.name === 'Formula Lookup'
      )?.id;
      if (!lookupFieldId) {
        throw new Error('Missing formula lookup field');
      }

      const tableWithFormula = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'formula',
          name: 'Formula Lookup State',
          options: {
            expression: `IF(COUNTA({${lookupFieldId}})=0, "no lookup", "has lookup")`,
          },
        },
      });
      const formulaFieldId = tableWithFormula.fields.find(
        (field) => field.name === 'Formula Lookup State'
      )?.id;
      if (!formulaFieldId) {
        throw new Error('Missing formula field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id)).at(0);
      if (!foreignRecord) {
        throw new Error('Missing formula foreign record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host Formula',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.drainOutbox();

      const beforeDeleteRecord = (await ctx.listRecords(hostTable.id)).find(
        (record) => record.id === hostRecord.id
      );
      expect(beforeDeleteRecord?.fields[lookupFieldId]).toEqual(['alpha']);
      expect(beforeDeleteRecord?.fields[formulaFieldId]).toBe('has lookup');

      await ctx.deleteTable(foreignTable.id, { mode: 'permanent' });
      await ctx.drainOutbox();

      const refreshedHost = await ctx.getTableById(hostTable.id);
      const refreshedLinkField = refreshedHost.fields.find((field) => field.id === linkFieldId);
      const refreshedLookupField = refreshedHost.fields.find(
        (field) => field.id === lookupFieldId
      ) as { hasError?: boolean } | undefined;
      const refreshedFormulaField = refreshedHost.fields.find(
        (field) => field.id === formulaFieldId
      );
      const updatedRecord = (await ctx.listRecords(hostTable.id)).find(
        (record) => record.id === hostRecord.id
      );

      expect(refreshedLinkField?.type).toBe('singleLineText');
      expect(refreshedLookupField?.hasError).toBe(true);
      expect(refreshedFormulaField?.type).toBe('formula');
      expect(updatedRecord?.fields[linkFieldId]).toBe('Formula-A');
      expectEmptyConvertedCell(updatedRecord?.fields[lookupFieldId]);
      expect(updatedRecord?.fields[formulaFieldId]).toBeNull();
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('deletes a foreign table when referencing link fields already have duplicate names', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Duplicate Link Name Foreign'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      if (!foreignPrimaryFieldId) {
        throw new Error('Missing duplicate-name foreign primary field');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Duplicate Link Name Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const tableWithFirstLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Public Release Drafts A',
          options: {
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const firstLinkFieldId = tableWithFirstLink.fields.find(
        (field) => field.name === 'Public Release Drafts A'
      )?.id;
      if (!firstLinkFieldId) {
        throw new Error('Missing first duplicate-name link field');
      }

      const tableWithSecondLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Public Release Drafts B',
          options: {
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const secondLinkFieldId = tableWithSecondLink.fields.find(
        (field) => field.name === 'Public Release Drafts B'
      )?.id;
      if (!secondLinkFieldId) {
        throw new Error('Missing second duplicate-name link field');
      }

      await sql`
        UPDATE "field"
        SET "name" = 'Public Release Drafts'
        WHERE "id" IN (${firstLinkFieldId}, ${secondLinkFieldId})
      `.execute(ctx.testContainer.db);

      await ctx.deleteTable(foreignTable.id, { mode: 'permanent' });

      const refreshedHost = await ctx.getTableById(hostTable.id);
      const convertedFields = refreshedHost.fields.filter((field) =>
        [firstLinkFieldId, secondLinkFieldId].includes(field.id)
      );

      expect(convertedFields).toHaveLength(2);
      expect(convertedFields.every((field) => field.name === 'Public Release Drafts')).toBe(true);
      expect(convertedFields.every((field) => field.type === 'singleLineText')).toBe(true);
    } finally {
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('creates records when a retained link points to a non-loadable foreign table', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Unavailable Foreign'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        records: [{ fields: { Name: 'unavailable-a' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      if (!foreignPrimaryFieldId) {
        throw new Error('Missing unavailable foreign primary field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id)).at(0);
      if (!foreignRecord) {
        throw new Error('Missing unavailable foreign record');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Unavailable Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing unavailable host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Public Release Drafts',
          options: {
            relationship: 'manyMany',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find(
        (field) => field.name === 'Public Release Drafts'
      )?.id;
      if (!linkFieldId) {
        throw new Error('Missing unavailable link field');
      }

      await sql`
        UPDATE "table_meta"
        SET "provision_state" = 'error'
        WHERE "id" = ${foreignTable.id}
      `.execute(ctx.testContainer.metaDb);

      const beforeDeadLetters = await countMissingTargetTableDeadLetters(
        ctx,
        hostTable.id,
        foreignTable.id
      );

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host with retained unavailable link',
        [linkFieldId]: [{ id: foreignRecord.id }],
      });
      await ctx.drainOutbox();

      const afterDeadLetters = await countMissingTargetTableDeadLetters(
        ctx,
        hostTable.id,
        foreignTable.id
      );
      const storedRecord = (await ctx.listRecords(hostTable.id)).find(
        (record) => record.id === hostRecord.id
      );

      expect(storedRecord?.fields[hostPrimaryFieldId]).toBe('Host with retained unavailable link');
      expect(afterDeadLetters).toBe(beforeDeadLetters);
    } finally {
      if (foreignTableId) {
        await sql`
          UPDATE "table_meta"
          SET "provision_state" = 'ready'
          WHERE "id" = ${foreignTableId}
        `.execute(ctx.testContainer.metaDb);
      }
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('publishes schema refresh action triggers for affected host tables during delete-table side effects', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Refresh Foreign'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        records: [{ fields: { Name: 'refresh-a' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      if (!foreignPrimaryFieldId) {
        throw new Error('Missing refresh foreign primary field');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('DeleteTable Refresh Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing refresh host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Foreign Link',
          options: {
            relationship: 'oneOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find((field) => field.name === 'Foreign Link')?.id;
      if (!linkFieldId) {
        throw new Error('Missing refresh link field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id)).at(0);
      if (!foreignRecord) {
        throw new Error('Missing refresh foreign record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'refresh-host',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.drainOutbox();

      const beforeEventCount = ctx.testContainer.eventBus.events().length;

      await ctx.deleteTable(foreignTable.id, { mode: 'permanent' });
      await ctx.drainOutbox();

      const newEvents = ctx.testContainer.eventBus.events().slice(beforeEventCount);
      const actionTriggerTableIds = newEvents
        .filter((event) => getDomainEventName(event) === 'TableActionTriggerRequested')
        .map((event) => getEventTableId(event))
        .filter((tableId): tableId is string => Boolean(tableId));

      expect(actionTriggerTableIds).toContain(hostTable.id);
      expect(actionTriggerTableIds).not.toContain(foreignTable.id);
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('keeps physical schema on soft delete and removes schema/meta artifacts on permanent delete', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Artifact Foreign',
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        records: [{ fields: { Name: 'Foreign-1' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      if (!foreignPrimaryFieldId) {
        throw new Error('Missing artifact foreign primary field');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Artifact Host',
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing artifact host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'One Way Foreign Link',
          options: {
            relationship: 'oneOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find(
        (field) => field.name === 'One Way Foreign Link'
      )?.id;
      if (!linkFieldId) {
        throw new Error('Missing artifact link field');
      }

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Foreign Name',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
          },
        },
      });
      const trackedFieldIds = tableWithLookup.fields.map((field) => field.id);

      const foreignRecord = (await ctx.listRecords(foreignTable.id)).at(0);
      if (!foreignRecord) {
        throw new Error('Missing artifact foreign record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host-1',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.drainOutbox();

      const beforeSoftIndexes = await listPhysicalTableIndexes(ctx, hostTable.id);
      const beforeSoftConstraints = await listPhysicalTableConstraints(ctx, hostTable.id);
      const beforeSoftRowCount = await countPhysicalTableRows(ctx, hostTable.id);
      const beforeSoftTableMeta = await getTableMetaDeleteState(ctx, hostTable.id);
      const beforeSoftFieldMeta = await listFieldMetaDeleteStates(ctx, hostTable.id);
      const beforeSoftViewMeta = await listViewMetaDeleteStates(ctx, hostTable.id);
      const beforeSoftReferenceCount = await countReferenceRowsForFieldIds(ctx, trackedFieldIds);

      expect(await physicalTableExists(ctx, hostTable.id)).toBe(true);
      expect(beforeSoftIndexes.length).toBeGreaterThanOrEqual(3);
      expect(beforeSoftIndexes.some((index) => index.isUnique)).toBe(true);
      expect(beforeSoftConstraints.some((constraint) => constraint.type === 'f')).toBe(true);
      expect(beforeSoftRowCount).toBe(1);
      expect(beforeSoftTableMeta?.deletedTime).toBeNull();
      expect(beforeSoftFieldMeta).toHaveLength(tableWithLookup.fields.length);
      expect(beforeSoftFieldMeta.every((field) => field.deletedTime == null)).toBe(true);
      expect(beforeSoftViewMeta.length).toBeGreaterThan(0);
      expect(beforeSoftViewMeta.every((view) => view.deletedTime == null)).toBe(true);
      expect(beforeSoftReferenceCount).toBeGreaterThan(0);

      await ctx.deleteTable(hostTable.id, { mode: 'soft' });
      await ctx.drainOutbox();

      const afterSoftIndexes = await listPhysicalTableIndexes(ctx, hostTable.id);
      const afterSoftConstraints = await listPhysicalTableConstraints(ctx, hostTable.id);
      const afterSoftRowCount = await countPhysicalTableRows(ctx, hostTable.id);
      const afterSoftTableMeta = await getTableMetaDeleteState(ctx, hostTable.id);
      const afterSoftFieldMeta = await listFieldMetaDeleteStates(ctx, hostTable.id);
      const afterSoftViewMeta = await listViewMetaDeleteStates(ctx, hostTable.id);
      const afterSoftReferenceCount = await countReferenceRowsForFieldIds(ctx, trackedFieldIds);

      expect(await physicalTableExists(ctx, hostTable.id)).toBe(true);
      expect(afterSoftIndexes).toEqual(beforeSoftIndexes);
      expect(afterSoftConstraints).toEqual(beforeSoftConstraints);
      expect(afterSoftRowCount).toBe(beforeSoftRowCount);
      expect(afterSoftTableMeta?.deletedTime).not.toBeNull();
      expect(afterSoftFieldMeta).toHaveLength(beforeSoftFieldMeta.length);
      expect(afterSoftFieldMeta.every((field) => field.deletedTime != null)).toBe(true);
      expect(afterSoftViewMeta).toHaveLength(beforeSoftViewMeta.length);
      expect(afterSoftViewMeta.every((view) => view.deletedTime != null)).toBe(true);
      expect(afterSoftReferenceCount).toBe(beforeSoftReferenceCount);

      await ctx.deleteTable(hostTable.id, { mode: 'permanent' });
      hostTableId = undefined;

      const afterPermanentIndexes = await listPhysicalTableIndexes(ctx, hostTable.id);
      const afterPermanentConstraints = await listPhysicalTableConstraints(ctx, hostTable.id);
      const afterPermanentTableMeta = await getTableMetaDeleteState(ctx, hostTable.id);
      const afterPermanentFieldMeta = await listFieldMetaDeleteStates(ctx, hostTable.id);
      const afterPermanentViewMeta = await listViewMetaDeleteStates(ctx, hostTable.id);
      const afterPermanentReferenceCount = await countReferenceRowsForFieldIds(
        ctx,
        trackedFieldIds
      );

      expect(await physicalTableExists(ctx, hostTable.id)).toBe(false);
      expect(await countPhysicalTableRows(ctx, hostTable.id)).toBeNull();
      expect(afterPermanentIndexes).toHaveLength(0);
      expect(afterPermanentConstraints).toHaveLength(0);
      expect(afterPermanentTableMeta).toBeNull();
      expect(afterPermanentFieldMeta).toHaveLength(0);
      expect(afterPermanentViewMeta).toHaveLength(0);
      expect(afterPermanentReferenceCount).toBe(0);

      expect(await physicalTableExists(ctx, foreignTable.id)).toBe(true);
      expect((await getTableMetaDeleteState(ctx, foreignTable.id))?.deletedTime).toBeNull();
    } finally {
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('restores a soft-deleted table without recreating physical storage', async () => {
    let tableId: string | undefined;

    try {
      const table = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Restore Table Candidate'),
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        records: [{ fields: { Name: 'Alpha' } }],
      });
      tableId = table.id;

      const primaryFieldId = table.fields.find((field) => field.isPrimary)?.id;
      if (!primaryFieldId) {
        throw new Error('Missing restore table primary field');
      }

      const indexesBeforeDelete = await listPhysicalTableIndexes(ctx, table.id);
      const constraintsBeforeDelete = await listPhysicalTableConstraints(ctx, table.id);
      expect(await physicalTableExists(ctx, table.id)).toBe(true);
      expect(await countPhysicalTableRows(ctx, table.id)).toBe(1);

      await ctx.deleteTable(table.id, { mode: 'soft' });

      expect(await physicalTableExists(ctx, table.id)).toBe(true);
      expect((await getTableMetaDeleteState(ctx, table.id))?.deletedTime).toEqual(expect.any(Date));
      expect(
        (await listFieldMetaDeleteStates(ctx, table.id)).every((field) => field.deletedTime)
      ).toBe(true);
      expect(
        (await listViewMetaDeleteStates(ctx, table.id)).every((view) => view.deletedTime)
      ).toBe(true);
      await expect(ctx.getTableById(table.id)).rejects.toThrow();

      const beforeRestoreEventCount = ctx.testContainer.eventBus.events().length;
      const restored = await ctx.restoreTable(table.id);
      const restoreEvents = ctx.testContainer.eventBus.events().slice(beforeRestoreEventCount);

      expect(restored.id).toBe(table.id);
      expect(restoreEvents.map(getDomainEventName)).toContain('TableRestored');
      expect(await physicalTableExists(ctx, table.id)).toBe(true);
      expect((await getTableMetaDeleteState(ctx, table.id))?.deletedTime).toBeNull();
      expect(
        (await listFieldMetaDeleteStates(ctx, table.id)).every((field) => !field.deletedTime)
      ).toBe(true);
      expect(
        (await listViewMetaDeleteStates(ctx, table.id)).every((view) => !view.deletedTime)
      ).toBe(true);
      expect(await listPhysicalTableIndexes(ctx, table.id)).toEqual(indexesBeforeDelete);
      expect(await listPhysicalTableConstraints(ctx, table.id)).toEqual(constraintsBeforeDelete);

      const listedTables = await ctx.listTables();
      expect(listedTables.some((listedTable) => listedTable.id === table.id)).toBe(true);

      const records = await ctx.listRecords(table.id, { limit: 10 });
      expect(records).toHaveLength(1);
      expect(records[0]?.fields[primaryFieldId]).toBe('Alpha');
    } finally {
      await safeDeleteTable(tableId);
    }
  });

  it('turns public links off as a table goes to the trash, and restores it private', async () => {
    let tableId: string | undefined;

    try {
      const table = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Trash Public Files'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'attachment', name: 'Cover', options: { isPublic: true } },
          { type: 'attachment', name: 'Contracts' },
        ],
      });
      tableId = table.id;
      const versions = async () => {
        const result = await sql<{ name: string; version: number; options: string | null }>`
          SELECT "name", "version", "options" FROM "field" WHERE "table_id" = ${table.id}
        `.execute(ctx.testContainer.db);
        return Object.fromEntries(result.rows.map((row) => [row.name, row]));
      };
      const before = await versions();
      expect(JSON.parse(before.Cover!.options ?? '{}').isPublic).toBe(true);

      const beforeDeleteEventCount = ctx.testContainer.eventBus.events().length;
      await ctx.deleteTable(table.id, { mode: 'soft' });
      const deleteEvents = ctx.testContainer.eventBus.events().slice(beforeDeleteEventCount);

      const trashed = await versions();
      expect(JSON.parse(trashed.Cover!.options ?? '{}').isPublic).toBeFalsy();
      expect(trashed.Cover!.version).toBe(before.Cover!.version + 1);
      expect(trashed.Contracts!.version).toBe(before.Contracts!.version);
      const deleteEventNames = deleteEvents.map(getDomainEventName);
      expect(deleteEventNames).toContain('TableTrashed');
      expect(deleteEventNames).not.toContain('FieldUpdated');

      const restored = await ctx.restoreTable(table.id);
      const cover = restored.fields.find((field) => field.name === 'Cover');
      expect((cover?.options as { isPublic?: boolean } | undefined)?.isPublic).toBeFalsy();

      // the switch turns back on as any edit does
      await ctx.updateField({
        tableId: table.id,
        fieldId: cover!.id,
        field: { type: 'attachment', options: { isPublic: true } },
      });
      expect(JSON.parse((await versions()).Cover!.options ?? '{}').isPublic).toBe(true);
    } finally {
      await safeDeleteTable(tableId);
    }
  });

  it('does not restore fields and views deleted before the table was soft-deleted', async () => {
    let tableId: string | undefined;

    try {
      const table = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Restore Table With Historical Trash'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Archived Field' },
        ],
        views: [
          { type: 'grid', name: 'Active View' },
          { type: 'grid', name: 'Archived View' },
        ],
        records: [{ fields: { Name: 'Alpha', 'Archived Field': 'legacy' } }],
      });
      tableId = table.id;

      const primaryFieldId = table.fields.find((field) => field.isPrimary)?.id;
      const archivedFieldId = table.fields.find((field) => field.name === 'Archived Field')?.id;
      const activeViewId = table.views.find((view) => view.name === 'Active View')?.id;
      const archivedViewId = table.views.find((view) => view.name === 'Archived View')?.id;
      if (!primaryFieldId || !archivedFieldId || !activeViewId || !archivedViewId) {
        throw new Error('Missing historical trash restore fixture ids');
      }

      await ctx.deleteField({ tableId: table.id, fieldId: archivedFieldId });
      const historicalDeletedTime = new Date('2000-01-01T00:00:00.000Z');
      await ctx.testContainer.db
        .updateTable('field')
        .set({
          deleted_time: historicalDeletedTime,
          last_modified_time: historicalDeletedTime,
        })
        .where('id', '=', archivedFieldId)
        .where('deleted_time', 'is not', null)
        .executeTakeFirstOrThrow();
      await ctx.testContainer.db
        .updateTable('view')
        .set({
          deleted_time: historicalDeletedTime,
          last_modified_time: historicalDeletedTime,
        })
        .where('id', '=', archivedViewId)
        .where('deleted_time', 'is', null)
        .executeTakeFirstOrThrow();

      const beforeTableDelete = await ctx.getTableById(table.id);
      expect(beforeTableDelete.fields.some((field) => field.id === archivedFieldId)).toBe(false);
      expect(beforeTableDelete.views.some((view) => view.id === archivedViewId)).toBe(false);
      expect(beforeTableDelete.views.some((view) => view.id === activeViewId)).toBe(true);

      await ctx.deleteTable(table.id, { mode: 'soft' });
      const beforeRestoreEventCount = ctx.testContainer.eventBus.events().length;
      const restoreResult = await ctx.restoreTable(table.id);
      const restoreEvent = ctx.testContainer.eventBus
        .events()
        .slice(beforeRestoreEventCount)
        .find((event) => getDomainEventName(event) === 'TableRestored');

      expect(restoreResult.fields.some((field) => field.id === archivedFieldId)).toBe(false);
      expect(restoreResult.views.some((view) => view.id === archivedViewId)).toBe(false);
      expect(restoreResult.views.some((view) => view.id === activeViewId)).toBe(true);
      expect(restoreEvent).toBeDefined();
      expect(getEventResourceIds(restoreEvent, 'fieldIds')).toContain(primaryFieldId);
      expect(getEventResourceIds(restoreEvent, 'fieldIds')).not.toContain(archivedFieldId);
      expect(getEventResourceIds(restoreEvent, 'viewIds')).toContain(activeViewId);
      expect(getEventResourceIds(restoreEvent, 'viewIds')).not.toContain(archivedViewId);

      const restored = await ctx.getTableById(table.id);
      expect(restored.fields.some((field) => field.id === archivedFieldId)).toBe(false);
      expect(restored.views.some((view) => view.id === archivedViewId)).toBe(false);
      expect(restored.views.some((view) => view.id === activeViewId)).toBe(true);

      const fieldDeleteStates = await listFieldMetaDeleteStates(ctx, table.id);
      const viewDeleteStates = await listViewMetaDeleteStates(ctx, table.id);
      expect(fieldDeleteStates.find((field) => field.id === archivedFieldId)?.deletedTime).toEqual(
        expect.any(Date)
      );
      expect(viewDeleteStates.find((view) => view.id === archivedViewId)?.deletedTime).toEqual(
        expect.any(Date)
      );
      expect(viewDeleteStates.find((view) => view.id === activeViewId)?.deletedTime).toBeNull();

      const records = await ctx.listRecords(table.id, { limit: 10 });
      expect(records).toHaveLength(1);
      expect(records[0]?.fields[primaryFieldId]).toBe('Alpha');
      expect(records[0]?.fields).not.toHaveProperty(archivedFieldId);
    } finally {
      await safeDeleteTable(tableId);
    }
  });

  it('restores a soft-deleted table with cross-base link and lookup fields', async () => {
    let foreignBaseId: string | undefined;
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      foreignBaseId = await createBase(nextName('v2-restore-cross-base-foreign-base'));

      const foreignTable = await ctx.createTable({
        baseId: foreignBaseId,
        name: nextName('Restore Cross Base Foreign'),
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
        records: [{ fields: { Name: 'Foreign-A', Value: 'alpha' } }],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing restore cross-base foreign field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: nextName('Restore Cross Base Host'),
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) {
        throw new Error('Missing restore cross-base host primary field');
      }

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Cross Base Link',
          options: {
            baseId: foreignBaseId,
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find(
        (field) => field.name === 'Cross Base Link'
      )?.id;
      if (!linkFieldId) {
        throw new Error('Missing restore cross-base link field');
      }

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Cross Base Lookup',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const lookupFieldId = tableWithLookup.fields.find(
        (field) => field.name === 'Cross Base Lookup'
      )?.id;
      if (!lookupFieldId) {
        throw new Error('Missing restore cross-base lookup field');
      }

      const foreignRecord = (await ctx.listRecords(foreignTable.id, { baseId: foreignBaseId })).at(
        0
      );
      if (!foreignRecord) {
        throw new Error('Missing restore cross-base foreign record');
      }

      const hostRecord = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host Cross',
      });
      await ctx.updateRecord(hostTable.id, hostRecord.id, {
        [linkFieldId]: { id: foreignRecord.id },
      });
      await ctx.drainOutbox();

      await ctx.deleteTable(hostTable.id, { mode: 'soft' });
      await ctx.restoreTable(hostTable.id);
      await ctx.drainOutbox();

      const restoredTable = await ctx.getTableById(hostTable.id);
      const restoredRecords = await ctx.listRecords(hostTable.id);
      const restoredRecord = restoredRecords.find((record) => record.id === hostRecord.id);

      expect(restoredTable.fields.find((field) => field.id === linkFieldId)?.type).toBe('link');
      expect(restoredTable.fields.find((field) => field.id === lookupFieldId)?.type).toBe(
        'singleLineText'
      );
      expect(restoredTable.fields.find((field) => field.id === lookupFieldId)?.isLookup).toBe(true);
      expect(restoredRecord?.fields[hostPrimaryFieldId]).toBe('Host Cross');
    } finally {
      await ctx.drainOutbox().catch(() => undefined);
      await safeDeleteTable(hostTableId);
      if (foreignBaseId && foreignTableId) {
        await deleteTableWithBaseId(foreignBaseId, foreignTableId, { mode: 'permanent' }).catch(
          () => undefined
        );
      }
    }
  });

  it('explains delete table side effects without mutating real tables', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Explain Foreign',
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing explain foreign field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Explain Host',
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;

      const tableWithLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Foreign Link',
          options: {
            relationship: 'manyOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
          },
        },
      });
      const linkFieldId = tableWithLink.fields.find((field) => field.name === 'Foreign Link')?.id;
      if (!linkFieldId) throw new Error('Missing explain link field');

      await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Foreign Value',
          options: {
            linkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });

      const result = await postExplain('/tables/explainDeleteTable', {
        baseId: ctx.baseId,
        tableId: foreignTable.id,
        mode: 'permanent',
        analyze: false,
        includeSql: true,
        includeGraph: false,
        includeLocks: false,
      });

      expect(result.command.type).toBe('DeleteTable');
      expect(result.command.tableId).toBe(foreignTable.id);
      expect(result.command.tableName).toBe('DeleteTable Explain Foreign');
      expect(
        result.sqlExplains.some(
          (step) =>
            step.sql.toLowerCase().includes('drop table') && step.sql.includes(foreignTable.id)
        )
      ).toBe(true);
      expect(
        result.sqlExplains.some(
          (step) =>
            step.sql.includes(hostTable.id) &&
            (step.sql.toLowerCase().includes('alter table') ||
              step.sql.toLowerCase().startsWith('update ') ||
              step.sql.toLowerCase().startsWith('with '))
        )
      ).toBe(true);

      const refreshedForeign = await ctx.getTableById(foreignTable.id);
      const refreshedHost = await ctx.getTableById(hostTable.id);
      const refreshedLinkField = refreshedHost.fields.find((field) => field.id === linkFieldId);
      const refreshedLookupField = refreshedHost.fields.find(
        (field) => field.name === 'Foreign Value'
      ) as { hasError?: boolean } | undefined;

      expect(refreshedForeign.id).toBe(foreignTable.id);
      expect(refreshedLinkField?.type).toBe('link');
      expect(refreshedLookupField?.hasError).not.toBe(true);
    } finally {
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  // V1 delete-table parity inventory:
  // - table.e2e-spec.ts: should delete table and clean up link and lookup fields
  // - trash.e2e-spec.ts: delete -> retrieve/restore/reset base trash items
  it('[V1 PARITY][table.e2e-spec.ts] cleans up mixed link/computed fields when deleting a foreign table', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Foreign',
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
        ],
        records: [
          { fields: { Name: 'A', Value: 'alpha' } },
          { fields: { Name: 'B', Value: 'beta' } },
        ],
      });
      foreignTableId = foreignTable.id;

      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      if (!foreignPrimaryFieldId || !foreignValueFieldId) {
        throw new Error('Missing foreign field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Host',
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
      });
      hostTableId = hostTable.id;
      const hostPrimaryFieldId = hostTable.fields.find((field) => field.isPrimary)?.id;
      if (!hostPrimaryFieldId) throw new Error('Missing host primary field');

      const tableWithTwoWayLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'Two Way Foreign Link',
          options: {
            relationship: 'manyMany',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
          },
        },
      });
      const twoWayLinkFieldId = tableWithTwoWayLink.fields.find(
        (field) => field.name === 'Two Way Foreign Link'
      )?.id;
      if (!twoWayLinkFieldId) throw new Error('Missing two-way link field');

      const tableWithOneWayLink = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'link',
          name: 'One Way Foreign Link',
          options: {
            relationship: 'oneOne',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimaryFieldId,
            isOneWay: true,
          },
        },
      });
      const oneWayLinkFieldId = tableWithOneWayLink.fields.find(
        (field) => field.name === 'One Way Foreign Link'
      )?.id;
      if (!oneWayLinkFieldId) throw new Error('Missing one-way link field');

      const tableWithLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'lookup',
          name: 'Foreign Lookup',
          options: {
            linkFieldId: twoWayLinkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const lookupFieldId = tableWithLookup.fields.find(
        (field) => field.name === 'Foreign Lookup'
      )?.id;
      if (!lookupFieldId) throw new Error('Missing lookup field');

      const tableWithRollup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'rollup',
          name: 'Foreign Rollup',
          options: {
            expression: 'countall({values})',
          },
          config: {
            linkFieldId: twoWayLinkFieldId,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
          },
        },
      });
      const rollupFieldId = tableWithRollup.fields.find(
        (field) => field.name === 'Foreign Rollup'
      )?.id;
      if (!rollupFieldId) throw new Error('Missing rollup field');

      const foreignRecords = await ctx.listRecords(foreignTable.id);
      const foreignRecordA = foreignRecords.find(
        (record) => record.fields[foreignPrimaryFieldId] === 'A'
      );
      const foreignRecordB = foreignRecords.find(
        (record) => record.fields[foreignPrimaryFieldId] === 'B'
      );
      if (!foreignRecordA || !foreignRecordB) throw new Error('Missing foreign records');

      const hostRecordA = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host-1',
      });
      const hostRecordB = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host-2',
      });
      const hostRecordEmpty = await ctx.createRecord(hostTable.id, {
        [hostPrimaryFieldId]: 'Host-3',
      });

      await ctx.updateRecord(hostTable.id, hostRecordA.id, {
        [twoWayLinkFieldId]: [{ id: foreignRecordA.id }],
        [oneWayLinkFieldId]: { id: foreignRecordA.id },
      });
      await ctx.updateRecord(hostTable.id, hostRecordB.id, {
        [twoWayLinkFieldId]: [{ id: foreignRecordB.id }],
        [oneWayLinkFieldId]: { id: foreignRecordB.id },
      });
      await ctx.drainOutbox();

      ctx.clearLogs();

      await ctx.deleteTable(foreignTable.id, { mode: 'permanent' });
      await ctx.drainOutbox();

      const refreshedHost = await ctx.getTableById(hostTable.id);
      const twoWayLinkField = refreshedHost.fields.find((field) => field.id === twoWayLinkFieldId);
      const oneWayLinkField = refreshedHost.fields.find((field) => field.id === oneWayLinkFieldId);
      const lookupField = refreshedHost.fields.find((field) => field.id === lookupFieldId) as
        | { hasError?: boolean }
        | undefined;
      const rollupField = refreshedHost.fields.find((field) => field.id === rollupFieldId) as
        | { hasError?: boolean }
        | undefined;

      expect(twoWayLinkField?.type).toBe('singleLineText');
      expect(oneWayLinkField?.type).toBe('singleLineText');
      expect(lookupField?.hasError).toBe(true);
      expect(rollupField?.hasError).toBe(true);

      const refreshedRecords = await ctx.listRecords(hostTable.id);
      const updatedHostRecordA = refreshedRecords.find((record) => record.id === hostRecordA.id);
      const updatedHostRecordB = refreshedRecords.find((record) => record.id === hostRecordB.id);
      const updatedHostRecordEmpty = refreshedRecords.find(
        (record) => record.id === hostRecordEmpty.id
      );
      expect(updatedHostRecordA?.fields[twoWayLinkFieldId]).toBe('A');
      expect(updatedHostRecordA?.fields[oneWayLinkFieldId]).toBe('A');
      expect(updatedHostRecordB?.fields[twoWayLinkFieldId]).toBe('B');
      expect(updatedHostRecordB?.fields[oneWayLinkFieldId]).toBe('B');
      expectEmptyConvertedCell(updatedHostRecordEmpty?.fields[twoWayLinkFieldId]);
      expectEmptyConvertedCell(updatedHostRecordEmpty?.fields[oneWayLinkFieldId]);

      const rawHostValues = await listRawFieldPairValues(
        ctx,
        hostTable.id,
        twoWayLinkFieldId,
        oneWayLinkFieldId
      );
      expect(rawHostValues.get(hostRecordA.id)).toEqual({
        firstValue: 'A',
        secondValue: 'A',
      });
      expect(rawHostValues.get(hostRecordB.id)).toEqual({
        firstValue: 'B',
        secondValue: 'B',
      });
      expect(rawHostValues.get(hostRecordEmpty.id)).toEqual({
        firstValue: null,
        secondValue: null,
      });
    } finally {
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it('marks conditional lookup and conditional rollup errored when the foreign table is deleted', async () => {
    let foreignTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const foreignTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Conditional Foreign',
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          { type: 'singleLineText', name: 'Value' },
          { type: 'number', name: 'Score' },
        ],
        records: [{ fields: { Name: 'Row-A', Value: 'alpha', Score: 1 } }],
      });
      foreignTableId = foreignTable.id;

      const foreignValueFieldId = foreignTable.fields.find((field) => field.name === 'Value')?.id;
      const foreignScoreFieldId = foreignTable.fields.find((field) => field.name === 'Score')?.id;
      if (!foreignValueFieldId || !foreignScoreFieldId) {
        throw new Error('Missing foreign conditional field ids');
      }

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: 'DeleteTable Conditional Host',
        fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
        records: [{ fields: { 'Host Name': 'Host-1' } }],
      });
      hostTableId = hostTable.id;

      const tableWithConditionalLookup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'conditionalLookup',
          name: 'Conditional Lookup',
          options: {
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignValueFieldId,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: foreignValueFieldId, operator: 'is', value: 'alpha' }],
              },
              sort: {
                fieldId: foreignScoreFieldId,
                order: 'asc',
              },
              limit: 1,
            },
          },
        },
      });
      const conditionalLookupFieldId = tableWithConditionalLookup.fields.find(
        (field) => field.name === 'Conditional Lookup'
      )?.id;
      if (!conditionalLookupFieldId) throw new Error('Missing conditional lookup field');

      const tableWithConditionalRollup = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'conditionalRollup',
          name: 'Conditional Rollup',
          options: {
            expression: 'sum({values})',
          },
          config: {
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignScoreFieldId,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: foreignValueFieldId, operator: 'is', value: 'alpha' }],
              },
              sort: {
                fieldId: foreignScoreFieldId,
                order: 'asc',
              },
              limit: 1,
            },
          },
        },
      });
      const conditionalRollupFieldId = tableWithConditionalRollup.fields.find(
        (field) => field.name === 'Conditional Rollup'
      )?.id;
      if (!conditionalRollupFieldId) throw new Error('Missing conditional rollup field');

      await ctx.drainOutbox();
      ctx.clearLogs();
      await ctx.deleteTable(foreignTable.id, { mode: 'permanent' });
      await ctx.drainOutbox();

      const hostBackfillStarts = getTableLogEntriesByMessage(
        ctx,
        'computed:backfillMany:start',
        hostTable.id
      );
      expect(hostBackfillStarts).toHaveLength(1);
      const hostBackfillFieldSets = hostBackfillStarts.map((entry) => {
        const context = entry.context;
        if (!isObjectRecord(context) || !Array.isArray(context['fieldIds'])) {
          return [];
        }
        return context['fieldIds'].filter(
          (fieldId): fieldId is string => typeof fieldId === 'string'
        );
      });
      expect(hostBackfillFieldSets).toEqual(
        expect.arrayContaining([
          expect.arrayContaining([conditionalLookupFieldId, conditionalRollupFieldId]),
        ])
      );

      const hostBackfillSqlLogs = getTableLogEntriesByMessage(
        ctx,
        'computed:backfillMany:sql',
        hostTable.id
      );
      expect(hostBackfillSqlLogs).toHaveLength(2);
      const guardedClears: string[] = [];
      for (const entry of hostBackfillSqlLogs) {
        const sqlText = isObjectRecord(entry.context) ? entry.context['sql'] : undefined;
        expect(typeof sqlText).toBe('string');
        if (typeof sqlText !== 'string') continue;

        if (sqlText.startsWith(`UPDATE "${ctx.baseId}"."${hostTable.id}" SET`)) {
          guardedClears.push(sqlText);
        } else if (sqlText !== 'select 1 where false') {
          expect(sqlText).toContain(`update "${ctx.baseId}"."${hostTable.id}" as "u" set`);
          expect(sqlText.toLowerCase()).toContain('from (select');
        }
        expect(sqlText).not.toContain('tmp_computed_dirty');
        expect(sqlText).not.toContain('select "__id" as "record_id"');
      }
      expect(guardedClears).toEqual([
        expect.stringMatching(/SET ("[^"]+") = NULL\s+WHERE \1 IS NOT NULL/),
      ]);

      expect(ctx.testContainer.spyLogger.getEntriesByMessage('find:mode:stored:sql')).toHaveLength(
        0
      );

      const refreshedHost = await ctx.getTableById(hostTable.id);
      const conditionalLookupField = refreshedHost.fields.find(
        (field) => field.id === conditionalLookupFieldId
      ) as { hasError?: boolean } | undefined;
      const conditionalRollupField = refreshedHost.fields.find(
        (field) => field.id === conditionalRollupFieldId
      ) as { hasError?: boolean } | undefined;

      expect(conditionalLookupField?.hasError).toBe(true);
      expect(conditionalRollupField?.hasError).toBe(true);
    } finally {
      await safeDeleteTable(hostTableId);
      await safeDeleteTable(foreignTableId);
    }
  });

  it.todo(
    '[V1 PARITY][trash.e2e-spec.ts] surfaces a deleted table in base trash once v2 exposes trash routes'
  );

  it.todo(
    '[V1 PARITY][trash.e2e-spec.ts] surfaces a deleted linked foreign table in base trash once v2 exposes trash routes'
  );

  it.todo(
    '[V1 PARITY][trash.e2e-spec.ts] restores a deleted table from base trash once v2 exposes trash routes'
  );

  it.todo(
    '[V1 PARITY][trash.e2e-spec.ts] resets base trash after deleting multiple tables once v2 exposes trash routes'
  );
});

describe('v2 http permanent delete archive cleanup', () => {
  let pgCtx: SharedTestContext;

  beforeAll(async () => {
    pgCtx = await getSharedTestContext({
      dbMode: process.env.TEABLE_V2_RUN_PG_INTEGRATION === '1' ? 'postgres' : 'pglite',
    });
    if (process.env.TEABLE_V2_RUN_PG_INTEGRATION === '1') {
      expect(pgCtx.testContainer.connectionString).toMatch(/^postgres(?:ql)?:\/\//);
    }
  });

  it('deletes only the versioned archive family seeded by the permanently deleted table', async () => {
    const deletedTable = await pgCtx.createTable({
      baseId: pgCtx.baseId,
      name: nextName('Archive Delete Target'),
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });
    const retainedTable = await pgCtx.createTable({
      baseId: pgCtx.baseId,
      name: nextName('Archive Delete Sibling'),
      fields: [{ type: 'singleLineText', name: 'Name' }],
    });
    const deletedTaskId = `cuo${deletedTable.id.slice(3)}`;
    const retainedTaskId = `cuo${retainedTable.id.slice(3)}`;

    await insertVersionedArchive(pgCtx, {
      taskId: deletedTaskId,
      baseId: pgCtx.baseId,
      seedTableId: deletedTable.id,
      recordId: 'rec-delete-target',
    });
    await insertVersionedArchive(pgCtx, {
      taskId: retainedTaskId,
      baseId: pgCtx.baseId,
      seedTableId: retainedTable.id,
      recordId: 'rec-delete-sibling',
    });

    try {
      const response = await fetch(`${pgCtx.baseUrl}/tables/delete`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: pgCtx.baseId,
          tableId: deletedTable.id,
          mode: 'permanent',
        }),
      });
      const responseBody = await response.text();
      expect(response.status, responseBody).toBe(200);
      expect(await physicalTableExists(pgCtx, deletedTable.id)).toBe(false);
      await expect(
        pgCtx.testContainer.db
          .selectFrom('table_meta')
          .select('id')
          .where('id', '=', deletedTable.id)
          .execute()
      ).resolves.toEqual([]);

      const state = await sql<{
        deletedArchives: number;
        deletedChildren: number;
        retainedArchives: number;
        retainedChildren: number;
      }>`select
          (select count(*)::int from computed_update_dead_letter where id=${deletedTaskId}) as "deletedArchives",
          (select count(*)::int from computed_update_dead_letter_seed where task_id=${deletedTaskId}) as "deletedChildren",
          (select count(*)::int from computed_update_dead_letter where id=${retainedTaskId}) as "retainedArchives",
          (select count(*)::int from computed_update_dead_letter_seed where task_id=${retainedTaskId}) as "retainedChildren"`.execute(
        pgCtx.testContainer.dataDb
      );
      expect(state.rows[0]).toEqual({
        deletedArchives: 0,
        deletedChildren: 0,
        retainedArchives: 1,
        retainedChildren: 1,
      });
      await expect(
        sql`delete from computed_update_dead_letter where id=${retainedTaskId}`.execute(
          pgCtx.testContainer.dataDb
        )
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await sql`select computed_outbox_discard_existing(${[
        deletedTaskId,
        retainedTaskId,
      ]}::text[])`.execute(pgCtx.testContainer.dataDb);
      await pgCtx.deleteTable(deletedTable.id, { mode: 'permanent' }).catch(() => undefined);
      await pgCtx.deleteTable(retainedTable.id, { mode: 'permanent' }).catch(() => undefined);
    }
  });
});
