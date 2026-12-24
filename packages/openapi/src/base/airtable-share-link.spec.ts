import { describe, expect, it } from 'vitest';
import { parseAirtableShareLink } from './airtable-share-link';

const baseId = 'appAAAAAAAAAAAAAA';
const shareId = 'shrBBBBBBBBBBBBBB';
const viewPath = 'tblCCCCCCCCCCCCCC/viwDDDDDDDDDDDDDD';

describe('parseAirtableShareLink', () => {
  it.each([
    `https://airtable.com/${baseId}/${shareId}`,
    `  https://airtable.com/${baseId}/${shareId}/  `,
    `airtable.com/${baseId}/${shareId}`,
    `https://airtable.com/${baseId}/${shareId}/tblCCCCCCCCCCCCCC?blocks=hide`,
    `https://airtable.com/${baseId}/${shareId}#tblCCCCCCCCCCCCCC`,
  ])('reads both ids of %s', (link) => {
    expect(parseAirtableShareLink(link)).toEqual({ shareId, baseId });
  });

  it.each([shareId, `https://airtable.com/${shareId}`, `https://airtable.com/${shareId}?a=b`])(
    'reads the share id alone of %s',
    (link) => {
      expect(parseAirtableShareLink(link)).toEqual({ shareId });
    }
  );

  it('does not take "shr" inside the base id for the share id', () => {
    expect(parseAirtableShareLink(`https://airtable.com/appAAAshrBBBBBBBB/${shareId}`)).toEqual({
      shareId,
      baseId: 'appAAAshrBBBBBBBB',
    });
  });

  it.each([
    '',
    'my base',
    `https://airtable.com/${baseId}`,
    `https://airtable.com/${baseId}/${viewPath}?blocks=hide`,
    `https://airtable.com/${baseId}/pagEEEEEEEEEEEEEE`,
    `https://airtable.com/${baseId}/tblCCCCCCCCCCCCCC/viwDDDshrDDDDDDDD`,
    `https://airtable.com/${baseId}/${viewPath}?next=/${shareId}`,
    `https://airtable.com/${baseId}/${viewPath}#/${shareId}`,
    `https://airtable.com/${baseId}/shrB-xxx`,
  ])('finds no shared base in "%s"', (link) => {
    expect(parseAirtableShareLink(link)).toBeUndefined();
  });
});
