/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable @typescript-eslint/naming-convention */
import type { INestApplication } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FieldKeyType, FieldType, Relationship, RowHeightLevel, ViewType } from '@teable/core';
import type { ILinkFieldOptions } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ICreateTableRo } from '@teable/openapi';
import {
  BaseNodeResourceType,
  getBaseNodeTree,
  getTableDeleteReferences,
  updateTableDescription,
  updateTableIcon,
  updateTableName,
  createTable as apiCreateTable,
  deleteTable as apiDeleteTable,
  axios,
} from '@teable/openapi';
import { v2RecordRepositoryPostgresTokens } from '@teable/v2-adapter-table-repository-postgres';
import type { ComputedUpdateWorker } from '@teable/v2-adapter-table-repository-postgres';
import { DB_PROVIDER_SYMBOL } from '../src/db-provider/db.provider';
import type { IDbProvider } from '../src/db-provider/db.provider.interface';
import { Events } from '../src/event-emitter/events';
import type {
  FieldCreateEvent,
  TableCreateEvent,
  ViewCreateEvent,
  RecordCreateEvent,
} from '../src/event-emitter/events';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { getError } from './utils/get-error';
import {
  createField,
  createRecords,
  createTable,
  permanentDeleteTable,
  getFields,
  getRecords,
  getTable,
  initApp,
  createBase,
  permanentDeleteBase,
  updateRecord,
} from './utils/init-app';

const isForceV2 = process.env.FORCE_V2_ALL === 'true';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const assertData: ICreateTableRo = {
  name: 'Project Management',
  description: 'A table for managing projects',
  fields: [
    {
      name: 'Project Name',
      description: 'The name of the project',
      type: FieldType.SingleLineText,
    },
    {
      name: 'Project Description',
      description: 'A brief description of the project',
      type: FieldType.SingleLineText,
    },
    {
      name: 'Project Status',
      description: 'The current status of the project',
      type: FieldType.SingleSelect,
      options: {
        choices: [
          {
            name: 'Not Started',
            color: 'gray',
          },
          {
            name: 'In Progress',
            color: 'blue',
          },
          {
            name: 'Completed',
            color: 'green',
          },
        ],
      },
    },
    {
      name: 'Start Date',
      description: 'The date the project started',
      type: FieldType.Date,
    },
    {
      name: 'End Date',
      description: 'The date the project is expected to end',
      type: FieldType.Date,
    },
  ],
  views: [
    {
      name: 'Grid View',
      description: 'A grid view of all projects',
      type: ViewType.Grid,
      options: {
        rowHeight: RowHeightLevel.Short,
      },
    },
    {
      name: 'Kanban View',
      description: 'A kanban view of all projects',
      type: ViewType.Kanban,
      options: {
        stackFieldId: 'Project Status',
        isFieldNameHidden: true,
        isEmptyStackHidden: true,
      },
    },
  ],
  records: [
    {
      fields: {
        'Project Name': 'Project A',
        'Project Description': 'A project to develop a new product',
        'Project Status': 'Not Started',
      },
    },
    {
      fields: {
        'Project Name': 'Project B',
        'Project Description': 'A project to improve customer service',
        'Project Status': 'In Progress',
      },
    },
  ],
};

describe('OpenAPI TableController (e2e)', () => {
  let app: INestApplication;
  let tableId = '';
  let dbProvider: IDbProvider;
  let event: EventEmitter2;
  let v2ContainerService: V2ContainerService;

  const baseId = globalThis.testConfig.baseId;
  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    dbProvider = app.get(DB_PROVIDER_SYMBOL);
    event = app.get(EventEmitter2);
    v2ContainerService = app.get(V2ContainerService);
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(async () => {
    if (tableId) {
      await permanentDeleteTable(baseId, tableId);
      tableId = '';
    }
  });

  async function processV2Outbox(times = 1): Promise<void> {
    if (!isForceV2) return;

    const container = await v2ContainerService.getContainer();
    const worker = container.resolve<ComputedUpdateWorker>(
      v2RecordRepositoryPostgresTokens.computedUpdateWorker
    );

    for (let i = 0; i < times; i++) {
      const maxIterations = 100;
      let iterations = 0;

      while (iterations < maxIterations) {
        const result = await worker.runOnce({
          workerId: 'table-delete-test-worker',
          limit: 100,
        });

        if (result.isErr()) {
          throw new Error(`Outbox processing failed: ${result.error.message}`);
        }

        if (result.value === 0) {
          break;
        }

        iterations++;
      }
    }
  }

  async function waitForDeleteTableCleanup(
    targetTableId: string,
    options: {
      twoWayLinkFieldId: string;
      oneWayLinkFieldId: string;
      lookupFieldId: string;
      rollupFieldId: string;
    }
  ) {
    const maxRetries = isForceV2 ? 40 : 1;

    for (let i = 0; i < maxRetries; i++) {
      if (isForceV2) {
        await processV2Outbox();
      }

      const fields = await getFields(targetTableId);
      const { records } = await getRecords(targetTableId, { fieldKeyType: FieldKeyType.Id });
      const twoWayLinkField = fields.find((field) => field.id === options.twoWayLinkFieldId);
      const oneWayLinkField = fields.find((field) => field.id === options.oneWayLinkFieldId);
      const lookupField = fields.find((field) => field.id === options.lookupFieldId);
      const rollupField = fields.find((field) => field.id === options.rollupFieldId);

      const deleteSettled =
        twoWayLinkField?.type === FieldType.SingleLineText &&
        oneWayLinkField?.type === FieldType.SingleLineText &&
        Boolean(lookupField?.hasError) &&
        Boolean(rollupField?.hasError);

      if (deleteSettled) {
        return { fields, records };
      }

      await sleep(100);
    }

    const fields = await getFields(targetTableId);
    const { records } = await getRecords(targetTableId, { fieldKeyType: FieldKeyType.Id });
    return { fields, records };
  }

  it('/api/table/ (POST) with assertData data', async () => {
    let eventCount = 0;
    event.once(Events.TABLE_CREATE, async (payload: TableCreateEvent) => {
      expect(payload).toBeDefined();
      expect(payload.name).toBe(Events.TABLE_CREATE);
      expect(payload?.payload).toBeDefined();
      expect(payload?.payload?.baseId).toBeDefined();
      expect(payload?.payload?.table).toBeDefined();
      eventCount++;
    });

    event.once(Events.TABLE_FIELD_CREATE, async (payload: FieldCreateEvent) => {
      expect(payload).toBeDefined();
      expect(payload.name).toBe(Events.TABLE_FIELD_CREATE);
      expect(payload?.payload).toBeDefined();
      expect(payload?.payload?.tableId).toBeDefined();
      expect(payload?.payload?.field).toHaveLength(5);
      eventCount++;
    });

    event.once(Events.TABLE_VIEW_CREATE, async (payload: ViewCreateEvent) => {
      expect(payload).toBeDefined();
      expect(payload.name).toBe(Events.TABLE_VIEW_CREATE);
      expect(payload?.payload).toBeDefined();
      expect(payload?.payload?.tableId).toBeDefined();
      expect(payload?.payload?.view).toHaveLength(2);
      eventCount++;
    });

    event.once(Events.TABLE_RECORD_CREATE, async (payload: RecordCreateEvent) => {
      expect(payload).toBeDefined();
      expect(payload.name).toBe(Events.TABLE_RECORD_CREATE);
      expect(payload?.payload).toBeDefined();
      expect(payload?.payload?.tableId).toBeDefined();
      expect(payload?.payload?.record).toHaveLength(2);
      eventCount++;
    });

    const result = await createTable(baseId, assertData);

    tableId = result.id;
    const recordResult = await getRecords(tableId);

    expect(recordResult.records).toHaveLength(2);
    expect(eventCount).toBe(isForceV2 ? 0 : 4);
  });

  it('/api/table/ (POST) empty', async () => {
    // Use the raw API client: the API no longer seeds default records when the
    // payload omits records (T6947) — the 3-empty-row default is a UI concern.
    const result = (await apiCreateTable(baseId, { name: 'new table' })).data;

    tableId = result.id;
    const recordResult = await getRecords(tableId);
    expect(recordResult.records).toHaveLength(0);
  });

  it('should invalidate base-node tree cache after table creation', async () => {
    const isolatedBase = await createBase({
      spaceId: globalThis.testConfig.spaceId,
      name: `base-node-cache-${Date.now()}`,
    });

    try {
      const initialTree = await getBaseNodeTree(isolatedBase.id).then((res) => res.data);
      const initialTableNodeIds = new Set(
        initialTree.nodes
          .filter((node) => node.resourceType === BaseNodeResourceType.Table)
          .map((node) => node.resourceId)
      );

      const createdTable = await createTable(isolatedBase.id, {
        name: 'cache invalidation table',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        views: [{ name: 'Grid view', type: ViewType.Grid }],
        records: [],
      });

      const refreshedTree = await getBaseNodeTree(isolatedBase.id).then((res) => res.data);
      const createdNode = refreshedTree.nodes.find(
        (node) =>
          node.resourceType === BaseNodeResourceType.Table && node.resourceId === createdTable.id
      );

      expect(initialTableNodeIds.has(createdTable.id)).toBe(false);
      expect(createdNode).toBeDefined();
    } finally {
      await permanentDeleteBase(isolatedBase.id);
    }
  });

  it('should refresh table lastModifyTime when add a record', async () => {
    const result = await createTable(baseId, { name: 'new table' });
    tableId = result.id;

    await createRecords(tableId, {
      records: [{ fields: {} }],
    });

    const tableResult = await getTable(baseId, tableId);
    const currTime = tableResult.lastModifiedTime;
    expect(new Date(currTime!).getTime() > 0).toBeTruthy();
  });

  it('should create table with add a record', async () => {
    const timeStr = new Date().getTime() + '';
    const result = await createTable(baseId, {
      name: 'new table',
      dbTableName: 'my_awesome_table_name' + timeStr,
    });

    tableId = result.id;

    const tableResult = await getTable(baseId, tableId);

    expect(tableResult.dbTableName).toEqual(
      dbProvider.joinDbTableName(baseId, 'my_awesome_table_name' + timeStr)
    );
  });

  describe('dbTableName on the v2 create routes', () => {
    const relationExists = async (qualifiedName: string) => {
      const rows = await app
        .get(PrismaService)
        .$queryRawUnsafe<{ found: boolean }[]>(
          'SELECT to_regclass($1) IS NOT NULL AS found',
          qualifiedName
        );
      return rows[0]?.found ?? false;
    };
    const baseTableCount = () =>
      app.get(PrismaService).tableMeta.count({ where: { baseId, deletedTime: null } });

    it.each([
      ['another schema', 'public.v2_foreign_schema_table'],
      ['another base schema', `bse${'x'.repeat(16)}.v2_foreign_schema_table`],
      ['a nested name', `${baseId}.v2_nested.table`],
      ['a quote', `v2_bad'name`],
    ])('refuses a dbTableName with %s', async (_label, dbTableName) => {
      const before = await baseTableCount();

      const error = await getError(() =>
        axios.post('/v2/tables/create', { baseId, name: 'refused v2 table', dbTableName })
      );
      const batchError = await getError(() =>
        axios.post('/v2/tables/createTables', {
          baseId,
          tables: [{ name: 'refused v2 batch table', dbTableName }],
        })
      );

      expect(error?.status).toBe(400);
      expect(batchError?.status).toBe(400);
      expect(await baseTableCount()).toBe(before);
      expect(await relationExists('public.v2_foreign_schema_table')).toBe(false);
    });

    const baseMetaCount = () => app.get(PrismaService).tableMeta.count({ where: { baseId } });

    it('refuses a dbTableName another table uses, alone or twice in one batch', async () => {
      const name = `v2_taken_table_${Date.now()}`;
      const res = await axios.post<{ data: { table: { id: string } } }>('/v2/tables/create', {
        baseId,
        name: 'taken v2 table',
        dbTableName: name,
      });
      tableId = res.data.data.table.id;
      const twice = `v2_twice_table_${Date.now()}`;
      const before = await baseMetaCount();

      const single = await getError(() =>
        axios.post('/v2/tables/create', { baseId, name: 'same v2 table', dbTableName: name })
      );
      const batch = await getError(() =>
        axios.post('/v2/tables/createTables', {
          baseId,
          tables: [{ name: 'same v2 batch table', dbTableName: name }],
        })
      );
      const repeated = await getError(() =>
        axios.post('/v2/tables/createTables', {
          baseId,
          tables: [
            { name: 'first v2 batch table', dbTableName: twice },
            { name: 'second v2 batch table', dbTableName: twice },
          ],
        })
      );

      expect([single?.status, batch?.status, repeated?.status]).toEqual([400, 400, 400]);
      expect(await baseMetaCount()).toBe(before);
      expect(await relationExists(`"${baseId}"."${twice}"`)).toBe(false);
      expect((await getTable(baseId, tableId)).dbTableName).toBe(
        dbProvider.joinDbTableName(baseId, name)
      );
    });

    it('refuses a dbTableName a many-to-many link stores its junction in', async () => {
      const host = await createTable(baseId, { name: 'junction host' });
      const foreign = await createTable(baseId, { name: 'junction foreign' });
      try {
        const link = await createField(host.id, {
          type: FieldType.Link,
          options: { relationship: Relationship.ManyMany, foreignTableId: foreign.id },
        });
        const junction = (link.options as ILinkFieldOptions).fkHostTableName;
        const junctionName = junction.slice(junction.indexOf('.') + 1);
        expect(junctionName.startsWith('junction_')).toBe(true);
        const before = await baseMetaCount();

        const single = await getError(() =>
          axios.post('/v2/tables/create', {
            baseId,
            name: 'v2 table on a junction',
            dbTableName: junctionName,
          })
        );
        const batch = await getError(() =>
          axios.post('/v2/tables/createTables', {
            baseId,
            tables: [{ name: 'v2 batch table on a junction', dbTableName: junctionName }],
          })
        );

        expect([single?.status, batch?.status]).toEqual([400, 400]);
        expect(await baseMetaCount()).toBe(before);
        expect(await relationExists(`"${baseId}"."${junctionName}"`)).toBe(true);
      } finally {
        await permanentDeleteTable(baseId, host.id);
        await permanentDeleteTable(baseId, foreign.id);
      }
    });

    it('creates a bare dbTableName in the base schema', async () => {
      const name = `v2_bare_table_${Date.now()}`;

      const res = await axios.post<{ data: { table: { id: string } } }>('/v2/tables/create', {
        baseId,
        name: 'bare v2 table',
        dbTableName: name,
      });
      tableId = res.data.data.table.id;

      const table = await getTable(baseId, tableId);
      expect(table.dbTableName).toBe(dbProvider.joinDbTableName(baseId, name));
      expect(await relationExists(`"${baseId}"."${name}"`)).toBe(true);
      expect(await relationExists(`public."${name}"`)).toBe(false);
    });
  });

  it('should create table with ordered fields', async () => {
    const table = await createTable(baseId, {
      name: 'ordered fields table',
      fields: [
        {
          name: 'Single line text',
          type: FieldType.SingleLineText,
        },
        {
          name: 'Formula',
          options: {
            expression: '1 + 1',
          },
          type: FieldType.Formula,
        },
        {
          name: 'Long text',
          type: FieldType.LongText,
        },
      ],
    });

    const tableResult = await getTable(baseId, table.id, { includeContent: true });
    const fields = tableResult.fields!;

    expect(fields.length).toEqual(3);
    expect(fields[0].type).toEqual(FieldType.SingleLineText);
    expect(fields[1].type).toEqual(FieldType.Formula);
    expect(fields[2].type).toEqual(FieldType.LongText);
  });

  it('should reject createTable when first field has unsupported primary type', async () => {
    // Without the fix, the service would auto-promote a checkbox first field to primary
    // (bypassing prepareCreateFields validation), persisting a bad-type primary.
    await expect(
      createTable(baseId, {
        name: 'bad primary table',
        fields: [
          { name: 'Done', type: FieldType.Checkbox },
          { name: 'Note', type: FieldType.SingleLineText },
        ],
      })
    ).rejects.toThrow(/primary/i);
  });

  it('should update table simple properties', async () => {
    const result = await createTable(baseId, {
      name: 'table',
    });

    tableId = result.id;

    await updateTableName(baseId, tableId, { name: 'newTableName' });
    await updateTableDescription(baseId, tableId, { description: 'newDescription' });
    await updateTableIcon(baseId, tableId, { icon: '😀' });

    const table = await getTable(baseId, tableId);

    expect(table.name).toEqual('newTableName');
    expect(table.description).toEqual('newDescription');
    expect(table.icon).toEqual('😀');

    await updateTableIcon(baseId, tableId, { icon: null });

    const tableAfterIconRemoved = await getTable(baseId, tableId);
    expect(tableAfterIconRemoved.icon).toBeFalsy();
  });

  it('should delete table and clean up link and lookup fields', async () => {
    const table1 = await createTable(baseId, {
      fields: [
        {
          name: 'name',
          type: FieldType.SingleLineText,
        },
        {
          name: 'other',
          type: FieldType.SingleLineText,
        },
      ],
      records: [
        {
          fields: {
            name: 'A',
            other: 'Other',
          },
        },
        {
          fields: {
            name: 'B',
          },
        },
      ],
    });

    const table2 = await createTable(baseId, {
      fields: [
        {
          name: 'name',
          type: FieldType.SingleLineText,
        },
      ],
    });
    tableId = table2.id;

    const twoWayLinkRo = {
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyMany,
        foreignTableId: table1.id,
      },
    };

    const oneWayLinkRo = {
      type: FieldType.Link,
      options: {
        relationship: Relationship.OneOne,
        foreignTableId: table1.id,
        isOneWay: true,
      },
    };

    const twoWayLink = await createField(table2.id, twoWayLinkRo);
    const oneWayLink = await createField(table2.id, oneWayLinkRo);

    const lookupFieldRo = {
      type: FieldType.SingleLineText,
      isLookup: true,
      lookupOptions: {
        foreignTableId: table1.id,
        lookupFieldId: table1.fields[1].id,
        linkFieldId: twoWayLink.id,
      },
    };

    const rollupFieldRo = {
      type: FieldType.Rollup,
      options: {
        expression: 'countall({values})',
      },
      lookupOptions: {
        foreignTableId: table1.id,
        lookupFieldId: table1.fields[1].id,
        linkFieldId: twoWayLink.id,
      },
    };

    const lookupField = await createField(table2.id, lookupFieldRo);
    const rollupField = await createField(table2.id, rollupFieldRo);
    const lookupFieldId = lookupField.id;
    const rollupFieldId = rollupField.id;

    await updateRecord(table2.id, table2.records[0].id, {
      record: {
        fields: {
          [twoWayLink.id]: [{ id: table1.records[0].id }],
          [oneWayLink.id]: { id: table1.records[0].id },
        },
      },
      fieldKeyType: FieldKeyType.Id,
    });

    const deleteReferences = await getTableDeleteReferences(baseId, table1.id);
    expect(deleteReferences.data.dependentFields.map((field) => field.id)).toEqual(
      expect.arrayContaining([twoWayLink.id, oneWayLink.id])
    );

    await apiDeleteTable(baseId, table1.id);
    // v1 and v2 convert inbound link fields to text as soon as the table is
    // trashed, so leftover cells stay readable instead of pointing at a missing table.

    const { fields, records } = await waitForDeleteTableCleanup(table2.id, {
      twoWayLinkFieldId: twoWayLink.id,
      oneWayLinkFieldId: oneWayLink.id,
      lookupFieldId,
      rollupFieldId,
    });
    const twoWayLinkField = fields.find((field) => field.id === twoWayLink.id);
    const oneWayLinkField = fields.find((field) => field.id === oneWayLink.id);
    const refreshedLookupField = fields.find((field) => field.id === lookupFieldId);
    const refreshedRollupField = fields.find((field) => field.id === rollupFieldId);

    expect(twoWayLinkField?.type).toEqual(FieldType.SingleLineText);
    expect(refreshedLookupField?.hasError).toBeTruthy();
    expect(refreshedRollupField?.hasError).toBeTruthy();
    expect(records[0].fields[twoWayLink.id]).toEqual('A');
    if (isForceV2) {
      expect(oneWayLinkField?.type).toEqual(FieldType.SingleLineText);
      expect(records[0].fields[oneWayLink.id]).toEqual('A');
    }
  });
});
