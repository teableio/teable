import { Logger, Injectable } from '@nestjs/common';
import { generateBaseNodeFolderId, getUniqName, HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { TrashType } from '@teable/openapi';
import type { IBaseJson, ICreateBaseNodeFolderRo, IUpdateBaseNodeFolderRo } from '@teable/openapi';
import type { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../../custom.exception';
import type { IClsStore } from '../../../types/cls';
import { TrashEntryService } from '../../trash/entry/trash-entry.service';

/* eslint-disable @typescript-eslint/naming-convention */
type IFolderImportTables = {
  base_node_folder: {
    id: string;
    name: string;
    base_id: string;
    created_by: string;
    deleted_time: Date | null;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

@Injectable()
export class BaseNodeFolderService {
  private readonly logger = new Logger(BaseNodeFolderService.name);
  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly trashEntryService: TrashEntryService
  ) {}

  private get userId() {
    return this.cls.get('user.id');
  }

  async createFolder(baseId: string, ro: ICreateBaseNodeFolderRo) {
    const { name } = ro;
    const uniqueName = await this.getUniqueName(baseId, name);
    return this.prismaService.txClient().baseNodeFolder.create({
      data: {
        id: generateBaseNodeFolderId(),
        baseId,
        name: uniqueName,
        createdBy: this.userId,
      },
      select: {
        id: true,
        name: true,
      },
    });
  }

  async renameFolder(baseId: string, folderId: string, body: IUpdateBaseNodeFolderRo) {
    const { name } = body;

    return this.prismaService.$tx(async (prisma) => {
      // The route only authorizes `baseId`; a folder id from another base must not match. One in
      // the trash is renamed only as it comes back.
      const folder = await prisma.baseNodeFolder.findFirst({
        where: { id: folderId, baseId, deletedTime: null },
        select: { id: true },
      });
      if (!folder) {
        throw new CustomHttpException('Folder not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.baseNode.folderNotFound',
          },
        });
      }

      // A folder in the trash holds no name.
      const find = await prisma.baseNodeFolder.findFirst({
        where: { baseId, name, id: { not: folderId }, deletedTime: null },
      });
      if (find) {
        throw new CustomHttpException(
          'Folder name already exists',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.baseNode.nameAlreadyExists',
            },
          }
        );
      }

      return prisma.baseNodeFolder.update({
        where: { id: folderId, baseId, deletedTime: null },
        data: { name, lastModifiedBy: this.userId },
        select: {
          id: true,
          name: true,
        },
      });
    });
  }

  /** Puts folders in the trash: their rows stay, marked with the time they went. */
  async trashFolders(folderIds: string[], deletedTime: Date) {
    await this.prismaService.txClient().baseNodeFolder.updateMany({
      where: { id: { in: folderIds } },
      data: { deletedTime },
    });
  }

  /**
   * Brings trashed folders back. One whose name another folder has taken meanwhile gets a new one.
   */
  async restoreFolders(baseId: string, folderIds: string[]) {
    await this.renameClashing(baseId, folderIds);
    await this.prismaService.txClient().baseNodeFolder.updateMany({
      where: { id: { in: folderIds } },
      data: { deletedTime: null },
    });
  }

  /**
   * A folder in the trash holds no name: one restored where another folder has taken its name
   * meanwhile gets a new one, as a folder created with that name would.
   */
  private async renameClashing(baseId: string, folderIds: string[]) {
    const prisma = this.prismaService.txClient();
    const [restoring, live] = await Promise.all([
      prisma.baseNodeFolder.findMany({
        where: { id: { in: folderIds } },
        select: { id: true, name: true },
        orderBy: { createdTime: 'asc' },
      }),
      prisma.baseNodeFolder.findMany({
        where: { baseId, deletedTime: null },
        select: { name: true },
      }),
    ]);
    const names = live.map(({ name }) => name);
    for (const folder of restoring) {
      const name = getUniqName(folder.name, names);
      names.push(name);
      if (name === folder.name) continue;
      await prisma.baseNodeFolder.update({ where: { id: folder.id }, data: { name } });
    }
  }

  /** Deletes a project's folders for good, with their trash entries. */
  async permanentDeleteFolders(baseId: string, folderIds: string[]) {
    if (!folderIds.length) return;
    await this.prismaService.$tx(async (prisma) => {
      await this.trashEntryService.deleteResourceEntries({
        resourceType: TrashType.Folder,
        resourceIds: folderIds,
      });
      await prisma.baseNodeFolder.deleteMany({ where: { baseId, id: { in: folderIds } } });
    });
  }

  /** Deletes all of a project's folders for good, with their trash entries. */
  async permanentDeleteBaseFolders(baseId: string) {
    const prisma = this.prismaService.txClient();
    const trashed = await prisma.baseNodeFolder.findMany({
      where: { baseId, deletedTime: { not: null } },
      select: { id: true },
    });
    if (trashed.length) {
      // The items inside them too: the retention sweep leaves those to their folder's entry.
      await this.trashEntryService.deleteFolderEntries(trashed.map(({ id }) => id));
    }
    await prisma.baseNodeFolder.deleteMany({ where: { baseId } });
  }

  /**
   * Creates a folder and returns its id, numbering the name when a live folder of the project has
   * it. It reads the names in the transaction under way, so a folder made in it counts too.
   */
  async createUniquelyNamedFolder(baseId: string, name: string, createdBy: string) {
    const prisma = this.prismaService.txClient();
    const folders = await prisma.baseNodeFolder.findMany({
      where: { baseId, deletedTime: null },
      select: { name: true },
    });
    const folderId = generateBaseNodeFolderId();
    await prisma.baseNodeFolder.create({
      data: {
        id: folderId,
        baseId,
        name: getUniqName(
          name,
          folders.map((f) => f.name)
        ),
        createdBy,
      },
    });
    return folderId;
  }

  /** Moves folders to another project. */
  async moveFoldersToBase(sourceBaseId: string, targetBaseId: string, folderIds: string[]) {
    await this.prismaService.txClient().baseNodeFolder.updateMany({
      where: { id: { in: folderIds }, baseId: sourceBaseId },
      data: { baseId: targetBaseId, lastModifiedBy: this.userId },
    });
  }

  /**
   * Creates an imported project's folders and returns the id each got. Copied into a project that
   * has folders already, a folder whose name is taken gets a new one.
   */
  async importFolders(
    baseId: string,
    folders: IBaseJson['folders'],
    copyToExistingBase: boolean = false
  ) {
    const folderIdMap: Record<string, string> = {};
    if (!Array.isArray(folders) || folders.length === 0) {
      return { folderIdMap };
    }
    const prisma = this.prismaService.txClient();
    const userId = this.cls.get('user.id');

    const existingNames: string[] = [];
    if (copyToExistingBase) {
      const existingFolders = await prisma.baseNodeFolder.findMany({
        where: { baseId, deletedTime: null },
        select: { name: true },
      });
      existingNames.push(...existingFolders.map((f) => f.name));
    }

    for (const folder of folders) {
      const { id, name } = folder;
      const uniqueName = copyToExistingBase ? getUniqName(name, existingNames) : name;
      if (copyToExistingBase) {
        existingNames.push(uniqueName);
      }

      const newFolderId = generateBaseNodeFolderId();
      await prisma.baseNodeFolder.create({
        data: { id: newFolderId, name: uniqueName, baseId, createdBy: userId },
      });
      folderIdMap[id] = newFolderId;
    }
    return { folderIdMap };
  }

  /** As importFolders, through the import's own connection. */
  async importFoldersV2(
    db: Kysely<unknown>,
    baseId: string,
    folders: IBaseJson['folders'],
    copyToExistingBase: boolean = false
  ) {
    const folderIdMap: Record<string, string> = {};
    if (!Array.isArray(folders) || folders.length === 0) {
      return { folderIdMap };
    }

    const userId = this.cls.get('user.id');
    const folderDb = db.withTables<IFolderImportTables>();

    // The target base may already own folders with the same names (e.g. saving a shared
    // base into the same base twice), which would violate the (base_id, name) unique index.
    const existingNames: string[] = [];
    if (copyToExistingBase) {
      const existingFolders = await folderDb
        .selectFrom('base_node_folder')
        .select('name')
        .where('base_id', '=', baseId)
        .where('deleted_time', 'is', null)
        .execute();
      existingNames.push(...existingFolders.map((row) => row.name));
    }

    for (const folder of folders) {
      const { id, name } = folder;
      const uniqueName = copyToExistingBase ? getUniqName(name, existingNames) : name;
      if (copyToExistingBase) {
        existingNames.push(uniqueName);
      }

      const newFolderId = generateBaseNodeFolderId();
      await folderDb
        .insertInto('base_node_folder')
        .values({ id: newFolderId, name: uniqueName, base_id: baseId, created_by: userId })
        .execute();
      folderIdMap[id] = newFolderId;
    }

    return { folderIdMap };
  }

  private async getUniqueName(baseId: string, name: string) {
    const list = await this.prismaService.baseNodeFolder.findMany({
      where: { baseId, deletedTime: null },
      select: { name: true },
    });
    const names = list.map((item) => item.name);
    return getUniqName(name, names);
  }
}
