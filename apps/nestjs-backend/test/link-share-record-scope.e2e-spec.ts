import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType, Relationship, is } from '@teable/core';
import type { IFilter } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  createBase,
  createField,
  createRecords,
  enableShareView,
  GET_SHARE_VIEW_SEARCH_INDEX,
  SHARE_VIEW_GET,
  SHARE_VIEW_ID_HEADER,
  SHARE_VIEW_RECORDS,
  SHARE_VIEW_ROW_COUNT,
  SHARE_VIEW_SEARCH_MATCHES,
  updateViewShareMeta,
  urlBuilder,
} from '@teable/openapi';
import type { IRecordsVo, ITableFullVo } from '@teable/openapi';
import { onTestFinished } from 'vitest';
import { createAnonymousUserAxios } from './utils/axios-instance/anonymous-user';
import { getError } from './utils/get-error';
import {
  createTable,
  initApp,
  permanentDeleteBase,
  updateRecordByApi,
  updateViewColumnMeta,
} from './utils/init-app';

type IAnonymous = ReturnType<typeof createAnonymousUserAxios>;

/** Calls a link field share (shareId `fld...`) through its parent view's share. */
const linkShareClient = (anonymous: IAnonymous, headers: Record<string, string>) => {
  const records = async (shareId: string, params: Record<string, unknown>) =>
    (
      await anonymous.get<IRecordsVo>(urlBuilder(SHARE_VIEW_RECORDS, { shareId }), {
        headers,
        params,
      })
    ).data.records.map((record) => record.id);
  const rowCount = async (shareId: string, params: Record<string, unknown>) =>
    (
      await anonymous.get<{ rowCount: number }>(urlBuilder(SHARE_VIEW_ROW_COUNT, { shareId }), {
        headers,
        params,
      })
    ).data.rowCount;
  const docIds = async (shareId: string, body: Record<string, unknown>) =>
    (
      await anonymous.post<{ ids: string[] }>(`/share/${shareId}/socket/record/doc-ids`, body, {
        headers,
      })
    ).data.ids;
  const snapshot = (shareId: string, ids: string[]) =>
    anonymous.post<{ data: { id: string } }[]>(
      `/share/${shareId}/socket/record/snapshot-bulk`,
      { ids },
      { headers }
    );
  const snapshotIds = async (shareId: string, ids: string[]) =>
    (await snapshot(shareId, ids)).data.map((doc) => doc.data.id).sort();
  const view = (shareId: string) =>
    anonymous.get(urlBuilder(SHARE_VIEW_GET, { shareId }), { headers });
  return { records, rowCount, docIds, snapshot, snapshotIds, view };
};

const nameIs = (fieldId: string, value: string): IFilter => ({
  conjunction: 'and',
  filterSet: [{ fieldId, operator: is.value, value }],
});

/**
 * A link field's public share (shareId `fld...`, reached through the parent view's share)
 * exposes the records in the link scope, and the ones the field already links to (T4864).
 * Any other record of the linked table stays out of reach, whichever endpoint asks.
 */
describe('link field share record scope (e2e)', () => {
  let app: INestApplication;
  let prismaService: PrismaService;
  let anonymous: IAnonymous;
  let baseId: string;
  let previousForceV2All: string | undefined;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    const appCtx = await initApp();
    app = appCtx.app;
    prismaService = app.get(PrismaService);
    anonymous = createAnonymousUserAxios(appCtx.appUrl);
    baseId = (await createBase({ spaceId: globalThis.testConfig.spaceId, name: 'link scope' })).data
      .id;
  });

  afterAll(async () => {
    if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2All;
    await permanentDeleteBase(baseId);
    await app.close();
  });

  describe('link to another table', () => {
    let client: ReturnType<typeof linkShareClient>;
    let nameFieldId: string;
    let hostRecordId: string;
    let linkFieldId: string;
    let otherLinkFieldId: string;
    let innerLinkFieldId: string;
    let lookupFieldId: string;
    let conditionalLookupFieldId: string;
    const ids = { public: '', secret: '', linkedSecret: '' };

    beforeAll(async () => {
      const foreign: ITableFullVo = await createTable(baseId, {
        name: 'linked',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [],
      });
      nameFieldId = foreign.fields[0].id;
      const created = await createRecords(foreign.id, {
        fieldKeyType: FieldKeyType.Id,
        records: ['public', 'secret', 'linked secret'].map((name) => ({
          fields: { [nameFieldId]: name },
        })),
      });
      [ids.public, ids.secret, ids.linkedSecret] = created.data.records.map((record) => record.id);

      const host: ITableFullVo = await createTable(baseId, {
        name: 'host',
        records: [{ fields: {} }],
      });
      hostRecordId = host.records[0].id;
      // The link exposes "public" only.
      const linkField = await createField(host.id, {
        name: 'scoped link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreign.id,
          filter: nameIs(nameFieldId, 'public'),
        },
      });
      linkFieldId = linkField.data.id;
      // Another link to the same table, with no scope, links the secret.
      const otherLink = await createField(host.id, {
        name: 'other link',
        type: FieldType.Link,
        options: { relationship: Relationship.ManyMany, foreignTableId: foreign.id },
      });
      otherLinkFieldId = otherLink.data.id;
      await updateRecordByApi(host.id, hostRecordId, linkFieldId, [{ id: ids.linkedSecret }]);
      await updateRecordByApi(host.id, hostRecordId, otherLinkFieldId, [{ id: ids.secret }]);

      // A middle table whose own scoped link holds the secret, looked up from the host.
      const middle: ITableFullVo = await createTable(baseId, {
        name: 'middle',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'middle' } }],
      });
      const innerLink = await createField(middle.id, {
        name: 'inner link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreign.id,
          filter: nameIs(nameFieldId, 'public'),
        },
      });
      innerLinkFieldId = innerLink.data.id;
      await updateRecordByApi(middle.id, middle.records[0].id, innerLinkFieldId, [
        { id: ids.secret },
      ]);
      const hostToMiddle = await createField(host.id, {
        name: 'to middle',
        type: FieldType.Link,
        options: { relationship: Relationship.ManyMany, foreignTableId: middle.id },
      });
      await updateRecordByApi(host.id, hostRecordId, hostToMiddle.data.id, [
        { id: middle.records[0].id },
      ]);
      const lookup = await createField(host.id, {
        name: 'lookup of link',
        type: FieldType.Link,
        isLookup: true,
        lookupOptions: {
          foreignTableId: middle.id,
          linkFieldId: hostToMiddle.data.id,
          lookupFieldId: innerLinkFieldId,
        },
      });
      lookupFieldId = lookup.data.id;
      const conditionalLookup = await createField(host.id, {
        name: 'conditional lookup of link',
        type: FieldType.Link,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: middle.id,
          lookupFieldId: innerLinkFieldId,
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: middle.fields[0].id, operator: 'isNotEmpty', value: null }],
          },
        },
      });
      conditionalLookupFieldId = conditionalLookup.data.id;
      // Persisted lookups of a link carry a copy of the link's options, foreignTableId included.
      const innerLinkRow = await prismaService.field.findUniqueOrThrow({
        where: { id: innerLinkFieldId },
        select: { options: true },
      });
      await prismaService.field.updateMany({
        where: { id: { in: [lookupFieldId, conditionalLookupFieldId] } },
        data: { options: innerLinkRow.options },
      });

      const share = await enableShareView({ tableId: host.id, viewId: host.defaultViewId! });
      client = linkShareClient(anonymous, { [SHARE_VIEW_ID_HEADER]: share.data.shareId });
    });

    it('serves snapshots of records in scope or already linked, and refuses the rest', async () => {
      const error = await getError(() => client.snapshot(linkFieldId, [ids.secret]));
      expect(error?.status).toBe(403);

      expect(await client.snapshotIds(linkFieldId, [ids.public, ids.linkedSecret])).toEqual(
        [ids.public, ids.linkedSecret].sort()
      );
    });

    it('drops records outside the share from selected ids', async () => {
      expect(await client.records(linkFieldId, { selectedRecordIds: [ids.secret] })).toEqual([]);
      expect(
        (
          await client.records(linkFieldId, {
            selectedRecordIds: [ids.public, ids.secret, ids.linkedSecret],
          })
        ).sort()
      ).toEqual([ids.public, ids.linkedSecret].sort());
      expect(await client.rowCount(linkFieldId, { selectedRecordIds: [ids.secret] })).toBe(0);
      expect(await client.docIds(linkFieldId, { selectedRecordIds: [ids.secret] })).toEqual([]);
    });

    it("narrows the link field's filter with the caller's, on every endpoint", async () => {
      const empty = JSON.stringify({ conjunction: 'and', filterSet: [] });
      expect(await client.records(linkFieldId, { filter: empty })).toEqual([ids.public]);

      const none = nameIs(nameFieldId, 'no such name');
      expect(await client.records(linkFieldId, { filter: JSON.stringify(none) })).toEqual([]);
      expect(await client.rowCount(linkFieldId, { filter: JSON.stringify(none) })).toBe(0);
      expect(await client.docIds(linkFieldId, { filter: none })).toEqual([]);

      const own = nameIs(nameFieldId, 'public');
      expect(await client.rowCount(linkFieldId, { filter: JSON.stringify(own) })).toBe(1);
      expect(await client.docIds(linkFieldId, { filter: own })).toEqual([ids.public]);
    });

    it('refuses records linked from another link field', async () => {
      const error = await getError(() =>
        client.records(linkFieldId, { filterLinkCellSelected: otherLinkFieldId })
      );
      expect(error?.status).toBe(403);

      expect(await client.records(linkFieldId, { filterLinkCellSelected: linkFieldId })).toEqual([
        ids.linkedSecret,
      ]);
    });

    it("refuses another link field's candidates", async () => {
      for (const filterLinkCellCandidate of [otherLinkFieldId, [otherLinkFieldId, hostRecordId]]) {
        const records = await getError(() =>
          client.records(linkFieldId, { filterLinkCellCandidate })
        );
        expect(records?.status).toBe(403);
        const rowCount = await getError(() =>
          client.rowCount(linkFieldId, { filterLinkCellCandidate })
        );
        expect(rowCount?.status).toBe(403);
        const docIds = await getError(() =>
          client.docIds(linkFieldId, { filterLinkCellCandidate })
        );
        expect(docIds?.status).toBe(403);
      }

      expect(
        await client.records(linkFieldId, { filterLinkCellCandidate: [linkFieldId, hostRecordId] })
      ).toEqual([ids.public]);
    });

    describe.each([
      ['v2', false],
      ['v1', true],
    ])('lookups of a link on %s', (_label, legacy) => {
      let previousCanary: string | undefined;
      let previousV2Enabled = false;

      beforeAll(async () => {
        if (!legacy) return;
        previousCanary = process.env.ENABLE_CANARY_FEATURE;
        previousV2Enabled = (
          await prismaService.base.findUniqueOrThrow({
            where: { id: baseId },
            select: { v2Enabled: true },
          })
        ).v2Enabled;
        process.env.FORCE_V2_ALL = 'false';
        process.env.ENABLE_CANARY_FEATURE = 'false';
        await prismaService.base.update({ where: { id: baseId }, data: { v2Enabled: false } });
      });

      afterAll(async () => {
        if (!legacy) return;
        process.env.FORCE_V2_ALL = 'true';
        if (previousCanary == null) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = previousCanary;
        await prismaService.base.update({
          where: { id: baseId },
          data: { v2Enabled: previousV2Enabled },
        });
      });

      it.each([
        ['lookup', () => lookupFieldId],
        ['conditional lookup', () => conditionalLookupFieldId],
      ])('scopes a %s share to the link it looks up', async (_kind, getShareId) => {
        const shareId = getShareId();
        expect((await client.view(shareId)).status).toBe(200);

        // The inner link holds the secret; the host's own scoped link holds the linked secret.
        expect(await client.snapshotIds(shareId, [ids.public, ids.secret])).toEqual(
          [ids.public, ids.secret].sort()
        );
        const error = await getError(() => client.snapshot(shareId, [ids.linkedSecret]));
        expect(error?.status).toBe(403);

        expect(
          (
            await client.records(shareId, {
              selectedRecordIds: [ids.public, ids.secret, ids.linkedSecret],
            })
          ).sort()
        ).toEqual([ids.public, ids.secret].sort());
        expect(await client.records(shareId, { filterLinkCellSelected: innerLinkFieldId })).toEqual(
          [ids.secret]
        );
      });
    });
  });

  describe.each([
    ['many-one', Relationship.ManyOne, false],
    ['one-one', Relationship.OneOne, false],
    ['many-many', Relationship.ManyMany, false],
    ['two-way one-many', Relationship.OneMany, false],
    ['one-way one-many', Relationship.OneMany, true],
  ])('%s self link', (_label, relationship, isOneWay) => {
    let client: ReturnType<typeof linkShareClient>;
    let selfLinkId: string;
    const ids = { public: '', secret: '', linkedSecret: '', holder: '' };

    beforeAll(async () => {
      const table: ITableFullVo = await createTable(baseId, {
        name: `self ${_label}`,
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [],
      });
      const nameFieldId = table.fields[0].id;
      const created = await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: ['public', 'secret', 'linked secret', 'holder'].map((name) => ({
          fields: { [nameFieldId]: name },
        })),
      });
      [ids.public, ids.secret, ids.linkedSecret, ids.holder] = created.data.records.map(
        (record) => record.id
      );
      const selfLink = await createField(table.id, {
        name: 'self link',
        type: FieldType.Link,
        options: {
          relationship,
          foreignTableId: table.id,
          isOneWay,
          filter: nameIs(nameFieldId, 'public'),
        },
      });
      selfLinkId = selfLink.data.id;
      const single = relationship === Relationship.ManyOne || relationship === Relationship.OneOne;
      await updateRecordByApi(
        table.id,
        ids.holder,
        selfLinkId,
        single ? { id: ids.linkedSecret } : [{ id: ids.linkedSecret }]
      );

      const share = await enableShareView({ tableId: table.id, viewId: table.defaultViewId! });
      client = linkShareClient(anonymous, { [SHARE_VIEW_ID_HEADER]: share.data.shareId });
    });

    it('serves records in scope or already linked, and refuses the rest', async () => {
      for (const outside of [ids.secret, ids.holder]) {
        const error = await getError(() => client.snapshot(selfLinkId, [outside]));
        expect(error?.status).toBe(403);
      }
      expect(await client.snapshotIds(selfLinkId, [ids.public, ids.linkedSecret])).toEqual(
        [ids.public, ids.linkedSecret].sort()
      );

      const all = [ids.public, ids.secret, ids.linkedSecret, ids.holder];
      expect((await client.records(selfLinkId, { selectedRecordIds: all })).sort()).toEqual(
        [ids.public, ids.linkedSecret].sort()
      );
      expect(await client.rowCount(selfLinkId, { selectedRecordIds: [ids.secret] })).toBe(0);
      expect(await client.docIds(selfLinkId, { selectedRecordIds: [ids.secret] })).toEqual([]);
    });

    it('lists only the records the self link holds', async () => {
      expect(await client.records(selfLinkId, { filterLinkCellSelected: selfLinkId })).toEqual([
        ids.linkedSecret,
      ]);
      expect(
        await client.records(selfLinkId, { filterLinkCellSelected: [selfLinkId, ids.holder] })
      ).toEqual([ids.linkedSecret]);
    });
  });

  describe('link filters on a view share', () => {
    let shareId: string;
    let sharedTableId: string;
    let sharedViewId: string;
    const links = { shown: '', hidden: '', fromOutside: '' };
    const ids = { shown: '', hidden: '', holder: '' };

    beforeAll(async () => {
      const table: ITableFullVo = await createTable(baseId, {
        name: 'shared by view',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [],
      });
      sharedTableId = table.id;
      sharedViewId = table.defaultViewId!;
      const created = await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: ['row shown', 'row hidden', 'row holder'].map((name) => ({
          fields: { [table.fields[0].id]: name },
        })),
      });
      [ids.shown, ids.hidden, ids.holder] = created.data.records.map((record) => record.id);
      const outside: ITableFullVo = await createTable(baseId, {
        name: 'not shared',
        records: [{ fields: {} }],
      });
      const linkFrom = async (tableId: string, name: string) =>
        (
          await createField(tableId, {
            name,
            type: FieldType.Link,
            options: {
              relationship: Relationship.ManyMany,
              foreignTableId: table.id,
              isOneWay: true,
            },
          })
        ).data.id;
      links.shown = await linkFrom(table.id, 'shown link');
      links.hidden = await linkFrom(table.id, 'hidden link');
      links.fromOutside = await linkFrom(outside.id, 'link from outside');
      await updateRecordByApi(table.id, ids.holder, links.shown, [{ id: ids.shown }]);
      await updateRecordByApi(table.id, ids.holder, links.hidden, [{ id: ids.hidden }]);
      await updateRecordByApi(outside.id, outside.records[0].id, links.fromOutside, [
        { id: ids.hidden },
      ]);
      await updateViewColumnMeta(table.id, sharedViewId, [
        { fieldId: links.hidden, columnMeta: { hidden: true } },
      ]);
      shareId = (await enableShareView({ tableId: table.id, viewId: sharedViewId })).data.shareId;
    });

    const readWith = (query: Record<string, unknown>) => {
      const client = linkShareClient(anonymous, {});
      const search = ['row', ''];
      return [
        () => client.records(shareId, query),
        () => client.rowCount(shareId, query),
        () => client.docIds(shareId, query),
        () =>
          anonymous.get(urlBuilder(GET_SHARE_VIEW_SEARCH_INDEX, { shareId }), {
            params: { ...query, search, take: 10 },
          }),
        () =>
          anonymous.post(urlBuilder(SHARE_VIEW_SEARCH_MATCHES, { shareId }), {
            ...query,
            search,
            take: 10,
          }),
      ];
    };
    const statusesOf = (query: Record<string, unknown>) =>
      Promise.all(
        readWith(query).map((read) =>
          read().then(
            () => 200,
            (error) => error.status
          )
        )
      );
    const everyFormOf = (fieldId: string) =>
      [fieldId, [fieldId, ids.holder]].flatMap((value) => [
        { filterLinkCellSelected: value },
        { filterLinkCellCandidate: value },
      ]);

    it('refuses to filter by a hidden link field or one of another table', async () => {
      for (const fieldId of [links.hidden, links.fromOutside]) {
        for (const query of everyFormOf(fieldId)) {
          expect(await statusesOf(query)).toEqual([403, 403, 403, 403, 403]);
        }
      }
    });

    it('filters by a link field the share shows', async () => {
      const [records, rowCount, docIds] = readWith({ filterLinkCellSelected: links.shown });
      expect(await records()).toEqual([ids.shown]);
      expect(await rowCount()).toBe(1);
      expect(await docIds()).toEqual([ids.shown]);
      expect(await statusesOf({ filterLinkCellSelected: links.shown })).toEqual(Array(5).fill(200));
    });

    it('filters by a hidden link field once the share includes hidden fields', async () => {
      const includeHiddenField = (included: boolean) =>
        updateViewShareMeta(sharedTableId, sharedViewId, {
          includeRecords: true,
          includeHiddenField: included,
        });
      onTestFinished(async () => {
        await includeHiddenField(false);
      });
      await includeHiddenField(true);
      const [records] = readWith({ filterLinkCellSelected: links.hidden });
      expect(await records()).toEqual([ids.hidden]);
      expect(await statusesOf({ filterLinkCellSelected: links.fromOutside })).toEqual(
        Array(5).fill(403)
      );
    });
  });
});
