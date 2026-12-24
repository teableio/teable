import { Injectable } from '@nestjs/common';
import {
  err,
  isUndoRedoReplay,
  ok,
  RecordWriteOperationKind,
  type DomainError,
  type IQueryBus,
  type IRecordWritePlugin,
  type RecordWritePluginContext,
  type Result,
} from '@teable/v2-core';
import { CustomHttpException } from '../../custom.exception';
import { collectLinkPicks, type ILinkPicksByField } from '../v2/link-picks';
import { toCrossBaseLinkDomainError } from './cross-base-link-access.plugin-support';
import type { CrossBaseLinkAccessService } from './cross-base-link-access.service';

export const CROSS_BASE_LINK_ACCESS_RECORD_WRITE_PLUGIN_NAME = 'crossBaseLinkAccessRecordWrite';

/**
 * Every operation whose payload carries caller-provided cell values is checked.
 * Only the operations that cannot introduce a link cell are skipped:
 * - buttonClick persists a derived click count;
 * - deleteMany / archiveMany carry no field values.
 * Duplicate and duplicateStream are checked too: they still write the copied
 * link cell into the foreign table, and denying keeps every v2 write on one
 * rule instead of a per-handler list.
 */
const UNCHECKED_OPERATIONS: ReadonlySet<RecordWriteOperationKind> = new Set([
  RecordWriteOperationKind.buttonClick,
  RecordWriteOperationKind.deleteMany,
  RecordWriteOperationKind.archiveMany,
]);

/** Operations that copy stored cells: the caller names the record, not what it links to. */
const STORED_VALUE_OPERATIONS: ReadonlySet<RecordWriteOperationKind> = new Set([
  RecordWriteOperationKind.duplicate,
  RecordWriteOperationKind.duplicateStream,
  RecordWriteOperationKind.restoreMany,
]);

type IPreparedState = {
  readonly checkedFieldKeys: ReadonlySet<string>;
};

const isEmptyCell = (value: unknown): boolean =>
  value == null || (Array.isArray(value) && value.length === 0);

const rowsOf = (
  context: RecordWritePluginContext
): ReadonlyArray<ReadonlyMap<string, unknown> | undefined> => {
  switch (context.kind) {
    case RecordWriteOperationKind.createOne:
    case RecordWriteOperationKind.submit:
    case RecordWriteOperationKind.updateOne:
    case RecordWriteOperationKind.duplicate:
      return [context.payload.fieldValues];
    case RecordWriteOperationKind.createMany:
    case RecordWriteOperationKind.createStream:
    case RecordWriteOperationKind.importAppend:
    case RecordWriteOperationKind.upsertRecords:
    case RecordWriteOperationKind.duplicateStream:
    case RecordWriteOperationKind.temporaryPaste:
    case RecordWriteOperationKind.restoreMany:
      return context.payload.recordsFieldValues;
    case RecordWriteOperationKind.updateMany:
      return context.payload.variant === 'selector'
        ? [context.payload.fieldValues]
        : context.payload.recordUpdates.map((update) => update.fieldValues);
    case RecordWriteOperationKind.paste:
      return [
        ...context.payload.updateRecordsFieldValues,
        ...context.payload.createRecordsFieldValues,
      ];
    default:
      return [];
  }
};

/**
 * The keys a v2 payload carries once `FieldKeyResolverService` has run, i.e.
 * field ids. `CrossBaseLinkAccessService` matches ids, names and db field names,
 * so a payload that still carries a name stays covered.
 */
const collectFieldKeys = (context: RecordWritePluginContext): Set<string> => {
  const keys = new Set<string>();
  if (context.kind === RecordWriteOperationKind.paste) {
    // The operation-scope payload of a streamed paste only lists the editable
    // columns; later chunks carry the same columns plus record values.
    context.payload.editableFieldIds.forEach((fieldId) => keys.add(fieldId.toString()));
  }
  // A restore inserts a new row: empty snapshot cells cannot create links.
  // Updates still check null cells because clearing can remove existing links.
  const skipEmpty = context.kind === RecordWriteOperationKind.restoreMany;
  rowsOf(context).forEach((fieldValues) =>
    fieldValues?.forEach((value, key) => {
      if (!skipEmpty || !isEmptyCell(value)) keys.add(key);
    })
  );
  return keys;
};

/**
 * The linked records the caller picks. What a copy, a restore or an undo writes back was there
 * before.
 */
const collectPicks = (context: RecordWritePluginContext): ILinkPicksByField =>
  STORED_VALUE_OPERATIONS.has(context.kind) || isUndoRedoReplay(context.executionContext)
    ? new Map()
    : collectLinkPicks(
        rowsOf(context).map((fieldValues) => fieldValues ?? []),
        context.kind === RecordWriteOperationKind.temporaryPaste
          ? context.payload.linkFieldIdsByTitle
          : undefined
      );

const covers = (checked: ReadonlySet<string> | undefined, keys: ReadonlySet<string>): boolean =>
  [...keys].every((key) => checked?.has(key));

/**
 * Enforces the cross-base link read rule for every v2 record write, and through a project share
 * that a caller picks only linked records the share lets them see.
 *
 * The check itself stays in `CrossBaseLinkAccessService`: the v1 write paths do
 * not run through a v2 command and call it directly, so this plugin delegates
 * instead of reimplementing. Splitting it out of the Nest entry points means a
 * new v2 route, or a shared command handler reached from another service, gets
 * the check without anyone remembering to add a call.
 */
@Injectable()
export class CrossBaseLinkAccessRecordWritePlugin implements IRecordWritePlugin<IPreparedState> {
  readonly name = CROSS_BASE_LINK_ACCESS_RECORD_WRITE_PLUGIN_NAME;
  readonly enforce = 'pre' as const;

  constructor(
    private readonly crossBaseLinkAccess: CrossBaseLinkAccessService,
    private readonly getQueryBus: () => IQueryBus
  ) {}

  supports(operation: RecordWriteOperationKind): boolean {
    return !UNCHECKED_OPERATIONS.has(operation);
  }

  async prepare(
    context: RecordWritePluginContext,
    previousPreparedState?: IPreparedState
  ): Promise<Result<IPreparedState, DomainError>> {
    const fieldKeys = collectFieldKeys(context);
    const checkedFieldKeys = previousPreparedState?.checkedFieldKeys;
    const tableId = context.table.id().toString();
    try {
      // Streamed operations re-prepare per chunk with the same columns; the
      // earlier check still holds when the new keys are a subset of it.
      if (!covers(checkedFieldKeys, fieldKeys)) {
        await this.crossBaseLinkAccess.assertForeignTablesReadable(tableId, fieldKeys);
      }
      // What the cells pick differs per chunk, so every chunk is checked.
      if (this.crossBaseLinkAccess.isThroughProjectShare()) {
        await this.crossBaseLinkAccess.assertLinkTargetsShared(tableId, collectPicks(context), {
          queryBus: this.getQueryBus(),
          context: context.executionContext,
        });
      }
    } catch (error) {
      if (!(error instanceof CustomHttpException)) {
        throw error;
      }

      return err(toCrossBaseLinkDomainError(error, { operation: context.kind, tableId }));
    }

    return ok({
      checkedFieldKeys: new Set([...(checkedFieldKeys ?? []), ...fieldKeys]),
    });
  }
}
