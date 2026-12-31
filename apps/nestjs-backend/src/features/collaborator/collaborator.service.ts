/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable sonarjs/no-duplicate-string */
import { Injectable } from '@nestjs/common';
import {
  canManageRole,
  getRandomString,
  HttpErrorCode,
  isRobot,
  Role,
  type IBaseRole,
  type IRole,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  AddBaseCollaboratorRo,
  AddSpaceCollaboratorRo,
  CollaboratorItem,
  IItemBaseCollaboratorUser,
  IListBaseCollaboratorUserRo,
  ListSpaceUniqueCollaboratorVo,
  UniqueCollaboratorItem,
} from '@teable/openapi';
import { CollaboratorType, PrincipalType, SettingKey } from '@teable/openapi';
import { Knex } from 'knex';
import { difference, keyBy, map } from 'lodash';
import { InjectModel } from 'nest-knexjs';
import { ClsService } from 'nestjs-cls';
import { ThresholdConfig, IThresholdConfig } from '../../configs/threshold.config';
import { CustomHttpException } from '../../custom.exception';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import {
  CollaboratorCreateEvent,
  CollaboratorDeleteEvent,
  CollaboratorInvitedEvent,
  CollaboratorUpdateEvent,
  Events,
} from '../../event-emitter/events';
import type { IClsStore } from '../../types/cls';
import { baseDisplayName } from '../../utils/base-name';
import { canGrantRole } from '../../utils/can-grant-role';
import { getMaxLevelRole } from '../../utils/get-max-level-role';
import { getBaseCached } from '../../utils/meta-ancestry-cache';
import { getPublicFullStorageUrl } from '../attachments/plugins/utils';
import { AuditScope } from '../audit/audit-scope';
import { Audit, type IAuditCtx } from '../audit/audit.decorator';
import { SettingService } from '../setting/setting.service';
import { collaboratorHeldBy } from './collaborator-principals';

export type IUniqueCollaboratorRow = {
  principal_type: PrincipalType;
  principal_id: string;
  user_id: string;
  user_name: string;
  user_email: string;
  user_avatar: string | null;
  user_is_system: boolean | null;
  last_sign_time: Date | null;
  space_role: string | null;
  base_count: number | bigint;
  created_time: Date;
};

@Injectable()
export class CollaboratorService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly eventEmitterService: EventEmitterService,
    private readonly audit: AuditScope,
    @InjectModel('CUSTOM_KNEX') private readonly knex: Knex,
    @InjectDbProvider() private readonly dbProvider: IDbProvider,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig,
    private readonly settingService: SettingService
  ) {}

  async isSpaceInvitationDisallowed(): Promise<boolean> {
    const setting = await this.settingService.getSetting([SettingKey.DISALLOW_SPACE_INVITATION]);
    return Boolean(setting?.disallowSpaceInvitation);
  }

  spaceInvitationDisallowedError() {
    return new CustomHttpException(
      'The current instance disallow space invitation by the administrator',
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: 'httpErrors.invitation.disallowSpaceInvitation',
        },
      }
    );
  }

  /**
   * With the admin setting `disallowSpaceInvitation` on, only an instance admin brings people
   * into a space or base, by any path: an email invitation, an invitation link, or adding a
   * collaborator directly (which is also how an authority-matrix role reaches a non-member).
   */
  async checkSpaceInvitation() {
    if (this.cls.get('user')?.isAdmin) {
      return;
    }
    if (await this.isSpaceInvitationDisallowed()) {
      throw this.spaceInvitationDisallowedError();
    }
  }

  // Robot identities never hold collaborator rows (see PermissionService.getSpaceCollaborators).
  private assertNoRobotPrincipal(collaborators: { principalId: string }[]) {
    if (collaborators.some((collaborator) => isRobot(collaborator.principalId))) {
      throw new CustomHttpException(
        'Robot identities cannot be collaborators',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedOperation',
          },
        }
      );
    }
  }

  @Audit({
    action: Events.SPACE_COLLABORATOR_CREATE,
    resourceId: (input: { spaceId: string }) => input.spaceId,
    // Callers without a signed-in user (auto-join on signup) act as the joining principal.
    userId: (input: { createdBy?: string }, ctx: IAuditCtx) =>
      ctx.cls.get('user.id') ?? input.createdBy,
    params: (input: {
      spaceId: string;
      role: IRole;
      collaborators: { principalId: string; principalType: PrincipalType }[];
    }) => ({
      spaceId: input.spaceId,
      role: input.role,
      collaborators: input.collaborators,
    }),
    // The owner row written while creating a space is part of space.create, not a membership change.
    emit: (_result: unknown, input: { skipAudit?: boolean }) => !input.skipAudit,
  })
  async createSpaceCollaborator({
    collaborators,
    spaceId,
    role,
    createdBy,
    skipEvent,
  }: {
    collaborators: {
      principalId: string;
      principalType: PrincipalType;
    }[];
    spaceId: string;
    role: IRole;
    createdBy?: string;
    skipEvent?: boolean;
    skipAudit?: boolean;
  }) {
    this.assertNoRobotPrincipal(collaborators);
    const currentUserId = createdBy || this.cls.get('user.id');
    const exist = await this.prismaService.txClient().collaborator.count({
      where: {
        OR: collaborators.map((collaborator) => ({
          principalId: collaborator.principalId,
          principalType: collaborator.principalType,
        })),
        resourceId: spaceId,
        resourceType: CollaboratorType.Space,
      },
    });
    if (exist) {
      throw new CustomHttpException(
        'Collaborator has already existed in space',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.alreadyExisted',
          },
        }
      );
    }
    if (role === Role.Owner) {
      const userIds = collaborators
        .filter((c) => c.principalType === PrincipalType.User)
        .map((c) => c.principalId);
      await this.validateOwnedSpaceLimit(spaceId, userIds);
    }
    // if has exist base collaborator, then delete it
    const bases = await this.prismaService.txClient().base.findMany({
      where: {
        spaceId,
        deletedTime: null,
      },
    });

    await this.prismaService.txClient().collaborator.deleteMany({
      where: {
        OR: collaborators.map((collaborator) => ({
          principalId: collaborator.principalId,
          principalType: collaborator.principalType,
        })),
        resourceId: { in: bases.map((base) => base.id) },
        resourceType: CollaboratorType.Base,
      },
    });

    await this.prismaService.txClient().collaborator.createMany({
      data: collaborators.map((collaborator) => ({
        id: getRandomString(16),
        resourceId: spaceId,
        resourceType: CollaboratorType.Space,
        roleName: role,
        principalId: collaborator.principalId,
        principalType: collaborator.principalType,
        createdBy: currentUserId!,
      })),
    });
    if (!skipEvent) {
      this.eventEmitterService.emitAsync(
        Events.COLLABORATOR_CREATE,
        new CollaboratorCreateEvent(spaceId)
      );
    }
  }

  protected filterUserResources(
    builder: Knex.QueryBuilder,
    baseId: string,
    spaceId: string,
    includeSpaceProjects?: boolean
  ) {
    if (!includeSpaceProjects) {
      return builder.whereIn('collaborator.resource_id', [baseId, spaceId]);
    }
    const projects = this.knex('base')
      .select('id')
      .where('space_id', spaceId)
      .whereNull('deleted_time');
    return builder.where((db) => {
      db.where('collaborator.resource_id', spaceId).orWhereIn('collaborator.resource_id', projects);
    });
  }

  protected async getBaseCollaboratorBuilder(
    knex: Knex.QueryBuilder,
    baseId: string,
    options?: {
      includeSystem?: boolean;
      search?: string;
      type?: PrincipalType;
      role?: IRole[];
      includeSpaceProjects?: boolean;
      userIds?: string[];
      // Defaults to true. Set false (e.g. for anonymous share views) to avoid
      // turning the picker search into an email-based membership oracle.
      searchByEmail?: boolean;
    }
  ) {
    const base = await getBaseCached(this.cls, this.prismaService.txClient(), baseId);
    if (!base) {
      throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
        localization: { i18nKey: 'httpErrors.base.notFound' },
      });
    }

    const builder = knex
      .from('collaborator')
      .leftJoin('users', 'collaborator.principal_id', 'users.id');
    this.filterUserResources(builder, baseId, base.spaceId, options?.includeSpaceProjects);
    if (options?.userIds) builder.whereIn('users.id', options.userIds);
    const { includeSystem, search, type, role, searchByEmail = true } = options ?? {};
    if (!includeSystem) {
      builder.where((db) => {
        return db.whereNull('users.is_system').orWhere('users.is_system', false);
      });
    }
    if (search) {
      const searchFields: [string, string][] = [['users.name', search]];
      if (searchByEmail) {
        searchFields.push(['users.email', search]);
      }
      this.dbProvider.searchBuilder(builder, searchFields);
    }

    if (role?.length) {
      builder.whereIn('collaborator.role_name', role);
    }
    if (type) {
      builder.where('collaborator.principal_type', type);
    }
  }

  async getTotalBase(
    baseId: string,
    options?: { includeSystem?: boolean; search?: string; type?: PrincipalType; role?: IRole[] }
  ) {
    const builder = this.knex.queryBuilder();
    await this.getBaseCollaboratorBuilder(builder, baseId, options);
    const res = await this.prismaService
      .txClient()
      .$queryRawUnsafe<{ count: number }[]>(
        builder.select(this.knex.raw('COUNT(*) as count')).toQuery()
      );
    return Number(res[0].count);
  }

  protected async getListByBaseBuilder(
    builder: Knex.QueryBuilder,
    options?: {
      includeSystem?: boolean;
      skip?: number;
      take?: number;
      search?: string;
      type?: PrincipalType;
      orderBy?: 'desc' | 'asc';
    }
  ) {
    const { skip = 0, take = 50 } = options ?? {};
    builder.offset(skip);
    builder.limit(take);
    builder.select({
      resource_id: 'collaborator.resource_id',
      role_name: 'collaborator.role_name',
      created_time: 'collaborator.created_time',
      resource_type: 'collaborator.resource_type',
      user_id: 'users.id',
      user_name: 'users.name',
      user_email: 'users.email',
      user_avatar: 'users.avatar',
      user_is_system: 'users.is_system',
      last_sign_time: 'users.last_sign_time',
    });
    builder.orderBy('collaborator.created_time', options?.orderBy ?? 'desc');
  }

  async getListByBase(
    baseId: string,
    options?: {
      includeSystem?: boolean;
      skip?: number;
      take?: number;
      search?: string;
      type?: PrincipalType;
      role?: IRole[];
    }
  ): Promise<CollaboratorItem[]> {
    const builder = this.knex.queryBuilder();
    builder.whereNotNull('users.id');
    await this.getBaseCollaboratorBuilder(builder, baseId, options);
    await this.getListByBaseBuilder(builder, options);
    const collaborators = await this.prismaService.txClient().$queryRawUnsafe<
      {
        resource_id: string;
        role_name: string;
        created_time: Date;
        resource_type: string;
        user_id: string;
        user_name: string;
        user_email: string;
        user_avatar: string;
        user_is_system: boolean | null;
        last_sign_time: Date | null;
      }[]
    >(builder.toQuery());

    return collaborators.map((collaborator) => ({
      type: PrincipalType.User,
      userId: collaborator.user_id,
      userName: collaborator.user_name,
      email: collaborator.user_email,
      avatar: collaborator.user_avatar ? getPublicFullStorageUrl(collaborator.user_avatar) : null,
      role: collaborator.role_name as IRole,
      createdTime: collaborator.created_time.toISOString(),
      lastSignTime: collaborator.last_sign_time?.toISOString() ?? null,
      resourceType: collaborator.resource_type as CollaboratorType,
      isSystem: collaborator.user_is_system || undefined,
    }));
  }

  async getUserCollaboratorsByTableId(
    tableId: string,
    query: {
      containsIn: {
        keys: ('id' | 'name' | 'email' | 'phone')[];
        values: string[];
      };
    }
  ) {
    const { baseId } = await this.prismaService.txClient().tableMeta.findUniqueOrThrow({
      select: { baseId: true },
      where: { id: tableId },
    });

    const builder = this.knex.queryBuilder();
    await this.getBaseCollaboratorBuilder(builder, baseId, {
      includeSystem: true,
    });
    if (query.containsIn) {
      builder.where((db) => {
        const keys = query.containsIn.keys;
        const values = query.containsIn.values;
        keys.forEach((key) => {
          db.orWhereIn('users.' + key, values);
        });
        return db;
      });
    }
    builder.whereNotNull('users.id');
    builder.select({
      id: 'users.id',
      name: 'users.name',
      email: 'users.email',
      avatar: 'users.avatar',
      isSystem: 'users.is_system',
    });

    return this.prismaService.txClient().$queryRawUnsafe<
      {
        id: string;
        name: string;
        email: string;
        avatar: string | null;
        isSystem: boolean | null;
      }[]
    >(builder.toQuery());
  }

  protected async getSpaceCollaboratorBuilder(
    knex: Knex.QueryBuilder,
    spaceId: string,
    options?: {
      includeSystem?: boolean;
      search?: string;
      includeBase?: boolean;
      type?: PrincipalType;
      principalId?: string;
    }
  ): Promise<{
    builder: Knex.QueryBuilder;
    baseMap: Record<string, { name: string; id: string }>;
  }> {
    const { includeSystem, search, type, includeBase, principalId } = options ?? {};

    let baseIds: string[] = [];
    let baseMap: Record<string, { name: string; id: string }> = {};
    if (includeBase) {
      const bases = await this.prismaService.txClient().base.findMany({
        where: { spaceId, deletedTime: null, space: { deletedTime: null } },
      });
      baseIds = map(bases, 'id') as string[];
      baseMap = bases.reduce(
        (acc, base) => {
          acc[base.id] = { name: baseDisplayName(base.name), id: base.id };
          return acc;
        },
        {} as Record<string, { name: string; id: string }>
      );
    }

    const builder = knex
      .from('collaborator')
      .leftJoin('users', 'collaborator.principal_id', 'users.id');

    if (baseIds?.length) {
      builder.whereIn('collaborator.resource_id', [...baseIds, spaceId]);
    } else {
      builder.where('collaborator.resource_id', spaceId);
    }
    if (!includeSystem) {
      builder.where((db) => {
        return db.whereNull('users.is_system').orWhere('users.is_system', false);
      });
    }
    if (search) {
      this.dbProvider.searchBuilder(builder, [
        ['users.name', search],
        ['users.email', search],
      ]);
    }
    if (type) {
      builder.where('collaborator.principal_type', type);
    }
    if (principalId) {
      builder.where('collaborator.principal_id', principalId);
    }
    return { builder, baseMap };
  }

  async getTotalSpace(
    spaceId: string,
    options?: {
      includeSystem?: boolean;
      includeBase?: boolean;
      search?: string;
      type?: PrincipalType;
      principalId?: string;
    }
  ) {
    const builder = this.knex.queryBuilder();
    await this.getSpaceCollaboratorBuilder(builder, spaceId, options);
    const res = await this.prismaService
      .txClient()
      .$queryRawUnsafe<{ count: number }[]>(
        builder.select(this.knex.raw('COUNT(*) as count')).toQuery()
      );
    return Number(res[0].count);
  }

  async getSpaceCollaboratorStats(
    spaceId: string,
    options?: {
      includeSystem?: boolean;
      includeBase?: boolean;
      search?: string;
      type?: PrincipalType;
      principalId?: string;
    }
  ) {
    const [total, uniqTotal] = await Promise.all([
      this.getTotalSpace(spaceId, options),
      this.getUniqSpaceCollaboratorCount(spaceId, options),
    ]);
    return {
      total,
      uniqTotal,
    };
  }

  // Unique principals across space and base collaborators
  protected async getUniqSpaceCollaboratorCount(
    spaceId: string,
    options?: {
      includeSystem?: boolean;
      search?: string;
      type?: PrincipalType;
    }
  ) {
    const uniqBuilder = this.knex.queryBuilder();
    await this.getSpaceCollaboratorBuilder(uniqBuilder, spaceId, { ...options, includeBase: true });
    const uniqRes = await this.prismaService
      .txClient()
      .$queryRawUnsafe<{ count: number }[]>(
        uniqBuilder.select(this.knex.raw('COUNT(DISTINCT users.id) as count')).toQuery()
      );
    return Number(uniqRes[0].count);
  }

  // Select per-principal columns on the row-level builder and return their
  // aliases so the grouping query can group by them. EE adds department and
  // billable columns here.
  protected decorateUniqueListInnerBuilder(builder: Knex.QueryBuilder, _spaceId: string): string[] {
    builder.select({
      user_id: 'users.id',
      user_name: 'users.name',
      user_email: 'users.email',
      user_avatar: 'users.avatar',
      user_is_system: 'users.is_system',
      last_sign_time: 'users.last_sign_time',
    });
    return [
      'user_id',
      'user_name',
      'user_email',
      'user_avatar',
      'user_is_system',
      'last_sign_time',
    ];
  }

  // Keep the list consistent with getUniqSpaceCollaboratorCount, which only
  // counts resolvable users: rows whose principal no longer resolves must not
  // form ghost groups. EE relaxes this to also admit departments.
  protected excludeDanglingUniquePrincipals(builder: Knex.QueryBuilder) {
    builder.whereNotNull('users.id');
  }

  protected mapUniqueCollaborator(row: IUniqueCollaboratorRow): UniqueCollaboratorItem {
    return {
      type: PrincipalType.User,
      userId: row.user_id,
      userName: row.user_name,
      email: row.user_email,
      avatar: row.user_avatar ? getPublicFullStorageUrl(row.user_avatar) : null,
      isSystem: row.user_is_system || undefined,
      lastSignTime: row.last_sign_time?.toISOString() ?? null,
      spaceRole: (row.space_role as IRole) ?? null,
      baseCount: Number(row.base_count),
      createdTime: row.created_time.toISOString(),
    };
  }

  async getUniqueListBySpace(
    spaceId: string,
    options?: {
      includeSystem?: boolean;
      skip?: number;
      take?: number;
      search?: string;
      type?: PrincipalType;
      orderBy?: 'desc' | 'asc';
    }
  ): Promise<ListSpaceUniqueCollaboratorVo> {
    const { skip = 0, take = 50, orderBy = 'desc' } = options ?? {};
    const inner = this.knex.queryBuilder();
    await this.getSpaceCollaboratorBuilder(inner, spaceId, { ...options, includeBase: true });
    this.excludeDanglingUniquePrincipals(inner);
    inner.select({
      principal_type: 'collaborator.principal_type',
      principal_id: 'collaborator.principal_id',
      resource_type: 'collaborator.resource_type',
      role_name: 'collaborator.role_name',
      created_time: 'collaborator.created_time',
    });
    const principalColumns = this.decorateUniqueListInnerBuilder(inner, spaceId);

    const groupColumns = ['principal_type', 'principal_id', ...principalColumns];
    const builder = this.knex
      .from(inner.as('space_collaborator'))
      .groupBy(groupColumns)
      .select(groupColumns)
      .select(
        this.knex.raw('MAX(CASE WHEN resource_type = ? THEN role_name END) as space_role', [
          CollaboratorType.Space,
        ]),
        this.knex.raw('SUM(CASE WHEN resource_type = ? THEN 1 ELSE 0 END) as base_count', [
          CollaboratorType.Base,
        ]),
        this.knex.raw('MIN(created_time) as created_time')
      )
      // principal_id keeps pagination stable across equal created_time values
      .orderBy([
        { column: 'created_time', order: orderBy },
        { column: 'principal_id', order: 'asc' },
      ])
      .offset(skip)
      .limit(take);

    const [rows, total] = await Promise.all([
      this.prismaService.txClient().$queryRawUnsafe<IUniqueCollaboratorRow[]>(builder.toQuery()),
      this.getUniqSpaceCollaboratorCount(spaceId, options),
    ]);
    const collaborators = rows.map((row) => this.mapUniqueCollaborator(row));
    return { collaborators, total };
  }

  // eslint-disable-next-line sonarjs/no-identical-functions
  protected async getListBySpaceBuilder(
    builder: Knex.QueryBuilder,
    options?: {
      includeSystem?: boolean;
      includeBase?: boolean;
      skip?: number;
      take?: number;
      search?: string;
      type?: PrincipalType;
      orderBy?: 'desc' | 'asc';
    }
  ) {
    const { skip = 0, take = 50 } = options ?? {};
    builder.offset(skip);
    builder.limit(take);
    builder.select({
      resource_id: 'collaborator.resource_id',
      role_name: 'collaborator.role_name',
      created_time: 'collaborator.created_time',
      resource_type: 'collaborator.resource_type',
      user_id: 'users.id',
      user_name: 'users.name',
      user_email: 'users.email',
      user_avatar: 'users.avatar',
      user_is_system: 'users.is_system',
      last_sign_time: 'users.last_sign_time',
    });
    builder.orderBy('collaborator.created_time', options?.orderBy ?? 'desc');
  }

  async getListBySpace(
    spaceId: string,
    options?: {
      includeSystem?: boolean;
      includeBase?: boolean;
      skip?: number;
      take?: number;
      search?: string;
      type?: PrincipalType;
      orderBy?: 'desc' | 'asc';
      principalId?: string;
    }
  ): Promise<CollaboratorItem[]> {
    const builder = this.knex.queryBuilder();
    builder.whereNotNull('users.id');
    const { baseMap } = await this.getSpaceCollaboratorBuilder(builder, spaceId, options);
    await this.getListBySpaceBuilder(builder, options);
    const collaborators = await this.prismaService.txClient().$queryRawUnsafe<
      {
        resource_id: string;
        role_name: string;
        created_time: Date;
        resource_type: string;
        user_id: string;
        user_name: string;
        user_email: string;
        user_avatar: string;
        user_is_system: boolean | null;
        last_sign_time: Date | null;
      }[]
    >(builder.toQuery());

    // Get billable users if not community edition and includeBase is true
    return collaborators.map((collaborator) => {
      return {
        type: PrincipalType.User,
        resourceType: collaborator.resource_type as CollaboratorType,
        userId: collaborator.user_id,
        userName: collaborator.user_name,
        email: collaborator.user_email,
        avatar: collaborator.user_avatar ? getPublicFullStorageUrl(collaborator.user_avatar) : null,
        role: collaborator.role_name as IRole,
        createdTime: collaborator.created_time.toISOString(),
        lastSignTime: collaborator.last_sign_time?.toISOString() ?? null,
        base: baseMap[collaborator.resource_id],
      };
    });
  }

  private async getOperatorCollaborators({
    targetPrincipalId,
    currentPrincipalId,
    resourceId,
    resourceType,
  }: {
    resourceId: string;
    resourceType: CollaboratorType;
    targetPrincipalId: string;
    currentPrincipalId: string;
  }) {
    const currentUserWhere: {
      principalId: string;
      resourceId: string | Record<string, string[]>;
    } = {
      principalId: currentPrincipalId,
      resourceId,
    };
    const targetUserWhere: {
      principalId: string;
      resourceId: string | Record<string, string[]>;
    } = {
      principalId: targetPrincipalId,
      resourceId,
    };

    // for space user delete base collaborator
    if (resourceType === CollaboratorType.Base) {
      const spaceId = await this.prismaService
        .txClient()
        .base.findUniqueOrThrow({
          where: { id: resourceId, deletedTime: null },
          select: { spaceId: true },
        })
        .then((base) => base.spaceId);
      currentUserWhere.resourceId = { in: [resourceId, spaceId] };
    }
    const colls = await this.prismaService.txClient().collaborator.findMany({
      where: {
        OR: [currentUserWhere, targetUserWhere],
      },
    });

    const currentColl = colls.find((coll) => coll.principalId === currentPrincipalId);
    const targetColl = colls.find((coll) => coll.principalId === targetPrincipalId);
    if (!currentColl || !targetColl) {
      throw new CustomHttpException(
        'User not found in collaborator',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.userNotFoundInCollaborator',
          },
        }
      );
    }
    return { currentColl, targetColl };
  }

  // Remove every base-level collaborator row of one principal within a space,
  // reusing deleteCollaborator per row so role checks and events apply.
  async deleteBaseCollaboratorsBySpace({
    spaceId,
    principalId,
    principalType,
  }: {
    spaceId: string;
    principalId: string;
    principalType: PrincipalType;
  }) {
    const bases = await this.prismaService.txClient().base.findMany({
      where: { spaceId, deletedTime: null },
      select: { id: true },
    });
    const rows = await this.prismaService.txClient().collaborator.findMany({
      where: {
        principalId,
        principalType,
        resourceType: CollaboratorType.Base,
        resourceId: { in: bases.map((base) => base.id) },
      },
      select: { resourceId: true },
    });
    await this.prismaService.$tx(async () => {
      for (const row of rows) {
        await this.deleteCollaborator({
          resourceId: row.resourceId,
          resourceType: CollaboratorType.Base,
          principalId,
          principalType,
        });
      }
    });
  }

  /** Makes a user the owner of the space their signup created. */
  async addSignupSpaceOwner(spaceId: string, userId: string) {
    await this.prismaService.txClient().collaborator.create({
      data: {
        resourceId: spaceId,
        resourceType: CollaboratorType.Space,
        roleName: Role.Owner,
        principalType: PrincipalType.User,
        principalId: userId,
        createdBy: userId,
      },
    });
  }

  /** Deletes every collaborator row of a principal, as a user's deletion does. */
  async deleteUserCollaborators(userId: string) {
    await this.prismaService.txClient().collaborator.deleteMany({
      where: {
        principalId: userId,
      },
    });
  }

  /** Deletes every collaborator of a space, as its purge does. */
  async deleteAllSpaceCollaborators(spaceId: string) {
    await this.prismaService.txClient().collaborator.deleteMany({
      where: { resourceId: spaceId, resourceType: CollaboratorType.Space },
    });
  }

  /** Deletes every collaborator of a project, as its purge does. */
  async deleteAllBaseCollaborators(baseId: string) {
    await this.prismaService.txClient().collaborator.deleteMany({
      where: { resourceId: baseId, resourceType: CollaboratorType.Base },
    });
  }

  async isUniqueOwnerUser(spaceId: string, userId: string) {
    const builder = this.knex('collaborator')
      .leftJoin('users', 'collaborator.principal_id', 'users.id')
      .where('collaborator.resource_id', spaceId)
      .where('collaborator.resource_type', CollaboratorType.Space)
      .where('collaborator.role_name', Role.Owner)
      .where('users.is_system', null)
      .where('users.deleted_time', null)
      .where('users.deactivated_time', null)
      .select('collaborator.principal_id');
    const collaborators = await this.prismaService.txClient().$queryRawUnsafe<
      {
        principal_id: string;
      }[]
    >(builder.toQuery());
    return collaborators.length === 1 && collaborators[0].principal_id === userId;
  }

  protected async getUserOwnedSpaceIds(userIds: string[]): Promise<Map<string, string[]>> {
    if (userIds.length === 0) return new Map();
    const builder = this.knex('collaborator')
      .join('space', 'collaborator.resource_id', 'space.id')
      .whereIn('collaborator.principal_id', userIds)
      .where('collaborator.principal_type', PrincipalType.User)
      .where('collaborator.resource_type', CollaboratorType.Space)
      .where('collaborator.role_name', Role.Owner)
      .whereNull('space.deleted_time')
      .select('collaborator.principal_id as user_id', 'collaborator.resource_id as space_id');
    const rows = await this.prismaService
      .txClient()
      .$queryRawUnsafe<{ user_id: string; space_id: string }[]>(builder.toQuery());
    const map = new Map<string, string[]>();
    for (const row of rows) {
      const ids = map.get(row.user_id) ?? [];
      ids.push(row.space_id);
      map.set(row.user_id, ids);
    }
    return map;
  }

  async validateOwnedSpaceLimit(_spaceId: string, _userIds: string[]): Promise<void> {
    // no-op in community; EE overrides with free-space limit
  }

  async deleteCollaborator({
    resourceId,
    resourceType,
    principalId,
    principalType,
  }: {
    principalId: string;
    principalType: PrincipalType;
    resourceId: string;
    resourceType: CollaboratorType;
  }) {
    const currentUserId = this.cls.get('user.id');
    const { result, spaceId } = await this.prismaService.$tx(async () => {
      const spaceId = await this.lockSpaceCollaborators(resourceId, resourceType);
      if (
        resourceType === CollaboratorType.Space &&
        (await this.isUniqueOwnerUser(resourceId, principalId))
      ) {
        throw new CustomHttpException(
          'Cannot delete the only owner of the space',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.space.cannotDeleteOnlyOwner',
            },
          }
        );
      }
      const { currentColl, targetColl } = await this.getOperatorCollaborators({
        currentPrincipalId: currentUserId,
        targetPrincipalId: principalId,
        resourceId,
        resourceType,
      });

      // validate user can operator target user
      if (
        currentUserId !== principalId &&
        currentColl.roleName !== Role.Owner &&
        !canManageRole(currentColl.roleName as IRole, targetColl.roleName)
      ) {
        throw new CustomHttpException(
          'You do not have permission to delete this collaborator',
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.collaborator.noPermissionToDelete',
            },
          }
        );
      }
      const result = await this.prismaService.txClient().collaborator.delete({
        where: {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          resourceType_resourceId_principalId_principalType: {
            resourceId: resourceId,
            resourceType: resourceType,
            principalId,
            principalType,
          },
        },
      });
      if (resourceType === CollaboratorType.Base) {
        await this.audit.emitAtomic({
          action: Events.BASE_COLLABORATOR_DELETE,
          resourceId,
          params: {
            baseId: resourceId,
            spaceId,
            principalId,
            principalType,
            oldRole: targetColl.roleName,
          },
        });
      } else if (resourceType === CollaboratorType.Space) {
        await this.audit.emitAtomic({
          action: Events.SPACE_COLLABORATOR_DELETE,
          resourceId,
          params: {
            spaceId,
            principalId,
            principalType,
            oldRole: targetColl.roleName,
          },
        });
      }
      return { result, spaceId };
    });
    // After the commit: async listeners (seat sync) read outside the transaction.
    this.eventEmitterService.emitAsync(
      Events.COLLABORATOR_DELETE,
      new CollaboratorDeleteEvent(spaceId)
    );
    return result;
  }

  async updateCollaborator({
    role,
    principalId,
    principalType,
    resourceId,
    resourceType,
  }: {
    role: IRole;
    principalId: string;
    principalType: PrincipalType;
    resourceId: string;
    resourceType: CollaboratorType;
  }) {
    const currentUserId = this.cls.get('user.id');
    const { res, spaceId } = await this.prismaService.$tx(async () => {
      const spaceId = await this.lockSpaceCollaborators(resourceId, resourceType);
      if (
        resourceType === CollaboratorType.Space &&
        role !== Role.Owner &&
        (await this.isUniqueOwnerUser(resourceId, principalId))
      ) {
        throw new CustomHttpException(
          'Cannot change the role of the only owner of the space',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.space.cannotChangeOnlyOwnerRole',
            },
          }
        );
      }
      const { currentColl, targetColl } = await this.getOperatorCollaborators({
        currentPrincipalId: currentUserId,
        targetPrincipalId: principalId,
        resourceId,
        resourceType,
      });

      // The rule of removal: someone else's role is changed by an owner, or by a higher role.
      // Between two collaborators of the same role neither may demote the other, which would
      // let them remove the other next. Setting the role they already have changes nothing.
      if (
        currentUserId !== principalId &&
        currentColl.roleName !== Role.Owner &&
        role !== targetColl.roleName &&
        !canManageRole(currentColl.roleName as IRole, targetColl.roleName)
      ) {
        throw new CustomHttpException(
          `You do not have permission to operator this collaborator: ${principalId}`,
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.collaborator.noPermissionToUpdate',
            },
          }
        );
      }

      // validate user can operator target role
      if (role !== currentColl.roleName && !canManageRole(currentColl.roleName as IRole, role)) {
        throw new CustomHttpException(
          `You do not have permission to operator this role: ${role}`,
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.collaborator.noPermissionToOperateRole',
            },
          }
        );
      }

      if (
        role === Role.Owner &&
        resourceType === CollaboratorType.Space &&
        targetColl.roleName !== Role.Owner &&
        principalType === PrincipalType.User
      ) {
        await this.validateOwnedSpaceLimit(resourceId, [principalId]);
      }

      const res = await this.prismaService.txClient().collaborator.updateMany({
        where: {
          resourceId: resourceId,
          resourceType: resourceType,
          principalId: principalId,
          principalType: principalType,
        },
        data: {
          roleName: role,
          lastModifiedBy: currentUserId,
        },
      });

      if (resourceType === CollaboratorType.Base) {
        // Only emit when role actually changes — same-role PATCHes
        // (e.g. no-op idempotency calls) shouldn't bloat the audit log.
        if (targetColl.roleName !== role) {
          await this.audit.emitAtomic({
            action: Events.BASE_COLLABORATOR_UPDATE,
            resourceId,
            params: {
              baseId: resourceId,
              spaceId,
              principalId,
              principalType,
              oldRole: targetColl.roleName,
              newRole: role,
            },
          });
        }
      } else if (resourceType === CollaboratorType.Space && targetColl.roleName !== role) {
        // Also records ownership transfers: there is no dedicated endpoint, the new owner is
        // promoted through this role update (newRole: owner).
        await this.audit.emitAtomic({
          action: Events.SPACE_COLLABORATOR_UPDATE,
          resourceId,
          params: {
            spaceId,
            principalId,
            principalType,
            oldRole: targetColl.roleName,
            newRole: role,
          },
        });
      }
      return { res, spaceId };
    });

    // After the commit: async listeners (seat sync) read outside the transaction.
    this.eventEmitterService.emitAsync(
      Events.COLLABORATOR_UPDATE,
      new CollaboratorUpdateEvent(spaceId)
    );

    return res;
  }

  /**
   * Collaborator changes within one space run one at a time (pentest RACE-01/02). The
   * "only owner" count and the operator's own role are read after this lock, so two
   * requests can no longer both pass their checks against the same snapshot: demoting
   * one of two owners while removing the other used to leave the space with none.
   * FOR NO KEY UPDATE leaves foreign-key checks against the space row unblocked.
   */
  private async lockSpaceCollaborators(resourceId: string, resourceType: CollaboratorType) {
    const spaceId =
      resourceType === CollaboratorType.Base
        ? (
            await this.prismaService
              .txClient()
              .base.findUniqueOrThrow({ where: { id: resourceId }, select: { spaceId: true } })
          ).spaceId
        : resourceId;
    await this.prismaService.txClient().$queryRaw`
      SELECT "id" FROM "space" WHERE "id" = ${spaceId} FOR NO KEY UPDATE
    `;
    return spaceId;
  }

  /** `resourceIds` narrows the answer to those spaces and bases, when all of them aren't needed. */
  async getCurrentUserCollaboratorsBaseAndSpaceArray(
    searchRoles?: IRole[],
    resourceIds?: string[]
  ) {
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    const collaborators = await this.prismaService.txClient().collaborator.findMany({
      where: {
        ...collaboratorHeldBy(userId, departmentIds),
        ...(searchRoles && searchRoles.length > 0 ? { roleName: { in: searchRoles } } : {}),
        ...(resourceIds ? { resourceId: { in: resourceIds } } : {}),
      },
      select: {
        roleName: true,
        resourceId: true,
        resourceType: true,
      },
    });
    const roleMap: Record<string, IRole> = {};
    const baseIds = new Set<string>();
    const spaceIds = new Set<string>();
    collaborators.forEach(({ resourceId, roleName, resourceType }) => {
      if (!roleMap[resourceId] || canManageRole(roleName as IRole, roleMap[resourceId])) {
        roleMap[resourceId] = roleName as IRole;
      }
      if (resourceType === CollaboratorType.Base) {
        baseIds.add(resourceId);
      } else {
        spaceIds.add(resourceId);
      }
    });
    return {
      baseIds: Array.from(baseIds),
      spaceIds: Array.from(spaceIds),
      roleMap: roleMap,
    };
  }

  @Audit({
    action: Events.BASE_COLLABORATOR_CREATE,
    resourceId: (input: { baseId: string }) => input.baseId,
    params: (input: {
      baseId: string;
      role: IBaseRole;
      collaborators: { principalId: string; principalType: PrincipalType }[];
    }) => ({
      baseId: input.baseId,
      role: input.role,
      collaborators: input.collaborators,
    }),
    emit: true,
  })
  async createBaseCollaborator({
    collaborators,
    baseId,
    role,
    createdBy,
    skipEvent,
  }: {
    collaborators: {
      principalId: string;
      principalType: PrincipalType;
    }[];
    baseId: string;
    role: IBaseRole;
    createdBy?: string;
    skipEvent?: boolean;
  }) {
    this.assertNoRobotPrincipal(collaborators);
    const currentUserId = createdBy || this.cls.get('user.id');
    const base = await this.prismaService.txClient().base.findUniqueOrThrow({
      where: { id: baseId },
    });
    const exist = await this.prismaService.txClient().collaborator.count({
      where: {
        OR: collaborators.map((collaborator) => ({
          principalId: collaborator.principalId,
          principalType: collaborator.principalType,
        })),
        resourceId: { in: [baseId, base.spaceId] },
      },
    });
    // if has exist space collaborator
    if (exist) {
      throw new CustomHttpException(
        'Collaborator has already existed in project',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.alreadyExistedInBase',
          },
        }
      );
    }

    const res = await this.prismaService.txClient().collaborator.createMany({
      data: collaborators.map((collaborator) => ({
        id: getRandomString(16),
        resourceId: baseId,
        resourceType: CollaboratorType.Base,
        roleName: role,
        principalId: collaborator.principalId,
        principalType: collaborator.principalType,
        createdBy: currentUserId!,
      })),
    });
    if (!skipEvent) {
      this.eventEmitterService.emitAsync(
        Events.COLLABORATOR_CREATE,
        new CollaboratorCreateEvent(base.spaceId)
      );
    }
    return res;
  }

  async getSharedBase() {
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    const coll = await this.prismaService.txClient().collaborator.findMany({
      where: {
        ...collaboratorHeldBy(userId, departmentIds),
        resourceType: CollaboratorType.Base,
      },
      select: {
        resourceId: true,
        roleName: true,
      },
    });

    if (!coll.length) {
      return [];
    }

    const roleMap: Record<string, IRole> = {};
    const baseIds = coll.map((c) => {
      if (!roleMap[c.resourceId] || canManageRole(c.roleName as IRole, roleMap[c.resourceId])) {
        roleMap[c.resourceId] = c.roleName as IRole;
      }
      return c.resourceId;
    });
    const bases = await this.prismaService.txClient().base.findMany({
      where: {
        id: { in: baseIds },
        deletedTime: null,
      },
      include: {
        space: {
          select: {
            name: true,
          },
        },
      },
    });

    const createdUserList = await this.prismaService.txClient().user.findMany({
      where: { id: { in: bases.map((base) => base.createdBy) } },
      select: { id: true, name: true, avatar: true },
    });
    const createdUserMap = keyBy(createdUserList, 'id');
    return bases.map((base) => ({
      id: base.id,
      name: base.name,
      role: roleMap[base.id],
      icon: base.icon,
      spaceId: base.spaceId,
      spaceName: base.space?.name,
      collaboratorType: CollaboratorType.Base,
      lastModifiedTime: base.lastModifiedTime?.toISOString(),
      createdTime: base.createdTime?.toISOString(),
      createdBy: base.createdBy,
      createdUser: {
        ...createdUserMap[base.createdBy],
        avatar:
          createdUserMap[base.createdBy]?.avatar &&
          getPublicFullStorageUrl(createdUserMap[base.createdBy]?.avatar ?? ''),
      },
    }));
  }

  protected async validateCollaboratorUser(userIds: string[]) {
    const users = await this.prismaService.txClient().user.findMany({
      where: {
        id: { in: userIds },
        deletedTime: null,
      },
      select: {
        id: true,
      },
    });
    const diffIds = difference(
      userIds,
      users.map((u) => u.id)
    );
    if (diffIds.length > 0) {
      throw new CustomHttpException(
        `User not found: ${diffIds.join(', ')}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.userNotFound',
            context: { userIds: diffIds.join(', ') },
          },
        }
      );
    }
  }

  async addSpaceCollaborators(spaceId: string, collaborator: AddSpaceCollaboratorRo) {
    await this.checkSpaceInvitation();
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    await this.validateUserAddRole({
      departmentIds,
      userId: this.cls.get('user.id'),
      addRole: collaborator.role,
      resourceId: spaceId,
      resourceType: CollaboratorType.Space,
    });
    await this.validateCollaboratorUser(
      collaborator.collaborators
        .filter((c) => c.principalType === PrincipalType.User)
        .map((c) => c.principalId)
    );
    const res = await this.createSpaceCollaborator({
      collaborators: collaborator.collaborators,
      spaceId,
      role: collaborator.role,
      createdBy: this.cls.get('user.id'),
    });
    this.eventEmitterService.emitAsync(
      Events.COLLABORATOR_INVITED,
      new CollaboratorInvitedEvent(
        spaceId,
        CollaboratorType.Space,
        this.cls.get('user.id'),
        collaborator.collaborators
      )
    );
    return res;
  }

  async addBaseCollaborators(baseId: string, collaborator: AddBaseCollaboratorRo) {
    await this.checkSpaceInvitation();
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    await this.validateUserAddRole({
      departmentIds,
      userId: this.cls.get('user.id'),
      addRole: collaborator.role,
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
    });
    await this.validateCollaboratorUser(
      collaborator.collaborators
        .filter((c) => c.principalType === PrincipalType.User)
        .map((c) => c.principalId)
    );
    const res = await this.createBaseCollaborator({
      collaborators: collaborator.collaborators,
      baseId,
      role: collaborator.role,
      createdBy: this.cls.get('user.id'),
    });
    this.eventEmitterService.emitAsync(
      Events.COLLABORATOR_INVITED,
      new CollaboratorInvitedEvent(
        baseId,
        CollaboratorType.Base,
        this.cls.get('user.id'),
        collaborator.collaborators
      )
    );
    return res;
  }

  /**
   * The highest role a user holds on a space or a base: their own rows and their
   * departments' rows, on the resource and, for a base, on its space. Undefined
   * when they hold none.
   */
  async getUserMaxRole({
    departmentIds,
    userId,
    resourceId,
    resourceType,
  }: {
    departmentIds?: string[];
    userId: string;
    resourceId: string;
    resourceType: CollaboratorType;
  }): Promise<IRole | undefined> {
    let spaceId = resourceType === CollaboratorType.Space ? resourceId : '';
    if (resourceType === CollaboratorType.Base) {
      const base = await this.prismaService
        .txClient()
        .base.findFirstOrThrow({
          where: {
            id: resourceId,
            deletedTime: null,
          },
        })
        .catch(() => {
          throw new CustomHttpException('Project not found', HttpErrorCode.VALIDATION_ERROR, {
            localization: {
              i18nKey: 'httpErrors.collaborator.baseNotFound',
            },
          });
        });
      spaceId = base.spaceId;
    }
    const collaborators = await this.prismaService.txClient().collaborator.findMany({
      where: {
        ...collaboratorHeldBy(userId, departmentIds),
        resourceId: {
          in: [spaceId, resourceId],
        },
      },
    });
    return collaborators.length ? getMaxLevelRole(collaborators) : undefined;
  }

  async validateUserAddRole({
    departmentIds,
    userId,
    addRole,
    resourceId,
    resourceType,
  }: {
    departmentIds?: string[];
    userId: string;
    addRole: IRole;
    resourceId: string;
    resourceType: CollaboratorType;
  }) {
    const userRole = await this.getUserMaxRole({ departmentIds, userId, resourceId, resourceType });
    if (!userRole) {
      throw new CustomHttpException(
        'User not found in collaborator',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.userNotFoundInCollaborator',
          },
        }
      );
    }

    if (!canGrantRole(userRole, addRole)) {
      throw new CustomHttpException(
        `You do not have permission to add this role collaborator: ${addRole}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.noPermissionToAddRole',
          },
        }
      );
    }
  }

  /**
   * Seat a plugin's system user in a base on behalf of the user installing the
   * plugin. Anyone can create a plugin and read back its secret, so the grant is
   * capped at the installer's own effective role (space or base level, personally
   * or through a department): a Creator must not mint an Owner-level identity for
   * a plugin they install. Base collaborator rows only hold base roles, so a space
   * Owner's plugin lands as Creator, which already covers every scope a plugin
   * token can request. An existing collaborator row is left as it is.
   */
  async addPluginUserToBase(baseId: string, pluginUserId: string) {
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    const base = await this.prismaService
      .txClient()
      .base.findFirstOrThrow({
        where: { id: baseId, deletedTime: null },
        select: { spaceId: true },
      })
      .catch(() => {
        throw new CustomHttpException('Project not found', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.collaborator.baseNotFound',
          },
        });
      });
    const exist = await this.prismaService.txClient().collaborator.count({
      where: {
        principalId: pluginUserId,
        principalType: PrincipalType.User,
        resourceId: { in: [baseId, base.spaceId] },
      },
    });
    if (exist) {
      return;
    }
    const installerCollaborators = await this.prismaService.txClient().collaborator.findMany({
      where: {
        ...collaboratorHeldBy(userId, departmentIds),
        resourceId: { in: [base.spaceId, baseId] },
      },
      select: { roleName: true },
    });
    if (installerCollaborators.length === 0) {
      throw new CustomHttpException(
        'User not found in collaborator',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.collaborator.userNotFoundInCollaborator',
          },
        }
      );
    }
    const installerRole = getMaxLevelRole(installerCollaborators);
    const role: IBaseRole = installerRole === Role.Owner ? Role.Creator : installerRole;
    await this.createBaseCollaborator({
      collaborators: [{ principalId: pluginUserId, principalType: PrincipalType.User }],
      baseId,
      role,
    });
  }

  async getUserCollaboratorsTotal(
    baseId: string,
    options?: IListBaseCollaboratorUserRo & { includeSpaceProjects?: boolean }
  ) {
    if (!options?.includeSpaceProjects) return this.getTotalBase(baseId, options);
    const builder = this.knex.queryBuilder();
    await this.getBaseCollaboratorBuilder(builder, baseId, options);
    const [row] = await this.prismaService
      .txClient()
      .$queryRawUnsafe<{ count: number }[]>(builder.countDistinct({ count: 'users.id' }).toQuery());
    return Number(row.count);
  }

  async getUserCollaborators(
    baseId: string,
    options?: IListBaseCollaboratorUserRo & {
      searchByEmail?: boolean;
      includeSpaceProjects?: boolean;
    }
  ) {
    const { skip = 0, take = 50 } = options ?? {};
    const builder = this.knex.queryBuilder();
    await this.getBaseCollaboratorBuilder(builder, baseId, options);
    builder.whereNotNull('users.id');
    if (options?.includeSpaceProjects) {
      builder.groupBy('users.id', 'users.name', 'users.email', 'users.avatar');
      builder.orderByRaw(
        options.orderBy === 'asc'
          ? 'max(collaborator.created_time) asc'
          : 'max(collaborator.created_time) desc'
      );
      builder.orderBy('users.id');
    } else {
      builder.orderBy('collaborator.created_time', options?.orderBy ?? 'desc');
    }
    builder.offset(skip);
    builder.limit(take);
    builder.select({
      id: 'users.id',
      name: 'users.name',
      email: 'users.email',
      avatar: 'users.avatar',
    });
    const res = await this.prismaService
      .txClient()
      .$queryRawUnsafe<IItemBaseCollaboratorUser[]>(builder.toQuery());
    return res.map((item) => ({
      ...item,
      avatar: item.avatar ? getPublicFullStorageUrl(item.avatar) : null,
    }));
  }

  /**
   * Build space owner context for determining display user
   * When the creator is no longer in the space, falls back to space owner
   */
  async buildSpaceOwnerContext(spaceIds: string[]): Promise<{
    validCreatorSet: Set<string>;
    spaceOwnerMap: Map<string, string>;
  }> {
    if (!spaceIds.length) {
      return { validCreatorSet: new Set(), spaceOwnerMap: new Map() };
    }

    const spaceCollaborators = await this.prismaService.collaborator.findMany({
      where: {
        resourceType: CollaboratorType.Space,
        resourceId: { in: spaceIds },
        principalType: PrincipalType.User,
      },
      select: { resourceId: true, principalId: true, roleName: true },
    });

    const validCreatorSet = new Set(
      spaceCollaborators.map((c) => `${c.resourceId}:${c.principalId}`)
    );

    const spaceOwnerMap = new Map(
      spaceCollaborators
        .filter((c) => c.roleName === Role.Owner)
        .map((c) => [c.resourceId, c.principalId])
    );

    return { validCreatorSet, spaceOwnerMap };
  }
}
