/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo, IUpsertRecordsVo } from '@teable/openapi';
import {
  axios,
  createAccessToken,
  createAxios,
  deleteAccessToken,
  upsertRecords,
  UPSERT_RECORD,
  urlBuilder,
} from '@teable/openapi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getError } from './utils/get-error';
import { createTable, getRecords, initApp } from './utils/init-app';

describe('Record upsert (e2e)', () => {
  let app: INestApplication;

  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
  });

  afterAll(async () => {
    await app.close();
  });

  const createUpsertTable = async (name: string): Promise<ITableFullVo> =>
    createTable(baseId, {
      name,
      records: [],
      fields: [
        { type: FieldType.SingleLineText, name: 'Key', unique: true },
        { type: FieldType.SingleLineText, name: 'Title' },
        { type: FieldType.Number, name: 'Amount' },
      ],
    });

  const fieldsOf = (table: ITableFullVo) => ({
    key: table.fields.find((field) => field.name === 'Key')!,
    title: table.fields.find((field) => field.name === 'Title')!,
    amount: table.fields.find((field) => field.name === 'Amount')!,
  });

  it('creates once and skips the same 100 keys on replay', async () => {
    const table = await createUpsertTable('upsert-replay');
    const { key, title } = fieldsOf(table);

    const records = Array.from({ length: 100 }, (_, index) => ({
      fields: {
        [key.id]: `key-${index}`,
        [title.id]: `title-${index}`,
      },
    }));

    const first = await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'ignore',
      fieldKeyType: FieldKeyType.Id,
      records,
    });
    expect(first.data.summary).toEqual({
      requested: 100,
      created: 100,
      updated: 0,
      unchanged: 0,
      skipped: 0,
    });

    const second = await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'ignore',
      fieldKeyType: FieldKeyType.Id,
      records,
    });
    expect(second.data.summary).toEqual({
      requested: 100,
      created: 0,
      updated: 0,
      unchanged: 0,
      skipped: 100,
    });
    expect(second.data.results.every((row) => row.status === 'skipped')).toBe(true);

    const persisted = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      take: 200,
    });
    expect(persisted.records).toHaveLength(100);
  });

  it('update mode changes only the provided fields', async () => {
    const table = await createUpsertTable('upsert-update');
    const { key, title, amount } = fieldsOf(table);

    await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'ignore',
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [key.id]: 'k1', [title.id]: 'original', [amount.id]: 1 } }],
    });

    const updated = await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'update',
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [key.id]: 'k1', [amount.id]: 42 } }],
    });
    expect(updated.data.results[0]?.status).toBe('updated');

    const persisted = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      take: 10,
    });
    const row = persisted.records.find((record) => record.fields[key.id] === 'k1');
    expect(row?.fields[amount.id]).toBe(42);
    expect(row?.fields[title.id]).toBe('original');

    const unchanged = await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'update',
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [key.id]: 'k1', [amount.id]: 42 } }],
    });
    expect(unchanged.data.results[0]?.status).toBe('unchanged');
  });

  it('returns record fields keyed by field name when fieldKeyType is name', async () => {
    const table = await createUpsertTable('upsert-field-keys');
    const { key } = fieldsOf(table);

    const result = await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'ignore',
      fieldKeyType: FieldKeyType.Name,
      records: [{ fields: { Key: 'k1', Title: 'Named' } }],
    });

    expect(result.data.results[0]?.status).toBe('created');
    expect(result.data.results[0]?.record?.fields).toMatchObject({ Key: 'k1', Title: 'Named' });
  });

  it('rejects the whole batch in error mode when one key exists', async () => {
    const table = await createUpsertTable('upsert-error-mode');
    const { key, title } = fieldsOf(table);

    await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'ignore',
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [key.id]: 'k1', [title.id]: 'Old' } }],
    });

    const error = await getError(() =>
      upsertRecords(table.id, {
        matchField: key.id,
        onConflict: 'error',
        fieldKeyType: FieldKeyType.Id,
        records: [
          { fields: { [key.id]: 'k1', [title.id]: 'Changed' } },
          { fields: { [key.id]: 'k2', [title.id]: 'New' } },
        ],
      })
    );

    expect(error?.status).toBeGreaterThanOrEqual(400);
    expect(error?.status).toBeLessThan(500);
    const body = (error?.data ?? {}) as { code?: string; domainCode?: string };
    expect(body.domainCode ?? body.code).toBe('record.upsert.conflict');

    const rows = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id, take: 10 });
    expect(rows.records).toHaveLength(1);
    expect(rows.records[0]?.fields[title.id]).toBe('Old');
  });

  it('coerces values with typecast and rejects them without it', async () => {
    const table = await createUpsertTable('upsert-typecast');
    const { key, amount } = fieldsOf(table);

    const coerced = await upsertRecords(table.id, {
      matchField: key.id,
      onConflict: 'ignore',
      fieldKeyType: FieldKeyType.Id,
      typecast: true,
      records: [{ fields: { [key.id]: 'k1', [amount.id]: '42' } }],
    });
    expect(coerced.data.results[0]?.status).toBe('created');
    const stored = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id, take: 10 });
    expect(stored.records[0]?.fields[amount.id]).toBe(42);

    const error = await getError(() =>
      upsertRecords(table.id, {
        matchField: key.id,
        onConflict: 'ignore',
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [key.id]: 'k2', [amount.id]: 'not-a-number' } }],
      })
    );
    expect(error?.status).toBeGreaterThanOrEqual(400);
    expect(error?.status).toBeLessThan(500);
    const after = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id, take: 10 });
    expect(after.records).toHaveLength(1);
  });

  it('upserts on an unflagged base with rollout off and denies updates without token scope', async () => {
    const prisma = app.get(PrismaService);
    const { v2Enabled } = await prisma.base.findUniqueOrThrow({
      where: { id: baseId },
      select: { v2Enabled: true },
    });
    const previousForce = process.env.FORCE_V2_ALL;
    const previousCanary = process.env.ENABLE_CANARY_FEATURE;
    const { data: token } = await createAccessToken({
      name: 'upsert-create-only',
      scopes: ['record|create', 'record|read'],
      baseIds: [baseId],
      expiredTime: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
    });
    const tokenClient = createAxios();
    tokenClient.defaults.baseURL = axios.defaults.baseURL;
    try {
      process.env.FORCE_V2_ALL = 'false';
      process.env.ENABLE_CANARY_FEATURE = 'false';
      await prisma.base.update({ where: { id: baseId }, data: { v2Enabled: false } });
      const table = await createUpsertTable('upsert-unflagged-base');
      const { key, title } = fieldsOf(table);
      const url = urlBuilder(UPSERT_RECORD, { tableId: table.id });
      const ro = {
        matchField: key.id,
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [key.id]: 'k1', [title.id]: 'initial' } }],
      };
      const auth = { headers: { Authorization: `Bearer ${token.token}` } };
      const created = await tokenClient.post<IUpsertRecordsVo>(
        url,
        { ...ro, onConflict: 'error' },
        auth
      );
      expect(created.data.summary).toMatchObject({ created: 1, updated: 0 });

      const changed = { ...ro, records: [{ fields: { [key.id]: 'k1', [title.id]: 'updated' } }] };
      const denied = await getError(() =>
        tokenClient.post(url, { ...changed, onConflict: 'update' }, auth)
      );
      expect(denied?.status).toBe(403);
      const afterDenied = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
      expect(afterDenied.records.map(({ fields }) => fields[title.id])).toEqual(['initial']);

      const updated = await upsertRecords(table.id, { ...changed, onConflict: 'update' });
      expect(updated.data.summary).toMatchObject({ created: 0, updated: 1 });
      const persisted = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
      expect(persisted.records.map(({ fields }) => fields[title.id])).toEqual(['updated']);
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_V2_ALL;
      else process.env.FORCE_V2_ALL = previousForce;
      if (previousCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
      else process.env.ENABLE_CANARY_FEATURE = previousCanary;
      await prisma.base.update({ where: { id: baseId }, data: { v2Enabled } });
      await deleteAccessToken(token.id);
    }
  });
});
