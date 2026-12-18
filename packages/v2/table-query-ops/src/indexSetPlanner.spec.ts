import { describe, expect, it } from 'vitest';

import {
  indexCandidateKey,
  indexPriorityScore,
  planRecommendedIndexSet,
  planUsesIndex,
  type IndexSetPlannerCandidate,
} from './indexSetPlanner';

const candidate = (
  input: Partial<IndexSetPlannerCandidate> & Pick<IndexSetPlannerCandidate, 'candidateId'>
): IndexSetPlannerCandidate => ({
  indexKind: 'btree',
  accessPath: 'composite',
  indexStructure: 'BTREE on status, date',
  fields: [
    { fieldId: 'fld_status', fieldDbName: 'status', role: 'filter' },
    { fieldId: 'fld_date', fieldDbName: 'date', role: 'filter' },
  ],
  coveredSourceIds: ['viw_a'],
  coveredQueryKinds: ['filter'],
  coveredShapeHashes: ['shape_a'],
  reasonCodes: ['missing_useful_index'],
  riskLevels: ['high'],
  explainStatus: 'validated',
  explainCostBefore: 100,
  explainCostAfter: 10,
  explainCostDelta: -90,
  explainCostDeltaPct: -90,
  plannerUsedIndex: true,
  ...input,
});

describe('IndexSetPlanner', () => {
  it('keeps distinct B-tree orderings even when the field sets match', () => {
    const result = planRecommendedIndexSet([
      candidate({
        candidateId: 'status_date_shop',
        fields: [
          { fieldId: 'fld_status', fieldDbName: 'status', role: 'filter' },
          { fieldId: 'fld_date', fieldDbName: 'date', role: 'filter' },
          { fieldId: 'fld_shop', fieldDbName: 'shop', role: 'sort' },
        ],
        explainCostBefore: 100,
        explainCostAfter: 20,
        explainCostDelta: -80,
        explainCostDeltaPct: -80,
      }),
      candidate({
        candidateId: 'shop_status_date',
        fields: [
          { fieldId: 'fld_shop', fieldDbName: 'shop', role: 'sort' },
          { fieldId: 'fld_status', fieldDbName: 'status', role: 'filter' },
          { fieldId: 'fld_date', fieldDbName: 'date', role: 'filter' },
        ],
        explainCostBefore: 100,
        explainCostAfter: 5,
        explainCostDelta: -95,
        explainCostDeltaPct: -95,
      }),
    ]);

    expect(result.recommendedIndexSet.map((item) => item.candidateId)).toEqual([
      'shop_status_date',
      'status_date_shop',
    ]);
    expect(result.rejectedCandidates).toEqual([]);
  });

  it('scopes identity to the table, access path, ordered field roles and formula evidence', () => {
    const field = { fieldId: 'date', role: 'sort', direction: 'asc' } as const;
    const formula = { ...field, sourceKind: 'formula_source', formulaFieldId: 'calc' } as const;
    const first = candidate({
      candidateId: 'first',
      tableId: 'tbl_a',
      accessPath: 'single_field',
      fields: [field],
    });
    const variants = [
      first,
      { ...first, candidateId: 'other_table', tableId: 'tbl_b' },
      { ...first, candidateId: 'other_path', accessPath: 'expression' },
      { ...first, candidateId: 'desc', fields: [{ ...field, direction: 'desc' as const }] },
      { ...first, candidateId: 'group', fields: [{ ...field, role: 'group' }] },
      { ...first, candidateId: 'formula', fields: [formula] },
      { ...first, candidateId: 'other_formula', fields: [{ ...formula, formulaFieldId: 'other' }] },
      { ...first, candidateId: 'skipped', fields: [{ ...formula, formulaSkippedReasons: ['or'] }] },
    ];
    expect(new Set(variants.map(indexCandidateKey)).size).toBe(variants.length);
    expect(planRecommendedIndexSet(variants).rejectedCandidates).toEqual([]);
  });

  it('keeps conflicting null placement separate for exact and left-prefix matches', () => {
    const date = { fieldId: 'date', direction: 'asc', role: 'sort' } as const;
    const first = candidate({
      candidateId: 'first',
      accessPath: 'single_field',
      fields: [{ ...date, nulls: 'first' }],
    });
    const last = candidate({
      candidateId: 'last',
      accessPath: 'single_field',
      fields: [{ ...date, nulls: 'last' }],
    });
    const composite = candidate({
      candidateId: 'composite',
      fields: [...last.fields, { fieldId: 'category' }],
    });
    const result = planRecommendedIndexSet([first, last, composite]);
    expect(result.recommendedIndexSet.map((item) => item.candidateId)).toEqual([
      'first',
      'composite',
    ]);
    expect(result.rejectedCandidates).toMatchObject([
      { candidate: { candidateId: 'last' }, coveredByCandidateId: 'composite' },
    ]);
  });

  it('keeps unresolved fields separate instead of deduplicating by a placeholder name', () => {
    const result = planRecommendedIndexSet([
      candidate({ candidateId: 'a', fields: [{}] }),
      candidate({ candidateId: 'b', fields: [{}] }),
    ]);
    expect(result.recommendedIndexSet.map((item) => item.candidateId)).toEqual(['a', 'b']);
  });

  it('merges duplicate and left-prefix evidence once into a deterministic surviving composite', () => {
    const full = candidate({ candidateId: 'full', requestCount: 10, totalDurationMs: 80 });
    const duplicate = candidate({
      candidateId: 'other',
      coveredSourceIds: ['viw_b'],
      requestCount: 10,
      totalDurationMs: 80,
      riskLevels: ['medium'],
    });
    const prefix = candidate({
      candidateId: 'prefix',
      accessPath: 'single_field',
      fields: full.fields.slice(0, 1),
      coveredSourceIds: ['viw_b', 'viw_c'],
      coveredQueryKinds: ['count'],
      reasonCodes: ['high_latency'],
      coveredShapeHashes: ['shape_b'],
      requestCount: 5,
      totalDurationMs: 40,
    });
    const result = planRecommendedIndexSet([duplicate, prefix, full]);
    expect(result).toEqual(planRecommendedIndexSet([full, prefix, duplicate]));
    expect(indexPriorityScore(result.recommendedIndexSet[0])).toBe(indexPriorityScore(full));
    expect(result.recommendedIndexSet).toMatchObject([
      {
        candidateId: 'full',
        coveredCandidateIds: ['full', 'other', 'prefix'],
        coveredSourceIds: ['viw_a', 'viw_b', 'viw_c'],
        coveredQueryKinds: ['count', 'filter'],
        coveredShapeHashes: ['shape_a', 'shape_b'],
        reasonCodes: ['high_latency', 'missing_useful_index'],
        riskLevels: ['high', 'medium'],
        requestCount: 15,
        totalDurationMs: 120,
      },
    ]);
    expect(result.rejectedCandidates).toMatchObject([
      { candidate: { candidateId: 'other' }, coveredByCandidateId: 'full' },
      { candidate: { candidateId: 'prefix' }, coveredByCandidateId: 'full' },
    ]);
  });

  it('does not infer missing composite storage from a smaller prefix or count unknown traffic twice', () => {
    const full = candidate({ candidateId: 'full', requestCount: 12, coveredShapeHashes: [] });
    const prefix = candidate({
      candidateId: 'prefix',
      accessPath: 'single_field',
      fields: full.fields.slice(0, 1),
      estimatedBytes: 1024,
      requestCount: 10,
    });
    const [merged] = planRecommendedIndexSet([full, prefix]).recommendedIndexSet;
    expect(merged.requestCount).toBe(12);
    expect(merged.estimatedBytes).toBeUndefined();
    expect(merged.totalDurationMs).toBeUndefined();
    const duplicate = candidate({ candidateId: 'copy', estimatedBytes: 4096 });
    const [withEstimate] = planRecommendedIndexSet([prefix, duplicate, full]).recommendedIndexSet;
    expect(withEstimate.estimatedBytes).toBe(4096);
  });

  it('retains prefixes when the composite lacks evidence, is unused or uses a different method', () => {
    const full = candidate({ candidateId: 'full' });
    const prefix = candidate({
      candidateId: 'prefix',
      accessPath: 'single_field',
      fields: full.fields.slice(0, 1),
    });
    for (const other of [
      { ...full, explainStatus: 'failed' as const },
      { ...full, plannerUsedIndex: false },
      { ...full, plannerUsedIndex: undefined },
      { ...full, nextAction: 'no_index_change' },
    ]) {
      const result = planRecommendedIndexSet([prefix, other]);
      expect(result.recommendedIndexSet).toMatchObject([
        { candidateId: 'prefix', coveredCandidateIds: ['prefix'] },
      ]);
    }
    const different = planRecommendedIndexSet([
      { ...prefix, indexKind: 'gin_trgm' },
      { ...full, indexKind: 'gin_trgm' },
    ]);
    expect(different.rejectedCandidates).toEqual([]);
    const reverse = planRecommendedIndexSet([
      prefix,
      { ...full, fields: [...full.fields].reverse() },
    ]);
    expect(reverse.rejectedCandidates).toEqual([]);
  });

  it('ranks validated savings by workload and discounts storage and write overhead', () => {
    const hot = candidate({
      candidateId: 'hot',
      requestCount: 50,
      totalDurationMs: 10_000,
      estimatedBytes: 1024,
      explainCostAfter: 65,
      explainCostDelta: -35,
      explainCostDeltaPct: -35,
    });
    const cold = candidate({
      candidateId: 'cold',
      tableId: 'tbl_other',
      coveredSourceIds: ['viw_x', 'viw_y', 'viw_z'],
      requestCount: 1,
      estimatedBytes: 1024,
    });
    const result = planRecommendedIndexSet([cold, hot]);
    expect(result.recommendedIndexSet.map((item) => item.candidateId)).toEqual(['hot', 'cold']);
    for (const costlier of [
      { ...hot, estimatedBytes: undefined },
      { ...hot, estimatedBytes: 512 * 1024 * 1024 },
      { ...hot, accessPath: 'expression' },
      { ...hot, fields: [...hot.fields, { fieldId: 'extra' }] },
      { ...hot, totalDurationMs: 100 },
    ]) {
      expect(indexPriorityScore(costlier)).toBeLessThan(indexPriorityScore(hot));
    }
    expect(indexPriorityScore({ ...hot, explainStatus: 'skipped' })).toBe(0);
    expect(indexPriorityScore({ ...hot, plannerUsedIndex: false })).toBe(0);
    expect(indexPriorityScore({ ...hot, requestCount: 0 })).toBe(0);
  });

  it('weights savings only by traffic represented by the validated query', () => {
    const view = candidate({
      candidateId: 'view',
      requestCount: 10_000,
      totalDurationMs: 50_000_000,
      validatedRequestCount: 1,
      validatedDurationMs: 0,
    });
    const measured = candidate({ candidateId: 'measured', tableId: 'other', requestCount: 2 });
    const prefix = candidate({
      candidateId: 'prefix',
      accessPath: 'single_field',
      fields: view.fields.slice(0, 1),
      coveredShapeHashes: ['shape_b'],
      requestCount: 500,
      totalDurationMs: 15_000,
    });
    const result = planRecommendedIndexSet([view, measured, prefix]);
    expect(result.recommendedIndexSet).toMatchObject([
      { candidateId: 'measured' },
      { candidateId: 'view', requestCount: 10_500, totalDurationMs: 50_015_000 },
    ]);
    expect(indexPriorityScore(result.recommendedIndexSet[1])).toBe(
      indexPriorityScore(candidate({ candidateId: 'view-only' }))
    );
    expect(indexPriorityScore({ ...view, validatedRequestCount: 0 })).toBe(0);
  });

  it('attributes improvements only to the exact candidate in an EXPLAIN plan node', () => {
    const name = '<321>btree_status';
    const plan = [{ Plan: { Plans: [{ 'Index Name': 'existing' }, { 'Index Name': name }] } }];
    expect(planUsesIndex(plan, name)).toBe(true);
    expect(planUsesIndex(plan, '<321>btree')).toBe(false);
    expect(planUsesIndex({ Plan: { Filter: name, 'Index Name': 'existing' } }, name)).toBe(false);
    expect(planUsesIndex({ Plan: { 'Index Name': '' } }, '')).toBe(false);
  });

  it('does not promote a stale improvement when the measured plan has regressed', () => {
    const stale = candidate({ candidateId: 'stale', explainCostAfter: 120 });
    expect(indexPriorityScore(stale)).toBe(0);
    expect(planRecommendedIndexSet([stale]).rejectedCandidates).toMatchObject([
      { rejectionReason: 'cost_not_improved' },
    ]);
  });

  it('downgrades a low-value plan improvement to manual investigation', () => {
    const result = planRecommendedIndexSet([
      candidate({
        candidateId: 'low_value',
        explainCostBefore: 2.6,
        explainCostAfter: 2.2,
        explainCostDelta: -0.4,
        explainCostDeltaPct: -15.38,
      }),
    ]);

    expect(result.recommendedIndexSet).toEqual([]);
    expect(result.rejectedCandidates).toMatchObject([
      {
        candidate: { candidateId: 'low_value' },
        nextAction: 'manual_investigation',
        rejectionReason: 'low_absolute_cost_improvement',
      },
    ]);
  });

  it('rejects validated candidates when the planner does not use the index', () => {
    const result = planRecommendedIndexSet([
      candidate({
        candidateId: 'unused_index',
        plannerUsedIndex: false,
        explainCostBefore: 100,
        explainCostAfter: 20,
        explainCostDelta: -80,
        explainCostDeltaPct: -80,
      }),
    ]);

    expect(result.recommendedIndexSet).toEqual([]);
    expect(result.rejectedCandidates).toMatchObject([
      {
        candidate: { candidateId: 'unused_index' },
        nextAction: 'candidate_not_recommended',
        rejectionReason: 'planner_did_not_use_index',
      },
    ]);
  });
});
