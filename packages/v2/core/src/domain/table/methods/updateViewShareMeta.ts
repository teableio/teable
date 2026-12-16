import { err, ok, safeTry, type Result } from 'neverthrow';

import { domainError, type DomainError } from '../../shared/DomainError';
import type { Table } from '../Table';
import type { TableUpdateResult } from '../TableMutator';
import type { View } from '../views/View';
import type { ViewId } from '../views/ViewId';
import {
  newViewSharePasswordSchema,
  VIEW_SHARE_PASSWORD_RECORD_PREFIX,
  ViewProperties,
  type ViewShareMetaValue,
} from '../views/ViewProperties';

export type UpdateViewShareMetaMethodResult = {
  readonly view: View;
  readonly previousShareMeta: ViewShareMetaValue | undefined;
  readonly nextShareMeta: ViewShareMetaValue | undefined;
  readonly updateResult?: TableUpdateResult;
};

export function updateViewShareMeta(
  this: Table,
  viewId: ViewId,
  shareMeta: unknown
): Result<UpdateViewShareMetaMethodResult, DomainError> {
  const table = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
  return safeTry<UpdateViewShareMetaMethodResult, DomainError>(function* () {
    const view = yield* table.getView(viewId);
    const previousShareMeta = view.shareMeta();
    const properties = yield* ViewProperties.rehydrate({ shareMeta });
    const nextShareMeta = properties.shareMeta();

    if (JSON.stringify(previousShareMeta) === JSON.stringify(nextShareMeta)) {
      return ok({ view, previousShareMeta, nextShareMeta });
    }

    // The whole metadata is sent on every change, so the password in it is mostly the current one.
    const password = nextShareMeta?.password;
    if (password !== undefined && password !== previousShareMeta?.password) {
      if (!newViewSharePasswordSchema.safeParse(password).success) {
        return err(
          domainError.validation({
            code: 'view.share_password_too_short',
            message: 'A new share password must be at least 6 characters',
          })
        );
      }
      if (password.startsWith(VIEW_SHARE_PASSWORD_RECORD_PREFIX)) {
        return err(
          domainError.validation({
            code: 'view.share_password_reserved',
            message: `A share password cannot start with "${VIEW_SHARE_PASSWORD_RECORD_PREFIX}"`,
          })
        );
      }
    }

    const updateResult = yield* table.update((mutator) =>
      mutator.updateViewShareMeta(viewId, nextShareMeta)
    );
    const nextView = yield* updateResult.table.getView(viewId);
    return ok({
      view: nextView,
      previousShareMeta,
      nextShareMeta,
      updateResult,
    });
  });
}
