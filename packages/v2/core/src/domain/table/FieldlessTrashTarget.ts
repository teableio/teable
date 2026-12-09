import type { BaseId } from '../base/BaseId';
import type { ViewColumnMetaValue } from './views/ViewColumnMeta';
import type { TableId } from './TableId';
import type { TableName } from './TableName';
import type { ViewId } from './views/ViewId';

const noFields = [] as const;

type RetainedView = {
  id: string;
  name: string;
  type: 'grid' | 'calendar' | 'kanban' | 'form' | 'gallery' | 'plugin';
  columnMeta: ViewColumnMetaValue;
};

/** Read-only deletion target for legacy metadata. It cannot be used as a writable Table. */
export class FieldlessTrashTarget {
  constructor(
    private readonly base: BaseId,
    private readonly tableId: TableId,
    private readonly tableName: TableName,
    readonly viewIds: ReadonlyArray<ViewId>,
    readonly viewSnapshots: ReadonlyArray<RetainedView>,
    readonly description: string | undefined,
    readonly icon: string | undefined,
    readonly dbTableName: string | undefined,
    readonly actorStorageVersion: 0 | 1,
    readonly deletedTime?: Date
  ) {}

  id(): TableId {
    return this.tableId;
  }

  baseId(): BaseId {
    return this.base;
  }

  name(): TableName {
    return this.tableName;
  }

  getFields(): readonly [] {
    return noFields;
  }
}
