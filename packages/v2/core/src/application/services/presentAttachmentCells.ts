import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type {
  AttachmentSignedUrls,
  AttachmentSignRequest,
  IAttachmentUrlSignerService,
} from '../../ports/AttachmentUrlSignerService';
import {
  applyAttachmentPublicLinks,
  type AttachmentCellLocation,
} from './applyAttachmentPublicLinks';

/** An attachment item as a cell holds it, stored or in an OpenAPI response. */
type AttachmentCellItem = {
  readonly token?: string;
  readonly path?: string;
  readonly name?: string;
  readonly mimetype?: string;
  readonly [key: string]: unknown;
};

/** A cell value to present. `publicAt` names the cell when its field has public links on. */
export interface AttachmentCellToPresent {
  readonly value: unknown;
  readonly publicAt?: AttachmentCellLocation;
}

const isItem = (value: unknown): value is AttachmentCellItem =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The items of an attachment cell (an array or a single item), or null when it is not one. */
const normalizeAttachmentCellValue = (
  cellValue: unknown
): ReadonlyArray<AttachmentCellItem> | null => {
  if (Array.isArray(cellValue)) return cellValue.every(isItem) ? cellValue : null;
  return isItem(cellValue) ? [cellValue] : null;
};

/** The item with the URLs this pass gives and no other: a stored URL has expired or no longer applies. */
const withSignedUrls = (
  item: AttachmentCellItem,
  signed: ReadonlyMap<string, AttachmentSignedUrls>
): AttachmentCellItem => {
  const {
    presignedUrl: _url,
    smThumbnailUrl: _sm,
    lgThumbnailUrl: _lg,
    publicUrl: _publicUrl,
    publicThumbnailUrl: _publicThumbnail,
    ...rest
  } = item;
  const urls = item.token ? signed.get(item.token) : undefined;
  return {
    ...rest,
    ...(urls?.presignedUrl !== undefined && { presignedUrl: urls.presignedUrl }),
    ...(urls?.smThumbnailUrl !== undefined && { smThumbnailUrl: urls.smThumbnailUrl }),
    ...(urls?.lgThumbnailUrl !== undefined && { lgThumbnailUrl: urls.lgThumbnailUrl }),
  };
};

/**
 * Presents attachment cells as a read hands them out: every item signed, in one call to the
 * signer, and the items of cells with `publicAt` given their public links, in one more. URLs are
 * never taken from the stored value. A value that holds no attachments comes back as it is.
 *
 * A signer error fails the result. A public-link error leaves the links out and keeps the signed
 * URLs, since the links are extra.
 */
export const presentAttachmentCells = async (
  cells: ReadonlyArray<AttachmentCellToPresent>,
  signer: IAttachmentUrlSignerService
): Promise<Result<unknown[], DomainError>> =>
  safeTry(async function* () {
    const itemsByCell = cells.map(({ value }) => normalizeAttachmentCellValue(value));
    const requests = new Map<string, AttachmentSignRequest>();
    for (const item of itemsByCell.flat()) {
      // a token's typed item wins: the signer gives images their thumbnail fallback by mimetype
      if (!item?.token || !item.path || requests.get(item.token)?.mimetype) continue;
      // the mimetype only sets the response Content-Type, so an item without one is still signed
      const { token, path, name } = item;
      const mimetype = typeof item.mimetype === 'string' ? item.mimetype : '';
      requests.set(token, { token, path, mimetype, name });
    }
    const signed: ReadonlyMap<string, AttachmentSignedUrls> = requests.size
      ? yield* await signer.signItems([...requests.values()])
      : new Map();

    const presented: Array<ReadonlyArray<AttachmentCellItem> | null> = itemsByCell.map(
      (items) => items?.map((item) => withSignedUrls(item, signed)) ?? null
    );
    const linkable = cells.flatMap(({ publicAt }, index) => {
      const items = presented[index];
      return publicAt && items?.length ? [{ index, location: publicAt, items }] : [];
    });
    const linked = await applyAttachmentPublicLinks(linkable, signer, signed);
    if (linked.isOk()) {
      linkable.forEach(({ index }, i) => {
        presented[index] = linked.value[i]!;
      });
    }
    return ok(cells.map(({ value }, index) => presented[index] ?? value));
  });
