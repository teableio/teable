import { describe, expect, it } from 'vitest';
import { getShareLinkProblem, isShareLinkReady } from './share-link';

const baseId = 'appAAAAAAAAAAAAAA';
const shareId = 'shrBBBBBBBBBBBBBB';

describe('getShareLinkProblem', () => {
  it.each([
    `https://airtable.com/${baseId}/${shareId}`,
    `  https://airtable.com/${baseId}/${shareId}  `,
    `https://airtable.com/${baseId}/${shareId}/tblCCCCCCCCCCCCCC?blocks=hide`,
    `https://airtable.com/${shareId}`,
    shareId,
  ])('accepts %s', (link) => {
    expect(getShareLinkProblem(link, baseId)).toBeUndefined();
  });

  it.each([
    `https://airtable.com/${baseId}/tblCCCCCCCCCCCCCC/viwDDDDDDDDDDDDDD?blocks=hide`,
    `https://airtable.com/${baseId}/pagEEEEEEEEEEEEEE`,
    `https://airtable.com/${baseId}/tblCCCCCCCCCCCCCC/viwDDDDDDDDDDDDDD?next=/${shareId}`,
    `https://airtable.com/${baseId}/shrB-xxx`,
    `https://airtable.com/${baseId}`,
    'my base',
  ])('rejects %s, which is not a shared-base link', (link) => {
    expect(getShareLinkProblem(link, baseId)).toBe('notSharedBase');
  });

  it('rejects the shared link of another base', () => {
    expect(getShareLinkProblem(`https://airtable.com/appZZZZZZZZZZZZZZ/${shareId}`, baseId)).toBe(
      'mismatch'
    );
  });

  it('reports nothing before a link is entered or a base is chosen', () => {
    expect(getShareLinkProblem('  ', baseId)).toBeUndefined();
    expect(getShareLinkProblem(`https://airtable.com/${baseId}/${shareId}`, '')).toBeUndefined();
  });
});

describe('isShareLinkReady', () => {
  it('ignores the link while view settings are not imported', () => {
    expect(isShareLinkReady(false, 'my base', baseId)).toBe(true);
  });

  it('needs a usable link once they are', () => {
    expect(isShareLinkReady(true, '', baseId)).toBe(false);
    expect(isShareLinkReady(true, `https://airtable.com/${baseId}`, baseId)).toBe(false);
    expect(isShareLinkReady(true, `https://airtable.com/${baseId}/${shareId}`, baseId)).toBe(true);
  });
});
