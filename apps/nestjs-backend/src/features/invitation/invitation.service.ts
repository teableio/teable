/* eslint-disable sonarjs/no-duplicate-string */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { IBaseRole, IRole } from '@teable/core';
import { generateInvitationId, HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  CollaboratorType,
  isEmailDomainBanned,
  PrincipalType,
  SettingKey,
  type AcceptInvitationLinkRo,
  type EmailInvitationVo,
  type EmailSpaceInvitationRo,
  type ItemSpaceInvitationLinkVo,
} from '@teable/openapi';
import dayjs from 'dayjs';
import { pick } from 'lodash';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { ICollaboratorInvitee } from '../../event-emitter/events';
import {
  CollaboratorCreateEvent,
  CollaboratorInvitedEvent,
  Events,
} from '../../event-emitter/events';
import type { IClsStore } from '../../types/cls';
import { canGrantRole } from '../../utils/can-grant-role';
import { generateInvitationCode, isValidInvitationCode } from '../../utils/code-generate';
import { rowNotFoundAs } from '../../utils/row-not-found';
import { AuditScope } from '../audit/audit-scope';
import { Audit } from '../audit/audit.decorator';
import {
  USER_ORGANIZATION_RESOLVER,
  type IUserOrganizationResolver,
} from '../auth/user-organization-resolver';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { MailSenderService } from '../mail-sender/mail-sender.service';
import { RiskControlService } from '../risk-control/risk-control.service';
import { SettingOpenApiService } from '../setting/open-api/setting-open-api.service';
import { UserService } from '../user/user.service';

@Injectable()
export class InvitationService {
  private readonly logger = new Logger(InvitationService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingOpenApiService: SettingOpenApiService,
    private readonly cls: ClsService<IClsStore>,
    private readonly mailSenderService: MailSenderService,
    private readonly collaboratorService: CollaboratorService,
    private readonly userService: UserService,
    private readonly riskControlService: RiskControlService,
    private readonly eventEmitter: EventEmitter2,
    private readonly audit: AuditScope,
    @Optional()
    @Inject(USER_ORGANIZATION_RESOLVER)
    private readonly userOrganizationResolver?: IUserOrganizationResolver
  ) {}

  private async createNotExistedUser(emails: string[]) {
    const users: { email: string; name: string; id: string }[] = [];
    for (const email of emails) {
      // An invitation provisions only the account for the target membership.
      const user = await this.userService.createUser({ email }, undefined, undefined, false);
      users.push(pick(user, 'id', 'name', 'email'));
    }
    return users;
  }

  /** The admin setting `disallowSpaceInvitation`; the rule lives in CollaboratorService. */
  private async checkSpaceInvitation() {
    await this.collaboratorService.checkSpaceInvitation();
  }

  /**
   * While invitations are off, a link brings someone in only if an instance admin created it
   * and still holds an active account: a link made by anyone else, before the setting was
   * turned off, is an invitation the setting forbids.
   */
  private async checkInvitationLinkAccept(inviterId: string) {
    if (
      this.cls.get('user')?.isAdmin ||
      !(await this.collaboratorService.isSpaceInvitationDisallowed())
    ) {
      return;
    }
    const inviter = await this.prismaService.user.findFirst({
      where: { id: inviterId, deletedTime: null, deactivatedTime: null },
      select: { isAdmin: true },
    });
    if (!inviter?.isAdmin) {
      throw this.collaboratorService.spaceInvitationDisallowedError();
    }
  }

  @Audit({
    action: Events.INVITATION_EMAIL_SEND,
    resourceId: (input: { resourceId: string }) => input.resourceId,
    // Pin the row to the inviter, resolved before the method runs: inviting a new email creates
    // the invitee's account (and signup space) as that invitee inside the method.
    userId: (_input, ctx) => ctx.cls.get('user.id'),
    params: (input: {
      resourceId: string;
      resourceType: CollaboratorType;
      role: IRole;
      emails: string[];
    }) => ({
      resourceType: input.resourceType,
      role: input.role,
      emails: input.emails,
      ...(input.resourceType === CollaboratorType.Base
        ? { baseId: input.resourceId }
        : { spaceId: input.resourceId }),
    }),
    emit: (_result: unknown, input: { emails: string[] }) => ({ emailCount: input.emails.length }),
  })
  private async emailInvitation({
    emails,
    role,
    resourceId,
    resourceType,
    spaceId,
  }: {
    emails: string[];
    role: IRole;
    resourceId: string;
    resourceType: CollaboratorType;
    spaceId: string;
  }) {
    const user = { ...this.cls.get('user') };

    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    await this.collaboratorService.validateUserAddRole({
      departmentIds,
      userId: user.id,
      addRole: role,
      resourceId,
      resourceType,
    });
    const { bannedEmailDomains } = await this.settingOpenApiService.getSetting([
      SettingKey.BANNED_EMAIL_DOMAINS,
    ]);
    // Inviting a banned-domain email would auto-create its account below,
    // bypassing the sign-up ban — so drop those addresses entirely.
    const lowercasedEmails = emails.map((email) => email.toLowerCase());
    const riskDeniedEmails = await this.riskControlService.filterDeniedEmails(
      'invitation',
      lowercasedEmails
    );
    const invitationEmails = lowercasedEmails.filter(
      (email) => !isEmailDomainBanned(email, bannedEmailDomains) && !riskDeniedEmails.has(email)
    );
    // Keep an abuse trail: which invitees were dropped and who tried to invite
    // them (see the '[banned-domain]' log-based alert rules)
    const droppedEmails = lowercasedEmails.filter((email) => !invitationEmails.includes(email));
    if (droppedEmails.length) {
      this.logger.log(
        `[banned-domain] dropped invitees=${droppedEmails.join(',')} inviter=${user.email} inviterId=${user.id} resource=${resourceType}:${resourceId}`
      );
    }
    // A banned-domain inviter keeps a working UI, but none of their invitation
    // emails are delivered (anti-spam shadow behavior).
    const skipSendMail =
      isEmailDomainBanned(user.email, bannedEmailDomains) ||
      (await this.riskControlService.isEmailDenied('invitation', user.email));
    if (skipSendMail) {
      this.logger.log(
        `[banned-domain] shadow-banned inviter=${user.email} inviterId=${user.id} emails=${invitationEmails.join(',')} resource=${resourceType}:${resourceId}`
      );
    }
    const sendUsers = await this.prismaService.user.findMany({
      select: { id: true, name: true, email: true },
      where: { email: { in: invitationEmails } },
    });

    const noExistEmails = invitationEmails.filter(
      (email) => !sendUsers.some((u) => u.email.toLowerCase() === email.toLowerCase())
    );

    const invitees: ICollaboratorInvitee[] = [];
    const invitationResult = await this.prismaService.$tx(async () => {
      // create user if not exist
      const newUsers = await this.createNotExistedUser(noExistEmails);
      sendUsers.push(...newUsers);

      const result: EmailInvitationVo = {};
      for (const sendUser of sendUsers) {
        // create collaborator link
        if (resourceType === CollaboratorType.Space) {
          await this.collaboratorService.createSpaceCollaborator({
            collaborators: [
              {
                principalId: sendUser.id,
                principalType: PrincipalType.User,
              },
            ],
            spaceId: resourceId,
            role: role as IRole,
            skipEvent: true,
          });
        } else {
          await this.collaboratorService.createBaseCollaborator({
            collaborators: [
              {
                principalId: sendUser.id,
                principalType: PrincipalType.User,
              },
            ],
            baseId: resourceId,
            role: role as IBaseRole,
            skipEvent: true,
          });
        }
        // generate invitation record
        const { id } = await this.generateInvitation({
          type: 'email',
          role,
          resourceId,
          resourceType,
        });

        // save invitation record for audit
        await this.prismaService.txClient().invitationRecord.create({
          data: {
            inviter: user.id,
            accepter: sendUser.id,
            type: 'email',
            spaceId: resourceType === CollaboratorType.Space ? resourceId : null,
            baseId: resourceType === CollaboratorType.Base ? resourceId : null,
            invitationId: id,
          },
        });

        invitees.push({
          principalId: sendUser.id,
          principalType: PrincipalType.User,
          email: sendUser.email,
          invitationId: id,
        });
        result[sendUser.email] = { invitationId: id };
      }

      return result;
    });

    // The batch's single post-commit billing signal (seat/quantity listeners).
    this.eventEmitter.emitAsync(Events.COLLABORATOR_CREATE, new CollaboratorCreateEvent(spaceId));
    this.eventEmitter.emitAsync(
      Events.COLLABORATOR_INVITED,
      new CollaboratorInvitedEvent(resourceId, resourceType, user.id, invitees, skipSendMail)
    );

    return invitationResult;
  }

  async emailInvitationBySpace(spaceId: string, data: EmailSpaceInvitationRo) {
    await this.checkSpaceInvitation();

    const space = await this.prismaService.space.findFirst({
      select: { name: true },
      where: { id: spaceId, deletedTime: null },
    });
    if (!space) {
      throw new CustomHttpException('Space not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.space.notFound',
        },
      });
    }

    return this.emailInvitation({
      emails: data.emails,
      role: data.role,
      resourceId: spaceId,
      resourceType: CollaboratorType.Space,
      spaceId,
    });
  }

  async emailInvitationByBase(baseId: string, data: EmailSpaceInvitationRo) {
    await this.checkSpaceInvitation();

    const base = await this.prismaService.base.findFirst({
      select: { spaceId: true, name: true },
      where: { id: baseId, deletedTime: null },
    });
    if (!base) {
      throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.base.notFound',
        },
      });
    }

    return this.emailInvitation({
      emails: data.emails,
      role: data.role,
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
      spaceId: base.spaceId,
    });
  }

  @Audit({
    action: Events.INVITATION_LINK_CREATE,
    resourceId: (input: { resourceId: string }) => input.resourceId,
    params: (input: { resourceId: string; resourceType: CollaboratorType; role: IRole }) => ({
      resourceType: input.resourceType,
      role: input.role,
      ...(input.resourceType === CollaboratorType.Base
        ? { baseId: input.resourceId }
        : { spaceId: input.resourceId }),
    }),
    emit: (result: ItemSpaceInvitationLinkVo) => ({ invitationId: result.invitationId }),
  })
  async generateInvitationLink({
    role,
    resourceId,
    resourceType,
  }: {
    role: IRole;
    resourceId: string;
    resourceType: CollaboratorType;
  }): Promise<ItemSpaceInvitationLinkVo> {
    await this.checkSpaceInvitation();
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    await this.collaboratorService.validateUserAddRole({
      departmentIds,
      userId: this.cls.get('user.id'),
      addRole: role,
      resourceId,
      resourceType,
    });
    const { id, createdBy, createdTime, invitationCode } = await this.generateInvitation({
      role,
      resourceId,
      resourceType,
      type: 'link',
    });

    return {
      invitationId: id,
      role: role as IRole,
      createdBy,
      createdTime: createdTime.toISOString(),
      inviteUrl: this.mailSenderService.generateInviteUrl(id, invitationCode),
      invitationCode,
    };
  }

  private async generateInvitation({
    type,
    role,
    resourceId,
    resourceType,
  }: {
    type: 'link' | 'email';
    role: IRole;
    resourceId: string;
    resourceType: CollaboratorType;
  }) {
    const userId = this.cls.get('user.id');
    const invitationId = generateInvitationId();
    return this.prismaService.txClient().invitation.create({
      data: {
        id: invitationId,
        invitationCode: generateInvitationCode(invitationId),
        spaceId: resourceType === CollaboratorType.Space ? resourceId : null,
        baseId: resourceType === CollaboratorType.Base ? resourceId : null,
        role,
        type,
        expiredTime:
          type === 'email' ? dayjs(new Date()).add(1, 'month').toDate().toISOString() : null,
        createdBy: userId,
      },
    });
  }

  async deleteInvitationLink({
    invitationId,
    resourceId,
    resourceType,
  }: {
    invitationId: string;
    resourceId: string;
    resourceType: CollaboratorType;
  }) {
    const resourceKey = resourceType === CollaboratorType.Space ? 'spaceId' : 'baseId';
    const link = await this.prismaService.invitation.findFirst({
      where: { id: invitationId, type: 'link', [resourceKey]: resourceId, deletedTime: null },
      select: { role: true },
    });
    if (link) {
      await this.assertLinkRoleGrantable(link.role, resourceId, resourceType);
    }
    const { role } = await this.prismaService.invitation
      .update({
        where: {
          id: invitationId,
          type: 'link',
          [resourceKey]: resourceId,
          deletedTime: null,
        },
        data: { deletedTime: new Date().toISOString() },
      })
      .catch(rowNotFoundAs(() => this.linkNotFoundError()));
    await this.audit.emitAtomic({
      action: Events.INVITATION_LINK_DELETE,
      resourceId,
      params: {
        resourceType,
        invitationId,
        role,
        ...(resourceType === CollaboratorType.Base
          ? { baseId: resourceId }
          : { spaceId: resourceId }),
      },
    });
  }

  /** Deletes a space's invitations and their acceptance records, as its purge does. */
  async deleteSpaceInvitations(spaceId: string) {
    // delete invitation for space
    await this.prismaService.txClient().invitation.deleteMany({
      where: { spaceId },
    });

    // delete invitation record for space
    await this.prismaService.txClient().invitationRecord.deleteMany({
      where: { spaceId },
    });
  }

  /** Deletes the invitations a user created, as their account's deletion does. */
  async deleteInvitationsCreatedBy(userId: string) {
    await this.prismaService.txClient().invitation.deleteMany({
      where: {
        createdBy: userId,
      },
    });
  }

  /** Deletes a project's invitations and their acceptance records, as its purge does. */
  async deleteBaseInvitations(baseId: string) {
    // delete invitation for base
    await this.prismaService.txClient().invitation.deleteMany({
      where: { baseId },
    });

    // delete invitation record for base
    await this.prismaService.txClient().invitationRecord.deleteMany({
      where: { baseId },
    });
  }

  async updateInvitationLink({
    invitationId,
    role,
    resourceId,
    resourceType,
  }: {
    invitationId: string;
    role: IRole;
    resourceId: string;
    resourceType: CollaboratorType;
  }) {
    // A link keeps its creator when its role changes, so raising the role of an admin's link
    // would let it bring people in at a role no admin chose.
    await this.checkSpaceInvitation();
    const resourceKey = resourceType === CollaboratorType.Space ? 'spaceId' : 'baseId';
    const previous = await this.prismaService.invitation.findFirst({
      where: { id: invitationId, type: 'link', [resourceKey]: resourceId, deletedTime: null },
      select: { role: true },
    });
    if (previous) {
      await this.assertLinkRoleGrantable(previous.role, resourceId, resourceType);
    }
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    await this.collaboratorService.validateUserAddRole({
      departmentIds,
      userId: this.cls.get('user.id'),
      addRole: role,
      resourceId,
      resourceType,
    });
    // Whoever raises the role answers for it from now on (see isLinkInForce). A lower role is still
    // covered by whoever set the one before.
    const isRaised = previous && !canGrantRole(previous.role as IRole, role);
    const { id } = await this.prismaService.invitation
      .update({
        where: {
          id: invitationId,
          type: 'link',
          [resourceKey]: resourceId,
          deletedTime: null,
        },
        data: {
          role,
          ...(isRaised ? { lastModifiedBy: this.cls.get('user.id') } : {}),
        },
      })
      .catch(rowNotFoundAs(() => this.linkNotFoundError()));
    // Same-role PATCHes change nothing and are not audited.
    if (previous && previous.role !== role) {
      await this.audit.emitAtomic({
        action: Events.INVITATION_LINK_UPDATE,
        resourceId,
        params: {
          resourceType,
          invitationId: id,
          oldRole: previous.role,
          newRole: role,
          ...(resourceType === CollaboratorType.Base
            ? { baseId: resourceId }
            : { spaceId: resourceId }),
        },
      });
    }
    return {
      invitationId: id,
      role,
    };
  }

  /**
   * Invitation links of a role the caller could not grant stay out of their reach:
   * anyone holding a link's code joins with its role, so listing an Owner link to a
   * Creator, or letting them delete or re-role it, would hand them a role above
   * their own. Creating a link applies the same rule through validateUserAddRole.
   */
  private async getLinkRoleFilter(
    resourceId: string,
    resourceType: CollaboratorType
  ): Promise<(role: string) => boolean> {
    const userRole = await this.collaboratorService.getUserMaxRole({
      departmentIds: this.cls.get('organization.departments')?.map((d) => d.id),
      userId: this.cls.get('user.id'),
      resourceId,
      resourceType,
    });
    return (role) => Boolean(userRole && canGrantRole(userRole, role));
  }

  /** The role a user holds there today; none once they have left or their account is closed. */
  private async getCurrentRole(
    userId: string,
    resourceId: string,
    resourceType: CollaboratorType
  ): Promise<IRole | undefined> {
    const account = await this.prismaService.txClient().user.findFirst({
      where: { id: userId, deletedTime: null, deactivatedTime: null },
      select: { id: true },
    });
    if (!account) return;
    const organization = await this.userOrganizationResolver?.getUserOrganization(userId, true);
    return this.collaboratorService.getUserMaxRole({
      departmentIds: organization?.departments?.map((d) => d.id),
      userId,
      resourceId,
      resourceType,
    });
  }

  /** Looks up the roles held there today, each user's once. */
  private currentRoles(resourceId: string, resourceType: CollaboratorType) {
    const roles = new Map<string, Promise<IRole | undefined>>();
    return (userId: string) => {
      const role = roles.get(userId) ?? this.getCurrentRole(userId, resourceId, resourceType);
      roles.set(userId, role);
      return role;
    };
  }

  /**
   * A link invites on behalf of its creator, so it stops working once they have left. Its role
   * comes from whoever raised it last, or else from the creator, and holds while they may grant it.
   * Otherwise someone who was removed could come back through a link of their own, or at a role
   * they gave to the link of someone else.
   */
  private async isLinkInForce(
    link: { role: string; createdBy: string; lastModifiedBy: string | null },
    currentRole: (userId: string) => Promise<IRole | undefined>
  ): Promise<boolean> {
    if (!(await currentRole(link.createdBy))) return false;
    const grantedBy = await currentRole(link.lastModifiedBy ?? link.createdBy);
    return Boolean(grantedBy && canGrantRole(grantedBy, link.role));
  }

  private async assertLinkInForce(
    link: Parameters<InvitationService['isLinkInForce']>[0],
    resourceId: string,
    resourceType: CollaboratorType
  ) {
    const currentRole = this.currentRoles(resourceId, resourceType);
    if (!(await this.isLinkInForce(link, currentRole))) throw this.linkNotFoundError();
  }

  private linkNotFoundError() {
    return new CustomHttpException('Invitation link not found', HttpErrorCode.NOT_FOUND, {
      localization: {
        i18nKey: 'httpErrors.invitation.linkNotFound',
      },
    });
  }

  /** A link the caller may not list is answered as not found, the same as one that is gone. */
  private async assertLinkRoleGrantable(
    role: string,
    resourceId: string,
    resourceType: CollaboratorType
  ) {
    const isGrantable = await this.getLinkRoleFilter(resourceId, resourceType);
    if (isGrantable(role)) return;
    throw this.linkNotFoundError();
  }

  async getInvitationLink(resourceId: string, resourceType: CollaboratorType) {
    const isGrantable = await this.getLinkRoleFilter(resourceId, resourceType);
    const data = await this.prismaService.invitation.findMany({
      select: {
        id: true,
        role: true,
        createdBy: true,
        createdTime: true,
        lastModifiedBy: true,
        invitationCode: true,
      },
      where: {
        [resourceType === CollaboratorType.Space ? 'spaceId' : 'baseId']: resourceId,
        type: 'link',
        deletedTime: null,
      },
    });
    const currentRole = this.currentRoles(resourceId, resourceType);
    const links: typeof data = [];
    for (const link of data) {
      // One that no longer works is not offered for sharing
      if (isGrantable(link.role) && (await this.isLinkInForce(link, currentRole))) {
        links.push(link);
      }
    }
    return links.map(({ id, role, createdBy, createdTime, invitationCode }) => ({
      invitationId: id,
      role: role as IRole,
      createdBy,
      createdTime: createdTime.toISOString(),
      invitationCode,
      inviteUrl: this.mailSenderService.generateInviteUrl(id, invitationCode),
    }));
  }

  async acceptInvitationLink(acceptInvitationLinkRo: AcceptInvitationLinkRo) {
    const currentUserId = this.cls.get('user.id');
    const { invitationCode, invitationId } = acceptInvitationLinkRo;
    if (!isValidInvitationCode(invitationId, invitationCode)) {
      throw new CustomHttpException('Invalid invitation code', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.invitation.invalidCode',
        },
      });
    }
    const linkInvitation = await this.prismaService.invitation.findFirst({
      where: {
        id: invitationId,
        deletedTime: null,
      },
    });
    if (!linkInvitation) {
      throw this.linkNotFoundError();
    }

    const { expiredTime, baseId, spaceId, role, createdBy, type } = linkInvitation;

    if (expiredTime && expiredTime < new Date()) {
      throw new CustomHttpException('Invitation link has expired', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.invitation.linkExpired',
        },
      });
    }

    if (type === 'email') {
      return { baseId, spaceId };
    }

    const resourceId = spaceId || baseId;
    if (!resourceId) {
      throw new CustomHttpException(
        'Invalid invitation link: resourceId not found',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: !spaceId ? 'httpErrors.space.notFound' : 'httpErrors.base.notFound',
          },
        }
      );
    }

    const resourceType = spaceId ? CollaboratorType.Space : CollaboratorType.Base;
    let baseSpaceId: string | null = null;
    if (baseId) {
      const base = await this.prismaService
        .txClient()
        .base.findUniqueOrThrow({
          where: { id: baseId, deletedTime: null },
        })
        .catch(() => {
          throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
            localization: {
              i18nKey: 'httpErrors.base.notFound',
            },
          });
        });
      baseSpaceId = base.spaceId;
    }
    const exist = await this.prismaService.txClient().collaborator.count({
      where: {
        principalId: currentUserId,
        principalType: PrincipalType.User,
        resourceId: { in: baseSpaceId ? [baseSpaceId, baseId!] : [spaceId!] },
      },
    });
    if (!exist) {
      await this.checkInvitationLinkAccept(createdBy);
      await this.assertLinkInForce(linkInvitation, resourceId, resourceType);
      await this.prismaService.$tx(async () => {
        if (resourceType === CollaboratorType.Space) {
          await this.collaboratorService.createSpaceCollaborator({
            collaborators: [
              {
                principalId: currentUserId,
                principalType: PrincipalType.User,
              },
            ],
            spaceId: spaceId!,
            role: role as IRole,
            createdBy,
            skipEvent: true,
          });
        } else {
          await this.collaboratorService.createBaseCollaborator({
            collaborators: [
              {
                principalId: currentUserId,
                principalType: PrincipalType.User,
              },
            ],
            baseId: baseId!,
            role: role as IBaseRole,
            createdBy,
            skipEvent: true,
          });
        }
        // save invitation record for audit
        await this.prismaService.txClient().invitationRecord.create({
          data: {
            invitationId: linkInvitation.id,
            inviter: createdBy,
            accepter: currentUserId,
            type: 'link',
            spaceId,
            baseId,
          },
        });
      });
      // Post-commit and without a notification context: quantity-check
      // listeners must see the new collaborator, while the accepter joined by
      // their own action and gets no invite notification.
      this.eventEmitter.emitAsync(
        Events.COLLABORATOR_CREATE,
        new CollaboratorCreateEvent((spaceId ?? baseSpaceId)!)
      );
    }
    await this.recordInvitationAccept({
      resourceId,
      accepterId: currentUserId,
      inviterId: createdBy,
      resourceType,
    });

    return { baseId, spaceId };
  }

  /**
   * Decorated helper — splits out the audit write so resourceId (only known mid-method)
   * can be passed in as a parameter the decorator reads.
   */
  @Audit({
    action: Events.INVITATION_ACCEPT,
    resourceId: (input: { resourceId: string }) => input.resourceId,
    userId: (input: { accepterId: string }) => input.accepterId,
    params: (input: { resourceType: CollaboratorType; inviterId: string }) => ({
      resourceType: input.resourceType,
      inviterId: input.inviterId,
    }),
    emit: true,
  })
  private async recordInvitationAccept(_input: {
    resourceId: string;
    accepterId: string;
    inviterId: string;
    resourceType: CollaboratorType;
  }) {
    // Decorator does all the work; body is empty.
  }
}
