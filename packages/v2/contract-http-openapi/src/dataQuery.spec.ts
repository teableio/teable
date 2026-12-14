import {
  ActorId,
  domainError,
  NoopLogger,
  RecordQueryPluginRunner,
  type IExecutionContext,
  startOperationAttribution,
} from '@teable/v2-core';
import {
  DataQueryService,
  QueryExecutionService,
  type DataQueryValidationResult,
  type ExecuteDataQueryRequest,
} from '@teable/v2-data-query';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { createDataQueryFetchHandler, type DataQueryFetchHandler } from './dataQuery';
import { generateV2OpenApiDocument } from './generate';

const input: ExecuteDataQueryRequest = {
  definition: {
    version: 1,
    kind: 'records',
    tableId: `tbl${'a'.repeat(16)}`,
    select: [{ fieldId: `fld${'b'.repeat(16)}`, alias: 'title' }],
  },
};
const context: IExecutionContext = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('reader')._unsafeUnwrap(),
};

const post = (body: unknown, operation: 'execute' | 'explain' = 'execute') =>
  new Request(`https://host/queries/${operation}`, {
    method: 'POST',
    headers: new Headers([
      ['Authorization', 'Bearer secret'],
      ['Content-Type', 'application/json'],
    ]),
    body: JSON.stringify(body),
  });

const responseOf = async (handler: DataQueryFetchHandler, request: Request) => {
  const result = await handler.handle(request);
  if (!result.matched) throw new Error('Expected route match');
  return result.response;
};

describe('generated data-query OpenAPI contract', () => {
  it('publishes validation only with opt-in and rejects execution input/output at that route', async () => {
    const hidden = await generateV2OpenApiDocument();
    expect(hidden.paths?.['/queries/validate']).toBeUndefined();
    const document = await generateV2OpenApiDocument({ includeDataQuery: true });
    const operation = document.paths?.['/queries/validate']?.post;
    const request = operation?.requestBody;
    const response = operation?.responses?.['200'];
    if (!request || '$ref' in request || !response || '$ref' in response)
      throw new Error('Missing validation schemas');
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    const acceptsRequest = ajv.compile(request.content['application/json'].schema!);
    const acceptsResponse = ajv.compile(response.content!['application/json'].schema!);
    expect(acceptsRequest(input)).toBe(true);
    expect(acceptsRequest({ ...input, parameters: {} })).toBe(false);
    expect(acceptsRequest({ ...input, includeUsage: true })).toBe(true);
    expect(acceptsRequest({ ...input, includeUsage: 'true' })).toBe(false);
    expect(acceptsRequest({ ...input, includeSchemaSignature: true })).toBe(true);
    expect(acceptsRequest({ ...input, includeSchemaSignature: 'true' })).toBe(false);
    expect(
      acceptsResponse({
        ok: true,
        data: {
          outputs: [
            {
              alias: 'title',
              cellValueType: 'string',
              wireType: 'string' as const,
              isMultipleCellValue: false,
              nullable: true,
            },
          ],
        },
      })
    ).toBe(true);
    expect(
      acceptsResponse({
        ok: true,
        data: {
          outputs: [],
          usage: [
            {
              source: 'root',
              tableId: input.definition.tableId,
              fieldId: `fld${'b'.repeat(16)}`,
              usages: ['projection'],
            },
          ],
        },
      })
    ).toBe(true);
    expect(
      acceptsResponse({
        ok: true,
        data: {
          outputs: [],
          usage: [
            {
              source: 'root',
              tableId: input.definition.tableId,
              fieldId: `fld${'b'.repeat(16)}`,
              usages: ['projection'],
              column: 'private_column',
            },
          ],
        },
      })
    ).toBe(false);
    expect(acceptsResponse({ ok: true, data: { rows: [] } })).toBe(false);
  });
  it('lets consumers validate recursive inline requests and result envelopes', async () => {
    const document = await generateV2OpenApiDocument({ includeDataQuery: true });
    const operation = document.paths?.['/queries/execute']?.post;
    const request = operation?.requestBody;
    if (!request || '$ref' in request) throw new Error('Missing query request body');
    const requestSchema = request.content['application/json']?.schema;
    if (!requestSchema) throw new Error('Missing query request schema');
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    // Ajv is a JSON Schema validator, not an OpenAPI loader: register nested schema resources.
    ajv.addSchema(requestSchema);
    const success = operation?.responses?.['200'];
    if (!success || '$ref' in success) throw new Error('Missing success response');
    const successSchema = success.content?.['application/json']?.schema;
    if (!successSchema) throw new Error('Missing success response schema');
    ajv.addSchema(successSchema);
    ajv.addSchema(document, 'urn:teable:openapi-test');
    const acceptsRequest = ajv.compile({
      $ref: 'urn:teable:openapi-test#/paths/~1queries~1execute/post/requestBody/content/application~1json/schema',
    });
    const inline = {
      definition: {
        version: 1,
        kind: 'records',
        tableId: `tbl${'a'.repeat(16)}`,
        select: [{ fieldId: `fld${'b'.repeat(16)}`, alias: 'title' }],
        parameters: { minimum: { type: 'number' } },
      },
      parameters: { minimum: 10 },
    };
    expect(acceptsRequest(inline)).toBe(true);
    expect(acceptsRequest(input)).toBe(true);
    const ranked = {
      ...inline,
      definition: {
        ...inline.definition,
        version: 9,
        select: [...inline.definition.select, { system: 'createdTime', alias: 'created' }],
        topN: { partitionBy: ['title'], orderBy: [{ alias: 'created', order: 'desc' }], limit: 3 },
      },
    };
    expect(acceptsRequest(ranked), JSON.stringify(acceptsRequest.errors)).toBe(true);
    for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) {
      expect(acceptsRequest({ ...ranked, definition: { ...ranked.definition, version } })).toBe(
        false
      );
    }
    const expression = {
      definition: {
        version: 3,
        kind: 'records',
        tableId: input.definition.tableId,
        parameters: { suffix: { type: 'string' } },
        select: [
          {
            alias: 'label',
            expr: {
              type: 'formula',
              formula: 'CONCATENATE({title}, {suffix})',
              references: {
                title: { type: 'field', fieldId: `fld${'b'.repeat(16)}` },
                suffix: { type: 'parameter', name: 'suffix' },
              },
            },
          },
        ],
        filter: {
          type: 'formula',
          formula: 'LEN({title}) > 2',
          references: { title: { type: 'field', fieldId: `fld${'b'.repeat(16)}` } },
        },
        sort: [{ alias: 'label', order: 'asc' }],
      },
      parameters: { suffix: '!' },
    };
    expect(acceptsRequest(expression)).toBe(true);
    expect(
      acceptsRequest({ ...expression, definition: { ...expression.definition, version: 4 } })
    ).toBe(true);
    const unique = {
      ...expression,
      definition: { ...expression.definition, version: 6, distinct: true },
    };
    expect(acceptsRequest(unique)).toBe(true);
    const cursor = {
      definition: {
        ...unique.definition,
        version: 7,
        parameters: {
          suffix: { type: 'string' },
          cursor: { type: 'string' },
          size: { type: 'number' },
        },
        page: {
          limit: { type: 'parameter', name: 'size' },
          after: { type: 'parameter', name: 'cursor' },
          includeTotal: true,
        },
      },
      parameters: { suffix: '!', size: 2 },
    };
    expect(acceptsRequest(cursor), JSON.stringify(acceptsRequest.errors)).toBe(true);
    expect(
      acceptsRequest({ ...cursor, parameters: { ...cursor.parameters, cursor: 'opaque+/=' } })
    ).toBe(true);
    expect(
      acceptsRequest({ ...cursor, definition: { ...cursor.definition, page: { limit: 2 } } })
    ).toBe(false);
    for (const page of [
      undefined,
      { limit: 2, offset: 0 },
      { limit: 2, after: 'literal-cursor' },
      { limit: 2, after: null },
      { limit: 2, after: { type: 'parameter', name: 'cursor', extra: true } },
    ]) {
      expect(acceptsRequest({ ...cursor, definition: { ...cursor.definition, page } })).toBe(false);
    }
    // Cursor pages are specific to V7.
    for (const version of [1, 2, 3, 4, 5, 6, 8, 9]) {
      expect(acceptsRequest({ ...cursor, definition: { ...cursor.definition, version } })).toBe(
        false
      );
    }
    for (const version of [1, 2, 3, 4, 5])
      expect(
        acceptsRequest({ ...unique, definition: { ...inline.definition, version, distinct: true } })
      ).toBe(false);
    for (const distinct of [false, 'true', null])
      expect(acceptsRequest({ ...unique, definition: { ...unique.definition, distinct } })).toBe(
        false
      );
    expect(
      (operation as unknown as Record<string, unknown>)['x-teable-data-query-capabilities']
    ).toMatchObject({
      definitionVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      recordsDistinct: { version: 6, grain: 'selectedOutputTuple' },
    });
    for (const quantifier of ['any', 'none']) {
      expect(
        acceptsRequest({
          ...expression,
          definition: {
            ...expression.definition,
            version: 5,
            relations: {
              items: {
                linkFieldId: `fld${'c'.repeat(16)}`,
                tableId: `tbl${'b'.repeat(16)}`,
                filter: { fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'ready' },
              },
            },
            filter: {
              conjunction: 'or',
              items: [{ relation: 'items', quantifier }, { not: expression.definition.filter }],
            },
          },
        })
      ).toBe(true);
    }
    const aggregate = {
      definition: {
        version: 4,
        kind: 'aggregate',
        tableId: input.definition.tableId,
        parameters: { minimum: { type: 'number' } },
        aggregates: [
          {
            alias: 'total',
            statisticFunc: 'sum',
            expr: {
              type: 'formula',
              formula: '{amount} * 2',
              references: { amount: { type: 'field', fieldId: `fld${'b'.repeat(16)}` } },
            },
            filter: { fieldId: `fld${'b'.repeat(16)}`, operator: 'isGreater', value: 0 },
          },
        ],
        having: {
          type: 'formula',
          formula: '{total} > {minimum}',
          references: {
            total: { type: 'output', alias: 'total' },
            minimum: { type: 'parameter', name: 'minimum' },
          },
        },
      },
      parameters: { minimum: 30 },
    };
    expect(acceptsRequest(aggregate), JSON.stringify(acceptsRequest.errors)).toBe(true);
    expect(
      acceptsRequest({ ...aggregate, definition: { ...aggregate.definition, version: 7 } })
    ).toBe(false);
    const tupleMetric = {
      alias: 'total',
      statisticFunc: 'unique',
      distinctBy: [
        aggregate.definition.aggregates[0].expr,
        {
          type: 'formula',
          formula: '{amount}',
          references: { amount: { type: 'field', fieldId: `fld${'b'.repeat(16)}` } },
        },
      ],
    };
    const v8 = {
      ...aggregate,
      definition: { ...aggregate.definition, version: 8, aggregates: [tupleMetric] },
    };
    expect(acceptsRequest(v8), JSON.stringify(acceptsRequest.errors)).toBe(true);
    // Only V8 aggregate definitions accept tuple metrics.
    for (const version of [1, 2, 3, 4, 5, 6, 7, 9]) {
      expect(acceptsRequest({ ...v8, definition: { ...v8.definition, version } })).toBe(false);
    }
    for (const metric of [
      { ...tupleMetric, fieldId: `fld${'b'.repeat(16)}` },
      { ...tupleMetric, expr: aggregate.definition.aggregates[0].expr },
      { ...tupleMetric, statisticFunc: 'sum' },
      { ...tupleMetric, distinctBy: [] },
      { ...tupleMetric, distinctBy: Array.from({ length: 9 }, () => tupleMetric.distinctBy[0]) },
    ]) {
      expect(
        acceptsRequest({ ...v8, definition: { ...v8.definition, aggregates: [metric] } })
      ).toBe(false);
    }
    for (const version of [1, 2, 3]) {
      expect(
        acceptsRequest({ ...aggregate, definition: { ...aggregate.definition, version } })
      ).toBe(false);
    }
    expect(
      acceptsRequest({
        ...aggregate,
        definition: {
          ...aggregate.definition,
          aggregates: [{ ...aggregate.definition.aggregates[0], fieldId: `fld${'b'.repeat(16)}` }],
        },
      })
    ).toBe(false);
    expect(
      acceptsRequest({
        ...aggregate,
        definition: {
          ...aggregate.definition,
          having: {
            ...aggregate.definition.having,
            references: { total: { type: 'field', fieldId: `fld${'b'.repeat(16)}` } },
          },
        },
      })
    ).toBe(false);
    for (const version of [1, 2, 999]) {
      expect(
        acceptsRequest({
          ...expression,
          definition: { ...expression.definition, version },
        })
      ).toBe(false);
    }
    for (const invalid of [
      {},
      { ...inline, reference: { libraryId: 'removed' } },
      { ...inline, actorId: 'admin' },
      { ...inline, contextParameters: { tenant: 'forged' } },
      { ...inline, scope: { allowAll: true } },
      { definition: { ...inline.definition, sql: 'SELECT secret' } },
      {
        reference: {
          libraryId: 'removed',
          queryId: `qry${'a'.repeat(16)}`,
          revision: { mode: 'latest' },
        },
      },
      {
        definition: {
          ...inline.definition,
          parameters: { minimum: { type: 'number', source: 'context' } },
        },
      },
    ]) {
      expect(acceptsRequest(invalid)).toBe(false);
    }
    const nested = {
      ...inline,
      definition: {
        ...inline.definition,
        filter: {
          conjunction: 'and',
          items: [{ not: { fieldId: `fld${'b'.repeat(16)}`, operator: 'is', value: 'sample' } }],
        },
      },
    };
    expect(acceptsRequest(nested)).toBe(true);
    expect(
      acceptsRequest({
        ...nested,
        definition: { ...nested.definition, filter: { not: { invalid: true } } },
      })
    ).toBe(false);
    const responseSchema = (status: string) => {
      const response = operation?.responses?.[status];
      if (!response || '$ref' in response) throw new Error(`Missing response ${status}`);
      const schema = response.content?.['application/json']?.schema;
      if (!schema) throw new Error(`Missing response schema ${status}`);
      return {
        $ref: `urn:teable:openapi-test#/paths/~1queries~1execute/post/responses/${status}/content/application~1json/schema`,
      };
    };
    const acceptsSuccess = ajv.compile(responseSchema('200'));
    expect(acceptsSuccess({ ok: true, data: { rows: [{ title: 'Alpha', amount: 10 }] } })).toBe(
      true
    );
    expect(
      acceptsSuccess({ ok: true, data: { rows: [{ optional: null, nested: ['value'] }] } })
    ).toBe(true);
    expect(
      acceptsSuccess({
        ok: true,
        data: { rows: [{ title: 'Alpha' }], page: { limit: 1, offset: 0, total: 3 } },
      })
    ).toBe(true);
    for (const page of [
      { limit: 1, nextCursor: 'opaque-cursor+/=' },
      { limit: 1, nextCursor: null },
      { limit: 1, nextCursor: 'opaque-cursor+/=', total: 3 },
      { limit: 1, nextCursor: null, total: 0 },
    ]) {
      expect(acceptsSuccess({ ok: true, data: { rows: [], page } })).toBe(true);
    }
    for (const invalid of [
      { ok: true },
      { ok: true, data: { rows: 'not an array' } },
      { ok: false, data: { rows: [] } },
      { ok: true, data: { rows: [], page: { limit: 1, offset: 0 } } },
      { ok: true, data: { rows: [], page: { limit: 1, offset: 0, total: -1 } } },
      { ok: true, data: { rows: [], page: { limit: 1 } } },
      { ok: true, data: { rows: [], page: { limit: 1, nextCursor: 42 } } },
      { ok: true, data: { rows: [], page: { limit: 1, nextCursor: null, offset: 0 } } },
      { ok: true, data: { rows: [], page: { limit: 1, nextCursor: null, total: -1 } } },
      { ok: true, data: { rows: [], page: { limit: 1, nextCursor: null, total: null } } },
    ]) {
      expect(acceptsSuccess(invalid)).toBe(false);
    }
    const acceptsError = ajv.compile(responseSchema('400'));
    expect(
      acceptsError({
        ok: false,
        error: {
          code: 'data_query.invalid_request',
          message: 'Invalid request',
          tags: ['validation'],
        },
      })
    ).toBe(true);
    expect(acceptsError({ ok: false, error: 'Invalid request' })).toBe(false);
  });
});

describe('opt-in data query Fetch adapter', () => {
  it.each([
    { limit: 1, nextCursor: 'opaque-next+/=' },
    { limit: 1, nextCursor: null },
    { limit: 1, nextCursor: null, total: 0 },
  ])('passes V7 cursor requests and pages through the authenticated boundary %j', async (page) => {
    const cursorInput: ExecuteDataQueryRequest = {
      definition: {
        version: 7,
        kind: 'records',
        tableId: input.definition.tableId,
        select: [{ system: 'id', alias: 'id' }],
        parameters: { cursor: { type: 'string' } },
        page: {
          limit: 1,
          after: { type: 'parameter', name: 'cursor' },
          ...('total' in page ? { includeTotal: true } : {}),
        },
      },
      parameters: { cursor: 'opaque-previous+/=' },
    };
    const data = { rows: [], page };
    const execute = vi.fn(async () => ok(data));
    const authenticate = vi.fn(() => context);
    const handler = createDataQueryFetchHandler({
      service: { execute, validate: vi.fn(async () => ok({ outputs: [] })) },
      createExecutionContext: authenticate,
    });
    const request = post(cursorInput);
    const response = await responseOf(handler, request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data });
    expect(authenticate).toHaveBeenCalledWith(request);
    expect(execute).toHaveBeenCalledWith(context, cursorInput);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('preserves an invalid cursor domain error without restarting execution', async () => {
    const execute = vi.fn(async () =>
      err(
        domainError.validation({
          code: 'data_query.invalid_cursor',
          message: 'Invalid structured query cursor',
        })
      )
    );
    const handler = createDataQueryFetchHandler({
      service: { execute, validate: vi.fn(async () => ok({ outputs: [] })) },
      createExecutionContext: () => context,
    });
    const response = await responseOf(handler, post(input));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'data_query.invalid_cursor' },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('authenticates validation and returns descriptions without executing', async () => {
    const execute = vi.fn(async () => ok({ rows: [] }));
    const validate = vi.fn(async () =>
      ok({
        outputs: [
          {
            alias: 'title',
            cellValueType: 'string',
            wireType: 'string' as const,
            isMultipleCellValue: false,
            nullable: true,
          },
        ],
      })
    );
    const authenticate = vi.fn(() => context);
    const handler = createDataQueryFetchHandler({
      service: { execute, validate },
      createExecutionContext: authenticate,
    });
    const request = new Request('https://host/queries/validate', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const response = await responseOf(handler, request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      data: {
        outputs: [
          {
            alias: 'title',
            cellValueType: 'string',
            wireType: 'string' as const,
            isMultipleCellValue: false,
            nullable: true,
          },
        ],
      },
    });
    expect(authenticate).toHaveBeenCalledWith(request);
    expect(validate).toHaveBeenCalledWith(context, input);
    expect(execute).not.toHaveBeenCalled();
  });
  it('omits unsolicited usage and signatures unless the request explicitly opts in', async () => {
    const validation = {
      outputs: [],
      schemaSignature: `sha256:${'a'.repeat(64)}`,
      usage: [
        {
          source: 'root',
          tableId: input.definition.tableId,
          fieldId: `fld${'b'.repeat(16)}`,
          usages: ['projection'],
        },
      ],
    } as const satisfies DataQueryValidationResult;
    const handler = createDataQueryFetchHandler({
      service: {
        validate: async () => ok(validation),
        execute: async () => ok({ rows: [] }),
      },
      createExecutionContext: () => context,
    });

    const defaultResponse = await responseOf(
      handler,
      new Request('https://host/queries/validate', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    );
    expect(await defaultResponse.json()).toEqual({ ok: true, data: { outputs: [] } });

    const usageResponse = await responseOf(
      handler,
      new Request('https://host/queries/validate', {
        method: 'POST',
        body: JSON.stringify({ ...input, includeUsage: true }),
      })
    );
    expect(await usageResponse.json()).toEqual({
      ok: true,
      data: { outputs: [], usage: validation.usage },
    });

    const signatureResponse = await responseOf(
      handler,
      new Request('https://host/queries/validate', {
        method: 'POST',
        body: JSON.stringify({ ...input, includeSchemaSignature: true }),
      })
    );
    expect(await signatureResponse.json()).toEqual({
      ok: true,
      data: { outputs: [], schemaSignature: validation.schemaSignature },
    });

    const bothResponse = await responseOf(
      handler,
      new Request('https://host/queries/validate', {
        method: 'POST',
        body: JSON.stringify({ ...input, includeUsage: true, includeSchemaSignature: true }),
      })
    );
    expect(await bothResponse.json()).toEqual({ ok: true, data: validation });
  });
  it('rejects an unsigned service result when a signature was requested', async () => {
    const handler = createDataQueryFetchHandler({
      service: {
        validate: async () => ok({ outputs: [] }),
        execute: async () => ok({ rows: [] }),
      },
      createExecutionContext: () => context,
    });
    const response = await responseOf(
      handler,
      new Request('https://host/queries/validate', {
        method: 'POST',
        body: JSON.stringify({ ...input, includeSchemaSignature: true }),
      })
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'data_query.invalid_response' },
    });
  });
  it('rejects an outputs-only service result when usage was requested', async () => {
    const handler = createDataQueryFetchHandler({
      service: {
        validate: async () => ok({ outputs: [] }),
        execute: async () => ok({ rows: [] }),
      },
      createExecutionContext: () => context,
    });
    const response = await responseOf(
      handler,
      new Request('https://host/queries/validate', {
        method: 'POST',
        body: JSON.stringify({ ...input, includeUsage: true }),
      })
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'data_query.invalid_response',
        message: 'Invalid data query response',
        tags: ['unexpected'],
      },
    });
  });
  it('does not mount the API root or old SQL route and rejects unsupported methods', async () => {
    const execute = vi.fn(async () => ok({ rows: [] }));
    const authenticate = vi.fn(() => context);
    const handler = createDataQueryFetchHandler({
      service: { validate: vi.fn(async () => ok({ outputs: [] })), execute },
      createExecutionContext: authenticate,
    });
    for (const path of ['/api/v2/queries/execute', '/sql-query', '/queries/execute/']) {
      expect(await handler.handle(new Request(`https://host${path}`))).toEqual({ matched: false });
    }
    for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
      const response = await responseOf(
        handler,
        new Request('https://host/queries/execute', { method })
      );
      expect(response.status).toBe(405);
      expect(response.headers.get('Allow')).toBe('POST');
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: 'data_query.method_not_allowed' },
      });
    }
    expect(authenticate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { ...input, reference: { libraryId: 'removed' } },
    { ...input, actorId: 'admin' },
    { ...input, groups: ['admin'] },
    { ...input, scope: { allowAll: true } },
    { ...input, contextParameters: { tenant: 'attacker' } },
    { ...input, sql: 'SELECT secret FROM accounts' },
    {
      reference: {
        libraryId: 'removed',
        queryId: `qry${'a'.repeat(16)}`,
        revision: { mode: 'latest' },
      },
    },
  ])(
    'rejects obsolete input or body-derived authority at the shared boundary: %j',
    async (body) => {
      const service = new QueryExecutionService(
        new DataQueryService(
          {
            findOne: async () => {
              throw new Error('Invalid requests must not load metadata');
            },
          },
          new RecordQueryPluginRunner([], new NoopLogger()),
          {
            execute: async () => {
              throw new Error('Invalid requests must not execute');
            },
          }
        )
      );
      const handler = createDataQueryFetchHandler({
        service,
        createExecutionContext: () => context,
      });
      const response = await responseOf(handler, post(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        ok: false,
        error: {
          code: 'data_query.invalid_request',
          message: 'Provide a query definition and optional public parameters',
          tags: ['validation'],
        },
      });
    }
  );

  it('rejects malformed JSON without reflecting its body', async () => {
    const execute = vi.fn(async () => ok({ rows: [] }));
    const handler = createDataQueryFetchHandler({
      service: { validate: vi.fn(async () => ok({ outputs: [] })), execute },
      createExecutionContext: () => context,
    });
    const response = await responseOf(
      handler,
      new Request('https://host/queries/execute', {
        method: 'POST',
        body: '{"password":"secret"',
      })
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('secret');
    expect(execute).not.toHaveBeenCalled();
  });

  it('sanitizes authentication exceptions and never executes unauthenticated requests', async () => {
    const execute = vi.fn(async () => ok({ rows: [] }));
    const handler = createDataQueryFetchHandler({
      service: { validate: vi.fn(async () => ok({ outputs: [] })), execute },
      createExecutionContext: () => {
        throw new Error('Bearer secret password');
      },
    });
    const response = await responseOf(handler, post(input));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'data_query.context_failed',
        message: 'Unable to resolve data query execution context',
        tags: ['unexpected'],
      },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    [domainError.unauthorized({ message: 'Bearer secret' }), 401, 'data_query.unauthorized'],
    [domainError.forbidden({ message: 'Tenant secret policy' }), 403, 'data_query.forbidden'],
  ] as const)(
    'sanitizes typed authentication denials while preserving status',
    async (error, status, code) => {
      const execute = vi.fn(async () => ok({ rows: [] }));
      const handler = createDataQueryFetchHandler({
        service: { validate: vi.fn(async () => ok({ outputs: [] })), execute },
        createExecutionContext: () => {
          throw error;
        },
      });
      const response = await responseOf(handler, post(input));
      expect(response.status).toBe(status);
      const body = await response.json();
      expect(body).toMatchObject({ ok: false, error: { code } });
      expect(JSON.stringify(body)).not.toContain('secret');
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it.each([
    [domainError.validation({ code: 'query.invalid', message: 'Invalid query' }), 400],
    [domainError.unauthorized({ code: 'query.unauthorized', message: 'Unauthorized' }), 401],
    [domainError.forbidden({ code: 'query.denied', message: 'Access denied' }), 403],
    [domainError.notFound({ code: 'query.missing', message: 'Query not found' }), 404],
  ] as const)(
    'maps returned domain errors to existing HTTP statuses: %j',
    async (error, status) => {
      const handler = createDataQueryFetchHandler({
        service: {
          validate: vi.fn(async () => ok({ outputs: [] })),
          execute: async () => err(error),
        },
        createExecutionContext: () => context,
      });
      const response = await responseOf(handler, post(input));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        ok: false,
        error: { code: error.code, message: error.message, tags: error.tags },
      });
    }
  );

  it.each([
    domainError.unexpected({
      message: 'Failed to load table: SELECT private_secret FROM tenants',
      details: { sql: 'private_secret' },
      localization: { i18nKey: 'httpErrors.user.notFound', context: { dsn: 'private_secret' } },
    }),
    domainError.infrastructure({
      message: 'Connection failed: private_secret',
      details: { connection: 'private_secret' },
    }),
    domainError.invariant({ message: 'Internal metadata invariant private_secret' }),
  ])('sanitizes returned internal domain failures at the public boundary', async (error) => {
    const handler = createDataQueryFetchHandler({
      service: {
        validate: vi.fn(async () => ok({ outputs: [] })),
        execute: async () => err(error),
      },
      createExecutionContext: () => context,
    });
    const response = await responseOf(handler, post(input));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, error: { code: 'data_query.execution_failed' } });
    expect(JSON.stringify(body)).not.toContain('private_secret');
    expect(body.error).not.toHaveProperty('details');
    expect(body.error).not.toHaveProperty('localization');
  });

  it.each(['execute', 'explain'] as const)(
    'reports missing cursor signing configuration on %s without exposing internal diagnostics',
    async (operation) => {
      const missingKey = async () =>
        err(
          domainError.infrastructure({
            code: 'data_query.cursor_not_configured',
            message: 'private diagnostic',
            details: { connection: 'private diagnostic' },
          })
        );
      const handler = createDataQueryFetchHandler({
        service: { execute: missingKey, validate: vi.fn() },
        explainService: { explain: missingKey },
        createExecutionContext: () => context,
      });
      const response = await responseOf(handler, post(input, operation));
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error.code).toBe('data_query.cursor_not_configured');
      for (const setting of ['SECRET_KEY', 'BACKEND_JWT_SECRET', 'BACKEND_SESSION_SECRET']) {
        expect(body.error.message).toContain(setting);
      }
      expect(JSON.stringify(body)).not.toContain('private diagnostic');
    }
  );

  it('preserves timeout status and code without forwarding internal diagnostics', async () => {
    const handler = createDataQueryFetchHandler({
      service: {
        validate: vi.fn(async () => ok({ outputs: [] })),
        execute: async () =>
          err(
            domainError.infrastructure({
              code: 'data_query.timeout',
              message: 'private_secret',
              details: { sql: 'private_secret' },
            })
          ),
      },
      createExecutionContext: () => context,
    });
    const response = await responseOf(handler, post(input));
    expect(response.status).toBe(504);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, error: { code: 'data_query.timeout' } });
    expect(JSON.stringify(body)).not.toContain('private_secret');
  });

  it('rejects non-JSON execution output instead of producing a malformed success body', async () => {
    const handler = createDataQueryFetchHandler({
      service: {
        validate: vi.fn(async () => ok({ outputs: [] })),
        execute: async () => ok({ rows: [{ invalid: BigInt(1) }] }),
      },
      createExecutionContext: () => context,
    });
    const response = await responseOf(handler, post(input));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'data_query.invalid_response',
        message: 'Invalid data query response',
        tags: ['unexpected'],
      },
    });
  });

  it('sanitizes unexpected service exceptions', async () => {
    const handler = createDataQueryFetchHandler({
      service: {
        validate: vi.fn(async () => ok({ outputs: [] })),
        execute: async () => {
          throw new Error('SELECT password FROM secret; token=secret');
        },
      },
      createExecutionContext: () => context,
    });
    const response = await responseOf(handler, post(input));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'data_query.execution_failed',
        message: 'Unable to execute data query',
        tags: ['unexpected'],
      },
    });
  });
});
