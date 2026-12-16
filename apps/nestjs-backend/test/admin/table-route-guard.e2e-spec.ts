import { promisify } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import { FieldType, IdPrefix, ViewType } from '@teable/core';
import {
  CreateFieldHandler,
  CreateRecordsHandler,
  CreateTableHandler,
  CreateViewHandler,
  GetFieldSnapshotsHandler,
  GetTableByIdHandler,
  GetViewHandler,
  GetViewSnapshotsHandler,
  ListFieldsHandler,
  ListTableRecordsHandler,
} from '@teable/v2-core';
import { ShareDbAdapter } from '../../src/share-db/share-db.adapter';
import {
  createField,
  createRecords,
  createTable,
  createView,
  getField,
  getRecord,
  getTable,
  getView,
  initApp,
  permanentDeleteTable,
} from '../utils/init-app';
import { auditTableRoutes, isTableRouteDecision, type ITableRouteAudit } from './table-route-audit';
import { assertHistoricalRecordRouteCompatibility } from './table-route-historical-record';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe('Table route engine ledger (community e2e)', () => {
  const baseId = globalThis.testConfig.baseId;
  let app: INestApplication;
  let cookie: string;
  let audit: ITableRouteAudit;

  beforeAll(async () => {
    ({ app, cookie } = await initApp());
    audit = auditTableRoutes(app, 'CE');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('every scoped route has an engine decision', () => {
    expect(
      audit.missing,
      `new table routes without an engine decision; add them to test/admin/table-route-ledger.ts:\n${audit.missing.join('\n')}`
    ).toEqual([]);
  });

  it('the ledger names only routes the community app still registers', () => {
    expect(audit.stale, 'ledger entries for routes the community app no longer registers').toEqual(
      []
    );
  });

  it('new ledger decisions use v2, v2-only, or host', () => {
    expect(audit.invalid, 'v1:T8416 is reserved for the two existing integrity routes').toEqual([]);
    expect(isTableRouteDecision('POST /api/integrity/base/:baseId/new-repair', 'v1:T8416')).toBe(
      false
    );
    expect(isTableRouteDecision('POST /api/integrity/base/:baseId/link-fix', 'v1:T9999')).toBe(
      false
    );
    expect(isTableRouteDecision('POST /api/integrity/base/:baseId/link-fix', 'v2-only')).toBe(true);
  });

  it('reads and updates a pre-actor physical row through legacy REST and ShareDB', async () => {
    await assertHistoricalRecordRouteCompatibility(app, baseId, cookie);
  });

  it('uses v2 for legacy REST table, field, view and record operations and serves their ShareDB snapshots', async () => {
    const commands = {
      table: vi.spyOn(CreateTableHandler.prototype, 'handle'),
      field: vi.spyOn(CreateFieldHandler.prototype, 'handle'),
      view: vi.spyOn(CreateViewHandler.prototype, 'handle'),
      record: vi.spyOn(CreateRecordsHandler.prototype, 'handle'),
    };
    let tableIdToDelete: string | undefined;
    const tableName = 'REST compatibility';
    const previousForceV2 = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'false';
    try {
      const table = await createTable(baseId, {
        name: tableName,
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [],
        views: [{ name: 'Grid', type: ViewType.Grid }],
      });
      const { id: tableId } = table;
      if (!tableId) throw new Error('REST compatibility fixture did not return a table ID');
      tableIdToDelete = tableId;
      const field = await createField(tableId, { name: 'Notes', type: FieldType.SingleLineText });
      const view = await createView(tableId, { name: 'Review', type: ViewType.Grid });
      const fields = { [field.id]: 'stored through the legacy URL' };
      const {
        records: [record],
      } = await createRecords(tableId, { records: [{ fields }] });
      expect(
        commands.table.mock.calls.map(([, command]) => command.tableName.toString())
      ).toContain(tableName);
      for (const command of [commands.field, commands.view, commands.record]) {
        expect(command.mock.calls.map(([, input]) => input.tableId.toString())).toContain(tableId);
      }

      const queries = {
        table: vi.spyOn(GetTableByIdHandler.prototype, 'handle'),
        field: vi.spyOn(ListFieldsHandler.prototype, 'handle'),
        view: vi.spyOn(GetViewHandler.prototype, 'handle'),
        record: vi.spyOn(ListTableRecordsHandler.prototype, 'handle'),
        fieldSnapshot: vi.spyOn(GetFieldSnapshotsHandler.prototype, 'handle'),
        viewSnapshot: vi.spyOn(GetViewSnapshotsHandler.prototype, 'handle'),
      };
      try {
        const tableData = { id: tableId, name: tableName, defaultViewId: table.views[0].id };
        const fieldData = { id: field.id, name: 'Notes', type: FieldType.SingleLineText };
        const viewData = { id: view.id, name: 'Review', type: ViewType.Grid };
        const recordData = { id: record.id, fields };
        expect(await getTable(baseId, tableId)).toMatchObject(tableData);
        expect(queries.table.mock.calls.map(([, query]) => query.tableId.toString())).toContain(
          tableId
        );
        expect(await getField(tableId, field.id)).toMatchObject(fieldData);
        expect(
          queries.field.mock.calls.map(([, query]) => query.fieldIds?.map(String))
        ).toContainEqual([field.id]);
        expect(await getView(tableId, view.id)).toMatchObject(viewData);
        expect(queries.view.mock.calls.map(([, query]) => query.viewId.toString())).toContain(
          view.id
        );
        expect(await getRecord(tableId, record.id)).toMatchObject(recordData);
        expect(
          queries.record.mock.calls.map(([, query]) => query.selectedRecordIds)
        ).toContainEqual([record.id]);
        queries.record.mockClear();

        // ShareDB uses the legacy snapshot HTTP routes. Table documents are host metadata;
        // field, view and record snapshots must dispatch their native v2 reads.
        const adapter = app.get(ShareDbAdapter);
        const readSnapshot = promisify(adapter.getSnapshot.bind(adapter));
        for (const [prefix, collectionId, data] of [
          [IdPrefix.Table, baseId, tableData],
          [IdPrefix.Field, tableId, fieldData],
          [IdPrefix.View, tableId, viewData],
          [IdPrefix.Record, tableId, recordData],
        ] as const) {
          const snapshot = await readSnapshot(`${prefix}_${collectionId}`, data.id, undefined, {
            cookie,
          });
          expect(snapshot).toMatchObject({ id: data.id, type: 'json0', data });
          expect(snapshot?.v).toBeGreaterThan(0);
        }
        expect(
          queries.fieldSnapshot.mock.calls.map(([, query]) => query.fieldIds.map(String))
        ).toContainEqual([field.id]);
        expect(
          queries.viewSnapshot.mock.calls.map(([, query]) => query.viewIds.map(String))
        ).toContainEqual([view.id]);
        expect(
          queries.record.mock.calls.map(([, query]) => query.selectedRecordIds)
        ).toContainEqual([record.id]);
      } finally {
        for (const query of Object.values(queries)) query.mockRestore();
      }
    } finally {
      for (const command of Object.values(commands)) command.mockRestore();
      if (previousForceV2 === undefined) delete process.env.FORCE_V2_ALL;
      else process.env.FORCE_V2_ALL = previousForceV2;
      if (tableIdToDelete) await permanentDeleteTable(baseId, tableIdToDelete, 200);
    }
  });
});
