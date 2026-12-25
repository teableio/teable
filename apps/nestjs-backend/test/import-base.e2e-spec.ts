/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable sonarjs/cognitive-complexity */
import { Readable } from 'node:stream';
import type { INestApplication } from '@nestjs/common';
import type {
  IAttachmentItem,
  IConditionalRollupFieldOptions,
  IDateFieldOptions,
  IFilter,
  ILinkFieldOptions,
  INumberFieldOptions,
  IPluginViewOptions,
} from '@teable/core';
import {
  attachmentCellValueSchema,
  Colors,
  FieldKeyType,
  FieldType,
  fieldVoSchema,
  Relationship,
  Role,
  SingleNumberDisplayType,
  SortFunc,
  ViewType,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  IBaseJson,
  IExportBaseProgressEvent,
  IExportBaseSSEEvent,
  IExportBaseVo,
  IImportBaseProgressEvent,
  IImportBaseSSEEvent,
  INotifyVo,
  ITableFullVo,
  IV2SchemaIntegrityCheckResult,
} from '@teable/openapi';
import {
  axios,
  createField,
  uploadAttachment,
  getFields,
  installViewPlugin,
  exportBase,
  importBase,
  previewImportBase,
  getTableList,
  getBaseList,
  createBase,
  createDashboard,
  installPlugin,
  createPluginPanel,
  installPluginPanel,
  getDashboardList,
  getDashboard,
  listPluginPanels,
  getPluginPanel,
  getPluginPanelPlugin,
  getViewInstallPlugin,
  getViewList,
  createBaseNode,
  getBaseNodeTree,
  moveBaseNode,
  BaseNodeResourceType,
  IMPORT_BASE_STREAM,
  createSpace,
  addSpaceCollaborator,
  enableShareView,
  updateViewShareMeta,
  PrincipalType,
  permanentDeleteSpace,
  getV2SchemaIntegrityDecision,
  updateSetting,
  SettingKey,
} from '@teable/openapi';
import archiver from 'archiver';
import { omit, pick } from 'lodash';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import * as unzipper from 'unzipper';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { AttachmentsService } from '../src/features/attachments/attachments.service';
import { replaceStringByMap } from '../src/features/base/utils';
import { IntegrityV2Service } from '../src/features/integrity/integrity-v2.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import type { IClsStore } from '../src/types/cls';
import { x_20 } from './data-helpers/20x';
import { x_20_link, x_20_link_from_lookups } from './data-helpers/20x-link';
import { createAwaitWithEventWithResult } from './utils/event-promise';
import { getError } from './utils/get-error';

import {
  createTable,
  permanentDeleteTable,
  initApp,
  createView,
  getView,
  getViews,
  getTable,
  permanentDeleteBase,
  getRecords,
  getRecord,
  deleteField,
  convertField,
  updateRecord,
  createRecords,
  runWithTestUser,
} from './utils/init-app';

// Re-pack an exported .tea with structure.json edited by hand, keeping every other
// entry as exported.
const repackWithPatchedStructure = async (
  teaBuffer: Buffer,
  patch: (structure: IBaseJson) => void
): Promise<Buffer> => {
  const directory = await unzipper.Open.buffer(teaBuffer);
  const archive = archiver('zip', { zlib: { level: 0 } });
  const chunks: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<void>((resolve, reject) => {
    archive.on('end', () => resolve());
    archive.on('error', reject);
  });
  for (const file of directory.files) {
    if (file.type !== 'File') continue;
    const content = await file.buffer();
    if (file.path === 'structure.json') {
      const structure = JSON.parse(content.toString('utf-8')) as IBaseJson;
      patch(structure);
      archive.append(JSON.stringify(structure), { name: file.path });
    } else {
      archive.append(content, { name: file.path });
    }
  }
  await archive.finalize();
  await finished;
  return Buffer.concat(chunks);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForComputedRecord(
  tableId: string,
  recordId: string,
  fieldIds: string[],
  timeoutMs = 8000
) {
  const start = Date.now();
  let latestRecord = await getRecord(tableId, recordId);
  while (Date.now() - start < timeoutMs) {
    const hasAllValues = fieldIds.every((fieldId) => latestRecord.fields?.[fieldId] !== undefined);
    if (hasAllValues) {
      return latestRecord;
    }
    await sleep(200);
    latestRecord = await getRecord(tableId, recordId);
  }
  return latestRecord;
}

async function waitForRecordWithFieldValue(
  tableId: string,
  fieldId: string,
  expectedValue: unknown,
  timeoutMs = 8000
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const records = await getRecords(tableId, {
      fieldKeyType: FieldKeyType.Id,
    });
    const matched = records.records.find((record) => record.fields?.[fieldId] === expectedValue);
    if (matched) {
      return matched;
    }
    await sleep(200);
  }
  return undefined;
}

async function waitForFieldHasError(tableId: string, fieldId: string) {
  const timeoutMs = 8000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const fields = (await getFields(tableId)).data;
    const field = fields.find((f) => f.id === fieldId);
    if (field?.hasError) {
      return field;
    }
    await sleep(200);
  }
  return undefined;
}

function getAttachmentService(app: INestApplication) {
  return app.get<AttachmentsService>(AttachmentsService);
}

async function importBaseViaSseStream(
  appUrl: string,
  cookie: string,
  spaceId: string,
  notify: INotifyVo
) {
  const response = await fetch(`${appUrl}/api${IMPORT_BASE_STREAM}`, {
    method: 'POST',
    headers: {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Cookie: cookie,
    },
    body: JSON.stringify({
      notify,
      spaceId,
    }),
  });

  expect(response.ok).toBe(true);
  expect(response.headers.get('content-type')).toContain('text/event-stream');

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const progressEvents: IImportBaseProgressEvent[] = [];
  let doneEvent: Extract<IImportBaseSSEEvent, { type: 'done' }> | null = null;
  let errorEvent: Extract<IImportBaseSSEEvent, { type: 'error' }> | null = null;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const jsonStr = line.slice(6).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;

      const event = JSON.parse(jsonStr) as IImportBaseSSEEvent;
      if (event.type === 'progress') {
        progressEvents.push(event);
      } else if (event.type === 'done') {
        doneEvent = event;
      } else if (event.type === 'error') {
        errorEvent = event;
      }
    }
  }

  return { progressEvents, doneEvent, errorEvent };
}

async function exportBaseViaSseStream(
  appUrl: string,
  cookie: string,
  baseId: string
): Promise<{
  result: IExportBaseVo;
  progressEvents: IExportBaseProgressEvent[];
}> {
  const headers = new Headers();
  headers.set('Accept', 'text/event-stream');
  headers.set('Cookie', cookie);
  const response = await fetch(`${appUrl}/api/base/${baseId}/export-stream?includeData=true`, {
    method: 'GET',
    headers,
  });
  if (!response.ok) {
    throw new Error(`Export SSE failed (${response.status}): ${await response.text()}`);
  }

  const events = (await response.text()).split(/\r?\n/).flatMap((line): IExportBaseSSEEvent[] => {
    if (!line.startsWith('data: ')) return [];
    return [JSON.parse(line.slice(6)) as IExportBaseSSEEvent];
  });
  const errorEvent = events.find((event) => event.type === 'error');
  if (errorEvent?.type === 'error') throw new Error(errorEvent.message);
  const doneEvent = events.find((event) => event.type === 'done');
  if (!doneEvent || doneEvent.type !== 'done') {
    throw new Error('Export SSE ended without a done event');
  }

  return {
    result: doneEvent.data,
    progressEvents: events.filter(
      (event): event is IExportBaseProgressEvent => event.type === 'progress'
    ),
  };
}
describe('OpenAPI BaseController for base import (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let cookie: string;
  let sourceBaseId: string;
  const spaceId = globalThis.testConfig.spaceId;
  const userId = globalThis.testConfig.userId;
  let eventEmitterService: EventEmitterService;
  let awaitWithEvent: <T>(fn: () => Promise<T>) => Promise<{ previewUrl: string }>;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    appUrl = appCtx.appUrl;
    cookie = appCtx.cookie;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('export table and import the table', () => {
    let table: ITableFullVo;
    let subTable: ITableFullVo;

    // let duplicateTableData: IDuplicateTableVo;
    beforeAll(async () => {
      const sourceBase = (
        await createBase({
          name: 'source_base',
          spaceId: spaceId,
          icon: '😄',
        })
      ).data;
      sourceBaseId = sourceBase.id;
      table = await createTable(sourceBase.id, {
        name: 'record_query_x_20',
        fields: x_20.fields,
        records: x_20.records,
      });

      const x20Link = x_20_link(table);
      subTable = await createTable(sourceBaseId, {
        name: 'lookup_filter_x_20',
        fields: x20Link.fields,
        records: x20Link.records,
      });
      eventEmitterService = app.get(EventEmitterService);

      const x20LinkFromLookups = x_20_link_from_lookups(table, subTable.fields[2].id);
      for (const field of x20LinkFromLookups.fields) {
        await createField(subTable.id, field);
      }

      awaitWithEvent = createAwaitWithEventWithResult<{ previewUrl: string }>(
        eventEmitterService,
        Events.BASE_EXPORT_COMPLETE
      );

      // dashboard init
      const dashboard = (await createDashboard(sourceBaseId, { name: 'dashboard' })).data;
      const dashboard2 = (await createDashboard(sourceBaseId, { name: 'dashboard2' })).data;

      await installPlugin(sourceBaseId, dashboard.id, {
        name: 'plugin1',
        pluginId: 'plgchart',
      });

      await installPlugin(sourceBaseId, dashboard.id, {
        name: 'plugin2',
        pluginId: 'plgchart',
      });

      await installPlugin(sourceBaseId, dashboard2.id, {
        name: 'plugin2_1',
        pluginId: 'plgchart',
      });

      // pluginViews init
      await installViewPlugin(table.id, { name: 'sheetView1', pluginId: 'plgsheetform' });
      await installViewPlugin(table.id, { name: 'sheetView2', pluginId: 'plgsheetform' });

      // pluginPanel init
      const panel = (await createPluginPanel(table.id, { name: 'panel1' })).data;
      const panel2 = (await createPluginPanel(table.id, { name: 'panel2' })).data;

      await installPluginPanel(table.id, panel.id, {
        name: 'plugin1',
        pluginId: 'plgchart',
      });

      await installPluginPanel(table.id, panel.id, {
        name: 'plugin2',
        pluginId: 'plgchart',
      });

      await installPluginPanel(table.id, panel2.id, {
        name: 'plugin2_1',
        pluginId: 'plgchart',
      });

      table.fields = (await getFields(table.id)).data;
      table.views = await getViews(table.id);
      subTable.fields = (await getFields(subTable.id)).data;
      subTable.views = await getViews(subTable.id);
    });
    afterAll(async () => {
      await permanentDeleteTable(sourceBaseId, table.id);
      await permanentDeleteTable(sourceBaseId, subTable.id);
    });
    it('should export table and import the table', async () => {
      const { previewUrl: url } = await awaitWithEvent(async () => {
        await exportBase(sourceBaseId, { includeData: false });
      });
      const previewUrl = appUrl + url;

      const clsService = app.get(ClsService);

      const attachmentService = getAttachmentService(app);

      const notify = await clsService.runWith<Promise<IAttachmentItem>>(
        {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await attachmentService.uploadFromUrl(previewUrl);
        }
      );

      const { base, tableIdMap, viewIdMap, fieldIdMap } = (
        await importBase({
          notify: {
            ...(notify as unknown as INotifyVo),
          },
          spaceId: spaceId,
        })
      ).data;

      expect(base.spaceId).toBe(spaceId);

      const tableList = (await getTableList(base.id)).data;

      expect(tableList.length).toBe(2);

      const table1 = await getTable(base.id, tableList[0].id, {
        includeContent: true,
      });
      const table2 = await getTable(base.id, tableList[1].id, {
        includeContent: true,
      });

      const table1Fields = table1.fields!;
      const table2Fields = table2.fields!;

      const table1Views = table1.views!;
      const table2Views = table2.views!;

      // fields
      expect(table1Fields.length).toBe(table.fields.length);
      expect(table2Fields.length).toBe(subTable.fields.length);
      const testFieldProperties = [
        'cellValueType',
        'dbFieldName',
        'dbFieldType',
        'description',
        'isLookup',
        'isPrimary',
        'name',
        'unique',
        'notNull',
        'type',
      ];

      const duplicatedTable1Fields = table1Fields.map((field) => pick(field, testFieldProperties));
      const duplicatedTable2Fields = table2Fields.map((field) => pick(field, testFieldProperties));

      const sourceTable1Fields = table.fields.map((field) => pick(field, testFieldProperties));
      const sourceTable2Fields = subTable.fields.map((field) => pick(field, testFieldProperties));

      expect(duplicatedTable1Fields).toEqual(sourceTable1Fields);
      expect(duplicatedTable2Fields).toEqual(sourceTable2Fields);

      const testViewProperties = [
        'id',
        'columnMeta',
        'filter',
        'sort',
        'group',
        'options',
        'pluginInstall',
        'order',
      ];

      const duplicatedTable1Views = table1Views.map((view) => pick(view, testViewProperties));
      const duplicatedTable2Views = table2Views.map((view) => pick(view, testViewProperties));

      const sourceTable1Views = table.views
        .map((view) => pick(view, testViewProperties))
        .map((v) => {
          const res = replaceStringByMap(v, {
            tableIdMap,
            viewIdMap,
            fieldIdMap,
          });
          return res ? JSON.parse(res) : v;
        });
      const sourceTable2Views = subTable.views
        .map((view) => pick(view, testViewProperties))
        .map((v) => {
          const res = replaceStringByMap(v, {
            tableIdMap,
            viewIdMap,
            fieldIdMap,
          });
          return res ? JSON.parse(res) : v;
        });

      // views
      expect(table1Views.length).toBe(table.views.length);
      expect(table2Views.length).toBe(subTable.views.length);

      // Import rewrites plugin view options to reference the newly created installs,
      // so compare views without pluginInstallId and assert the rewritten ids below.
      const withoutPluginInstallId = <T extends { options?: unknown }>(views: T[]) =>
        views.map((view) => {
          const options = view.options as IPluginViewOptions | undefined;
          return options?.pluginInstallId
            ? { ...view, options: omit(options, 'pluginInstallId') }
            : view;
        });

      // The v2 importer regenerates complete default columnMeta (every table field
      // gets an {order} entry) while v1 copies the stored column_meta verbatim, so
      // under v2 an imported view can gain a default-order entry that the source
      // view's stored columnMeta never materialized. Drop such one-sided
      // default-order-only entries pairwise (matched by view id) before comparing.
      type IComparableView = { id: string; columnMeta?: unknown };
      const expectImportedViewsToEqual = (
        received: IComparableView[],
        expected: IComparableView[]
      ) => {
        if (received.length !== expected.length) {
          expect(received).toEqual(expected);
          return;
        }
        const isDefaultOrderOnlyEntry = (entry: unknown) => {
          if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return false;
          const keys = Object.keys(entry);
          return keys.length > 0 && keys.every((key) => key === 'order');
        };
        const expectedById = new Map(expected.map((view) => [view.id, view]));
        const nextReceived: IComparableView[] = [];
        const nextExpected: IComparableView[] = [];
        for (const receivedView of received) {
          const expectedView = expectedById.get(receivedView.id);
          if (!expectedView) {
            expect(received).toEqual(expected);
            return;
          }
          const receivedMeta = { ...((receivedView.columnMeta ?? {}) as Record<string, unknown>) };
          const expectedMeta = { ...((expectedView.columnMeta ?? {}) as Record<string, unknown>) };
          for (const [key, entry] of Object.entries(receivedMeta)) {
            if (!(key in expectedMeta) && isDefaultOrderOnlyEntry(entry)) {
              delete receivedMeta[key];
            }
          }
          for (const [key, entry] of Object.entries(expectedMeta)) {
            if (!(key in receivedMeta) && isDefaultOrderOnlyEntry(entry)) {
              delete expectedMeta[key];
            }
          }
          nextReceived.push({ ...receivedView, columnMeta: receivedMeta });
          nextExpected.push({ ...expectedView, columnMeta: expectedMeta });
        }
        expect(nextReceived).toEqual(nextExpected);
      };

      expectImportedViewsToEqual(
        withoutPluginInstallId(duplicatedTable1Views),
        withoutPluginInstallId(sourceTable1Views)
      );
      expectImportedViewsToEqual(
        withoutPluginInstallId(duplicatedTable2Views),
        withoutPluginInstallId(sourceTable2Views)
      );

      const sourcePluginInstallIds = [...table.views, ...subTable.views]
        .map((view) => (view.options as IPluginViewOptions | undefined)?.pluginInstallId)
        .filter(Boolean);
      for (const importedTable of [table1, table2]) {
        for (const view of importedTable.views!) {
          if (view.type !== ViewType.Plugin) {
            continue;
          }
          const optionsInstallId = (view.options as IPluginViewOptions).pluginInstallId;
          const resolvedInstall = (await getViewInstallPlugin(importedTable.id, view.id)).data;
          expect(optionsInstallId).toBe(resolvedInstall.pluginInstallId);
          expect(sourcePluginInstallIds).not.toContain(optionsInstallId);
        }
      }

      // plugins
      // dashboard
      const sourceDashboardList = (await getDashboardList(sourceBaseId)).data;
      const dashboardList = (await getDashboardList(base.id)).data;
      expect(dashboardList.length).toBe(sourceDashboardList.length);
      expect(sourceDashboardList.map((d) => d.name)).toEqual(dashboardList.map((d) => d.name));

      const sourceDashboard1Info = (await getDashboard(sourceBaseId, sourceDashboardList[0].id))
        .data;
      const dashboard1Info = (await getDashboard(base.id, dashboardList[0].id)).data;

      const sourceDashboard2Info = (await getDashboard(sourceBaseId, sourceDashboardList[1].id))
        .data;
      const dashboard2Info = (await getDashboard(base.id, dashboardList[1].id)).data;

      const layoutProperties = ['h', 'w', 'x', 'y'];

      expect(sourceDashboard1Info.layout?.map((l) => pick(l, layoutProperties))).toEqual(
        dashboard1Info.layout?.map((l) => pick(l, layoutProperties))
      );

      expect(sourceDashboard2Info.layout?.map((l) => pick(l, layoutProperties))).toEqual(
        dashboard2Info.layout?.map((l) => pick(l, layoutProperties))
      );

      // panel
      const panelList = (await listPluginPanels(table.id)).data;

      const panel1Info = (
        await getPluginPanel(table.id, panelList.find(({ name }) => name === 'panel1')!.id)
      ).data;

      const installedPlugins = (
        await getPluginPanelPlugin(
          table.id,
          panelList.find(({ name }) => name === 'panel1')!.id,
          panel1Info.layout![0].pluginInstallId
        )
      ).data;

      expect(installedPlugins.name).toBe('plugin1');
      // pluginViews
      const views = (await getViewList(table.id)).data;

      const pluginViews = views.filter(({ type }) => type === ViewType.Plugin);
      expect(pluginViews.length).toBe(2);

      expect(pluginViews.find(({ name }) => name === 'sheetView1')).toBeDefined();
      expect(pluginViews.find(({ name }) => name === 'sheetView2')).toBeDefined();

      for (const tableId of Object.values(tableIdMap)) {
        await permanentDeleteTable(base.id, tableId);
      }
    });
  });

  describe('errored computed field import', () => {
    const lookupFieldName = 'Errored Lookup';
    const rollupFieldName = 'Errored Rollup';
    const ringFieldName = 'Errored Ring';
    let erroredBaseId: string;
    let importedBaseId: string | undefined;
    let hostTable: ITableFullVo;
    let lookupTable: ITableFullVo;
    let awaitErroredExport: <T>(fn: () => Promise<T>) => Promise<{ previewUrl: string }>;

    beforeAll(async () => {
      const base = (
        await createBase({
          name: 'errored_computed_source',
          spaceId,
          icon: '📦',
        })
      ).data;
      erroredBaseId = base.id;

      hostTable = await createTable(erroredBaseId, {
        name: 'Errored_Host',
        fields: x_20.fields,
        records: x_20.records,
      });

      const linkTemplate = x_20_link(hostTable);
      lookupTable = await createTable(erroredBaseId, {
        name: 'Errored_Lookup',
        fields: linkTemplate.fields,
        records: linkTemplate.records,
      });

      hostTable.fields = (await getFields(hostTable.id)).data;
      lookupTable.fields = (await getFields(lookupTable.id)).data;

      const linkField = lookupTable.fields.find((field) => field.type === FieldType.Link)!;
      const hostNumberField = hostTable.fields.find((field) => field.type === FieldType.Number)!;

      const lookupField = (
        await createField(lookupTable.id, {
          name: lookupFieldName,
          type: hostNumberField.type,
          isLookup: true,
          lookupOptions: {
            foreignTableId: hostTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: hostNumberField.id,
          },
        })
      ).data;

      const rollupField = (
        await createField(lookupTable.id, {
          name: rollupFieldName,
          type: FieldType.Rollup,
          options: {
            expression: 'count({values})',
          },
          lookupOptions: {
            foreignTableId: hostTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: hostNumberField.id,
          },
        })
      ).data;

      // The number display is stored on the field and stays there once the source is gone.
      const ringField = (
        await createField(lookupTable.id, {
          name: ringFieldName,
          type: FieldType.Rollup,
          options: {
            expression: 'sum({values})',
            showAs: {
              type: SingleNumberDisplayType.Ring,
              color: Colors.YellowBright,
              showValue: true,
              maxValue: 100,
            },
          },
          lookupOptions: {
            foreignTableId: hostTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: hostNumberField.id,
          },
        })
      ).data;

      await deleteField(hostTable.id, hostNumberField.id);

      const erroredLookup = await waitForFieldHasError(lookupTable.id, lookupField.id);
      const erroredRollup = await waitForFieldHasError(lookupTable.id, rollupField.id);
      expect(erroredLookup?.hasError).toBe(true);
      expect(erroredRollup?.hasError).toBe(true);
      const erroredRing = await waitForFieldHasError(lookupTable.id, ringField.id);
      expect(erroredRing).toMatchObject({ hasError: true, options: { showAs: { type: 'ring' } } });

      lookupTable.fields = (await getFields(lookupTable.id)).data;

      awaitErroredExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
    });

    afterAll(async () => {
      if (importedBaseId) {
        await permanentDeleteBase(importedBaseId);
      }
      if (erroredBaseId) {
        await permanentDeleteBase(erroredBaseId);
      }
    });

    it('converts errored lookup and rollup fields to text on import', async () => {
      const { previewUrl } = await awaitErroredExport(async () => {
        await exportBase(erroredBaseId, { includeData: false });
      });

      const attachmentService = getAttachmentService(app);
      const uploadClsService = app.get(ClsService);

      const notify = await uploadClsService.runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await attachmentService.uploadFromUrl(appUrl + previewUrl);
        }
      );

      const { base: importedBase } = (
        await importBase({
          notify: notify as unknown as INotifyVo,
          spaceId,
        })
      ).data;

      importedBaseId = importedBase.id;

      const tableList = (await getTableList(importedBase.id)).data;
      expect(
        tableList.map(({ name }) => name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual([hostTable.name, lookupTable.name].sort((a, b) => Number(a > b) - Number(a < b)));

      const importedLookupMeta = tableList.find(
        (tableMeta) => tableMeta.name === lookupTable.name
      )!;
      const importedLookupTable = await getTable(importedBase.id, importedLookupMeta.id, {
        includeContent: true,
      });

      const importedFields = importedLookupTable.fields ?? [];

      const importedLookupField = importedFields.find((field) => field.name === lookupFieldName)!;
      expect(importedLookupField.type).toBe(FieldType.SingleLineText);
      expect(importedLookupField.isLookup).toBeFalsy();
      expect(importedLookupField.lookupOptions).toBeFalsy();
      expect(importedLookupField.hasError).toBeFalsy();

      const importedRollupField = importedFields.find((field) => field.name === rollupFieldName)!;
      expect(importedRollupField.type).toBe(FieldType.SingleLineText);
      expect(importedRollupField.lookupOptions).toBeFalsy();
      expect(importedRollupField.hasError).toBeFalsy();
      expect(importedRollupField.isLookup).toBeFalsy();

      const importedRingField = importedFields.find((field) => field.name === ringFieldName)!;
      expect(importedRingField.type).toBe(FieldType.SingleLineText);
      expect(importedRingField.hasError).toBeFalsy();
      expect(importedRingField.options ?? {}).not.toHaveProperty('showAs');
    });
  });

  describe('conditional rollup import', () => {
    let conditionalBaseId: string;
    let importedBaseId: string | undefined;
    let foreignTable: ITableFullVo;
    let hostTable: ITableFullVo;
    let awaitConditionalExport: <T>(fn: () => Promise<T>) => Promise<{ previewUrl: string }>;

    beforeAll(async () => {
      const base = (
        await createBase({
          name: 'conditional_rollup_source',
          spaceId,
          icon: '🧮',
        })
      ).data;
      conditionalBaseId = base.id;

      foreignTable = await createTable(conditionalBaseId, {
        name: 'CR_Foreign',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Status', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Title: 'Alpha', Status: 'Active' } },
          { fields: { Title: 'Beta', Status: 'Inactive' } },
        ],
      });

      hostTable = await createTable(conditionalBaseId, {
        name: 'CR_Host',
        fields: [{ name: 'StatusFilter', type: FieldType.SingleLineText }],
        records: [{ fields: { StatusFilter: 'Active' } }, { fields: { StatusFilter: 'Inactive' } }],
      });

      const titleFieldId = foreignTable.fields.find((field) => field.name === 'Title')!.id;
      const statusFieldId = foreignTable.fields.find((field) => field.name === 'Status')!.id;
      const statusFilterFieldId = hostTable.fields.find(
        (field) => field.name === 'StatusFilter'
      )!.id;

      const statusMatchFilter: IFilter = {
        conjunction: 'and',
        filterSet: [
          {
            fieldId: statusFieldId,
            operator: 'is',
            value: { type: 'field', fieldId: statusFilterFieldId },
          },
        ],
      };

      await createField(hostTable.id, {
        name: 'Status Rollup',
        type: FieldType.ConditionalRollup,
        options: {
          foreignTableId: foreignTable.id,
          lookupFieldId: titleFieldId,
          expression: 'array_join({values})',
          filter: statusMatchFilter,
        } as IConditionalRollupFieldOptions,
      });

      await createField(hostTable.id, {
        name: 'Status Lookup',
        type: FieldType.SingleLineText,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: foreignTable.id,
          lookupFieldId: titleFieldId,
          filter: statusMatchFilter,
          sort: { fieldId: titleFieldId, order: SortFunc.Asc },
          limit: 1,
        },
      });

      awaitConditionalExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
    });

    afterAll(async () => {
      if (importedBaseId) {
        await permanentDeleteBase(importedBaseId);
      }
      if (conditionalBaseId) {
        await permanentDeleteBase(conditionalBaseId);
      }
    });

    it(
      'imports base with conditional rollup without circular dependency',
      { timeout: 180_000 },
      async () => {
        const { previewUrl } = await awaitConditionalExport(async () => {
          await exportBase(conditionalBaseId);
        });

        const attachmentService = getAttachmentService(app);
        const clsService = app.get(ClsService);

        const notify = await clsService.runWith<Promise<IAttachmentItem>>(
          {
            user: {
              id: userId,
              name: 'Test User',
              email: 'test@example.com',
              isAdmin: null,
            },
          } as unknown as ClsStore,
          async () => {
            return await attachmentService.uploadFromUrl(appUrl + previewUrl);
          }
        );

        const { base: importedBase } = (
          await importBase({
            notify: notify as unknown as INotifyVo,
            spaceId,
          })
        ).data;

        importedBaseId = importedBase.id;

        const tableList = (await getTableList(importedBase.id)).data;
        expect(
          tableList.map(({ name }) => name).sort((a, b) => Number(a > b) - Number(a < b))
        ).toEqual(
          [hostTable.name, foreignTable.name].sort((a, b) => Number(a > b) - Number(a < b))
        );

        const importedHostMeta = tableList.find((tableMeta) => tableMeta.name === hostTable.name)!;
        const importedHost = await getTable(importedBase.id, importedHostMeta.id, {
          includeContent: true,
        });

        const importedFields = importedHost.fields ?? [];
        const importedRollupField = importedFields.find((field) => field.name === 'Status Rollup')!;
        expect(importedRollupField.type).toBe(FieldType.ConditionalRollup);
        expect(importedRollupField.hasError).toBeFalsy();

        const importedLookupField = importedFields.find((field) => field.name === 'Status Lookup')!;
        expect(importedLookupField.isLookup).toBeTruthy();
        expect(importedLookupField.isConditionalLookup).toBeTruthy();
        expect(importedLookupField.hasError).toBeFalsy();
        const lookupOptions =
          typeof importedLookupField.lookupOptions === 'string'
            ? (JSON.parse(importedLookupField.lookupOptions) as {
                sort?: { fieldId: string; order?: SortFunc };
              })
            : (importedLookupField.lookupOptions as
                | { sort?: { fieldId: string; order?: SortFunc } }
                | undefined);
        expect(lookupOptions?.sort?.order).toBe(SortFunc.Asc);

        const importedStatusFilter = importedFields.find((field) => field.name === 'StatusFilter')!;
        const importedRecordTimeoutMs = 30_000;

        const activeRecordMeta = await waitForRecordWithFieldValue(
          importedHostMeta.id,
          importedStatusFilter.id,
          'Active',
          importedRecordTimeoutMs
        );
        const inactiveRecordMeta = await waitForRecordWithFieldValue(
          importedHostMeta.id,
          importedStatusFilter.id,
          'Inactive',
          importedRecordTimeoutMs
        );

        expect(activeRecordMeta).toBeDefined();
        expect(inactiveRecordMeta).toBeDefined();

        const activeRecord = await waitForComputedRecord(
          importedHostMeta.id,
          activeRecordMeta!.id,
          [importedRollupField.id, importedLookupField.id],
          importedRecordTimeoutMs
        );
        const inactiveRecord = await waitForComputedRecord(
          importedHostMeta.id,
          inactiveRecordMeta!.id,
          [importedRollupField.id, importedLookupField.id],
          importedRecordTimeoutMs
        );

        expect(activeRecord.fields?.[importedRollupField.id]).toBe('Alpha');
        expect(inactiveRecord.fields?.[importedRollupField.id]).toBe('Beta');
        expect(activeRecord.fields?.[importedLookupField.id]).toEqual(['Alpha']);
        expect(inactiveRecord.fields?.[importedLookupField.id]).toEqual(['Beta']);
      }
    );
  });

  describe('primary formula import', () => {
    let sourceBaseId: string | undefined;
    let importedBaseId: string | undefined;

    afterEach(async () => {
      if (importedBaseId) {
        await permanentDeleteBase(importedBaseId);
        importedBaseId = undefined;
      }
      if (sourceBaseId) {
        await permanentDeleteBase(sourceBaseId);
        sourceBaseId = undefined;
      }
    });

    it('imports base with primary formula numeric expression using generated columns', async () => {
      const sourceBase = (
        await createBase({
          name: 'primary_formula_source',
          spaceId,
          icon: '🧮',
        })
      ).data;
      sourceBaseId = sourceBase.id;

      const table = await createTable(sourceBase.id, {
        name: 'Primary Formula Table',
        fields: [
          { name: 'Primary Field', type: FieldType.SingleLineText },
          { name: 'Remaining Minutes', type: FieldType.Number },
        ],
      });

      const primaryFieldId = table.fields.find((field) => field.isPrimary)!.id;
      const remainingMinutesId = table.fields.find(
        (field) => field.name === 'Remaining Minutes'
      )!.id;

      await convertField(table.id, primaryFieldId, {
        type: FieldType.Formula,
        options: {
          expression: `({${remainingMinutesId}} * 45) / 60`,
        },
      });

      const awaitExportWithPreview = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );

      const { previewUrl } = await awaitExportWithPreview(async () => {
        await exportBase(sourceBaseId!);
      });

      const attachmentService = getAttachmentService(app);
      const clsService = app.get(ClsService);

      const notify = await clsService.runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await attachmentService.uploadFromUrl(appUrl + previewUrl);
        }
      );

      const { base: importedBase } = (
        await importBase({
          notify: notify as unknown as INotifyVo,
          spaceId,
        })
      ).data;
      importedBaseId = importedBase.id;

      const tableList = (await getTableList(importedBaseId)).data;
      expect(tableList).toHaveLength(1);

      const importedTableMeta = tableList[0];
      const importedTable = await getTable(importedBaseId, importedTableMeta.id, {
        includeContent: true,
      });

      const importedPrimaryField = importedTable.fields?.find((field) => field.isPrimary);
      expect(importedPrimaryField?.type).toBe(FieldType.Formula);

      const importedRemainingField = importedTable.fields?.find(
        (field) => field.name === 'Remaining Minutes'
      );
      expect(importedRemainingField).toBeDefined();

      const primaryOptions =
        typeof importedPrimaryField?.options === 'string'
          ? (JSON.parse(importedPrimaryField.options) as { expression?: string })
          : ((importedPrimaryField?.options as { expression?: string }) ?? {});

      expect(primaryOptions.expression).toBeDefined();
      expect(primaryOptions.expression).toContain(`{${importedRemainingField!.id}}`);
      expect(importedPrimaryField?.hasError).toBeFalsy();

      const prisma = app.get(PrismaService);
      const primaryFieldRaw = await prisma.field.findUniqueOrThrow({
        where: { id: importedPrimaryField!.id },
        select: { meta: true },
      });
      const persistedMeta =
        typeof primaryFieldRaw.meta === 'string'
          ? (JSON.parse(primaryFieldRaw.meta) as { persistedAsGeneratedColumn?: boolean })
          : (primaryFieldRaw.meta ?? {});
      expect(persistedMeta?.persistedAsGeneratedColumn).not.toBe(true);
    });
  });

  describe('canary base import', () => {
    let canarySpaceId: string | undefined;
    let canarySourceBaseId: string | undefined;
    let importedCanaryBaseId: string | undefined;
    let importedCanaryStreamBaseId: string | undefined;

    const createCanarySpace = async (name: string) => {
      const space = await createSpace({ name });
      canarySpaceId = space.data.id;
      // The x_20 fixture carries usrTestUserId_1 in user cells. Caller-controlled user
      // values resolve only inside the destination base/space collaborator scope (T8238),
      // so the fixture member must be a real collaborator of the space that hosts both
      // the source base and the imported base.
      await addSpaceCollaborator(space.data.id, {
        collaborators: [{ principalId: 'usrTestUserId_1', principalType: PrincipalType.User }],
        role: Role.Editor,
      });

      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [canarySpaceId],
        },
      });

      return space.data;
    };

    const uploadExportedBase = async (baseId: string) => {
      const awaitExportWithPreview = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
      const { previewUrl } = await awaitExportWithPreview(async () => {
        await exportBase(baseId);
      });

      return await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await getAttachmentService(app).uploadFromUrl(appUrl + previewUrl);
        }
      );
    };

    const importExportedBaseViaSse = async (baseId: string) => {
      const notify = await uploadExportedBase(baseId);
      const { progressEvents, doneEvent, errorEvent } = await importBaseViaSseStream(
        appUrl,
        cookie,
        canarySpaceId!,
        notify as unknown as INotifyVo
      );

      expect(errorEvent).toBeNull();
      expect(doneEvent).not.toBeNull();
      importedCanaryStreamBaseId = doneEvent!.data.base.id;

      return { progressEvents, result: doneEvent!.data };
    };

    const permanentDeleteCanaryBase = async (baseId: string) => {
      const prisma = app.get(PrismaService);

      if (process.env.V2_COMPUTED_UPDATE_MODE === 'sync') {
        const deadline = Date.now() + 45_000;

        while (Date.now() < deadline) {
          const deferredTasks = await prisma.computedUpdateOutbox.findMany({
            where: { baseId },
            select: { status: true, attempts: true },
          });
          // Allow any pending row (including lock-miss / one-shot retries that
          // bump attempts) and in-flight processing. Delete all pending so a
          // requeued task cannot block permanent delete after the run settled.
          const unexpectedTasks = deferredTasks.filter(
            ({ status }) => status !== 'processing' && status !== 'pending'
          );

          expect(unexpectedTasks).toEqual([]);
          await prisma.computedUpdateOutbox.deleteMany({
            where: { baseId, status: 'pending' },
          });

          const remainingTaskCount = await prisma.computedUpdateOutbox.count({
            where: { baseId },
          });
          if (remainingTaskCount === 0) {
            await permanentDeleteBase(baseId);
            return;
          }
          await sleep(100);
        }

        throw new Error(`Timed out waiting for claimed computed tasks to drain for base ${baseId}`);
      }

      const deadline = Date.now() + 45_000;

      while (Date.now() < deadline) {
        const activeTaskCount = await prisma.computedUpdateOutbox.count({ where: { baseId } });
        if (activeTaskCount === 0) {
          await permanentDeleteBase(baseId);
          return;
        }
        await sleep(100);
      }

      throw new Error(`Timed out waiting for computed tasks to drain for base ${baseId}`);
    };

    afterEach(async () => {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: false,
          spaceIds: [],
        },
      });

      if (importedCanaryStreamBaseId) {
        await permanentDeleteCanaryBase(importedCanaryStreamBaseId);
        importedCanaryStreamBaseId = undefined;
      }
      if (importedCanaryBaseId) {
        await permanentDeleteCanaryBase(importedCanaryBaseId);
        importedCanaryBaseId = undefined;
      }
      if (canarySourceBaseId) {
        await permanentDeleteCanaryBase(canarySourceBaseId);
        canarySourceBaseId = undefined;
      }
      if (canarySpaceId) {
        await permanentDeleteSpace(canarySpaceId);
        canarySpaceId = undefined;
      }
    });

    it('keeps v2 schema integrity clean for computed fields after importing into a canary space', async () => {
      const space = await createSpace({ name: 'canary_import_space' });
      canarySpaceId = space.data.id;

      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [canarySpaceId],
        },
      });

      const sourceBase = (
        await createBase({
          name: 'canary_formula_source',
          spaceId: canarySpaceId,
          icon: '🧪',
        })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const table = await createTable(sourceBase.id, {
        name: 'Formula Table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Minutes', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'Row 1', Minutes: 2 } },
          { fields: { Name: 'Row 2', Minutes: 4 } },
        ],
      });

      const minutesField = table.fields.find((field) => field.name === 'Minutes')!;
      await createField(table.id, {
        name: 'Hours',
        type: FieldType.Formula,
        options: {
          expression: `{${minutesField.id}} / 2`,
        },
      });

      const awaitExportWithPreview = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );

      const { previewUrl } = await awaitExportWithPreview(async () => {
        await exportBase(canarySourceBaseId!);
      });

      const attachmentService = getAttachmentService(app);
      const clsService = app.get(ClsService);

      const notify = await clsService.runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await attachmentService.uploadFromUrl(appUrl + previewUrl);
        }
      );

      const { base: importedBase } = (
        await importBase({
          notify: notify as unknown as INotifyVo,
          spaceId: canarySpaceId,
        })
      ).data;
      const importedBaseId = importedBase.id;
      importedCanaryBaseId = importedBaseId;

      const integrityDecision = await getV2SchemaIntegrityDecision(importedBaseId);
      expect(integrityDecision.data.useV2).toBe(true);

      const integrityV2Service = app.get(IntegrityV2Service);
      const integrityResults: IV2SchemaIntegrityCheckResult[] = [];
      const integrityClsService = app.get<ClsService<IClsStore>>(ClsService);
      await runWithTestUser(integrityClsService, async () => {
        const integrityStream = await integrityV2Service.createBaseCheckStream(importedBaseId, [
          'warn',
          'error',
        ]);
        for await (const result of integrityStream) {
          integrityResults.push(result);
        }
      });

      expect(integrityResults).toEqual([]);

      const importedTableMeta = (await getTableList(importedCanaryBaseId)).data.find(
        (item) => item.name === 'Formula Table'
      )!;
      const importedTable = await getTable(importedCanaryBaseId, importedTableMeta.id, {
        includeContent: true,
      });
      const importedHoursField = importedTable.fields?.find((field) => field.name === 'Hours');
      expect(importedHoursField).toBeDefined();

      expect(
        await waitForRecordWithFieldValue(importedTableMeta.id, importedHoursField!.id, 1)
      ).toBeDefined();
      expect(
        await waitForRecordWithFieldValue(importedTableMeta.id, importedHoursField!.id, 2)
      ).toBeDefined();

      const importedRecords = await getRecords(importedTableMeta.id, {
        fieldKeyType: FieldKeyType.Id,
      });

      expect(
        importedRecords.records.map((record) => record.fields?.[importedHoursField!.id])
      ).toEqual([1, 2]);
    });

    it('preserves saved grid filters on rollups and boolean formulas through SSE export and import', async () => {
      const space = await createCanarySpace('filtered_grid_roundtrip');
      canarySourceBaseId = (await createBase({ name: 'Grids', spaceId: space.id })).data.id;
      const customers = await createTable(canarySourceBaseId, {
        name: 'Customers',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Score', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'Alpha', Score: 2 } },
          { fields: { Name: 'Beta', Score: 21 } },
          { fields: { Name: 'Empty' } },
          { fields: { Name: 'Delta', Score: 3 } },
        ],
      });
      const score = customers.fields[1].id;
      const flag = (
        await createField(customers.id, {
          name: 'Flag',
          type: FieldType.Formula,
          options: { expression: `IF({${score}}, {${score}} > 10, BLANK())` },
        })
      ).data;
      const orders = await createTable(canarySourceBaseId, {
        name: 'Orders',
        fields: [
          { name: 'Order', type: FieldType.SingleLineText },
          { name: 'Amount', type: FieldType.Number },
        ],
        records: [],
      });
      const buyer = (
        await createField(orders.id, {
          name: 'Buyer',
          type: FieldType.Link,
          options: { relationship: Relationship.ManyOne, foreignTableId: customers.id },
        })
      ).data;
      const total = (
        await createField(customers.id, {
          name: 'Total',
          type: FieldType.Rollup,
          options: { expression: 'sum({values})' },
          lookupOptions: {
            foreignTableId: orders.id,
            linkFieldId: (buyer.options as ILinkFieldOptions).symmetricFieldId!,
            lookupFieldId: orders.fields[1].id,
          },
        })
      ).data;
      await createRecords(orders.id, {
        records: [20, 42, 25, 2].map((amount, i) => ({
          fields: {
            [orders.fields[0].id]: `Order ${i}`,
            [orders.fields[1].id]: amount,
            [buyer.id]: { id: customers.records[i].id },
          },
        })),
      });

      const grids = (totalId: string, flagId: string) => {
        const high = { fieldId: totalId, operator: 'isGreater', value: 10 } as const;
        const low = { fieldId: flagId, operator: 'is', value: false } as const;
        return [
          { name: 'Totals', filterSet: [high], names: ['Alpha', 'Beta', 'Empty'] },
          { name: 'False only', filterSet: [low], names: ['Alpha', 'Delta'] },
          { name: 'Both', filterSet: [high, low], names: ['Alpha'] },
        ].map(({ name, filterSet, names }) => ({
          name,
          filter: { conjunction: 'and' as const, filterSet },
          names,
        }));
      };
      const sourceGrids = grids(total.id, flag.id);
      for (const { name, filter } of sourceGrids) {
        await createView(customers.id, { type: ViewType.Grid, name, filter });
      }
      expect(await waitForRecordWithFieldValue(customers.id, total.id, 20)).toBeDefined();
      const { result } = await exportBaseViaSseStream(appUrl, cookie, canarySourceBaseId);
      const response = await fetch(appUrl + result.previewUrl);
      expect(response.ok).toBe(true);
      const archive = Buffer.from(await response.arrayBuffer());
      const zip = await unzipper.Open.buffer(archive);
      const structure = JSON.parse(
        (await zip.files.find(({ path }) => path === 'structure.json')!.buffer()).toString('utf8')
      ) as IBaseJson;
      const saved = structure.tables.find(({ id }) => id === customers.id)!.views;
      for (const { name, filter } of sourceGrids) {
        expect(saved.find((view) => view.name === name)?.filter).toEqual(filter);
      }

      const notify = await runWithTestUser(app.get<ClsService<IClsStore>>(ClsService), () =>
        getAttachmentService(app).uploadFromStream(Readable.from(archive), {
          filename: 'filtered-grids.tea',
          contentType: 'application/zip',
          contentLength: archive.length,
        })
      );
      const { doneEvent, errorEvent } = await importBaseViaSseStream(
        appUrl,
        cookie,
        space.id,
        notify as unknown as INotifyVo
      );
      expect(errorEvent).toBeNull();
      expect(doneEvent).not.toBeNull();
      const { base, tableIdMap, fieldIdMap } = doneEvent!.data;
      importedCanaryStreamBaseId = base.id;
      const tableId = tableIdMap[customers.id];
      const views = await getViews(tableId);
      expect(fieldIdMap[total.id]).not.toBe(total.id);
      expect(fieldIdMap[flag.id]).not.toBe(flag.id);
      const readNames = async (query: { viewId?: string; filter?: IFilter }) => {
        const { records } = await getRecords(tableId, {
          ...query,
          fieldKeyType: FieldKeyType.Name,
        });
        return records.map(({ fields }) => fields.Name).sort();
      };
      expect(await readNames({})).toEqual(['Alpha', 'Beta', 'Delta', 'Empty']);
      for (const { name, filter, names } of grids(fieldIdMap[total.id], fieldIdMap[flag.id])) {
        const view = views.find((candidate) => candidate.name === name)!;
        expect(view.filter).toEqual(filter);
        expect((await getView(tableId, view.id)).filter).toEqual(filter);
        expect(await readNames({ filter })).toEqual(names);
        expect(await readNames({ viewId: view.id })).toEqual(names);
      }
    });

    it('exports through v2 SSE and imports through the normal v2 endpoint with broad parity', async () => {
      const space = await createCanarySpace('canary_export_stream_normal_import_space');
      const sourceBase = (
        await createBase({
          name: 'canary_export_stream_source',
          spaceId: space.id,
          icon: '📦',
        })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const projectsTable = await createTable(sourceBase.id, {
        name: 'Roundtrip Projects',
        records: [],
      });
      const tasksTable = await createTable(sourceBase.id, {
        name: 'Roundtrip Tasks',
        records: [],
      });
      const projectNameField = projectsTable.fields.find(({ isPrimary }) => isPrimary)!;
      const budgetField = (
        await createField(projectsTable.id, {
          name: 'Budget',
          type: FieldType.Number,
        })
      ).data;
      const doubledBudgetField = (
        await createField(projectsTable.id, {
          name: 'Double Budget',
          type: FieldType.Formula,
          options: { expression: `{${budgetField.id}} * 2` },
        })
      ).data;
      const projectLinkField = (
        await createField(tasksTable.id, {
          name: 'Project',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: projectsTable.id,
          },
        })
      ).data;
      const attachmentField = (
        await createField(projectsTable.id, {
          name: 'Roundtrip attachment',
          type: FieldType.Attachment,
        })
      ).data;
      const notesField = (
        await createField(projectsTable.id, {
          name: 'Roundtrip notes',
          type: FieldType.LongText,
        })
      ).data;
      const projectNotes = 'line one, "quoted"\n第二行';
      const attachmentContent = Buffer.from('synthetic attachment, "quoted"\n第二行\n');
      const projectName = 'Apollo, "quoted"';

      const projectRecord = (
        await createRecords(projectsTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [projectNameField.id]: projectName,
                [budgetField.id]: 21,
                [notesField.id]: projectNotes,
              },
            },
          ],
        })
      ).records[0];
      await uploadAttachment(
        projectsTable.id,
        projectRecord.id,
        attachmentField.id,
        attachmentContent,
        { filename: 'roundtrip-fixture.txt' }
      );
      await createRecords(tasksTable.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [projectLinkField.id]: [{ id: projectRecord.id }] } }],
      });

      const folderNode = await createBaseNode(sourceBase.id, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'Roundtrip Folder',
      }).then((res) => res.data);
      const sourceNodeTree = await getBaseNodeTree(sourceBase.id).then((res) => res.data);
      const tasksNode = sourceNodeTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Table && node.resourceId === tasksTable.id
      );
      expect(tasksNode).toBeDefined();
      await moveBaseNode(sourceBase.id, tasksNode!.id, { parentId: folderNode.id });
      await createDashboard(sourceBase.id, { name: 'Roundtrip Dashboard' });

      const { result: exported, progressEvents: exportProgress } = await exportBaseViaSseStream(
        appUrl,
        cookie,
        sourceBase.id
      );
      expect(exported.previewUrl).toBeTruthy();
      expect(exportProgress.map(({ phase }) => phase)).toEqual(
        expect.arrayContaining([
          'preparing',
          'exporting_archive',
          'exporting_structure',
          'exporting_table_data',
          'table_data_started',
          'table_data_progress',
          'table_data_done',
          'uploading_archive',
          'generating_download_url',
          'done',
        ])
      );

      const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => await getAttachmentService(app).uploadFromUrl(appUrl + exported.previewUrl)
      );
      const imported = await importBase({
        notify: notify as unknown as INotifyVo,
        spaceId: space.id,
      });
      expect(imported.headers['x-teable-v2']).toBe('true');
      importedCanaryBaseId = imported.data.base.id;

      const integrityDecision = await getV2SchemaIntegrityDecision(importedCanaryBaseId);
      expect(integrityDecision.data.useV2).toBe(true);

      const importedTables = await getTableList(importedCanaryBaseId).then((res) => res.data);
      expect(
        importedTables.map(({ name }) => name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual(
        [projectsTable.name, tasksTable.name].sort((a, b) => Number(a > b) - Number(a < b))
      );
      const importedProjects = importedTables.find(({ name }) => name === projectsTable.name)!;
      const importedTasks = importedTables.find(({ name }) => name === tasksTable.name)!;
      const importedProjectFields = (await getFields(importedProjects.id)).data;
      const importedDoubledBudget = importedProjectFields.find(
        ({ name }) => name === doubledBudgetField.name
      )!;
      const importedProjectRecord = await waitForRecordWithFieldValue(
        importedProjects.id,
        importedDoubledBudget.id,
        42
      );
      const importedPrimaryField = importedProjectFields.find(({ isPrimary }) => isPrimary)!;
      expect(importedProjectRecord?.fields[importedPrimaryField.id]).toBe(projectName);
      const importedNotes = importedProjectFields.find(({ name }) => name === notesField.name)!;
      expect(importedProjectRecord?.fields[importedNotes.id]).toBe(projectNotes);
      const importedAttachmentField = importedProjectFields.find(
        ({ name }) => name === attachmentField.name
      )!;
      const importedAttachment = attachmentCellValueSchema.parse(
        importedProjectRecord?.fields[importedAttachmentField.id]
      )[0]!;
      expect(importedAttachment.name).toBe('roundtrip-fixture.txt');
      expect(importedAttachment.presignedUrl).toEqual(expect.any(String));
      const attachmentResponse = await fetch(new URL(importedAttachment.presignedUrl!, appUrl), {
        headers: { Cookie: cookie },
      });
      expect(attachmentResponse.ok).toBe(true);
      expect(await attachmentResponse.text()).toBe(attachmentContent.toString('utf8'));
      const importedTaskRecords = await getRecords(importedTasks.id, {
        fieldKeyType: FieldKeyType.Name,
      });
      expect(importedTaskRecords.records[0].fields?.[projectLinkField.name]).toMatchObject([
        { id: importedProjectRecord!.id },
      ]);

      const importedNodeTree = await getBaseNodeTree(importedCanaryBaseId).then((res) => res.data);
      const importedFolder = importedNodeTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Folder &&
          node.resourceMeta?.name === folderNode.resourceMeta?.name
      );
      const importedTasksNode = importedNodeTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Table && node.resourceId === importedTasks.id
      );
      expect(importedFolder).toBeDefined();
      expect(importedTasksNode?.parentId).toBe(importedFolder!.id);
      expect((await getDashboardList(importedCanaryBaseId)).data.map(({ name }) => name)).toContain(
        'Roundtrip Dashboard'
      );
    });

    it('imports a canary base through SSE stream with table and row progress', async () => {
      const space = await createSpace({ name: 'canary_stream_import_space' });
      canarySpaceId = space.data.id;

      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [canarySpaceId],
        },
      });

      const sourceBase = (
        await createBase({
          name: 'canary_stream_source',
          spaceId: canarySpaceId,
          icon: '🔄',
        })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const sourceTable = await createTable(sourceBase.id, {
        name: 'Canary Stream Rows',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Tags',
            type: FieldType.MultipleSelect,
            options: {
              choices: [
                { id: 'choRap', name: 'rap', color: Colors.Cyan },
                { id: 'choRock', name: 'rock', color: Colors.Blue },
              ],
            },
          },
          { name: 'Minutes', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'Alpha', Tags: ['rap', 'rock'], Minutes: 2 } },
          { fields: { Name: 'Beta', Tags: ['rock'], Minutes: 4 } },
        ],
      });

      const minutesField = sourceTable.fields.find((field) => field.name === 'Minutes')!;
      await createField(sourceTable.id, {
        name: 'Hours',
        type: FieldType.Formula,
        options: {
          expression: `{${minutesField.id}} / 2`,
        },
      });

      const folderNode = await createBaseNode(sourceBase.id, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'Imported Folder',
      }).then((res) => res.data);
      const sourceNodeTree = await getBaseNodeTree(sourceBase.id).then((res) => res.data);
      const sourceTableNode = sourceNodeTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Table && node.resourceId === sourceTable.id
      );
      expect(sourceTableNode).toBeDefined();
      await moveBaseNode(sourceBase.id, sourceTableNode!.id, { parentId: folderNode.id });

      const awaitExportWithPreview = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
      const { previewUrl } = await awaitExportWithPreview(async () => {
        await exportBase(canarySourceBaseId!);
      });

      const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await getAttachmentService(app).uploadFromUrl(appUrl + previewUrl);
        }
      );

      const { progressEvents, doneEvent, errorEvent } = await importBaseViaSseStream(
        appUrl,
        cookie,
        canarySpaceId,
        notify as unknown as INotifyVo
      );

      expect(errorEvent).toBeNull();
      expect(doneEvent).not.toBeNull();

      const result = doneEvent!.data;
      importedCanaryStreamBaseId = result.base.id;
      expect(result.base.spaceId).toBe(canarySpaceId);

      const integrityDecision = await getV2SchemaIntegrityDecision(importedCanaryStreamBaseId);
      expect(integrityDecision.data.useV2).toBe(true);

      const phases = progressEvents.map((event) => event.phase);
      expect(phases).toContain('table_structure_started');
      expect(phases).toContain('table_structure_validating');
      expect(phases).toContain('table_structure_committing');
      expect(phases).toContain('table_structure_done');
      expect(phases).toContain('restoring_base_nodes');
      expect(phases).toContain('table_data_progress');
      expect(phases).toContain('table_data_done');
      expect(phases).not.toContain('computed_backfill');
      expect(phases).not.toContain('computed_backfill_failed');

      const tableStructureDone = progressEvents.find(
        (event) =>
          event.phase === 'table_structure_done' && event.tableName === 'Canary Stream Rows'
      );
      expect(tableStructureDone).toMatchObject({
        tableIndex: 1,
        totalTables: 1,
      });

      const tableDataDone = progressEvents.find(
        (event) => event.phase === 'table_data_done' && event.tableName === 'Canary Stream Rows'
      );
      expect(tableDataDone).toMatchObject({
        processedRows: 2,
      });

      const tableDataProgress = progressEvents.find(
        (event) => event.phase === 'table_data_progress' && event.tableName === 'Canary Stream Rows'
      );
      expect(tableDataProgress).toMatchObject({
        processedRows: 2,
        batchProcessedRows: 2,
        currentBatch: 1,
      });

      const tables = (await getTableList(importedCanaryStreamBaseId)).data;
      expect(tables).toHaveLength(1);
      const importedTableMeta = tables[0];
      expect(importedTableMeta.name).toBe('Canary Stream Rows');

      const importedNodeTree = await getBaseNodeTree(importedCanaryStreamBaseId).then(
        (res) => res.data
      );
      const importedFolderNode = importedNodeTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Folder &&
          node.resourceMeta?.name === folderNode.resourceMeta?.name
      );
      expect(importedFolderNode).toBeDefined();
      const importedTableNode = importedNodeTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Table &&
          node.resourceId === importedTableMeta.id
      );
      expect(importedTableNode?.parentId).toBe(importedFolderNode!.id);

      const importedTable = await getTable(importedCanaryStreamBaseId, importedTableMeta.id, {
        includeContent: true,
      });
      const importedHoursField = importedTable.fields?.find((field) => field.name === 'Hours');
      expect(importedHoursField?.type).toBe(FieldType.Formula);

      let importedRecords = await getRecords(importedTableMeta.id, {
        fieldKeyType: FieldKeyType.Name,
      });
      expect(importedRecords.records).toHaveLength(2);

      const alpha = importedRecords.records.find((record) => record.fields?.Name === 'Alpha');
      const beta = importedRecords.records.find((record) => record.fields?.Name === 'Beta');
      expect(alpha?.fields?.Tags).toEqual(['rap', 'rock']);
      expect(beta?.fields?.Tags).toEqual(['rock']);
      const alphaWithComputed = await waitForRecordWithFieldValue(
        importedTableMeta.id,
        importedHoursField!.id,
        1
      );
      importedRecords = await getRecords(importedTableMeta.id, {
        fieldKeyType: FieldKeyType.Name,
      });
      const betaWithComputed = importedRecords.records.find(
        (record) => record.fields?.Name === 'Beta'
      );
      expect(alphaWithComputed?.fields?.[importedHoursField!.id]).toBe(1);
      expect(betaWithComputed?.fields?.Hours).toBe(2);
    });

    it('does not invoke legacy computed backfill during canary SSE import', async () => {
      const space = await createSpace({ name: 'canary_stream_no_legacy_backfill_space' });
      canarySpaceId = space.data.id;

      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [canarySpaceId],
        },
      });

      const sourceBase = (
        await createBase({
          name: 'canary_no_legacy_backfill_source',
          spaceId: canarySpaceId,
        })
      ).data;
      canarySourceBaseId = sourceBase.id;

      await createTable(sourceBase.id, {
        name: 'No Legacy Backfill Rows',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Alpha' } }],
      });

      const awaitExportWithPreview = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
      const { previewUrl } = await awaitExportWithPreview(async () => {
        await exportBase(canarySourceBaseId!);
      });

      const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await getAttachmentService(app).uploadFromUrl(appUrl + previewUrl);
        }
      );

      const { progressEvents, doneEvent, errorEvent } = await importBaseViaSseStream(
        appUrl,
        cookie,
        canarySpaceId,
        notify as unknown as INotifyVo
      );

      expect(errorEvent).toBeNull();
      expect(doneEvent).not.toBeNull();
      importedCanaryStreamBaseId = doneEvent!.data.base.id;

      expect(progressEvents.map((event) => event.phase)).not.toContain('computed_backfill');
      expect(progressEvents.map((event) => event.phase)).not.toContain('computed_backfill_failed');
    });

    it('imports table views, dashboards, panels and plugin views through canary SSE', async () => {
      const space = await createCanarySpace('canary_full_import_space');
      const sourceBase = (
        await createBase({
          name: 'canary_full_source',
          spaceId: space.id,
          icon: '😄',
        })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const mainTable = await createTable(sourceBase.id, {
        name: 'canary_record_query_x_20',
        fields: x_20.fields,
        records: x_20.records,
      });
      const x20Link = x_20_link(mainTable);
      const subTable = await createTable(sourceBase.id, {
        name: 'canary_lookup_filter_x_20',
        fields: x20Link.fields,
        records: x20Link.records,
      });

      const lookupFields = x_20_link_from_lookups(mainTable, subTable.fields[2].id).fields;
      for (const field of lookupFields) {
        await createField(subTable.id, field);
      }

      const dashboard = (await createDashboard(sourceBase.id, { name: 'dashboard' })).data;
      await installPlugin(sourceBase.id, dashboard.id, {
        name: 'dashboard plugin',
        pluginId: 'plgchart',
      });

      const sourcePluginViews = await Promise.all([
        installViewPlugin(mainTable.id, { name: 'sheetView1', pluginId: 'plgsheetform' }),
        installViewPlugin(mainTable.id, { name: 'sheetView2', pluginId: 'plgsheetform' }),
      ]).then((responses) => responses.map(({ data }) => data));

      const panel = (await createPluginPanel(mainTable.id, { name: 'panel1' })).data;
      await installPluginPanel(mainTable.id, panel.id, {
        name: 'panel plugin',
        pluginId: 'plgchart',
      });

      const { result } = await importExportedBaseViaSse(sourceBase.id);
      const importedBaseId = result.base.id;

      const tableList = (await getTableList(importedBaseId)).data;
      expect(
        tableList.map((table) => table.name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual([mainTable.name, subTable.name].sort((a, b) => Number(a > b) - Number(a < b)));

      const importedMainTable = tableList.find((table) => table.name === mainTable.name)!;
      const importedFields = (await getFields(importedMainTable.id)).data;
      expect(importedFields.length).toBe((await getFields(mainTable.id)).data.length);

      const importedViews = (await getViewList(importedMainTable.id)).data;
      const importedPluginViews = importedViews.filter((view) => view.type === ViewType.Plugin);
      expect(
        importedPluginViews.map((view) => view.name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual(['sheetView1', 'sheetView2'].sort((a, b) => Number(a > b) - Number(a < b)));
      for (const sourceView of sourcePluginViews) {
        const importedView = importedPluginViews.find(({ name }) => name === sourceView.name)!;
        const importedInstall = (await getViewInstallPlugin(importedMainTable.id, importedView.id))
          .data;
        expect(importedInstall).toMatchObject({
          baseId: importedBaseId,
          pluginId: sourceView.pluginId,
        });
        expect(importedInstall.pluginInstallId).toBe(
          (importedView.options as IPluginViewOptions).pluginInstallId
        );
        expect(importedInstall.pluginInstallId).not.toBe(sourceView.pluginInstallId);
      }

      const importedDashboards = (await getDashboardList(importedBaseId)).data;
      expect(importedDashboards.map((item) => item.name)).toEqual(['dashboard']);

      const importedPanels = (await listPluginPanels(importedMainTable.id)).data;
      expect(importedPanels.map((item) => item.name)).toEqual(['panel1']);
    });

    it('converts errored lookup and rollup fields to text through canary SSE', async () => {
      const space = await createCanarySpace('canary_errored_computed_space');
      const sourceBase = (
        await createBase({
          name: 'canary_errored_computed_source',
          spaceId: space.id,
        })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const hostTable = await createTable(sourceBase.id, {
        name: 'Canary_Errored_Host',
        fields: x_20.fields,
        records: x_20.records,
      });
      const x20Link = x_20_link(hostTable);
      const lookupTable = await createTable(sourceBase.id, {
        name: 'Canary_Errored_Lookup',
        fields: x20Link.fields,
        records: x20Link.records,
      });

      const linkField = (await getFields(lookupTable.id)).data.find(
        (field) => field.type === FieldType.Link
      )!;
      const hostNumberField = (await getFields(hostTable.id)).data.find(
        (field) => field.type === FieldType.Number
      )!;

      const lookupField = (
        await createField(lookupTable.id, {
          name: 'Errored Lookup',
          type: hostNumberField.type,
          isLookup: true,
          lookupOptions: {
            foreignTableId: hostTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: hostNumberField.id,
          },
        })
      ).data;
      const rollupField = (
        await createField(lookupTable.id, {
          name: 'Errored Rollup',
          type: FieldType.Rollup,
          options: {
            expression: 'count({values})',
          },
          lookupOptions: {
            foreignTableId: hostTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: hostNumberField.id,
          },
        })
      ).data;

      await deleteField(hostTable.id, hostNumberField.id);
      expect(await waitForFieldHasError(lookupTable.id, lookupField.id)).toBeDefined();
      expect(await waitForFieldHasError(lookupTable.id, rollupField.id)).toBeDefined();

      const { result } = await importExportedBaseViaSse(sourceBase.id);
      const importedTables = (await getTableList(result.base.id)).data;
      const importedLookupTable = importedTables.find((table) => table.name === lookupTable.name)!;
      const importedFields = (await getFields(importedLookupTable.id)).data;

      const importedLookupField = importedFields.find((field) => field.name === 'Errored Lookup')!;
      expect(importedLookupField.type).toBe(FieldType.SingleLineText);
      expect(importedLookupField.isLookup).toBeFalsy();
      expect(importedLookupField.hasError).toBeFalsy();

      const importedRollupField = importedFields.find((field) => field.name === 'Errored Rollup')!;
      expect(importedRollupField.type).toBe(FieldType.SingleLineText);
      expect(importedRollupField.isLookup).toBeFalsy();
      expect(importedRollupField.hasError).toBeFalsy();
    });

    it('imports conditional rollup and conditional lookup through canary SSE', async () => {
      const space = await createCanarySpace('canary_conditional_rollup_space');
      const sourceBase = (
        await createBase({ name: 'canary_conditional_rollup_source', spaceId: space.id })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const foreignTable = await createTable(sourceBase.id, {
        name: 'Canary_CR_Foreign',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Status', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Title: 'Alpha', Status: 'Active' } },
          { fields: { Title: 'Beta', Status: 'Inactive' } },
        ],
      });
      const hostTable = await createTable(sourceBase.id, {
        name: 'Canary_CR_Host',
        fields: [{ name: 'StatusFilter', type: FieldType.SingleLineText }],
        records: [{ fields: { StatusFilter: 'Active' } }, { fields: { StatusFilter: 'Inactive' } }],
      });

      const titleFieldId = foreignTable.fields.find((field) => field.name === 'Title')!.id;
      const statusFieldId = foreignTable.fields.find((field) => field.name === 'Status')!.id;
      const statusFilterFieldId = hostTable.fields.find(
        (field) => field.name === 'StatusFilter'
      )!.id;
      const statusMatchFilter: IFilter = {
        conjunction: 'and',
        filterSet: [
          {
            fieldId: statusFieldId,
            operator: 'is',
            value: { type: 'field', fieldId: statusFilterFieldId },
          },
        ],
      };

      await createField(hostTable.id, {
        name: 'Status Rollup',
        type: FieldType.ConditionalRollup,
        options: {
          foreignTableId: foreignTable.id,
          lookupFieldId: titleFieldId,
          expression: 'array_join({values})',
          filter: statusMatchFilter,
        } as IConditionalRollupFieldOptions,
      });
      await createField(hostTable.id, {
        name: 'Status Lookup',
        type: FieldType.SingleLineText,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: foreignTable.id,
          lookupFieldId: titleFieldId,
          filter: statusMatchFilter,
          sort: { fieldId: titleFieldId, order: SortFunc.Asc },
          limit: 1,
        },
      });

      const { result } = await importExportedBaseViaSse(sourceBase.id);
      const importedTables = (await getTableList(result.base.id)).data;
      const importedHost = importedTables.find((table) => table.name === hostTable.name)!;
      const importedFields = (await getFields(importedHost.id)).data;
      const importedRollupField = importedFields.find((field) => field.name === 'Status Rollup')!;
      const importedLookupField = importedFields.find((field) => field.name === 'Status Lookup')!;
      expect(importedRollupField.type).toBe(FieldType.ConditionalRollup);
      expect(importedLookupField.isConditionalLookup).toBeTruthy();

      const importedStatusFilter = importedFields.find((field) => field.name === 'StatusFilter')!;
      const activeRecordMeta = await waitForRecordWithFieldValue(
        importedHost.id,
        importedStatusFilter.id,
        'Active'
      );
      const activeRecord = await waitForComputedRecord(importedHost.id, activeRecordMeta!.id, [
        importedRollupField.id,
        importedLookupField.id,
      ]);
      expect(activeRecord.fields?.[importedRollupField.id]).toBe('Alpha');
      expect(activeRecord.fields?.[importedLookupField.id]).toEqual(['Alpha']);
    });

    it('imports primary formula fields through canary SSE', async () => {
      const space = await createCanarySpace('canary_primary_formula_space');
      const sourceBase = (
        await createBase({ name: 'canary_primary_formula_source', spaceId: space.id })
      ).data;
      canarySourceBaseId = sourceBase.id;

      const table = await createTable(sourceBase.id, {
        name: 'Canary Primary Formula Table',
        fields: [
          { name: 'Primary Field', type: FieldType.SingleLineText },
          { name: 'Remaining Minutes', type: FieldType.Number },
        ],
      });
      const primaryFieldId = table.fields.find((field) => field.isPrimary)!.id;
      const remainingMinutesId = table.fields.find(
        (field) => field.name === 'Remaining Minutes'
      )!.id;
      await convertField(table.id, primaryFieldId, {
        type: FieldType.Formula,
        options: {
          expression: `({${remainingMinutesId}} * 45) / 60`,
        },
      });

      const { result } = await importExportedBaseViaSse(sourceBase.id);
      const tableList = (await getTableList(result.base.id)).data;
      expect(tableList).toHaveLength(1);

      const importedTable = await getTable(result.base.id, tableList[0].id, {
        includeContent: true,
      });
      const importedPrimaryField = importedTable.fields?.find((field) => field.isPrimary);
      const importedRemainingField = importedTable.fields?.find(
        (field) => field.name === 'Remaining Minutes'
      );
      expect(importedPrimaryField?.type).toBe(FieldType.Formula);
      expect(importedRemainingField).toBeDefined();

      const primaryOptions =
        typeof importedPrimaryField?.options === 'string'
          ? (JSON.parse(importedPrimaryField.options) as { expression?: string })
          : ((importedPrimaryField?.options as { expression?: string }) ?? {});
      expect(primaryOptions.expression).toContain(`{${importedRemainingField!.id}}`);
      expect(importedPrimaryField?.hasError).toBeFalsy();

      const prisma = app.get(PrismaService);
      const primaryFieldRaw = await prisma.field.findUniqueOrThrow({
        where: { id: importedPrimaryField!.id },
        select: { meta: true },
      });
      const persistedMeta =
        typeof primaryFieldRaw.meta === 'string'
          ? (JSON.parse(primaryFieldRaw.meta) as { persistedAsGeneratedColumn?: boolean })
          : (primaryFieldRaw.meta ?? {});
      expect(persistedMeta?.persistedAsGeneratedColumn).not.toBe(true);
    });

    it('imports multiple link fields targeting the same table through canary SSE', async () => {
      const space = await createCanarySpace('canary_multi_link_space');
      const sourceBase = (await createBase({ name: 'canary_multi_link_source', spaceId: space.id }))
        .data;
      canarySourceBaseId = sourceBase.id;

      const foreignTable = await createTable(sourceBase.id, {
        name: 'CanarySharedTarget',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Score', type: FieldType.Number },
        ],
        records: [
          { fields: { Title: 'Target A', Score: 1.5 } },
          { fields: { Title: 'Target B', Score: 2.5 } },
        ],
      });
      const hostTable = await createTable(sourceBase.id, {
        name: 'CanaryMultiLinkHost',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Host 1' } }],
      });

      const link1Field = (
        await createField(hostTable.id, {
          name: 'Link1',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreignTable.id,
          },
        })
      ).data;
      const link2Field = (
        await createField(hostTable.id, {
          name: 'Link2',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreignTable.id,
          },
        })
      ).data;
      await createField(hostTable.id, {
        name: 'Link3',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: foreignTable.id,
        },
      });
      const scoreLookup = {
        foreignTableId: foreignTable.id,
        linkFieldId: link1Field.id,
        lookupFieldId: foreignTable.fields.find((field) => field.name === 'Score')!.id,
      };
      await createField(hostTable.id, {
        name: 'Target Scores',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: scoreLookup,
      });
      await createField(hostTable.id, {
        name: 'Filtered Scores',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: {
          ...scoreLookup,
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: foreignTable.fields[0].id, operator: 'is', value: 'Target B' }],
          },
        },
      });
      const literal = `prefix-${foreignTable.id}`;
      await axios.post('/v2/tables/createField', {
        baseId: sourceBase.id,
        tableId: hostTable.id,
        field: {
          name: 'Highest Score',
          type: 'lookup',
          options: {
            ...scoreLookup,
            filter: {
              conjunction: 'and',
              filterSet: [
                { fieldId: foreignTable.fields[0].id, operator: 'isNot', value: literal },
              ],
            },
            sort: { fieldId: scoreLookup.lookupFieldId, order: 'desc' },
            limit: 1,
          },
        },
      });

      await updateRecord(hostTable.id, hostTable.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: {
          fields: {
            [link1Field.id]: [
              { id: foreignTable.records[0].id },
              { id: foreignTable.records[1].id },
            ],
            [link2Field.id]: [{ id: foreignTable.records[1].id }],
          },
        },
      });
      await createRecords(hostTable.id, {
        fieldKeyType: FieldKeyType.Id,
        records: Array.from({ length: 125 }, (_, index) => ({
          fields: {
            Name: `Batch Host ${index + 1}`,
            [link1Field.id]: [{ id: foreignTable.records[index % 2].id }],
            [link2Field.id]: [{ id: foreignTable.records[(index + 1) % 2].id }],
          },
        })),
      });

      const { progressEvents, result } = await importExportedBaseViaSse(sourceBase.id);
      const junctionTableDataProgress = progressEvents.filter(
        (event) => event.phase.startsWith('table_data_') && event.tableName?.includes('junction_')
      );
      const linkFieldProgressEvents = progressEvents.filter(
        (event) => event.phase === 'link_fields_progress'
      );
      expect(junctionTableDataProgress).toHaveLength(0);
      expect(progressEvents.map((event) => event.phase)).not.toContain('restoring_link_relations');
      expect(linkFieldProgressEvents.length).toBeGreaterThan(0);
      expect(new Set(linkFieldProgressEvents.map((event) => event.tableId))).toEqual(
        new Set(['__link_fields__'])
      );
      expect(linkFieldProgressEvents.at(-1)?.totalRows).toBeGreaterThan(0);
      expect(linkFieldProgressEvents.at(-1)?.processedRows).toBe(
        linkFieldProgressEvents.at(-1)?.totalRows
      );

      const tableList = (await getTableList(result.base.id)).data;
      expect(tableList.length).toBe(2);

      const importedHostMeta = tableList.find((table) => table.name === hostTable.name)!;
      const importedForeignMeta = tableList.find((table) => table.name === foreignTable.name)!;
      const importedHostFields = (await getFields(importedHostMeta.id)).data;
      const importedForeignFields = (await getFields(importedForeignMeta.id)).data;
      const importedTargetScoresField = importedHostFields.find(
        (field) => field.name === 'Target Scores'
      )!;
      const filteredScores = importedHostFields.find((field) => field.name === 'Filtered Scores')!;
      expect(filteredScores.hasError).toBeFalsy();
      const highestScore = importedHostFields.find((field) => field.name === 'Highest Score')!;
      expect(highestScore.hasError).toBeFalsy();
      expect(fieldVoSchema.parse(highestScore).lookupOptions).toMatchObject({
        filter: { filterSet: [{ value: literal }] },
        sort: {
          fieldId: importedForeignFields.find((field) => field.name === 'Score')!.id,
          order: 'desc',
        },
        limit: 1,
      });
      expect(filteredScores.lookupOptions).toMatchObject({
        filter: {
          filterSet: [
            {
              fieldId: importedForeignFields.find((field) => field.name === 'Title')!.id,
              operator: 'is',
              value: 'Target B',
            },
          ],
        },
      });

      expect(importedHostFields.filter((field) => field.type === FieldType.Link).length).toBe(3);
      const foreignDbFieldNames = importedForeignFields
        .filter((field) => field.type === FieldType.Link)
        .map((field) => field.dbFieldName);
      expect(new Set(foreignDbFieldNames).size).toBe(3);

      const importedRecords = await getRecords(importedHostMeta.id, {
        fieldKeyType: FieldKeyType.Name,
        take: 200,
      });
      const importedHostRecord = importedRecords.records.find(
        (record) => record.fields?.Name === 'Host 1'
      );
      const importedBatchHostRecord = importedRecords.records.find(
        (record) => record.fields?.Name === 'Batch Host 125'
      );
      expect(importedRecords.records.length).toBe(126);
      expect(importedHostRecord?.fields?.Link1).toMatchObject([
        { title: 'Target A' },
        { title: 'Target B' },
      ]);
      expect(importedHostRecord?.fields?.Link2).toMatchObject([{ title: 'Target B' }]);
      const computedHostRecord = await waitForComputedRecord(
        importedHostMeta.id,
        importedHostRecord!.id,
        [importedTargetScoresField.id, filteredScores.id, highestScore.id]
      );
      expect(computedHostRecord.fields?.[importedTargetScoresField.id]).toEqual([1.5, 2.5]);
      expect(computedHostRecord.fields?.[filteredScores.id]).toEqual([2.5]);
      expect(computedHostRecord.fields?.[highestScore.id]).toEqual([2.5]);
      expect(importedBatchHostRecord?.fields?.Link1).toMatchObject([{ title: 'Target A' }]);
      expect(importedBatchHostRecord?.fields?.Link2).toMatchObject([{ title: 'Target B' }]);
    }, 30_000);
  });

  describe('export and import the base with nodes [Folder, Table, Dashboard]', () => {
    let nodeBaseId: string | undefined;
    let importedNodeBaseId: string | undefined;
    let awaitNodeExport: <T>(fn: () => Promise<T>) => Promise<{ previewUrl: string }>;

    beforeAll(async () => {
      awaitNodeExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
    });

    afterAll(async () => {
      if (importedNodeBaseId) {
        await permanentDeleteBase(importedNodeBaseId);
      }
      if (nodeBaseId) {
        await permanentDeleteBase(nodeBaseId);
      }
    });

    it('should export and import base with node hierarchy correctly', async () => {
      // 1. Create source base with node hierarchy
      const sourceBase = await createBase({
        name: 'node_hierarchy_source',
        spaceId,
        icon: '📁',
      }).then((res) => res.data);
      nodeBaseId = sourceBase.id;

      // Create folders using createBaseNode
      const folder1Node = await createBaseNode(nodeBaseId, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'Folder 1',
      }).then((res) => res.data);
      const folder2Node = await createBaseNode(nodeBaseId, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'Folder 2',
      }).then((res) => res.data);

      // Create tables using createBaseNode
      const table1Node = await createBaseNode(nodeBaseId, {
        resourceType: BaseNodeResourceType.Table,
        name: 'Table 1',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        views: [{ name: 'Grid view', type: ViewType.Grid }],
      }).then((res) => res.data);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const table2Node = await createBaseNode(nodeBaseId, {
        resourceType: BaseNodeResourceType.Table,
        name: 'Table 2',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        views: [{ name: 'Grid view', type: ViewType.Grid }],
      }).then((res) => res.data);

      // Create dashboards using createBaseNode
      const dashboard1Node = await createBaseNode(nodeBaseId, {
        resourceType: BaseNodeResourceType.Dashboard,
        name: 'Dashboard 1',
      }).then((res) => res.data);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const dashboard2Node = await createBaseNode(nodeBaseId, {
        resourceType: BaseNodeResourceType.Dashboard,
        name: 'Dashboard 2',
      }).then((res) => res.data);

      // Move table1 into folder1 and dashboard1 into folder2
      await moveBaseNode(nodeBaseId, table1Node.id, { parentId: folder1Node.id });
      await moveBaseNode(nodeBaseId, dashboard1Node.id, { parentId: folder2Node.id });

      // Get updated node tree
      const updatedSourceNodeTree = await getBaseNodeTree(nodeBaseId).then((res) => res.data);
      const updatedSourceNodes = updatedSourceNodeTree.nodes;

      // 2. Export the base
      const { previewUrl } = await awaitNodeExport(async () => {
        await exportBase(nodeBaseId!);
      });

      // 3. Import the base
      const attachmentService = getAttachmentService(app);
      const clsService = app.get(ClsService);

      const notify = await clsService.runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await attachmentService.uploadFromUrl(appUrl + previewUrl);
        }
      );

      // The pre-import preview reads the same uploaded file; the import below
      // must still work on it afterwards.
      const preview = (await previewImportBase({ notify: notify as unknown as INotifyVo, spaceId }))
        .data;
      expect(preview.name).toBe('node_hierarchy_source');
      expect([...preview.groups].sort((a, b) => a.type.localeCompare(b.type))).toEqual([
        { type: BaseNodeResourceType.Dashboard, count: 2 },
        { type: BaseNodeResourceType.Folder, count: 2 },
        { type: BaseNodeResourceType.Table, count: 2 },
      ]);
      // The tree mirrors the source hierarchy: Table 1 in Folder 1, Dashboard 1 in Folder 2.
      const previewNodeByName = Object.fromEntries(preview.nodes.map((node) => [node.name, node]));
      expect(preview.nodes).toHaveLength(6);
      expect(previewNodeByName['Table 1'].parentId).toBe(previewNodeByName['Folder 1'].id);
      expect(previewNodeByName['Dashboard 1'].parentId).toBe(previewNodeByName['Folder 2'].id);
      for (const name of ['Folder 1', 'Folder 2', 'Table 2', 'Dashboard 2']) {
        expect(previewNodeByName[name].parentId).toBeNull();
      }

      const { base: importedBase } = (
        await importBase({
          notify: notify as unknown as INotifyVo,
          spaceId,
        })
      ).data;

      importedNodeBaseId = importedBase.id;

      // 4. Verify imported node tree
      const importedNodeTree = await getBaseNodeTree(importedNodeBaseId).then((res) => res.data);
      const importedNodes = importedNodeTree.nodes;

      // Verify same number of nodes
      expect(importedNodes.length).toBe(updatedSourceNodes.length);

      // Verify resource types distribution
      const sourceResourceTypes = updatedSourceNodes
        .map((n) => n.resourceType)
        .sort((a, b) => Number(a > b) - Number(a < b))
        .join(',');
      const importedResourceTypes = importedNodes
        .map((n) => n.resourceType)
        .sort((a, b) => Number(a > b) - Number(a < b))
        .join(',');
      expect(importedResourceTypes).toBe(sourceResourceTypes);

      // Verify folder count
      const sourceFolders = updatedSourceNodes.filter(
        (n) => n.resourceType === BaseNodeResourceType.Folder
      );
      const importedFolders = importedNodes.filter(
        (n) => n.resourceType === BaseNodeResourceType.Folder
      );
      expect(importedFolders.length).toBe(sourceFolders.length);

      // Verify table count
      const sourceTables = updatedSourceNodes.filter(
        (n) => n.resourceType === BaseNodeResourceType.Table
      );
      const importedTables = importedNodes.filter(
        (n) => n.resourceType === BaseNodeResourceType.Table
      );
      expect(importedTables.length).toBe(sourceTables.length);

      // Verify dashboard count
      const sourceDashboards = updatedSourceNodes.filter(
        (n) => n.resourceType === BaseNodeResourceType.Dashboard
      );
      const importedDashboards = importedNodes.filter(
        (n) => n.resourceType === BaseNodeResourceType.Dashboard
      );
      expect(importedDashboards.length).toBe(sourceDashboards.length);

      // Verify hierarchy: nodes with parents should still have parents
      const sourceNodesWithParent = updatedSourceNodes.filter((n) => n.parentId !== null);
      const importedNodesWithParent = importedNodes.filter((n) => n.parentId !== null);
      expect(importedNodesWithParent.length).toBe(sourceNodesWithParent.length);

      // Verify folder names are preserved
      const sourceFolderNames = sourceFolders
        .map((f) => f.resourceMeta?.name)
        .sort((a, b) => Number(a > b) - Number(a < b));
      const importedFolderNames = importedFolders
        .map((f) => f.resourceMeta?.name)
        .sort((a, b) => Number(a > b) - Number(a < b));
      expect(importedFolderNames).toEqual(sourceFolderNames);

      // Verify that table inside folder1 exists in imported base
      const importedFolder1 = importedFolders.find(
        (f) => f.resourceMeta?.name === folder1Node.resourceMeta?.name
      );
      expect(importedFolder1).toBeDefined();
      const tableInsideFolder = importedNodes.find((n) => {
        return n.resourceType === BaseNodeResourceType.Table && n.parentId === importedFolder1!.id;
      });
      expect(tableInsideFolder).toBeDefined();

      // Verify that dashboard inside folder2 exists in imported base
      const importedFolder2 = importedFolders.find(
        (f) => f.resourceMeta?.name === folder2Node.resourceMeta?.name
      );
      expect(importedFolder2).toBeDefined();
      const dashboardInsideFolder = importedNodes.find((n) => {
        return (
          n.resourceType === BaseNodeResourceType.Dashboard && n.parentId === importedFolder2!.id
        );
      });
      expect(dashboardInsideFolder).toBeDefined();

      // Verify tables are accessible
      const importedTableList = await getTableList(importedNodeBaseId).then((res) => res.data);
      expect(importedTableList.length).toBe(2);
      expect(
        importedTableList.map((t) => t.name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual(
        [table1Node.resourceMeta?.name, table2Node.resourceMeta?.name].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );

      // Verify dashboards are accessible
      const importedDashboardList = await getDashboardList(importedNodeBaseId).then(
        (res) => res.data
      );
      expect(importedDashboardList.length).toBe(2);
      expect(
        importedDashboardList.map((d) => d.name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual(
        [dashboard1Node.resourceMeta?.name, dashboard2Node.resourceMeta?.name].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );
    });
  });

  describe('import base with multiple link fields targeting the same table', () => {
    let multiLinkSourceBaseId: string;
    let importedMultiLinkBaseId: string | undefined;
    let awaitMultiLinkExport: <T>(fn: () => Promise<T>) => Promise<{ previewUrl: string }>;

    beforeAll(async () => {
      awaitMultiLinkExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
    });

    afterAll(async () => {
      if (importedMultiLinkBaseId) {
        await permanentDeleteBase(importedMultiLinkBaseId);
      }
      if (multiLinkSourceBaseId) {
        await permanentDeleteBase(multiLinkSourceBaseId);
      }
    });

    it('should import base where multiple links point to the same foreign table without dbFieldName collision', async () => {
      const sourceBase = (await createBase({ name: 'multi_link_source', spaceId, icon: '🔗' }))
        .data;
      multiLinkSourceBaseId = sourceBase.id;

      const foreignTable = await createTable(multiLinkSourceBaseId, {
        name: 'SharedTarget',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [{ fields: { Title: 'Target A' } }, { fields: { Title: 'Target B' } }],
      });

      const hostTable = await createTable(multiLinkSourceBaseId, {
        name: 'MultiLinkHost',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Host 1' } }],
      });

      await createField(hostTable.id, {
        name: 'Link1',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreignTable.id,
        },
      });

      await createField(hostTable.id, {
        name: 'Link2',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreignTable.id,
        },
      });

      await createField(hostTable.id, {
        name: 'Link3',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: foreignTable.id,
        },
      });

      // export & import
      const { previewUrl } = await awaitMultiLinkExport(async () => {
        await exportBase(multiLinkSourceBaseId);
      });

      const attachmentService = getAttachmentService(app);
      const clsService = app.get(ClsService);
      const notify = await clsService.runWith<Promise<IAttachmentItem>>(
        {
          user: { id: userId, name: 'Test', email: 'test@example.com', isAdmin: null },
        } as unknown as ClsStore,
        async () => attachmentService.uploadFromUrl(appUrl + previewUrl)
      );

      const { base: importedBase } = (
        await importBase({ notify: notify as unknown as INotifyVo, spaceId })
      ).data;
      importedMultiLinkBaseId = importedBase.id;

      const tableList = (await getTableList(importedMultiLinkBaseId)).data;
      expect(tableList.length).toBe(2);

      const importedHostMeta = tableList.find((t) => t.name === 'MultiLinkHost')!;
      const importedForeignMeta = tableList.find((t) => t.name === 'SharedTarget')!;

      const importedHostFields = (await getFields(importedHostMeta.id)).data;
      const importedForeignFields = (await getFields(importedForeignMeta.id)).data;

      const hostLinkFields = importedHostFields.filter((f) => f.type === FieldType.Link);
      expect(hostLinkFields.length).toBe(3);

      // the foreign table should have 3 symmetric link fields, each with a unique dbFieldName
      const foreignLinkFields = importedForeignFields.filter((f) => f.type === FieldType.Link);
      expect(foreignLinkFields.length).toBe(3);

      const foreignDbFieldNames = foreignLinkFields.map((f) => f.dbFieldName);
      const uniqueDbFieldNames = new Set(foreignDbFieldNames);
      expect(uniqueDbFieldNames.size).toBe(3);
    });
  });

  describe('export a base with shared views', () => {
    let sharedSourceBaseId: string | undefined;

    afterAll(async () => {
      if (sharedSourceBaseId) await permanentDeleteBase(sharedSourceBaseId);
    });

    it('leaves the share links and passwords out of the file', async () => {
      const password = 'export-share-pass';
      sharedSourceBaseId = (await createBase({ name: 'shared_views_source', spaceId })).data.id;
      const table = await createTable(sharedSourceBaseId, { name: 'Shared' });
      const pluginView = (
        await installViewPlugin(table.id, { name: 'sheet', pluginId: 'plgsheetform' })
      ).data;
      const shareIds: string[] = [];
      for (const viewId of [table.defaultViewId!, pluginView.viewId]) {
        shareIds.push((await enableShareView({ tableId: table.id, viewId })).data.shareId);
        await updateViewShareMeta(table.id, viewId, { includeRecords: true, password });
      }

      const awaitExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
      const { previewUrl } = await awaitExport(async () => {
        await exportBase(sharedSourceBaseId!);
      });
      const exported = await fetch(appUrl + previewUrl);
      const zip = await unzipper.Open.buffer(Buffer.from(await exported.arrayBuffer()));
      const content = (
        await zip.files.find(({ path }) => path === 'structure.json')!.buffer()
      ).toString('utf8');

      expect(content).not.toContain(password);
      for (const shareId of shareIds) expect(content).not.toContain(shareId);
      const structure = JSON.parse(content) as IBaseJson;
      const view = structure.tables[0].views.find(({ id }) => id === table.defaultViewId);
      expect(view?.shareMeta).toEqual({ includeRecords: true });
      expect(structure.plugins.view.map(({ shareMeta }) => shareMeta)).toEqual([
        { includeRecords: true },
      ]);
    });
  });

  // Saved view filters are validated before the destination base is created:
  // a hand-edited archive must not leave an empty base in the space.
  describe('import base rejects invalid view filters before creating a base', () => {
    let filterSourceBaseId: string | undefined;
    let customersTableId: string | undefined;
    let customersFieldId: string | undefined;
    let ordersTableId: string | undefined;
    let ordersFieldId: string | undefined;

    beforeAll(async () => {
      const sourceBase = (await createBase({ name: 'invalid_filter_source', spaceId })).data;
      filterSourceBaseId = sourceBase.id;
      const customers = await createTable(filterSourceBaseId, {
        name: 'Customers',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Alpha' } }],
      });
      customersTableId = customers.id;
      customersFieldId = customers.fields[0].id;
      const orders = await createTable(filterSourceBaseId, {
        name: 'Orders',
        fields: [{ name: 'Order', type: FieldType.SingleLineText }],
        records: [],
      });
      ordersTableId = orders.id;
      ordersFieldId = orders.fields[0].id;
      await createView(customersTableId, {
        type: ViewType.Grid,
        name: 'Filtered',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: customersFieldId, operator: 'is', value: 'Alpha' }],
        },
      });
    });

    afterAll(async () => {
      if (filterSourceBaseId) {
        await permanentDeleteBase(filterSourceBaseId);
      }
    });

    const uploadTea = async (buffer: Buffer) =>
      app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: { id: userId, name: 'Test', email: 'test@example.com', isAdmin: null },
        } as unknown as ClsStore,
        async () =>
          getAttachmentService(app).uploadFromStream(Readable.from(buffer), {
            filename: 'invalid-view-filter.tea',
            contentType: 'application/zip',
            contentLength: buffer.length,
          })
      );

    it('leaves the space base list unchanged after both rejection paths', async () => {
      const { result } = await exportBaseViaSseStream(appUrl, cookie, filterSourceBaseId!);
      const response = await fetch(appUrl + result.previewUrl);
      expect(response.ok).toBe(true);
      const archive = Buffer.from(await response.arrayBuffer());

      const spaceBaseIds = async () => (await getBaseList({ spaceId })).data.map(({ id }) => id);
      const baseline = await spaceBaseIds();
      const ordersField = ordersFieldId!;
      const customersField = customersFieldId!;
      const mutations: Array<[string, (structure: IBaseJson) => void]> = [
        [
          'malformed group',
          (structure) => {
            const view = structure.tables.find(({ id }) => id === customersTableId)!.views[0];
            view.filter = { conjunction: 'and' } as unknown as IFilter;
          },
        ],
        [
          'out-of-table left operand',
          (structure) => {
            const view = structure.tables.find(({ id }) => id === customersTableId)!.views[0];
            view.filter = {
              conjunction: 'and',
              filterSet: [{ fieldId: ordersField, operator: 'is', value: 'Alpha' }],
            } as unknown as IFilter;
          },
        ],
        [
          'out-of-table right operand',
          (structure) => {
            const view = structure.tables.find(({ id }) => id === customersTableId)!.views[0];
            view.filter = {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: customersField,
                  operator: 'is',
                  value: { type: 'field', fieldId: ordersField },
                },
              ],
            } as unknown as IFilter;
          },
        ],
        [
          'mismatched right-hand table id',
          (structure) => {
            const view = structure.tables.find(({ id }) => id === customersTableId)!.views[0];
            view.filter = {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: customersField,
                  operator: 'is',
                  value: { type: 'field', fieldId: customersField, tableId: ordersTableId },
                },
              ],
            } as unknown as IFilter;
          },
        ],
      ];

      for (const [, mutate] of mutations) {
        const patched = await repackWithPatchedStructure(archive, mutate);

        const notify = await uploadTea(patched);
        const error = await getError(() =>
          importBase({ notify: notify as unknown as INotifyVo, spaceId })
        );
        expect(error?.status).toBe(400);
        expect(await spaceBaseIds()).toEqual(baseline);

        const streamNotify = await uploadTea(patched);
        const { doneEvent, errorEvent } = await importBaseViaSseStream(
          appUrl,
          cookie,
          spaceId,
          streamNotify as unknown as INotifyVo
        );
        expect(doneEvent).toBeNull();
        expect(errorEvent).not.toBeNull();
        expect(await spaceBaseIds()).toEqual(baseline);
      }
    });
  });

  describe('import base from a hand-edited archive', () => {
    let patchedSourceBaseId: string | undefined;
    let patchedImportBaseId: string | undefined;

    beforeAll(async () => {
      const sourceBase = (await createBase({ name: 'patched_identifier_source', spaceId })).data;
      patchedSourceBaseId = sourceBase.id;
      const table = await createTable(patchedSourceBaseId, {
        name: 'PatchedSource',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Num', type: FieldType.Number },
          { name: 'Day', type: FieldType.Date },
          { name: 'Sku', type: FieldType.SingleSelect, options: { choices: [{ name: 'A' }] } },
        ],
        records: [{ fields: { Title: 'Row 1', Num: 3, Day: '2026-01-02T00:00:00.000Z' } }],
      });
      await installViewPlugin(table.id, { name: 'sheet', pluginId: 'plgsheetform' });
    });

    afterAll(async () => {
      for (const id of [patchedImportBaseId, patchedSourceBaseId]) {
        if (id) await permanentDeleteBase(id);
      }
    });

    const importPatchedExport = async (patch: (structure: IBaseJson) => void) => {
      const awaitExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
      const { previewUrl } = await awaitExport(async () => {
        await exportBase(patchedSourceBaseId!);
      });
      const exported = await fetch(appUrl + previewUrl);
      const patched = await repackWithPatchedStructure(
        Buffer.from(await exported.arrayBuffer()),
        patch
      );
      const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: { id: userId, name: 'Test', email: 'test@example.com', isAdmin: null },
        } as unknown as ClsStore,
        async () =>
          getAttachmentService(app).uploadFromStream(Readable.from(patched), {
            filename: 'patched.tea',
            contentType: 'application/zip',
            contentLength: patched.length,
          })
      );
      return importBase({ notify: notify as unknown as INotifyVo, spaceId });
    };

    it('previews a file that is not a .tea archive as a validation error', async () => {
      const notTea = Buffer.from('this is not a tea file');
      const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: { id: userId, name: 'Test', email: 'test@example.com', isAdmin: null },
        } as unknown as ClsStore,
        async () =>
          getAttachmentService(app).uploadFromStream(Readable.from(notTea), {
            filename: 'not-a.tea',
            contentType: 'application/zip',
            contentLength: notTea.length,
          })
      );
      const error = await getError(() =>
        previewImportBase({ notify: notify as unknown as INotifyVo, spaceId })
      );
      expect(error?.status).toBe(400);
    });

    // GHSA-gj7m-w85q-hrj7: dbTableName / dbFieldName in structure.json become raw
    // SQL identifiers, so a hand-edited archive must be refused up front.
    it('rejects a dbFieldName that is not a plain SQL identifier', async () => {
      const error = await getError(() =>
        importPatchedExport((structure) => {
          structure.tables[0].fields[0].dbFieldName = 'title"; DROP TABLE x; --';
        })
      );
      expect(error?.status).toBe(400);
    });

    it('rejects a dbTableName that is not a plain SQL identifier', async () => {
      const error = await getError(() =>
        importPatchedExport((structure) => {
          structure.tables[0].dbTableName = 'tbl"; DROP TABLE x; --';
        })
      );
      expect(error?.status).toBe(400);
    });

    it('leaves every view unshared and without a password, whatever the file says', async () => {
      const shared = {
        enableShare: true,
        shareId: `shr${'a'.repeat(16)}`,
        shareMeta: {
          password: 'from-the-file',
          includeRecords: true,
          allowCopy: true,
          unknown: true,
        },
      };
      const { base } = (
        await importPatchedExport((structure) => {
          for (const view of [...structure.tables[0].views, ...structure.plugins.view]) {
            Object.assign(view, shared);
          }
        })
      ).data;
      patchedImportBaseId = base.id;

      const [{ id: tableId }] = (await getTableList(base.id)).data;
      const views = await app.get(PrismaService).view.findMany({ where: { tableId } });
      expect(views.map(({ type }) => type).sort()).toEqual([ViewType.Grid, ViewType.Plugin]);
      for (const { id: viewId, type, enableShare, shareId, shareMeta } of views) {
        // Plugin views bring the other settings along, those there are.
        const kept = type === ViewType.Plugin ? { includeRecords: true, allowCopy: true } : null;
        expect([enableShare ?? false, shareId]).toEqual([false, null]);
        expect(JSON.parse(shareMeta ?? 'null')).toEqual(kept);
        // Sharing it is up to whoever imported it.
        const link = (await enableShareView({ tableId, viewId })).data.shareId;
        expect(link).not.toBe(shared.shareId);
        const { shareMeta: started } = await getView(tableId, viewId);
        expect(started).toEqual(kept ?? { includeRecords: true });
      }
    });

    it('names the table and field of a select with too many choices', async () => {
      const error = await getError(() =>
        importPatchedExport((structure) => {
          const sku = structure.tables[0].fields.find(({ name }) => name === 'Sku')!;
          sku.options = {
            choices: Array.from({ length: 1001 }, (_, i) => ({
              id: `cho${String(i).padStart(8, '0')}`,
              name: `S${i}`,
              color: Colors.Blue,
            })),
          };
        })
      );

      expect(error?.status).toBe(400);
      expect(error?.data).toMatchObject({
        localization: {
          i18nKey: 'httpErrors.import.selectChoicesMax',
          context: { tableName: 'PatchedSource', fieldName: 'Sku', max: 1000 },
        },
      });
    });

    it('imports number and date fields that kept the formatting of each other', async () => {
      const { data } = await importPatchedExport((structure) => {
        const { fields } = structure.tables[0];
        const num = fields.find(({ name }) => name === 'Num')!;
        const day = fields.find(({ name }) => name === 'Day')!;
        const numOptions = num.options as INumberFieldOptions;
        const dayOptions = day.options as IDateFieldOptions;
        num.options = { ...numOptions, formatting: dayOptions.formatting } as never;
        day.options = { ...dayOptions, formatting: numOptions.formatting } as never;
      });

      try {
        const [table] = (await getTableList(data.base.id)).data;
        const fields = (await getFields(table.id)).data;
        const optionsOf = (name: string) => fields.find((field) => field.name === name)?.options;
        expect(optionsOf('Num')).toMatchObject({ formatting: { type: 'decimal' } });
        expect(optionsOf('Day')).toMatchObject({ formatting: { date: expect.any(String) } });

        const { records } = await getRecords(table.id, { fieldKeyType: FieldKeyType.Name });
        expect(records[0].fields).toMatchObject({
          Title: 'Row 1',
          Num: 3,
          Day: '2026-01-02T00:00:00.000Z',
        });
      } finally {
        await permanentDeleteBase(data.base.id);
      }
    });
  });

  describe('import base via SSE stream endpoint', () => {
    let streamSourceBaseId: string;
    let importedStreamBaseId: string | undefined;
    let streamTable: ITableFullVo;
    let awaitStreamExport: <T>(fn: () => Promise<T>) => Promise<{ previewUrl: string }>;

    beforeAll(async () => {
      const sourceBase = (
        await createBase({
          name: 'stream_source_base',
          spaceId,
          icon: '🔄',
        })
      ).data;
      streamSourceBaseId = sourceBase.id;

      streamTable = await createTable(streamSourceBaseId, {
        name: 'stream_test_table',
        fields: x_20.fields,
        records: x_20.records,
      });

      awaitStreamExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
    });

    afterAll(async () => {
      if (importedStreamBaseId) {
        await permanentDeleteBase(importedStreamBaseId);
      }
      if (streamSourceBaseId) {
        await permanentDeleteBase(streamSourceBaseId);
      }
    });

    it('should import base via SSE stream and receive progress + done events', async () => {
      // 1. Export the source base
      const { previewUrl } = await awaitStreamExport(async () => {
        await exportBase(streamSourceBaseId);
      });

      // 2. Upload the .tea file
      const clsService = app.get(ClsService);
      const attachmentService = getAttachmentService(app);

      const notify = await clsService.runWith<Promise<IAttachmentItem>>(
        {
          user: {
            id: userId,
            name: 'Test User',
            email: 'test@example.com',
            isAdmin: null,
          },
        } as unknown as ClsStore,
        async () => {
          return await attachmentService.uploadFromUrl(appUrl + previewUrl);
        }
      );

      // 3. Call import-stream SSE endpoint with raw fetch
      const streamUrl = `${appUrl}/api${IMPORT_BASE_STREAM}`;

      const response = await fetch(streamUrl, {
        method: 'POST',
        headers: {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Cookie: cookie,
        },
        body: JSON.stringify({
          notify: notify as unknown as INotifyVo,
          spaceId,
        }),
      });

      expect(response.ok).toBe(true);
      expect(response.headers.get('content-type')).toContain('text/event-stream');

      // 4. Parse SSE events
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const progressEvents: { phase: string; detail?: string }[] = [];
      let doneEvent: IImportBaseSSEEvent | null = null;
      let errorEvent: IImportBaseSSEEvent | null = null;

      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const jsonStr = line.slice(6).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;

          const event = JSON.parse(jsonStr) as IImportBaseSSEEvent;
          if (event.type === 'progress') {
            progressEvents.push({ phase: event.phase, detail: event.detail });
          } else if (event.type === 'done') {
            doneEvent = event;
          } else if (event.type === 'error') {
            errorEvent = event;
          }
        }
      }

      // 5. Verify: no error events
      expect(errorEvent).toBeNull();

      // 6. Verify: received progress events
      expect(progressEvents.length).toBeGreaterThan(0);

      // Verify some expected phases appear
      const phases = progressEvents.map((e) => e.phase);
      expect(phases).toContain('creating_base');
      // The v2 importer opens with 'importing_v2' and never emits the v1
      // per-table 'creating_table' phase.
      expect(phases).toContain('importing_v2');
      expect(phases).toContain('structure_created');

      // 7. Verify: received done event with proper structure
      expect(doneEvent).not.toBeNull();
      expect(doneEvent!.type).toBe('done');
      const result = (doneEvent as any).data;
      expect(result.base).toBeDefined();
      expect(result.base.spaceId).toBe(spaceId);
      expect(result.tableIdMap).toBeDefined();
      expect(result.fieldIdMap).toBeDefined();
      expect(result.viewIdMap).toBeDefined();

      importedStreamBaseId = result.base.id;

      // 8. Verify: imported base is accessible and correct
      const tableList = (await getTableList(importedStreamBaseId!)).data;
      expect(tableList.length).toBe(1);
      expect(tableList[0].name).toBe('stream_test_table');

      const importedTable = await getTable(importedStreamBaseId!, tableList[0].id, {
        includeContent: true,
      });
      expect(importedTable.fields!.length).toBe(streamTable.fields.length);
    });
  });
  // An archive is caller-controlled, down to the storage path its attachments.csv
  // gives each attachment. Whatever it says, the imported row and cell name the
  // object the importer uploaded for that token.
  describe('import base does not trust attachment paths in the archive', () => {
    let attachmentSourceBaseId: string | undefined;
    let attachmentImportedBaseId: string | undefined;
    const blockedToken = `blocked${Date.now().toString(36)}`;

    afterAll(async () => {
      await app.get(PrismaService).attachments.deleteMany({ where: { token: blockedToken } });
      for (const id of [attachmentImportedBaseId, attachmentSourceBaseId]) {
        if (id) {
          await permanentDeleteBase(id);
        }
      }
    });

    it('pins the uploaded object and drops a non-table token from the cell and references', async () => {
      const prisma = app.get(PrismaService);
      const sourceBase = (await createBase({ name: 'attachment_path_source', spaceId })).data;
      attachmentSourceBaseId = sourceBase.id;
      const table = await createTable(sourceBase.id, {
        name: 'AttachmentPath',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [{ fields: { Title: 'Row 1' } }],
      });
      const attachmentField = (
        await createField(table.id, { name: 'Files', type: FieldType.Attachment })
      ).data;
      const content = Buffer.from('attachment path fixture');
      await uploadAttachment(table.id, table.records[0].id, attachmentField.id, content, {
        filename: 'fixture.txt',
      });
      await uploadAttachment(
        table.id,
        table.records[0].id,
        attachmentField.id,
        Buffer.from('second'),
        {
          filename: 'second.txt',
        }
      );
      const sourceRecords = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
      const files = attachmentCellValueSchema.parse(
        sourceRecords.records[0].fields[attachmentField.id]
      );
      const source = files.find((file) => file.name === 'fixture.txt')!;
      const second = files.find((file) => file.name === 'second.txt')!;
      await prisma.attachments.create({
        data: {
          token: blockedToken,
          path: `app/${blockedToken}`,
          hash: blockedToken,
          size: 1,
          mimetype: 'text/plain',
          createdBy: userId,
        },
      });
      const sourceRow = await prisma.attachments.findUniqueOrThrow({
        where: { token: source.token },
        select: { id: true },
      });

      // A row for a token this instance has never seen, pointing at a cold archive key.
      const suffix = Date.now().toString(36);
      const token = `forged${suffix}`;
      const coldKey = `record-history/v1/${table.id}/_stats.json`;
      const forge = (text: string) =>
        text
          .replaceAll(source.path, coldKey)
          .replaceAll(source.token, token)
          .replaceAll(sourceRow.id, `forgedrow${suffix}`);

      const awaitExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
        app.get(EventEmitterService),
        Events.BASE_EXPORT_COMPLETE
      );
      const { previewUrl } = await awaitExport(async () => {
        await exportBase(sourceBase.id);
      });
      const exported = await fetch(appUrl + previewUrl);
      const directory = await unzipper.Open.buffer(Buffer.from(await exported.arrayBuffer()));
      const archive = archiver('zip', { zlib: { level: 0 } });
      const chunks: Buffer[] = [];
      archive.on('data', (chunk: Buffer) => chunks.push(chunk));
      const finished = new Promise<void>((resolve, reject) => {
        archive.on('end', () => resolve());
        archive.on('error', reject);
      });
      let forgedCsvEntries = 0;
      for (const file of directory.files) {
        if (file.type !== 'File') continue;
        const body = await file.buffer();
        if (!file.path.endsWith('.csv')) {
          archive.append(body, { name: forge(file.path) });
          continue;
        }
        const text = body.toString('utf-8');
        forgedCsvEntries += Number(text.includes(source.path));
        const csv = file.path.startsWith('tables/')
          ? text.replaceAll(second.token, blockedToken)
          : text;
        archive.append(forge(csv), { name: file.path });
      }
      await archive.finalize();
      await finished;
      const forged = Buffer.concat(chunks);
      // attachments.csv and the table csv both carried the path that was replaced
      expect(forgedCsvEntries).toBe(2);

      const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
        {
          user: { id: userId, name: 'Test', email: 'test@example.com', isAdmin: null },
        } as unknown as ClsStore,
        async () =>
          getAttachmentService(app).uploadFromStream(Readable.from(forged), {
            filename: 'forged-attachment-path.tea',
            contentType: 'application/zip',
            contentLength: forged.length,
          })
      );
      const imported = (await importBase({ notify: notify as unknown as INotifyVo, spaceId })).data;
      attachmentImportedBaseId = imported.base.id;
      const importedTableId = imported.tableIdMap[table.id];
      const importedFieldId = imported.fieldIdMap[attachmentField.id];

      let cell: IAttachmentItem | undefined;
      for (let attempt = 0; attempt < 150 && !cell; attempt++) {
        const { records } = await getRecords(importedTableId, { fieldKeyType: FieldKeyType.Id });
        const value = records[0]?.fields[importedFieldId];
        if (value) {
          const attachments = attachmentCellValueSchema.parse(value);
          expect(attachments.map((item) => item.token)).toEqual([token]);
          cell = attachments[0];
        }
        if (!cell) {
          await sleep(200);
        }
      }

      expect(cell).toMatchObject({ token, path: `table/${token}` });
      const data = await app.get(DataDbClientManager).dataPrismaForBase(imported.base.id);
      const refs = {
        where: { tableId: importedTableId, fieldId: importedFieldId },
        select: { token: true },
      } as const;
      const tokens = new Set([
        ...(await data.attachmentsTable.findMany(refs)).map((ref) => ref.token),
        ...(await prisma.attachmentsTable.findMany(refs)).map((ref) => ref.token),
      ]);
      expect([...tokens]).toEqual([token]);
      const row = await prisma.attachments.findUniqueOrThrow({
        where: { token },
        select: { path: true, thumbnailPath: true },
      });
      expect(row).toEqual({ path: `table/${token}`, thumbnailPath: null });
      // ...and that is where the file is: the signed url serves the fixture, not the cold key.
      const served = await fetch(new URL(cell!.presignedUrl!, appUrl), {
        headers: { Cookie: cookie },
      });
      expect(served.ok).toBe(true);
      expect(await served.text()).toBe(content.toString('utf-8'));
    });
  });
});
