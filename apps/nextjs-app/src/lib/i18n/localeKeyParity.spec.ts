import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findLocaleKeyGaps, findLocalePlaceholderGaps } from './localeKeyParity';

const commonLocalesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../packages/common-i18n/src/locales'
);

const writeLocales = (files: Record<string, Record<string, unknown>>) => {
  const dir = mkdtempSync(join(tmpdir(), 'locale-parity-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), JSON.stringify(content));
  }
  return dir;
};

describe('common-i18n locales', () => {
  it('ship every en key in every locale, with no keys en does not have', () => {
    expect(findLocaleKeyGaps(commonLocalesDir)).toEqual([]);
  });

  it('use the same placeholders as en', () => {
    expect(
      findLocalePlaceholderGaps(commonLocalesDir, {
        'common.json:email.templates.notify.task.ai.failed.message': { recordId: [] },
        'sdk.json:filter.displayLabel_other': { totalCount: ['fieldName', 'count'] },
      })
    ).toEqual([]);
  });

  // The set of placeholders does not tell which of the two addresses the last one is.
  it.each(readdirSync(commonLocalesDir))(
    'recommend the address in use as PUBLIC_ORIGIN, not the configured one (%s)',
    (locale) => {
      const common = JSON.parse(
        readFileSync(join(commonLocalesDir, locale, 'common.json'), 'utf8')
      );
      const { description } = common.admin.configuration.list.publicOrigin;
      expect(description.match(/\{\{\w+\}\}/g)).toEqual([
        '{{envPublicOrigin}}',
        '{{currentPublicOrigin}}',
        '{{currentPublicOrigin}}',
      ]);
    }
  );
});

describe('findLocaleKeyGaps', () => {
  it('reports missing, extra and empty keys per locale and namespace', () => {
    const dir = writeLocales({
      'en/a.json': { title: 'Title', nested: { save: 'Save' }, blank: '' },
      'fr/a.json': { title: '', nested: {}, blank: '', stale: 'Old' },
    });
    expect(findLocaleKeyGaps(dir)).toEqual([
      {
        locale: 'fr',
        file: 'a.json',
        missing: ['nested.save'],
        extra: ['stale'],
        empty: ['title'],
      },
    ]);
  });

  it('reports a namespace file the locale does not ship at all', () => {
    const dir = writeLocales({
      'en/a.json': { x: 'X' },
      'en/b.json': { y: 'Y' },
      'de/a.json': { x: 'X' },
    });
    expect(findLocaleKeyGaps(dir)).toEqual([
      { locale: 'de', file: 'b.json', missing: ['y'], extra: [], empty: [] },
    ]);
  });

  it('checks plural families against the target locale categories', () => {
    const dir = writeLocales({
      'en/a.json': { row_one: '{{count}} row', row_other: '{{count}} rows' },
      'ru/a.json': { row_one: '1', row_few: '2', row_other: '5' },
      'ja/a.json': { row: '{{count}} 行' },
      'fr/a.json': { row_one: '1', row_many: 'm', row_other: 'o' },
    });
    expect(findLocaleKeyGaps(dir)).toEqual([
      { locale: 'ru', file: 'a.json', missing: ['row_many'], extra: [], empty: [] },
    ]);
  });

  it('accepts plural forms in place of an en message that has no plural suffix', () => {
    const dir = writeLocales({
      'en/a.json': { moved: '{{count}} node(s) moved' },
      'de/a.json': { moved_one: '{{count}} Knoten', moved_other: '{{count}} Knoten' },
      'ru/a.json': { moved_one: '1', moved_other: '5' },
    });
    expect(findLocaleKeyGaps(dir)).toEqual([
      { locale: 'ru', file: 'a.json', missing: ['moved'], extra: [], empty: [] },
    ]);
  });

  it('keeps a bare key that en ships next to its plural family', () => {
    const dir = writeLocales({
      'en/a.json': { count: 'Count', count_one: 'one', count_other: 'many' },
      'de/a.json': { count_one: 'eins', count_other: 'viele' },
    });
    expect(findLocaleKeyGaps(dir)).toEqual([
      { locale: 'de', file: 'a.json', missing: ['count'], extra: [], empty: [] },
    ]);
  });
});

describe('findLocalePlaceholderGaps', () => {
  it('reports renamed, dropped and replaced placeholders', () => {
    const dir = writeLocales({
      'en/a.json': {
        locked: 'Try again in {{minutes}} minutes',
        origin: 'Set it to <b>{{origin}}</b>',
        insert: 'Insert <input /> record above',
      },
      'de/a.json': {
        locked: 'In {{Minuten}} Minuten erneut versuchen',
        origin: 'Auf <b>https://example.com</b> setzen',
        insert: 'Datensatz oberhalb einfügen',
      },
    });
    expect(findLocalePlaceholderGaps(dir)).toEqual([
      { locale: 'de', file: 'a.json', key: 'locked', missing: ['minutes'], unknown: ['Minuten'] },
      { locale: 'de', file: 'a.json', key: 'origin', missing: ['origin'], unknown: [] },
      { locale: 'de', file: 'a.json', key: 'insert', missing: ['<input>'], unknown: [] },
    ]);
  });

  it('compares a plural form with its own en form, then with the general one', () => {
    const dir = writeLocales({
      'en/a.json': { field_one: '{{name}}', field_other: 'fields({{length}})' },
      'ru/a.json': {
        field_one: '{{name}}',
        field_few: 'поля ({{length}})',
        field_many: 'полей',
        field_other: 'поля ({{length}})',
      },
    });
    expect(findLocalePlaceholderGaps(dir)).toEqual([
      { locale: 'ru', file: 'a.json', key: 'field_many', missing: ['length'], unknown: [] },
    ]);
  });

  it('lets a form for a fixed number spell the number out, and nothing else', () => {
    const dir = writeLocales({
      'en/a.json': {
        row_one: '{{count}} row in {{table}}',
        row_other: '{{count}} rows in {{table}}',
      },
      'ar/a.json': { row_one: 'صف واحد في {{table}}', row_two: 'صفان' },
    });
    expect(findLocalePlaceholderGaps(dir)).toEqual([
      { locale: 'ar', file: 'a.json', key: 'row_two', missing: ['table'], unknown: [] },
    ]);
  });

  it('compares components given by position', () => {
    const dir = writeLocales({
      'en/a.json': { by: 'Powered by <0></0>', field: 'Create a <0/> field' },
      'de/a.json': { by: 'Bereitgestellt von', field: '<0 /> Feld erstellen' },
    });
    expect(findLocalePlaceholderGaps(dir)).toEqual([
      { locale: 'de', file: 'a.json', key: 'by', missing: ['<0>'], unknown: [] },
    ]);
  });

  it('leaves line breaks to the translation', () => {
    const dir = writeLocales({
      'en/a.json': { tip: 'First.<br></br>Second.' },
      'fr/a.json': { tip: 'Les deux.' },
    });
    expect(findLocalePlaceholderGaps(dir)).toEqual([]);
  });

  it('accepts a value the code also passes, in place of the en values listed with it', () => {
    const dir = writeLocales({
      'en/a.json': { filter: '{{name}} and {{count}} more' },
      'zh/a.json': { filter: '筛选({{totalCount}})' },
    });
    const gapsWith = (passed: Record<string, string[]>) =>
      findLocalePlaceholderGaps(dir, { 'a.json:filter': passed }).map(({ missing, unknown }) => ({
        missing,
        unknown,
      }));
    expect(gapsWith({ totalCount: ['name', 'count'] })).toEqual([]);
    expect(gapsWith({ totalCount: ['count'] })).toEqual([{ missing: ['name'], unknown: [] }]);
    expect(gapsWith({ total: ['name', 'count'] })).toEqual([
      { missing: ['name', 'count'], unknown: ['totalCount'] },
    ]);
  });
});
