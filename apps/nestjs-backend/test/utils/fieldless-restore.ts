import { FieldKeyType, FieldType, Role, type IFieldVo } from '@teable/core';
import type { PrismaService } from '@teable/db-main-prisma';
import {
  emailSpaceInvitation,
  TableIndex,
  toggleTableIndex,
  TrashType,
  type ITrashItemVo,
} from '@teable/openapi';
import { createNewUserAxios } from './axios-instance/new-user';
import { createTable } from './init-app';

export async function verifyFieldlessRestore(
  prisma: PrismaService,
  spaceId: string,
  baseId: string,
  fieldState: 'absent' | 'archived',
  storage?: {
    interrupt?: (
      tableId: string,
      physical: string,
      restore: () => Promise<number>
    ) => Promise<void>;
    verify: (
      physical: string,
      original: string,
      primary: string,
      names: Record<string, string>
    ) => Promise<void>;
  }
) {
  const email = `creator-${spaceId}@example.com`;
  const creator = await createNewUserAxios({ email, password: 'Creator123456' });
  await emailSpaceInvitation({
    spaceId,
    emailSpaceInvitationRo: { role: Role.Creator, emails: [email] },
  });
  const legacy = await createTable(baseId, {
    fields: [{ name: 'Historical title', type: FieldType.SingleLineText }],
    records: [
      { fields: { 'Historical title': 'Archived A' } },
      { fields: { 'Historical title': 'Archived B' } },
    ],
  });
  const originalIds = legacy.records.map(({ id }) => id).sort();
  const fieldRows = await prisma.field.findMany({ where: { tableId: legacy.id } });
  const archivedAt = new Date('2020-01-01T00:00:00Z');
  const route = `/base/${baseId}/table/${legacy.id}`;
  const trashItems = async () =>
    (
      await creator.get<{ trashItems: ITrashItemVo[] }>('/trash/items', {
        params: { resourceId: baseId, resourceType: TrashType.Base },
      })
    ).data.trashItems;
  const previous = process.env.FORCE_V2_ALL;
  process.env.FORCE_V2_ALL = 'true';
  try {
    if (storage?.interrupt) await toggleTableIndex(baseId, legacy.id, { type: TableIndex.search });
    if (fieldState === 'absent') {
      await prisma.field.deleteMany({ where: { tableId: legacy.id } });
    } else {
      await prisma.field.updateMany({
        where: { tableId: legacy.id },
        data: { deletedTime: archivedAt },
      });
    }
    expect((await creator.delete(route)).status).toBe(200);
    const directoryIds = async () =>
      (await creator.get<{ resourceId: string }[]>(`/base/${baseId}/node/list`)).data.map(
        (node) => node.resourceId
      );
    await expect.poll(directoryIds).not.toContain(legacy.id);
    const entry = (await trashItems()).find(({ resourceId }) => resourceId === legacy.id);
    expect(entry).toBeDefined();
    if (storage?.interrupt)
      await storage.interrupt(
        legacy.id,
        legacy.dbTableName,
        async () =>
          (
            await creator.post(`/trash/restore/${entry!.id}`, undefined, {
              validateStatus: () => true,
            })
          ).status
      );
    const restored = await creator.post(`/trash/restore/${entry!.id}`, undefined, {
      validateStatus: () => true,
    });
    expect(restored.status, JSON.stringify(restored.data)).toBe(201);
    expect((await trashItems()).map(({ resourceId }) => resourceId)).not.toContain(legacy.id);
    await expect.poll(directoryIds).toContain(legacy.id);
    expect((await creator.get(route)).data.id).toBe(legacy.id);
    expect((await creator.get(`/table/${legacy.id}/view/${legacy.defaultViewId}`)).data.id).toBe(
      legacy.defaultViewId
    );
    const { data: fields } = await creator.get<IFieldVo[]>(`/table/${legacy.id}/field`);
    expect(fields).toHaveLength(1);
    const [primary] = fields;
    expect(primary).toMatchObject({ type: FieldType.SingleLineText, isPrimary: true });
    expect(fieldRows.map(({ id }) => id)).not.toContain(primary.id);
    const rows = await creator.get<{ records: { id: string; fields: Record<string, unknown> }[] }>(
      `/table/${legacy.id}/record`,
      {
        params: { viewId: legacy.defaultViewId, fieldKeyType: FieldKeyType.Id },
      }
    );
    expect(rows.data.records.map(({ id }) => id).sort()).toEqual(originalIds);
    for (const row of rows.data.records) expect(row.fields[primary.id] ?? null).toBeNull();
    const recordPath = `/table/${legacy.id}/record/${originalIds[0]}`;
    await creator.patch(recordPath, {
      fieldKeyType: FieldKeyType.Id,
      record: { fields: { [primary.id]: 'Restored' } },
    });
    expect(
      (await creator.get(recordPath, { params: { fieldKeyType: FieldKeyType.Id } })).data.fields[
        primary.id
      ]
    ).toBe('Restored');
    const originalNames = {
      [legacy.records[0].id]: 'Archived A',
      [legacy.records[1].id]: 'Archived B',
    };
    if (storage)
      await storage.verify(
        legacy.dbTableName,
        fieldRows[0].dbFieldName,
        primary.dbFieldName,
        originalNames
      );
    else {
      const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
      const rows = await prisma.$queryRawUnsafe<{ id: string; value: string }[]>(
        `SELECT "__id" AS id, ${quote(fieldRows[0].dbFieldName)} AS value FROM ${legacy.dbTableName.split('.').map(quote).join('.')}`
      );
      expect(Object.fromEntries(rows.map((row) => [row.id, row.value]))).toEqual(originalNames);
    }
    if (fieldState === 'archived') {
      expect(
        (await prisma.field.findUniqueOrThrow({ where: { id: fieldRows[0].id } })).deletedTime
      ).toEqual(archivedAt);
    }
  } finally {
    if (previous == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previous;
    // Leave the isolated fixture clean even when restore is rejected.
    if (!(await prisma.field.count({ where: { tableId: legacy.id, deletedTime: null } }))) {
      if (fieldState === 'absent') await prisma.field.createMany({ data: fieldRows });
      else
        await prisma.field.updateMany({
          where: { tableId: legacy.id },
          data: { deletedTime: null },
        });
    }
  }
}
