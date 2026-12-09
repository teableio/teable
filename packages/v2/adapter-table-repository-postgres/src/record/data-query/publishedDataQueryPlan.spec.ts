import { describe, expect, it } from 'vitest';

import { projectPublishedDataQueryPlan } from './publishedDataQueryPlan';

const relation = { schema: 'tenant', tableName: 'records' };
const scan = {
  'Node Type': 'Index Scan',
  'Relation Name': relation.tableName,
  Schema: relation.schema,
  'Plan Rows': 20,
  'Index Name': 'records_candidate_idx',
  'Index Cond': "city = 'private'",
};

const plan = (root: Record<string, unknown>) => [{ Plan: root }];

describe('projectPublishedDataQueryPlan', () => {
  it('uses the main scan of the exact relation and emits only numeric and enum evidence', () => {
    const unrelated = { ...scan, Schema: 'another_tenant', 'Plan Rows': 1000 };
    const subplan = { ...scan, 'Parent Relationship': 'SubPlan', 'Plan Rows': 1000 };
    const document = plan({ 'Total Cost': 9, Plans: [unrelated, subplan, scan] });
    expect(projectPublishedDataQueryPlan(document, relation, ['records_candidate_idx'])).toEqual({
      scan: 'index',
      estimatedRows: 20,
      totalCost: 9,
      matchingIndexUsed: true,
    });
    expect(projectPublishedDataQueryPlan(document, relation, ['different_idx'])).toMatchObject({
      matchingIndexUsed: false,
    });
    expect(
      projectPublishedDataQueryPlan(plan({ Plans: [unrelated, subplan] }), relation)
    ).toBeUndefined();
  });

  it('omits selectivity for per-worker estimates and discards ambiguous scans', () => {
    const document = plan({ 'Node Type': 'Gather', 'Total Cost': 9, Plans: [scan] });
    expect(projectPublishedDataQueryPlan(document, relation)).toEqual({
      scan: 'index',
      totalCost: 9,
    });
    expect(projectPublishedDataQueryPlan(plan({ Plans: [scan, scan] }), relation)).toBeUndefined();
  });

  it('recognizes a matching bitmap index for the selected heap scan', () => {
    const bitmap = {
      ...scan,
      'Node Type': 'Bitmap Heap Scan',
      'Index Name': undefined,
      Plans: [
        {
          'Node Type': 'BitmapAnd',
          Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'records_candidate_idx' }],
        },
      ],
    };
    expect(
      projectPublishedDataQueryPlan(plan(bitmap), relation, ['records_candidate_idx'])
    ).toEqual({
      scan: 'index',
      estimatedRows: 20,
      matchingIndexUsed: true,
    });
  });
});
