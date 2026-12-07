import { BASE_RUNTIME_NEXT } from '@teable/openapi';
import type { TFunction } from 'next-i18next';

/**
 * A base whose `name` is null has never been named by anyone. The column is nullable so the
 * AI may pick a name from the first conversation; until then every surface shows a localized
 * placeholder instead of an empty string: "Untitled project", or "Untitled app" for a
 * teable-next project, which is an app, as teable-next's builder calls it.
 */
type UntitledBaseT = (key: 'common:untitledBase' | 'common:untitledApp') => string;

/** What a base nobody has named is called, by where it runs (`base.runtime`). */
export const getUntitledBaseName = (t: TFunction | UntitledBaseT, runtime?: string): string =>
  // Calling the union directly makes TypeScript merge it with i18next 26's TFunction overloads,
  // which recurses too deep; both members return the translated string for these keys.
  (t as UntitledBaseT)(
    runtime === BASE_RUNTIME_NEXT ? 'common:untitledApp' : 'common:untitledBase'
  );

/**
 * A base's name, or what it is called until someone names it. Pass the base's `runtime` wherever
 * it may be a teable-next project, as any base of a project list may: without it, such a project
 * reads as an untitled project.
 */
export const getBaseDisplayName = (
  name: string | null | undefined,
  t: TFunction | UntitledBaseT,
  runtime?: string
): string => name?.trim() || getUntitledBaseName(t, runtime);
