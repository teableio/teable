import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type {
  AttachmentPublicLinkRequest,
  AttachmentPublicLinks,
  AttachmentSignRequest,
  AttachmentSignedUrls,
  IAttachmentUrlSignerService,
} from '../../ports/AttachmentUrlSignerService';
import { presentAttachmentCells } from './presentAttachmentCells';

const location = {
  tableId: `tbl${'a'.repeat(16)}`,
  recordId: `rec${'b'.repeat(16)}`,
  fieldId: `fld${'c'.repeat(16)}`,
};

const file = (id: string, token: string, mimetype = 'image/png') => ({
  id,
  name: `${token}.png`,
  path: `table/${token}`,
  token,
  size: 10,
  mimetype,
});

/** A stored item: the URLs it carries are stale. */
const stored = (id: string, token: string) => ({
  ...file(id, token),
  presignedUrl: `https://storage/stale/${token}`,
  smThumbnailUrl: `https://storage/stale/${token}-sm`,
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
            items.map(({ token }) => [
              token,
              { presignedUrl: `https://storage/fresh/${token}`, file: null },
            ])
          )
        )
    ),
    invalidatePreview: vi.fn(async () => ok(undefined)),
    publicLinks: vi.fn(
      async (
        cells: ReadonlyArray<AttachmentPublicLinkRequest>
      ): Promise<Result<ReadonlyArray<AttachmentPublicLinks | undefined>, DomainError>> =>
        ok(cells.map(({ attachmentId }) => ({ publicUrl: `https://files/${attachmentId}` })))
    ),
  };
  return signer satisfies IAttachmentUrlSignerService;
};

describe('presentAttachmentCells', () => {
  it('signs every item in one call and links only the cells it is told where they are', async () => {
    const signer = buildSigner();

    const result = await presentAttachmentCells(
      [
        { value: [stored('act1', 'pub')], publicAt: location },
        { value: stored('act2', 'header') },
        { value: [stored('act3', 'pub')] },
      ],
      signer
    );

    expect(result._unsafeUnwrap()).toEqual([
      [
        {
          ...file('act1', 'pub'),
          presignedUrl: 'https://storage/fresh/pub',
          publicUrl: 'https://files/act1',
        },
      ],
      [{ ...file('act2', 'header'), presignedUrl: 'https://storage/fresh/header' }],
      [{ ...file('act3', 'pub'), presignedUrl: 'https://storage/fresh/pub' }],
    ]);
    expect(signer.signItems).toHaveBeenCalledTimes(1);
    expect(signer.signItems.mock.calls[0]![0].map(({ token }) => token)).toEqual(['pub', 'header']);
    // the files the signer read are handed on
    expect(signer.publicLinks).toHaveBeenCalledWith([
      expect.objectContaining({ ...location, attachmentId: 'act1', file: null }),
    ]);
  });

  it('takes no URL from the stored item', async () => {
    const signer = buildSigner();
    signer.signItems.mockResolvedValueOnce(ok(new Map([['backend', {}]])));

    const result = await presentAttachmentCells([{ value: [stored('act2', 'backend')] }], signer);

    expect(result._unsafeUnwrap()).toEqual([[file('act2', 'backend')]]);
  });

  it('signs an item that records no mimetype', async () => {
    const signer = buildSigner();
    const { mimetype: _mimetype, ...untyped } = stored('act1', 'untyped');

    const result = await presentAttachmentCells(
      [{ value: [untyped] }, { value: [{ ...stored('act2', 'nulltyped'), mimetype: null }] }],
      signer
    );

    const { mimetype: _none, ...untypedFile } = file('act1', 'untyped');
    expect(result._unsafeUnwrap()).toEqual([
      [{ ...untypedFile, presignedUrl: 'https://storage/fresh/untyped' }],
      [
        {
          ...file('act2', 'nulltyped'),
          mimetype: null,
          presignedUrl: 'https://storage/fresh/nulltyped',
        },
      ],
    ]);
    expect(signer.signItems).toHaveBeenCalledWith([
      { token: 'untyped', path: 'table/untyped', mimetype: '', name: 'untyped.png' },
      { token: 'nulltyped', path: 'table/nulltyped', mimetype: '', name: 'nulltyped.png' },
    ]);
  });

  it('signs a token shared by an untyped and a typed item with the known mimetype', async () => {
    const signer = buildSigner();
    const { mimetype: _mimetype, ...untyped } = stored('act1', 'shared');

    await presentAttachmentCells(
      [{ value: [untyped] }, { value: [stored('act2', 'shared')] }],
      signer
    );

    expect(signer.signItems).toHaveBeenCalledWith([
      { token: 'shared', path: 'table/shared', mimetype: 'image/png', name: 'shared.png' },
    ]);
  });

  it('drops stored links and skips public links for a refused file', async () => {
    const signer = buildSigner();
    signer.signItems.mockResolvedValueOnce(ok(new Map([['refused', { denied: true as const }]])));
    const result = await presentAttachmentCells(
      [{ value: [stored('act1', 'refused')], publicAt: location }],
      signer
    );
    expect(result._unsafeUnwrap()).toEqual([[file('act1', 'refused')]]);
    expect(signer.publicLinks).not.toHaveBeenCalled();
  });

  it('keeps the signed URLs when the public links fail', async () => {
    const signer = buildSigner();
    signer.publicLinks.mockResolvedValueOnce(
      err(domainError.infrastructure({ code: 'links.down', message: 'Links down' }))
    );

    const result = await presentAttachmentCells(
      [{ value: [stored('act1', 'pub')], publicAt: location }],
      signer
    );

    expect(result._unsafeUnwrap()).toEqual([
      [{ ...file('act1', 'pub'), presignedUrl: 'https://storage/fresh/pub' }],
    ]);
  });

  it('returns the signer failure', async () => {
    const signer = buildSigner();
    const failure = domainError.infrastructure({ code: 'storage.down', message: 'Storage down' });
    signer.signItems.mockResolvedValueOnce(err(failure));

    const result = await presentAttachmentCells([{ value: [stored('act1', 'pub')] }], signer);

    expect(result._unsafeUnwrapErr()).toBe(failure);
  });

  it('gives back a value that holds no attachments as it is', async () => {
    const signer = buildSigner();
    // a cell is read as attachments only when every entry is an item
    const values = [null, 3, 'text', ['a', 'b'], [], [file('act1', 'a'), 'b']];

    const result = await presentAttachmentCells(
      values.map((value) => ({ value })),
      signer
    );

    expect(result._unsafeUnwrap()).toEqual(values);
    expect(signer.signItems).not.toHaveBeenCalled();
    expect(signer.publicLinks).not.toHaveBeenCalled();
  });
});
