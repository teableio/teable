import { describe, expect, it } from 'vitest';

import { BaseId } from '../../base/BaseId';
import { Table } from '../Table';
import { TableId } from '../TableId';
import { TableName } from '../TableName';
import { FieldId } from './FieldId';
import { FieldName } from './FieldName';
import { findOtherEndOfLink, shareStorageOfReciprocalLinks } from './reciprocalLinks';
import type { LinkField } from './types/LinkField';
import { LinkFieldConfig, type LinkFieldConfigValue } from './types/LinkFieldConfig';

const id = (prefix: string, seed: string) => `${prefix}${seed.repeat(16)}`;
const baseId = id('bse', 'z');
const [tableA, tableB, tableC] = ['a', 'b', 'c'].map((seed) => id('tbl', seed)) as [
  string,
  string,
  string,
];
const [first, second] = [id('fld', '1'), id('fld', '2')];

type Link = { id: string } & Pick<LinkFieldConfigValue, 'relationship' | 'foreignTableId'> &
  Partial<LinkFieldConfigValue>;

const table = (tableId: string, ...links: Link[]) => {
  const builder = Table.builder()
    .withId(TableId.create(tableId)._unsafeUnwrap())
    .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
    .withName(TableName.create(`Table ${tableId}`)._unsafeUnwrap());
  builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
  for (const { id: linkId, ...config } of links) {
    builder
      .field()
      .link()
      .withId(FieldId.create(linkId)._unsafeUnwrap())
      .withName(FieldName.create(linkId)._unsafeUnwrap())
      .withConfig(
        LinkFieldConfig.create({
          lookupFieldId: id('fld', 'p'),
          isOneWay: false,
          ...config,
        })._unsafeUnwrap()
      )
      .done();
  }
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const link = (tables: Table[], linkId: string) =>
  tables
    .flatMap((candidate) => candidate.getFields())
    .find((field) => field.id().toString() === linkId) as LinkField;

const storage = (tables: Table[], linkId: string) => {
  const field = link(tables, linkId);
  return {
    host: field.fkHostTableNameString()._unsafeUnwrap(),
    self: field.selfKeyNameString()._unsafeUnwrap(),
    foreign: field.foreignKeyNameString()._unsafeUnwrap(),
  };
};

const pair = (relationship: Link['relationship'], secondLink: Partial<Link> = {}) => [
  table(tableA, { id: first, relationship, foreignTableId: tableB, symmetricFieldId: second }),
  table(tableB, {
    id: second,
    relationship,
    foreignTableId: tableA,
    symmetricFieldId: first,
    ...secondLink,
  }),
];

describe('shareStorageOfReciprocalLinks', () => {
  it('gives a many-to-many pair one junction with the keys swapped', () => {
    const tables = pair('manyMany');
    expect(storage(tables, second).host).not.toBe(storage(tables, first).host);

    shareStorageOfReciprocalLinks(tables)._unsafeUnwrap();

    const host = `${baseId}.junction_${first}_${second}`;
    expect(storage(tables, first)).toEqual({
      host,
      self: `__fk_${second}`,
      foreign: `__fk_${first}`,
    });
    expect(storage(tables, second)).toEqual({
      host,
      self: `__fk_${first}`,
      foreign: `__fk_${second}`,
    });
  });

  it.each([
    { keeper: first, host: tableA },
    { keeper: second, host: tableB },
  ])('puts the key column of a one-to-one pair on the end that keeps it ($host)', (expected) => {
    const tables = pair('oneOne');
    const other = expected.keeper === first ? second : first;

    shareStorageOfReciprocalLinks(
      tables,
      (field) => field.id().toString() === expected.keeper
    )._unsafeUnwrap();

    const host = `${baseId}.${expected.host}`;
    const column = `__fk_${expected.keeper}`;
    expect(storage(tables, expected.keeper)).toEqual({ host, self: '__id', foreign: column });
    expect(storage(tables, other)).toEqual({ host, self: column, foreign: '__id' });
  });

  it('pairs two fields of one table', () => {
    const tables = [
      table(
        tableA,
        {
          id: first,
          relationship: 'manyMany',
          foreignTableId: tableA,
          symmetricFieldId: second,
        },
        { id: second, relationship: 'manyMany', foreignTableId: tableA, symmetricFieldId: first }
      ),
    ];

    shareStorageOfReciprocalLinks(tables)._unsafeUnwrap();

    expect(storage(tables, second).host).toBe(storage(tables, first).host);
  });

  it('finds the ends of a one-to-many link already on one key column', () => {
    const tables = [
      table(tableA, {
        id: first,
        relationship: 'oneMany',
        foreignTableId: tableB,
        symmetricFieldId: second,
      }),
      table(tableB, {
        id: second,
        relationship: 'manyOne',
        foreignTableId: tableA,
        symmetricFieldId: first,
      }),
    ];

    shareStorageOfReciprocalLinks(tables)._unsafeUnwrap();

    const host = `${baseId}.${tableB}`;
    expect(storage(tables, first)).toEqual({ host, self: `__fk_${second}`, foreign: '__id' });
    expect(storage(tables, second)).toEqual({ host, self: '__id', foreign: `__fk_${second}` });
  });

  it.each<[string, Partial<Link>]>([
    ['links another table', { foreignTableId: tableC }],
    ['names another field', { symmetricFieldId: id('fld', '3') }],
    ['has another relationship', { relationship: 'oneOne' }],
    ['is one-way', { isOneWay: true }],
  ])('leaves a field alone when the one it names %s', (_, secondLink) => {
    const tables = pair('manyMany', secondLink);
    const before = [storage(tables, first), storage(tables, second)];

    shareStorageOfReciprocalLinks(tables)._unsafeUnwrap();

    expect([storage(tables, first), storage(tables, second)]).toEqual(before);
    expect(findOtherEndOfLink(link(tables, first), tables[0]!.id(), tables[1]!)).toBeUndefined();
  });
});

describe('findOtherEndOfLink', () => {
  it('finds the field that names this one back', () => {
    const tables = pair('manyMany');
    const otherEnd = findOtherEndOfLink(link(tables, first), tables[0]!.id(), tables[1]!);
    expect(otherEnd?.id().toString()).toBe(second);
  });
});
