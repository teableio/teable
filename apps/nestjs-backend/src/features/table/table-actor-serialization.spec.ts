import { describe, expect, it, vi } from 'vitest';

import { TableSnapshotReadService } from './table-snapshot-read.service';

describe('TableSnapshotReadService actor metadata serialization', () => {
  it.each([0, 1] as const)(
    'serializes actual capability %s in existing table snapshots',
    async (actorStorageVersion) => {
      const createdTime = new Date('2026-10-01T00:00:00.000Z');
      const table = { id: 'tblTest', version: 7, actorStorageVersion, createdTime };
      const prisma = {
        txClient: () => ({ tableMeta: { findMany: async () => [table] } }),
      } as never;
      const service = new TableSnapshotReadService(prisma, {
        getBaseShareVisibleResourceIds: vi.fn().mockResolvedValue(undefined),
      } as never);
      const result = await service.getSnapshotBulk('bseTest', ['tblTest'], {
        ignoreDefaultViewId: true,
      });
      expect(JSON.parse(JSON.stringify(result))).toMatchObject([
        {
          id: 'tblTest',
          v: 7,
          type: 'json0',
          data: { actorStorageVersion },
        },
      ]);
    }
  );
});
