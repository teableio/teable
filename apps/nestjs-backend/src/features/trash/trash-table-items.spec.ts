import type { ITrashVo } from '@teable/openapi';
import { TableTrashType, TrashType } from '@teable/openapi';
import { RECORD_TRASH_MEMBER_SNAPSHOT } from '@teable/v2-adapter-table-repository-postgres';
import { describe, expect, it, vi } from 'vitest';
import { TrashService } from './trash.service';

type MemberRow = { operationId: string; recordId: string; createdTime: Date };
type SnapshotRow = {
  recordId: string;
  operationId: string;
  createdTime: Date;
  snapshot: string;
};
type OrderBy = Array<Record<string, 'asc' | 'desc'>> | Record<string, 'asc' | 'desc'>;
type MemberQuery = {
  where: { operationId: string; recordId?: { in: string[] } };
  orderBy?: OrderBy;
  take?: number;
  skip?: number;
};
type RecordTrashQuery = {
  where: {
    tableId?: string;
    recordId?: { in: string[] };
    reason?: string;
    operationId?: { in: string[] };
    snapshot?: { not: string };
  };
  orderBy?: OrderBy;
  take?: number;
};

const MEMBER_OPERATION = 'op1';
const FOREIGN_OPERATION = 'opOther';
const DELETED_MARKER = '{}';
const SNAPSHOT = '{"id":"rec","fields":{}}';

const compareValues = (left: unknown, right: unknown): number => {
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() - right.getTime();
  }
  const leftText = String(left);
  const rightText = String(right);
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
};

const sortRows = <T>(rows: T[], orderBy?: OrderBy): T[] => {
  const orders = orderBy ? (Array.isArray(orderBy) ? orderBy : [orderBy]) : [];
  return [...rows].sort((left, right) => {
    for (const order of orders) {
      const [field, direction] = Object.entries(order)[0] as [string, 'asc' | 'desc'];
      const compared = compareValues(
        (left as Record<string, unknown>)[field],
        (right as Record<string, unknown>)[field]
      );
      if (compared !== 0) return direction === 'desc' ? -compared : compared;
    }
    return 0;
  });
};

const memberRows = (recordIds: string[], createdAt: string): MemberRow[] =>
  recordIds.map((recordId) => ({
    operationId: MEMBER_OPERATION,
    recordId,
    createdTime: new Date(createdAt),
  }));

const snapshotsFor = (
  recordIds: string[],
  operationId = MEMBER_OPERATION,
  snapshot = SNAPSHOT,
  startIndex = 0
): SnapshotRow[] =>
  recordIds.map((recordId, index) => ({
    recordId,
    operationId,
    createdTime: new Date(2026, 0, 1, 0, 0, startIndex + index),
    snapshot,
  }));

// Mirrors the delegate ordering the list relies on: created_time, then record_id.
const createMemberReader = (rows: MemberRow[]) => ({
  findMany: vi.fn(async ({ where, orderBy, take, skip }: MemberQuery) => {
    const filtered = rows.filter(
      (row) =>
        row.operationId === where.operationId &&
        (!where.recordId || where.recordId.in.includes(row.recordId))
    );
    return sortRows(filtered, orderBy)
      .slice(skip ?? 0, (skip ?? 0) + (take ?? filtered.length))
      .map(({ recordId, createdTime }) => ({ recordId, createdTime }));
  }),
  count: vi.fn(
    async ({ where }: { where: { operationId: string } }) =>
      rows.filter((row) => row.operationId === where.operationId).length
  ),
});

const createRecordTrashReader = (rows: SnapshotRow[]) => ({
  findMany: vi.fn(async ({ where, orderBy, take }: RecordTrashQuery) => {
    const filtered = rows.filter(
      (row) =>
        (!where.operationId?.in || where.operationId.in.includes(row.operationId)) &&
        (!where.recordId || where.recordId.in.includes(row.recordId)) &&
        (!where.snapshot?.not || row.snapshot !== where.snapshot.not)
    );
    const sorted = orderBy ? sortRows(filtered, orderBy) : filtered;
    return (take ? sorted.slice(0, take) : sorted).map(({ recordId, snapshot }) => ({
      recordId,
      snapshot,
    }));
  }),
});

const createService = (options: { members: MemberRow[]; snapshots: SnapshotRow[] }) => {
  const data = {
    tableTrash: {
      findMany: vi.fn(async () => [
        {
          id: MEMBER_OPERATION,
          snapshot: RECORD_TRASH_MEMBER_SNAPSHOT,
          resourceType: TableTrashType.Record,
          createdBy: 'usr1',
          createdTime: new Date('2026-01-01T00:00:00Z'),
        },
      ]),
    },
    recordTrashMember: createMemberReader(options.members),
    recordTrash: createRecordTrashReader(options.snapshots),
  };
  const listedIds = new Set(
    options.snapshots
      .filter(({ snapshot }) => snapshot !== DELETED_MARKER)
      .map(({ recordId }) => recordId)
  );
  const service = Object.create(TrashService.prototype) as Pick<TrashService, 'getTableTrashItems'>;
  Object.assign(service, {
    cls: { get: vi.fn() },
    permissionService: { validPermissions: vi.fn().mockResolvedValue(true) },
    trashDataPrismaForTable: vi.fn(async () => data),
    getResourceMapByIds: vi.fn(async (_resourceType: TableTrashType, ids: string[]) =>
      Object.fromEntries(ids.filter((id) => listedIds.has(id)).map((id) => [id, { id, name: id }]))
    ),
    userService: { getUserInfoList: vi.fn(async () => []) },
  });
  return { service, data };
};

const createLegacyService = (snapshot: string[], listed: Set<string>) => {
  const data = {
    tableTrash: {
      findMany: vi.fn(async () => [
        {
          id: MEMBER_OPERATION,
          snapshot: JSON.stringify(snapshot),
          resourceType: TableTrashType.Record,
          createdBy: 'usr1',
          createdTime: new Date('2026-01-01T00:00:00Z'),
        },
      ]),
    },
    recordTrashMember: createMemberReader([]),
    recordTrash: createRecordTrashReader([]),
  };
  const service = Object.create(TrashService.prototype) as Pick<TrashService, 'getTableTrashItems'>;
  Object.assign(service, {
    cls: { get: vi.fn() },
    permissionService: { validPermissions: vi.fn().mockResolvedValue(true) },
    trashDataPrismaForTable: vi.fn(async () => data),
    getResourceMapByIds: vi.fn(async (_resourceType: TableTrashType, ids: string[]) =>
      Object.fromEntries(ids.filter((id) => listed.has(id)).map((id) => [id, { id, name: id }]))
    ),
    userService: { getUserInfoList: vi.fn(async () => []) },
  });
  return { service, data };
};

const listItems = (service: Pick<TrashService, 'getTableTrashItems'>) =>
  service.getTableTrashItems({ resourceId: 'tbl1', resourceType: TrashType.Table, pageSize: 20 });

const firstRecordItem = (items: ITrashVo['trashItems']) => {
  const [item] = items;
  if (!item || !('resourceIds' in item)) throw new Error('Expected a record trash item');
  return item;
};

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index.toString().padStart(2, '0')}`);

describe('TrashService record item preview', () => {
  it('lists a member head after its first batch projects even when a later batch never projects', async () => {
    const firstBatch = ids('rec9a', 25);
    const laterBatch = ['rec0b1', 'rec0b2'];
    const { service } = createService({
      members: [
        ...memberRows(firstBatch, '2026-01-01T00:00:01Z'),
        ...memberRows(laterBatch, '2026-01-01T00:00:02Z'),
      ],
      snapshots: snapshotsFor(firstBatch),
    });

    const result = await listItems(service);

    expect(result.trashItems).toHaveLength(1);
    const item = firstRecordItem(result.trashItems);
    expect(item.resourceIds).toEqual(firstBatch.slice(0, 20));
    expect(item.totalResourceCount).toBe(27);
  });

  it('lists projected rows when an earlier batch never projected', async () => {
    const failedBatch = ['rec0a1', 'rec0a2'];
    const projectedBatch = ['rec9b1', 'rec9b2'];
    const { service } = createService({
      members: [
        ...memberRows(failedBatch, '2026-01-01T00:00:01Z'),
        ...memberRows(projectedBatch, '2026-01-01T00:00:02Z'),
      ],
      snapshots: snapshotsFor(projectedBatch),
    });

    const result = await listItems(service);

    expect(result.trashItems).toHaveLength(1);
    expect(firstRecordItem(result.trashItems).resourceIds).toEqual(projectedBatch);
  });

  it('fills the preview past a short projected batch in deletion order', async () => {
    const firstBatch = ids('rec9a', 5);
    const secondBatch = ids('rec9b', 30);
    const { service } = createService({
      members: [
        ...memberRows(firstBatch, '2026-01-01T00:00:01Z'),
        ...memberRows(secondBatch, '2026-01-01T00:00:02Z'),
      ],
      snapshots: snapshotsFor([...firstBatch, ...secondBatch]),
    });

    const result = await listItems(service);

    expect(firstRecordItem(result.trashItems).resourceIds).toEqual([
      ...firstBatch,
      ...secondBatch.slice(0, 15),
    ]);
  });

  it('keeps scanning past an unprojected page before giving up', async () => {
    const unprojected = ids('rec0a', 210);
    const projected = ids('rec9b', 30);
    const { service } = createService({
      members: [
        ...memberRows(unprojected, '2026-01-01T00:00:01Z'),
        ...memberRows(projected, '2026-01-01T00:00:02Z'),
      ],
      snapshots: snapshotsFor(projected),
    });

    const result = await listItems(service);

    expect(firstRecordItem(result.trashItems).resourceIds).toEqual(projected.slice(0, 20));
  });

  it('lists a projected member beyond the scan bound instead of hiding the deletion', async () => {
    const unprojected = ids('rec0a', 2001);
    const projected = ['rec9b1', 'rec9b2'];
    const { service } = createService({
      members: [
        ...memberRows(unprojected, '2026-01-01T00:00:01Z'),
        ...memberRows(projected, '2026-01-01T00:00:02Z'),
      ],
      snapshots: snapshotsFor(projected),
    });

    const result = await listItems(service);

    expect(result.trashItems).toHaveLength(1);
    expect(firstRecordItem(result.trashItems).resourceIds).toEqual(projected);
  });

  it('ignores markers when falling back past the scan bound', async () => {
    const unprojected = ids('rec0a', 2001);
    const markerIds = ids('rec8m', 20);
    const projected = ['rec9b1'];
    const { service } = createService({
      members: [
        ...memberRows(unprojected, '2026-01-01T00:00:01Z'),
        ...memberRows(markerIds, '2026-01-01T00:00:02Z'),
        ...memberRows(projected, '2026-01-01T00:00:03Z'),
      ],
      snapshots: [
        ...snapshotsFor(markerIds, MEMBER_OPERATION, DELETED_MARKER),
        ...snapshotsFor(projected, MEMBER_OPERATION, SNAPSHOT, markerIds.length),
      ],
    });

    const result = await listItems(service);

    expect(result.trashItems).toHaveLength(1);
    expect(firstRecordItem(result.trashItems).resourceIds).toEqual(projected);
  });

  it('orders a large fallback candidate set in stages', async () => {
    const unprojected = ids('rec0a', 2001);
    const projected = ids('rec9b', 6000);
    const { service } = createService({
      members: [
        ...memberRows(unprojected, '2026-01-01T00:00:01Z'),
        ...memberRows(projected, '2026-01-01T00:00:02Z'),
      ],
      snapshots: snapshotsFor(projected),
    });

    const result = await listItems(service);

    expect(result.trashItems).toHaveLength(1);
    expect(firstRecordItem(result.trashItems).resourceIds).toEqual(
      [...projected].sort().slice(0, 20)
    );
  });

  it('keeps the item hidden while no member has a snapshot yet', async () => {
    const { service } = createService({
      members: [
        ...memberRows(['rec9a1', 'rec9a2'], '2026-01-01T00:00:01Z'),
        ...memberRows(['rec0b1', 'rec0b2'], '2026-01-01T00:00:02Z'),
      ],
      snapshots: [],
    });

    const result = await listItems(service);

    expect(result.trashItems).toEqual([]);
  });

  it('skips a deleted marker the way the name map does', async () => {
    const markerId = 'rec0a1';
    const projectedId = 'rec9b1';
    const { service } = createService({
      members: [
        ...memberRows([markerId], '2026-01-01T00:00:01Z'),
        ...memberRows([projectedId], '2026-01-01T00:00:02Z'),
      ],
      snapshots: [
        ...snapshotsFor([markerId], MEMBER_OPERATION, DELETED_MARKER),
        ...snapshotsFor([projectedId]),
      ],
    });

    const result = await listItems(service);

    expect(firstRecordItem(result.trashItems).resourceIds).toEqual([projectedId]);
  });

  it('ignores a snapshot that belongs to an earlier deletion of the same record', async () => {
    const reusedId = 'rec0a1';
    const projectedId = 'rec9b1';
    const { service } = createService({
      members: [
        ...memberRows([reusedId], '2026-01-01T00:00:01Z'),
        ...memberRows([projectedId], '2026-01-01T00:00:02Z'),
      ],
      snapshots: [...snapshotsFor([reusedId], FOREIGN_OPERATION), ...snapshotsFor([projectedId])],
    });

    const result = await listItems(service);

    expect(firstRecordItem(result.trashItems).resourceIds).toEqual([projectedId]);
  });

  it('leaves a legacy JSON head in its stored deletion order', async () => {
    const legacyIds = [...ids('rec9a', 20), 'rec0late'];
    const { service, data } = createLegacyService(legacyIds, new Set(legacyIds.slice(0, 20)));

    const result = await listItems(service);

    expect(result.trashItems).toHaveLength(1);
    const item = firstRecordItem(result.trashItems);
    expect(item.resourceIds).toEqual(legacyIds.slice(0, 20));
    expect(data.recordTrashMember.findMany).not.toHaveBeenCalled();
  });
});
