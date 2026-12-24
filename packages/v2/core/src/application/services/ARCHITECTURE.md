Declaration: If the folder I belong to changes, please update me, especially core domain concepts. Add examples or example file paths for abstract concepts when needed.

# application/services Architecture Notes

## Responsibilities

- Implement application services that coordinate repositories, schema updates, and event publishing.
- Provide transactional orchestration around domain mutations and specs.
- Keep domain logic inside domain model/visitors; this layer only wires ports and supplies
  preloaded data for cross-table validation.

## Operation preview preparation

Canonical operation previews are coordinated by `@teable/v2-command-explain`, not by adding
`dryRun` flags to write commands. This layer supplies shared preparation seams where execution
and preview can reuse input interpretation and domain decisions before persistence. Preparation
must stay separate from transactions that persist metadata/data, publish events, capture undo,
enqueue outbox work, or invoke external hooks. Reusing a preparation seam is not evidence that
every downstream execution policy or hook has been checked by preview.

Preview effects describe the evidence available for an exact pending write input. Missing row
selection, authorization, dependency, or host-policy evidence remains unknown; an empty effect
list does not establish that a write has no impact. The caller must retain blockers and unknown
coverage instead of replacing them with zero counts or a successful empty result.

Core remains the Table bounded context. Space/base-node placement, billing and quotas, trash
retention, attachments, workflows, shares, and other host configuration belong to host preview
adapters; do not add those concepts to core commands or ports to complete a preview.

The preview is advisory: it does not reserve capacity, lock the selected records, or issue an
approval token. Execution still parses and authorizes the original input and runs its normal
preparation and policy checks against current state.

## Files

- `FieldConversionPreparationService.ts` - Role: shared update/conversion preparation; Purpose:
  validate references and build update specs on detached aggregates for `UpdateFieldHandler` and
  preview. Execution-only field plugins and downstream cascades are not established here.
- `FieldDeletionPreparationService.ts` - Role: shared single/batch field-deletion preparation;
  Purpose: project direct removal, symmetric-link effects, surviving dependents and view cleanup.
  Missing foreign metadata stays explicit; internal aggregates/specs are not public preview DTOs.
- `TableDeletionPreparationService.ts` - Role: shared table-delete preparation; Purpose: resolve
  active targets, or trashed targets for permanent deletion, and prepare direct side-effect reactions.
  `TableDeletionSideEffectService.prepare` is separate from `executePrepared`; inconclusive or
  empty incoming-reference candidates do not prove an absence of impact or downstream cascades.
- `DuplicateTablePreparationService.ts` - Role: shared detached aggregate duplication; Purpose:
  project fields/views, validate formula admission and classify links. It does not read/copy
  records or finalize physical-copy applicability before target metadata is persisted.
- `PastePreparationService.ts` - Role: shared selection, create/update split and schema projection;
  Purpose: interpret view/filter/search/range and editable-column scope. Saved and explicit sort
  collations are validated against the table and effective grouping before selecting records, so
  preview and execution reject unsupported pinyin targets and same-field group conflicts alike.
  Prepared counts precede execution write policy; link-title candidates are not counts of
  auto-created foreign rows. `applyWriteScope` consumes execution policy decisions separately.
  `prepareColumnExpansionInputs` purely normalizes clipboard headers once before foreign loading;
  hosts authorize references on those same inputs before `prepareColumnExpansion` consumes them.
  The latter is also the detached schema planning seam for host nonstream by-id paste: the host
  persists fields separately, then updates existing records before creating new records. This
  reuse does not impose range-paste atomicity on the by-id write phases.
  After computed/lookup source mapping, a final Link's physical keys and reciprocal ID are removed
  at this single fresh-column boundary, without mutating the original source metadata.
  Execution may pass the actual schema-owning host/side-effect table IDs to record-write computed
  planning; that finite same-transaction scope preserves ready guards and the selected strategy.
  Title hydration uses the successful current host and side-effect aggregates, retaining a newer
  host already produced by a side effect; unrelated tables keep their normal ready admission.
- `RecordPasteValueConverter.ts` - Role: prepared ordinary paste value interpretation; Purpose:
  hydrate source metadata through `prepareTemporaryPasteSource` and compile display formatting once
  per column. Ordinary paste preserves computed-target bypass, raw same-type identities, date/select
  shapes and link ids/titles independently of temporary paste's conversion policy. The exported
  `normalizeRecordLinkPasteValue` is the shared pure link normalization boundary; it does not compare
  foreign tables or resolve titles. Neither API writes records or runs field side effects.
  Rendered multiple Date prefixes use the source pattern/calendar defaults and Day.js timezone
  resolution. They do not delegate to the stricter target-write date parser.
- `BulkRecordPreparationService.ts` - Role: data-only explicit/selector preparation; Purpose:
  expose loaded/selected/missing records and optional read-only policy evidence. Execution also
  reuses its exported scope/resolution helpers. An absent policy is not unrestricted access;
  nonempty affected-update counts generally remain unknown until mutation resolution.
- `DeleteByRangeApplicationService.ts` - Role: range-delete orchestration; Purpose: share only
  its read-only `prepareDelete` method with preview while retaining execution/stream methods in
  the application service. Preview does not cover streaming deletion's chunk policy.

- `DomainWriteTransaction.ts` - Role: event-aware transaction orchestration; Purpose: apply same-tx
  projections and append the journal before commit. Supports re-entrant batch scopes
  (`withBatchTransaction`) with deferred post-commit delivery (`status: 'deferred' | 'committed'`),
  per-attempt retry queue reset, strict `rollback-only` propagation, and `savepoint()` isolation
  across both transaction and batch post-commit queues while rejecting unsupported `executeStream`
  calls inside batches (`batch.stream_unsupported`). Streaming imports snapshot complete event
  batches externally, finalize exact operation totals when input ends, then replay bounded batches
  for same-tx projections and journal writes before committing. Post-commit consumers are drained
  with backpressure using those same totals.
  `finalizeAfterCommit` runs before delivery; a failure cannot be reported as a rolled-back write.
- `batchTransactionOrchestration.ts` - Role: re-entrant batch orchestration helper; Purpose: manage
  single-transaction batch scopes, split Meta/Data cross-database rejection
  (`batch.cross_database_not_atomic`), per-attempt `afterCommit` reset on retry, isolated
  `runAfterCommitTasksSafely` execution (capturing post-commit failures per task without aborting
  subsequent tasks or failing an already-committed caller result), and `runWithBatchSavepoint` state
  restoration.
- `dispatchSameTxEvents.ts` - Role: schema/table/view same-tx helper; Purpose: invoke
  `ISameTxProjectionDispatcher` inside data transactions on both standalone and batch schema/table/view
  writes (with fast-exit when no targets match) and defer bus/hook post-commit tasks when running
  inside an active batch.
- `SameTxProjectionDispatcher.ts` - Role: same-tx dispatcher service; Purpose: resolve registered
  `@SameTxProjectionHandler` tokens by strict `instanceof` / explicit `eventName` matching, failing
  closed (`projection.same_tx_failed`) on missing handlers or errors (`NoopSameTxProjectionDispatcher`
  as standalone container fallback).
- `ImportRecordBatchTotals.ts` - Role: bounded import metadata; Purpose: count rows and chunks by
  table/operation without retaining payloads, preserving bulk realtime and notification policy.
- `FieldCreationSideEffectService.ts` - Role: application service; Purpose: validate cross-table field
  dependencies (via visitors) and apply side effects after field creation.
  An explicit caller `tableState` owns cumulative aggregates during multi-table creation; never seed
  over its source-table entry with the original persisted snapshot. Without it, use the current source
  aggregate rather than the loader snapshot for self-links.
- `FieldDeletionSideEffectService.ts` - Role: application service; Purpose: apply cross-table side
  effects after field deletion (e.g. remove symmetric link fields).
- `completeFieldSideEffectUpdate.ts` - Role: reciprocal-field persistence completion; Purpose: append
  explicit View column-metadata specs from the execution-time aggregate after reciprocal add/remove
  mutations, then generate lifecycle and View metadata events. Preparation keeps raw lifecycle specs
  for authorization and deletion/undo classification; sequential effects retain the latest table state.
  Link conversion still uses `RemoveSymmetricLinkFieldSpec` to preserve shared relationship storage.
  Non-Link ↔ Link type conversions use the same completion in both pre-persist creation and
  post-persist lifecycle execution. Two-way conversions re-read the persisted source aggregate
  because pre-persist creation added its reciprocal field; a one-way conversion writes no
  reciprocal, so its pre-conversion snapshot must not replace the updated aggregate.
- `ForeignTableLoaderService.ts` - Role: application service; Purpose: load foreign tables once and
  validate missing references.
- `TableDeletionSideEffectService.ts` - Role: application service; Purpose: dispatch explicit
  `OnTeableTableDeleted` reactions in other tables before deleting a table, including link-to-text
  conversion and dependent metadata cleanup.
- `RecordBatchCreationService.ts` - Role: shared record creation for upsert and linked-title
  auto-creation. Resolve field keys with one operation-local context before plugins and select-option
  side effects; never reuse it across tables or operations. Current upsert/paste callers pass IDs;
  `CreateRecordsHandler` has its own batch normalization pipeline. Empty batches build no context.
- `RecordBulkUpdateService.ts` - Role: application service; Purpose: prepare and execute selector
  or explicit-record batch updates, letting the domain model build specs/results while the service
  coordinates repository persistence, events, and undo/redo.
  Explicit updates (including transaction-bound upsert updates) reuse the already-materialized
  local update result only after resolution succeeds and returns the identical mutation spec.
  Replacement specs still rematerialize; identity reuse is not a storage no-op decision and does
  not bypass resolver validation, persistence before-images, or final response decoration.
- `UndoRedoStackService.ts` - Role: undo/redo entry stack; Purpose: persist reversible commands and
  replay them. An entry is only recordable in normal stack mode with a window, and that eligibility
  is checked before callers build undo/redo payloads; `appendEntry` re-checks the same predicate, so
  payload construction never substitutes for entry qualification. Create undo skips restoring
  payloads and Delete/Restore commands for unrecorded requests, while stored snapshots, events and
  persistence are untouched.
  Replay reserves metadata, validates both command directions and authorizes every
  selected entry before mutating any entry, then reads and executes one entry at a
  time. Completed leaf progress is global across the group. Undo visits newest
  entries first; redo visits oldest first. Results expose replay metadata rather
  than a composed payload; per-entry callbacks retain host completion effects.
- `PasteLinkAutoResolveService.ts` - Role: paste-specific link-title validation and resolution.
  Both range paste and ID-based paste must validate textual link targets before record writes;
  ID-based hosts also validate planned link columns before persisting column expansion. Clipboard
  repetition uses the final planned width, and permission-filtered updates and creates share this
  preflight. Generic typecast updates are not a substitute because unresolved titles can become
  empty links.
  Titles resolve against the link's display field (`lookupFieldId`), not only the foreign primary;
  text, numeric, and single-select display fields match their stored value, while a checkbox display
  resolves through the foreign primary like the read model. Missing values must
  still be refused when creation cannot fill the shown column (non-primary display, computed
  primary, required fields without defaults) so the user sees the reason instead of a silently
  empty cell; `paste.link_auto_create_computed_primary_unsupported` covers computed primaries
  (including auto-number) and text formulas may still resolve existing titles. Explicit record IDs
  and empty link values do not request title resolution.
  Hydration into link objects is restricted to Link fields, including streaming paste;
  other field kinds receive the original clipboard value for their normal field-specific coercion.
  A `rec` prefix alone must never turn a text cell into a link object.
  Paste callbacks receive the current batch's `Field`, resolved once per column after field
  side effects. Title mapping and update validation reuse those references; plans retain field IDs
  rather than stale field snapshots or derived type flags.
- `RecordReorderService.ts` - Role: application service; Purpose: apply batched row-order updates
  and build reorder events plus undo/redo payloads for callers that need native v2 reorder flows.
- `ImportTabularTableService.ts` - Role: application service; Purpose: shared create-table
  import workflow for parsed CSV/Excel named rows. It emits complete batch-created events instead
  of retaining per-record events on `Table`, closes source iterators on every exit, and commits
  the table's ready state after data commit but before realtime/automation consumers run.
  Unknown source totals stay unknown at preflight; the prepared table-operation policy checks
  cumulative rows before every inserted batch, so the whole-table creation limit cannot be bypassed.
- `TableQueryService.ts` - Role: application service; Purpose: common table lookup operations
  (getById, getByIdInBase, exists) used across CommandHandlers and QueryHandlers.
- `TableUpdateFlow.ts` - Role: application service; Purpose: shared table update workflow (mutate +
  persist + publish), including same-tx projection dispatch inside the data transaction (`previousTables`
  plus updated table aggregates), batch deferral when inside `withBatchTransaction`, per-attempt View
  version rollback across transaction retries, and mapping one persisted View query-default version touch
  to its filter/group/sort semantic events without consuming later mutation versions. Physical schema
  completion publishes `TableProvisionReady` after ready is committed, even when mutation events
  are deferred with `publishEvents: false`. With an outer metadata transaction, readiness and
  mutation publication wait for its commit and publish without transaction handles. Inline
  finalization may mark schema state ready inside that transaction, but its ready projection
  still waits for commit; rollback publishes neither readiness nor mutation events.
  Once ready state is committed, a failed ready projection is logged without turning the persisted
  mutation into a failed response. Lifecycle persistence failures remain errors.
- Standalone `CreateField` and `CreateFields` take the target table's exclusive schema lease
  before loading the write snapshot and hold it through schema persistence. Nested commands
  retain the owning transaction's lock order and optimistic version checks.
- `SchemaOperationRunnerService.ts` - Role: durable schema repair scheduling; Purpose: retry
  `view.version_conflict` with the existing bounded backoff because each repair reloads metadata.
  Keep optimistic version checks intact; business conflicts and unsupported repairs remain terminal.
  Exhausting the operation's configured attempt limit still makes a view conflict terminal.
- `FieldUndoRedoReplayService.ts` - Role: field snapshot replay; Purpose: restore field state through
  aggregate mutation, including transactionally locked source snapshots and reciprocal-table View
  query snapshots. Initial guards require ready tables; replay's own post-mutation reads include
  pending metadata until the owning transaction commits. Record-value replay remains a separate
  top-level domain-write transaction after metadata commit. Snapshot guards compare canonical
  field sequences rather than numeric column-order spacing. Related query restoration uses the
  Table mutator so `ViewSortUpdated` reaches standalone View realtime subscribers and audit
  consumers; `hasError` recovery still emits `FieldUpdated`.
- `ViewPluginCreationService.ts` - Role: application service; Purpose: resolve external Plugin
  definitions and prepare/install Plugin View integrations around aggregate creation.
- `ViewManualSortService.ts` - Role: application service; Purpose: execute aggregate-declared
  row-order schema preparation and stream stable row-order updates through record repositories.
- `ViewSharePasswordService.ts` - Role: application service; Purpose: replace the password in
  incoming share settings with what is stored for it. The settings are always sent whole, so the
  View's own password comes back with every other change: a hashed one stays as it is, and one
  still stored as typed is hashed for the visitors who already entered it. Only a new one is checked
  against the rules; one that undo or redo brings back was in use. The answer shows whether a typed
  password is the View's own, so handlers ask after the operation plugins let the member share it.
- `applyAttachmentPublicLinks.ts` - Role: public-link helper; Purpose: put the public links of a
  field with public links on beside the signed URLs, by cell (record, field, item id), through
  `IAttachmentUrlSignerService.publicLinks`. Links are never stored: each pass replaces what the
  items carried. Used by the read entry below and by `AttachmentValueDecoratorService`.
- `presentAttachmentCells.ts` - Role: read-path presentation entry; Purpose: present attachment
  cells as a read hands them out. One signer call signs every item, and one more gives the public
  links of cells that carry `publicAt`. URLs never come from the stored value; a cell without
  `publicAt` is signed without links. A signer error fails the result; a public-link error keeps
  the signed URLs.
- `presentRecordAttachments.ts` - Role: record-read presentation; Purpose: present the attachment
  cells of records read from a table (lookups of attachments included) through
  `presentAttachmentCells`, keyed by the read's field key type. A row without an id names no
  record, so it gets no public links. `presentRecordListAttachments` presents a list read's records
  and group headers in one signer call.
- The presentation entries are called where a read hands data out (oRPC executors, host read
  services, after the calendar cache), never inside the record query handlers: internal readers
  and caches need the stored cells.
