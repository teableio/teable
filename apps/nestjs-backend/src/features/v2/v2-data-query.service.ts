import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_ROBOT_ID, isAnonymous, isRobot } from '@teable/core';
import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { inspectMatchingPublishedQueryIndexes } from '@teable/v2-adapter-table-query-ops-postgres';
import {
  PostgresDataQueryExecutor,
  type PublishedDataQueryCatalogRead,
  type PublishedDataQueryPlan,
} from '@teable/v2-adapter-table-repository-postgres';
import type {
  ExecuteDataQueryResponseDto,
  ValidateDataQueryResponseDto,
  IEndpointResult,
} from '@teable/v2-contract-http';
import {
  executeDataQueryEndpoint,
  validateDataQueryEndpoint,
} from '@teable/v2-contract-http-implementation/data-query';
import {
  TableQueryTraceAttributes,
  TableByIdSpec,
  v2CoreTokens,
  type IExecutionContext,
  type ITableRepository,
  type Table,
  type DomainError,
  type RecordQueryPluginRunner,
  type RecordQueryPluginScope,
} from '@teable/v2-core';
import {
  DataQueryService,
  presentDataQueryAttachments,
  QueryExecutionService,
  traceDataQueryStage,
  type BoundDataQuery,
  type BoundDataQueryComposition,
  type BoundDataQueryPlan,
  type DataQueryResult,
  type IDataQueryExecutor,
} from '@teable/v2-data-query';
import type { DependencyContainer } from '@teable/v2-di';
import {
  NoopTableQueryObservationPublisher,
  v2TableOpsTokens,
  type TableQueryObservationPublisher,
} from '@teable/v2-table-query-ops';
import type { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import type { Result } from 'neverthrow';
import { err, ok } from 'neverthrow';
import { BaseConfig, type IBaseConfig } from '../../configs/base.config';
import type { IDataDbRoutingSnapshot } from '../../global/data-db-client-manager.service';
import { withPgParameterRedaction } from '../../tracing-db-context';
import type { IClsStore } from '../../types/cls';
import { signerOf } from './present-read-attachments';
import { V2ContainerService } from './v2-container.service';
import { admitDataQueryResource, type IDataQueryAdmissionDb } from './v2-data-query-admission';
import { V2DataQueryCandidateService } from './v2-data-query-candidate.service';
import { resolveDataQueryFormulaSqlOptions } from './v2-data-query-formula-sql';
import {
  dataQueryErrorResponse,
  dataQueryHostError,
  type IDataQueryRun,
} from './v2-data-query-http';
import { V2ExecutionContextFactory } from './v2-execution-context.factory';
import {
  buildPublishedQueryShape,
  publishPublishedQueryObservation,
  type PublishedQueryRevision,
  type PublishedQueryShape,
} from './v2-published-query-observation';

const presentAttachments = async (
  executed: Result<DataQueryResult, DomainError>,
  plan: BoundDataQueryPlan | undefined,
  tables: ReadonlyMap<string, Table>,
  container: DependencyContainer
): Promise<Result<DataQueryResult, DomainError>> => {
  // a call without a binding has no outputs to map back to fields
  if (executed.isErr() || !plan) return executed;
  return presentDataQueryAttachments(executed.value, plan, tables, signerOf(container));
};

function mapLibraryAdmissionError(error: unknown): unknown {
  if (
    error instanceof UnauthorizedException ||
    error instanceof NotFoundException ||
    error instanceof ForbiddenException
  ) {
    return new NotFoundException();
  }
  return error;
}

/** Authentication, resource admission and tenant placement remain host responsibilities. */
@Injectable()
export class V2DataQueryService {
  private readonly discoveryMetadata = new AsyncLocalStorage<
    Map<string, Result<Table, DomainError>>
  >();

  withLibraryDiscoveryMetadata<T>(callback: () => Promise<T>): Promise<T> {
    return this.discoveryMetadata.run(new Map(), callback);
  }

  constructor(
    private readonly containers: V2ContainerService,
    private readonly contexts: V2ExecutionContextFactory,
    private readonly cls: ClsService<IClsStore>,
    private readonly candidates: V2DataQueryCandidateService,
    @BaseConfig() private readonly baseConfig: IBaseConfig
  ) {}

  async execute(raw: unknown): Promise<IEndpointResult<ExecuteDataQueryResponseDto>> {
    return (await this.executeRun(raw)).response;
  }

  /** For the route, which reports a failure it answers 500. */
  executeRun(raw: unknown): Promise<IDataQueryRun<ExecuteDataQueryResponseDto>> {
    return this.run(raw, 'execute');
  }

  async validate(
    raw: unknown,
    authorization?: string
  ): Promise<IEndpointResult<ValidateDataQueryResponseDto>> {
    return (await this.validateRun(raw, authorization)).response;
  }

  /** For the route, which reports a failure it answers 500. */
  validateRun(
    raw: unknown,
    authorization?: string
  ): Promise<IDataQueryRun<ValidateDataQueryResponseDto>> {
    return this.cls.runWith({ ...this.cls.get(), v2PreviewReadOnly: true }, () =>
      this.run(raw, 'validate', authorization)
    );
  }

  /** Admit library requests under their actual member role and the signed Base ceiling. */
  async admitLibrary(
    baseId: string,
    write = false
  ): Promise<{ userId: string; kind: 'user' | 'app'; baseId: string }> {
    const userId = this.cls.get('user.id');
    const signedBase = this.cls.get('tempAuthBaseId');
    if (
      !userId ||
      isAnonymous(userId) ||
      (isRobot(userId) && userId !== APP_ROBOT_ID) ||
      (signedBase && signedBase !== baseId) ||
      (userId === APP_ROBOT_ID && (!signedBase || write)) ||
      this.hasLibraryExcludedContext()
    ) {
      throw new NotFoundException();
    }
    const container = await this.containers.getPreviewContainer();
    const db = container.resolve<Kysely<IDataQueryAdmissionDb>>(v2MetaDbTokens.db);
    try {
      const admission = await admitDataQueryResource(db, baseId, {
        actorId: userId,
        departmentIds: this.cls.get('organization.departments')?.map(({ id }) => id) ?? [],
        tempAuthBaseId: userId === APP_ROBOT_ID ? signedBase : undefined,
        accessTokenId: this.cls.get('accessTokenId'),
      });
      if (
        admission.template ||
        !admission.permissions.includes('base|read') ||
        (write && !admission.permissions.includes('base|save_query'))
      ) {
        throw new NotFoundException();
      }
    } catch (error) {
      throw mapLibraryAdmissionError(error);
    }
    return { userId, kind: userId === APP_ROBOT_ID ? 'app' : 'user', baseId };
  }

  private hasLibraryExcludedContext(): boolean {
    return !!(
      this.cls.get('shareViewId') ||
      this.cls.get('baseShareId') ||
      this.cls.get('baseShare') ||
      this.cls.get('template') ||
      this.cls.get('workflowContext')
    );
  }

  /**
   * The signed base a library run keeps: an App owns its base, and a script's token stays
   * confined to it under its user's roles. Any other member runs under their own roles alone.
   */
  private librarySignedBase(baseId: string, kind: 'user' | 'app'): string | undefined {
    return kind === 'app' || this.cls.get('baseScopedUserToken') ? baseId : undefined;
  }

  async validateLibrary(baseId: string, raw: unknown) {
    const principal = await this.admitLibrary(baseId);
    return this.cls.runWith(
      {
        ...this.cls.get(),
        v2PreviewReadOnly: true,
        tempAuthBaseId: this.librarySignedBase(baseId, principal.kind),
      },
      async () => (await this.run(raw, 'validate', undefined, baseId)).response
    );
  }

  async executeLibrary(
    baseId: string,
    raw: unknown,
    composition?: BoundDataQueryComposition,
    publishedQuery?: PublishedQueryRevision
  ) {
    const principal = await this.admitLibrary(baseId);
    return this.cls.runWith(
      { ...this.cls.get(), tempAuthBaseId: this.librarySignedBase(baseId, principal.kind) },
      async () =>
        (await this.run(raw, 'execute', undefined, baseId, composition, publishedQuery)).response
    );
  }

  private run(
    raw: unknown,
    operation: 'execute',
    authorization?: string,
    expectedBaseId?: string,
    composition?: BoundDataQueryComposition,
    publishedQuery?: PublishedQueryRevision
  ): Promise<IDataQueryRun<ExecuteDataQueryResponseDto>>;
  private run(
    raw: unknown,
    operation: 'validate',
    authorization?: string,
    expectedBaseId?: string
  ): Promise<IDataQueryRun<ValidateDataQueryResponseDto>>;
  private async run(
    raw: unknown,
    operation: 'execute' | 'validate',
    authorization?: string,
    expectedBaseId?: string,
    composition?: BoundDataQueryComposition,
    publishedQuery?: PublishedQueryRevision
  ): Promise<IDataQueryRun<ExecuteDataQueryResponseDto | ValidateDataQueryResponseDto>> {
    try {
      const actorId = this.cls.get('user.id');
      if (!actorId || isAnonymous(actorId)) throw new UnauthorizedException();
      const metadataContainer = await (operation === 'validate'
        ? this.containers.getPreviewContainer()
        : this.containers.getContainer());
      const context = await this.contexts.createContext(metadataContainer);
      const tables = metadataContainer.resolve<ITableRepository>(v2CoreTokens.tableRepository);
      const metaDb = metadataContainer.resolve<Kysely<IDataQueryAdmissionDb>>(v2MetaDbTokens.db);
      let routingSnapshot: IDataDbRoutingSnapshot | undefined;
      let publishObservation: (() => void) | undefined;
      const prepareObservation = (
        dataContainer: DependencyContainer,
        plan: BoundDataQueryPlan,
        query: BoundDataQuery,
        scope: RecordQueryPluginScope,
        relationExecutor = false
      ) => {
        if (!publishedQuery || composition) return undefined;
        try {
          if (!dataContainer.isRegistered(v2TableOpsTokens.observationPublisher)) return undefined;
          const publisher = dataContainer.resolve<TableQueryObservationPublisher>(
            v2TableOpsTokens.observationPublisher
          );
          if (publisher instanceof NoopTableQueryObservationPublisher) return undefined;
          const shape = buildPublishedQueryShape(
            publishedQuery,
            plan,
            query,
            scope,
            relationExecutor
          );
          if (!shape) return undefined;
          const { fields } = plan.root;
          const inspectCatalog: PublishedDataQueryCatalogRead | undefined =
            shape.publishedQuery.indexable && shape.publishedQuery.executionScope === 'unrestricted'
              ? (connection, { schema, tableName }) =>
                  inspectMatchingPublishedQueryIndexes(
                    connection,
                    schema,
                    tableName,
                    new Map(fields.map(({ fieldId, column }) => [fieldId, column])),
                    shape
                  )
              : undefined;
          return { publisher, shape, inspectCatalog };
        } catch {
          return undefined;
        }
      };
      const onSuccessfulRead = (
        observation: { publisher: TableQueryObservationPublisher; shape: PublishedQueryShape },
        executionContext: IExecutionContext,
        spaceId: string,
        table: Table,
        startedAt: number,
        sampledPlan?: Promise<PublishedDataQueryPlan | undefined>
      ) => {
        const durationMs = performance.now() - startedAt;
        const completedAt = Date.now();
        publishObservation = () =>
          publishPublishedQueryObservation(
            observation.publisher,
            executionContext,
            {
              spaceId,
              baseId: table.baseId().toString(),
              tableId: table.id().toString(),
              shape: observation.shape,
            },
            durationMs,
            completedAt,
            sampledPlan
          );
      };
      const executor: IDataQueryExecutor = {
        execute: async (executionContext, table, query, scope, binding, derived) => {
          try {
            if (!routingSnapshot) throw new Error('Query resource has not been admitted');
            const snapshot = routingSnapshot;
            const route = await traceDataQueryStage(
              executionContext,
              'routing.resolve',
              { [TableQueryTraceAttributes.SPACE_ID]: snapshot.spaceId },
              async () => ok(await this.containers.getContainerForRoutingSnapshot(snapshot))
            );
            if (route.isErr()) return err(route.error);
            const dataContainer = route.value;
            const postgres = new PostgresDataQueryExecutor(
              dataContainer.resolve(v2DataDbTokens.db),
              {
                ...resolveDataQueryFormulaSqlOptions(dataContainer),
                cursorSigningKey: this.baseConfig.dataQueryCursorSigningKey,
              }
            );
            const observation =
              !derived && binding && prepareObservation(dataContainer, binding.plan, query, scope);
            let result: Result<DataQueryResult, DomainError>;
            if (!binding || !observation) {
              result = await postgres.execute(
                executionContext,
                table,
                query,
                scope,
                binding,
                derived
              );
            } else {
              let sampledPlan: Promise<PublishedDataQueryPlan | undefined> | undefined;
              const startedAt = performance.now();
              result = await postgres.execute(
                executionContext,
                table,
                query,
                scope,
                binding,
                derived,
                (sample) => {
                  // An unsuccessful response may never publish, so handle rejections here too.
                  sampledPlan = sample.catch(() => undefined);
                },
                observation.inspectCatalog,
                observation.shape.publishedQuery
              );
              if (result.isOk()) {
                onSuccessfulRead(
                  observation,
                  executionContext,
                  snapshot.spaceId,
                  table,
                  startedAt,
                  sampledPlan
                );
              }
            }
            const tables = new Map([['root', table]]);
            return await presentAttachments(result, binding?.plan, tables, dataContainer);
          } catch (error) {
            return err(dataQueryHostError(error));
          }
        },
        executeRelation: async (executionContext, plan, derived) => {
          try {
            if (!routingSnapshot) throw new Error('Query resource has not been admitted');
            const snapshot = routingSnapshot;
            const route = await traceDataQueryStage(
              executionContext,
              'routing.resolve',
              { [TableQueryTraceAttributes.SPACE_ID]: snapshot.spaceId },
              async () => ok(await this.containers.getContainerForRoutingSnapshot(snapshot))
            );
            if (route.isErr()) return err(route.error);
            const dataContainer = route.value;
            const postgres = new PostgresDataQueryExecutor(
              dataContainer.resolve(v2DataDbTokens.db),
              {
                ...resolveDataQueryFormulaSqlOptions(dataContainer),
                cursorSigningKey: this.baseConfig.dataQueryCursorSigningKey,
              }
            );
            const observation =
              !derived &&
              prepareObservation(dataContainer, plan.plan, plan.query, plan.rootScope, true);
            let result: Result<DataQueryResult, DomainError>;
            if (!observation) {
              result = await postgres.executeRelation(executionContext, plan, derived);
            } else {
              let sampledPlan: Promise<PublishedDataQueryPlan | undefined> | undefined;
              const startedAt = performance.now();
              result = await postgres.executeRelation(
                executionContext,
                plan,
                derived,
                (sample) => {
                  sampledPlan = sample.catch(() => undefined);
                },
                observation.inspectCatalog,
                observation.shape.publishedQuery
              );
              if (result.isOk()) {
                onSuccessfulRead(
                  observation,
                  executionContext,
                  snapshot.spaceId,
                  plan.rootTable,
                  startedAt,
                  sampledPlan
                );
              }
            }
            const tables = new Map<string, Table>([
              ['root', plan.rootTable],
              ...plan.sources.map(({ alias, table }) => [alias, table] as const),
            ]);
            return await presentAttachments(result, plan.plan, tables, dataContainer);
          } catch (error) {
            return err(dataQueryHostError(error));
          }
        },
      };
      const dataQueries = new DataQueryService(
        {
          findOne: async (executionContext, specification) => {
            const key =
              operation === 'validate' && specification instanceof TableByIdSpec
                ? specification.tableId().toString()
                : undefined;
            const cache = this.discoveryMetadata.getStore();
            const table =
              (key && cache?.get(key)) || (await tables.findOne(executionContext, specification));
            if (table.isErr()) return table;
            try {
              if (expectedBaseId && table.value.baseId().toString() !== expectedBaseId) {
                throw new NotFoundException();
              }
              const admitted = await traceDataQueryStage(
                executionContext,
                'metadata.admit',
                { [TableQueryTraceAttributes.TABLE_ID]: table.value.id().toString() },
                async () =>
                  ok(
                    await admitDataQueryResource(metaDb, table.value.baseId().toString(), {
                      actorId,
                      departmentIds:
                        this.cls.get('organization.departments')?.map(({ id }) => id) ?? [],
                      tempAuthBaseId: this.cls.get('tempAuthBaseId'),
                      baseScopedUserToken: this.cls.get('baseScopedUserToken'),
                      accessTokenId: this.cls.get('accessTokenId'),
                    })
                  )
              );
              if (admitted.isErr()) return err(admitted.error);
              const admission = admitted.value;
              this.cls.set('spaceId', admission.spaceId);
              routingSnapshot = admission;
              this.cls.set('permissions', admission.permissions);
              if (admission.template) this.cls.set('template', admission.template);
              if (key) cache?.set(key, table);
              return table;
            } catch (error) {
              return err(dataQueryHostError(error));
            }
          },
        },
        metadataContainer.resolve<RecordQueryPluginRunner>(v2CoreTokens.recordQueryPluginRunner),
        executor,
        (executionContext, candidate, proof) =>
          this.candidates.prepareAuthorizedCandidate(
            executionContext,
            candidate,
            proof,
            authorization?.match(/^Bearer\s+(\S+)$/i)?.[1]
          )
      );
      const service = new QueryExecutionService(dataQueries);
      // The endpoint makes the error public and drops its diagnostics; keep the original.
      let failure: DomainError | undefined;
      const observe = <T>(result: Result<T, DomainError>) => {
        if (result.isErr()) failure = result.error;
        return result;
      };
      const response = await withPgParameterRedaction(() =>
        operation === 'validate'
          ? validateDataQueryEndpoint(context, raw, {
              validate: async (ctx, input) => observe(await service.validate(ctx, input)),
            })
          : executeDataQueryEndpoint(context, raw, {
              execute: async (ctx, input) =>
                observe(
                  await (composition
                    ? service.executeComposition(ctx, input, composition)
                    : service.execute(ctx, input))
                ),
            })
      );
      if (response.body.ok) publishObservation?.();
      return { response, failure };
    } catch (error) {
      return { response: dataQueryErrorResponse(dataQueryHostError(error)), failure: error };
    }
  }
}
