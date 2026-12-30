import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { ActorId } from '../../domain/shared/ActorId';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldName } from '../../domain/table/fields/FieldName';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { LinkFieldConfig } from '../../domain/table/fields/types/LinkFieldConfig';
import type { RecordByIdsSpec } from '../../domain/table/records/specs/RecordByIdsSpec';
import type { Table } from '../../domain/table/Table';
import { startOperationAttribution, type IExecutionContext } from '../../ports/ExecutionContext';
import type { ITableRecordQueryRepository } from '../../ports/TableRecordQueryRepository';
import type { ITableRepository } from '../../ports/TableRepository';
import { createStoredLinkFilter } from './storedLinkValues';

const context: IExecutionContext = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
};

const linkField = (relationship: string) =>
  LinkField.create({
    id: FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap(),
    name: FieldName.create('Link')._unsafeUnwrap(),
    config: LinkFieldConfig.create({
      relationship,
      foreignTableId: `tbl${'f'.repeat(16)}`,
      lookupFieldId: `fld${'f'.repeat(16)}`,
      isOneWay: true,
    })._unsafeUnwrap(),
  })._unsafeUnwrap();

/** A foreign table that has every record it is asked for. */
const ports = {
  tables: { findOne: async () => ok({} as Table) } as unknown as ITableRepository,
  records: {
    find: async (_context: unknown, _table: unknown, spec: RecordByIdsSpec) =>
      ok({ records: spec.recordIds().map((id) => ({ id: id.toString() })) }),
  } as unknown as ITableRecordQueryRepository,
};

const a = { id: `rec${'a'.repeat(16)}`, title: 'a' };
const b = { id: `rec${'b'.repeat(16)}`, title: 'b' };

describe('createStoredLinkFilter', () => {
  it.each([
    // Only one record can link to another: the first one that does keeps it.
    ['oneOne', [a], [a, b], [null, b]],
    ['oneMany', [[a, a]], [[a, b], [b]], [[b], null]],
    // Any number of records can.
    ['manyOne', [a], [a, b], [a, b]],
    ['manyMany', [[a, a]], [[a, b], [b]], [[a, b], [b]]],
  ])('writes a %s column in batches', async (relationship, first, second, written) => {
    const filter = createStoredLinkFilter(ports, linkField(relationship))!;
    expect((await filter(context, first))._unsafeUnwrap()).toEqual([
      Array.isArray(first[0]) ? [a] : a,
    ]);
    expect((await filter(context, second))._unsafeUnwrap()).toEqual(written);
  });
});
