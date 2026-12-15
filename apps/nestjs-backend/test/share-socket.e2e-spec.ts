/* eslint-disable @typescript-eslint/no-explicit-any */
import { tracingChannel } from 'node:diagnostics_channel';
import type { INestApplication } from '@nestjs/common';
import { FieldType, IdPrefix, ViewType } from '@teable/core';
import {
  enableShareView as apiEnableShareView,
  disableShareView as apiDisableShareView,
} from '@teable/openapi';
import axios from 'axios';
import { map } from 'lodash';
import { Logger as PinoLogger } from 'nestjs-pino';
import type { Connection, Doc } from 'sharedb/lib/client';
import { vi } from 'vitest';
import { FieldService } from '../src/features/field/field.service';
import { ViewService } from '../src/features/view/view.service';
import { ShareDbService } from '../src/share-db/share-db.service';
import { getError } from './utils/get-error';
import {
  initApp,
  updateViewColumnMeta,
  createTable,
  createView,
  permanentDeleteTable,
  updateViewFilter,
} from './utils/init-app';
import { TestingLogger } from './utils/testing-logger';

describe('Share (socket-e2e) (e2e)', () => {
  let app: INestApplication;
  let tableId: string;
  let shareId: string;
  let viewId: string;
  let port: string;
  const baseId = globalThis.testConfig.baseId;
  const defaultTimeout = 2000;
  const timeoutErrorMessage = 'connection timeout';
  let fieldIds: string[] = [];
  let shareDbService!: ShareDbService;
  let previousForceV2All: string | undefined;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    const appCtx = await initApp();
    app = appCtx.app;
    port = process.env.PORT!;
    shareDbService = app.get(ShareDbService);

    const table = await createTable(baseId, {
      name: 'table1',
      views: [
        {
          type: ViewType.Grid,
          name: 'view1',
        },
        {
          type: ViewType.Form,
          name: 'view2',
        },
      ],
    });
    tableId = table.id;
    viewId = table.defaultViewId!;
    const shareResult = await apiEnableShareView({ tableId, viewId });
    fieldIds = map(table.fields, 'id');
    // hidden last one field
    const field = table.fields[fieldIds.length - 1];
    await updateViewColumnMeta(tableId, viewId, [
      { fieldId: field.id, columnMeta: { hidden: true } },
    ]);
    shareId = shareResult.data.shareId;
  });

  afterAll(async () => {
    await permanentDeleteTable(baseId, tableId);

    await app.close();
    if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2All;
  });

  const createConnection = (shareId: string): Connection => {
    return shareDbService.connect(undefined, {
      url: `ws://localhost:${port}/socket?shareId=${shareId}`,
      headers: {},
    });
  };

  const getQuery = (collection: string, shareId: string, timeout = defaultTimeout) => {
    return new Promise<Doc<any>[]>((resolve, reject) => {
      const connection = createConnection(shareId);
      const cleanup = () => {
        connection.removeAllListeners('error');
        connection.agent?.stream.removeAllListeners('error');
      };

      connection.createFetchQuery(collection, {}, {}, (err, result) => {
        cleanup();
        if (err) return reject(err);
        resolve(result);
      });

      connection.on('error', (err) => {
        cleanup();
        reject(err);
      });

      connection.agent?.stream.on('error', (err) => {
        cleanup();
        reject(err);
      });

      shareDbService.once('error', (err) => {
        cleanup();
        reject(err);
      });

      setTimeout(() => {
        cleanup();
        reject(new Error(timeoutErrorMessage));
      }, timeout);
    });
  };

  const getDocument = (
    collection: string,
    docId: string,
    shareId: string,
    timeout = defaultTimeout
  ) => {
    return new Promise<Doc<any>>((resolve, reject) => {
      const connection = createConnection(shareId);
      const cleanup = () => {
        connection.removeAllListeners('error');
        connection.agent?.stream.removeAllListeners('error');
      };

      const doc = connection.get(collection, docId);
      doc.fetch((err) => {
        cleanup();
        if (err) return reject(err);
        resolve(doc);
      });

      connection.on('error', (err) => {
        cleanup();
        reject(err);
      });

      setTimeout(() => {
        cleanup();
        reject(new Error(timeoutErrorMessage));
      }, timeout);
    });
  };

  describe('Field queries', () => {
    it('should retrieve fields other than those that are hidden through v2', async () => {
      const legacyDocIdsSpy = vi.spyOn(FieldService.prototype, 'getFieldsByQuery');
      const legacySnapshotsSpy = vi.spyOn(FieldService.prototype, 'getSnapshotBulk');
      const collection = `${IdPrefix.Field}_${tableId}`;
      const fields = await getQuery(collection, shareId);
      expect(fields.length).toEqual(fieldIds.length - 1);
      expect(legacyDocIdsSpy).not.toHaveBeenCalled();
      expect(legacySnapshotsSpy).not.toHaveBeenCalled();
      legacyDocIdsSpy.mockRestore();
      legacySnapshotsSpy.mockRestore();
    });

    it('should not include hidden field in query results', async () => {
      const hiddenFieldId = fieldIds[fieldIds.length - 1];
      const collection = `${IdPrefix.Field}_${tableId}`;
      const fields = await getQuery(collection, shareId);

      const hiddenField = fields.find((f) => f.id === hiddenFieldId);
      expect(hiddenField).toBeUndefined();
    });
  });

  describe('View queries', () => {
    it('should only get the shared view through v2 without using ViewService', async () => {
      const legacyDocIdsSpy = vi.spyOn(ViewService.prototype, 'getDocIdsByQuery');
      const legacySnapshotsSpy = vi.spyOn(ViewService.prototype, 'getSnapshotBulk');
      const collection = `${IdPrefix.View}_${tableId}`;
      const views = await getQuery(collection, shareId);

      expect(views.length).toEqual(1);
      expect(views[0].id).toEqual(viewId);
      expect(legacyDocIdsSpy).not.toHaveBeenCalled();
      expect(legacySnapshotsSpy).not.toHaveBeenCalled();
      legacyDocIdsSpy.mockRestore();
      legacySnapshotsSpy.mockRestore();
    });

    it('should get view document by id', async () => {
      const collection = `${IdPrefix.View}_${tableId}`;
      const doc = await getDocument(collection, viewId, shareId);

      expect(doc.data).toBeDefined();
      expect(doc.id).toEqual(viewId);
    });
  });

  describe('Record queries', () => {
    it('should be able to query records from shared view', async () => {
      const collection = `${IdPrefix.Record}_${tableId}`;
      const records = await getQuery(collection, shareId);

      // Records may be empty, but the query should succeed
      expect(Array.isArray(records)).toBe(true);
    });

    it('should never return hidden fields from snapshot-bulk, whatever the projection', async () => {
      const table = await createTable(baseId, {
        name: 'snapshot-bulk hidden field',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Secret', type: FieldType.SingleLineText },
        ],
        records: [{ fields: { Name: 'visible', Secret: 'hidden value' } }],
      });
      try {
        const [nameField, secretField] = table.fields;
        await updateViewColumnMeta(table.id, table.defaultViewId!, [
          { fieldId: secretField.id, columnMeta: { hidden: true } },
        ]);
        const share = await apiEnableShareView({ tableId: table.id, viewId: table.defaultViewId! });
        const anonymous = axios.create({ baseURL: `http://localhost:${port}/api` });

        for (const projection of [
          undefined,
          { fldNotInThisTable01: true },
          { [secretField.id]: true },
          { [secretField.id]: true, [nameField.id]: true },
        ]) {
          const res = await anonymous.post(
            `/share/${share.data.shareId}/socket/record/snapshot-bulk`,
            { ids: [table.records[0].id], projection }
          );
          expect(res.data).toHaveLength(1);
          const fields = res.data[0].data.fields;
          expect(fields[secretField.id]).toBeUndefined();
          expect(fields[nameField.id]).toBe('visible');
        }
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });
  });

  describe('Gallery share filtered by a field the cards do not show', () => {
    it('loads the records the view filter keeps, the way the share page asks for them', async () => {
      const table = await createTable(baseId, {
        name: 'gallery share hidden filter field',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Status', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Name: 'a', Status: 'show' } },
          { fields: { Name: 'b', Status: 'hide' } },
          { fields: { Name: 'c', Status: 'show' } },
        ],
      });
      try {
        const [nameField, statusField] = table.fields;
        const gallery = await createView(table.id, { type: ViewType.Gallery, name: 'Gallery' });
        // Cards show the primary field only; Status is used by the filter alone.
        await updateViewColumnMeta(table.id, gallery.id, [
          { fieldId: statusField.id, columnMeta: { visible: false } },
        ]);
        const filter = {
          conjunction: 'and' as const,
          filterSet: [{ fieldId: statusField.id, operator: 'is' as const, value: 'show' }],
        };
        await updateViewFilter(table.id, gallery.id, { filter });
        const share = await apiEnableShareView({ tableId: table.id, viewId: gallery.id });
        const shareId = share.data.shareId;
        const anonymous = axios.create({ baseURL: `http://localhost:${port}/api` });

        const fields = await anonymous.get(`/share/${shareId}/socket/field/doc-ids`);
        expect(fields.data.ids).toEqual([nameField.id]);

        // GalleryProvider sends the view's own filter and the card fields as the projection.
        const docIds = await anonymous.post(`/share/${shareId}/socket/record/doc-ids`, {
          filter,
          projection: [nameField.id],
          skip: 0,
          take: 300,
        });
        const shownIds = [table.records[0].id, table.records[2].id];
        expect([...docIds.data.ids].sort()).toEqual([...shownIds].sort());

        const snapshots = await anonymous.post(`/share/${shareId}/socket/record/snapshot-bulk`, {
          ids: docIds.data.ids,
          projection: { [nameField.id]: true },
        });
        expect(
          snapshots.data.map((snapshot: any) => snapshot.data.fields[nameField.id]).sort()
        ).toEqual(['a', 'c']);
        for (const snapshot of snapshots.data) {
          expect(snapshot.data.fields[statusField.id]).toBeUndefined();
        }

        // The ShareDB query the page subscribes to goes through the same routes.
        const socketRecords = await getQuery(`${IdPrefix.Record}_${table.id}`, shareId);
        expect(socketRecords.map((doc) => doc.id).sort()).toEqual([...shownIds].sort());

        // A record the filter leaves out stays out.
        const hiddenRecord = await getError(() =>
          anonymous.post(`/share/${shareId}/socket/record/snapshot-bulk`, {
            ids: [table.records[1].id],
          })
        );
        expect((hiddenRecord as any)?.response?.status).toBe(403);
      } finally {
        await permanentDeleteTable(baseId, table.id);
      }
    });
  });

  describe('Error handling', () => {
    it('should reject with validation error for invalid shareId', async () => {
      const collection = `${IdPrefix.View}_${tableId}`;
      const error = await getError(() => getQuery(collection, 'invalid-share-id'));
      expect(error?.code).toEqual('validation_error');
    });

    it('should reject with error for malformed shareId', async () => {
      const collection = `${IdPrefix.View}_${tableId}`;
      const error = await getError(() => getQuery(collection, ''));
      expect(error).toBeDefined();
    });
  });

  describe('Connection lifecycle', () => {
    it('should handle multiple concurrent connections', async () => {
      const collection = `${IdPrefix.View}_${tableId}`;

      const queries = await Promise.all([
        getQuery(collection, shareId),
        getQuery(collection, shareId),
        getQuery(collection, shareId),
      ]);

      expect(queries.length).toEqual(3);
      queries.forEach((views) => {
        expect(views.length).toEqual(1);
        expect(views[0].id).toEqual(viewId);
      });
    });
  });

  describe('Share state changes', () => {
    let tempTableId: string;
    let tempViewId: string;
    let tempShareId: string;

    beforeAll(async () => {
      const table = await createTable(baseId, {
        name: 'temp-share-test-table',
        views: [
          {
            type: ViewType.Grid,
            name: 'temp-view',
          },
        ],
      });
      tempTableId = table.id;
      tempViewId = table.defaultViewId!;
      const shareResult = await apiEnableShareView({ tableId: tempTableId, viewId: tempViewId });
      tempShareId = shareResult.data.shareId;
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, tempTableId);
    });

    it('should reject queries after share is disabled', async () => {
      // First verify share works
      const collection = `${IdPrefix.View}_${tempTableId}`;
      const views = await getQuery(collection, tempShareId);
      expect(views.length).toEqual(1);

      // Disable share
      await apiDisableShareView({ tableId: tempTableId, viewId: tempViewId });

      // Query should fail
      const error = await getError(() => getQuery(collection, tempShareId));
      expect(error).toBeDefined();

      // Re-enable share for cleanup
      const shareResult = await apiEnableShareView({ tableId: tempTableId, viewId: tempViewId });
      tempShareId = shareResult.data.shareId;
    });
  });
});
