import { describe, expect, it } from 'vitest';
import { isBackendOnlyObjectKey, isReferableObjectKey } from './backend-only';

describe('isBackendOnlyObjectKey', () => {
  it.each([
    'record-history/v1/tblVictim/_stats.json',
    'record-history/v1/tblVictim/202611/01-p0-recA.ndjson.zst',
    'record-removal/v1/tblVictim/delete/_stats.json',
    'workflow-run/2026/part.ndjson.zst',
    'audit-log/2026/part.ndjson.zst',
    'artifact/art1/index.html',
    'record-history',
    '/record-history/v1/tblVictim/_stats.json',
    './record-history/v1/tblVictim/_stats.json',
    '../record-history/v1/tblVictim/_stats.json',
    'table/../record-history/v1/tblVictim/_stats.json',
    'table//x/../../record-history/v1/tblVictim/_stats.json',
    'table\\..\\record-history\\v1\\tblVictim\\_stats.json',
  ])('is true for %s', (key) => {
    expect(isBackendOnlyObjectKey(key)).toBe(true);
  });

  it.each([
    'table/tok123',
    'table/tok123_lg.webp',
    'table/record-history/v1/tblVictim/_stats.json',
    'comment/tok123',
    'export-base/tok123',
    // not a backend-only type, and only shares a prefix with one
    'artifact-thumbnail/art1.webp',
    'record-history-notes/tok123',
    '',
  ])('is false for %s', (key) => {
    expect(isBackendOnlyObjectKey(key)).toBe(false);
  });
});

describe('isReferableObjectKey', () => {
  it.each([
    'app/appVictim_v3_project',
    'chat-file/../app/appVictim_v3_project',
    'artifact-thumbnail/artVictim/v2.webp',
    'record-history/v1/tblVictim/_stats.json',
    'export-base/tok123',
    'feedback/tok123',
    'profiles/usrVictim/skills.zip',
    'sandbox-sessions/chtVictim.json',
    'user-data-export/usrVictim.zip',
    'application/tok123',
    // only shares a prefix with a folder that is open
    'chat-files/tok123',
    // local storage joins the bucket and the path, so these come back into the bucket
    '../private/app/appVictim_v3_project',
    '../private/artifact-thumbnail/artVictim/v2.webp',
    '../private/chat-file/tok123',
    'chat-file/../../private/app/appVictim_v3_project',
    'chat-file/%2e%2e/app/appVictim_v3_project',
    'chat-file/%252e%252e%252fapp/appVictim_v3_project',
    'chat-file\\..\\app\\appVictim_v3_project',
    '/app/appVictim_v3_project',
    '/chat-file/tok123',
    './chat-file/tok123',
    'chat-file//tok123',
    'chat-file/tok123?x=1',
    'chat-file/tok123\0',
    'chat-file/',
    'chat-file',
    '/',
    '',
    undefined,
    null,
    7,
  ])('is false for %s', (key) => {
    expect(isReferableObjectKey(key)).toBe(false);
  });

  it.each([
    'chat-file/tok123',
    'table/tok123',
    'automation/tok123',
    'comment/tok123',
    'import/tok123',
    'chat-file/app/tok123',
    'automation/2026/tok123.html',
  ])('is true for %s', (key) => {
    expect(isReferableObjectKey(key)).toBe(true);
  });
});
