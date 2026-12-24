import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../shared/DomainError';
import { TableUpdateViewQueryDefaultsSpec } from '../specs/TableUpdateViewQueryDefaultsSpec';
import type { Table } from '../Table';
import type { TableUpdateResult } from '../TableMutator';
import type { View } from '../views/View';
import { diffColumnMetaChanges } from '../views/ViewColumnMeta';
import { validateViewSortCollations } from '../views/validateViewSortCollations';

const jsonEquals = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

export type ApplyViewSnapshotMethodResult = {
  readonly updateResult?: TableUpdateResult;
};

/**
 * Whether a snapshot sets the share password of `current`. Configuration can be undone before
 * sharing is enabled. Without a current link identity, passwords are retained from current state,
 * never history.
 */
export const snapshotSetsSharePassword = (current: View): boolean =>
  current.shareId() !== undefined;

export const applyViewSnapshot = function (
  this: Table,
  snapshotView: View
): Result<ApplyViewSnapshotMethodResult, DomainError> {
  const table = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
  return safeTry<ApplyViewSnapshotMethodResult, DomainError>(function* () {
    const nextQuery = yield* snapshotView.queryDefaults();
    yield* validateViewSortCollations(
      table,
      nextQuery.sort(),
      nextQuery.group(),
      nextQuery.manualSort()
    );
    const currentResult = table.getView(snapshotView.id());
    if (currentResult.isErr()) {
      const updateResult = yield* table.update((mutator) => mutator.addView(snapshotView));
      return ok({ updateResult });
    }

    const current = currentResult.value;
    const previousMeta = yield* current.columnMeta();
    const nextMeta = (yield* snapshotView.columnMeta()).withPrimaryFieldVisible(
      snapshotView.type(),
      table.primaryFieldId()
    );
    const previousQuery = yield* current.queryDefaults();
    const previousOrder = current.order();
    const nextOrder = snapshotView.order();
    const fieldIdByValue = new Map(
      table.getFields().map((field) => [field.id().toString(), field.id()] as const)
    );
    const changes = diffColumnMetaChanges(fieldIdByValue, previousMeta.toDto(), nextMeta.toDto());
    const optionsChanged = !jsonEquals(current.options(), snapshotView.options());
    let nextShareMeta = snapshotView.shareMeta();
    const currentPassword = current.shareMeta()?.password;
    if (
      !snapshotSetsSharePassword(current) &&
      (nextShareMeta?.password !== undefined || currentPassword !== undefined)
    ) {
      const { password: _password, ...configuration } = nextShareMeta ?? {};
      nextShareMeta =
        currentPassword !== undefined
          ? { ...configuration, password: currentPassword }
          : Object.keys(configuration).length
            ? configuration
            : undefined;
    }
    const shareMetaChanged = !jsonEquals(current.shareMeta(), nextShareMeta);
    const queryChanged =
      !previousQuery.equals(nextQuery) ||
      !jsonEquals(previousQuery.sourceFilter(), nextQuery.sourceFilter());
    const orderChanged =
      previousOrder.isOk() && nextOrder.isOk() && !previousOrder.value.equals(nextOrder.value);

    const hasChanges =
      !current.name().equals(snapshotView.name()) ||
      current.description() !== snapshotView.description() ||
      current.isLocked() !== snapshotView.isLocked() ||
      changes.length > 0 ||
      optionsChanged ||
      shareMetaChanged ||
      queryChanged ||
      orderChanged;
    if (!hasChanges) return ok({});

    const updateResult = yield* table.update((mutator) => {
      if (!current.name().equals(snapshotView.name())) {
        mutator.renameView(snapshotView.id(), snapshotView.name());
      }
      if (current.description() !== snapshotView.description()) {
        mutator.updateViewDescription(snapshotView.id(), snapshotView.description());
      }
      if (current.isLocked() !== snapshotView.isLocked()) {
        mutator.updateViewLocked(snapshotView.id(), snapshotView.isLocked());
      }
      if (shareMetaChanged) {
        mutator.updateViewShareMeta(snapshotView.id(), nextShareMeta);
      }
      if (changes.length > 0 || optionsChanged) {
        mutator.updateViewColumnMeta({
          viewId: snapshotView.id(),
          fieldId: changes[0]?.fieldId ?? table.primaryFieldId(),
          columnMeta: nextMeta,
          changes,
          ...(optionsChanged
            ? {
                previousOptions: current.options(),
                nextOptions: snapshotView.options(),
                optionsChanged: true,
              }
            : {}),
        });
      }
      if (queryChanged) {
        mutator.applySpecs([
          TableUpdateViewQueryDefaultsSpec.create([
            {
              viewId: snapshotView.id(),
              previousQueryDefaults: previousQuery,
              queryDefaults: nextQuery,
            },
          ]),
        ]);
      }
      if (orderChanged && previousOrder.isOk() && nextOrder.isOk()) {
        mutator.updateViewOrder([
          {
            viewId: snapshotView.id(),
            previousOrder: previousOrder.value,
            nextOrder: nextOrder.value,
          },
        ]);
      }
      return mutator;
    });

    return ok({ updateResult });
  });
};
