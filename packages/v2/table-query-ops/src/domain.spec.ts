import { describe, expect, it } from 'vitest';

import {
  SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH,
  TablePhysicalStats,
  TableQueryIndexInspection,
  TableQueryObservationWindow,
  TableQueryPlanValidation,
  TableQueryRecommendation,
  TableQueryRemediationTask,
  TableQueryRiskPolicy,
  TableQueryShape,
  TableSearchVectorPlanEvidence,
  TableSearchVectorShape,
} from './domain';

const createObservation = () => {
  const shape = TableQueryShape.create({
    queryKind: 'search',
    searchShape: {
      fieldCount: 40,
      allFields: true,
      valueLengthBucket: 'medium',
    },
    fanoutShape: {
      companionRequestCount: 4,
      rowCountRequests: 1,
      aggregationRequests: 2,
      searchIndexRequests: 1,
    },
    executionShape: {
      durationMs: 12_000,
      timedOut: true,
      errorKind: 'timeout',
    },
  })._unsafeUnwrap();

  return TableQueryObservationWindow.create({
    baseId: 'bse_test',
    tableId: 'tbl_test',
    windowStart: new Date('2026-06-01T00:00:00.000Z'),
    windowSizeSeconds: 300,
    shape,
    requestCount: 8,
    slowCount: 5,
    timeoutCount: 3,
    dbErrorCount: 0,
    totalDurationMs: 42_000,
    maxDurationMs: 12_000,
  })._unsafeUnwrap();
};

describe('TableQueryRemediationTask ownership and cancellation', () => {
  const now = new Date('2026-11-06T00:00:00.000Z');
  const queued = () =>
    TableQueryRemediationTask.createQueued({
      id: 'tqt_domain',
      tableId: 'tblDomain',
      baseId: 'bseDomain',
      kind: 'create_search_access_path',
      payload: { trigger: 'admin_search_access_path' },
      now,
    })._unsafeUnwrap();

  it('keeps a claim token stable through start and rejects another worker', () => {
    const reserved = TableQueryRemediationTask.rehydrate({
      ...queued().snapshot(),
      lockedAt: now,
      lockedBy: 'owner',
    })._unsafeUnwrap();
    expect(reserved.start('other-worker', now).isErr()).toBe(true);
    const started = reserved.start('owner', new Date(now.getTime() + 1_000))._unsafeUnwrap();
    expect(started.snapshot()).toMatchObject({
      status: 'running',
      attempts: 1,
      lockedAt: now,
      lockedBy: 'owner',
    });
    expect(reserved.start('owner', new Date(now.getTime() + 60_001)).isErr()).toBe(true);
  });

  it('resumes only a currently reserved search owner without spending another attempt', () => {
    const recovered = TableQueryRemediationTask.rehydrate({
      ...queued().snapshot(),
      status: 'running',
      attempts: 3,
      lockedAt: now,
      lockedBy: 'replacement',
    })._unsafeUnwrap();
    expect(recovered.start('replacement', now)._unsafeUnwrap().snapshot()).toMatchObject({
      status: 'running',
      attempts: 3,
      lockedAt: now,
      lockedBy: 'replacement',
      payload: recovered.snapshot().payload,
    });
    expect(recovered.start('departed', now).isErr()).toBe(true);
    expect(recovered.start('replacement', new Date(now.getTime() + 60_001)).isErr()).toBe(true);
    const generic = TableQueryRemediationTask.rehydrate({
      ...recovered.snapshot(),
      kind: 'create_filter_index',
    })._unsafeUnwrap();
    expect(generic.start('replacement', now).isErr()).toBe(true);
  });

  it('resumes a confirmed computed build under its new reservation, including the last attempt', () => {
    const payload = {
      trigger: 'admin_index',
      executionMode: 'manual',
      confirmed: true,
      confirmationKey: 'reviewed',
      computedIndex: { keys: ['created'] },
    };
    const running = (changes: Partial<typeof payload>) =>
      TableQueryRemediationTask.rehydrate({
        ...queued().snapshot(),
        kind: 'create_filter_index',
        status: 'running',
        attempts: 3,
        lockedAt: now,
        lockedBy: 'replacement',
        payload: { ...payload, ...changes },
      })._unsafeUnwrap();
    expect(running({}).start('replacement', now)._unsafeUnwrap().snapshot().attempts).toBe(3);
    expect(running({}).start('departed', now).isErr()).toBe(true);
    expect(running({ confirmed: false }).start('replacement', now).isErr()).toBe(true);
    expect(running({ confirmationKey: '' }).start('replacement', now).isErr()).toBe(true);
    expect(running({ executionMode: 'auto' }).start('replacement', now).isErr()).toBe(true);
  });

  it('resumes reserved running reclamation without admitting a generic running drop', () => {
    const snapshot = {
      ...queued().snapshot(),
      status: 'running' as const,
      kind: 'drop_search_access_path' as const,
      attempts: 3,
      lockedAt: now,
      lockedBy: 'replacement',
      payload: { trigger: 'reclaim', scopeKey: 'retired' },
    };
    const recovered = TableQueryRemediationTask.rehydrate(snapshot)._unsafeUnwrap();
    expect(recovered.start('replacement', now)._unsafeUnwrap().snapshot()).toMatchObject({
      status: 'running',
      attempts: 3,
      lockedAt: now,
      lockedBy: 'replacement',
    });
    expect(recovered.start('departed', now).isErr()).toBe(true);
    expect(recovered.start('replacement', new Date(now.getTime() + 60_001)).isErr()).toBe(true);
    expect(
      TableQueryRemediationTask.rehydrate({
        ...snapshot,
        payload: { trigger: 'admin_search_access_path' },
      })
        ._unsafeUnwrap()
        .start('replacement', now)
        .isErr()
    ).toBe(true);
  });

  it('refunds fresh retirement waits and resumes a charged last attempt without widening its budget', () => {
    const task = TableQueryRemediationTask.rehydrate({
      ...queued().snapshot(),
      kind: 'drop_search_access_path',
      payload: { trigger: 'reclaim', scopeKey: 'retired' },
    })._unsafeUnwrap();
    let waiting = task;
    for (let round = 0; round < 4; round += 1) {
      waiting = waiting
        .start('owner', now)
        ._unsafeUnwrap()
        .deferMaintenance('Table lock unavailable', 0, now)
        ._unsafeUnwrap();
      expect(waiting.snapshot()).toMatchObject({
        status: 'queued',
        attempts: 0,
        maxAttempts: 3,
        resumeAttempt: false,
      });
    }
    const recovered = TableQueryRemediationTask.rehydrate({
      ...task.snapshot(),
      status: 'running',
      attempts: 3,
      lockedAt: now,
      lockedBy: 'owner',
    })
      ._unsafeUnwrap()
      .start('owner', now)
      ._unsafeUnwrap();
    waiting = recovered.deferMaintenance('Table lock unavailable', 3, now)._unsafeUnwrap();
    expect(waiting.snapshot()).toMatchObject({
      status: 'queued',
      attempts: 3,
      maxAttempts: 3,
      resumeAttempt: true,
    });
    expect(waiting.start('other', now).isErr()).toBe(true);
    expect(waiting.start('owner', new Date(now.getTime() + 60_001)).isErr()).toBe(true);
    const resumed = waiting.start('owner', now)._unsafeUnwrap();
    expect(resumed.snapshot()).toMatchObject({
      status: 'running',
      attempts: 3,
      resumeAttempt: false,
    });
    expect(resumed.fail('Permission denied', now)._unsafeUnwrap().start('owner', now).isErr()).toBe(
      true
    );
    expect(recovered.deferMaintenance('Invalid count', 1, now).isErr()).toBe(true);
    for (const replacement of [
      { kind: 'create_search_access_path' as const, payload: { trigger: 'reclaim' } },
      { kind: 'drop_search_access_path' as const, payload: { trigger: 'schema_change' } },
      {
        kind: 'drop_search_access_path' as const,
        payload: { trigger: 'admin_search_access_path' },
      },
    ]) {
      const invalid = TableQueryRemediationTask.rehydrate({
        ...waiting.snapshot(),
        ...replacement,
      })._unsafeUnwrap();
      expect(invalid.start('owner', now).isErr()).toBe(true);
      expect(
        TableQueryRemediationTask.rehydrate({
          ...recovered.snapshot(),
          ...replacement,
        })
          ._unsafeUnwrap()
          .deferMaintenance('Invalid task', 3, now)
          .isErr()
      ).toBe(true);
    }
  });

  it('terminalizes a permanent failure without inventing attempts', () => {
    const running = queued().start('owner', now)._unsafeUnwrap();
    const terminal = running.fail('approved target changed', now, false)._unsafeUnwrap();
    expect(terminal.snapshot()).toMatchObject({ status: 'failed', attempts: 1, maxAttempts: 1 });
    expect(terminal.start('owner', now).isErr()).toBe(true);
    const retryable = running.fail('connection interrupted', now)._unsafeUnwrap();
    expect(retryable.snapshot()).toMatchObject({ status: 'failed', attempts: 1, maxAttempts: 3 });
    expect(retryable.start('owner', now)._unsafeUnwrap().snapshot().attempts).toBe(2);
  });

  it('clears a previous waiting error after maintenance succeeds', () => {
    const waiting = TableQueryRemediationTask.rehydrate({
      ...queued().snapshot(),
      kind: 'rebuild_search_access_path',
      payload: { trigger: 'schema_change' },
      lastError: 'Search maintenance is waiting for its UTC maintenance window',
    })._unsafeUnwrap();
    const completed = waiting.start('owner', now)._unsafeUnwrap().succeed({ ready: true }, now);
    expect(completed._unsafeUnwrap().snapshot()).toMatchObject({
      status: 'succeeded',
      attempts: 1,
      result: { ready: true },
      lastError: undefined,
    });
  });

  it('uses the live reservation boundary and preserves history on cancellation', () => {
    const reserved = TableQueryRemediationTask.rehydrate({
      ...queued().snapshot(),
      status: 'failed',
      attempts: 2,
      lastError: 'DDL failed',
      result: { previous: true },
      lockedAt: now,
      lockedBy: 'owner',
    })._unsafeUnwrap();
    expect(reserved.cancel(new Date(now.getTime() + 60_000)).isErr()).toBe(true);
    const cancelled = reserved.cancel(new Date(now.getTime() + 60_001))._unsafeUnwrap();
    expect(cancelled.snapshot()).toMatchObject({
      status: 'cancelled',
      attempts: 2,
      lastError: 'DDL failed',
      result: { previous: true },
      payload: reserved.snapshot().payload,
      lockedAt: undefined,
      lockedBy: undefined,
    });
    expect(cancelled.start('owner', now).isErr()).toBe(true);
    expect(cancelled.succeed({}, now).isErr()).toBe(true);
    expect(cancelled.fail('late', now).isErr()).toBe(true);
  });

  it('rejects cancellation of running and succeeded tasks', () => {
    const running = queued().start('owner', now)._unsafeUnwrap();
    expect(running.cancel(new Date(now.getTime() + 120_000)).isErr()).toBe(true);
    expect(running.succeed({}, now)._unsafeUnwrap().cancel(now).isErr()).toBe(true);
    expect(queued().cancel(now)._unsafeUnwrap().snapshot().status).toBe('cancelled');
  });
});

describe('TableQueryShape', () => {
  it('rejects raw query literals', () => {
    const result = TableQueryShape.create({
      queryKind: 'search',
      searchValue: 'customer-secret',
      executionShape: {
        durationMs: 10,
        timedOut: false,
      },
    });

    expect(result.isErr()).toBe(true);
  });

  it('captures full-text search shape without raw search values', () => {
    const result = TableQueryShape.create({
      queryKind: 'search',
      searchShape: {
        fieldCount: 2,
        allFields: true,
        valueLengthBucket: 'medium',
        searchMode: 'full_text',
        searchScope: 'all_fields',
        languageConfig: 'simple',
        coveredFieldIds: ['fld_title', 'fld_body'],
      },
      executionShape: {
        durationMs: 100,
        timedOut: false,
      },
    });

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().snapshot().searchShape).toMatchInlineSnapshot(`
      {
        "allFields": true,
        "coveredFieldIds": [
          "fld_title",
          "fld_body",
        ],
        "fieldCount": 2,
        "languageConfig": "simple",
        "searchMode": "full_text",
        "searchScope": "all_fields",
        "valueLengthBucket": "medium",
      }
    `);
  });

  it('normalizes selected search fields and hashes query structure without execution timings', () => {
    const createShape = (searchedFieldIds: string[], durationMs: number) =>
      TableQueryShape.create({
        queryKind: 'search',
        searchShape: {
          fieldCount: searchedFieldIds.length,
          allFields: false,
          searchedFieldIds,
          searchMode: 'full_text',
          searchScope: 'selected_fields',
          languageConfig: 'simple',
          valueLengthBucket: 'medium',
        },
        executionShape: {
          durationMs,
          timedOut: durationMs > 3_000,
        },
      })._unsafeUnwrap();

    const fast = createShape(['fld_body', 'fld_title', 'fld_title'], 25);
    const slow = createShape(['fld_title', 'fld_body'], 8_000);
    const other = createShape(['fld_customer'], 25);

    expect(fast.snapshot().searchShape?.searchedFieldIds).toEqual(['fld_body', 'fld_title']);
    expect(fast.snapshot().searchShape?.fieldCount).toBe(2);
    expect(fast.shapeHash()).toBe(slow.shapeHash());
    expect(fast.shapeHash()).not.toBe(other.shapeHash());
  });
});

describe('TableSearchVectorShape', () => {
  it('does not accept raw search literals', () => {
    const result = TableSearchVectorShape.create({
      searchMode: 'full_text',
      searchScope: 'all_fields',
      languageConfig: 'simple',
      fieldCount: 1,
      allFields: true,
      coveredFieldIds: ['fld_title'],
      valueLengthBucket: 'medium',
      searchValue: 'do-not-store-me',
    } as never);

    expect(result.isErr()).toBe(true);
  });

  it('requires covered fields to match field count', () => {
    const result = TableSearchVectorShape.create({
      searchMode: 'full_text',
      searchScope: 'selected_fields',
      languageConfig: 'english',
      fieldCount: 2,
      allFields: false,
      coveredFieldIds: ['fld_title'],
      valueLengthBucket: 'short',
    });

    expect(result.isErr()).toBe(true);
  });
});

describe('TableSearchVectorPlanEvidence', () => {
  it('keeps before/after plan validation evidence for generated tsvector candidates', () => {
    const evidence = TableSearchVectorPlanEvidence.create({
      explainStatus: 'validated',
      explainMethod: 'hypothetical_index',
      explainReason: 'plan_validated',
      costBefore: 1200,
      costAfter: 24,
      costDeltaPct: -98,
      planNodeBefore: 'Seq Scan',
      planNodeAfter: 'Bitmap Heap Scan',
      usesCandidateIndex: true,
    })._unsafeUnwrap();

    expect(evidence.snapshot()).toMatchInlineSnapshot(`
      {
        "costAfter": 24,
        "costBefore": 1200,
        "costDeltaPct": -98,
        "explainMethod": "hypothetical_index",
        "explainReason": "plan_validated",
        "explainStatus": "validated",
        "planNodeAfter": "Bitmap Heap Scan",
        "planNodeBefore": "Seq Scan",
        "usesCandidateIndex": true,
      }
    `);
  });
});

describe('TablePhysicalStats', () => {
  it('keeps planner-unknown row counts distinct from an empty estimate', () => {
    expect(
      TablePhysicalStats.create({ estimatedRows: null, totalBytes: 0 })._unsafeUnwrap().snapshot()
    ).toEqual({ estimatedRows: null, totalBytes: 0 });
    expect(
      TablePhysicalStats.create({ estimatedRows: 0, totalBytes: 0 })._unsafeUnwrap().snapshot()
    ).toEqual({ estimatedRows: 0, totalBytes: 0 });
    expect(TablePhysicalStats.create({ estimatedRows: -1, totalBytes: 0 }).isErr()).toBe(true);
  });
});

describe('TableQueryRiskPolicy', () => {
  it('raises risk and recommends phase 1 index remediation for slow wide search', () => {
    const observation = createObservation();
    const physicalStats = TablePhysicalStats.create({
      estimatedRows: 100_000,
      totalBytes: 1024,
    })._unsafeUnwrap();
    const indexInspection = TableQueryIndexInspection.create({
      state: 'missing',
      usefulIndexes: [],
      missingIndexCandidates: [
        {
          fieldId: 'fld_name',
          fieldDbName: 'name',
          kind: 'gin_trgm',
          reason: 'Search field can use trigram index',
        },
      ],
      abnormalIndexes: [],
    })._unsafeUnwrap();

    const report = new TableQueryRiskPolicy().evaluate({
      observation,
      physicalStats,
      indexInspection,
    });

    expect(report.isOk()).toBe(true);
    expect(report._unsafeUnwrap().level()).toBe('critical');
    expect(report._unsafeUnwrap().snapshot().remediationCandidates[0]).toMatchObject({
      kind: 'create_search_access_path',
      executableInPhase1: false,
    });
  });

  it('keeps a slow published search advisory even when the equivalent search recommends action', () => {
    const ordinary = createObservation();
    const observation = TableQueryObservationWindow.create({
      ...ordinary.snapshot(),
      shape: TableQueryShape.create({
        ...ordinary.shape().snapshot(),
        publishedQuery: { queryId: 'qlb0123456789abcdef', revision: 2 },
      })._unsafeUnwrap(),
    })._unsafeUnwrap();
    const physicalStats = TablePhysicalStats.create({
      estimatedRows: 100_000,
      totalBytes: 1024,
    })._unsafeUnwrap();
    const indexInspection = TableQueryIndexInspection.create({
      state: 'missing',
      usefulIndexes: [],
      missingIndexCandidates: [],
      abnormalIndexes: [],
    })._unsafeUnwrap();
    const policy = new TableQueryRiskPolicy();
    const regularReport = policy
      .evaluate({ observation: ordinary, physicalStats, indexInspection })
      ._unsafeUnwrap();
    const publishedReport = policy
      .evaluate({ observation, physicalStats, indexInspection })
      ._unsafeUnwrap();

    expect(regularReport.shouldRecommend()).toBe(true);
    expect(publishedReport.level()).toBe(regularReport.level());
    expect(publishedReport.shouldRecommend()).toBe(false);
    expect(publishedReport.snapshot().remediationCandidates).toEqual([]);
  });

  it('keeps per-field search indexes for narrow selected-field search', () => {
    const shape = TableQueryShape.create({
      queryKind: 'search',
      searchShape: {
        fieldCount: 8,
        allFields: false,
        valueLengthBucket: 'medium',
      },
      executionShape: {
        durationMs: 12_000,
        timedOut: true,
        errorKind: 'timeout',
      },
    })._unsafeUnwrap();
    const observation = TableQueryObservationWindow.create({
      baseId: 'bse_test',
      tableId: 'tbl_test',
      windowStart: new Date('2026-06-01T00:00:00.000Z'),
      windowSizeSeconds: 300,
      shape,
      requestCount: 8,
      slowCount: 5,
      timeoutCount: 3,
      dbErrorCount: 0,
      totalDurationMs: 42_000,
      maxDurationMs: 12_000,
    })._unsafeUnwrap();
    const report = new TableQueryRiskPolicy().evaluate({
      observation,
      physicalStats: TablePhysicalStats.create({
        estimatedRows: 100_000,
        totalBytes: 1024,
      })._unsafeUnwrap(),
      indexInspection: TableQueryIndexInspection.create({
        state: 'missing',
        usefulIndexes: [],
        missingIndexCandidates: [
          {
            fieldId: 'fld_name',
            fieldDbName: 'name',
            kind: 'gin_trgm',
            reason: 'Search field can use trigram index',
          },
        ],
        abnormalIndexes: [],
      })._unsafeUnwrap(),
    });

    expect(report._unsafeUnwrap().snapshot().remediationCandidates[0]?.kind).toBe(
      'create_search_index'
    );
  });

  it('skips generated-text search path when one already exists', () => {
    const report = new TableQueryRiskPolicy().evaluate({
      observation: createObservation(),
      physicalStats: TablePhysicalStats.create({
        estimatedRows: 100_000,
        totalBytes: 1024,
      })._unsafeUnwrap(),
      indexInspection: TableQueryIndexInspection.create({
        state: 'ready',
        usefulIndexes: [
          {
            kind: 'gin_trgm',
            accessPath: 'generated_text',
            valid: true,
            name: 'idx_tqops_search_tbl_test',
          },
        ],
        missingIndexCandidates: [],
        abnormalIndexes: [],
      })._unsafeUnwrap(),
    });

    expect(
      report
        ._unsafeUnwrap()
        .snapshot()
        .remediationCandidates.some((candidate) => candidate.kind === 'create_search_access_path')
    ).toBe(false);
  });

  it('dedupes wide-search recommendations onto one shape hash', () => {
    const observation = createObservation();
    const report = new TableQueryRiskPolicy()
      .evaluate({
        observation,
        physicalStats: TablePhysicalStats.create({
          estimatedRows: 100_000,
          totalBytes: 1024,
        })._unsafeUnwrap(),
        indexInspection: TableQueryIndexInspection.create({
          state: 'missing',
          usefulIndexes: [],
          missingIndexCandidates: [],
          abnormalIndexes: [],
        })._unsafeUnwrap(),
      })
      ._unsafeUnwrap();
    const recommendation = TableQueryRecommendation.createOpen({
      observation,
      report,
      now: new Date('2026-06-01T00:00:00.000Z'),
    })._unsafeUnwrap();

    expect(recommendation.snapshot().shapeHash).toBe(SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH);
  });

  it('keeps per-field search indexes for all-fields aggregation observations', () => {
    const shape = TableQueryShape.create({
      queryKind: 'aggregation',
      searchShape: {
        fieldCount: 40,
        allFields: true,
        valueLengthBucket: 'medium',
      },
      executionShape: {
        durationMs: 12_000,
        timedOut: true,
        errorKind: 'timeout',
      },
    })._unsafeUnwrap();
    const report = new TableQueryRiskPolicy().evaluate({
      observation: TableQueryObservationWindow.create({
        baseId: 'bse_test',
        tableId: 'tbl_test',
        windowStart: new Date('2026-06-01T00:00:00.000Z'),
        windowSizeSeconds: 300,
        shape,
        requestCount: 8,
        slowCount: 5,
        timeoutCount: 3,
        dbErrorCount: 0,
        totalDurationMs: 42_000,
        maxDurationMs: 12_000,
      })._unsafeUnwrap(),
      physicalStats: TablePhysicalStats.create({
        estimatedRows: 100_000,
        totalBytes: 1024,
      })._unsafeUnwrap(),
      indexInspection: TableQueryIndexInspection.create({
        state: 'missing',
        usefulIndexes: [],
        missingIndexCandidates: [
          {
            fieldId: 'fld_name',
            fieldDbName: 'name',
            kind: 'gin_trgm',
            reason: 'Search field can use trigram index',
          },
        ],
        abnormalIndexes: [],
      })._unsafeUnwrap(),
    });

    expect(report._unsafeUnwrap().snapshot().remediationCandidates[0]?.kind).toBe(
      'create_search_index'
    );
  });

  it('keeps abnormal index evidence visible for manual investigation', () => {
    const abnormalIndexes = [{ name: 'idx_name', reason: 'invalid' }];
    const report = new TableQueryRiskPolicy()
      .evaluate({
        observation: createObservation(),
        physicalStats: TablePhysicalStats.create({
          estimatedRows: 25,
          totalBytes: 1024,
        })._unsafeUnwrap(),
        indexInspection: TableQueryIndexInspection.create({
          state: 'invalid',
          usefulIndexes: [],
          missingIndexCandidates: [],
          abnormalIndexes,
        })._unsafeUnwrap(),
      })
      ._unsafeUnwrap()
      .snapshot();

    expect(report.reasonCodes).toContain('abnormal_index');
    expect(report.indexInspection.abnormalIndexes).toEqual(abnormalIndexes);
    const executable = report.remediationCandidates.filter(
      (candidate) => candidate.executableInPhase1
    );
    expect(executable.map((candidate) => candidate.kind)).toEqual(['manual_investigation']);
  });

  it('keeps plan validation evidence in the risk report snapshot', () => {
    const observation = createObservation();
    const physicalStats = TablePhysicalStats.create({
      estimatedRows: 100_000,
      totalBytes: 1024,
    })._unsafeUnwrap();
    const indexInspection = TableQueryIndexInspection.create({
      state: 'missing',
      usefulIndexes: [],
      missingIndexCandidates: [],
      abnormalIndexes: [],
    })._unsafeUnwrap();
    const planValidation = TableQueryPlanValidation.create({
      status: 'validated',
      method: 'hypothetical_index',
      candidateCount: 1,
      totalCostBefore: 100,
      totalCostAfter: 25,
      usesCandidateIndex: true,
    })._unsafeUnwrap();

    const report = new TableQueryRiskPolicy().evaluate({
      observation,
      physicalStats,
      indexInspection,
      planValidation,
    });

    expect(report._unsafeUnwrap().snapshot().planValidation?.status).toBe('validated');
    expect(planValidation.supportsAutoExecution()).toBe(true);
  });

  it('snapshots query risk independently from index recommendations', () => {
    const observation = createObservation();
    const physicalStats = TablePhysicalStats.create({
      estimatedRows: 250_000,
      totalBytes: 2048,
    })._unsafeUnwrap();
    const indexInspection = TableQueryIndexInspection.create({
      state: 'ready',
      usefulIndexes: [],
      missingIndexCandidates: [],
      abnormalIndexes: [],
    })._unsafeUnwrap();

    const report = new TableQueryRiskPolicy().evaluate({
      observation,
      physicalStats,
      indexInspection,
    });
    const snapshot = report._unsafeUnwrap().snapshot();

    expect(snapshot.level).toBe('critical');
    expect(snapshot.reasonCodes).toContain('critical_latency');
    expect(snapshot.observation.shape.searchShape).toMatchObject({
      fieldCount: 40,
      allFields: true,
      valueLengthBucket: 'medium',
    });
    expect(snapshot.physicalStats.estimatedRows).toBe(250_000);
    expect(snapshot.indexInspection.missingIndexCandidates).toEqual([]);
  });
});

describe('TableQueryRiskPolicy advisor matrix', () => {
  const cases = [
    {
      name: 'single equality filter recommends a btree filter index',
      shape: {
        queryKind: 'filter',
        whereShape: {
          conditionCount: 1,
          andDepth: 1,
          orDepth: 0,
          fields: [
            { fieldId: 'fld_status', fieldType: 'singleSelect', operatorFamily: 'equality' },
          ],
        },
        executionShape: { durationMs: 12_000, timedOut: false, resultCountBucket: 'small' },
      },
      indexInspection: {
        state: 'missing',
        usefulIndexes: [],
        missingIndexCandidates: [
          {
            fieldId: 'fld_status',
            fieldDbName: 'status',
            kind: 'btree',
            reason: 'Filter predicate can use btree index',
          },
        ],
        abnormalIndexes: [],
      },
    },
    {
      name: 'single range filter recommends a btree filter index',
      shape: {
        queryKind: 'filter',
        whereShape: {
          conditionCount: 1,
          andDepth: 1,
          orDepth: 0,
          fields: [{ fieldId: 'fld_due', fieldType: 'date', operatorFamily: 'range' }],
        },
        executionShape: { durationMs: 12_000, timedOut: false, resultCountBucket: 'small' },
      },
      indexInspection: {
        state: 'missing',
        usefulIndexes: [],
        missingIndexCandidates: [
          {
            fieldId: 'fld_due',
            fieldDbName: 'due_date',
            kind: 'btree',
            reason: 'Filter predicate can use btree index',
          },
        ],
        abnormalIndexes: [],
      },
    },
    {
      name: 'sort field recommends a btree sort index',
      shape: {
        queryKind: 'sort',
        orderShape: {
          fields: [{ fieldId: 'fld_created', direction: 'desc', source: 'sort' }],
        },
        executionShape: { durationMs: 12_000, timedOut: false, resultCountBucket: 'medium' },
      },
      indexInspection: {
        state: 'missing',
        usefulIndexes: [],
        missingIndexCandidates: [
          {
            fieldId: 'fld_created',
            fieldDbName: 'created_at',
            kind: 'btree',
            reason: 'Sort or group field can use btree index',
          },
        ],
        abnormalIndexes: [],
      },
    },
    {
      name: 'multi-field table access path can recommend one composite btree index',
      shape: {
        queryKind: 'filter',
        whereShape: {
          conditionCount: 2,
          andDepth: 1,
          orDepth: 0,
          fields: [
            { fieldId: 'fld_status', fieldType: 'singleSelect', operatorFamily: 'equality' },
            { fieldId: 'fld_due', fieldType: 'date', operatorFamily: 'range' },
          ],
        },
        executionShape: { durationMs: 12_000, timedOut: false, resultCountBucket: 'small' },
      },
      indexInspection: {
        state: 'missing',
        usefulIndexes: [],
        missingIndexCandidates: [
          {
            fieldId: 'fld_status',
            fieldDbName: 'status',
            fields: [
              {
                fieldId: 'fld_status',
                fieldDbName: 'status',
                role: 'filter',
              },
              {
                fieldId: 'fld_due',
                fieldDbName: 'due_date',
                role: 'filter',
              },
            ],
            kind: 'btree',
            accessPath: 'composite',
            reason: 'Table query shape can use one composite btree index',
          },
        ],
        abnormalIndexes: [],
      },
    },
    {
      name: 'aggregation fanout without conservative index candidate stays manual',
      shape: {
        queryKind: 'aggregation',
        aggregationShape: {
          groupFieldCount: 0,
          metricCount: 3,
          hasFilter: true,
        },
        fanoutShape: {
          companionRequestCount: 4,
          rowCountRequests: 1,
          aggregationRequests: 3,
          searchIndexRequests: 0,
        },
        executionShape: { durationMs: 12_000, timedOut: false, resultCountBucket: 'large' },
      },
      indexInspection: {
        state: 'ready',
        usefulIndexes: [],
        missingIndexCandidates: [],
        abnormalIndexes: [],
      },
    },
  ] as const;

  it.each(cases)('$name', (testCase) => {
    const shape = TableQueryShape.create(testCase.shape)._unsafeUnwrap();
    const observation = TableQueryObservationWindow.create({
      baseId: 'bse_test',
      tableId: 'tbl_test',
      windowStart: new Date('2026-06-01T00:00:00.000Z'),
      windowSizeSeconds: 300,
      shape,
      requestCount: 6,
      slowCount: 6,
      timeoutCount: 0,
      dbErrorCount: 0,
      totalDurationMs: 72_000,
      maxDurationMs: 12_000,
    })._unsafeUnwrap();
    const physicalStats = TablePhysicalStats.create({
      estimatedRows: 100_000,
      totalBytes: 1024,
    })._unsafeUnwrap();
    const indexInspection = TableQueryIndexInspection.create(
      testCase.indexInspection
    )._unsafeUnwrap();

    const report = new TableQueryRiskPolicy()
      .evaluate({
        observation,
        physicalStats,
        indexInspection,
      })
      ._unsafeUnwrap();

    expect({
      reasonCodes: report.snapshot().reasonCodes,
      remediationCandidates: report.snapshot().remediationCandidates,
      riskLevel: report.level(),
      riskScore: report.score(),
    }).toMatchSnapshot(testCase.name);
    expect(report.shouldRecommend()).toBe(true);
  });
});

describe('TableQueryRecommendation', () => {
  it('can be accepted only from open state', () => {
    const observation = createObservation();
    const physicalStats = TablePhysicalStats.create({
      estimatedRows: 1,
      totalBytes: 1,
    })._unsafeUnwrap();
    const indexInspection = TableQueryIndexInspection.create({
      state: 'ready',
      usefulIndexes: [],
      missingIndexCandidates: [],
      abnormalIndexes: [],
    })._unsafeUnwrap();
    const report = new TableQueryRiskPolicy()
      .evaluate({
        observation,
        physicalStats,
        indexInspection,
      })
      ._unsafeUnwrap();
    const recommendation = TableQueryRecommendation.createOpen({
      observation,
      report,
      now: new Date('2026-06-01T00:00:00.000Z'),
    })._unsafeUnwrap();

    const accepted = recommendation.accept(new Date('2026-06-01T00:01:00.000Z'));

    expect(accepted.isOk()).toBe(true);
    expect(accepted._unsafeUnwrap().accept(new Date()).isErr()).toBe(true);
  });
});
