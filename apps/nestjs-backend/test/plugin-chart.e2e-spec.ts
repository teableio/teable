import type { INestApplication } from '@nestjs/common';
import { FieldType } from '@teable/core';
import type { IBaseQueryVo, ITableFullVo } from '@teable/openapi';
import {
  createPluginPanel,
  createDashboard,
  deletePluginPanel,
  getPluginPanelInstallPluginQuery,
  getPluginPanelPlugin,
  installPluginPanel,
  pluginPanelPluginGetVoSchema,
  updateDashboardPluginStorage,
  updatePluginPanelStorage,
  baseQuerySchemaVo,
  urlBuilder,
  GET_PLUGIN_PANEL_INSTALL_PLUGIN_QUERY,
  deleteDashboard,
  installPlugin,
  getDashboardInstallPlugin,
  getDashboardInstallPluginQuery,
  GET_DASHBOARD_INSTALL_PLUGIN_QUERY,
  getDashboardInstallPluginVoSchema,
  installViewPlugin,
  updateViewPluginStorage,
  getViewInstallPlugin,
  removePluginPanelPlugin,
  renamePluginPanelPlugin,
} from '@teable/openapi';
import { createAnonymousUserAxios } from './utils/axios-instance/anonymous-user';
import { getError } from './utils/get-error';
import { createTable, initApp, permanentDeleteTable } from './utils/init-app';

describe('PluginController', () => {
  let app: INestApplication;
  let anonymousUser: ReturnType<typeof createAnonymousUserAxios>;
  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    anonymousUser = createAnonymousUserAxios(appCtx.appUrl);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Plugin Chart', () => {
    let pluginPanelId: string;
    let table: ITableFullVo;
    const baseId = globalThis.testConfig.baseId;

    beforeEach(async () => {
      table = await createTable(baseId, {
        fields: [
          {
            name: 'name',
            type: FieldType.SingleLineText,
          },
          {
            name: 'age',
            type: FieldType.Number,
          },
        ],
        records: [
          {
            fields: {
              name: 'Alice',
              age: 20,
            },
          },
          {
            fields: {
              name: 'Bob',
              age: 30,
            },
          },
          {
            fields: {
              name: 'Charlie',
              age: 40,
            },
          },
        ],
      });
    });

    afterEach(async () => {
      await deletePluginPanel(table.id, pluginPanelId);
      await permanentDeleteTable(baseId, table.id);
    });

    async function preparePluginPanel(table: ITableFullVo) {
      const pluginPanelRes = await createPluginPanel(table.id, {
        name: 'plugin panel',
      });
      pluginPanelId = pluginPanelRes.data.id;

      const pluginId = 'plgchart';

      const installRes = await installPluginPanel(table.id, pluginPanelId, {
        name: 'plugin',
        pluginId,
      });
      const pluginInstallId = installRes.data.pluginInstallId;
      const textField = table.fields.find((field) => field.type === FieldType.SingleLineText)!;
      const numberField = table.fields.find((field) => field.type === FieldType.Number)!;
      const res = await getPluginPanelPlugin(table.id, pluginPanelId, pluginInstallId);
      expect(res.status).toBe(200);
      expect(pluginPanelPluginGetVoSchema.strict().safeParse(res.data).success).toBe(true);
      expect(res.data.pluginId).toBe(pluginId);

      await updatePluginPanelStorage(table.id, pluginPanelId, pluginInstallId, {
        storage: {
          config: {
            type: 'bar',
            xAxis: [{ column: textField.name, display: { type: 'bar', position: 'auto' } }],
            yAxis: [{ column: numberField.name, display: { type: 'bar', position: 'auto' } }],
          },
          query: {
            from: table.id,
            select: [
              { column: textField.id, alias: textField.name, type: 'field' },
              { column: numberField.id, alias: numberField.name, type: 'field' },
            ],
          },
        },
      });

      return { pluginPanelId, pluginId, pluginInstallId };
    }

    it('api/plugin/chart/:pluginInstallId/plugin-panel/:positionId/query (GET)', async () => {
      const { pluginPanelId, pluginInstallId } = await preparePluginPanel(table);

      const queryRes = await getPluginPanelInstallPluginQuery(pluginInstallId, pluginPanelId, {
        tableId: table.id,
      });
      expect(queryRes.status).toBe(200);
      expect(baseQuerySchemaVo.strict().safeParse(queryRes.data).success).toBe(true);

      await expect(
        anonymousUser.get<IBaseQueryVo>(
          urlBuilder(GET_PLUGIN_PANEL_INSTALL_PLUGIN_QUERY, {
            pluginInstallId: pluginInstallId,
            positionId: pluginPanelId,
          }),
          {
            params: { tableId: table.id },
          }
        )
      ).rejects.toThrow();
    });
  });

  describe('Plugin Chart route scope', () => {
    const baseId = globalThis.testConfig.baseId;
    let table: ITableFullVo;
    let otherTable: ITableFullVo;
    let pluginPanelId: string;

    beforeEach(async () => {
      table = await createTable(baseId, {
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: [{ fields: { name: 'Alice' } }],
      });
      otherTable = await createTable(baseId, {
        fields: [{ name: 'secret', type: FieldType.SingleLineText }],
        records: [{ fields: { secret: 'hidden' } }],
      });
      pluginPanelId = (await createPluginPanel(table.id, { name: 'panel' })).data.id;
    });

    afterEach(async () => {
      await deletePluginPanel(table.id, pluginPanelId);
      await permanentDeleteTable(baseId, table.id);
      await permanentDeleteTable(baseId, otherTable.id);
    });

    it('does not run the query of a view plugin through the panel route', async () => {
      // Installing a view plugin takes view|create and writing its storage view|update, which a
      // share visitor who can edit may hold; the panel query asks only for table|read.
      const viewPlugin = (
        await installViewPlugin(table.id, { name: 'form', pluginId: 'plgsheetform' })
      ).data;
      const secretField = otherTable.fields[0];
      await updateViewPluginStorage(table.id, viewPlugin.viewId, viewPlugin.pluginInstallId, {
        query: {
          from: otherTable.id,
          select: [{ column: secretField.id, alias: secretField.name, type: 'field' }],
        },
      });

      const error = await getError(() =>
        getPluginPanelInstallPluginQuery(viewPlugin.pluginInstallId, viewPlugin.viewId, {
          tableId: table.id,
        })
      );
      expect(error?.status).toBe(400);
    });

    it('does not reach a panel through the route of another table', async () => {
      const { pluginInstallId } = (
        await installPluginPanel(table.id, pluginPanelId, { name: 'chart', pluginId: 'plgchart' })
      ).data;

      const readError = await getError(() =>
        getPluginPanelPlugin(otherTable.id, pluginPanelId, pluginInstallId)
      );
      expect(readError?.status).toBe(400);
      const writeError = await getError(() =>
        updatePluginPanelStorage(otherTable.id, pluginPanelId, pluginInstallId, {
          storage: { query: { from: otherTable.id } },
        })
      );
      expect(writeError?.status).toBe(400);

      const own = await getPluginPanelPlugin(table.id, pluginPanelId, pluginInstallId);
      expect(own.data.storage).toBeUndefined();
    });

    it('answers 400 and keeps a view plugin addressed through a panel route', async () => {
      const viewPlugin = (
        await installViewPlugin(table.id, { name: 'form', pluginId: 'plgsheetform' })
      ).data;
      const { pluginInstallId } = viewPlugin;

      // The view id in the panel slot: not a panel of the table.
      const viaViewId = await getError(() =>
        removePluginPanelPlugin(table.id, viewPlugin.viewId, pluginInstallId)
      );
      expect(viaViewId?.status).toBe(400);
      // A panel of the table, but the install is not in it.
      const removeError = await getError(() =>
        removePluginPanelPlugin(table.id, pluginPanelId, pluginInstallId)
      );
      expect(removeError?.status).toBe(400);
      const renameError = await getError(() =>
        renamePluginPanelPlugin(table.id, pluginPanelId, pluginInstallId, 'renamed')
      );
      expect(renameError?.status).toBe(400);
      const storageError = await getError(() =>
        updatePluginPanelStorage(table.id, pluginPanelId, pluginInstallId, {
          storage: { query: { from: otherTable.id } },
        })
      );
      expect(storageError?.status).toBe(400);

      const kept = await getViewInstallPlugin(table.id, viewPlugin.viewId);
      expect(kept.data.name).toBe('form');
      expect(kept.data.storage).toBeUndefined();
    });
  });

  describe('Dashboard Chart', () => {
    let dashboardId: string;
    let table: ITableFullVo;
    const baseId = globalThis.testConfig.baseId;

    beforeEach(async () => {
      table = await createTable(baseId, {
        fields: [
          {
            name: 'name',
            type: FieldType.SingleLineText,
          },
          {
            name: 'age',
            type: FieldType.Number,
          },
        ],
        records: [
          {
            fields: {
              name: 'Alice',
              age: 20,
            },
          },
          {
            fields: {
              name: 'Bob',
              age: 30,
            },
          },
          {
            fields: {
              name: 'Charlie',
              age: 40,
            },
          },
        ],
      });
    });

    afterEach(async () => {
      await deleteDashboard(baseId, dashboardId);
      await permanentDeleteTable(baseId, table.id);
    });

    async function prepareDashboard(table: ITableFullVo) {
      const dashboardRes = await createDashboard(baseId, {
        name: 'dashboard',
      });
      dashboardId = dashboardRes.data.id;

      const pluginId = 'plgchart';
      const installRes = await installPlugin(baseId, dashboardId, {
        name: 'plugin',
        pluginId,
      });
      const pluginInstallId = installRes.data.pluginInstallId;
      const textField = table.fields.find((field) => field.type === FieldType.SingleLineText)!;
      const numberField = table.fields.find((field) => field.type === FieldType.Number)!;
      const res = await getDashboardInstallPlugin(baseId, dashboardId, pluginInstallId);
      expect(res.status).toBe(200);
      expect(getDashboardInstallPluginVoSchema.strict().safeParse(res.data).success).toBe(true);
      expect(res.data.pluginId).toBe(pluginId);

      await updateDashboardPluginStorage(baseId, dashboardId, pluginInstallId, {
        config: {
          type: 'bar',
          xAxis: [{ column: textField.name, display: { type: 'bar', position: 'auto' } }],
          yAxis: [{ column: numberField.name, display: { type: 'bar', position: 'auto' } }],
        },
        query: {
          from: table.id,
          select: [
            { column: textField.id, alias: textField.name, type: 'field' },
            { column: numberField.id, alias: numberField.name, type: 'field' },
          ],
        },
      });

      return { dashboardId, pluginId, pluginInstallId };
    }

    it('api/plugin/chart/:pluginInstallId/dashboard/:positionId/query (GET)', async () => {
      const { pluginInstallId, dashboardId } = await prepareDashboard(table);
      const queryRes = await getDashboardInstallPluginQuery(pluginInstallId, dashboardId, {
        baseId,
      });
      expect(queryRes.status).toBe(200);
      expect(baseQuerySchemaVo.strict().safeParse(queryRes.data).success).toBe(true);

      await expect(
        anonymousUser.get<IBaseQueryVo>(
          urlBuilder(GET_DASHBOARD_INSTALL_PLUGIN_QUERY, {
            pluginInstallId,
            positionId: dashboardId,
          }),
          {
            params: { baseId },
          }
        )
      ).rejects.toThrow();
    });
  });
});
