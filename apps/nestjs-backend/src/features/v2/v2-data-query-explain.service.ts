import { Injectable, UnauthorizedException } from '@nestjs/common';
import { isAnonymous } from '@teable/core';
import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { PostgresDataQueryExplainer } from '@teable/v2-adapter-table-repository-postgres';
import {
  explainDataQueryResponseDtoSchema,
  mapDomainErrorToHttpError,
  mapDomainErrorToHttpStatus,
  type ExplainDataQueryResponseDto,
  type IEndpointResult,
} from '@teable/v2-contract-http';
import { explainDataQueryEndpoint } from '@teable/v2-contract-http-implementation/data-query-explain';
import {
  TableQueryTraceAttributes,
  v2CoreTokens,
  type DomainError,
  type ITableRepository,
  type RecordQueryPluginRunner,
} from '@teable/v2-core';
import {
  DataQueryExplainService,
  QueryExplainExecutionService,
  traceDataQueryStage,
  type IDataQueryExplainer,
} from '@teable/v2-data-query';
import type { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { err, ok } from 'neverthrow';
import { BaseConfig, type IBaseConfig } from '../../configs/base.config';
import type { IDataDbRoutingSnapshot } from '../../global/data-db-client-manager.service';
import { withPgParameterRedaction } from '../../tracing-db-context';
import type { IClsStore } from '../../types/cls';
import { V2ContainerService } from './v2-container.service';
import { admitDataQueryResource, type IDataQueryAdmissionDb } from './v2-data-query-admission';
import { resolveDataQueryFormulaSqlOptions } from './v2-data-query-formula-sql';
import { dataQueryHostError, type IDataQueryRun } from './v2-data-query-http';
import { V2ExecutionContextFactory } from './v2-execution-context.factory';

const explainErrorResponse = (
  error: Parameters<typeof mapDomainErrorToHttpError>[0]
): IEndpointResult<ExplainDataQueryResponseDto> => ({
  status: mapDomainErrorToHttpStatus(error),
  body: explainDataQueryResponseDtoSchema.parse({
    ok: false,
    error: mapDomainErrorToHttpError(error),
  }),
});

/**
 * Same host admission, tenant routing and identity as execute. Explain adds no
 * route-level authority: it cannot read rows and exposes caller-scoped SQL only.
 */
@Injectable()
export class V2DataQueryExplainService {
  constructor(
    private readonly containers: V2ContainerService,
    private readonly contexts: V2ExecutionContextFactory,
    private readonly cls: ClsService<IClsStore>,
    @BaseConfig() private readonly baseConfig: IBaseConfig
  ) {}

  /** For the route, which reports a failure it answers 500. */
  async explainRun(raw: unknown): Promise<IDataQueryRun<ExplainDataQueryResponseDto>> {
    try {
      const actorId = this.cls.get('user.id');
      if (!actorId || isAnonymous(actorId)) throw new UnauthorizedException();
      const metadataContainer = await this.containers.getContainer();
      const context = await this.contexts.createContext(metadataContainer);
      const tables = metadataContainer.resolve<ITableRepository>(v2CoreTokens.tableRepository);
      const metaDb = metadataContainer.resolve<Kysely<IDataQueryAdmissionDb>>(v2MetaDbTokens.db);
      let routingSnapshot: IDataDbRoutingSnapshot | undefined;
      const explainer: IDataQueryExplainer = {
        explain: async (executionContext, table, query, scope, binding) => {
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
            return await new PostgresDataQueryExplainer(dataContainer.resolve(v2DataDbTokens.db), {
              ...resolveDataQueryFormulaSqlOptions(dataContainer),
              cursorSigningKey: this.baseConfig.dataQueryCursorSigningKey,
            }).explain(executionContext, table, query, scope, binding);
          } catch (error) {
            return err(dataQueryHostError(error));
          }
        },
        explainRelation: async (executionContext, plan) => {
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
            return await new PostgresDataQueryExplainer(dataContainer.resolve(v2DataDbTokens.db), {
              ...resolveDataQueryFormulaSqlOptions(dataContainer),
              cursorSigningKey: this.baseConfig.dataQueryCursorSigningKey,
            }).explainRelation(executionContext, plan);
          } catch (error) {
            return err(dataQueryHostError(error));
          }
        },
      };
      const explainService = new DataQueryExplainService(
        {
          findOne: async (executionContext, specification) => {
            const table = await tables.findOne(executionContext, specification);
            if (table.isErr()) return table;
            try {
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
              return table;
            } catch (error) {
              return err(dataQueryHostError(error));
            }
          },
        },
        metadataContainer.resolve<RecordQueryPluginRunner>(v2CoreTokens.recordQueryPluginRunner),
        explainer
      );
      const service = new QueryExplainExecutionService(explainService);
      // The endpoint makes the error public and drops its diagnostics; keep the original.
      let failure: DomainError | undefined;
      const response = await withPgParameterRedaction(() =>
        explainDataQueryEndpoint(context, raw, {
          explain: async (ctx, input) => {
            const result = await service.explain(ctx, input);
            if (result.isErr()) failure = result.error;
            return result;
          },
        })
      );
      return { response, failure };
    } catch (error) {
      return { response: explainErrorResponse(dataQueryHostError(error)), failure: error };
    }
  }
}
