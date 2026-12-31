import { Injectable, Logger } from '@nestjs/common';
import type { IBaseRole, Action, IShareViewMeta } from '@teable/core';
import {
  HttpErrorCode,
  IdPrefix,
  Role,
  ShareViewEditPermissions,
  TemplatePermissions,
  ViewType,
  getPermissions,
  isAnonymous,
  isRobot,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { CollaboratorType, isTemplateLive } from '@teable/openapi';
import cookie from 'cookie';
import { intersection, union } from 'lodash';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException, TemplateAppTokenNotAllowedException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { getMaxLevelRole } from '../../utils/get-max-level-role';
import {
  getBaseCached,
  getSpaceCached,
  getTableMetaWithBaseCached,
} from '../../utils/meta-ancestry-cache';
import { sharePasswordHashMatches } from '../../utils/share-password-hash';
import { collaboratorHeldBy, isCollaboratorHeldBy } from '../collaborator/collaborator-principals';
import { CollaboratorModel } from '../model/collaborator';
import { TemplateModel } from '../model/template';
import { isAdminSession } from './admin-session';
import { TeableJwtService } from './jwt/teable-jwt.service';
import {
  currentQueuedCredentialCeiling,
  fingerprintQueuedCredentialSign,
} from './queued-credential-ceiling';

interface IBaseNodeCacheItem {
  id: string;
  parentId: string | null;
  resourceType: string;
  resourceId: string | null;
}

export type ICredentialCeiling = {
  readonly scopes: readonly Action[];
  readonly spaceIds?: readonly string[];
  readonly baseIds?: readonly string[];
  readonly hasFullAccess?: boolean;
};
const notAllowedOperationI18nKey = 'httpErrors.permission.notAllowedOperation';

/**
 * Permissions that must never be granted via share links,
 * even when allowEdit is enabled with a logged-in user.
 */
const shareExcludedPermissions = new Set<Action>([
  'view|share',
  'record|comment',
  'space|invite_email',
  'base|invite_email',
  'user|email_read',
  'user|integrations',
  'user|spaces_read',
  'user|self_hosted_licenses_read',
  'user|notifications_send',
]);
const shareViewEditableTypes = new Set<ViewType>([
  ViewType.Grid,
  ViewType.Kanban,
  ViewType.Gallery,
  ViewType.Calendar,
]);

@Injectable()
export class PermissionService {
  private readonly logger = new Logger(PermissionService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly collaboratorModel: CollaboratorModel,
    private readonly templateModel: TemplateModel,
    private readonly jwtService: TeableJwtService
  ) {}

  private getDepartmentIds() {
    const departments = this.cls.get('organization.departments');
    return departments?.map((department) => department.id) || [];
  }

  // Robot identities are shared by every app/automation token, so a collaborator
  // row for them would grant every tenant at once and never counts here; their
  // only authority is the tempAuthBaseId handled in getPermissionByBaseId.
  async getSpaceCollaborators(spaceId: string, userId: string, departmentIds?: string[]) {
    return this.getCollaboratorsHeldBy(spaceId, userId, departmentIds);
  }

  async getBaseCollaborators(baseId: string, userId: string, departmentIds?: string[]) {
    return this.getCollaboratorsHeldBy(baseId, userId, departmentIds);
  }

  private async getCollaboratorsHeldBy(
    resourceId: string,
    userId: string,
    departmentIds?: string[]
  ) {
    const collaborators = await this.collaboratorModel.getCollaboratorRawByResourceId(resourceId);
    return collaborators.filter(
      (collaborator) =>
        isCollaboratorHeldBy(collaborator, userId, departmentIds) &&
        !isRobot(collaborator.principalId)
    );
  }

  async getRoleBySpaceId(spaceId: string, includeInactiveResource?: boolean) {
    const userId = this.cls.get('user.id');
    const departmentIds = this.getDepartmentIds();
    const collaborators = await this.getSpaceCollaborators(spaceId, userId, departmentIds);
    const space = await getSpaceCached(this.cls, this.prismaService, spaceId);
    if (!space) {
      throw new CustomHttpException(
        `space ${spaceId} is not found`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.space.notFound',
          },
        }
      );
    }
    if (space?.deletedTime && !includeInactiveResource) {
      throw new CustomHttpException(
        `space ${spaceId} is deleted`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.space.deleted',
          },
        }
      );
    }
    if (!collaborators.length) {
      return null;
    }
    return getMaxLevelRole(collaborators);
  }

  async getRoleByBaseId(baseId: string) {
    const departmentIds = this.getDepartmentIds();
    const userId = this.cls.get('user.id');

    const collaborators = await this.getBaseCollaborators(baseId, userId, departmentIds);
    if (!collaborators.length) {
      return null;
    }
    return getMaxLevelRole(collaborators) as IBaseRole;
  }

  async getOAuthAccessBy(userId: string) {
    const departmentIds = this.getDepartmentIds();
    const collaborators = await this.prismaService.txClient().collaborator.findMany({
      where: collaboratorHeldBy(userId, departmentIds),
      select: { roleName: true, resourceId: true, resourceType: true },
    });

    const spaceIds: string[] = [];
    const baseIds: string[] = [];
    collaborators.forEach(({ resourceId, resourceType }) => {
      if (resourceType === CollaboratorType.Base) {
        baseIds.push(resourceId);
      } else if (resourceType === CollaboratorType.Space) {
        spaceIds.push(resourceId);
      }
    });

    return { spaceIds, baseIds };
  }

  async captureCredentialCeiling(accessTokenId: string): Promise<ICredentialCeiling> {
    const userId = this.cls.get('user.id');
    if (accessTokenId !== this.cls.get('accessTokenId') || !userId) {
      throw new CustomHttpException(
        'Credential identity does not match',
        HttpErrorCode.UNAUTHORIZED
      );
    }
    await this.requireLiveCredential(userId, accessTokenId);
    return this.getAccessToken(accessTokenId);
  }

  /** Read-only proof for retiring a stopped undo. A database error is not a revocation. */
  async undoCredentialFingerprint(actorId: string, tokenId: string) {
    const token = await this.prismaService.accessToken.findFirst({
      where: { id: tokenId, userId: actorId, expiredTime: { gt: new Date() } },
      select: { sign: true },
    });
    if (!token) return null;
    const user = await this.prismaService.user.findFirst({
      where: { id: actorId, deletedTime: null, deactivatedTime: null },
      select: { id: true },
    });
    return user ? fingerprintQueuedCredentialSign(token.sign) : null;
  }

  private async requireLiveCredential(userId: string, accessTokenId: string, sign?: string) {
    const [user, token] = await Promise.all([
      this.prismaService.user.findFirst({
        where: { id: userId, deletedTime: null, deactivatedTime: null },
        select: { id: true },
      }),
      this.prismaService.accessToken.findFirst({
        where: { id: accessTokenId, userId, expiredTime: { gt: new Date() } },
        select: { sign: true },
      }),
    ]);
    if (!user || !token || (sign !== undefined && token.sign !== sign)) {
      throw new CustomHttpException(
        'Issuing credential is no longer valid',
        HttpErrorCode.UNAUTHORIZED
      );
    }
    return token;
  }

  async getAccessToken(accessTokenId: string) {
    const {
      scopes: stringifyScopes,
      spaceIds,
      baseIds,
      clientId,
      userId,
      hasFullAccess,
      sign,
      expiredTime,
    } = await this.prismaService.accessToken.findFirstOrThrow({
      where: { id: accessTokenId },
      select: {
        scopes: true,
        spaceIds: true,
        baseIds: true,
        clientId: true,
        userId: true,
        hasFullAccess: true,
        sign: true,
        expiredTime: true,
      },
    });
    const ceiling = currentQueuedCredentialCeiling();
    if (
      ceiling &&
      (ceiling.accessTokenId !== accessTokenId ||
        ceiling.userId !== userId ||
        this.cls.get('user.id') !== ceiling.userId ||
        this.cls.get('accessTokenId') !== accessTokenId ||
        ceiling.signFingerprint !== fingerprintQueuedCredentialSign(sign) ||
        ceiling.clientId !== clientId ||
        (ceiling.expiresAt != null && ceiling.expiresAt <= Date.now()) ||
        (expiredTime != null && expiredTime.getTime() <= Date.now()) ||
        ceiling.authSource !== this.cls.get('authSource') ||
        ceiling.appId !== this.cls.get('appId') ||
        ceiling.tempAuthBaseId !== this.cls.get('tempAuthBaseId') ||
        ceiling.sandboxPrincipal?.principalType !==
          this.cls.get('sandboxPrincipal')?.principalType ||
        ceiling.sandboxPrincipal?.principalId !== this.cls.get('sandboxPrincipal')?.principalId)
    ) {
      throw new CustomHttpException(
        'Queued import credential is no longer valid',
        HttpErrorCode.UNAUTHORIZED
      );
    }
    const liveScopes = JSON.parse(stringifyScopes) as Action[];
    const scopes = ceiling
      ? liveScopes.filter((action) => ceiling.scopes.includes(action))
      : liveScopes;
    if (clientId?.startsWith(IdPrefix.OAuthClient)) {
      const { spaceIds: spaceIdsByOAuth, baseIds: baseIdsByOAuth } =
        await this.getOAuthAccessBy(userId);
      // Only expose base|read_all when the user actually consented to it.
      // Previously it was concatenated unconditionally, granting third-party
      // OAuth apps broader read access than the scopes they were approved for.
      return {
        scopes,
        clientId,
        spaceIds: spaceIdsByOAuth,
        baseIds: baseIdsByOAuth,
      };
    }
    return {
      scopes,
      spaceIds: spaceIds ? JSON.parse(spaceIds) : undefined,
      baseIds: baseIds ? JSON.parse(baseIds) : undefined,
      hasFullAccess: hasFullAccess ?? undefined,
    };
  }

  async getUpperIdByTableId(
    tableId: string,
    includeInactiveResource?: boolean
  ): Promise<{ spaceId: string; baseId: string }> {
    const cachedTable = await getTableMetaWithBaseCached(
      this.cls,
      this.prismaService.txClient(),
      tableId
    );
    const table =
      cachedTable && (includeInactiveResource || !cachedTable.deletedTime) ? cachedTable : null;
    const baseId = table?.base.id;
    const spaceId = table?.base?.spaceId;
    if (!spaceId || !baseId) {
      throw new CustomHttpException(`Invalid tableId: ${tableId}`, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.table.notFound',
        },
      });
    }
    this.cls.set('spaceId', spaceId);
    return { baseId, spaceId };
  }

  async getUpperIdByBaseId(
    baseId: string,
    includeInactiveResource?: boolean
  ): Promise<{ spaceId: string }> {
    const cachedBase = await getBaseCached(this.cls, this.prismaService, baseId);
    const base =
      cachedBase &&
      (!cachedBase.deletedTime ||
        (includeInactiveResource && cachedBase.provisionState !== 'pending'))
        ? cachedBase
        : null;
    const spaceId = base?.spaceId;
    if (!spaceId) {
      throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.base.notFound',
        },
      });
    }
    this.cls.set('spaceId', spaceId);
    return { spaceId };
  }

  /**
   * Whether the project and its space are both out of the trash, for the access that does not go
   * through a member role (shares, internal tokens, the EE authority matrix): the member path
   * checks the space through the member's space role.
   */
  async isProjectActive(baseId: string): Promise<boolean> {
    const base = await getBaseCached(this.cls, this.prismaService, baseId);
    if (!base || base.deletedTime) return false;
    const space = await getSpaceCached(this.cls, this.prismaService, base.spaceId);
    return Boolean(space && !space.deletedTime);
  }

  private async isBaseIdAllowedForResource(
    baseId: string,
    spaceIds: readonly string[] | undefined,
    baseIds: readonly string[] | undefined,
    includeInactiveResource?: boolean
  ) {
    const upperId = await this.getUpperIdByBaseId(baseId, includeInactiveResource);
    return spaceIds?.includes(upperId.spaceId) || baseIds?.includes(baseId);
  }

  private async isTableIdAllowedForResource(
    tableId: string,
    spaceIds: readonly string[] | undefined,
    baseIds: readonly string[] | undefined,
    includeInactiveResource?: boolean
  ) {
    const { spaceId, baseId } = await this.getUpperIdByTableId(tableId, includeInactiveResource);
    return spaceIds?.includes(spaceId) || baseIds?.includes(baseId);
  }

  async getPermissionsByAccessToken(
    resourceId: string,
    accessTokenId: string,
    includeInactiveResource?: boolean
  ) {
    const queuedCeiling = currentQueuedCredentialCeiling();
    if (queuedCeiling && !queuedCeiling.hasFullAccess) {
      const allowed = resourceId.startsWith(IdPrefix.Space)
        ? queuedCeiling.spaceIds.includes(resourceId)
        : resourceId.startsWith(IdPrefix.Base)
          ? await this.isBaseIdAllowedForResource(
              resourceId,
              queuedCeiling.spaceIds,
              queuedCeiling.baseIds,
              includeInactiveResource
            )
          : resourceId.startsWith(IdPrefix.Table)
            ? await this.isTableIdAllowedForResource(
                resourceId,
                queuedCeiling.spaceIds,
                queuedCeiling.baseIds,
                includeInactiveResource
              )
            : false;
      if (!allowed) {
        throw new CustomHttpException(
          'Resource exceeds the queued import credential ceiling',
          HttpErrorCode.RESTRICTED_RESOURCE
        );
      }
    }
    const permissions = await this.getPermissionsByCredential(
      resourceId,
      await this.getAccessToken(accessTokenId),
      includeInactiveResource
    );
    return permissions;
  }

  private async getPermissionsByCredential(
    resourceId: string,
    credential: ICredentialCeiling,
    includeInactiveResource?: boolean
  ): Promise<Action[]> {
    const { scopes, spaceIds, baseIds, hasFullAccess } = credential;

    if (hasFullAccess) {
      return [...scopes];
    }

    if (
      !resourceId.startsWith(IdPrefix.Space) &&
      !resourceId.startsWith(IdPrefix.Base) &&
      !resourceId.startsWith(IdPrefix.Table)
    ) {
      throw new CustomHttpException(
        `Resource ${resourceId} is not valid`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.invalidResource',
          },
        }
      );
    }

    if (resourceId.startsWith(IdPrefix.Space) && !spaceIds?.includes(resourceId)) {
      throw new CustomHttpException(
        `You are not allowed to access space ${resourceId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedSpace',
          },
        }
      );
    }

    // set the spaceId to the cls when the user operate in a space
    if (resourceId.startsWith(IdPrefix.Space)) {
      this.cls.set('spaceId', resourceId);
    }

    if (
      resourceId.startsWith(IdPrefix.Base) &&
      !(await this.isBaseIdAllowedForResource(
        resourceId,
        spaceIds,
        baseIds,
        includeInactiveResource
      ))
    ) {
      throw new CustomHttpException(
        `You are not allowed to access project ${resourceId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedBase',
          },
        }
      );
    }

    if (
      resourceId.startsWith(IdPrefix.Table) &&
      !(await this.isTableIdAllowedForResource(
        resourceId,
        spaceIds,
        baseIds,
        includeInactiveResource
      ))
    ) {
      throw new CustomHttpException(
        `You are not allowed to access table ${resourceId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedTables',
            context: {
              tableIds: resourceId,
            },
          },
        }
      );
    }

    return [...scopes];
  }

  private async getPermissionBySpaceId(spaceId: string, includeInactiveResource?: boolean) {
    if (this.cls.get('baseScopedUserToken')) {
      throw new CustomHttpException(
        `you have no permission to access this space`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedSpace',
          },
        }
      );
    }
    const role = await this.getRoleBySpaceId(spaceId, includeInactiveResource);
    if (!role) {
      throw new CustomHttpException(
        `you have no permission to access this space`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedSpace',
          },
        }
      );
    }
    this.cls.set('spaceId', spaceId);
    return getPermissions(role);
  }

  async getPermissionByBaseId(baseId: string, includeInactiveResource?: boolean) {
    return this.getBasePermissions(baseId, includeInactiveResource);
  }

  private async getBasePermissions(baseId: string, includeInactiveResource?: boolean) {
    const tempAuthBaseId = this.cls.get('tempAuthBaseId');
    // A base-scoped token that carries a real user is held to that user's own role, and to
    // its one base: the owner grant below is for robots, which have no role of their own.
    if (this.cls.get('baseScopedUserToken') && tempAuthBaseId !== baseId) {
      throw new CustomHttpException(
        `you have no permission to access this project`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedBase',
          },
        }
      );
    }
    if (tempAuthBaseId === baseId && !this.cls.get('baseScopedUserToken')) {
      // Internal tokens can outlive the app/template snapshot that minted them.
      // Never let a retired base, or one in a trashed space, fall through to the owner grant.
      const base = await getBaseCached(this.cls, this.prismaService, baseId);
      if (!base || !(await this.isProjectActive(baseId))) {
        throw new CustomHttpException(
          `you have no permission to access this project`,
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.permission.notAllowedBase',
            },
          }
        );
      }
      const template = await this.templateModel.getTemplateRawByBaseId(baseId);
      if (template) {
        this.cls.set('template', {
          id: template.id,
          baseId: template.snapshot.baseId,
        });
        return TemplatePermissions;
      }
      const pending = await this.pendingSnapshotTemplate(base);
      if (pending) {
        this.cls.set('template', pending);
        return TemplatePermissions;
      }
      return getPermissions('owner');
    }
    const role = await this.getRoleByBaseId(baseId);
    const spaceRole = await this.getRoleBySpaceId(
      (await this.getUpperIdByBaseId(baseId, includeInactiveResource)).spaceId,
      includeInactiveResource
    );
    if (!role && !spaceRole) {
      throw new CustomHttpException(
        `you have no permission to access this project`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedBase',
          },
        }
      );
    }
    const basePermissions = role ? getPermissions(role) : [];
    const spacePermissions = spaceRole ? getPermissions(spaceRole) : [];
    // In the presence of an organization, a user can have concurrent permissions at both space and base levels,
    // requiring a merge operation to determine the highest applicable permission level
    return union(basePermissions, spacePermissions);
  }

  private async getPermissionByTableId(tableId: string, includeInactiveResource?: boolean) {
    const baseId = (await this.getUpperIdByTableId(tableId, includeInactiveResource)).baseId;
    return this.getPermissionByBaseId(baseId, includeInactiveResource);
  }

  async getPermissionsByResourceId(resourceId: string, includeInactiveResource?: boolean) {
    if (resourceId.startsWith(IdPrefix.Space)) {
      return await this.getPermissionBySpaceId(resourceId, includeInactiveResource);
    } else if (resourceId.startsWith(IdPrefix.Base)) {
      return await this.getPermissionByBaseId(resourceId, includeInactiveResource);
    } else if (resourceId.startsWith(IdPrefix.Table)) {
      return await this.getPermissionByTableId(resourceId, includeInactiveResource);
    } else {
      throw new CustomHttpException(
        `Request path is not valid`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.invalidRequestPath',
          },
        }
      );
    }
  }

  async getPermissions(
    resourceId: string,
    accessTokenId?: string,
    includeInactiveResource?: boolean
  ) {
    const userPermissions = await this.getPermissionsByResourceId(
      resourceId,
      includeInactiveResource
    );

    if (accessTokenId) {
      const accessTokenPermission = await this.getPermissionsByAccessToken(
        resourceId,
        accessTokenId,
        includeInactiveResource
      );
      return intersection(userPermissions, accessTokenPermission);
    }
    return userPermissions;
  }

  async validPermissions(
    resourceId: string,
    permissions: Action[],
    accessTokenId?: string,
    includeInactiveResource?: boolean
  ) {
    const ownPermissions = await this.getPermissions(
      resourceId,
      accessTokenId,
      includeInactiveResource
    );
    if (permissions.every((permission) => ownPermissions.includes(permission))) {
      return ownPermissions;
    }
    // for app token operation not allowed in template preview app
    if (
      this.cls.get('template') &&
      this.cls.get('tempAuthBaseId') === this.cls.get('template.baseId')
    ) {
      throw new TemplateAppTokenNotAllowedException();
    }
    throw new CustomHttpException(
      `not allowed to operate ${permissions.join(', ')} on ${resourceId}`,
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: notAllowedOperationI18nKey,
        },
      }
    );
  }

  private isAnonymous() {
    return isAnonymous(this.cls.get('user.id'));
  }

  async getTemplatePermissions(resourceId: string) {
    const deniedResourceError = new CustomHttpException(
      `Template access denied, template not found for ${resourceId}`,
      this.isAnonymous() ? HttpErrorCode.UNAUTHORIZED : HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: 'httpErrors.base.templateNotFound',
        },
      }
    );
    if (resourceId.startsWith(IdPrefix.Base)) {
      const template = await this.templateForSnapshotBase(resourceId);
      if (!template) {
        this.logger.error(`Template access denied, template not found for ${resourceId}`);
        throw deniedResourceError;
      }
      this.cls.set('template', template);
    } else if (resourceId.startsWith(IdPrefix.Table)) {
      const table = await this.prismaService.txClient().tableMeta.findUnique({
        where: {
          id: resourceId,
          deletedTime: null,
          base: { deletedTime: null },
        },
        select: {
          baseId: true,
        },
      });
      if (!table) {
        this.logger.error(`Template access denied, table not found for ${resourceId}`);
        throw deniedResourceError;
      }
      const template = await this.templateForSnapshotBase(table.baseId);
      if (!template) {
        this.logger.error(`Template access denied, template not found for ${resourceId}`);
        throw deniedResourceError;
      }
      this.cls.set('template', template);
    } else {
      throw new CustomHttpException(
        `Resource ${resourceId} is not valid for template`,
        this.isAnonymous() ? HttpErrorCode.UNAUTHORIZED : HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.invalidResource',
          },
        }
      );
    }
    return TemplatePermissions;
  }

  /**
   * A snapshot still under review is frozen like a published one, so the apps deployed from it
   * only read. Snapshots live in the template space, which keeps other bases off the lookup.
   */
  private async pendingSnapshotTemplate(base: {
    id: string;
    spaceId: string;
  }): Promise<{ id: string; baseId: string } | null> {
    const space = await getSpaceCached(this.cls, this.prismaService, base.spaceId);
    if (!space?.isTemplate) return null;
    const pending = await this.templateModel.getPendingTemplateRawByBaseId(base.id);
    return pending ? { id: pending.id, baseId: base.id } : null;
  }

  /**
   * A published snapshot is open to everyone, and so is the first submission of a template that
   * was never live: its author can share it the moment it is submitted, and its link opens it
   * read-only like a published one (it stays out of the catalogue until approved). A newer
   * version of a template that was live stays with the reviewers, even if the template has been
   * taken offline since: its links open the live version, or nothing. The snapshot of a draft
   * that never went out opens to admins only, who preview it before publishing. Reviewers and
   * admins look at both from their own session, not through a token that carries their identity.
   */
  private async templateForSnapshotBase(
    baseId: string
  ): Promise<{ id: string; baseId: string } | null> {
    const published = await this.templateModel.getTemplateRawByBaseId(baseId);
    if (published?.id && (isTemplateLive(published) || isAdminSession(this.cls))) {
      return { id: published.id, baseId: published.snapshot.baseId };
    }
    const pending = await this.templateModel.getPendingTemplateRawByBaseId(baseId);
    if (!pending) return null;
    if (!pending.firstSubmission && !isAdminSession(this.cls)) return null;
    return { id: pending.id, baseId };
  }

  async validTemplatePermissions(resourceId: string, permissions: Action[]) {
    const template = this.cls.get('template');
    const templatePermissions = template
      ? TemplatePermissions
      : await this.getTemplatePermissions(resourceId);
    if (permissions.every((permission) => templatePermissions.includes(permission))) {
      return templatePermissions;
    }
    throw new CustomHttpException(
      `Template access denied, not allowed to operate ${permissions.join(', ')} on ${resourceId}`,
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: notAllowedOperationI18nKey,
        },
      }
    );
  }

  getTemplateIdByHeader(templateHeader: string) {
    try {
      return this.jwtService.verify<{ templateId: string }>(templateHeader).templateId;
    } catch {
      return null;
    }
  }

  generateTemplateHeader(templateId: string) {
    return this.jwtService.sign({ templateId }, { expiresIn: '1d' });
  }

  // Base share permission methods
  async getBaseShareInfo(shareId: string) {
    const baseShare = await this.prismaService.baseShare.findFirst({
      where: { shareId, enabled: true },
    });
    if (!baseShare) {
      return null;
    }
    return baseShare;
  }

  async baseShareRequiresPassword(shareId: string) {
    const baseShare = await this.prismaService.baseShare.findFirst({
      where: { shareId, enabled: true },
      select: { password: true },
    });
    return !!baseShare?.password;
  }

  async validateBaseSharePasswordToken(shareId: string, token: string) {
    try {
      const payload = await this.jwtService.verifyAsync<{ shareId: string; pwHash: string }>(token);
      if (payload.shareId !== shareId) {
        return false;
      }
      const baseShare = await this.prismaService.baseShare.findFirst({
        where: { shareId, enabled: true },
        select: { password: true },
      });
      if (!baseShare?.password) {
        return false;
      }
      return sharePasswordHashMatches(this.jwtService, shareId, baseShare.password, payload.pwHash);
    } catch {
      return false;
    }
  }

  /**
   * Whether a caller with these cookies has presented what a base share asks for: nothing when
   * the share has no password, otherwise the token its password page hands out. The check
   * PermissionGuard makes on a request, for callers that are not one: a link view's own
   * guard, a realtime connection.
   */
  async baseSharePasswordPresented(shareId: string, cookieHeader?: string): Promise<boolean> {
    if (!(await this.baseShareRequiresPassword(shareId))) {
      return true;
    }
    const token = cookie.parse(cookieHeader ?? '')[shareId];
    return token ? this.validateBaseSharePasswordToken(shareId, token) : false;
  }

  async getBaseSharePermissions(shareId: string, resourceId: string) {
    const baseShare = await this.getBaseShareInfo(shareId);
    if (!baseShare) {
      throw new CustomHttpException(
        `Project share ${shareId} is not found`,
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }

    const { baseId, nodeId } = baseShare;
    if (!(await this.isProjectActive(baseId))) {
      throw new CustomHttpException(
        `Project share ${shareId} is not found`,
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }

    this.logger.debug(
      `[BaseShare] Checking permission for resource ${resourceId}, shareId: ${shareId}, baseId: ${baseId}, nodeId: ${nodeId}`
    );

    // Always verify the requested resource actually belongs to the shared base.
    // For a node-level share (nodeId set) this additionally restricts access to
    // the shared node subtree. For a whole-base share (nodeId null) every resource
    // in the base is reachable, but the base-membership check MUST still run —
    // otherwise a share created for one base could be replayed with another base's
    // id to gain cross-base read/write/export access.
    if (!(await this.checkResourceBelongsToShare(resourceId, baseId, nodeId))) {
      this.logger.warn(
        `[BaseShare] Resource ${resourceId} is not accessible via share ${shareId}, baseId: ${baseId}, nodeId: ${nodeId}`
      );
      // The message carries ids for the log; a visitor reads the localized one, as for the
      // permission refusal below.
      throw new CustomHttpException(
        `Resource ${resourceId} is not accessible via share ${shareId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: notAllowedOperationI18nKey } }
      );
    }

    // Set base share in cls for downstream services to use
    this.cls.set('baseShare', { baseId, nodeId });

    const canEdit = baseShare.allowEdit && !this.isAnonymous();
    const permissions = canEdit
      ? getPermissions(Role.Editor).filter(
          (permission) => !shareExcludedPermissions.has(permission)
        )
      : [...TemplatePermissions];
    if (!canEdit && baseShare.allowCopy) {
      permissions.push('record|copy');
    }
    return nodeId
      ? permissions.filter((permission) => permission !== 'base|query_data')
      : permissions;
  }

  /**
   * Check if a resource belongs to the shared base.
   * Dispatches to specific check methods based on resource type.
   *
   * nodeId is the shared node for node-level shares, or null for whole-base
   * shares. When null, only base membership is enforced (all nodes in the base
   * are in scope); when set, the resource must also live within the node subtree.
   */
  private async checkResourceBelongsToShare(
    resourceId: string,
    baseId: string,
    nodeId: string | null
  ): Promise<boolean> {
    const prefix = resourceId.substring(0, 3);

    switch (prefix) {
      case IdPrefix.Base:
        return resourceId === baseId;
      case IdPrefix.Table:
        return this.checkTableBelongsToShare(resourceId, baseId, nodeId);
      case IdPrefix.View:
        return this.checkViewBelongsToShare(resourceId, baseId, nodeId);
      case IdPrefix.Field:
        return this.checkFieldBelongsToShare(resourceId, baseId, nodeId);
      case IdPrefix.Dashboard:
        return this.checkNodeBelongsToShare('dashboard', resourceId, baseId, nodeId);
      case IdPrefix.App:
        return this.checkNodeBelongsToShare('app', resourceId, baseId, nodeId);
      case IdPrefix.Workflow:
        return this.checkNodeBelongsToShare('workflow', resourceId, baseId, nodeId);
      case IdPrefix.Routine:
        return this.checkNodeBelongsToShare('routine', resourceId, baseId, nodeId);
      default:
        return false;
    }
  }

  /**
   * Check if a table belongs to the shared base and is allowed by nodeId.
   */
  private async checkTableBelongsToShare(
    tableId: string,
    baseId: string,
    nodeId: string | null
  ): Promise<boolean> {
    const table = await this.prismaService.tableMeta.findUnique({
      where: { id: tableId, deletedTime: null },
      select: { baseId: true },
    });

    this.logger.debug(
      `[BaseShare] Table ${tableId} baseId: ${table?.baseId}, share baseId: ${baseId}`
    );

    if (!table || table.baseId !== baseId) {
      return false;
    }

    return !nodeId || this.isTableAllowedByNodeId(baseId, tableId, nodeId);
  }

  /**
   * Check if a view belongs to the shared base and is allowed by nodeId.
   */
  private async checkViewBelongsToShare(
    viewId: string,
    baseId: string,
    nodeId: string | null
  ): Promise<boolean> {
    const view = await this.prismaService.view.findUnique({
      where: { id: viewId, deletedTime: null },
      select: { tableId: true },
    });

    if (!view) {
      return false;
    }

    return this.checkTableBelongsToShare(view.tableId, baseId, nodeId);
  }

  /**
   * Check if a field belongs to the shared base and is allowed by nodeId.
   */
  private async checkFieldBelongsToShare(
    fieldId: string,
    baseId: string,
    nodeId: string | null
  ): Promise<boolean> {
    const field = await this.prismaService.field.findUnique({
      where: { id: fieldId, deletedTime: null },
      select: { tableId: true },
    });

    if (!field) {
      return false;
    }

    return this.checkTableBelongsToShare(field.tableId, baseId, nodeId);
  }

  /**
   * Dashboards, apps, workflows and routines are base nodes: a node-scoped share
   * exposes one only when its node sits inside the shared subtree.
   */
  private async checkNodeBelongsToShare(
    resourceType: 'dashboard' | 'app' | 'workflow' | 'routine',
    resourceId: string,
    baseId: string,
    nodeId: string | null
  ): Promise<boolean> {
    const node = await this.prismaService.baseNode.findFirst({
      where: {
        baseId,
        resourceType: { equals: resourceType, mode: 'insensitive' },
        resourceId,
      },
      select: { id: true },
    });

    if (!node) {
      return false;
    }

    // Whole-base share: any node within the shared base is accessible.
    if (!nodeId) {
      return true;
    }

    return this.isNodeAllowedByNodeId(baseId, node.id, nodeId);
  }

  /**
   * Resource IDs of one base-node type exposed by the current base share.
   * Null means unrestricted by node scope. An empty set allows no resources.
   */
  async getBaseShareVisibleResourceIds(
    baseId: string,
    resourceType: string
  ): Promise<Set<string> | null> {
    const baseShare = this.cls.get('baseShare');
    if (!baseShare) {
      return null;
    }
    if (baseShare.baseId !== baseId) {
      return new Set();
    }
    if (!baseShare.nodeId) {
      return null;
    }
    const allNodes = await this.getBaseNodesWithCache(baseId);
    const allowedNodeIds = this.collectDescendantNodeIds(allNodes, baseShare.nodeId);
    const type = resourceType.toLowerCase();
    const resourceIds = allNodes
      .filter(
        (node) =>
          allowedNodeIds.has(node.id) && node.resourceType.toLowerCase() === type && node.resourceId
      )
      .map((node) => node.resourceId as string);
    return new Set(resourceIds);
  }

  /**
   * Get base nodes with caching within the same request cycle.
   * Uses cls to cache node data to avoid repeated database queries.
   */
  private async getBaseNodesWithCache(baseId: string) {
    // Check if we have cached nodes for this base
    const cache = this.cls.get('baseShareNodeCache') ?? new Map<string, IBaseNodeCacheItem[]>();
    if (cache.has(baseId)) {
      return cache.get(baseId)!;
    }

    // Query and cache the nodes
    const allNodes = await this.prismaService.baseNode.findMany({
      where: { baseId },
      select: {
        id: true,
        parentId: true,
        resourceType: true,
        resourceId: true,
      },
    });

    cache.set(baseId, allNodes);
    this.cls.set('baseShareNodeCache', cache);
    return allNodes;
  }

  /**
   * Collect all descendant node IDs from a given nodeId (including the nodeId itself).
   * Returns a Set of allowed node IDs.
   */
  private collectDescendantNodeIds(
    allNodes: { id: string; parentId: string | null }[],
    nodeId: string
  ): Set<string> {
    const childrenByParent = new Map<string, string[]>();
    for (const node of allNodes) {
      if (node.parentId === null) continue;
      const children = childrenByParent.get(node.parentId);
      if (children) children.push(node.id);
      else childrenByParent.set(node.parentId, [node.id]);
    }
    const allowedNodeIds = new Set([nodeId]);
    for (const id of allowedNodeIds) {
      const children = childrenByParent.get(id);
      if (!children) continue;
      for (const childId of children) allowedNodeIds.add(childId);
    }
    return allowedNodeIds;
  }

  /**
   * Check if a node (by its BaseNode id) is allowed by nodeId (the shared node and its descendants).
   * This determines if a resource is accessible via a base share with a specific nodeId.
   */
  private async isNodeAllowedByNodeId(
    baseId: string,
    targetNodeId: string,
    nodeId: string
  ): Promise<boolean> {
    this.logger.log(
      `[BaseShare] isNodeAllowedByNodeId: targetNodeId=${targetNodeId}, nodeId=${nodeId}`
    );

    // Get all nodes in the base (with caching)
    const allNodes = await this.getBaseNodesWithCache(baseId);

    // Collect all descendant node IDs from the shared nodeId
    const allowedNodeIds = this.collectDescendantNodeIds(allNodes, nodeId);

    this.logger.log(
      `[BaseShare] Allowed node IDs (shared + descendants): ${JSON.stringify([...allowedNodeIds])}`
    );

    // Check if the target node is in the allowed list
    if (allowedNodeIds.has(targetNodeId)) {
      this.logger.log(`[BaseShare] targetNodeId found in allowed nodes`);
      return true;
    }

    this.logger.log(`[BaseShare] targetNodeId not found in allowed nodes`);
    return false;
  }

  /**
   * Check if a table is allowed by the given nodeId (the shared node and its descendants).
   * nodeId is a base node ID (bno...) which have a mapping to tableIds via base_node.resourceId
   */
  private async isTableAllowedByNodeId(
    baseId: string,
    tableId: string,
    nodeId: string
  ): Promise<boolean> {
    const allNodes = await this.getBaseNodesWithCache(baseId);
    const allowedNodeIds = this.collectDescendantNodeIds(allNodes, nodeId);
    return allNodes.some(
      (node) =>
        node.resourceType.toLowerCase() === 'table' &&
        node.resourceId === tableId &&
        allowedNodeIds.has(node.id)
    );
  }

  /** Whether the share covers the table: it is of the table, of a node above it, or of the base. */
  async isTableSharedByBaseShare(shareId: string, tableId: string): Promise<boolean> {
    const baseShare = await this.getBaseShareInfo(shareId);
    if (!baseShare) {
      return false;
    }
    return this.checkTableBelongsToShare(tableId, baseShare.baseId, baseShare.nodeId);
  }

  async validBaseSharePermissions(shareId: string, resourceId: string, permissions: Action[]) {
    const sharePermissions = await this.getBaseSharePermissions(shareId, resourceId);
    if (permissions.every((permission) => sharePermissions.includes(permission))) {
      return sharePermissions;
    }
    throw new CustomHttpException(
      `Project share access denied, not allowed to operate ${permissions.join(', ')} on ${resourceId}`,
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: notAllowedOperationI18nKey,
        },
      }
    );
  }

  /**
   * Extract the shareId from the X-Tea-Base-Share header.
   * The header contains the plain shareId set by the frontend (initAxios / SsrApi).
   *
   * Note: Password authentication is handled separately via JWT cookie:
   * - When a share has a password, the user authenticates via POST /share/:shareId/base/auth
   * - A JWT cookie containing { shareId, pwHash } is set for 7 days (a hash bound to the
   *   share and keyed by the JWT secret, never the password itself — a JWT payload is
   *   readable by the browser)
   * - On subsequent requests, ensureBaseShareAuth validates the cookie by comparing the
   *   hash in the JWT with the current DB password (see validateBaseSharePasswordToken).
   * - If the admin changes the password, the old JWT cookie's hash won't match,
   *   causing the user to be redirected to the auth page automatically.
   */
  getBaseShareIdByHeader(shareHeader: string): string | null {
    if (!shareHeader || !shareHeader.startsWith('shr')) {
      return null;
    }
    return shareHeader;
  }

  // Share-view permission methods. Mirrors base-share above but scoped to a
  // single view (tableId + viewId). The X-Tea-Share-View header lets the
  // frontend declare "this request is in share-view context", at which point
  // permissions are derived from shareMeta and the viewer's identity — never
  // from their base/space role.
  async getShareViewInfo(shareId: string) {
    const view = await this.prismaService.view.findFirst({
      where: { shareId, enableShare: true, deletedTime: null },
      select: { id: true, tableId: true, type: true, shareMeta: true },
    });
    if (!view) {
      return null;
    }
    const shareMeta = view.shareMeta ? (JSON.parse(view.shareMeta) as IShareViewMeta) : undefined;
    return {
      shareId,
      viewId: view.id,
      tableId: view.tableId,
      type: view.type as ViewType,
      shareMeta,
    };
  }

  async shareViewRequiresPassword(shareId: string) {
    const info = await this.getShareViewInfo(shareId);
    return !!info?.shareMeta?.password;
  }

  async validateShareViewPasswordToken(shareId: string, token: string) {
    try {
      const payload = await this.jwtService.verifyAsync<{ shareId: string; pwHash: string }>(token);
      if (payload.shareId !== shareId) {
        return false;
      }
      const info = await this.getShareViewInfo(shareId);
      if (!info?.shareMeta?.password) {
        return false;
      }
      return sharePasswordHashMatches(
        this.jwtService,
        shareId,
        info.shareMeta.password,
        payload.pwHash
      );
    } catch {
      return false;
    }
  }

  /** The view share counterpart of baseSharePasswordPresented. */
  async shareViewPasswordPresented(shareId: string, cookieHeader?: string): Promise<boolean> {
    if (!(await this.shareViewRequiresPassword(shareId))) {
      return true;
    }
    const token = cookie.parse(cookieHeader ?? '')[shareId];
    return token ? this.validateShareViewPasswordToken(shareId, token) : false;
  }

  async getShareViewPermissions(shareId: string, resourceId: string) {
    const info = await this.getShareViewInfo(shareId);
    if (!info) {
      throw new CustomHttpException(
        `Share view ${shareId} is not found`,
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
    const table = await getTableMetaWithBaseCached(this.cls, this.prismaService, info.tableId);
    if (!table || !(await this.isProjectActive(table.baseId))) {
      throw new CustomHttpException(
        `Share view ${shareId} is not found`,
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }

    const belongs = await this.checkResourceBelongsToShareView(resourceId, info);
    if (!belongs) {
      this.logger.warn(
        `[ShareView] Resource ${resourceId} is not accessible via share ${shareId}, tableId: ${info.tableId}, viewId: ${info.viewId}`
      );
      throw new CustomHttpException(
        `Resource ${resourceId} is not accessible via share ${shareId}`,
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }

    this.cls.set('shareViewId', shareId);

    // allowEdit + logged-in → full record CRUD (curated by ShareViewEditPermissions)
    // minus globally excluded sensitive actions. Anyone else (anonymous, or
    // allowEdit off) → read-only with optional record|copy.
    // Mirrors base-share allowEdit semantics: scope is tableId; finer view-level
    // write scoping (visible fields, in-filter records) is enforced before the
    // common record/selection write handlers execute.
    if (
      info.shareMeta?.allowEdit &&
      info.shareMeta?.includeRecords &&
      shareViewEditableTypes.has(info.type) &&
      !this.isAnonymous()
    ) {
      return ShareViewEditPermissions.filter((p) => !shareExcludedPermissions.has(p));
    }
    const permissions = [...TemplatePermissions];
    if (info.shareMeta?.allowCopy) {
      permissions.push('record|copy');
    }
    return permissions;
  }

  async validShareViewPermissions(shareId: string, resourceId: string, permissions: Action[]) {
    const sharePermissions = await this.getShareViewPermissions(shareId, resourceId);
    if (permissions.every((permission) => sharePermissions.includes(permission))) {
      return sharePermissions;
    }
    throw new CustomHttpException(
      `Share view access denied, not allowed to operate ${permissions.join(', ')} on ${resourceId}`,
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: notAllowedOperationI18nKey,
        },
      }
    );
  }

  /**
   * The resource targeted by the request must live inside the shared view's
   * table. We only resolve table / view / field here; record-level checks
   * (must satisfy view filter) are enforced inside share endpoints.
   */
  private async checkResourceBelongsToShareView(
    resourceId: string,
    info: { tableId: string; viewId: string }
  ): Promise<boolean> {
    if (resourceId === info.tableId || resourceId === info.viewId) {
      return true;
    }
    const prefix = resourceId.substring(0, 3);
    switch (prefix) {
      case IdPrefix.Table:
        return resourceId === info.tableId;
      case IdPrefix.View:
        return resourceId === info.viewId;
      case IdPrefix.Field: {
        const field = await this.prismaService.field.findUnique({
          where: { id: resourceId, deletedTime: null },
          select: { tableId: true },
        });
        return field?.tableId === info.tableId;
      }
      default:
        return false;
    }
  }

  /** Extract shareId from X-Tea-Share-View header (validation matches base-share). */
  getShareViewIdByHeader(shareHeader: string): string | null {
    return this.getBaseShareIdByHeader(shareHeader);
  }
}
