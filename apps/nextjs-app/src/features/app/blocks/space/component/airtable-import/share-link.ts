import { parseAirtableShareLink } from '@teable/openapi';

/** Why a share link cannot be used to read the selected Airtable base's view settings. */
export type IShareLinkProblem = 'notSharedBase' | 'mismatch';

/**
 * Catches the links that are surely wrong before the import starts: one copied
 * from the address bar (`/app…/tbl…/viw…`) carries no share id, and one of
 * another base carries that base's id. Whether the link is public, and shares
 * the whole base and not a single view, only the server can tell.
 */
export const getShareLinkProblem = (
  shareLink: string,
  selectedBaseId: string
): IShareLinkProblem | undefined => {
  if (!shareLink.trim()) return undefined;
  const parsed = parseAirtableShareLink(shareLink);
  if (!parsed) return 'notSharedBase';
  if (selectedBaseId && parsed.baseId && parsed.baseId !== selectedBaseId) return 'mismatch';
  return undefined;
};

/** Whether the view settings option is ready to import: it is off, or its link is usable. */
export const isShareLinkReady = (
  importViewConfig: boolean,
  shareLink: string,
  selectedBaseId: string
): boolean =>
  !importViewConfig || (!!shareLink.trim() && !getShareLinkProblem(shareLink, selectedBaseId));
