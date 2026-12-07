import type { INestApplication } from '@nestjs/common';
import type { IRole } from '@teable/core';
import { Role } from '@teable/core';
import type { IUserMeVo, UserCollaboratorItem } from '@teable/openapi';
import {
  DELETE_BASE_COLLABORATOR,
  DELETE_SPACE_COLLABORATOR,
  emailBaseInvitation,
  emailSpaceInvitation,
  getBaseCollaboratorList,
  getSpaceCollaboratorList,
  PrincipalType,
  UPDATE_BASE_COLLABORATE,
  UPDATE_SPACE_COLLABORATE,
  updateSpaceCollaborator,
  urlBuilder,
  USER_ME,
} from '@teable/openapi';
import type { AxiosInstance } from 'axios';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import { createBase, createSpace, initApp, permanentDeleteSpace } from './utils/init-app';

interface IMember {
  id: string;
  email: string;
  request: AxiosInstance;
}

// Removing a collaborator takes an owner or a higher role. Changing a role used to skip that
// check between two collaborators of the same role, so either could demote the other and then
// remove them.
describe('changing the role of a collaborator of the same role (e2e)', () => {
  let app: INestApplication;
  let spaceId: string;
  let baseId: string;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const member = async (name: string): Promise<IMember> => {
    const email = `${name}-${stamp}@same-role.com`;
    const request = await createNewUserAxios({ email, password: '12345678a' });
    return { id: (await request.get<IUserMeVo>(USER_ME)).data.id, email, request };
  };
  const target = ({ id }: IMember, role: IRole) => ({
    principalId: id,
    principalType: PrincipalType.User,
    role,
  });
  const removal = ({ id }: IMember) => ({
    params: { principalId: id, principalType: PrincipalType.User },
  });
  const roleOf = (collaborators: unknown[], { email }: IMember) =>
    (collaborators as UserCollaboratorItem[]).find((item) => item.email === email)?.role;

  beforeAll(async () => {
    app = (await initApp()).app;
    spaceId = (await createSpace({ name: 'same role' })).id;
    baseId = (await createBase({ spaceId, name: 'same role' })).id;
  });

  afterAll(async () => {
    await permanentDeleteSpace(spaceId);
    await app.close();
  });

  it('in a space, an editor can neither demote nor remove another editor', async () => {
    const [editor, peer, commenter] = await Promise.all(
      ['space-editor', 'space-peer', 'space-commenter'].map(member)
    );
    await emailSpaceInvitation({
      spaceId,
      emailSpaceInvitationRo: { emails: [editor.email, peer.email], role: Role.Editor },
    });
    await emailSpaceInvitation({
      spaceId,
      emailSpaceInvitationRo: { emails: [commenter.email], role: Role.Commenter },
    });
    const url = urlBuilder(UPDATE_SPACE_COLLABORATE, { spaceId });
    const roles = async () => (await getSpaceCollaboratorList(spaceId)).data.collaborators;

    const demoted = await getError(() => editor.request.patch(url, target(peer, Role.Viewer)));
    expect(demoted?.status).toBe(403);
    const removed = await getError(() =>
      editor.request.delete(urlBuilder(DELETE_SPACE_COLLABORATOR, { spaceId }), removal(peer))
    );
    expect(removed?.status).toBe(403);
    expect(roleOf(await roles(), peer)).toBe(Role.Editor);

    // Setting the role the peer has changes nothing, and a lower role is still the editor's.
    expect((await editor.request.patch(url, target(peer, Role.Editor))).status).toBe(200);
    expect((await editor.request.patch(url, target(commenter, Role.Viewer))).status).toBe(200);
    // An owner still decides over editors.
    await updateSpaceCollaborator({ spaceId, updateSpaceCollaborateRo: target(peer, Role.Viewer) });
    expect(roleOf(await roles(), peer)).toBe(Role.Viewer);
    expect(roleOf(await roles(), commenter)).toBe(Role.Viewer);
  });

  it('in a project, an editor can neither demote nor remove another editor', async () => {
    const [editor, peer] = await Promise.all(['base-editor', 'base-peer'].map(member));
    await emailBaseInvitation({
      baseId,
      emailBaseInvitationRo: { emails: [editor.email, peer.email], role: Role.Editor },
    });

    const demoted = await getError(() =>
      editor.request.patch(
        urlBuilder(UPDATE_BASE_COLLABORATE, { baseId }),
        target(peer, Role.Viewer)
      )
    );
    expect(demoted?.status).toBe(403);
    const removed = await getError(() =>
      editor.request.delete(urlBuilder(DELETE_BASE_COLLABORATOR, { baseId }), removal(peer))
    );
    expect(removed?.status).toBe(403);
    const { collaborators } = (await getBaseCollaboratorList(baseId)).data;
    expect(roleOf(collaborators, peer)).toBe(Role.Editor);
  });
});
