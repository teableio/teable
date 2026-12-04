import { Injectable } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import { TrashType } from '@teable/openapi';
import type { ITrashResourceHandler } from '../trash/resource/trash-resource-handler';
import { TableOpenApiV2Service } from './open-api/table-open-api-v2.service';

@Injectable()
export class TableTrashHandler implements ITrashResourceHandler {
  readonly type = TrashType.Table;
  readonly notFoundI18nKey = 'httpErrors.table.notFound' as const;
  // A restore emits TableRestored (v2), which becomes the `table.restore` row;
  // the table's own permanent delete writes `table.permanent-delete` for every entry point.
  readonly auditActions = {};

  constructor(
    private readonly prismaService: PrismaService,
    private readonly tableOpenApiV2Service: TableOpenApiV2Service
  ) {}

  async listTrashed(baseId: string) {
    return this.prismaService.tableMeta.findMany({
      where: { baseId, deletedTime: { not: null } },
      select: { id: true, name: true },
    });
  }

  async findLiveIds(resourceIds: string[]) {
    const rows = await this.prismaService.txClient().tableMeta.findMany({
      where: { id: { in: resourceIds }, deletedTime: null },
      select: { id: true },
    });
    return new Set(rows.map(({ id }) => id));
  }

  async describe() {
    return undefined;
  }

  async findTrashed(resourceId: string) {
    const row = await this.prismaService.tableMeta.findUnique({
      where: { id: resourceId },
      select: { baseId: true, deletedTime: true },
    });
    return row && { deletedTime: row.deletedTime, parentId: row.baseId };
  }

  async findBaseId(resourceId: string) {
    const table = await this.prismaService.txClient().tableMeta.findUnique({
      where: { id: resourceId },
      select: { baseId: true },
    });
    return table?.baseId ?? null;
  }

  ownsRestoreTransaction() {
    return true;
  }

  async restore(baseId: string, resourceId: string) {
    await this.tableOpenApiV2Service.restoreTable(baseId, resourceId);
  }

  async purge(baseId: string, resourceIds: string[]) {
    if (!resourceIds.length) return;
    await this.tableOpenApiV2Service.permanentDeleteTables(baseId, resourceIds);
  }
}
