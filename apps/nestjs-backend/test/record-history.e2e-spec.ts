/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType, Relationship } from '@teable/core';
import {
  axios,
  BASE_SHARE_ID_HEADER,
  createBaseShare,
  createRecords,
  deleteBaseShare,
  deleteRecords,
  GET_RECORD_HISTORY_URL,
  getRecordHistory,
  getRecordListHistory,
  getRecords,
  paste,
  pasteById,
  recordHistoryVoSchema,
  updateBaseShare,
  urlBuilder,
} from '@teable/openapi';
import type { ITableFullVo } from '@teable/openapi';
import type { IBaseConfig } from '../src/configs/base.config';
import { baseConfig } from '../src/configs/base.config';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { X_TEABLE_V2_HEADER } from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { createAwaitWithEvent } from './utils/event-promise';
import {
  createField,
  createTable,
  deleteRecord,
  permanentDeleteTable,
  initApp,
  updateRecord,
} from './utils/init-app';

describe('Record history (e2e)', () => {
  let app: INestApplication;
  let eventEmitterService: EventEmitterService;
  let awaitWithEvent: <T>(fn: () => Promise<T>) => Promise<T>;

  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;

    eventEmitterService = app.get(EventEmitterService);
    const baseConfigService = app.get(baseConfig.KEY) as IBaseConfig;
    baseConfigService.recordHistoryDisabled = false;

    awaitWithEvent = createAwaitWithEvent(eventEmitterService, Events.RECORD_HISTORY_CREATE);
  });

  afterAll(async () => {
    eventEmitterService.eventEmitter.removeAllListeners(Events.RECORD_HISTORY_CREATE);
    await app.close();
  });

  it.skipIf(process.env.FORCE_V2_ALL === 'false')(
    'keeps only real cell edits in V2 history after batch re-creation and a mixed paste',
    async () => {
      const {
        id: tableId,
        fields: [title, note],
        views: [view],
      } = await createTable(baseId, {
        name: 'Batch creation history',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Note', type: FieldType.SingleLineText },
        ],
        records: [],
      });
      const userId = globalThis.testConfig.userId;
      const createBatch = async (label: string, initialNote?: string) => {
        const { headers, data } = await createRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          records: ['A', 'B'].map((suffix) => ({
            fields: {
              [title.id]: `${label} ${suffix}`,
              ...(initialNote ? { [note.id]: initialNote } : {}),
            },
          })),
        });
        expect(headers[X_TEABLE_V2_HEADER]).toBe('true');
        expect(data.records).toHaveLength(2);
      };
      const writeAll = async () => {
        await createBatch('First', 'Initial note');
        await createBatch('Second');
      };
      const readRecords = async () =>
        (await getRecords(tableId, { viewId: view.id, fieldKeyType: FieldKeyType.Id })).data
          .records;
      const readEdits = async (recordId: string) =>
        (await getRecordHistory(tableId, recordId, {})).data.historyList.map((edit) => ({
          fieldId: edit.fieldId,
          before: edit.before.data ?? null,
          after: edit.after.data,
          createdBy: edit.createdBy,
        }));
      const edit = (fieldId: string, before: unknown, after: string) => ({
        fieldId,
        before,
        after,
        createdBy: userId,
      });

      try {
        await writeAll();
        const original = await readRecords();
        expect(original).toHaveLength(4);
        expect(await readEdits(original[0].id)).toEqual([]);
        expect((await getRecordListHistory(tableId, {})).data.historyList).toEqual([]);

        await deleteRecords(
          tableId,
          original.map(({ id }) => id)
        );
        expect(await readRecords()).toEqual([]);

        await writeAll();
        const records = await readRecords();
        expect(records).toHaveLength(4);
        const existingRow = records.length - 1;
        const existing = records[existingRow];
        expect(existing.createdBy).toBe(userId);
        expect(Date.parse(existing.createdTime!)).not.toBeNaN();
        expect((await getRecordListHistory(tableId, {})).data.historyList).toEqual([]);

        const pasted = await paste(tableId, {
          viewId: view.id,
          ranges: [
            [0, existingRow],
            [0, existingRow],
          ],
          content: [
            ['Pasted title', 'First note'],
            ['New pasted row', 'New note'],
          ],
        });
        expect(pasted.headers[X_TEABLE_V2_HEADER]).toBe('true');
        const afterPaste = await readRecords();
        expect(afterPaste).toHaveLength(5);
        const created = afterPaste.find(({ fields }) => fields[title.id] === 'New pasted row')!;
        expect(created.fields[note.id]).toBe('New note');
        expect(created.createdBy).toBe(userId);
        expect(Date.parse(created.createdTime!)).not.toBeNaN();
        expect(await readEdits(created.id)).toEqual([]);

        const pasteEdits = [
          edit(title.id, existing.fields[title.id], 'Pasted title'),
          edit(note.id, null, 'First note'),
        ];
        const existingEdits = await readEdits(existing.id);
        expect(existingEdits).toHaveLength(2);
        expect(existingEdits).toEqual(expect.arrayContaining(pasteEdits));

        for (const [recordId, oldTitle] of [
          [existing.id, 'Pasted title'],
          [created.id, 'New pasted row'],
        ]) {
          const newTitle = `Edited ${oldTitle}`;
          await updateRecord(tableId, recordId, {
            fieldKeyType: FieldKeyType.Id,
            record: { fields: { [title.id]: newTitle } },
          });
          const expected = [edit(title.id, oldTitle, newTitle)];
          if (recordId === existing.id) expected.push(...pasteEdits);
          const edits = await readEdits(recordId);
          expect(edits).toHaveLength(expected.length);
          expect(edits).toEqual(expect.arrayContaining(expected));
        }
        expect((await getRecordListHistory(tableId, {})).data.historyList).toHaveLength(4);

        const gridPaste = await pasteById(tableId, {
          viewId: view.id,
          selection: { recordIds: [created.id], fieldIds: [title.id] },
          content: [['Grid edit'], ['Grid row A'], ['Grid row B']],
        });
        expect(gridPaste.headers[X_TEABLE_V2_HEADER]).toBe('true');
        expect(gridPaste.data.createdRecordIds).toHaveLength(2);
        for (const id of gridPaste.data.createdRecordIds!) {
          expect(await readEdits(id)).toEqual([]);
        }
        expect(await readEdits(created.id)).toContainEqual(
          edit(title.id, 'Edited New pasted row', 'Grid edit')
        );
        expect((await getRecordListHistory(tableId, {})).data.historyList).toHaveLength(5);
      } finally {
        await permanentDeleteTable(baseId, tableId);
      }
    }
  );

  describe('record history', () => {
    let mainTable: ITableFullVo;
    let foreignTable: ITableFullVo;

    beforeEach(async () => {
      mainTable = await createTable(baseId, { name: 'Main table' });
      foreignTable = await createTable(baseId, { name: 'Foreign table' });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, mainTable.id);
      await permanentDeleteTable(baseId, foreignTable.id);
    });

    it('T16497 omits member and executor emails only on shared history reads', async () => {
      const recordId = mainTable.records[0].id;
      const field = await createField(mainTable.id, { type: FieldType.User });
      const id = globalThis.testConfig.userId;
      await awaitWithEvent(() =>
        updateRecord(mainTable.id, recordId, {
          record: { fields: { [field.id]: { id } } },
          fieldKeyType: FieldKeyType.Id,
        })
      );
      const { data: original } = await getRecordHistory(mainTable.id, recordId, {});
      expect(original.userMap[id].email).toBe(globalThis.testConfig.email);
      const { shareId } = (await createBaseShare(baseId, {})).data;
      try {
        await updateBaseShare(baseId, shareId, { allowEdit: true });
        const response = await axios.get(
          urlBuilder(GET_RECORD_HISTORY_URL, { tableId: mainTable.id, recordId }),
          { headers: { [BASE_SHARE_ID_HEADER]: shareId } }
        );
        const shared = recordHistoryVoSchema.parse(response.data);
        expect(shared.userMap[id]).toMatchObject({ id });
        expect(shared.historyList[0].after.data).toMatchObject({ id });
        expect(JSON.stringify(response.data)).not.toContain('"email":');
      } finally {
        await deleteBaseShare(baseId, shareId);
      }
    });

    it('should get record history of changes in the base cell values', async () => {
      const recordId = mainTable.records[0].id;
      const textField = await createField(mainTable.id, {
        type: FieldType.SingleLineText,
      });

      const { data: originRecordHistory } = await getRecordHistory(mainTable.id, recordId, {});

      expect(recordHistoryVoSchema.safeParse(originRecordHistory).success).toEqual(true);
      expect(originRecordHistory.historyList.length).toEqual(0);

      await awaitWithEvent(() =>
        updateRecord(mainTable.id, recordId, {
          record: {
            fields: {
              [textField.id]: 'new value',
            },
          },
          fieldKeyType: FieldKeyType.Id,
        })
      );

      const { data: recordHistory } = await getRecordHistory(mainTable.id, recordId, {});
      const { data: tableRecordHistory } = await getRecordListHistory(mainTable.id, {});

      expect(recordHistory.historyList.length).toEqual(1);
      expect(tableRecordHistory.historyList.length).toEqual(1);
    });

    it('should get record history of changes in the modified cell values is referenced by a formula', async () => {
      const recordId = mainTable.records[0].id;
      const textField = await createField(mainTable.id, {
        type: FieldType.SingleLineText,
      });
      await createField(mainTable.id, {
        type: FieldType.Formula,
        options: {
          expression: `{${textField.id}}`,
        },
      });

      await awaitWithEvent(() =>
        updateRecord(mainTable.id, recordId, {
          record: {
            fields: {
              [textField.id]: 'test',
            },
          },
          fieldKeyType: FieldKeyType.Id,
        })
      );

      const { data: mainTableRecordHistory } = await getRecordHistory(mainTable.id, recordId, {});

      expect(mainTableRecordHistory.historyList.length).toEqual(1);
    });

    it('should get record history of changes in the link field cell values', async () => {
      const recordId = mainTable.records[0].id;
      const foreignRecordId = foreignTable.records[0].id;
      const linkField = await createField(mainTable.id, {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: foreignTable.id,
        },
      });

      await awaitWithEvent(() =>
        updateRecord(mainTable.id, recordId, {
          record: {
            fields: {
              [linkField.id]: { id: foreignRecordId },
            },
          },
          fieldKeyType: FieldKeyType.Id,
        })
      );

      const { data: mainTableRecordHistory } = await getRecordHistory(mainTable.id, recordId, {});
      const { data: foreignTableRecordHistory } = await getRecordHistory(
        foreignTable.id,
        foreignRecordId,
        {}
      );

      expect(recordHistoryVoSchema.safeParse(mainTableRecordHistory).success).toEqual(true);
      expect(recordHistoryVoSchema.safeParse(foreignTableRecordHistory).success).toEqual(true);
    });

    it('should mark link cell values whose linked record has been deleted', async () => {
      const recordId = mainTable.records[0].id;
      const foreignRecordId = foreignTable.records[0].id;
      const linkField = await createField(mainTable.id, {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: foreignTable.id,
        },
      });

      await awaitWithEvent(() =>
        updateRecord(mainTable.id, recordId, {
          record: {
            fields: {
              [linkField.id]: { id: foreignRecordId },
            },
          },
          fieldKeyType: FieldKeyType.Id,
        })
      );

      const { data: beforeDeletion } = await getRecordHistory(mainTable.id, recordId, {});
      const aliveItem = beforeDeletion.historyList.find((item) => item.fieldId === linkField.id);
      expect(aliveItem?.after.deletedRecordIds).toBeUndefined();

      await deleteRecord(foreignTable.id, foreignRecordId);

      const { data: afterDeletion } = await getRecordHistory(mainTable.id, recordId, {});
      const deletedItem = afterDeletion.historyList.find((item) => item.fieldId === linkField.id);
      expect(deletedItem?.after.deletedRecordIds).toEqual([foreignRecordId]);
      expect(deletedItem?.before.deletedRecordIds).toBeUndefined();
      expect(recordHistoryVoSchema.safeParse(afterDeletion).success).toEqual(true);
    });
  });
});
