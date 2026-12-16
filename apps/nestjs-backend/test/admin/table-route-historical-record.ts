import { promisify } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import {
  CellValueType,
  DbFieldType,
  FieldKeyType,
  FieldType,
  generateFieldId,
  generateRecordId,
  generateTableId,
  generateViewId,
  IdPrefix,
  ViewType,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-shared';
import { ListTableRecordsHandler, UpdateRecordHandler } from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { V2ContainerService } from '../../src/features/v2/v2-container.service';
import { ShareDbAdapter } from '../../src/share-db/share-db.adapter';
import { getRecord, permanentDeleteTable, updateRecord } from '../utils/init-app';

export async function assertHistoricalRecordRouteCompatibility(
  app: INestApplication,
  baseId: string,
  cookie: string
) {
  const tableId = generateTableId();
  const fieldId = generateFieldId();
  const viewId = generateViewId();
  const recordId = generateRecordId();
  const dbTableName = `${baseId}.${tableId}`;
  const physical = sql.table(dbTableName);
  const rowOrder = sql.id(`__row_${viewId}`);
  const createdBy = globalThis.testConfig.userId;
  const createdTime = new Date('2020-01-02T03:04:05.000Z');
  const seedVersion = 7;
  const before = {
    id: recordId,
    createdBy,
    createdTime: createdTime.toISOString(),
    fields: { [fieldId]: 'existing legacy row' },
  };
  const prisma = app.get(PrismaService);
  const container = await app.get(V2ContainerService).getContainerForBase(baseId);
  const data = container.resolve<Kysely<V1TeableDatabase>>(v2DataDbTokens.db);
  const previousForceV2 = process.env.FORCE_V2_ALL;
  const query = vi.spyOn(ListTableRecordsHandler.prototype, 'handle');
  const update = vi.spyOn(UpdateRecordHandler.prototype, 'handle');
  let fixtureReady = false;
  process.env.FORCE_V2_ALL = 'false';
  try {
    // Install persisted metadata and the old physical shape directly, before any V2 mutation.
    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(baseId)}`.execute(data);
    await sql`CREATE TABLE ${physical} (
      __id text NOT NULL UNIQUE,
      __auto_number serial PRIMARY KEY,
      __created_time timestamptz NOT NULL,
      __created_by text NOT NULL,
      __last_modified_time timestamptz,
      __last_modified_by text,
      __version integer NOT NULL,
      "Title" text,
      ${rowOrder} double precision
    )`.execute(data);
    await sql`INSERT INTO ${physical} (
      __id, __created_time, __created_by, __version, "Title", ${rowOrder}
    ) VALUES (${recordId}, ${createdTime}, ${createdBy}, ${seedVersion}, ${before.fields[fieldId]}, 1)`.execute(
      data
    );
    await prisma.$transaction([
      prisma.tableMeta.create({
        data: {
          id: tableId,
          baseId,
          name: 'Historical route compatibility',
          dbTableName,
          actorStorageVersion: 0,
          order: 1,
          version: 1,
          createdBy,
        },
      }),
      prisma.field.create({
        data: {
          id: fieldId,
          tableId,
          name: 'Title',
          type: FieldType.SingleLineText,
          cellValueType: CellValueType.String,
          dbFieldName: 'Title',
          dbFieldType: DbFieldType.Text,
          isPrimary: true,
          order: 1,
          version: 1,
          createdBy,
        },
      }),
      prisma.view.create({
        data: {
          id: viewId,
          tableId,
          name: 'Grid',
          type: ViewType.Grid,
          columnMeta: JSON.stringify({ [fieldId]: { order: 0 } }),
          order: 1,
          version: 1,
          createdBy,
        },
      }),
    ]);
    fixtureReady = true;

    const adapter = app.get(ShareDbAdapter);
    const readSnapshot = promisify(adapter.getSnapshot.bind(adapter));
    const collection = `${IdPrefix.Record}_${tableId}`;

    expect(await getRecord(tableId, recordId)).toMatchObject(before);
    expect(query.mock.calls.map(([, input]) => input.selectedRecordIds)).toContainEqual([recordId]);
    query.mockClear();
    expect(await readSnapshot(collection, recordId, undefined, { cookie })).toMatchObject({
      id: recordId,
      v: seedVersion,
      type: 'json0',
      data: before,
    });
    expect(query.mock.calls.map(([, input]) => input.selectedRecordIds)).toContainEqual([recordId]);

    const after = { ...before, fields: { [fieldId]: 'updated legacy row' } };
    expect(
      await updateRecord(tableId, recordId, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: after.fields },
      })
    ).toMatchObject(after);
    expect(update.mock.calls.map(([, input]) => input.recordId.toString())).toContain(recordId);
    expect(await getRecord(tableId, recordId)).toMatchObject(after);
    expect(await readSnapshot(collection, recordId, undefined, { cookie })).toMatchObject({
      id: recordId,
      v: seedVersion + 1,
      type: 'json0',
      data: after,
    });
  } finally {
    update.mockRestore();
    query.mockRestore();
    if (previousForceV2 === undefined) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2;
    if (fixtureReady) await permanentDeleteTable(baseId, tableId, 200);
    else await sql`DROP TABLE IF EXISTS ${physical}`.execute(data);
  }
}
