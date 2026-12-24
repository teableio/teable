/* eslint-disable @typescript-eslint/naming-convention */
import { randomUUID } from 'node:crypto';
import {
  ActorId,
  CreateFieldsCommand,
  v2CoreTokens,
  type CreateFieldsResult,
  type ICommandBus,
  type ICreateFieldCommandInput,
  startOperationAttribution,
} from '@teable/v2-core';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

type Relationship = 'manyMany' | 'oneOne';
type LinkFieldInput = Extract<ICreateFieldCommandInput['field'], { type: 'link' }> & { id: string };
type LinkEnd = { tableId: string; primaryId: string; linkId: string };
type LinkStorage = { fk_host: string; self_key: string; foreign_key: string };

const newId = (prefix: 'tbl' | 'fld') =>
  `${prefix}${randomUUID().replaceAll('-', '').slice(0, 16)}`;

describe('v2 creating both ends of a two-way link in one request', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  }, 120_000);

  const newEnd = (tableId = newId('tbl'), primaryId = newId('fld')): LinkEnd => ({
    tableId,
    primaryId,
    linkId: newId('fld'),
  });

  /** The two fields as an API client reads them back: complete, storage names included. */
  const linkFields = (relationship: Relationship, a: LinkEnd, b: LinkEnd) => {
    const host =
      relationship === 'manyMany'
        ? `${ctx.baseId}.junction_from_client_${a.linkId}`
        : `${ctx.baseId}.${a.tableId}`;
    const aKey = relationship === 'manyMany' ? `__fk_${b.linkId}` : '__id';
    const bKey = `__fk_${a.linkId}`;
    const field = (
      name: string,
      self: LinkEnd,
      other: LinkEnd,
      selfKeyName: string,
      foreignKeyName: string
    ): LinkFieldInput => ({
      type: 'link',
      id: self.linkId,
      name,
      options: {
        relationship,
        foreignTableId: other.tableId,
        lookupFieldId: other.primaryId,
        isOneWay: false,
        symmetricFieldId: other.linkId,
        fkHostTableName: host,
        selfKeyName,
        foreignKeyName,
      },
    });
    return [field('Forward', a, b, aKey, bKey), field('Backward', b, a, bKey, aKey)] as const;
  };

  const primary = (end: LinkEnd) => ({
    type: 'singleLineText' as const,
    id: end.primaryId,
    name: 'Name',
    isPrimary: true,
  });

  const readStorage = async (fieldId: string) => {
    const result = await sql<LinkStorage>`
      SELECT options::jsonb->>'fkHostTableName' AS "fk_host",
        options::jsonb->>'selfKeyName' AS "self_key",
        options::jsonb->>'foreignKeyName' AS "foreign_key"
      FROM "field" WHERE "id" = ${fieldId}
    `.execute(ctx.testContainer.db);
    return result.rows[0]!;
  };

  const linkedIds = async (end: LinkEnd, recordId: string) => {
    const record = (await ctx.listRecords(end.tableId)).find(({ id }) => id === recordId);
    const value = record?.fields[end.linkId] as { id: string } | { id: string }[] | null;
    return [value ?? []].flat().map(({ id }) => id);
  };

  const expectOneRelation = async (relationship: Relationship, a: LinkEnd, b: LinkEnd) => {
    const [aStorage, bStorage] = [await readStorage(a.linkId), await readStorage(b.linkId)];
    expect(bStorage).toEqual({
      fk_host: aStorage.fk_host,
      self_key: aStorage.foreign_key,
      foreign_key: aStorage.self_key,
    });
    expect(aStorage.fk_host).not.toContain('from_client');

    const aRecord = await ctx.createRecord(a.tableId, { [a.primaryId]: 'A' });
    const bRecord = await ctx.createRecord(b.tableId, { [b.primaryId]: 'B' });
    const value = (id: string) => (relationship === 'manyMany' ? [{ id }] : { id });

    for (const [from, fromId, to, toId] of [
      [a, aRecord.id, b, bRecord.id],
      [b, bRecord.id, a, aRecord.id],
    ] as const) {
      await ctx.updateRecord(from.tableId, fromId, { [from.linkId]: value(toId) });
      await ctx.testContainer.processOutbox();
      expect(await linkedIds(from, fromId)).toEqual([toId]);
      expect(await linkedIds(to, toId)).toEqual([fromId]);

      // Cleared from the end that did not write it.
      await ctx.updateRecord(to.tableId, toId, { [to.linkId]: null });
      await ctx.testContainer.processOutbox();
      expect(await linkedIds(to, toId)).toEqual([]);
      expect(await linkedIds(from, fromId)).toEqual([]);
    }
  };

  describe.each(['manyMany', 'oneOne'] as const)('%s', (relationship) => {
    it('keeps one relation for two tables of one createTables', async () => {
      const [a, b] = [newEnd(), newEnd()];
      const [forward, backward] = linkFields(relationship, a, b);
      await ctx.createTables({
        baseId: ctx.baseId,
        tables: [
          { tableId: a.tableId, name: 'Pair A', fields: [primary(a), forward] },
          { tableId: b.tableId, name: 'Pair B', fields: [primary(b), backward] },
        ],
      });
      await expectOneRelation(relationship, a, b);
    });

    it('keeps one relation for two fields of one table in createTable', async () => {
      const a = newEnd();
      const b = newEnd(a.tableId, a.primaryId);
      await ctx.createTable({
        baseId: ctx.baseId,
        tableId: a.tableId,
        name: 'Self pair',
        fields: [primary(a), ...linkFields(relationship, a, b)],
      });
      await expectOneRelation(relationship, a, b);
    });

    it('keeps one relation for two fields of one table in CreateFields', async () => {
      const a = newEnd();
      const b = newEnd(a.tableId, a.primaryId);
      await ctx.createTable({
        baseId: ctx.baseId,
        tableId: a.tableId,
        name: 'Self pair added later',
        fields: [primary(a)],
      });
      const command = CreateFieldsCommand.create({
        baseId: ctx.baseId,
        tableId: a.tableId,
        fields: [...linkFields(relationship, a, b)],
      })._unsafeUnwrap();
      const result = await ctx.testContainer.container
        .resolve<ICommandBus>(v2CoreTokens.commandBus)
        .execute<CreateFieldsCommand, CreateFieldsResult>(
          {
            operationAttribution: startOperationAttribution(),
            actorId: ActorId.create('system')._unsafeUnwrap(),
            requestId: `e2e-reciprocal-links-${a.linkId}`,
          },
          command
        );
      expect(result._unsafeUnwrap().fields).toHaveLength(2);
      await expectOneRelation(relationship, a, b);
    });
  });
});
