import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { BaseId } from '../../domain/base/BaseId';
import { domainError, type DomainError } from '../../domain/shared/DomainError';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldKeyType } from '../../domain/table/fields/FieldKeyType';
import { FieldName } from '../../domain/table/fields/FieldName';
import { AttachmentField } from '../../domain/table/fields/types/AttachmentField';
import { AttachmentPublicAccess } from '../../domain/table/fields/types/AttachmentPublicAccess';
import { LinkFieldConfig } from '../../domain/table/fields/types/LinkFieldConfig';
import { LinkRelationship } from '../../domain/table/fields/types/LinkRelationship';
import { LookupOptions } from '../../domain/table/fields/types/LookupOptions';
import { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import type {
  AttachmentPublicLinkRequest,
  AttachmentSignRequest,
  AttachmentSignedUrls,
  IAttachmentUrlSignerService,
} from '../../ports/AttachmentUrlSignerService';
import { presentRecordAttachments, presentRecordListAttachments } from './presentRecordAttachments';

const tableId = `tbl${'a'.repeat(16)}`;
const publicFieldId = `fld${'b'.repeat(16)}`;
const privateFieldId = `fld${'c'.repeat(16)}`;
const lookupFieldId = `fld${'d'.repeat(16)}`;
const recordId = `rec${'e'.repeat(16)}`;

const buildTable = (publicFieldName = 'Public files') => {
  const foreignTableId = `tbl${'f'.repeat(16)}`;
  const foreignFieldId = `fld${'g'.repeat(16)}`;
  const linkFieldId = FieldId.create(`fld${'h'.repeat(16)}`)._unsafeUnwrap();
  const builder = Table.builder()
    .withId(TableId.create(tableId)._unsafeUnwrap())
    .withBaseId(BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap())
    .withName(TableName.create('Files')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withName(FieldName.create('Name')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .attachment()
    .withId(FieldId.create(publicFieldId)._unsafeUnwrap())
    .withName(FieldName.create(publicFieldName)._unsafeUnwrap())
    .withPublicAccess(AttachmentPublicAccess.enabled())
    .done();
  builder
    .field()
    .attachment()
    .withId(FieldId.create(privateFieldId)._unsafeUnwrap())
    .withName(FieldName.create('Private files')._unsafeUnwrap())
    .done();
  builder
    .field()
    .link()
    .withId(linkFieldId)
    .withName(FieldName.create('Link')._unsafeUnwrap())
    .withConfig(
      LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId,
        lookupFieldId: foreignFieldId,
      })._unsafeUnwrap()
    )
    .done();
  builder
    .field()
    .lookup()
    .withId(FieldId.create(lookupFieldId)._unsafeUnwrap())
    .withName(FieldName.create('Looked up files')._unsafeUnwrap())
    .withInnerField(
      AttachmentField.create({
        id: FieldId.create(foreignFieldId)._unsafeUnwrap(),
        name: FieldName.create('Files')._unsafeUnwrap(),
        isPublic: AttachmentPublicAccess.enabled(),
      })._unsafeUnwrap()
    )
    .withLookupOptions(
      LookupOptions.create({
        linkFieldId: linkFieldId.toString(),
        foreignTableId,
        lookupFieldId: foreignFieldId,
      })._unsafeUnwrap()
    )
    .withIsMultipleCellValue(true)
    .done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const file = (id: string, token: string) => ({
  id,
  name: `${token}.png`,
  path: `table/${token}`,
  token,
  size: 10,
  mimetype: 'image/png',
});

/** A stored item as the cell keeps it: the URLs it carries are stale. */
const stored = (id: string, token: string) => ({
  ...file(id, token),
  presignedUrl: `https://storage/stale/${token}`,
  publicUrl: `https://files/stale/${token}`,
});

const buildSigner = () => {
  const signer = {
    signItems: vi.fn(
      async (
        items: ReadonlyArray<AttachmentSignRequest>
      ): Promise<Result<ReadonlyMap<string, AttachmentSignedUrls>, DomainError>> =>
        ok(
          new Map(
            items.map(({ token }) => [token, { presignedUrl: `https://storage/fresh/${token}` }])
          )
        )
    ),
    invalidatePreview: vi.fn(async () => ok(undefined)),
    publicLinks: vi.fn(async (cells: ReadonlyArray<AttachmentPublicLinkRequest>) =>
      ok(cells.map(({ attachmentId }) => ({ publicUrl: `https://files/${attachmentId}` })))
    ),
  };
  return signer satisfies IAttachmentUrlSignerService;
};

describe('presentRecordAttachments', () => {
  it('signs every attachment cell and gives public links only in a field with them on', async () => {
    const signer = buildSigner();
    const records = [
      {
        id: recordId,
        fields: {
          [publicFieldId]: [stored('act1', 'pub')],
          [privateFieldId]: [stored('act2', 'priv')],
          [lookupFieldId]: [stored('act3', 'look')],
        },
      },
    ];

    const result = await presentRecordAttachments(buildTable(), records, FieldKeyType.Id, signer);

    const [{ fields }] = result._unsafeUnwrap();
    expect(fields[publicFieldId]).toEqual([
      {
        ...file('act1', 'pub'),
        presignedUrl: 'https://storage/fresh/pub',
        publicUrl: 'https://files/act1',
      },
    ]);
    // a lookup has no public links of its own, and a stored link is never handed out
    expect(fields[privateFieldId]).toEqual([
      { ...file('act2', 'priv'), presignedUrl: 'https://storage/fresh/priv' },
    ]);
    expect(fields[lookupFieldId]).toEqual([
      { ...file('act3', 'look'), presignedUrl: 'https://storage/fresh/look' },
    ]);
    expect(signer.publicLinks).toHaveBeenCalledWith([
      expect.objectContaining({ tableId, recordId, fieldId: publicFieldId, attachmentId: 'act1' }),
    ]);
  });

  it('finds the cells under the read field key type', async () => {
    const signer = buildSigner();
    const records = [{ id: recordId, fields: { 'Public files': [stored('act1', 'pub')] } }];

    const result = await presentRecordAttachments(buildTable(), records, FieldKeyType.Name, signer);

    expect(result._unsafeUnwrap()[0]!.fields['Public files']).toEqual([
      expect.objectContaining({
        presignedUrl: 'https://storage/fresh/pub',
        publicUrl: 'https://files/act1',
      }),
    ]);
  });

  it('signs a row without an id but gives it no public links, since it names no record', async () => {
    const signer = buildSigner();
    const rows = [{ fields: { [publicFieldId]: [stored('act1', 'pub')] } }];

    const result = await presentRecordAttachments(buildTable(), rows, FieldKeyType.Id, signer);

    expect(result._unsafeUnwrap()).toEqual([
      {
        fields: {
          [publicFieldId]: [{ ...file('act1', 'pub'), presignedUrl: 'https://storage/fresh/pub' }],
        },
      },
    ]);
    expect(signer.publicLinks).not.toHaveBeenCalled();
  });

  it('reads only the cells a record holds, whatever the field is called', async () => {
    const signer = buildSigner();
    const records = [{ id: recordId, fields: { Name: 'Alpha' } }];

    const result = await presentRecordAttachments(
      buildTable('__proto__'),
      records,
      FieldKeyType.Name,
      signer
    );

    expect(result._unsafeUnwrap()).toEqual(records);
    expect(Object.getPrototypeOf(result._unsafeUnwrap()[0]!.fields)).toBe(Object.prototype);
    expect(signer.signItems).not.toHaveBeenCalled();
    expect(signer.publicLinks).not.toHaveBeenCalled();
  });

  it('returns the signer failure', async () => {
    const signer = buildSigner();
    const failure = domainError.infrastructure({ code: 'storage.down', message: 'Storage down' });
    signer.signItems.mockResolvedValueOnce(err(failure));
    const records = [{ id: recordId, fields: { [publicFieldId]: [stored('act1', 'pub')] } }];

    const result = await presentRecordAttachments(buildTable(), records, FieldKeyType.Id, signer);

    expect(result._unsafeUnwrapErr()).toBe(failure);
  });
});

describe('presentRecordListAttachments', () => {
  it('signs the records and their group headers in one call, keyed as each is', async () => {
    const signer = buildSigner();
    const records = [{ id: recordId, fields: { 'Public files': [stored('act1', 'pub')] } }];
    // a group header is keyed by field id whatever the read's key type
    const groups = [{ fields: { [publicFieldId]: [stored('act1', 'pub')] }, count: 1 }];

    const result = await presentRecordListAttachments(
      buildTable(),
      { records, groups },
      FieldKeyType.Name,
      signer
    );

    const presented = result._unsafeUnwrap();
    expect(presented.records[0]!.fields['Public files']).toEqual([
      {
        ...file('act1', 'pub'),
        presignedUrl: 'https://storage/fresh/pub',
        publicUrl: 'https://files/act1',
      },
    ]);
    expect(presented.groups).toEqual([
      {
        fields: {
          [publicFieldId]: [{ ...file('act1', 'pub'), presignedUrl: 'https://storage/fresh/pub' }],
        },
        count: 1,
      },
    ]);
    expect(signer.signItems).toHaveBeenCalledTimes(1);
  });
});
