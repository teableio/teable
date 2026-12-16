import { DuplicateFieldCommand, type DuplicateFieldResult } from '@teable/v2-core';
import { sql } from 'kysely';
import { beforeAll, describe, expect, test } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from '../../../shared/globalTestContext';
import {
  ensureAttachmentTables,
  makeAttachmentCell,
  seedAttachment,
} from '../../../update-field/attachment/testUtils';
import {
  buildUndoRedoContext,
  E2E_UNDO_WINDOW_ID,
  executeRedo,
  executeUndo,
  getCommandBus,
} from '../../shared/undoRedoE2eTestKit';
import {
  assertFieldMatrixCasePersisted,
  asMatrixCreateFieldInput,
  createFieldUndoRedoMatrixEnv,
  fieldMatrixCases,
  type FieldUndoRedoMatrixEnv,
} from '../shared/fieldUndoRedoMatrixTestKit';

describe('undo-redo/duplicateField field matrix (e2e)', () => {
  let ctx: SharedTestContext;
  let env: FieldUndoRedoMatrixEnv;
  let sequence = 0;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
    env = await createFieldUndoRedoMatrixEnv(ctx, 'Undo Matrix Duplicate Field');
  });

  test('T8710 indexes copied attachment cells through field duplication, replay and physical table duplication', async () => {
    await ensureAttachmentTables(ctx);
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'T8710 attachment refs',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        { type: 'attachment', name: 'Files' },
      ],
    });
    const files = table.fields.find((field) => field.name === 'Files')!.id;
    const referenceIds = async (tableId: string, fieldId: string) => {
      type Reference = { id: string; record: string; token: string };
      const { rows } = await sql<Reference>`
        select attachment_id as id, record_id as record, token from attachments_table
        where table_id = ${tableId} and field_id = ${fieldId} order by attachment_id
      `.execute(ctx.testContainer.dataDb);
      return rows;
    };
    let copiedTableId: string | undefined;
    try {
      const a = makeAttachmentCell(await seedAttachment(ctx), 'a.txt')[0]!;
      const b = makeAttachmentCell(await seedAttachment(ctx), 'b.txt')[0]!;
      const record = await ctx.createRecord(table.id, { [files]: [a, b] });
      await ctx.createRecord(table.id, { [table.fields[0]!.id]: 'no files' });
      const expected = await referenceIds(table.id, files);
      expect(expected).toHaveLength(2);
      expect(expected).toEqual(
        expect.arrayContaining([a, b].map(({ id, token }) => ({ id, token, record: record.id })))
      );
      // Model a previously copied source whose cells survived but whose index is incomplete.
      await sql`
        delete from attachments_table where table_id = ${table.id} and field_id = ${files}
      `.execute(ctx.testContainer.dataDb);
      const fieldCopy = (
        await getCommandBus(ctx).execute<DuplicateFieldCommand, DuplicateFieldResult>(
          buildUndoRedoContext(),
          DuplicateFieldCommand.create({
            baseId: ctx.baseId,
            tableId: table.id,
            fieldId: files,
            includeRecordValues: true,
            newFieldName: 'Files copy',
          })._unsafeUnwrap()
        )
      )
        ._unsafeUnwrap()
        .newField.id()
        .toString();
      await expect(referenceIds(table.id, fieldCopy)).resolves.toEqual(expected);
      await executeUndo(ctx, table.id);
      await expect(referenceIds(table.id, fieldCopy)).resolves.toEqual([]);
      await executeRedo(ctx, table.id);
      await expect(referenceIds(table.id, fieldCopy)).resolves.toEqual(expected);
      const copy = await ctx.duplicateTable({
        baseId: ctx.baseId,
        tableId: table.id,
        name: 'T8710 table copy',
        includeRecords: true,
      });
      copiedTableId = copy.table.id;
      for (const source of [files, fieldCopy]) {
        await expect(referenceIds(copy.table.id, copy.fieldIdMap[source]!)).resolves.toEqual(
          expected
        );
      }
      await expect(referenceIds(table.id, files)).resolves.toEqual([]);
    } finally {
      if (copiedTableId) await ctx.deleteTable(copiedTableId);
      await ctx.deleteTable(table.id);
    }
  });

  test('T8710 visible attachment lookups in copied fields and tables own no references', async () => {
    await ensureAttachmentTables(ctx);
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'T8710 lookup target',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        { type: 'attachment', name: 'Files' },
      ],
    });
    const host = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'T8710 lookup host',
      fields: [{ type: 'singleLineText', name: 'Title', isPrimary: true }],
    });
    let copyId: string | undefined;
    try {
      const cell = makeAttachmentCell(await seedAttachment(ctx));
      const files = source.fields.find((field) => field.name === 'Files')!.id;
      const foreign = await ctx.createRecord(source.id, { [files]: cell });
      const linked = await ctx.createField({
        baseId: ctx.baseId,
        tableId: host.id,
        field: {
          name: 'Owner',
          type: 'link',
          options: {
            relationship: 'manyOne',
            isOneWay: true,
            foreignTableId: source.id,
            lookupFieldId: source.fields[0]!.id,
          },
        },
      });
      const linkFieldId = linked.fields.find((field) => field.name === 'Owner')!.id;
      const lookedUp = await ctx.createField({
        baseId: ctx.baseId,
        tableId: host.id,
        field: {
          name: 'Visible files',
          type: 'lookup',
          options: {
            linkFieldId,
            foreignTableId: source.id,
            lookupFieldId: files,
          },
        },
      });
      const lookup = lookedUp.fields.find((field) => field.name === 'Visible files')!.id;
      await ctx.createRecord(host.id, { [linkFieldId]: { id: foreign.id } });
      const duplicated = (
        await getCommandBus(ctx).execute<DuplicateFieldCommand, DuplicateFieldResult>(
          buildUndoRedoContext(),
          DuplicateFieldCommand.create({
            baseId: ctx.baseId,
            tableId: host.id,
            fieldId: lookup,
            includeRecordValues: true,
            newFieldName: 'Visible files copy',
          })._unsafeUnwrap()
        )
      )
        ._unsafeUnwrap()
        .newField.id()
        .toString();
      await ctx.drainOutbox();
      const copy = await ctx.duplicateTable({
        baseId: ctx.baseId,
        tableId: host.id,
        name: 'T8710 lookup copy',
        includeRecords: true,
      });
      copyId = copy.table.id;
      for (const [tableId, fieldIds] of [
        [host.id, [lookup, duplicated]],
        [copyId, [copy.fieldIdMap[lookup]!, copy.fieldIdMap[duplicated]!]],
      ] as const) {
        const [row] = await ctx.listRecords(tableId);
        for (const fieldId of fieldIds) {
          expect([row!.fields[fieldId]].flat(Infinity)).toContainEqual(
            expect.objectContaining({ token: cell[0]!.token })
          );
        }
        const refs =
          await sql`select id from attachments_table where table_id = ${tableId}`.execute(
            ctx.testContainer.dataDb
          );
        expect(refs.rows).toEqual([]);
      }
    } finally {
      if (copyId) await ctx.deleteTable(copyId);
      await ctx.deleteTable(host.id);
      await ctx.deleteTable(source.id);
    }
  });

  test.each(fieldMatrixCases)('duplicate %s undo/redo', async (fieldCase) => {
    sequence += 1;
    const field = await fieldCase.buildField(env, sequence);
    const fieldId = field.id as string;

    await ctx.createField({
      baseId: ctx.baseId,
      tableId: env.hostTableId,
      field: asMatrixCreateFieldInput(field),
    });

    const duplicateResult = (
      await getCommandBus(ctx).execute<DuplicateFieldCommand, DuplicateFieldResult>(
        buildUndoRedoContext(E2E_UNDO_WINDOW_ID),
        DuplicateFieldCommand.create({
          baseId: ctx.baseId,
          tableId: env.hostTableId,
          fieldId,
          includeRecordValues: false,
          newFieldName: `${field.name} Copy`,
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    const duplicatedFieldId = duplicateResult.newField.id().toString();
    await assertFieldMatrixCasePersisted(
      fieldCase,
      (await env.getHostTable()).fields.find((item) => item.id === duplicatedFieldId),
      {
        ...field,
        id: duplicatedFieldId,
        name: `${field.name} Copy`,
      }
    );

    await executeUndo(ctx, env.hostTableId);
    expect(
      (await env.getHostTable()).fields.find((item) => item.id === duplicatedFieldId)
    ).toBeUndefined();

    await executeRedo(ctx, env.hostTableId);
    await assertFieldMatrixCasePersisted(
      fieldCase,
      (await env.getHostTable()).fields.find((item) => item.id === duplicatedFieldId),
      {
        ...field,
        id: duplicatedFieldId,
        name: `${field.name} Copy`,
      }
    );
  });
});
