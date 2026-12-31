/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHmac } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import type { IRole } from '@teable/core';
import { getPermissions, HttpErrorCode, Role } from '@teable/core';
import { Prisma, PrismaService } from '@teable/db-main-prisma';
import { CollaboratorType, PrincipalType } from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { vi } from 'vitest';
import { mockDeep, mockReset } from 'vitest-mock-extended';
import { getError } from '../../../test/utils/get-error';
import { CustomHttpException } from '../../custom.exception';
import { Events } from '../../event-emitter/events';
import { GlobalModule } from '../../global/global.module';
import type { IClsStore } from '../../types/cls';
import { generateInvitationCode } from '../../utils/code-generate';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { MailSenderService } from '../mail-sender/mail-sender.service';
import { InvitationModule } from './invitation.module';
import { InvitationService } from './invitation.service';

const mockInvitationId = 'invxxxxxxxxx';
const mockInvitationCode = generateInvitationCode(mockInvitationId);

describe('InvitationService', () => {
  const prismaService = mockDeep<PrismaService>();
  const mailSenderService = mockDeep<MailSenderService>();
  const collaboratorService = mockDeep<CollaboratorService>();

  let invitationService: InvitationService;
  let clsService: ClsService<IClsStore>;
  let emitAsync: ReturnType<typeof vi.spyOn>;
  let module: TestingModule;

  const mockUser = { id: 'usr1', name: 'John', email: 'john@example.com' };
  const mockSpace = { id: 'spcxxxxxxxx', name: 'Test Space' };
  const mockInvitedUser = { id: 'usr2', name: 'Bob', email: 'bob@example.com' };
  const defaultCls = {
    user: mockUser,
    tx: {},
    origin: {
      ip: '127.0.0.1',
      byApi: false,
      userAgent: 'test',
      referer: 'test',
    },
  };
  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [InvitationModule, GlobalModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaService)
      .overrideProvider(MailSenderService)
      .useValue(mailSenderService)
      .overrideProvider(CollaboratorService)
      .useValue(collaboratorService)
      .compile();

    clsService = module.get<ClsService<IClsStore>>(ClsService);
    invitationService = module.get<InvitationService>(InvitationService);
    emitAsync = vi
      .spyOn(module.get<EventEmitter2>(EventEmitter2), 'emitAsync')
      .mockResolvedValue([]);
    emitAsync.mockClear();

    prismaService.txClient.mockImplementation(() => {
      return prismaService;
    });

    prismaService.$tx.mockImplementation(async (fn, _options) => {
      return await fn(prismaService);
    });

    prismaService.setting.findMany.mockResolvedValue([]);
  });

  afterEach(async () => {
    await module.close();
    mockReset(prismaService);
  });

  it('generateInvitation', async () => {
    await clsService.runWith(
      {
        ...defaultCls,
        permissions: getPermissions(Role.Owner),
      },
      async () => {
        await invitationService['generateInvitation']({
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
          role: Role.Owner,
          type: 'link',
        });
      }
    );

    expect(prismaService.invitation.create).toHaveBeenCalledWith({
      data: {
        id: expect.anything(),
        invitationCode: expect.anything(),
        spaceId: mockSpace.id,
        role: Role.Owner,
        baseId: null,
        type: 'link',
        expiredTime: null,
        createdBy: mockUser.id,
      },
    });
  });

  describe('emailInvitationBySpace', () => {
    it('should throw error if space not found', async () => {
      prismaService.space.findFirst.mockResolvedValue(null);

      await expect(
        invitationService.emailInvitationBySpace(mockSpace.id, {
          emails: ['notfound@example.com'],
          role: Role.Owner,
        })
      ).rejects.toThrow('Space not found');
    });

    it('should send invitation email correctly', async () => {
      // mock data
      prismaService.space.findFirst.mockResolvedValue(mockSpace as any);
      prismaService.user.findMany.mockResolvedValue([mockInvitedUser as any]);
      vi.spyOn(invitationService as any, 'generateInvitation').mockResolvedValue({
        id: mockInvitationId,
        invitationCode: mockInvitationCode,
      } as any);
      collaboratorService.validateUserAddRole.mockResolvedValue();

      const result = await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () =>
          await invitationService.emailInvitationBySpace(mockSpace.id, {
            emails: [mockInvitedUser.email],
            role: Role.Owner,
          })
      );

      expect(collaboratorService.createSpaceCollaborator).toHaveBeenCalledWith({
        collaborators: [
          {
            principalId: mockInvitedUser.id,
            principalType: PrincipalType.User,
          },
        ],
        spaceId: mockSpace.id,
        role: Role.Owner,
        skipEvent: true,
      });

      expect(prismaService.invitationRecord.create).toHaveBeenCalledWith({
        data: {
          inviter: mockUser.id,
          accepter: mockInvitedUser.id,
          type: 'email',
          baseId: null,
          spaceId: mockSpace.id,
          invitationId: mockInvitationId,
        },
      });
      expect(emitAsync).toHaveBeenCalledWith(
        Events.COLLABORATOR_INVITED,
        expect.objectContaining({
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
          createdBy: mockUser.id,
          invitees: [
            {
              principalId: mockInvitedUser.id,
              principalType: PrincipalType.User,
              email: mockInvitedUser.email,
              invitationId: mockInvitationId,
            },
          ],
          skipSendMail: false,
        })
      );
      expect(result).toEqual({ [mockInvitedUser.email]: { invitationId: mockInvitationId } });
    });

    it('should rollback when tx fails', async () => {
      prismaService.space.findFirst.mockResolvedValue(mockSpace as any);
      prismaService.user.findMany.mockResolvedValue([mockInvitedUser as any]);
      prismaService.$tx.mockRejectedValue(new Error('tx error'));
      collaboratorService.validateUserAddRole.mockResolvedValue();
      vi.spyOn(invitationService as any, 'checkSpaceInvitation').mockResolvedValue(true);

      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => {
          await expect(
            invitationService.emailInvitationBySpace(mockSpace.id, {
              emails: [mockInvitedUser.email],
              role: Role.Owner,
            })
          ).rejects.toThrow('tx error');
        }
      );

      expect(emitAsync).not.toHaveBeenCalledWith(Events.COLLABORATOR_INVITED, expect.anything());
    });
  });

  describe('emailInvitationByBase', () => {
    it('should throw error if base not found', async () => {
      prismaService.base.findFirst.mockResolvedValue(null);

      await expect(
        invitationService.emailInvitationByBase('base1', {
          emails: ['notfound@example.com'],
          role: Role.Creator,
        })
      ).rejects.toThrow('Project not found');
    });

    it('should send invitation email correctly', async () => {
      // mock data
      prismaService.base.findFirst.mockResolvedValue({ id: 'base1' } as any);
      prismaService.user.findMany.mockResolvedValue([mockInvitedUser as any]);
      vi.spyOn(invitationService as any, 'generateInvitation').mockResolvedValue({
        id: mockInvitationId,
        invitationCode: mockInvitationCode,
      } as any);
      collaboratorService.validateUserAddRole.mockResolvedValue();

      const result = await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Creator),
        },
        async () =>
          await invitationService.emailInvitationByBase('base1', {
            emails: [mockInvitedUser.email],
            role: Role.Creator,
          })
      );

      expect(collaboratorService.createBaseCollaborator).toHaveBeenCalledWith({
        collaborators: [
          {
            principalId: mockInvitedUser.id,
            principalType: PrincipalType.User,
          },
        ],
        baseId: 'base1',
        role: Role.Creator,
        skipEvent: true,
      });
      expect(prismaService.invitationRecord.create).toHaveBeenCalledWith({
        data: {
          inviter: mockUser.id,
          accepter: mockInvitedUser.id,
          type: 'email',
          baseId: 'base1',
          spaceId: null,
          invitationId: mockInvitationId,
        },
      });
      expect(emitAsync).toHaveBeenCalledWith(
        Events.COLLABORATOR_INVITED,
        expect.objectContaining({
          resourceId: 'base1',
          resourceType: CollaboratorType.Base,
          createdBy: mockUser.id,
          invitees: [
            {
              principalId: mockInvitedUser.id,
              principalType: PrincipalType.User,
              email: mockInvitedUser.email,
              invitationId: mockInvitationId,
            },
          ],
          skipSendMail: false,
        })
      );
      expect(result).toEqual({ [mockInvitedUser.email]: { invitationId: mockInvitationId } });
    });

    it('should rollback when tx fails', async () => {
      prismaService.base.findFirst.mockResolvedValue({ id: 'base1' } as any);
      prismaService.user.findMany.mockResolvedValue([mockInvitedUser as any]);
      prismaService.$tx.mockRejectedValue(new Error('tx error'));
      collaboratorService.validateUserAddRole.mockResolvedValue();
      vi.spyOn(invitationService as any, 'checkSpaceInvitation').mockResolvedValue(true);
      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
          origin: {
            ip: '127.0.0.1',
            byApi: false,
            userAgent: 'test',
            referer: 'test',
          },
        },
        async () => {
          await expect(
            invitationService.emailInvitationByBase('base1', {
              emails: [mockInvitedUser.email],
              role: Role.Creator,
            })
          ).rejects.toThrow('tx error');
        }
      );

      expect(emitAsync).not.toHaveBeenCalledWith(Events.COLLABORATOR_INVITED, expect.anything());
    });
  });

  describe('banned email domains', () => {
    beforeEach(() => {
      prismaService.space.findFirst.mockResolvedValue(mockSpace as any);
      prismaService.setting.findMany.mockResolvedValue([
        { name: 'bannedEmailDomains', content: JSON.stringify(['tankmail.cn']) },
      ] as any);
      vi.spyOn(invitationService as any, 'generateInvitation').mockResolvedValue({
        id: mockInvitationId,
        invitationCode: mockInvitationCode,
      } as any);
      collaboratorService.validateUserAddRole.mockResolvedValue();
    });

    it('should drop banned-domain invitees without creating accounts or sending mail', async () => {
      prismaService.user.findMany.mockResolvedValue([mockInvitedUser as any]);

      const result = await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () =>
          await invitationService.emailInvitationBySpace(mockSpace.id, {
            emails: [mockInvitedUser.email, 'spammer@tankmail.cn'],
            role: Role.Owner,
          })
      );

      expect(prismaService.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: { in: [mockInvitedUser.email] } } })
      );
      expect(prismaService.user.create).not.toHaveBeenCalled();
      expect(result).toEqual({ [mockInvitedUser.email]: { invitationId: mockInvitationId } });
    });

    it('should mark the invited event skipSendMail when the inviter email domain is banned', async () => {
      prismaService.user.findMany.mockResolvedValue([mockInvitedUser as any]);

      const result = await clsService.runWith(
        {
          ...defaultCls,
          user: { ...mockUser, email: 'inviter@tankmail.cn' },
          permissions: getPermissions(Role.Owner),
        },
        async () =>
          await invitationService.emailInvitationBySpace(mockSpace.id, {
            emails: [mockInvitedUser.email],
            role: Role.Owner,
          })
      );

      expect(collaboratorService.createSpaceCollaborator).toHaveBeenCalled();
      expect(emitAsync).toHaveBeenCalledWith(
        Events.COLLABORATOR_INVITED,
        expect.objectContaining({ skipSendMail: true })
      );
      expect(result).toEqual({ [mockInvitedUser.email]: { invitationId: mockInvitationId } });
    });
  });

  describe('acceptInvitationLink', () => {
    const acceptInvitationLinkRo = {
      invitationCode: mockInvitationCode,
      invitationId: mockInvitationId,
    };

    it('should throw BadRequestException for invalid code', async () => {
      const errorAcceptInvitationLinkRo = {
        invitationCode: generateInvitationCode('xxxxx'),
        invitationId: mockInvitationId,
      };

      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => {
          const error = await getError(() =>
            invitationService.acceptInvitationLink(errorAcceptInvitationLinkRo)
          );
          expect(error).toBeDefined();
          expect(error?.status).toBe(400);
          expect(error?.message).toBe('Invalid invitation code');
        }
      );
    });
    it('turns a wrong code away without asking the database', async () => {
      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => {
          const error = await getError(() =>
            invitationService.acceptInvitationLink({
              invitationId: mockInvitationId,
              invitationCode: generateInvitationCode('invsomeoneelse'),
            })
          );
          expect(error?.message).toBe('Invalid invitation code');
        }
      );
      expect(prismaService.invitation.findFirst).not.toHaveBeenCalled();
    });
    it('accepts a link sent before the invitation secret changed while its _OLD holds the old value', async () => {
      const previous = process.env.BACKEND_INVITATION_SECRET_OLD;
      process.env.BACKEND_INVITATION_SECRET_OLD = 'previous-secret-key';
      try {
        prismaService.invitation.findFirst.mockResolvedValue({
          spaceId: mockSpace.id,
          type: 'email',
        } as any);
        const result = await clsService.runWith(
          {
            ...defaultCls,
            permissions: getPermissions(Role.Owner),
          },
          async () =>
            await invitationService.acceptInvitationLink({
              invitationId: mockInvitationId,
              invitationCode: createHmac('sha256', 'previous-secret-key')
                .update(mockInvitationId)
                .digest('hex'),
            })
        );
        expect(result.spaceId).toEqual(mockSpace.id);
      } finally {
        if (previous === undefined) delete process.env.BACKEND_INVITATION_SECRET_OLD;
        else process.env.BACKEND_INVITATION_SECRET_OLD = previous;
      }
    });
    it('should throw NotFoundException for not found link invitation', async () => {
      prismaService.invitation.findFirst.mockResolvedValue(null);

      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => {
          const error = await getError(() =>
            invitationService.acceptInvitationLink(acceptInvitationLinkRo)
          );
          expect(error).toBeDefined();
          expect(error?.status).toBe(404);
          expect(error?.message).toBe('Invitation link not found');
        }
      );
    });
    it('should throw ForbiddenException for expired link', async () => {
      prismaService.invitation.findFirst.mockResolvedValue({
        id: mockInvitationId,
        invitationCode: mockInvitationCode,
        type: 'link',
        expiredTime: new Date('2022-01-01'),
        spaceId: mockSpace.id,
        baseId: null,
        deletedTime: null,
        createdTime: new Date('2022-01-02'),
        role: Role.Owner,
        createdBy: mockUser.id,
        lastModifiedBy: null,
        lastModifiedTime: null,
      });
      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => {
          const error = await getError(() =>
            invitationService.acceptInvitationLink(acceptInvitationLinkRo)
          );
          expect(error).toBeDefined();
          expect(error?.status).toBe(400);
          expect(error?.message).toBe('Invitation link has expired');
        }
      );
    });
    it('should return success for email', async () => {
      prismaService.invitation.findFirst.mockResolvedValue({
        id: mockInvitationId,
        invitationCode: mockInvitationCode,
        type: 'email',
        expiredTime: null,
        spaceId: mockSpace.id,
        baseId: null,
        deletedTime: null,
        createdTime: new Date(),
        role: Role.Owner,
        createdBy: mockUser.id,
        lastModifiedBy: null,
        lastModifiedTime: null,
      });
      prismaService.collaborator.count.mockImplementation(() => Promise.resolve(0) as any);
      await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => await invitationService.acceptInvitationLink(acceptInvitationLinkRo)
      );
      expect(prismaService.collaborator.count).toHaveBeenCalledTimes(0);
    });
    it('exist collaborator', async () => {
      prismaService.invitation.findFirst.mockResolvedValue({ spaceId: mockSpace.id } as any);
      prismaService.collaborator.count.mockResolvedValue(1);
      const result = await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => await invitationService.acceptInvitationLink(acceptInvitationLinkRo)
      );
      expect(result.spaceId).toEqual(mockSpace.id);
    });
    it('should create collaborator and invitation record', async () => {
      const mockInvitation = {
        id: mockInvitationId,
        invitationCode: mockInvitationCode,
        type: 'link',
        expiredTime: null,
        spaceId: mockSpace.id,
        baseId: null,
        deletedTime: null,
        createdTime: new Date('2022-01-02'),
        role: Role.Owner,
        createdBy: 'createdBy',
        lastModifiedBy: null,
        lastModifiedTime: null,
      };
      prismaService.invitation.findFirst.mockResolvedValue(mockInvitation);
      prismaService.collaborator.count.mockResolvedValue(0);
      prismaService.user.findFirst.mockResolvedValue({ id: 'createdBy' } as any);
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Owner);

      const result = await clsService.runWith(
        {
          ...defaultCls,
          permissions: getPermissions(Role.Owner),
        },
        async () => await invitationService.acceptInvitationLink(acceptInvitationLinkRo)
      );

      expect(prismaService.invitationRecord.create).toHaveBeenCalledWith({
        data: {
          invitationId: mockInvitation.id,
          inviter: mockInvitation.createdBy,
          accepter: mockUser.id,
          type: mockInvitation.type,
          spaceId: mockInvitation.spaceId,
          baseId: mockInvitation.baseId,
        },
      });
      expect(collaboratorService.createSpaceCollaborator).toHaveBeenCalledWith({
        collaborators: [
          {
            principalId: mockUser.id,
            principalType: PrincipalType.User,
          },
        ],
        spaceId: mockSpace.id,
        role: Role.Owner,
        createdBy: 'createdBy',
        skipEvent: true,
      });
      expect(result.spaceId).toEqual(mockInvitation.spaceId);
    });
  });

  describe('a link whose creator may no longer invite', () => {
    const usrCreator = 'usrCreator';
    const usrOwner = 'usrOwner';
    /** The roles held today; an account that is closed has none, whatever its rows say. */
    let roles: Record<string, IRole>;
    let closed: string[];
    let link: { role: IRole; lastModifiedBy: string | null };

    const run = <T>(fn: () => Promise<T>) => clsService.runWith(defaultCls as any, fn);
    const accept = () =>
      run(() =>
        getError(() =>
          invitationService.acceptInvitationLink({
            invitationCode: mockInvitationCode,
            invitationId: mockInvitationId,
          })
        )
      );
    const invitation = () => ({
      id: mockInvitationId,
      invitationCode: mockInvitationCode,
      type: 'link',
      expiredTime: null,
      spaceId: mockSpace.id,
      baseId: null,
      deletedTime: null,
      createdTime: new Date('2026-12-01T00:00:00.000Z'),
      createdBy: usrCreator,
      lastModifiedTime: null,
      ...link,
    });

    beforeEach(() => {
      roles = { [usrCreator]: Role.Creator, [usrOwner]: Role.Owner, [mockUser.id]: Role.Owner };
      closed = [];
      link = { role: Role.Creator, lastModifiedBy: null };
      prismaService.collaborator.count.mockResolvedValue(0);
      prismaService.invitation.findFirst.mockImplementation((() =>
        Promise.resolve(invitation())) as any);
      prismaService.invitation.findMany.mockImplementation((() =>
        Promise.resolve([invitation()])) as any);
      prismaService.user.findFirst.mockImplementation((({ where }: any) =>
        Promise.resolve(closed.includes(where.id) ? null : { id: where.id })) as any);
      collaboratorService.getUserMaxRole.mockImplementation(async ({ userId }) => roles[userId]);
      collaboratorService.createSpaceCollaborator.mockClear();
    });

    afterEach(() => {
      collaboratorService.getUserMaxRole.mockReset();
    });

    const listed = async () =>
      (await run(() => invitationService.getInvitationLink(mockSpace.id, CollaboratorType.Space)))
        .length;

    it.each([
      ['still holds the role', () => undefined],
      ['holds a higher one', () => (roles[usrCreator] = Role.Owner)],
      [
        'may not grant the role someone else has since given it',
        () => (link = { role: Role.Owner, lastModifiedBy: usrOwner }),
      ],
      [
        'may no longer grant its role, but who raised it may',
        () => {
          roles[usrCreator] = Role.Editor;
          link.lastModifiedBy = usrOwner;
        },
      ],
    ])('works while the creator %s', async (_label, arrange) => {
      arrange();
      expect(await accept()).toBeUndefined();
      expect(collaboratorService.createSpaceCollaborator).toHaveBeenCalledTimes(1);
      expect(await listed()).toBe(1);
    });

    it.each([
      ['was removed', () => delete roles[usrCreator]],
      ['holds a lower role', () => (roles[usrCreator] = Role.Editor)],
      ['has a closed account', () => closed.push(usrCreator)],
      [
        'was removed after an owner changed the role',
        () => {
          delete roles[usrCreator];
          link.lastModifiedBy = usrOwner;
        },
      ],
      [
        'may not grant its role, nor may who set it any longer',
        () => {
          link = { role: Role.Owner, lastModifiedBy: usrOwner };
          delete roles[usrOwner];
        },
      ],
      [
        'may grant its role, but who raised it to that was removed',
        () => {
          roles[usrCreator] = Role.Owner;
          link.lastModifiedBy = 'usrRemoved';
        },
      ],
    ])('is as good as gone once the creator %s', async (_label, arrange) => {
      arrange();
      expect((await accept())?.status).toBe(404);
      expect(collaboratorService.createSpaceCollaborator).not.toHaveBeenCalled();
      expect(await listed()).toBe(0);
    });

    it('looks up each creator once, however many links they made', async () => {
      prismaService.invitation.findMany.mockResolvedValue([
        invitation(),
        { ...invitation(), role: Role.Viewer },
        { ...invitation(), lastModifiedBy: usrOwner },
      ] as any);
      expect(await listed()).toBe(3);
      const asked = collaboratorService.getUserMaxRole.mock.calls.map(([{ userId }]) => userId);
      expect(asked).toEqual([mockUser.id, usrCreator, usrOwner]);
    });

    it.each([
      ['raised', Role.Viewer, Role.Editor, { lastModifiedBy: mockUser.id }],
      ['lowered', Role.Editor, Role.Viewer, {}],
      ['left as it is', Role.Editor, Role.Editor, {}],
    ])('notes who set the role when it is %s', async (_label, from, role, noted) => {
      prismaService.invitation.findFirst.mockResolvedValue({ role: from } as any);
      prismaService.invitation.update.mockResolvedValue({ id: mockInvitationId } as any);
      await run(() =>
        invitationService.updateInvitationLink({
          invitationId: mockInvitationId,
          role,
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
        })
      );
      expect(prismaService.invitation.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: { role, ...noted } })
      );
    });

    it('counts a role the creator holds through a department', async () => {
      const getUserOrganization = vi.fn().mockResolvedValue({ departments: [{ id: 'dpt1' }] });
      Object.assign(invitationService, { userOrganizationResolver: { getUserOrganization } });

      expect(await accept()).toBeUndefined();
      expect(getUserOrganization).toHaveBeenCalledWith(usrCreator, true);
      expect(collaboratorService.getUserMaxRole).toHaveBeenCalledWith({
        departmentIds: ['dpt1'],
        userId: usrCreator,
        resourceId: mockSpace.id,
        resourceType: CollaboratorType.Space,
      });
    });
  });

  describe('invitation link audit', () => {
    const mockBaseId = 'bsexxxxxxxxx';
    const auditRows = () =>
      emitAsync.mock.calls
        .filter(([event]: unknown[]) => event === Events.AUDIT_LOG_EMIT)
        .map(([, row]: unknown[]) => row);
    const runAsOwner = <T>(fn: () => Promise<T>) =>
      clsService.runWith({ ...defaultCls, permissions: getPermissions(Role.Owner) }, fn);

    beforeEach(() => {
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Owner);
    });

    it('writes invitation.link.delete with the removed link role', async () => {
      prismaService.invitation.findFirst.mockResolvedValue({ role: Role.Editor } as any);
      prismaService.invitation.update.mockResolvedValue({
        id: mockInvitationId,
        role: Role.Editor,
      } as any);

      await runAsOwner(() =>
        invitationService.deleteInvitationLink({
          invitationId: mockInvitationId,
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
        })
      );

      expect(auditRows()).toEqual([
        expect.objectContaining({
          action: Events.INVITATION_LINK_DELETE,
          resourceId: mockSpace.id,
          params: {
            resourceType: CollaboratorType.Space,
            invitationId: mockInvitationId,
            role: Role.Editor,
            spaceId: mockSpace.id,
          },
        }),
      ]);
    });

    it('does not audit a link delete that fails', async () => {
      prismaService.invitation.update.mockRejectedValue(new Error('Record not found'));

      await expect(
        runAsOwner(() =>
          invitationService.deleteInvitationLink({
            invitationId: mockInvitationId,
            resourceId: mockBaseId,
            resourceType: CollaboratorType.Base,
          })
        )
      ).rejects.toThrow('Record not found');
      expect(auditRows()).toEqual([]);
    });

    it('writes invitation.link.update with oldRole and newRole', async () => {
      prismaService.invitation.findFirst.mockResolvedValue({ role: Role.Editor } as any);
      prismaService.invitation.update.mockResolvedValue({ id: mockInvitationId } as any);

      const result = await runAsOwner(() =>
        invitationService.updateInvitationLink({
          invitationId: mockInvitationId,
          role: Role.Viewer,
          resourceId: mockBaseId,
          resourceType: CollaboratorType.Base,
        })
      );

      expect(result).toEqual({ invitationId: mockInvitationId, role: Role.Viewer });
      expect(prismaService.invitation.findFirst).toHaveBeenCalledWith({
        where: { id: mockInvitationId, type: 'link', baseId: mockBaseId, deletedTime: null },
        select: { role: true },
      });
      expect(auditRows()).toEqual([
        expect.objectContaining({
          action: Events.INVITATION_LINK_UPDATE,
          resourceId: mockBaseId,
          params: {
            resourceType: CollaboratorType.Base,
            invitationId: mockInvitationId,
            oldRole: Role.Editor,
            newRole: Role.Viewer,
            baseId: mockBaseId,
          },
        }),
      ]);
    });

    it.each([
      [
        'deleting',
        () =>
          invitationService.deleteInvitationLink({
            invitationId: mockInvitationId,
            resourceId: mockBaseId,
            resourceType: CollaboratorType.Base,
          }),
      ],
      [
        'changing the role of',
        () =>
          invitationService.updateInvitationLink({
            invitationId: mockInvitationId,
            role: Role.Viewer,
            resourceId: mockBaseId,
            resourceType: CollaboratorType.Base,
          }),
      ],
    ])('answers 404 to %s a link that is already deleted', async (_, act) => {
      // A deleted link keeps its row, so only a query that asks for deletedTime null misses it.
      const link = { id: mockInvitationId, role: Role.Editor };
      const isAskedForLive = (args: any) => args.where.deletedTime === null;
      prismaService.invitation.findFirst.mockImplementation((async (args: any) =>
        isAskedForLive(args) ? null : link) as any);
      prismaService.invitation.update.mockImplementation((async (args: any) => {
        if (!isAskedForLive(args)) return link;
        throw new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        });
      }) as any);

      await expect(runAsOwner(act)).rejects.toMatchObject({ code: HttpErrorCode.NOT_FOUND });
      expect(auditRows()).toEqual([]);
    });

    it('does not audit a same-role link update', async () => {
      prismaService.invitation.findFirst.mockResolvedValue({ role: Role.Editor } as any);
      prismaService.invitation.update.mockResolvedValue({ id: mockInvitationId } as any);

      await runAsOwner(() =>
        invitationService.updateInvitationLink({
          invitationId: mockInvitationId,
          role: Role.Editor,
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
        })
      );

      expect(prismaService.invitation.update).toHaveBeenCalled();
      expect(auditRows()).toEqual([]);
    });
  });

  describe('invitation link role scope', () => {
    const links = [Role.Owner, Role.Creator, Role.Editor].map((role, index) => ({
      id: `inv${index}xxxxxxxx`,
      role,
      createdBy: 'usr0',
      createdTime: new Date('2026-12-01T00:00:00.000Z'),
      lastModifiedBy: null,
      invitationCode: `code${index}`,
    }));
    const run = <T>(fn: () => Promise<T>) => clsService.runWith(defaultCls as any, fn);
    const listRoles = async () =>
      (
        await run(() => invitationService.getInvitationLink(mockSpace.id, CollaboratorType.Space))
      ).map((link) => link.role);

    beforeEach(() => {
      collaboratorService.getUserMaxRole.mockReset();
      collaboratorService.validateUserAddRole.mockReset();
      prismaService.invitation.findMany.mockResolvedValue(links as any);
      prismaService.user.findFirst.mockResolvedValue({ id: 'usr0' } as any);
    });

    it('lists only the links of a role the caller could grant', async () => {
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Creator);
      expect(await listRoles()).toEqual([Role.Creator, Role.Editor]);
      expect(collaboratorService.getUserMaxRole).toHaveBeenCalledWith({
        departmentIds: undefined,
        userId: mockUser.id,
        resourceId: mockSpace.id,
        resourceType: CollaboratorType.Space,
      });
    });

    it('lists every link to an owner', async () => {
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Owner);
      expect(await listRoles()).toEqual([Role.Owner, Role.Creator, Role.Editor]);
    });

    it('lists nothing to a caller who holds no role there', async () => {
      collaboratorService.getUserMaxRole.mockResolvedValue(undefined);
      expect(await listRoles()).toEqual([]);
    });

    it('answers a delete of a link above the caller as not found', async () => {
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Creator);
      prismaService.invitation.findFirst.mockResolvedValue({ role: Role.Owner } as any);

      const error = await getError(() =>
        run(() =>
          invitationService.deleteInvitationLink({
            invitationId: links[0].id,
            resourceId: mockSpace.id,
            resourceType: CollaboratorType.Space,
          })
        )
      );

      expect(error?.status).toBe(404);
      expect(prismaService.invitation.update).not.toHaveBeenCalled();
    });

    it('answers a role change of a link above the caller as not found, even to a lower role', async () => {
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Creator);
      prismaService.invitation.findFirst.mockResolvedValue({ role: Role.Owner } as any);

      const error = await getError(() =>
        run(() =>
          invitationService.updateInvitationLink({
            invitationId: links[0].id,
            role: Role.Editor,
            resourceId: mockSpace.id,
            resourceType: CollaboratorType.Space,
          })
        )
      );

      expect(error?.status).toBe(404);
      expect(collaboratorService.validateUserAddRole).not.toHaveBeenCalled();
      expect(prismaService.invitation.update).not.toHaveBeenCalled();
    });

    it('lets a caller delete and change a link of their own role', async () => {
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Creator);
      prismaService.invitation.findFirst.mockResolvedValue({ role: Role.Creator } as any);
      prismaService.invitation.update.mockResolvedValue({
        id: links[1].id,
        role: Role.Creator,
      } as any);

      await run(() =>
        invitationService.updateInvitationLink({
          invitationId: links[1].id,
          role: Role.Editor,
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
        })
      );
      await run(() =>
        invitationService.deleteInvitationLink({
          invitationId: links[1].id,
          resourceId: mockSpace.id,
          resourceType: CollaboratorType.Space,
        })
      );

      expect(prismaService.invitation.update).toHaveBeenCalledTimes(2);
    });
  });
  describe('with space invitations turned off', () => {
    const run = <T>(fn: () => Promise<T>, isAdmin = false) =>
      clsService.runWith(
        { ...defaultCls, user: { ...mockUser, isAdmin }, permissions: getPermissions(Role.Owner) },
        fn
      );
    const disallowed = () =>
      new CustomHttpException('disallowed', HttpErrorCode.RESTRICTED_RESOURCE);
    const linkMadeBy = (createdBy: string) => ({
      id: mockInvitationId,
      invitationCode: mockInvitationCode,
      type: 'link',
      expiredTime: null,
      spaceId: mockSpace.id,
      baseId: null,
      deletedTime: null,
      createdTime: new Date(),
      role: Role.Editor,
      createdBy,
      lastModifiedBy: null,
      lastModifiedTime: null,
    });
    const accept = () =>
      invitationService.acceptInvitationLink({
        invitationCode: mockInvitationCode,
        invitationId: mockInvitationId,
      });

    beforeEach(() => {
      collaboratorService.checkSpaceInvitation.mockRejectedValue(disallowed());
      collaboratorService.isSpaceInvitationDisallowed.mockResolvedValue(true);
      collaboratorService.spaceInvitationDisallowedError.mockImplementation(disallowed);
      collaboratorService.validateUserAddRole.mockResolvedValue();
      collaboratorService.getUserMaxRole.mockResolvedValue(Role.Owner);
      collaboratorService.createSpaceCollaborator.mockClear();
    });

    afterEach(() => {
      collaboratorService.getUserMaxRole.mockReset();
      collaboratorService.checkSpaceInvitation.mockReset();
      collaboratorService.isSpaceInvitationDisallowed.mockReset();
      collaboratorService.spaceInvitationDisallowedError.mockReset();
    });

    it('refuses to create an invitation link when the setting refuses the caller', async () => {
      const error = await run(() =>
        getError(() =>
          invitationService.generateInvitationLink({
            role: Role.Editor,
            resourceId: mockSpace.id,
            resourceType: CollaboratorType.Space,
          })
        )
      );

      expect(error?.status).toBe(403);
      expect(prismaService.invitation.create).not.toHaveBeenCalled();
    });

    it('refuses to change the role of a link when the setting refuses the caller', async () => {
      const error = await run(() =>
        getError(() =>
          invitationService.updateInvitationLink({
            invitationId: mockInvitationId,
            role: Role.Owner,
            resourceId: mockSpace.id,
            resourceType: CollaboratorType.Space,
          })
        )
      );

      expect(error?.status).toBe(403);
      expect(prismaService.invitation.update).not.toHaveBeenCalled();
    });

    it('turns away a link no active instance admin created', async () => {
      prismaService.invitation.findFirst.mockResolvedValue(linkMadeBy('usrMember'));
      prismaService.collaborator.count.mockResolvedValue(0);
      // A non-admin creator, or an admin whose account was since deactivated or deleted.
      prismaService.user.findFirst.mockResolvedValue(null);

      const error = await run(() => getError(accept));

      expect(error?.status).toBe(403);
      expect(prismaService.user.findFirst).toHaveBeenCalledWith({
        where: { id: 'usrMember', deletedTime: null, deactivatedTime: null },
        select: { isAdmin: true },
      });
      expect(collaboratorService.createSpaceCollaborator).not.toHaveBeenCalled();
    });

    it('still accepts a link an active instance admin created', async () => {
      prismaService.invitation.findFirst.mockResolvedValue(linkMadeBy('usrAdmin'));
      prismaService.collaborator.count.mockResolvedValue(0);
      prismaService.user.findFirst.mockResolvedValue({ isAdmin: true } as any);

      const result = await run(accept);

      expect(result.spaceId).toBe(mockSpace.id);
      expect(collaboratorService.createSpaceCollaborator).toHaveBeenCalled();
    });

    it('lets an instance admin accept any link', async () => {
      prismaService.invitation.findFirst.mockResolvedValue(linkMadeBy('usrMember'));
      prismaService.collaborator.count.mockResolvedValue(0);
      prismaService.user.findFirst.mockResolvedValue({ id: 'usrMember', isAdmin: false } as any);
      collaboratorService.isSpaceInvitationDisallowed.mockClear();

      const result = await run(accept, true);

      expect(result.spaceId).toBe(mockSpace.id);
      expect(collaboratorService.isSpaceInvitationDisallowed).not.toHaveBeenCalled();
      expect(collaboratorService.createSpaceCollaborator).toHaveBeenCalled();
    });

    it('lets someone who is already a member open a link', async () => {
      prismaService.invitation.findFirst.mockResolvedValue(linkMadeBy('usrMember'));
      prismaService.collaborator.count.mockResolvedValue(1);

      const result = await run(accept);

      expect(result.spaceId).toBe(mockSpace.id);
      expect(prismaService.user.findFirst).not.toHaveBeenCalled();
    });
  });
});
