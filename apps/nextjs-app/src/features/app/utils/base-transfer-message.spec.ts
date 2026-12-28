import en from '@teable/common-i18n/src/locales/en/sdk.json';
import zh from '@teable/common-i18n/src/locales/zh/sdk.json';
import { createInstance } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';
import { translateTransferError, translateTransferMessages } from './base-transfer-message';

const i18n = createInstance();
const prefix = 'httpErrors.base.queryTransfer.';
const domainCode = 'base.library_transfer_invalid';

beforeAll(async () => {
  await i18n.init({
    lng: 'zh',
    fallbackLng: 'en',
    resources: { zh: { sdk: zh }, en: { sdk: en } },
  });
});

describe('shared query transfer messages', () => {
  it('formats each affected group on its own line and preserves literal names and legacy IDs', () => {
    const queries = '"A & B <Q> {{id}} $t(common.empty)" (r2), "汇总" (r3)';
    const tables = '"订单" (tblOrders)';
    const fields = 'fldAmount';
    const transferMessages = [
      { i18nKey: prefix + 'missingReferences' },
      { i18nKey: prefix + 'missingBoth', context: { queries, tables, fields } },
      {
        i18nKey: prefix + 'missingFields',
        context: { queries: '"客户" (r1)', fields: 'fldEmail' },
      },
    ];
    expect(translateTransferError({ domainCode, transferMessages }, i18n.getFixedT('zh'))).toBe(
      [
        zh.httpErrors.base.queryTransfer.missingReferences,
        `${queries} — 缺少数据表 ${tables} 和字段 ${fields}`,
        '"客户" (r1) — 缺少字段 fldEmail',
      ].join('\n')
    );
    expect(
      translateTransferError({ domainCode: 'other', transferMessages }, i18n.getFixedT('zh'))
    ).toBeUndefined();
  });

  it('uses the display language for saved warnings, including the truncation notice', () => {
    const warnings = [
      { i18nKey: prefix + 'skippedUnavailable' },
      { i18nKey: prefix + 'moreWarnings' },
    ];
    for (const [language, messages] of [
      ['zh', zh],
      ['en', en],
    ] as const) {
      const { skippedUnavailable, moreWarnings } = messages.httpErrors.base.queryTransfer;
      expect(translateTransferMessages(warnings, i18n.getFixedT(language))).toBe(
        [skippedUnavailable, moreWarnings].join('\n')
      );
    }
  });

  it.for([
    undefined,
    [],
    'old text',
    [{ i18nKey: 'common.empty' }],
    [{ i18nKey: prefix + 'missingReferences' }, { i18nKey: prefix + 'newerClientOnly' }],
    [{ i18nKey: prefix + 'missingFields', context: { queries: 'Query' } }],
    [{ i18nKey: prefix + 'blockedInvalid', context: { query: {}, detail: 'bad' } }],
  ])(
    'falls back to the entire original message for missing or unusable translations (%j)',
    (messages) => {
      expect(translateTransferMessages(messages, i18n.getFixedT('zh'))).toBeUndefined();
    }
  );
});
