import type { ExecutionContext } from '@nestjs/common';
import { ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ANONYMOUS_USER_ID,
  HttpErrorCode,
  IdPrefix,
  isAnonymous,
  isRobot,
  type Action,
} from '@teable/core';
import cookie from 'cookie';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../../custom.exception';
import type { IClsStore } from '../../../types/cls';
import { AllowAnonymousType, IS_ALLOW_ANONYMOUS } from '../decorators/allow-anonymous.decorator';
import {
  BASE_SHARE_DENIED_MESSAGE,
  IS_ALLOW_BASE_SHARE,
} from '../decorators/allow-base-share.decorator';
import { IS_DISABLED_PERMISSION } from '../decorators/disabled-permission.decorator';
import { ANY_PERMISSIONS_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import type { IResourceMeta } from '../decorators/resource_meta.decorator';
import { RESOURCE_META } from '../decorators/resource_meta.decorator';
import { IS_TOKEN_ACCESS } from '../decorators/token.decorator';
import { PermissionService } from '../permission.service';
import { getTemplateHeader, getBaseShareHeader, getShareViewHeader } from '../utils';

const i18nKeyCheckIdNotExist = 'httpErrors.permission.checkIdNotExist';
const shareViewCommonWritePermissions = new Set<Action>([
  'record|create',
  'record|update',
  'record|delete',
]);
// Endpoint rules for X-Tea-Share-View. Each rule pairs a path family with the
// permission(s) that family declares. The header is rejected on any path that
// doesn't match a rule, so adding a path requires explicit consideration of
// what permission set the share-view permission model already grants.
const shareViewEndpointRules: { regex: RegExp; permissions: Set<Action> }[] = [
  {
    // Common record/selection writes — scope-checked by ShareViewScopeService
    // before each handler executes.
    regex: /^\/api\/table\/[^/]+\/(?:record|selection)(?:\/|$)/,
    permissions: shareViewCommonWritePermissions,
  },
  {
    // undo-redo replays the share editor's own op history. The values it
    // writes are bounded by what the editor was already allowed to write
    // originally (each historical op passed ShareViewScopeService). Only
    // needs table|read because the handler reads the user's undo stack.
    regex: /^\/api\/table\/[^/]+\/undo-redo(?:\/|$)/,
    permissions: new Set<Action>(['table|read']),
  },
];
// Path params naming the node resource a project-level route acts on.
const baseShareScopedParams = ['tableId', 'appId', 'workflowId', 'routineId'] as const;

@Injectable()
export class PermissionGuard {
  private readonly logger = new Logger(PermissionGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly cls: ClsService<IClsStore>,
    private readonly permissionService: PermissionService
  ) {}

  protected defaultResourceId(context: ExecutionContext): string | undefined {
    const req = context.switchToHttp().getRequest();
    // before check baseId, as users can be individually invited into the base.
    return req.params.baseId || req.params.spaceId || req.params.tableId;
  }

  protected getResourceId(context: ExecutionContext): string | undefined {
    const resourceMeta = this.reflector.getAllAndOverride<IResourceMeta | undefined>(
      RESOURCE_META,
      [context.getHandler(), context.getClass()]
    );
    const req = context.switchToHttp().getRequest();

    if (resourceMeta) {
      const { type, position } = resourceMeta;
      return req?.[position]?.[type];
    }
  }

  // User-level rights (space creation, cross-tenant listing, user integrations):
  // any signed-in user holds them, tokens only with the matching scope, and robot
  // identities and base-scoped user tokens never, since their authority is confined
  // to tempAuthBaseId.
  private async userLevelPermission(action: Action) {
    if (isRobot(this.cls.get('user.id')) || this.cls.get('baseScopedUserToken')) {
      return false;
    }
    const accessTokenId = this.cls.get('accessTokenId');
    if (accessTokenId) {
      const { scopes } = await this.permissionService.getAccessToken(accessTokenId);
      return scopes.includes(action);
    }
    return true;
  }

  protected async templatePermissionCheck(context: ExecutionContext, templateHeader?: string) {
    if (templateHeader) {
      const templateId = this.permissionService.getTemplateIdByHeader(templateHeader);
      if (!templateId) {
        throw new CustomHttpException(
          `Template header is invalid`,
          this.isAnonymous() ? HttpErrorCode.UNAUTHORIZED : HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.permission.templateHeaderInvalid',
            },
          }
        );
      }
    }
    const resourceId = this.getResourceId(context) || this.defaultResourceId(context);
    if (!resourceId) {
      throw new CustomHttpException(
        `Template permission check ID does not exist`,
        this.isAnonymous() ? HttpErrorCode.UNAUTHORIZED : HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: i18nKeyCheckIdNotExist,
          },
        }
      );
    }
    const permissions = this.reflector.getAllAndOverride<Action[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permissions?.length) {
      throw new ForbiddenException('Template permissions are required');
    }
    const ownPermissions = await this.permissionService.validTemplatePermissions(
      resourceId,
      permissions
    );
    this.cls.set('permissions', ownPermissions);
    return true;
  }

  protected async baseSharePermissionCheck(context: ExecutionContext, shareId: string) {
    await this.ensureBaseShareAuth(context, shareId);
    // A route under /base/:baseId answers for the base, so it stays the resource here even when
    // the path also names a table: getBaseShareResourceId lets it through only if it is marked
    // @AllowBaseShare(), and only then narrows the check to that table.
    const { baseId } = context.switchToHttp().getRequest().params ?? {};
    const resourceId = this.getResourceId(context) || this.defaultResourceId(context);
    if (!resourceId) {
      throw new CustomHttpException(
        `Project share permission check ID does not exist`,
        this.isAnonymous() ? HttpErrorCode.UNAUTHORIZED : HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: i18nKeyCheckIdNotExist,
          },
        }
      );
    }
    const permissions = this.reflector.getAllAndOverride<Action[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permissions?.length) {
      throw new ForbiddenException('Project share permissions are required');
    }
    const shareResourceId = this.getBaseShareResourceId(context, resourceId);
    const ownPermissions = await this.permissionService.validBaseSharePermissions(
      shareId,
      shareResourceId,
      permissions
    );
    // The share covers what the path names; a base the path names must be the share's as well.
    const shareBaseId = this.cls.get('baseShare')?.baseId;
    const pathBaseId = baseId ?? (shareResourceId === resourceId ? undefined : resourceId);
    if (pathBaseId && pathBaseId !== shareBaseId) {
      throw new CustomHttpException(
        `Resource ${pathBaseId} is not accessible via share ${shareId}`,
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
    this.cls.set('baseShareId', shareId);
    // Preserve logged-in user identity for allowEdit; fall back to anonymous
    const currentUserId = this.cls.get('user.id');
    if (!currentUserId || isAnonymous(currentUserId)) {
      this.cls.set('user', {
        id: ANONYMOUS_USER_ID,
        name: ANONYMOUS_USER_ID,
        email: '',
      });
      this.cls.set('recordInitiator', undefined);
    }
    this.cls.set('permissions', ownPermissions);
    return true;
  }

  /**
   * What a project share is checked against on this route. A project-level route answers for
   * the whole base while the share may cover one node, so it is refused unless marked
   * @AllowBaseShare(); the table, app, workflow or routine it names in the path is then what
   * the share has to cover. Any other route is open unless marked @DenyBaseShare().
   */
  private getBaseShareResourceId(context: ExecutionContext, resourceId: string): string {
    const isProjectLevel = resourceId.startsWith(IdPrefix.Base);
    const allowed =
      this.reflector.getAllAndOverride<boolean | undefined>(IS_ALLOW_BASE_SHARE, [
        context.getHandler(),
        context.getClass(),
      ]) ?? !isProjectLevel;
    if (!allowed) {
      throw new CustomHttpException(BASE_SHARE_DENIED_MESSAGE, HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.permission.notAllowedOperation',
        },
      });
    }
    if (!isProjectLevel) {
      return resourceId;
    }
    const { params } = context.switchToHttp().getRequest();
    return baseShareScopedParams.map((key) => params?.[key]).find(Boolean) ?? resourceId;
  }

  private async ensureBaseShareAuth(context: ExecutionContext, shareId: string) {
    const requirePassword = await this.permissionService.baseShareRequiresPassword(shareId);
    if (!requirePassword) {
      return;
    }
    const req = context.switchToHttp().getRequest();
    const cookies = cookie.parse(req.headers.cookie ?? '');
    const token = cookies[shareId];
    if (!token) {
      throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
    }
    const valid = await this.permissionService.validateBaseSharePasswordToken(shareId, token);
    if (!valid) {
      throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
    }
  }

  protected async shareViewPermissionCheck(context: ExecutionContext, shareId: string) {
    await this.ensureShareViewAuth(context, shareId);
    const resourceId = this.getResourceId(context) || this.defaultResourceId(context);
    if (!resourceId) {
      throw new CustomHttpException(
        `Share view permission check ID does not exist`,
        this.isAnonymous() ? HttpErrorCode.UNAUTHORIZED : HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: i18nKeyCheckIdNotExist,
          },
        }
      );
    }
    const permissions = this.reflector.getAllAndOverride<Action[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permissions?.length) {
      throw new ForbiddenException('Share view permissions are required');
    }
    const ownPermissions = await this.permissionService.validShareViewPermissions(
      shareId,
      resourceId,
      permissions
    );
    // Preserve logged-in user identity for allowEdit; fall back to anonymous
    const currentUserId = this.cls.get('user.id');
    if (!currentUserId || isAnonymous(currentUserId)) {
      this.cls.set('user', {
        id: ANONYMOUS_USER_ID,
        name: ANONYMOUS_USER_ID,
        email: '',
      });
      this.cls.set('recordInitiator', undefined);
    }
    this.cls.set('permissions', ownPermissions);
    return true;
  }

  private async ensureShareViewAuth(context: ExecutionContext, shareId: string) {
    const requirePassword = await this.permissionService.shareViewRequiresPassword(shareId);
    if (!requirePassword) {
      return;
    }
    const req = context.switchToHttp().getRequest();
    const cookies = cookie.parse(req.headers.cookie ?? '');
    const token = cookies[shareId];
    if (!token) {
      throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
    }
    const valid = await this.permissionService.validateShareViewPasswordToken(shareId, token);
    if (!valid) {
      throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
    }
  }

  private async resourcePermission(resourceId: string | undefined, permissions: Action[]) {
    if (!resourceId) {
      throw new CustomHttpException(
        `Permission check ID does not exist`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: i18nKeyCheckIdNotExist,
          },
        }
      );
    }
    const accessTokenId = this.cls.get('accessTokenId');
    const ownPermissions = await this.permissionService.validPermissions(
      resourceId,
      permissions,
      accessTokenId
    );
    this.cls.set('permissions', ownPermissions);
    return true;
  }

  protected async instancePermissionChecker(action: Action) {
    const isAdmin = this.cls.get('user.isAdmin');

    if (!isAdmin) {
      throw new CustomHttpException(`User is not an admin`, HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.permission.userNotAdmin',
        },
      });
    }

    // A base-scoped internal token (execute-script hands one to user code) carries its
    // user's real identity, admin flag included, but is confined to tempAuthBaseId.
    if (this.cls.get('tempAuthBaseId')) {
      throw new CustomHttpException(
        `Base-scoped token cannot perform ${action}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedOperation',
          },
        }
      );
    }

    // An AI chat's sandbox token acts as its user, admin flag included, and the agent holding
    // it can be steered by what it reads: instance administration stays with the admin's own
    // session. (System skills are managed through SkillsService, not through here.)
    if (this.cls.get('authSource') === 'sandbox') {
      throw new CustomHttpException(
        `Sandbox token cannot perform ${action}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedOperation',
          },
        }
      );
    }

    const accessTokenId = this.cls.get('accessTokenId');
    if (accessTokenId) {
      const { scopes } = await this.permissionService.getAccessToken(accessTokenId);
      const allowConfig = scopes.includes(action);
      if (!allowConfig) {
        throw new CustomHttpException(
          `Access token does not have ${action} permission`,
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.permission.accessTokenNoPermission',
            },
          }
        );
      }
    }
    return true;
  }

  /**
   * Enforce personal-access-token restrictions for guards that took over
   * permission checking from this global guard via @DisabledPermission (the EE
   * authority-matrix guards). A token's scope + resource access are a hard
   * upper bound: role- or matrix-derived permissions may only narrow the
   * effective set, never widen it past what the token was granted. This mirrors
   * the intersection this guard applies in getPermissions()/validPermissions(),
   * and the token handling already present in AuthorityBaseGuard.
   *
   * @param ownPermissions the permission set the caller resolved from the
   *   user's role or the authority matrix (the ceiling before the token).
   * @returns
   *   - `{ handled: false }` — the request is not token-authenticated; the
   *     caller keeps its own decision and manages cls.permissions itself.
   *   - `{ handled: true, authorized }` — token-authenticated; the caller must
   *     return `authorized`. cls.permissions is set to `ownPermissions ∩ token
   *     scope`. Throws when a required permission is outside the token scope, or
   *     when getPermissionsByAccessToken rejects the resource as outside the
   *     token's spaceIds/baseIds.
   */
  protected async narrowPermissionsByAccessToken(
    context: ExecutionContext,
    resourceId: string,
    ownPermissions: Action[],
    requiredPermissions: Action[] | undefined
  ): Promise<{ handled: boolean; authorized?: boolean }> {
    const accessTokenId = this.cls.get('accessTokenId');
    // Token-authenticated endpoint that declares no @Permissions: allowed only
    // when explicitly opted in via @TokenAccess, matching permissionCheck(),
    // which holds a base-scoped user token to the same routes.
    if (!requiredPermissions?.length) {
      if (!accessTokenId && !this.cls.get('baseScopedUserToken')) {
        return { handled: false };
      }
      return {
        handled: true,
        authorized: this.reflector.getAllAndOverride<boolean>(IS_TOKEN_ACCESS, [
          context.getHandler(),
          context.getClass(),
        ]),
      };
    }
    if (!accessTokenId) {
      return { handled: false };
    }
    // getPermissionsByAccessToken throws when resourceId is outside the token's
    // spaceIds/baseIds — this is what enforces the token's resource access range
    // on routes where the global guard was disabled.
    const tokenScopes = (await this.permissionService.getPermissionsByAccessToken(
      resourceId,
      accessTokenId
    )) as Action[];
    const narrowed = ownPermissions.filter((permission) => tokenScopes.includes(permission));
    this.cls.set('permissions', narrowed);
    const notAllowed = requiredPermissions.find((permission) => !narrowed.includes(permission));
    if (notAllowed) {
      throw new CustomHttpException(
        `Not allowed to perform ${notAllowed}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedOperation',
          },
        }
      );
    }
    return { handled: true, authorized: true };
  }

  /**
   * Boolean convenience over narrowPermissionsByAccessToken for callers whose
   * own decision is already "allow": returns the token verdict when a token is
   * present, and true (keep the caller's allow) otherwise.
   */
  protected async allowUnlessAccessTokenNarrows(
    context: ExecutionContext,
    resourceId: string,
    ownPermissions: Action[],
    requiredPermissions: Action[] | undefined
  ): Promise<boolean> {
    const decision = await this.narrowPermissionsByAccessToken(
      context,
      resourceId,
      ownPermissions,
      requiredPermissions
    );
    return decision.handled ? !!decision.authorized : true;
  }

  protected async permissionCheck(context: ExecutionContext) {
    const permissions = this.reflector.getAllAndOverride<Action[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const anyPermissions = this.reflector.getAllAndOverride<Action[][] | undefined>(
      ANY_PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()]
    );
    const resourceId = this.getResourceId(context) || this.defaultResourceId(context);
    const accessTokenId = this.cls.get('accessTokenId');
    if ((accessTokenId || this.cls.get('baseScopedUserToken')) && !permissions?.length) {
      // Pre-checking of tokens
      // The token can only access interfaces that are restricted by permissions or have a token access indicator.
      // A base-scoped token carrying a real user (handed to user code) is held to the same surface.
      return this.reflector.getAllAndOverride<boolean>(IS_TOKEN_ACCESS, [
        context.getHandler(),
        context.getClass(),
      ]);
    }

    if (!permissions?.length) {
      return true;
    }
    if (anyPermissions?.length) {
      try {
        return await this.checkPermissions(resourceId, permissions);
      } catch (error) {
        for (const permissionGroup of anyPermissions) {
          try {
            return await this.checkPermissions(resourceId, permissionGroup);
          } catch {
            // Try the next alternative and preserve the primary error if all alternatives fail.
          }
        }
        throw error;
      }
    }
    return await this.checkPermissions(resourceId, permissions);
  }

  private async checkPermissions(resourceId: string | undefined, permissions: Action[]) {
    // instance permission check
    if (permissions?.includes('instance|update')) {
      return this.instancePermissionChecker('instance|update');
    }
    if (permissions?.includes('instance|read')) {
      return this.instancePermissionChecker('instance|read');
    }
    if (permissions?.includes('space|create')) {
      return await this.userLevelPermission('space|create');
    }
    if (permissions?.includes('base|read_all')) {
      return await this.userLevelPermission('base|read_all');
    }
    if (!resourceId && permissions?.includes('space|read')) {
      return await this.userLevelPermission('space|read');
    }

    if (permissions?.includes('user|integrations')) {
      return await this.userLevelPermission('user|integrations');
    }

    if (permissions?.includes('user|notifications_send')) {
      return await this.userLevelPermission('user|notifications_send');
    }

    // resource permission check
    return await this.resourcePermission(resourceId, permissions);
  }

  private isAnonymous() {
    return isAnonymous(this.cls.get('user.id'));
  }

  /**
   * Try to perform base share permission check if shareId can be extracted from header.
   * @returns true if check passed, undefined if no valid shareId found in header
   */
  private async tryBaseSharePermissionCheck(
    context: ExecutionContext,
    baseShareHeader: string | undefined
  ): Promise<boolean | undefined> {
    if (!baseShareHeader) {
      return undefined;
    }
    const shareId = this.permissionService.getBaseShareIdByHeader(baseShareHeader);
    if (!shareId) {
      return undefined;
    }
    // Skip share path for endpoints without @Permissions (e.g. /user/me),
    // otherwise baseSharePermissionCheck throws ForbiddenException.
    const permissions = this.reflector.getAllAndOverride<Action[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permissions?.length) {
      return undefined;
    }
    // Skip share check when the target resource is outside the share scope.
    // e.g. space-level endpoints (GET /space, POST /share/:id/base/copy with spaceId in body)
    // should use the user's own permissions, not the share's.
    const resourceId = this.getResourceId(context) || this.defaultResourceId(context);
    if (!resourceId || resourceId.startsWith(IdPrefix.Space)) {
      return undefined;
    }
    return await this.baseSharePermissionCheck(context, shareId);
  }

  /**
   * Same shape as tryBaseSharePermissionCheck, but for X-Tea-Share-View.
   * When present, the user's effective permissions on common endpoints are
   * derived entirely from the share view — never from their base/space role.
   */
  private async tryShareViewPermissionCheck(
    context: ExecutionContext,
    shareViewHeader: string | undefined
  ): Promise<boolean | undefined> {
    if (!shareViewHeader) {
      return undefined;
    }
    const shareId = this.permissionService.getShareViewIdByHeader(shareViewHeader);
    if (!shareId) {
      return undefined;
    }
    const permissions = this.reflector.getAllAndOverride<Action[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permissions?.length) {
      return undefined;
    }

    // X-Tea-Share-View is only a write sandbox for the common table surface.
    // Common reads (GET and POST socket/doc-ids), comments, copy, duplicate,
    // and other mixed read/write actions must use dedicated share endpoints
    // because only those endpoints apply view filters and hidden-field masks.
    // undo-redo is whitelisted separately (see shareViewEndpointRules).
    const req = context.switchToHttp().getRequest();
    const method = req.method as string;
    const path = (req.path as string | undefined) ?? '';
    const allowedMethod = ['POST', 'PATCH', 'DELETE'].includes(method);
    const matchedRule = shareViewEndpointRules.find((rule) => rule.regex.test(path));
    const allowedPermissions = matchedRule
      ? permissions.every((permission) => matchedRule.permissions.has(permission))
      : false;
    if (!allowedMethod || !matchedRule || !allowedPermissions) {
      throw new CustomHttpException(
        'This endpoint cannot be used with X-Tea-Share-View',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedOperation',
          },
        }
      );
    }

    const resourceId = this.getResourceId(context) || this.defaultResourceId(context);
    if (!resourceId || resourceId.startsWith(IdPrefix.Space)) {
      return undefined;
    }
    return await this.shareViewPermissionCheck(context, shareId);
  }

  /**
   * Resolve RESOURCE-level permission using resource-specific auth
   * (base share > share view > template).
   * @returns true if resolved, undefined if no valid auth header found
   */
  private async resolveResourcePermission(
    context: ExecutionContext,
    baseShareHeader: string | undefined,
    shareViewHeader: string | undefined,
    templateHeader: string | undefined
  ): Promise<boolean | undefined> {
    if (baseShareHeader) {
      const result = await this.tryBaseSharePermissionCheck(context, baseShareHeader);
      if (result !== undefined) return result;
    }
    if (shareViewHeader) {
      const result = await this.tryShareViewPermissionCheck(context, shareViewHeader);
      if (result !== undefined) return result;
    }
    if (templateHeader) {
      return this.templatePermissionCheck(context, templateHeader);
    }
    return undefined;
  }

  /**
   * Resolve permission for anonymous users.
   * Falls back to template check or allows USER-level anonymous access.
   */
  private async resolveAnonymousPermission(
    context: ExecutionContext,
    allowAnonymousType: AllowAnonymousType | undefined
  ): Promise<boolean> {
    if (allowAnonymousType === AllowAnonymousType.PUBLIC) {
      return this.templatePermissionCheck(context);
    }
    if (allowAnonymousType === AllowAnonymousType.USER) {
      return true;
    }
    throw new UnauthorizedException();
  }

  /**
   * Fallback permission check for PUBLIC endpoints when normal check fails.
   * Tries base share, then share view, then template, re-throws original error if all fail.
   */
  private async resolvePublicFallback(
    context: ExecutionContext,
    baseShareHeader: string | undefined,
    shareViewHeader: string | undefined,
    originalError: unknown
  ): Promise<boolean> {
    const baseShareResult = await this.tryBaseShareFallback(context, baseShareHeader);
    if (baseShareResult !== undefined) return baseShareResult;

    const shareViewResult = await this.tryShareViewFallback(context, shareViewHeader);
    if (shareViewResult !== undefined) return shareViewResult;

    this.logger.log('Fallback to template permission check');
    try {
      return await this.templatePermissionCheck(context);
    } catch (e: unknown) {
      const error = e as Error;
      this.logger.error(`Template fallback failed: ${error.message}`, error.stack);
      throw originalError;
    }
  }

  /**
   * Try base share as a fallback, swallowing errors (returns undefined on failure).
   */
  private async tryBaseShareFallback(
    context: ExecutionContext,
    baseShareHeader: string | undefined
  ): Promise<boolean | undefined> {
    if (!baseShareHeader) return undefined;
    const shareId = this.permissionService.getBaseShareIdByHeader(baseShareHeader);
    if (!shareId) return undefined;

    this.logger.log('Fallback to base share permission check');
    try {
      return await this.baseSharePermissionCheck(context, shareId);
    } catch (e) {
      this.logger.error(`Base share fallback failed: ${e}`);
      return undefined;
    }
  }

  private async tryShareViewFallback(
    context: ExecutionContext,
    shareViewHeader: string | undefined
  ): Promise<boolean | undefined> {
    if (!shareViewHeader) return undefined;
    const shareId = this.permissionService.getShareViewIdByHeader(shareViewHeader);
    if (!shareId) return undefined;

    this.logger.log('Fallback to share view permission check');
    try {
      return await this.shareViewPermissionCheck(context, shareId);
    } catch (e) {
      this.logger.error(`Share view fallback failed: ${e}`);
      return undefined;
    }
  }

  /**
   * Permission check with public/share/template fallback.
   *
   * Priority flow:
   *   1. RESOURCE-level: exclusively use resource-specific auth (base share > share view > template)
   *   2. Share link check — when share header is present, share permissions are the ceiling
   *      for ALL users (anonymous or authenticated), so personal role never exceeds the link
   *   3. Anonymous user handling (template / USER-level)
   *   4. Authenticated user: standard check, with PUBLIC fallback
   */
  protected async permissionCheckWithPublicFallback(
    context: ExecutionContext,
    permissionCheck: () => Promise<boolean>
  ) {
    const req = context.switchToHttp().getRequest();
    const templateHeader = getTemplateHeader(req);
    const baseShareHeader = getBaseShareHeader(req);
    const shareViewHeader = getShareViewHeader(req);
    const allowAnonymousType = this.reflector.getAllAndOverride<AllowAnonymousType | undefined>(
      IS_ALLOW_ANONYMOUS,
      [context.getHandler(), context.getClass()]
    );

    // 1. RESOURCE-level: exclusively use resource-specific auth (base share > share view > template)
    if (allowAnonymousType === AllowAnonymousType.RESOURCE) {
      const result = await this.resolveResourcePermission(
        context,
        baseShareHeader,
        shareViewHeader,
        templateHeader
      );
      if (result !== undefined) return result;
      // No valid resource auth header — fall through to normal checks
    }

    // 2. Share link — permissions are bounded by the link, regardless of user role
    if (baseShareHeader) {
      const result = await this.tryBaseSharePermissionCheck(context, baseShareHeader);
      if (result !== undefined) return result;
    }
    if (shareViewHeader) {
      const result = await this.tryShareViewPermissionCheck(context, shareViewHeader);
      if (result !== undefined) return result;
    }

    // 3. Anonymous user handling
    if (this.isAnonymous()) {
      return this.resolveAnonymousPermission(context, allowAnonymousType);
    }

    // 4. Authenticated user: standard check, with PUBLIC fallback
    try {
      return await permissionCheck();
    } catch (error) {
      if (allowAnonymousType !== AllowAnonymousType.PUBLIC) throw error;
      return this.resolvePublicFallback(context, baseShareHeader, shareViewHeader, error);
    }
  }

  /**
   * permission step:
   * 1. public decorator sign
   *    full public interface
   * 2. token decorator sign
   *    The token can only access interfaces that are restricted by permissions or have a token access indicator.
   * 3. permissions decorator sign
   *    Decorate what permissions are needed to operate the interface,
   *    if none then it means just logging in is sufficient
   * 4. space create permission check
   *    The space create permission is special, it has nothing to do with resources, but only with users.
   * 5. resource permission check
   *    Because the token is user-generated, the permissions will only be less than the current user,
   *    so first determine the current user permissions
   *    5.1. by user for space
   *    5.2. by access token if exists
   */
  async canActivate(context: ExecutionContext) {
    // public check
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    // disabled check
    const isDisabledPermission = this.reflector.getAllAndOverride<boolean>(IS_DISABLED_PERMISSION, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isDisabledPermission) {
      return true;
    }

    return await this.permissionCheckWithPublicFallback(context, async () => {
      return await this.permissionCheck(context);
    });
  }
}
