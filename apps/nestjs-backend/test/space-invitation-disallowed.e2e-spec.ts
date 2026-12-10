import type { INestApplication } from '@nestjs/common';
import { Role } from '@teable/core';
import type { CreateSpaceInvitationLinkVo, IUserMeVo, UserCollaboratorItem } from '@teable/openapi';
import {
  ACCEPT_INVITATION_LINK,
  ADD_BASE_COLLABORATOR,
  ADD_SPACE_COLLABORATOR,
  addSpaceCollaborator,
  BASE_COLLABORATE_LIST,
  CREATE_BASE,
  CREATE_BASE_INVITATION_LINK,
  CREATE_SPACE,
  CREATE_SPACE_INVITATION_LINK,
  createSpaceInvitationLink,
  getSpaceCollaboratorList,
  listSpaceInvitationLink,
  PERMANENT_DELETE_SPACE,
  PrincipalType,
  SPACE_COLLABORATE_LIST,
  UPDATE_SPACE_INVITATION_LINK,
  updateSetting,
  urlBuilder,
  USER_ME,
} from '@teable/openapi';
import type { AxiosInstance } from 'axios';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import { createSpace, initApp, permanentDeleteSpace } from './utils/init-app';

interface IMember {
  id: string;
  email: string;
  request: AxiosInstance;
}

// With "Allow sending space invitations" turned off, only an instance admin brings people into
// a space or base. Email invitations were refused, but invitation links and adding a
// collaborator directly were not.
describe('space invitations turned off by the admin (e2e)', () => {
  let app: INestApplication;
  let owner: IMember;
  let ownerSpaceId: string;
  let ownerBaseId: string;
  let adminSpaceId: string;
  let linkMadeBeforehand: CreateSpaceInvitationLinkVo;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const member = async (name: string): Promise<IMember> => {
    const email = `${name}-${stamp}@invite-off.com`;
    const request = await createNewUserAxios({ email, password: '12345678a' });
    return { id: (await request.get<IUserMeVo>(USER_ME)).data.id, email, request };
  };
  const asUser = ({ id }: IMember) => [{ principalId: id, principalType: PrincipalType.User }];
  const hasEmail = (collaborators: unknown[], { email }: IMember) =>
    (collaborators as UserCollaboratorItem[]).some((item) => item.email === email);
  // Base-level collaborators count too: a space list without includeBase leaves them out.
  const isSpaceMember = async (spaceId: string, who: IMember) =>
    hasEmail(
      (
        await owner.request.get(urlBuilder(SPACE_COLLABORATE_LIST, { spaceId }), {
          params: { includeBase: true },
        })
      ).data.collaborators,
      who
    );
  const isBaseMember = async (baseId: string, who: IMember) =>
    hasEmail(
      (await owner.request.get(urlBuilder(BASE_COLLABORATE_LIST, { baseId }))).data.collaborators,
      who
    );

  beforeAll(async () => {
    app = (await initApp()).app;
    owner = await member('owner');
    ownerSpaceId = (await owner.request.post(CREATE_SPACE, { name: 'invite off' })).data.id;
    ownerBaseId = (
      await owner.request.post(CREATE_BASE, { spaceId: ownerSpaceId, name: 'invite off' })
    ).data.id;
    adminSpaceId = (await createSpace({ name: 'invite off admin' })).id;
    linkMadeBeforehand = (
      await owner.request.post(
        urlBuilder(CREATE_SPACE_INVITATION_LINK, { spaceId: ownerSpaceId }),
        {
          role: Role.Editor,
        }
      )
    ).data;
    await updateSetting({ disallowSpaceInvitation: true });
  });

  afterAll(async () => {
    try {
      await updateSetting({ disallowSpaceInvitation: false });
      await owner.request.delete(urlBuilder(PERMANENT_DELETE_SPACE, { spaceId: ownerSpaceId }));
      await permanentDeleteSpace(adminSpaceId);
    } finally {
      await app.close();
    }
  });

  it('refuses a space owner an invitation link to the space or a base', async () => {
    const spaceLink = await getError(() =>
      owner.request.post(urlBuilder(CREATE_SPACE_INVITATION_LINK, { spaceId: ownerSpaceId }), {
        role: Role.Viewer,
      })
    );
    const baseLink = await getError(() =>
      owner.request.post(urlBuilder(CREATE_BASE_INVITATION_LINK, { baseId: ownerBaseId }), {
        role: Role.Viewer,
      })
    );

    expect(spaceLink?.status).toBe(403);
    expect(baseLink?.status).toBe(403);
  });

  it('refuses a space owner adding a collaborator directly to the space or a base', async () => {
    const invitee = await member('direct');

    const toSpace = await getError(() =>
      owner.request.post(urlBuilder(ADD_SPACE_COLLABORATOR, { spaceId: ownerSpaceId }), {
        collaborators: asUser(invitee),
        role: Role.Viewer,
      })
    );
    const toBase = await getError(() =>
      owner.request.post(urlBuilder(ADD_BASE_COLLABORATOR, { baseId: ownerBaseId }), {
        collaborators: asUser(invitee),
        role: Role.Viewer,
      })
    );

    expect(toSpace?.status).toBe(403);
    expect(toBase?.status).toBe(403);
    expect(await isSpaceMember(ownerSpaceId, invitee)).toBe(false);
    expect(await isBaseMember(ownerBaseId, invitee)).toBe(false);
  });

  it('turns away a link a space owner made before invitations were turned off', async () => {
    const joiner = await member('old-link');
    const { invitationId, invitationCode } = linkMadeBeforehand;

    const error = await getError(() =>
      joiner.request.post(ACCEPT_INVITATION_LINK, { invitationId, invitationCode })
    );

    expect(error?.status).toBe(403);
    expect(await isSpaceMember(ownerSpaceId, joiner)).toBe(false);
  });

  it("refuses a space owner raising the role of an admin's link", async () => {
    // An instance admin may still add people: the owner joins the admin's space this way.
    await addSpaceCollaborator(adminSpaceId, { collaborators: asUser(owner), role: Role.Owner });
    const { invitationId } = (
      await createSpaceInvitationLink({
        spaceId: adminSpaceId,
        createSpaceInvitationLinkRo: { role: Role.Viewer },
      })
    ).data;

    const error = await getError(() =>
      owner.request.patch(
        urlBuilder(UPDATE_SPACE_INVITATION_LINK, { spaceId: adminSpaceId, invitationId }),
        { role: Role.Owner }
      )
    );

    expect(error?.status).toBe(403);
    const links = (await listSpaceInvitationLink(adminSpaceId)).data;
    expect(links.find((link) => link.invitationId === invitationId)?.role).toBe(Role.Viewer);
  });

  it('still lets a link an instance admin made bring someone in', async () => {
    const joiner = await member('admin-link');
    const { invitationId, invitationCode } = (
      await createSpaceInvitationLink({
        spaceId: adminSpaceId,
        createSpaceInvitationLinkRo: { role: Role.Viewer },
      })
    ).data;

    await joiner.request.post(ACCEPT_INVITATION_LINK, { invitationId, invitationCode });

    const { collaborators } = (await getSpaceCollaboratorList(adminSpaceId)).data;
    expect(hasEmail(collaborators, joiner)).toBe(true);
  });
});
