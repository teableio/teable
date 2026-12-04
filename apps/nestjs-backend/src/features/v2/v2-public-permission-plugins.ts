import type { Action } from '@teable/core';
import {
  domainError,
  registerFieldOperationPlugin,
  registerRecordQueryPlugin,
  registerRecordWritePlugin,
  registerTableOperationPlugin,
  registerViewOperationPlugin,
  type DomainError,
  type RecordWriteOperationKind,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { err, ok, type Result } from 'neverthrow';
import type { PermissionService } from '../auth/permission.service';
import { resolveViewOperationPermissionActions } from './v2-public-view-policy';

export interface IPublicPermissionPendingCreation {
  readonly baseId: string;
  readonly tableIds: ReadonlySet<string>;
}

/** The public transport adds token/resource ceilings to every nested native operation. */
export const registerPublicPermissionPlugins = (
  container: DependencyContainer,
  permissions: PermissionService,
  state: () => {
    active: boolean;
    tokenId?: string;
    actorId?: string;
    compensation?: { baseId: string; tableIds: readonly string[] };
    pendingCreation?: IPublicPermissionPendingCreation;
    registerPendingCreatedTable?: (baseId: string, tableId: string) => void;
  }
): void => {
  const admit = async (
    id: string,
    actions: Action[],
    includeInactive = false
  ): Promise<Result<void, DomainError>> => {
    const request = state();
    if (!request.active) return ok(undefined);
    try {
      await permissions.validPermissions(id, actions, request.tokenId, includeInactive);
      return ok(undefined);
    } catch {
      return err(
        domainError.forbidden({
          code: 'public.authorization.forbidden',
          message: 'You do not have permission to perform this operation.',
        })
      );
    }
  };
  const isPendingCreatedTable = (tableId: string, baseId: string): boolean => {
    const pending = state().pendingCreation;
    return Boolean(pending && pending.baseId === baseId && pending.tableIds.has(tableId));
  };
  const registerCreatedTables = (
    tables: ReadonlyArray<{
      readonly baseId: { toString(): string };
      readonly table?: { id(): { toString(): string } };
    }>
  ) => {
    const register = state().registerPendingCreatedTable;
    if (!register) return;
    for (const entry of tables) {
      if (entry.table) register(entry.baseId.toString(), entry.table.id().toString());
    }
  };
  const isCompensationDelete = (
    actorId: string,
    tableBaseId: string,
    tableId: string,
    mode: string
  ): boolean => {
    const request = state();
    return Boolean(
      request.active &&
      mode === 'permanent' &&
      request.actorId === actorId &&
      request.compensation?.baseId === tableBaseId &&
      request.compensation.tableIds.includes(tableId)
    );
  };
  registerTableOperationPlugin(container, {
    name: 'public-member-resource-ceiling',
    enforce: 'pre',
    supports: () => true,
    guard: async (context) => {
      switch (context.kind) {
        case 'read':
          return admit(context.payload.table.id().toString(), ['table|read']);
        case 'rename':
        case 'updateProperties':
          return admit(context.payload.table.id().toString(), ['table|update']);
        case 'delete': {
          const tableId = context.payload.table.id().toString();
          if (
            isCompensationDelete(
              context.executionContext.actorId.toString(),
              context.payload.table.baseId().toString(),
              tableId,
              context.payload.mode
            )
          ) {
            return ok(undefined);
          }
          return admit(tableId, ['table|delete'], context.payload.mode === 'permanent');
        }
        case 'restore':
          return admit(context.payload.table.id().toString(), ['table|trash_update'], true);
        case 'duplicate': {
          const source = await admit(context.payload.sourceTable.id().toString(), ['table|read']);
          if (source.isErr()) return source;
          return admit(context.payload.baseId.toString(), ['table|create']);
        }
        case 'importCsv':
          return admit(context.payload.baseId.toString(), ['table|import', 'table|create']);
        case 'create': {
          const admitted = await admit(context.payload.baseId.toString(), ['table|create']);
          if (admitted.isOk()) registerCreatedTables([context.payload]);
          return admitted;
        }
        case 'createMany': {
          const admitted = await admit(context.payload.baseId.toString(), ['table|create']);
          if (admitted.isOk()) registerCreatedTables(context.payload.tables);
          return admitted;
        }
      }
    },
  });
  registerFieldOperationPlugin(container, {
    name: 'public-member-resource-ceiling',
    enforce: 'pre',
    supports: () => true,
    guard: async (context) => {
      const actions: Action[] = [
        context.kind === 'create' || context.kind === 'duplicate'
          ? 'field|create'
          : context.kind === 'delete'
            ? 'field|delete'
            : 'field|update',
      ];
      if (
        context.kind === 'update' &&
        context.payload.fieldId.equals(context.table.primaryFieldId())
      )
        actions.push('table|update');
      const own = isPendingCreatedTable(
        context.table.id().toString(),
        context.table.baseId().toString()
      )
        ? await admit(context.table.baseId().toString(), ['table|create'])
        : await admit(context.table.id().toString(), actions);
      if (own.isErr()) return own;
      for (const table of context.payload.foreignTables) {
        if (isPendingCreatedTable(table.id().toString(), table.baseId().toString())) continue;
        const foreign = await admit(table.id().toString(), ['table|read']);
        if (foreign.isErr()) return foreign;
      }
      return ok(undefined);
    },
  });
  registerViewOperationPlugin(container, {
    name: 'public-member-resource-ceiling',
    enforce: 'pre',
    supports: () => true,
    guard: async (context) => {
      const actions = resolveViewOperationPermissionActions(context);
      return admit(context.payload.tableId, actions);
    },
  });
  const recordActions: Record<RecordWriteOperationKind, Action[]> = {
    createOne: ['record|create'],
    createMany: ['record|create'],
    createStream: ['record|create'],
    submit: ['record|create'],
    duplicate: ['record|read', 'record|create'],
    duplicateStream: ['record|read', 'record|create'],
    updateOne: ['record|update'],
    buttonClick: ['record|update'],
    updateMany: ['record|update'],
    deleteMany: ['record|delete'],
    archiveMany: ['record|archive'],
    importAppend: ['record|create'],
    paste: ['record|update'],
    temporaryPaste: ['record|update'],
    upsertRecords: ['record|create', 'record|update'],
    restoreMany: ['record|create'],
  };
  registerRecordWritePlugin(container, {
    name: 'public-member-resource-ceiling',
    enforce: 'pre',
    supports: () => true,
    guard: async (context) => {
      const actions = [...recordActions[context.kind]];
      if (context.kind === 'paste' && context.payload.createRecordCount > 0)
        actions.push('record|create');
      return admit(context.table.id().toString(), actions);
    },
  });
  registerRecordQueryPlugin(container, {
    name: 'public-member-resource-ceiling',
    enforce: 'pre',
    supports: () => true,
    guard: (context) => admit(context.table.id().toString(), ['record|read']),
  });
};
