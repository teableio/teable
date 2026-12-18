import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { TableQueryOpsIndexPlanSummary } from '../services/TableQueryOps';
import { buildRecommendedIndexes, buildRecommendedIndexSet } from './TableQueryOpsLive';

describe('TableQueryOpsLive saved-view index planning', () => {
  it('validates both sort directions and keeps the useful prefix if a composite fails', () => {
    const date = { fieldId: 'date', role: 'sort', direction: 'asc' } as const;
    const prefix = {
      indexKey: 'date_asc',
      indexKind: 'btree',
      accessPath: 'single_field',
      fields: [date],
      indexStructure: 'BTREE on date ASC',
      reason: 'sort',
    };
    const indexPlan: TableQueryOpsIndexPlanSummary = {
      queryKind: 'list',
      shapeHash: 'shape',
      riskLevel: 'high',
      riskScore: 80,
      reasonCodes: ['missing_useful_index'],
      candidateIndexes: [
        prefix,
        { ...prefix, indexKey: 'date_desc', fields: [{ ...date, direction: 'desc' }] },
        {
          ...prefix,
          indexKey: 'date_status',
          accessPath: 'composite',
          fields: [date, { fieldId: 'status', role: 'sort' }],
        },
      ],
      shapeSummary: { filterFields: [], sortFields: [], formulaFields: [] },
      physicalStats: { estimatedRows: 10_000 },
      indexState: 'missing',
      existingIndexStructures: [],
      candidateIndexStructures: [],
      abnormalIndexes: [],
      hypotheticalIndexStatements: [],
      nextAction: 'review_or_accept_candidate_index',
    };
    const indexes = buildRecommendedIndexes([{ source: 'viw', indexPlan }]);
    const planned = buildRecommendedIndexSet(
      'tbl',
      indexes.map((index) => ({
        recommendedIndex: index,
        proposedIndexName: index.indexKey,
        proposedIndexKind: index.indexKind,
        proposedIndexAccessPath: index.accessPath,
        proposedIndexFields: index.fields,
        explainStatus: index.accessPath === 'composite' ? 'failed' : 'validated',
        explainUsesCandidateIndex: index.accessPath !== 'composite',
        explainCostBefore: 100,
        explainCostAfter: 20,
        estimatedBytes: index.indexKey === 'date_asc' ? 1024 * 1024 * 100 : 1024,
        nextAction: index.nextAction,
      }))
    );
    expect(planned.recommendedIndexSet).toMatchObject([
      { indexKey: 'date_desc', fields: [{ direction: 'desc' }] },
      { indexKey: 'date_asc', fields: [{ direction: 'asc' }] },
    ]);
    expect(planned.rejectedCandidates).toMatchObject([
      { indexKey: 'date_status', rejectionReason: 'plan_validation_failed' },
    ]);
  });
});

const source = readFileSync(
  fileURLToPath(new URL('./TableQueryOpsLive.ts', import.meta.url)),
  'utf8'
);
const normalizedSource = source.replace(/\s+/g, ' ');

describe('TableQueryOpsLive observation shard reads T7019', () => {
  it('requires the shard table and has no legacy observation table reads', () => {
    expect(source).toContain("to_regclass('table_query_observation_shard') IS NOT NULL");
    expect(source).not.toContain('table_query_observation_window');
  });

  it('deduplicates logical windows while summing writer shard metrics', () => {
    expect(normalizedSource).toContain(
      'count(DISTINCT (ow.table_id, ow.query_kind, ow.shape_hash, ow.window_start)) FROM table_query_observation_shard ow'
    );
    expect(normalizedSource).toContain(
      'coalesce(sum(ow.request_count), 0) FROM table_query_observation_shard ow'
    );
    expect(normalizedSource).toContain(
      'coalesce(sum(ow.slow_count), 0) FROM table_query_observation_shard ow'
    );
  });

  it('keeps hot-table rows grouped by table with shard sums and maxima', () => {
    expect(normalizedSource).toContain(
      'sum(ow.request_count) AS request_count, sum(ow.slow_count) AS slow_count, sum(ow.timeout_count) AS timeout_count, sum(ow.db_error_count) AS db_error_count, max(ow.max_duration_ms) AS max_duration_ms, max(ow.window_start) AS latest_window_start FROM table_query_observation_shard ow'
    );
    expect(normalizedSource).toContain(
      'GROUP BY coalesce(ow.space_id, b.space_id), ow.base_id, ow.table_id'
    );
  });
});
