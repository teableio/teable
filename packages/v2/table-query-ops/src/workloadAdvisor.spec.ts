import { describe, expect, it } from 'vitest';

import {
  SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH,
  TablePhysicalStats,
  TableQueryIndexInspection,
  TableQueryObservationWindow,
  TableQueryPlanValidation,
  TableQueryRecommendation,
  TableQueryRiskPolicy,
  TableQueryShape,
  type TableQueryObservationWindowInput,
  type TableQueryPlanValidationInput,
} from './domain';
import type { TableQueryPublishedWorkload } from './ports';
import {
  advisorBaselineRows,
  advisorEvidenceSignals,
  publishedAdvisorObservation,
  selectAdvisorWorkload,
  selectAnalyzerWindows,
} from './workloadAdvisor';

const start = new Date('2026-11-01T00:00:00Z');
const until = new Date('2026-11-01T00:15:00Z');
const executionShape = { durationMs: 20, timedOut: false };
const windowFor = (input: Partial<TableQueryObservationWindowInput> = {}) =>
  TableQueryObservationWindow.create({
    baseId: 'bseWorkload',
    tableId: 'tblWorkload',
    shape: TableQueryShape.create({ queryKind: 'filter', executionShape })._unsafeUnwrap(),
    windowStart: start,
    windowSizeSeconds: 300,
    requestCount: 6,
    slowCount: 0,
    timeoutCount: 0,
    dbErrorCount: 0,
    totalDurationMs: 120,
    maxDurationMs: 20,
    ...input,
  })._unsafeUnwrap();

const publishedIdentity = { queryId: 'qlb0123456789abcdef', revision: 1 };
const published: TableQueryPublishedWorkload = {
  baseId: 'bseWorkload',
  tableId: 'tblWorkload',
  ...publishedIdentity,
  shape: { queryKind: 'filter', executionShape, publishedQuery: publishedIdentity },
  shapeHash: 'a'.repeat(64),
  requestCount: 1,
  totalDurationMs: 20,
  maxDurationMs: 20,
  windowStart: start,
};

describe('selectAnalyzerWindows', () => {
  it('retains the hot window alongside a colder timeout without pooling their evidence', () => {
    const timedOut = windowFor({
      requestCount: 1,
      timeoutCount: 1,
      totalDurationMs: 30_000,
      maxDurationMs: 30_000,
    });
    const hot = windowFor({
      windowStart: new Date('2026-11-01T00:05:00Z'),
      requestCount: 10,
      slowCount: 3,
      totalDurationMs: 35_000,
      maxDurationMs: 11_000,
    });
    const quiet = windowFor({ windowStart: new Date('2026-11-01T00:10:00Z') });
    const windows = [timedOut, hot, quiet];
    const selected = selectAnalyzerWindows(windows, 3);
    expect(selected).toHaveLength(2);
    expect(selected).toContain(timedOut);
    expect(selected).toContain(hot);
    expect(selectAnalyzerWindows(windows.reverse(), 3)).toEqual(selected);
    expect(selectAnalyzerWindows(windows, 1)).toEqual([hot]);
  });
});

describe('selectAdvisorWorkload', () => {
  it('combines only matching table shapes before ranking and redacts diagnostic samples', () => {
    const windows = [
      windowFor({ tableId: 'tblAnother' }),
      windowFor({ shapeHash: 'other' }),
      windowFor({ totalDbDurationMs: 50, maxDbDurationMs: 15 }),
      windowFor({
        windowStart: new Date('2026-11-01T00:10:00Z'),
        slowCount: 1,
        timeoutCount: 1,
        totalDurationMs: 4500,
        maxDurationMs: 4400,
        sqlDiagnostics: [
          {
            source: 'runtime',
            statementKind: 'SELECT',
            fingerprint: 'fingerprint',
            parameterCount: 0,
            sampled: true,
            normalizedSql: 'private sample',
          },
        ],
      }),
    ];
    const [first] = selectAdvisorWorkload(windows, 1);
    expect(first.signals).toEqual(['high_frequency', 'slow_query', 'timeout']);
    expect(first.observation.snapshot()).toMatchObject({
      windowStart: start,
      windowSizeSeconds: 900,
      requestCount: 12,
      slowCount: 1,
      timeoutCount: 1,
      totalDurationMs: 4620,
      maxDurationMs: 4400,
      totalDbDurationMs: 50,
      maxDbDurationMs: 15,
    });
    expect(first.observation.snapshot().sqlDiagnostics).toBeUndefined();
    expect(selectAdvisorWorkload(windows.reverse(), 1)).toEqual([first]);
  });

  it('excludes intent and search sweep observations before applying a stable limit', () => {
    const windows = [
      ...['saved_view_config', 'relation_field_config'].map((source) =>
        windowFor({
          timeoutCount: 4,
          sqlDiagnostics: [
            {
              source,
              statementKind: 'CONFIG',
              fingerprint: source,
              parameterCount: 0,
              sampled: false,
            },
          ],
        })
      ),
      windowFor({ shapeHash: SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH, timeoutCount: 4 }),
      ...['tblB', 'tblA'].map((tableId) => windowFor({ tableId, requestCount: 12 })),
      windowFor({ tableId: 'tblCold' }),
    ];
    const selected = selectAdvisorWorkload(windows, 2);
    expect(selected.map(({ observation }) => observation.tableId())).toEqual(['tblA', 'tblB']);
    expect(selectAdvisorWorkload(windows.reverse(), 2)).toEqual(selected);
    expect(selectAdvisorWorkload(windows, 0)).toEqual([]);
  });

  it('retains published coverage samples and distinguishes scans from large relations', () => {
    const selective = {
      scan: 'index',
      estimatedRows: 1,
      estimatedRelationRows: 200_000,
      scope: 'restricted',
    } as const;
    const sparse = publishedAdvisorObservation(
      { ...published, publishedQueryPlan: selective },
      until
    )!;
    const scanned = publishedAdvisorObservation(
      {
        ...published,
        publishedQueryPlan: selective,
        publishedQueryPlans: {
          uncovered: { ...selective, scan: 'sequential', indexCoverage: 'uncovered' },
        },
        maxDurationMs: 8000,
        totalDurationMs: 8000,
      },
      until
    )!;
    expect(selectAdvisorWorkload([sparse], 1)[0].signals).toEqual([]);
    const [selected] = selectAdvisorWorkload([scanned], 1);
    expect(selected.signals).toEqual(['slow_query', 'sequential_scan', 'heavy_scan']);
    expect(selected.observation.shape().snapshot().publishedQuery).toEqual(publishedIdentity);
    expect(selected.observation.slowCount()).toBe(0);
    expect(publishedAdvisorObservation({ ...published, requestCount: 0 }, until)).toBeUndefined();
  });
});

const reportFor = (estimatedRows: number | null, plan?: TableQueryPlanValidationInput) =>
  new TableQueryRiskPolicy()
    .evaluate({
      observation: windowFor(),
      physicalStats: TablePhysicalStats.create({ estimatedRows, totalBytes: 100 })._unsafeUnwrap(),
      indexInspection: TableQueryIndexInspection.create({
        state: 'ready',
        usefulIndexes: [],
        missingIndexCandidates: [],
        abnormalIndexes: [],
      })._unsafeUnwrap(),
      planValidation: plan ? TableQueryPlanValidation.create(plan)._unsafeUnwrap() : undefined,
    })
    ._unsafeUnwrap();

describe('advisorEvidenceSignals', () => {
  it('flags cumulative growth over repeated refreshes without changing policy decisions', () => {
    const original = reportFor(20_000).snapshot();
    const refreshed = reportFor(24_000);
    const saved = TableQueryRecommendation.createOpen({
      observation: windowFor(),
      report: refreshed,
      baselineEstimatedRows: advisorBaselineRows(original),
      now: until,
    })._unsafeUnwrap();
    expect(advisorEvidenceSignals(original, refreshed)).toEqual([]);
    const current = reportFor(26_000);
    expect(advisorEvidenceSignals(saved.snapshot().snapshot, current)).toEqual(['table_growth']);
    expect(current.shouldRecommend()).toBe(false);
    expect(advisorEvidenceSignals(reportFor(49_999).snapshot(), reportFor(50_000))).toEqual([
      'table_growth',
    ]);
    expect(advisorEvidenceSignals(reportFor(null).snapshot(), current)).toEqual([]);
    expect(advisorEvidenceSignals(original, reportFor(null))).toEqual([]);
    expect(advisorEvidenceSignals({ physicalStats: { estimatedRows: '1' } }, current)).toEqual([]);
  });

  it('distinguishes historical validation and ignores failed or hypothetical after-plans', () => {
    const prior = reportFor(70_000, {
      status: 'validated',
      candidateCount: 1,
      planNodeBefore: 'Parallel Seq Scan',
    });
    expect(advisorEvidenceSignals(undefined, prior)).toEqual(['sequential_scan', 'heavy_scan']);
    expect(advisorEvidenceSignals(prior.snapshot(), reportFor(70_000))).toEqual([
      'prior_sequential_scan',
      'prior_heavy_scan',
    ]);
    const refreshed = reportFor(70_000, {
      status: 'validated',
      candidateCount: 1,
      planNodeBefore: 'Index Scan',
      planNodeAfter: 'Seq Scan',
    });
    expect(advisorEvidenceSignals(prior.snapshot(), refreshed)).toEqual([]);
    const failed = reportFor(70_000, {
      status: 'failed',
      candidateCount: 0,
      planNodeBefore: 'Seq Scan',
    });
    expect(advisorEvidenceSignals(failed.snapshot(), failed)).toEqual([]);
  });
});
