import { AsyncLocalStorage } from 'node:async_hooks';
import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import type { PublishedDataQueryPlan } from '@teable/v2-adapter-table-repository-postgres';
import {
  ActorId,
  DefaultTableMapper,
  domainError,
  NoopAttachmentUrlSignerService,
  NoopLogger,
  RecordQueryPluginRunner,
  v2CoreTokens,
  type IRecordQueryPlugin,
} from '@teable/v2-core';
import { v2TableOpsTokens, type TableQueryObservationPublisher } from '@teable/v2-table-query-ops';
import { ClsService } from 'nestjs-cls';
import { err, ok } from 'neverthrow';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../../types/cls';
import { V2DataQueryController } from './v2-data-query.controller';
import { V2DataQueryService } from './v2-data-query.service';

const mocks = vi.hoisted(() => ({
  admit: vi.fn(),
  execute: vi.fn(),
  executeRelation: vi.fn(),
  capture: vi.fn(),
}));
vi.mock('../../sentry-handled-error', () => ({ captureHandledError: mocks.capture }));
vi.mock('./v2-data-query-admission', () => ({ admitDataQueryResource: mocks.admit }));
vi.mock('./v2-container.service', () => ({ V2ContainerService: class V2ContainerService {} }));
vi.mock('./v2-execution-context.factory', () => ({
  V2ExecutionContextFactory: class V2ExecutionContextFactory {},
}));
vi.mock('./v2-data-query-candidate.service', () => ({
  V2DataQueryCandidateService: class V2DataQueryCandidateService {},
}));
vi.mock('@teable/v2-adapter-table-repository-postgres', () => ({
  PostgresDataQueryExecutor: class PostgresDataQueryExecutor {
    execute = mocks.execute;
    executeRelation = mocks.executeRelation;
  },
}));

const tableId = `tbl${'a'.repeat(16)}`;
const titleId = `fld${'a'.repeat(16)}`;
const amountId = `fld${'b'.repeat(16)}`;
const checkboxId = `fld${'c'.repeat(16)}`;
const baseId = `bse${'a'.repeat(16)}`;
const definition = {
  version: 1,
  kind: 'records',
  tableId,
  select: [{ fieldId: titleId, alias: 'title' }],
};
const candidate = { operation: 'delete' as const, tableId, fieldIds: [amountId] };
const admission = {
  spaceId: 'spc_synthetic',
  permissions: ['base|read', 'record|read'],
  route: 'synthetic',
};
const published = { queryId: 'qlb0000000000000001', revision: 2 };

const setup = (validation: boolean, observe = false) => {
  const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
  const table = new DefaultTableMapper()
    .toDomain({
      id: tableId,
      baseId,
      name: 'Synthetic validation',
      dbTableName: 'synthetic.validation',
      primaryFieldId: titleId,
      fields: [
        { id: titleId, name: 'Title', type: 'singleLineText', dbFieldName: 'title' },
        { id: amountId, name: 'Amount', type: 'number', dbFieldName: 'amount' },
        { id: checkboxId, name: 'Checked', type: 'checkbox', dbFieldName: 'checked' },
      ],
      views: [{ id: `viw${'a'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
    })
    ._unsafeUnwrap();
  const findOne = vi.fn(async () => {
    expect(cls.get('v2PreviewReadOnly')).toBe(validation ? true : undefined);
    return ok(table);
  });
  const scope = vi.fn<NonNullable<IRecordQueryPlugin['scope']>>(() => {
    expect(cls.get('v2PreviewReadOnly')).toBe(validation ? true : undefined);
    return ok({});
  });
  const plugin: IRecordQueryPlugin = { name: 'readonly-scope-probe', supports: () => true, scope };
  const runner = new RecordQueryPluginRunner([plugin], new NoopLogger());
  const metadata = {};
  const container = {
    resolve: vi.fn((token: symbol) => {
      if (token === v2MetaDbTokens.db) return metadata;
      if (token === v2CoreTokens.tableRepository) return { findOne };
      if (token === v2CoreTokens.recordQueryPluginRunner) return runner;
      throw new Error(`Unexpected metadata token: ${String(token)}`);
    }),
  };
  const getContainer = vi.fn(async () => {
    if (validation) throw new Error('Normal metadata acquisition is forbidden during validation');
    return container;
  });
  const getPreviewContainer = vi.fn(async () => {
    if (validation) expect(cls.get('v2PreviewReadOnly')).toBe(true);
    return container;
  });
  const publish = vi.fn<TableQueryObservationPublisher['publish']>();
  const dataContainer = {
    isRegistered: vi.fn(
      (token: symbol) => observe && token === v2TableOpsTokens.observationPublisher
    ),
    resolve: vi.fn((token: symbol) => {
      if (token === v2TableOpsTokens.observationPublisher) return { publish };
      if (token === v2CoreTokens.attachmentUrlSignerService)
        return new NoopAttachmentUrlSignerService();
      if (token !== v2DataDbTokens.db) throw new Error('Expected data database');
      return {};
    }),
  };
  const getContainerForRoutingSnapshot = vi.fn(async () => {
    if (validation) throw new Error('Record execution is forbidden during validation');
    return dataContainer;
  });
  const createContext = vi.fn(async (selectedContainer: unknown) => {
    expect(selectedContainer).toBe(container);
    return { actorId: ActorId.create(cls.get('user.id'))._unsafeUnwrap() };
  });
  const prepareAuthorizedCandidate = vi.fn(async () => {
    expect(cls.get('v2PreviewReadOnly')).toBe(true);
    expect(cls.get('user.id')).toBe('app-reader');
    return ok(new Map([[tableId, table]]));
  });
  const service = new V2DataQueryService(
    { getContainer, getPreviewContainer, getContainerForRoutingSnapshot } as never,
    { createContext } as never,
    cls,
    { prepareAuthorizedCandidate } as never,
    { dataQueryCursorSigningKey: 'host-test-cursor-key' } as never
  );
  return {
    cls,
    service,
    getContainer,
    getPreviewContainer,
    getContainerForRoutingSnapshot,
    prepareAuthorizedCandidate,
    findOne,
    scope,
    publish,
  };
};

const actor = {
  user: { id: 'app-reader', name: 'Reader', email: 'reader@example.test' },
  permissions: [],
  appId: 'synthetic-app',
} as unknown as IClsStore;

describe('V2DataQueryService readonly validation acquisition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.admit.mockResolvedValue(admission);
    mocks.execute.mockResolvedValue(ok({ rows: [] }));
  });

  it.each([false, true])(
    'validates current/candidate schema without normal acquisition: %s',
    async (withCandidate) => {
      const fixture = setup(true);
      await fixture.cls.runWith(actor, async () => {
        const response = await fixture.service.validate(
          {
            definition,
            includeUsage: true,
            ...(withCandidate ? { candidate, candidateProof: 'synthetic-proof' } : {}),
          },
          'Bearer synthetic-token'
        );
        expect(response.status).toBe(200);
        expect(response.body.ok).toBe(true);
        expect(fixture.cls.get('v2PreviewReadOnly')).toBeUndefined();
        expect(fixture.cls.get('user.id')).toBe('app-reader');
      });

      expect(fixture.getPreviewContainer).toHaveBeenCalledOnce();
      expect(fixture.getContainer).not.toHaveBeenCalled();
      expect(fixture.getContainerForRoutingSnapshot).not.toHaveBeenCalled();
      expect(fixture.findOne).toHaveBeenCalled();
      expect(fixture.scope).toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
      if (withCandidate) {
        expect(fixture.prepareAuthorizedCandidate).toHaveBeenCalledWith(
          expect.objectContaining({ actorId: expect.anything() }),
          candidate,
          'synthetic-proof',
          'synthetic-token'
        );
      } else {
        expect(fixture.prepareAuthorizedCandidate).not.toHaveBeenCalled();
      }
    }
  );

  it('requires a declared V7 continuation binding while validating the first page without its value', async () => {
    const fixture = setup(true);
    const cursorDefinition = {
      ...definition,
      version: 7,
      parameters: { cursor: { type: 'string' } },
      page: { limit: 2, after: { type: 'parameter', name: 'cursor' } },
    };
    await fixture.cls.runWith(actor, async () => {
      for (const invalid of [
        { ...cursorDefinition, page: undefined },
        { ...cursorDefinition, page: { limit: 2 } },
        { ...cursorDefinition, parameters: {} },
      ]) {
        const response = await fixture.service.validate({ definition: invalid });
        expect(response.status).toBe(400);
        expect(response.body.ok).toBe(false);
      }
      const response = await fixture.service.validate({ definition: cursorDefinition });
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
    });
    expect(fixture.getContainerForRoutingSnapshot).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('retains normal metadata and admitted routing acquisition for execution', async () => {
    const fixture = setup(false);
    const response = await fixture.cls.runWith(actor, () =>
      fixture.service.execute({ definition })
    );

    expect(response.status).toBe(200);
    expect(fixture.getContainer).toHaveBeenCalledOnce();
    expect(fixture.getPreviewContainer).not.toHaveBeenCalled();
    expect(fixture.getContainerForRoutingSnapshot).toHaveBeenCalledWith(admission);
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ["a script's token to its base", true, baseId],
    ['a member to their own roles', undefined, undefined],
  ])('holds a library run of %s', async (_label, baseScopedUserToken, tempAuthBaseId) => {
    const fixture = setup(false);
    await fixture.cls.run(async () => {
      fixture.cls.set('user.id', 'usrLibraryCaller');
      if (baseScopedUserToken) {
        fixture.cls.set('tempAuthBaseId', baseId);
        fixture.cls.set('baseScopedUserToken', true);
      }
      await fixture.service.executeLibrary(baseId, { definition });
    });
    expect(mocks.admit).toHaveBeenLastCalledWith(
      expect.anything(),
      baseId,
      expect.objectContaining({ tempAuthBaseId, baseScopedUserToken })
    );
  });

  it('gives the route the error behind a 500 and reports nothing itself', async () => {
    const fixture = setup(false);
    const failure = domainError.infrastructure({
      code: 'data_query.execution_failed',
      message: 'Unable to execute data query',
      details: { sqlState: '53300' },
    });
    mocks.execute.mockResolvedValue(err(failure));
    const thrown = new Error('Synthetic metadata failure');
    await fixture.cls.runWith(actor, async () => {
      const returned = await fixture.service.executeRun({ definition });
      expect(returned.response.status).toBe(500);
      expect(returned.failure).toBe(failure);
      expect((await fixture.service.executeLibrary(baseId, { definition })).status).toBe(500);
      fixture.getContainer.mockRejectedValueOnce(thrown);
      const caught = await fixture.service.executeRun({ definition });
      expect(caught.response.status).toBe(500);
      expect(caught.failure).toBe(thrown);
    });

    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('reports a validate 500 through the route once and not for a direct caller', async () => {
    const fixture = setup(true);
    const thrown = new Error('Synthetic metadata failure');
    fixture.getPreviewContainer.mockRejectedValue(thrown);
    const status = vi.fn();
    await fixture.cls.runWith(actor, async () => {
      await new V2DataQueryController(fixture.service).validate(
        { definition },
        { headers: {} } as never,
        { status } as never
      );
      // App snapshot validation calls validate() directly and answers the failure itself.
      expect((await fixture.service.validate({ definition })).status).toBe(500);
    });

    expect(status).toHaveBeenCalledWith(500);
    expect(fixture.getPreviewContainer.mock.settledResults).toEqual([
      { type: 'rejected', value: thrown },
      { type: 'rejected', value: thrown },
    ]);
    expect(mocks.capture).toHaveBeenCalledOnce();
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), {
      type: 'v2_data_query.server_error',
    });
  });
});

describe('V2DataQueryService published execution observations', () => {
  const request = (
    amount: number,
    direction: 'asc' | 'desc' = 'desc',
    limit = 10,
    operator: 'is' | 'isGreater' | 'isLess' = 'is'
  ) => ({
    definition: {
      ...definition,
      parameters: { amount: { type: 'number' } },
      filter: { fieldId: amountId, operator, value: { type: 'parameter', name: 'amount' } },
      sort: [{ fieldId: amountId, order: direction }],
      page: { limit },
    },
    parameters: { amount },
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.admit.mockResolvedValue(admission);
    mocks.execute.mockResolvedValue(ok({ rows: [] }));
  });

  it('counts successful records runs with value-free bound shape and native elapsed time', async () => {
    const { service, cls, publish } = setup(false, true);
    const run = (amount: number, order?: 'asc' | 'desc', limit?: number) =>
      cls.runWith(actor, () =>
        service.executeLibrary(baseId, request(amount, order, limit), undefined, published)
      );
    const first = await run(143777);
    const sameShape = await run(555123, 'desc', 13);
    const differentOrder = await run(1021, 'asc');
    const differentLimitBucket = await run(1021, 'desc', 100);
    expect([
      first.status,
      sameShape.status,
      differentOrder.status,
      differentLimitBucket.status,
    ]).toEqual([200, 200, 200, 200]);
    expect(publish).toHaveBeenCalledTimes(4);
    expect(mocks.execute.mock.calls[0]?.[7]).toEqual(expect.any(Function));

    const windows = publish.mock.calls.map(([, window]) => window.snapshot());
    expect(windows[0]).toMatchObject({
      spaceId: admission.spaceId,
      baseId,
      tableId,
      requestCount: 1,
      shape: {
        publishedQuery: { ...published, indexable: true, executionScope: 'unrestricted' },
        whereShape: { fields: [{ fieldId: amountId, operatorFamily: 'equality' }] },
        orderShape: {
          fields: [
            { fieldId: amountId, direction: 'desc', nulls: 'last', source: 'sort' },
            { systemColumn: '__id', source: 'tieBreaker' },
          ],
        },
      },
    });
    expect(windows[0]!.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(windows[0]!.shapeHash).toBe(windows[1]!.shapeHash);
    expect(windows[0]!.shapeHash).not.toBe(windows[2]!.shapeHash);
    expect(windows[0]!.shapeHash).not.toBe(windows[3]!.shapeHash);
    expect(windows[0]!.shape.executionShape).toEqual({
      durationMs: windows[0]!.totalDurationMs,
      timedOut: false,
    });
  });

  it('distinguishes range directions even when their index operator family matches', async () => {
    const { service, cls, publish } = setup(false, true);
    await cls.runWith(actor, async () => {
      for (const operator of ['isGreater', 'isLess'] as const) {
        const response = await service.executeLibrary(
          baseId,
          request(50, 'desc', 10, operator),
          undefined,
          published
        );
        expect(response.status).toBe(200);
      }
    });
    expect(publish).toHaveBeenCalledTimes(2);
    const [greater, less] = publish.mock.calls.map(([, window]) => window.snapshot());
    expect(greater!.shape.whereShape).toEqual(less!.shape.whereShape);
    expect(greater!.shapeHash).not.toBe(less!.shapeHash);
  });

  it('keeps checkbox equality value-free and ineligible for structural index evidence', async () => {
    const { service, cls, publish } = setup(false, true);
    const checkboxDefinition = {
      ...definition,
      filter: {
        fieldId: checkboxId,
        operator: 'is',
        value: { type: 'parameter', name: 'checked' },
      },
      parameters: { checked: { type: 'boolean', nullable: true } },
      sort: [{ fieldId: amountId, order: 'desc' }],
    };
    await cls.runWith(actor, async () => {
      for (const checked of [true, false, null]) {
        const response = await service.executeLibrary(
          baseId,
          { definition: checkboxDefinition, parameters: { checked } },
          undefined,
          published
        );
        expect(response.status).toBe(200);
      }
    });
    expect(publish).toHaveBeenCalledTimes(3);
    const windows = publish.mock.calls.map(([, window]) => window.snapshot());
    expect(new Set(windows.map(({ shapeHash }) => shapeHash)).size).toBe(1);
    for (const { shape } of windows) {
      expect(shape.publishedQuery?.indexable).toBe(false);
      expect(shape.whereShape?.fields).toMatchObject([
        { fieldId: checkboxId, operatorFamily: 'unknown' },
      ]);
    }
    expect(mocks.execute.mock.calls.map((call) => call[7])).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('publishes no observation for inline, private, denied, and failed runs', async () => {
    const { service, cls, publish, scope } = setup(false, true);
    const raw = request(143777);
    await cls.runWith(actor, async () => {
      expect((await service.execute(raw)).status).toBe(200);
      expect((await service.executeLibrary(baseId, raw)).status).toBe(200);
      scope.mockReturnValueOnce(err(domainError.forbidden({ message: 'Synthetic denial' })));
      expect((await service.executeLibrary(baseId, raw, undefined, published)).body.ok).toBe(false);
      mocks.execute.mockResolvedValueOnce(
        err(domainError.infrastructure({ message: 'Synthetic read failure' }))
      );
      expect((await service.executeLibrary(baseId, raw, undefined, published)).body.ok).toBe(false);
    });
    expect(mocks.execute).toHaveBeenCalledTimes(3);
    expect(publish).not.toHaveBeenCalled();
  });

  it('omits successful aggregate executions from the published records stream', async () => {
    const { service, cls, publish } = setup(false, true);
    const response = await cls.runWith(actor, () =>
      service.executeLibrary(
        baseId,
        {
          definition: {
            version: 1,
            kind: 'aggregate',
            tableId,
            aggregates: [{ fieldId: amountId, statisticFunc: 'sum', alias: 'total' }],
          },
        },
        undefined,
        published
      )
    );
    expect(response.status).toBe(200);
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns while authorized plan evidence is pending and preserves counts on probe failure', async () => {
    const { service, cls, publish, scope } = setup(false, true);
    const sample = Promise.withResolvers<PublishedDataQueryPlan | undefined>();
    scope.mockReturnValueOnce(ok({ readableFieldIds: new Set([titleId, amountId]) }));
    mocks.execute.mockImplementationOnce((...args) => {
      expect(args[7]).toBeUndefined();
      args[6](sample.promise);
      return ok({ rows: [] });
    });

    const response = await cls.runWith(actor, () =>
      service.executeLibrary(baseId, request(143777), undefined, published)
    );
    expect(response.status).toBe(200);
    expect(publish).not.toHaveBeenCalled();
    sample.reject(new Error('Synthetic sample failure'));
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(publish.mock.calls[0]![1].snapshot()).toMatchObject({
      requestCount: 1,
      shape: { publishedQuery: { ...published, executionScope: 'restricted' } },
    });
  });

  it('publishes sampled evidence for a root qualified records query', async () => {
    const { service, cls, publish } = setup(false, true);
    const sample = Promise.withResolvers<PublishedDataQueryPlan | undefined>();
    mocks.executeRelation.mockImplementationOnce((...args) => {
      expect(args[1]).toMatchObject({ sources: [] });
      expect(args[4]).toEqual(expect.any(Function));
      args[3](sample.promise);
      return ok({ rows: [] });
    });
    const raw = request(12);
    const response = await cls.runWith(actor, () =>
      service.executeLibrary(
        baseId,
        {
          ...raw,
          definition: {
            ...raw.definition,
            version: 2,
            select: [{ fieldId: titleId, alias: 'title', source: 'root' }],
          },
        },
        undefined,
        published
      )
    );
    expect(response.status).toBe(200);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.executeRelation).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    const plan = { scan: 'sequential', scope: 'unrestricted' } as const;
    sample.resolve(plan);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(publish.mock.calls[0]![1].snapshot()).toMatchObject({
      requestCount: 1,
      shape: { publishedQuery: published },
      publishedQueryPlan: plan,
    });
  });
});
