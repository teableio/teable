import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { axios, getSearchCellCount, getSearchMatches, X_CANARY_HEADER } from '@teable/openapi';
import { ShareDbService } from '../src/share-db/share-db.service';
import type { IActionTrigger } from './utils/action-trigger';
import { collectActionTriggers } from './utils/action-trigger';
import { createRecords, createTable, initApp, permanentDeleteTable } from './utils/init-app';

const v2ResponseHeader = 'x-teable-v2';

// field-aware listeners (use-field-aware-table-listener) and the sharedb
// skipPoll contract rely on every setRecord presence event carrying the
// changed cell fieldIds, for both the v1 listener and the v2 projection
describe('Action trigger setRecord presence (e2e)', () => {
  let app: INestApplication;
  let cookie: string;
  let port: string;
  let shareDbService: ShareDbService;
  const tableIds = new Set<string>();
  const baseId = globalThis.testConfig.baseId;
  // The v1/v2 legs are selected via the x-canary header; FORCE_V2_ALL has
  // higher priority than the header and would force every leg onto v2.
  let previousForceV2All: string | undefined;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'false';
    const appCtx = await initApp();
    app = appCtx.app;
    cookie = appCtx.cookie;
    port = process.env.PORT!;
    shareDbService = app.get(ShareDbService);
  });

  afterAll(async () => {
    if (previousForceV2All == null) {
      delete process.env.FORCE_V2_ALL;
    } else {
      process.env.FORCE_V2_ALL = previousForceV2All;
    }
    for (const tableId of [...tableIds].reverse()) {
      await permanentDeleteTable(baseId, tableId);
    }
    await app.close();
  });

  const setRecordFieldIds = (actions: ReadonlyArray<IActionTrigger>): string[] =>
    actions
      .filter(
        (action) => action.actionKey === 'setRecord' && Array.isArray(action.payload?.fieldIds)
      )
      .flatMap((action) => action.payload?.fieldIds as string[]);

  const prepareTable = async (name: string) => {
    const table = await createTable(baseId, {
      name,
      fields: [
        { name: 'Title', type: FieldType.SingleLineText },
        { name: 'Note', type: FieldType.SingleLineText },
      ],
    });
    tableIds.add(table.id);

    const titleFieldId = table.fields[0].id;
    const noteFieldId = table.fields[1].id;
    const { records } = await createRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: {} }, { fields: {} }],
    });
    return { table, titleFieldId, noteFieldId, records };
  };

  const updateSingleRecord = async (params: {
    tableId: string;
    recordId: string;
    fieldId: string;
    value: string;
    useV2: boolean;
  }) => {
    const { tableId, recordId, fieldId, value, useV2 } = params;
    const response = await axios.patch(
      `/table/${tableId}/record/${recordId}`,
      { record: { fields: { [fieldId]: value } }, fieldKeyType: FieldKeyType.Id },
      { headers: useV2 ? { [X_CANARY_HEADER]: 'true' } : {} }
    );
    expect(response.status).toBe(200);
    if (useV2) {
      expect(response.headers[v2ResponseHeader]).toBe('true');
    } else {
      expect(response.headers[v2ResponseHeader]).not.toBe('true');
    }
  };

  const updateRecordsBatch = async (params: {
    tableId: string;
    updates: { id: string; fields: Record<string, unknown> }[];
    useV2: boolean;
  }) => {
    const { tableId, updates, useV2 } = params;
    const response = await axios.patch(
      `/table/${tableId}/record`,
      { records: updates, fieldKeyType: FieldKeyType.Id },
      { headers: useV2 ? { [X_CANARY_HEADER]: 'true' } : {} }
    );
    expect(response.status).toBe(200);
    if (useV2) {
      expect(response.headers[v2ResponseHeader]).toBe('true');
    } else {
      expect(response.headers[v2ResponseHeader]).not.toBe('true');
    }
  };

  it('checks one edit against the observer search without broadcasting the row or its values', async () => {
    const { table, noteFieldId, records } = await prepareTable('observer-search-refresh');
    const editAndProbe = async (
      value: string,
      previous: { recordId: string; fieldId: string }[]
    ) => {
      const actions = await collectActionTriggers({
        shareDbService,
        cookie,
        port,
        tableId: table.id,
        until: (received) => setRecordFieldIds(received).includes(noteFieldId),
        act: () =>
          updateSingleRecord({
            tableId: table.id,
            recordId: records[0].id,
            fieldId: noteFieldId,
            value,
            useV2: true,
          }),
      });
      const payload = actions.find((action) => action.actionKey === 'setRecord')?.payload;
      expect(payload).toEqual({ fieldIds: [noteFieldId], searchChange: expect.any(String) });
      const { data } = await axios.post(`/table/${table.id}/aggregation/search-matches`, {
        take: 1,
        viewId: table.views[0].id,
        search: ['amber', '', false],
        refreshProbe: { changes: [payload!.searchChange], previous },
      });
      return data.refreshRequired;
    };
    expect(await editAndProbe('ordinary', [])).toBe(false);
    expect(await editAndProbe('amber', [])).toBe(true);
    expect(await editAndProbe('neutral', [{ recordId: records[0].id, fieldId: noteFieldId }])).toBe(
      true
    );
  });

  it('measures sparse and dense search refresh paths on 20,000 synthetic rows', async () => {
    const table = await createTable(baseId, {
      name: 'observer-selectivity',
      fields: [{ name: 'Note', type: FieldType.SingleLineText }],
      records: [],
    });
    tableIds.add(table.id);
    const prisma = app.get(PrismaService);
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const physical = table.dbTableName.split('.').map(quote).join('.');
    const field = table.fields[0];
    const rowId = (i: number) => `rec${String(i).padStart(16, '0')}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${physical} ("__id", "__auto_number", "__version", "__created_time", "__created_by", ${quote(field.dbFieldName)})
       SELECT 'rec' || lpad(i::text, 16, '0'), i, 1, now(), 'system',
         CASE WHEN i = 1 THEN 'rare' WHEN i % 2 = 0 THEN 'common' ELSE 'ordinary' END
       FROM generate_series(1, 20000) i`
    );
    await prisma.$executeRawUnsafe(`ANALYZE ${physical}`);
    const actions = await collectActionTriggers({
      shareDbService,
      cookie,
      port,
      tableId: table.id,
      until: (batch) => setRecordFieldIds(batch).includes(field.id),
      act: () =>
        updateSingleRecord({
          tableId: table.id,
          recordId: rowId(3),
          fieldId: field.id,
          value: 'ordinary edit',
          useV2: true,
        }),
    });
    const receipt = actions.find((action) => action.actionKey === 'setRecord')?.payload
      ?.searchChange;
    expect(typeof receipt).toBe('string');
    const sample = async (term: string, iteration: number) => {
      const scope = {
        viewId: table.views[0].id,
        search: [term, '', false] as [string, string, boolean],
      };
      const started = performance.now();
      const page = (await getSearchMatches(table.id, { ...scope, take: 100 })).data;
      const listed = performance.now();
      const count = (await getSearchCellCount(table.id, scope)).data.matchedCellCount;
      const counted = performance.now();
      expect(count).toBe(term === 'rare' ? 1 : 10_000);
      expect(page.hasMore).toBe(term === 'common');
      expect(page.matches).toHaveLength(term === 'rare' ? 1 : 100);
      let probeMs: number | undefined;
      if (!page.hasMore) {
        const result = await getSearchMatches(table.id, {
          ...scope,
          take: 1,
          refreshProbe: {
            changes: [String(receipt)],
            previous: [{ recordId: rowId(1), fieldId: field.id }],
          },
        });
        probeMs = Math.round(performance.now() - counted);
        expect(result.data.refreshRequired).toBe(false);
      }
      return {
        iteration,
        term,
        count,
        firstPageCells: page.matches.length,
        hasMore: page.hasMore,
        matchesMs: Math.round(listed - started),
        countMs: Math.round(counted - listed),
        probeMs,
      };
    };
    const measurements = [];
    for (let i = 0; i < 3; i++) {
      for (const term of ['rare', 'common']) measurements.push(await sample(term, i));
    }
    process.stdout.write(`Y6531 selectivity ${JSON.stringify(measurements)}\n`);
  });

  describe.each([
    { engine: 'v1', useV2: false },
    { engine: 'v2', useV2: true },
  ])('$engine engine', ({ engine, useV2 }) => {
    it('emits setRecord with the changed fieldIds for a single record update', async () => {
      const { table, titleFieldId, noteFieldId, records } = await prepareTable(
        `set-record-presence-single-${engine}`
      );

      const actions = await collectActionTriggers({
        shareDbService,
        cookie,
        port,
        tableId: table.id,
        until: (received) => setRecordFieldIds(received).includes(noteFieldId),
        act: () =>
          updateSingleRecord({
            tableId: table.id,
            recordId: records[0].id,
            fieldId: noteFieldId,
            value: `${engine} single`,
            useV2,
          }),
      });

      expect(setRecordFieldIds(actions)).toEqual([noteFieldId]);
      expect(setRecordFieldIds(actions)).not.toContain(titleFieldId);
    });

    it('emits setRecord with the union of changed fieldIds for a batch update', async () => {
      const { table, titleFieldId, noteFieldId, records } = await prepareTable(
        `set-record-presence-batch-${engine}`
      );

      const expected = new Set([titleFieldId, noteFieldId]);
      const actions = await collectActionTriggers({
        shareDbService,
        cookie,
        port,
        tableId: table.id,
        until: (received) => {
          const ids = new Set(setRecordFieldIds(received));
          return [...expected].every((id) => ids.has(id));
        },
        act: () =>
          updateRecordsBatch({
            tableId: table.id,
            updates: [
              { id: records[0].id, fields: { [titleFieldId]: `${engine} batch title` } },
              { id: records[1].id, fields: { [noteFieldId]: `${engine} batch note` } },
            ],
            useV2,
          }),
      });

      expect(new Set(setRecordFieldIds(actions))).toEqual(expected);
    });
  });
});
