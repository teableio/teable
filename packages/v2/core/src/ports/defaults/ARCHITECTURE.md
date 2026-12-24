Declaration: If the folder I belong to changes, please update me, especially core domain concepts. Add examples or example file paths for abstract concepts when needed.

# ports/defaults Architecture Notes

## Responsibilities

- No-op implementations for minimal runtime.
- Safe defaults when real adapters are not registered.

## Files

- `ARCHITECTURE.md` - Role: folder architecture note; Purpose: describe default adapters.
- `NoopButtonClickWorkflowService.ts` - Role: IButtonClickWorkflowService default; Purpose: no trigger filter, no workflow run. Table Button field only — not a host-hook template.
- `NoopComputedOutboxAdmin.ts` - Role: IComputedOutboxAdmin default; Purpose: empty reads, not-implemented writes.
- `NoopEventBus.ts` - Role: IEventBus default; Purpose: ignore event publishing.
- `NoopLogger.ts` - Role: ILogger default; Purpose: swallow log output.
- `NoopRealtimeEngine.ts` - Role: IRealtimeEngine default; Purpose: ignore realtime effects.
- `NoopPorts.spec.ts` - Role: default port tests; Purpose: verify no-op behavior.
- `NoopTableRepository.ts` - Role: ITableRepository default; Purpose: empty responses or not-found.
- `NoopTableRecordQueryRepository.ts` - Role: ITableRecordQueryRepository default; Purpose: empty record reads and zero counts.
- `NoopTableRecordRepository.ts` - Role: ITableRecordRepository default; Purpose: ignore record writes.
- `NoopTableSchemaRepository.ts` - Role: ITableSchemaRepository default; Purpose: ignore schema writes.
- `NoopTracer.ts` - Role: ITracer default; Purpose: return noop span.
- `NoopUndoRedoStore.ts` - Role: IUndoRedoStore default; Purpose: ignore undo/redo logging.
- `NoopUnitOfWork.ts` - Role: IUnitOfWork default; Purpose: run callback without transaction.
- `NoopViewPluginRepository.ts` - Role: IViewPluginRepository default; Purpose: not-configured plugin views. Table plugin views only — not a host-hook template.
- `UnavailableViewSharePasswordHasher.ts` - Role: IViewSharePasswordHasher default; Purpose: refuse to store a share password in a runtime that was given no hasher.
- `index.spec.ts` - Role: export tests; Purpose: validate entry exports.
- `index.ts` - Role: module entry; Purpose: export default adapters.
