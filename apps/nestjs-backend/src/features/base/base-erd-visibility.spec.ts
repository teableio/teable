import { FieldType } from '@teable/core';
import type { IBaseErdEdge, IBaseErdTableNode } from '@teable/openapi';
import { describe, expect, it } from 'vitest';
import { limitUnreadableTables } from './base-erd-visibility';

type IErdField = IBaseErdTableNode['fields'][number];

const HOST = 'tblHost';
const PAYROLL = 'tblPayroll';
const LEDGER = 'tblLedger';

const field = (id: string, extra: Partial<IErdField> = {}): IErdField => ({
  id,
  name: id,
  type: FieldType.SingleLineText,
  ...extra,
});

const node = (id: string, fields: IErdField[]): IBaseErdTableNode => ({ id, name: id, fields });

/** `from` is the field read, `to` the field reading it. */
const edge = (
  from: [string, string],
  to: [string, string],
  extra: Partial<IBaseErdEdge> = {}
): IBaseErdEdge => ({
  source: { tableId: from[0], tableName: from[0], fieldId: from[1], fieldName: from[1] },
  target: { tableId: to[0], tableName: to[0], fieldId: to[1], fieldName: to[1] },
  type: 'lookup',
  isOneWay: true,
  ...extra,
});

const host = node(HOST, [field('fldTitle'), field('fldLeadPay', { isLookup: true })]);
const readsSalary = edge([PAYROLL, 'fldSalary'], [HOST, 'fldLeadPay']);

const fieldIdsOf = (nodes: IBaseErdTableNode[], tableId: string) =>
  nodes.find((n) => n.id === tableId)?.fields.map((f) => f.id);

describe('limitUnreadableTables', () => {
  it('leaves the diagram as it is when the caller reads every table', () => {
    const payroll = node(PAYROLL, [field('fldSalary'), field('fldSsn')]);

    const result = limitUnreadableTables([host], [payroll], [readsSalary], new Set());

    expect(result).toEqual({ nodes: [host, payroll], edges: [readsSalary] });
  });

  it('lists only the fields a visible table reads, without their own lookup settings', () => {
    const payroll = node(PAYROLL, [
      field('fldSalary', {
        isLookup: true,
        lookupFieldId: 'fldLedgerAmount',
        lookupLinkedFieldId: 'fldPayrollLedger',
      }),
      field('fldSsn'),
    ]);

    const result = limitUnreadableTables([host], [payroll], [readsSalary], new Set([PAYROLL]));

    expect(result.nodes).toEqual([
      host,
      { ...payroll, fields: [field('fldSalary', { isLookup: true })] },
    ]);
    expect(result.edges).toEqual([readsSalary]);
  });

  it('leaves out the links and lookups an unreadable table set up to read this base', () => {
    const payroll = node(PAYROLL, [field('fldSalary'), field('fldSponsor'), field('fldTitleCopy')]);
    const sponsorLink = edge([HOST, 'fldTitle'], [PAYROLL, 'fldSponsor'], {
      type: FieldType.Link,
      isOneWay: true,
    });
    const titleLookup = edge([HOST, 'fldTitle'], [PAYROLL, 'fldTitleCopy']);

    const result = limitUnreadableTables(
      [host],
      [payroll],
      [readsSalary, sponsorLink, titleLookup],
      new Set([PAYROLL])
    );

    expect(fieldIdsOf(result.nodes, PAYROLL)).toEqual(['fldSalary']);
    expect(result.edges).toEqual([readsSalary]);
  });

  it('leaves out an unreadable table that nothing visible reads', () => {
    const payroll = node(PAYROLL, [field('fldSponsor')]);
    const sponsorLink = edge([HOST, 'fldTitle'], [PAYROLL, 'fldSponsor'], {
      type: FieldType.Link,
    });

    const result = limitUnreadableTables([host], [payroll], [sponsorLink], new Set([PAYROLL]));

    expect(result).toEqual({ nodes: [host], edges: [] });
  });

  it.each([
    [
      'ends on this base',
      edge([PAYROLL, 'fldProjects'], [HOST, 'fldLead'], { type: FieldType.Link, isOneWay: false }),
    ],
    [
      'starts on this base',
      edge([HOST, 'fldLead'], [PAYROLL, 'fldProjects'], { type: FieldType.Link, isOneWay: false }),
    ],
  ])('keeps a two-way link whose edge %s, with the field on its other side', (_label, link) => {
    const payroll = node(PAYROLL, [field('fldProjects'), field('fldSsn')]);

    const result = limitUnreadableTables([host], [payroll], [link], new Set([PAYROLL]));

    expect(fieldIdsOf(result.nodes, PAYROLL)).toEqual(['fldProjects']);
    expect(result.edges).toEqual([link]);
  });

  it('leaves out what runs between two unreadable tables', () => {
    const payroll = node(PAYROLL, [field('fldSalary'), field('fldLedger'), field('fldTotal')]);
    const ledger = node(LEDGER, [field('fldPayroll'), field('fldAmount')]);
    const twoWay = edge([LEDGER, 'fldPayroll'], [PAYROLL, 'fldLedger'], {
      type: FieldType.Link,
      isOneWay: false,
    });
    const oneWay = edge([LEDGER, 'fldAmount'], [PAYROLL, 'fldTotal'], { type: FieldType.Link });

    const result = limitUnreadableTables(
      [host],
      [payroll, ledger],
      [readsSalary, twoWay, oneWay],
      new Set([PAYROLL, LEDGER])
    );

    expect(result.nodes.map((n) => n.id)).toEqual([HOST, PAYROLL]);
    expect(fieldIdsOf(result.nodes, PAYROLL)).toEqual(['fldSalary']);
    expect(result.edges).toEqual([readsSalary]);
  });

  it('shows a readable table of another base in full next to an unreadable one', () => {
    const payroll = node(PAYROLL, [field('fldSalary'), field('fldSsn')]);
    const ledger = node(LEDGER, [
      field('fldAmount', { isLookup: true, lookupFieldId: 'fldElsewhere' }),
      field('fldMemo'),
    ]);
    const readsAmount = edge([LEDGER, 'fldAmount'], [HOST, 'fldTitle']);

    const result = limitUnreadableTables(
      [host],
      [payroll, ledger],
      [readsSalary, readsAmount],
      new Set([PAYROLL])
    );

    expect(result.nodes).toEqual([host, { ...payroll, fields: [field('fldSalary')] }, ledger]);
    expect(result.edges).toEqual([readsSalary, readsAmount]);
  });
});
