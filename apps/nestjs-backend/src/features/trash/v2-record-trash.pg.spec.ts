import { RECORD_TRASH_MEMBER_SNAPSHOT } from '@teable/v2-adapter-table-repository-postgres';
import { DELETED_RECORD_TRASH_MARKER_SNAPSHOT } from '@teable/v2-core';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDeleteRecordsPayload } from '../../event-emitter/events/delete-records-payload';
import { V2RecordTrashService } from './v2-record-trash.service';

const required = process.env.UNIT_POSTGRES_REQUIRED === '1';
const ownedUrl =
  process.env.RECORD_TRASH_PG_URL ?? (required ? process.env.PRISMA_DATABASE_URL : undefined);
if (required && !ownedUrl) throw new Error('The required trash tests need a PostgreSQL fixture');

describe.skipIf(!ownedUrl)('V2 record trash PostgreSQL batches', () => {
  let db: Kysely<unknown>;
  let service: V2RecordTrashService;
  const tableId = 'tblTrashBulkFixture';
  const userId = 'usrDeleteExecutor';
  const options = { fillExistingMarkers: true, matchOperationIdOnly: true };

  beforeAll(async () => {
    if (!ownedUrl) throw new Error('Expected an owned PostgreSQL fixture');
    const url = new URL(ownedUrl);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Trash PostgreSQL tests require an owned loopback database');
    }
    // The service and assertions share one session. All writes target temporary
    // copies of the official tables, including the real indexes and defaults.
    const pool = new Pool({ connectionString: ownedUrl, max: 1, options: '-c timezone=UTC' });
    db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    const schema = url.searchParams.get('schema') ?? 'public';
    for (const table of ['table_trash', 'record_trash', 'record_trash_member']) {
      await sql`CREATE TEMP TABLE ${sql.id(table)} (LIKE ${sql.id(schema, table)} INCLUDING ALL)`.execute(
        db
      );
    }
    service = new V2RecordTrashService({
      getContainerForTable: async () => ({ resolve: () => db.withSchema('pg_temp') }),
    } as never);
  });

  afterAll(async () => db?.destroy());

  it('keeps row boundaries, metadata, and only surviving members across the 250-row limit', async () => {
    const operationId = 'oprBulkTrashFixture';
    const records: IDeleteRecordsPayload['records'] = Array.from({ length: 251 }, (_, i) => ({
      id: 'rec' + String(i).padStart(16, '0'),
      version: i + 1,
      order: { viwGrid: i + 0.25 },
      fields: { fldText: '行 ' + i + '\r\n"\\u0000" 🐈', fldLink: [{ id: 'recA', title: 'A,B' }] },
      ...(i % 2 === 0
        ? {
            createdBy: 'usrCreator',
            createdTime: '2026-12-02T13:14:15.123+08:00',
            createdByActorType: 'appUser' as const,
            createdByActorId: 'apuCreator',
            lastModifiedBy: 'usrEditor',
            lastModifiedTime: '2026-12-03T03:04:05.678Z',
          }
        : {}),
    }));
    await sql`INSERT INTO pg_temp.table_trash (id, table_id, resource_type, snapshot, created_by)
      VALUES (${operationId}, ${tableId}, 'record', ${RECORD_TRASH_MEMBER_SNAPSHOT}, ${userId})`.execute(
      db
    );
    await sql`INSERT INTO pg_temp.record_trash_member (operation_id, table_id, record_id)
      SELECT ${operationId}, ${tableId}, id FROM unnest(${records.map((row) => row.id)}::text[]) AS t(id)`.execute(
      db
    );

    await service.persistDeletedRecords(
      {
        tableId,
        userId,
        operationId,
        records: [
          { id: 'recAlreadyRestored', fields: {} },
          ...records,
          { id: records[0].id, fields: { fldText: 'duplicate' } },
        ],
      },
      undefined,
      options
    );

    const { rows } = await sql<{
      id: string;
      recordId: string;
      snapshot: string;
      creator: string | null;
      editor: string | null;
      created: string | null;
      modified: string | null;
    }>`SELECT id, record_id AS "recordId", snapshot, record_created_by AS creator,
      record_last_modified_by AS editor, record_created_time::text AS created,
      record_last_modified_time::text AS modified FROM pg_temp.record_trash
      WHERE table_id = ${tableId} AND operation_id = ${operationId} AND reason = 'deleted'
      AND created_by = ${userId} ORDER BY record_id`.execute(db);
    expect(rows).toHaveLength(records.length);
    expect(new Set(rows.map((row) => row.id)).size).toBe(records.length);
    expect(rows.map((row) => row.recordId)).toEqual(records.map((record) => record.id));
    expect(rows.map((row) => JSON.parse(row.snapshot))).toEqual(records);
    expect(rows[249]).toMatchObject({ creator: null, editor: null, created: null, modified: null });
    expect(rows[250]).toMatchObject({
      creator: 'usrCreator',
      editor: 'usrEditor',
      created: '2026-12-02 05:14:15.123',
      modified: '2026-12-03 03:04:05.678',
    });
  });

  it('rolls back the head and all snapshots when the last insert fails', async () => {
    const operationId = 'oprFailLast';
    const records = Array.from({ length: 251 }, (_, i) => ({ id: 'recFail' + i, fields: {} }));
    await sql`ALTER TABLE pg_temp.record_trash ADD CONSTRAINT reject_last
      CHECK (record_id <> 'recFail250')`.execute(db);
    await expect(
      service.persistDeletedRecords({ tableId, userId, operationId, records })
    ).rejects.toThrow('reject_last');
    const { rows } = await sql`SELECT id FROM pg_temp.table_trash WHERE id = ${operationId}
      UNION ALL SELECT id FROM pg_temp.record_trash WHERE operation_id = ${operationId}`.execute(
      db
    );
    expect(rows).toHaveLength(0);
  });

  it('fills a legacy marker and sanitizes actual NULs in the missing snapshot and its metadata', async () => {
    const operationId = 'oprLegacyTrashFixture';
    await sql`INSERT INTO pg_temp.record_trash
      (id, table_id, record_id, snapshot, created_by, operation_id)
      VALUES ('rtrLegacy', ${tableId}, 'recA', ${DELETED_RECORD_TRASH_MARKER_SNAPSHOT},
        ${userId}, ${operationId})`.execute(db);
    const records = [
      { id: 'recA', fields: { name: 'first' } },
      { id: 'recB', createdBy: 'usr\u0000Two', fields: { name: '\u0000second\\u0000' } },
    ];
    await service.persistDeletedRecords(
      { tableId, userId, operationId, records },
      undefined,
      options
    );
    const { rows } = await sql<{ id: string; snapshot: string; creator: string }>`
      SELECT id, snapshot, record_created_by AS creator FROM pg_temp.record_trash
      WHERE operation_id = ${operationId} ORDER BY record_id`.execute(db);
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe('rtrLegacy');
    expect(JSON.parse(rows[0].snapshot)).toEqual(records[0]);
    expect(rows[1].creator).toBe('usrTwo');
    expect(JSON.parse(rows[1].snapshot)).toEqual({
      id: 'recB',
      createdBy: 'usrTwo',
      fields: { name: 'second\\u0000' },
    });
  });
});
