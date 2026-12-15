import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const SOURCE_LOCALE = 'en';

type IMessages = Map<string, unknown>;

export interface ILocaleKeyGap {
  locale: string;
  file: string;
  /** en keys the locale does not ship (plural families list each missing category). */
  missing: string[];
  /** Keys the locale ships that have no en counterpart. */
  extra: string[];
  /** Keys whose en copy is non-empty but the locale ships an empty string or a non-string. */
  empty: string[];
}

const flatten = (value: unknown, prefix = '', out: IMessages = new Map()) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      flatten(nested, prefix ? `${prefix}.${key}` : key, out);
    }
  } else if (prefix) {
    out.set(prefix, value);
  }
  return out;
};

const readMessages = (path: string): IMessages =>
  existsSync(path) ? flatten(JSON.parse(readFileSync(path, 'utf8'))) : new Map();

const listJsonFiles = (dir: string) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();

const listLocales = (localesDir: string) =>
  readdirSync(localesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== SOURCE_LOCALE)
    .map((entry) => entry.name)
    .sort();

const findMissing = (source: IMessages, target: IMessages, categories: string[]) => {
  const pluralFamilies = new Set(
    [...source.keys()]
      .filter((key) => PLURAL_SUFFIX.test(key))
      .map((key) => key.replace(PLURAL_SUFFIX, ''))
  );
  const missingForms = (family: string) =>
    categories.map((category) => `${family}_${category}`).filter((key) => !target.has(key));

  const missingMessages = [...source.keys()].filter(
    (key) =>
      !PLURAL_SUFFIX.test(key) &&
      !target.has(key) &&
      // en sometimes ships one "{{count}} row(s)" message where a locale ships real plural
      // forms; i18next tries the suffixed keys first, so either shape counts as present —
      // unless en ships both shapes, where the bare key serves calls without a count.
      (pluralFamilies.has(key) || missingForms(key).length > 0)
  );
  const missingPluralForms = [...pluralFamilies].flatMap((family) =>
    // A single-category language (zh, ja) may ship one unsuffixed message for the family.
    categories.length === 1 && target.has(family) ? [] : missingForms(family)
  );
  return [...missingMessages, ...missingPluralForms].sort();
};

const findExtra = (source: IMessages, target: IMessages) => {
  // Every en message name with its plural suffix stripped: a locale may ship any plural
  // form, or a bare key, for a name en has in either shape.
  const sourceNames = new Set([...source.keys()].map((key) => key.replace(PLURAL_SUFFIX, '')));
  return [...target.keys()]
    .filter((key) => !source.has(key) && !sourceNames.has(key.replace(PLURAL_SUFFIX, '')))
    .sort();
};

const findEmpty = (source: IMessages, target: IMessages) =>
  [...target.entries()]
    .filter(([key, value]) => {
      const sourceValue = source.get(key);
      if (sourceValue === undefined) return false;
      if (typeof value !== 'string') return true;
      return value.trim() === '' && String(sourceValue).trim() !== '';
    })
    .map(([key]) => key);

/**
 * Compares every locale under `localesDir` (one folder per locale, one JSON file per
 * namespace) against en. Plural families are checked against the target locale's own
 * CLDR categories — ru needs `_few`/`_many`, ja only `_other` — because i18next picks
 * the suffix with the target locale's rules and falls back to en when one is missing.
 */
export const findLocaleKeyGaps = (localesDir: string): ILocaleKeyGap[] => {
  const locales = listLocales(localesDir);
  const sourceFiles = listJsonFiles(join(localesDir, SOURCE_LOCALE));
  const gaps: ILocaleKeyGap[] = [];

  for (const locale of locales) {
    const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    const files = new Set([...sourceFiles, ...listJsonFiles(join(localesDir, locale))]);
    for (const file of files) {
      const source = readMessages(join(localesDir, SOURCE_LOCALE, file));
      const target = readMessages(join(localesDir, locale, file));
      const gap = {
        locale,
        file,
        missing: findMissing(source, target, categories),
        extra: findExtra(source, target),
        empty: findEmpty(source, target),
      };
      if (gap.missing.length || gap.extra.length || gap.empty.length) gaps.push(gap);
    }
  }
  return gaps;
};

export interface ILocalePlaceholderGap {
  locale: string;
  file: string;
  key: string;
  /** Values and components the en message uses and this one leaves out. */
  missing: string[];
  /** Placeholders the en message does not have; they reach the user as raw `{{name}}` text. */
  unknown: string[];
}

const VALUE_PLACEHOLDER = /\{\{([^{}]+)\}\}/g;
/** `<b>` and `<input />`, and by position `<0></0>` and `<0/>`. */
const COMPONENT_PLACEHOLDER = /<(\w[\w-]*)\s*\/?>/g;
/** "one record", "two records": a form for a fixed number may spell it out. */
const FIXED_NUMBER_FORM = /_(?:zero|one|two)$/;
/** `count`, which picks the form, and the names calls pass the same number under for display. */
const NUMBERS_SPELLED_OUT = ['count', 'formattedCount', 'length'];

/** `{{value}}` and `{{- value, format}}` are both `value`. */
const valuesOf = (text: string) =>
  new Set(
    [...text.matchAll(VALUE_PLACEHOLDER)].map(([, inner]) =>
      inner.split(',')[0].trim().replace(/^-\s*/, '')
    )
  );

/** Line breaks are left out: where a line ends is up to the translation. */
const componentsOf = (text: string) =>
  new Set(
    [...text.matchAll(COMPONENT_PLACEHOLDER)].map(([, name]) => name).filter((n) => n !== 'br')
  );

const without = (names: Set<string>, others: Set<string>) =>
  [...names].filter((name) => !others.has(name));

const findSourceText = (source: IMessages, key: string) => {
  const family = key.replace(PLURAL_SUFFIX, '');
  return [key, `${family}_other`, family]
    .map((candidate) => source.get(candidate))
    .find((value): value is string => typeof value === 'string');
};

const comparePlaceholders = (
  sourceText: string,
  text: string,
  options: { isFixedNumber: boolean; passed: Record<string, string[]> }
) => {
  const values = valuesOf(text);
  const replaced = Object.entries(options.passed).flatMap(([name, enValues]) =>
    values.has(name) ? enValues : []
  );
  const optional = new Set([...(options.isFixedNumber ? NUMBERS_SPELLED_OUT : []), ...replaced]);
  return {
    missing: [
      ...without(valuesOf(sourceText), values).filter((name) => !optional.has(name)),
      ...without(componentsOf(sourceText), componentsOf(text)).map((name) => `<${name}>`),
    ],
    unknown: without(values, valuesOf(sourceText)).filter((name) => !(name in options.passed)),
  };
};

/**
 * Compares the placeholders of every message with its en counterpart: `{{value}}` in both
 * directions, and `<component>` ones a locale left out. `passed` lists, per `file:key`, values
 * the code also passes although en does not show them, each with the en values a message using it
 * may leave out.
 */
export const findLocalePlaceholderGaps = (
  localesDir: string,
  passed: Record<string, Record<string, string[]>> = {}
): ILocalePlaceholderGap[] =>
  listJsonFiles(join(localesDir, SOURCE_LOCALE)).flatMap((file) => {
    const source = readMessages(join(localesDir, SOURCE_LOCALE, file));
    return listLocales(localesDir).flatMap((locale) =>
      [...readMessages(join(localesDir, locale, file))].flatMap(([key, text]) => {
        const sourceText = findSourceText(source, key);
        if (sourceText === undefined || typeof text !== 'string') return [];
        const gap = comparePlaceholders(sourceText, text, {
          isFixedNumber: FIXED_NUMBER_FORM.test(key),
          passed: passed[`${file}:${key}`] ?? {},
        });
        return gap.missing.length || gap.unknown.length ? [{ locale, file, key, ...gap }] : [];
      })
    );
  });
