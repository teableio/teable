import type { Request } from 'express';
import type { ClsService } from 'nestjs-cls';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheService } from '../../../cache/cache.service';
import type { IBaseConfig } from '../../../configs/base.config';
import type { IClsStore } from '../../../types/cls';
import { OAUTH_STATE_COOKIE_NAME, OauthStoreService } from './oauth.store';

type IVerifyResult = { ok: boolean; state: unknown };

describe('OauthStoreService', () => {
  let states: Map<string, unknown>;
  let cache: CacheService;
  let cls: ClsService<IClsStore>;

  const createStore = (publicOrigin = 'https://app.teable.test') =>
    new OauthStoreService(cache, cls, { publicOrigin } as IBaseConfig);

  const browserRequest = (cookieHeader?: string, query: Record<string, string> = {}) => {
    const res = { cookie: vi.fn(), clearCookie: vi.fn() };
    const req = {
      query,
      headers: cookieHeader ? { cookie: cookieHeader } : {},
      res,
    } as unknown as Request;
    return { req, res };
  };

  const start = async (store: OauthStoreService, query: Record<string, string> = {}) => {
    const { req, res } = browserRequest(undefined, query);
    const stateId = await new Promise<string>((resolve, reject) =>
      store.store(req, (err, id) => (err ? reject(err) : resolve(id)))
    );
    return { stateId, res };
  };

  const verify = (store: OauthStoreService, req: Request, stateId: string) =>
    new Promise<IVerifyResult>((resolve, reject) =>
      store.verify(req, stateId, (err, ok, state) => (err ? reject(err) : resolve({ ok, state })))
    );

  beforeEach(() => {
    states = new Map();
    cache = {
      set: vi.fn(async (key: string, value: unknown) => {
        states.set(key, value);
      }),
      get: vi.fn(async (key: string) => states.get(key)),
      del: vi.fn(async (key: string) => {
        states.delete(key);
      }),
    } as unknown as CacheService;
    cls = { set: vi.fn() } as unknown as ClsService<IClsStore>;
  });

  it('hands the browser that starts the flow a cookie holding its state', async () => {
    const store = createStore();
    const { stateId, res } = await start(store, { redirect_uri: '/space' });

    expect(states.get(`oauth2:${stateId}`)).toEqual({ redirectUri: '/space' });
    expect(res.cookie).toHaveBeenCalledWith(OAUTH_STATE_COOKIE_NAME, stateId, {
      httpOnly: true,
      path: '/api/auth',
      sameSite: 'none',
      secure: true,
      maxAge: 12 * 60 * 60 * 1000,
    });
  });

  it('keeps the cookie SameSite=Lax and not Secure on a plain-http origin', async () => {
    const { res } = await start(createStore('http://localhost:3000'));

    expect(res.cookie).toHaveBeenCalledWith(
      OAUTH_STATE_COOKIE_NAME,
      expect.any(String),
      expect.objectContaining({ sameSite: 'lax', secure: false })
    );
  });

  it('reads the origin scheme case-insensitively', async () => {
    const { res } = await start(createStore('HTTPS://App.Teable.Test'));

    expect(res.cookie).toHaveBeenCalledWith(
      OAUTH_STATE_COOKIE_NAME,
      expect.any(String),
      expect.objectContaining({ sameSite: 'none', secure: true })
    );
  });

  it('also stores through the five-argument call passport-openidconnect makes', async () => {
    const store = createStore();
    const { req, res } = browserRequest();
    const stateId = await new Promise<string>((resolve) => {
      const storeWithContext = store.store as unknown as (...args: unknown[]) => Promise<void>;
      void storeWithContext.call(store, req, {}, {}, {}, (_err: unknown, id: string) =>
        resolve(id)
      );
    });

    expect(states.has(`oauth2:${stateId}`)).toBe(true);
    expect(res.cookie).toHaveBeenCalledWith(OAUTH_STATE_COOKIE_NAME, stateId, expect.any(Object));
  });

  it('accepts the callback in the browser that started the flow, once', async () => {
    const store = createStore();
    const { stateId } = await start(store, { redirect_uri: '/invite?invitationId=inv1' });
    const { req, res } = browserRequest(`other=1; ${OAUTH_STATE_COOKIE_NAME}=${stateId}`);

    await expect(verify(store, req, stateId)).resolves.toEqual({
      ok: true,
      state: { redirectUri: '/invite?invitationId=inv1' },
    });
    expect(cls.set).toHaveBeenCalledWith('oauthRedirectUri', '/invite?invitationId=inv1');
    expect(res.clearCookie).toHaveBeenCalledWith(
      OAUTH_STATE_COOKIE_NAME,
      expect.objectContaining({ path: '/api/auth', sameSite: 'none', secure: true })
    );

    await expect(verify(store, req, stateId)).resolves.toMatchObject({ ok: false });
  });

  it('turns away a callback opened in another browser and leaves the flow usable', async () => {
    const store = createStore();
    const { stateId } = await start(store);

    const elsewhere = [
      browserRequest(),
      browserRequest('auth_session=s%3Avictim'),
      browserRequest(`${OAUTH_STATE_COOKIE_NAME}=someOtherState`),
    ];
    for (const { req, res } of elsewhere) {
      await expect(verify(store, req, stateId)).resolves.toEqual({
        ok: false,
        state: 'Invalid authorization request state',
      });
      expect(res.clearCookie).not.toHaveBeenCalled();
    }
    expect(states.has(`oauth2:${stateId}`)).toBe(true);
    expect(cls.set).not.toHaveBeenCalled();

    const { req } = browserRequest(`${OAUTH_STATE_COOKIE_NAME}=${stateId}`);
    await expect(verify(store, req, stateId)).resolves.toMatchObject({ ok: true });
  });

  it('rejects a state that is not a string without throwing', async () => {
    const store = createStore();
    const { stateId } = await start(store);
    const { req } = browserRequest(`${OAUTH_STATE_COOKIE_NAME}=${stateId}`);

    for (const forged of [[stateId], { value: stateId }, undefined]) {
      await expect(verify(store, req, forged as unknown as string)).resolves.toMatchObject({
        ok: false,
      });
    }
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('clears the cookie of an expired state in the browser that holds it', async () => {
    const store = createStore();
    const { stateId } = await start(store);
    states.clear();
    const { req, res } = browserRequest(`${OAUTH_STATE_COOKIE_NAME}=${stateId}`);

    await expect(verify(store, req, stateId)).resolves.toMatchObject({ ok: false });
    expect(res.clearCookie).toHaveBeenCalledWith(
      OAUTH_STATE_COOKIE_NAME,
      expect.objectContaining({ path: '/api/auth' })
    );
  });

  it('rejects a callback without a state even when a state cookie is present', async () => {
    const store = createStore();
    const { req } = browserRequest(`${OAUTH_STATE_COOKIE_NAME}=`);

    await expect(verify(store, req, '')).resolves.toMatchObject({ ok: false });
    expect(cache.get).not.toHaveBeenCalled();
  });
});
