import type { DependencyContainer } from '@teable/v2-di';
import { Lifecycle } from '@teable/v2-di';

import { AttachmentValueDecoratorService } from '../application/services/AttachmentValueDecoratorService';
import { AttachmentValueResolverService } from '../application/services/AttachmentValueResolverService';
import { BulkRecordPreparationService } from '../application/services/BulkRecordPreparationService';
import { defaultConditionalRecordWriteConfig } from '../application/services/ConditionalRecordWriteConfig';
import { DeleteByRangeApplicationService } from '../application/services/DeleteByRangeApplicationService';
import { DuplicateRecordsApplicationService } from '../application/services/DuplicateRecordsApplicationService';
import { DuplicateTablePreparationService } from '../application/services/DuplicateTablePreparationService';
import { FieldConversionPreparationService } from '../application/services/FieldConversionPreparationService';
import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import { FieldCrossTableUpdateSideEffectService } from '../application/services/FieldCrossTableUpdateSideEffectService';
import { FieldDeletionPreparationService } from '../application/services/FieldDeletionPreparationService';
import { FieldDeletionSideEffectService } from '../application/services/FieldDeletionSideEffectService';
import { FieldOperationPluginRunner } from '../application/services/FieldOperationPluginRunner';
import { FieldUndoRedoReplayService } from '../application/services/FieldUndoRedoReplayService';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { FieldUpdateSideEffectService } from '../application/services/FieldUpdateSideEffectService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { LinkFieldUpdateSideEffectService } from '../application/services/LinkFieldUpdateSideEffectService';
import { LinkTitleResolverService } from '../application/services/LinkTitleResolverService';
import { PasteLinkAutoResolveService } from '../application/services/PasteLinkAutoResolveService';
import { PastePreparationService } from '../application/services/PastePreparationService';
import { RecordBatchCreationService } from '../application/services/RecordBatchCreationService';
import { RecordBulkDeleteService } from '../application/services/RecordBulkDeleteService';
import { RecordBulkUpdateService } from '../application/services/RecordBulkUpdateService';
import { NullRecordChangedValueDecoratorService } from '../application/services/RecordChangedValueDecoratorService';
import { RecordCreationService } from '../application/services/RecordCreationService';
import { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { RecordQueryPluginRunner } from '../application/services/RecordQueryPluginRunner';
import { RecordReorderService } from '../application/services/RecordReorderService';
import { RecordUpsertService } from '../application/services/RecordUpsertService';
import { RecordWritePluginRunner } from '../application/services/RecordWritePluginRunner';
import { RecordWriteSideEffectService } from '../application/services/RecordWriteSideEffectService';
import { RecordWriteUndoRedoPlanService } from '../application/services/RecordWriteUndoRedoPlanService';
import { NoopSameTxProjectionDispatcher } from '../application/services/SameTxProjectionDispatcher';
import {
  SchemaOperationRunnerService,
  type ISchemaOperationHandler,
} from '../application/services/SchemaOperationRunnerService';
import { TableCreationService } from '../application/services/TableCreationService';
import {
  ExecutionContextTableDataSafetyLimitPlugin,
  StaticTableDataSafetyLimitPlugin,
  TableDataSafetyLimitComposer,
} from '../application/services/TableDataSafetyLimitComposer';
import { TableDataSafetyLimitFieldOperationPlugin } from '../application/services/TableDataSafetyLimitFieldOperationPlugin';
import { TableDataSafetyLimitRecordWritePlugin } from '../application/services/TableDataSafetyLimitRecordWritePlugin';
import { TableDataSafetyLimitTableOperationPlugin } from '../application/services/TableDataSafetyLimitTableOperationPlugin';
import { TableDataSafetyLimitViewOperationPlugin } from '../application/services/TableDataSafetyLimitViewOperationPlugin';
import { TableDeletionPreparationService } from '../application/services/TableDeletionPreparationService';
import { TableDeletionSideEffectService } from '../application/services/TableDeletionSideEffectService';
import { TableFieldLimitFieldOperationPlugin } from '../application/services/TableFieldLimitFieldOperationPlugin';
import { TableOperationPluginRunner } from '../application/services/TableOperationPluginRunner';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableSchemaOperationRepairHandler } from '../application/services/TableSchemaOperationRepairHandler';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import {
  defaultUndoRedoReplayConfig,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { UserValueResolverService } from '../application/services/UserValueResolverService';
import { ViewManualSortService } from '../application/services/ViewManualSortService';
import { ViewOperationPluginRunner } from '../application/services/ViewOperationPluginRunner';
import { ViewPluginCreationService } from '../application/services/ViewPluginCreationService';
import { ViewSharePasswordService } from '../application/services/ViewSharePasswordService';
import { ViewUndoRedoService } from '../application/services/ViewUndoRedoService';
import { PasteStreamApplicationService } from '../commands/PasteHandler';
import { RestoreFieldStreamApplicationService } from '../commands/RestoreFieldStreamHandler';
import { UpdateRecordApplicationService } from '../commands/UpdateRecordApplicationService';
import { UpdateRecordsApplicationService } from '../commands/UpdateRecordsApplicationService';
import { NoopAttachmentUrlSignerService } from '../ports/defaults/NoopAttachmentUrlSignerService';
import { NoopBaseDataBulkCopier } from '../ports/defaults/NoopBaseDataBulkCopier';
import { NoopButtonClickWorkflowService } from '../ports/defaults/NoopButtonClickWorkflowService';
import { NoopComputedFieldBackfillService } from '../ports/defaults/NoopComputedFieldBackfillService';
import { NoopComputedOutboxAdmin } from '../ports/defaults/NoopComputedOutboxAdmin';
import { NoopFieldDeleteSnapshotSink } from '../ports/defaults/NoopFieldDeleteSnapshotSink';
import { NoopFieldTrashRepository } from '../ports/defaults/NoopFieldTrashRepository';
import { NoopRecordOrderCalculator } from '../ports/defaults/NoopRecordOrderCalculator';
import { NoopRecordOrderColumnPreparer } from '../ports/defaults/NoopRecordOrderColumnPreparer';
import { NoopTableQueryObservability } from '../ports/defaults/NoopTableQueryObservability';
import { NoopUndoRedoStore } from '../ports/defaults/NoopUndoRedoStore';
import { NoopViewPluginRepository } from '../ports/defaults/NoopViewPluginRepository';
import { UnavailableViewSharePasswordHasher } from '../ports/defaults/UnavailableViewSharePasswordHasher';
import type { IFieldOperationPlugin } from '../ports/FieldOperationPlugin';
import type { IRecordQueryPlugin } from '../ports/RecordQueryPlugin';
import type { IRecordWritePlugin } from '../ports/RecordWritePlugin';
import type { ITableDataSafetyLimitPlugin } from '../ports/TableDataSafetyLimitPlugin';
import type { ITableOperationPlugin } from '../ports/TableOperationPlugin';
import { NoopTableSchemaCoordination } from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import type { IViewOperationPlugin } from '../ports/ViewOperationPlugin';
import { registerFieldOperationPlugin } from './registerFieldOperationPlugin';
import { registerRecordWritePlugin } from './registerRecordWritePlugin';
import { registerTableDataSafetyLimitPlugin } from './registerTableDataSafetyLimitPlugin';
import { registerTableOperationPlugin } from './registerTableOperationPlugin';
import { registerViewOperationPlugin } from './registerViewOperationPlugin';

/**
 * Register all v2 core internal application services.
 *
 * ## Purpose
 *
 * This function centralizes the registration of all core application services,
 * eliminating duplication across container packages (browser, node, etc.).
 *
 * ## Behavior
 *
 * - Registers services only if they are NOT already registered
 * - This allows external containers to override default implementations by registering
 *   their own implementations BEFORE calling this function
 *
 * ## Services Registered
 *
 * | Token                            | Service                        | Purpose                                      |
 * |----------------------------------|--------------------------------|----------------------------------------------|
 * | tableUpdateFlow                  | TableUpdateFlow                | Transactional table update workflow          |
 * | tableQueryService                | TableQueryService              | Common table lookup operations               |
 * | duplicateTablePreparationService | DuplicateTablePreparationService | Read-only table duplication preparation    |
 * | fieldConversionPreparationService | FieldConversionPreparationService | Read-only field conversion preparation    |
 * | fieldDeletionPreparationService | FieldDeletionPreparationService | Read-only field deletion preparation        |
 * | pastePreparationService          | PastePreparationService        | Read-only paste preparation                  |
 * | bulkRecordPreparationService     | BulkRecordPreparationService   | Read-only bulk record preparation            |
 * | fieldCreationSideEffectService   | FieldCreationSideEffectService | Cross-table field creation side effects      |
 * | fieldDeletionSideEffectService   | FieldDeletionSideEffectService | Cross-table field deletion side effects      |
 * | fieldUpdateSideEffectService     | FieldUpdateSideEffectService   | Cascading field updates for dependent fields |
 * | tableDeletionSideEffectService   | TableDeletionSideEffectService | Cross-table cleanup before table deletion    |
 * | foreignTableLoaderService        | ForeignTableLoaderService      | Load and validate foreign table references   |
 * | linkTitleResolverService         | LinkTitleResolverService       | Resolve link titles to record IDs            |
 * | attachmentValueResolverService   | AttachmentValueResolverService | Resolve attachment values on writes          |
 * | userValueResolverService         | UserValueResolverService       | Resolve user values on writes                |
 * | recordMutationSpecResolverService| RecordMutationSpecResolverService | Resolve external values in specs         |
 * | recordWritePluginRunner          | RecordWritePluginRunner        | Run typed record-write plugins               |
 * | recordWriteSideEffectService     | RecordWriteSideEffectService   | Collect table side effects on record writes  |
 * | recordCreationService            | RecordCreationService          | Shared single-record creation workflow        |
 * | viewPluginCreationService        | ViewPluginCreationService      | Prepare external Plugin View integrations     |
 * | viewSharePasswordService         | ViewSharePasswordService       | Put View share passwords in their stored form |
 * | schemaOperationRunnerService     | SchemaOperationRunnerService   | Run repair handlers for schema operations     |
 *
 * ## Usage
 *
 * ```typescript
 * // In container setup:
 * import { registerV2CoreServices } from '@teable/v2-core';
 *
 * // Register infrastructure dependencies first (repositories, buses, etc.)
 * c.register(v2CoreTokens.tableRepository, PostgresTableRepository);
 * c.register(v2CoreTokens.unitOfWork, PostgresUnitOfWork);
 * // ...
 *
 * // Then register core services (uses defaults unless already registered)
 * registerV2CoreServices(c, { lifecycle: Lifecycle.Singleton });
 * ```
 *
 * ## Overriding
 *
 * To override a service, register your implementation BEFORE calling this function:
 *
 * ```typescript
 * // Override TableQueryService with custom implementation
 * c.register(v2CoreTokens.tableQueryService, CustomTableQueryService);
 *
 * // This will NOT override - TableQueryService is already registered
 * registerV2CoreServices(c);
 * ```
 *
 * @param container - The DI container to register services into
 * @param options - Registration options (lifecycle, etc.)
 */
export interface IRegisterCoreServicesOptions {
  /**
   * Lifecycle for registered services.
   * @default 'Singleton'
   */
  lifecycle?: Lifecycle;
}

export const registerV2CoreServices = (
  container: DependencyContainer,
  options: IRegisterCoreServicesOptions = {}
): DependencyContainer => {
  // Default to Singleton lifecycle
  const lifecycle = options.lifecycle ?? Lifecycle.Singleton;

  // TableUpdateFlow - transactional table update workflow
  if (!container.isRegistered(v2CoreTokens.tableUpdateFlow)) {
    container.register(v2CoreTokens.tableUpdateFlow, TableUpdateFlow, { lifecycle });
  }

  // TableQueryService - common table lookup operations
  if (!container.isRegistered(v2CoreTokens.tableQueryService)) {
    container.register(v2CoreTokens.tableQueryService, TableQueryService, { lifecycle });
  }

  if (!container.isRegistered(v2CoreTokens.duplicateTablePreparationService)) {
    container.register(
      v2CoreTokens.duplicateTablePreparationService,
      DuplicateTablePreparationService,
      { lifecycle }
    );
  }

  if (!container.isRegistered(v2CoreTokens.fieldConversionPreparationService)) {
    container.register(
      v2CoreTokens.fieldConversionPreparationService,
      FieldConversionPreparationService,
      { lifecycle }
    );
  }

  if (!container.isRegistered(v2CoreTokens.fieldDeletionPreparationService)) {
    container.register(
      v2CoreTokens.fieldDeletionPreparationService,
      FieldDeletionPreparationService,
      { lifecycle }
    );
  }

  if (!container.isRegistered(v2CoreTokens.pastePreparationService)) {
    container.register(v2CoreTokens.pastePreparationService, PastePreparationService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.bulkRecordPreparationService)) {
    container.register(v2CoreTokens.bulkRecordPreparationService, BulkRecordPreparationService, {
      lifecycle,
    });
  }

  // TableSchemaCoordination - no-op unless the host registers a database adapter
  if (!container.isRegistered(v2CoreTokens.tableSchemaCoordination)) {
    container.register(v2CoreTokens.tableSchemaCoordination, NoopTableSchemaCoordination, {
      lifecycle,
    });
  }

  // TableQueryObservability - default no-op unless host overrides
  if (!container.isRegistered(v2CoreTokens.tableQueryObservability)) {
    container.register(v2CoreTokens.tableQueryObservability, NoopTableQueryObservability, {
      lifecycle,
    });
  }

  // SameTxProjectionDispatcher - default no-op unless host container registers resolver-backed dispatcher
  if (!container.isRegistered(v2CoreTokens.sameTxProjectionDispatcher)) {
    container.register(v2CoreTokens.sameTxProjectionDispatcher, NoopSameTxProjectionDispatcher, {
      lifecycle,
    });
  }

  // FieldCreationSideEffectService - cross-table field creation side effects
  if (!container.isRegistered(v2CoreTokens.fieldCreationSideEffectService)) {
    container.register(
      v2CoreTokens.fieldCreationSideEffectService,
      FieldCreationSideEffectService,
      {
        lifecycle,
      }
    );
  }

  // FieldDeletionSideEffectService - cross-table field deletion side effects
  if (!container.isRegistered(v2CoreTokens.fieldDeletionSideEffectService)) {
    container.register(
      v2CoreTokens.fieldDeletionSideEffectService,
      FieldDeletionSideEffectService,
      {
        lifecycle,
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.fieldDeleteSnapshotSink)) {
    container.registerInstance(
      v2CoreTokens.fieldDeleteSnapshotSink,
      new NoopFieldDeleteSnapshotSink()
    );
  }

  // FieldUpdateSideEffectService - cascading field updates for dependent fields
  if (!container.isRegistered(v2CoreTokens.fieldUpdateSideEffectService)) {
    container.register(v2CoreTokens.fieldUpdateSideEffectService, FieldUpdateSideEffectService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.tableDeletionSideEffectService)) {
    container.register(
      v2CoreTokens.tableDeletionSideEffectService,
      TableDeletionSideEffectService,
      {
        lifecycle,
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.tableDeletionPreparationService)) {
    container.register(
      v2CoreTokens.tableDeletionPreparationService,
      TableDeletionPreparationService,
      { lifecycle }
    );
  }

  if (!container.isRegistered(v2CoreTokens.fieldUndoRedoSnapshotService)) {
    container.register(v2CoreTokens.fieldUndoRedoSnapshotService, FieldUndoRedoSnapshotService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.fieldUndoRedoReplayService)) {
    container.register(v2CoreTokens.fieldUndoRedoReplayService, FieldUndoRedoReplayService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.viewUndoRedoService)) {
    container.register(v2CoreTokens.viewUndoRedoService, ViewUndoRedoService, { lifecycle });
  }

  if (!container.isRegistered(v2CoreTokens.viewSharePasswordHasher)) {
    container.register(v2CoreTokens.viewSharePasswordHasher, UnavailableViewSharePasswordHasher, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.viewSharePasswordService)) {
    container.register(v2CoreTokens.viewSharePasswordService, ViewSharePasswordService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.viewManualSortService)) {
    container.register(v2CoreTokens.viewManualSortService, ViewManualSortService, { lifecycle });
  }

  // FieldCrossTableUpdateSideEffectService - cross-table update side effects for field updates
  if (!container.isRegistered(v2CoreTokens.fieldCrossTableUpdateSideEffectService)) {
    container.register(
      v2CoreTokens.fieldCrossTableUpdateSideEffectService,
      FieldCrossTableUpdateSideEffectService,
      {
        lifecycle,
      }
    );
  }

  // LinkFieldUpdateSideEffectService - symmetric field creation/deletion for link fields
  if (!container.isRegistered(v2CoreTokens.linkFieldUpdateSideEffectService)) {
    container.register(
      v2CoreTokens.linkFieldUpdateSideEffectService,
      LinkFieldUpdateSideEffectService,
      { lifecycle }
    );
  }

  // TableCreationService - batch table creation with side effects
  if (!container.isRegistered(v2CoreTokens.tableCreationService)) {
    container.register(v2CoreTokens.tableCreationService, TableCreationService, {
      lifecycle,
    });
  }

  // ForeignTableLoaderService - load and validate foreign table references
  if (!container.isRegistered(v2CoreTokens.foreignTableLoaderService)) {
    container.register(v2CoreTokens.foreignTableLoaderService, ForeignTableLoaderService, {
      lifecycle,
    });
  }

  // LinkTitleResolverService - resolve link titles to record IDs (typecast support)
  if (!container.isRegistered(v2CoreTokens.linkTitleResolverService)) {
    container.register(v2CoreTokens.linkTitleResolverService, LinkTitleResolverService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.pasteLinkAutoResolveService)) {
    container.register(v2CoreTokens.pasteLinkAutoResolveService, PasteLinkAutoResolveService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.pasteStreamApplicationService)) {
    container.register(v2CoreTokens.pasteStreamApplicationService, PasteStreamApplicationService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.restoreFieldStreamApplicationService)) {
    container.register(
      v2CoreTokens.restoreFieldStreamApplicationService,
      RestoreFieldStreamApplicationService,
      { lifecycle }
    );
  }

  if (!container.isRegistered(v2CoreTokens.fieldTrashRepository)) {
    container.register(v2CoreTokens.fieldTrashRepository, NoopFieldTrashRepository, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.computedFieldBackfillService)) {
    container.register(
      v2CoreTokens.computedFieldBackfillService,
      NoopComputedFieldBackfillService,
      {
        lifecycle,
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.baseDataBulkCopier)) {
    container.register(v2CoreTokens.baseDataBulkCopier, NoopBaseDataBulkCopier, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.computedOutboxAdmin)) {
    container.register(v2CoreTokens.computedOutboxAdmin, NoopComputedOutboxAdmin, {
      lifecycle,
    });
  }

  // AttachmentValueResolverService - resolve attachment values
  if (!container.isRegistered(v2CoreTokens.attachmentValueResolverService)) {
    container.register(
      v2CoreTokens.attachmentValueResolverService,
      AttachmentValueResolverService,
      {
        lifecycle,
      }
    );
  }

  // AttachmentUrlSignerService - default no-op; override in nest adapter
  if (!container.isRegistered(v2CoreTokens.attachmentUrlSignerService)) {
    container.register(v2CoreTokens.attachmentUrlSignerService, NoopAttachmentUrlSignerService, {
      lifecycle,
    });
  }

  // AttachmentValueDecoratorService - orchestrates attachment URL decoration
  if (!container.isRegistered(v2CoreTokens.attachmentValueDecoratorService)) {
    container.register(
      v2CoreTokens.attachmentValueDecoratorService,
      AttachmentValueDecoratorService,
      { lifecycle }
    );
  }

  if (!container.isRegistered(v2CoreTokens.recordChangedValueDecoratorService)) {
    container.register(
      v2CoreTokens.recordChangedValueDecoratorService,
      NullRecordChangedValueDecoratorService,
      {
        lifecycle,
      }
    );
  }

  // UserValueResolverService - resolve user values
  if (!container.isRegistered(v2CoreTokens.userValueResolverService)) {
    container.register(v2CoreTokens.userValueResolverService, UserValueResolverService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.buttonClickWorkflowService)) {
    // Table-owned Button field optional workflow. Not a template for host side-effects.
    container.register(v2CoreTokens.buttonClickWorkflowService, NoopButtonClickWorkflowService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.recordWritePlugins)) {
    container.registerInstance(v2CoreTokens.recordWritePlugins, [] as IRecordWritePlugin[]);
  }

  if (!container.isRegistered(v2CoreTokens.tableDataSafetyLimitPlugins)) {
    container.registerInstance(
      v2CoreTokens.tableDataSafetyLimitPlugins,
      [] as ITableDataSafetyLimitPlugin[]
    );
  }

  registerTableDataSafetyLimitPlugin(container, new ExecutionContextTableDataSafetyLimitPlugin(), {
    source: 'registerV2CoreServices',
  });
  if (container.isRegistered(v2CoreTokens.tableDataSafetyLimits)) {
    registerTableDataSafetyLimitPlugin(
      container,
      new StaticTableDataSafetyLimitPlugin(container.resolve(v2CoreTokens.tableDataSafetyLimits)),
      {
        source: 'registerV2CoreServices',
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.tableDataSafetyLimitComposer)) {
    container.register(v2CoreTokens.tableDataSafetyLimitComposer, TableDataSafetyLimitComposer, {
      lifecycle,
    });
  }

  const tableDataSafetyLimitComposer = container.resolve<TableDataSafetyLimitComposer>(
    v2CoreTokens.tableDataSafetyLimitComposer
  );

  registerRecordWritePlugin(
    container,
    new TableDataSafetyLimitRecordWritePlugin(tableDataSafetyLimitComposer),
    {
      source: 'registerV2CoreServices',
    }
  );

  if (!container.isRegistered(v2CoreTokens.recordWritePluginRunner)) {
    container.register(v2CoreTokens.recordWritePluginRunner, RecordWritePluginRunner, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.recordQueryPlugins)) {
    container.registerInstance(v2CoreTokens.recordQueryPlugins, [] as IRecordQueryPlugin[]);
  }

  if (!container.isRegistered(v2CoreTokens.recordQueryPluginRunner)) {
    container.register(v2CoreTokens.recordQueryPluginRunner, RecordQueryPluginRunner, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.fieldOperationPlugins)) {
    container.registerInstance(v2CoreTokens.fieldOperationPlugins, [] as IFieldOperationPlugin[]);
  }

  registerFieldOperationPlugin(
    container,
    new TableFieldLimitFieldOperationPlugin(tableDataSafetyLimitComposer),
    {
      source: 'registerV2CoreServices',
    }
  );
  registerFieldOperationPlugin(
    container,
    new TableDataSafetyLimitFieldOperationPlugin(tableDataSafetyLimitComposer),
    {
      source: 'registerV2CoreServices',
    }
  );

  if (!container.isRegistered(v2CoreTokens.fieldOperationPluginRunner)) {
    container.register(v2CoreTokens.fieldOperationPluginRunner, FieldOperationPluginRunner, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.tableOperationPlugins)) {
    container.registerInstance(v2CoreTokens.tableOperationPlugins, [] as ITableOperationPlugin[]);
  }

  if (container.isRegistered(v2CoreTokens.tableRepository)) {
    registerTableOperationPlugin(
      container,
      new TableDataSafetyLimitTableOperationPlugin(
        container.resolve(v2CoreTokens.tableRepository),
        tableDataSafetyLimitComposer
      ),
      {
        source: 'registerV2CoreServices',
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.tableOperationPluginRunner)) {
    container.register(v2CoreTokens.tableOperationPluginRunner, TableOperationPluginRunner, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.viewOperationPlugins)) {
    container.registerInstance(v2CoreTokens.viewOperationPlugins, [] as IViewOperationPlugin[]);
  }

  registerViewOperationPlugin(
    container,
    new TableDataSafetyLimitViewOperationPlugin(tableDataSafetyLimitComposer),
    {
      source: 'registerV2CoreServices',
    }
  );

  if (!container.isRegistered(v2CoreTokens.viewOperationPluginRunner)) {
    container.register(v2CoreTokens.viewOperationPluginRunner, ViewOperationPluginRunner, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.viewPluginRepository)) {
    // Table-owned plugin-view persistence. Not a template for host side-effects.
    container.register(v2CoreTokens.viewPluginRepository, NoopViewPluginRepository, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.viewPluginCreationService)) {
    container.register(v2CoreTokens.viewPluginCreationService, ViewPluginCreationService, {
      lifecycle,
    });
  }

  // RecordMutationSpecResolverService - resolve external values in specs
  if (!container.isRegistered(v2CoreTokens.recordMutationSpecResolverService)) {
    container.register(
      v2CoreTokens.recordMutationSpecResolverService,
      RecordMutationSpecResolverService,
      { lifecycle }
    );
  }

  // RecordWriteSideEffectService - table side effects on record writes
  if (!container.isRegistered(v2CoreTokens.recordWriteSideEffectService)) {
    container.register(v2CoreTokens.recordWriteSideEffectService, RecordWriteSideEffectService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.recordBulkUpdateService)) {
    container.register(v2CoreTokens.recordBulkUpdateService, RecordBulkUpdateService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.recordBulkDeleteService)) {
    container.register(v2CoreTokens.recordBulkDeleteService, RecordBulkDeleteService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.updateRecordApplicationService)) {
    container.register(
      v2CoreTokens.updateRecordApplicationService,
      UpdateRecordApplicationService,
      { lifecycle }
    );
  }
  if (!container.isRegistered(v2CoreTokens.updateRecordsApplicationService)) {
    container.register(
      v2CoreTokens.updateRecordsApplicationService,
      UpdateRecordsApplicationService,
      { lifecycle }
    );
  }
  if (!container.isRegistered(v2CoreTokens.recordUpsertService)) {
    container.register(v2CoreTokens.recordUpsertService, RecordUpsertService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.recordReorderService)) {
    container.register(v2CoreTokens.recordReorderService, RecordReorderService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.recordWriteUndoRedoPlanService)) {
    container.register(
      v2CoreTokens.recordWriteUndoRedoPlanService,
      RecordWriteUndoRedoPlanService,
      {
        lifecycle,
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.recordBatchCreationService)) {
    container.register(v2CoreTokens.recordBatchCreationService, RecordBatchCreationService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.schemaOperationHandlers)) {
    const defaultSchemaOperationHandlers: ISchemaOperationHandler[] = [];
    if (
      container.isRegistered(v2CoreTokens.schemaOperationRepository) &&
      container.isRegistered(v2CoreTokens.tableRepository) &&
      container.isRegistered(v2CoreTokens.tableSchemaRepository) &&
      container.isRegistered(v2CoreTokens.unitOfWork)
    ) {
      defaultSchemaOperationHandlers.push(container.resolve(TableSchemaOperationRepairHandler));
    }
    container.registerInstance(
      v2CoreTokens.schemaOperationHandlers,
      defaultSchemaOperationHandlers
    );
  }

  if (!container.isRegistered(v2CoreTokens.schemaOperationRunnerService)) {
    container.register(v2CoreTokens.schemaOperationRunnerService, SchemaOperationRunnerService, {
      lifecycle,
    });
  }

  // RecordCreationService - shared single-record creation workflow
  if (!container.isRegistered(v2CoreTokens.recordCreationService)) {
    container.register(v2CoreTokens.recordCreationService, RecordCreationService, {
      lifecycle,
    });
  }

  if (!container.isRegistered(v2CoreTokens.deleteByRangeApplicationService)) {
    container.register(
      v2CoreTokens.deleteByRangeApplicationService,
      DeleteByRangeApplicationService,
      {
        lifecycle,
      }
    );
  }

  if (!container.isRegistered(v2CoreTokens.duplicateRecordsApplicationService)) {
    container.register(
      v2CoreTokens.duplicateRecordsApplicationService,
      DuplicateRecordsApplicationService,
      {
        lifecycle,
      }
    );
  }

  // RecordOrderCalculator - default no-op (must be provided by adapter)
  if (!container.isRegistered(v2CoreTokens.recordOrderCalculator)) {
    container.register(v2CoreTokens.recordOrderCalculator, NoopRecordOrderCalculator, {
      lifecycle,
    });
  }

  // Row-order column preparation - default no-op (adapter provides DDL)
  if (!container.isRegistered(v2CoreTokens.recordOrderColumnPreparer)) {
    container.register(v2CoreTokens.recordOrderColumnPreparer, NoopRecordOrderColumnPreparer, {
      lifecycle,
    });
  }

  // UndoRedoStore - default no-op store
  if (!container.isRegistered(v2CoreTokens.undoRedoStore)) {
    container.registerInstance(v2CoreTokens.undoRedoStore, new NoopUndoRedoStore());
  }

  // Replay config default: the restore purge guard stays off unless the app
  // layer that writes the record_trash rows opts in (see IUndoRedoReplayConfig).
  if (!container.isRegistered(v2CoreTokens.undoRedoReplayConfig)) {
    container.registerInstance(v2CoreTokens.undoRedoReplayConfig, defaultUndoRedoReplayConfig);
  }

  // Conditional record write batches: the composition root may supply its own.
  if (!container.isRegistered(v2CoreTokens.conditionalRecordWriteConfig)) {
    container.registerInstance(
      v2CoreTokens.conditionalRecordWriteConfig,
      defaultConditionalRecordWriteConfig
    );
  }

  // UndoRedoStackService - per-window undo/redo stack append/replay
  if (!container.isRegistered(v2CoreTokens.undoRedoService)) {
    container.register(v2CoreTokens.undoRedoService, UndoRedoStackService, { lifecycle });
  }

  return container;
};
