import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Action } from '@teable/core';
import { generateAccessTokenId, getRandomString, HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  CreateAccessTokenRo,
  RefreshAccessTokenRo,
  UpdateAccessTokenRo,
} from '@teable/openapi';
import { isEqual } from 'lodash';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import { Events } from '../../event-emitter/events';
import { PerformanceCacheService } from '../../performance-cache';
import { generateAccessTokenCacheKey } from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { rowNotFoundAs } from '../../utils/row-not-found';
import { AuditScope } from '../audit/audit-scope';
import { Audit } from '../audit/audit.decorator';
import { AccessTokenModel } from '../model/access-token';
import { AccessTokenLegacyCipherService } from './access-token-legacy-cipher.service';
import {
  SIGN_RANDOM_LENGTH,
  SIGN_TAG_SEPARATOR,
  currentSignTag,
  getAccessToken,
} from './access-token.encryptor';

const lastUsedTimeUpdateIntervalMs = 5 * 60 * 1000;

/**
 * A fresh sign for a new or refreshed token, led by the tag of the pair that seals it: the
 * stored sign then tells which pair issued the token, which the token itself can't (only the
 * holder has it). Validation compares signs as plain strings, so older releases accept it too.
 */
export const generateSign = () =>
  `${currentSignTag()}${SIGN_TAG_SEPARATOR}${getRandomString(SIGN_RANDOM_LENGTH)}`;

/**
 * The client of an access token minted for an agent sandbox's work in one project, which a
 * sandbox's own token asks for (teable-next's TEABLE_TOKEN for a session's agent). It acts as its
 * user within its bases and scopes, and keeps the sandbox's marker (`authSource`), which the
 * strategy sets again for it: everything gated on "the user did this themselves" stays shut.
 * Listed with no one's personal access tokens, as every token with a client is not.
 */
export const SANDBOX_ACCESS_TOKEN_CLIENT_ID = 'sandbox';

// Settings an update can change; the audit row records each one that did, before and after.
const auditedTokenSettings = [
  'name',
  'description',
  'scopes',
  'spaceIds',
  'baseIds',
  'hasFullAccess',
] as const;

const accessTokenNotFound = () =>
  new CustomHttpException('Access token not found', HttpErrorCode.NOT_FOUND);

const shouldUpdateLastUsedTime = (
  lastUsedTime: Date | string | null | undefined,
  now: Date
): boolean => {
  if (!lastUsedTime) return true;
  return now.getTime() - new Date(lastUsedTime).getTime() >= lastUsedTimeUpdateIntervalMs;
};

@Injectable()
export class AccessTokenService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly accessTokenModel: AccessTokenModel,
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly audit: AuditScope,
    private readonly legacyCipher: AccessTokenLegacyCipherService
  ) {}

  private transformAccessTokenEntity<
    T extends {
      description?: string | null;
      scopes: string;
      spaceIds: string | null;
      baseIds: string | null;
      createdTime?: Date;
      lastUsedTime?: Date | null;
      expiredTime?: Date;
      hasFullAccess?: boolean | null;
    },
  >(accessTokenEntity: T) {
    const {
      scopes,
      spaceIds,
      baseIds,
      createdTime,
      lastUsedTime,
      expiredTime,
      description,
      hasFullAccess,
    } = accessTokenEntity;
    return {
      ...accessTokenEntity,
      description: description || undefined,
      scopes: JSON.parse(scopes) as Action[],
      spaceIds: spaceIds ? (JSON.parse(spaceIds) as string[]) : undefined,
      baseIds: baseIds ? (JSON.parse(baseIds) as string[]) : undefined,
      createdTime: createdTime?.toISOString(),
      lastUsedTime: lastUsedTime?.toISOString(),
      expiredTime: expiredTime?.toISOString(),
      hasFullAccess: hasFullAccess ?? undefined,
    };
  }

  async validate(splitAccessTokenObj: { accessTokenId: string; sign: string }) {
    const { accessTokenId, sign } = splitAccessTokenObj;
    const accessTokenEntity = await this.accessTokenModel.getAccessTokenRawById(accessTokenId);
    if (!accessTokenEntity) {
      throw new UnauthorizedException('token not found');
    }
    if (sign !== accessTokenEntity.sign) {
      throw new UnauthorizedException('sign error');
    }
    // expiredTime 1ms tolerance
    if (
      accessTokenEntity.expiredTime &&
      new Date(accessTokenEntity.expiredTime).getTime() < Date.now() + 1000
    ) {
      throw new UnauthorizedException('token expired');
    }
    const now = new Date();
    if (shouldUpdateLastUsedTime(accessTokenEntity.lastUsedTime, now)) {
      const updated = await this.prismaService.accessToken.updateMany({
        where: {
          id: accessTokenId,
          OR: [
            { lastUsedTime: null },
            { lastUsedTime: { lt: new Date(now.getTime() - lastUsedTimeUpdateIntervalMs) } },
          ],
        },
        data: { lastUsedTime: now.toISOString() },
      });
      if (updated.count === 0) {
        const currentToken = await this.prismaService.accessToken.findUnique({
          where: { id: accessTokenId },
          select: { id: true },
        });
        if (!currentToken) {
          await this.performanceCacheService.del(generateAccessTokenCacheKey(accessTokenId));
          throw new UnauthorizedException('token not found');
        }
      }
    }

    return {
      userId: accessTokenEntity.userId,
      accessTokenId: accessTokenEntity.id,
      clientId: accessTokenEntity.clientId ?? undefined,
    };
  }

  async listAccessToken() {
    const userId = this.cls.get('user.id');
    const list = await this.prismaService.accessToken.findMany({
      where: { userId, clientId: null },
      select: {
        id: true,
        name: true,
        description: true,
        scopes: true,
        spaceIds: true,
        baseIds: true,
        hasFullAccess: true,
        createdTime: true,
        expiredTime: true,
        lastUsedTime: true,
        // Only to tell which pair issued it; never leaves this method.
        sign: true,
      },
      orderBy: { createdTime: 'desc' },
    });
    const marks = this.legacyCipher.marksOf(list);
    return list.map(({ sign: _sign, ...token }) => ({
      ...this.transformAccessTokenEntity(token),
      legacyCipher: marks.get(token.id),
    }));
  }

  /**
   * A token minted for an agent sandbox carries the user's identity but not their consent:
   * letting it mint a personal access token would launder that marker away (the PAT
   * strategy sets no `authSource`), so everything gated on "the user did this themselves"
   * would open up to the sandbox.
   */
  private assertNotSandboxCaller() {
    if (this.cls.get('authSource') === 'sandbox') {
      throw new ForbiddenException(
        'Personal access tokens cannot be created from a sandbox session'
      );
    }
  }

  @Audit({
    action: Events.ACCESS_TOKEN_CREATE,
    resourceId: (input: { userId?: string }, ctx) => input.userId ?? ctx.cls.get('user.id')!,
    userId: (input: { userId?: string }, ctx) => input.userId ?? ctx.cls.get('user.id'),
    // Record the token's settings so the audit row shows what access was granted. NEVER the secret:
    // the token `sign` is generated server-side and is not part of the input, so this is safe.
    // `clientId` separates user-created PATs (absent) from the short-lived machine tokens
    // minted for OAuth apps / plugins (present) — analytics listeners rely on it.
    params: (input: CreateAccessTokenRo & { clientId?: string }) => ({
      name: input.name,
      description: input.description,
      scopes: input.scopes,
      spaceIds: input.spaceIds,
      baseIds: input.baseIds,
      expiredTime: input.expiredTime,
      hasFullAccess: input.hasFullAccess,
      clientId: input.clientId,
    }),
    // Machine tokens are re-minted every 10 minutes for as long as an OAuth app or
    // plugin session stays alive — the exchange is automatic, not something the user did,
    // so it is noise in the audit log (it outnumbered real PAT creations 10:1). The user's
    // consent is already audited once as OAUTH_APP_AUTHORIZE / plugin install; only
    // user-created PATs get an ACCESS_TOKEN_CREATE row.
    emit: (_result: unknown, input: { clientId?: string }) => !input.clientId,
  })
  async createAccessToken(
    createAccessToken: CreateAccessTokenRo & { clientId?: string; userId?: string }
  ) {
    this.assertNotSandboxCaller();
    const userId = createAccessToken.userId ?? this.cls.get('user.id')!;
    const { name, description, scopes, spaceIds, baseIds, expiredTime, clientId, hasFullAccess } =
      createAccessToken;
    const id = generateAccessTokenId();
    const sign = generateSign();
    // Sealed before anything is stored: a key/iv that can't encrypt leaves no unusable row behind.
    const token = getAccessToken(id, sign);
    const accessTokenEntity = await this.prismaService.txClient().accessToken.create({
      data: {
        id,
        name,
        description,
        scopes: JSON.stringify(scopes),
        spaceIds: spaceIds === null ? null : JSON.stringify(spaceIds),
        baseIds: baseIds === null ? null : JSON.stringify(baseIds),
        userId,
        sign,
        clientId,
        expiredTime: new Date(expiredTime).toISOString(),
        hasFullAccess,
      },
      select: {
        id: true,
        name: true,
        description: true,
        scopes: true,
        spaceIds: true,
        baseIds: true,
        expiredTime: true,
        createdTime: true,
        lastUsedTime: true,
        hasFullAccess: true,
      },
    });
    return {
      ...this.transformAccessTokenEntity(accessTokenEntity),
      token,
    };
  }

  @Audit({
    action: Events.ACCESS_TOKEN_DELETE,
    resourceId: (_id: string, ctx) => ctx.cls.get('user.id') as string,
    params: (id: string) => ({ accessTokenId: id }),
    emit: true,
  })
  async deleteAccessToken(id: string) {
    const userId = this.cls.get('user.id');
    await this.prismaService.accessToken
      .delete({
        where: { id, userId },
      })
      .catch(rowNotFoundAs(accessTokenNotFound));
  }

  async refreshAccessToken(id: string, refreshAccessTokenRo?: RefreshAccessTokenRo) {
    this.assertNotSandboxCaller();
    const userId = this.cls.get('user.id');

    const sign = generateSign();
    // Sealed before the stored sign changes: a key/iv that can't encrypt leaves the old token
    // working instead of replacing it with one nobody received.
    const token = getAccessToken(id, sign);
    const expiredTime = refreshAccessTokenRo?.expiredTime;
    const accessTokenEntity = await this.prismaService.accessToken
      .update({
        where: { id, userId },
        data: {
          sign,
          expiredTime: expiredTime ? new Date(expiredTime).toISOString() : undefined,
        },
        select: {
          id: true,
          name: true,
          description: true,
          scopes: true,
          spaceIds: true,
          baseIds: true,
          expiredTime: true,
          lastUsedTime: true,
        },
      })
      .catch(rowNotFoundAs(accessTokenNotFound));
    await this.performanceCacheService.del(generateAccessTokenCacheKey(id));
    // The new expiry only: the regenerated token itself never goes into the audit log.
    await this.audit.emitAtomic({
      action: 'access-token.refresh',
      resourceId: id,
      params: {
        accessTokenId: id,
        name: accessTokenEntity.name,
        expiredTime: accessTokenEntity.expiredTime?.toISOString(),
      },
    });
    return {
      ...this.transformAccessTokenEntity(accessTokenEntity),
      token,
    };
  }

  async updateAccessToken(id: string, updateAccessToken: UpdateAccessTokenRo) {
    const userId = this.cls.get('user.id');
    const { name, description, scopes, spaceIds, baseIds, hasFullAccess } = updateAccessToken;
    const previous = await this.prismaService.accessToken.findFirst({
      where: { id, userId },
      select: {
        name: true,
        description: true,
        scopes: true,
        spaceIds: true,
        baseIds: true,
        hasFullAccess: true,
      },
    });
    const accessTokenEntity = await this.prismaService.accessToken
      .update({
        where: { id, userId },
        data: {
          name,
          description,
          scopes: JSON.stringify(scopes),
          spaceIds: spaceIds === null ? null : JSON.stringify(spaceIds),
          baseIds: baseIds === null ? null : JSON.stringify(baseIds),
          hasFullAccess,
        },
        select: {
          id: true,
          name: true,
          description: true,
          scopes: true,
          spaceIds: true,
          baseIds: true,
          hasFullAccess: true,
        },
      })
      .catch(rowNotFoundAs(accessTokenNotFound));
    await this.performanceCacheService.del(generateAccessTokenCacheKey(id));
    const updated = this.transformAccessTokenEntity(accessTokenEntity);
    await this.auditAccessTokenUpdate(
      id,
      previous && this.transformAccessTokenEntity(previous),
      updated
    );
    return updated;
  }

  /** One row per update that changed a setting, with each changed setting before and after. */
  private async auditAccessTokenUpdate(
    id: string,
    previous: Record<(typeof auditedTokenSettings)[number], unknown> | null,
    updated: Record<(typeof auditedTokenSettings)[number], unknown> & { name: string }
  ) {
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const key of auditedTokenSettings) {
      const before = previous?.[key] ?? null;
      const after = updated[key] ?? null;
      if (!isEqual(before, after)) changes[key] = { before, after };
    }
    if (Object.keys(changes).length === 0) return;
    await this.audit.emitAtomic({
      action: 'access-token.update',
      resourceId: id,
      params: { accessTokenId: id, name: updated.name, changes },
    });
  }

  async getAccessToken(accessTokenId: string) {
    const userId = this.cls.get('user.id');
    const item = await this.prismaService.accessToken
      .findFirstOrThrow({
        where: { userId, id: accessTokenId },
        select: {
          id: true,
          name: true,
          description: true,
          scopes: true,
          spaceIds: true,
          baseIds: true,
          createdTime: true,
          expiredTime: true,
          lastUsedTime: true,
          hasFullAccess: true,
        },
      })
      .catch(rowNotFoundAs(accessTokenNotFound));
    const res = this.transformAccessTokenEntity(item);
    // filter deleted spaceIds and baseIds
    const { spaceIds, baseIds } = res;
    let filteredSpaceIds: string[] | undefined;
    let filteredBaseIds: string[] | undefined;
    if (spaceIds) {
      const spaces = await this.prismaService.space.findMany({
        where: { id: { in: spaceIds }, deletedTime: null },
        select: { id: true },
      });
      filteredSpaceIds = spaces.map((space) => space.id);
    }
    if (baseIds) {
      const bases = await this.prismaService.base.findMany({
        where: { id: { in: baseIds }, deletedTime: null },
        select: { id: true },
      });
      filteredBaseIds = bases.map((base) => base.id);
    }
    return {
      ...res,
      spaceIds: filteredSpaceIds,
      baseIds: filteredBaseIds,
    };
  }
}
