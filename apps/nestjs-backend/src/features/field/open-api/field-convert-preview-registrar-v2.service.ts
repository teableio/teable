import { Injectable } from '@nestjs/common';
import {
  createFieldConvertPreviewRegistration,
  FieldConvertPreviewPlanner,
  PreviewPlannerRegistry,
  v2CommandExplainTokens,
} from '@teable/v2-command-explain';
import {
  type FieldConversionPreparationService,
  type ITableRecordAggregationQueryRepository,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { err } from 'neverthrow';
import { fieldPreviewSource } from '../../v2/v2-field-preview-input';
import {
  V2ProjectionRegistrar,
  type IV2ProjectionRegistrar,
} from '../../v2/v2-projection-registrar';
import { FieldOpenApiV2Service } from './field-open-api-v2.service';

/** CE keeps the core filled-cell count. EE supplies its own higher-priority, count-free planner. */
@V2ProjectionRegistrar()
@Injectable()
export class FieldConvertPreviewRegistrar implements IV2ProjectionRegistrar {
  constructor(private readonly fields: FieldOpenApiV2Service) {}

  registerProjections(container: DependencyContainer): void {
    const registry = container.resolve<PreviewPlannerRegistry>(
      v2CommandExplainTokens.previewPlannerRegistry
    );
    const preparation = container.resolve<FieldConversionPreparationService>(
      v2CoreTokens.fieldConversionPreparationService
    );
    const aggregationRepository = container.resolve<ITableRecordAggregationQueryRepository>(
      v2CoreTokens.tableRecordQueryRepository
    );
    const planner = new FieldConvertPreviewPlanner(preparation, aggregationRepository);
    const core = createFieldConvertPreviewRegistration(planner);
    const registration = registry.registerHost({
      ...core,
      priority: 10,
      parseInput: (input: unknown) =>
        core.parseInput(input).map((command) => ({ command, table: fieldPreviewSource(input) })),
      planner: {
        operation: 'field.convert',
        concerns: ['authority'],
        plannerVersion: 'field-convert-ce-v2',
        executionPath: planner.executionPath,
        preview: async (context, { command, table }) => {
          const facts = await preparation.prepare(context, command, {
            table,
            aggregationRepository,
          });
          if (facts.isErr()) return err(facts.error);
          const plan = planner.previewPrepared(facts.value);
          if (plan.isErr()) return plan;
          const checks = await this.fields.conversionRiskChecks(container, context, facts.value);
          return plan.map((value) => ({ ...value, hostChecks: checks }));
        },
      },
    });
    if (registration.isErr()) throw new Error(registration.error.message);
  }
}
