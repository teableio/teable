import { BaseId, FieldName, Table, TableId, TableName } from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import { BackfillStageQueue, type BackfillStage } from './BackfillStageQueue';
import type { ComputedDependencyEdge } from './ComputedUpdatePlanner';

const createTable = (name: string): Table => {
  const builder = Table.builder()
    .withBaseId(BaseId.generate()._unsafeUnwrap())
    .withId(TableId.generate()._unsafeUnwrap())
    .withName(TableName.create(name)._unsafeUnwrap());
  for (const fieldName of ['First', 'Second', 'Third']) {
    builder.field().singleLineText().withName(FieldName.create(fieldName)._unsafeUnwrap()).done();
  }
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const stage = (table: Table, ...fieldIndexes: number[]): BackfillStage => ({
  table,
  fields: fieldIndexes.map((index) => table.getFields()[index]!),
});

/** The target fields read from the source fields. */
const edge = (source: BackfillStage, target: BackfillStage): ComputedDependencyEdge => ({
  fromFieldId: source.fields[0]!.id(),
  toFieldId: target.fields[0]!.id(),
  propagationSourceFieldIds: source.fields.map((field) => field.id()),
  propagationTargetFieldIds: target.fields.map((field) => field.id()),
  fromTableId: source.table.id(),
  toTableId: target.table.id(),
  order: 0,
});

const describeChains = (queue: BackfillStageQueue): string[] =>
  queue.chains.map((chain) =>
    chain
      .map(
        ({ table, fields }) =>
          `${table.name().toString()}(${fields.map((field) => field.name().toString()).join(',')})`
      )
      .join(' > ')
  );

describe('BackfillStageQueue', () => {
  const a = createTable('A');
  const b = createTable('B');
  const c = createTable('C');

  it('lines a stage up behind the one it reads from, however many tables lie in between', () => {
    const queue = new BackfillStageQueue([
      edge(stage(a, 0, 1), stage(b, 0, 1)),
      edge(stage(b, 1), stage(c, 0)),
    ]);

    expect(queue.blocks(stage(a, 0, 1))).toBe(false);
    queue.add(stage(a, 0, 1));
    expect(queue.blocks(stage(b, 1))).toBe(true);
    queue.add(stage(b, 1));
    expect(queue.blocks(stage(c, 0))).toBe(true);
    queue.add(stage(c, 0));

    expect(describeChains(queue)).toEqual(['A(First,Second) > B(Second) > C(First)']);
  });

  it('keeps stages apart that do not read from each other', () => {
    const queue = new BackfillStageQueue([
      edge(stage(a, 0), stage(b, 0)),
      // Another field of the queued table, another target field and the opposite direction.
      edge(stage(a, 2), stage(c, 0)),
      edge(stage(a, 0), stage(c, 2)),
      edge(stage(c, 0), stage(a, 0)),
    ]);

    queue.add(stage(a, 0));
    expect(queue.blocks(stage(c, 0))).toBe(false);
    queue.add(stage(c, 0));

    expect(describeChains(queue)).toEqual(['A(First)', 'C(First)']);
  });

  it('joins the chains a stage reads from and leaves the others alone', () => {
    const d = createTable('D');
    const queue = new BackfillStageQueue([
      edge(stage(a, 0), stage(d, 0)),
      edge(stage(b, 0), stage(d, 0)),
    ]);

    queue.add(stage(a, 0));
    queue.add(stage(c, 0));
    queue.add(stage(b, 0));
    queue.add(stage(d, 0));

    expect(describeChains(queue)).toEqual(['C(First)', 'A(First) > B(First) > D(First)']);
  });

  it('keeps the order within a table, whose formulas have no edges in the plan', () => {
    const queue = new BackfillStageQueue([]);

    queue.add(stage(a, 0, 1));
    expect(queue.blocks(stage(a, 2))).toBe(true);
    queue.add(stage(a, 2));

    expect(describeChains(queue)).toEqual(['A(First,Second) > A(Third)']);
  });
});
