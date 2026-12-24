import { Injectable } from '@nestjs/common';
import { generateShareId, HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { IBaseShareVo } from '@teable/openapi';
import {
  BaseNodeResourceType,
  ShortLinkType,
  ICreateBaseShareRo,
  IUpdateBaseShareRo,
} from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import { Events } from '../../event-emitter/events';
import { PerformanceCache, PerformanceCacheService } from '../../performance-cache';
import { generateBaseShareListCacheKey } from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { nextStoredSharePassword } from '../../utils/share-password-hash';
import { AuditScope } from '../audit/audit-scope';
import { Audit } from '../audit/audit.decorator';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';
import { ShortLinkService } from '../short-link/short-link.service';

const baseShareNotFoundMessage = 'Base share not found';
const baseShareNotFoundKey = 'httpErrors.baseShare.notFound';
const baseShareAlreadyExistsKey = 'httpErrors.baseShare.alreadyExists';
const allowEditNotSupportedMessage = 'allowEdit is only supported for table or folder nodes';

@Injectable()
export class BaseShareService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly audit: AuditScope,
    private readonly shortLinkService: ShortLinkService,
    private readonly jwtService: TeableJwtService
  ) {}

  private async invalidateBaseShareListCache(baseId: string): Promise<void> {
    await this.performanceCacheService.del(generateBaseShareListCacheKey(baseId));
  }

  private async isEditableNode(nodeId: string): Promise<boolean> {
    const node = await this.prismaService.baseNode.findFirst({
      where: { id: nodeId },
      select: { resourceType: true },
    });
    return (
      node?.resourceType === BaseNodeResourceType.Table ||
      node?.resourceType === BaseNodeResourceType.Folder
    );
  }

  /**
   * allowEdit and allowSave are mutually exclusive:
   * allowEdit=true → allowSave must be false
   * allowSave=true → allowEdit must be false
   */
  private resolveEditSaveFlags(
    allowEdit: boolean | null | undefined,
    allowSave: boolean | null | undefined
  ): { allowEdit: boolean | null; allowSave: boolean | null } {
    const edit = allowEdit ?? null;
    const save = allowSave ?? null;
    if (edit) return { allowEdit: true, allowSave: false };
    if (save) return { allowEdit: false, allowSave: true };
    return { allowEdit: edit, allowSave: save };
  }

  private formatBaseShareVo(share: {
    baseId: string;
    shareId: string;
    password: string | null;
    nodeId: string | null;
    allowSave: boolean | null;
    allowCopy: boolean | null;
    allowEdit: boolean | null;
    enabled: boolean;
  }): IBaseShareVo {
    return {
      baseId: share.baseId,
      shareId: share.shareId,
      password: share.password != null, // Only return if password is set, not the actual value
      nodeId: share.nodeId,
      allowSave: share.allowSave,
      allowCopy: share.allowCopy,
      allowEdit: share.allowEdit,
      enabled: share.enabled,
    };
  }

  @Audit({
    action: Events.BASE_SHARE_CREATE,
    resourceId: (baseId: string) => baseId,
    params: (baseId: string, data: ICreateBaseShareRo) => ({
      baseId,
      nodeId: data.nodeId ?? null,
      type: data.nodeId ? 'node' : 'base',
    }),
    emit: (result: IBaseShareVo) => ({ shareId: result.shareId, enabled: result.enabled }),
  })
  async createBaseShare(baseId: string, data: ICreateBaseShareRo): Promise<IBaseShareVo> {
    const nodeId = data.nodeId ?? null;

    const existingShare = await this.prismaService.baseShare.findFirst({
      where: { baseId, nodeId },
    });

    if (existingShare) {
      if (!existingShare.enabled) {
        // Hard-delete the old disabled share so a fresh one can be created;
        // its short links were already marked deleted when the share was disabled
        await this.prismaService.baseShare.delete({ where: { id: existingShare.id } });
      } else {
        throw new CustomHttpException(
          'A share already exists for this node',
          HttpErrorCode.CONFLICT,
          {
            localization: {
              i18nKey: baseShareAlreadyExistsKey,
            },
          }
        );
      }
    }

    const share = await this.prismaService.baseShare.create({
      data: {
        baseId,
        shareId: generateShareId(),
        nodeId,
        createdBy: this.cls.get('user.id'),
      },
    });

    await this.invalidateBaseShareListCache(baseId);
    return this.formatBaseShareVo(share);
  }

  @PerformanceCache({
    ttl: 24 * 60 * 60, // 24 hours
    keyGenerator: generateBaseShareListCacheKey,
    statsType: 'base-share',
  })
  async getBaseShareList(baseId: string): Promise<{ nodeId: string | null }[]> {
    return this.prismaService.baseShare.findMany({
      where: {
        baseId,
        enabled: true,
      },
      orderBy: { createdTime: 'desc' },
      select: {
        nodeId: true,
      },
    });
  }

  async getBaseShare(baseId: string): Promise<IBaseShareVo | null> {
    const share = await this.prismaService.baseShare.findFirst({
      where: { baseId, nodeId: null, enabled: true },
    });

    if (!share) {
      return null;
    }

    return this.formatBaseShareVo(share);
  }

  /** Every node of the base, with what deciding who may see it takes. */
  async getNodeVisibilityEntries(baseId: string) {
    const nodes = await this.prismaService.baseNode.findMany({
      where: { baseId },
      select: { id: true, parentId: true, resourceType: true, resourceId: true },
    });
    return nodes.map((node) => ({
      ...node,
      resourceType: node.resourceType as BaseNodeResourceType,
    }));
  }

  async getBaseShareByNodeId(baseId: string, nodeId: string): Promise<IBaseShareVo | null> {
    const share = await this.prismaService.baseShare.findFirst({
      where: { baseId, nodeId, enabled: true },
    });

    if (!share) {
      return null;
    }

    return this.formatBaseShareVo(share);
  }

  @Audit({
    action: Events.BASE_SHARE_UPDATE,
    resourceId: (_baseId: string, shareId: string) => shareId,
    params: (baseId: string, shareId: string, data: IUpdateBaseShareRo) => ({
      baseId,
      shareId,
      // First-pass: store raw request body so any field change is preserved.
      // Password value itself is never logged — controller-layer secrets stay opaque.
      changes: { ...data, password: data.password !== undefined ? '[set]' : undefined },
    }),
    emit: (result: IBaseShareVo) => ({
      nodeId: result.nodeId,
      type: result.nodeId ? 'node' : 'base',
      enabled: result.enabled,
    }),
  })
  async updateBaseShare(
    baseId: string,
    shareId: string,
    data: IUpdateBaseShareRo
  ): Promise<IBaseShareVo> {
    const share = await this.prismaService.baseShare.findFirst({
      where: { baseId, shareId, enabled: true },
    });

    if (!share) {
      throw new CustomHttpException(baseShareNotFoundMessage, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: baseShareNotFoundKey,
        },
      });
    }

    if (data.allowEdit && share.nodeId && !(await this.isEditableNode(share.nodeId))) {
      throw new CustomHttpException(allowEditNotSupportedMessage, HttpErrorCode.VALIDATION_ERROR);
    }

    const { allowEdit, allowSave } = this.resolveEditSaveFlags(
      data.allowEdit !== undefined ? data.allowEdit : share.allowEdit,
      data.allowSave !== undefined ? data.allowSave : share.allowSave
    );

    const password = data.password
      ? await nextStoredSharePassword(this.jwtService, shareId, share.password, data.password)
      : data.password;

    const updated = await this.prismaService.baseShare.update({
      where: { id: share.id },
      data: {
        // Left out when it is not being set: writing back the one read above could undo its hashing.
        password,
        allowSave,
        allowCopy: data.allowCopy !== undefined ? data.allowCopy : share.allowCopy,
        allowEdit,
        enabled: data.enabled !== undefined ? data.enabled : share.enabled,
      },
    });

    // Invalidate cache if enabled status changed
    if (data.enabled !== undefined && data.enabled !== share.enabled) {
      await this.invalidateBaseShareListCache(baseId);
    }

    // Disabling via update is as permanent as deleteBaseShare (a disabled share
    // can never be re-enabled with the same shareId), so mark short links dead
    if (data.enabled === false && share.enabled) {
      await this.shortLinkService.markDeletedByResource(ShortLinkType.BaseShare, shareId);
    }

    return this.formatBaseShareVo(updated);
  }

  /**
   * Removes the project's share links, in the caller's transaction, for purging the project.
   * Returns their share ids: the caller marks their short links once it commits.
   */
  async deleteProjectShares(baseId: string): Promise<string[]> {
    const prisma = this.prismaService.txClient();
    const shares = await prisma.baseShare.findMany({
      where: { baseId },
      select: { shareId: true },
    });
    // Unconditional, so a share committed after the read still goes; its short link stays unmarked.
    await prisma.baseShare.deleteMany({ where: { baseId } });
    return shares.map(({ shareId }) => shareId);
  }

  @Audit({
    action: Events.BASE_SHARE_DELETE,
    resourceId: (_baseId: string, shareId: string) => shareId,
    params: (baseId: string, shareId: string) => ({ baseId, shareId }),
    emit: true,
  })
  async deleteBaseShare(baseId: string, shareId: string): Promise<void> {
    const share = await this.prismaService.baseShare.findFirst({
      where: { baseId, shareId, enabled: true },
    });

    if (!share) {
      throw new CustomHttpException(baseShareNotFoundMessage, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: baseShareNotFoundKey,
        },
      });
    }

    // Soft delete: set enabled to false instead of deleting the record
    await this.prismaService.baseShare.update({
      where: { id: share.id },
      data: { enabled: false },
    });

    // A disabled share can never be re-enabled with the same shareId (re-sharing
    // always mints a new one), so its short links are dead from this point on
    await this.shortLinkService.markDeletedByResource(ShortLinkType.BaseShare, shareId);

    // Invalidate cache when deleting share
    await this.invalidateBaseShareListCache(baseId);
  }

  @Audit({
    action: Events.BASE_SHARE_REFRESH,
    resourceId: (_baseId: string, shareId: string) => shareId,
    params: (baseId: string, shareId: string) => ({ baseId, oldShareId: shareId }),
    emit: (result: IBaseShareVo) => ({ newShareId: result.shareId }),
  })
  async refreshBaseShareId(baseId: string, shareId: string): Promise<IBaseShareVo> {
    const share = await this.prismaService.baseShare.findFirst({
      where: { baseId, shareId, enabled: true },
    });

    if (!share) {
      throw new CustomHttpException(baseShareNotFoundMessage, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: baseShareNotFoundKey,
        },
      });
    }

    const newShareId = generateShareId();
    const updated = await this.prismaService.baseShare.update({
      where: { id: share.id },
      data: { shareId: newShareId },
    });

    // The old shareId is gone for good, so its short links are dead too
    await this.shortLinkService.markDeletedByResource(ShortLinkType.BaseShare, shareId);

    return this.formatBaseShareVo(updated);
  }

  async getByShareId(shareId: string) {
    const share = await this.prismaService.baseShare.findUnique({
      where: { shareId },
    });

    if (!share?.enabled) {
      throw new CustomHttpException(baseShareNotFoundMessage, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: baseShareNotFoundKey,
        },
      });
    }

    return share;
  }
}
