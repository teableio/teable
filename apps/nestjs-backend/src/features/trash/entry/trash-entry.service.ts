import { Injectable } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import { TrashType } from '@teable/openapi';

interface ITrashEntryKey {
  resourceType: TrashType;
  resourceId: string;
}

interface ITrashEntry extends ITrashEntryKey {
  parentId: string | null;
  deletedTime: Date;
  deletedBy: string;
}

/**
 * Writes the trash table for everything outside the trash module: the entries a soft delete or a
 * folder delete files, and the entries a resource's permanent delete removes. Kept apart from
 * TrashService, which restores and purges through every resource module, so those modules can
 * depend on this one. Every method runs in the caller's transaction.
 */
@Injectable()
export class TrashEntryService {
  constructor(private readonly prismaService: PrismaService) {}

  /**
   * Writes the trash entry of a resource that its soft delete has just moved to the trash. Call it
   * in that delete's transaction, after the update that trashed the resource: a purge deletes the
   * resource before its entry, so it either sees the entry or leaves nothing for the delete to
   * trash. An entry already there keeps its parent: a folder delete writes its contents' entries
   * first.
   */
  async write(entry: {
    resourceType: TrashType;
    resourceId: string;
    parentId: string | null;
    deletedTime: Date;
    deletedBy: string;
  }): Promise<void> {
    const { resourceType, resourceId, deletedTime, deletedBy } = entry;
    await this.prismaService.txClient().trash.upsert({
      // Prisma generates this key name from the compound unique index.
      // oxlint-disable-next-line teable/naming-convention -- Prisma generated compound key
      where: { ['resourceType_resourceId']: { resourceType, resourceId } },
      create: entry,
      update: { deletedTime, deletedBy },
    });
  }

  /**
   * Files these entries in place of any the same resources have: a folder delete's filing. Both
   * steps commit together, in the caller's transaction or in one of their own.
   */
  async replaceEntries(entries: ITrashEntry[]): Promise<void> {
    await this.prismaService.$tx(async (prisma) => {
      await prisma.trash.deleteMany({
        where: {
          OR: entries.map(({ resourceType, resourceId }) => ({ resourceType, resourceId })),
        },
      });
      await prisma.trash.createMany({ data: entries });
    });
  }

  /** Deletes the entries of these resources, each named by its type and id. */
  async deleteEntries(keys: ITrashEntryKey[]): Promise<void> {
    await this.prismaService.txClient().trash.deleteMany({ where: { OR: keys } });
  }

  /**
   * Deletes the entries of these resources of one type, as their permanent delete does. Given a
   * parent, only the entries filed under it.
   */
  async deleteResourceEntries(scope: {
    resourceType: TrashType;
    resourceIds: string[];
    parentId?: string;
  }): Promise<void> {
    const { resourceType, resourceIds, parentId } = scope;
    await this.prismaService.txClient().trash.deleteMany({
      where: { resourceType, resourceId: { in: resourceIds }, parentId },
    });
  }

  /** Deletes the entries of these folders and of everything filed under them. */
  async deleteFolderEntries(folderIds: string[]): Promise<void> {
    await this.prismaService.txClient().trash.deleteMany({
      where: {
        OR: [
          { resourceType: TrashType.Folder, resourceId: { in: folderIds } },
          { parentId: { in: folderIds } },
        ],
      },
    });
  }
}
