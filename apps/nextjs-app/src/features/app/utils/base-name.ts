import type { TFunction } from 'next-i18next';

/**
 * A base whose `name` is null has never been named by anyone. The column is nullable so the
 * AI may pick a name from the first conversation; until then every surface shows a localized
 * placeholder instead of an empty string: "Untitled project", wherever the project runs.
 */
type UntitledBaseT = (key: 'common:untitledBase') => string;

/** What a base nobody has named is called. */
export const getUntitledBaseName = (t: TFunction | UntitledBaseT): string =>
  // Calling the union directly makes TypeScript merge it with i18next 26's TFunction overloads,
  // which recurses too deep; both members return the translated string for this key.
  (t as UntitledBaseT)('common:untitledBase');

/** A base's name, or what it is called until someone names it. */
export const getBaseDisplayName = (
  name: string | null | undefined,
  t: TFunction | UntitledBaseT
): string => name?.trim() || getUntitledBaseName(t);
