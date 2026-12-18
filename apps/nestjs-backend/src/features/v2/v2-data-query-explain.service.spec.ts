import { AsyncLocalStorage } from 'node:async_hooks';
import { domainError } from '@teable/v2-core';
import type * as DataQuery from '@teable/v2-data-query';
import { ClsService } from 'nestjs-cls';
import { err } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../../types/cls';
import { V2DataQueryExplainService } from './v2-data-query-explain.service';

const mocks = vi.hoisted(() => ({ explain: vi.fn(), capture: vi.fn() }));
vi.mock('../../sentry-handled-error', () => ({ captureHandledError: mocks.capture }));
vi.mock('./v2-container.service', () => ({ V2ContainerService: class V2ContainerService {} }));
vi.mock('./v2-execution-context.factory', () => ({
  V2ExecutionContextFactory: class V2ExecutionContextFactory {},
}));
vi.mock('@teable/v2-adapter-table-repository-postgres', () => ({
  PostgresDataQueryExplainer: class PostgresDataQueryExplainer {},
}));
vi.mock('@teable/v2-data-query', async (importOriginal) => ({
  ...(await importOriginal<typeof DataQuery>()),
  DataQueryExplainService: class DataQueryExplainService {},
  QueryExplainExecutionService: class QueryExplainExecutionService {
    explain = mocks.explain;
  },
}));

describe('V2DataQueryExplainService', () => {
  it('gives the route the error behind a 500 and reports nothing itself', async () => {
    const container = { resolve: vi.fn(() => ({})) };
    const getContainer = vi.fn(async () => container);
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const service = new V2DataQueryExplainService(
      { getContainer } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      cls,
      {} as never
    );
    const failure = domainError.infrastructure({
      code: 'data_query.execution_failed',
      message: 'Unable to execute data query',
      details: { sqlState: '53300' },
    });
    mocks.explain.mockResolvedValueOnce(err(failure));
    const thrown = new Error('Synthetic metadata failure');
    await cls.runWith({ user: { id: 'usr-reader' } } as unknown as IClsStore, async () => {
      const returned = await service.explainRun({ definition: {} });
      expect(returned.response.status).toBe(500);
      expect(returned.failure).toBe(failure);
      getContainer.mockRejectedValueOnce(thrown);
      const caught = await service.explainRun({ definition: {} });
      expect(caught.response.status).toBe(500);
      expect(caught.failure).toBe(thrown);
    });

    expect(mocks.capture).not.toHaveBeenCalled();
  });
});
