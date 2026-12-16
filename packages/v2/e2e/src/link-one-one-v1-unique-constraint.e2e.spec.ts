import { sql } from 'kysely';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

/**
 * v1 made a one-to-one link unique with `ADD CONSTRAINT ... UNIQUE`, which owns an index of the
 * same name, where v2 creates a bare unique index. Whatever removes that uniqueness must also
 * remove the v1 form, and so must whatever drops the index of a link that was one-to-one.
 */
describe('v2 links kept unique by a v1 constraint (T9019)', () => {
  let ctx: SharedTestContext;
  let nameCounter = 0;
  let createdTableIds: string[] = [];

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  }, 120_000);

  afterEach(async () => {
    await ctx.drainOutbox().catch(() => undefined);
    for (const tableId of createdTableIds) {
      await ctx.deleteTable(tableId).catch(() => undefined);
    }
    createdTableIds = [];
  });

  const createTable = async (prefix: string) => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: `${prefix} ${nameCounter++}`,
      fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
    });
    createdTableIds.push(table.id);
    const primaryFieldId = table.fields.find((field) => field.isPrimary)?.id;
    if (!primaryFieldId) {
      throw new Error(`Missing primary field of ${table.id}`);
    }
    return { tableId: table.id, primaryFieldId };
  };

  /** A link whose key column is made unique the way v1 did it, in place of v2's index. */
  const createLinkWithV1Constraint = async (options: {
    relationship: 'oneOne' | 'manyOne';
    isOneWay: boolean;
  }) => {
    const foreign = await createTable('V1 Unique Foreign');
    const host = await createTable('V1 Unique Host');
    const withLink = await ctx.createField({
      baseId: ctx.baseId,
      tableId: host.tableId,
      field: {
        type: 'link',
        name: 'Link',
        options: {
          relationship: options.relationship,
          foreignTableId: foreign.tableId,
          lookupFieldId: foreign.primaryFieldId,
          isOneWay: options.isOneWay,
        },
      },
    });
    const linkFieldId = withLink.fields.find((field) => field.name === 'Link')?.id;
    if (!linkFieldId) {
      throw new Error('Missing link field');
    }

    const { rows } = await sql<{ fk_host: string; foreign_key: string }>`
      SELECT
        options::jsonb->>'fkHostTableName' AS "fk_host",
        options::jsonb->>'foreignKeyName' AS "foreign_key"
      FROM "field"
      WHERE "id" = ${linkFieldId}
    `.execute(ctx.testContainer.db);
    const storage = rows.at(0);
    if (!storage) {
      throw new Error(`Missing link field ${linkFieldId}`);
    }
    const [schemaName, fkHostTableId] = storage.fk_host.split('.');
    // The host table holds the key, as it did for the production links this reproduces.
    expect(fkHostTableId).toBe(host.tableId);

    const constraintName = `index_${storage.foreign_key}`;
    await sql`DROP INDEX ${sql.id(schemaName, constraintName)}`.execute(ctx.testContainer.db);
    await sql`
      ALTER TABLE ${sql.id(schemaName, fkHostTableId)}
      ADD CONSTRAINT ${sql.id(constraintName)} UNIQUE (${sql.id(storage.foreign_key)})
    `.execute(ctx.testContainer.db);

    return { host, foreign, linkFieldId, schemaName, constraintName };
  };

  type V1ConstraintLink = Awaited<ReturnType<typeof createLinkWithV1Constraint>>;

  const listConstraintNames = async (link: V1ConstraintLink) => {
    const { rows } = await sql<{ name: string }>`
      SELECT con.conname AS "name"
      FROM pg_constraint con
      INNER JOIN pg_class tbl ON tbl.oid = con.conrelid
      INNER JOIN pg_namespace n ON n.oid = tbl.relnamespace
      WHERE n.nspname = ${link.schemaName}
        AND tbl.relname = ${link.host.tableId}
    `.execute(ctx.testContainer.db);
    return rows.map((row) => row.name);
  };

  /** Uniqueness of each index of the key column's index name: one entry when it exists. */
  const indexUniqueness = async (link: V1ConstraintLink) => {
    const { rows } = await sql<{ unique: boolean }>`
      SELECT ix.indisunique AS "unique"
      FROM pg_index ix
      INNER JOIN pg_class idx ON idx.oid = ix.indexrelid
      INNER JOIN pg_namespace n ON n.oid = idx.relnamespace
      WHERE n.nspname = ${link.schemaName}
        AND idx.relname = ${link.constraintName}
    `.execute(ctx.testContainer.db);
    return rows.map((row) => row.unique);
  };

  const changeRelationship = (
    link: V1ConstraintLink,
    relationship: 'oneOne' | 'manyOne',
    isOneWay: boolean
  ) =>
    ctx.updateField({
      tableId: link.host.tableId,
      fieldId: link.linkFieldId,
      field: {
        type: 'link',
        options: {
          relationship,
          foreignTableId: link.foreign.tableId,
          lookupFieldId: link.foreign.primaryFieldId,
          isOneWay,
        },
      },
    });

  it.each<{
    link: { relationship: 'oneOne' | 'manyOne'; isOneWay: boolean };
    operation: string;
    run: (link: V1ConstraintLink) => Promise<unknown>;
    // Undefined when the operation removes the field.
    fieldAfter?: { type: string };
  }>([
    {
      link: { relationship: 'oneOne', isOneWay: false },
      operation: 'trashing the foreign table',
      run: ({ foreign }) => ctx.deleteTable(foreign.tableId, { mode: 'soft' }),
      fieldAfter: { type: 'singleLineText' },
    },
    {
      link: { relationship: 'oneOne', isOneWay: false },
      operation: 'permanently deleting the foreign table',
      run: ({ foreign }) => ctx.deleteTable(foreign.tableId, { mode: 'permanent' }),
      fieldAfter: { type: 'singleLineText' },
    },
    {
      link: { relationship: 'oneOne', isOneWay: false },
      operation: 'deleting the link field',
      run: ({ host, linkFieldId }) =>
        ctx.deleteField({ tableId: host.tableId, fieldId: linkFieldId }),
    },
    {
      link: { relationship: 'oneOne', isOneWay: true },
      operation: 'deleting the link field',
      run: ({ host, linkFieldId }) =>
        ctx.deleteField({ tableId: host.tableId, fieldId: linkFieldId }),
    },
    {
      link: { relationship: 'oneOne', isOneWay: false },
      operation: 'converting the link field to text',
      run: ({ host, linkFieldId }) =>
        ctx.updateField({
          tableId: host.tableId,
          fieldId: linkFieldId,
          field: { type: 'singleLineText' },
        }),
      fieldAfter: { type: 'singleLineText' },
    },
    // A link changed from one-to-one before its uniqueness was dropped on the change.
    {
      link: { relationship: 'manyOne', isOneWay: false },
      operation: 'deleting the link field',
      run: ({ host, linkFieldId }) =>
        ctx.deleteField({ tableId: host.tableId, fieldId: linkFieldId }),
    },
    {
      link: { relationship: 'manyOne', isOneWay: false },
      operation: 'trashing the foreign table',
      run: ({ foreign }) => ctx.deleteTable(foreign.tableId, { mode: 'soft' }),
      fieldAfter: { type: 'singleLineText' },
    },
    {
      link: { relationship: 'manyOne', isOneWay: true },
      operation: 'converting the link field to text',
      run: ({ host, linkFieldId }) =>
        ctx.updateField({
          tableId: host.tableId,
          fieldId: linkFieldId,
          field: { type: 'singleLineText' },
        }),
      fieldAfter: { type: 'singleLineText' },
    },
  ])(
    'removes the v1 constraint of a $link.relationship link (one-way: $link.isOneWay) when $operation',
    async ({ link: linkOptions, run, fieldAfter }) => {
      const link = await createLinkWithV1Constraint(linkOptions);
      expect(await listConstraintNames(link)).toContain(link.constraintName);

      await run(link);
      await ctx.drainOutbox();

      expect(await listConstraintNames(link)).not.toContain(link.constraintName);
      const host = await ctx.getTableById(link.host.tableId);
      const field = host.fields.find(({ id }) => id === link.linkFieldId);
      if (!fieldAfter) {
        expect(field).toBeUndefined();
        return;
      }
      expect(field?.type).toBe(fieldAfter.type);
    }
  );

  const relationshipOf = async (link: V1ConstraintLink) => {
    const host = await ctx.getTableById(link.host.tableId);
    const field = host.fields.find(({ id }) => id === link.linkFieldId);
    return (field?.options as { relationship?: string } | undefined)?.relationship;
  };

  const linkRecord = (link: V1ConstraintLink, name: string, targetId: string) =>
    ctx.createRecord(link.host.tableId, {
      [link.host.primaryFieldId]: name,
      [link.linkFieldId]: { id: targetId },
    });

  it.each<{ from: { isOneWay: boolean }; to: { isOneWay: boolean } }>([
    { from: { isOneWay: false }, to: { isOneWay: false } },
    { from: { isOneWay: true }, to: { isOneWay: true } },
    { from: { isOneWay: false }, to: { isOneWay: true } },
    { from: { isOneWay: true }, to: { isOneWay: false } },
  ])(
    'switches uniqueness when a one-to-one link (one-way: $from.isOneWay) becomes many-to-one (one-way: $to.isOneWay) and back',
    async ({ from, to }) => {
      const link = await createLinkWithV1Constraint({ relationship: 'oneOne', ...from });

      await changeRelationship(link, 'manyOne', to.isOneWay);
      await ctx.drainOutbox();

      expect(await listConstraintNames(link)).not.toContain(link.constraintName);
      expect(await indexUniqueness(link)).toEqual([false]);
      expect(await relationshipOf(link)).toBe('manyOne');
      const target = await ctx.createRecord(link.foreign.tableId, {
        [link.foreign.primaryFieldId]: 'Shared target',
      });
      await linkRecord(link, 'First', target.id);
      const second = await linkRecord(link, 'Second', target.id);

      // Two records share the target, so the link cannot become one-to-one again.
      await expect(changeRelationship(link, 'oneOne', from.isOneWay)).rejects.toThrow(
        'validation.field.unique_existing_values'
      );
      expect(await relationshipOf(link)).toBe('manyOne');
      expect(await indexUniqueness(link)).toEqual([false]);

      await ctx.updateRecord(link.host.tableId, second.id, { [link.linkFieldId]: null });
      await changeRelationship(link, 'oneOne', from.isOneWay);
      await ctx.drainOutbox();

      expect(await relationshipOf(link)).toBe('oneOne');
      expect(await indexUniqueness(link)).toEqual([true]);
      await expect(linkRecord(link, 'Third', target.id)).rejects.toThrow();
    }
  );
});
