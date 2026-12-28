// @vitest-environment jsdom
import enCommon from '@teable/common-i18n/src/locales/en/common.json';
import enSdk from '@teable/common-i18n/src/locales/en/sdk.json';
import zhCommon from '@teable/common-i18n/src/locales/zh/common.json';
import zhSdk from '@teable/common-i18n/src/locales/zh/sdk.json';
import { createInstance } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';
import { splitDownloadLinks } from '../notification-downloads';
import { getShowMessage } from './get-show-message';

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    defaultNS: 'common',
    resources: { en: { common: enCommon, sdk: enSdk }, zh: { common: zhCommon, sdk: zhSdk } },
    interpolation: { escapeValue: false },
  });
});

describe('failed export notifications', () => {
  const query = '"A & B <b>sales</b>" (r2)';
  const notification = (errorI18n?: unknown) => ({
    message: 'Original notification',
    messageI18n: JSON.stringify({
      i18nKey: 'email.templates.notify.exportBase.failed.message',
      context: { baseName: 'Sales', errorMessage: 'Original diagnostic', errorI18n },
    }),
  });

  it('renders the saved diagnostic in the current language and leaves the query name as text', () => {
    const saved = notification([
      { i18nKey: 'httpErrors.base.queryTransfer.blockedMissingField', context: { query } },
    ]);
    const el = document.createElement('div');
    el.innerHTML = getShowMessage(saved, i18n.getFixedT('zh'));
    expect(el.childElementCount).toBe(0);
    expect(el.textContent).toBe(
      `❌ Sales 导出失败：共享查询 ${query} 引用的字段不存在。请修复查询后重试。`
    );
    el.innerHTML = getShowMessage(saved, i18n.getFixedT('en'));
    expect(el.textContent).toContain(`Shared query ${query} references a missing field.`);
  });

  it('retains the original error for old notifications', () => {
    expect(getShowMessage(notification(), i18n.getFixedT('zh'))).toContain('Original diagnostic');
  });
});

describe('saved successful exports', () => {
  const name = 'Sales.tea';
  const previewUrl = '/download/sales';
  const query = '"Sales <a href="/other">A & B</a>" (r2)';
  const saved = (warningI18n?: unknown) => ({
    message: 'Export succeeded',
    messageI18n: JSON.stringify({
      i18nKey: 'email.templates.notify.exportBase.success.message',
      context: {
        name,
        previewUrl,
        baseName: 'Sales',
        warning: 'Skipped <b>legacy</b>',
        warningI18n,
      },
    }),
  });

  it('retranslates a saved warning while keeping only the original file download', () => {
    const item = saved([
      { i18nKey: 'httpErrors.base.queryTransfer.skippedMissingField', context: { query } },
    ]);
    for (const [language, expected] of [
      ['zh', `已跳过共享查询 ${query}`],
      ['en', `Skipped shared query ${query}`],
    ]) {
      const { html, downloads } = splitDownloadLinks(
        getShowMessage(item, i18n.getFixedT(language)),
        { isExport: true }
      );
      const el = document.createElement('div');
      el.innerHTML = html;
      expect(el.textContent).toContain(expected);
      expect(el.textContent).not.toContain('legacy');
      expect(downloads).toEqual([{ url: previewUrl, fileName: name, label: name }]);
    }
  });

  it('shows legacy and untranslated warnings as text', () => {
    for (const messages of [undefined, [{ i18nKey: 'httpErrors.base.queryTransfer.unknown' }]]) {
      const html = getShowMessage(saved(messages), i18n.getFixedT('zh'));
      expect(html).toContain('Skipped &lt;b&gt;legacy&lt;/b&gt;');
    }
  });
});
