import type { INestApplication } from '@nestjs/common';
import type { IFieldRo, IFieldVo, IFilterRo } from '@teable/core';
import { FieldKeyType, FieldType, hasAnyOf, is, Me, Relationship, Role } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo, IUserMeVo } from '@teable/openapi';
import {
  axios,
  createBase,
  emailBaseInvitation,
  getRecordsRoSchema,
  rowCountRoSchema,
  USER_ME,
} from '@teable/openapi';
import { vi } from 'vitest';
import type { ICacheOptions, IPerformanceCacheStore } from '../src/performance-cache';
import { PerformanceCacheService } from '../src/performance-cache';
import {
  generateAggCacheKey,
  generateRecordCacheKey,
} from '../src/performance-cache/generate-keys';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import {
  createField,
  createTable,
  getRecords,
  initApp,
  permanentDeleteBase,
  permanentDeleteTable,
  updateRecordByApi,
  updateViewFilter,
} from './utils/init-app';

describe('Link field filtered by view with Me (e2e)', () => {
  let app: INestApplication;
  const baseId = globalThis.testConfig.baseId;
  const userId = globalThis.testConfig.userId;
  const userName = globalThis.testConfig.userName;
  const userEmail = globalThis.testConfig.email;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('link with view filter referencing Me', () => {
    let primaryTable: ITableFullVo;
    let foreignTable: ITableFullVo;
    let linkField: IFieldVo;

    beforeEach(async () => {
      const primaryFields: IFieldRo[] = [
        {
          name: 'Name',
          type: FieldType.SingleLineText,
        },
      ];

      primaryTable = await createTable(baseId, {
        name: 'link_me_primary',
        fields: primaryFields,
        records: [
          {
            fields: {
              Name: 'Row 1',
            },
          },
        ],
      });

      const foreignFields: IFieldRo[] = [
        {
          name: 'Title',
          type: FieldType.SingleLineText,
        },
        {
          name: 'Assignee',
          type: FieldType.User,
        },
      ];

      foreignTable = await createTable(
        baseId,
        {
          name: 'link_me_foreign',
          fields: foreignFields,
          records: [
            {
              fields: {
                Title: 'Owned by me',
                Assignee: {
                  id: userId,
                  title: userName,
                  email: userEmail,
                },
              },
            },
            {
              fields: {
                Title: 'Unassigned record',
              },
            },
          ],
        },
        201
      );

      const filterByMe: IFilterRo = {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: foreignTable.fields[1].id,
              operator: is.value,
              value: Me,
            },
          ],
        },
      };

      await updateViewFilter(foreignTable.id, foreignTable.defaultViewId!, filterByMe);

      linkField = await createField(primaryTable.id, {
        name: 'Filtered Tasks',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreignTable.id,
          filterByViewId: foreignTable.defaultViewId,
        },
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, primaryTable.id);
      await permanentDeleteTable(baseId, foreignTable.id);
    });

    it('should link records respecting view filter with Me without SQL errors', async () => {
      await expect(
        updateRecordByApi(primaryTable.id, primaryTable.records[0].id, linkField.id, [
          { id: foreignTable.records[0].id },
        ])
      ).resolves.toBeDefined();

      const listResponse = await getRecords(primaryTable.id, {
        fieldKeyType: FieldKeyType.Id,
      });
      const currentRecord = listResponse.records.find(
        (record) => record.id === primaryTable.records[0].id
      );
      const linked = currentRecord?.fields[linkField.id] as Array<{ id: string }> | undefined;
      expect(linked).toBeDefined();
      expect(linked).toHaveLength(1);
      expect(linked?.[0].id).toBe(foreignTable.records[0].id);
    });
  });

  describe('link field filter with multi-user equals Me', () => {
    let primaryTable: ITableFullVo;
    let foreignTable: ITableFullVo;
    let linkField: IFieldVo;
    let assigneesFieldId: string;
    let filterByMe: IFilterRo;

    beforeEach(async () => {
      primaryTable = await createTable(baseId, {
        name: 'link_me_multi_primary',
        fields: [
          {
            name: 'Name',
            type: FieldType.SingleLineText,
          },
        ],
        records: [
          {
            fields: { Name: 'Row 1' },
          },
        ],
      });

      foreignTable = await createTable(baseId, {
        name: 'link_me_multi_foreign',
        fields: [
          {
            name: 'Title',
            type: FieldType.SingleLineText,
          },
          {
            name: 'Assignees',
            type: FieldType.User,
            options: { isMultiple: true },
          },
        ],
        records: [
          {
            fields: {
              Title: 'Owned by me',
              Assignees: [
                {
                  id: userId,
                  title: userName,
                  email: userEmail,
                },
              ],
            },
          },
          {
            fields: {
              Title: 'Owned by others',
              Assignees: null,
            },
          },
        ],
      });

      assigneesFieldId =
        foreignTable.fields.find((f) => f.name === 'Assignees')?.id ??
        (() => {
          throw new Error('Assignees field not found');
        })();

      filterByMe = {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: assigneesFieldId,
              operator: hasAnyOf.value,
              value: [Me],
            },
          ],
        },
      };

      linkField = await createField(primaryTable.id, {
        name: 'Filtered Candidates',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreignTable.id,
          filter: filterByMe.filter,
        },
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, primaryTable.id);
      await permanentDeleteTable(baseId, foreignTable.id);
    });

    it('should return only records assigned to current user', async () => {
      const candidateOnly = await getRecords(foreignTable.id, {
        fieldKeyType: FieldKeyType.Id,
        filterLinkCellCandidate: linkField.id,
      });

      expect(candidateOnly.records).toHaveLength(1);
      expect(candidateOnly.records[0].id).toBe(foreignTable.records[0].id);

      const { records } = await getRecords(foreignTable.id, {
        fieldKeyType: FieldKeyType.Id,
        filter: filterByMe.filter,
        filterLinkCellCandidate: linkField.id,
      });

      expect(records).toHaveLength(1);
      expect(records[0].id).toBe(foreignTable.records[0].id);
    });
  });

  describe('user field filter equals Me (single user)', () => {
    let table: ITableFullVo;
    const userId = globalThis.testConfig.userId;
    const userName = globalThis.testConfig.userName;
    const userEmail = globalThis.testConfig.email;
    let assigneeFieldId: string;

    beforeEach(async () => {
      table = await createTable(baseId, {
        name: 'user_me_filter_single',
        fields: [
          {
            name: 'Title',
            type: FieldType.SingleLineText,
          },
          {
            name: 'Assignee',
            type: FieldType.User,
          },
        ],
        records: [
          {
            fields: {
              Title: 'Mine',
              Assignee: {
                id: userId,
                title: userName,
                email: userEmail,
              },
            },
          },
          {
            fields: {
              Title: 'Unassigned',
              Assignee: null,
            },
          },
        ],
      });

      assigneeFieldId =
        table.fields.find((f) => f.name === 'Assignee')?.id ??
        (() => {
          throw new Error('Assignee field not found');
        })();
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table.id);
    });

    it('should filter records by Me without SQL errors', async () => {
      const { records } = await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: assigneeFieldId,
              operator: is.value,
              value: Me,
            },
          ],
        },
      });

      expect(records).toHaveLength(1);
      expect(records[0].fields[assigneeFieldId]).toMatchObject({ id: userId });
    });
  });

  describe('link candidate cache isolation per user with Me filter', () => {
    it('isolates cached row-count and socket doc-ids across users when filterLinkCellCandidate uses Me', async () => {
      const user2Email = 'link-me-cache-user2@example.com';
      const user2Axios = await createNewUserAxios({
        email: user2Email,
        password: 'Password123!',
      });
      const user2 = (await user2Axios.get<IUserMeVo>(USER_ME)).data;
      const { data: cacheBase } = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'link_me_cache_isolation',
      });
      const performanceCacheService = app.get(PerformanceCacheService);
      const prisma = app.get(PrismaService);
      let getSpy: ReturnType<typeof vi.spyOn> | undefined;
      let wrapSpy: ReturnType<typeof vi.spyOn> | undefined;

      try {
        await emailBaseInvitation({
          baseId: cacheBase.id,
          emailBaseInvitationRo: {
            role: Role.Editor,
            emails: [user2Email],
          },
        });

        const foreignTable = await createTable(cacheBase.id, {
          name: 'cache_foreign',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            { name: 'Assignees', type: FieldType.User, options: { isMultiple: true } },
          ],
          records: [
            {
              fields: {
                Title: 'U1-A',
                Assignees: [{ id: userId, title: userName }],
              },
            },
            {
              fields: {
                Title: 'U1-B',
                Assignees: [{ id: userId, title: userName }],
              },
            },
            {
              fields: {
                Title: 'U2-A',
                Assignees: [{ id: user2.id, title: user2.name }],
              },
            },
          ],
        });

        const primaryTable = await createTable(cacheBase.id, {
          name: 'cache_primary',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        });

        const linkField = await createField(primaryTable.id, {
          name: 'Candidate Link',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: foreignTable.id,
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: foreignTable.fields[1].id,
                  operator: hasAnyOf.value,
                  value: [Me],
                },
              ],
            },
          },
        });

        const foreignTableMeta = await prisma.tableMeta.findUniqueOrThrow({
          where: { id: foreignTable.id },
          select: { lastModifiedTime: true },
        });
        const tableVersion = foreignTableMeta.lastModifiedTime?.getTime().toString() ?? '0';
        const legacyRowCountKey = generateAggCacheKey(
          'row_count',
          foreignTable.id,
          tableVersion,
          rowCountRoSchema.parse({ filterLinkCellCandidate: linkField.id })
        );
        const legacyDocIdsKey = generateRecordCacheKey(
          'doc_ids',
          foreignTable.id,
          tableVersion,
          getRecordsRoSchema.parse({ filterLinkCellCandidate: linkField.id })
        );

        const rowCountPrefix = `agg:row_count:${foreignTable.id}:`;
        const docIdsPrefix = `record:doc_ids:${foreignTable.id}:`;
        const cacheStore = new Map<string, unknown>([
          [legacyRowCountKey, { rowCount: 0 }],
          [legacyDocIdsKey, { ids: [] }],
        ]);
        const rowCountHits: string[] = [];
        const rowCountMisses: string[] = [];
        const docIdHits: string[] = [];
        const docIdMisses: string[] = [];
        const resolveTrackedBucket = (keyStr: string) => {
          if (keyStr.startsWith(rowCountPrefix)) {
            return { hits: rowCountHits, misses: rowCountMisses };
          }
          if (keyStr.startsWith(docIdsPrefix)) {
            return { hits: docIdHits, misses: docIdMisses };
          }
          return null;
        };

        const originalGet = performanceCacheService.get.bind(performanceCacheService);
        const originalWrap = performanceCacheService.wrap.bind(performanceCacheService);

        getSpy = vi.spyOn(performanceCacheService, 'get').mockImplementation((async (
          key: keyof IPerformanceCacheStore,
          options?: ICacheOptions
        ) => {
          const keyStr = String(key);
          const bucket = resolveTrackedBucket(keyStr);
          if (bucket) {
            if (cacheStore.has(keyStr)) {
              bucket.hits.push(keyStr);
              return { data: cacheStore.get(keyStr) };
            }
            return null;
          }
          return originalGet(key, options);
        }) as unknown as PerformanceCacheService['get']);

        wrapSpy = vi.spyOn(performanceCacheService, 'wrap').mockImplementation((async <TResult>(
          key: keyof IPerformanceCacheStore,
          fn: () => Promise<TResult>,
          options?: ICacheOptions
        ) => {
          const keyStr = String(key);
          const bucket = resolveTrackedBucket(keyStr);
          if (bucket) {
            if (cacheStore.has(keyStr)) {
              bucket.hits.push(keyStr);
              return cacheStore.get(keyStr) as TResult;
            }
            bucket.misses.push(keyStr);
            const value = await fn();
            cacheStore.set(keyStr, value);
            return value;
          }
          return originalWrap(key, fn, options);
        }) as unknown as PerformanceCacheService['wrap']);

        const [r1, r2, r3] = foreignTable.records;

        const rowCountU1 = await axios.get<{ rowCount: number }>(
          `/table/${foreignTable.id}/aggregation/row-count`,
          { params: { filterLinkCellCandidate: linkField.id } }
        );
        expect(rowCountU1.data.rowCount).toBe(2);

        const rowCountU2 = await user2Axios.get<{ rowCount: number }>(
          `/table/${foreignTable.id}/aggregation/row-count`,
          { params: { filterLinkCellCandidate: linkField.id } }
        );
        expect(rowCountU2.data.rowCount).toBe(1);

        const rowCountU1Repeat = await axios.get<{ rowCount: number }>(
          `/table/${foreignTable.id}/aggregation/row-count`,
          { params: { filterLinkCellCandidate: linkField.id } }
        );
        expect(rowCountU1Repeat.data.rowCount).toBe(2);

        expect(rowCountMisses).toHaveLength(2);
        expect(rowCountMisses[0]).not.toBe(rowCountMisses[1]);
        expect(rowCountMisses[0]).not.toBe(legacyRowCountKey);
        expect(rowCountMisses[1]).not.toBe(legacyRowCountKey);
        expect(rowCountHits).toEqual([rowCountMisses[0]]);

        const docIdsU1 = await axios.post<{ ids: string[] }>(
          `/table/${foreignTable.id}/record/socket/doc-ids`,
          { filterLinkCellCandidate: linkField.id }
        );
        expect([...docIdsU1.data.ids].sort()).toEqual([r1.id, r2.id].sort());

        const docIdsU2 = await user2Axios.post<{ ids: string[] }>(
          `/table/${foreignTable.id}/record/socket/doc-ids`,
          { filterLinkCellCandidate: linkField.id }
        );
        expect(docIdsU2.data.ids).toEqual([r3.id]);

        const docIdsU1Repeat = await axios.post<{ ids: string[] }>(
          `/table/${foreignTable.id}/record/socket/doc-ids`,
          { filterLinkCellCandidate: linkField.id }
        );
        expect([...docIdsU1Repeat.data.ids].sort()).toEqual([r1.id, r2.id].sort());

        expect(docIdMisses).toHaveLength(2);
        expect(docIdMisses[0]).not.toBe(docIdMisses[1]);
        expect(docIdMisses[0]).not.toBe(legacyDocIdsKey);
        expect(docIdMisses[1]).not.toBe(legacyDocIdsKey);
        expect(docIdHits).toEqual([docIdMisses[0]]);

        for (const hit of [rowCountU1Repeat, docIdsU1Repeat]) {
          expect(hit.headers['x-teable-v2']).toBeUndefined();
          expect(hit.headers['x-teable-v2-reason']).toBeUndefined();
          expect(hit.headers['x-teable-v2-feature']).toBeUndefined();
        }
      } finally {
        getSpy?.mockRestore();
        wrapSpy?.mockRestore();
        await permanentDeleteBase(cacheBase.id);
      }
    });
  });
});
