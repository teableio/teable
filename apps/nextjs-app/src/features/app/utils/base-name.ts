import type { TFunction } from 'next-i18next';

/**
 * A base whose `name` is null has never been named by anyone. The column is nullable so the
 * AI may pick a name from the first conversation; until then every surface shows this
 * localized placeholder instead of an empty string.
 */
type UntitledBaseT = (key: 'common:untitledBase') => string;

export const getBaseDisplayName = (
  name: string | null | undefined,
  t: TFunction | UntitledBaseT
): string =>
  // Calling the union directly makes TypeScript merge it with i18next 26's TFunction overloads,
  // which recurses too deep; both members return the translated string for this key.
  name?.trim() || (t as UntitledBaseT)('common:untitledBase');
