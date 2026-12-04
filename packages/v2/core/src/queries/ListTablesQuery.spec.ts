import { describe, expect, it } from 'vitest';

import { BaseId } from '../domain/base/BaseId';
import { ListTablesQuery } from './ListTablesQuery';

describe('ListTablesQuery', () => {
  it('creates query with default sort and no pagination', () => {
    const baseIdResult = BaseId.generate();
    baseIdResult._unsafeUnwrap();

    const queryResult = ListTablesQuery.create({ baseId: baseIdResult._unsafeUnwrap().toString() });
    queryResult._unsafeUnwrap();

    const query = queryResult._unsafeUnwrap();
    const [field] = query.sort.fields();
    expect(field.key.toString()).toBe('createdTime');
    expect(field.direction.toString()).toBe('desc');
    expect(query.pagination).toBeUndefined();
  });

  it('builds sort and pagination when provided', () => {
    const baseIdResult = BaseId.generate();
    baseIdResult._unsafeUnwrap();

    const queryResult = ListTablesQuery.create({
      baseId: baseIdResult._unsafeUnwrap().toString(),
      sortBy: 'id',
      sortDirection: 'desc',
      limit: 10,
      offset: 5,
    });
    queryResult._unsafeUnwrap();

    const query = queryResult._unsafeUnwrap();
    const [field] = query.sort.fields();
    expect(field.key.toString()).toBe('id');
    expect(field.direction.toString()).toBe('desc');
    expect(query.pagination?.limit().toNumber()).toBe(10);
    expect(query.pagination?.offset().toNumber()).toBe(5);
  });

  it('accepts name search query', () => {
    const baseIdResult = BaseId.generate();
    baseIdResult._unsafeUnwrap();

    const queryResult = ListTablesQuery.create({
      baseId: baseIdResult._unsafeUnwrap().toString(),
      q: '  Alpha  ',
    });
    queryResult._unsafeUnwrap();

    expect(queryResult._unsafeUnwrap().nameQuery?.toString()).toBe('Alpha');
  });

  it('parses tableIds from arrays, comma-separated strings, and empty values while validating IDs', () => {
    const baseId = BaseId.generate()._unsafeUnwrap().toString();
    const tblA = `tbl${'a'.repeat(16)}`;
    const tblB = `tbl${'b'.repeat(16)}`;

    const fromArray = ListTablesQuery.create({
      baseId,
      tableIds: [tblA, ` ${tblB} `],
    })._unsafeUnwrap();
    expect(fromArray.tableIds?.map((id) => id.toString())).toEqual([tblA, tblB]);

    const fromCsv = ListTablesQuery.create({
      baseId,
      tableIds: `${tblA}, ${tblB}`,
    })._unsafeUnwrap();
    expect(fromCsv.tableIds?.map((id) => id.toString())).toEqual([tblA, tblB]);

    const fromEmpty = ListTablesQuery.create({ baseId, tableIds: [] })._unsafeUnwrap();
    expect(fromEmpty.tableIds).toEqual([]);

    const omitted = ListTablesQuery.create({ baseId })._unsafeUnwrap();
    expect(omitted.tableIds).toBeUndefined();

    const invalid = ListTablesQuery.create({ baseId, tableIds: 'not_a_table_id' });
    expect(invalid.isErr()).toBe(true);
  });
});
