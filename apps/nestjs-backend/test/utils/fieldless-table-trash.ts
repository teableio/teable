import type { INestApplication } from '@nestjs/common';
import { FieldType, Relationship } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { axios, TrashType } from '@teable/openapi';
import { expect } from 'vitest';
import { DataDbClientManager } from '../../src/global/data-db-client-manager.service';
import { createBase, createField, createTable, deleteBase, permanentDeleteBase } from './init-app';

export async function verifyFieldlessPurge(app: INestApplication, baseId: string) {
  const prisma = app.get(PrismaService);
  const databases = app.get(DataDbClientManager);
  for (const route of ['trash', 'permanent', 'v2', 'empty'] as const) {
    const legacy = await createTable(baseId, { name: 'Legacy ' + route });
    await prisma.field.deleteMany({ where: { tableId: legacy.id } });
    const targets = [legacy];
    if (route === 'empty') targets.push(await createTable(baseId, { name: 'Healthy sibling' }));
    for (const table of targets)
      expect((await axios.delete(`/base/${baseId}/table/${table.id}`)).status).toBe(200);
    const entry = await prisma.trash.findFirstOrThrow({ where: { resourceId: legacy.id } });
    const config = { validateStatus: () => true };
    const response =
      route === 'trash'
        ? await axios.delete(`/trash/${entry.id}`, config)
        : route === 'permanent'
          ? await axios.delete(`/base/${baseId}/table/${legacy.id}/permanent`, config)
          : route === 'v2'
            ? await axios.delete('/v2/tables/delete', {
                ...config,
                data: { baseId, tableId: legacy.id, mode: 'permanent' },
              })
            : await axios.delete('/trash/reset-items', {
                ...config,
                params: { resourceId: baseId, resourceType: TrashType.Base },
              });
    expect(response.status, route + ': ' + JSON.stringify(response.data)).toBe(200);
    for (const table of targets) {
      expect(await prisma.tableMeta.findUnique({ where: { id: table.id } })).toBeNull();
      expect(await prisma.view.count({ where: { tableId: table.id } })).toBe(0);
      expect(await prisma.trash.count({ where: { resourceId: table.id } })).toBe(0);
      const [schema, name] = table.dbTableName.split('.');
      const exists = await databases.withDataKnexConnectionForBase(
        baseId,
        async (_, connection) => {
          const result = await connection.query<{ exists: boolean }>(
            "SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS exists",
            [schema, name]
          );
          return result.rows[0].exists;
        }
      );
      expect(exists).toBe(false);
    }
  }
}

export async function verifyTrashedBaseReference(
  app: INestApplication,
  spaceId: string,
  baseId: string
) {
  const prisma = app.get(PrismaService);
  const owner = await createBase({ spaceId, name: 'Reference owner' });
  const target = await createTable(baseId, { name: 'Legacy target' });
  try {
    const source = await createTable(owner.id, { name: 'Source' });
    const link = await createField(source.id, {
      name: 'Historical reference',
      type: FieldType.Link,
      options: {
        baseId,
        foreignTableId: target.id,
        relationship: Relationship.ManyOne,
        isOneWay: true,
      },
    });
    await prisma.field.updateMany({
      where: { tableId: target.id },
      data: { deletedTime: new Date() },
    });
    const preview = async () =>
      (
        await axios.post('/v2/operations/preview', {
          operation: 'table.delete',
          input: { baseId, tableId: target.id, mode: 'soft' },
          options: { detail: 'full' },
        })
      ).data.data;
    expect((await preview()).outcome).toBe('blocked');
    await deleteBase(owner.id);
    expect(
      (await prisma.field.findUniqueOrThrow({ where: { id: link.id } })).deletedTime
    ).toBeNull();
    const allowed = await preview();
    expect(allowed.blockers).toEqual([]);
    expect(JSON.stringify(allowed)).not.toContain(link.name);
    expect((await axios.delete(`/base/${baseId}/table/${target.id}`)).status).toBe(200);
  } finally {
    await permanentDeleteBase(owner.id);
  }
}
