import { shareViewMetaSchema, type IShareViewMeta } from '@teable/core';
import { isEmpty, omit } from 'lodash';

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

const importedShareMetaSchema = shareViewMetaSchema.omit({ password: true });

/**
 * What an imported view stores of the share settings in the file. Files exported before the
 * password stayed behind still carry one, as plain text. A file can be edited, and settings in
 * another shape would keep the whole table from being read, so only what the schema knows is taken.
 */
export const importViewShareMeta = (shareMeta: unknown): string | null => {
  const { data } = importedShareMetaSchema.safeParse(shareMeta);
  return isEmpty(data) ? null : JSON.stringify(data);
};
