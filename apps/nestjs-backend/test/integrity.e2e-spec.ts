/* eslint-disable sonarjs/cognitive-complexity */
/* eslint-disable @typescript-eslint/no-non-null-assertion */
/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type { IFieldRo, ILinkFieldOptions } from '@teable/core';
import { FieldType, Relationship } from '@teable/core';
import { getPrismaDbErrorCode, PrismaService } from '@teable/db-main-prisma';
import type {
  IIntegrityCheckVo,
  IIntegrityIssue,
  ITableFullVo,
  IV2SchemaIntegrityRepairResult,
} from '@teable/openapi';
import {
  IntegrityIssueType,
  axios,
  checkBaseIntegrity,
  convertField,
  createAccessToken,
  createAxios,
  createBase,
  deleteAccessToken,
  deleteBase,
  fixBaseIntegrity,
  getRecord,
  getRecords,
  updateRecord,
  updateRecords,
} from '@teable/openapi';
import type { Knex } from 'knex';
import { DB_PROVIDER_SYMBOL } from '../src/db-provider/db.provider';
import type { IDbProvider } from '../src/db-provider/db.provider.interface';
import {
  createField,
  createTable,
  permanentDeleteTable,
  getField,
  initApp,
} from './utils/init-app';

describe('OpenAPI integrity (e2e)', () => {
  let app: INestApplication;
  const baseId = globalThis.testConfig.baseId;
  const spaceId = globalThis.testConfig.spaceId;

  let prisma: PrismaService;
  let dbProvider: IDbProvider;
  let knex: Knex;

  async function executeKnex(builder: Knex.SchemaBuilder | Knex.QueryBuilder) {
    const compiled = builder.toSQL();
    const sqlStatements = Array.isArray(compiled) ? compiled : [compiled];
    const statements = sqlStatements
      .map(({ sql, bindings }) => ({
        sql,
        bindings: bindings || [],
      }))
      .filter(({ sql }) => sql && !sql.startsWith('PRAGMA'));

    let result: unknown;
    for (const { sql, bindings } of statements) {
      const executableSql = knex.raw(sql, bindings).toQuery();
      result = await prisma.$executeRawUnsafe(executableSql);
    }
    return result;
  }

  async function getColumnValue(tableName: string, columnName: string, recordId: string) {
    const query = knex(tableName).select(columnName).where('__id', recordId).toQuery();
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(query);
    return rows[0]?.[columnName] ?? null;
  }

  async function getJunctionForeignIds(
    tableName: string,
    selfKeyName: string,
    foreignKeyName: string,
    selfId: string
  ) {
    const query = knex(tableName).select(foreignKeyName).where(selfKeyName, selfId).toQuery();
    const rows = await prisma.$queryRawUnsafe<Record<string, string | null>[]>(query);
    return rows.map((row) => row[foreignKeyName]).filter(Boolean) as string[];
  }

  function integrityEvents(data: string): IV2SchemaIntegrityRepairResult[] {
    return data
      .split('\n')
      .flatMap((line) => (line.startsWith('data: ') ? [JSON.parse(line.slice(6))] : []));
  }

  async function findUniqueIndexesForField(dbTableName: string, dbFieldName: string) {
    const indexesQuery = dbProvider.getTableIndexes(dbTableName);
    const indexes =
      await prisma.$queryRawUnsafe<{ name: string; columns: string; isUnique: boolean }[]>(
        indexesQuery
      );

    return indexes
      .filter((index) => {
        const columnsArray = JSON.parse(index.columns) as string[];
        return index.isUnique && columnsArray.includes(dbFieldName);
      })
      .map((index) => index.name);
  }

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    dbProvider = appCtx.app.get<IDbProvider>(DB_PROVIDER_SYMBOL);
    prisma = appCtx.app.get<PrismaService>(PrismaService);
    knex = appCtx.app.get('CUSTOM_KNEX');
  });

  afterAll(async () => {
    await app.close();
  });

  describe('link integrity', () => {
    let base1table1: ITableFullVo;
    let base2table1: ITableFullVo;
    let base2table2: ITableFullVo;
    let baseId2: string;
    beforeEach(async () => {
      baseId2 = (await createBase({ spaceId, name: 'base2' })).data.id;
      base1table1 = await createTable(baseId, { name: 'base1table1' });
      base2table1 = await createTable(baseId2, { name: 'base2table1' });
      base2table2 = await createTable(baseId2, { name: 'base2table2' });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, base1table1.id);
      await permanentDeleteTable(baseId2, base2table1.id);
      await permanentDeleteTable(baseId2, base2table2.id);
      await deleteBase(baseId2);
    });

    it('should check integrity when create link cross base', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyOne,
          foreignTableId: base2table1.id,
        },
      };

      const linkField = await createField(base1table1.id, linkFieldRo);
      expect((linkField.options as ILinkFieldOptions).baseId).toEqual(baseId2);

      const symLinkField = await getField(
        base2table1.id,
        (linkField.options as ILinkFieldOptions).symmetricFieldId as string
      );

      expect((symLinkField.options as ILinkFieldOptions).baseId).toEqual(baseId);

      await convertField(base1table1.id, linkField.id, {
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.OneMany,
          foreignTableId: base2table1.id,
        },
      });

      const updatedLinkField = await getField(base1table1.id, linkField.id);
      expect((updatedLinkField.options as ILinkFieldOptions).baseId).toEqual(baseId2);

      const symUpdatedLinkField = await getField(
        base2table1.id,
        (updatedLinkField.options as ILinkFieldOptions).symmetricFieldId as string
      );
      expect((symUpdatedLinkField.options as ILinkFieldOptions).baseId).toEqual(baseId);

      const integrity = await checkBaseIntegrity(baseId2, base2table1.id);
      expect(integrity.data.hasIssues).toEqual(false);
    });

    it('shows a two-way link with no stored pair id in the native table stream', async () => {
      const link = await createField(base2table1.id, {
        name: 'Missing pair',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: base2table2.id,
          isOneWay: true,
        },
      });
      const options = { ...(link.options as ILinkFieldOptions), isOneWay: undefined };
      await prisma.field.update({
        where: { id: link.id },
        data: { options: JSON.stringify(options) },
      });
      const path = `/v2/integrity/table/${base2table1.id}`;
      const ruleId = 'storage_integrity:SymmetricFieldNotFound';
      const { data } = await axios.get<string>(`${path}/check-stream`, { responseType: 'text' });
      expect(integrityEvents(data)).toContainEqual(
        expect.objectContaining({
          ruleId,
          fieldId: link.id,
          status: 'error',
          repair: expect.objectContaining({ available: true }),
        })
      );
      const repaired = await axios.post<string>(`${path}/repair-stream`, {
        ruleId,
        fieldId: link.id,
      });
      expect(integrityEvents(repaired.data)).toContainEqual(
        expect.objectContaining({
          ruleId,
          fieldId: link.id,
          outcome: 'repaired',
        })
      );
      const reloaded = await prisma.field.findUniqueOrThrow({ where: { id: link.id } });
      expect(JSON.parse(reloaded.options!)).toMatchObject({
        isOneWay: true,
        fkHostTableName: options.fkHostTableName,
      });
    });

    it('repairs scoped REST issues without exposing or modifying denied inbound links', async () => {
      const local = base2table1;
      const remote = base1table1;
      const inbound = await createField(remote.id, {
        name: 'Inbound link',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          foreignTableId: local.id,
          relationship: Relationship.ManyOne,
          isOneWay: true,
        },
      });
      await updateRecord(remote.id, remote.records[0].id, {
        record: { fields: { [inbound.name]: { id: local.records[0].id } } },
      });
      await executeKnex(
        knex(remote.dbTableName)
          .where('__id', remote.records[0].id)
          .update({ [inbound.dbFieldName]: null })
      );
      await prisma.field.update({ where: { id: local.fields[0].id }, data: { isPrimary: null } });

      const localIssue = { type: IntegrityIssueType.MissingPrimary, tableId: local.id };
      const remoteIssue = { type: IntegrityIssueType.InvalidLinkReference, fieldId: inbound.id };
      const canSeeBoth = await checkBaseIntegrity(baseId2, local.id);
      expect(canSeeBoth.data.linkFieldIssues).toContainEqual(
        expect.objectContaining({
          baseId,
          tableId: remote.id,
          issues: expect.arrayContaining([expect.objectContaining(remoteIssue)]),
        })
      );

      const { data: token } = await createAccessToken({
        name: 'Local integrity only',
        scopes: ['base|update'],
        baseIds: [baseId2],
        expiredTime: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      });
      const client = createAxios();
      client.defaults.baseURL = axios.defaults.baseURL;
      client.defaults.headers.common.Authorization = `Bearer ${token.token}`;
      const path = `/integrity/base/${baseId2}`;
      const params = { tableId: local.id };
      try {
        const { data } = await client.get<IIntegrityCheckVo>(`${path}/link-check`, { params });
        expect(data.linkFieldIssues).toContainEqual(
          expect.objectContaining({
            baseId: baseId2,
            issues: expect.arrayContaining([expect.objectContaining(localIssue)]),
          })
        );
        expect(data.linkFieldIssues).not.toContainEqual(expect.objectContaining({ baseId }));

        const { data: fixed } = await client.post<IIntegrityIssue[]>(
          `${path}/link-fix`,
          undefined,
          {
            params,
          }
        );
        expect(fixed).toContainEqual(expect.objectContaining(localIssue));
        const { data: after } = await client.get<IIntegrityCheckVo>(`${path}/link-check`, {
          params,
        });
        expect(after).toMatchObject({ hasIssues: false, linkFieldIssues: [] });
        expect(
          await getColumnValue(remote.dbTableName, inbound.dbFieldName, remote.records[0].id)
        ).toBeNull();
      } finally {
        await deleteAccessToken(token.id);
      }
    });

    it('repairs a shared cross-project junction once from its physical owner', async () => {
      const link = await createField(base2table1.id, {
        name: 'Cross-project junction',
        type: FieldType.Link,
        options: { baseId, foreignTableId: base1table1.id, relationship: Relationship.ManyMany },
      });
      const options = link.options as ILinkFieldOptions;
      const mirror = await getField(base1table1.id, options.symmetricFieldId!);
      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn(options.foreignKeyName);
        })
      );

      const { data: before } = await checkBaseIntegrity(baseId2, base2table1.id);
      const brokenFields = before.linkFieldIssues
        .flatMap((group) => group.issues)
        .filter(({ type }) => type === IntegrityIssueType.ForeignKeyNotFound)
        .map(({ fieldId }) => fieldId);
      expect(brokenFields).toEqual(expect.arrayContaining([link.id, mirror.id]));

      const { data: token } = await createAccessToken({
        name: 'Junction owner without reciprocal access',
        scopes: ['base|update', 'record|read', 'record|update'],
        baseIds: [baseId2],
        expiredTime: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      });
      const client = createAxios();
      client.defaults.baseURL = axios.defaults.baseURL;
      client.defaults.headers.common.Authorization = `Bearer ${token.token}`;
      try {
        await expect(
          client.post(`/integrity/base/${baseId2}/link-fix`, undefined, {
            params: { tableId: base2table1.id },
          })
        ).rejects.toMatchObject({ status: 403 });
        expect(
          await dbProvider.checkColumnExist(options.fkHostTableName, options.foreignKeyName, prisma)
        ).toBe(false);
      } finally {
        await deleteAccessToken(token.id);
      }

      const { data: fixed } = await fixBaseIntegrity(baseId2, base2table1.id);
      expect(fixed).toEqual([
        expect.objectContaining({ type: IntegrityIssueType.ForeignKeyNotFound, fieldId: link.id }),
      ]);
      expect((await checkBaseIntegrity(baseId2, base2table1.id)).data.hasIssues).toBe(false);
      expect((await fixBaseIntegrity(baseId2, base2table1.id)).data).toEqual([]);
    });

    it.each(['REST', 'design page V2'] as const)(
      'recovers a missing shared junction from both link payloads and retries without writes (%s)',
      async (entryPoint) => {
        const source = base2table1;
        const target = base2table2;
        const link = await createField(source.id, {
          name: 'Shared junction',
          type: FieldType.Link,
          options: { foreignTableId: target.id, relationship: Relationship.ManyMany },
        });
        const { fkHostTableName, selfKeyName, foreignKeyName, symmetricFieldId } =
          link.options as ILinkFieldOptions;
        const mirror = await getField(target.id, symmetricFieldId!);
        const mirrorOptions = mirror.options as ILinkFieldOptions;
        const sourceIds = source.records.slice(0, 3).map(({ id }) => id);
        const targetIds = target.records.slice(0, 3).map(({ id }) => id);
        await updateRecords(source.id, {
          records: sourceIds.map((id, index) => ({
            id,
            fields: { [link.name]: [{ id: targetIds[index] }] },
          })),
        });
        // Each pair survives on only one side. The third survives as a historical unwrapped object.
        await executeKnex(
          knex(source.dbTableName)
            .whereIn('__id', [sourceIds[0], sourceIds[2]])
            .update({ [link.dbFieldName]: null })
        );
        await executeKnex(
          knex(target.dbTableName)
            .where('__id', targetIds[1])
            .update({ [mirror.dbFieldName]: null })
        );
        await executeKnex(
          knex(target.dbTableName)
            .where('__id', targetIds[2])
            .update({ [mirror.dbFieldName]: JSON.stringify({ id: sourceIds[2] }) })
        );
        await executeKnex(knex.schema.dropTable(fkHostTableName));

        const repairFromDesign = async () => {
          const { data } = await axios.post<string>(
            `/v2/integrity/base/${baseId2}/repair-stream`,
            { targetStatuses: ['error'], emptyStringTableId: null },
            { responseType: 'text' }
          );
          const events = integrityEvents(data);
          expect(events.filter(({ status }) => status === 'error')).toEqual([]);
          expect(events.at(-1)).toMatchObject({ id: 'complete', status: 'success' });
          return events.filter(({ outcome }) => outcome === 'repaired');
        };

        if (entryPoint === 'REST') {
          const fixed = await fixBaseIntegrity(baseId2, source.id);
          expect(fixed.data).toEqual([
            expect.objectContaining({ type: IntegrityIssueType.ForeignKeyHostTableNotFound }),
          ]);
        } else {
          const junctionRuleIds = [`junction_table:${link.id}`, `junction_table:${mirror.id}`];
          const repaired = await repairFromDesign();
          expect(repaired.filter(({ ruleId }) => junctionRuleIds.includes(ruleId))).toContainEqual(
            expect.objectContaining({ status: 'success' })
          );
        }

        const checkRecovered = async () => {
          for (const [index, sourceId] of sourceIds.entries()) {
            const targetId = targetIds[index];
            expect(
              await getJunctionForeignIds(fkHostTableName, selfKeyName, foreignKeyName, sourceId)
            ).toEqual([targetId]);
            expect(
              await getJunctionForeignIds(
                mirrorOptions.fkHostTableName,
                mirrorOptions.selfKeyName,
                mirrorOptions.foreignKeyName,
                targetId
              )
            ).toEqual([sourceId]);
            expect(await getColumnValue(source.dbTableName, link.dbFieldName, sourceId)).toEqual([
              expect.objectContaining({ id: targetId }),
            ]);
            expect(await getColumnValue(target.dbTableName, mirror.dbFieldName, targetId)).toEqual([
              expect.objectContaining({ id: sourceId }),
            ]);
          }
        };
        await checkRecovered();
        expect((await checkBaseIntegrity(baseId2, source.id)).data.hasIssues).toBe(false);

        const rowVersionQueries = [source.dbTableName, target.dbTableName, fkHostTableName].map(
          (tableName) =>
            knex(tableName)
              .select('__id', knex.raw('xmin::text AS row_version'))
              .orderBy('__id')
              .toQuery()
        );
        const beforeRetry = await Promise.all(
          rowVersionQueries.map((query) => prisma.$queryRawUnsafe(query))
        );
        if (entryPoint === 'REST') {
          expect((await fixBaseIntegrity(baseId2, source.id)).data).toEqual([]);
        } else {
          expect(await repairFromDesign()).toEqual([]);
        }
        const afterRetry = await Promise.all(
          rowVersionQueries.map((query) => prisma.$queryRawUnsafe(query))
        );
        expect(afterRetry).toEqual(beforeRetry);
        await checkRecovered();
      }
    );

    it('preserves the source payload when a junction needs structural repair', async () => {
      const link = await createField(base2table1.id, {
        name: 'Incomplete junction',
        type: FieldType.Link,
        options: {
          foreignTableId: base2table2.id,
          relationship: Relationship.ManyMany,
          isOneWay: true,
        },
      });
      const options = link.options as ILinkFieldOptions;
      const sourceId = base2table1.records[0].id;
      const targetId = base2table2.records[0].id;
      const secondSourceId = base2table1.records[1].id;
      const secondTargetId = base2table2.records[1].id;
      await updateRecords(base2table1.id, {
        records: [
          { id: sourceId, fields: { [link.name]: [{ id: targetId }] } },
          { id: secondSourceId, fields: { [link.name]: [{ id: secondTargetId }] } },
        ],
      });
      await executeKnex(
        knex(base2table1.dbTableName)
          .where('__id', secondSourceId)
          .update({
            [link.dbFieldName]: null,
          })
      );
      await executeKnex(
        knex(options.fkHostTableName).where(options.selfKeyName, sourceId).delete()
      );
      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn('__order');
        })
      );

      const ruleId = 'storage_integrity:InvalidLinkReference';
      const path = `/v2/integrity/table/${base2table1.id}/repair-stream`;
      for (const dryRun of [true, false]) {
        const { data } = await axios.post<string>(path, { ruleId, fieldId: link.id, dryRun });
        expect(integrityEvents(data)).toContainEqual(
          expect.objectContaining({ ruleId, fieldId: link.id, outcome: 'manual' })
        );
      }
      await expect(fixBaseIntegrity(baseId2, base2table1.id)).rejects.toMatchObject({
        status: 409,
      });
      expect(await getColumnValue(base2table1.dbTableName, link.dbFieldName, sourceId)).toEqual([
        expect.objectContaining({ id: targetId }),
      ]);

      const { data: bulk } = await axios.post<string>(path, { targetStatuses: ['error'] });
      expect(integrityEvents(bulk)).toContainEqual(
        expect.objectContaining({
          fieldId: link.id,
          ruleId: `junction_table:${link.id}`,
          outcome: 'repaired',
        })
      );
      expect(
        await getJunctionForeignIds(
          options.fkHostTableName,
          options.selfKeyName,
          options.foreignKeyName,
          sourceId
        )
      ).toEqual([targetId]);
      expect((await getRecord(base2table1.id, sourceId)).data.fields[link.name]).toEqual([
        expect.objectContaining({ id: targetId }),
      ]);
      expect(integrityEvents(bulk)).toContainEqual(
        expect.objectContaining({ fieldId: link.id, ruleId, outcome: 'repaired' })
      );
      expect(
        await getColumnValue(base2table1.dbTableName, link.dbFieldName, secondSourceId)
      ).toEqual([expect.objectContaining({ id: secondTargetId })]);
    });

    it('rolls back a junction column repair when a NOT VALID key rejects mixed link evidence', async () => {
      const source = base2table1;
      const target = base2table2;
      const link = await createField(source.id, {
        name: 'Junction with historical invalid evidence',
        type: FieldType.Link,
        options: { foreignTableId: target.id, relationship: Relationship.ManyMany, isOneWay: true },
      });
      const { fkHostTableName, selfKeyName, foreignKeyName } = link.options as ILinkFieldOptions;
      const sourceId = source.records[0].id;
      const validCell = { id: target.records[0].id };
      const originalPayload = [validCell, { id: 'rec000000000000000' }];
      const setPayload = (payload: typeof originalPayload) =>
        executeKnex(
          knex(source.dbTableName)
            .where('__id', sourceId)
            .update({
              [link.dbFieldName]: JSON.stringify(payload),
            })
        );
      const constraint = 'test_historical_junction_fk';
      await executeKnex(
        knex.schema.alterTable(fkHostTableName, (table) => {
          table.dropColumn(selfKeyName);
        })
      );
      await prisma.$executeRawUnsafe(
        knex
          .raw('ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (??) REFERENCES ?? (??) NOT VALID', [
            fkHostTableName,
            constraint,
            foreignKeyName,
            target.dbTableName,
            '__id',
          ])
          .toQuery()
      );
      await setPayload(originalPayload);

      const path = `/v2/integrity/table/${source.id}/repair-stream`;
      const junctionRuleId = `junction_table:${link.id}`;
      const request = { targetStatuses: ['error'] };
      try {
        const { data } = await axios.post<string>(path, request);
        expect(integrityEvents(data)).toContainEqual(
          expect.objectContaining({
            fieldId: link.id,
            ruleId: junctionRuleId,
            status: 'error',
            message: expect.stringContaining('foreign key'),
          })
        );
        expect(await dbProvider.checkColumnExist(fkHostTableName, selfKeyName, prisma)).toBe(false);
        expect(await getColumnValue(source.dbTableName, link.dbFieldName, sourceId)).toEqual(
          originalPayload
        );

        await axios.post<string>(path, { ...request, statuses: ['success'] });
        expect(await dbProvider.checkColumnExist(fkHostTableName, selfKeyName, prisma)).toBe(false);
        expect(await getColumnValue(source.dbTableName, link.dbFieldName, sourceId)).toEqual(
          originalPayload
        );
      } finally {
        await setPayload([validCell]);
        await axios.post<string>(path, request);
      }
      expect(
        await getJunctionForeignIds(fkHostTableName, selfKeyName, foreignKeyName, sourceId)
      ).toEqual([validCell.id]);
    });

    it('clears a dangling inline foreign key without deleting either table record', async () => {
      const source = base2table1;
      const target = base2table2;
      const link = await createField(source.id, {
        name: 'Inline foreign key',
        type: FieldType.Link,
        options: { foreignTableId: target.id, relationship: Relationship.ManyOne, isOneWay: true },
      });
      const options = link.options as ILinkFieldOptions;
      const constraints = await prisma.$queryRawUnsafe<
        { constraint_name: string; column_name: string }[]
      >(dbProvider.getForeignKeysInfo(options.fkHostTableName));
      const foreignKey = constraints.find(
        ({ column_name }) => column_name === options.foreignKeyName
      );
      expect(foreignKey).toBeDefined();
      await prisma.$executeRawUnsafe(
        knex
          .raw('ALTER TABLE ?? DROP CONSTRAINT ??', [
            options.fkHostTableName,
            foreignKey!.constraint_name,
          ])
          .toQuery()
      );
      const recordId = source.records[0].id;
      await executeKnex(
        knex(source.dbTableName)
          .where('__id', recordId)
          .update({
            [options.foreignKeyName]: 'rec000000000000000',
          })
      );

      const issue = { type: IntegrityIssueType.MissingRecordReference, fieldId: link.id };
      const checked = await checkBaseIntegrity(baseId2, source.id);
      expect(checked.data.linkFieldIssues.flatMap((group) => group.issues)).toContainEqual(
        expect.objectContaining(issue)
      );
      const repaired = await fixBaseIntegrity(baseId2, source.id);
      expect(repaired.data).toContainEqual(expect.objectContaining(issue));
      expect(await getColumnValue(source.dbTableName, options.foreignKeyName, recordId)).toBeNull();
      expect((await getRecord(source.id, recordId)).data.id).toBe(recordId);
      expect((await getRecord(target.id, target.records[0].id)).data.id).toBe(target.records[0].id);
    });

    it('previews and atomically repairs a NOT VALID foreign key with an orphaned record', async () => {
      const source = base2table1;
      const target = base2table2;
      const link = await createField(source.id, {
        name: 'Historical inline foreign key',
        type: FieldType.Link,
        options: { foreignTableId: target.id, relationship: Relationship.ManyOne, isOneWay: true },
      });
      const options = link.options as ILinkFieldOptions;
      const { fkHostTableName, foreignKeyName } = options;
      const foreignKey = `fk_${foreignKeyName}`;
      const recordId = source.records[0].id;
      const keptRecordId = source.records[1].id;
      const targetId = target.records[0].id;
      const orphanId = 'rec000000000000000';
      const orphanCell = { id: orphanId, title: 'Former destination' };
      await updateRecord(source.id, keptRecordId, {
        record: { fields: { [link.name]: { id: targetId } } },
      });
      await prisma.$executeRawUnsafe(
        knex.raw('ALTER TABLE ?? DROP CONSTRAINT ??', [fkHostTableName, foreignKey]).toQuery()
      );
      await executeKnex(
        knex(source.dbTableName)
          .where('__id', recordId)
          .update({
            [foreignKeyName]: orphanId,
            [link.dbFieldName]: JSON.stringify(orphanCell),
          })
      );
      await prisma.$executeRawUnsafe(
        knex
          .raw(
            `ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (??)
             REFERENCES ?? (??) ON DELETE SET NULL NOT VALID`,
            [fkHostTableName, foreignKey, foreignKeyName, target.dbTableName, '__id']
          )
          .toQuery()
      );

      const ruleId = 'storage_integrity:MissingRecordReference';
      const request = { fieldId: link.id, ruleId };
      const path = `/v2/integrity/table/${source.id}`;
      const checked = await checkBaseIntegrity(baseId2, source.id);
      expect(checked.data.linkFieldIssues.flatMap((group) => group.issues)).toContainEqual(
        expect.objectContaining({
          type: IntegrityIssueType.MissingRecordReference,
          fieldId: link.id,
        })
      );
      const { data: checkStream } = await axios.get<string>(`${path}/check-stream`, {
        responseType: 'text',
      });
      expect(integrityEvents(checkStream)).toContainEqual(
        expect.objectContaining({
          ...request,
          status: 'error',
          repair: expect.objectContaining({ available: true }),
        })
      );

      const { data: dryRun } = await axios.post<string>(`${path}/repair-stream`, {
        ...request,
        dryRun: true,
      });
      expect(integrityEvents(dryRun)).toContainEqual(
        expect.objectContaining({
          ...request,
          status: 'success',
          outcome: 'unchanged',
          preview: 'operation',
        })
      );
      expect(await getColumnValue(source.dbTableName, foreignKeyName, recordId)).toBe(orphanId);
      expect(await getColumnValue(source.dbTableName, link.dbFieldName, recordId)).toEqual(
        orphanCell
      );

      // The validity check passes for the old row and rejects only its rebuilt payload.
      const rejectPayloadWrite = 'test_keep_orphan_payload';
      await prisma.$executeRawUnsafe(
        knex
          .raw('ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (?? <> ? OR ?? IS NOT NULL)', [
            source.dbTableName,
            rejectPayloadWrite,
            '__id',
            recordId,
            link.dbFieldName,
          ])
          .toQuery()
      );
      try {
        const { data: blocked } = await axios.post<string>(`${path}/repair-stream`, request);
        expect(integrityEvents(blocked)).toContainEqual(
          expect.objectContaining({
            ...request,
            status: 'error',
            message: expect.stringContaining(rejectPayloadWrite),
          })
        );
        expect(await getColumnValue(source.dbTableName, foreignKeyName, recordId)).toBe(orphanId);
        expect(await getColumnValue(source.dbTableName, link.dbFieldName, recordId)).toEqual(
          orphanCell
        );
      } finally {
        await prisma.$executeRawUnsafe(
          knex
            .raw('ALTER TABLE ?? DROP CONSTRAINT ??', [source.dbTableName, rejectPayloadWrite])
            .toQuery()
        );
      }

      const { data: repaired } = await axios.post<string>(`${path}/repair-stream`, request);
      expect(integrityEvents(repaired)).toContainEqual(
        expect.objectContaining({ ...request, outcome: 'repaired' })
      );
      expect(await getColumnValue(source.dbTableName, foreignKeyName, recordId)).toBeNull();
      expect(await getColumnValue(source.dbTableName, link.dbFieldName, recordId)).toBeNull();
      expect((await getRecord(source.id, recordId)).data.id).toBe(recordId);
      expect(await getColumnValue(source.dbTableName, foreignKeyName, keptRecordId)).toBe(targetId);
      expect((await getRecord(source.id, keptRecordId)).data.fields[link.name]).toMatchObject({
        id: targetId,
      });
      expect((await checkBaseIntegrity(baseId2, source.id)).data.hasIssues).toBe(false);

      const rowVersionsSql = knex(source.dbTableName)
        .select('__id', knex.raw('xmin::text AS row_version'))
        .whereIn('__id', [recordId, keptRecordId])
        .orderBy('__id')
        .toQuery();
      const beforeRetry = await prisma.$queryRawUnsafe(rowVersionsSql);
      const { data: retried } = await axios.post<string>(`${path}/repair-stream`, request);
      expect(integrityEvents(retried)).toContainEqual(
        expect.objectContaining({ ...request, outcome: 'skipped' })
      );
      expect(await prisma.$queryRawUnsafe(rowVersionsSql)).toEqual(beforeRetry);
    });

    it('reports and repairs a missing stored link payload through the native table stream', async () => {
      const source = base2table1;
      const target = base2table2;
      const link = await createField(source.id, {
        name: 'Linked record',
        type: FieldType.Link,
        options: { foreignTableId: target.id, relationship: Relationship.ManyOne, isOneWay: true },
      });
      const foreignId = target.records[0].id;
      await updateRecord(target.id, foreignId, {
        record: { fields: { [target.fields[0].name]: 'Destination' } },
      });
      await updateRecord(source.id, source.records[0].id, {
        record: { fields: { [link.name]: { id: foreignId } } },
      });
      const recordId = source.records[0].id;
      await executeKnex(
        knex(source.dbTableName)
          .where('__id', recordId)
          .update({ [link.dbFieldName]: null })
      );

      const ruleId = 'storage_integrity:InvalidLinkReference';
      const path = `/v2/integrity/table/${source.id}`;
      const { data: checkStream, headers } = await axios.get<string>(`${path}/check-stream`, {
        params: { statuses: 'error' },
        responseType: 'text',
      });
      expect(headers['x-teable-v2-reason']).toBe('native_only');
      expect(integrityEvents(checkStream)).toContainEqual(
        expect.objectContaining({
          tableId: source.id,
          fieldId: link.id,
          ruleId,
          status: 'error',
          repair: expect.objectContaining({ available: true }),
        })
      );

      const repair = { fieldId: link.id, ruleId };
      const unrelated = await createField(source.id, {
        name: 'Unrelated link',
        type: FieldType.Link,
        options: { foreignTableId: target.id, relationship: Relationship.ManyOne, isOneWay: true },
      });
      const unrelatedField = await prisma.field.findUniqueOrThrow({ where: { id: unrelated.id } });
      await prisma.field.update({
        where: { id: unrelated.id },
        data: { options: JSON.stringify(null) },
      });
      try {
        const { data: dryRun } = await axios.post<string>(`${path}/repair-stream`, {
          ...repair,
          dryRun: true,
        });
        expect(integrityEvents(dryRun)).toContainEqual(
          expect.objectContaining({
            ...repair,
            status: 'success',
            outcome: 'unchanged',
            preview: 'operation',
          })
        );
      } finally {
        await prisma.field.update({
          where: { id: unrelated.id },
          data: { options: unrelatedField.options },
        });
      }
      expect(await getColumnValue(source.dbTableName, link.dbFieldName, recordId)).toBeNull();

      const { data: results } = await axios.post<string>(`${path}/repair-stream`, repair);
      expect(integrityEvents(results)).toContainEqual(
        expect.objectContaining({
          ruleId,
          status: 'success',
          outcome: 'repaired',
        })
      );
      expect(await getColumnValue(source.dbTableName, link.dbFieldName, recordId)).toEqual({
        id: foreignId,
        title: 'Destination',
      });
      const record = await getRecord(source.id, recordId);
      expect(record.data.fields[link.name]).toEqual({ id: foreignId, title: 'Destination' });
      expect((await checkBaseIntegrity(baseId2, source.id)).data.hasIssues).toBe(false);
    });

    it('should check integrity when a many-one link field cell value is more than foreignKey', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyOne,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const symLinkField = await getField(
        base2table2.id,
        (linkField.options as ILinkFieldOptions).symmetricFieldId as string
      );

      expect((symLinkField.options as ILinkFieldOptions).baseId).toBeUndefined();

      await updateRecords(base2table1.id, {
        records: [
          {
            id: base2table1.records[0].id,
            fields: {
              [base2table1.fields[0].name]: 'a1',
            },
          },
          {
            id: base2table1.records[1].id,
            fields: {
              [base2table1.fields[0].name]: 'a2',
            },
          },
        ],
      });

      await updateRecord(base2table2.id, base2table2.records[0].id, {
        record: {
          fields: {
            [base2table2.fields[0].name]: 'b1',
            [symLinkField.name]: [
              { id: base2table1.records[0].id },
              { id: base2table1.records[1].id },
            ],
          },
        },
      });

      const integrity = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity.data.hasIssues).toEqual(false);

      // test multiple link
      await executeKnex(
        dbProvider.integrityQuery().updateJsonField({
          recordIds: [base2table2.records[0].id],
          dbTableName: base2table2.dbTableName,
          field: symLinkField.dbFieldName,
          value: 'xxx',
          arrayIndex: 0,
        })
      );

      const record = await getRecord(base2table2.id, base2table2.records[0].id);
      expect(record.data.fields[symLinkField.name]).toEqual([
        { id: 'xxx', title: 'a1' },
        { id: base2table1.records[1].id, title: 'a2' },
      ]);

      const integrity2 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity2.data.hasIssues).toEqual(true);
      expect(integrity2.data.linkFieldIssues.length).toEqual(1);

      await fixBaseIntegrity(baseId2, base2table2.id);

      const integrity3 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity3.data.hasIssues).toEqual(false);

      // test single link
      await executeKnex(
        dbProvider.integrityQuery().updateJsonField({
          recordIds: [base2table1.records[0].id],
          dbTableName: base2table1.dbTableName,
          field: linkField.dbFieldName,
          value: 'xxx',
        })
      );

      const record2 = await getRecord(base2table1.id, base2table1.records[0].id);
      expect(record2.data.fields[linkField.name]).toEqual({ id: 'xxx', title: 'b1' });

      const integrity4 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity4.data.hasIssues).toEqual(true);

      await fixBaseIntegrity(baseId2, base2table2.id);

      const integrity5 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity5.data.hasIssues).toEqual(false);
    });

    it('should check integrity when a one-one link field cell value is more than foreignKey', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.OneOne,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const symLinkField = await getField(
        base2table2.id,
        (linkField.options as ILinkFieldOptions).symmetricFieldId as string
      );

      expect((symLinkField.options as ILinkFieldOptions).baseId).toBeUndefined();

      await updateRecords(base2table1.id, {
        records: [
          {
            id: base2table1.records[0].id,
            fields: {
              [base2table1.fields[0].name]: 'a1',
            },
          },
          {
            id: base2table1.records[1].id,
            fields: {
              [base2table1.fields[0].name]: 'a2',
            },
          },
        ],
      });

      await updateRecords(base2table2.id, {
        records: [
          {
            id: base2table2.records[0].id,
            fields: {
              [base2table2.fields[0].name]: 'b1',
              [symLinkField.name]: { id: base2table1.records[0].id },
            },
          },
          {
            id: base2table2.records[1].id,
            fields: {
              [base2table2.fields[0].name]: 'b2',
              [symLinkField.name]: { id: base2table1.records[1].id },
            },
          },
        ],
      });

      const integrity = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity.data.hasIssues).toEqual(false);

      // test multiple link
      await executeKnex(
        dbProvider.integrityQuery().updateJsonField({
          recordIds: [base2table2.records[0].id, base2table2.records[1].id],
          dbTableName: base2table2.dbTableName,
          field: symLinkField.dbFieldName,
          value: 'xxx',
        })
      );

      const records = await getRecords(base2table2.id);
      expect(records.data.records[0].fields[symLinkField.name]).toEqual({ id: 'xxx', title: 'a1' });
      expect(records.data.records[1].fields[symLinkField.name]).toEqual({ id: 'xxx', title: 'a2' });

      const integrity2 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity2.data.hasIssues).toEqual(true);
      expect(integrity2.data.linkFieldIssues.length).toEqual(1);

      await fixBaseIntegrity(baseId2, base2table2.id);

      const integrity3 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity3.data.hasIssues).toEqual(false);

      // test single link
      await executeKnex(
        dbProvider.integrityQuery().updateJsonField({
          recordIds: [base2table1.records[0].id, base2table1.records[1].id],
          dbTableName: base2table1.dbTableName,
          field: linkField.dbFieldName,
          value: 'xxx',
        })
      );

      const records2 = await getRecords(base2table1.id);
      expect(records2.data.records[0].fields[linkField.name]).toEqual({ id: 'xxx', title: 'b1' });
      expect(records2.data.records[1].fields[linkField.name]).toEqual({ id: 'xxx', title: 'b2' });

      const integrity4 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity4.data.hasIssues).toEqual(true);

      await fixBaseIntegrity(baseId2, base2table2.id);

      const integrity5 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity5.data.hasIssues).toEqual(false);
    });

    it('should check integrity when a many-many link field cell value is more than foreignKey', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const symLinkField = await getField(
        base2table2.id,
        (linkField.options as ILinkFieldOptions).symmetricFieldId as string
      );

      expect((symLinkField.options as ILinkFieldOptions).baseId).toBeUndefined();

      await updateRecords(base2table1.id, {
        records: [
          {
            id: base2table1.records[0].id,
            fields: {
              [base2table1.fields[0].name]: 'a1',
            },
          },
          {
            id: base2table1.records[1].id,
            fields: {
              [base2table1.fields[0].name]: 'a2',
            },
          },
        ],
      });

      await updateRecord(base2table2.id, base2table2.records[0].id, {
        record: {
          fields: {
            [base2table2.fields[0].name]: 'b1',
            [symLinkField.name]: [
              { id: base2table1.records[0].id },
              { id: base2table1.records[1].id },
            ],
          },
        },
      });

      const integrity = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity.data.hasIssues).toEqual(false);

      // test multiple link
      await executeKnex(
        dbProvider.integrityQuery().updateJsonField({
          recordIds: [base2table2.records[0].id],
          dbTableName: base2table2.dbTableName,
          field: symLinkField.dbFieldName,
          value: 'xxx',
          arrayIndex: 0,
        })
      );

      const record = await getRecord(base2table2.id, base2table2.records[0].id);
      expect(record.data.fields[symLinkField.name]).toEqual([
        { id: 'xxx', title: 'a1' },
        { id: base2table1.records[1].id, title: 'a2' },
      ]);

      const integrity2 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity2.data.hasIssues).toEqual(true);
      expect(integrity2.data.linkFieldIssues.length).toEqual(1);

      await fixBaseIntegrity(baseId2, base2table2.id);

      const integrity3 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity3.data.hasIssues).toEqual(false);

      // test single link
      await executeKnex(
        dbProvider.integrityQuery().updateJsonField({
          recordIds: [base2table1.records[0].id],
          dbTableName: base2table1.dbTableName,
          field: linkField.dbFieldName,
          value: 'xxx',
          arrayIndex: 0,
        })
      );

      const record2 = await getRecord(base2table1.id, base2table1.records[0].id);
      expect(record2.data.fields[linkField.name]).toEqual([{ id: 'xxx', title: 'b1' }]);

      const integrity4 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity4.data.hasIssues).toEqual(true);

      await fixBaseIntegrity(baseId2, base2table2.id);

      const integrity5 = await checkBaseIntegrity(baseId2, base2table2.id);
      expect(integrity5.data.hasIssues).toEqual(false);
    });

    it('should surface and fix missing foreign key columns during link integrity check', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'many many link',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn(options.foreignKeyName);
        })
      );

      const integrity = await checkBaseIntegrity(baseId2, base2table1.id);
      const issues = integrity.data.linkFieldIssues.flatMap((item) => item.issues);
      expect(
        issues.some(
          (issue) =>
            issue.type === IntegrityIssueType.ForeignKeyNotFound && issue.fieldId === linkField.id
        )
      ).toEqual(true);

      await fixBaseIntegrity(baseId2, base2table1.id);

      const integrityAfterFix = await checkBaseIntegrity(baseId2, base2table1.id);
      expect(integrityAfterFix.data.hasIssues).toEqual(false);
    });

    it('should rebuild a missing junction table despite malformed unrelated field metadata', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'many many link (drop table)',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await executeKnex(knex.schema.dropTable(options.fkHostTableName));

      const integrity = await checkBaseIntegrity(baseId2, base2table1.id);
      const issues = integrity.data.linkFieldIssues.flatMap((item) => item.issues);
      expect(
        issues.some(
          (issue) =>
            issue.type === IntegrityIssueType.ForeignKeyHostTableNotFound &&
            issue.fieldId === linkField.id
        )
      ).toEqual(true);

      const unrelatedField = base2table1.fields[0];
      const where = { id: unrelatedField.id };
      const { aiConfig } = await prisma.field.findUniqueOrThrow({
        where,
        select: { aiConfig: true },
      });
      await prisma.field.update({ where, data: { aiConfig: '{' } });
      try {
        await fixBaseIntegrity(baseId2, base2table1.id);
      } finally {
        await prisma.field.update({ where, data: { aiConfig } });
      }

      const integrityAfterFix = await checkBaseIntegrity(baseId2, base2table1.id);
      expect(integrityAfterFix.data.hasIssues).toEqual(false);
    });

    it('rejects unresolved foreign-table repairs and out-of-project table ids', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'broken many many link',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await prisma.field.update({
        where: { id: linkField.id },
        data: {
          hasError: true,
          options: JSON.stringify({
            ...options,
            foreignTableId: 'tblMissingForeignTable',
            fkHostTableName: `${options.fkHostTableName}_missing`,
          }),
        },
      });

      const integrity = await checkBaseIntegrity(baseId2, base2table1.id);
      const issues = integrity.data.linkFieldIssues.flatMap((item) => item.issues);
      expect(
        issues.some(
          (issue) =>
            issue.type === IntegrityIssueType.ForeignTableNotFound && issue.fieldId === linkField.id
        )
      ).toEqual(true);
      expect(
        issues.some(
          (issue) =>
            issue.type === IntegrityIssueType.ForeignKeyHostTableNotFound &&
            issue.fieldId === linkField.id
        )
      ).toEqual(true);

      await expect(fixBaseIntegrity(baseId2, base2table1.id)).rejects.toMatchObject({
        status: 409,
      });
      await expect(fixBaseIntegrity(baseId2, base1table1.id)).rejects.toMatchObject({
        status: 404,
      });
      await expect(checkBaseIntegrity(baseId2, base1table1.id)).rejects.toMatchObject({
        status: 404,
      });

      const integrityAfterFix = await checkBaseIntegrity(baseId2, base2table1.id);
      const issuesAfterFix = integrityAfterFix.data.linkFieldIssues.flatMap((item) => item.issues);
      expect(
        issuesAfterFix.some(
          (issue) =>
            issue.type === IntegrityIssueType.ForeignTableNotFound && issue.fieldId === linkField.id
        )
      ).toEqual(true);
    });

    it('should not pass a cross-base one-way link whose target table or __id is missing', async () => {
      const linkField = await createField(base1table1.id, {
        name: 'cross base one way link',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyOne,
          foreignTableId: base2table1.id,
          isOneWay: true,
        },
      });
      const options = linkField.options as ILinkFieldOptions;
      expect(options.fkHostTableName).toEqual(base1table1.dbTableName);

      await updateRecord(base1table1.id, base1table1.records[0].id, {
        record: { fields: { [linkField.name]: { id: base2table1.records[0].id } } },
      });
      expect((await checkBaseIntegrity(baseId, base1table1.id)).data.hasIssues).toEqual(false);

      // Neither is reported by the checks before the reference check, which then fails.
      const targetSchema = base2table1.dbTableName.split('.')[0];
      const targetTable = base2table1.dbTableName.slice(targetSchema.length + 1);
      const renames = [
        {
          name: 'the target table',
          move: knex.raw('ALTER TABLE ?? RENAME TO ??', [
            base2table1.dbTableName,
            `${targetTable}_moved`,
          ]),
          restore: knex.raw('ALTER TABLE ?? RENAME TO ??', [
            `${targetSchema}.${targetTable}_moved`,
            targetTable,
          ]),
        },
        {
          name: 'the target __id column',
          move: knex.raw('ALTER TABLE ?? RENAME COLUMN ?? TO ??', [
            base2table1.dbTableName,
            '__id',
            '__id_moved',
          ]),
          restore: knex.raw('ALTER TABLE ?? RENAME COLUMN ?? TO ??', [
            base2table1.dbTableName,
            '__id_moved',
            '__id',
          ]),
        },
      ];
      for (const { name, move, restore } of renames) {
        await prisma.$executeRawUnsafe(move.toQuery());
        try {
          const outcome = await checkBaseIntegrity(baseId, base1table1.id).then(
            (res) => res.data,
            () => 'failed'
          );
          expect(outcome, name).toEqual('failed');
        } finally {
          await prisma.$executeRawUnsafe(restore.toQuery());
        }
      }

      expect((await checkBaseIntegrity(baseId, base1table1.id)).data.hasIssues).toEqual(false);
    });

    it('should restore missing foreign key columns for ManyOne link host', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'many one link (drop column)',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyOne,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn(options.foreignKeyName);
          table.dropColumn(`${options.foreignKeyName}_order`);
        })
      );

      const integrity = await checkBaseIntegrity(baseId2, base2table1.id);
      const issues = integrity.data.linkFieldIssues.flatMap((item) => item.issues);
      expect(
        issues.some(
          (issue) =>
            issue.type === IntegrityIssueType.ForeignKeyNotFound && issue.fieldId === linkField.id
        )
      ).toEqual(true);

      await fixBaseIntegrity(baseId2, base2table1.id);

      const integrityAfterFix = await checkBaseIntegrity(baseId2, base2table1.id);
      expect(integrityAfterFix.data.hasIssues).toEqual(false);
    });

    it('should backfill ManyOne foreign key values from link cell data', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'many one link backfill',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyOne,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await updateRecord(base2table2.id, base2table2.records[0].id, {
        record: {
          fields: {
            [base2table2.fields[0].name]: 'b1',
          },
        },
      });

      await updateRecord(base2table1.id, base2table1.records[0].id, {
        record: {
          fields: {
            [linkField.name]: { id: base2table2.records[0].id },
          },
        },
      });

      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn(options.foreignKeyName);
        })
      );

      await fixBaseIntegrity(baseId2, base2table1.id);

      const fkValue = await getColumnValue(
        options.fkHostTableName,
        options.foreignKeyName,
        base2table1.records[0].id
      );
      expect(fkValue).toEqual(base2table2.records[0].id);

      const record = await getRecord(base2table1.id, base2table1.records[0].id);
      expect(record.data.fields[linkField.name]).toEqual(
        expect.objectContaining({ id: base2table2.records[0].id })
      );
    });

    it('should backfill OneMany (two-way) foreign key values from link cell data', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'one many link backfill',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.OneMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await updateRecord(base2table1.id, base2table1.records[0].id, {
        record: {
          fields: {
            [linkField.name]: [
              { id: base2table2.records[0].id },
              { id: base2table2.records[1].id },
            ],
          },
        },
      });

      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn(options.selfKeyName);
        })
      );

      await fixBaseIntegrity(baseId2, base2table1.id);

      const fkValue1 = await getColumnValue(
        options.fkHostTableName,
        options.selfKeyName,
        base2table2.records[0].id
      );
      const fkValue2 = await getColumnValue(
        options.fkHostTableName,
        options.selfKeyName,
        base2table2.records[1].id
      );
      expect([fkValue1, fkValue2]).toEqual([base2table1.records[0].id, base2table1.records[0].id]);

      const record = await getRecord(base2table1.id, base2table1.records[0].id);
      const linkIds = (record.data.fields[linkField.name] as { id: string }[])
        .map((item) => item.id)
        .sort((a, b) => Number(a > b) - Number(a < b));
      expect(linkIds).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );
    });

    it('should backfill OneMany (one-way) junction rows from link cell data', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'one way link backfill',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.OneMany,
          foreignTableId: base2table2.id,
          isOneWay: true,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await updateRecord(base2table1.id, base2table1.records[0].id, {
        record: {
          fields: {
            [linkField.name]: [
              { id: base2table2.records[0].id },
              { id: base2table2.records[1].id },
            ],
          },
        },
      });

      await executeKnex(knex.schema.dropTable(options.fkHostTableName));

      await fixBaseIntegrity(baseId2, base2table1.id);

      const foreignIds = await getJunctionForeignIds(
        options.fkHostTableName,
        options.selfKeyName,
        options.foreignKeyName,
        base2table1.records[0].id
      );
      expect(foreignIds.sort((a, b) => Number(a > b) - Number(a < b))).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );

      const record = await getRecord(base2table1.id, base2table1.records[0].id);
      const linkIds = (record.data.fields[linkField.name] as { id: string }[])
        .map((item) => item.id)
        .sort((a, b) => Number(a > b) - Number(a < b));
      expect(linkIds).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );
    });

    it('should backfill ManyMany junction rows when foreign key column is missing', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'many many link backfill (drop column)',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await updateRecord(base2table1.id, base2table1.records[0].id, {
        record: {
          fields: {
            [linkField.name]: [
              { id: base2table2.records[0].id },
              { id: base2table2.records[1].id },
            ],
          },
        },
      });

      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropForeign(options.foreignKeyName, `fk_${options.foreignKeyName}`);
          table.dropColumn(options.foreignKeyName);
        })
      );

      await fixBaseIntegrity(baseId2, base2table1.id);

      const foreignIds = await getJunctionForeignIds(
        options.fkHostTableName,
        options.selfKeyName,
        options.foreignKeyName,
        base2table1.records[0].id
      );
      expect(foreignIds.sort((a, b) => Number(a > b) - Number(a < b))).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );

      const record = await getRecord(base2table1.id, base2table1.records[0].id);
      const linkIds = (record.data.fields[linkField.name] as { id: string }[])
        .map((item) => item.id)
        .sort((a, b) => Number(a > b) - Number(a < b));
      expect(linkIds).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );
    });

    it('should backfill ManyMany junction rows when junction table is missing', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'many many link backfill (drop table)',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.ManyMany,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await updateRecord(base2table1.id, base2table1.records[0].id, {
        record: {
          fields: {
            [linkField.name]: [
              { id: base2table2.records[0].id },
              { id: base2table2.records[1].id },
            ],
          },
        },
      });

      await executeKnex(knex.schema.dropTable(options.fkHostTableName));

      await fixBaseIntegrity(baseId2, base2table1.id);

      const foreignIds = await getJunctionForeignIds(
        options.fkHostTableName,
        options.selfKeyName,
        options.foreignKeyName,
        base2table1.records[0].id
      );
      expect(foreignIds.sort((a, b) => Number(a > b) - Number(a < b))).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );

      const record = await getRecord(base2table1.id, base2table1.records[0].id);
      const linkIds = (record.data.fields[linkField.name] as { id: string }[])
        .map((item) => item.id)
        .sort((a, b) => Number(a > b) - Number(a < b));
      expect(linkIds).toEqual(
        [base2table2.records[0].id, base2table2.records[1].id].sort(
          (a, b) => Number(a > b) - Number(a < b)
        )
      );
    });

    it('should backfill OneOne foreign key values from link cell data', async () => {
      const linkFieldRo: IFieldRo = {
        name: 'one one link backfill',
        type: FieldType.Link,
        options: {
          baseId: baseId2,
          relationship: Relationship.OneOne,
          foreignTableId: base2table2.id,
        },
      };

      const linkField = await createField(base2table1.id, linkFieldRo);
      const options = linkField.options as ILinkFieldOptions;

      await updateRecord(base2table2.id, base2table2.records[0].id, {
        record: {
          fields: {
            [base2table2.fields[0].name]: 'b1',
          },
        },
      });

      await updateRecord(base2table1.id, base2table1.records[0].id, {
        record: {
          fields: {
            [linkField.name]: { id: base2table2.records[0].id },
          },
        },
      });

      await executeKnex(
        knex.schema.alterTable(options.fkHostTableName, (table) => {
          table.dropColumn(options.foreignKeyName);
        })
      );

      const { data: fixed } = await fixBaseIntegrity(baseId2, base2table1.id);
      expect(fixed).toEqual([
        expect.objectContaining({
          type: IntegrityIssueType.ForeignKeyNotFound,
          fieldId: linkField.id,
        }),
      ]);

      const fkValue = await getColumnValue(
        options.fkHostTableName,
        options.foreignKeyName,
        base2table1.records[0].id
      );
      expect(fkValue).toEqual(base2table2.records[0].id);

      const record = await getRecord(base2table1.id, base2table1.records[0].id);
      expect(record.data.fields[linkField.name]).toEqual(
        expect.objectContaining({ id: base2table2.records[0].id })
      );
      expect((await fixBaseIntegrity(baseId2, base2table1.id)).data).toEqual([]);

      const uniqueViolation = await executeKnex(
        knex(options.fkHostTableName)
          .where('__id', base2table1.records[1].id)
          .update({ [options.foreignKeyName]: base2table2.records[0].id })
      ).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(getPrismaDbErrorCode(uniqueViolation)).toBe('23505');
    });
  });

  describe('unique index', () => {
    let baseId1: string;
    let base1table: ITableFullVo;
    beforeEach(async () => {
      baseId1 = (await createBase({ spaceId, name: 'base1' })).data.id;
      base1table = await createTable(baseId1, { name: 'base1table' });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId1, base1table.id);
      await deleteBase(baseId1);
    });

    it('should check integrity when __id unique index is not found', async () => {
      const colId = '__id';
      const matchedIndexes1 = await findUniqueIndexesForField(base1table.dbTableName, colId);

      expect(matchedIndexes1.length).toEqual(1);

      const fieldValidationQuery = knex.schema
        .alterTable(base1table.dbTableName, (table) => {
          matchedIndexes1.forEach((indexName) => table.dropUnique([colId], indexName));
        })
        .toSQL();
      const executeSqls = fieldValidationQuery
        .filter((s) => !s.sql.startsWith('PRAGMA'))
        .map(({ sql }) => sql);

      for (const sql of executeSqls) {
        await prisma.txClient().$executeRawUnsafe(sql);
      }
      const matchedIndexes2 = await findUniqueIndexesForField(base1table.dbTableName, colId);
      expect(matchedIndexes2.length).toEqual(0);
      const { data: result } = await axios.get<string>(
        `/v2/integrity/table/${base1table.id}/check-stream`,
        { responseType: 'text' }
      );
      expect(integrityEvents(result)).toContainEqual(
        expect.objectContaining({
          ruleId: 'system_unique:__id',
          tableId: base1table.id,
          status: 'error',
        })
      );

      const integrity1 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity1.data.hasIssues).toEqual(true);

      await fixBaseIntegrity(baseId1, base1table.id);

      const integrity2 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity2.data.hasIssues).toEqual(false);
    });

    it('requires a single-column unique index even when a compound index exists', async () => {
      const field = await getField(base1table.id, base1table.fields[0].id);

      await convertField(base1table.id, field.id, {
        ...field,
        unique: true,
      });

      const matchedIndexes1 = await findUniqueIndexesForField(
        base1table.dbTableName,
        field.dbFieldName
      );

      expect(matchedIndexes1.length).toEqual(1);

      const fieldValidationQuery = knex.schema
        .alterTable(base1table.dbTableName, (table) => {
          matchedIndexes1.forEach((indexName) => table.dropUnique([field.dbFieldName], indexName));
        })
        .toSQL();
      const executeSqls = fieldValidationQuery
        .filter((s) => !s.sql.startsWith('PRAGMA'))
        .map(({ sql }) => sql);

      for (const sql of executeSqls) {
        await prisma.txClient().$executeRawUnsafe(sql);
      }
      const second = base1table.fields[1];
      await executeKnex(
        knex.schema.alterTable(base1table.dbTableName, (table) => {
          table.unique([field.dbFieldName, second.dbFieldName], {
            indexName: `integrity_compound_${base1table.id}`,
          });
        })
      );

      const integrity1 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity1.data.linkFieldIssues.flatMap((group) => group.issues)).toContainEqual(
        expect.objectContaining({ type: IntegrityIssueType.UniqueIndexNotFound, fieldId: field.id })
      );

      await fixBaseIntegrity(baseId1, base1table.id);

      const integrity2 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity2.data.hasIssues).toEqual(false);
    });
  });

  describe('fix invalid filter operator', () => {
    let baseId1: string;
    let base1table1: ITableFullVo;
    let base1table2: ITableFullVo;
    beforeEach(async () => {
      baseId1 = (await createBase({ spaceId, name: 'base1' })).data.id;
      base1table1 = await createTable(baseId1, { name: 'base1table1' });
      base1table2 = await createTable(baseId1, { name: 'base1table2' });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId1, base1table1.id);
      await permanentDeleteTable(baseId1, base1table2.id);
      await deleteBase(baseId1);
    });

    it('should detect and fix invalid filter operator in lookupOptions', async () => {
      // Create a link field from table1 to table2
      const linkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: base1table2.id,
        },
      };
      const linkField = await createField(base1table1.id, linkFieldRo);

      // Create a number field in table2 for filtering
      const numberFieldRo: IFieldRo = {
        name: 'score',
        type: FieldType.Number,
      };
      const numberField = await createField(base1table2.id, numberFieldRo);

      // Create a lookup field on table1 that looks up the primary field of table2
      // with a valid filter: score isGreater 10
      const lookupFieldRo: IFieldRo = {
        name: 'lookup with filter',
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions: {
          foreignTableId: base1table2.id,
          lookupFieldId: base1table2.fields[0].id,
          linkFieldId: linkField.id,
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: numberField.id,
                operator: 'isGreater',
                value: 10,
              },
            ],
          },
        },
      };
      const lookupField = await createField(base1table1.id, lookupFieldRo);

      // Verify no issues initially
      const integrity1 = await checkBaseIntegrity(baseId1, base1table1.id);
      expect(integrity1.data.hasIssues).toEqual(false);

      // Directly inject an invalid operator ("contains" is not valid for number fields)
      const fieldRow = await prisma.txClient().field.findFirstOrThrow({
        where: { id: lookupField.id },
      });
      const lookupOptions = JSON.parse(fieldRow.lookupOptions!);
      lookupOptions.filter.filterSet[0].operator = 'contains';
      await prisma.txClient().field.update({
        where: { id: lookupField.id },
        data: { lookupOptions: JSON.stringify(lookupOptions) },
      });

      // Check should detect the invalid operator
      const integrity2 = await checkBaseIntegrity(baseId1, base1table1.id);
      expect(integrity2.data.hasIssues).toEqual(true);
      const issues = integrity2.data.linkFieldIssues.flatMap((i) => i.issues);
      expect(issues.some((i) => i.type === IntegrityIssueType.InvalidFilterOperator)).toEqual(true);

      // Fix should remove the invalid filter item
      await fixBaseIntegrity(baseId1, base1table1.id);

      // After fix, no more issues
      const integrity3 = await checkBaseIntegrity(baseId1, base1table1.id);
      expect(integrity3.data.hasIssues).toEqual(false);

      // Verify the filter was cleaned up in DB
      const fieldRowAfter = await prisma.txClient().field.findFirstOrThrow({
        where: { id: lookupField.id },
      });
      const lookupOptionsAfter = JSON.parse(fieldRowAfter.lookupOptions!);
      // The invalid filter item was removed, filterSet should be empty or filter null
      expect(lookupOptionsAfter.filter).toBeNull();

      const danglingId = 'fld000000000000000';
      await prisma.reference.create({
        data: { fromFieldId: danglingId, toFieldId: lookupField.id },
      });
      lookupOptions.filter.filterSet.push({
        fieldId: numberField.id,
        operator: 'isLess',
        value: 100,
      });
      await prisma.field.update({
        where: { id: lookupField.id },
        data: { lookupOptions: JSON.stringify(lookupOptions) },
      });
      const checkPath = `/v2/integrity/base/${baseId1}/check-stream`;
      const repairPath = `/v2/integrity/base/${baseId1}/repair-stream`;
      const { data: before } = await axios.get<string>(checkPath, {
        params: { statuses: 'error' },
      });
      expect(integrityEvents(before)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fieldId: lookupField.id,
            ruleId: 'storage_integrity:InvalidFilterOperator',
          }),
          expect.objectContaining({
            fieldId: danglingId,
            ruleId: 'storage_integrity:ReferenceFieldNotFound',
          }),
        ])
      );
      await axios.post(repairPath, { targetStatuses: ['warn'] });
      const stillBroken = await prisma.field.findUniqueOrThrow({ where: { id: lookupField.id } });
      expect(JSON.parse(stillBroken.lookupOptions!).filter.filterSet[0].operator).toBe('contains');
      const { data: fixed } = await axios.post<string>(repairPath, { targetStatuses: ['error'] });
      expect(integrityEvents(fixed)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fieldId: lookupField.id,
            ruleId: 'storage_integrity:InvalidFilterOperator',
            outcome: 'repaired',
          }),
          expect.objectContaining({
            fieldId: danglingId,
            ruleId: 'storage_integrity:ReferenceFieldNotFound',
            outcome: 'repaired',
          }),
        ])
      );
      const repaired = await prisma.field.findUniqueOrThrow({ where: { id: lookupField.id } });
      expect(JSON.parse(repaired.lookupOptions!).filter.filterSet).toEqual([
        { fieldId: numberField.id, operator: 'isLess', value: 100 },
      ]);
      expect(
        await prisma.reference.findFirst({
          where: { fromFieldId: danglingId, toFieldId: lookupField.id },
        })
      ).toBeNull();
    });
  });

  describe('fix empty string cell value', () => {
    let baseId1: string;
    let base1table: ITableFullVo;
    beforeEach(async () => {
      baseId1 = (await createBase({ spaceId, name: 'base1' })).data.id;
      base1table = await createTable(baseId1, { name: 'base1table' });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId1, base1table.id);
      await deleteBase(baseId1);
    });

    it('should check integrity when empty string cell value is found', async () => {
      const integrity = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity.data.hasIssues).toEqual(false);

      const sql = knex(base1table.dbTableName)
        .update({
          [base1table.fields[0].dbFieldName]: '',
        })
        .toQuery();
      await prisma.txClient().$executeRawUnsafe(sql);

      const integrity2 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity2.data.hasIssues).toEqual(true);

      await fixBaseIntegrity(baseId1, base1table.id);

      const integrity3 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity3.data.hasIssues).toEqual(false);
    });
  });

  describe('fix invalid primary', () => {
    let baseId1: string;
    let base1table: ITableFullVo;

    beforeEach(async () => {
      baseId1 = (await createBase({ spaceId, name: 'base1' })).data.id;
      base1table = await createTable(baseId1, { name: 'base1table' });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId1, base1table.id);
      await deleteBase(baseId1);
    });

    it('detects and fixes a primary field with unsupported type by promoting existing candidate', async () => {
      // Inject the corrupt state directly: bulk paths historically allowed isPrimary=true on a
      // checkbox field. Real-world examples in prod were created by AI / .tea import bypassing
      // the source guards we added.
      const originalPrimaryId = base1table.fields.find((f) => f.isPrimary)!.id;
      await prisma.txClient().field.update({
        where: { id: originalPrimaryId },
        data: { isPrimary: null },
      });
      const checkboxField = await createField(base1table.id, {
        name: 'broken primary',
        type: FieldType.Checkbox,
      });
      await prisma.txClient().field.update({
        where: { id: checkboxField.id },
        data: { isPrimary: true },
      });

      const integrity = await checkBaseIntegrity(baseId1, base1table.id);
      const issues = integrity.data.linkFieldIssues.flatMap((i) => i.issues);
      expect(issues.some((i) => i.type === IntegrityIssueType.InvalidPrimaryType)).toEqual(true);

      await fixBaseIntegrity(baseId1, base1table.id);

      const integrity2 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity2.data.hasIssues).toEqual(false);

      // Promote-existing path: the demoted original SingleLineText is the first eligible
      // candidate by order, so it gets re-promoted. No new formula field is created.
      const primaries = await prisma.txClient().field.findMany({
        where: { tableId: base1table.id, isPrimary: true, deletedTime: null },
        select: { id: true },
      });
      expect(primaries).toHaveLength(1);
      expect(primaries[0].id).toEqual(originalPrimaryId);

      // Bad checkbox is demoted but NOT renamed — rename only happens in the formula
      // fallback path where the new field needs to take the original name.
      const checkboxAfter = await prisma.txClient().field.findFirst({
        where: { id: checkboxField.id },
        select: { isPrimary: true, name: true },
      });
      expect(checkboxAfter?.isPrimary).toBeNull();
      expect(checkboxAfter?.name).toEqual('broken primary');
    });

    it('falls back to a new formula primary when no eligible candidate exists', async () => {
      // Make every non-bad field ineligible so promote-existing has nothing to promote, then
      // verify the formula fallback path runs and mirrors the bad primary's value.
      const originalPrimary = base1table.fields.find((f) => f.isPrimary)!;
      const otherFields = base1table.fields.filter((f) => !f.isPrimary);

      // Mutate every non-primary field to attachment (not in PRIMARY_SUPPORTED_TYPES) so
      // they can't be promoted.
      for (const field of otherFields) {
        await prisma.txClient().field.update({
          where: { id: field.id },
          data: { type: FieldType.Attachment },
        });
      }

      // Replace the original SingleLineText primary with a checkbox bad primary.
      await prisma.txClient().field.update({
        where: { id: originalPrimary.id },
        data: { isPrimary: null, type: FieldType.Attachment },
      });
      const checkboxField = await createField(base1table.id, {
        name: 'broken primary',
        type: FieldType.Checkbox,
      });
      await prisma.txClient().field.update({
        where: { id: checkboxField.id },
        data: { isPrimary: true },
      });

      await fixBaseIntegrity(baseId1, base1table.id);

      const primaries = await prisma.txClient().field.findMany({
        where: { tableId: base1table.id, isPrimary: true, deletedTime: null },
        select: { id: true, type: true, name: true, options: true },
      });
      expect(primaries).toHaveLength(1);
      expect(primaries[0].type).toEqual(FieldType.Formula);
      expect(primaries[0].name).toEqual('broken primary');
      // Formula expression references the old field id so the displayed value stays continuous.
      expect(primaries[0].options).toContain(checkboxField.id);
    });

    it('preserves existing valid primary when an extra invalid primary is fixed', async () => {
      // Defensive scenario: a valid primary already exists, but somehow a second isPrimary=true
      // field with bad type sneaks in (race / direct SQL / future regression).
      // Fix should demote the invalid one and keep the valid primary as-is, without
      // creating a third "formula" primary.
      const validPrimaryId = base1table.fields.find((f) => f.isPrimary)!.id;

      const checkboxField = await createField(base1table.id, {
        name: 'rogue checkbox primary',
        type: FieldType.Checkbox,
      });
      await prisma.txClient().field.update({
        where: { id: checkboxField.id },
        data: { isPrimary: true },
      });

      const before = await prisma.txClient().field.findMany({
        where: { tableId: base1table.id, isPrimary: true, deletedTime: null },
      });
      expect(before).toHaveLength(2);

      await fixBaseIntegrity(baseId1, base1table.id);

      const after = await prisma.txClient().field.findMany({
        where: { tableId: base1table.id, isPrimary: true, deletedTime: null },
        select: { id: true, type: true },
      });
      expect(after).toHaveLength(1);
      expect(after[0].id).toEqual(validPrimaryId);

      const checkboxAfter = await prisma.txClient().field.findFirst({
        where: { id: checkboxField.id },
        select: { isPrimary: true, name: true },
      });
      expect(checkboxAfter?.isPrimary).toBeNull();
      // Kept-existing path: bad primary is demoted but NOT renamed.
      expect(checkboxAfter?.name).toEqual('rogue checkbox primary');
    });

    it('detects and fixes a table missing its primary field by promoting existing candidate', async () => {
      const primary = base1table.fields.find((f) => f.isPrimary)!;
      await prisma.txClient().field.update({
        where: { id: primary.id },
        data: { isPrimary: null },
      });

      const integrity = await checkBaseIntegrity(baseId1, base1table.id);
      const issues = integrity.data.linkFieldIssues.flatMap((i) => i.issues);
      expect(issues.some((i) => i.type === IntegrityIssueType.MissingPrimary)).toEqual(true);

      await fixBaseIntegrity(baseId1, base1table.id);

      const integrity2 = await checkBaseIntegrity(baseId1, base1table.id);
      expect(integrity2.data.hasIssues).toEqual(false);

      // Should re-promote the existing primary, not create a duplicate "Name 2".
      const primaries = await prisma.txClient().field.findMany({
        where: { tableId: base1table.id, isPrimary: true, deletedTime: null },
        select: { id: true, name: true },
      });
      expect(primaries).toHaveLength(1);
      expect(primaries[0].id).toEqual(primary.id);
      expect(primaries[0].name).toEqual(primary.name);
    });
  });
});
