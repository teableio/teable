import {
  AttachmentPublicAccess,
  BaseId,
  FieldId,
  FieldName,
  Table,
  TableId,
  TableName,
  type AttachmentPublicLinkRequest,
  type AttachmentSignRequest,
  type AttachmentSignedUrls,
  type DomainError,
} from '@teable/v2-core';
import { ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import type { BoundDataQueryPlan } from './BoundDataQueryPlan';
import { presentDataQueryAttachments } from './presentDataQueryAttachments';

const filesFieldId = `fld${'f'.repeat(16)}`;

const buildTable = (tableId: string) => {
  const builder = Table.builder()
    .withId(TableId.create(tableId)._unsafeUnwrap())
    .withBaseId(BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Files')._unsafeUnwrap());
  builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
  builder
    .field()
    .attachment()
    .withId(FieldId.create(filesFieldId)._unsafeUnwrap())
    .withName(FieldName.create('Files')._unsafeUnwrap())
    .withPublicAccess(AttachmentPublicAccess.enabled())
    .done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const rootTable = buildTable(`tbl${'r'.repeat(16)}`);
const itemsTable = buildTable(`tbl${'i'.repeat(16)}`);

const plan = (
  projections: ReadonlyArray<Record<string, unknown>>,
  resultGrain: BoundDataQueryPlan['resultGrain'] = 'record'
) => ({ kind: 'records', resultGrain, projections }) as unknown as BoundDataQueryPlan;

const files = (source: string, alias = 'files') => ({
  kind: 'field',
  source,
  fieldId: filesFieldId,
  column: 'files',
  alias,
});
const id = (source: string, alias = 'id') => ({
  kind: 'system',
  source,
  system: 'id',
  column: '__id',
  alias,
});

/** As the cell stores it: the URL it carries expired long ago. */
const stored = (attachmentId: string) => [
  {
    id: attachmentId,
    name: 'photo.png',
    path: `table/${attachmentId}`,
    token: `tok-${attachmentId}`,
    size: 10,
    mimetype: 'image/png',
    presignedUrl: 'https://storage/expired',
  },
];

const buildSigner = () => ({
  signItems: vi.fn(
    async (
      items: ReadonlyArray<AttachmentSignRequest>
    ): Promise<Result<ReadonlyMap<string, AttachmentSignedUrls>, DomainError>> =>
      ok(new Map(items.map(({ token }) => [token, { presignedUrl: `https://storage/${token}` }])))
  ),
  invalidatePreview: vi.fn(async () => ok(undefined)),
  publicLinks: vi.fn(async (cells: ReadonlyArray<AttachmentPublicLinkRequest>) =>
    ok(cells.map(({ attachmentId }) => ({ publicUrl: `https://files/${attachmentId}` })))
  ),
});

const tables = new Map([
  ['root', rootTable],
  ['items', itemsTable],
]);

describe('presentDataQueryAttachments', () => {
  it('signs selected attachments and links them in rows that select the record id', async () => {
    const signer = buildSigner();
    const rows = [{ id: 'recA', files: stored('act1') }];

    const result = await presentDataQueryAttachments(
      { rows },
      plan([id('root'), files('root')]),
      tables,
      signer
    );

    expect(result._unsafeUnwrap().rows[0]!.files).toEqual([
      expect.objectContaining({
        presignedUrl: 'https://storage/tok-act1',
        publicUrl: 'https://files/act1',
      }),
    ]);
    expect(signer.publicLinks).toHaveBeenCalledWith([
      expect.objectContaining({
        tableId: rootTable.id().toString(),
        recordId: 'recA',
        fieldId: filesFieldId,
      }),
    ]);
  });

  it('signs without public links where a row names no record', async () => {
    for (const query of [
      plan([files('root')]),
      plan([id('root'), files('root')], 'distinctTuple'),
    ]) {
      const signer = buildSigner();

      const result = await presentDataQueryAttachments(
        { rows: [{ id: 'recA', files: stored('act1') }] },
        query,
        tables,
        signer
      );

      const [item] = result._unsafeUnwrap().rows[0]!.files as Record<string, unknown>[];
      expect(item).toEqual(expect.objectContaining({ presignedUrl: 'https://storage/tok-act1' }));
      expect(item).not.toHaveProperty('publicUrl');
      expect(signer.publicLinks).not.toHaveBeenCalled();
    }
  });

  it('reads a related source with its own table and record id', async () => {
    const signer = buildSigner();
    const rows = [{ itemId: 'recB', itemFiles: stored('act2') }];

    const result = await presentDataQueryAttachments(
      { rows },
      plan([id('items', 'itemId'), files('items', 'itemFiles')]),
      tables,
      signer
    );

    expect(result._unsafeUnwrap().rows[0]!.itemFiles).toEqual([
      expect.objectContaining({ publicUrl: 'https://files/act2' }),
    ]);
    expect(signer.publicLinks).toHaveBeenCalledWith([
      expect.objectContaining({ tableId: itemsTable.id().toString(), recordId: 'recB' }),
    ]);
  });

  it('links by whichever id alias of the source the row returns', async () => {
    const signer = buildSigner();
    // a composition may keep only the second of two id aliases
    const rows = [{ rowId: 'recC', files: stored('act3') }];

    const result = await presentDataQueryAttachments(
      { rows },
      plan([id('root'), id('root', 'rowId'), files('root')]),
      tables,
      signer
    );

    expect(result._unsafeUnwrap().rows[0]!.files).toEqual([
      expect.objectContaining({ publicUrl: 'https://files/act3' }),
    ]);
    expect(signer.publicLinks).toHaveBeenCalledWith([
      expect.objectContaining({ recordId: 'recC' }),
    ]);
  });

  it('adds nothing to a row that does not return the alias', async () => {
    const signer = buildSigner();
    const rows = [{ id: 'recA' }];

    for (const alias of ['files', 'toString']) {
      const result = await presentDataQueryAttachments(
        { rows },
        plan([id('root'), files('root', alias)]),
        tables,
        signer
      );

      expect(Object.keys(result._unsafeUnwrap().rows[0]!)).toEqual(['id']);
    }
  });

  it('leaves a value that is not attachments under the alias alone', async () => {
    const signer = buildSigner();
    // a grouped composition may name a metric after a source alias
    const rows = [{ id: 'recA', files: 3 }];

    const result = await presentDataQueryAttachments(
      { rows },
      plan([id('root'), files('root')]),
      tables,
      signer
    );

    expect(result._unsafeUnwrap().rows).toEqual(rows);
    expect(signer.publicLinks).not.toHaveBeenCalled();
  });

  it('signs the attachment group keys of an aggregate without public links', async () => {
    const signer = buildSigner();
    const aggregate = {
      kind: 'aggregate',
      resultGrain: 'group',
      projections: [],
      groupBy: [{ source: 'root', fieldId: filesFieldId, column: 'files', alias: 'files' }],
    } as unknown as BoundDataQueryPlan;
    const rows = [{ files: stored('act1'), total: 2 }];

    const result = await presentDataQueryAttachments({ rows }, aggregate, tables, signer);

    expect(result._unsafeUnwrap().rows).toEqual([
      {
        files: [{ ...stored('act1')[0], presignedUrl: 'https://storage/tok-act1' }],
        total: 2,
      },
    ]);
    expect(signer.publicLinks).not.toHaveBeenCalled();
  });
});
