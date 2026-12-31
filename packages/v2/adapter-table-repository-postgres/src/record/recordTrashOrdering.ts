import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isConflictError,
  isDomainError,
  isForbiddenError,
  isNotFoundError,
  isUnauthorizedError,
  isValidationError,
} from '@teable/v2-core';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';

const leaseMs = 60_000;

export type RecordRestoreCounts = {
  requested: number;
  restored: number;
  permanentlyCleared: number;
  alreadyPresent: number;
  unknown: number;
};

type ActionKind = 'delete' | 'undo' | 'reset';
export type TrashAction = {
  tableId: string;
  id: string;
  kind: ActionKind;
  actorId: string;
  windowId?: string;
  revision?: number;
  generation?: string | null;
  schema?: string;
  waitSignal?: AbortSignal;
  credential?: { tokenId: string; fingerprint: string };
};

export type TrashActionFence = {
  tableId: string;
  id: string;
  token: string;
  sequence: string;
  schema?: string;
};
type ActionRow = { sequence: string; kind: string; actor_id: string; window_id: string | null };

export const trashRelations = (schema = 'public') => ({
  actions: sql.id(schema, 'record_trash_action'),
  receipts: sql.id(schema, 'record_trash_receipt'),
  heads: sql.id(schema, 'table_trash'),
  snapshots: sql.id(schema, 'record_trash'),
});

/** The table's routed data database owns admission, including when the metadata database differs. */
export async function admitTrashAction<DB>(db: Kysely<DB>, action: TrashAction): Promise<string> {
  const relations = trashRelations(action.schema);
  return db.transaction().execute(async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`trash-admission:${action.tableId}`}, 0))`.execute(
      tx
    );
    const inserted =
      await sql`INSERT INTO ${relations.actions}(table_id, id, sequence, kind, actor_id, window_id, state, lease_until, result)
      VALUES (${action.tableId}, ${action.id}, (SELECT coalesce(max(sequence), 0) + 1 FROM ${relations.actions} WHERE table_id = ${action.tableId}), ${action.kind}, ${action.actorId}, ${action.windowId ?? null}, 'waiting', clock_timestamp() + ${leaseMs} * interval '1 millisecond', ${JSON.stringify({ revision: action.revision, generation: action.generation, credential: action.credential })}::jsonb)
      ON CONFLICT (table_id, id) DO NOTHING RETURNING id`.execute(tx);
    if (action.kind === 'reset' && inserted.rows.length) {
      // Freeze legacy heads, plus the heads of streams admitted before their first write.
      // Both this snapshot and a stream's admission hold the same per-table lock.
      await sql`INSERT INTO ${relations.receipts}(table_id, action_id, deletion_id, record_id, outcome)
        SELECT ${action.tableId}, ${action.id}, target.id, '', 'resetTarget' FROM (
          SELECT id FROM ${relations.heads} WHERE table_id = ${action.tableId}
            AND resource_type NOT IN ('deleteLinkRecovery', 'fieldUndoValues')
          UNION ALL
          SELECT DISTINCT CASE WHEN left(operation_id, 3) = 'opr' THEN operation_id ELSE 'opr' || operation_id END
          FROM ${relations.snapshots} WHERE table_id = ${action.tableId} AND reason = 'deleted'
            AND operation_id IS NOT NULL
          UNION ALL
          SELECT CASE WHEN left(id, 3) = 'opr' THEN id ELSE 'opr' || id END
          FROM ${relations.actions} WHERE table_id = ${action.tableId} AND kind = 'delete'
            AND state IN ('waiting', 'running')
        ) AS target ON CONFLICT DO NOTHING`.execute(tx);
      await sql`INSERT INTO ${relations.receipts}(table_id, action_id, deletion_id, record_id, outcome)
        SELECT table_id, ${action.id}, '', id, 'legacySnapshot' FROM ${relations.snapshots}
        WHERE table_id = ${action.tableId} AND reason = 'deleted' AND operation_id IS NULL
        ON CONFLICT DO NOTHING`.execute(tx);
    }
    const result = await sql<
      ActionRow & { state: string; credential: TrashAction['credential'] | null }
    >`SELECT sequence::text, kind, actor_id, window_id, state, result->'credential' AS credential
      FROM ${relations.actions} WHERE table_id = ${action.tableId} AND id = ${action.id}`.execute(
      tx
    );
    const row = result.rows[0];
    if (
      !row ||
      row.kind !== action.kind ||
      row.actor_id !== action.actorId ||
      row.window_id !== (action.windowId ?? null)
    ) {
      throw new Error('Trash action identity does not match its original request');
    }
    // Replaying a terminal receipt performs no writes. Continuing a reset must use its original grant.
    if (
      action.kind === 'reset' &&
      (row.state === 'waiting' || row.state === 'running') &&
      (row.credential?.tokenId !== action.credential?.tokenId ||
        row.credential?.fingerprint !== action.credential?.fingerprint)
    ) {
      throw new TrashAuthorizationLost('Continuing this reset requires the original credential');
    }
    return row.sequence;
  });
}

export async function claimTrashAction<DB>(db: Kysely<DB>, action: TrashAction, leaseMs: number) {
  const relations = trashRelations(action.schema);
  const token = randomUUID();
  if (action.kind === 'reset') {
    // Expiry fences a crashed stream. A batch already committing holds this row lock.
    await sql`UPDATE ${relations.actions} SET state = 'failed', fence = NULL, finished_at = clock_timestamp()
      WHERE table_id = ${action.tableId} AND kind = 'delete' AND state IN ('waiting','running')
        AND lease_until < clock_timestamp() AND sequence < (SELECT sequence FROM ${relations.actions}
          WHERE table_id = ${action.tableId} AND id = ${action.id})`.execute(db);
  }
  const result = await sql<{ sequence: string }>`UPDATE ${relations.actions} AS current
    SET state = 'running', fence = ${token}, lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond'
    WHERE current.table_id = ${action.tableId} AND current.id = ${action.id}
      AND (current.state = 'waiting' OR (current.state = 'running' AND current.lease_until < clock_timestamp()))
      AND NOT EXISTS (
        SELECT 1 FROM ${relations.actions} AS earlier
        WHERE earlier.table_id = current.table_id AND earlier.sequence < current.sequence
          AND earlier.state IN ('waiting', 'running') AND current.kind <> 'delete'
          AND (current.kind = 'reset' OR earlier.kind IN ('undo', 'reset'))
      )
    RETURNING current.sequence::text`.execute(db);
  const sequence = result.rows[0]?.sequence;
  return sequence
    ? { tableId: action.tableId, id: action.id, token, sequence, schema: action.schema }
    : undefined;
}

/** Hold the fence row lock until this batch's data and receipt have both committed. */
export async function fenceTrashBatch<DB>(
  tx: Kysely<DB>,
  action: TrashActionFence,
  duration = leaseMs
) {
  const relations = trashRelations(action.schema);
  const result =
    await sql`UPDATE ${relations.actions} SET lease_until = clock_timestamp() + ${duration} * interval '1 millisecond'
    WHERE table_id = ${action.tableId} AND id = ${action.id} AND state = 'running' AND fence = ${action.token}
    RETURNING id`.execute(tx);
  if (result.rows.length !== 1)
    throw new Error('Trash action ownership changed before the batch committed');
}

export async function finishTrashAction<DB>(
  tx: Transaction<DB>,
  action: TrashActionFence,
  result: unknown
) {
  const relations = trashRelations(action.schema);
  const updated = await sql`UPDATE ${relations.actions}
    SET state = 'finished', result = ${JSON.stringify(result)}::jsonb, finished_at = clock_timestamp(), fence = NULL, lease_until = NULL
    WHERE table_id = ${action.tableId} AND id = ${action.id} AND state = 'running' AND fence = ${action.token}
    RETURNING id`.execute(tx);
  if (updated.rows.length !== 1)
    throw new Error('Trash action ownership changed before completion');
}

export async function trashRestoreCounts<DB>(
  db: Kysely<DB>,
  action: Pick<TrashActionFence, 'id' | 'tableId' | 'schema'>
) {
  const relations = trashRelations(action.schema);
  const counts = await sql<RecordRestoreCounts>`SELECT count(*)::int AS requested,
    count(*) FILTER (WHERE outcome = 'restored')::int AS restored,
    count(*) FILTER (WHERE outcome = 'permanentlyCleared')::int AS "permanentlyCleared",
    count(*) FILTER (WHERE outcome = 'alreadyPresent')::int AS "alreadyPresent",
    count(*) FILTER (WHERE outcome = 'unknown')::int AS unknown
    FROM ${relations.receipts} WHERE table_id = ${action.tableId} AND action_id = ${action.id}
    AND outcome IN ('restored','permanentlyCleared','alreadyPresent','unknown')`.execute(db);
  const result = counts.rows[0];
  return result?.requested ? result : undefined;
}

function renewTrashLease<DB>(db: Kysely<DB>, fence: TrashActionFence) {
  let renewing = false;
  return setInterval(() => {
    if (renewing) return;
    renewing = true;
    void fenceTrashBatch(db, fence)
      .catch(() => undefined)
      .finally(() => {
        renewing = false;
      });
  }, leaseMs / 3);
}

/** Build the terminal result from committed data receipts. The caller holds the action fence. */
export async function interruptedUndoResult<DB>(
  db: Kysely<DB>,
  action: Pick<TrashActionFence, 'id' | 'tableId' | 'schema'>,
  requested: number,
  interruption: 'authorization_lost' | 'history_unavailable' | 'worker_lost' = 'authorization_lost'
) {
  const counts = (await trashRestoreCounts(db, action)) ?? {
    requested: 0,
    restored: 0,
    permanentlyCleared: 0,
    alreadyPresent: 0,
    unknown: 0,
  };
  const unprocessed = Math.max(0, requested - counts.requested);
  return {
    value: { entryCount: 0 },
    recordRestore: { ...counts, requested: counts.requested + unprocessed, unprocessed },
    interruption,
  };
}

type ReadCredential = (
  actorId: string,
  tokenId: string | null,
  required: readonly string[]
) => Promise<string | boolean | null>;

async function retireExpiredAction<DB>(
  db: Kysely<DB>,
  reset: TrashAction,
  sequence: string,
  readCredential?: ReadCredential,
  finishReset?: FinishReset,
  finishCursor?: FinishCursor
) {
  const { actions, receipts } = trashRelations(reset.schema);
  const candidate = await sql<{
    id: string;
    kind: 'undo' | 'reset';
    actor_id: string;
    token_id: string | null;
    fingerprint: string | null;
    required: string[] | null;
    requested: number;
    expired: boolean;
  }>`
    SELECT id, kind, actor_id, result #>> '{credential,tokenId}' AS token_id,
      (lease_until IS NULL OR lease_until < clock_timestamp()) AS expired,
      coalesce((result->>'requested')::int, 0) AS requested,
      result #>> '{credential,fingerprint}' AS fingerprint, result->'required' AS required FROM ${actions}
    WHERE table_id = ${reset.tableId} AND sequence < ${sequence}::bigint AND kind IN ('undo','reset')
      AND state IN ('waiting','running') AND (fence IS NULL OR lease_until IS NULL OR lease_until < clock_timestamp())
    ORDER BY sequence LIMIT 1`.execute(db);
  const row = candidate.rows[0];
  if (!row) return;
  const grant = await readCredential?.(
    row.actor_id,
    row.token_id,
    row.kind === 'reset'
      ? ['table|trash_reset']
      : (row.required ?? (row.requested > 0 ? ['table|read', 'record|create'] : ['table|read']))
  );
  const revoked =
    readCredential != null &&
    (row.token_id ? grant == null || grant !== row.fingerprint : grant !== true);
  if (!revoked && !row.expired) return;
  await db.transaction().execute(async (tx) => {
    // A concurrent takeover or committed cursor checkpoint wins. The old writer cannot
    // commit another batch after this lock changes state and removes its fence.
    const locked = await sql<{
      state: string;
      fenced: boolean;
      requested: number;
      ready: number | null;
      window_id: string;
      revision: number | null;
      reservation: string | null;
    }>`SELECT state, (fence IS NOT NULL) AS fenced,
      coalesce((result->>'requested')::int, 0) AS requested, (result->>'ready')::int AS ready,
      window_id, (result->>'revision')::int AS revision, result->>'reservation' AS reservation
      FROM ${actions} WHERE table_id = ${reset.tableId} AND id = ${row.id} AND kind = ${row.kind}
      AND state IN ('waiting','running')
      AND ((${revoked}::boolean AND fence IS NULL) OR lease_until IS NULL OR lease_until < clock_timestamp())
      AND result #>> '{credential,fingerprint}' IS NOT DISTINCT FROM ${row.fingerprint}::text
      AND result #>> '{credential,tokenId}' IS NOT DISTINCT FROM ${row.token_id}::text
      AND result->'required' IS NOT DISTINCT FROM ${row.required == null ? null : JSON.stringify(row.required)}::jsonb
      AND coalesce((result->>'requested')::int, 0) = ${row.requested}
      FOR UPDATE`.execute(tx);
    if (!locked.rows.length) return;
    const key = { ...reset, id: row.id };
    if (
      !revoked &&
      row.kind === 'reset' &&
      locked.rows[0]!.state === 'waiting' &&
      !locked.rows[0]!.fenced
    ) {
      const hasReceipts = await sql<{ present: number }>`SELECT 1 AS present FROM ${receipts}
        WHERE table_id = ${reset.tableId} AND action_id = ${row.id}
          AND outcome IN ('cleared', 'clearedField', 'clearedView') LIMIT 1`.execute(tx);
      if (!hasReceipts.rows.length) {
        // A waiting request never consumed a page. Retire it without performing its reset.
        await sql`UPDATE ${actions} SET state = 'failed', fence = NULL, lease_until = NULL, finished_at = clock_timestamp()
          WHERE table_id = ${reset.tableId} AND id = ${row.id} AND state = 'waiting' AND fence IS NULL`.execute(
          tx
        );
        return;
      }
    }
    if (row.kind === 'reset') {
      if (!finishReset) return;
      // Hold the expired owner's row lock throughout cleanup so its queued data transaction
      // cannot commit a new page between receipt enumeration and terminalization.
      const counts = await finishReset(key);
      const partial = counts.record + counts.view + counts.field > 0;
      const reason = revoked ? 'authorization_lost' : 'worker_lost';
      await sql`UPDATE ${actions} SET state = ${partial ? 'finished' : 'failed'},
        result = ${JSON.stringify({ ...counts, reason })}::jsonb,
        fence = NULL, lease_until = NULL, finished_at = clock_timestamp()
        WHERE table_id = ${reset.tableId} AND id = ${row.id}`.execute(tx);
      return;
    }
    const { requested, ready } = locked.rows[0]!;
    if (ready != null) {
      if (!finishCursor) return;
      const { window_id, revision, reservation } = locked.rows[0]!;
      await finishCursor(row.actor_id, window_id, revision, reservation, ready);
    }
    const result =
      ready == null
        ? await interruptedUndoResult(
            tx,
            key,
            requested,
            revoked ? 'authorization_lost' : 'worker_lost'
          )
        : {
            value: { entryCount: ready },
            recordRestore: await trashRestoreCounts(tx, key),
          };
    await sql`UPDATE ${actions} SET state = 'finished', result = ${JSON.stringify(result)}::jsonb,
      fence = NULL, lease_until = NULL, finished_at = clock_timestamp()
      WHERE table_id = ${reset.tableId} AND id = ${row.id}`.execute(tx);
  });
}

export class TrashTargetChanged extends Error {}
export class TrashAuthorizationLost extends Error {}

type FinishReset = (
  key: Pick<TrashActionFence, 'tableId' | 'id'>
) => Promise<{ record: number; field: number; view: number }>;

type FinishCursor = (
  actor: string,
  windowId: string,
  revision: number | null,
  reservation: string | null,
  entryCount: number
) => Promise<void>;

export async function runOrderedTrashAction<DB, T>(
  db: Kysely<DB>,
  action: TrashAction,
  execute: (fence: TrashActionFence) => Promise<T>,
  readCredential?: ReadCredential,
  finishReset?: FinishReset,
  finishCursor?: FinishCursor
): Promise<T> {
  const relations = trashRelations(action.schema);
  const sequence = await admitTrashAction(db, action);
  const deadline = Date.now() + leaseMs * 2;
  let nextRenewal = Date.now() + leaseMs / 3;
  for (;;) {
    if (action.waitSignal?.aborted || Date.now() >= deadline) {
      await sql`UPDATE ${relations.actions} SET state = 'failed', finished_at = clock_timestamp(), lease_until = NULL
        WHERE table_id = ${action.tableId} AND id = ${action.id} AND state = 'waiting'
        AND fence IS NULL AND lease_until IS NOT NULL`.execute(db);
      throw new Error('Trash action stopped while waiting for admission');
    }
    if (Date.now() >= nextRenewal) {
      await sql`UPDATE ${relations.actions} SET lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond'
        WHERE table_id = ${action.tableId} AND id = ${action.id} AND state = 'waiting'
        AND lease_until IS NOT NULL`.execute(db);
      nextRenewal = Date.now() + leaseMs / 3;
    }
    const fence = await claimTrashAction(db, action, leaseMs);
    if (fence) {
      const heartbeat = renewTrashLease(db, fence);
      try {
        const result = await execute(fence);
        await db.transaction().execute((tx) => finishTrashAction(tx, fence, result));
        return result;
      } catch (error) {
        if (error instanceof TrashAuthorizationLost && action.kind === 'reset' && finishReset) {
          const partial = await db.transaction().execute(async (tx) => {
            await fenceTrashBatch(tx, fence);
            const counts = await finishReset(fence);
            if (!counts.record && !counts.field && !counts.view) return;
            const result = { ...counts, reason: 'authorization_lost' };
            await finishTrashAction(tx, fence, result);
            return result;
          });
          if (partial) return partial as T;
        }
        const terminal =
          error instanceof TrashTargetChanged ||
          error instanceof TrashAuthorizationLost ||
          (isDomainError(error) &&
            (isValidationError(error) ||
              isForbiddenError(error) ||
              isUnauthorizedError(error) ||
              isNotFoundError(error) ||
              isConflictError(error)));
        await sql`UPDATE ${relations.actions} SET state = ${terminal ? 'failed' : 'waiting'},
          result = CASE WHEN ${error instanceof TrashAuthorizationLost} THEN result || '{"reason":"authorization_lost"}'::jsonb ELSE result END,
          finished_at = CASE WHEN ${terminal} THEN clock_timestamp() ELSE NULL END, fence = NULL,
          lease_until = CASE WHEN ${terminal} THEN NULL ELSE clock_timestamp() + ${leaseMs} * interval '1 millisecond' END
          WHERE table_id = ${action.tableId} AND id = ${action.id} AND fence = ${fence.token}`.execute(
          db
        );
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    }
    const current = await sql<{
      state: string;
      result: T;
    }>`SELECT state, result FROM ${relations.actions}
      WHERE table_id = ${action.tableId} AND id = ${action.id}`.execute(db);
    if (current.rows[0]?.state === 'finished') return current.rows[0].result;
    if (
      current.rows[0]?.state === 'failed' &&
      (current.rows[0].result as { reason?: string } | null)?.reason === 'authorization_lost'
    )
      throw new TrashAuthorizationLost('Authorization was lost');
    if (current.rows[0]?.state === 'failed') throw new Error('The previous trash action failed');
    await retireExpiredAction(db, action, sequence, readCredential, finishReset, finishCursor);
    await delay(100);
  }
}

/** The generator owns the deletion until normal completion, cancellation or transport failure. */
export async function* orderedDeleteStream<DB, T>(
  db: Kysely<DB>,
  action: TrashAction,
  stream: (fence: TrashActionFence) => AsyncIterable<T>
): AsyncGenerator<T> {
  await admitTrashAction(db, action);
  const fence = await claimTrashAction(db, action, leaseMs);
  if (!fence) throw new Error('Deletion has already started or ended');
  const heartbeat = renewTrashLease(db, fence);
  try {
    yield* stream(fence);
  } finally {
    clearInterval(heartbeat);
    // The stream may have ended after committing only part of the deletion. Reset consumes
    // exactly those committed members. Further batches from this worker fail their fence.
    await db.transaction().execute((tx) => finishTrashAction(tx, fence, null));
  }
}
