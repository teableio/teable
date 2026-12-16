import { generatePrefixedId } from '@teable/v2-core';
import type { CompiledQuery, Kysely, RawBuilder } from 'kysely';
import { sql } from 'kysely';

import type { DynamicDB } from '../query-builder';

const ATTACHMENT_TABLE_ROW_ID_PREFIX = 'attt';
const ATTACHMENT_TABLE_ROW_ID_LENGTH = 16;

type AttachmentItemLike = {
  id?: string;
  token?: string;
  name?: string;
};

export type AttachmentTableReplaceInput = {
  actorId: string;
  tableId: string;
  recordId: string;
  fieldId: string;
  value: unknown;
};

const normalizeAttachmentItems = (value: unknown): AttachmentItemLike[] => {
  if (Array.isArray(value)) {
    return value as AttachmentItemLike[];
  }
  if (value && typeof value === 'object') {
    return [value as AttachmentItemLike];
  }
  return [];
};

const toAttachmentTableRows = (params: {
  actorId: string;
  tableId: string;
  recordId: string;
  fieldId: string;
  value: unknown;
}) => {
  const { actorId, tableId, recordId, fieldId, value } = params;

  return normalizeAttachmentItems(value)
    .map((item) => {
      const attachmentId = item?.id;
      const token = item?.token;
      if (
        typeof attachmentId !== 'string' ||
        !attachmentId ||
        typeof token !== 'string' ||
        !token
      ) {
        return null;
      }

      return {
        id: generatePrefixedId(ATTACHMENT_TABLE_ROW_ID_PREFIX, ATTACHMENT_TABLE_ROW_ID_LENGTH),
        attachment_id: attachmentId,
        token,
        name: typeof item.name === 'string' ? item.name : '',
        table_id: tableId,
        record_id: recordId,
        field_id: fieldId,
        created_by: actorId,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
};

/** Index the copied cells themselves, even when the source reference index is incomplete. */
export const insertCopiedAttachmentRefs = (
  db: Kysely<DynamicDB>,
  target: RawBuilder<unknown>,
  fields: ReadonlyArray<{ column: string; fieldId: string }>,
  tableId: string,
  actorId: string
) => {
  const cells = fields.map(
    ({ fieldId, column }) => sql`(${fieldId}::text, ${sql.id('copied', column)}::jsonb)`
  );
  return db
    .insertInto('attachments_table')
    .columns([
      'id',
      'attachment_id',
      'token',
      'name',
      'table_id',
      'record_id',
      'field_id',
      'created_by',
    ]).expression(sql`
      select ${ATTACHMENT_TABLE_ROW_ID_PREFIX}::text || left(translate(encode(uuid_send(gen_random_uuid()), 'base64'), '+/', 'AB'), 16),
             item->>'id', item->>'token', case when jsonb_typeof(item->'name') = 'string' then item->>'name' else '' end,
             ${tableId}, copied.__id, cells.field_id, ${actorId}
      from ${target} as copied
      cross join lateral (values ${sql.join(cells)}) as cells(field_id, cell)
      cross join lateral jsonb_array_elements(case jsonb_typeof(cells.cell)
        when 'array' then cells.cell when 'object' then jsonb_build_array(cells.cell) else '[]'::jsonb end) as item
      where jsonb_typeof(item->'id') = 'string' and item->>'id' <> ''
        and jsonb_typeof(item->'token') = 'string' and item->>'token' <> ''
    `);
};

export const buildAttachmentTableInsertQuery = (
  db: Kysely<DynamicDB>,
  params: AttachmentTableReplaceInput
): CompiledQuery | undefined => {
  const rows = toAttachmentTableRows(params);
  if (rows.length === 0) {
    return undefined;
  }

  return db.insertInto('attachments_table').values(rows).compile();
};

export const buildAttachmentTableReplaceQueries = (
  db: Kysely<DynamicDB>,
  params: AttachmentTableReplaceInput
): CompiledQuery[] => {
  const deleteQuery = db
    .deleteFrom('attachments_table')
    .where('table_id', '=', params.tableId)
    .where('record_id', '=', params.recordId)
    .where('field_id', '=', params.fieldId)
    .compile();

  const insertQuery = buildAttachmentTableInsertQuery(db, params);

  return insertQuery ? [deleteQuery, insertQuery] : [deleteQuery];
};

export const buildAttachmentTableBatchReplaceQueries = (
  db: Kysely<DynamicDB>,
  replacements: ReadonlyArray<AttachmentTableReplaceInput>
): CompiledQuery[] => {
  if (replacements.length === 0) {
    return [];
  }

  const uniqueDeleteTargets = new Map<string, AttachmentTableReplaceInput>();
  const rows = [];
  for (const replacement of replacements) {
    uniqueDeleteTargets.set(
      `${replacement.tableId}:${replacement.recordId}:${replacement.fieldId}`,
      replacement
    );
    rows.push(...toAttachmentTableRows(replacement));
  }

  const tuples = [...uniqueDeleteTargets.values()].map(
    (target) => sql`(${target.tableId}, ${target.recordId}, ${target.fieldId})`
  );
  const deleteQuery = sql`
    delete from attachments_table
    where (table_id, record_id, field_id) in (${sql.join(tuples)})
  `.compile(db);

  if (rows.length === 0) {
    return [deleteQuery];
  }

  return [deleteQuery, db.insertInto('attachments_table').values(rows).compile()];
};
