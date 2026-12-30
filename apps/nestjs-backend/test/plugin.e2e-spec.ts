import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import type { ICreatePluginRo, ICreatePluginVo, IGetPluginCenterListVo } from '@teable/openapi';
import {
  axios,
  CREATE_PLUGIN,
  createPlugin,
  createPluginVoSchema,
  DELETE_PLUGIN,
  deletePlugin,
  getPlugin,
  getPluginCenterList,
  getPluginCenterListVoSchema,
  getPlugins,
  getPluginsVoSchema,
  getPluginVoSchema,
  PLUGIN_CENTER_GET_LIST,
  PLUGIN_SUBMIT,
  PluginPosition,
  PluginStatus,
  publishPlugin,
  submitPlugin,
  updatePlugin,
  urlBuilder,
} from '@teable/openapi';
import type { IBaseConfig } from '../src/configs/base.config';
import { baseConfig } from '../src/configs/base.config';
import { deriveOfficialPluginSecret } from '../src/features/plugin/official/official-plugin-secret';
import { validateSecret } from '../src/features/plugin/utils';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import { initApp } from './utils/init-app';

const mockPlugin: ICreatePluginRo = {
  name: 'plugin',
  logo: '/plugin/xxxxxxx',
  description: 'desc',
  detailDesc: 'detail',
  helpUrl: 'https://help.com',
  positions: [PluginPosition.Dashboard],
  i18n: {
    en: {
      name: 'plugin',
      description: 'desc',
      detailDesc: 'detail',
    },
  },
  autoCreateMember: true,
};
describe('PluginController', () => {
  let app: INestApplication;
  let pluginId: string;
  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
  });

  beforeEach(async () => {
    const res = await createPlugin(mockPlugin);
    pluginId = res.data.id;
  });

  afterEach(async () => {
    await deletePlugin(pluginId);
  });

  afterAll(async () => {
    await app.close();
  });

  it('/api/plugin (POST)', async () => {
    const res = await createPlugin(mockPlugin);
    expect(createPluginVoSchema.strict().safeParse(res.data).success).toBe(true);
    expect(res.data.status).toBe(PluginStatus.Developing);
    expect(res.data.pluginUser).not.toBeUndefined();
    await deletePlugin(res.data.id);
  });

  it('/api/plugin/{pluginId} (GET)', async () => {
    const getRes = await getPlugin(pluginId);
    expect(getPluginVoSchema.strict().safeParse(getRes.data).success).toBe(true);
    expect(getRes.data.status).toBe(PluginStatus.Developing);
    expect(getRes.data.pluginUser).not.toBeUndefined();
    expect(getRes.data.pluginUser?.name).toEqual('plugin');
  });

  it('/api/plugin/{pluginId} (GET) - 404', async () => {
    const error = await getError(() => getPlugin('invalid-id'));
    expect(error?.status).toBe(404);
  });

  it('/api/plugin (GET)', async () => {
    const getRes = await getPlugins();
    expect(getPluginsVoSchema.safeParse(getRes.data).success).toBe(true);
    expect(getRes.data).toHaveLength(3);
  });

  it('/api/plugin/{pluginId} (DELETE)', async () => {
    const res = await createPlugin(mockPlugin);
    await deletePlugin(res.data.id);
    const error = await getError(() => getPlugin(res.data.id));
    expect(error?.status).toBe(404);
  });

  it('does not let another user mutate a plugin by id', async () => {
    await submitPlugin(pluginId);
    await publishPlugin(pluginId);
    const attackerAxios = await createNewUserAxios({
      email: 'plugin-owner-scope@test.com',
      password: '12345678',
    });

    const regenerateError = await getError(() =>
      attackerAxios.post(`/plugin/${pluginId}/regenerate-secret`)
    );
    const unpublishError = await getError(() =>
      attackerAxios.patch(`/plugin/${pluginId}/unpublish`)
    );
    const deleteError = await getError(() => attackerAxios.delete(`/plugin/${pluginId}`));

    expect(regenerateError?.status).toBe(404);
    expect(unpublishError?.status).toBe(404);
    expect(deleteError?.status).toBe(404);
    expect((await getPlugin(pluginId)).data.status).toBe(PluginStatus.Published);
  });

  it('does not let the regular plugin routes mutate a system plugin', async () => {
    const systemPluginId = 'plgchart';
    const statusBefore = (await getPlugin(systemPluginId)).data.status;

    const regenerateError = await getError(() =>
      axios.post(`/plugin/${systemPluginId}/regenerate-secret`)
    );
    const unpublishError = await getError(() => axios.patch(`/plugin/${systemPluginId}/unpublish`));
    const deleteError = await getError(() => axios.delete(`/plugin/${systemPluginId}`));

    expect(regenerateError?.status).toBe(404);
    expect(unpublishError?.status).toBe(404);
    expect(deleteError?.status).toBe(404);
    expect((await getPlugin(systemPluginId)).data.status).toBe(statusBefore);
  });

  it('stores a secret derived from SECRET_KEY for an official plugin, never SECRET_KEY itself', async () => {
    const { secretKey } = app.get(baseConfig.KEY) as IBaseConfig;
    const derived = deriveOfficialPluginSecret(secretKey, 'plgchart');
    const stored = await app.get(PrismaService).plugin.findUniqueOrThrow({
      where: { id: 'plgchart' },
      select: { secret: true, maskedSecret: true },
    });

    expect(await validateSecret(derived, stored.secret)).toBe(true);
    expect(await validateSecret(secretKey, stored.secret)).toBe(false);
    // the masked form an admin sees is the derived value's tail, not the root key's
    expect(stored.maskedSecret.endsWith(derived.slice(-10))).toBe(true);
    expect((await getPlugin('plgchart')).data.secret).not.toContain(secretKey.slice(-10));
  });

  it('/api/plugin/{pluginId} (PUT)', async () => {
    const res = await createPlugin(mockPlugin);
    const updatePluginRo = {
      name: 'updated',
      description: 'updated',
      detailDesc: 'updated',
      helpUrl: 'https://updated.com',
      logo: 'https://updated.com/plugin/updated',
      positions: [PluginPosition.Dashboard],
      i18n: {
        en: {
          name: 'updated',
          description: 'updated',
          detailDesc: 'updated',
        },
      },
    };
    const putRes = await updatePlugin(res.data.id, updatePluginRo);
    await deletePlugin(res.data.id);
    expect(putRes.data.name).toBe(updatePluginRo.name);
    expect(putRes.data.description).toBe(updatePluginRo.description);
    expect(putRes.data.detailDesc).toBe(updatePluginRo.detailDesc);
    expect(putRes.data.helpUrl).toBe(updatePluginRo.helpUrl);
    expect(putRes.data.logo).toEqual(expect.stringContaining('plugin/updated'));
    expect(putRes.data.i18n).toEqual(updatePluginRo.i18n);
  });

  it('/api/plugin/{pluginId}/submit (POST)', async () => {
    const res = await createPlugin(mockPlugin);
    const submitRes = await submitPlugin(res.data.id);
    await deletePlugin(res.data.id);
    expect(submitRes.status).toBe(200);
  });

  it('/api/admin/plugin/{pluginId}/publish (PATCH)', async () => {
    const res = await createPlugin(mockPlugin);
    await submitPlugin(res.data.id);
    await publishPlugin(res.data.id);
    const getRes = await getPlugin(res.data.id);
    await deletePlugin(res.data.id);
    expect(getRes.data.status).toBe(PluginStatus.Published);
  });

  it('/api/plugin/center/list (GET)', async () => {
    const preList = await getPluginCenterList();
    const res = await createPlugin(mockPlugin);
    const postList = await getPluginCenterList();
    await deletePlugin(res.data.id);
    expect(postList.data).toHaveLength(preList.data.length + 1);
    expect(
      postList.data.find((p) => p.status === PluginStatus.Developing && p.id === res.data.id)
    ).not.toBeUndefined();
    expect(getPluginCenterListVoSchema.safeParse(preList.data).success).toBe(true);
  });

  it('/api/plugin/center/list (GET) - 404', async () => {
    const preList = await getPluginCenterList(mockPlugin.positions);
    const res = await createPlugin(mockPlugin);
    const newUserAxios = await createNewUserAxios({
      email: 'plugin-center-list@test.com',
      password: '12345678',
    });
    const plugins = await newUserAxios.get<IGetPluginCenterListVo>(PLUGIN_CENTER_GET_LIST, {
      params: {
        positions: JSON.stringify(mockPlugin.positions),
      },
    });
    await deletePlugin(res.data.id);
    expect(plugins.data).toHaveLength(preList.data.length - 1);
    expect(plugins.data.some((p) => p.id === res.data.id)).toBe(false);
  });

  it('/api/plugin/center/list (GET) - emails of authors', async () => {
    const password = '12345678';
    const [author, reader] = await Promise.all(
      ['plugin-author@test.com', 'plugin-reader@test.com'].map((email) =>
        createNewUserAxios({ email, password })
      )
    );
    const { id } = (await author.post<ICreatePluginVo>(CREATE_PLUGIN, mockPlugin)).data;
    const authorsSeenBy = async (client: Pick<typeof axios, 'get'>) => {
      const { data } = await client.get<IGetPluginCenterListVo>(PLUGIN_CENTER_GET_LIST);
      expect(getPluginCenterListVoSchema.safeParse(data).success).toBe(true);
      const official = data.find(({ createdBy }) => createdBy.id === 'system');
      return [data.find((plugin) => plugin.id === id)?.createdBy, official?.createdBy];
    };

    try {
      await author.patch(urlBuilder(PLUGIN_SUBMIT, { pluginId: id }));
      await publishPlugin(id);

      const [seenByReader, official] = await authorsSeenBy(reader);
      expect(seenByReader).toMatchObject({ id: expect.any(String), name: 'plugin-author' });
      expect(seenByReader).not.toHaveProperty('email');
      expect(official).toMatchObject({ email: 'support@teable.ai' });

      const withEmail = { ...seenByReader, email: 'plugin-author@test.com' };
      expect((await authorsSeenBy(author))[0]).toEqual(withEmail);
      expect((await authorsSeenBy(axios))[0]).toEqual(withEmail);
    } finally {
      await author.delete(urlBuilder(DELETE_PLUGIN, { id }));
    }
  });
});
