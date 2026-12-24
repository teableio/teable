/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import { Role } from '@teable/core';
import type {
  CreateAccessTokenVo,
  IGetBasePermissionVo,
  IGetTempTokenVo,
  OAuthCreateVo,
} from '@teable/openapi';
import {
  axios as defaultAxios,
  createAxios,
  createBase,
  EMAIL_SPACE_INVITATION,
  urlBuilder,
  USER_ME,
} from '@teable/openapi';
import type { AxiosInstance } from 'axios';
import dayjs from 'dayjs';
import { ClsService } from 'nestjs-cls';
import { AuthService } from '../src/features/auth/auth.service';
import { JwtAuthInternalType } from '../src/features/auth/strategies/types';
import type { IClsStore } from '../src/types/cls';
import { createAppToken } from './utils/app-token';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import { initApp, permanentDeleteBase } from './utils/init-app';

/**
 * Two tokens carry a user's identity without being the user at the keyboard: the base-scoped
 * token handed to a script (confined to one base) and an AI sandbox's token. Neither may act on
 * the account, and the script's token reaches nothing outside its base nor more than its user's
 * own role there.
 */
describe('Tokens confined to a base or an agent (e2e)', () => {
  let app: INestApplication;
  const spaceId = globalThis.testConfig.spaceId;
  let baseId: string;
  let otherBaseId: string;
  let creator: AxiosInstance;
  let creatorId: string;

  const bearer = (token: string) => {
    const client = createAxios();
    client.defaults.baseURL = defaultAxios.defaults.baseURL;
    client.defaults.headers.common.Authorization = `Bearer ${token}`;
    return client;
  };

  const asUser = <T>(userId: string, work: () => Promise<T>) =>
    app.get(ClsService<IClsStore>).runWith({ user: { id: userId } } as unknown as IClsStore, work);

  const scriptToken = async (userId: string, forBaseId: string) =>
    (
      await asUser(userId, () =>
        app.get(AuthService).getTempInternalToken(forBaseId, JwtAuthInternalType.User)
      )
    ).accessToken;

  const sandboxToken = async (userId: string) =>
    (
      await asUser(userId, () =>
        app.get(AuthService).getTempToken({ source: 'sandbox', expiresIn: '24h' })
      )
    ).accessToken;

  const payloadOf = (token: string) =>
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

  const statusOf = async (request: () => Promise<unknown>) => (await getError(request))?.status;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    baseId = (await createBase({ spaceId, name: 'confined token' })).data.id;
    otherBaseId = (await createBase({ spaceId, name: 'confined token, another base' })).data.id;

    const email = `confined-token-creator-${Date.now()}@example.com`;
    creator = await createNewUserAxios({ email, password: '12345678' });
    creatorId = (await creator.get(USER_ME)).data.id;
    await defaultAxios.post(urlBuilder(EMAIL_SPACE_INVITATION, { spaceId }), {
      role: Role.Creator,
      emails: [email],
    });
  });

  afterAll(async () => {
    await permanentDeleteBase(baseId);
    await permanentDeleteBase(otherBaseId);
    await app.close();
  });

  it("keeps a script's token to its own base", async () => {
    const script = bearer(await scriptToken(globalThis.testConfig.userId, baseId));

    expect((await script.get(`/base/${baseId}`)).status).toBe(200);
    expect(await statusOf(() => script.get(`/base/${otherBaseId}`))).toBe(403);
    expect(await statusOf(() => script.get(`/space/${spaceId}`))).toBe(403);
    expect(await statusOf(() => script.post('/space', { name: 'from a script' }))).toBe(403);
  });

  it("holds a script's token to the role of its user, not owner", async () => {
    const script = bearer(await scriptToken(creatorId, baseId));

    const { data } = await script.get<IGetBasePermissionVo>(`/base/${baseId}/permission`);
    const { data: own } = await creator.get<IGetBasePermissionVo>(`/base/${baseId}/permission`);

    expect(data).toEqual(own);
    expect(data['app|readUserPii']).toBe(false);
    expect(data['base|update']).toBe(true);
  });

  describe.each([
    ['a script', () => scriptToken(creatorId, baseId)],
    ['an AI sandbox', () => sandboxToken(creatorId)],
  ])("%s's token", (_label, mint) => {
    let token: AxiosInstance;
    let pat: CreateAccessTokenVo;

    beforeAll(async () => {
      token = bearer(await mint());
      pat = (
        await creator.post<CreateAccessTokenVo>('/access-token', {
          name: 'confined token e2e',
          scopes: ['base|read'],
          baseIds: [baseId],
          expiredTime: dayjs().add(1, 'day').format('YYYY-MM-DD'),
        })
      ).data;
    });

    afterAll(async () => {
      await creator.delete(`/access-token/${pat.id}`);
    });

    it('cannot manage personal access tokens', async () => {
      const expiredTime = dayjs().add(7, 'day').format('YYYY-MM-DD');
      expect(
        await statusOf(() =>
          token.post('/access-token', {
            name: 'minted by a token',
            scopes: ['base|read'],
            hasFullAccess: true,
            expiredTime,
          })
        )
      ).toBe(403);
      expect(
        await statusOf(() =>
          token.put(`/access-token/${pat.id}`, {
            name: 'widened',
            scopes: ['base|read', 'base|update'],
            hasFullAccess: true,
          })
        )
      ).toBe(403);
      expect(
        await statusOf(() => token.post(`/access-token/${pat.id}/refresh`, { expiredTime }))
      ).toBe(403);
      expect(await statusOf(() => token.delete(`/access-token/${pat.id}`))).toBe(403);

      const { data: kept } = await creator.get(`/access-token/${pat.id}`);
      expect(kept).toMatchObject({ name: 'confined token e2e', scopes: ['base|read'] });
    });

    it('cannot change the password or email, nor delete the account', async () => {
      expect(
        await statusOf(() => token.post('/auth/add-password', { password: 'Taken12345' }))
      ).toBe(403);
      expect(
        await statusOf(() =>
          token.patch('/auth/change-password', { password: '12345678', newPassword: 'Taken12345' })
        )
      ).toBe(403);
      expect(
        await statusOf(() =>
          token.post('/auth/send-change-email-code', {
            email: 'taken@example.com',
            password: '12345678',
          })
        )
      ).toBe(403);
      expect(
        await statusOf(() =>
          token.patch('/auth/change-email', { email: 'taken@example.com', token: 'x', code: 'x' })
        )
      ).toBe(403);
      expect(
        await statusOf(() => token.delete('/auth/user', { params: { confirm: 'DELETE' } }))
      ).toBe(403);

      expect((await creator.get(USER_ME)).data.id).toBe(creatorId);
    });

    it('cannot start an OAuth grant nor read its pages', async () => {
      const { data: client } = await creator.post<OAuthCreateVo>('/oauth/client', {
        name: 'confined token grant',
        redirectUris: ['http://localhost:3000/callback'],
        scopes: ['user|email_read'],
        homepage: 'http://localhost:3000',
      });
      try {
        const authorize = (caller: AxiosInstance) =>
          caller.get('/oauth/authorize', {
            params: {
              response_type: 'code',
              client_id: client.clientId,
              redirect_uri: client.redirectUris[0],
              scope: 'user|email_read',
            },
            maxRedirects: 0,
            validateStatus: (status) => status === 302,
          });
        expect(await statusOf(() => authorize(token))).toBe(403);

        // The browser session still starts the grant and reads it back.
        const started = await authorize(creator);
        const transactionId = new URL(
          started.headers.location,
          'http://localhost'
        ).searchParams.get('transaction_id');
        expect(transactionId).toBeTruthy();
        expect(await statusOf(() => token.get(`/oauth/decision/${transactionId}`))).toBe(403);
        expect((await creator.get(`/oauth/decision/${transactionId}`)).status).toBe(200);

        expect(await statusOf(() => token.get('/oauth/device/ABCD-EFGH'))).toBe(403);
        expect(await statusOf(() => creator.get('/oauth/device/ABCD-EFGH'))).toBe(404);
      } finally {
        await creator.delete(`/oauth/client/${client.clientId}`);
      }
    });

    it('cannot register an OAuth app nor approve a grant', async () => {
      expect(
        await statusOf(() =>
          token.post('/oauth/client', {
            name: 'registered by a token',
            redirectUris: ['https://example.com/callback'],
          })
        )
      ).toBe(403);
      expect(await statusOf(() => token.post('/oauth/decision', {}))).toBe(403);
      expect(
        await statusOf(() =>
          token.post('/oauth/device/decision', { userCode: 'ABCD-EFGH', approve: true })
        )
      ).toBe(403);
    });
  });

  it('refuses a temporary token to a script but keeps one for an AI sandbox', async () => {
    const script = bearer(await scriptToken(creatorId, baseId));
    expect(await statusOf(() => script.get('/auth/temp-token'))).toBe(403);

    const sandbox = bearer(await sandboxToken(creatorId));
    const { data } = await sandbox.get<{ accessToken: string }>('/auth/temp-token');
    const payload = payloadOf(data.accessToken);
    expect(payload).toMatchObject({ userId: creatorId, source: 'sandbox' });
    // The sandbox's own token has a day left, so the new one gets the usual ten minutes (its end
    // is fixed just before it is signed).
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    expect(payload.exp - payload.iat).toBeGreaterThan(590);
  });

  it('ends a temporary token with the sandbox token it was asked for with', async () => {
    const { accessToken } = await asUser(creatorId, () =>
      app.get(AuthService).getTempToken({ source: 'sandbox', expiresIn: '60s' })
    );
    const { data } = await bearer(accessToken).get<IGetTempTokenVo>('/auth/temp-token');

    const { exp } = payloadOf(accessToken);
    expect(payloadOf(data.accessToken)).toMatchObject({ source: 'sandbox', exp });
    expect(Date.parse(data.expiresTime)).toBe(exp * 1000);
    expect((await bearer(data.accessToken).get(`/base/${baseId}`)).status).toBe(200);
  });

  it.each<[string, () => Promise<string>]>([
    ['app', () => createAppToken(app, baseId, '60s')],
    [
      'automation',
      async () =>
        (
          await app
            .get(AuthService)
            .getTempInternalToken(baseId, JwtAuthInternalType.Automation, '60s')
        ).accessToken,
    ],
  ])('still answers an %s token, up to its own expiry', async (_robot, mint) => {
    const accessToken = await mint();

    const response = await bearer(accessToken).get<IGetTempTokenVo>('/auth/temp-token');

    expect(response.status).toBe(200);
    expect(payloadOf(response.data.accessToken).exp).toBe(payloadOf(accessToken).exp);
  });

  it('still lets the browser session manage its own tokens', async () => {
    const { data: pat } = await creator.post<CreateAccessTokenVo>('/access-token', {
      name: 'from the browser',
      scopes: ['base|read'],
      baseIds: [baseId],
      expiredTime: dayjs().add(1, 'day').format('YYYY-MM-DD'),
    });
    const updated = await creator.put(`/access-token/${pat.id}`, {
      name: 'renamed in the browser',
      scopes: ['base|read'],
      baseIds: [baseId],
    });
    expect(updated.status).toBe(200);
    expect((await creator.delete(`/access-token/${pat.id}`)).status).toBe(200);
  });
});
