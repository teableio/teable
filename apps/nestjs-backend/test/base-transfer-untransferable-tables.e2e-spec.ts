/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type { IAttachmentItem, ILinkFieldOptions } from '@teable/core';
import {
  DriverClient,
  FieldKeyType,
  FieldType,
  generateBaseNodeId,
  Relationship,
  ViewType,
} from '@teable/core';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import type { IBaseJson, INotifyVo, ITableFullVo } from '@teable/openapi';
import {
  axios,
  BaseNodeResourceType,
  duplicateBase,
  exportBase,
  getBaseNodeTree,
  getTableList,
  importBase,
} from '@teable/openapi';
import {
  ActorId,
  ImportCsvCommand,
  startOperationAttribution,
  v2CoreTokens,
  type ICommandBus,
  type ITableRecordRepository,
} from '@teable/v2-core';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import * as unzipper from 'unzipper';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { AttachmentsService } from '../src/features/attachments/attachments.service';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import { createAwaitWithEventWithResult } from './utils/event-promise';
import { getError } from './utils/get-error';
import {
  convertField,
  createBase,
  createField,
  createRecords,
  createTable,
  createView,
  getFields,
  getRecords,
  getViews,
  initApp,
  permanentDeleteBase,
  updateRecordByApi,
} from './utils/init-app';

/**
 * T8998: a base can hold tables nothing is left to carry — a table that is not
 * ready, that no operation owns any more, and whose physical table is gone (a
 * terminated create, an import whose operation was marked dead, a deletion that
 * dropped the storage and died). Whole-base duplicate and export must carry the
 * loadable tables and leave these out instead of failing or bringing them back as
 * empty tables, while tables that still hold rows or that an operation still owns,
 * however long ago it started, are never dropped silently.
 */
describe('Whole-base duplicate and export around unloadable tables (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let prisma: PrismaService;
  let dataDbClientManager: DataDbClientManager;
  const spaceId = globalThis.testConfig.spaceId;
  // Past the provision reconciler's default stale window (one hour).
  const twoHoursMs = 2 * 60 * 60 * 1000;
  const nextNumberViewName = 'Next number above 1';
  const archivedCountViewName = 'Archived count above 0';
  const archiveFlagViewName = 'Archive flag is false';
  const archiveLinkedViewName = 'Archive linked';
  // Each finds only O-1 in the source.
  const matchingViewNames = [
    nextNumberViewName,
    archivedCountViewName,
    archiveFlagViewName,
    archiveLinkedViewName,
  ];
  // Tables whose primary field is a boolean formula over their link into the left-out table.
  const flagTableNames = ['Flags by count', 'Flags by label'];
  const carriedTableNames = ['Customers', ...flagTableNames, 'Orders'];
  const userId = globalThis.testConfig.userId;
  const createdBaseIds: string[] = [];

  let sourceBaseId: string;
  let customers: ITableFullVo;
  let orders: ITableFullVo;
  let flagTableIds: string[];
  let leftOutTableIds: string[];

  const tableNames = async (baseId: string) =>
    (await getTableList(baseId)).data.map(({ name }) => name).sort();

  const tableNodeResourceIds = async (baseId: string) =>
    (await getBaseNodeTree(baseId)).data.nodes
      .filter(({ resourceType }) => resourceType === BaseNodeResourceType.Table)
      .map(({ resourceId }) => resourceId);

  const dropPhysicalTable = async (baseId: string, tableId: string) => {
    const { dbTableName } = await prisma.tableMeta.findUniqueOrThrow({
      where: { id: tableId },
      select: { dbTableName: true },
    });
    const knex = await dataDbClientManager.dataKnexForBase(baseId);
    // CASCADE also drops the foreign keys of links that point at the table.
    await knex.raw('DROP TABLE ?? CASCADE', [dbTableName]);
  };

  // Leaves the table's v2 schema operation as the only one, shaped like
  // production's: `startedAgoMs` back dates it past the stale window when its
  // writer is long gone.
  const replaceSchemaOperation = async (
    baseId: string,
    tableId: string,
    operation: {
      type: string;
      status: string;
      payload: Record<string, unknown>;
      startedAgoMs?: number;
    }
  ) => {
    const startedTime = new Date(Date.now() - (operation.startedAgoMs ?? 0));
    await prisma.schemaOperation.deleteMany({ where: { tableId } });
    await prisma.schemaOperation.create({
      data: {
        id: `sop${tableId}`,
        type: operation.type,
        status: operation.status,
        phase: 'metadata_pending',
        resourceType: 'table',
        resourceId: tableId,
        baseId,
        tableId,
        idempotencyKey: `t8998-${tableId}`,
        payload: { tableId, ...operation.payload },
        createdBy: userId,
        createdTime: startedTime,
        lastModifiedTime: startedTime,
      },
    });
  };

  const leaveTableWithoutStorage = async (
    baseId: string,
    tableId: string,
    provisionState: ProvisionState,
    operation: Parameters<typeof replaceSchemaOperation>[2],
    keepSidebarNode: boolean
  ) => {
    await replaceSchemaOperation(baseId, tableId, operation);
    await prisma.tableMeta.update({ where: { id: tableId }, data: { provisionState } });
    await dropPhysicalTable(baseId, tableId);
    if (keepSidebarNode) {
      // The sidebar adds a table's node when the tree is first read, so add it here.
      await prisma.baseNode.createMany({
        data: [
          {
            id: generateBaseNodeId(),
            baseId,
            resourceId: tableId,
            resourceType: BaseNodeResourceType.Table,
            order: 1,
            createdBy: userId,
          },
        ],
        skipDuplicates: true,
      });
    } else {
      await prisma.baseNode.deleteMany({
        where: { baseId, resourceType: BaseNodeResourceType.Table, resourceId: tableId },
      });
    }
  };

  const exportArchive = async (baseId: string) => {
    const awaitExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
      app.get(EventEmitterService),
      Events.BASE_EXPORT_COMPLETE
    );
    const { previewUrl } = await awaitExport(async () => {
      await exportBase(baseId);
    });
    const response = await fetch(appUrl + previewUrl);
    const directory = await unzipper.Open.buffer(Buffer.from(await response.arrayBuffer()));
    const entries = new Map<string, Buffer>();
    for (const file of directory.files) {
      if (file.type === 'File') entries.set(file.path, await file.buffer());
    }
    return { previewUrl, entries };
  };

  const importArchive = async (previewUrl: string) => {
    const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
      {
        // eslint-disable-next-line @typescript-eslint/naming-convention
        user: { id: userId, name: 'Test User', email: 'test@example.com', isAdmin: null },
      } as unknown as ClsStore,
      async () => app.get(AttachmentsService).uploadFromUrl(appUrl + previewUrl)
    );
    const { base } = (await importBase({ notify: notify as unknown as INotifyVo, spaceId })).data;
    createdBaseIds.push(base.id);
    return base.id;
  };

  const findTable = async (baseId: string, name: string) => {
    const table = (await getTableList(baseId)).data.find((candidate) => candidate.name === name);
    if (!table) throw new Error(`Table ${name} is missing from ${baseId}`);
    return table;
  };

  const findView = async (tableId: string, name: string) => {
    const view = (await getViews(tableId)).find((candidate) => candidate.name === name);
    if (!view) throw new Error(`View ${name} is missing from ${tableId}`);
    return view;
  };

  const viewTitles = async (tableId: string, viewName: string) => {
    const { records } = await getRecords(tableId, {
      fieldKeyType: FieldKeyType.Name,
      viewId: (await findView(tableId, viewName)).id,
    });
    return records.map(({ fields }) => fields.Title);
  };

  // R-1 links to Archived-1 and R-2 to nothing.
  const flagValues = async (tableId: string) => {
    const { records } = await getRecords(tableId, { fieldKeyType: FieldKeyType.Name });
    const byCode = new Map(records.map(({ fields }) => [fields.Code, fields['Has archive']]));
    return [byCode.get('R-1'), byCode.get('R-2')];
  };

  // Loadable tables keep their rows and their link; the relations into the
  // left-out table whose deletion dropped its storage degrade to text that keeps
  // the linked titles. A duplicate keeps a single number a number, so a formula
  // over it still computes and a view still compares it, and keeps a boolean as
  // the text "true" or "false", with its view conditions on that text. An import
  // keeps them all as text.
  const expectCarriedTables = async (
    baseId: string,
    withRecords: boolean,
    path: 'duplicate' | 'import'
  ) => {
    expect(await tableNames(baseId)).toEqual(carriedTableNames);
    const carriedTableIds = (await getTableList(baseId)).data.map(({ id }) => id);
    const copiedCustomers = await findTable(baseId, 'Customers');
    const copiedOrders = await findTable(baseId, 'Orders');
    const orderFields = await getFields(copiedOrders.id);
    const fieldType = (name: string) => orderFields.find((field) => field.name === name)?.type;
    const customerLink = orderFields.find(({ name }) => name === 'Customer')!;
    expect(customerLink.type).toBe(FieldType.Link);
    expect((customerLink.options as ILinkFieldOptions).foreignTableId).toBe(copiedCustomers.id);
    expect(fieldType('Archive')).toBe(FieldType.SingleLineText);
    const duplicate = path === 'duplicate';
    expect(fieldType('Archived count')).toBe(
      duplicate ? FieldType.Number : FieldType.SingleLineText
    );
    expect(fieldType('Next number')).toBe(duplicate ? FieldType.Formula : FieldType.SingleLineText);
    if (duplicate) {
      expect(fieldType('Archive flag')).toBe(FieldType.SingleLineText);
      // No condition compares the link's titles as before, so the view keeps none; the
      // preview names it.
      expect((await findView(copiedOrders.id, archiveLinkedViewName)).filter ?? null).toBeNull();
    }
    // Before reading the tree, which removes the nodes of tables it does not list.
    expect(
      await prisma.baseNode.count({
        where: {
          baseId,
          resourceType: BaseNodeResourceType.Table,
          resourceId: { notIn: carriedTableIds },
        },
      })
    ).toBe(0);
    expect((await tableNodeResourceIds(baseId)).sort()).toEqual([...carriedTableIds].sort());

    const { records } = await getRecords(copiedOrders.id, { fieldKeyType: FieldKeyType.Name });
    if (!withRecords) {
      expect(records).toHaveLength(0);
      return;
    }
    const byTitle = new Map(records.map((record) => [record.fields.Title, record.fields]));
    expect(byTitle.get('O-1')?.Customer).toMatchObject({ title: 'Alice' });
    expect(byTitle.get('O-2')?.Customer).toMatchObject({ title: 'Bob' });
    expect(byTitle.get('O-1')?.Archive).toBe('Archived-1');
    // Computed again from the number 1 in a duplicate, kept as text in an import, and
    // never "11", {Archived count} + 1 computed again from the text "1".
    expect(Number(byTitle.get('O-1')?.['Next number'])).toBe(2);
    if (!duplicate) return;
    expect(byTitle.get('O-1')?.['Archived count']).toBe(1);
    expect(byTitle.get('O-1')?.['Archive flag']).toBe('false');
    expect(byTitle.get('O-2')?.['Archive flag']).toBeUndefined();
    // As in the source, each finds only O-1: "is false" does not match O-2's empty cell.
    for (const viewName of matchingViewNames.filter((name) => name !== archiveLinkedViewName)) {
      expect(await viewTitles(copiedOrders.id, viewName)).toEqual(['O-1']);
    }
  };

  // Each flag table keeps a primary field v2 accepts, with its values: computed again
  // where it is still a formula, as the text "true" or "false" where it stopped computing.
  const expectFlagTables = async (
    baseId: string,
    withRecords: boolean,
    countFlagType: FieldType.Formula | FieldType.SingleLineText
  ) => {
    for (const [name, type] of [
      ['Flags by count', countFlagType],
      ['Flags by label', FieldType.SingleLineText],
    ] as const) {
      const table = await findTable(baseId, name);
      const primary = (await getFields(table.id)).find(({ isPrimary }) => isPrimary);
      expect(primary).toMatchObject({ name: 'Has archive', type });
      if (!withRecords) {
        expect((await getRecords(table.id)).records).toHaveLength(0);
        continue;
      }
      expect(await flagValues(table.id)).toEqual(
        type === FieldType.Formula ? [true, false] : ['true', 'false']
      );
    }
  };

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    appUrl = appCtx.appUrl;
    prisma = app.get(PrismaService);
    dataDbClientManager = app.get(DataDbClientManager);
    if (globalThis.testConfig.driver !== DriverClient.Pg) return;

    sourceBaseId = (await createBase({ spaceId, name: 'T8998 source' })).id;
    createdBaseIds.push(sourceBaseId);

    customers = await createTable(sourceBaseId, {
      name: 'Customers',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Alice' } }, { fields: { Name: 'Bob' } }],
    });
    const archived = await createTable(sourceBaseId, {
      name: 'Archived',
      fields: [{ name: 'Label', type: FieldType.SingleLineText }],
      records: [{ fields: { Label: 'Archived-1' } }],
    });
    orders = await createTable(sourceBaseId, {
      name: 'Orders',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [],
    });
    const customerLink = await createField(orders.id, {
      name: 'Customer',
      type: FieldType.Link,
      options: { relationship: Relationship.ManyOne, foreignTableId: customers.id },
    });
    const archiveLink = await createField(orders.id, {
      name: 'Archive',
      type: FieldType.Link,
      options: { relationship: Relationship.ManyOne, foreignTableId: archived.id },
    });
    const archivedCount = await createField(orders.id, {
      name: 'Archived count',
      type: FieldType.Rollup,
      options: { expression: 'countall({values})' },
      lookupOptions: {
        foreignTableId: archived.id,
        linkFieldId: archiveLink.id,
        lookupFieldId: archived.fields[0].id,
      },
    });
    const nextNumber = await createField(orders.id, {
      name: 'Next number',
      type: FieldType.Formula,
      options: { expression: `{${archivedCount.id}} + 1`, timeZone: 'UTC' },
    });
    // False with an archive and empty without one.
    const archiveFlag = await createField(orders.id, {
      name: 'Archive flag',
      type: FieldType.Formula,
      options: { expression: `IF({${archiveLink.id}}, FALSE, BLANK())`, timeZone: 'UTC' },
    });
    for (const [name, condition] of [
      [nextNumberViewName, { fieldId: nextNumber.id, operator: 'isGreater', value: 1 }],
      [archivedCountViewName, { fieldId: archivedCount.id, operator: 'isGreater', value: 0 }],
      [archiveFlagViewName, { fieldId: archiveFlag.id, operator: 'is', value: false }],
      [archiveLinkedViewName, { fieldId: archiveLink.id, operator: 'isNotEmpty', value: null }],
    ] as const) {
      await createView(orders.id, {
        type: ViewType.Grid,
        name,
        filter: { conjunction: 'and', filterSet: [condition] },
      });
    }
    await createRecords(orders.id, {
      fieldKeyType: FieldKeyType.Id,
      records: [
        {
          fields: {
            [orders.fields[0].id]: 'O-1',
            [customerLink.id]: { id: customers.records[0].id },
            [archiveLink.id]: { id: archived.records[0].id },
          },
        },
        {
          fields: {
            [orders.fields[0].id]: 'O-2',
            [customerLink.id]: { id: customers.records[1].id },
          },
        },
      ],
    });

    // Reading the rollup, the primary still computes in a copy; reading the lookup, a
    // copy keeps its values as text.
    flagTableIds = [];
    for (const [name, primaryExpression] of [
      ['Flags by count', (count: string) => `{${count}} > 0`],
      ['Flags by label', (_count: string, label: string) => `COUNTA({${label}}) > 0`],
    ] as const) {
      const table = await createTable(sourceBaseId, {
        name,
        fields: [
          { name: 'Has archive', type: FieldType.SingleLineText },
          { name: 'Code', type: FieldType.SingleLineText },
        ],
        records: [{ fields: { Code: 'R-1' } }, { fields: { Code: 'R-2' } }],
      });
      const link = await createField(table.id, {
        name: 'Archive',
        type: FieldType.Link,
        options: { relationship: Relationship.ManyOne, foreignTableId: archived.id },
      });
      const lookupOptions = {
        foreignTableId: archived.id,
        linkFieldId: link.id,
        lookupFieldId: archived.fields[0].id,
      };
      const count = await createField(table.id, {
        name: 'Archived count',
        type: FieldType.Rollup,
        options: { expression: 'countall({values})' },
        lookupOptions,
      });
      const label = await createField(table.id, {
        name: 'Archive label',
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions,
      });
      await updateRecordByApi(table.id, table.records[0].id, link.id, {
        id: archived.records[0].id,
      });
      await convertField(table.id, table.fields[0].id, {
        name: 'Has archive',
        type: FieldType.Formula,
        options: { expression: primaryExpression(count.id, label.id), timeZone: 'UTC' },
      });
      flagTableIds.push(table.id);
    }

    const terminatedCreate = await createTable(sourceBaseId, {
      name: 'Terminated create',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [],
    });
    await leaveTableWithoutStorage(
      sourceBaseId,
      terminatedCreate.id,
      ProvisionState.pending,
      { type: 'table.create', status: 'dead', payload: {}, startedAgoMs: twoHoursMs },
      true
    );
    // Like production's stuck CSV imports once their operations are marked dead:
    // no receipt to resume from, and no storage.
    const stuckImport = await createTable(sourceBaseId, {
      name: 'Stuck import',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [],
    });
    await leaveTableWithoutStorage(
      sourceBaseId,
      stuckImport.id,
      ProvisionState.pending,
      {
        type: 'table.import',
        status: 'dead',
        payload: { source: 'csv' },
        startedAgoMs: twoHoursMs,
      },
      false
    );
    // A deletion that dropped the storage of a table a loadable table still links
    // to, then died. The linked titles and the computed values are settled before the drop.
    await vi.waitFor(
      async () => {
        const { records } = await getRecords(orders.id, { fieldKeyType: FieldKeyType.Name });
        const first = records.find(({ fields }) => fields.Title === 'O-1');
        const second = records.find(({ fields }) => fields.Title === 'O-2');
        expect(first?.fields.Archive).toMatchObject({ title: 'Archived-1' });
        expect(first?.fields['Archived count']).toBe(1);
        expect(first?.fields['Next number']).toBe(2);
        expect(first?.fields['Archive flag']).toBe(false);
        expect(second?.fields).not.toHaveProperty('Archive flag');
        for (const tableId of flagTableIds) {
          expect(await flagValues(tableId)).toEqual([true, false]);
        }
      },
      { timeout: 30_000, interval: 200 }
    );
    for (const viewName of matchingViewNames) {
      expect(await viewTitles(orders.id, viewName)).toEqual(['O-1']);
    }
    await leaveTableWithoutStorage(
      sourceBaseId,
      archived.id,
      ProvisionState.deleting,
      { type: 'table.delete', status: 'dead', payload: {}, startedAgoMs: twoHoursMs },
      true
    );
    leftOutTableIds = [terminatedCreate.id, stuckImport.id, archived.id];
    const staleNodes = await prisma.baseNode.findMany({
      where: {
        baseId: sourceBaseId,
        resourceType: BaseNodeResourceType.Table,
        resourceId: { in: leftOutTableIds },
      },
      select: { resourceId: true },
    });
    expect(staleNodes.map(({ resourceId }) => resourceId).sort()).toEqual(
      [terminatedCreate.id, archived.id].sort()
    );
  });

  afterAll(async () => {
    for (const baseId of createdBaseIds) {
      await permanentDeleteBase(baseId);
    }
    await app.close();
  });

  if (globalThis.testConfig.driver !== DriverClient.Pg) {
    it.skip('requires PostgreSQL', () => undefined);
    return;
  }

  it('duplicates the loadable tables with their records and links', async () => {
    const copy = (
      await duplicateBase({
        fromBaseId: sourceBaseId,
        spaceId,
        name: 'T8998 copy',
        withRecords: true,
      })
    ).data;
    createdBaseIds.push(copy.id);

    await expectCarriedTables(copy.id, true, 'duplicate');
    await expectFlagTables(copy.id, true, FieldType.Formula);
  });

  it('duplicates only the structure of the loadable tables', async () => {
    const copy = (
      await duplicateBase({
        fromBaseId: sourceBaseId,
        spaceId,
        name: 'T8998 structure copy',
        withRecords: false,
      })
    ).data;
    createdBaseIds.push(copy.id);

    await expectCarriedTables(copy.id, false, 'duplicate');
    await expectFlagTables(copy.id, false, FieldType.Formula);
  });

  it('exports a duplicate and imports it with the primary fields it kept', async () => {
    const copy = (
      await duplicateBase({
        fromBaseId: sourceBaseId,
        spaceId,
        name: 'T8998 copy to export',
        withRecords: true,
      })
    ).data;
    createdBaseIds.push(copy.id);
    const { previewUrl } = await exportArchive(copy.id);

    const importedBaseId = await importArchive(previewUrl);
    await expectFlagTables(importedBaseId, true, FieldType.Formula);
  });

  it('names in the duplicate preview each view that loses filter conditions', async () => {
    const { data } = await axios.post('/v2/operations/preview', {
      operation: 'base.duplicate',
      input: { fromBaseId: sourceBaseId, spaceId, name: 'T8998 preview', withRecords: true },
      options: { detail: 'full' },
    });

    const effects = (
      data.data.effects as Array<{
        code: string;
        resource?: { name?: string };
        relatedResources?: Array<{ kind: string; name?: string }>;
      }>
    ).filter(({ code }) => code === 'base.duplicate.view.filter_conditions_removed');
    expect(
      effects.map(({ resource, relatedResources }) => [
        resource?.name,
        relatedResources?.find(({ kind }) => kind === 'table')?.name,
      ])
    ).toEqual([[archiveLinkedViewName, 'Orders']]);
  });

  it('exports without the unloadable tables and imports the rest', async () => {
    const { previewUrl, entries } = await exportArchive(sourceBaseId);

    const structure = JSON.parse(entries.get('structure.json')!.toString('utf-8')) as IBaseJson;
    expect(structure.tables.map(({ id }) => id).sort()).toEqual(
      [customers.id, orders.id, ...flagTableIds].sort()
    );
    expect(
      structure.nodes.filter(({ resourceId }) => leftOutTableIds.includes(resourceId))
    ).toEqual([]);
    for (const tableId of leftOutTableIds) {
      expect(entries.has(`tables/${tableId}.csv`)).toBe(false);
    }

    const importedBaseId = await importArchive(previewUrl);
    await expectCarriedTables(importedBaseId, true, 'import');
    const importedOrders = await findTable(importedBaseId, 'Orders');
    // Numeric comparisons and boolean equality no longer apply to archived text.
    const flag = (await getFields(importedOrders.id)).find(({ name }) => name === 'Archive flag');
    expect(flag?.type).toBe(FieldType.SingleLineText);
    for (const name of [archivedCountViewName, nextNumberViewName, archiveFlagViewName]) {
      expect((await findView(importedOrders.id, name)).filter ?? null).toBeNull();
      expect((await viewTitles(importedOrders.id, name)).sort()).toEqual(['O-1', 'O-2']);
    }
    expect(await viewTitles(importedOrders.id, archiveLinkedViewName)).toEqual(['O-1']);
  });

  it('keeps a CSV import that is still writing past the stale window', async () => {
    const baseId = (await createBase({ spaceId, name: 'T8998 slow CSV' })).id;
    createdBaseIds.push(baseId);
    await createTable(baseId, {
      name: 'Existing',
      fields: [{ type: FieldType.SingleLineText, name: 'Name' }],
      records: [],
    });

    const tableName = 'Active CSV';
    const container = await app.get(V2ContainerService).getContainerForBase(baseId);
    const bus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const repo = container.resolve<ITableRecordRepository>(v2CoreTokens.tableRecordRepository);
    const command = ImportCsvCommand.createFromString({
      baseId,
      tableName,
      csvData: 'Name\nAlice\nBob',
    })._unsafeUnwrap();
    const insertManyStream = repo.insertManyStream.bind(repo);
    let signalInserted!: () => void;
    let resume!: () => void;
    const inserted = new Promise<void>((resolve) => (signalInserted = resolve));
    const released = new Promise<void>((resolve) => (resume = resolve));
    // Holds the import's data transaction, which also creates the table, after
    // both rows are written and before it commits.
    const hook = vi
      .spyOn(repo, 'insertManyStream')
      .mockImplementation(async (ctx, table, ...args) => {
        const result = await insertManyStream(ctx, table, ...args);
        if (table.name().toString() === tableName && result.isOk()) {
          signalInserted();
          await released;
        }
        return result;
      });
    vi.stubEnv('TABLE_PROVISION_RECONCILIATION_STALE_MS', '50');
    vi.stubEnv('V2_TABLE_PROVISION_READY_WAIT_MS', '50');
    const importing = bus.execute(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create(userId)._unsafeUnwrap(),
      },
      command
    );
    try {
      await Promise.race([
        inserted,
        importing.then((result) => {
          throw new Error(result.isErr() ? result.error.message : 'Import did not pause');
        }),
      ]);
      // Past the stale window, with the import still writing.
      await new Promise((resolve) => setTimeout(resolve, 150));

      let copyId: string | undefined;
      const error = await getError(async () => {
        const copy = (
          await duplicateBase({
            fromBaseId: baseId,
            spaceId,
            name: 'T8998 slow CSV copy',
            withRecords: true,
          })
        ).data;
        copyId = copy.id;
        createdBaseIds.push(copy.id);
      });
      // Failing is safe; a copy that succeeds must carry the table.
      if (copyId) {
        expect(await tableNames(copyId)).toContain(tableName);
      } else {
        expect(error?.status).toBeGreaterThanOrEqual(400);
      }
      const { entries } = await exportArchive(baseId);
      const structure = JSON.parse(entries.get('structure.json')!.toString('utf-8')) as IBaseJson;
      expect(structure.tables.map(({ name }) => name)).toContain(tableName);
    } finally {
      resume();
      hook.mockRestore();
      vi.unstubAllEnvs();
      (await importing)._unsafeUnwrap();
    }
    const imported = await findTable(baseId, tableName);
    const { records } = await getRecords(imported.id, { fieldKeyType: FieldKeyType.Name });
    expect(records.map(({ fields }) => fields.Name).sort()).toEqual(['Alice', 'Bob']);
  });

  it('keeps tables that still hold rows or that an operation still owns', async () => {
    const baseId = (await createBase({ spaceId, name: 'T8998 kept tables source' })).id;
    createdBaseIds.push(baseId);
    // Storage present while pending: a create whose ready write has not landed yet.
    const repairing = await createTable(baseId, {
      name: 'Repairing',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'still here' } }],
    });
    await prisma.tableMeta.update({
      where: { id: repairing.id },
      data: { provisionState: ProvisionState.pending },
    });
    // An error table that keeps its rows, like production's tables a dead table.update left.
    const broken = await createTable(baseId, {
      name: 'Broken',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'kept rows' } }],
    });
    await prisma.tableMeta.update({
      where: { id: broken.id },
      data: { provisionState: ProvisionState.error },
    });
    // A CSV import still writing past the stale window: its operation stays
    // untouched and its storage is not committed until the records are in.
    const importing = await createTable(baseId, {
      name: 'Importing',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [],
    });
    await leaveTableWithoutStorage(
      baseId,
      importing.id,
      ProvisionState.pending,
      {
        type: 'table.import',
        status: 'pending',
        payload: { source: 'csv', receiptId: 'rcpT8998' },
        startedAgoMs: twoHoursMs,
      },
      true
    );
    // A deletion still running: it may roll back and leave the rows in place.
    const deleting = await createTable(baseId, {
      name: 'Deleting',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'not gone yet' } }],
    });
    await replaceSchemaOperation(baseId, deleting.id, {
      type: 'table.delete',
      status: 'running',
      payload: {},
    });
    await prisma.tableMeta.update({
      where: { id: deleting.id },
      data: { provisionState: ProvisionState.deleting },
    });

    const { entries } = await exportArchive(baseId);
    const structure = JSON.parse(entries.get('structure.json')!.toString('utf-8')) as IBaseJson;
    expect(structure.tables.map(({ id }) => id).sort()).toEqual(
      [repairing.id, broken.id, importing.id, deleting.id].sort()
    );
    expect(entries.get(`tables/${repairing.id}.csv`)?.toString('utf-8')).toContain('still here');
    expect(entries.get(`tables/${broken.id}.csv`)?.toString('utf-8')).toContain('kept rows');
    expect(entries.get(`tables/${deleting.id}.csv`)?.toString('utf-8')).toContain('not gone yet');

    // A duplicate still fails rather than copying without them.
    const previousWait = process.env.V2_TABLE_PROVISION_READY_WAIT_MS;
    process.env.V2_TABLE_PROVISION_READY_WAIT_MS = '50';
    try {
      const error = await getError(() =>
        duplicateBase({
          fromBaseId: baseId,
          spaceId,
          name: 'T8998 kept tables copy',
          withRecords: false,
        })
      );
      expect(error?.status).toBeGreaterThanOrEqual(400);
    } finally {
      if (previousWait === undefined) delete process.env.V2_TABLE_PROVISION_READY_WAIT_MS;
      else process.env.V2_TABLE_PROVISION_READY_WAIT_MS = previousWait;
    }
  });
});
