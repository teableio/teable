/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType, generateClientId, Role } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  CreateAccessTokenRo,
  CreateAccessTokenVo,
  ICreateSpaceVo,
  IGetSpaceVo,
  ITableFullVo,
  UpdateAccessTokenRo,
} from '@teable/openapi';
import {
  createAccessToken,
  createDashboard,
  createPluginPanel,
  createRecords,
  deleteAccessToken,
  listAccessToken,
  listAccessTokenVoSchema,
  refreshAccessToken,
  refreshAccessTokenVoSchema,
  updateAccessToken,
  GET_TABLE_LIST,
  urlBuilder,
  GET_RECORDS_URL,
  GET_RECORD_HISTORY_URL,
  EMAIL_SPACE_INVITATION,
  CREATE_SPACE,
  CREATE_BASE,
  DELETE_SPACE,
  createAxios,
  axios as defaultAxios,
  createSpace,
  createBase,
  deleteSpace,
  deleteBase,
  getAccessToken,
  installPlugin,
  installPluginPanel,
  updateDashboardPluginStorage,
  updatePluginPanelStorage,
  GET_BASE_ALL,
  GET_SPACE_LIST,
  UPDATE_SPACE_COLLABORATE,
  DELETE_SPACE_COLLABORATOR,
  DELETE_SPACE_BASE_COLLABORATORS,
  ADD_SPACE_COLLABORATOR,
  getSpaceCollaboratorList,
  CREATE_ACCESS_TOKEN,
  USER_ME,
  PrincipalType,
} from '@teable/openapi';
import dayjs from 'dayjs';
import { splitAccessToken } from '../src/features/access-token/access-token.encryptor';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import { createTable, initApp, permanentDeleteSpace } from './utils/init-app';

describe('OpenAPI AccessTokenController (e2e)', () => {
  let app: INestApplication;
  let baseId: string;
  let spaceId: string;
  const email = globalThis.testConfig.email;
  const email2 = 'accesstoken@example.com';
  let table: ITableFullVo;
  let token: CreateAccessTokenVo;

  let defaultCreateRo: CreateAccessTokenRo;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    const space = await createSpace({ name: 'access token space' }).then((res) => res.data);
    const base = await createBase({ spaceId: space.id, name: 'access token base' }).then(
      (res) => res.data
    );
    baseId = base.id;
    spaceId = space.id;
    defaultCreateRo = {
      name: 'token1',
      description: 'token1',
      scopes: ['table|read', 'record|read'],
      baseIds: [baseId],
      spaceIds: [spaceId],
      expiredTime: dayjs(Date.now() + 1000 * 60 * 60 * 24).format('YYYY-MM-DD'),
    };
    table = await createTable(baseId, { name: 'table1' });
    token = (await createAccessToken(defaultCreateRo)).data;
    expect(token).toHaveProperty('id');
  });

  afterAll(async () => {
    await permanentDeleteSpace(spaceId);
    const { data } = await listAccessToken();
    for (const { id } of data) {
      await deleteAccessToken(id);
    }
    await app.close();
  });

  it('create access token invalid expiredTime', async () => {
    const ro = {
      ...defaultCreateRo,
      expiredTime: '25/02/2023',
    };
    const error = await getError(() => createAccessToken(ro));
    expect(error?.status).toEqual(400);
    expect(error?.message).contain('expiredTime');
  });

  it('create access token with invalid scopes', async () => {
    const error = await getError(() =>
      createAccessToken({
        ...defaultCreateRo,
        scopes: ['table|write', 'invalid_scope'] as unknown as CreateAccessTokenRo['scopes'],
      })
    );
    expect(error?.status).toEqual(400);
  });

  it('check access token', async () => {
    const accessToken = '1234567890';
    const res = splitAccessToken(accessToken);
    expect(res).toEqual(null);
  });

  it('/api/access-token (GET)', async () => {
    const { data } = await listAccessToken();
    expect(listAccessTokenVoSchema.safeParse(data).success).toEqual(true);

    expect(data.some(({ id }) => id === token.id)).toEqual(true);
  });

  it('/api/access-token/:accessTokenId (PUT)', async () => {
    const { data: newAccessToken } = await createAccessToken(defaultCreateRo);
    const updateRo: UpdateAccessTokenRo = {
      name: 'new token',
      description: 'new desc',
      scopes: ['table|read', 'record|read', 'record|create'],
      baseIds: null,
      spaceIds: null,
    };
    const { data } = await updateAccessToken(newAccessToken.id, updateRo);
    expect(data).toEqual({
      ...updateRo,
      id: newAccessToken.id,
      baseIds: undefined,
      spaceIds: undefined,
    });
  });

  it('/api/access-token/:accessTokenId (DELETE)', async () => {
    const { data: newAccessToken } = await createAccessToken(defaultCreateRo);
    const res = await deleteAccessToken(newAccessToken.id);
    expect(res.status).toEqual(200);
  });

  it('/api/access-token/:accessTokenId/refresh (POST) 200', async () => {
    const { data: newAccessToken } = await createAccessToken(defaultCreateRo);
    const res = await refreshAccessToken(newAccessToken.id, {
      expiredTime: dayjs(Date.now() + 1000 * 60 * 60 * 24).format('YYYY-MM-DD'),
    });
    expect(res.status).toEqual(200);
    expect(refreshAccessTokenVoSchema.safeParse(res.data).success).toEqual(true);
  });

  it('/api/access-token/:accessTokenId (GET) include deleted spaceIds and baseIds', async () => {
    const space = await createSpace({ name: 'deleted space' }).then((res) => res.data);
    const base = await createBase({ spaceId: space.id, name: 'deleted base' }).then(
      (res) => res.data
    );
    const ro = {
      ...defaultCreateRo,
      spaceIds: [space.id],
      baseIds: [base.id],
    };
    const { data: newAccessToken } = await createAccessToken(ro);
    await deleteBase(base.id);
    await deleteSpace(space.id);
    const { data } = await getAccessToken(newAccessToken.id);
    await permanentDeleteSpace(space.id);
    expect(data.spaceIds).toEqual([]);
    expect(data.baseIds).toEqual([]);
  });

  describe('validate accessToken permission', () => {
    let tableReadToken: string;
    let fieldReadToken: string;
    let diagnosticReadToken: string;
    let recordReadToken: string;
    let baseReadAllToken: string;
    let spaceReadToken: string;
    const axios = createAxios();

    beforeAll(async () => {
      const { data: tableReadTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'table read token',
        scopes: ['table|read'],
      });
      tableReadToken = tableReadTokenData.token;
      const { data: fieldReadTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'field metadata read token',
        scopes: ['field|read'],
      });
      fieldReadToken = fieldReadTokenData.token;
      const { data: diagnosticReadTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'compute diagnostic read token',
        scopes: ['table|read', 'field|read', 'record|read'],
      });
      diagnosticReadToken = diagnosticReadTokenData.token;
      const { data: recordReadTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'record read token',
        scopes: ['record|read'],
      });
      recordReadToken = recordReadTokenData.token;
      const { data: baseReadAllTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'base read all token',
        scopes: ['base|read_all'],
      });
      baseReadAllToken = baseReadAllTokenData.token;
      axios.defaults.baseURL = defaultAxios.defaults.baseURL;

      const { data: spaceReadTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'space read token',
        scopes: ['space|read'],
      });
      spaceReadToken = spaceReadTokenData.token;
    });

    it('get table list has table|read permission', async () => {
      const res = await axios.get(urlBuilder(GET_TABLE_LIST, { baseId }), {
        headers: {
          Authorization: `Bearer ${tableReadToken}`,
        },
      });
      expect(res.status).toEqual(200);
    });

    it('native field metadata accepts field|read without table, view or record scopes', async () => {
      const response = await axios.get('/v2/tables/listFields', {
        params: { tableId: table.id },
        headers: { Authorization: `Bearer ${fieldReadToken}` },
      });
      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({
        ok: true,
        data: {
          fields: expect.arrayContaining(
            table.fields.map(({ id, name }) => expect.objectContaining({ id, name }))
          ),
        },
      });
      expect(response.data.data).not.toHaveProperty('table');
      expect(response.data.data).not.toHaveProperty('views');
    });

    it('native field metadata rejects record-only credentials', async () => {
      const error = await getError(() =>
        axios.get('/v2/tables/listFields', {
          params: { tableId: table.id },
          headers: { Authorization: `Bearer ${recordReadToken}` },
        })
      );
      expect(error?.status).toBe(403);
    });

    it('get record history requires table_record_history|read permission', async () => {
      const { data: recordUpdateTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'record update token',
        scopes: ['record|update'],
      });
      // EE keeps record|update on this route for its authority matrix, so the
      // token that may read carries both scopes.
      const { data: historyReadTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'record history read token',
        scopes: ['record|update', 'table_record_history|read'],
      });
      const url = urlBuilder(GET_RECORD_HISTORY_URL, {
        tableId: table.id,
        recordId: table.records[0].id,
      });

      // A write scope must not unlock the history of a single record
      const error = await getError(() =>
        axios.get(url, {
          headers: {
            Authorization: `Bearer ${recordUpdateTokenData.token}`,
          },
        })
      );
      expect(error?.status).toEqual(403);

      const res = await axios.get(url, {
        headers: {
          Authorization: `Bearer ${historyReadTokenData.token}`,
        },
      });
      expect(res.status).toEqual(200);
    });

    it('get compute activity requires table, field and record read permissions', async () => {
      const res = await axios.get('/v2/tables/getComputeActivity', {
        params: { baseId, tableId: table.id },
        headers: {
          Authorization: `Bearer ${diagnosticReadToken}`,
        },
      });

      expect(res.status).toEqual(200);
      expect(res.data).toMatchObject({
        ok: true,
        data: { baseId, tableId: table.id },
      });
    });

    it('get compute activity rejects a table-read-only token', async () => {
      const error = await getError(() =>
        axios.get('/v2/tables/getComputeActivity', {
          params: { baseId, tableId: table.id },
          headers: { Authorization: `Bearer ${tableReadToken}` },
        })
      );
      expect(error?.status).toEqual(403);
    });

    it('get compute activity rejects a token without table|read permission', async () => {
      const error = await getError(() =>
        axios.get('/v2/tables/getComputeActivity', {
          params: { baseId, tableId: table.id },
          headers: {
            Authorization: `Bearer ${recordReadToken}`,
          },
        })
      );

      expect(error?.status).toEqual(403);
    });

    it('get table list has not table|read permission', async () => {
      const error = await getError(() =>
        axios.get(urlBuilder(GET_TABLE_LIST, { baseId }), {
          headers: {
            Authorization: `Bearer ${recordReadToken}`,
          },
        })
      );
      expect(error?.status).toEqual(403);
    });

    it.each([GET_BASE_ALL, '/v2/bases/list'])(
      'get base list %s requires base|read_all permission',
      async (path) => {
        const error = await getError(() =>
          axios.get(path, {
            headers: { Authorization: `Bearer ${tableReadToken}` },
          })
        );
        expect(error?.status).toEqual(403);

        const res = await axios.get(path, {
          headers: { Authorization: `Bearer ${baseReadAllToken}` },
        });
        expect(res.status).toEqual(200);
        const bases = path === GET_BASE_ALL ? res.data : res.data.data.bases;
        expect(bases).toEqual(expect.arrayContaining([expect.objectContaining({ id: baseId })]));
      }
    );

    it('get record list has record|read permission', async () => {
      const res = await axios.get(urlBuilder(GET_RECORDS_URL, { tableId: table.id }), {
        headers: {
          Authorization: `Bearer ${recordReadToken}`,
        },
      });
      expect(res.status).toEqual(200);
    });

    it('rejects a record list without record|read before attributing V2 execution', async () => {
      const response = await axios.get(urlBuilder(GET_RECORDS_URL, { tableId: table.id }), {
        headers: { Authorization: `Bearer ${tableReadToken}` },
        validateStatus: () => true,
      });
      expect(response.status).toBe(403);
      expect(response.headers['x-teable-v2']).toBeUndefined();
      expect(response.headers['x-teable-v2-reason']).toBeUndefined();
      expect(response.headers['x-teable-v2-feature']).toBeUndefined();
    });

    describe('record data outside the record routes', () => {
      // Everything about the structure, and writing records: only reading them is missing.
      const structureScopes: CreateAccessTokenRo['scopes'] = [
        'base|read',
        'base|update',
        'table|read',
        'field|read',
        'field|update',
        'view|read',
        'record|update',
      ];
      let structureToken: string;
      let structureOAuthToken: string;
      let writeOnlyToken: string;
      let dataToken: string;
      let dashboardChart: string;
      let panelChart: string;

      beforeAll(async () => {
        const mint = async (scopes: CreateAccessTokenRo['scopes']) =>
          (await createAccessToken({ ...defaultCreateRo, scopes })).data;
        structureToken = (await mint(structureScopes)).token;
        dataToken = (await mint([...structureScopes, 'record|read', 'record|delete'])).token;
        writeOnlyToken = (await mint(['base|update', 'record|update', 'record|delete'])).token;
        // An OAuth grant is an access token with a client behind it.
        const grant = await mint(structureScopes);
        structureOAuthToken = grant.token;
        await app.get(PrismaService).accessToken.update({
          where: { id: grant.id },
          data: { clientId: generateClientId() },
        });

        const field = table.fields.find(({ type }) => type === FieldType.SingleLineText)!;
        const query = {
          from: table.id,
          select: [{ column: field.id, alias: 'name', type: 'field' }],
        };
        const plugin = { name: 'chart', pluginId: 'plgchart' };
        const dashboardId = (await createDashboard(baseId, { name: 'dashboard' })).data.id;
        const onDashboard = (await installPlugin(baseId, dashboardId, plugin)).data.pluginInstallId;
        await updateDashboardPluginStorage(baseId, dashboardId, onDashboard, { query });
        dashboardChart = `/plugin/chart/${onDashboard}/dashboard/${dashboardId}/query?baseId=${baseId}`;
        const panelId = (await createPluginPanel(table.id, { name: 'panel' })).data.id;
        const onPanel = (await installPluginPanel(table.id, panelId, plugin)).data.pluginInstallId;
        await updatePluginPanelStorage(table.id, panelId, onPanel, { storage: { query } });
        panelChart = `/plugin/chart/${onPanel}/plugin-panel/${panelId}/query?tableId=${table.id}`;
      });

      const request = (token: string, method: 'get' | 'post', path: string, data: unknown = {}) =>
        axios.request({
          method,
          url: path,
          data: method === 'post' ? data : undefined,
          headers: { Authorization: `Bearer ${token}` },
          validateStatus: () => true,
        });
      const statusOf = async (token: string, method: 'get' | 'post', path: string) =>
        (await request(token, method, path)).status;

      it.each([
        ['get', '/table/{tableId}/aggregation'],
        ['get', '/table/{tableId}/aggregation/row-count'],
        ['get', '/table/{tableId}/aggregation/record-index'],
        ['get', '/table/{tableId}/aggregation/search-count'],
        ['get', '/table/{tableId}/aggregation/search-cell-count'],
        ['post', '/table/{tableId}/aggregation/search-matches'],
        ['get', '/table/{tableId}/aggregation/search-index'],
        ['get', '/table/{tableId}/aggregation/group-points'],
        ['get', '/table/{tableId}/aggregation/calendar-daily-collection'],
        ['get', '/table/{tableId}/aggregation/selection'],
        ['get', '/table/{tableId}/aggregation/task-status-collection'],
        ['get', '/table/{tableId}/view/{viewId}/filter-link-records'],
        ['get', '/table/{tableId}/field/{fieldId}/filter-link-records'],
        ['get', '/table/{tableId}/record/{recordId}/status'],
      ] as const)('%s %s needs record|read', async (method, route) => {
        const path = urlBuilder(route, {
          tableId: table.id,
          viewId: table.views[0].id,
          fieldId: table.fields[0].id,
          recordId: table.records[0].id,
        });
        expect(await statusOf(structureToken, method, path)).toBe(403);
        expect(await statusOf(structureOAuthToken, method, path)).toBe(403);
        expect(await statusOf(dataToken, method, path)).not.toBe(403);
      });

      it.each(['export', 'export-stream'])(
        '/base/{baseId}/%s takes the records along only with record|read',
        async (route) => {
          const path = `/base/${baseId}/${route}`;
          expect(await statusOf(structureToken, 'get', path)).toBe(403);
          expect(await statusOf(structureOAuthToken, 'get', path)).toBe(403);
          expect(await statusOf(structureToken, 'get', `${path}?includeData=false`)).toBe(200);
          expect(await statusOf(dataToken, 'get', path)).toBe(200);
        }
      );

      it.each([
        ['a dashboard', () => dashboardChart],
        ['a plugin panel', () => panelChart],
      ])('the query of a chart on %s needs record|read', async (_label, path) => {
        expect(await statusOf(structureToken, 'get', path())).toBe(403);
        expect(await statusOf(dataToken, 'get', path())).toBe(200);
        expect((await defaultAxios.get(path())).data.rows).toHaveLength(table.records.length);
      });

      it('version control gives a table without its records', async () => {
        const vcs = await createTable(baseId, {
          name: 'versioned',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'in the clone' } }],
        });
        const root = `/v2/bases/${baseId}/vcs`;
        await defaultAxios.post(`${root}/enable`);
        const clone = `${root}/clone?includeRecords=true&tableIds=${vcs.id}`;
        const chunk = `${root}/clone/records?tableId=${vcs.id}`;
        const { cursor } = (await defaultAxios.get(clone)).data.snapshot;
        const [name] = vcs.fields;
        await createRecords(vcs.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [name.id]: 'in the changes' } }],
        });
        const changes = `${root}/changes?cursor=${encodeURIComponent(cursor)}`;

        for (const token of [structureToken, structureOAuthToken]) {
          const [snapshot] = (await request(token, 'get', clone)).data.snapshot.tables;
          expect(snapshot.fields.map(({ id }: { id: string }) => id)).toContain(name.id);
          expect(snapshot.records).toEqual([]);
          expect((await request(token, 'get', chunk)).data.records).toEqual([]);
          const { status, data } = await request(token, 'get', changes);
          expect(status).toBe(200);
          expect(JSON.stringify(data)).not.toContain('in the changes');
        }

        const all = await request(dataToken, 'get', clone);
        expect(all.data.snapshot.tables[0].records).toHaveLength(2);
        expect((await request(dataToken, 'get', chunk)).data.records).toHaveLength(2);
        expect(JSON.stringify((await request(dataToken, 'get', changes)).data)).toContain(
          'in the changes'
        );

        // A push whose `before` is out of date.
        const none = {
          fieldsAdded: [],
          fieldsUpdated: [],
          fieldsDeleted: [],
          viewsAdded: [],
          viewsUpdated: [],
          viewsDeleted: [],
          recordsAdded: [],
          recordsDeleted: [],
        };
        const recordId = vcs.records[0].id;
        const cellChanges = [{ fieldId: name.id, before: 'a guess', after: 'x' }];
        const before = { id: recordId, version: 1, fields: { [name.id]: 'a guess' } };
        for (const edit of [
          { recordsUpdated: [{ recordId, cellChanges }] },
          { recordsUpdated: [], recordsDeleted: [{ recordId, before }] },
        ]) {
          const guess = {
            baseRevision: 0,
            patch: {
              tablesAdded: [],
              tablesDeleted: [],
              tablesUpdated: [{ ...none, tableId: vcs.id, ...edit }],
            },
          };
          for (const token of [structureToken, writeOnlyToken]) {
            const refused = await request(token, 'post', `${root}/push`, guess);
            expect(refused.status).toBe(403);
            expect(JSON.stringify(refused.data)).not.toContain('in the clone');
          }
          const conflict = await request(dataToken, 'post', `${root}/push`, guess);
          expect(conflict.status).toBe(409);
          expect(JSON.stringify(conflict.data)).toContain('in the clone');
        }
      });
    });

    it('access token permission < user permission', async () => {
      const newUserAxios = await createNewUserAxios({
        email: email2,
        password: '12345678',
      });

      const { data: newUserSpace } = await newUserAxios.post<ICreateSpaceVo>(CREATE_SPACE, {
        name: 'permission test space',
      });

      const spaceId = newUserSpace.id;
      await newUserAxios.post(urlBuilder(EMAIL_SPACE_INVITATION, { spaceId }), {
        role: Role.Viewer,
        emails: [email],
      });

      const { data: createBaseAccessTokenData } = await createAccessToken({
        ...defaultCreateRo,
        name: 'base access token',
        scopes: ['base|read'],
        spaceIds: [spaceId],
      });

      const error = await getError(() =>
        axios.post(
          CREATE_BASE,
          { spaceId },
          {
            headers: {
              Authorization: `Bearer ${createBaseAccessTokenData.token}`,
            },
          }
        )
      );
      expect(error?.status).toEqual(403);
      await newUserAxios.delete(urlBuilder(DELETE_SPACE, { spaceId }));
    });

    it('get space list has space|read permission', async () => {
      const res = await axios.get<IGetSpaceVo[]>(urlBuilder(GET_SPACE_LIST), {
        headers: {
          Authorization: `Bearer ${spaceReadToken}`,
        },
      });
      expect(res.status).toEqual(200);
      expect(res.data.map(({ id }) => id)).toEqual([spaceId]);
    });

    it('get space list has not space|read permission', async () => {
      const error = await getError(() =>
        axios.get<IGetSpaceVo[]>(urlBuilder(GET_SPACE_LIST), {
          headers: {
            Authorization: `Bearer ${tableReadToken}`,
          },
        })
      );
      expect(error?.status).toEqual(403);
    });

    it('hasFullAccess', async () => {
      const space = await createSpace({ name: 'has full access space' }).then((res) => res.data);
      const { data: newAccessToken } = await createAccessToken({
        ...defaultCreateRo,
        name: 'has full access token',
        scopes: ['space|read'],
      });
      const { data: fullAccessToken } = await createAccessToken({
        ...defaultCreateRo,
        name: 'has full access token',
        scopes: ['space|read'],
        hasFullAccess: true,
      });
      const newAccessTokenRes = await axios.get<IGetSpaceVo[]>(urlBuilder(GET_SPACE_LIST), {
        headers: {
          Authorization: `Bearer ${newAccessToken.token}`,
        },
      });
      const fullAccessTokenRes = await axios.get<IGetSpaceVo[]>(urlBuilder(GET_SPACE_LIST), {
        headers: {
          Authorization: `Bearer ${fullAccessToken.token}`,
        },
      });
      await permanentDeleteSpace(space.id);
      expect(newAccessTokenRes.status).toEqual(200);
      expect(newAccessTokenRes.data.map(({ id }) => id)).toEqual([spaceId]);
      expect(fullAccessTokenRes.status).toEqual(200);
      expect(fullAccessTokenRes.data.map(({ id }) => id)).toEqual(
        expect.arrayContaining([spaceId, space.id])
      );
    });

    it('access token with expiredTime in expired', async () => {
      const expiredTime = dayjs(Date.now() - 10000).format('YYYY-MM-DD');
      const { data } = await createAccessToken({
        ...defaultCreateRo,
        name: 'expired access token',
        scopes: ['space|read'],
        expiredTime,
      });

      const error = await getError(() =>
        axios.get(urlBuilder(GET_SPACE_LIST), {
          headers: {
            Authorization: `Bearer ${data.token}`,
          },
        })
      );
      expect(error?.status).toEqual(401);
    });

    it('space collaborator operations need space|invite_email on a token and still enforce role hierarchy', async () => {
      const creatorEmail = `creator-token-${Date.now()}@example.com`;
      const viewerEmail = `viewer-token-${Date.now()}@example.com`;
      const creatorAxios = await createNewUserAxios({
        email: creatorEmail,
        password: '12345678',
      });
      const viewerAxios = await createNewUserAxios({
        email: viewerEmail,
        password: '12345678',
      });

      const { data: testSpace } = await createSpace({
        name: 'space token collaborator permission',
      });
      const testSpaceId = testSpace.id;

      try {
        await defaultAxios.post(urlBuilder(EMAIL_SPACE_INVITATION, { spaceId: testSpaceId }), {
          role: Role.Creator,
          emails: [creatorEmail],
        });
        await defaultAxios.post(urlBuilder(EMAIL_SPACE_INVITATION, { spaceId: testSpaceId }), {
          role: Role.Viewer,
          emails: [viewerEmail],
        });

        const viewerUserId = (await viewerAxios.get<{ id: string }>(USER_ME)).data.id;
        const ownerUserId = globalThis.testConfig.userId;

        const { data: creatorBase } = await creatorAxios.post<{ id: string }>(CREATE_BASE, {
          spaceId: testSpaceId,
          name: 'creator token base',
        });

        const createCreatorTokenAxios = async (scopes: string[]) => {
          const tokenRes = await creatorAxios.post<CreateAccessTokenVo>(CREATE_ACCESS_TOKEN, {
            name: `creator ${scopes.join(' ')} token`,
            description: 'creator space token',
            scopes,
            baseIds: [creatorBase.id],
            spaceIds: [testSpaceId],
            expiredTime: dayjs(Date.now() + 1000 * 60 * 60 * 24).format('YYYY-MM-DD'),
          });
          const tokenAxios = createAxios();
          tokenAxios.defaults.baseURL = defaultAxios.defaults.baseURL;
          tokenAxios.defaults.headers.common.Authorization = `Bearer ${tokenRes.data.token}`;
          return tokenAxios;
        };

        // A token granted only space|read cannot change members, though its user can.
        const readTokenAxios = await createCreatorTokenAxios(['space|read']);
        const viewer = { principalId: viewerUserId, principalType: PrincipalType.User };
        const readTokenErrors = await Promise.all([
          getError(() =>
            readTokenAxios.patch(urlBuilder(UPDATE_SPACE_COLLABORATE, { spaceId: testSpaceId }), {
              ...viewer,
              role: Role.Commenter,
            })
          ),
          getError(() =>
            readTokenAxios.delete(urlBuilder(DELETE_SPACE_COLLABORATOR, { spaceId: testSpaceId }), {
              params: viewer,
            })
          ),
          getError(() =>
            readTokenAxios.delete(
              urlBuilder(DELETE_SPACE_BASE_COLLABORATORS, { spaceId: testSpaceId }),
              { params: viewer }
            )
          ),
          getError(() =>
            readTokenAxios.post(urlBuilder(ADD_SPACE_COLLABORATOR, { spaceId: testSpaceId }), {
              collaborators: [viewer],
              role: Role.Editor,
            })
          ),
        ]);
        expect(readTokenErrors.map((error) => error?.status)).toEqual([403, 403, 403, 403]);
        const { data: afterReadToken } = await getSpaceCollaboratorList(testSpaceId, {
          type: PrincipalType.User,
        });
        expect(
          afterReadToken.collaborators.find(({ userId }) => userId === viewerUserId)?.role
        ).toBe(Role.Viewer);

        const creatorTokenAxios = await createCreatorTokenAxios([
          'space|read',
          'space|invite_email',
        ]);

        const updateViewerRes = await creatorTokenAxios.patch(
          urlBuilder(UPDATE_SPACE_COLLABORATE, { spaceId: testSpaceId }),
          {
            role: Role.Commenter,
            principalId: viewerUserId,
            principalType: PrincipalType.User,
          }
        );
        expect(updateViewerRes.status).toBe(200);

        const updateOwnerError = await getError(() =>
          creatorTokenAxios.patch(urlBuilder(UPDATE_SPACE_COLLABORATE, { spaceId: testSpaceId }), {
            role: Role.Viewer,
            principalId: ownerUserId,
            principalType: PrincipalType.User,
          })
        );
        expect(updateOwnerError?.status).toBe(400);
        expect(updateOwnerError?.message).toBe(
          'Cannot change the role of the only owner of the space'
        );

        const deleteOwnerError = await getError(() =>
          creatorTokenAxios.delete(
            urlBuilder(DELETE_SPACE_COLLABORATOR, { spaceId: testSpaceId }),
            {
              params: {
                principalId: ownerUserId,
                principalType: PrincipalType.User,
              },
            }
          )
        );
        expect(deleteOwnerError?.status).toBe(400);
        expect(deleteOwnerError?.message).toBe('Cannot delete the only owner of the space');

        const deleteViewerRes = await creatorTokenAxios.delete(
          urlBuilder(DELETE_SPACE_COLLABORATOR, { spaceId: testSpaceId }),
          {
            params: {
              principalId: viewerUserId,
              principalType: PrincipalType.User,
            },
          }
        );
        expect(deleteViewerRes.status).toBe(200);
      } finally {
        await permanentDeleteSpace(testSpaceId);
      }
    });
  });
});
