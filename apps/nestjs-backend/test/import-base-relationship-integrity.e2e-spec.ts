/* eslint-disable @typescript-eslint/naming-convention */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import type { IAttachmentItem, IFieldVo, ILinkFieldOptions } from '@teable/core';
import {
  FieldKeyType,
  FieldType,
  NotificationSeverityEnum,
  NotificationTypeEnum,
  Relationship,
  Role,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  IBaseJson,
  IImportBaseVo,
  INotifyVo,
  ITableFullVo,
  IV2SchemaIntegrityCheckResult,
  IV2SchemaIntegrityRepairResult,
} from '@teable/openapi';
import { emailSpaceInvitation, exportBase, getFields, getTableList } from '@teable/openapi';
import { resolvePostgresDbOrTx, v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { type ITableRecordRepository, v2CoreTokens } from '@teable/v2-core';
import archiver from 'archiver';
import { stringify } from 'csv-stringify/sync';
import { type Kysely, sql } from 'kysely';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import Papa from 'papaparse';
import { Client } from 'pg';
import * as unzipper from 'unzipper';
import { postgresAddForeignKeyNotValidSql } from '../src/db-provider/postgres-fk-delete-action';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { AttachmentsService } from '../src/features/attachments/attachments.service';
import { BaseImportComputedService } from '../src/features/base/base-import-computed.service';
import { BaseImportCsvQueueProcessor } from '../src/features/base/base-import-processor/base-import-csv.processor';
import { IntegrityV2Service } from '../src/features/integrity/integrity-v2.service';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import type { IClsStore } from '../src/types/cls';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { createAwaitWithEventWithResult } from './utils/event-promise';
import {
  createBase,
  createField,
  createSpace,
  createTable,
  getRecords,
  initApp,
  permanentDeleteBase,
  permanentDeleteSpace,
  runWithTestUser,
  updateRecordByApi,
} from './utils/init-app';

type ArchiveTable = IBaseJson['tables'][number];
type ArchiveCsv = { columns: string[]; rows: Record<string, string>[] };
type ArchiveFixture = { structure: IBaseJson; entries: Map<string, Buffer> };

const named = <T extends { name: string }>(items: readonly T[], name: string): T => {
  const item = items.find((candidate) => candidate.name === name);
  if (!item) throw new Error(`Missing fixture field or table: ${name}`);
  return item;
};

const readCsv = (fixture: ArchiveFixture, table: ArchiveTable): ArchiveCsv => {
  const bytes = fixture.entries.get(`tables/${table.id}.csv`);
  if (!bytes) throw new Error('Missing fixture table CSV');
  const parsed = Papa.parse<Record<string, string>>(bytes.toString('utf8'), {
    header: true,
    skipEmptyLines: true,
  });
  expect(parsed.errors).toEqual([]);
  return { columns: parsed.meta.fields ?? [], rows: parsed.data };
};

const writeCsv = (fixture: ArchiveFixture, table: ArchiveTable, csv: ArchiveCsv) => {
  fixture.entries.set(
    `tables/${table.id}.csv`,
    Buffer.from(stringify(csv.rows, { header: true, columns: csv.columns }))
  );
};

describe('public .tea relationship integrity (e2e)', () => {
  const spaceId = globalThis.testConfig.spaceId;
  const actorId = globalThis.testConfig.userId;
  const baseIds = new Set<string>();
  let app: INestApplication;
  let appUrl: string;
  let cookie: string;
  let previousForceV2All: string | undefined;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'false';
    const context = await initApp();
    app = context.app;
    appUrl = context.appUrl;
    cookie = context.cookie;
  });

  afterEach(async () => {
    const prisma = app.get(PrismaService);
    for (const baseId of baseIds) {
      // Import completion can leave computed work running against the fixture schema.
      await expect
        .poll(
          () =>
            prisma.computedUpdateOutbox.count({
              where: { baseId, status: { in: ['pending', 'processing'] } },
            }),
          { timeout: 30_000, message: `Computed work did not drain for base ${baseId}` }
        )
        .toBe(0);
      await permanentDeleteBase(baseId);
    }
    baseIds.clear();
  });

  afterAll(async () => {
    await app?.close();
    if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2All;
  });

  const newBase = async (name: string, engine: 'v1' | 'v2' = 'v1') => {
    process.env.FORCE_V2_ALL = String(engine === 'v2');
    try {
      const base = await createBase({ name, spaceId });
      baseIds.add(base.id);
      // New bases default to V2 even with the global flag disabled. Select the physical
      // source schema before any table is created, not by changing the exported metadata.
      await app.get(PrismaService).base.update({
        where: { id: base.id },
        data: { v2Enabled: engine === 'v2' },
      });
      return base;
    } finally {
      process.env.FORCE_V2_ALL = 'false';
    }
  };

  const exportBytes = async (baseId: string): Promise<Buffer> => {
    const awaitExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
      app.get(EventEmitterService),
      Events.BASE_EXPORT_COMPLETE
    );
    const { previewUrl } = await awaitExport(() => exportBase(baseId, { includeData: true }));
    const response = await fetch(appUrl + previewUrl);
    expect(response.ok).toBe(true);
    return Buffer.from(await response.arrayBuffer());
  };

  const unpackFixture = async (bytes: Buffer): Promise<ArchiveFixture> => {
    const directory = await unzipper.Open.buffer(bytes);
    const entries = new Map<string, Buffer>();
    for (const file of directory.files) {
      if (file.type === 'File') entries.set(file.path, await file.buffer());
    }
    const structureBytes = entries.get('structure.json');
    if (!structureBytes) throw new Error('Export omitted structure.json');
    return { structure: JSON.parse(structureBytes.toString('utf8')) as IBaseJson, entries };
  };

  const exportFixture = async (baseId: string) => unpackFixture(await exportBytes(baseId));

  const packFixture = async ({ structure, entries }: ArchiveFixture): Promise<Buffer> => {
    const archive = archiver('zip', { zlib: { level: 0 } });
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    const { promise: finished, resolve, reject } = Promise.withResolvers<void>();
    archive.on('end', resolve);
    archive.on('error', reject);
    for (const [path, bytes] of entries) {
      archive.append(path === 'structure.json' ? JSON.stringify(structure) : bytes, { name: path });
    }
    await archive.finalize();
    await finished;
    return Buffer.concat(chunks);
  };

  const postArchive = async (fixture: ArchiveFixture | Buffer) => {
    const bytes = Buffer.isBuffer(fixture) ? fixture : await packFixture(fixture);
    const notify = await app.get(ClsService).runWith<Promise<IAttachmentItem>>(
      {
        user: {
          id: actorId,
          name: globalThis.testConfig.userName,
          email: globalThis.testConfig.email,
          isAdmin: null,
        },
      } as unknown as ClsStore,
      () =>
        app.get(AttachmentsService).uploadFromStream(Readable.from(bytes), {
          filename: 'relationship-integrity.tea',
          contentType: 'application/zip',
          contentLength: bytes.length,
        })
    );
    return fetch(`${appUrl}/api/base/import`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        'x-canary': 'false',
      },
      body: JSON.stringify({ notify: notify as unknown as INotifyVo, spaceId }),
    });
  };

  const importFixture = async (fixture: ArchiveFixture | Buffer) => {
    const response = await postArchive(fixture);
    const result = (await response.json()) as IImportBaseVo;
    if (result.base?.id) baseIds.add(result.base.id);
    expect(response.status, JSON.stringify(result)).toBe(201);
    expect(response.headers.get('x-teable-v2')).toBe('true');
    return result;
  };

  it('reports both conflicts from the original Y6527 export without publishing a project', async () => {
    const bytes = await readFile(join(__dirname, '../static/test/y6527-historical.tea'));
    const email = 'y6527-viewer@example.com';
    const viewer = await createNewUserAxios({ email, password: 'observer1234' });
    await emailSpaceInvitation({
      spaceId,
      emailSpaceInvitationRo: { emails: [email], role: Role.Viewer },
    });
    const visibleIds = async () => {
      const list = await viewer.get<{ id: string }[]>(`/space/${spaceId}/base`);
      return list.data.map(({ id }) => id).sort();
    };
    const before = await visibleIds();
    const response = await postArchive(bytes);
    expect(response.status).toBe(400);
    const failure = await response.json();
    expect(failure.message).toContain('Main.Numeric next');
    expect(failure.message).toContain('Main.Display');
    expect(await visibleIds()).toEqual(before);
  });

  it('keeps decimal precision on a legacy formula whose restored result is numeric', async () => {
    const source = await newBase('Legacy formatted numeric control', 'v2');
    const table = await createTable(source.id, {
      name: 'Main',
      fields: [{ name: 'Score', type: FieldType.SingleLineText }],
      records: [{ fields: { Score: '12' } }],
    });
    const score = named(table.fields, 'Score');
    const formatting = { type: 'decimal', precision: 3 } as const;
    await createField(table.id, {
      name: 'Length',
      type: FieldType.Formula,
      options: { expression: `LEN({${score.id}})`, formatting },
    });
    const archive = await exportFixture(source.id);
    delete archive.structure.hasFieldProvenance;
    const imported = await importFixture(archive);
    const id = imported.tableIdMap[table.id];
    expect(named((await getFields(id)).data, 'Length')).toMatchObject({
      type: FieldType.Formula,
      cellValueType: 'number',
      options: { formatting },
    });
    expect(
      (await getRecords(id, { fieldKeyType: FieldKeyType.Name })).records[0].fields.Length
    ).toBe(2);
  });

  it('Y6520 accepts the unmodified NOW cache of a field added to a populated table', async () => {
    const source = await newBase('Clock export', 'v2');
    const table = await createTable(source.id, {
      name: 'Scores',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Existing row' } }],
    });
    const clock = await createField(table.id, {
      name: 'ClockNow',
      type: FieldType.Formula,
      options: { expression: 'NOW()' },
    });
    const archive = await exportFixture(source.id);
    delete archive.structure.hasFieldProvenance;
    const saved = readCsv(archive, named(archive.structure.tables, 'Scores')).rows[0][
      clock.dbFieldName
    ];
    expect(Number.isFinite(Date.parse(saved))).toBe(true);
    const imported = await importFixture(archive);
    const id = imported.tableIdMap[table.id];
    expect(named((await getFields(id)).data, 'ClockNow').type).toBe(FieldType.Formula);
    const row = (await getRecords(id, { fieldKeyType: FieldKeyType.Name })).records[0];
    expect(Date.parse(String(row.fields.ClockNow))).toBeGreaterThanOrEqual(Date.parse(saved));
  });

  it('checks legacy formula caches after restore and publishes only matching projects', async () => {
    const source = await newBase('Legacy formula source', 'v2');
    const table = await createTable(source.id, {
      name: 'Scores',
      fields: [{ name: 'Score', type: FieldType.SingleLineText }],
      records: [{ fields: { Score: '5' } }],
    });
    const score = named(table.fields, 'Score');
    const label = await createField(table.id, {
      name: 'Label',
      type: FieldType.Formula,
      options: { expression: `({${score.id}}+1)&"!"` },
    });
    const auto = await createField(table.id, {
      name: 'Numbered',
      type: FieldType.Formula,
      options: { expression: `{${score.id}} & AUTO_NUMBER()` },
    });
    const clock = await createField(table.id, {
      name: 'Clock',
      type: FieldType.Formula,
      options: { expression: '/* one */ text /* two */ ( (NOW()) )' },
    });
    const never = await createField(table.id, {
      name: 'Never',
      type: FieldType.Formula,
      options: { expression: '1 = 2' },
    });
    const calendar = await createField(table.id, {
      name: 'Calendar',
      type: FieldType.Formula,
      options: { expression: 'DATETIME_PARSE("2025-03-02")', timeZone: 'UTC' },
    });
    const mixed = await createField(table.id, {
      name: 'Mixed',
      type: FieldType.Formula,
      options: { expression: `IF(YEAR(NOW()) > 2000, {${score.id}}, "old")` },
    });
    const owner = await createField(table.id, { name: 'Owner', type: FieldType.User });
    const assigned = await createField(table.id, {
      name: 'Assigned',
      type: FieldType.Formula,
      options: { expression: `IF({${owner.id}}, "yes", "no")` },
    });
    const sources = await createTable(source.id, {
      name: 'Numbers',
      fields: [{ name: 'Points', type: FieldType.Number }],
      records: [{ fields: { Points: 5 } }],
    });
    const link = await createField(table.id, {
      name: 'Link',
      type: FieldType.Link,
      options: { foreignTableId: sources.id, relationship: Relationship.ManyOne },
    });
    await updateRecordByApi(table.id, table.records[0].id, link.id, { id: sources.records[0].id });
    const lookup = await createField(table.id, {
      name: 'Points',
      type: FieldType.Number,
      isLookup: true,
      lookupOptions: {
        foreignTableId: sources.id,
        lookupFieldId: sources.fields[0].id,
        linkFieldId: link.id,
      },
    });
    const projected = await createField(table.id, {
      name: 'Projected',
      type: FieldType.Formula,
      options: { expression: `IF({${score.id}} = "5", ({${lookup.id}} + 1) & "!", "")` },
    });
    await expect
      .poll(
        async () =>
          (await getRecords(table.id, { fieldKeyType: FieldKeyType.Name })).records[0].fields
            .Projected
      )
      .toBe('6!');
    const fixture = await exportFixture(source.id);
    fixture.structure.name = `Legacy import ${source.id}`;
    delete fixture.structure.hasFieldProvenance;
    const archived = named(fixture.structure.tables, 'Scores');
    delete named(archived.fields, 'Score').exportedAsText;
    const csv = readCsv(fixture, archived);
    expect(csv.rows[0][label.dbFieldName]).toBe('51!');
    expect(csv.rows[0][auto.dbFieldName]).toBe('51');
    expect(csv.rows[0][projected.dbFieldName]).toBe('6!');
    const past = named(archived.fields, 'Clock').createdTime;
    csv.rows[0][clock.dbFieldName] = new Date(Date.parse(past) - 86400000).toISOString();
    const calendarCache = csv.rows[0][calendar.dbFieldName];
    csv.rows[0][calendar.dbFieldName] = '2025-02-30T00:00:00.000Z';
    expect(csv.rows[0][never.dbFieldName]).toBe('');
    csv.rows[0][mixed.dbFieldName] = 'other';
    csv.rows[0][owner.dbFieldName] = JSON.stringify({ id: 'usrUnavailableUser1', title: 'Absent' });
    csv.rows[0][assigned.dbFieldName] = 'yes';
    csv.rows[0][label.dbFieldName] = '6!';
    writeCsv(fixture, archived, csv);
    const email = `legacy-observer-${source.id.toLowerCase()}@example.com`;
    const observer = await createNewUserAxios({ email, password: 'observer1234' });
    await emailSpaceInvitation({
      spaceId,
      emailSpaceInvitationRo: { emails: [email], role: Role.Viewer },
    });
    const computed = app.get(BaseImportComputedService);
    const recompute = computed.recomputeForTables.bind(computed);
    const statuses: number[] = [];
    const hook = vi.spyOn(computed, 'recomputeForTables').mockImplementationOnce(async (ids) => {
      await recompute(ids);
      const { baseId } = await app
        .get(PrismaService)
        .tableMeta.findUniqueOrThrow({ where: { id: ids[0] }, select: { baseId: true } });
      const list = await observer.get<{ id: string }[]>(`/space/${spaceId}/base`);
      expect(list.data.some((base) => base.id === baseId)).toBe(false);
      statuses.push((await observer.get(`/base/${baseId}`, { validateStatus: () => true })).status);
    });
    const response = await postArchive(fixture).finally(() => hook.mockRestore());
    expect(statuses).toHaveLength(1);
    expect([403, 404]).toContain(statuses[0]);
    expect(response.status).toBe(400);
    const failure = await response.json();
    expect(failure.message).toContain('Scores.Label');
    expect(failure.message).toContain('Scores.Mixed');
    expect(failure.message).toContain('Scores.Assigned');
    expect(failure.message).toContain('Scores.Clock');
    expect(failure.message).toContain('Scores.Calendar');
    expect(failure.message).not.toMatch(/Scores\.(Never|Numbered|Projected)/);
    expect(
      await app.get(PrismaService).base.count({ where: { spaceId, name: fixture.structure.name } })
    ).toBe(0);

    csv.rows[0][label.dbFieldName] = '51!';
    csv.rows[0][mixed.dbFieldName] = '5';
    csv.rows[0][assigned.dbFieldName] = 'no';
    csv.rows[0][clock.dbFieldName] = past;
    csv.rows[0][calendar.dbFieldName] = calendarCache;
    writeCsv(fixture, archived, csv);
    const imported = await importFixture(fixture);
    expect((await observer.get(`/base/${imported.base.id}`)).status).toBe(200);
    const tableId = imported.tableIdMap[table.id];
    expect(named((await getFields(tableId)).data, 'Label').type).toBe(FieldType.Formula);
    const read = async () =>
      (await getRecords(tableId, { fieldKeyType: FieldKeyType.Name })).records[0];
    const row = await read();
    expect(row.fields.Label).toBe('51!');
    expect(row.fields.Numbered).toBe('51');
    expect(row.fields.Projected).toBe('6!');
    expect(row.fields.Assigned).toBe('no');
    expect(Date.parse(String(row.fields.Clock))).toBeGreaterThan(
      Date.parse('2020-01-01T00:00:00Z')
    );
    await updateRecordByApi(tableId, row.id, imported.fieldIdMap[score.id], '7');
    await expect.poll(async () => (await read()).fields.Label).toBe('71!');
  }, 90_000);

  const expectSkippedLinkCells = async (baseId: string, expected: number) => {
    const deadline = Date.now() + 5000;
    let skippedLinkCells = 0;
    while (Date.now() < deadline) {
      const notifications = await app.get(PrismaService).notification.findMany({
        where: {
          toUserId: actorId,
          type: NotificationTypeEnum.System,
          severity: NotificationSeverityEnum.Warning,
          urlPath: `/base/${baseId}`,
        },
      });
      skippedLinkCells = notifications.reduce((sum, { messageI18n }) => {
        if (!messageI18n) return sum;
        const message = JSON.parse(messageI18n) as {
          i18nKey: string;
          context: { skippedUserCells: number; skippedLinkCells: number };
        };
        if (message.i18nKey !== 'notification.baseImport.skippedCells') return sum;
        expect(message.context.skippedUserCells).toBe(0);
        return sum + message.context.skippedLinkCells;
      }, 0);
      if (skippedLinkCells >= expected) break;
      await delay(25);
    }
    expect(skippedLinkCells).toBe(expected);
  };

  it('preserves a self oneOne driver, inverse and empty cells with explicit isOneWay false', async () => {
    const source = await newBase('Self relation source');
    const table = await createTable(source.id, {
      name: 'Self relation rows',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: ['A', 'B', 'Empty'].map((Name) => ({ fields: { Name } })),
    });
    const forward = await createField(table.id, {
      name: 'Forward',
      type: FieldType.Link,
      options: { foreignTableId: table.id, relationship: Relationship.OneOne, isOneWay: false },
    });
    const forwardOptions = forward.options as ILinkFieldOptions;
    const reverse = (await getFields(table.id)).data.find(
      (field) => field.id === forwardOptions.symmetricFieldId
    )!;
    const [a, b, empty] = table.records;
    await updateRecordByApi(table.id, a.id, forward.id, { id: b.id });

    const fixture = await exportFixture(source.id);
    const archivedTable = named(fixture.structure.tables, table.name);
    const archivedForward = named(archivedTable.fields, 'Forward');
    const archivedReverse = archivedTable.fields.find((field) => field.id === reverse.id)!;
    const archivedForwardOptions = archivedForward.options as ILinkFieldOptions;
    const archivedReverseOptions = archivedReverse.options as ILinkFieldOptions;
    // Both values are explicitly false in this valid archive. Field order must not pick the driver.
    archivedForwardOptions.isOneWay = false;
    archivedReverseOptions.isOneWay = false;
    archivedTable.fields = [
      ...archivedTable.fields.filter((field) => field.type !== FieldType.Link),
      archivedForward,
      archivedReverse,
    ];
    expect(archivedForwardOptions).toMatchObject({
      foreignTableId: table.id,
      fkHostTableName: table.dbTableName,
      selfKeyName: '__id',
      foreignKeyName: `__fk_${forward.id}`,
      symmetricFieldId: reverse.id,
    });
    expect(archivedReverseOptions).toMatchObject({
      foreignTableId: table.id,
      fkHostTableName: table.dbTableName,
      selfKeyName: archivedForwardOptions.foreignKeyName,
      foreignKeyName: '__id',
      symmetricFieldId: forward.id,
    });
    expect([...fixture.entries.keys()].some((path) => path.includes('junction_'))).toBe(false);
    const csv = readCsv(fixture, archivedTable);
    expect(csv.columns).toContain(archivedForwardOptions.foreignKeyName);
    expect(csv.rows.map((row) => [row.__id, row[archivedForwardOptions.foreignKeyName]])).toEqual([
      [a.id, b.id],
      [b.id, ''],
      [empty.id, ''],
    ]);
    // Canonical source caches are fixture data, not the oracle for imported computed cells.
    for (const row of csv.rows) {
      row[archivedForward.dbFieldName] =
        row.__id === a.id ? JSON.stringify({ id: b.id, title: 'B' }) : '';
      row[archivedReverse.dbFieldName] =
        row.__id === b.id ? JSON.stringify({ id: a.id, title: 'A' }) : '';
    }
    writeCsv(fixture, archivedTable, csv);

    const result = await importFixture(fixture);
    const importedTable = named((await getTableList(result.base.id)).data, table.name);
    const fields = (await getFields(importedTable.id)).data;
    const importedForward = named(fields, 'Forward');
    const importedReverse = fields.find((field) => field.id === result.fieldIdMap[reverse.id])!;
    const options = importedForward.options as ILinkFieldOptions;
    expect(options).toMatchObject({
      relationship: Relationship.OneOne,
      foreignTableId: importedTable.id,
      selfKeyName: '__id',
      foreignKeyName: `__fk_${importedForward.id}`,
      symmetricFieldId: importedReverse.id,
    });
    expect(importedReverse.options).toMatchObject({
      selfKeyName: options.foreignKeyName,
      foreignKeyName: '__id',
      symmetricFieldId: importedForward.id,
    });
    const knex = await app.get(DataDbClientManager).dataKnexForBase(result.base.id);
    const physical = await knex(importedTable.dbTableName)
      .select({
        id: '__id',
        name: named(fields, 'Name').dbFieldName,
        fk: options.foreignKeyName,
        forward: importedForward.dbFieldName,
        reverse: importedReverse.dbFieldName,
      })
      .orderBy(named(fields, 'Name').dbFieldName);
    expect(physical).toEqual([
      { id: a.id, name: 'A', fk: b.id, forward: { id: b.id, title: 'B' }, reverse: null },
      { id: b.id, name: 'B', fk: null, forward: null, reverse: { id: a.id, title: 'A' } },
      { id: empty.id, name: 'Empty', fk: null, forward: null, reverse: null },
    ]);
    const api = await getRecords(importedTable.id, { fieldKeyType: FieldKeyType.Id });
    expect(api.records).toHaveLength(3);
    for (const row of physical) {
      const record = api.records.find(({ id }) => id === row.id)!;
      expect(record.fields[importedForward.id] ?? null).toEqual(row.forward);
      expect(record.fields[importedReverse.id] ?? null).toEqual(row.reverse);
    }
  }, 60_000);

  it.each(['v1', 'v2'] as const)(
    'preserves conditional results from a disconnected %s archive',
    async (sourceEngine) => {
      const source = await newBase('Conditional export', sourceEngine);
      const ref = await createTable(source.id, {
        name: 'Ref',
        fields: [
          { name: 'Label', type: FieldType.SingleLineText },
          { name: 'Score', type: FieldType.Number },
          {
            name: 'Tags',
            type: FieldType.MultipleSelect,
            options: { choices: [{ name: 'a', color: 'blue' }] },
          },
        ],
        records: [{ fields: { Label: 'Match', Score: 19, Tags: ['a'] } }],
      });
      const main = await createTable(source.id, {
        name: 'Main',
        fields: [{ name: 'Label', type: FieldType.SingleLineText }],
        records: [{ fields: { Label: 'Kept' } }],
      });
      const link = await createField(main.id, {
        name: 'Reference',
        type: FieldType.Link,
        options: { foreignTableId: ref.id, relationship: Relationship.ManyOne },
      });
      await updateRecordByApi(main.id, main.records[0].id, link.id, { id: ref.records[0].id });
      const lookup = await createField(main.id, {
        name: 'Imported score',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: {
          foreignTableId: ref.id,
          linkFieldId: link.id,
          lookupFieldId: named(ref.fields, 'Score').id,
        },
      });
      const tags = await createField(main.id, {
        name: 'Imported tags',
        type: FieldType.MultipleSelect,
        isLookup: true,
        lookupOptions: {
          foreignTableId: ref.id,
          linkFieldId: link.id,
          lookupFieldId: named(ref.fields, 'Tags').id,
        },
      });
      const summary = await createTable(source.id, {
        name: 'Summary',
        fields: [{ name: 'Label', type: FieldType.SingleLineText }],
        records: [{ fields: { Label: 'Counts' } }],
      });
      const target = { foreignTableId: main.id, lookupFieldId: named(main.fields, 'Label').id };
      await createField(summary.id, {
        name: 'Matching',
        type: FieldType.SingleLineText,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          ...target,
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: lookup.id, operator: 'isGreater', value: 17 }],
          },
        },
      });
      await createField(summary.id, {
        name: 'Matches by tag',
        type: FieldType.ConditionalRollup,
        options: {
          ...target,
          expression: 'countall({values})',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: tags.id, operator: 'hasAnyOf', value: ['a'] }],
          },
        },
      });
      await createField(summary.id, {
        name: 'Independent',
        type: FieldType.ConditionalRollup,
        options: {
          ...target,
          expression: 'countall({values})',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: target.lookupFieldId, operator: 'is', value: 'Kept' }],
          },
        },
      });
      await createField(summary.id, {
        name: 'Present score',
        type: FieldType.ConditionalRollup,
        options: {
          ...target,
          expression: 'countall({values})',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: lookup.id, operator: 'isNotEmpty', value: null }],
          },
        },
      });
      const fixture = await exportFixture(source.id);
      const csvRow = readCsv(fixture, named(fixture.structure.tables, summary.name)).rows[0];
      const sourceFields = (await getFields(summary.id)).data;
      expect(csvRow[named(sourceFields, 'Matches by tag').dbFieldName]).toBe('1');
      expect(csvRow[named(sourceFields, 'Matching').dbFieldName]).toContain('Kept');
      fixture.structure.tables = fixture.structure.tables.filter((table) => table.id !== ref.id);
      fixture.structure.nodes = fixture.structure.nodes.filter(
        (node) => node.resourceId !== ref.id
      );
      fixture.entries.delete(`tables/${ref.id}.csv`);
      const restored = await importFixture(fixture);
      const id = restored.tableIdMap[summary.id];
      const fields = (await getFields(id)).data;
      expect(named(fields, 'Matching').type).toBe(FieldType.SingleLineText);
      expect(named(fields, 'Matching').isLookup).toBeFalsy();
      expect(named(fields, 'Matching').isConditionalLookup).toBeFalsy();
      expect(named(fields, 'Present score').type).toBe(FieldType.ConditionalRollup);
      expect(named(fields, 'Matches by tag').type).toBe(FieldType.SingleLineText);
      expect(named(fields, 'Independent').type).toBe(FieldType.ConditionalRollup);
      const { records } = await getRecords(id, { fieldKeyType: FieldKeyType.Name });
      expect(records[0].fields.Matching).toBe(csvRow[named(sourceFields, 'Matching').dbFieldName]);
      expect(records[0].fields['Present score']).toBe(1);
      expect(records[0].fields['Matches by tag']).toBe('1');
      expect(records[0].fields.Independent).toBe(1);
    },
    120_000
  );

  it('preserves cached formulas downstream of a disconnected rollup on v2 import', async () => {
    const source = await newBase('Disconnected formula source');
    const targets = await createTable(source.id, {
      name: 'Scores',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Score', type: FieldType.Number },
      ],
      records: [{ fields: { Name: 'First', Score: 11 } }],
    });
    const hosts = await createTable(source.id, {
      name: 'Totals',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'First' } }],
    });
    const link = await createField(hosts.id, {
      name: 'Related',
      type: FieldType.Link,
      options: { foreignTableId: targets.id, relationship: Relationship.ManyMany, isOneWay: true },
    });
    await updateRecordByApi(hosts.id, hosts.records[0].id, link.id, [
      { id: targets.records[0].id },
    ]);
    const total = await createField(hosts.id, {
      name: 'Total',
      type: FieldType.Rollup,
      options: { expression: 'sum({values})' },
      lookupOptions: {
        foreignTableId: targets.id,
        lookupFieldId: named(targets.fields, 'Score').id,
        linkFieldId: link.id,
      },
    });
    const next = await createField(hosts.id, {
      name: 'Next',
      type: FieldType.Formula,
      options: { expression: `{${total.id}} + 1` },
    });
    const chained = await createField(hosts.id, {
      name: 'Chained',
      type: FieldType.Formula,
      options: { expression: `{${next.id}} + 8` },
    });
    await createField(hosts.id, {
      name: 'Independent',
      type: FieldType.Formula,
      options: { expression: '2 + 3' },
    });
    const fixture = await exportFixture(source.id);
    const host = named(fixture.structure.tables, hosts.name);
    expect(readCsv(fixture, host).rows[0]).toMatchObject({
      [total.dbFieldName]: '11',
      [next.dbFieldName]: '12',
      [chained.dbFieldName]: '20',
    });
    fixture.structure.tables = [host];
    fixture.structure.nodes = fixture.structure.nodes.filter(
      (node) => node.resourceId !== targets.id
    );
    fixture.entries.delete(`tables/${targets.id}.csv`);

    const imported = await importFixture(fixture);
    const tableId = imported.tableIdMap[hosts.id];
    const fields = (await getFields(tableId)).data;
    for (const name of ['Total', 'Next', 'Chained']) {
      expect(named(fields, name).type).toBe(FieldType.SingleLineText);
    }
    expect(named(fields, 'Independent').type).toBe(FieldType.Formula);
    const rows = await getRecords(tableId, { fieldKeyType: FieldKeyType.Name });
    expect(rows.records.map((row) => row.fields)).toMatchObject([
      { Name: 'First', Total: '11', Next: '12', Chained: '20', Independent: 5 },
    ]);
  }, 120_000);

  const createLookupArchiveSource = async (points: number[], external: boolean) => {
    const project = await newBase('Archive results', 'v2');
    const referenceProject = external ? await newBase('Archive scores', 'v2') : project;
    const ref = await createTable(referenceProject.id, {
      name: 'Ref',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Points', type: FieldType.Number },
      ],
      records: points.map((n) => ({ fields: { Name: String(n), Points: n } })),
    });
    const main = await createTable(project.id, {
      name: 'Main',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: points.map((n) => ({ fields: { Name: String(n) } })),
    });
    const link = await createField(main.id, {
      name: 'Reference',
      type: FieldType.Link,
      options: {
        foreignTableId: ref.id,
        relationship: Relationship.ManyOne,
        isOneWay: true,
        ...(external ? { baseId: referenceProject.id } : {}),
      },
    });
    const score = await createField(main.id, {
      name: 'Score',
      type: FieldType.Number,
      isLookup: true,
      lookupOptions: {
        foreignTableId: ref.id,
        linkFieldId: link.id,
        lookupFieldId: named(ref.fields, 'Points').id,
      },
    });
    for (const [index, row] of main.records.entries()) {
      await updateRecordByApi(main.id, row.id, link.id, { id: ref.records[index].id });
    }
    return { project, ref, main, score };
  };

  it.each(['cross-project export', 'removed Ref'])(
    'Y7248 preserves cross-table aggregate caches after %s',
    async (layout) => {
      const external = layout === 'cross-project export';
      const { project, ref, main, score } = await createLookupArchiveSource([5, 19], external);
      const next = await createField(main.id, {
        name: 'Next',
        type: FieldType.Formula,
        options: { expression: `{${score.id}} + 1` },
      });
      const summary = await createTable(project.id, {
        name: 'Summary',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'All' } }],
      });
      const related = await createField(summary.id, {
        name: 'Rows',
        type: FieldType.Link,
        options: {
          foreignTableId: main.id,
          relationship: Relationship.ManyMany,
        },
      });
      await updateRecordByApi(
        summary.id,
        summary.records[0].id,
        related.id,
        main.records.map(({ id }) => ({ id }))
      );
      for (const [name, target, fn] of [
        ['SumScore', score.id, 'sum'],
        ['AvgScore', score.id, 'average'],
        ['SumNext', next.id, 'sum'],
      ]) {
        await createField(summary.id, {
          name,
          type: FieldType.Rollup,
          options: { expression: `${fn}({values})` },
          lookupOptions: {
            foreignTableId: main.id,
            linkFieldId: related.id,
            lookupFieldId: target,
          },
        });
      }
      await createField(summary.id, {
        name: 'ConditionalSum',
        type: FieldType.ConditionalRollup,
        options: {
          foreignTableId: main.id,
          lookupFieldId: score.id,
          expression: 'sum({values})',
          filter: {
            conjunction: 'and',
            filterSet: [
              { fieldId: named(main.fields, 'Name').id, operator: 'isNotEmpty', value: null },
            ],
          },
        },
      });
      const readSummary = async (id: string) =>
        (await getRecords(id, { fieldKeyType: FieldKeyType.Name })).records[0].fields;
      await expect
        .poll(() => readSummary(summary.id))
        .toMatchObject({ SumScore: 24, AvgScore: 12, SumNext: 26, ConditionalSum: 24 });
      let file: ArchiveFixture | Buffer = await exportBytes(project.id);
      if (!external) {
        file = await unpackFixture(file);
        file.structure.tables = file.structure.tables.filter((table) => table.id !== ref.id);
        file.structure.nodes = file.structure.nodes.filter((node) => node.resourceId !== ref.id);
        file.entries.delete(`tables/${ref.id}.csv`);
      }
      const imported = await importFixture(file);
      const destination = imported.tableIdMap[summary.id];
      const fields = (await getFields(destination)).data;
      for (const name of ['SumScore', 'AvgScore', 'SumNext', 'ConditionalSum']) {
        expect(named(fields, name).type).toBe(FieldType.SingleLineText);
      }
      expect(await readSummary(destination)).toMatchObject({
        SumScore: '24',
        AvgScore: '12',
        SumNext: '26',
        ConditionalSum: '24',
      });
    },
    120_000
  );

  it.each([false, true])(
    'Y7249 reports both legacy decimal formula conflicts (reversed: %s)',
    async (reversed) => {
      const { project, main, score } = await createLookupArchiveSource([5.5, 19.5], true);
      const formatting = { type: 'decimal', precision: 2 } as const;
      const f1 = await createField(main.id, {
        name: 'F1',
        type: FieldType.Formula,
        options: { expression: `{${score.id}} + 1.5`, formatting },
      });
      const f2 = await createField(main.id, {
        name: 'F2',
        type: FieldType.Formula,
        options: { expression: `{${f1.id}} + 2.5`, formatting },
      });
      const archive = await exportFixture(project.id);
      archive.structure.name = `Legacy decimals ${project.id}`;
      delete archive.structure.hasFieldProvenance;
      const table = named(archive.structure.tables, 'Main');
      for (const field of table.fields) delete field.exportedAsText;
      if (reversed) table.fields.reverse();
      const cached = readCsv(archive, table).rows;
      expect(cached.map((row) => [row[f1.dbFieldName], row[f2.dbFieldName]])).toEqual([
        ['7', '9.5'],
        ['21', '23.5'],
      ]);
      const prisma = app.get(PrismaService);
      const backfill = app.get(BaseImportComputedService);
      const recompute = backfill.recomputeForTables.bind(backfill);
      let stagedBaseId: string | undefined;
      const observer = vi
        .spyOn(backfill, 'recomputeForTables')
        .mockImplementationOnce(async (ids) => {
          const staged = await prisma.tableMeta.findUniqueOrThrow({
            where: { id: ids[0] },
            select: { baseId: true },
          });
          stagedBaseId = staged.baseId;
          return recompute(ids);
        });
      const response = await postArchive(archive).finally(() => observer.mockRestore());
      expect(response.status).toBe(400);
      const failure = await response.json();
      expect(failure.message).toContain('Main.F1');
      expect(failure.message).toContain('Main.F2');
      expect(stagedBaseId).toBeDefined();
      expect(await prisma.base.count({ where: { id: stagedBaseId } })).toBe(0);
      expect(await prisma.tableMeta.count({ where: { baseId: stagedBaseId } })).toBe(0);
      expect(
        await prisma.$queryRaw`SELECT 1 FROM information_schema.tables WHERE table_schema = ${stagedBaseId}`
      ).toEqual([]);
    },
    120_000
  );

  it.each([
    ['lookup', false],
    ['conditionalLookup', false],
    ['lookup', true],
    ['conditionalLookup', true],
  ] as const)(
    'Y7288 reports upstream and downstream legacy decimal formula conflicts across %s (reversed: %s)',
    async (bridgeType, reversed) => {
      const { project, main, score } = await createLookupArchiveSource([5.5, 19.5], true);
      const formatting = { type: 'decimal', precision: 2 } as const;
      const f1 = await createField(main.id, {
        name: 'F1',
        type: FieldType.Formula,
        options: { expression: `{${score.id}} + 1.5`, formatting },
      });
      const summary = await createTable(project.id, {
        name: 'Summary',
        fields: [{ name: 'Label', type: FieldType.SingleLineText }],
        records:
          bridgeType === 'lookup'
            ? [{ fields: { Label: 'Row 1' } }, { fields: { Label: 'Row 2' } }]
            : [{ fields: { Label: 'Filtered' } }],
      });
      const bridge =
        bridgeType === 'lookup'
          ? await (async () => {
              const link = await createField(summary.id, {
                name: 'MainLink',
                type: FieldType.Link,
                options: {
                  foreignTableId: main.id,
                  relationship: Relationship.ManyOne,
                  isOneWay: true,
                },
              });
              for (const [index, row] of summary.records.entries()) {
                await updateRecordByApi(summary.id, row.id, link.id, {
                  id: main.records[index].id,
                });
              }
              return createField(summary.id, {
                name: 'LookupF1',
                type: FieldType.Number,
                isLookup: true,
                lookupOptions: {
                  foreignTableId: main.id,
                  linkFieldId: link.id,
                  lookupFieldId: f1.id,
                },
              });
            })()
          : await createField(summary.id, {
              name: 'LookupF1',
              type: FieldType.Number,
              isLookup: true,
              isConditionalLookup: true,
              lookupOptions: {
                foreignTableId: main.id,
                lookupFieldId: f1.id,
                filter: {
                  conjunction: 'and',
                  filterSet: [
                    { fieldId: named(main.fields, 'Name').id, operator: 'is', value: '19.5' },
                  ],
                },
              },
            });
      const f2 = await createField(summary.id, {
        name: 'F2',
        type: FieldType.Formula,
        options: { expression: `{${bridge.id}} + 2.5`, formatting },
      });
      const archive = await exportFixture(project.id);
      archive.structure.name = `Legacy cross-table decimals ${bridgeType} ${project.id}`;
      delete archive.structure.hasFieldProvenance;
      for (const table of archive.structure.tables) {
        for (const field of table.fields) delete field.exportedAsText;
        if (reversed) table.fields.reverse();
      }
      if (reversed) archive.structure.tables.reverse();
      const mainTable = named(archive.structure.tables, 'Main');
      const summaryTable = named(archive.structure.tables, 'Summary');
      expect(readCsv(archive, mainTable).rows.map((row) => row[f1.dbFieldName])).toEqual([
        '7',
        '21',
      ]);
      expect(readCsv(archive, summaryTable).rows.map((row) => row[f2.dbFieldName])).toEqual(
        bridgeType === 'lookup' ? ['9.5', '23.5'] : ['23.5']
      );

      const prisma = app.get(PrismaService);
      const backfill = app.get(BaseImportComputedService);
      const recompute = backfill.recomputeForTables.bind(backfill);
      let stagedBaseId: string | undefined;
      const observer = vi
        .spyOn(backfill, 'recomputeForTables')
        .mockImplementationOnce(async (ids) => {
          const staged = await prisma.tableMeta.findUniqueOrThrow({
            where: { id: ids[0] },
            select: { baseId: true },
          });
          stagedBaseId = staged.baseId;
          return recompute(ids);
        });
      const response = await postArchive(archive).finally(() => observer.mockRestore());
      expect(response.status).toBe(400);
      const failure = await response.json();
      expect(failure.message).toContain('Main.F1');
      expect(failure.message).toContain('Summary.F2');
      expect(stagedBaseId).toBeDefined();
      expect(await prisma.base.count({ where: { id: stagedBaseId } })).toBe(0);
      expect(await prisma.tableMeta.count({ where: { baseId: stagedBaseId } })).toBe(0);
      expect(
        await prisma.$queryRaw`SELECT 1 FROM information_schema.tables WHERE table_schema = ${stagedBaseId}`
      ).toEqual([]);
    },
    120_000
  );

  it.each([
    ['rollup', false],
    ['conditionalRollup', false],
    ['rollup', true],
    ['conditionalRollup', true],
  ] as const)(
    'propagates retyped legacy decimal formula conflicts across %s array_unique bridges (reversed: %s)',
    async (bridgeType, reversed) => {
      const { project, main, score } = await createLookupArchiveSource([5.5, 19.5], true);
      const formatting = { type: 'decimal', precision: 2 } as const;
      const f1 = await createField(main.id, {
        name: 'F1',
        type: FieldType.Formula,
        options: { expression: `{${score.id}} + 1.5`, formatting },
      });
      const summary = await createTable(project.id, {
        name: 'Summary',
        fields: [{ name: 'Label', type: FieldType.SingleLineText }],
        records:
          bridgeType === 'rollup'
            ? [{ fields: { Label: 'Row 1' } }, { fields: { Label: 'Row 2' } }]
            : [{ fields: { Label: 'Filtered' } }],
      });
      const bridge =
        bridgeType === 'rollup'
          ? await (async () => {
              const link = await createField(summary.id, {
                name: 'MainLink',
                type: FieldType.Link,
                options: {
                  foreignTableId: main.id,
                  relationship: Relationship.ManyOne,
                  isOneWay: true,
                },
              });
              for (const [index, row] of summary.records.entries()) {
                await updateRecordByApi(summary.id, row.id, link.id, {
                  id: main.records[index].id,
                });
              }
              return createField(summary.id, {
                name: 'RollupF1',
                type: FieldType.Rollup,
                options: { expression: 'array_unique({values})', formatting },
                lookupOptions: {
                  foreignTableId: main.id,
                  linkFieldId: link.id,
                  lookupFieldId: f1.id,
                },
              });
            })()
          : await createField(summary.id, {
              name: 'RollupF1',
              type: FieldType.ConditionalRollup,
              options: {
                foreignTableId: main.id,
                lookupFieldId: f1.id,
                expression: 'array_unique({values})',
                formatting,
                filter: {
                  conjunction: 'and',
                  filterSet: [
                    { fieldId: named(main.fields, 'Name').id, operator: 'is', value: '19.5' },
                  ],
                },
              },
            });
      await createField(summary.id, {
        name: 'F2',
        type: FieldType.Formula,
        options: { expression: `{${bridge.id}} + 2.5`, formatting },
      });
      const archive = await exportFixture(project.id);
      archive.structure.name = `Legacy rollup array_unique ${bridgeType} ${project.id}`;
      delete archive.structure.hasFieldProvenance;
      for (const table of archive.structure.tables) {
        for (const field of table.fields) delete field.exportedAsText;
        if (reversed) table.fields.reverse();
      }
      if (reversed) archive.structure.tables.reverse();

      const prisma = app.get(PrismaService);
      const backfill = app.get(BaseImportComputedService);
      const recompute = backfill.recomputeForTables.bind(backfill);
      let stagedBaseId: string | undefined;
      const observer = vi
        .spyOn(backfill, 'recomputeForTables')
        .mockImplementationOnce(async (ids) => {
          const staged = await prisma.tableMeta.findUniqueOrThrow({
            where: { id: ids[0] },
            select: { baseId: true },
          });
          stagedBaseId = staged.baseId;
          return recompute(ids);
        });
      const response = await postArchive(archive).finally(() => observer.mockRestore());
      expect(response.status).toBe(400);
      const failure = await response.json();
      expect(failure.message).toContain('Main.F1');
      expect(failure.message).toContain('Summary.F2');
      expect(stagedBaseId).toBeDefined();
      expect(await prisma.base.count({ where: { id: stagedBaseId } })).toBe(0);
      expect(await prisma.tableMeta.count({ where: { baseId: stagedBaseId } })).toBe(0);
      expect(
        await prisma.$queryRaw`SELECT 1 FROM information_schema.tables WHERE table_schema = ${stagedBaseId}`
      ).toEqual([]);
    },
    120_000
  );

  it('degrades conditional lookup and rollup filters with numeric operators on retyped legacy formulas or lookups', async () => {
    const { project, main, score } = await createLookupArchiveSource([5.5, 19.5], true);
    const formatting = { type: 'decimal', precision: 2 } as const;
    const f1 = await createField(main.id, {
      name: 'F1',
      type: FieldType.Formula,
      options: { expression: `{${score.id}} + 1.5`, formatting },
    });
    const bridgeTable = await createTable(project.id, {
      name: 'Bridge',
      fields: [{ name: 'Label', type: FieldType.SingleLineText }],
      records: [{ fields: { Label: 'Row 1' } }, { fields: { Label: 'Row 2' } }],
    });
    const bridgeLink = await createField(bridgeTable.id, {
      name: 'MainLink',
      type: FieldType.Link,
      options: { foreignTableId: main.id, relationship: Relationship.ManyOne, isOneWay: true },
    });
    for (const [index, row] of bridgeTable.records.entries()) {
      await updateRecordByApi(bridgeTable.id, row.id, bridgeLink.id, {
        id: main.records[index].id,
      });
    }
    const lookupF1 = await createField(bridgeTable.id, {
      name: 'LookupF1',
      type: FieldType.Number,
      isLookup: true,
      lookupOptions: { foreignTableId: main.id, linkFieldId: bridgeLink.id, lookupFieldId: f1.id },
    });
    const summary = await createTable(project.id, {
      name: 'Summary',
      fields: [{ name: 'Label', type: FieldType.SingleLineText }],
      records: [{ fields: { Label: 'Filtered' } }],
    });
    await createField(summary.id, {
      name: 'CondOnFormula',
      type: FieldType.SingleLineText,
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        foreignTableId: main.id,
        lookupFieldId: named(main.fields, 'Name').id,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: f1.id, operator: 'isGreater', value: 10 }],
        },
      },
    });
    await createField(summary.id, {
      name: 'CondOnLookup',
      type: FieldType.ConditionalRollup,
      options: {
        foreignTableId: bridgeTable.id,
        lookupFieldId: lookupF1.id,
        expression: 'sum({values})',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: lookupF1.id, operator: 'isGreater', value: 10 }],
        },
      },
    });
    const archive = await exportFixture(project.id);
    archive.structure.name = `Legacy condition retype ${project.id}`;
    delete archive.structure.hasFieldProvenance;
    for (const table of archive.structure.tables) {
      for (const field of table.fields) delete field.exportedAsText;
    }

    const prisma = app.get(PrismaService);
    const backfill = app.get(BaseImportComputedService);
    const recompute = backfill.recomputeForTables.bind(backfill);
    let stagedBaseId: string | undefined;
    const observer = vi
      .spyOn(backfill, 'recomputeForTables')
      .mockImplementationOnce(async (ids) => {
        const staged = await prisma.tableMeta.findUniqueOrThrow({
          where: { id: ids[0] },
          select: { baseId: true },
        });
        stagedBaseId = staged.baseId;
        return recompute(ids);
      });
    const response = await postArchive(archive).finally(() => observer.mockRestore());
    expect(response.status).toBe(400);
    const failure = await response.json();
    expect(failure.message).toContain('Main.F1');
    expect(failure.message).not.toContain('invalid_operator_for_field');
    expect(stagedBaseId).toBeDefined();
    expect(await prisma.base.count({ where: { id: stagedBaseId } })).toBe(0);
    expect(await prisma.tableMeta.count({ where: { baseId: stagedBaseId } })).toBe(0);
    expect(
      await prisma.$queryRaw`SELECT 1 FROM information_schema.tables WHERE table_schema = ${stagedBaseId}`
    ).toEqual([]);
  }, 120_000);

  it('retypes array_unique and degrades sum when rollup directly targets a legacy flattened numeric column', async () => {
    const { project, main, score } = await createLookupArchiveSource([5.5, 19.5], true);
    const formatting = { type: 'decimal', precision: 2 } as const;
    const summary = await createTable(project.id, {
      name: 'Summary',
      fields: [{ name: 'Label', type: FieldType.SingleLineText }],
      records: [{ fields: { Label: 'All' } }],
    });
    const link = await createField(summary.id, {
      name: 'MainLink',
      type: FieldType.Link,
      options: { foreignTableId: main.id, relationship: Relationship.ManyMany },
    });
    await updateRecordByApi(
      summary.id,
      summary.records[0].id,
      link.id,
      main.records.map(({ id }) => ({ id }))
    );
    const rollupUnique = await createField(summary.id, {
      name: 'RollupUnique',
      type: FieldType.Rollup,
      options: { expression: 'array_unique({values})', formatting },
      lookupOptions: { foreignTableId: main.id, linkFieldId: link.id, lookupFieldId: score.id },
    });
    await createField(summary.id, {
      name: 'F2',
      type: FieldType.Formula,
      options: { expression: `{${rollupUnique.id}} + 2.5`, formatting },
    });
    const rollupSum = await createField(summary.id, {
      name: 'RollupSum',
      type: FieldType.Rollup,
      options: { expression: 'sum({values})', formatting },
      lookupOptions: { foreignTableId: main.id, linkFieldId: link.id, lookupFieldId: score.id },
    });

    const prisma = app.get(PrismaService);
    const archive = await exportFixture(project.id);
    archive.structure.name = `Legacy direct rollup ${project.id}`;
    delete archive.structure.hasFieldProvenance;
    for (const table of archive.structure.tables) {
      for (const field of table.fields) delete field.exportedAsText;
    }

    // 1. Verify Rollup(array_unique) + Formula returns 400 listing Summary.F2 instead of HTTP 500
    const backfill = app.get(BaseImportComputedService);
    const recompute = backfill.recomputeForTables.bind(backfill);
    let stagedBaseId: string | undefined;
    const observer = vi
      .spyOn(backfill, 'recomputeForTables')
      .mockImplementationOnce(async (ids) => {
        const staged = await prisma.tableMeta.findUniqueOrThrow({
          where: { id: ids[0] },
          select: { baseId: true },
        });
        stagedBaseId = staged.baseId;
        return recompute(ids);
      });
    const conflictResponse = await postArchive(archive).finally(() => observer.mockRestore());
    expect(conflictResponse.status).toBe(400);
    const failure = await conflictResponse.json();
    expect(failure.message).toContain('Summary.F2');
    expect(stagedBaseId).toBeDefined();
    expect(await prisma.base.count({ where: { id: stagedBaseId } })).toBe(0);

    // 2. Without F2, Rollup(sum) directly on flattened numeric score degrades cleanly and keeps cached 25
    const summaryStruct = named(archive.structure.tables, 'Summary');
    summaryStruct.fields = summaryStruct.fields.filter((f) => f.name !== 'F2');
    const imported = await importFixture(archive);
    const destSummaryId = imported.tableIdMap[summary.id];
    const destFields = (await getFields(destSummaryId)).data;
    expect(named(destFields, rollupSum.name).type).toBe(FieldType.SingleLineText);
    const rows = await getRecords(destSummaryId, { fieldKeyType: FieldKeyType.Name });
    expect(rows.records[0].fields[rollupSum.name]).toBe('25');
  }, 120_000);

  it('degrades conditional lookup with exactDate object predicate on a legacy flattened date column', async () => {
    const external = await newBase('External dates', 'v2');
    const project = await newBase('Legacy date predicate', 'v2');
    const ref = await createTable(external.id, {
      name: 'RefDates',
      fields: [{ name: 'Date', type: FieldType.Date }],
      records: [{ fields: { Date: '2026-01-10T00:00:00.000Z' } }],
    });
    const main = await createTable(project.id, {
      name: 'Main',
      fields: [{ name: 'Label', type: FieldType.SingleLineText }],
      records: [{ fields: { Label: 'A' } }],
    });
    const link = await createField(main.id, {
      name: 'DateLink',
      type: FieldType.Link,
      options: {
        baseId: external.id,
        foreignTableId: ref.id,
        relationship: Relationship.ManyOne,
        isOneWay: true,
      },
    });
    await updateRecordByApi(main.id, main.records[0].id, link.id, { id: ref.records[0].id });
    const flatDate = await createField(main.id, {
      name: 'When',
      type: FieldType.Date,
      isLookup: true,
      lookupOptions: {
        foreignTableId: ref.id,
        linkFieldId: link.id,
        lookupFieldId: named(ref.fields, 'Date').id,
      },
    });
    const summary = await createTable(project.id, {
      name: 'Summary',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: 'Row' } }],
    });
    await createField(summary.id, {
      name: 'MatchedLabel',
      type: FieldType.SingleLineText,
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        foreignTableId: main.id,
        lookupFieldId: named(main.fields, 'Label').id,
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: flatDate.id,
              operator: 'is',
              value: { mode: 'exactDate', exactDate: '2026-01-10T00:00:00.000Z', timeZone: 'UTC' },
            },
          ],
        },
      },
    });
    const archive = await exportFixture(project.id);
    const archivedSummary = named(archive.structure.tables, 'Summary');
    const labelColumn = named(archivedSummary.fields, 'MatchedLabel').dbFieldName;
    const cachedLabel = readCsv(archive, archivedSummary).rows[0][labelColumn];
    expect(JSON.parse(cachedLabel)).toEqual(['A']);
    archive.structure.name = `Legacy exactDate filter ${project.id}`;
    delete archive.structure.hasFieldProvenance;
    for (const table of archive.structure.tables) {
      for (const field of table.fields) delete field.exportedAsText;
    }
    const imported = await importFixture(archive);
    const destSummaryId = imported.tableIdMap[summary.id];
    const destFields = (await getFields(destSummaryId)).data;
    expect(named(destFields, 'MatchedLabel').type).toBe(FieldType.SingleLineText);
    expect(named(destFields, 'MatchedLabel').isLookup).toBeFalsy();
    const rows = await getRecords(destSummaryId, { fieldKeyType: FieldKeyType.Name });
    expect(rows.records[0].fields.MatchedLabel).toBe(cachedLabel);
  }, 120_000);

  it('compares final operand types for field equality on imported conditional lookups and counts', async () => {
    const { project, main, score } = await createLookupArchiveSource([5, 19], true);
    const summary = await createTable(project.id, {
      name: 'Summary',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Key', type: FieldType.Number },
        { name: 'Fixed', type: FieldType.Number },
      ],
      records: [{ fields: { Name: 'Comparison', Key: 5, Fixed: 5 } }],
    });
    const key = named(summary.fields, 'Key');
    const rhs = await createField(summary.id, {
      name: 'Formula key',
      type: FieldType.Formula,
      options: { expression: `{${key.id}}` },
    });
    const createComparisons = async (label: string, rhsId: string) => {
      const source = {
        foreignTableId: main.id,
        lookupFieldId: named(main.fields, 'Name').id,
        filter: {
          conjunction: 'and' as const,
          filterSet: [
            {
              fieldId: score.id,
              operator: 'is' as const,
              value: { type: 'field' as const, fieldId: rhsId },
            },
          ],
        },
      };
      await createField(summary.id, {
        name: `${label} names`,
        type: FieldType.SingleLineText,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: source,
      });
      return createField(summary.id, {
        name: `${label} count`,
        type: FieldType.ConditionalRollup,
        options: { ...source, expression: 'countall({values})' },
      });
    };
    await createComparisons('Live', rhs.id);
    const cachedCount = await createComparisons('Cached', named(summary.fields, 'Fixed').id);
    await createComparisons('Chained', cachedCount.id);
    const readRow = async (id: string) =>
      (await getRecords(id, { fieldKeyType: FieldKeyType.Name })).records[0];
    await expect
      .poll(() => readRow(summary.id))
      .toMatchObject({
        fields: {
          'Live names': ['5'],
          'Live count': 1,
          'Cached names': ['5'],
          'Cached count': 1,
        },
      });
    const archive = await exportFixture(project.id);
    delete archive.structure.hasFieldProvenance;
    for (const table of archive.structure.tables) {
      for (const field of table.fields) delete field.exportedAsText;
    }
    // Model an unmarked archive with a flattened scalar Key and the historical
    // numeric result type on its referencing formula. Keep the CSV bytes intact.
    const archivedSummary = named(archive.structure.tables, 'Summary');
    Object.assign(named(archivedSummary.fields, 'Key'), {
      type: FieldType.SingleLineText,
      dbFieldType: 'TEXT',
      cellValueType: 'string',
      options: {},
    });
    const [saved] = readCsv(archive, archivedSummary).rows;
    expect([saved[key.dbFieldName], saved[rhs.dbFieldName]]).toEqual(['5', '5']);
    const imported = await importFixture(archive);
    const id = imported.tableIdMap[summary.id];
    const fields = (await getFields(id)).data;
    expect(named(fields, 'Formula key')).toMatchObject({
      type: FieldType.Formula,
      cellValueType: 'string',
    });
    expect(named(fields, 'Live names').isConditionalLookup).toBe(true);
    expect(named(fields, 'Live count').type).toBe(FieldType.ConditionalRollup);
    expect(named(fields, 'Cached names').isLookup).toBeFalsy();
    expect(named(fields, 'Cached names').type).toBe(FieldType.SingleLineText);
    expect(named(fields, 'Cached count').type).toBe(FieldType.SingleLineText);
    expect(named(fields, 'Chained names').isConditionalLookup).toBe(true);
    expect(named(fields, 'Chained count').type).toBe(FieldType.ConditionalRollup);
    const importedRow = await readRow(id);
    const importedMain = imported.tableIdMap[main.id];
    const mainRows = (await getRecords(importedMain, { fieldKeyType: FieldKeyType.Name })).records;
    const first = mainRows.find((r) => r.fields.Name === '5')!;
    const second = mainRows.find((r) => r.fields.Name === '19')!;
    // Flattened numeric lookups use their display format; equality is now textual.
    expect([first.fields.Score, second.fields.Score, importedRow.fields['Formula key']]).toEqual([
      '5.00',
      '19.00',
      '5',
    ]);
    expect(importedRow.fields['Live names'] ?? []).toEqual([]);
    expect(importedRow.fields).toMatchObject({
      'Live count': 0,
      'Chained count': 0,
      'Cached names': '["5"]',
      'Cached count': '1',
    });
    for (const [text, label] of [
      ['5.00', '5'],
      ['19.00', '19'],
    ]) {
      await updateRecordByApi(id, importedRow.id, imported.fieldIdMap[key.id], text);
      await expect
        .poll(() => readRow(id))
        .toMatchObject({
          fields: {
            'Formula key': text,
            'Live names': [label],
            'Live count': 1,
            'Cached names': '["5"]',
            'Cached count': '1',
          },
        });
    }
    await updateRecordByApi(id, importedRow.id, imported.fieldIdMap[key.id], '42');
    await expect
      .poll(() => readRow(id))
      .toMatchObject({ fields: { 'Live count': 0, 'Cached count': '1' } });
    await updateRecordByApi(importedMain, first.id, imported.fieldIdMap[score.id], '1');
    await expect
      .poll(() => readRow(id))
      .toMatchObject({ fields: { 'Chained names': ['5'], 'Chained count': 1 } });
  }, 120_000);

  it.each(['v1', 'v2'] as const)(
    'Y6519 restores cross-project formula values from an unmodified %s export',
    async (engine) => {
      const remote = await newBase('External scores', engine);
      const local = await newBase('Displayed results', engine);
      const scores = await createTable(remote.id, {
        name: 'External',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Points', type: FieldType.Number },
        ],
        records: [5, 19].map((points) => ({ fields: { Name: String(points), Points: points } })),
      });
      const table = await createTable(local.id, {
        name: 'Results',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Native', type: FieldType.SingleLineText },
        ],
        records: ['5', '19'].map((text) => ({ fields: { Name: text, Native: text } })),
      });
      const link = await createField(table.id, {
        name: 'External score',
        type: FieldType.Link,
        options: {
          baseId: remote.id,
          foreignTableId: scores.id,
          relationship: Relationship.ManyOne,
          isOneWay: true,
        },
      });
      const lookup = await createField(table.id, {
        name: 'Score',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: {
          linkFieldId: link.id,
          foreignTableId: scores.id,
          lookupFieldId: named(scores.fields, 'Points').id,
        },
      });
      for (const [i, row] of table.records.entries()) {
        await updateRecordByApi(table.id, row.id, link.id, { id: scores.records[i].id });
      }
      for (const [name, fieldId] of [
        ['Display', lookup.id],
        ['Control', named(table.fields, 'Native').id],
      ]) {
        await createField(table.id, {
          name,
          type: FieldType.Formula,
          options: { expression: `({${fieldId}} + 1) & "!"` },
        });
      }
      const readDisplay = async (id: string) => {
        const { records } = await getRecords(id, { fieldKeyType: FieldKeyType.Name });
        return Object.fromEntries(
          records.map(({ fields }) => [fields.Name, [fields.Display, fields.Control]])
        );
      };
      const expected = { '5': ['6!', '51!'], '19': ['20!', '191!'] };
      await expect.poll(() => readDisplay(table.id)).toEqual(expected);
      const bytes = await exportBytes(local.id);
      const archive = await unpackFixture(bytes);
      const archived = named(archive.structure.tables, 'Results');
      const nameColumn = named(archived.fields, 'Name').dbFieldName;
      const displayColumn = named(archived.fields, 'Display').dbFieldName;
      const controlColumn = named(archived.fields, 'Control').dbFieldName;
      const { rows } = readCsv(archive, archived);
      expect(
        Object.fromEntries(
          rows.map((row) => [row[nameColumn], [row[displayColumn], row[controlColumn]]])
        )
      ).toEqual(expected);
      const imported = await importFixture(bytes);
      const destination = imported.tableIdMap[table.id];
      const fields = (await getFields(destination)).data;
      expect(named(fields, 'Display').type).toBe(FieldType.SingleLineText);
      expect(named(fields, 'Control').type).toBe(FieldType.Formula);
      await expect.poll(() => readDisplay(destination)).toEqual(expected);
      const { records } = await getRecords(destination, { fieldKeyType: FieldKeyType.Name });
      const five = records.find((row) => row.fields.Name === '5')!;
      await updateRecordByApi(destination, five.id, named(fields, 'Native').id, '7');
      await expect
        .poll(() => readDisplay(destination))
        .toEqual({ '5': ['6!', '71!'], '19': ['20!', '191!'] });
    },
    120_000
  );

  it.each(['v1', 'v2'] as const)(
    'preserves numeric lookup formula results from a %s archive on V2 import',
    async (sourceEngine) => {
      const source = await newBase('Lookup formula source', sourceEngine);
      const scores = await createTable(source.id, {
        name: 'Scores',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Points', type: FieldType.Number },
        ],
        records: [5, 19].map((Points) => ({ fields: { Name: String(Points), Points } })),
      });
      const totals = await createTable(source.id, {
        name: 'Totals',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: ['First', 'Second'].map((Name) => ({ fields: { Name } })),
      });
      const link = await createField(totals.id, {
        name: 'Source',
        type: FieldType.Link,
        options: { foreignTableId: scores.id, relationship: Relationship.ManyOne },
      });
      for (const [i, row] of totals.records.entries()) {
        await updateRecordByApi(totals.id, row.id, link.id, { id: scores.records[i].id });
      }
      const lookup = await createField(totals.id, {
        name: 'Score',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: {
          foreignTableId: scores.id,
          lookupFieldId: named(scores.fields, 'Points').id,
          linkFieldId: link.id,
        },
      });
      const primaryId = named(totals.fields, 'Name').id;
      await createField(totals.id, {
        name: 'Literal',
        type: FieldType.Formula,
        options: { expression: `CONCATENATE("{${lookup.id}}", {${primaryId}})` },
      });
      const next = await createField(totals.id, {
        name: 'Next',
        type: FieldType.Formula,
        options: { expression: `{${lookup.id}} + 1` },
      });
      const chained = await createField(totals.id, {
        name: 'Chained',
        type: FieldType.Formula,
        options: { expression: `{${next.id}} + 3` },
      });
      const summary = await createTable(source.id, {
        name: 'Summary',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'All' } }],
      });
      const count = await createField(summary.id, {
        name: 'Large',
        type: FieldType.ConditionalRollup,
        options: {
          foreignTableId: totals.id,
          lookupFieldId: named(totals.fields, 'Name').id,
          expression: 'countall({values})',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: next.id, operator: 'isGreater', value: 10 }],
          },
        },
      });
      const plus = await createField(summary.id, {
        name: 'Large plus one',
        type: FieldType.Formula,
        options: { expression: `{${count.id}} + 1` },
      });
      const resultTable = await createTable(source.id, {
        name: 'Result',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Result' } }],
      });
      await createField(resultTable.id, {
        name: 'Matches',
        type: FieldType.ConditionalRollup,
        options: {
          foreignTableId: summary.id,
          lookupFieldId: named(summary.fields, 'Name').id,
          expression: 'countall({values})',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: plus.id, operator: 'isGreater', value: 1 }],
          },
        },
      });
      const readNext = async (tableId: string) => {
        const { records } = await getRecords(tableId, { fieldKeyType: FieldKeyType.Name });
        return Object.fromEntries(records.map(({ fields }) => [fields.Name, fields.Next]));
      };
      const expected = { First: 6, Second: 20 };
      await expect.poll(() => readNext(totals.id)).toEqual(expected);
      const fixture = await exportFixture(source.id);
      const archivedSummary = named(fixture.structure.tables, summary.name);
      // A primary formula need not be the first field in an exported table.
      const archivedName = named(archivedSummary.fields, 'Name');
      archivedSummary.fields = [
        archivedName,
        ...archivedSummary.fields.filter((field) => field !== archivedName),
      ];
      expect(archivedSummary.fields.findIndex((field) => field.id === plus.id)).toBeGreaterThan(0);
      for (const field of archivedSummary.fields) {
        field.isPrimary = field.id === plus.id;
      }
      const archiveRows = readCsv(fixture, named(fixture.structure.tables, totals.name)).rows;
      expect(archiveRows.map((row) => row[chained.dbFieldName])).toEqual(['9', '23']);
      const intact = await importFixture(fixture);
      const intactId = intact.tableIdMap[totals.id];
      expect(named((await getFields(intactId)).data, 'Next').type).toBe(FieldType.Formula);
      await expect.poll(() => readNext(intactId)).toEqual(expected);
      const intactSummaryId = intact.tableIdMap[summary.id];
      const intactSummary = (await getFields(intactSummaryId)).data;
      expect(named(intactSummary, 'Large plus one')).toMatchObject({
        id: intact.fieldIdMap[plus.id],
        type: FieldType.Formula,
        isPrimary: true,
      });
      expect(named(intactSummary, 'Name').isPrimary).toBeFalsy();
      const intactSummaryRows = await getRecords(intactSummaryId, {
        fieldKeyType: FieldKeyType.Name,
      });
      expect(intactSummaryRows.records).toMatchObject([
        { fields: { Name: 'All', 'Large plus one': 2 } },
      ]);
      const intactRows = await getRecords(intactId, { fieldKeyType: FieldKeyType.Name });
      for (const row of intactRows.records) {
        expect(row.fields.Literal).toBe(`{${lookup.id}}${row.fields.Name}`);
      }

      fixture.structure.tables = fixture.structure.tables.filter((table) => table.id !== scores.id);
      fixture.structure.nodes = fixture.structure.nodes.filter(
        (node) => node.resourceId !== scores.id
      );
      fixture.entries.delete(`tables/${scores.id}.csv`);
      const disconnected = await importFixture(fixture);
      const tableId = disconnected.tableIdMap[totals.id];
      const fields = (await getFields(tableId)).data;
      expect(named(fields, 'Score').type).toBe(FieldType.SingleLineText);
      expect(named(fields, 'Next').type).toBe(FieldType.SingleLineText);
      expect(named(fields, 'Chained').type).toBe(FieldType.SingleLineText);
      const restoredRows = await getRecords(tableId, { fieldKeyType: FieldKeyType.Name });
      expect(named(fields, 'Literal').type).toBe(FieldType.Formula);
      for (const row of restoredRows.records) {
        expect(row.fields.Literal).toBe(`{${lookup.id}}${row.fields.Name}`);
      }
      expect(restoredRows.records.map(({ fields }) => fields.Chained)).toEqual(['9', '23']);
      expect(await readNext(tableId)).toEqual({ First: '6', Second: '20' });
      const summaryId = disconnected.tableIdMap[summary.id];
      const restoredSummary = (await getFields(summaryId)).data;
      expect(named(restoredSummary, 'Large plus one')).toMatchObject({
        id: disconnected.fieldIdMap[plus.id],
        type: FieldType.SingleLineText,
        isPrimary: true,
      });
      expect(named(restoredSummary, 'Name').isPrimary).toBeFalsy();
      const resultId = disconnected.tableIdMap[resultTable.id];
      const summaryRows = await getRecords(summaryId, { fieldKeyType: FieldKeyType.Name });
      expect(summaryRows.records).toMatchObject([
        { fields: { Name: 'All', Large: '1', 'Large plus one': '2' } },
      ]);
      expect(named((await getFields(resultId)).data, 'Matches').type).toBe(
        FieldType.SingleLineText
      );
      expect(
        (await getRecords(resultId, { fieldKeyType: FieldKeyType.Name })).records[0].fields.Matches
      ).toBe('1');
    },
    120_000
  );
  it('counts every V2 table-only manyMany source cell in either table order while retaining V1 edges and rollups', async () => {
    const source = await newBase('V2 relationship source', 'v2');
    const targets = await createTable(source.id, {
      name: 'Relation targets',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Score', type: FieldType.Number },
      ],
      records: [
        { fields: { Name: 'First', Score: 3 } },
        { fields: { Name: 'Second', Score: 4 } },
        { fields: { Name: 'Unused', Score: 9 } },
      ],
    });
    const hosts = await createTable(source.id, {
      name: 'Relation hosts',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: ['Both', 'Single', 'Empty', 'Removed host'].map((Name) => ({ fields: { Name } })),
    });
    const links: IFieldVo[] = [];
    for (const [name, relationship, isOneWay] of [
      ['Two Way', Relationship.ManyMany, false],
      ['One Way', Relationship.ManyMany, true],
      ['Parent', Relationship.ManyOne, false],
    ] as const) {
      links.push(
        await createField(hosts.id, {
          name,
          type: FieldType.Link,
          options: { foreignTableId: targets.id, relationship, isOneWay },
        })
      );
    }
    const [twoWay, oneWay, parent] = links;
    const [first, second, unused] = targets.records;
    const [both, single, empty, removedHost] = hosts.records;
    for (const link of [twoWay, oneWay]) {
      await updateRecordByApi(hosts.id, both.id, link.id, [{ id: first.id }, { id: second.id }]);
      await updateRecordByApi(hosts.id, single.id, link.id, [{ id: first.id }]);
      await createField(hosts.id, {
        name: `${link.name} Total`,
        type: FieldType.Rollup,
        options: { expression: 'sum({values})' },
        lookupOptions: {
          foreignTableId: targets.id,
          linkFieldId: link.id,
          lookupFieldId: named(targets.fields, 'Score').id,
        },
      });
    }
    await updateRecordByApi(hosts.id, removedHost.id, twoWay.id, [{ id: second.id }]);
    for (const host of [both, single]) {
      await updateRecordByApi(hosts.id, host.id, parent.id, { id: first.id });
    }
    const self = await createField(hosts.id, {
      name: 'Self Related',
      type: FieldType.Link,
      options: {
        foreignTableId: hosts.id,
        relationship: Relationship.ManyMany,
        isOneWay: false,
      },
    });
    await updateRecordByApi(hosts.id, both.id, self.id, [{ id: single.id }]);
    const fixture = await exportFixture(source.id);
    expect(
      await app.get(PrismaService).base.findUniqueOrThrow({
        where: { id: source.id },
        select: { v2Enabled: true },
      })
    ).toMatchObject({ v2Enabled: true });
    const dataPaths = [...fixture.entries.keys()].filter((path) => path.startsWith('tables/'));
    expect(dataPaths.sort()).toEqual([`tables/${hosts.id}.csv`, `tables/${targets.id}.csv`].sort());
    const archivedHosts = named(fixture.structure.tables, hosts.name);
    const archivedTargets = named(fixture.structure.tables, targets.name);
    const hostCsv = readCsv(fixture, archivedHosts);
    for (const link of [twoWay, oneWay]) {
      const cell = hostCsv.rows.find((row) => row.__id === both.id)?.[link.dbFieldName];
      expect(JSON.parse(cell!)).toEqual([
        { id: first.id, title: 'First' },
        { id: second.id, title: 'Second' },
      ]);
    }
    const missingIds = ['rec0000000000000000', 'rec0000000000000001'];
    for (const id of missingIds) {
      expect([...hosts.records, ...targets.records].map(({ id }) => id)).not.toContain(id);
    }
    const appendMissing = (row: Record<string, string>, column: string) => {
      row[column] = JSON.stringify([
        ...JSON.parse(row[column] || '[]'),
        ...missingIds.map((id) => ({ id })),
        { id: missingIds[0] },
      ]);
    };
    for (const id of [both.id, single.id, empty.id]) {
      for (const link of [twoWay, oneWay]) {
        appendMissing(
          hostCsv.rows.find((row) => row.__id === id)!,
          link.dbFieldName
        );
      }
    }
    const selfInverseId = (self.options as ILinkFieldOptions).symmetricFieldId!;
    const archivedSelfInverse = archivedHosts.fields.find(({ id }) => id === selfInverseId)!;
    appendMissing(
      hostCsv.rows.find((row) => row.__id === both.id)!,
      self.dbFieldName
    );
    appendMissing(
      hostCsv.rows.find((row) => row.__id === single.id)!,
      archivedSelfInverse.dbFieldName
    );
    // Its surviving inverse cell references a missing target and counts once;
    // the removed source row itself contributes no archived cell.
    hostCsv.rows = hostCsv.rows.filter((row) => row.__id !== removedHost.id);
    writeCsv(fixture, archivedHosts, hostCsv);
    const targetCsv = readCsv(fixture, archivedTargets);
    const inverseId = (twoWay.options as ILinkFieldOptions).symmetricFieldId!;
    const archivedInverse = archivedTargets.fields.find(({ id }) => id === inverseId)!;
    appendMissing(
      targetCsv.rows.find((row) => row.__id === first.id)!,
      archivedInverse.dbFieldName
    );
    writeCsv(fixture, archivedTargets, targetCsv);

    const assertImportedManyMany = async (tableOrder: ArchiveTable[]) => {
      fixture.structure.tables = tableOrder;
      const result = await importFixture(fixture);
      const tables = (await getTableList(result.base.id)).data;
      const importedHosts = named(tables, hosts.name);
      const importedTargets = named(tables, targets.name);
      const hostFields = (await getFields(importedHosts.id)).data;
      const targetFields = (await getFields(importedTargets.id)).data;
      const hostRecords = await getRecords(importedHosts.id, { fieldKeyType: FieldKeyType.Name });
      const targetRecords = await getRecords(importedTargets.id, { fieldKeyType: FieldKeyType.Id });
      expect(hostRecords.records.map(({ id }) => id).sort()).toEqual(
        [both.id, single.id, empty.id].sort()
      );
      expect(targetRecords.records.map(({ id }) => id).sort()).toEqual(
        [first.id, second.id, unused.id].sort()
      );
      const importedBoth = hostRecords.records.find(({ id }) => id === both.id)!;
      const importedSingle = hostRecords.records.find(({ id }) => id === single.id)!;
      const importedEmpty = hostRecords.records.find(({ id }) => id === empty.id)!;
      const linkIds = (value: unknown) =>
        ((value ?? []) as { id: string }[]).map(({ id }) => id).sort();
      for (const link of [twoWay, oneWay]) {
        expect(linkIds(importedBoth.fields[link.name])).toEqual([first.id, second.id].sort());
        expect(linkIds(importedSingle.fields[link.name])).toEqual([first.id]);
        expect(linkIds(importedEmpty.fields[link.name])).toEqual([]);
        expect(importedBoth.fields[`${link.name} Total`]).toBe(7);
        expect(importedSingle.fields[`${link.name} Total`]).toBe(3);
      }
      for (const host of [importedBoth, importedSingle]) {
        expect(host.fields.Parent).toEqual({ id: first.id, title: 'First' });
      }
      expect(importedEmpty.fields.Parent ?? null).toBeNull();
      for (const link of [twoWay, parent]) {
        const importedLink = named(hostFields, link.name);
        const linkInverseId = (importedLink.options as ILinkFieldOptions).symmetricFieldId!;
        const inverse = targetFields.find(({ id }) => id === linkInverseId)!;
        expect(inverse.options).toMatchObject({
          relationship: link.id === parent.id ? Relationship.OneMany : Relationship.ManyMany,
          symmetricFieldId: importedLink.id,
        });
        expect(
          linkIds(targetRecords.records.find(({ id }) => id === first.id)!.fields[inverse.id])
        ).toEqual([both.id, single.id].sort());
        expect(
          linkIds(targetRecords.records.find(({ id }) => id === unused.id)!.fields[inverse.id])
        ).toEqual([]);
      }
      const twoWayInverseId = (named(hostFields, 'Two Way').options as ILinkFieldOptions)
        .symmetricFieldId!;
      expect(
        linkIds(targetRecords.records.find(({ id }) => id === second.id)!.fields[twoWayInverseId])
      ).toEqual([both.id]);
      const selfInverse = hostFields.find(({ id }) => id === result.fieldIdMap[selfInverseId])!;
      expect(linkIds(importedBoth.fields['Self Related'])).toEqual([single.id]);
      expect(linkIds(importedSingle.fields[selfInverse.name])).toEqual([both.id]);
      const oneWayOptions = named(hostFields, 'One Way').options as ILinkFieldOptions;
      expect(oneWayOptions.isOneWay).toBe(true);
      expect(oneWayOptions.symmetricFieldId).toBeUndefined();
      // Six host cells (including all-invalid cells), two opposite-side cells,
      // and two self-relation fields. IDs and inverse effects add no extra cells.
      await expectSkippedLinkCells(result.base.id, 10);
    };

    for (const tableOrder of [
      [archivedTargets, archivedHosts],
      [archivedHosts, archivedTargets],
    ]) {
      await assertImportedManyMany(tableOrder);
    }
  }, 120_000);

  it('keeps the authoritative manyMany order when reciprocal single-item cells are restored', async () => {
    const source = await newBase('Reciprocal order source', 'v2');
    const targets = await createTable(source.id, {
      name: 'Targets',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: ['B1', 'B2'].map((Name) => ({ fields: { Name } })),
    });
    const hosts = await createTable(source.id, {
      name: 'Hosts',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'S' } }],
    });
    const [b1, b2] = targets.records;
    const [s] = hosts.records;
    const link = await createField(hosts.id, {
      name: 'Related',
      type: FieldType.Link,
      options: { foreignTableId: targets.id, relationship: Relationship.ManyMany },
    });
    await updateRecordByApi(hosts.id, s.id, link.id, [{ id: b2.id }, { id: b1.id }]);

    const fixture = await exportFixture(source.id);
    const archivedHosts = named(fixture.structure.tables, hosts.name);
    const archivedTargets = named(fixture.structure.tables, targets.name);
    const hostLink = named(archivedHosts.fields, 'Related');
    const hostCsv = readCsv(fixture, archivedHosts);
    const hostRow = hostCsv.rows.find((row) => row.__id === s.id)!;
    // A two-item forward cell defines the order. Each inverse cell has one item,
    // so restoring it must not reset the shared junction order to a tie.
    hostRow[hostLink.dbFieldName] = JSON.stringify([
      { id: b2.id, title: 'B2' },
      { id: b1.id, title: 'B1' },
    ]);
    writeCsv(fixture, archivedHosts, hostCsv);

    const inverseId = (hostLink.options as ILinkFieldOptions).symmetricFieldId!;
    const archivedInverse = archivedTargets.fields.find(({ id }) => id === inverseId)!;
    const targetCsv = readCsv(fixture, archivedTargets);
    for (const target of [b1, b2]) {
      const row = targetCsv.rows.find((candidate) => candidate.__id === target.id)!;
      expect(JSON.parse(row[archivedInverse.dbFieldName])).toEqual([{ id: s.id, title: 'S' }]);
    }
    writeCsv(fixture, archivedTargets, targetCsv);

    // The importer consumes ZIP entries in order. Reordering structure.tables alone
    // keeps both rounds on the export order, so move the two table CSVs as well.
    const originalEntries = new Map(fixture.entries);
    const entriesInOrder = (tables: ArchiveTable[]) => {
      const entries = new Map(originalEntries);
      for (const table of tables) entries.delete(`tables/${table.id}.csv`);
      for (const table of tables) {
        const path = `tables/${table.id}.csv`;
        entries.set(path, originalEntries.get(path)!);
      }
      return entries;
    };

    for (const tableOrder of [
      [archivedTargets, archivedHosts],
      [archivedHosts, archivedTargets],
    ]) {
      fixture.structure.tables = tableOrder;
      fixture.entries = entriesInOrder(tableOrder);
      const result = await importFixture(fixture);
      const tables = (await getTableList(result.base.id)).data;
      const importedHosts = named(tables, hosts.name);
      const importedTargets = named(tables, targets.name);
      const hostRecords = await getRecords(importedHosts.id, { fieldKeyType: FieldKeyType.Name });
      const hostCell = hostRecords.records.find(({ id }) => id === s.id)!.fields.Related as {
        id: string;
      }[];
      expect(hostCell.map(({ id }) => id)).toEqual([b2.id, b1.id]);

      const hostFields = (await getFields(importedHosts.id)).data;
      const importedInverseId = (named(hostFields, 'Related').options as ILinkFieldOptions)
        .symmetricFieldId!;
      const targetRecords = await getRecords(importedTargets.id, {
        fieldKeyType: FieldKeyType.Id,
      });
      for (const target of [b1, b2]) {
        const inverseCell = targetRecords.records.find(({ id }) => id === target.id)!.fields[
          importedInverseId
        ] as { id: string }[];
        expect(inverseCell.map(({ id }) => id)).toEqual([s.id]);
      }
    }
  }, 120_000);

  it('keeps a self-link manyMany order when forward and inverse cells share a batch', async () => {
    const source = await newBase('Self link order source', 'v2');
    const nodes = await createTable(source.id, {
      name: 'Nodes',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: ['S', 'B1', 'B2'].map((Name) => ({ fields: { Name } })),
    });
    const [s, b1, b2] = nodes.records;
    const link = await createField(nodes.id, {
      name: 'Related',
      type: FieldType.Link,
      options: { foreignTableId: nodes.id, relationship: Relationship.ManyMany },
    });
    await updateRecordByApi(nodes.id, s.id, link.id, [{ id: b2.id }, { id: b1.id }]);

    const fixture = await exportFixture(source.id);
    const archived = named(fixture.structure.tables, nodes.name);
    const archivedLink = named(archived.fields, 'Related');
    const csv = readCsv(fixture, archived);
    csv.rows.find((row) => row.__id === s.id)![archivedLink.dbFieldName] = JSON.stringify([
      { id: b2.id, title: 'B2' },
      { id: b1.id, title: 'B1' },
    ]);
    writeCsv(fixture, archived, csv);

    const result = await importFixture(fixture);
    const tables = (await getTableList(result.base.id)).data;
    const imported = named(tables, nodes.name);
    const fields = (await getFields(imported.id)).data;
    const importedLink = fields.find(({ id }) => id === result.fieldIdMap[link.id])!;
    const inverseId = (importedLink.options as ILinkFieldOptions).symmetricFieldId!;
    const records = await getRecords(imported.id, { fieldKeyType: FieldKeyType.Id });
    const forward = records.records.find(({ id }) => id === s.id)!.fields[importedLink.id] as {
      id: string;
    }[];
    expect(forward.map(({ id }) => id)).toEqual([b2.id, b1.id]);
    for (const target of [b1, b2]) {
      const inverse = records.records.find(({ id }) => id === target.id)!.fields[inverseId] as {
        id: string;
      }[];
      expect(inverse.map(({ id }) => id)).toEqual([s.id]);
    }
  }, 120_000);

  it('bounds V2 import transaction locks for high-fanout two-way links', async () => {
    const source = await newBase('Wide reciprocal export', 'v2');
    const ref = await createTable(source.id, {
      name: 'Ref',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Hub' } }],
    });
    const main = await createTable(source.id, {
      name: 'Main',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Leaf' } }],
    });
    const unused = await createTable(source.id, {
      name: 'Other',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Independent' } }],
    });
    await createField(main.id, {
      name: 'Unused reference',
      type: FieldType.Link,
      options: { foreignTableId: unused.id, relationship: Relationship.ManyOne, isOneWay: true },
    });
    const links: IFieldVo[] = [];
    for (const relationship of [Relationship.ManyOne, Relationship.ManyMany]) {
      const link = await createField(main.id, {
        name: relationship,
        type: FieldType.Link,
        options: { foreignTableId: ref.id, relationship },
      });
      const target = { id: ref.records[0].id };
      await updateRecordByApi(
        main.id,
        main.records[0].id,
        link.id,
        relationship === Relationship.ManyOne ? target : [target]
      );
      links.push(link);
    }
    const fixture = await exportFixture(source.id);
    const hub = named(fixture.structure.tables, ref.name);
    const leaves = named(fixture.structure.tables, main.name);
    const leafCsv = readCsv(fixture, leaves);
    const prototype = leafCsv.rows[0];
    const leafIds = Array.from({ length: 128 }, (_, i) => `rec${String(i).padStart(16, '0')}`);
    leafCsv.rows = leafIds.map((id, i) => ({
      ...prototype,
      __id: id,
      __auto_number: String(i + 1),
    }));
    writeCsv(fixture, leaves, leafCsv);
    const hubCsv = readCsv(fixture, hub);
    const inverseIds = links.map((link) => (link.options as ILinkFieldOptions).symmetricFieldId!);
    for (const inverseId of inverseIds) {
      const inverse = hub.fields.find(({ id }) => id === inverseId)!;
      hubCsv.rows[0][inverse.dbFieldName] = JSON.stringify(
        leafIds.map((id) => ({ id, title: 'Leaf' }))
      );
    }
    writeCsv(fixture, hub, hubCsv);

    const container = await app.get(V2ContainerService).getContainerForSpace(spaceId);
    const repo = container.resolve<ITableRecordRepository>(v2CoreTokens.tableRecordRepository);
    const data = container.resolve<Kysely<unknown>>(v2DataDbTokens.db);
    const write = repo.updateManyStream.bind(repo);
    const samples: { advisory: number; relations: number }[] = [];
    let checkedConcurrentWrite = false;
    const observe = vi.spyOn(repo, 'updateManyStream').mockImplementation(async (...args) => {
      const result = await write(...args);
      const db = resolvePostgresDbOrTx(data, args[0]);
      const { rows } = await sql<{ advisory: number; relations: number }>`
        SELECT count(*) FILTER (WHERE locktype = 'advisory')::int AS advisory,
          count(*) FILTER (WHERE locktype = 'relation' AND mode = 'ExclusiveLock')::int AS relations
        FROM pg_locks WHERE pid = pg_backend_pid() AND granted`.execute(db);
      samples.push(rows[0]);
      if (!checkedConcurrentWrite && args[1].name().toString() === main.name) {
        const tables = await app.get(PrismaService).tableMeta.findMany({
          where: { baseId: args[1].baseId().toString(), deletedTime: null },
          select: { name: true, dbTableName: true },
        });
        const target = named(tables, ref.name).dbTableName;
        const other = named(tables, unused.name).dbTableName;
        // A second connection asks for the same table lock a normal UPDATE requires.
        await expect(
          data.transaction().execute(async (trx) => {
            await sql`LOCK TABLE ${sql.table(target)} IN ROW EXCLUSIVE MODE NOWAIT`.execute(trx);
          })
        ).rejects.toMatchObject({ code: '55P03' });
        await data.transaction().execute(async (trx) => {
          await sql`LOCK TABLE ${sql.table(other)} IN ROW EXCLUSIVE MODE NOWAIT`.execute(trx);
        });
        checkedConcurrentWrite = true;
      }
      return result;
    });
    let imported: IImportBaseVo;
    try {
      imported = await importFixture(fixture);
    } finally {
      observe.mockRestore();
    }
    expect(samples.length).toBeGreaterThan(0);
    expect(checkedConcurrentWrite).toBe(true);
    for (const sample of samples) {
      expect(sample.advisory).toBeLessThan(8);
      expect(sample.relations).toBeGreaterThanOrEqual(2);
      expect(sample.relations).toBeLessThanOrEqual(4);
    }
    const hubRows = await getRecords(imported.tableIdMap[ref.id], {
      fieldKeyType: FieldKeyType.Id,
    });
    for (const inverseId of inverseIds) {
      const cell = hubRows.records[0].fields[imported.fieldIdMap[inverseId]] as { id: string }[];
      expect(cell.map(({ id }) => id).sort()).toEqual(leafIds);
    }
    const leafRows = await getRecords(imported.tableIdMap[main.id], {
      fieldKeyType: FieldKeyType.Name,
      take: 128,
    });
    expect(leafRows.records).toHaveLength(leafIds.length);
    for (const row of leafRows.records) {
      expect(row.fields.manyOne).toMatchObject({ id: ref.records[0].id });
      expect(row.fields.manyMany).toMatchObject([{ id: ref.records[0].id }]);
    }

    let failedBase = '';
    let physicalTables: string[] = [];
    let before: unknown[] = [];
    let afterWrite: unknown[] = [];
    const snapshot = async (db: Kysely<unknown>) => {
      const images: unknown[] = [];
      for (const name of physicalTables) {
        const { rows } = await sql<{ image: string }>`
          SELECT to_jsonb(t)::text AS image FROM ${sql.table(name)} t ORDER BY 1`.execute(db);
        images.push(rows.map((row) => row.image));
      }
      return images;
    };
    const abort = vi.spyOn(repo, 'updateManyStream').mockImplementation(async (...args) => {
      const tx = resolvePostgresDbOrTx(data, args[0]);
      const baseId = args[1].baseId().toString();
      const prisma = app.get(PrismaService);
      const tables = await prisma.tableMeta.findMany({ where: { baseId, deletedTime: null } });
      const many = await prisma.field.findFirstOrThrow({
        where: {
          tableId: named(tables, main.name).id,
          name: Relationship.ManyMany,
          deletedTime: null,
        },
      });
      physicalTables = [
        named(tables, main.name).dbTableName,
        named(tables, ref.name).dbTableName,
        (JSON.parse(many.options!) as ILinkFieldOptions).fkHostTableName,
      ];
      before = await snapshot(tx);
      const result = await write(...args);
      if (result.isOk() && result.value.totalUpdated > 0) {
        afterWrite = await snapshot(tx);
        failedBase = args[1].baseId().toString();
        baseIds.add(failedBase);
        // Actual PG error after the batch's physical writes, before UoW commit.
        await sql`SELECT 1 / 0`.execute(resolvePostgresDbOrTx(data, args[0]));
      }
      return result;
    });
    try {
      await expect(importFixture(fixture)).rejects.toThrow();
    } finally {
      abort.mockRestore();
    }
    expect(failedBase).not.toBe('');
    expect(afterWrite).not.toEqual(before);
    expect(await snapshot(data)).toEqual(before);
  }, 120_000);

  it.each(['after ordinary commit', 'unrestricted'] as const)(
    'commits a waiting ordinary link update after a V2 import batch (backfill: %s)',
    async (backfillOrder) => {
      const source = await newBase('Concurrent reciprocal writes', 'v2');
      const targets = await createTable(source.id, {
        name: 'Targets',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: ['A', 'B'].map((Name) => ({ fields: { Name } })),
      });
      const hosts = await createTable(source.id, {
        name: 'Hosts',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'S' } }],
      });
      const [a, b] = targets.records;
      const [s] = hosts.records;
      for (const relationship of [Relationship.ManyOne, Relationship.ManyMany]) {
        const field = await createField(hosts.id, {
          name: relationship,
          type: FieldType.Link,
          options: { foreignTableId: targets.id, relationship },
        });
        const value = { id: a.id };
        await updateRecordByApi(
          hosts.id,
          s.id,
          field.id,
          relationship === Relationship.ManyOne ? value : [value]
        );
      }
      const fixture = await exportFixture(source.id);
      // Apply the host CSV last so no subsequent inverse restore can overwrite the ordinary write.
      const path = `tables/${hosts.id}.csv`;
      const hostCsv = fixture.entries.get(path)!;
      fixture.entries.delete(path);
      fixture.entries.set(path, hostCsv);
      // The host batch is the only source of the archived edges.
      const archivedTargets = named(fixture.structure.tables, targets.name);
      const targetCsv = readCsv(fixture, archivedTargets);
      for (const inverse of archivedTargets.fields.filter(
        (field) => field.type === FieldType.Link
      )) {
        for (const row of targetCsv.rows) row[inverse.dbFieldName] = '';
      }
      writeCsv(fixture, archivedTargets, targetCsv);

      const container = await app.get(V2ContainerService).getContainerForSpace(spaceId);
      const repo = container.resolve<ITableRecordRepository>(v2CoreTokens.tableRecordRepository);
      const data = container.resolve<Kysely<unknown>>(v2DataDbTokens.db);
      const write = repo.updateManyStream.bind(repo);
      let ordinary: Promise<number> | undefined;
      const computed = app.get(BaseImportComputedService);
      const recompute = computed.recomputeForTables.bind(computed);
      const physical = async (
        db: Kysely<unknown>,
        parent: ILinkFieldOptions,
        edges: ILinkFieldOptions
      ) => {
        const fk = await sql<{ id: string }>`SELECT ${sql.id(parent.foreignKeyName)} AS id
        FROM ${sql.table(parent.fkHostTableName)} WHERE __id = ${s.id}`.execute(db);
        const junction = await sql<{ id: string }>`SELECT ${sql.id(edges.foreignKeyName)} AS id
        FROM ${sql.table(edges.fkHostTableName)} WHERE ${sql.id(edges.selfKeyName)} = ${s.id}`.execute(
          db
        );
        return [fk.rows.map((row) => row.id), junction.rows.map((row) => row.id)];
      };
      const gate = vi.spyOn(repo, 'updateManyStream').mockImplementation(async (...args) => {
        const result = await write(...args);
        if (args[1].name().toString() !== hosts.name || ordinary) return result;
        const tx = resolvePostgresDbOrTx(data, args[0]);
        const id = args[1].id().toString();
        const fields = (await getFields(id)).data;
        const parent = named(fields, Relationship.ManyOne);
        const edges = named(fields, Relationship.ManyMany);
        expect(
          await physical(
            tx,
            parent.options as ILinkFieldOptions,
            edges.options as ILinkFieldOptions
          )
        ).toEqual([[a.id], [a.id]]);
        const {
          rows: [blocker],
        } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx);
        ordinary = fetch(`${appUrl}/api/table/${id}/record/${s.id}`, {
          method: 'PATCH',
          headers: { cookie, 'content-type': 'application/json', 'x-canary': 'true' },
          body: JSON.stringify({
            fieldKeyType: 'id',
            record: {
              fields: {
                [parent.id]: { id: b.id },
                [edges.id]: [{ id: b.id }],
              },
            },
          }),
        }).then((response) => response.status);
        // Release the batch only after PostgreSQL observes a separate connection waiting on it.
        await expect
          .poll(
            async () =>
              (
                await sql<{ waiting: boolean }>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND ${blocker.pid}::int = ANY(pg_blocking_pids(pid))
      ) AS waiting`.execute(data)
              ).rows[0].waiting,
            { timeout: 10_000 }
          )
          .toBe(true);
        return result;
      });
      const backfillGate =
        backfillOrder === 'after ordinary commit'
          ? vi.spyOn(computed, 'recomputeForTables').mockImplementation(async (ids) => {
              expect(await ordinary).toBe(200);
              return recompute(ids);
            })
          : undefined;
      let imported: IImportBaseVo;
      try {
        imported = await importFixture(fixture);
      } finally {
        gate.mockRestore();
        backfillGate?.mockRestore();
        if (ordinary) expect(await ordinary).toBe(200);
      }
      expect(ordinary).toBeDefined();
      const hostId = imported.tableIdMap[hosts.id];
      const fields = (await getFields(hostId)).data;
      const parent = named(fields, Relationship.ManyOne).options as ILinkFieldOptions;
      const edges = named(fields, Relationship.ManyMany).options as ILinkFieldOptions;
      expect(await physical(data, parent, edges)).toEqual([[b.id], [b.id]]);
      const forward = await getRecords(hostId, { fieldKeyType: FieldKeyType.Name });
      expect(forward.records).toMatchObject([
        { id: s.id, fields: { manyOne: { id: b.id }, manyMany: [{ id: b.id }] } },
      ]);
      const targetId = imported.tableIdMap[targets.id];
      const inverseFields = (await getFields(targetId)).data;
      const reverse = await getRecords(targetId, { fieldKeyType: FieldKeyType.Id });
      for (const options of [parent, edges]) {
        const inverse = inverseFields.find((field) => field.id === options.symmetricFieldId);
        expect(inverse, JSON.stringify({ options, inverseFields })).toBeDefined();
        const reverseEdges = Object.fromEntries(
          reverse.records.map((row) => [row.id, row.fields[inverse!.id] ?? []])
        );
        expect(
          reverseEdges,
          `${inverse!.name} (${inverse!.id}): ${JSON.stringify(reverse.records)}`
        ).toEqual({
          [a.id]: [],
          [b.id]: [{ id: s.id, title: 'S' }],
        });
      }
    },
    120_000
  );

  it.each([{ missingPointer: false }, { missingPointer: true }] as const)(
    'keeps rows and legal edges while clearing dangling targets during v2 import (missing symmetric pointer: $missingPointer)',
    async ({ missingPointer }) => {
      const source = await newBase('Dangling relation source');
      const targets = await createTable(source.id, {
        name: 'Dangling targets',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: ['Kept target', 'Removed target'].map((Name) => ({ fields: { Name } })),
      });
      const hosts = await createTable(source.id, {
        name: 'Dangling hosts',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: ['Mixed links', 'Dangling link', 'Empty link'].map((Name) => ({
          fields: { Name },
        })),
      });
      const many = await createField(hosts.id, {
        name: 'Related',
        type: FieldType.Link,
        options: {
          foreignTableId: targets.id,
          relationship: Relationship.ManyMany,
          isOneWay: false,
        },
      });
      const parent = await createField(hosts.id, {
        name: 'Parent',
        type: FieldType.Link,
        options: {
          foreignTableId: targets.id,
          relationship: Relationship.ManyOne,
          isOneWay: false,
        },
      });
      const [kept, removed] = targets.records;
      const [mixed, dangling, empty] = hosts.records;
      await updateRecordByApi(hosts.id, mixed.id, many.id, [{ id: kept.id }, { id: removed.id }]);
      await updateRecordByApi(hosts.id, mixed.id, parent.id, { id: kept.id });
      await updateRecordByApi(hosts.id, dangling.id, parent.id, { id: removed.id });
      const fixture = await exportFixture(source.id);
      const archivedTargets = named(fixture.structure.tables, targets.name);
      const targetCsv = readCsv(fixture, archivedTargets);
      expect(targetCsv.rows).toHaveLength(2);
      targetCsv.rows = targetCsv.rows.filter((row) => row.__id !== removed.id);
      writeCsv(fixture, archivedTargets, targetCsv);
      // Preserve the archive's link cells, physical FK and junction rows: only the target is absent.
      const hostCsv = readCsv(fixture, named(fixture.structure.tables, hosts.name));
      expect(
        hostCsv.rows.find((row) => row.__id === dangling.id)?.[
          (parent.options as ILinkFieldOptions).foreignKeyName
        ]
      ).toBe(removed.id);
      expect(
        JSON.parse(hostCsv.rows.find((row) => row.__id === mixed.id)![many.dbFieldName])
      ).toEqual([
        { id: kept.id, title: 'Kept target' },
        { id: removed.id, title: 'Removed target' },
      ]);

      if (missingPointer) {
        const archivedHosts = named(fixture.structure.tables, hosts.name);
        const related = named(archivedHosts.fields, many.name);
        delete (related.options as ILinkFieldOptions).symmetricFieldId;
      }
      const result = await importFixture(fixture);
      const tables = (await getTableList(result.base.id)).data;
      const importedHosts = named(tables, hosts.name);
      const importedTargets = named(tables, targets.name);
      const hostRecords = await getRecords(importedHosts.id, { fieldKeyType: FieldKeyType.Name });
      const targetRecords = await getRecords(importedTargets.id, { fieldKeyType: FieldKeyType.Id });
      expect(hostRecords.records.map(({ id }) => id).sort()).toEqual(
        [mixed.id, dangling.id, empty.id].sort()
      );
      expect(targetRecords.records.map(({ id }) => id)).toEqual([kept.id]);
      const mixedRow = hostRecords.records.find(({ id }) => id === mixed.id)!;
      const danglingRow = hostRecords.records.find(({ id }) => id === dangling.id)!;
      const emptyRow = hostRecords.records.find(({ id }) => id === empty.id)!;
      expect(mixedRow.fields.Related).toEqual([{ id: kept.id, title: 'Kept target' }]);
      expect(mixedRow.fields.Parent).toEqual({ id: kept.id, title: 'Kept target' });
      for (const row of [danglingRow, emptyRow]) {
        expect(row.fields.Parent ?? null).toBeNull();
        expect(row.fields.Related ?? null).toBeNull();
      }
      const fields = (await getFields(importedHosts.id)).data;
      const targetFields = (await getFields(importedTargets.id)).data;
      for (const name of ['Related', 'Parent']) {
        const options = named(fields, name).options as ILinkFieldOptions;
        const inverse = targetFields.find(({ id }) => id === options.symmetricFieldId)!;
        expect(targetRecords.records[0].fields[inverse.id]).toEqual([
          { id: mixed.id, title: 'Mixed links' },
        ]);
      }
      const parentOptions = named(fields, 'Parent').options as ILinkFieldOptions;
      const knex = await app.get(DataDbClientManager).dataKnexForBase(result.base.id);
      const physical = await knex(importedHosts.dbTableName).select({
        id: '__id',
        fk: parentOptions.foreignKeyName,
      });
      expect(physical.find(({ id }) => id === mixed.id)?.fk).toBe(kept.id);
      expect(physical.find(({ id }) => id === dangling.id)?.fk).toBeNull();
      expect(physical.find(({ id }) => id === empty.id)?.fk).toBeNull();

      const deadline = Date.now() + 5000;
      let skippedLinkCells = 0;
      while (Date.now() < deadline) {
        const notifications = await app.get(PrismaService).notification.findMany({
          where: {
            toUserId: actorId,
            type: NotificationTypeEnum.System,
            severity: NotificationSeverityEnum.Warning,
            urlPath: `/base/${result.base.id}`,
          },
        });
        const warnings = notifications.flatMap(({ messageI18n }) => {
          if (!messageI18n) return [];
          const message = JSON.parse(messageI18n) as {
            i18nKey: string;
            context: { skippedUserCells: number; skippedLinkCells: number };
          };
          if (message.i18nKey !== 'notification.baseImport.skippedCells') return [];
          expect(Object.keys(message.context).sort()).toEqual([
            'skippedLinkCells',
            'skippedUserCells',
          ]);
          expect(message.context.skippedUserCells).toBe(0);
          for (const privateValue of [
            actorId,
            removed.id,
            'Removed target',
            mixed.id,
            'Mixed links',
          ]) {
            expect(messageI18n).not.toContain(String(privateValue));
          }
          return [message.context.skippedLinkCells];
        });
        skippedLinkCells = warnings.reduce((sum, count) => sum + count, 0);
        if (skippedLinkCells >= 2) break;
        await delay(25);
      }
      // A mixed multi-link cell counts once, plus the single dangling manyOne cell.
      expect(skippedLinkCells).toBe(2);
    },
    60_000
  );

  it.each([{ isOneWay: false }, { isOneWay: true }] as const)(
    'counts one V2 cell with 70001 missing targets once in v2 (one-way: $isOneWay)',
    async ({ isOneWay }) => {
      const source = await newBase('Large synthetic reference source', 'v2');
      const targets = await createTable(source.id, {
        name: 'Large reference targets',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Present target' } }],
      });
      const hosts = await createTable(source.id, {
        name: 'Large reference hosts',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Preserved host' } }],
      });
      const link = await createField(hosts.id, {
        name: 'Related',
        type: FieldType.Link,
        options: {
          foreignTableId: targets.id,
          relationship: Relationship.ManyMany,
          isOneWay,
        },
      });
      const host = hosts.records[0];
      const target = targets.records[0];
      await updateRecordByApi(hosts.id, host.id, link.id, [{ id: target.id }]);
      const fixture = await exportFixture(source.id);
      expect(
        [...fixture.entries.keys()].filter((path) => path.startsWith('tables/')).sort()
      ).toEqual([`tables/${hosts.id}.csv`, `tables/${targets.id}.csv`].sort());
      const occupiedIds = new Set([host.id, target.id]);
      const missingIds: string[] = [];
      for (let index = 0; missingIds.length < 70_001; index++) {
        const id = `rec${String(index).padStart(16, '0')}`;
        if (!occupiedIds.has(id)) missingIds.push(id);
      }
      expect(new Set(missingIds).size).toBe(70_001);
      expect(missingIds.every((id) => /^rec\d{16}$/.test(id))).toBe(true);
      const archivedHosts = named(fixture.structure.tables, hosts.name);
      const archivedTargets = named(fixture.structure.tables, targets.name);
      // The target's symmetric cache is chosen for V1 reconstruction; the huge
      // source cell must still be read and counted independently of that cache.
      fixture.structure.tables = [archivedTargets, archivedHosts];
      const csv = readCsv(fixture, archivedHosts);
      expect(csv.rows).toHaveLength(1);
      const row = csv.rows.find(({ __id }) => __id === host.id);
      if (!row) throw new Error('Export omitted the synthetic host');
      // Only this JSON cell changes: a retained edge plus validly shaped missing IDs.
      row[link.dbFieldName] = JSON.stringify([
        { id: target.id, title: 'Present target' },
        ...missingIds.map((id) => ({ id })),
      ]);
      writeCsv(fixture, archivedHosts, csv);

      const result = await importFixture(fixture);
      const importedHosts = await getRecords(result.tableIdMap[hosts.id], {
        fieldKeyType: FieldKeyType.Name,
      });
      const importedTargets = await getRecords(result.tableIdMap[targets.id], {
        fieldKeyType: FieldKeyType.Id,
      });
      expect(importedHosts.records).toHaveLength(1);
      expect(importedTargets.records).toHaveLength(1);
      expect(importedHosts.records[0]).toMatchObject({
        id: host.id,
        fields: {
          Name: 'Preserved host',
          Related: [{ id: target.id, title: 'Present target' }],
        },
      });
      expect(importedHosts.records[0].fields.Related).toEqual([
        { id: target.id, title: 'Present target' },
      ]);
      expect(importedTargets.records[0].id).toBe(target.id);
      if (!isOneWay) {
        const inverseId = (link.options as ILinkFieldOptions).symmetricFieldId!;
        expect(importedTargets.records[0].fields[result.fieldIdMap[inverseId]]).toEqual([
          { id: host.id, title: 'Preserved host' },
        ]);
      }
      await expectSkippedLinkCells(result.base.id, 1);
    },
    60_000
  );

  const postgresSqlState = (error: unknown): string | undefined => {
    if (error === null || typeof error !== 'object' || !('code' in error)) return undefined;
    return typeof error.code === 'string' ? error.code : undefined;
  };

  const createCsvRingFixture = async () => {
    const source = await newBase('CSV FK cycle source');
    const tables: ITableFullVo[] = [];
    for (const suffix of ['A', 'B', 'C']) {
      tables.push(
        await createTable(source.id, {
          name: `CSV cycle ${suffix}`,
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: `Cycle ${suffix}` } }],
        })
      );
    }
    const links: IFieldVo[] = [];
    for (const [index, table] of tables.entries()) {
      links.push(
        await createField(table.id, {
          name: 'Next',
          type: FieldType.Link,
          options: {
            foreignTableId: tables[(index + 1) % tables.length].id,
            relationship: Relationship.ManyOne,
            isOneWay: false,
          },
        })
      );
    }
    return { source, tables, links };
  };

  // SQL-level scheduling probe: production executor and FK SQL generators, not handleChunk
  // or an assertion that an uninstrumented HTTP request deterministically creates this lock graph.
  it('serializes mixed CSV FK DDL through the real per-job executor without PostgreSQL 40P01', async () => {
    const { source, tables, links } = await createCsvRingFixture();
    const manager = app.get(DataDbClientManager);
    const compiler = await manager.dataKnexForBase(source.id);
    const dataPrisma = await manager.dataPrismaForBase(source.id);
    const route = await manager.getDataDatabaseForBase(source.id);
    const clients = tables.map(() => new Client({ connectionString: route.connectionUrl }));
    const statements: Array<{ drop: string; add: string; insert: string; update: string }> = [];
    for (const [index, table] of tables.entries()) {
      const foreignTable = tables[(index + 1) % tables.length];
      const options = links[index].options as ILinkFieldOptions;
      const constraints = await dataPrisma.$queryRawUnsafe<{ name: string }[]>(
        `SELECT conname AS name FROM pg_constraint
         WHERE contype = 'f' AND conrelid = $1::regclass AND confrelid = $2::regclass`,
        compiler.ref(table.dbTableName).toQuery(),
        compiler.ref(foreignTable.dbTableName).toQuery()
      );
      expect(constraints).toHaveLength(1);
      const constraintName = constraints[0].name;
      const drop = compiler.schema
        .alterTable(table.dbTableName, (builder) => {
          builder.dropForeign(options.foreignKeyName, constraintName);
        })
        .toQuery();
      const [schema, tableName] = table.dbTableName.split('.');
      const [referencedTableSchema, referencedTableName] = foreignTable.dbTableName.split('.');
      const add = postgresAddForeignKeyNotValidSql(compiler, {
        schema,
        tableName,
        constraintName,
        columnName: options.foreignKeyName,
        referencedTableSchema,
        referencedTableName,
        referencedColumnName: '__id',
        deleteRule: 'NO ACTION',
      });
      const rows = await dataPrisma.$queryRawUnsafe<Record<string, unknown>[]>(
        compiler(table.dbTableName).select('*').toQuery()
      );
      expect(rows).toHaveLength(1);
      statements.push({
        drop,
        add,
        insert: compiler(table.dbTableName).insert(rows[0]).toQuery(),
        update: compiler(table.dbTableName)
          .where('__id', table.records[0].id)
          .update({ [options.foreignKeyName]: foreignTable.records[0].id })
          .toQuery(),
      });
    }
    // The third session represents the real post-commit ADD stage, not a third DROP.
    await dataPrisma.$executeRawUnsafe(statements[2].drop);
    for (const table of tables) {
      await dataPrisma.$executeRawUnsafe(compiler(table.dbTableName).delete().toQuery());
    }
    const [probeSchema] = tables[0].dbTableName.split('.');
    const witnessTable = `${probeSchema}.t8537_csv_rollback_witness`;
    await dataPrisma.$executeRawUnsafe(
      compiler.raw('CREATE TABLE ?? (task integer PRIMARY KEY)', [witnessTable]).toQuery()
    );
    // Invoke the private executor used by the real per-job BatchProcessor, not a copied queue.
    const processor = app.get(BaseImportCsvQueueProcessor) as unknown as {
      createChunkExecutor(): (task: () => Promise<void>) => Promise<void>;
    };
    const execute = processor.createChunkExecutor();
    const release = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const started: Array<{ ready: Promise<void>; hasOwnerLock: boolean }> = [];
    let settled: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await Promise.all(clients.map((client) => client.connect()));
      const tasks = clients.map((client, index) =>
        execute(async () => {
          const ready = Promise.withResolvers<void>();
          const observation = { ready: ready.promise, hasOwnerLock: false };
          started.push(observation);
          firstStarted.resolve();
          try {
            await client.query('BEGIN');
            // Only a failing deadline, never a timeout-dependent success branch.
            await client.query("SET LOCAL statement_timeout = '10s'");
            const ownerMode = index === 2 ? 'SHARE ROW EXCLUSIVE' : 'ACCESS EXCLUSIVE';
            await client.query(
              compiler
                .raw(`LOCK TABLE ?? IN ${ownerMode} MODE`, [tables[index].dbTableName])
                .toQuery()
            );
            observation.hasOwnerLock = true;
            ready.resolve();
            await release.promise;
            // A separate FK-free witness avoids acquiring referenced-table locks via INSERT
            // triggers before the actual two DROP / one ADD deadlock statements run.
            await client.query(compiler(witnessTable).insert({ task: index }).toQuery());
            if (index === 2) {
              await client.query(statements[index].insert);
              await client.query(statements[index].update);
              await client.query(statements[index].add);
            } else {
              await client.query(statements[index].drop);
              await client.query(statements[index].insert);
              await client.query(statements[index].update);
            }
            await client.query('COMMIT');
          } catch (error) {
            ready.resolve();
            await client.query('ROLLBACK');
            throw error;
          }
        })
      );
      settled = Promise.allSettled(tasks);
      await firstStarted.promise;
      // Eager starts all three synchronously; a tail starts only the first. Do not
      // wait for a second task: it correctly cannot start under serialization.
      const active = [...started];
      await Promise.all(active.map(({ ready }) => ready));
      expect(active.every(({ hasOwnerLock }) => hasOwnerLock)).toBe(true);
      release.resolve();
      const results = await settled;
      const codes = results.map((result) =>
        result.status === 'rejected' ? postgresSqlState(result.reason) : null
      );
      if (results.some((result) => result.status === 'rejected')) {
        // Failures must actually be the customer's SQLSTATE, not a CHECK failpoint.
        expect(codes).toContain('40P01');
        for (const [index, result] of results.entries()) {
          if (result.status !== 'rejected') continue;
          expect(
            await dataPrisma.$queryRawUnsafe<{ count: number }[]>(
              compiler
                .raw('SELECT count(*)::int AS count FROM ??', [tables[index].dbTableName])
                .toQuery()
            )
          ).toEqual([{ count: 0 }]);
          expect(
            await dataPrisma.$queryRawUnsafe<{ count: number }[]>(
              compiler
                .raw('SELECT count(*)::int AS count FROM ?? WHERE task = ?', [witnessTable, index])
                .toQuery()
            )
          ).toEqual([{ count: 0 }]);
        }
      }
      expect(
        results.map(({ status }) => status),
        `PostgreSQL SQLSTATEs: ${JSON.stringify(codes)}`
      ).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
      // DROP work commits before these restorations, as in the CSV processor.
      await dataPrisma.$executeRawUnsafe(statements[0].add);
      await dataPrisma.$executeRawUnsafe(statements[1].add);
      for (const [index, table] of tables.entries()) {
        const options = links[index].options as ILinkFieldOptions;
        expect(
          await dataPrisma.$queryRawUnsafe<{ id: string; fk: string }[]>(
            compiler(table.dbTableName).select({ id: '__id', fk: options.foreignKeyName }).toQuery()
          )
        ).toEqual([
          { id: table.records[0].id, fk: tables[(index + 1) % tables.length].records[0].id },
        ]);
      }
    } finally {
      release.resolve();
      if (settled) await settled;
      await Promise.all(clients.map((client) => client.end()));
      await dataPrisma.$executeRawUnsafe(compiler.schema.dropTable(witnessTable).toQuery());
    }
  }, 60_000);

  it('restores all three CSV tables and cyclic FK caches through HTTP import', async () => {
    const { source, tables, links } = await createCsvRingFixture();
    for (const [index, table] of tables.entries()) {
      await updateRecordByApi(table.id, table.records[0].id, links[index].id, {
        id: tables[(index + 1) % tables.length].records[0].id,
      });
    }
    const fixture = await exportFixture(source.id);
    expect([...fixture.entries.keys()].filter((path) => path.startsWith('tables/')).sort()).toEqual(
      tables.map(({ id }) => `tables/${id}.csv`).sort()
    );
    const result = await importFixture(fixture);
    const importedTables = (await getTableList(result.base.id)).data;
    expect(importedTables).toHaveLength(3);
    const manager = app.get(DataDbClientManager);
    const compiler = await manager.dataKnexForBase(result.base.id);
    const dataPrisma = await manager.dataPrismaForBase(result.base.id);
    for (const [index, table] of tables.entries()) {
      const importedTable = importedTables.find(({ id }) => id === result.tableIdMap[table.id])!;
      const fields = (await getFields(importedTable.id)).data;
      const forward = fields.find(({ id }) => id === result.fieldIdMap[links[index].id])!;
      const previousIndex = (index + tables.length - 1) % tables.length;
      const sourceReverseId = (links[previousIndex].options as ILinkFieldOptions).symmetricFieldId!;
      const reverse = fields.find(({ id }) => id === result.fieldIdMap[sourceReverseId])!;
      const next = tables[(index + 1) % tables.length];
      const previous = tables[previousIndex];
      const api = await getRecords(importedTable.id, { fieldKeyType: FieldKeyType.Id });
      expect(api.records).toHaveLength(1);
      expect(api.records[0].id).toBe(table.records[0].id);
      expect(api.records[0].fields[forward.id]).toEqual({
        id: next.records[0].id,
        title: `Cycle ${String.fromCharCode(65 + ((index + 1) % tables.length))}`,
      });
      expect(api.records[0].fields[reverse.id]).toEqual([
        {
          id: previous.records[0].id,
          title: `Cycle ${String.fromCharCode(65 + previousIndex)}`,
        },
      ]);
      const rows = await dataPrisma.$queryRawUnsafe<Record<string, unknown>[]>(
        compiler(importedTable.dbTableName)
          .select({
            id: '__id',
            fk: (forward.options as ILinkFieldOptions).foreignKeyName,
            forward: forward.dbFieldName,
            reverse: reverse.dbFieldName,
          })
          .toQuery()
      );
      expect(rows).toEqual([
        {
          id: table.records[0].id,
          fk: next.records[0].id,
          forward: api.records[0].fields[forward.id],
          reverse: api.records[0].fields[reverse.id],
        },
      ]);
    }
    const notifications = await app.get(PrismaService).notification.findMany({
      where: {
        toUserId: actorId,
        type: NotificationTypeEnum.System,
        urlPath: `/base/${result.base.id}`,
      },
    });
    expect(
      notifications.map(({ messageI18n }) => JSON.parse(messageI18n ?? '{}').i18nKey)
    ).not.toContain('notification.baseImport.failed');
  }, 60_000);

  describe('T8959 legacy split manyMany junction repair', () => {
    const parseSseEvents = async <T extends { ruleId?: string; status?: string }>(
      response: Response
    ): Promise<T[]> => {
      expect(response.ok, `SSE HTTP ${response.status}`).toBe(true);
      const body = await response.text();
      return body
        .split('\n\n')
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.startsWith('data: '))
        .map((chunk) => JSON.parse(chunk.slice('data: '.length)) as T)
        .filter(
          (event) =>
            event.ruleId !== 'connection' &&
            event.ruleId !== 'completion' &&
            event.status !== 'pending' &&
            event.status !== 'running'
        );
    };

    const withV2 = async <T>(fn: () => Promise<T>): Promise<T> => {
      process.env.FORCE_V2_ALL = 'true';
      try {
        return await fn();
      } finally {
        process.env.FORCE_V2_ALL = 'false';
      }
    };

    const drainBaseOutbox = async (baseId: string) => {
      const prisma = app.get(PrismaService);
      await expect
        .poll(
          () =>
            prisma.computedUpdateOutbox.count({
              where: { baseId, status: { in: ['pending', 'processing'] } },
            }),
          { timeout: 30_000, message: `Computed outbox did not drain for base ${baseId}` }
        )
        .toBe(0);
    };

    const splitManyManyPair = async (params: {
      baseId: string;
      mainTableDbName: string;
      refTableDbName: string;
      mainFieldId: string;
      refFieldId: string;
    }) => {
      const prisma = app.get(PrismaService);
      const manager = app.get(DataDbClientManager);
      const compiler = await manager.dataKnexForBase(params.baseId);
      const dataPrisma = await manager.dataPrismaForBase(params.baseId);

      const refRow = await prisma.field.findUniqueOrThrow({ where: { id: params.refFieldId } });
      const refOpts = JSON.parse(refRow.options as string) as ILinkFieldOptions;
      const keepJunction = refOpts.fkHostTableName;
      const candMainFirst = `${params.baseId}.junction_${params.mainFieldId}_${params.refFieldId}`;
      const candRefFirst = `${params.baseId}.junction_${params.refFieldId}_${params.mainFieldId}`;
      const splitJunction = keepJunction === candMainFirst ? candRefFirst : candMainFirst;
      const [schema, splitName] = splitJunction.split('.');
      const refSelf = `__fk_${params.mainFieldId}`;
      const refForeign = `__fk_${params.refFieldId}`;
      const splitUnique = `uniq_sp_${params.refFieldId}_${params.mainFieldId}`;

      await dataPrisma.$executeRawUnsafe(
        compiler
          .raw(
            `CREATE TABLE ??.?? (
            __id SERIAL PRIMARY KEY,
            ?? text,
            ?? text,
            __order double precision,
            CONSTRAINT ?? UNIQUE (??, ??)
          )`,
            [schema, splitName, refSelf, refForeign, splitUnique, refSelf, refForeign]
          )
          .toQuery()
      );
      await dataPrisma.$executeRawUnsafe(
        compiler
          .raw(
            `ALTER TABLE ??.??
           ADD CONSTRAINT ?? FOREIGN KEY (??) REFERENCES ?? (__id) ON DELETE CASCADE,
           ADD CONSTRAINT ?? FOREIGN KEY (??) REFERENCES ?? (__id) ON DELETE CASCADE`,
            [
              schema,
              splitName,
              `fk_sp1_${params.refFieldId}`,
              refSelf,
              params.refTableDbName,
              `fk_sp2_${params.mainFieldId}`,
              refForeign,
              params.mainTableDbName,
            ]
          )
          .toQuery()
      );

      const [, keepName] = keepJunction.split('.');
      await dataPrisma.$executeRawUnsafe(
        compiler
          .raw(`INSERT INTO ??.?? (??, ??, __order) SELECT ??, ??, __order FROM ??.??`, [
            schema,
            splitName,
            refSelf,
            refForeign,
            refSelf,
            refForeign,
            schema,
            keepName,
          ])
          .toQuery()
      );

      await prisma.field.update({
        where: { id: params.refFieldId },
        data: {
          options: JSON.stringify({
            ...refOpts,
            fkHostTableName: splitJunction,
            selfKeyName: refSelf,
            foreignKeyName: refForeign,
          }),
        },
      });

      const canonicalJunction =
        params.mainFieldId < params.refFieldId ? keepJunction : splitJunction;
      const redundantJunction = canonicalJunction === keepJunction ? splitJunction : keepJunction;

      return { canonicalJunction, redundantJunction, keepJunction, splitJunction, splitUnique };
    };

    const relationExists = async (baseId: string, qualifiedName: string): Promise<boolean> => {
      const dataPrisma = await app.get(DataDbClientManager).dataPrismaForBase(baseId);
      const [schema, tableName] = qualifiedName.split('.');
      const rows = await dataPrisma.$queryRawUnsafe<{ present: boolean }[]>(
        `SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS present`,
        schema,
        tableName
      );
      return rows[0]?.present === true;
    };

    it('auto-converges undiverged split manyMany junctions, drops redundant table, and restores forward/reverse sync (Y6653)', async () => {
      const base = await newBase('T8959 undiverged split manyMany', 'v2');
      await withV2(async () => {
        const refTable = await createTable(base.id, {
          name: 'Ref',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Ref 1' } }, { fields: { Name: 'Ref 2' } }],
        });
        const mainTable = await createTable(base.id, {
          name: 'Main',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Main 1' } }],
        });

        const related = await createField(mainTable.id, {
          name: 'Related',
          type: FieldType.Link,
          options: {
            foreignTableId: refTable.id,
            relationship: Relationship.ManyMany,
          },
        });
        const relatedOpts = related.options as ILinkFieldOptions;
        const leavesId = relatedOpts.symmetricFieldId!;
        const mainNameField = named(mainTable.fields, 'Name');

        const mainNamesLookup = await createField(refTable.id, {
          name: 'MainNames',
          type: FieldType.SingleLineText,
          isLookup: true,
          lookupOptions: {
            foreignTableId: mainTable.id,
            linkFieldId: leavesId,
            lookupFieldId: mainNameField.id,
          },
        });
        const mainCountRollup = await createField(refTable.id, {
          name: 'MainCount',
          type: FieldType.Rollup,
          options: { expression: 'counta({values})' },
          lookupOptions: {
            foreignTableId: mainTable.id,
            linkFieldId: leavesId,
            lookupFieldId: mainNameField.id,
          },
        });

        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[0].id },
        ]);
        await drainBaseOutbox(base.id);

        const { canonicalJunction, redundantJunction } = await splitManyManyPair({
          baseId: base.id,
          mainTableDbName: mainTable.dbTableName,
          refTableDbName: refTable.dbTableName,
          mainFieldId: related.id,
          refFieldId: leavesId,
        });

        // 1. Check detects auto-repairable split junction on both sides.
        const initialChecks = await parseSseEvents<IV2SchemaIntegrityCheckResult>(
          await fetch(
            `${appUrl}/api/v2/integrity/base/${base.id}/check-stream?statuses=error&statuses=warn`,
            { headers: { cookie, 'x-canary': 'true' } }
          )
        );
        const splitChecks = initialChecks.filter((item) =>
          item.ruleId.startsWith('many_many_shared_junction:')
        );
        expect(splitChecks.length).toBeGreaterThanOrEqual(1);
        expect(splitChecks[0]).toMatchObject({
          status: 'error',
          repair: { available: true, mode: 'auto' },
        });
        expect(splitChecks[0]?.details?.missingItems?.[0]?.code).toBe(
          'many_many_split_junction_identical'
        );

        // 2. Dry-run leaves both junction tables untouched.
        await parseSseEvents<IV2SchemaIntegrityRepairResult>(
          await fetch(`${appUrl}/api/v2/integrity/base/${base.id}/repair-stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie, 'x-canary': 'true' },
            body: JSON.stringify({ dryRun: true, targetStatuses: ['error'] }),
          })
        );
        expect(await relationExists(base.id, redundantJunction)).toBe(true);
        expect(await relationExists(base.id, canonicalJunction)).toBe(true);

        // 3. Apply auto-repair across base; redundant table is dropped and integrity check is clean.
        const repairEvents = await parseSseEvents<IV2SchemaIntegrityRepairResult>(
          await fetch(`${appUrl}/api/v2/integrity/base/${base.id}/repair-stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie, 'x-canary': 'true' },
            body: JSON.stringify({ targetStatuses: ['error'] }),
          })
        );
        expect(repairEvents.some((e) => e.status === 'error')).toBe(false);
        expect(await relationExists(base.id, canonicalJunction)).toBe(true);
        expect(await relationExists(base.id, redundantJunction)).toBe(false);

        const postChecks = await parseSseEvents<IV2SchemaIntegrityCheckResult>(
          await fetch(
            `${appUrl}/api/v2/integrity/base/${base.id}/check-stream?statuses=error&statuses=warn`,
            { headers: { cookie, 'x-canary': 'true' } }
          )
        );
        expect(postChecks).toEqual([]);

        // 4. Rebind Main.Related -> Ref 2; Ref.Leaves + Lookup/Rollup must stay synchronized.
        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[1].id },
        ]);
        await drainBaseOutbox(base.id);

        const refRecords = (await getRecords(refTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records;
        const ref1 = refRecords.find((r) => r.id === refTable.records[0].id)!;
        const ref2 = refRecords.find((r) => r.id === refTable.records[1].id)!;
        expect(ref1.fields[leavesId] ?? []).toEqual([]);
        expect(ref1.fields[mainNamesLookup.id] ?? []).toEqual([]);
        expect(ref1.fields[mainCountRollup.id] ?? 0).toBe(0);
        expect(ref2.fields[leavesId]).toEqual([{ id: mainTable.records[0].id, title: 'Main 1' }]);
        expect(ref2.fields[mainNamesLookup.id]).toEqual(['Main 1']);
        expect(ref2.fields[mainCountRollup.id]).toBe(1);

        // 5. Unlink from the reverse side and verify that Main.Related loses the same edge.
        const readRelated = async () => {
          const { records } = await getRecords(mainTable.id, { fieldKeyType: FieldKeyType.Id });
          return records[0].fields[related.id] ?? [];
        };
        expect(await readRelated()).toEqual([{ id: ref2.id, title: 'Ref 2' }]);
        await updateRecordByApi(refTable.id, ref2.id, leavesId, null);
        await drainBaseOutbox(base.id);
        expect(await readRelated()).toEqual([]);
      });
    }, 60_000);

    const repairDivergedPair = async (interrupt: boolean) => {
      const base = await newBase('T8959 diverged split manyMany', 'v2');
      await withV2(async () => {
        const refTable = await createTable(base.id, {
          name: 'Ref',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Ref 1' } }, { fields: { Name: 'Ref 2' } }],
        });
        const mainTable = await createTable(base.id, {
          name: 'Main',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Main 1' } }],
        });

        const related = await createField(mainTable.id, {
          name: 'Related',
          type: FieldType.Link,
          options: {
            foreignTableId: refTable.id,
            relationship: Relationship.ManyMany,
          },
        });
        const leavesId = (related.options as ILinkFieldOptions).symmetricFieldId!;
        const mainNameField = named(mainTable.fields, 'Name');
        const mainNamesLookup = await createField(refTable.id, {
          name: 'MainNames',
          type: FieldType.SingleLineText,
          isLookup: true,
          lookupOptions: {
            foreignTableId: mainTable.id,
            linkFieldId: leavesId,
            lookupFieldId: mainNameField.id,
          },
        });
        const mainCountRollup = await createField(refTable.id, {
          name: 'MainCount',
          type: FieldType.Rollup,
          options: { expression: 'counta({values})' },
          lookupOptions: {
            foreignTableId: mainTable.id,
            linkFieldId: leavesId,
            lookupFieldId: mainNameField.id,
          },
        });

        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[0].id },
        ]);
        await drainBaseOutbox(base.id);

        const { keepJunction, splitJunction } = await splitManyManyPair({
          baseId: base.id,
          mainTableDbName: mainTable.dbTableName,
          refTableDbName: refTable.dbTableName,
          mainFieldId: related.id,
          refFieldId: leavesId,
        });

        // Reproducing Y6653: edit Main.Related after upgrade while junctions are split.
        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[1].id },
        ]);
        await drainBaseOutbox(base.id);

        // Diverged: Ref 1 still shows stale Main 1, Ref 2 is empty.
        const divergedRefs = (await getRecords(refTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records;
        expect(divergedRefs.find((r) => r.id === refTable.records[0].id)!.fields[leavesId]).toEqual(
          [{ id: mainTable.records[0].id, title: 'Main 1' }]
        );
        expect(
          divergedRefs.find((r) => r.id === refTable.records[1].id)!.fields[leavesId] ?? []
        ).toEqual([]);

        // Integrity check reports diverged manual repair; auto base repair refuses to drop data.
        const checks = await parseSseEvents<IV2SchemaIntegrityCheckResult>(
          await fetch(
            `${appUrl}/api/v2/integrity/base/${base.id}/check-stream?statuses=error&statuses=warn`,
            { headers: { cookie, 'x-canary': 'true' } }
          )
        );
        const divergedCheck = checks.find(
          (item) => item.ruleId === `many_many_shared_junction:${related.id}`
        );
        expect(divergedCheck).toMatchObject({
          status: 'error',
          repair: { available: true, mode: 'manual' },
        });
        expect(divergedCheck?.details?.missingItems?.[0]?.code).toBe(
          'many_many_split_junction_diverged'
        );

        const autoRepairs = await parseSseEvents<IV2SchemaIntegrityRepairResult>(
          await fetch(`${appUrl}/api/v2/integrity/base/${base.id}/repair-stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie, 'x-canary': 'true' },
            body: JSON.stringify({ targetStatuses: ['error'] }),
          })
        );
        const autoRuleResult = autoRepairs.find(
          (r) => r.ruleId === `many_many_shared_junction:${related.id}`
        );
        expect(autoRuleResult?.outcome).toBe('manual');
        expect(await relationExists(base.id, keepJunction)).toBe(true);
        expect(await relationExists(base.id, splitJunction)).toBe(true);

        const repair = {
          fieldId: related.id,
          ruleId: `many_many_shared_junction:${related.id}`,
          manualRepairValues: { resolution: 'keep_current' },
        };
        if (interrupt) {
          // Stop consuming at the same boundary as an SSE disconnect, after the physical
          // switch commits and before the stream's backfill callback can run.
          await runWithTestUser(app.get<ClsService<IClsStore>>(ClsService), async () => {
            const stream = await app
              .get(IntegrityV2Service)
              .createRepairStream(mainTable.id, repair);
            for await (const event of stream) {
              if (event.ruleId === repair.ruleId && event.outcome === 'repaired') break;
            }
          });
          expect(await relationExists(base.id, splitJunction)).toBe(false);
          const pending = await parseSseEvents<IV2SchemaIntegrityCheckResult>(
            await fetch(`${appUrl}/api/v2/integrity/base/${base.id}/check-stream?statuses=error`, {
              headers: { cookie, 'x-canary': 'true' },
            })
          );
          expect(pending.find((item) => item.ruleId === repair.ruleId)).toMatchObject({
            status: 'error',
            details: { missingItems: [{ code: 'many_many_backfill_pending' }] },
            repair: { available: true, mode: 'auto' },
          });
        }
        const manualRepairs = await parseSseEvents<IV2SchemaIntegrityRepairResult>(
          await fetch(`${appUrl}/api/v2/integrity/table/${mainTable.id}/repair-stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie, 'x-canary': 'true' },
            body: JSON.stringify(
              interrupt ? { fieldId: related.id, ruleId: repair.ruleId } : repair
            ),
          })
        );
        expect(manualRepairs.filter((event) => event.status === 'error')).toEqual([]);
        expect(
          manualRepairs.find((r) => r.ruleId === `many_many_shared_junction:${related.id}`)
        ).toMatchObject({ status: 'success', outcome: 'repaired' });
        expect(await relationExists(base.id, keepJunction)).toBe(true);
        expect(await relationExists(base.id, splitJunction)).toBe(false);

        // Immediately after manual repair (via post-repair backfill), Ref.Leaves and Rollup match Main.Related.
        const convergedRefs = (await getRecords(refTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records;
        expect(
          convergedRefs.find((r) => r.id === refTable.records[0].id)!.fields[mainNamesLookup.id] ??
            []
        ).toEqual([]);
        expect(
          convergedRefs.find((r) => r.id === refTable.records[1].id)!.fields[mainNamesLookup.id]
        ).toEqual(['Main 1']);
        const remaining = await parseSseEvents<IV2SchemaIntegrityCheckResult>(
          await fetch(`${appUrl}/api/v2/integrity/base/${base.id}/check-stream?statuses=error`, {
            headers: { cookie, 'x-canary': 'true' },
          })
        );
        expect(
          remaining.filter((item) => item.ruleId.startsWith('many_many_shared_junction:'))
        ).toEqual([]);
        expect(
          convergedRefs.find((r) => r.id === refTable.records[0].id)!.fields[leavesId] ?? []
        ).toEqual([]);
        expect(
          convergedRefs.find((r) => r.id === refTable.records[0].id)!.fields[mainCountRollup.id] ??
            0
        ).toBe(0);
        expect(
          convergedRefs.find((r) => r.id === refTable.records[1].id)!.fields[leavesId]
        ).toEqual([{ id: mainTable.records[0].id, title: 'Main 1' }]);
        expect(
          convergedRefs.find((r) => r.id === refTable.records[1].id)!.fields[mainCountRollup.id]
        ).toBe(1);

        // Further edits after repair stay synchronized in both directions.
        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[0].id },
        ]);
        await drainBaseOutbox(base.id);
        const afterEditRefs = (await getRecords(refTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records;
        expect(
          afterEditRefs.find((r) => r.id === refTable.records[0].id)!.fields[leavesId]
        ).toEqual([{ id: mainTable.records[0].id, title: 'Main 1' }]);
        expect(
          afterEditRefs.find((r) => r.id === refTable.records[1].id)!.fields[leavesId] ?? []
        ).toEqual([]);
      });
    };

    it(
      'requires manual strategy for diverged split junctions and backfills caches/dependents immediately after manual repair',
      () => repairDivergedPair(false),
      60_000
    );

    it(
      'resumes interrupted backfill from a new request and clears the integrity error only after convergence',
      () => repairDivergedPair(true),
      60_000
    );

    const byodbUrl = process.env.BYODB_E2E_DATA_DATABASE_URL;
    const metaUrl =
      process.env.PRISMA_META_DATABASE_URL ??
      process.env.PRISMA_DATABASE_URL ??
      process.env.DATABASE_URL;
    const databaseId = (url: string) => {
      const { host, pathname } = new URL(url);
      return host + pathname;
    };
    const separate = byodbUrl && metaUrl && databaseId(byodbUrl) !== databaseId(metaUrl);
    for (const layout of ['default', 'byodb'] as const) {
      describe.skipIf(layout === 'byodb' && !separate)(
        `duplicate surviving pairs (${layout})`,
        () => {
          let targetSpaceId = spaceId;
          const internalSchema = `split_pair_${Date.now().toString(36)}`;
          beforeAll(async () => {
            if (layout === 'byodb') {
              const space = await createSpace({
                name: 'Split junction recovery',
                dataDb: {
                  mode: 'byodb',
                  url: byodbUrl!,
                  targetMode: 'initialize-empty',
                  internalSchema,
                },
              });
              targetSpaceId = space.id;
            }
          }, 60_000);
          afterAll(async () => {
            if (targetSpaceId === spaceId) return;
            await permanentDeleteSpace(targetSpaceId);
            const client = new Client({ connectionString: byodbUrl });
            await client.connect();
            try {
              await client.query(`DROP SCHEMA IF EXISTS "${internalSchema}" CASCADE`);
            } finally {
              await client.end();
            }
          });

          it.each(['auto', 'union'])(
            'blocks %s until duplicates are resolved, then backfills distinct links',
            async (strategy) => {
              await withV2(async () => {
                const base = await createBase({
                  name: `T8959 ${strategy}`,
                  spaceId: targetSpaceId,
                });
                baseIds.add(base.id);
                const ref = await createTable(base.id, {
                  name: 'Ref',
                  fields: [{ name: 'Name', type: FieldType.SingleLineText }],
                  records: [{ fields: { Name: 'Ref 1' } }, { fields: { Name: 'Ref 2' } }],
                });
                const main = await createTable(base.id, {
                  name: 'Main',
                  fields: [{ name: 'Name', type: FieldType.SingleLineText }],
                  records: [{ fields: { Name: 'Main 1' } }],
                });
                const link = await createField(main.id, {
                  name: 'Related',
                  type: FieldType.Link,
                  options: { foreignTableId: ref.id, relationship: Relationship.ManyMany },
                });
                const other = (link.options as ILinkFieldOptions).symmetricFieldId!;
                const lookupOptions = {
                  foreignTableId: ref.id,
                  linkFieldId: link.id,
                  lookupFieldId: named(ref.fields, 'Name').id,
                };
                const names = await createField(main.id, {
                  name: 'Names',
                  type: FieldType.SingleLineText,
                  isLookup: true,
                  lookupOptions,
                });
                const count = await createField(main.id, {
                  name: 'Count',
                  type: FieldType.Rollup,
                  options: { expression: 'counta({values})' },
                  lookupOptions,
                });
                const twice = await createField(main.id, {
                  name: 'Twice',
                  type: FieldType.Formula,
                  options: { expression: `{${count.id}} * 2` },
                });
                await updateRecordByApi(main.id, main.records[0].id, link.id, [
                  { id: ref.records[0].id },
                ]);
                await drainBaseOutbox(base.id);
                // Split off the smaller field so the survivor always has exactly the
                // fixture's pair constraint, regardless of native junction indexes.
                const mainSurvives = link.id < other;
                const {
                  canonicalJunction: kept,
                  redundantJunction: dropped,
                  splitUnique,
                } = await splitManyManyPair({
                  baseId: base.id,
                  mainTableDbName: mainSurvives ? ref.dbTableName : main.dbTableName,
                  refTableDbName: mainSurvives ? main.dbTableName : ref.dbTableName,
                  mainFieldId: mainSurvives ? other : link.id,
                  refFieldId: mainSurvives ? link.id : other,
                });
                const manager = app.get(DataDbClientManager);
                const data = await manager.dataPrismaForBase(base.id);
                const knex = await manager.dataKnexForBase(base.id);
                const execute = (statement: string, args: string[]) =>
                  data.$executeRawUnsafe(knex.raw(statement, args).toQuery());
                const keys = [`__fk_${other}`, `__fk_${link.id}`];
                await execute('ALTER TABLE ?? DROP CONSTRAINT ??', [kept, splitUnique]);
                await execute('UPDATE ?? SET __order = 1', [kept]);
                await execute('INSERT INTO ?? (??, ??, __order) SELECT ??, ??, 8 FROM ??', [
                  kept,
                  ...keys,
                  ...keys,
                  kept,
                ]);
                if (strategy === 'union') {
                  await execute('UPDATE ?? SET ?? = ?, __order = 2', [
                    dropped,
                    keys[1],
                    ref.records[1].id,
                  ]);
                }
                const ruleId = `many_many_shared_junction:${link.id}`;
                const repair = async () => {
                  const events = await parseSseEvents<IV2SchemaIntegrityRepairResult>(
                    await fetch(`${appUrl}/api/v2/integrity/table/${main.id}/repair-stream`, {
                      method: 'POST',
                      headers: { 'content-type': 'application/json', cookie, 'x-canary': 'true' },
                      body: JSON.stringify({
                        fieldId: link.id,
                        ruleId,
                        manualRepairValues:
                          strategy === 'union' ? { resolution: 'union' } : undefined,
                      }),
                    })
                  );
                  return events.find((event) => event.ruleId === ruleId);
                };
                const pairsSql = knex
                  .raw('SELECT ?? AS target, __order FROM ?? ORDER BY __order', [keys[1], kept])
                  .toQuery();
                expect(await repair()).toMatchObject({ status: 'error' });
                expect(await relationExists(base.id, dropped)).toBe(true);
                expect(await data.$queryRawUnsafe(pairsSql)).toEqual([
                  { target: ref.records[0].id, __order: 1 },
                  { target: ref.records[0].id, __order: 8 },
                ]);

                // The operator keeps the first occurrence and restores pair uniqueness before retrying.
                await execute('DELETE FROM ?? WHERE __order = 8', [kept]);
                await execute('ALTER TABLE ?? ADD CONSTRAINT ?? UNIQUE (??, ??)', [
                  kept,
                  splitUnique,
                  ...keys,
                ]);
                expect(await repair()).toMatchObject({ status: 'success', outcome: 'repaired' });
                expect(await relationExists(base.id, dropped)).toBe(false);
                const expected = ref.records.slice(0, strategy === 'union' ? 2 : 1);
                expect(await data.$queryRawUnsafe(pairsSql)).toEqual(
                  expected.map(({ id }, i) => ({ target: id, __order: i + 1 }))
                );
                const { records } = await getRecords(main.id, { fieldKeyType: FieldKeyType.Id });
                expect(records[0].fields[link.id]).toEqual(
                  expected.map(({ id }, i) => ({ id, title: `Ref ${i + 1}` }))
                );
                expect(records[0].fields[names.id]).toEqual(expected.map((_, i) => `Ref ${i + 1}`));
                expect(records[0].fields[count.id]).toBe(expected.length);
                expect(records[0].fields[twice.id]).toBe(expected.length * 2);
                const checks = await parseSseEvents<IV2SchemaIntegrityCheckResult>(
                  await fetch(
                    `${appUrl}/api/v2/integrity/base/${base.id}/check-stream?statuses=error&statuses=warn`,
                    { headers: { cookie, 'x-canary': 'true' } }
                  )
                );
                expect(checks).toEqual([]);
              });
            },
            60_000
          );
        }
      );
    }

    it('merges both edge sets cleanly when manual repair uses union strategy', async () => {
      const base = await newBase('T8959 diverged union manyMany', 'v2');
      await withV2(async () => {
        const refTable = await createTable(base.id, {
          name: 'Ref',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Ref 1' } }, { fields: { Name: 'Ref 2' } }],
        });
        const mainTable = await createTable(base.id, {
          name: 'Main',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Main 1' } }],
        });

        const related = await createField(mainTable.id, {
          name: 'Related',
          type: FieldType.Link,
          options: {
            foreignTableId: refTable.id,
            relationship: Relationship.ManyMany,
          },
        });
        const leavesId = (related.options as ILinkFieldOptions).symmetricFieldId!;

        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[0].id },
        ]);
        await drainBaseOutbox(base.id);

        const { canonicalJunction, redundantJunction } = await splitManyManyPair({
          baseId: base.id,
          mainTableDbName: mainTable.dbTableName,
          refTableDbName: refTable.dbTableName,
          mainFieldId: related.id,
          refFieldId: leavesId,
        });

        // Edit forward side to Ref 2 only; symmetric junction still holds Ref 1.
        await updateRecordByApi(mainTable.id, mainTable.records[0].id, related.id, [
          { id: refTable.records[1].id },
        ]);
        await drainBaseOutbox(base.id);

        const unionRepairs = await parseSseEvents<IV2SchemaIntegrityRepairResult>(
          await fetch(`${appUrl}/api/v2/integrity/table/${mainTable.id}/repair-stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie, 'x-canary': 'true' },
            body: JSON.stringify({
              fieldId: related.id,
              ruleId: `many_many_shared_junction:${related.id}`,
              manualRepairValues: { resolution: 'union' },
            }),
          })
        );
        expect(
          unionRepairs.find((r) => r.ruleId === `many_many_shared_junction:${related.id}`)
        ).toMatchObject({ status: 'success', outcome: 'repaired' });
        expect(await relationExists(base.id, canonicalJunction)).toBe(true);
        expect(await relationExists(base.id, redundantJunction)).toBe(false);

        const mainRecords = (await getRecords(mainTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records;
        expect(
          (mainRecords[0].fields[related.id] as Array<{ id: string }>).map((x) => x.id).sort()
        ).toEqual([refTable.records[0].id, refTable.records[1].id].sort());
        const refRecords = (await getRecords(refTable.id, { fieldKeyType: FieldKeyType.Id }))
          .records;
        expect(refRecords.find((r) => r.id === refTable.records[0].id)!.fields[leavesId]).toEqual([
          { id: mainTable.records[0].id, title: 'Main 1' },
        ]);
        expect(refRecords.find((r) => r.id === refTable.records[1].id)!.fields[leavesId]).toEqual([
          { id: mainTable.records[0].id, title: 'Main 1' },
        ]);
      });
    }, 60_000);
  });
});
