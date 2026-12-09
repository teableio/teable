/**
 * Deleting the field a conditionalRollup filters on leaves the rollup errored
 * (hasError=true, value null). Rebuilding the field for an ordinary update
 * (formatting/showAs) used to drop that hasError, and the resulting self
 * backfill let the computed SQL discard the unresolvable predicate and persist
 * an unfiltered aggregate (T8898). The rebuild must keep the error until its
 * references resolve again, and a replay must not reapply an error snapshot
 * whose dependency came back.
 */
import { getRandomString } from '@teable/v2-core';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';
import { executeRedo, executeUndo } from './undo-redo/shared/undoRedoE2eTestKit';

const createFieldId = () => `fld${getRandomString(16)}`;

type RollupFieldDto = {
  id: string;
  hasError?: boolean;
  dbFieldName?: string;
  options?: { formatting?: unknown };
};

describe('[T8898] conditional rollup keeps its error while its filter field is gone', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  const createFixture = async () => {
    const sourceNameId = createFieldId();
    const sourceTagId = createFieldId();
    const sourceAmountId = createFieldId();
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T8898 Source ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
        { type: 'singleLineText', id: sourceTagId, name: 'Tag' },
        { type: 'number', id: sourceAmountId, name: 'Amount' },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecords(source.id, [
      { fields: { [sourceNameId]: 'kept row', [sourceTagId]: 'keep', [sourceAmountId]: 10 } },
      { fields: { [sourceNameId]: 'dropped row', [sourceTagId]: 'drop', [sourceAmountId]: 20 } },
    ]);

    const hostLabelId = createFieldId();
    const hostRollupId = createFieldId();
    const host = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T8898 Host ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: hostLabelId, name: 'Label', isPrimary: true },
        {
          type: 'conditionalRollup',
          id: hostRollupId,
          name: 'Keep Total',
          options: {
            expression: 'sum({values})',
            formatting: { type: 'decimal', precision: 0 },
          },
          config: {
            foreignTableId: source.id,
            lookupFieldId: sourceAmountId,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: sourceTagId, operator: 'is', value: 'keep' }],
              },
            },
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecord(host.id, { [hostLabelId]: 'row' });
    await ctx.drainOutbox();

    const readValue = async () => {
      const records = await ctx.listRecords(host.id);
      return records[0]?.fields[hostRollupId] ?? null;
    };
    const readField = async () => {
      const table = await ctx.getTableById(host.id);
      return table.fields.find((field) => field.id === hostRollupId) as unknown as
        | RollupFieldDto
        | undefined;
    };
    // listRecords returns NULL whenever hasError is set; read the physical
    // column to prove the unfiltered aggregate never reached PostgreSQL.
    const readStoredValue = async () => {
      const field = await readField();
      if (!field?.dbFieldName) {
        throw new Error('Missing conditional rollup db field name');
      }
      const result = await sql<{ value: unknown }>`
        SELECT ${sql.ref(field.dbFieldName)} as "value"
        FROM ${sql.table(`${ctx.baseId}.${host.id}`)}
      `.execute(ctx.testContainer.db);
      return result.rows[0]?.value ?? null;
    };

    expect(await readValue()).toBe(10);
    expect(Number(await readStoredValue())).toBe(10);

    return {
      source,
      host,
      sourceTagId,
      sourceAmountId,
      hostRollupId,
      readValue,
      readField,
      readStoredValue,
    };
  };

  const updateFormat = async (hostId: string, rollupId: string, precision: number) => {
    await ctx.updateField({
      tableId: hostId,
      fieldId: rollupId,
      field: {
        type: 'conditionalRollup',
        options: { formatting: { type: 'decimal', precision } },
      },
    });
    await ctx.drainOutbox();
  };

  const expectFormatting = async (
    readField: () => Promise<RollupFieldDto | undefined>,
    precision: number
  ) => {
    const field = await readField();
    expect(field?.options?.formatting).toMatchObject({ type: 'decimal', precision });
  };

  it('keeps null + hasError when only the format changes without the filter field', async () => {
    const { source, host, sourceTagId, hostRollupId, readValue, readField, readStoredValue } =
      await createFixture();

    await ctx.deleteField({ tableId: source.id, fieldId: sourceTagId });
    await ctx.drainOutbox();

    expect((await readField())?.hasError).toBe(true);
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();

    await updateFormat(host.id, hostRollupId, 2);

    const updated = await readField();
    expect(updated?.hasError).toBe(true);
    await expectFormatting(readField, 2);
    // The unfiltered aggregate (10 + 20) must never be persisted here.
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();
  });

  it('keeps null + hasError through undo and redo of the format change', async () => {
    const { source, host, sourceTagId, hostRollupId, readValue, readField, readStoredValue } =
      await createFixture();

    await ctx.deleteField({ tableId: source.id, fieldId: sourceTagId });
    await ctx.drainOutbox();

    await updateFormat(host.id, hostRollupId, 1);

    await executeUndo(ctx, host.id);
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);
    await expectFormatting(readField, 0);
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();

    await executeRedo(ctx, host.id);
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);
    await expectFormatting(readField, 1);
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();
  });

  it('restores the value when the deleted filter field comes back', async () => {
    const { source, sourceTagId, readValue, readField, readStoredValue } = await createFixture();

    await ctx.deleteField({ tableId: source.id, fieldId: sourceTagId });
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);
    expect(await readValue()).toBeNull();

    await executeUndo(ctx, source.id);
    await ctx.drainOutbox();

    expect((await readField())?.hasError).toBeFalsy();
    expect(await readValue()).toBe(10);
    expect(Number(await readStoredValue())).toBe(10);
  });

  it('does not reapply a stale error when redoing a format change after recovery', async () => {
    const { source, host, sourceTagId, hostRollupId, readValue, readField, readStoredValue } =
      await createFixture();

    await ctx.deleteField({ tableId: source.id, fieldId: sourceTagId });
    await ctx.drainOutbox();
    await updateFormat(host.id, hostRollupId, 2);

    // Undo the format change while the filter field is still gone.
    await executeUndo(ctx, host.id);
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);
    await expectFormatting(readField, 0);

    // Restore the filter field; the rollup recovers.
    await executeUndo(ctx, source.id);
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBeFalsy();
    expect(await readValue()).toBe(10);

    // The redo snapshot was captured while the rollup was errored; replaying it
    // must not clear the recovered value now that the predicate resolves.
    await executeRedo(ctx, host.id);
    await ctx.drainOutbox();

    expect((await readField())?.hasError).toBeFalsy();
    await expectFormatting(readField, 2);
    expect(await readValue()).toBe(10);
    expect(Number(await readStoredValue())).toBe(10);
  });

  it('keeps the error when a healthy format snapshot replays after the filter field is gone', async () => {
    const { source, host, sourceTagId, hostRollupId, readValue, readField, readStoredValue } =
      await createFixture();

    // Both snapshots of this edit are taken while the rollup is healthy.
    await updateFormat(host.id, hostRollupId, 2);

    await ctx.deleteField({ tableId: source.id, fieldId: sourceTagId });
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);

    // Replaying a healthy snapshot (hasError=false) must not clear the error
    // while the predicate field is still gone.
    await executeUndo(ctx, host.id);
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);
    await expectFormatting(readField, 0);
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();

    await executeRedo(ctx, host.id);
    await ctx.drainOutbox();
    expect((await readField())?.hasError).toBe(true);
    await expectFormatting(readField, 2);
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();
  });

  it('clears a stored value when an update makes the rollup unresolvable', async () => {
    const { source, host, sourceAmountId, hostRollupId, readValue, readField, readStoredValue } =
      await createFixture();

    expect(Number(await readStoredValue())).toBe(10);

    // Point the condition at a field that does not exist. Validation tolerates
    // a stale predicate field, so the update must mark the rollup errored and
    // drop the aggregate it can no longer honestly produce.
    await ctx.updateField({
      tableId: host.id,
      fieldId: hostRollupId,
      field: {
        type: 'conditionalRollup',
        config: {
          foreignTableId: source.id,
          lookupFieldId: sourceAmountId,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: createFieldId(), operator: 'is', value: 'keep' }],
            },
          },
        },
      },
    });
    await ctx.drainOutbox();

    expect((await readField())?.hasError).toBe(true);
    expect(await readValue()).toBeNull();
    expect(await readStoredValue()).toBeNull();
  });
});
