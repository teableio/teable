import { Logger } from '@nestjs/common';
import { IdPrefix } from '@teable/core';
import type { PrismaService } from '@teable/db-main-prisma';
import type ShareDBClass from 'sharedb';
import {
  type IViewShareDbOp,
  omitViewShareConfigFromOp,
  touchesViewShareConfig,
} from '../features/view/view-share-config';
import { createTablePermissionCheck, type IHasTablePermission } from './table-permission-check';

/** Whether this ShareDB connection may read the share link and settings of views in this table. */
export type ICanReadViewShareConfig = IHasTablePermission;

type IOpMiddlewareContext = {
  collection: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any;
  op: IViewShareDbOp;
};

const logger = new Logger('ViewShareConfigFilter');

/**
 * A live op on a view carries its share link or settings when sharing is turned on, the link is
 * refreshed or a setting changes, and every subscriber of the view hears it. The REST snapshot
 * gives those only to members who manage the view's share (`view|share`), so the op reaches any
 * other subscriber without them. ShareDB hands each subscriber its own shallow copy of the op,
 * so the stripped parts are replaced, never edited in place.
 */
export const createViewShareConfigFilter =
  (canRead: ICanReadViewShareConfig) =>
  (context: IOpMiddlewareContext, next: (err?: unknown) => void) => {
    const { collection, op, agent } = context;
    if (!collection.startsWith(`${IdPrefix.View}_`) || !op || !touchesViewShareConfig(op)) {
      return next();
    }
    const tableId = collection.slice(IdPrefix.View.length + 1);
    canRead(agent, tableId)
      .catch((error) => {
        logger.warn(`Could not tell who may read the share config of ${tableId}: ${error}`);
        return false;
      })
      .then((allowed) => {
        if (!allowed) Object.assign(op, omitViewShareConfigFromOp(op));
        next();
      });
  };

export const createCanReadViewShareConfig = (
  prismaService: PrismaService
): ICanReadViewShareConfig =>
  createTablePermissionCheck(prismaService, ({ view }) => view?.['view|share']);

export const registerViewShareConfigFilter = (
  shareDB: ShareDBClass,
  canRead: ICanReadViewShareConfig
) => {
  shareDB.use('op', createViewShareConfigFilter(canRead) as never);
};
