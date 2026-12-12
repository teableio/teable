import { createRouterClient } from '@orpc/server';
import type { IHandlerResolver } from '@teable/v2-contract-http';
import {
  ActorId,
  AttachmentPublicAccess,
  BaseId,
  FieldId,
  FieldName,
  ListTableRecordsResult,
  NoopAttachmentUrlSignerService,
  NoopLogger,
  RecordQueryPluginRunner,
  Table,
  TableId,
  TableName,
  domainError,
  err,
  ok,
  v2CoreTokens,
  type AttachmentPublicLinkRequest,
  type AttachmentSignRequest,
  type AttachmentSignedUrls,
  type DomainError,
  type IQueryBus,
  startOperationAttribution,
} from '@teable/v2-core';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { executeListTableRecordsEndpoint } from './handlers/tables/listTableRecords';
import { createV2OrpcRouter } from './router';

const TABLE_ID = `tbl${'a'.repeat(16)}`;

const createClientWithQueryError = (error: DomainError) => {
  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap())
    .withId(TableId.create(TABLE_ID)._unsafeUnwrap())
    .withName(TableName.create('Records')._unsafeUnwrap());
  builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
  builder.view().defaultGrid().done();
  const table = builder.build()._unsafeUnwrap();
  const tableQueryService = { getById: vi.fn(async () => ok(table)) };
  const recordQueryPluginRunner = new RecordQueryPluginRunner([], new NoopLogger());
  const queryBus = { execute: vi.fn(async () => err(error)) } as unknown as IQueryBus;
  const container = {
    resolve: (token: unknown) => {
      if (token === v2CoreTokens.queryBus) return queryBus;
      if (token === v2CoreTokens.tableQueryService) return tableQueryService;
      if (token === v2CoreTokens.recordQueryPluginRunner) return recordQueryPluginRunner;
      if (token === v2CoreTokens.attachmentUrlSignerService)
        return new NoopAttachmentUrlSignerService();
      throw new Error(`unexpected token: ${String(token)}`);
    },
  } as unknown as IHandlerResolver;

  return createRouterClient(
    createV2OrpcRouter({
      createContainer: () => container,
      createExecutionContext: () => ({
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      }),
    }),
    { context: {} }
  );
};

const createCommandClient = (error: DomainError) => {
  const commandBus = { execute: vi.fn(async () => err(error)) };
  const container = {
    resolve: (token: unknown) => {
      if (token === v2CoreTokens.commandBus) return commandBus;
      throw new Error(`unexpected token: ${String(token)}`);
    },
  } as unknown as IHandlerResolver;
  return createRouterClient(
    createV2OrpcRouter({
      createContainer: () => container,
      createExecutionContext: () => ({
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      }),
    }),
    { context: {} }
  );
};

/**
 * The mapper decides the status; this dispatch is what the ORPC/OpenAPI surface
 * actually sends. Without the `GATEWAY_TIMEOUT` branch every non-400/403/404
 * status collapses into ORPC `INTERNAL_SERVER_ERROR`, i.e. a read that outran its
 * budget would still reach the client as a 500.
 */
describe('v2 orpc domain error dispatch', () => {
  type RouterClient = ReturnType<typeof createCommandClient>;
  const RECORD_ID = `rec${'a'.repeat(16)}`;
  const procedures: Array<{ name: string; call: (client: RouterClient) => Promise<unknown> }> = [
    {
      name: 'createRecord',
      call: (client) => client.tables.createRecord({ tableId: TABLE_ID, fields: {} }),
    },
    {
      name: 'createRecords',
      call: (client) =>
        client.tables.createRecords({ tableId: TABLE_ID, records: [{ fields: {} }] }),
    },
    {
      name: 'updateRecord',
      call: (client) =>
        client.tables.updateRecord({ tableId: TABLE_ID, recordId: RECORD_ID, fields: {} }),
    },
  ];
  const failures = [
    {
      error: domainError.conflict({
        code: 'schema_coordination.busy',
        message: 'Schema coordination is busy',
        details: { mode: 'shared' },
      }),
      code: 'CONFLICT',
      status: 409,
    },
    {
      error: domainError.infrastructure({ code: 'vcs.write_busy', message: 'Writes are paused' }),
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
    },
    {
      error: domainError.unexpected({ code: 'db.failure', message: 'Unexpected database failure' }),
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
    },
  ];

  it.each(
    procedures.flatMap((procedure) => failures.map((failure) => ({ procedure, ...failure })))
  )(
    'dispatches $procedure.name $code without losing domain details',
    async ({ procedure, error, code, status }) => {
      const thrown = await procedure.call(createCommandClient(error)).catch((e: unknown) => e);
      expect(thrown).toMatchObject({
        code,
        status,
        message: error.message,
        data: { domainCode: error.code, domainTags: error.tags, details: error.details },
      });
      // Server-side reporting groups by where the domain error was created.
      expect((thrown as Error).stack).toBe(error.stack);
    }
  );

  it('reports a database statement timeout as a gateway timeout', async () => {
    const client = createClientWithQueryError(
      domainError.infrastructure({
        code: 'db.statement_timeout',
        message: 'Failed to load table records: canceling statement due to statement timeout',
        details: { pgCode: '57014' },
      })
    );

    await expect(client.tables.listRecords({ tableId: TABLE_ID })).rejects.toMatchObject({
      code: 'GATEWAY_TIMEOUT',
      data: { domainCode: 'db.statement_timeout' },
    });
  });

  it('keeps an unclassified query failure internal', async () => {
    const client = createClientWithQueryError(
      domainError.unexpected({
        code: 'db.undefined_column',
        message: 'Failed to load table records: column "missing" does not exist',
      })
    );

    await expect(client.tables.listRecords({ tableId: TABLE_ID })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      data: { domainCode: 'db.undefined_column' },
    });
  });

  it('keeps the existing bad request mapping', async () => {
    const client = createClientWithQueryError(
      domainError.validation({ message: 'Invalid ListTableRecordsQuery input' })
    );

    await expect(client.tables.listRecords({ tableId: TABLE_ID })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});

describe('v2 orpc record reads', () => {
  const FILES_FIELD_ID = `fld${'f'.repeat(16)}`;
  const RECORD_ID = `rec${'r'.repeat(16)}`;
  // as the cell stores it: the URL it carries expired long ago
  const storedItem = {
    id: 'act1',
    name: 'photo.png',
    path: 'table/tok1',
    token: 'tok1',
    size: 10,
    mimetype: 'image/png',
    presignedUrl: 'https://storage/expired/tok1',
  };

  const setup = () => {
    const builder = Table.builder()
      .withBaseId(BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap())
      .withId(TableId.create(TABLE_ID)._unsafeUnwrap())
      .withName(TableName.create('Records')._unsafeUnwrap());
    builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
    builder
      .field()
      .attachment()
      .withId(FieldId.create(FILES_FIELD_ID)._unsafeUnwrap())
      .withName(FieldName.create('Files')._unsafeUnwrap())
      .withPublicAccess(AttachmentPublicAccess.enabled())
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    const record = {
      id: RECORD_ID,
      fields: { [FILES_FIELD_ID]: [storedItem] },
      version: 1,
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    };
    // a group header holds the value its records share
    const groups = [{ fields: { [FILES_FIELD_ID]: [storedItem] }, count: 1 }];
    const queryBus = {
      execute: vi.fn(async () => ok(ListTableRecordsResult.create([record], 1, 0, 100, groups))),
    } as unknown as IQueryBus;
    const signer = {
      signItems: vi.fn(
        async (
          items: ReadonlyArray<AttachmentSignRequest>
        ): Promise<Result<ReadonlyMap<string, AttachmentSignedUrls>, DomainError>> =>
          ok(
            new Map(
              items.map(({ token }) => [token, { presignedUrl: `https://storage/fresh/${token}` }])
            )
          )
      ),
      invalidatePreview: vi.fn(async () => ok(undefined)),
      publicLinks: vi.fn(async (cells: ReadonlyArray<AttachmentPublicLinkRequest>) =>
        ok(cells.map(({ attachmentId }) => ({ publicUrl: `https://files/${attachmentId}` })))
      ),
    };
    const container = {
      resolve: (token: unknown) => {
        if (token === v2CoreTokens.queryBus) return queryBus;
        if (token === v2CoreTokens.tableQueryService)
          return { getById: vi.fn(async () => ok(table)) };
        if (token === v2CoreTokens.recordQueryPluginRunner)
          return new RecordQueryPluginRunner([], new NoopLogger());
        if (token === v2CoreTokens.attachmentUrlSignerService) return signer;
        throw new Error(`unexpected token: ${String(token)}`);
      },
    } as unknown as IHandlerResolver;
    const client = createRouterClient(
      createV2OrpcRouter({
        createContainer: () => container,
        createExecutionContext: () => ({
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('system')._unsafeUnwrap(),
        }),
      }),
      { context: {} }
    );
    return { client, container, queryBus, signer };
  };

  const presented = {
    ...storedItem,
    presignedUrl: 'https://storage/fresh/tok1',
    publicUrl: 'https://files/act1',
  };

  it('lists records with fresh signed URLs and public links', async () => {
    const { client } = setup();

    const response = await client.tables.listRecords({ tableId: TABLE_ID });

    expect(response.data.records[0]!.fields[FILES_FIELD_ID]).toEqual([presented]);
  });

  it('signs group headers without public links, since a header names no record', async () => {
    for (const cellFormat of ['json', 'text'] as const) {
      const { client, signer } = setup();

      const response = await client.tables.listRecords({ tableId: TABLE_ID, cellFormat });

      expect(response.data.groups![0]!.fields[FILES_FIELD_ID]).toEqual([
        { ...storedItem, presignedUrl: 'https://storage/fresh/tok1' },
      ]);
      // the records and the header share a token: one signer call signs both
      expect(signer.signItems).toHaveBeenCalledTimes(1);
    }
  });

  it('fails the read when the signer fails', async () => {
    const { container, queryBus, signer } = setup();
    signer.signItems.mockResolvedValueOnce(
      err(domainError.infrastructure({ code: 'storage.down', message: 'Storage down' }))
    );

    const result = await executeListTableRecordsEndpoint(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      },
      { tableId: TABLE_ID },
      queryBus,
      { container, signer }
    );

    expect(result.status).toBe(500);
  });

  it('gets a record with fresh signed URLs and public links', async () => {
    const { client } = setup();

    const response = await client.tables.getRecord({ tableId: TABLE_ID, recordId: RECORD_ID });

    expect(response.data.record.fields[FILES_FIELD_ID]).toEqual([presented]);
  });

  it('leaves the cells as stored for a read that passes no signer', async () => {
    const { container, queryBus } = setup();

    const result = await executeListTableRecordsEndpoint(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      },
      { tableId: TABLE_ID },
      queryBus,
      { container }
    );

    expect(result.status).toBe(200);
    expect(result.body.ok && result.body.data.records[0]!.fields[FILES_FIELD_ID]).toEqual([
      storedItem,
    ]);
  });
});
