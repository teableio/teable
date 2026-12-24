/* eslint-disable @typescript-eslint/naming-convention */
import type { INestApplication } from '@nestjs/common';
import { FieldType, HttpErrorCode, ViewType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  BASE_SHARE_AUTH,
  createBaseShare,
  createView,
  deleteBaseShare,
  enableShareView,
  GET_BASE_SHARE,
  getView,
  SHARE_VIEW_AUTH,
  SHARE_VIEW_GET,
  updateBaseShare,
  updateViewShareMeta,
  urlBuilder,
} from '@teable/openapi';
import type { ITableFullVo } from '@teable/openapi';
import { verifySharePassword } from '../src/utils/share-password-hash';
import { createAnonymousUserAxios } from './utils/axios-instance/anonymous-user';
import { getError } from './utils/get-error';
import { createTable, initApp, permanentDeleteTable } from './utils/init-app';
import { requestPublicOrpc } from './utils/public-orpc';

const PASSWORD = 'right-password';

// The link reaches the form, so nothing but the limit stands between a visitor and the password.
describe('share passwords (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let anonymous: ReturnType<typeof createAnonymousUserAxios>;
  let table: ITableFullVo;
  let viewShareId: string;
  let baseShareId: string;
  let previousForceV2All: string | undefined;
  let express: { get: (name: string) => unknown; set: (name: string, value: unknown) => void };
  let previousTrustProxy: unknown;
  const baseId = globalThis.testConfig.baseId;

  const enter = (route: string, shareId: string, password: string, ip: string) =>
    anonymous.post(
      urlBuilder(route, { shareId }),
      { password },
      { headers: { 'X-Forwarded-For': ip }, validateStatus: () => true }
    );

  const enterUntilRefused = async (route: string, shareId: string, ip: string) => {
    const statuses: number[] = [];
    while (statuses.length < 20 && statuses.at(-1) !== 429) {
      statuses.push((await enter(route, shareId, `guess-${statuses.length}`, ip)).status);
    }
    return statuses;
  };

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    ({ app, appUrl } = await initApp());
    // As in production (see bootstrap.ts): the proxy in front is trusted to name the visitor.
    express = app.getHttpAdapter().getInstance();
    previousTrustProxy = express.get('trust proxy');
    express.set('trust proxy', 'loopback');
    anonymous = createAnonymousUserAxios(appUrl);
    table = await createTable(baseId, {
      name: 'behind a share password',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'row' } }],
    });
    viewShareId = (await enableShareView({ tableId: table.id, viewId: table.defaultViewId! })).data
      .shareId;
    await updateViewShareMeta(table.id, table.defaultViewId!, {
      includeRecords: true,
      password: PASSWORD,
    });
    baseShareId = (await createBaseShare(baseId, {})).data.shareId;
    await updateBaseShare(baseId, baseShareId, { password: PASSWORD });
  });

  afterAll(async () => {
    await deleteBaseShare(baseId, baseShareId);
    await permanentDeleteTable(baseId, table.id);
    express.set('trust proxy', previousTrustProxy);
    await app.close();
    if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2All;
  });

  it.each([
    ['a shared view', SHARE_VIEW_AUTH, () => viewShareId],
    ['a shared project', BASE_SHARE_AUTH, () => baseShareId],
  ])('stops after ten tries on %s, for that visitor only', async (_label, route, share) => {
    const shareId = share();
    const guesser = '203.0.113.10';
    // Someone who gets it right before the limit, and starts from zero again afterwards.
    for (let i = 0; i < 9; i++) await enter(route, shareId, 'almost', guesser);
    expect((await enter(route, shareId, PASSWORD, guesser)).status).toBe(200);

    expect(await enterUntilRefused(route, shareId, guesser)).toEqual([
      ...Array<number>(10).fill(400),
      429,
    ]);
    expect((await enter(route, shareId, PASSWORD, guesser)).status).toBe(429);
    expect((await enter(route, shareId, PASSWORD, '203.0.113.11')).status).toBe(200);
  });

  it('counts the public API towards the same limit', async () => {
    const headers = { 'X-Forwarded-For': '203.0.113.20' };
    const authenticate = (password: string) =>
      requestPublicOrpc(
        appUrl,
        '/share/authenticate',
        { shareId: viewShareId, password },
        { headers }
      );
    for (let i = 0; i < 10; i++) expect((await authenticate('wrong-guess')).status).toBe(401);
    expect((await authenticate(PASSWORD)).status).toBe(429);
    expect((await enter(SHARE_VIEW_AUTH, viewShareId, PASSWORD, '203.0.113.20')).status).toBe(429);
  });

  it('does not let guesses from many addresses keep the real visitors out', async () => {
    const shared = await createTable(baseId, {
      name: 'guessed from everywhere',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
    });
    const { shareId } = (
      await enableShareView({ tableId: shared.id, viewId: shared.defaultViewId! })
    ).data;
    await updateViewShareMeta(shared.id, shared.defaultViewId!, { password: PASSWORD });
    for (let i = 0; i < 110; i++) {
      expect((await enter(SHARE_VIEW_AUTH, shareId, 'guess', `198.51.100.${i}`)).status).toBe(400);
    }

    expect((await enter(SHARE_VIEW_AUTH, shareId, PASSWORD, '203.0.113.40')).status).toBe(200);
    expect(await enterUntilRefused(SHARE_VIEW_AUTH, shareId, '203.0.113.41')).toEqual([
      400, 400, 400, 429,
    ]);
    await permanentDeleteTable(baseId, shared.id);
  });

  it('leaves a visitor who already entered the password alone', async () => {
    const entered = await enter(SHARE_VIEW_AUTH, viewShareId, PASSWORD, '203.0.113.30');
    const cookie = (entered.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
    await enterUntilRefused(SHARE_VIEW_AUTH, viewShareId, '203.0.113.30');

    const view = await anonymous.get(urlBuilder(SHARE_VIEW_GET, { shareId: viewShareId }), {
      headers: { cookie, 'X-Forwarded-For': '203.0.113.30' },
    });
    expect(view.status).toBe(200);
  });

  describe('stored as a hash', () => {
    const visitor = '203.0.113.60';
    const hashed = /^hashed-share-password:v1:/;
    const open = (route: string, shareId: string, entered: { headers: object }) => {
      const setCookie = (entered.headers as { 'set-cookie'?: string[] })['set-cookie'] ?? [];
      return anonymous.get(urlBuilder(route, { shareId }), {
        headers: { cookie: setCookie.map((c) => c.split(';')[0]).join('; ') },
        validateStatus: () => true,
      });
    };
    const storedForView = async (viewId: string) => {
      const row = await app.get(PrismaService).view.findUniqueOrThrow({ where: { id: viewId } });
      return JSON.parse(row.shareMeta!).password as string;
    };
    const storedForBase = async () =>
      (
        await app.get(PrismaService).baseShare.findUniqueOrThrow({
          where: { shareId: baseShareId },
        })
      ).password!;
    const createShared = async (name: string) => {
      const viewId = (await createView(table.id, { name, type: ViewType.Grid })).data.id;
      const { shareId } = (await enableShareView({ tableId: table.id, viewId })).data;
      return { viewId, shareId };
    };

    it('is what a new one on a shared view becomes, and stays while other settings change', async () => {
      const { viewId, shareId } = await createShared('hashed');
      await updateViewShareMeta(table.id, viewId, { includeRecords: true, password: PASSWORD });
      const entered = await enter(SHARE_VIEW_AUTH, shareId, PASSWORD, visitor);
      expect(entered.status).toBe(200);
      expect((await open(SHARE_VIEW_GET, shareId, entered)).status).toBe(200);
      expect((await enter(SHARE_VIEW_AUTH, shareId, 'guess', visitor)).status).toBe(400);

      const stored = await storedForView(viewId);
      const { shareMeta } = (await getView(table.id, viewId)).data;
      expect(stored).toMatch(hashed);
      expect(shareMeta?.password).toBe(stored);
      expect((await enter(SHARE_VIEW_AUTH, shareId, stored, visitor)).status).toBe(400);

      // As it was read, and as a client that still holds the plain text sends it.
      await updateViewShareMeta(table.id, viewId, { ...shareMeta, allowCopy: true });
      await updateViewShareMeta(table.id, viewId, { includeRecords: true, password: PASSWORD });
      expect(await storedForView(viewId)).toBe(stored);
      expect((await open(SHARE_VIEW_GET, shareId, entered)).status).toBe(200);

      await updateViewShareMeta(table.id, viewId, { ...shareMeta, password: 'another-password' });
      expect(await storedForView(viewId)).toMatch(hashed);
      expect((await open(SHARE_VIEW_GET, shareId, entered)).status).toBe(401);
      expect((await enter(SHARE_VIEW_AUTH, shareId, PASSWORD, visitor)).status).toBe(400);
      expect((await enter(SHARE_VIEW_AUTH, shareId, 'another-password', visitor)).status).toBe(200);
    });

    it('is what a view created with one gets', async () => {
      const created = await createView(table.id, {
        name: 'created with one',
        type: ViewType.Grid,
        shareMeta: { password: PASSWORD },
      });
      const stored = await storedForView(created.data.id);
      expect(stored).toMatch(hashed);
      await expect(verifySharePassword(stored, PASSWORD)).resolves.toBe(true);
      expect(JSON.stringify(created.data)).not.toContain(PASSWORD);
    });

    it('is what a new one on a shared project becomes', async () => {
      await updateBaseShare(baseId, baseShareId, { password: 'first-password' });
      const stored = await storedForBase();
      expect(stored).toMatch(hashed);
      const entered = await enter(BASE_SHARE_AUTH, baseShareId, 'first-password', visitor);
      expect((await open(GET_BASE_SHARE, baseShareId, entered)).status).toBe(200);

      // Neither other settings nor the same password again ask the visitor for it once more.
      await updateBaseShare(baseId, baseShareId, { allowCopy: true });
      await updateBaseShare(baseId, baseShareId, { password: 'first-password' });
      expect(await storedForBase()).toBe(stored);
      expect((await open(GET_BASE_SHARE, baseShareId, entered)).status).toBe(200);

      await updateBaseShare(baseId, baseShareId, { password: PASSWORD });
      expect((await open(GET_BASE_SHARE, baseShareId, entered)).status).toBe(401);
      expect((await enter(BASE_SHARE_AUTH, baseShareId, PASSWORD, visitor)).status).toBe(200);
    });

    it('leaves the plain text of before in use, until the share is saved with nobody asked again', async () => {
      const prisma = app.get(PrismaService);
      const { viewId, shareId } = await createShared('plain text');
      const plain = { includeRecords: true, password: PASSWORD };
      await prisma.view.update({
        where: { id: viewId },
        data: { shareMeta: JSON.stringify(plain) },
      });
      await prisma.baseShare.updateMany({
        where: { shareId: baseShareId },
        data: { password: PASSWORD },
      });
      const shares = [
        [SHARE_VIEW_AUTH, SHARE_VIEW_GET, shareId],
        [BASE_SHARE_AUTH, GET_BASE_SHARE, baseShareId],
      ] as const;
      const inside = await Promise.all(
        shares.map(([auth, , id]) => enter(auth, id, PASSWORD, visitor))
      );
      const expectOpen = async () => {
        for (const [index, [auth, get, id]] of shares.entries()) {
          expect((await open(get, id, inside[index])).status).toBe(200);
          expect((await enter(auth, id, PASSWORD, visitor)).status).toBe(200);
          expect((await enter(auth, id, 'guess', visitor)).status).toBe(400);
        }
      };

      await expectOpen();
      expect(await storedForView(viewId)).toBe(PASSWORD);
      expect(await storedForBase()).toBe(PASSWORD);

      await updateViewShareMeta(table.id, viewId, { ...plain, allowCopy: true });
      await updateBaseShare(baseId, baseShareId, { password: PASSWORD });
      const stored = await storedForView(viewId);
      expect(stored).toMatch(hashed);
      expect(await storedForBase()).toMatch(hashed);
      await expectOpen();

      // A tab opened before still holds the plain text and sends it with a change.
      await updateViewShareMeta(table.id, viewId, plain);
      expect(await storedForView(viewId)).toBe(stored);
    });

    // Typed before the prefix was reserved: no version follows it, so it is still plain text.
    it('takes a plain-text password that starts with the prefix for what it is', async () => {
      const typed = 'hashed-share-password:typed by hand';
      const shared = await createView(table.id, { name: 'prefixed', type: ViewType.Grid });
      const viewId = shared.data.id;
      const { shareId } = (await enableShareView({ tableId: table.id, viewId })).data;
      const prisma = app.get(PrismaService);
      await prisma.view.update({
        where: { id: viewId },
        data: { shareMeta: JSON.stringify({ includeRecords: true, password: typed }) },
      });
      await prisma.baseShare.updateMany({
        where: { shareId: baseShareId },
        data: { password: typed },
      });

      const inside = await enter(SHARE_VIEW_AUTH, shareId, typed, visitor);
      for (const [auth, get, id] of [
        [SHARE_VIEW_AUTH, SHARE_VIEW_GET, shareId],
        [BASE_SHARE_AUTH, GET_BASE_SHARE, baseShareId],
      ]) {
        const entered = await enter(auth, id, typed, visitor);
        expect(entered.status).toBe(200);
        expect((await open(get, id, entered)).status).toBe(200);
      }

      const { shareMeta } = (await getView(table.id, viewId)).data;
      await updateViewShareMeta(table.id, viewId, { ...shareMeta, allowCopy: true });
      expect(await storedForView(viewId)).toMatch(hashed);
      expect((await open(SHARE_VIEW_GET, shareId, inside)).status).toBe(200);
      expect((await enter(SHARE_VIEW_AUTH, shareId, typed, visitor)).status).toBe(200);
      await updateBaseShare(baseId, baseShareId, { password: PASSWORD });
    });

    it('refuses a new password that starts with the prefix', async () => {
      const typed = 'hashed-share-password:typed by hand';
      const refused = async (call: () => unknown) =>
        expect(await getError(call)).toMatchObject({
          status: 400,
          code: HttpErrorCode.VALIDATION_ERROR,
        });

      await refused(() => updateViewShareMeta(table.id, table.defaultViewId!, { password: typed }));
      await refused(() => updateBaseShare(baseId, baseShareId, { password: typed }));
      await refused(() =>
        createView(table.id, {
          name: 'prefixed',
          type: ViewType.Grid,
          shareMeta: { password: typed },
        })
      );
      expect((await enter(BASE_SHARE_AUTH, baseShareId, PASSWORD, visitor)).status).toBe(200);
    });
  });

  // The minimum used to be three. What was set then goes on working until it is replaced.
  describe('the length of one', () => {
    const visitor = '203.0.113.50';
    const refusedAsTooShort = async (call: () => unknown) => {
      const error = await getError(call);
      expect(error).toMatchObject({ status: 400, code: HttpErrorCode.VALIDATION_ERROR });
    };

    it('is at least six for a new one', async () => {
      const viewId = table.defaultViewId!;
      await refusedAsTooShort(() => updateViewShareMeta(table.id, viewId, { password: 'abcde' }));
      await refusedAsTooShort(() => updateBaseShare(baseId, baseShareId, { password: 'abcde' }));
      await refusedAsTooShort(() =>
        createView(table.id, {
          name: 'short',
          type: ViewType.Grid,
          shareMeta: { password: 'abcde' },
        })
      );
      // The old ones are still in place.
      expect((await enter(SHARE_VIEW_AUTH, viewShareId, PASSWORD, visitor)).status).toBe(200);
      expect((await enter(BASE_SHARE_AUTH, baseShareId, PASSWORD, visitor)).status).toBe(200);
    });

    it('may stay shorter on a shared view, whose other settings can still be changed', async () => {
      const shared = await createView(table.id, { name: 'shared long ago', type: ViewType.Grid });
      const viewId = shared.data.id;
      const { shareId } = (await enableShareView({ tableId: table.id, viewId })).data;
      const prisma = app.get(PrismaService);
      await prisma.view.update({
        where: { id: viewId },
        data: { shareMeta: JSON.stringify({ includeRecords: true, password: 'abc' }) },
      });

      const { shareMeta } = (await getView(table.id, viewId)).data;
      await updateViewShareMeta(table.id, viewId, { ...shareMeta, allowCopy: true });
      expect((await getView(table.id, viewId)).data.shareMeta).toEqual({
        includeRecords: true,
        password: expect.stringMatching(/^hashed-share-password:v1:/),
        allowCopy: true,
      });
      expect((await enter(SHARE_VIEW_AUTH, shareId, 'abc', visitor)).status).toBe(200);

      await refusedAsTooShort(() =>
        updateViewShareMeta(table.id, viewId, { ...shareMeta, password: 'abd' })
      );
      await updateViewShareMeta(table.id, viewId, { ...shareMeta, password: 'abcdef' });
      expect((await enter(SHARE_VIEW_AUTH, shareId, 'abcdef', visitor)).status).toBe(200);
    });

    it('may stay shorter on a shared project, whose other settings can still be changed', async () => {
      await app.get(PrismaService).baseShare.updateMany({
        where: { shareId: baseShareId },
        data: { password: 'abc' },
      });
      await updateBaseShare(baseId, baseShareId, { allowCopy: true });
      expect((await enter(BASE_SHARE_AUTH, baseShareId, 'abc', visitor)).status).toBe(200);
      await updateBaseShare(baseId, baseShareId, { password: PASSWORD });
    });
  });
});
