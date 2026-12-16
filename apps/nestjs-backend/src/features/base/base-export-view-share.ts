import type { IShareViewMeta } from '@teable/core';
import { omit } from 'lodash';

/**
 * The share settings (`view.share_meta`) of a view as an exported file and a copy of its base carry
 * them. The password stays behind, as does the share link next to it: they open the source's view
 * to whoever gets the file or the copy, and neither has its share turned on.
 */
export const exportViewShareMeta = (
  shareMeta: string | null | undefined
): Omit<IShareViewMeta, 'password'> | null => {
  const parsed = shareMeta ? (JSON.parse(shareMeta) as IShareViewMeta | null) : null;
  return parsed && omit(parsed, 'password');
};
