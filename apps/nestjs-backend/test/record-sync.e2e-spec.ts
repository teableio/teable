import type { INestApplication } from '@nestjs/common';
import { APP_ROBOT_USER, AUTOMATION_ROBOT_USER, FieldKeyType, FieldType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ISyncRecordsRo } from '@teable/openapi';
import {
  axios,
  createAccessToken,
  createAxios,
  deleteAccessToken,
  OPERATION_UNDO,
  SYNC_RECORDS,
  syncRecords,
  urlBuilder,
} from '@teable/openapi';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { type Kysely, sql } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';

import { RecordSyncStore } from '../src/features/record/open-api/record-sync-store.service';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { getError } from './utils/get-error';
import {
  createRecords,
  createTable,
  getRecords,
  initApp,
  permanentDeleteTable,
  updateRecordByApi,
} from './utils/init-app';

describe('Record sync (e2e)', () => {
  let app: INestApplication;
  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    app = (await initApp()).app;
  });

  afterAll(async () => {
    await app.close();
  });

  const fixture = async (uniqueNote = false, requiredNote = false) => {
    const table = await createTable(baseId, {
      name: 'record-sync',
      records: [],
      fields: [
        { name: 'SKU', type: FieldType.SingleLineText, isPrimary: true },
        { name: 'Region', type: FieldType.SingleLineText },
        { name: 'Day', type: FieldType.Date },
        { name: 'Owner', type: FieldType.User, options: { isMultiple: false } },
        { name: 'Quantity', type: FieldType.Number },
        { name: 'Note', type: FieldType.SingleLineText, unique: uniqueNote, notNull: requiredNote },
      ],
    });
    const sessions = new Set<string>();
    onTestFinished(async () => {
      try {
        for (const sessionId of sessions) {
          await syncRecords(table.id, { action: 'abort', sessionId });
        }
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });
    const fieldId = (name: string) => table.fields.find((field) => field.name === name)!.id;
    const sku = fieldId('SKU');
    const region = fieldId('Region');
    const day = fieldId('Day');
    const quantity = fieldId('Quantity');
    const note = fieldId('Note');
    const seed = async (...fields: Record<string, unknown>[]) =>
      (await createRecords(table.id, { records: fields.map((row) => ({ fields: row })) })).records;
    const read = async () => {
      const { records } = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id, take: 20 });
      return new Map(records.map((record) => [record.id, record.fields]));
    };
    const sync = async (body: ISyncRecordsRo) => {
      const { data } = await syncRecords(table.id, body);
      if (body.action === 'start') sessions.add(data.sessionId);
      if (body.action === 'commit' || body.action === 'abort') sessions.delete(body.sessionId);
      return data;
    };
    const reject = async (body: ISyncRecordsRo) => {
      const error = await getError(() => sync(body));
      expect(error?.status).toBeGreaterThanOrEqual(400);
      expect(error?.status).toBeLessThan(500);
    };
    return { table, sku, region, day, quantity, note, seed, read, sync, reject };
  };

  it('preserves identity and omitted fields across chunks and skips an identical replay', async () => {
    const { sku, quantity, note, seed, read, sync } = await fixture();
    const [kept, removed] = await seed(
      { [sku]: 'A', [quantity]: 1, [note]: 'local' },
      { [sku]: 'obsolete' }
    );
    const first = { fields: { [sku]: 'A', [quantity]: 2 } };
    const second = { fields: { [sku]: 'B', [quantity]: 3 } };
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 2,
      records: [first],
    });
    await sync({ action: 'append', sessionId, part: 1, records: [second] });
    const preview = await sync({ action: 'preview', sessionId });
    expect(preview.deleteIds).toEqual([removed.id]);
    expect(await read()).toEqual(
      new Map([
        [kept.id, kept.fields],
        [removed.id, removed.fields],
      ])
    );

    const result = await sync({
      action: 'commit',
      sessionId,
      previewToken: preview.previewToken!,
      confirmComplete: true,
    });
    expect(result.summary).toEqual({ created: 1, updated: 1, unchanged: 0, deleted: 1 });
    const saved = await read();
    expect(saved.size).toBe(2);
    expect(saved.get(kept.id)).toMatchObject({ ...first.fields, [note]: 'local' });
    expect(saved.has(removed.id)).toBe(false);
    expect([...saved.values()]).toContainEqual(expect.objectContaining(second.fields));

    const replay = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 2,
      records: [second, first],
    });
    const { previewToken } = await sync({ action: 'preview', sessionId: replay.sessionId });
    const repeated = await sync({
      action: 'commit',
      sessionId: replay.sessionId,
      previewToken: previewToken!,
      confirmComplete: true,
    });
    expect(repeated.summary).toEqual({ created: 0, updated: 0, unchanged: 2, deleted: 0 });
    expect(await read()).toEqual(saved);
  });

  it('matches the entire composite key when each component repeats', async () => {
    const { sku, region, quantity, seed, read, sync } = await fixture();
    const [northA, southA, northB] = await seed(
      { [sku]: 'A', [region]: 'north', [quantity]: 1 },
      { [sku]: 'A', [region]: 'south', [quantity]: 2 },
      { [sku]: 'B', [region]: 'north', [quantity]: 3 }
    );
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku, region],
      expectedRows: 3,
      records: [
        { fields: { ...northB.fields, [quantity]: 30 } },
        { fields: { ...southA.fields, [quantity]: 20 } },
        { fields: northA.fields },
      ],
    });
    const { previewToken } = await sync({ action: 'preview', sessionId });
    const result = await sync({
      action: 'commit',
      sessionId,
      previewToken: previewToken!,
      confirmComplete: true,
    });
    expect(result.summary).toEqual({ created: 0, updated: 2, unchanged: 1, deleted: 0 });
    const saved = await read();
    expect(saved.get(northA.id)).toEqual(northA.fields);
    expect(saved.get(southA.id)).toMatchObject({ ...southA.fields, [quantity]: 20 });
    expect(saved.get(northB.id)).toMatchObject({ ...northB.fields, [quantity]: 30 });
  });

  it('skips exact duplicates without a key and requires explicit update and create decisions', async () => {
    const { sku, quantity, note, seed, read, sync, reject } = await fixture();
    const exact = { [sku]: 'A', [quantity]: 1 };
    const [one, two, changed] = await seed(
      { ...exact, [note]: 'first' },
      { ...exact, [note]: 'second' },
      { [sku]: 'B', [quantity]: 2, [note]: 'keep' }
    );
    const updated = { [sku]: 'B', [quantity]: 3 };
    const created = { [sku]: 'B', [quantity]: 4 };
    const { sessionId } = await sync({
      action: 'start',
      expectedRows: 4,
      records: [exact, updated, exact, created].map((fields) => ({ fields })),
    });
    const pending = await sync({ action: 'preview', sessionId });
    expect(pending.suggestions?.map(({ index }) => index).sort()).toEqual([1, 3]);
    expect(pending.previewToken).toBeUndefined();
    const update = { index: 1, recordId: changed.id };
    const partial = await sync({ action: 'preview', sessionId, decisions: [update] });
    expect(partial.previewToken).toBeUndefined();

    const decisions = [update, { index: 3, recordId: null }];
    const { previewToken } = await sync({ action: 'preview', sessionId, decisions });
    const commit = {
      action: 'commit',
      sessionId,
      previewToken: previewToken!,
      confirmComplete: true,
    } as const;
    await reject(commit);
    const result = await sync({ ...commit, decisions });
    expect(result.summary).toEqual({ created: 1, updated: 1, unchanged: 2, deleted: 0 });
    const saved = await read();
    expect(saved.size).toBe(4);
    expect(saved.get(one.id)).toEqual(one.fields);
    expect(saved.get(two.id)).toEqual(two.fields);
    expect(saved.get(changed.id)).toMatchObject({ ...updated, [note]: 'keep' });
    expect([...saved.values()]).toContainEqual(expect.objectContaining(created));
  });

  it('rejects a missing part and an incomplete row count before planning deletions', async () => {
    const { sku, seed, read, sync, reject } = await fixture();
    const [original] = await seed({ [sku]: 'original' });
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 3,
      records: [{ fields: { [sku]: 'A' } }],
    });
    await reject({ action: 'append', sessionId, part: 2, records: [{ fields: { [sku]: 'C' } }] });
    await sync({ action: 'append', sessionId, part: 1, records: [{ fields: { [sku]: 'B' } }] });
    await reject({ action: 'preview', sessionId });
    expect(await read()).toEqual(new Map([[original.id, original.fields]]));
  });

  it('discards a complete upload on abort and refuses subsequent previews', async () => {
    const { sku, seed, read, sync, reject } = await fixture();
    const [original] = await seed({ [sku]: 'original' });
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 1,
      records: [{ fields: { [sku]: 'replacement' } }],
    });
    const preview = await sync({ action: 'preview', sessionId });
    expect(preview.deleteIds).toEqual([original.id]);
    await sync({ action: 'abort', sessionId });
    await reject({ action: 'preview', sessionId });
    expect(await read()).toEqual(new Map([[original.id, original.fields]]));
  });

  it('requires separate confirmation before an empty snapshot can clear the table', async () => {
    const { sku, seed, read, sync, reject } = await fixture();
    const [original] = await seed({ [sku]: 'original' });
    const { sessionId } = await sync({ action: 'start', expectedRows: 0, records: [] });
    const preview = await sync({ action: 'preview', sessionId });
    expect(preview.deleteIds).toEqual([original.id]);
    const commit = {
      action: 'commit',
      sessionId,
      previewToken: preview.previewToken!,
      confirmComplete: true,
    } as const;
    await reject(commit);
    expect(await read()).toEqual(new Map([[original.id, original.fields]]));
    const result = await sync({ ...commit, confirmEmpty: true });
    expect(result.summary).toEqual({ created: 0, updated: 0, unchanged: 0, deleted: 1 });
    expect((await read()).size).toBe(0);
  });

  it('requires delete scope and keeps completed uploads private to their credential', async () => {
    const { table, sku, seed, read, sync } = await fixture();
    const [original] = await seed({ [sku]: 'private' });
    const start: ISyncRecordsRo = { action: 'start', expectedRows: 0, records: [] };
    const { sessionId } = await sync(start);
    const client = createAxios();
    client.defaults.baseURL = axios.defaults.baseURL;
    const url = urlBuilder(SYNC_RECORDS, { tableId: table.id });
    for (const allowDelete of [false, true]) {
      const { data: token } = await createAccessToken({
        name: `sync-${allowDelete}`,
        scopes: allowDelete
          ? ['record|read', 'record|create', 'record|update', 'record|delete']
          : ['record|read', 'record|create', 'record|update'],
        baseIds: [baseId],
        expiredTime: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      });
      try {
        const auth = { headers: { Authorization: `Bearer ${token.token}` } };
        const body = allowDelete ? { action: 'preview', sessionId } : start;
        const error = await getError(() => client.post(url, body, auth));
        expect(error?.status).toBe(allowDelete ? 404 : 403);
      } finally {
        await deleteAccessToken(token.id);
      }
    }
    expect((await sync({ action: 'preview', sessionId })).deleteIds).toEqual([original.id]);
    expect(await read()).toEqual(new Map([[original.id, original.fields]]));
  });

  it('retains the same ID when padded text and a date key are replayed', async () => {
    const { sku, day, sync, read } = await fixture();
    const input: ISyncRecordsRo = {
      action: 'start',
      expectedRows: 1,
      matchFields: [sku, day],
      records: [{ fields: { [sku]: ' A ', [day]: '2026-03-14T00:00:00.000Z' } }],
    };
    const submit = async () => {
      const { sessionId } = await sync(input);
      const { previewToken } = await sync({ action: 'preview', sessionId });
      return sync({
        action: 'commit',
        sessionId,
        previewToken: previewToken!,
        confirmComplete: true,
      });
    };
    expect((await submit()).summary?.created).toBe(1);
    const before = await read();
    expect((await submit()).summary).toEqual({ created: 0, updated: 0, unchanged: 1, deleted: 0 });
    expect(await read()).toEqual(before);
  });

  it('validates even unchanged user IDs before deleting absent records', async () => {
    const { table, sku, seed, read, sync } = await fixture();
    const owner = table.fields.find((field) => field.name === 'Owner')!.id;
    const id = globalThis.testConfig.userId;
    await seed({ [sku]: 'A', [owner]: { id } }, { [sku]: 'keep' });
    const before = await read();
    const { sessionId } = await sync({
      action: 'start',
      expectedRows: 1,
      matchFields: [sku],
      records: [{ fields: { [sku]: 'A', [owner]: { id, email: 'mismatch@example.invalid' } } }],
    });
    const error = await getError(() => sync({ action: 'preview', sessionId }));
    expect(error?.data).toMatchObject({ domainCode: 'validation.field.user_not_found' });
    expect(await read()).toEqual(before);
  });

  it('rejects duplicate keys after text normalization without deleting existing rows', async () => {
    const { sku, seed, sync, read, reject } = await fixture();
    const [original] = await seed({ [sku]: 'keep' });
    const { sessionId } = await sync({
      action: 'start',
      expectedRows: 2,
      matchFields: [sku],
      records: [{ fields: { [sku]: ' A ' } }, { fields: { [sku]: 'A' } }],
    });
    await reject({ action: 'preview', sessionId });
    expect(await read()).toEqual(new Map([[original.id, original.fields]]));
  });

  it.each([AUTOMATION_ROBOT_USER.id, APP_ROBOT_USER.id])(
    'isolates sync quotas by base for %s',
    async (userId) => {
      const { table } = await fixture();
      const cls = app.get(ClsService);
      const store = app.get(RecordSyncStore);
      const start = () => store.start(table.id, { action: 'start', expectedRows: 0, records: [] });
      await cls.run(async () => {
        cls.set('user.id', userId);
        cls.set('tempAuthBaseId', baseId);
        const first = await start();
        for (let i = 1; i < 8; i++) await start();
        await expect(start()).rejects.toMatchObject({ status: 429 });
        cls.set('tempAuthBaseId', 'bseOtherScope');
        await expect(store.load(table.id, first)).rejects.toMatchObject({ status: 404 });
        const second = await start();
        expect((await store.load(table.id, second)).records).toEqual([]);
      });
    }
  );

  it('rejects explicit null in required fields during preview', async () => {
    const { sku, note, sync } = await fixture(false, true);
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 1,
      records: [{ fields: { [sku]: 'A', [note]: null } }],
    });
    expect((await getError(() => sync({ action: 'preview', sessionId })))?.status).toBe(400);
  });

  it('returns 409 on lock contention and accepts a retry after release', async () => {
    const { table, sku, sync, read } = await fixture();
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 1,
      records: [{ fields: { [sku]: 'A' } }],
    });
    const { previewToken } = await sync({ action: 'preview', sessionId });
    const commit = {
      action: 'commit',
      sessionId,
      previewToken: previewToken!,
      confirmComplete: true,
    } as const;
    const { dbTableName } = await app
      .get(PrismaService)
      .tableMeta.findUniqueOrThrow({ where: { id: table.id } });
    const container = await app.get(V2ContainerService).getContainerForTable(table.id);
    const db = container.resolve<Kysely<unknown>>(v2DataDbTokens.db);
    await db.transaction().execute(async (tx) => {
      await sql`LOCK TABLE ${sql.table(dbTableName)} IN SHARE UPDATE EXCLUSIVE MODE`.execute(tx);
      expect((await getError(() => sync(commit)))?.status).toBe(409);
    });
    expect((await read()).size).toBe(0);
    expect((await sync(commit)).summary?.created).toBe(1);
  });

  it('rejects a stale preview instead of overwriting a concurrent change', async () => {
    const { table, sku, quantity, seed, read, sync } = await fixture();
    const [original] = await seed({ [sku]: 'A', [quantity]: 1 });
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 1,
      records: [{ fields: { [sku]: 'A', [quantity]: 2 } }],
    });
    const { previewToken } = await sync({ action: 'preview', sessionId });
    await updateRecordByApi(table.id, original.id, quantity, 3);
    const error = await getError(() =>
      sync({
        action: 'commit',
        sessionId,
        previewToken: previewToken!,
        confirmComplete: true,
      })
    );
    expect(error?.status).toBe(409);
    expect((await read()).get(original.id)).toMatchObject({ [sku]: 'A', [quantity]: 3 });
  });

  it('rolls back earlier changes when a later chunk violates a unique field', async () => {
    const { table, sku, quantity, note, seed, read, sync } = await fixture(true);
    const [original, removed] = await seed(
      { [sku]: 'A', [quantity]: 1, [note]: 'reserved' },
      { [sku]: 'obsolete', [note]: 'other' }
    );
    const { sessionId } = await sync({
      action: 'start',
      matchFields: [sku],
      expectedRows: 2,
      records: [{ fields: { [sku]: 'A', [quantity]: 2 } }],
    });
    await sync({
      action: 'append',
      sessionId,
      part: 1,
      records: [{ fields: { [sku]: 'B', [note]: 'reserved' } }],
    });
    const preview = await sync({ action: 'preview', sessionId });
    expect(preview.previewToken).toBeTruthy();
    const windowHeader = 'X-Window-Id';
    const config = { headers: { [windowHeader]: `win${table.id}` } };
    const post = (route: string, body?: ISyncRecordsRo) =>
      axios.post(urlBuilder(route, { tableId: table.id }), body, config);
    const failure = await getError(() =>
      post(SYNC_RECORDS, {
        action: 'commit',
        sessionId,
        previewToken: preview.previewToken!,
        confirmComplete: true,
      })
    );
    expect(failure?.data).toMatchObject({
      domainCode: 'validation.field.unique',
      details: { fieldId: note, fieldName: 'Note' },
    });
    expect((await post(OPERATION_UNDO)).data.status).toBe('empty');
    expect(await read()).toEqual(
      new Map([
        [original.id, original.fields],
        [removed.id, removed.fields],
      ])
    );
  });
});
