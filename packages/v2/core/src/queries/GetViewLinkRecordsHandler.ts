import { inject, injectable } from '@teable/v2-di';
import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { mergeOrderBy, resolveGroupByToOrderBy, resolveOrderBy } from '../commands/shared/orderBy';
import { domainError, isNotFoundError, type DomainError } from '../domain/shared/DomainError';
import type { ViewLinkRecordsQueryPlan } from '../domain/table/methods/createViewLinkRecordsQueryPlan';
import type { RecordByIdsSpec } from '../domain/table/records/specs/RecordByIdsSpec';
import type { IncomingLinkHostCondition } from '../domain/table/records/specs/IncomingLinkSelectedSpec';
import { RecordConditionSpecBuilder } from '../domain/table/records/specs/RecordConditionSpecBuilder';
import { TableRecord } from '../domain/table/records/TableRecord';
import { Table } from '../domain/table/Table';
import type { IExecutionContext } from '../ports/ExecutionContext';
import * as TableRecordQueryRepositoryPort from '../ports/TableRecordQueryRepository';
import * as TableRepositoryPort from '../ports/TableRepository';
import { v2CoreTokens } from '../ports/tokens';
import { GetViewLinkRecordsQuery } from './GetViewLinkRecordsQuery';
import { QueryHandler, type IQueryHandler } from './QueryHandler';
import type { RecordFilter } from './RecordFilterDto';
import {
  buildRecordConditionSpec,
  replaceCurrentUserTagInFilter,
  sanitizeRecordFilter,
} from './RecordFilterMapper';
import { RecordSearch, resolveVisibleRowSearch } from './RecordSearch';

/** Compose the same selector predicate for picker reads and bounded write admission reads. */
export function buildViewLinkTargetConditionSpec(
  context: IExecutionContext,
  plan: ViewLinkRecordsQueryPlan,
  sourceTable: Table,
  targetTable: Table,
  options: {
    hostCondition?: IncomingLinkHostCondition;
    /** Already held exclusive targets: apply both picker filters to this bounded selection. */
    currentSelection?: RecordByIdsSpec;
    savedViewFilter?: RecordFilter | null;
  }
) {
  return safeTry(function* () {
    const actorId = context.actorId.toString();
    const selection =
      options.currentSelection ?? (yield* plan.selectionSpec(sourceTable, targetTable, options));
    const linkFilter = yield* plan.linkFilterSpec(targetTable, actorId);
    const savedViewFilter = yield* sanitizeRecordFilter(
      targetTable,
      replaceCurrentUserTagInFilter(targetTable, options.savedViewFilter, actorId)
    );
    const savedViewSpec = savedViewFilter
      ? yield* buildRecordConditionSpec(targetTable, savedViewFilter)
      : undefined;
    const builder = RecordConditionSpecBuilder.create();
    let hasSpec = false;
    for (const spec of [selection, linkFilter, savedViewSpec]) {
      if (spec) {
        builder.addConditionSpec(spec);
        hasSpec = true;
      }
    }
    return ok(hasSpec ? yield* builder.build() : undefined);
  });
}

export type ViewLinkRecord = {
  readonly id: string;
  readonly title?: string;
};

export class GetViewLinkRecordsResult {
  private constructor(readonly records: ReadonlyArray<ViewLinkRecord>) {}

  static create(records: ReadonlyArray<ViewLinkRecord>): GetViewLinkRecordsResult {
    return new GetViewLinkRecordsResult(records);
  }
}

@QueryHandler(GetViewLinkRecordsQuery)
@injectable()
export class GetViewLinkRecordsHandler implements IQueryHandler<
  GetViewLinkRecordsQuery,
  GetViewLinkRecordsResult
> {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: TableRecordQueryRepositoryPort.ITableRecordQueryRepository
  ) {}

  async handle(
    context: IExecutionContext,
    query: GetViewLinkRecordsQuery
  ): Promise<Result<GetViewLinkRecordsResult, DomainError>> {
    return safeTry<GetViewLinkRecordsResult, DomainError>(
      async function* (this: GetViewLinkRecordsHandler) {
        const sourceSpec = yield* Table.specs()
          .byId(query.tableId)
          .withViewId(query.viewId)
          .build();
        const sourceTable = yield* (await this.tableRepository.findOne(context, sourceSpec)).mapErr(
          (error) =>
            isNotFoundError(error)
              ? domainError.notFound({
                  code: 'view.not_found',
                  message: `View not found: ${query.viewId.toString()}`,
                })
              : error
        );
        const plan = yield* sourceTable.createViewLinkRecordsQueryPlan({
          viewId: query.viewId,
          fieldId: query.fieldId,
          requestType: query.requestType,
          includeHiddenFields: query.includeHiddenFields,
        });
        // The selected records are read off host rows, which a share without records hides.
        if (!query.includeRecords && plan.selectionType === 'selected') {
          return ok(GetViewLinkRecordsResult.create([]));
        }

        const targetSpecBuilder = Table.specs().byId(plan.foreignTableId());
        const filterByViewId = plan.filterByViewId();
        if (filterByViewId) targetSpecBuilder.withViewId(filterByViewId);
        const targetSpec = yield* targetSpecBuilder.build();
        const targetTable = yield* (await this.tableRepository.findOne(context, targetSpec)).mapErr(
          (error) => {
            if (!isNotFoundError(error)) return error;
            return filterByViewId
              ? domainError.notFound({
                  code: 'view.not_found',
                  message: `View not found: ${filterByViewId.toString()}`,
                })
              : domainError.notFound({
                  code: 'table.not_found',
                  message: `Table not found: ${plan.foreignTableId().toString()}`,
                });
          }
        );
        yield* plan.validateTargetTable(targetTable);

        // A shared view's link picker must not reveal foreign records linked
        // only from host rows the view filter hides: turn the source view's
        // filter into a host-side condition of the selection spec.
        let hostCondition: IncomingLinkHostCondition | undefined;
        if (query.applySourceViewFilter && plan.selectionType === 'selected') {
          const sourceView = yield* sourceTable.getView(query.viewId);
          const sourceDefaults = yield* sourceView.queryDefaults();
          const sourceFilter = replaceCurrentUserTagInFilter(
            sourceTable,
            sourceDefaults.filter(),
            context.actorId.toString()
          );
          const sanitizedSourceFilter = yield* sanitizeRecordFilter(sourceTable, sourceFilter);
          if (sanitizedSourceFilter) {
            hostCondition = yield* buildRecordConditionSpec(sourceTable, sanitizedSourceFilter);
          }
        }

        let orderBy: TableRecordQueryRepositoryPort.ITableRecordQueryOptions['orderBy'];
        let savedViewFilter: RecordFilter | null | undefined;
        if (filterByViewId) {
          const targetView = yield* targetTable.getView(filterByViewId);
          const defaults = yield* targetView.queryDefaults();
          savedViewFilter = defaults.filter();
          const effectiveSort = defaults.manualSort() ? [] : defaults.sort();
          orderBy = mergeOrderBy(
            yield* resolveGroupByToOrderBy(defaults.group()),
            yield* resolveOrderBy(effectiveSort, targetTable, defaults.group()),
            filterByViewId.toString()
          );
        } else {
          orderBy = mergeOrderBy(undefined, undefined, undefined);
        }

        const conditionSpec = yield* buildViewLinkTargetConditionSpec(
          context,
          plan,
          sourceTable,
          targetTable,
          { hostCondition, savedViewFilter }
        );
        const search = resolveVisibleRowSearch(
          RecordSearch.fromOptionalTuple(
            query.search ? [query.search, plan.lookupFieldId().toString(), true] : undefined
          ),
          [plan.lookupFieldId()]
        );
        const records = yield* await this.tableRecordQueryRepository.find(
          context,
          targetTable,
          conditionSpec,
          {
            mode: 'stored',
            pagination: query.pagination,
            orderBy,
            projectionFieldIds: [plan.lookupFieldId()],
            search,
            includeTotal: false,
          }
        );

        const result: ViewLinkRecord[] = [];
        for (const record of records.records) {
          const domainRecord = yield* TableRecord.fromRawFieldValues({
            id: record.id,
            tableId: targetTable.id(),
            fields: record.fields,
          });
          const title = yield* domainRecord.displayValue(targetTable, plan.lookupFieldId());
          result.push(title == null ? { id: record.id } : { id: record.id, title });
        }
        return ok(GetViewLinkRecordsResult.create(result));
      }.bind(this)
    );
  }
}
