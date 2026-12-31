import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createV2PostgresPgliteDb } from '@teable/v2-adapter-db-postgres-pglite';
import { domainError } from '@teable/v2-core';
import { type Kysely, sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { admitTrashAction, runOrderedTrashAction } from './recordTrashOrdering';

const migrationPath = resolve(
  import.meta.dirname,
  '../../../../db-data-prisma/prisma/migrations/20261127133500_ordered_record_trash/migration.sql'
);

type OrderingTestDb = Record<string, never>;

describe('recordTrashOrdering on PGlite', () => {
  let db: Kysely<OrderingTestDb>;

  beforeEach(async () => {
    db = await createV2PostgresPgliteDb<OrderingTestDb>({
      pg: { connectionString: 'memory://' },
    });
    const migrationSql = readFileSync(migrationPath, 'utf8');
    for (const statement of migrationSql
      .split(/;\s*(?:\n|$)/)
      .map((part) => part.trim())
      .filter(Boolean)) {
      await sql.raw(statement).execute(db);
    }
    await sql`
      CREATE TABLE "table_trash" (
        "id" TEXT PRIMARY KEY,
        "table_id" TEXT NOT NULL,
        "resource_type" TEXT NOT NULL,
        "snapshot" TEXT NOT NULL
      )
    `.execute(db);
    await sql`
      CREATE TABLE "record_trash" (
        "id" TEXT PRIMARY KEY,
        "table_id" TEXT NOT NULL,
        "record_id" TEXT NOT NULL,
        "reason" TEXT NOT NULL,
        "operation_id" TEXT
      )
    `.execute(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('admits the entries of the trash for a reset, not the rows kept beside them', async () => {
    const tableId = 'tbl_reset_targets';
    for (const type of ['field', 'view', 'deleteLinkRecovery', 'fieldUndoValues']) {
      await sql`
        INSERT INTO table_trash (id, table_id, resource_type, snapshot)
        VALUES (${`opr_${type}`}, ${tableId}, ${type}, '{}')
      `.execute(db);
    }

    await admitTrashAction(db, { tableId, id: 'rst_targets', kind: 'reset', actorId: 'usr_1' });

    const { rows } = await sql<{ id: string }>`
      SELECT deletion_id AS id FROM record_trash_receipt
      WHERE table_id = ${tableId} AND action_id = 'rst_targets' AND outcome = 'resetTarget'
      ORDER BY deletion_id
    `.execute(db);
    expect(rows.map((row) => row.id)).toEqual(['opr_field', 'opr_view']);
  });

  it('marks conflict domain errors as failed immediately so later actions do not deadlock', async () => {
    const tableId = 'tbl_conflict_error';
    const conflict = domainError.conflict({
      code: 'undo_redo.reservation_conflict',
      message: 'Another replay is in progress',
    });

    await expect(
      runOrderedTrashAction(
        db,
        {
          tableId,
          id: 'act_conflict_1',
          kind: 'undo',
          actorId: 'usr_1',
          windowId: 'win_1',
        },
        async () => {
          throw conflict;
        }
      )
    ).rejects.toBe(conflict);

    const failedRow = await sql<{
      state: string;
      fence: string | null;
      lease_until: Date | null;
      finished_at: Date | null;
    }>`SELECT state, fence, lease_until, finished_at FROM record_trash_action WHERE table_id = ${tableId} AND id = 'act_conflict_1'`.execute(
      db
    );
    expect(failedRow.rows[0]?.state).toBe('failed');
    expect(failedRow.rows[0]?.fence).toBeNull();
    expect(failedRow.rows[0]?.lease_until).toBeNull();
    expect(failedRow.rows[0]?.finished_at).not.toBeNull();

    const nextResult = await runOrderedTrashAction(
      db,
      {
        tableId,
        id: 'act_next_2',
        kind: 'reset',
        actorId: 'usr_1',
      },
      async () => ({ ok: true })
    );
    expect(nextResult).toEqual({ ok: true });
  });

  it('keeps non-terminal errors resumable under a finite lease and retires on revocation or expiry', async () => {
    const tableId = 'tbl_transient_error';
    await expect(
      runOrderedTrashAction(
        db,
        {
          tableId,
          id: 'act_retry_1',
          kind: 'undo',
          actorId: 'usr_1',
          windowId: 'win_1',
        },
        async () => {
          throw new Error('transient network failure');
        }
      )
    ).rejects.toThrow('transient network failure');

    const waitingRow = await sql<{
      state: string;
      fence: string | null;
      lease_until: Date | null;
    }>`SELECT state, fence, lease_until FROM record_trash_action WHERE table_id = ${tableId} AND id = 'act_retry_1'`.execute(
      db
    );
    expect(waitingRow.rows[0]?.state).toBe('waiting');
    expect(waitingRow.rows[0]?.fence).toBeNull();
    expect(waitingRow.rows[0]?.lease_until).not.toBeNull();

    // Same caller retrying with the same key resumes cleanly during the finite lease.
    const resumed = await runOrderedTrashAction(
      db,
      {
        tableId,
        id: 'act_retry_1',
        kind: 'undo',
        actorId: 'usr_1',
        windowId: 'win_1',
      },
      async () => ({ resumed: true })
    );
    expect(resumed).toEqual({ resumed: true });

    // When a second non-terminal failure has its credential revoked while its lease is still active,
    // another action retires it immediately with authorization_lost.
    await expect(
      runOrderedTrashAction(
        db,
        {
          tableId,
          id: 'act_revoked_2',
          kind: 'undo',
          actorId: 'usr_1',
          windowId: 'win_1',
        },
        async () => {
          throw new Error('waiting before revocation');
        }
      )
    ).rejects.toThrow('waiting before revocation');

    const afterRevoked = await runOrderedTrashAction(
      db,
      {
        tableId,
        id: 'act_other_revoked',
        kind: 'undo',
        actorId: 'usr_2',
        windowId: 'win_2',
      },
      async () => ({ unblocked: true }),
      async () => false
    );
    expect(afterRevoked).toEqual({ unblocked: true });

    const revokedRow = await sql<{
      state: string;
      result: { interruption?: string } | null;
    }>`SELECT state, result FROM record_trash_action WHERE table_id = ${tableId} AND id = 'act_revoked_2'`.execute(
      db
    );
    expect(revokedRow.rows[0]?.state).toBe('finished');
    expect(revokedRow.rows[0]?.result?.interruption).toBe('authorization_lost');

    // When a non-terminal failure is not retried and its lease expires, another action retires it
    // with worker_lost instead of deadlocking.
    await expect(
      runOrderedTrashAction(
        db,
        {
          tableId,
          id: 'act_expired_3',
          kind: 'undo',
          actorId: 'usr_1',
          windowId: 'win_1',
        },
        async () => {
          throw new Error('abandoned waiting undo');
        }
      )
    ).rejects.toThrow('abandoned waiting undo');

    await sql`
      UPDATE record_trash_action
      SET lease_until = clock_timestamp() - interval '10 seconds'
      WHERE table_id = ${tableId} AND id = 'act_expired_3'
    `.execute(db);

    const afterExpiry = await runOrderedTrashAction(
      db,
      {
        tableId,
        id: 'act_other_expired',
        kind: 'undo',
        actorId: 'usr_2',
        windowId: 'win_2',
      },
      async () => ({ unblocked: 'expired' }),
      async () => true
    );
    expect(afterExpiry).toEqual({ unblocked: 'expired' });

    const expiredRow = await sql<{
      state: string;
      result: { interruption?: string } | null;
    }>`SELECT state, result FROM record_trash_action WHERE table_id = ${tableId} AND id = 'act_expired_3'`.execute(
      db
    );
    expect(expiredRow.rows[0]?.state).toBe('finished');
    expect(expiredRow.rows[0]?.result?.interruption).toBe('worker_lost');
  });

  it('retires an expired running reset via finishReset with worker_lost when triggered by undo', async () => {
    const tableId = 'tbl_crashed_reset';
    await admitTrashAction(db, {
      tableId,
      id: 'rst_crashed',
      kind: 'reset',
      actorId: 'usr_1',
    });
    await sql`
      UPDATE record_trash_action
      SET state = 'running',
          fence = 'lost-worker-fence',
          lease_until = clock_timestamp() - interval '10 seconds'
      WHERE table_id = ${tableId} AND id = 'rst_crashed'
    `.execute(db);

    const finishReset = vi.fn(async () => ({ view: 0, field: 0, record: 3 }));
    const nextResult = await runOrderedTrashAction(
      db,
      {
        tableId,
        id: 'undo_after_crashed_reset',
        kind: 'undo',
        actorId: 'usr_2',
        windowId: 'win_2',
      },
      async () => ({ recovered: true }),
      async () => true,
      finishReset
    );

    expect(nextResult).toEqual({ recovered: true });
    expect(finishReset).toHaveBeenCalledTimes(1);
    expect(finishReset).toHaveBeenCalledWith(
      expect.objectContaining({ tableId, id: 'rst_crashed' })
    );

    const retiredRow = await sql<{
      state: string;
      fence: string | null;
      result: { view: number; field: number; record: number; reason: string };
    }>`SELECT state, fence, result FROM record_trash_action WHERE table_id = ${tableId} AND id = 'rst_crashed'`.execute(
      db
    );
    expect(retiredRow.rows[0]?.state).toBe('finished');
    expect(retiredRow.rows[0]?.fence).toBeNull();
    expect(retiredRow.rows[0]?.result).toEqual({
      view: 0,
      field: 0,
      record: 3,
      reason: 'worker_lost',
    });
  });

  it('retires an expired waiting reset without calling finishReset when no receipts exist', async () => {
    const tableId = 'tbl_waiting_reset';
    await admitTrashAction(db, {
      tableId,
      id: 'rst_waiting',
      kind: 'reset',
      actorId: 'usr_1',
    });
    await sql`
      UPDATE record_trash_action
      SET lease_until = clock_timestamp() - interval '10 seconds'
      WHERE table_id = ${tableId} AND id = 'rst_waiting'
    `.execute(db);

    const finishReset = vi.fn(async () => ({ view: 0, field: 0, record: 0 }));
    const nextResult = await runOrderedTrashAction(
      db,
      {
        tableId,
        id: 'rst_after_waiting',
        kind: 'reset',
        actorId: 'usr_1',
      },
      async () => ({ ok: true }),
      async () => true,
      finishReset
    );

    expect(nextResult).toEqual({ ok: true });
    expect(finishReset).not.toHaveBeenCalled();

    const retiredRow = await sql<{
      state: string;
      fence: string | null;
    }>`SELECT state, fence FROM record_trash_action WHERE table_id = ${tableId} AND id = 'rst_waiting'`.execute(
      db
    );
    expect(retiredRow.rows[0]?.state).toBe('failed');
    expect(retiredRow.rows[0]?.fence).toBeNull();
  });
});
