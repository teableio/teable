import { describe, expect, it } from 'vitest';

import { UpdateRecordsCommand } from './UpdateRecordsCommand';

const tableId = `tbl${'a'.repeat(16)}`;
const textFieldId = `fld${'b'.repeat(16)}`;
const numberFieldId = `fld${'c'.repeat(16)}`;

describe('UpdateRecordsCommand', () => {
  it('only accepts restored IDs from internal replay, never from an input flag', () => {
    const id = 'legacy.imported-2';
    const fields = { [textFieldId]: 'Done' };
    for (const input of [{ records: [{ id, fields }] }, { recordIds: [id], fields }]) {
      const raw = { tableId, ...input, isUndoRedoReplay: true };
      expect(UpdateRecordsCommand.create(raw).isErr()).toBe(true);
      expect(UpdateRecordsCommand.create(raw, { isUndoRedoReplay: true }).isOk()).toBe(true);
    }
  });

  it('creates command with explicit record updates and order', () => {
    const recordIdA = `rec${'d'.repeat(16)}`;
    const recordIdB = `rec${'e'.repeat(16)}`;
    const viewId = `viw${'f'.repeat(16)}`;

    const commandResult = UpdateRecordsCommand.create({
      tableId,
      records: [
        {
          id: recordIdA,
          fields: {
            [numberFieldId]: 42,
          },
        },
        {
          id: recordIdB,
          fields: {
            [textFieldId]: 'updated',
          },
        },
      ],
      order: {
        viewId,
        anchorId: recordIdA,
        position: 'after',
      },
      fieldKeyType: 'id',
    });

    const command = commandResult._unsafeUnwrap();
    expect(command.records?.map((record) => record.recordId.toString())).toEqual([
      recordIdA,
      recordIdB,
    ]);
    expect(command.records?.[0]?.fieldValues.get(numberFieldId)).toBe(42);
    expect(command.records?.[1]?.fieldValues.get(textFieldId)).toBe('updated');
    expect(command.order?.viewId.toString()).toBe(viewId);
  });

  it('creates command with field values and filter', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      filter: {
        fieldId: textFieldId,
        operator: 'contains',
        value: 'task',
      },
      fieldKeyType: 'id',
    });

    const command = commandResult._unsafeUnwrap();
    expect(command.tableId.toString()).toBe(tableId);
    expect(command.fieldValues.get(numberFieldId)).toBe(42);
    expect(command.filter).toEqual({
      fieldId: textFieldId,
      operator: 'contains',
      value: 'task',
    });
  });

  it('keeps record-write plugin runner options out of raw command input', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      recordIds: [`rec${'d'.repeat(16)}`],
      recordWritePluginRunnerOptions: {
        skipPluginNames: new Set(['plugin-from-body']),
      },
    });

    const command = commandResult._unsafeUnwrap();
    expect(command.recordWritePluginRunnerOptions).toBeUndefined();
  });

  it('accepts server-side record-write plugin runner options', () => {
    const skipPluginNames = new Set(['plugin-from-server-option']);
    const commandResult = UpdateRecordsCommand.create(
      {
        tableId,
        fields: {
          [numberFieldId]: 42,
        },
        recordIds: [`rec${'d'.repeat(16)}`],
      },
      {
        recordWritePluginRunnerOptions: { skipPluginNames },
      }
    );

    const command = commandResult._unsafeUnwrap();
    expect(command.recordWritePluginRunnerOptions?.skipPluginNames).toBe(skipPluginNames);
  });

  it('creates command with explicit recordIds', () => {
    const recordIdA = `rec${'d'.repeat(16)}`;
    const recordIdB = `rec${'e'.repeat(16)}`;
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      recordIds: [recordIdA, recordIdB],
    });

    const command = commandResult._unsafeUnwrap();
    expect(command.recordIds?.map((recordId) => recordId.toString())).toEqual([
      recordIdA,
      recordIdB,
    ]);
    expect(command.filter).toBeUndefined();
  });

  it('defaults fieldKeyType to id', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      filter: {
        fieldId: textFieldId,
        operator: 'is',
        value: 'task',
      },
    });

    expect(commandResult._unsafeUnwrap().fieldKeyType).toBe('id');
  });

  it('rejects missing selector', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
    });

    expect(commandResult.isErr()).toBe(true);
  });

  it('rejects empty recordIds', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      recordIds: [],
    });

    expect(commandResult.isErr()).toBe(true);
  });

  it('rejects null filter', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      filter: null,
    });

    expect(commandResult.isErr()).toBe(true);
  });

  it('rejects ambiguous selectors', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      filter: {
        fieldId: textFieldId,
        operator: 'contains',
        value: 'task',
      },
      recordIds: [`rec${'f'.repeat(16)}`],
    });

    expect(commandResult.isErr()).toBe(true);
  });

  it('rejects mixed explicit records and shared selector inputs', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      records: [
        {
          id: `rec${'a'.repeat(16)}`,
          fields: {
            [numberFieldId]: 42,
          },
        },
      ],
      recordIds: [`rec${'b'.repeat(16)}`],
      fieldKeyType: 'id',
    });

    expect(commandResult.isErr()).toBe(true);
  });

  it('rejects order without explicit records', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      recordIds: [`rec${'a'.repeat(16)}`],
      order: {
        viewId: `viw${'b'.repeat(16)}`,
        anchorId: `rec${'c'.repeat(16)}`,
        position: 'after',
      },
      fieldKeyType: 'id',
    });

    expect(commandResult.isErr()).toBe(true);
  });

  // v1 parity: duplicate recordIds in one batch are merged field-by-field with
  // last write winning, instead of rejecting the whole batch (T6520).
  it('merges duplicate explicit record ids across different fields', () => {
    const duplicateRecordId = `rec${'a'.repeat(16)}`;
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      records: [
        {
          id: duplicateRecordId,
          fields: {
            [numberFieldId]: 42,
          },
        },
        {
          id: duplicateRecordId,
          fields: {
            [textFieldId]: 'again',
          },
        },
      ],
      fieldKeyType: 'id',
    });

    expect(commandResult.isOk()).toBe(true);
    const command = commandResult._unsafeUnwrap();
    expect(command.records).toHaveLength(1);
    expect(command.records?.[0]?.recordId.toString()).toBe(duplicateRecordId);
    expect(command.records?.[0]?.fieldValues.get(numberFieldId)).toBe(42);
    expect(command.records?.[0]?.fieldValues.get(textFieldId)).toBe('again');
  });

  it('merges duplicate explicit record ids with last write winning per field', () => {
    const duplicateRecordId = `rec${'a'.repeat(16)}`;
    const otherRecordId = `rec${'b'.repeat(16)}`;
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      records: [
        {
          id: duplicateRecordId,
          fields: {
            [textFieldId]: 'first',
            [numberFieldId]: 1,
          },
        },
        {
          id: otherRecordId,
          fields: {
            [textFieldId]: 'other',
          },
        },
        {
          id: duplicateRecordId,
          fields: {
            [textFieldId]: 'second',
          },
        },
      ],
      fieldKeyType: 'id',
    });

    expect(commandResult.isOk()).toBe(true);
    const command = commandResult._unsafeUnwrap();
    expect(command.records).toHaveLength(2);
    expect(command.records?.map((record) => record.recordId.toString())).toEqual([
      duplicateRecordId,
      otherRecordId,
    ]);
    expect(command.records?.[0]?.fieldValues.get(textFieldId)).toBe('second');
    expect(command.records?.[0]?.fieldValues.get(numberFieldId)).toBe(1);
    expect(command.records?.[1]?.fieldValues.get(textFieldId)).toBe('other');
  });

  it('uses the last duplicate occurrence when records are reordered', () => {
    const duplicateRecordId = `rec${'a'.repeat(16)}`;
    const otherRecordId = `rec${'b'.repeat(16)}`;
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      records: [
        {
          id: duplicateRecordId,
          fields: { [textFieldId]: 'first', [numberFieldId]: 1 },
        },
        {
          id: otherRecordId,
          fields: { [textFieldId]: 'other' },
        },
        {
          id: duplicateRecordId,
          fields: { [textFieldId]: 'second' },
        },
      ],
      order: {
        viewId: `viw${'c'.repeat(16)}`,
        anchorId: `rec${'c'.repeat(16)}`,
        position: 'after',
      },
      fieldKeyType: 'id',
    });

    expect(commandResult.isOk()).toBe(true);
    const command = commandResult._unsafeUnwrap();
    expect(command.records?.map((record) => record.recordId.toString())).toEqual([
      otherRecordId,
      duplicateRecordId,
    ]);
    expect(command.records?.[1]?.fieldValues.get(textFieldId)).toBe('second');
    expect(command.records?.[1]?.fieldValues.get(numberFieldId)).toBe(1);
  });

  it('rejects empty filter groups', () => {
    const commandResult = UpdateRecordsCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 42,
      },
      filter: {
        conjunction: 'and',
        items: [],
      },
    });

    expect(commandResult.isErr()).toBe(true);
  });
});
