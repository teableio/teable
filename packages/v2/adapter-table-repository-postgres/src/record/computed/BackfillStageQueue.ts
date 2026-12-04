import type { Field, FieldId, Table } from '@teable/v2-core';

import type { ComputedDependencyEdge } from './ComputedUpdatePlanner';

export type BackfillStage = { table: Table; fields: ReadonlyArray<Field> };

/**
 * Backfills of one cascade that wait for the outbox, as chains of stages.
 *
 * A stage joins the chains it reads from, so it starts only when they are done. Stages that do not
 * read from each other stay in separate chains and can run side by side.
 */
export class BackfillStageQueue {
  private stageChains: BackfillStage[][] = [];

  constructor(private readonly edges: ReadonlyArray<ComputedDependencyEdge>) {}

  get chains(): ReadonlyArray<ReadonlyArray<BackfillStage>> {
    return this.stageChains;
  }

  /** Whether the stage reads values that a queued one has yet to write. */
  blocks(stage: BackfillStage): boolean {
    return this.sourcesOf(stage).length > 0;
  }

  add(stage: BackfillStage): void {
    const sources = this.sourcesOf(stage);
    this.stageChains = [
      ...this.stageChains.filter((chain) => !sources.includes(chain)),
      [...sources.flat(), stage],
    ];
  }

  private sourcesOf(stage: BackfillStage): BackfillStage[][] {
    return this.stageChains.filter((chain) =>
      chain.some((earlier) => this.readsFrom(stage, earlier))
    );
  }

  private readsFrom(stage: BackfillStage, earlier: BackfillStage): boolean {
    // The plan has no edges for formulas over their own record.
    if (stage.table.id().equals(earlier.table.id())) return true;
    return this.edges.some(
      (edge) =>
        edge.fromTableId.equals(earlier.table.id()) &&
        edge.toTableId.equals(stage.table.id()) &&
        includesAnyField(earlier.fields, edge.propagationSourceFieldIds ?? [edge.fromFieldId]) &&
        includesAnyField(stage.fields, edge.propagationTargetFieldIds ?? [edge.toFieldId])
    );
  }
}

const includesAnyField = (
  fields: ReadonlyArray<Field>,
  fieldIds: ReadonlyArray<FieldId>
): boolean => fields.some((field) => fieldIds.some((fieldId) => fieldId.equals(field.id())));
