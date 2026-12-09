import { Injectable } from '@nestjs/common';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import { BaseNodeResourceType } from '@teable/openapi';
import type { ICreateTableRo, IDuplicateTableRo, IUpdateBaseNodeRo } from '@teable/openapi';
import type { IMoveNodeContext } from '../base-node/base-node-move.service';
import type {
  IBaseNodeResourceCreateRo,
  IBaseNodeResourceHandler,
} from '../base-node/resource/base-node-resource-handler';
import { TableOpenApiV2Service } from './open-api/table-open-api-v2.service';
import { prepareCreateTableRo } from './open-api/table.pipe.helper';
import type { ITableMovePlan } from './table-move.service';
import { TableMoveService } from './table-move.service';

@Injectable()
export class TableNodeHandler implements IBaseNodeResourceHandler {
  readonly type = BaseNodeResourceType.Table;

  constructor(
    protected readonly prismaService: PrismaService,
    private readonly tableOpenApiV2Service: TableOpenApiV2Service,
    private readonly tableMoveService: TableMoveService
  ) {}

  async list(baseId: string, ids?: string[]) {
    const tables = await this.prismaService.tableMeta.findMany({
      where: {
        baseId,
        id: { in: ids || undefined },
        deletedTime: null,
        // `deleting` is in-flight (or about to roll back to ready). Dropping
        // the sidebar node here is permanent: base_node has no soft delete,
        // so a failed delete cannot restore the folder or order. The same
        // holds for `pending`, which an existing table is in mid schema change.
        provisionState: {
          in: [ProvisionState.ready, ProvisionState.deleting, ProvisionState.pending],
        },
      },
      select: {
        id: true,
        name: true,
        icon: true,
        createdBy: true,
        createdTime: true,
        lastModifiedBy: true,
        lastModifiedTime: true,
        provisionState: true,
      },
    });

    return tables.map(({ provisionState, ...table }) => ({
      ...table,
      ...(provisionState === ProvisionState.pending && { provisioning: true }),
    }));
  }

  async create(baseId: string, ro: IBaseNodeResourceCreateRo) {
    const preparedRo = prepareCreateTableRo(ro as ICreateTableRo);
    const table = await this.tableOpenApiV2Service.createTable(baseId, preparedRo);

    return {
      id: table.id,
      name: table.name,
      icon: table.icon,
      defaultViewId: table.defaultViewId,
    };
  }

  async update(baseId: string, id: string, { name, icon }: IUpdateBaseNodeRo) {
    const tableApi = this.tableOpenApiV2Service;
    if (name) {
      await tableApi.updateName(baseId, id, name);
    }
    if (icon !== undefined) {
      await tableApi.updateIcon(baseId, id, icon);
    }
  }

  async duplicate(baseId: string, id: string, ro: IDuplicateTableRo) {
    const table = await this.tableOpenApiV2Service.duplicateTable(baseId, id, ro);

    return {
      id: table.id,
      name: table.name,
      icon: table.icon ?? undefined,
      defaultViewId: table.defaultViewId,
    };
  }

  async delete(baseId: string, id: string, permanent?: boolean) {
    await this.tableOpenApiV2Service.deleteTable(baseId, id, permanent ? 'permanent' : undefined);
  }

  async getNames(baseId: string, ids: string[]) {
    const rows = await this.prismaService.txClient().tableMeta.findMany({
      where: { baseId, id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** The move prepared the tables' plan; this applies its metadata half. */
  async moveResources(_ctx: IMoveNodeContext, plan: ITableMovePlan) {
    await this.tableMoveService.applyMetaMove(plan);
  }
}
