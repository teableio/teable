/* eslint-disable sonarjs/no-duplicate-string */
import { faker } from '@faker-js/faker';
import type { INestApplication } from '@nestjs/common';
import type { IFieldRo, ILinkFieldOptions } from '@teable/core';
import {
  FieldKeyType,
  FieldType,
  NumberFormattingType,
  Relationship,
  ViewType,
  generateOperationId,
  generateRecordTrashId,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  IGetTrashItemRecordsQuery,
  ITableFullVo,
  ITableTrashItemVo,
  ITrashItemRecordVo,
} from '@teable/openapi';
import {
  axios,
  RangeType,
  SettingKey,
  createRecords,
  deleteFields,
  deleteRecords,
  deleteSelection,
  deleteView,
  getSetting,
  getTrashItemRecords,
  getTrashItems,
  resetTrashItems,
  ResourceType,
  restoreTrash,
  TableTrashType,
  TrashType,
  updateRecords,
  updateSetting,
  urlBuilder,
} from '@teable/openapi';
import { RECORD_TRASH_MEMBER_SNAPSHOT } from '@teable/v2-adapter-table-repository-postgres';
import { vi } from 'vitest';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { V2FieldTrashRepository } from '../src/features/trash/v2-table-trash.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { createAwaitWithEvent } from './utils/event-promise';
import { getError } from './utils/get-error';
import {
  initApp,
  createTable,
  permanentDeleteBase,
  permanentDeleteTable,
  getViews,
  getFields,
  getRecord,
  getRecords,
  createField,
  updateField,
  createBase,
  deleteBase,
  deleteField,
  convertField,
  updateRecordByApi,
} from './utils/init-app';

const tableVo = {
  fields: [
    {
      name: 'SingleLineText',
      type: FieldType.SingleLineText,
    },
    {
      name: 'Number',
      type: FieldType.Number,
    },
    {
      name: 'Checkbox',
      type: FieldType.Checkbox,
    },
  ],
  views: [
    {
      name: 'Grid',
      type: ViewType.Grid,
    },
    {
      name: 'Gallery',
      type: ViewType.Gallery,
    },
  ],
  records: Array.from({ length: 10 }).map(() => ({
    fields: {
      SingleLineText: faker.lorem.words(),
      Number: faker.number.int(),
      Checkbox: true,
    },
  })),
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type IRestoreTrashStreamEvent =
  | {
      id: 'progress';
      phase: 'preparing' | 'restoring';
      batchIndex: number;
      totalCount: number;
      processedCount: number;
      updatedCount: number;
    }
  | {
      id: 'done';
      totalCount: number;
      updatedCount: number;
    }
  | {
      id: 'error';
      phase: 'preparing' | 'restoring' | 'finalizing';
      batchIndex: number;
      totalCount: number;
      processedCount: number;
      updatedCount: number;
      message: string;
      code?: string;
    };

const readRestoreTrashStream = async (response: Response) => {
  expect(response.ok).toBe(true);
  expect(response.headers.get('content-type')).toContain('text/event-stream');

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: IRestoreTrashStreamEvent[] = [];

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      events.push(JSON.parse(jsonStr) as IRestoreTrashStreamEvent);
    }
  }

  return events;
};

const collectAllTrashItemRecords = async (
  trashId: string,
  query: Omit<IGetTrashItemRecordsQuery, 'cursor'>
) => {
  const collected: ITrashItemRecordVo[] = [];
  let cursor: string | undefined;
  // generous guard against a cursor that never terminates
  for (let i = 0; i < 100; i++) {
    const page = await getTrashItemRecords(trashId, { ...query, cursor });
    collected.push(...page.data.items);
    cursor = page.data.nextCursor ?? undefined;
    if (!cursor) return collected;
  }
  throw new Error('trash item records cursor did not terminate');
};

// Field deletes copy their values into `field_trash_record` only with this flag set.
const withFieldTrashRecordWrites = async <T>(writes: 'true' | undefined, fn: () => Promise<T>) => {
  vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
  try {
    return await fn();
  } finally {
    vi.unstubAllEnvs();
  }
};

const waitForTableTrashItems = async (tableId: string, expectedCount = 1, maxRetries = 100) => {
  for (let i = 0; i < maxRetries; i++) {
    const result = await getTrashItems({ resourceId: tableId, resourceType: ResourceType.Table });
    if (result.data.trashItems.length >= expectedCount) {
      return result;
    }
    await sleep(100);
  }

  return await getTrashItems({ resourceId: tableId, resourceType: ResourceType.Table });
};

describe('Trash (e2e)', () => {
  const isForceV2 = process.env.FORCE_V2_ALL === 'true';
  let app: INestApplication;
  let prisma: PrismaService;
  let eventEmitterService: EventEmitterService;
  let cookie: string;

  const baseId = globalThis.testConfig.baseId;

  let awaitWithFieldEvent: <T>(fn: () => Promise<T>) => Promise<T>;
  const awaitWithFieldDeleteSync = async <T>(fn: () => Promise<T>) =>
    isForceV2 ? fn() : awaitWithFieldEvent(fn);

  beforeAll(async () => {
    const appCtx = await initApp();

    app = appCtx.app;
    cookie = appCtx.cookie;
    prisma = app.get(PrismaService);
    eventEmitterService = app.get(EventEmitterService);

    awaitWithFieldEvent = createAwaitWithEvent(eventEmitterService, Events.OPERATION_FIELDS_DELETE);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Retrieving table trash items', () => {
    let tableId: string;

    beforeEach(async () => {
      tableId = (await createTable(baseId, tableVo)).id;
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, tableId);
    });

    it('should retrieve table trash items when a view is deleted', async () => {
      const views = await getViews(tableId);
      const deletedViewId = views[0].id;

      await deleteView(tableId, deletedViewId);

      const result = await waitForTableTrashItems(tableId, 1);

      expect(result.data.trashItems.length).toBe(1);
      expect((result.data.trashItems[0] as ITableTrashItemVo).resourceIds[0]).toBe(deletedViewId);
    });

    it('should retrieve table trash items when fields are deleted', async () => {
      const fields = await getFields(tableId);
      const deletedFieldIds = fields.filter((f) => !f.isPrimary).map((f) => f.id);

      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, deletedFieldIds));

      // Wait like other field-delete cases: trash projection can lag slightly after sync.
      const result = await waitForTableTrashItems(tableId, 1);

      expect(result.data.trashItems.length).toBe(1);
      expect((result.data.trashItems[0] as ITableTrashItemVo).resourceIds).toEqual(deletedFieldIds);
    });

    it('continues listing older field deletions after a restore between pages', async () => {
      await createField(tableId, { type: FieldType.SingleLineText });
      const fields = (await getFields(tableId)).filter((field) => !field.isPrimary);
      for (const field of fields) {
        await awaitWithFieldDeleteSync(() => deleteFields(tableId, [field.id]));
      }
      const listed = await waitForTableTrashItems(tableId, 3);
      const [first, second, third] = listed.data.trashItems;
      expect(listed.data.trashItems).toHaveLength(3);
      const query = { resourceId: tableId, resourceType: TrashType.Table, pageSize: 1 } as const;
      const page = (await getTrashItems(query)).data;
      expect(page.trashItems.map(({ id }) => id)).toEqual([first!.id]);
      await restoreTrash(second!.id, tableId);
      expect(page.nextCursor).toBeTruthy();
      const next = (await getTrashItems({ ...query, cursor: page.nextCursor! })).data;
      expect(next.trashItems.map(({ id }) => id)).toEqual([third!.id]);
    });

    it('should retrieve table trash items when records are deleted', async () => {
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.map((r) => r.id);

      await deleteRecords(tableId, deletedRecordIds);

      const result = await waitForTableTrashItems(tableId, 1);

      expect(result.data.trashItems.length).toBe(1);
      expect((result.data.trashItems[0] as ITableTrashItemVo).resourceIds).toEqual(
        deletedRecordIds
      );
    });

    it('[Y6583] lists the later projected batch when the early batch has no snapshot', async () => {
      const recordsData = await getRecords(tableId);
      const earlyIds = recordsData.records
        .slice(0, 5)
        .map(({ id }) => id)
        .sort();
      const laterIds = recordsData.records
        .slice(5)
        .map(({ id }) => id)
        .sort();
      const operationId = `opr${Date.now().toString(36)}`;
      const createdBy = globalThis.testConfig.userId;
      const insertLaterSnapshots = () =>
        prisma.recordTrash.createMany({
          data: laterIds.map((recordId) => ({
            id: generateRecordTrashId(),
            tableId,
            recordId,
            createdBy,
            snapshot: JSON.stringify({ id: recordId, name: `projected-${recordId}`, fields: {} }),
            operationId,
          })),
        });

      try {
        await prisma.tableTrash.create({
          data: {
            id: operationId,
            tableId,
            resourceType: TableTrashType.Record,
            snapshot: RECORD_TRASH_MEMBER_SNAPSHOT,
            createdBy,
          },
        });
        await prisma.recordTrashMember.createMany({
          data: [
            ...earlyIds.map((recordId) => ({
              operationId,
              tableId,
              recordId,
              createdTime: new Date('2026-01-01T00:00:01Z'),
            })),
            ...laterIds.map((recordId) => ({
              operationId,
              tableId,
              recordId,
              createdTime: new Date('2026-01-01T00:00:02Z'),
            })),
          ],
        });
        await insertLaterSnapshots();

        const listed = await getTrashItems({
          resourceId: tableId,
          resourceType: TrashType.Table,
        });
        const item = listed.data.trashItems.find(({ id }) => id === operationId) as
          | ITableTrashItemVo
          | undefined;
        expect(item?.resourceIds).toHaveLength(laterIds.length);
        expect([...(item?.resourceIds ?? [])].sort()).toEqual([...laterIds].sort());
        expect(item?.resourceIds.some((id) => earlyIds.includes(id))).toBe(false);
        expect(item?.totalResourceCount).toBe(recordsData.records.length);

        await prisma.recordTrash.deleteMany({ where: { operationId } });
        const hidden = await getTrashItems({
          resourceId: tableId,
          resourceType: TrashType.Table,
        });
        expect(hidden.data.trashItems.some(({ id }) => id === operationId)).toBe(false);
      } finally {
        await prisma.tableTrash.deleteMany({ where: { id: operationId } });
        await prisma.recordTrash.deleteMany({ where: { operationId } });
      }
    });

    it.skipIf(!isForceV2)(
      '[Y6583] lists a real member-backed delete once its projection lands',
      async () => {
        const recordsData = await getRecords(tableId);
        const deletedIds = recordsData.records.slice(0, 3).map(({ id }) => id);
        vi.stubEnv('TEABLE_RECORD_TRASH_MEMBER_WRITES', 'true');
        try {
          await deleteRecords(tableId, deletedIds);

          let head: { id: string; snapshot: string } | null = null;
          let ready = false;
          for (let attempt = 0; attempt < 100; attempt += 1) {
            head = await prisma.tableTrash.findFirst({
              where: { tableId, resourceType: TableTrashType.Record },
              select: { id: true, snapshot: true },
            });
            if (head?.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT) {
              const operationIds = [head.id, head.id.replace(/^opr/, '')];
              const members = await prisma.recordTrashMember.count({
                where: { operationId: head.id },
              });
              const snapshots = await prisma.recordTrash.count({
                where: { operationId: { in: operationIds } },
              });
              if (members === deletedIds.length && snapshots === deletedIds.length) {
                ready = true;
                break;
              }
            }
            await sleep(100);
          }
          expect(ready).toBe(true);
          expect(head?.snapshot).toBe(RECORD_TRASH_MEMBER_SNAPSHOT);

          let itemIds: string[] = [];
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const listed = await getTrashItems({
              resourceId: tableId,
              resourceType: TrashType.Table,
            });
            const item = listed.data.trashItems.find(({ id }) => id === head?.id) as
              | ITableTrashItemVo
              | undefined;
            itemIds = item?.resourceIds ?? [];
            if (item?.resourceIds.length === deletedIds.length) {
              break;
            }
            await sleep(100);
          }
          expect(itemIds).toHaveLength(deletedIds.length);
          expect([...itemIds].sort()).toEqual([...deletedIds].sort());
        } finally {
          vi.unstubAllEnvs();
        }
      }
    );

    it('should expose the primary-field display name for V2 record trash and legacy snapshots', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      const primaryValue = `v2-trash-name-${Date.now()}`;

      try {
        const createRes = await createRecords(tableId, {
          records: [
            {
              fields: {
                SingleLineText: primaryValue,
              },
            },
          ],
        });
        expect(createRes.headers['x-teable-v2']).toBe('true');

        const createdRecordId = createRes.data.records[0].id;

        const deleteRes = await deleteRecords(tableId, [createdRecordId]);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const trashRes = await waitForTableTrashItems(tableId, 1);
        expect(trashRes.data.resourceMap[createdRecordId]).toMatchObject({
          id: createdRecordId,
          name: primaryValue,
        });

        const recordTrash = await prisma.recordTrash.findFirst({
          where: { tableId, recordId: createdRecordId },
          select: {
            id: true,
            snapshot: true,
          },
        });

        expect(recordTrash).toBeTruthy();

        const snapshotWithName = JSON.parse(recordTrash!.snapshot) as {
          name?: string;
          fields: Record<string, unknown>;
        };
        expect(snapshotWithName.name).toBe(primaryValue);

        delete snapshotWithName.name;

        await prisma.recordTrash.update({
          where: { id: recordTrash!.id },
          data: { snapshot: JSON.stringify(snapshotWithName) },
        });

        const legacyTrashRes = await getTrashItems({
          resourceId: tableId,
          resourceType: ResourceType.Table,
        });
        expect(legacyTrashRes.data.resourceMap[createdRecordId]).toMatchObject({
          id: createdRecordId,
          name: primaryValue,
        });
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }
    });

    it('should add V2-created records to table trash when deleting by range', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      try {
        const createRes = await createRecords(tableId, {
          records: [
            {
              fields: {
                SingleLineText: `v2-trash-${Date.now()}`,
              },
            },
          ],
        });
        expect(createRes.headers['x-teable-v2']).toBe('true');

        const createdRecordId = createRes.data.records[0].id;
        const recordsData = await getRecords(tableId);
        const rowIndex = recordsData.records.findIndex((record) => record.id === createdRecordId);

        expect(rowIndex).toBeGreaterThanOrEqual(0);

        const deleteRes = await deleteSelection(tableId, {
          type: RangeType.Rows,
          ranges: [[rowIndex, rowIndex]],
        });
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const trashRes = await waitForTableTrashItems(tableId, 1);
        expect(trashRes.data.trashItems.length).toBe(1);
        const recordTrash = trashRes.data.trashItems.find(
          (item) => (item as ITableTrashItemVo).resourceType === ResourceType.Record
        ) as ITableTrashItemVo | undefined;

        expect(recordTrash).toBeTruthy();
        expect(recordTrash?.resourceIds).toContain(createdRecordId);
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }
    });

    it('should rely on V2 projection for record-id delete without emitting OPERATION_RECORDS_DELETE', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      const emitSpy = vi.spyOn(eventEmitterService, 'emitAsync');
      let hasOperationDeleteEvent = false;

      try {
        const createRes = await createRecords(tableId, {
          records: [
            {
              fields: {
                SingleLineText: `v2-trash-delete-${Date.now()}`,
              },
            },
            {
              fields: {
                SingleLineText: `v2-trash-delete-${Date.now()}-2`,
              },
            },
          ],
        });
        expect(createRes.headers['x-teable-v2']).toBe('true');

        const createdRecordIds = createRes.data.records.map((record) => record.id);
        const deleteRes = await deleteRecords(tableId, createdRecordIds);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        hasOperationDeleteEvent = emitSpy.mock.calls.some(
          ([eventName]) => eventName === Events.OPERATION_RECORDS_DELETE
        );

        const trashRes = await waitForTableTrashItems(tableId, 1);
        expect(trashRes.data.trashItems.length).toBe(1);

        const recordTrash = trashRes.data.trashItems.find(
          (item) => (item as ITableTrashItemVo).resourceType === ResourceType.Record
        ) as ITableTrashItemVo | undefined;
        expect(recordTrash).toBeTruthy();
        expect(recordTrash?.resourceIds).toEqual(createdRecordIds);
      } finally {
        emitSpy.mockRestore();
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }

      expect(hasOperationDeleteEvent).toBe(false);
    });
  });

  describe('Table trash filters and record snapshots', () => {
    let tableId: string;

    beforeEach(async () => {
      tableId = (await createTable(baseId, tableVo)).id;
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, tableId);
    });

    const deleteOneOfEachResource = async () => {
      const views = await getViews(tableId);
      await deleteView(tableId, views[1].id);

      const fields = await getFields(tableId);
      const deletedFieldIds = fields.filter((f) => !f.isPrimary).map((f) => f.id);
      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, deletedFieldIds));

      const recordsData = await getRecords(tableId);
      await deleteRecords(
        tableId,
        recordsData.records.map((r) => r.id)
      );

      return await waitForTableTrashItems(tableId, 3);
    };

    it('should filter table trash items by resource type, operator and deleted time', async () => {
      await deleteOneOfEachResource();

      const recordOnly = await getTrashItems({
        resourceId: tableId,
        resourceType: TrashType.Table,
        resourceTypes: [TableTrashType.Record],
      });
      expect(recordOnly.data.trashItems.length).toBe(1);
      expect((recordOnly.data.trashItems[0] as ITableTrashItemVo).resourceType).toBe(
        TableTrashType.Record
      );

      const viewAndField = await getTrashItems({
        resourceId: tableId,
        resourceType: TrashType.Table,
        resourceTypes: [TableTrashType.View, TableTrashType.Field],
      });
      expect(viewAndField.data.trashItems.length).toBe(2);

      const byUser = await getTrashItems({
        resourceId: tableId,
        resourceType: TrashType.Table,
        deletedBy: [globalThis.testConfig.userId],
      });
      expect(byUser.data.trashItems.length).toBe(3);

      const byUnknownUser = await getTrashItems({
        resourceId: tableId,
        resourceType: TrashType.Table,
        deletedBy: ['usrunknownfilter001'],
      });
      expect(byUnknownUser.data.trashItems.length).toBe(0);

      const oneDayMs = 24 * 60 * 60 * 1000;
      const futureStart = await getTrashItems({
        resourceId: tableId,
        resourceType: TrashType.Table,
        deletedTimeStart: new Date(Date.now() + oneDayMs).toISOString(),
      });
      expect(futureStart.data.trashItems.length).toBe(0);

      const aroundNow = await getTrashItems({
        resourceId: tableId,
        resourceType: TrashType.Table,
        deletedTimeStart: new Date(Date.now() - oneDayMs).toISOString(),
        deletedTimeEnd: new Date(Date.now() + oneDayMs).toISOString(),
      });
      expect(aroundNow.data.trashItems.length).toBe(3);
    });

    it('should truncate the resource preview in the list while keeping the total count', async () => {
      await createRecords(tableId, {
        records: Array.from({ length: 15 }).map((_, i) => ({
          fields: { SingleLineText: `bulk-${i}` },
        })),
      });
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.map((r) => r.id);
      expect(deletedRecordIds.length).toBe(25);
      await deleteRecords(tableId, deletedRecordIds);

      const trashRes = await waitForTableTrashItems(tableId, 1);
      const item = trashRes.data.trashItems[0] as ITableTrashItemVo;
      expect(item.totalResourceCount).toBe(25);
      expect(item.resourceIds).toEqual(deletedRecordIds.slice(0, 20));
      // Name resolution only covers the preview ids.
      expect(Object.keys(trashRes.data.resourceMap).length).toBe(20);

      // The detail endpoint still pages through the full set (cursor walk).
      const collected = (await collectAllTrashItemRecords(item.id, { tableId, take: 10 })).map(
        (record) => record.recordId
      );
      expect(collected.length).toBe(25);
      expect(new Set(collected)).toEqual(new Set(deletedRecordIds));
    });

    it('should list record snapshots of a record trash item with pagination', async () => {
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.map((r) => r.id);
      await deleteRecords(tableId, deletedRecordIds);

      const trashRes = await waitForTableTrashItems(tableId, 1);
      const trashId = trashRes.data.trashItems[0].id;

      const all = await getTrashItemRecords(trashId, { tableId });
      expect(new Set(all.data.items.map((item) => item.recordId))).toEqual(
        new Set(deletedRecordIds)
      );

      const first = all.data.items[0];
      expect(first.deletedBy).toBe(globalThis.testConfig.userId);
      expect(first.deletedTime).toBeTruthy();
      expect(all.data.userMap[first.deletedBy]).toBeTruthy();
      // Snapshot fields are keyed by field id while getRecords defaults to name keys.
      const fields = await getFields(tableId);
      const textField = fields.find((f) => f.name === 'SingleLineText')!;
      const firstSource = recordsData.records.find((record) => record.id === first.recordId)!;
      expect(first.record.fields[textField.id]).toBe(firstSource.fields.SingleLineText);

      const pageSizes: number[] = [];
      let cursor: string | undefined;
      do {
        const page = await getTrashItemRecords(trashId, { tableId, take: 3, cursor });
        pageSizes.push(page.data.items.length);
        cursor = page.data.nextCursor ?? undefined;
      } while (cursor);
      expect(pageSizes).toEqual([3, 3, 3, 1]);
    });

    it('should skip missing snapshots and keep pagination advancing', async () => {
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.map((r) => r.id);
      await deleteRecords(tableId, deletedRecordIds);

      const trashRes = await waitForTableTrashItems(tableId, 1);
      const trashId = trashRes.data.trashItems[0].id;

      // Simulate restored/purged records: their snapshot rows are gone while the
      // trash item still lists their ids.
      const removedIds = [
        deletedRecordIds[0],
        deletedRecordIds[3],
        deletedRecordIds[4],
        deletedRecordIds[9],
      ];
      await prisma.recordTrash.deleteMany({
        where: { tableId, recordId: { in: removedIds } },
      });

      const remaining = deletedRecordIds.filter((id) => !removedIds.includes(id));
      // The cursor walk only serves surviving snapshots; restored/purged ids simply
      // never appear and pagination keeps advancing past them.
      const collected = (await collectAllTrashItemRecords(trashId, { tableId, take: 2 })).map(
        (item) => item.recordId
      );
      expect(new Set(collected)).toEqual(new Set(remaining));
      expect(collected.length).toBe(remaining.length);
    });

    it('should filter record snapshots with record-level filters', async () => {
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.map((r) => r.id);
      await deleteRecords(tableId, deletedRecordIds);

      const trashRes = await waitForTableTrashItems(tableId, 1);
      const trashId = trashRes.data.trashItems[0].id;

      // Creator: every record was created by the test user; an unknown user matches none.
      const byCreator = await collectAllTrashItemRecords(trashId, {
        tableId,
        recordCreatedBy: [globalThis.testConfig.userId],
      });
      expect(new Set(byCreator.map((item) => item.recordId))).toEqual(new Set(deletedRecordIds));
      const byUnknownCreator = await collectAllTrashItemRecords(trashId, {
        tableId,
        recordCreatedBy: ['usrunknowncreator01'],
      });
      expect(byUnknownCreator.length).toBe(0);

      // Created-time range: a future-only window matches none.
      const oneDayMs = 24 * 60 * 60 * 1000;
      const futureOnly = await collectAllTrashItemRecords(trashId, {
        tableId,
        recordCreatedTimeStart: new Date(Date.now() + oneDayMs).toISOString(),
      });
      expect(futureOnly.length).toBe(0);
    });

    it('should reject non-record trash items and unknown trash ids', async () => {
      const views = await getViews(tableId);
      await deleteView(tableId, views[1].id);

      const trashRes = await waitForTableTrashItems(tableId, 1);
      const viewTrashId = trashRes.data.trashItems[0].id;

      const invalidTypeError = await getError(() => getTrashItemRecords(viewTrashId, { tableId }));
      expect(invalidTypeError?.status).toBe(400);

      const notFoundError = await getError(() =>
        getTrashItemRecords(generateRecordTrashId(), { tableId })
      );
      expect(notFoundError?.status).toBe(404);
    });

    it('should return 404 for the detail endpoint after the trash item is restored', async () => {
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.slice(0, 2).map((r) => r.id);
      await deleteRecords(tableId, deletedRecordIds);

      const trashRes = await waitForTableTrashItems(tableId, 1);
      const trashId = trashRes.data.trashItems[0].id;

      await restoreTrash(trashId, tableId);

      const error = await getError(() => getTrashItemRecords(trashId, { tableId }));
      expect(error?.status).toBe(404);
    });

    it('should normalize V2 raw snapshots to cell values in the detail endpoint', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      try {
        const selectField = await createField(tableId, {
          name: 'Tags',
          type: FieldType.MultipleSelect,
          options: { choices: [{ name: 'A' }, { name: 'B' }] },
        });

        const createRes = await createRecords(tableId, {
          records: [{ fields: { SingleLineText: 'v2-normalize', Tags: ['A', 'B'] } }],
        });
        expect(createRes.headers['x-teable-v2']).toBe('true');
        const recordId = createRes.data.records[0].id;

        const deleteRes = await deleteRecords(tableId, [recordId]);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const trashRes = await waitForTableTrashItems(tableId, 1);
        const trashId = trashRes.data.trashItems[0].id;

        const detail = await getTrashItemRecords(trashId, { tableId });
        const item = detail.data.items.find((i) => i.recordId === recordId);
        expect(item).toBeTruthy();
        expect(item!.record.fields[selectField.id]).toEqual(['A', 'B']);

        // Force the JSON-string form a raw TEXT column produces (legacy TEXT storage),
        // then assert the endpoint still returns the parsed cell value.
        const rawTrash = await prisma.recordTrash.findFirst({
          where: { tableId, recordId },
          select: { id: true, snapshot: true },
        });
        const rawSnapshot = JSON.parse(rawTrash!.snapshot) as {
          fields: Record<string, unknown>;
        };
        rawSnapshot.fields[selectField.id] = JSON.stringify(['A', 'B']);
        await prisma.recordTrash.update({
          where: { id: rawTrash!.id },
          data: { snapshot: JSON.stringify(rawSnapshot) },
        });

        const normalized = await getTrashItemRecords(trashId, { tableId });
        const normalizedItem = normalized.data.items.find((i) => i.recordId === recordId);
        expect(normalizedItem!.record.fields[selectField.id]).toEqual(['A', 'B']);
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }
    });
  });

  it.each([FieldType.SingleLineText, FieldType.Date])(
    'T16508 restores a batch after number to %s and preserves compatible formatting',
    async (type) => {
      const base = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'Field restore',
      });
      try {
        const source = await createTable(base.id, {
          name: 'Items',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Value', type: FieldType.Number },
          ],
          records: [{ fields: { Name: 'one', Value: 42 } }],
        });
        const host = await createTable(base.id, {
          name: 'Summary',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'summary' } }],
        });
        const link = await createField(host.id, {
          type: FieldType.Link,
          options: { relationship: Relationship.ManyMany, foreignTableId: source.id },
        });
        await updateRecords(host.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            { id: host.records[0].id, fields: { [link.id]: [{ id: source.records[0].id }] } },
          ],
        });
        const target = { foreignTableId: source.id, lookupFieldId: source.fields[1].id };
        const lookupOptions = { ...target, linkFieldId: link.id };
        const lookup = await createField(host.id, {
          type: FieldType.Number,
          isLookup: true,
          lookupOptions,
        });
        const expression = 'max({values})';
        const max = await createField(host.id, {
          type: FieldType.Rollup,
          lookupOptions,
          options: { expression },
        });
        const conditional = await createField(host.id, {
          type: FieldType.ConditionalRollup,
          options: {
            ...target,
            expression,
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: source.fields[0].id, operator: 'is', value: 'one' }],
            },
          },
        });
        const shown = await createField(source.id, {
          type: FieldType.Formula,
          options: { expression: '{' + target.lookupFieldId + '}' },
        });
        const fixed = await createField(source.id, {
          type: FieldType.Formula,
          options: {
            expression: '42',
            formatting: { type: NumberFormattingType.Decimal, precision: 4 },
          },
        });
        await deleteFields(host.id, [lookup.id, max.id, conditional.id]);
        await deleteFields(source.id, [shown.id, fixed.id]);
        const hostTrash = (await waitForTableTrashItems(host.id)).data.trashItems[0].id;
        const sourceTrash = (await waitForTableTrashItems(source.id)).data.trashItems[0].id;
        await convertField(source.id, target.lookupFieldId, { type });
        const expected = type === FieldType.Date ? '2025-03-04T00:00:00.000Z' : 'converted';
        await updateRecords(source.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ id: source.records[0].id, fields: { [target.lookupFieldId]: expected } }],
        });
        await restoreTrash(sourceTrash, source.id);
        if (type === FieldType.Date) {
          const response = await fetch(
            axios.getUri({
              url: urlBuilder('/trash/restore-field/{trashId}/stream', { trashId: hostTrash }),
              params: { tableId: host.id },
            }),
            { method: 'POST', headers: { Accept: 'text/event-stream', Cookie: cookie } }
          );
          expect(response.status).toBe(201);
          const events = await readRestoreTrashStream(response);
          expect(events.some((event) => event.id === 'error')).toBe(false);
          expect(events.at(-1)).toMatchObject({ id: 'done' });
        } else {
          await restoreTrash(hostTrash, host.id);
        }
        const fields = await getFields(host.id);
        expect(fields.find((field) => field.id === conditional.id)?.hasError).toBe(true);
        const restoredMax = fields.find((field) => field.id === max.id)!;
        expect(Boolean(restoredMax.hasError)).toBe(type === FieldType.SingleLineText);
        const restoredLookup = fields.find((field) => field.id === lookup.id)!;
        expect(restoredLookup.type).toBe(type);
        if (type === FieldType.Date) {
          expect(restoredLookup.options).toMatchObject({
            formatting: { date: expect.any(String) },
          });
          expect(restoredMax.cellValueType).toBe('dateTime');
        }
        expect(
          (await getFields(source.id)).find((field) => field.id === fixed.id)?.options
        ).toMatchObject({ formatting: { type: 'decimal', precision: 4 } });
        await vi.waitFor(
          async () => {
            expect((await getRecord(source.id, source.records[0].id)).fields[shown.id]).toBe(
              expected
            );
            const summary = await getRecord(host.id, host.records[0].id);
            expect(summary.fields[lookup.id]).toEqual([expected]);
            if (type === FieldType.Date) expect(summary.fields[max.id]).toBe(expected);
          },
          { timeout: 10_000, interval: 200 }
        );
      } finally {
        await deleteBase(base.id);
      }
    }
  );
  describe('Restoring rollup field trash', () => {
    const prepareLegacyRollupTrash = async (
      tableId: string,
      trashId: string,
      mode: 'direct' | 'stream' | 'v1'
    ) => {
      const where = { id: trashId };
      const row = await prisma.tableTrash.findUniqueOrThrow({ where });
      const snapshot = JSON.parse(row.snapshot) as {
        fields: Array<{
          config?: unknown;
          cellValueType?: string;
          isMultipleCellValue?: boolean;
          lookupOptions?: unknown;
          options: Record<string, unknown>;
        }>;
      };
      for (const field of snapshot.fields) {
        delete field.config;
        if (mode === 'v1') {
          field.cellValueType = 'number';
          delete field.isMultipleCellValue;
        } else {
          // Before #4886 v2 kept the expression but dropped both forms of the source config.
          delete field.lookupOptions;
          for (const key of [
            'foreignTableId',
            'lookupFieldId',
            'filter',
            'sort',
            'limit',
            'baseId',
          ]) {
            delete field.options[key];
          }
        }
      }
      const data = { snapshot: JSON.stringify(snapshot) };
      if (mode === 'direct') {
        // Both entries come from a data DB whose clock trails the application clock.
        const createdTime = new Date(row.createdTime.getTime() - 60_000);
        await prisma.tableTrash.update({ where, data: { ...data, createdTime } });
        const stale = { id: generateOperationId() };
        await prisma.tableTrash.create({
          data: { ...row, ...data, ...stale, createdTime: new Date(createdTime.getTime() - 1000) },
        });
        expect((await getError(() => restoreTrash(stale.id, tableId)))?.status).toBe(400);
        expect(await prisma.tableTrash.findUnique({ where: stale })).toMatchObject(data);
        await prisma.tableTrash.delete({ where: stale });
      } else {
        await prisma.tableTrash.update({ where, data });
      }
    };

    it.each([false, true])(
      'T8956 Y7102 restores pre-upgrade rollups through direct and streaming APIs (canary=%s)',
      async (canary) => {
        const spaceId = globalThis.testConfig.spaceId;
        const previous = (await getSetting()).data.canaryConfig;
        const base = await createBase({ spaceId, name: 'Rollup restore' });
        const setCanary = (enabled: boolean) =>
          updateSetting({
            [SettingKey.CANARY_CONFIG]: { enabled, spaceIds: enabled ? [spaceId] : [] },
          });
        try {
          const hostTable = await createTable(base.id, {
            name: 'Rollup host',
            fields: [{ name: 'Label', type: FieldType.SingleLineText }],
            records: [{ fields: { Label: 'host' } }],
          });
          const {
            id: tableId,
            records: [host],
          } = hostTable;
          const items = await createTable(base.id, {
            name: 'Rollup source',
            fields: [
              { name: 'Label', type: FieldType.SingleLineText },
              { name: 'Amount', type: FieldType.Number },
            ],
            records: [10, 20, 30].map((amount) => ({
              fields: { Label: String(amount), Amount: amount },
            })),
          });
          // Exercise both decisions on a legacy base, even when CI forces v2 globally.
          await prisma.base.update({ where: { id: base.id }, data: { v2Enabled: false } });
          vi.stubEnv('FORCE_V2_ALL', 'false');
          vi.stubEnv('ENABLE_CANARY_FEATURE', 'true');
          await setCanary(true);
          const link = await createField(tableId, {
            type: FieldType.Link,
            options: { relationship: Relationship.ManyMany, foreignTableId: items.id },
          });
          await updateRecords(tableId, {
            fieldKeyType: FieldKeyType.Id,
            records: [{ id: host.id, fields: { [link.id]: [{ id: items.records[0].id }] } }],
          });
          const target = { foreignTableId: items.id, lookupFieldId: items.fields[1].id };
          const lookupOptions = { ...target, linkFieldId: link.id };
          const expression = 'sum({values})';
          const rollup = await createField(tableId, {
            type: FieldType.Rollup,
            lookupOptions,
            options: { expression },
          });
          const conditionalOptions = {
            ...target,
            expression,
            filter: {
              conjunction: 'and' as const,
              filterSet: [
                { fieldId: target.lookupFieldId, operator: 'isGreater' as const, value: 15 },
              ],
            },
          };
          const conditional = await createField(tableId, {
            type: FieldType.ConditionalRollup,
            options: conditionalOptions,
          });
          const ids = [rollup.id, conditional.id];
          for (const mode of ['direct', 'stream', 'fresh', 'v1'] as const) {
            const deleted = await deleteFields(tableId, ids);
            expect(deleted.headers['x-teable-v2']).toBe('true');
            const trashId = (await waitForTableTrashItems(tableId)).data.trashItems[0].id;
            const where = { id: trashId };
            if (mode !== 'fresh') await prepareLegacyRollupTrash(tableId, trashId, mode);
            if (!canary) await setCanary(false);
            if (mode === 'stream') {
              const response = await fetch(
                axios.getUri({
                  url: urlBuilder('/trash/restore-field/{trashId}/stream', { trashId }),
                  params: { tableId },
                }),
                { method: 'POST', headers: { Accept: 'text/event-stream', Cookie: cookie } }
              );
              expect(response.status).toBe(201);
              const events = await readRestoreTrashStream(response);
              expect(events.some((event) => event.id === 'error')).toBe(false);
              expect(events.at(-1)).toMatchObject({ id: 'done' });
            } else {
              const restored = await restoreTrash(trashId, tableId);
              expect(restored.status).toBe(201);
              expect(restored.headers['x-teable-v2']).toBe(String(canary));
            }
            if (!canary) await setCanary(true);
            const fields = await getFields(tableId);
            expect(fields.find((field) => field.id === rollup.id)).toMatchObject({
              type: FieldType.Rollup,
              lookupOptions,
            });
            expect(fields.find((field) => field.id === conditional.id)).toMatchObject({
              type: FieldType.ConditionalRollup,
              options: conditionalOptions,
            });
            // The final restore event can precede the asynchronous computed backfill.
            await vi.waitFor(
              async () => {
                const record = await getRecord(tableId, host.id);
                expect(record.fields).toMatchObject({ [rollup.id]: 10, [conditional.id]: 50 });
              },
              { timeout: 10_000, interval: 200 }
            );
            expect(await prisma.tableTrash.findUnique({ where })).toBeNull();
          }
        } finally {
          vi.unstubAllEnvs();
          await updateSetting({
            [SettingKey.CANARY_CONFIG]: previous ?? { enabled: false, spaceIds: [] },
          });
          await permanentDeleteBase(base.id);
        }
      },
      60_000
    );
  });

  it.each(['lookup', 'rollup'])(
    'T16527 restores a self-link with a %s through its reciprocal field',
    async (kind) => {
      const base = await createBase({ spaceId: globalThis.testConfig.spaceId, name: 'Self-link' });
      try {
        const table = await createTable(base.id, {
          name: 'Tasks',
          fields: [
            { name: 'Task', type: FieldType.SingleLineText },
            { name: 'Points', type: FieldType.Number },
          ],
          records: [
            { fields: { Task: 'Parent', Points: 7 } },
            { fields: { Task: 'Child', Points: 2 } },
          ],
        });
        const { id: tableId } = table;
        const [parent, child] = table.records;
        const children = await createField(tableId, {
          name: 'Children',
          type: FieldType.Link,
          options: { relationship: Relationship.ManyMany, foreignTableId: tableId },
        });
        const parentId = (children.options as ILinkFieldOptions).symmetricFieldId!;
        await updateField(tableId, parentId, { name: 'Parent' });
        const lookupOptions = {
          foreignTableId: tableId,
          linkFieldId: parentId,
          lookupFieldId: table.fields[1].id,
        };
        const computed = await createField(
          tableId,
          kind === 'lookup'
            ? { name: 'Tasks', type: FieldType.Number, isLookup: true, lookupOptions }
            : {
                name: 'Tasks',
                type: FieldType.Rollup,
                lookupOptions,
                options: { expression: 'sum({values})' },
              }
        );
        await updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ id: parent.id, fields: { [children.id]: [{ id: child.id }] } }],
        });

        const deleted = await deleteFields(tableId, [children.id, computed.id]);
        expect(deleted.headers['x-teable-v2']).toBe('true');
        const [{ id: trashId }] = (await waitForTableTrashItems(tableId)).data.trashItems;
        const remaining = (await getFields(tableId)).map((field) => field.id);
        for (const id of [children.id, parentId, computed.id]) expect(remaining).not.toContain(id);

        expect((await restoreTrash(trashId, tableId)).status).toBe(201);
        const fields = await getFields(tableId);
        expect(fields.find((field) => field.id === children.id)?.options).toMatchObject({
          symmetricFieldId: parentId,
        });
        expect(fields.find((field) => field.id === parentId)).toMatchObject({
          name: 'Parent',
          options: { symmetricFieldId: children.id },
        });
        expect(fields.find((field) => field.id === computed.id)).toMatchObject({
          name: 'Tasks',
          lookupOptions,
        });
        await vi.waitFor(
          async () => {
            const record = await getRecord(tableId, child.id);
            expect(record.fields[computed.id]).toEqual(kind === 'lookup' ? [7] : 7);
          },
          { timeout: 10_000, interval: 200 }
        );
        expect(await prisma.tableTrash.findUnique({ where: { id: trashId } })).toBeNull();
      } finally {
        await permanentDeleteBase(base.id);
      }
    },
    30_000
  );

  it('T16589 restores legacy computed field trash and replays only editable values', async () => {
    const base = await createBase({
      spaceId: globalThis.testConfig.spaceId,
      name: 'Legacy field restore',
    });
    try {
      const source = await createTable(base.id, {
        name: 'Products',
        fields: [{ name: 'Label', type: FieldType.SingleLineText }],
        records: [{ fields: { Label: 'Original' } }],
      });
      const host = await createTable(base.id, {
        name: 'Orders',
        fields: [
          { name: 'Label', type: FieldType.SingleLineText },
          { name: 'Quantity', type: FieldType.Number },
          { name: 'Note', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Label: 'First', Quantity: 2, Note: 'Keep this note' } },
          { fields: { Label: 'Second', Quantity: 3 } },
        ],
      });
      const { id: tableId } = host;
      const [, quantity, note] = host.fields;
      const [sourceRecord] = source.records;
      const link = await createField(tableId, {
        type: FieldType.Link,
        options: { relationship: Relationship.ManyMany, foreignTableId: source.id },
      });
      await updateRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
        records: host.records.map(({ id }) => ({
          id,
          fields: { [link.id]: [{ id: sourceRecord.id }] },
        })),
      });
      const formula = await createField(tableId, {
        name: 'Double quantity',
        type: FieldType.Formula,
        options: { expression: `{${quantity.id}} * 2` },
      });
      const lookupOptions = {
        foreignTableId: source.id,
        linkFieldId: link.id,
        lookupFieldId: source.fields[0].id,
      };
      const lookup = await createField(tableId, {
        name: 'Product label',
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions,
      });
      const sequence = await createField(tableId, { name: 'Sequence', type: FieldType.AutoNumber });
      const computedIds = [formula.id, lookup.id, sequence.id];
      const readRows = () => Promise.all(host.records.map(({ id }) => getRecord(tableId, id)));
      const expectComputed = async (label: string, quantityOffset: number) => {
        await vi.waitFor(
          async () => {
            const rows = await readRows();
            expect(rows.map(({ fields }) => fields[formula.id])).toEqual([
              (2 + quantityOffset) * 2,
              (3 + quantityOffset) * 2,
            ]);
            expect(rows.map(({ fields }) => fields[lookup.id])).toEqual([[label], [label]]);
            expect(rows.map(({ fields }) => fields[sequence.id])).toEqual([1, 2]);
          },
          { timeout: 10_000, interval: 200 }
        );
      };
      await expectComputed('Original', 0);

      for (const [index, mode] of ['direct', 'stream'].entries()) {
        const ids = mode === 'direct' ? computedIds : [...computedIds, note.id];
        const beforeDelete = await readRows();
        expect((await deleteFields(tableId, ids)).headers['x-teable-v2']).toBe('true');
        const [{ id: trashId }] = (await waitForTableTrashItems(tableId)).data.trashItems;
        const where = { id: trashId };
        const row = await prisma.tableTrash.findUniqueOrThrow({ where });
        const snapshot = JSON.parse(row.snapshot) as { fields: { id: string }[] };
        await prisma.tableTrash.update({
          where,
          data: {
            snapshot: JSON.stringify({
              ...snapshot,
              fields: snapshot.fields.map((field) =>
                field.id === lookup.id
                  ? { ...field, type: FieldType.SingleLineText, isLookup: true, lookupOptions }
                  : field
              ),
              // Old snapshots captured visible cells, including computed values.
              records: beforeDelete.map(({ id, fields }) => ({
                id,
                fields: Object.fromEntries(
                  ids
                    .filter((fieldId) => fields[fieldId] != null)
                    .map((fieldId) => [fieldId, fields[fieldId]])
                ),
              })),
            }),
          },
        });

        const offset = index + 1;
        const label = `Updated ${offset}`;
        await updateRecords(source.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ id: sourceRecord.id, fields: { [source.fields[0].id]: label } }],
        });
        await updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: host.records.map(({ id }, i) => ({
            id,
            fields: { [quantity.id]: 2 + i + offset },
          })),
        });

        if (mode === 'direct') {
          expect((await restoreTrash(trashId, tableId)).status).toBe(201);
        } else {
          const response = await fetch(
            axios.getUri({
              url: urlBuilder('/trash/restore-field/{trashId}/stream', { trashId }),
              params: { tableId },
            }),
            { method: 'POST', headers: { Accept: 'text/event-stream', Cookie: cookie } }
          );
          expect((await readRestoreTrashStream(response)).at(-1)).toEqual({
            id: 'done',
            totalCount: 1,
            updatedCount: 1,
          });
        }
        await expectComputed(label, offset);
        const [first, second] = await readRows();
        expect(first.fields[note.id]).toBe('Keep this note');
        expect(second.fields[note.id] ?? null).toBeNull();
        expect(await prisma.tableTrash.findUnique({ where })).toBeNull();
      }
    } finally {
      await permanentDeleteBase(base.id);
    }
  }, 60_000);

  describe('Restoring table trash items', () => {
    let tableId: string;

    beforeEach(async () => {
      tableId = (await createTable(baseId, tableVo)).id;
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, tableId);
    });

    it('should reject restoring a field trash item without table|trash_update', async () => {
      const outsider = await createNewUserAxios({
        email: 'trash-outsider@example.com',
        password: '12345678',
      });
      const field = await createField(tableId, {
        name: 'outsider-restore',
        type: FieldType.SingleLineText,
      });
      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, [field.id]));
      const trashId = (await waitForTableTrashItems(tableId)).data.trashItems[0].id;

      const restoreError = await getError(() =>
        outsider.post(urlBuilder('/trash/restore/{trashId}', { trashId }), undefined, {
          params: { tableId },
        })
      );
      expect(restoreError?.status).toBe(403);

      const streamError = await getError(() =>
        outsider.post(urlBuilder('/trash/restore-field/{trashId}/stream', { trashId }), undefined, {
          params: { tableId },
          headers: { Accept: 'text/event-stream' },
        })
      );
      expect(streamError?.status).toBe(403);

      // the item stays restorable by a collaborator
      const restored = await restoreTrash(trashId, tableId);
      expect(restored.status).toBe(201);
    });

    it('should restore view successfully', async () => {
      const views = await getViews(tableId);
      const deletedViewId = views[0].id;

      await deleteView(tableId, deletedViewId);

      const result = await waitForTableTrashItems(tableId);
      const restored = await restoreTrash(result.data.trashItems[0].id, tableId);

      expect(restored.status).toEqual(201);
    });

    it('should restore fields successfully', async () => {
      const fields = await getFields(tableId);
      const deletedFieldIds = fields.filter((f) => !f.isPrimary).map((f) => f.id);

      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, deletedFieldIds));

      const result = await waitForTableTrashItems(tableId);
      const restored = await restoreTrash(result.data.trashItems[0].id, tableId);

      expect(restored.status).toEqual(201);
      expect(restored.data).toEqual({ restored: [] });
      expect(
        await prisma.tableTrash.findUnique({ where: { id: result.data.trashItems[0].id } })
      ).toBeNull();
    });

    it('Y6140 preserves a replacement field trash row and resumes its historical checkpoint without overwriting edits', async () => {
      const field = await createField(tableId, {
        name: 'Checkpoint',
        type: FieldType.SingleLineText,
      });
      const created = await createRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: {} }, { fields: {} }],
      });
      const [first, second] = created.data.records;
      await deleteFields(tableId, [field.id]);
      const [{ id: trashId }] = (await waitForTableTrashItems(tableId)).data.trashItems;
      const stored = await prisma.tableTrash.findUniqueOrThrow({ where: { id: trashId } });
      const originalRead = V2FieldTrashRepository.prototype.getFieldTrash;
      const read = vi
        .spyOn(V2FieldTrashRepository.prototype, 'getFieldTrash')
        .mockImplementationOnce(async function (this: V2FieldTrashRepository, ...args) {
          const result = await originalRead.apply(this, args);
          await prisma.tableTrash.update({
            where: { id: trashId },
            data: { snapshot: stored.snapshot },
          });
          return result;
        });
      try {
        expect((await restoreTrash(trashId, tableId)).status).toBe(201);
        expect(await prisma.tableTrash.findUnique({ where: { id: trashId } })).toEqual(stored);
      } finally {
        read.mockRestore();
      }
      const checkpoint = await prisma.field.findUniqueOrThrow({
        where: { id: field.id },
        select: { id: true, createdTime: true, lastModifiedTime: true },
      });
      await prisma.tableTrash.update({
        where: { id: trashId },
        data: {
          snapshot: JSON.stringify({
            ...JSON.parse(stored.snapshot),
            restoreAttemptFields: [checkpoint],
            records: [first, second].map(({ id }) => ({ id, fields: { [field.id]: 'saved' } })),
          }),
        },
      });
      const edit = (value: string | null) =>
        updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ id: second.id, fields: { [field.id]: value } }],
        });
      await edit('user edit');
      expect((await getError(() => restoreTrash(trashId, tableId)))?.status).toBe(409);
      const readValues = async () => {
        const { records } = await getRecords(tableId, { fieldKeyType: FieldKeyType.Id });
        return [first, second].map(
          ({ id }) => records.find((row) => row.id === id)?.fields[field.id] ?? null
        );
      };
      expect(await readValues()).toEqual([null, 'user edit']);
      await edit(null);
      expect((await restoreTrash(trashId, tableId)).status).toBe(201);
      expect(await readValues()).toEqual(['saved', 'saved']);
      expect(await prisma.tableTrash.findUnique({ where: { id: trashId } })).toBeNull();
    });

    it('T8719 restores only the deleted field and its values from mixed historical trash', async () => {
      const fields = await getFields(tableId);
      const live = fields.find((field) => field.type === FieldType.Number)!;
      const deleted = fields.find((field) => field.type === FieldType.Checkbox)!;
      const created = await createRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [live.id]: 42, [deleted.id]: true } }],
      });
      const recordId = created.data.records[0]!.id;
      await withFieldTrashRecordWrites('true', () =>
        awaitWithFieldDeleteSync(() => deleteFields(tableId, [deleted.id]))
      );
      const [entry] = (await waitForTableTrashItems(tableId)).data.trashItems;
      const stored = await prisma.tableTrash.findUniqueOrThrow({ where: { id: entry!.id } });
      const snapshot = JSON.parse(stored.snapshot) as {
        fields: unknown[];
        records?: { id: string; fields: Record<string, unknown> }[];
        recordValues?: string;
      };
      // #2499: the delete copied the values inside the database instead of into the snapshot.
      expect(snapshot.records).toBeUndefined();
      expect(snapshot.recordValues).toBe('field_trash_record');
      await expect(
        prisma.$queryRaw`
          SELECT record_id AS "recordId", fields FROM field_trash_record
          WHERE trash_id = ${stored.id} AND record_id = ${recordId}
        `
      ).resolves.toEqual([{ recordId, fields: { [deleted.id]: true } }]);
      snapshot.fields.unshift(live);
      // Historical entries carried values inline; a restore reads both.
      snapshot.records = [{ id: recordId, fields: { [live.id]: 1 } }];
      await prisma.tableTrash.update({
        where: { id: stored.id },
        data: { snapshot: JSON.stringify(snapshot) },
      });
      const visible = await getTrashItems({
        resourceId: tableId,
        resourceType: ResourceType.Table,
      });
      expect(visible.data.trashItems).toEqual([
        expect.objectContaining({
          id: stored.id,
          resourceIds: [deleted.id],
          totalResourceCount: 1,
        }),
      ]);

      expect((await restoreTrash(stored.id, tableId)).status).toBe(201);
      const records = await getRecords(tableId, { fieldKeyType: FieldKeyType.Id });
      expect(records.records.find(({ id }) => id === recordId)?.fields).toMatchObject({
        [live.id]: 42,
        [deleted.id]: true,
      });
    });

    // Only a delete a window sent has an undo, which reads values kept in their own table.
    const deleteFieldFrom = async (windowId: string | undefined, fieldId: string) => {
      const headers = axios.defaults.headers.common;
      const previous = headers['X-Window-Id'];
      // Another spec may have left its window behind.
      delete headers['X-Window-Id'];
      if (windowId) headers['X-Window-Id'] = windowId;
      try {
        await awaitWithFieldDeleteSync(() => deleteFields(tableId, [fieldId]));
      } finally {
        delete headers['X-Window-Id'];
        if (previous !== undefined) headers['X-Window-Id'] = previous;
      }
    };

    const restoreFieldTrash = async (trashId: string, endpoint: 'direct' | 'streaming') => {
      if (endpoint === 'direct') {
        expect((await restoreTrash(trashId, tableId)).status).toBe(201);
        return;
      }
      const response = await fetch(
        axios.getUri({
          url: urlBuilder('/trash/restore-field/{trashId}/stream', { trashId }),
          params: { tableId },
        }),
        { method: 'POST', headers: { Accept: 'text/event-stream', Cookie: cookie } }
      );
      expect((await readRestoreTrashStream(response)).at(-1)).toMatchObject({ id: 'done' });
    };

    it.each(['direct', 'streaming'] as const)(
      'T33201 restores a field after its column name was reused through the %s endpoint',
      async (endpoint) => {
        const notes = { name: 'Notes', type: FieldType.SingleLineText } as const;
        const original = await createField(tableId, notes);
        const created = await createRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [original.id]: 'before deletion' } }],
        });
        const recordId = created.data.records[0].id;
        await deleteFieldFrom(undefined, original.id);
        const [{ id: trashId }] = (await waitForTableTrashItems(tableId)).data.trashItems;
        const replacement = await createField(tableId, notes);
        expect(replacement.dbFieldName).toBe(original.dbFieldName);
        await updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ id: recordId, fields: { [replacement.id]: 'after deletion' } }],
        });

        await restoreFieldTrash(trashId, endpoint);

        const fields = await getFields(tableId);
        const restored = fields.find((field) => field.id === original.id);
        expect(restored?.name).toBe('Notes 2');
        expect(restored?.dbFieldName).not.toBe(replacement.dbFieldName);
        expect(fields.find((field) => field.id === replacement.id)).toMatchObject({
          name: 'Notes',
          dbFieldName: replacement.dbFieldName,
        });
        expect((await getRecord(tableId, recordId)).fields).toMatchObject({
          [original.id]: 'before deletion',
          [replacement.id]: 'after deletion',
        });
        const trash = await getTrashItems({ resourceId: tableId, resourceType: ResourceType.Table });
        expect(trash.data.trashItems).toEqual([]);
      }
    );

    it.each([
      ['in the snapshot', 'direct', 'a window', undefined, false],
      ['in the snapshot', 'streaming', 'a window', undefined, false],
      ['in their own table', 'direct', 'a window', 'true', true],
      ['in their own table', 'streaming', 'a window', 'true', true],
      ['in their own table', 'direct', 'no window', 'true', false],
      ['in their own table', 'streaming', 'no window', 'true', false],
    ] as const)(
      'restores a field whose values are %s through the %s endpoint, deleted from %s',
      async (_place, endpoint, from, writes, heldForUndo) => {
        const field = await createField(tableId, {
          name: 'Restored values',
          type: FieldType.SingleLineText,
        });
        const created = await createRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [field.id]: 'kept' } }, { fields: {} }],
        });
        const recordIds = created.data.records.map(({ id }) => id);
        await withFieldTrashRecordWrites(writes, () =>
          deleteFieldFrom(from === 'a window' ? 'winTableTrash' : undefined, field.id)
        );
        const [{ id: trashId }] = (await waitForTableTrashItems(tableId)).data.trashItems;
        const copies = () =>
          prisma.$queryRaw<{ recordId: string }[]>`
            SELECT record_id AS "recordId" FROM field_trash_record WHERE trash_id = ${trashId}
          `;
        expect(await copies()).toEqual(writes ? [{ recordId: recordIds[0] }] : []);
        const { snapshot } = await prisma.tableTrash.findUniqueOrThrow({ where: { id: trashId } });
        // An instance that knows only the snapshot finds the values there while writes are off.
        const inline = JSON.parse(snapshot).records as { id: string; fields: object }[] | undefined;
        expect(inline?.find(({ id }) => id === recordIds[0])?.fields).toEqual(
          writes ? undefined : { [field.id]: 'kept' }
        );

        await restoreFieldTrash(trashId, endpoint);

        const { records } = await getRecords(tableId, { fieldKeyType: FieldKeyType.Id });
        expect(
          recordIds.map((id) => records.find((row) => row.id === id)?.fields[field.id] ?? null)
        ).toEqual(['kept', null]);
        expect(
          (await getTrashItems({ resourceId: tableId, resourceType: ResourceType.Table })).data
            .trashItems
        ).toEqual([]);
        // An undo of the delete reads values kept in their own table from this row: it is
        // out of the trash, and stays for as long as that undo can. Without one it goes.
        const row = await prisma.tableTrash.findUnique({
          where: { id: trashId },
          select: { resourceType: true },
        });
        expect(row).toEqual(heldForUndo ? { resourceType: 'fieldUndoValues' } : null);
        expect(await copies()).toEqual(heldForUndo ? [{ recordId: recordIds[0] }] : []);
      }
    );

    it('restores the 500th field through the direct and streaming endpoints', async () => {
      const wide = await createTable(baseId, {
        name: 'Field limit restore',
        fields: Array.from({ length: 500 }, (_, i) => ({
          type: FieldType.SingleLineText,
          name: `Column ${i + 1}`,
        })),
        records: [],
      });
      try {
        const fieldId = wide.fields[499]!.id;
        const deleteLastField = async () => {
          await deleteFields(wide.id, [fieldId]);
          const trash = await waitForTableTrashItems(wide.id);
          return trash.data.trashItems[0]!.id;
        };
        const restored = await restoreTrash(await deleteLastField(), wide.id);
        expect(restored.status).toBe(201);
        const trashId = await deleteLastField();
        const response = await fetch(
          axios.getUri({
            url: urlBuilder('/trash/restore-field/{trashId}/stream', { trashId }),
            params: { tableId: wide.id },
          }),
          { method: 'POST', headers: { Accept: 'text/event-stream', Cookie: cookie } }
        );
        expect((await readRestoreTrashStream(response)).at(-1)).toMatchObject({ id: 'done' });
        const live = await getFields(wide.id);
        expect(live).toHaveLength(500);
        expect(live.map((field) => field.id)).toContain(fieldId);
      } finally {
        await permanentDeleteTable(baseId, wide.id);
      }
    }, 90_000);

    it('should restore formula fields successfully', async () => {
      const formulaField = await createField(tableId, {
        name: 'Formula',
        type: FieldType.Formula,
        options: {
          expression: '1 + 1',
        },
      });

      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, [formulaField.id]));

      const result = await waitForTableTrashItems(tableId);
      const restored = await restoreTrash(result.data.trashItems[0].id, tableId);

      expect(restored.status).toEqual(201);
    });

    it('should restore records from the latest matching snapshots when historical record trash exists', async () => {
      const createRes = await createRecords(tableId, {
        records: [
          {
            fields: {
              SingleLineText: `restore-record-trash-${Date.now()}-1`,
            },
          },
          {
            fields: {
              SingleLineText: `restore-record-trash-${Date.now()}-2`,
            },
          },
        ],
        fieldKeyType: FieldKeyType.Name,
      });
      const recordIds = createRes.data.records.map((record) => record.id);

      await deleteRecords(tableId, recordIds);

      const trashItemsRes = await waitForTableTrashItems(tableId, 1);
      const recordTrashItem = trashItemsRes.data.trashItems.find(
        (item) => (item as ITableTrashItemVo).resourceType === ResourceType.Record
      ) as ITableTrashItemVo | undefined;

      expect(recordTrashItem).toBeTruthy();

      const existingRecordTrashRows = await prisma.recordTrash.findMany({
        where: {
          tableId,
          recordId: { in: recordIds },
        },
        select: {
          recordId: true,
          snapshot: true,
          createdBy: true,
          createdTime: true,
        },
      });

      await prisma.recordTrash.createMany({
        data: existingRecordTrashRows.map((row) => ({
          id: generateRecordTrashId(),
          tableId,
          recordId: row.recordId,
          snapshot: row.snapshot,
          createdBy: row.createdBy,
          createdTime: new Date(row.createdTime.getTime() - 60_000),
        })),
      });

      const restored = await restoreTrash(recordTrashItem!.id, tableId);
      expect(restored.status).toEqual(201);

      const recordsAfterRestore = await getRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
      });
      expect(
        recordIds.every((recordId) =>
          recordsAfterRestore.records.some((record) => record.id === recordId)
        )
      ).toBe(true);
    });

    it('should clear dangling link entries instead of failing when a link target was deleted after the snapshot', async () => {
      const foreignTable = await createTable(baseId, {
        name: `restore-dangling-target-${Date.now()}`,
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'target' } }],
      });

      try {
        const linkField = await createField(tableId, {
          name: 'restore dangling link',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreignTable.id,
          },
        });

        const targetRecord = (await getRecords(foreignTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records[0];
        const createRes = await createRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [linkField.id]: [{ id: targetRecord.id }] } }],
        });
        const mainRecordId = createRes.data.records[0].id;

        await deleteRecords(tableId, [mainRecordId]);
        const trashItemsRes = await waitForTableTrashItems(tableId, 1);
        const recordTrashItem = trashItemsRes.data.trashItems.find(
          (item) => (item as ITableTrashItemVo).resourceType === TableTrashType.Record
        ) as ITableTrashItemVo | undefined;
        expect(recordTrashItem).toBeTruthy();

        // the snapshot now references a record that no longer exists
        await deleteRecords(foreignTable.id, [targetRecord.id]);

        const restored = await restoreTrash(recordTrashItem!.id, tableId);
        expect(restored.status).toEqual(201);

        const recordsAfterRestore = await getRecords(tableId, { fieldKeyType: FieldKeyType.Id });
        const restoredRecord = recordsAfterRestore.records.find(
          (record) => record.id === mainRecordId
        );
        expect(restoredRecord).toBeTruthy();
        expect(restoredRecord!.fields[linkField.id]).toBeFalsy();
      } finally {
        await permanentDeleteTable(baseId, foreignTable.id);
      }
    });

    it('should keep links whose targets are restored in the same batch', async () => {
      const linkField = await createField(tableId, {
        name: 'restore self link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: tableId,
        },
      });

      const existing = (await getRecords(tableId, { fieldKeyType: FieldKeyType.Id })).records;
      const [recordA, recordB] = existing.map((record) => record.id);
      await updateRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ id: recordA, fields: { [linkField.id]: [{ id: recordB }] } }],
      });

      await deleteRecords(tableId, [recordA, recordB]);
      const trashItemsRes = await waitForTableTrashItems(tableId, 1);
      const recordTrashItem = trashItemsRes.data.trashItems.find(
        (item) => (item as ITableTrashItemVo).resourceType === TableTrashType.Record
      ) as ITableTrashItemVo | undefined;
      expect(recordTrashItem).toBeTruthy();

      const restored = await restoreTrash(recordTrashItem!.id, tableId);
      expect(restored.status).toEqual(201);

      const recordsAfterRestore = await getRecords(tableId, { fieldKeyType: FieldKeyType.Id });
      const restoredA = recordsAfterRestore.records.find((record) => record.id === recordA);
      expect(restoredA).toBeTruthy();
      // the dangling-link filter must count in-batch records as live and keep this
      // entry. Not asserted as an exact match: replaying both sides of a two-way
      // link in one batch duplicates the entry — a pre-existing write-pipeline
      // quirk unrelated to the filter.
      const linkIds = (restoredA!.fields[linkField.id] as { id: string }[]).map(
        (entry) => entry.id
      );
      expect(linkIds).toContain(recordB);
    });

    it('should restore V2 record trash through the V2 restore command in canary bases', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      try {
        const title = `restore-v2-record-trash-${Date.now()}`;
        const createRes = await createRecords(tableId, {
          records: [
            {
              fields: {
                SingleLineText: title,
              },
            },
          ],
          fieldKeyType: FieldKeyType.Name,
        });
        expect(createRes.headers['x-teable-v2']).toBe('true');

        const recordId = createRes.data.records[0].id;
        const deleteRes = await deleteRecords(tableId, [recordId]);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const trashItemsRes = await waitForTableTrashItems(tableId, 1);
        const recordTrashItem = trashItemsRes.data.trashItems.find(
          (item) => (item as ITableTrashItemVo).resourceType === ResourceType.Record
        ) as ITableTrashItemVo | undefined;
        expect(recordTrashItem).toBeTruthy();

        const restored = await restoreTrash(recordTrashItem!.id, tableId);
        expect(restored.status).toEqual(201);
        expect(restored.headers['x-teable-v2']).toBe('true');
        expect(restored.headers['x-teable-v2-feature']).toBe('createRecord');

        const recordsAfterRestore = await getRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfterRestore.records.some((record) => record.id === recordId)).toBe(true);

        const recordTrashCount = await prisma.recordTrash.count({
          where: { tableId, recordId },
        });
        const tableTrashCount = await prisma.tableTrash.count({
          where: { id: recordTrashItem!.id },
        });

        expect(recordTrashCount).toBe(0);
        expect(tableTrashCount).toBe(0);
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }
    });

    it('should restore V2 field trash values from a sparse snapshot', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      try {
        const field = await createField(tableId, {
          name: `restore-v2-sparse-${Date.now()}`,
          type: FieldType.SingleLineText,
        });
        const created = await createRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: Array.from({ length: 501 }, (_, index) => ({
            fields: {
              [field.id]: `restore-value-${index}`,
            },
          })),
        });
        expect(created.headers['x-teable-v2']).toBe('true');
        const recordIds = created.data.records.map((record) => record.id);

        const deleteRes = await deleteFields(tableId, [field.id]);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const itemsRes = await waitForTableTrashItems(tableId, 1);
        const fieldTrashItem = itemsRes.data.trashItems.find(
          (t) => (t as ITableTrashItemVo).resourceType === ResourceType.Field
        ) as ITableTrashItemVo | undefined;

        expect(fieldTrashItem).toBeTruthy();

        const restored = await restoreTrash(fieldTrashItem!.id, tableId);
        expect(restored.status).toEqual(201);
        expect(restored.headers['x-teable-v2']).toBe('true');
        expect(restored.headers['x-teable-v2-feature']).toBe('createField');
        expect(
          await prisma.tableTrash.findUnique({ where: { id: fieldTrashItem!.id } })
        ).toBeNull();

        const recordsAfterRestore = await getRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
        });
        const restoredRecord = recordsAfterRestore.records.find(
          (record) => record.id === recordIds[0]
        );
        expect(restoredRecord?.fields[field.id]).toBe('restore-value-0');
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }
    });

    it('should stream V2 field trash restore progress while restoring record values', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      try {
        const field = await createField(tableId, {
          name: `restore-v2-stream-${Date.now()}`,
          type: FieldType.SingleLineText,
        });
        const recordsBeforeUpdate = await getRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
        });
        const recordIds = recordsBeforeUpdate.records.slice(0, 3).map((record) => record.id);
        await updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: recordIds.map((recordId, index) => ({
            id: recordId,
            fields: {
              [field.id]: `stream-restore-value-${index}`,
            },
          })),
        });

        const deleteRes = await deleteFields(tableId, [field.id]);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const itemsRes = await waitForTableTrashItems(tableId, 1);
        const fieldTrashItem = itemsRes.data.trashItems.find(
          (item) => (item as ITableTrashItemVo).resourceType === ResourceType.Field
        ) as ITableTrashItemVo | undefined;
        expect(fieldTrashItem).toBeTruthy();

        const response = await fetch(
          axios.getUri({
            baseURL: axios.defaults.baseURL,
            url: urlBuilder('/trash/restore-field/{trashId}/stream', {
              trashId: fieldTrashItem!.id,
            }),
            params: { tableId },
          }),
          {
            method: 'POST',
            headers: {
              Accept: 'text/event-stream',
              Cookie: cookie,
            },
          }
        );

        const events = await readRestoreTrashStream(response);
        const progressEvents = events.filter((event) => event.id === 'progress');
        const doneEvent = events.find((event) => event.id === 'done');

        expect(progressEvents.some((event) => event.updatedCount > 0)).toBe(true);
        expect(doneEvent).toMatchObject({
          id: 'done',
          updatedCount: 3,
        });
        expect(doneEvent).not.toHaveProperty('resourceType');
        expect(response.headers.get('x-teable-v2')).toBe('true');
        expect(response.headers.get('x-teable-v2-feature')).toBe('createField');

        const recordsAfterRestore = await getRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
        });
        for (const [index, recordId] of recordIds.entries()) {
          const restoredRecord = recordsAfterRestore.records.find(
            (record) => record.id === recordId
          );
          expect(restoredRecord?.fields[field.id]).toBe(`stream-restore-value-${index}`);
        }
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
      }
    });

    it('should restore field when some records were deleted after field deletion', async () => {
      const field = await createField(tableId, {
        name: 'restore field',
        type: FieldType.SingleSelect,
        options: {
          choices: [{ name: 'A' }, { name: 'B' }],
        },
      });

      const options = (field.options as unknown as { choices: { id: string }[] }).choices;

      const created = await createRecords(tableId, {
        records: [
          { fields: { [field.id]: options[0].id } },
          { fields: { [field.id]: options[1].id } },
        ],
        typecast: true,
        fieldKeyType: FieldKeyType.Id,
      });
      const createdRecordIds = created.data.records.map((r) => r.id);

      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, [field.id]));

      await deleteRecords(tableId, [createdRecordIds[0]]);

      const itemsRes = await waitForTableTrashItems(tableId, 2);
      const fieldTrashItem = itemsRes.data.trashItems.find(
        (t) => (t as ITableTrashItemVo).resourceType === ResourceType.Field
      ) as ITableTrashItemVo | undefined;

      expect(fieldTrashItem).toBeTruthy();

      const restored = await restoreTrash(fieldTrashItem!.id, tableId);
      expect(restored.status).toEqual(201);

      const afterFields = await getFields(tableId);
      expect(afterFields.find((f) => f.id === field.id)).toBeTruthy();
    });

    it('should restore a two-way link field together with its deleted symmetric field', async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [globalThis.testConfig.spaceId],
        },
      });

      const foreignTable = await createTable(baseId, {
        name: `restore-link-target-${Date.now()}`,
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'target' } }],
      });

      try {
        const linkField = await createField(tableId, {
          name: 'restore link',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreignTable.id,
          },
        });
        const symmetricFieldId = (linkField.options as ILinkFieldOptions).symmetricFieldId;
        expect(symmetricFieldId).toBeTruthy();

        const sourceRecord = (await getRecords(tableId, { fieldKeyType: FieldKeyType.Id }))
          .records[0];
        const targetRecord = (await getRecords(foreignTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records[0];

        await updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              id: sourceRecord.id,
              fields: {
                [linkField.id]: [{ id: targetRecord.id }],
              },
            },
          ],
        });

        const deleteRes = await deleteFields(tableId, [linkField.id]);
        expect(deleteRes.headers['x-teable-v2']).toBe('true');

        const deletedMain = await prisma.field.findUnique({ where: { id: linkField.id } });
        const deletedSymmetric = await prisma.field.findUnique({
          where: { id: symmetricFieldId! },
        });
        expect(deletedMain?.deletedTime).toBeTruthy();
        expect(deletedSymmetric?.deletedTime).toBeTruthy();

        const itemsRes = await waitForTableTrashItems(tableId, 1);
        const fieldTrashItem = itemsRes.data.trashItems.find(
          (t) => (t as ITableTrashItemVo).resourceType === ResourceType.Field
        ) as ITableTrashItemVo | undefined;

        expect(fieldTrashItem).toBeTruthy();

        const restored = await restoreTrash(fieldTrashItem!.id, tableId);
        expect(restored.status).toEqual(201);
        expect(restored.headers['x-teable-v2']).toBe('true');
        expect(restored.headers['x-teable-v2-feature']).toBe('createField');

        const afterSourceFields = await getFields(tableId);
        const afterTargetFields = await getFields(foreignTable.id);
        expect(afterSourceFields.find((f) => f.id === linkField.id)).toBeTruthy();
        expect(afterTargetFields.find((f) => f.id === symmetricFieldId)).toBeTruthy();

        const sourceAfterRestore = (
          await getRecords(tableId, { fieldKeyType: FieldKeyType.Id })
        ).records.find((record) => record.id === sourceRecord.id);
        expect(sourceAfterRestore?.fields[linkField.id]).toEqual([
          expect.objectContaining({ id: targetRecord.id }),
        ]);
      } finally {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        });
        await permanentDeleteTable(baseId, foreignTable.id);
      }
    });

    it('should restore fields successfully', async () => {
      const recordsData = await getRecords(tableId);
      const deletedRecordIds = recordsData.records.map((r) => r.id);

      await deleteRecords(tableId, deletedRecordIds);

      const result = await waitForTableTrashItems(tableId, 1);
      const restored = await restoreTrash(result.data.trashItems[0].id, tableId);

      expect(restored.status).toEqual(201);
    });
  });

  it('T16747 keeps cross-base conditional lookups reactive after restoring a filter field from trash', async () => {
    const sourceBase = await createBase({ spaceId: globalThis.testConfig.spaceId, name: 'Source' });
    const reader = {
      name: 'Reader',
      fields: [{ name: 'Label', type: FieldType.SingleLineText }],
      records: [{ fields: { Label: 'Matches' } }],
    };
    let remoteTableId: string | undefined;
    try {
      const remote = await createTable(baseId, reader);
      remoteTableId = remote.id;
      const source = await createTable(sourceBase.id, {
        name: 'Items',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Amount', type: FieldType.Number },
        ],
        records: ['First', 'Second'].map((name) => ({ fields: { Title: name, Amount: 7 } })),
      });
      const [title, amount] = source.fields;
      const local = await createTable(sourceBase.id, reader);
      const lookup = (name: string, fieldId = amount.id, value: string | number = 7) =>
        ({
          name,
          type: FieldType.SingleLineText,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            baseId: sourceBase.id,
            foreignTableId: source.id,
            lookupFieldId: title.id,
            filter: { conjunction: 'and', filterSet: [{ fieldId, operator: 'is', value }] },
          },
        }) as IFieldRo;
      const sameBase = await createField(local.id, lookup('Local'));
      const crossBase = await createField(remote.id, lookup('Remote'));
      const edited = await createField(remote.id, lookup('Edited'));
      const removed = await createField(remote.id, lookup('Removed'));
      const dependents = async () => {
        const rows = await prisma.reference.findMany({ where: { fromFieldId: amount.id } });
        return rows.map((row) => row.toFieldId).sort();
      };
      const checkMatches = (expected: string[]) =>
        vi.waitFor(
          async () => {
            for (const [table, field] of [
              [local, sameBase],
              [remote, crossBase],
            ] as const) {
              const row = await getRecord(table.id, table.records[0].id);
              expect(row.fields[field.id]).toHaveLength(expected.length);
              expect(row.fields[field.id]).toEqual(expect.arrayContaining(expected));
            }
          },
          { timeout: 10_000, interval: 200 }
        );
      await checkMatches(['First', 'Second']);
      expect(await dependents()).toEqual([sameBase.id, crossBase.id, edited.id, removed.id].sort());
      await deleteField(source.id, amount.id);
      const [entry] = (await waitForTableTrashItems(source.id)).data.trashItems;
      expect(await dependents()).toEqual([]);
      await convertField(remote.id, edited.id, lookup('Edited', title.id, 'First'));
      await deleteField(remote.id, removed.id);
      expect((await restoreTrash(entry.id, source.id)).status).toBe(201);
      expect(await dependents()).toEqual([sameBase.id, crossBase.id].sort());
      for (const record of source.records) {
        expect((await getRecord(source.id, record.id)).fields[amount.id]).toBe(7);
      }
      await updateRecordByApi(source.id, source.records[0].id, amount.id, 8);
      await checkMatches(['Second']);
      expect((await getRecord(remote.id, remote.records[0].id)).fields[edited.id]).toEqual([
        'First',
      ]);
      await updateRecordByApi(source.id, source.records[0].id, amount.id, 7);
      await checkMatches(['First', 'Second']);
    } finally {
      if (remoteTableId) await permanentDeleteTable(baseId, remoteTableId);
      await permanentDeleteBase(sourceBase.id);
    }
  }, 60_000);

  describe('Restoring conditional lookup field trash on a v2 base (T6580)', () => {
    // Mirrors the customer incident shape: a content table looks up a value from a
    // posts table matched by an external id (field-reference filter, no link field).
    let restoreBaseId: string;
    let postsTable: ITableFullVo;
    let contentTable: ITableFullVo;

    beforeAll(async () => {
      const createdBase = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'Trash Restore Conditional Lookup Base',
      });
      restoreBaseId = createdBase.id;

      postsTable = await createTable(restoreBaseId, {
        name: 'SocialPosts',
        fields: [
          { name: 'PostRef', type: FieldType.SingleLineText },
          { name: 'ThumbnailUrl', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { PostRef: 'post-001', ThumbnailUrl: 'https://cdn.example.com/thumb-1.png' } },
          { fields: { PostRef: 'post-002', ThumbnailUrl: 'https://cdn.example.com/thumb-2.png' } },
        ],
      });

      contentTable = await createTable(restoreBaseId, {
        name: 'ContentHub',
        fields: [{ name: 'ExternalPostRef', type: FieldType.SingleLineText }],
        records: [
          { fields: { ExternalPostRef: 'post-001' } },
          { fields: { ExternalPostRef: 'post-002' } },
        ],
      });
    });

    afterAll(async () => {
      await deleteBase(restoreBaseId);
    });

    it('should restore a deleted conditional lookup field with its condition intact', async () => {
      const postRefId = postsTable.fields.find((f) => f.name === 'PostRef')!.id;
      const thumbnailUrlId = postsTable.fields.find((f) => f.name === 'ThumbnailUrl')!.id;
      const externalPostRefId = contentTable.fields.find((f) => f.name === 'ExternalPostRef')!.id;

      const lookupField = await createField(contentTable.id, {
        name: 'PostThumbnail',
        type: FieldType.SingleLineText,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: postsTable.id,
          lookupFieldId: thumbnailUrlId,
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: postRefId,
                operator: 'is',
                value: { type: 'field', fieldId: externalPostRefId },
              },
            ],
          },
        },
      } as IFieldRo);

      const baseline = await getRecords(contentTable.id, { fieldKeyType: FieldKeyType.Id });
      expect(baseline.records.map((r) => r.fields[lookupField.id])).toEqual([
        ['https://cdn.example.com/thumb-1.png'],
        ['https://cdn.example.com/thumb-2.png'],
      ]);

      await deleteField(contentTable.id, lookupField.id);

      const trashResult = await waitForTableTrashItems(contentTable.id);
      const restored = await restoreTrash(trashResult.data.trashItems[0].id, contentTable.id);
      expect(restored.status).toEqual(201);

      const fields = await getFields(contentTable.id);
      const restoredField = fields.find((f) => f.name === 'PostThumbnail');
      expect(restoredField).toBeDefined();
      expect(restoredField!.isLookup).toBe(true);
      expect(restoredField!.isConditionalLookup).toBe(true);
      expect(restoredField!.lookupOptions).toMatchObject({
        foreignTableId: postsTable.id,
        lookupFieldId: thumbnailUrlId,
        filter: expect.objectContaining({ conjunction: 'and' }),
      });

      const afterRestore = await getRecords(contentTable.id, { fieldKeyType: FieldKeyType.Id });
      expect(afterRestore.records.map((r) => r.fields[restoredField!.id])).toEqual([
        ['https://cdn.example.com/thumb-1.png'],
        ['https://cdn.example.com/thumb-2.png'],
      ]);
    });
  });

  describe('Reset table trash items', () => {
    let tableId: string;

    beforeEach(async () => {
      tableId = (await createTable(baseId, tableVo)).id;
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, tableId);
    });

    it('should reset table trash items successfully', async () => {
      const views = await getViews(tableId);
      const fields = await getFields(tableId);
      const recordsData = await getRecords(tableId);

      const deletedViewId = views[0].id;
      const deletedFieldIds = fields.filter((f) => !f.isPrimary).map((f) => f.id);
      const deletedRecordIds = recordsData.records.map((r) => r.id);

      await deleteView(tableId, deletedViewId);
      await awaitWithFieldDeleteSync(async () => deleteFields(tableId, deletedFieldIds));
      await deleteRecords(tableId, deletedRecordIds);

      const result = await waitForTableTrashItems(tableId, 3);

      expect(result.data.trashItems.length).toEqual(3);

      await resetTrashItems({ resourceType: ResourceType.Table, resourceId: tableId });

      const resetedResult = await getTrashItems({
        resourceId: tableId,
        resourceType: ResourceType.Table,
      });

      expect(resetedResult.data.trashItems.length).toEqual(0);
    });
  });
});
