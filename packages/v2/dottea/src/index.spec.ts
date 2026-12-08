import { Buffer } from 'node:buffer';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DotTeaParser } from './index';

const packStructure = (structure: Record<string, unknown>): Uint8Array => {
  const name = Buffer.from('structure.json', 'utf-8');
  const data = Buffer.from(JSON.stringify(structure), 'utf-8');
  const crc = crc32(data);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(data.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(name.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const centralOffset = localHeader.length + name.length + data.length;
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(data.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(name.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42);

  const centralSize = centralHeader.length + name.length;
  const endOfCentral = Buffer.alloc(22);
  endOfCentral.writeUInt32LE(0x06054b50, 0);
  endOfCentral.writeUInt16LE(0, 4);
  endOfCentral.writeUInt16LE(0, 6);
  endOfCentral.writeUInt16LE(1, 8);
  endOfCentral.writeUInt16LE(1, 10);
  endOfCentral.writeUInt32LE(centralSize, 12);
  endOfCentral.writeUInt32LE(centralOffset, 16);
  endOfCentral.writeUInt16LE(0, 20);

  return new Uint8Array(
    Buffer.concat([localHeader, name, data, centralHeader, name, endOfCentral])
  );
};

describe('DotTeaParser.parseNormalizedStructure', () => {
  it('repairs a missing one-side symmetricFieldId pointer on legacy archives', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const hostsTableId = `tbl${'h'.repeat(16)}`;
    const targetsTableId = `tbl${'t'.repeat(16)}`;
    const hostLinkId = `fld${'1'.repeat(16)}`;
    const targetLinkId = `fld${'2'.repeat(16)}`;
    const hostTitleId = `fld${'3'.repeat(16)}`;
    const targetTitleId = `fld${'4'.repeat(16)}`;
    const junction = `${baseId}.junction_${hostLinkId}_${targetLinkId}`;

    const bytes = await packStructure({
      id: baseId,
      tables: [
        {
          id: hostsTableId,
          name: 'Hosts',
          fields: [
            { id: hostTitleId, name: 'Name', type: 'singleLineText', isPrimary: true },
            {
              id: hostLinkId,
              name: 'Related',
              type: 'link',
              options: {
                relationship: 'manyMany',
                foreignTableId: targetsTableId,
                lookupFieldId: targetTitleId,
                isOneWay: false,
                fkHostTableName: junction,
                selfKeyName: `__fk_${targetLinkId}`,
                foreignKeyName: `__fk_${hostLinkId}`,
              },
            },
          ],
        },
        {
          id: targetsTableId,
          name: 'Targets',
          fields: [
            { id: targetTitleId, name: 'Name', type: 'singleLineText', isPrimary: true },
            {
              id: targetLinkId,
              name: 'Hosts',
              type: 'link',
              options: {
                relationship: 'manyMany',
                foreignTableId: hostsTableId,
                lookupFieldId: hostTitleId,
                isOneWay: false,
                symmetricFieldId: hostLinkId,
                fkHostTableName: junction,
                selfKeyName: `__fk_${hostLinkId}`,
                foreignKeyName: `__fk_${targetLinkId}`,
              },
            },
          ],
        },
      ],
    });

    const parser = new DotTeaParser();
    const parsed = await parser.parseNormalizedStructure({ type: 'buffer', data: bytes });
    expect(parsed.isOk()).toBe(true);
    if (parsed.isErr()) throw new Error(parsed.error.message);

    const hostLink = parsed.value.tables[0]?.fields.find((field) => field.id === hostLinkId);
    expect(hostLink?.type).toBe('link');
    expect(hostLink?.options?.symmetricFieldId).toBe(targetLinkId);
  });

  it('preserves host and inverse FK direction for reciprocal two-way oneOne self-links', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'s'.repeat(16)}`;
    const titleId = `fld${'0'.repeat(16)}`;
    const forwardId = `fld${'z'.repeat(16)}`;
    const reverseId = `fld${'a'.repeat(16)}`;

    const bytes = await packStructure({
      id: baseId,
      tables: [
        {
          id: tableId,
          name: 'Self OneOne',
          fields: [
            { id: titleId, name: 'Name', type: 'singleLineText', isPrimary: true },
            {
              id: reverseId,
              name: 'Reverse',
              type: 'link',
              options: {
                relationship: 'oneOne',
                foreignTableId: tableId,
                lookupFieldId: titleId,
                isOneWay: false,
                symmetricFieldId: forwardId,
                fkHostTableName: `${baseId}.self_one_one`,
                selfKeyName: `__fk_${forwardId}`,
                foreignKeyName: '__id',
              },
            },
            {
              id: forwardId,
              name: 'Forward',
              type: 'link',
              options: {
                relationship: 'oneOne',
                foreignTableId: tableId,
                lookupFieldId: titleId,
                isOneWay: false,
                symmetricFieldId: reverseId,
                fkHostTableName: `${baseId}.self_one_one`,
                selfKeyName: '__id',
                foreignKeyName: `__fk_${forwardId}`,
              },
            },
          ],
        },
      ],
    });

    const parser = new DotTeaParser();
    const parsed = await parser.parseNormalizedStructure({ type: 'buffer', data: bytes });
    expect(parsed.isOk()).toBe(true);
    if (parsed.isErr()) throw new Error(parsed.error.message);

    const fields = parsed.value.tables[0]?.fields ?? [];
    const forward = fields.find((field) => field.id === forwardId);
    const reverse = fields.find((field) => field.id === reverseId);
    expect(forward?.options).toMatchObject({
      selfKeyName: '__id',
      foreignKeyName: `__fk_${forwardId}`,
      symmetricFieldId: reverseId,
    });
    expect(reverse?.options).toMatchObject({
      selfKeyName: `__fk_${forwardId}`,
      foreignKeyName: '__id',
      symmetricFieldId: forwardId,
    });
  });
});
