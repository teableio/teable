import {
  BaseId,
  FieldId,
  FieldOptionsAdded,
  FieldUpdated,
  OccurredAt,
  RecordsBatchCreated,
  RecordsBatchUpdated,
  TableCreated,
  TableImportCompleted,
  TableId,
  TableName,
  ViewId,
  domainError,
  type DomainError,
  type IDomainEvent,
  type IImportEventSpool,
  type IImportEventSpoolFactory,
} from '@teable/v2-core';
import { err, ok, safeTry, type Result } from 'neverthrow';

import { NodeFileSpool } from '../shared/NodeFileSpool';

type EventBody =
  | {
      kind: 'records';
      value: Omit<Parameters<typeof RecordsBatchCreated.create>[0], 'tableId' | 'baseId'>;
    }
  | {
      kind: 'updates';
      value: Omit<Parameters<typeof RecordsBatchUpdated.create>[0], 'tableId' | 'baseId'>;
    }
  | { kind: 'table'; value: { tableName: string; fieldIds: string[]; viewIds: string[] } }
  | { kind: 'importCompleted'; receiptId: string }
  | {
      kind: 'field';
      value: Omit<Parameters<typeof FieldUpdated.create>[0], 'tableId' | 'baseId' | 'fieldId'> & {
        fieldId: string;
      };
    }
  | {
      kind: 'options';
      value: Omit<
        Parameters<typeof FieldOptionsAdded.create>[0],
        'tableId' | 'baseId' | 'fieldId' | 'options'
      > & { fieldId: string; options: FieldOptionsAdded['options'] };
    };

type StoredEvent = {
  baseId: string;
  tableId: string;
  occurredAt: Date;
  requestId?: string;
  body: EventBody;
};

// This spool is deliberately limited to the events emitted by tabular imports, and by an undo that
// gives a field its values back. Unlike the durable projection codec it must preserve every cell,
// including undefined and long values.
const snapshot = (event: IDomainEvent): Result<StoredEvent, DomainError> => {
  const requestId = event.requestId;
  let body: EventBody;
  if (event instanceof RecordsBatchCreated) {
    body = {
      kind: 'records',
      value: {
        records: event.records,
        source: event.source,
        orchestration: event.orchestration,
        auditSource: event.auditSource,
      },
    };
  } else if (event instanceof RecordsBatchUpdated) {
    body = {
      kind: 'updates',
      value: {
        updates: event.updates,
        source: event.source,
        orchestration: event.orchestration,
        auditSource: event.auditSource,
      },
    };
  } else if (event instanceof TableImportCompleted) {
    body = { kind: 'importCompleted', receiptId: event.receiptId };
  } else if (event instanceof TableCreated) {
    body = {
      kind: 'table',
      value: {
        tableName: event.tableName.toString(),
        fieldIds: event.fieldIds.map((id) => id.toString()),
        viewIds: event.viewIds.map((id) => id.toString()),
      },
    };
  } else if (event instanceof FieldUpdated) {
    body = {
      kind: 'field',
      value: {
        fieldId: event.fieldId.toString(),
        updatedProperties: event.updatedProperties,
        changes: event.changes,
        propertySemantics: event.propertySemantics,
        oldVersion: event.oldVersion,
        newVersion: event.newVersion,
      },
    };
  } else if (event instanceof FieldOptionsAdded) {
    body = {
      kind: 'options',
      value: {
        fieldId: event.fieldId.toString(),
        options: event.options,
        oldVersion: event.oldVersion,
        newVersion: event.newVersion,
      },
    };
  } else {
    return err(
      domainError.infrastructure({
        code: 'import.event_snapshot_unsupported',
        message: `Cannot snapshot import event ${event.name.toString()}`,
      })
    );
  }
  return ok({
    baseId: event.baseId.toString(),
    tableId: event.tableId.toString(),
    occurredAt: event.occurredAt.toDate(),
    requestId,
    body,
  });
};

const restore = (stored: StoredEvent): Result<IDomainEvent, DomainError> =>
  safeTry(function* () {
    const baseId = yield* BaseId.create(stored.baseId);
    const tableId = yield* TableId.create(stored.tableId);
    const occurredAt = yield* OccurredAt.create(stored.occurredAt);
    const { body } = stored;
    let event: IDomainEvent;
    switch (body.kind) {
      case 'records':
        event = RecordsBatchCreated.create({ ...body.value, baseId, tableId });
        break;
      case 'updates':
        event = RecordsBatchUpdated.create({ ...body.value, baseId, tableId });
        break;
      case 'importCompleted':
        event = new TableImportCompleted(baseId, tableId, body.receiptId);
        break;
      case 'table': {
        const fieldIds: FieldId[] = [];
        const viewIds: ViewId[] = [];
        for (const id of body.value.fieldIds) fieldIds.push(yield* FieldId.create(id));
        for (const id of body.value.viewIds) viewIds.push(yield* ViewId.create(id));
        event = TableCreated.create({
          baseId,
          tableId,
          tableName: yield* TableName.create(body.value.tableName),
          fieldIds,
          viewIds,
        });
        break;
      }
      case 'field':
        event = FieldUpdated.create({
          ...body.value,
          baseId,
          tableId,
          fieldId: yield* FieldId.create(body.value.fieldId),
        });
        break;
      case 'options':
        event = FieldOptionsAdded.create({
          ...body.value,
          baseId,
          tableId,
          fieldId: yield* FieldId.create(body.value.fieldId),
        });
        break;
    }
    return ok(Object.assign(event, { occurredAt, requestId: stored.requestId }));
  });

/** Far more than most operations write, and little of the disk a server has for such files. */
const DEFAULT_WAITING_BYTE_LIMIT = 512 * 1024 * 1024;

/** Node-only: a browser host must inject a different `IImportEventSpoolFactory`. */
export class NodeImportEventSpoolFactory implements IImportEventSpoolFactory {
  constructor(
    private readonly rootDirectory?: string,
    readonly waitingByteLimit = DEFAULT_WAITING_BYTE_LIMIT
  ) {}

  async create(): Promise<Result<IImportEventSpool, DomainError>> {
    try {
      return ok(
        new NodeImportEventSpool(
          await NodeFileSpool.create('teable-import-events-', this.rootDirectory)
        )
      );
    } catch (error) {
      return err(domainError.fromUnknown(error, { code: 'import.event_spool_create_failed' }));
    }
  }
}

class NodeImportEventSpool implements IImportEventSpool {
  constructor(private readonly file: NodeFileSpool<StoredEvent[]>) {}

  get byteLength(): number {
    return this.file.byteLength;
  }

  async append(events: ReadonlyArray<IDomainEvent>): Promise<Result<void, DomainError>> {
    try {
      const stored: StoredEvent[] = [];
      for (const event of events) {
        const result = snapshot(event);
        if (result.isErr()) return err(result.error);
        stored.push(result.value);
      }
      await this.file.append(stored);
      return ok(undefined);
    } catch (error) {
      return err(domainError.fromUnknown(error, { code: 'import.event_spool_write_failed' }));
    }
  }

  async *read(): AsyncIterable<Result<ReadonlyArray<IDomainEvent>, DomainError>> {
    try {
      for await (const page of this.file.read()) {
        const events: IDomainEvent[] = [];
        for (const stored of page) {
          const result = restore(stored);
          if (result.isErr()) {
            yield err(result.error);
            return;
          }
          events.push(result.value);
        }
        yield ok(events);
      }
    } catch (error) {
      yield err(domainError.fromUnknown(error, { code: 'import.event_spool_read_failed' }));
    }
  }

  dispose(): Promise<void> {
    return this.file.dispose();
  }
}
