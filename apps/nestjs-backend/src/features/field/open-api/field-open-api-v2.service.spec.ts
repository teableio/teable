/* eslint-disable sonarjs/no-identical-functions */
/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable @typescript-eslint/naming-convention */
import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpException, HttpStatus } from '@nestjs/common';

import {
  CellValueType,
  DbFieldType,
  FieldType,
  getDefaultFormatting,
  type IFieldRo,
  type IFieldVo,
} from '@teable/core';
import { v2RecordRepositoryPostgresTokens } from '@teable/v2-adapter-table-repository-postgres';
import type * as V2ContractHttp from '@teable/v2-contract-http';
import {
  ActorId,
  DefaultTableMapper,
  FieldConversionPreparationService,
  ListFieldsResult,
  startOperationAttribution,
  tableProvisionPendingError,
  UpdateFieldCommand,
  v2CoreTokens,
  type FieldConversionPreparation,
  type IExecutionContext,
  type ITablePersistenceDTO,
  type Table,
} from '@teable/v2-core';
import { ClsService } from 'nestjs-cls';
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

// Mapping tests inject their service dependencies explicitly; keep database and
// application bootstrap code outside this unit test boundary.
vi.mock('@teable/db-main-prisma', () => ({ PrismaService: class PrismaService {} }));
vi.mock('../../field-cache/field-cache.service', () => ({
  FieldCacheService: class FieldCacheService {},
}));
vi.mock('../../v2/v2-container.service', () => ({
  V2ContainerService: class V2ContainerService {},
}));
vi.mock('../../v2/v2-execution-context.factory', () => ({
  V2ExecutionContextFactory: class V2ExecutionContextFactory {},
}));
vi.mock('../../field-reference-admission/field-reference-admission.service', () => ({
  FieldReferenceAdmissionService: class FieldReferenceAdmissionService {},
}));
vi.mock('../../table-index/table-index.service', () => ({
  TableIndexService: class TableIndexService {},
}));

const {
  executeDeleteFieldEndpoint,
  executeDuplicateFieldEndpoint,
  executeUpdateFieldEndpoint,
  executeUpdateRecordEndpoint,
} = vi.hoisted(() => ({
  executeDeleteFieldEndpoint: vi.fn(),
  executeDuplicateFieldEndpoint: vi.fn(),
  executeUpdateFieldEndpoint: vi.fn(),
  executeUpdateRecordEndpoint: vi.fn(),
}));

vi.mock('@teable/v2-contract-http-implementation/handlers', () => ({
  executeDeleteFieldEndpoint,
  executeDuplicateFieldEndpoint,
  executeUpdateFieldEndpoint,
  executeUpdateRecordEndpoint,
}));

vi.mock('@teable/v2-contract-http', async (importOriginal) => {
  const original = await importOriginal<typeof V2ContractHttp>();
  return {
    ...original,
    mapFieldToDto: (field: unknown, primaryFieldId?: unknown) => {
      const testDto = (field as { __testDto?: Record<string, unknown> }).__testDto;
      if (testDto) return { isErr: () => false, value: testDto };
      return original.mapFieldToDto(field as never, primaryFieldId as never);
    },
  };
});

import type { IClsStore } from '../../../types/cls';
import { FieldOpenApiV2Service } from './field-open-api-v2.service';

type ITestFieldOpenApiV2Service = {
  mapLegacyCreateFieldToV2: (
    ro: Record<string, unknown>,
    table?: {
      getField: (
        predicate: (candidate: {
          id: () => { equals: (id: unknown) => boolean };
          relationship: () => { toString: () => string };
        }) => boolean
      ) =>
        | {
            isErr: () => false;
            value: { relationship: () => { toString: () => string } };
          }
        | {
            isErr: () => true;
          };
    }
  ) => Record<string, unknown>;
  mapConvertFieldToV2: (
    ro: Record<string, unknown>,
    currentField?: Record<string, unknown>
  ) => Record<string, unknown>;
  mapLegacyUpdateFieldToV2: (
    ro: Record<string, unknown>,
    currentField?: Record<string, unknown>
  ) => Record<string, unknown>;
  normalizeFieldVo: (field: unknown) => IFieldVo;
  createField: (tableId: string, fieldRo: Record<string, unknown>) => Promise<IFieldVo>;
  createFields: (tableId: string, fieldRos: Array<Record<string, unknown>>) => Promise<IFieldVo[]>;
  extractFieldVoFromTableDto: (
    tableDto: {
      fields: Array<Record<string, unknown>>;
    },
    fieldId: string
  ) => Promise<IFieldVo>;
  hasDuplicatedDbFieldName: (
    table: { getFields: () => Array<unknown> },
    dbFieldName: string
  ) => boolean;
  completeLegacyLinkDbConfigForCreate: (
    v2Field: Record<string, unknown>,
    currentTable: {
      dbTableName: () => {
        isErr: () => boolean;
        value: { value: () => { isErr: () => boolean; value: string } };
      };
    },
    tableQueryService: {
      getById: () => Promise<{
        isErr: () => boolean;
        value: {
          dbTableName: () => {
            isErr: () => boolean;
            value: { value: () => { isErr: () => boolean; value: string } };
          };
        };
      }>;
    },
    context: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  prepareConvertFieldInput: (
    table: Table,
    fieldId: string,
    field: Record<string, unknown>
  ) => Result<{ tableId: string; fieldId: string; field: Record<string, unknown> }, unknown>;
};

const createService = () =>
  new FieldOpenApiV2Service(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  ) as unknown as ITestFieldOpenApiV2Service;

const createV2ContainerService = (commandBus: unknown, tableQueryService: unknown) => {
  const tracer = {
    startSpan: vi.fn(() => ({
      setAttribute: vi.fn(),
      setAttributes: vi.fn(),
      recordError: vi.fn(),
      end: vi.fn(),
    })),
    withSpan: vi.fn(async (_span, callback: () => Promise<unknown>) => callback()),
    getActiveSpan: vi.fn(),
  };
  const container = {
    resolve: vi.fn((token: { description?: string }) => {
      if (token.description === 'v2.core.tracer') {
        return tracer;
      }
      if (token.description === 'v2.core.commandBus') {
        return commandBus;
      }
      if (token.description === 'v2.core.tableQueryService') {
        return tableQueryService;
      }
      return undefined;
    }),
  };

  return {
    getContainerForTable: vi.fn().mockResolvedValue(container),
    getContainer: vi.fn().mockResolvedValue(container),
  };
};

const createFieldReferenceAdmissionService = () => ({
  assertSameSpaceLinkTarget: vi.fn(),
  assertNewForeignTableAllowed: vi.fn(),
});

describe('FieldOpenApiV2Service deleteField', () => {
  it('delegates delete state handling to the v2 delete endpoint', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const fieldId = `fld${'b'.repeat(16)}`;
    const baseId = `bse${'d'.repeat(16)}`;
    const context: Record<string, unknown> = {};
    executeDeleteFieldEndpoint.mockResolvedValue({
      status: 200,
      body: { ok: true },
    });
    const commandBus = {
      execute: vi.fn().mockResolvedValue({ isErr: () => false }),
    };
    const tableQueryService = {
      getById: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          baseId: () => ({ toString: () => baseId }),
        },
      }),
    };
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token === v2CoreTokens.commandBus) return commandBus;
        if (token === v2CoreTokens.tableQueryService) return tableQueryService;
        throw new Error(`Unexpected token ${String(token)}`);
      }),
    };
    const fieldCacheService = {
      invalidateTables: vi.fn(),
    };
    const service = new FieldOpenApiV2Service(
      {
        getContainerForTable: vi.fn().mockResolvedValue(container),
      } as never,
      {
        createContext: vi.fn().mockResolvedValue(context),
      } as never,
      fieldCacheService as never,
      {
        get: vi.fn((key: string) => (key === 'user.id' ? `usr${'f'.repeat(16)}` : undefined)),
      } as never,
      {} as never,
      {} as never
    );

    await service.deleteField(tableId, fieldId);

    expect(executeDeleteFieldEndpoint).toHaveBeenCalledWith(
      context,
      {
        baseId,
        tableId,
        fieldId,
      },
      commandBus
    );
    expect(fieldCacheService.invalidateTables).toHaveBeenCalledWith([tableId]);
  });
});

describe('FieldOpenApiV2Service getSnapshotBulk', () => {
  const createSnapshotField = (fieldId: string, dto: IFieldVo, version = 9) => ({
    id: () => ({ toString: () => fieldId }),
    isProvisionPending: () => false,
    version: () => ({
      isErr: () => false,
      isOk: () => true,
      value: { toNumber: () => version },
    }),
    get __testDto() {
      return dto;
    },
  });

  it('maps GetFieldSnapshots without a Prisma reread', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const fieldId = `fld${'b'.repeat(16)}`;
    const currentField = { id: fieldId, name: 'Current name' } as IFieldVo;
    const field = createSnapshotField(fieldId, currentField);
    const execute = vi.fn(async () => ({
      isErr: () => false,
      value: {
        snapshots: [{ id: fieldId, version: 9, field }],
        fields: [field],
        primaryFieldId: { equals: () => false },
      },
    }));
    const prismaService = {
      txClient: vi.fn(),
    };
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      prismaService as never,
      {} as never
    );

    const snapshots = await service.getSnapshotBulk(tableId, [fieldId]);
    expect(snapshots).toEqual([
      {
        id: fieldId,
        v: 9,
        type: 'json0',
        data: expect.objectContaining({ id: fieldId, name: 'Current name' }),
      },
    ]);
    expect(prismaService.txClient).not.toHaveBeenCalled();
    expect(
      execute.mock.calls[0]?.[1].fieldIds?.map((id: { toString(): string }) => id.toString())
    ).toEqual([fieldId]);
  });

  it('returns an empty bulk when GetFieldSnapshots omits version-less fields', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const fieldId = `fld${'b'.repeat(16)}`;
    const execute = vi.fn(async () => ({
      isErr: () => false,
      value: {
        snapshots: [],
        fields: [],
      },
    }));
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      { txClient: vi.fn() } as never,
      {} as never
    );

    await expect(service.getSnapshotBulk(tableId, [fieldId])).resolves.toEqual([]);
  });

  it('fills missing cross-base baseId on conditional snapshots without listing host fields', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const hostBaseId = `bse${'a'.repeat(16)}`;
    const foreignBaseId = `bse${'b'.repeat(16)}`;
    const fieldId = `fld${'c'.repeat(16)}`;
    const currentField = {
      id: fieldId,
      name: 'Cross-base rollup',
      type: FieldType.ConditionalRollup,
      options: { foreignTableId, expression: 'countall({values})' },
    } as IFieldVo;
    const field = createSnapshotField(fieldId, currentField);
    const execute = vi.fn(async () => ({
      isErr: () => false,
      value: {
        snapshots: [{ id: fieldId, version: 9, field }],
        fields: [field],
        primaryFieldId: { equals: () => false },
      },
    }));
    const tableMeta = {
      findUnique: vi.fn(async () => ({ baseId: hostBaseId })),
      findMany: vi.fn(async () => [{ id: foreignTableId, baseId: foreignBaseId }]),
    };
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      { txClient: () => ({ tableMeta }) } as never,
      {} as never
    );

    const snapshots = await service.getSnapshotBulk(tableId, [fieldId]);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.data.options).toMatchObject({ baseId: foreignBaseId, foreignTableId });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(tableMeta.findMany).toHaveBeenCalledTimes(1);
  });

  it('hydrates lookup snapshot choices from the source field once per foreign table', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const sourceFieldId = `fld${'d'.repeat(16)}`;
    let sourceChoices = [{ id: 'choBefore', name: 'Before', color: 'blueBright' }];
    const lookupFields = Array.from({ length: 22 }, (_, index) => ({
      id: `fld${String(index).padStart(16, '0')}`,
      name: `Lookup ${index}`,
      type: 'singleLineText',
      isLookup: true,
      lookupOptions: { foreignTableId, lookupFieldId: sourceFieldId },
      options: { choices: [{ name: 'Before' }] },
    }));
    const execute = vi.fn(
      async (
        _context: unknown,
        query: { tableId: { toString(): string }; fieldIds?: ReadonlyArray<{ toString(): string }> }
      ) => {
        const id = query.tableId.toString();
        if (id === tableId) {
          const fields = lookupFields.map((dto) => createSnapshotField(dto.id, dto as IFieldVo));
          return {
            isErr: () => false,
            value: {
              snapshots: fields.map((field, index) => ({
                id: lookupFields[index]!.id,
                version: 1,
                field,
              })),
              fields,
              primaryFieldId: { equals: () => false },
            },
          };
        }
        return {
          isErr: () => false,
          value: {
            fields: [
              createSnapshotField(sourceFieldId, {
                id: sourceFieldId,
                name: 'Status',
                type: 'singleSelect',
                options: { choices: sourceChoices },
              } as IFieldVo),
            ],
            primaryFieldId: { equals: () => false },
          },
        };
      }
    );
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        txClient: () => ({
          field: { findMany: async () => [] },
          tableMeta: {
            findUnique: async () => ({ baseId: `bse${'a'.repeat(16)}` }),
            findMany: async () => [],
          },
        }),
      } as never,
      {} as never
    );

    const before = await service.getSnapshotBulk(
      tableId,
      lookupFields.map((field) => field.id)
    );
    expect(before).toHaveLength(22);
    expect(before[0]?.data).toMatchObject({
      type: 'singleSelect',
      options: { choices: [{ name: 'Before' }] },
    });
    expect(execute.mock.calls.map(([, query]) => query.tableId.toString())).toEqual([
      tableId,
      foreignTableId,
      tableId,
    ]);
    expect(execute.mock.calls[1]?.[1].fieldIds?.map((id) => id.toString())).toEqual([
      sourceFieldId,
    ]);

    sourceChoices = [
      { id: 'choBefore', name: 'Before', color: 'blueBright' },
      { id: 'choAfter', name: 'After', color: 'greenBright' },
    ];
    const after = await service.getSnapshotBulk(
      tableId,
      lookupFields.map((field) => field.id)
    );
    expect(after[0]?.data.options).toMatchObject({
      choices: [{ name: 'Before' }, { name: 'After' }],
    });
    expect(
      execute.mock.calls.filter(([, query]) => query.tableId.toString() === foreignTableId)
    ).toHaveLength(2);
  });

  it('retries snapshot bulk when host lookup version changes during source hydration', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const lookupId = `fld${'0'.repeat(16)}`;
    const sourceFieldId = `fld${'d'.repeat(16)}`;
    let hostVersion = 1;
    const hostDto = (): IFieldVo =>
      ({
        id: lookupId,
        name: 'Lookup',
        isLookup: true,
        type: hostVersion === 1 ? 'singleLineText' : 'number',
        cellValueType: hostVersion === 1 ? 'string' : 'number',
        lookupOptions: { foreignTableId, lookupFieldId: sourceFieldId },
        options: {},
      }) as IFieldVo;
    const execute = vi.fn(async (_context: unknown, query: { tableId: { toString(): string } }) => {
      const id = query.tableId.toString();
      if (id === tableId) {
        const field = createSnapshotField(lookupId, hostDto(), hostVersion);
        return {
          isErr: () => false,
          value: {
            snapshots: [{ id: lookupId, version: hostVersion, field }],
            fields: [field],
            primaryFieldId: { equals: () => false },
          },
        };
      }
      hostVersion = 2;
      return {
        isErr: () => false,
        value: {
          fields: [
            createSnapshotField(sourceFieldId, {
              id: sourceFieldId,
              name: 'Amount',
              type: 'number',
              cellValueType: 'number',
              options: {},
            } as IFieldVo),
          ],
          primaryFieldId: { equals: () => false },
        },
      };
    });
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        txClient: () => ({
          field: { findMany: async () => [] },
          tableMeta: {
            findUnique: async () => ({ baseId: `bse${'a'.repeat(16)}` }),
            findMany: async () => [],
          },
        }),
      } as never,
      {} as never
    );

    const snapshots = await service.getSnapshotBulk(tableId, [lookupId]);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      id: lookupId,
      v: 2,
      data: { type: 'number', cellValueType: 'number' },
    });
  });

  it('rejects snapshot bulk with conflict when host versions never stabilize', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const lookupId = `fld${'0'.repeat(16)}`;
    const sourceFieldId = `fld${'d'.repeat(16)}`;
    let hostVersion = 1;
    const hostDto = (): IFieldVo =>
      ({
        id: lookupId,
        name: 'Lookup',
        isLookup: true,
        type: hostVersion === 1 ? 'singleLineText' : 'number',
        cellValueType: hostVersion === 1 ? 'string' : 'number',
        lookupOptions: { foreignTableId, lookupFieldId: sourceFieldId },
        options: {},
      }) as IFieldVo;
    const execute = vi.fn(async (_context: unknown, query: { tableId: { toString(): string } }) => {
      const id = query.tableId.toString();
      if (id === tableId) {
        const field = createSnapshotField(lookupId, hostDto(), hostVersion);
        return {
          isErr: () => false,
          value: {
            snapshots: [{ id: lookupId, version: hostVersion, field }],
            fields: [field],
            primaryFieldId: { equals: () => false },
          },
        };
      }
      hostVersion += 1;
      return {
        isErr: () => false,
        value: {
          fields: [
            createSnapshotField(sourceFieldId, {
              id: sourceFieldId,
              name: 'Amount',
              type: 'number',
              cellValueType: 'number',
              options: {},
            } as IFieldVo),
          ],
          primaryFieldId: { equals: () => false },
        },
      };
    });
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        txClient: () => ({
          field: { findMany: async () => [] },
          tableMeta: {
            findUnique: async () => ({ baseId: `bse${'a'.repeat(16)}` }),
            findMany: async () => [],
          },
        }),
      } as never,
      {} as never
    );

    const error = await service.getSnapshotBulk(tableId, [lookupId]).catch((caught) => caught);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error).toMatchObject({ message: 'Field snapshot changed during hydration' });
  });
});

describe('FieldOpenApiV2Service lookup metadata reads (T7180)', () => {
  const hostTableId = `tbl${'a'.repeat(16)}`;
  const foreignTableId = `tbl${'b'.repeat(16)}`;
  const otherTableId = `tbl${'c'.repeat(16)}`;
  const sourceFieldId = `fld${'d'.repeat(16)}`;
  const otherSourceFieldId = `fld${'e'.repeat(16)}`;
  const lookupFields = Array.from({ length: 22 }, (_, index) => ({
    id: `fld${String(index).padStart(16, '0')}`,
    name: `Lookup ${index}`,
    type: 'singleLineText',
    isLookup: true,
    lookupOptions: {
      foreignTableId: index === 21 ? otherTableId : foreignTableId,
      lookupFieldId: index === 21 ? otherSourceFieldId : sourceFieldId,
    },
    options: {},
  }));

  const setup = (nestedSource = false) => {
    let sourceChoices = [{ id: 'choFirst', name: 'First', color: 'redBright' }];
    let failForeign = false;
    let requestId = 0;
    let mappedFields = 0;
    const execute = vi.fn(
      async (
        _context: unknown,
        query: {
          tableId: { toString(): string };
          fieldIds?: ReadonlyArray<{ toString(): string }>;
        }
      ) => {
        const id = query.tableId.toString();
        if (id === foreignTableId && failForeign) throw new Error('Foreign metadata unavailable');
        const dtos =
          id === hostTableId
            ? lookupFields
            : [
                {
                  id: id === otherTableId ? otherSourceFieldId : sourceFieldId,
                  name: 'Source',
                  ...(nestedSource && id === foreignTableId
                    ? {
                        isLookup: true,
                        lookupOptions: {
                          foreignTableId: otherTableId,
                          lookupFieldId: otherSourceFieldId,
                        },
                      }
                    : {}),
                  type: id === otherTableId ? 'number' : 'singleSelect',
                  options:
                    id === otherTableId
                      ? { formatting: { type: 'decimal', precision: 3 } }
                      : { choices: sourceChoices },
                },
              ];
        return {
          isErr: () => false,
          value: {
            fields: dtos.map((dto) => ({
              id: () => ({ toString: () => dto.id }),
              version: () => ({
                isErr: () => false,
                isOk: () => true,
                value: { toNumber: () => 1 },
              }),
              get __testDto() {
                mappedFields++;
                return dto;
              },
            })),
            primaryFieldId: undefined,
            view: undefined,
          },
        };
      }
    );
    const contextFactory = { createContext: vi.fn(async () => ({ requestId: ++requestId })) };
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      contextFactory as never,
      {} as never,
      {} as never,
      {} as never,
      {
        txClient: () => ({
          field: { findMany: async () => lookupFields.map(({ id }) => ({ id, version: 1 })) },
        }),
      } as never,
      {} as never
    );
    return {
      service,
      execute,
      contextFactory,
      mappedFieldCount: () => mappedFields,
      changeSource: () => {
        sourceChoices = [{ id: 'choSecond', name: 'Second', color: 'blueBright' }];
      },
      failSource: (fail: boolean) => {
        failForeign = fail;
      },
    };
  };

  it('loads each foreign table once for a 22-lookup field list, preserving distinct field results', async () => {
    const { service, execute, contextFactory, mappedFieldCount } = setup();
    const fields = await service.getFields(hostTableId);
    expect(fields).toHaveLength(22);
    expect(mappedFieldCount()).toBe(24);
    expect(execute.mock.calls.map(([, query]) => query.tableId.toString())).toEqual([
      hostTableId,
      foreignTableId,
      otherTableId,
    ]);
    expect(execute.mock.calls[0]?.[1].fieldIds).toBeUndefined();
    expect(execute.mock.calls[1]?.[1].fieldIds?.map((id) => id.toString())).toEqual([
      sourceFieldId,
    ]);
    expect(execute.mock.calls[2]?.[1].fieldIds?.map((id) => id.toString())).toEqual([
      otherSourceFieldId,
    ]);
    expect(contextFactory.createContext).toHaveBeenCalledTimes(1);
    const context = execute.mock.calls[0][0];
    expect(execute.mock.calls.every(([queryContext]) => queryContext === context)).toBe(true);
    expect(fields[0]).toMatchObject({
      type: 'singleSelect',
      options: { choices: [{ name: 'First' }] },
    });
    expect(fields[21]).toMatchObject({
      type: 'number',
      options: { formatting: { precision: 3 } },
    });
    expect(fields[0].options).not.toBe(fields[1].options);
  });

  it('shares reads through nested lookup hydration as well as direct references', async () => {
    const { service, execute } = setup(true);
    const fields = await service.getFields(hostTableId);
    expect(fields.every((field) => field.type === 'number')).toBe(true);
    expect(execute.mock.calls.map(([, query]) => query.tableId.toString())).toEqual([
      hostTableId,
      foreignTableId,
      otherTableId,
    ]);
    expect(execute.mock.calls[0]?.[1].fieldIds).toBeUndefined();
    expect(execute.mock.calls[1]?.[1].fieldIds?.map((id) => id.toString())).toEqual([
      sourceFieldId,
    ]);
    expect(execute.mock.calls[2]?.[1].fieldIds?.map((id) => id.toString())).toEqual([
      otherSourceFieldId,
    ]);
  });

  it('reuses an in-flight foreign field read when nested hydration requests the same field', async () => {
    const hostTableId = `tbl${'h'.repeat(16)}`;
    const tableA = `tbl${'a'.repeat(16)}`;
    const tableB = `tbl${'b'.repeat(16)}`;
    const fieldA = `fld${'a'.repeat(16)}`;
    const fieldB = `fld${'b'.repeat(16)}`;
    const hostDirectId = `fld${'1'.padStart(16, '0')}`;
    const hostNestedId = `fld${'2'.padStart(16, '0')}`;
    let releaseB = () => undefined as void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let bQueries = 0;
    let bStarted = () => undefined as void;
    const bStartedAt = new Promise<void>((resolve) => {
      bStarted = resolve;
    });
    const execute = vi.fn(async (_context: unknown, query: { tableId: { toString(): string } }) => {
      const id = query.tableId.toString();
      const dto =
        id === hostTableId
          ? [
              {
                id: hostDirectId,
                isLookup: true,
                lookupOptions: { foreignTableId: tableB, lookupFieldId: fieldB },
                type: 'singleLineText',
                options: {},
              },
              {
                id: hostNestedId,
                isLookup: true,
                lookupOptions: { foreignTableId: tableA, lookupFieldId: fieldA },
                type: 'singleLineText',
                options: {},
              },
            ]
          : id === tableA
            ? [
                {
                  id: fieldA,
                  isLookup: true,
                  lookupOptions: { foreignTableId: tableB, lookupFieldId: fieldB },
                  type: 'singleLineText',
                  options: {},
                },
              ]
            : [
                {
                  id: fieldB,
                  type: 'number',
                  cellValueType: 'number',
                  options: {},
                },
              ];
      if (id === tableB) {
        bQueries++;
        bStarted();
        await bGate;
      }
      return {
        isErr: () => false,
        value: {
          fields: dto.map((field) => ({
            id: () => ({ toString: () => field.id }),
            get __testDto() {
              return field;
            },
          })),
          primaryFieldId: { equals: () => false },
        },
      };
    });
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn(async () => ({ resolve: () => ({ execute }) })) } as never,
      { createContext: vi.fn(async () => ({})) } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        txClient: () => ({
          field: { findMany: async () => [] },
        }),
      } as never,
      {} as never
    );

    const pending = service.getFields(hostTableId);
    await bStartedAt;
    await Promise.resolve();
    await Promise.resolve();
    expect(bQueries).toBe(1);
    releaseB();
    const fields = await pending;
    expect(bQueries).toBe(1);
    expect(fields).toHaveLength(2);
    expect(fields.every((field) => field.type === 'number')).toBe(true);
  });

  it('reads changed foreign metadata on the next operation even for the same service instance', async () => {
    const { service, execute, changeSource } = setup();
    await service.getFields(hostTableId);
    changeSource();
    const fields = await service.getFields(hostTableId);
    expect(fields[0]).toMatchObject({ options: { choices: [{ name: 'Second' }] } });
    expect(
      execute.mock.calls.filter(([, query]) => query.tableId.toString() === foreignTableId)
    ).toHaveLength(2);
  });

  it('shares a rejected foreign read for one operation and retries it on the next operation', async () => {
    const { service, execute, failSource } = setup();
    failSource(true);
    const fields = await service.getFields(hostTableId);
    expect(fields[0].type).toBe('singleLineText');
    expect(fields[21].type).toBe('number');
    expect(
      execute.mock.calls.filter(([, query]) => query.tableId.toString() === foreignTableId)
    ).toHaveLength(1);
    failSource(false);
    const recovered = await service.getFields(hostTableId);
    expect(recovered[0].type).toBe('singleSelect');
    expect(
      execute.mock.calls.filter(([, query]) => query.tableId.toString() === foreignTableId)
    ).toHaveLength(2);
  });

  it('does not coalesce concurrent operations with different execution contexts', async () => {
    const { service, execute, contextFactory } = setup();
    await Promise.all([service.getFields(hostTableId), service.getFields(hostTableId)]);
    expect(contextFactory.createContext).toHaveBeenCalledTimes(2);
    const foreignCalls = execute.mock.calls.filter(
      ([, query]) => query.tableId.toString() === foreignTableId
    );
    expect(foreignCalls).toHaveLength(2);
    expect(foreignCalls[0][0]).not.toBe(foreignCalls[1][0]);
  });
});

describe('FieldOpenApiV2Service updateField', () => {
  it('invalidates foreign table field cache for partial link field updates', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const fieldId = `fld${'c'.repeat(16)}`;
    const context: Record<string, unknown> = {};
    const fieldDto = {
      id: fieldId,
      type: 'link',
      name: 'Linked table',
      options: {
        relationship: 'manyMany',
        foreignTableId,
        lookupFieldId: `fld${'d'.repeat(16)}`,
        symmetricFieldId: `fld${'e'.repeat(16)}`,
      },
    };
    executeUpdateFieldEndpoint.mockResolvedValue({
      status: 200,
      body: { ok: true },
    });
    const commandBus = {};
    const domainField = {
      id: () => ({ toString: () => fieldId }),
      __testDto: fieldDto,
    };
    const queryBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          fields: [domainField],
          primaryFieldId: undefined,
          view: undefined,
        },
      }),
    };
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token === v2CoreTokens.commandBus) return commandBus;
        if (token === v2CoreTokens.queryBus) return queryBus;
        throw new Error(`Unexpected token ${String(token)}`);
      }),
    };
    const fieldCacheService = {
      invalidateTables: vi.fn(),
    };
    const service = new FieldOpenApiV2Service(
      {
        getContainerForTable: vi.fn().mockResolvedValue(container),
      } as never,
      {
        createContext: vi.fn().mockResolvedValue(context),
      } as never,
      fieldCacheService as never,
      {
        get: vi.fn((key: string) => (key === 'user.id' ? `usr${'f'.repeat(16)}` : undefined)),
      } as never,
      {} as never,
      {} as never
    );

    await service.updateField(tableId, fieldId, { name: 'Renamed linked table' });

    expect(executeUpdateFieldEndpoint).toHaveBeenCalledWith(
      context,
      {
        tableId,
        fieldId,
        field: {
          name: 'Renamed linked table',
        },
      },
      commandBus
    );
    expect(fieldCacheService.invalidateTables).toHaveBeenCalledWith([tableId, foreignTableId]);
  });

  it('leaves the cross-base check of a patched link field to the v2 plugin', async () => {
    const tableId = `tbl${'a'.repeat(16)}`;
    const foreignTableId = `tbl${'b'.repeat(16)}`;
    const otherForeignTableId = `tbl${'c'.repeat(16)}`;
    const fieldId = `fld${'d'.repeat(16)}`;
    const context: Record<string, unknown> = {};
    const fieldDto = {
      id: fieldId,
      type: 'link',
      name: 'Linked table',
      options: {
        relationship: 'manyMany',
        foreignTableId,
        lookupFieldId: `fld${'e'.repeat(16)}`,
      },
    };
    executeUpdateFieldEndpoint.mockResolvedValue({
      status: 200,
      body: { ok: true },
    });
    const commandBus = {};
    const domainField = {
      id: () => ({ toString: () => fieldId }),
      __testDto: fieldDto,
    };
    const queryBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          fields: [domainField],
          primaryFieldId: undefined,
          view: undefined,
        },
      }),
    };
    const container = {
      resolve: vi.fn((token: symbol) => {
        if (token === v2CoreTokens.commandBus) return commandBus;
        if (token === v2CoreTokens.queryBus) return queryBus;
        throw new Error(`Unexpected token ${String(token)}`);
      }),
    };
    const fieldReferenceAdmission = createFieldReferenceAdmissionService();
    const service = new FieldOpenApiV2Service(
      {
        getContainerForTable: vi.fn().mockResolvedValue(container),
      } as never,
      {
        createContext: vi.fn().mockResolvedValue(context),
      } as never,
      { invalidateTables: vi.fn() } as never,
      { get: vi.fn(() => undefined) } as never,
      fieldReferenceAdmission as never,
      {} as never
    );

    await service.updateField(tableId, fieldId, {
      options: { foreignTableId: otherForeignTableId },
    });

    // The foreign read check now runs in CrossBaseLinkAccessFieldOperationPlugin,
    // inside the command. The space invariant stays at the entry point because
    // the command builds its specs before the plugin can reject a cross-space
    // target, and the spec merge would fail with a generic config error.
    expect(fieldReferenceAdmission.assertNewForeignTableAllowed).not.toHaveBeenCalled();
    expect(fieldReferenceAdmission.assertSameSpaceLinkTarget).toHaveBeenCalledWith(
      tableId,
      otherForeignTableId
    );
    expect(executeUpdateFieldEndpoint).toHaveBeenCalled();
  });
});

describe('FieldOpenApiV2Service mapConvertFieldToV2', () => {
  it('maps lookup convert options with filter/sort/limit', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'lookup',
      isLookup: true,
      lookupOptions: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
        sort: { fieldId: 'fldScore0000000001', order: 'desc' },
        limit: 5,
      },
    });

    expect(mapped).toEqual({
      type: 'lookup',
      options: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
        sort: { fieldId: 'fldScore0000000001', order: 'desc' },
        limit: 5,
      },
    });
  });

  it('clears lookup filter/sort/limit when convert payload omits them', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'number',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
        },
      },
      {
        type: 'number',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
          sort: { fieldId: 'fldScore0000000001', order: 'desc' },
          limit: 5,
        },
      }
    );

    expect(mapped).toEqual({
      type: 'lookup',
      options: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter: undefined,
        sort: undefined,
        limit: undefined,
      },
    });
  });

  it('maps lookup-of-formula convert payloads as lookup, not host formula', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'formula',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
        },
        options: {
          expression: 'CONCATENATE({fldForeignText0001}, " / ", {fldForeignCode0001})',
          formatting: { precision: 4, type: 'decimal' },
        },
      },
      {
        type: 'formula',
        isLookup: true,
        cellValueType: 'number',
        isMultipleCellValue: false,
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
        },
        options: {
          expression: 'CONCATENATE({fldForeignText0001}, " / ", {fldForeignCode0001})',
          formatting: { precision: 2, type: 'decimal' },
        },
      }
    );

    expect(mapped).toEqual({
      type: 'lookup',
      options: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
      innerOptions: {
        formatting: { precision: 4, type: 'decimal' },
      },
    });
  });

  it('maps rollup convert options with foreignTableId and showAs', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'rollup',
      options: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        expression: 'sum({values})',
        formatting: { type: 'decimal', precision: 2 },
        showAs: { type: 'bar', color: 'yellowBright', showValue: true, maxValue: 100 },
        timeZone: 'utc',
      },
    });

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'sum({values})',
        formatting: { type: 'decimal', precision: 2 },
        showAs: { type: 'bar', color: 'yellowBright', showValue: true, maxValue: 100 },
        timeZone: 'utc',
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });
  });

  it('maps rollup convert config from lookupOptions when options omit link ids', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'rollup',
      options: {
        expression: 'countall({values})',
      },
      lookupOptions: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'countall({values})',
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });
  });

  it('maps rollup convert filter from lookupOptions (T6179)', () => {
    const service = createService();
    const filter = {
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: '待开始' }],
    };
    const mapped = service.mapConvertFieldToV2({
      type: 'rollup',
      options: {
        expression: 'countall({values})',
      },
      lookupOptions: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter,
      },
    });

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'countall({values})',
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter,
      },
    });
  });

  it('preserves existing rollup filter when convert omits lookupOptions (T6179)', () => {
    const service = createService();
    const filter = {
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
    };
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'rollup',
        options: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
          expression: 'sum({values})',
        },
      },
      {
        type: 'rollup',
        options: {
          expression: 'countall({values})',
        },
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
          filter,
        },
      }
    );

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'sum({values})',
        showAs: null,
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter,
      },
    });
  });

  it('clears rollup filter when lookupOptions is present without filter (T6179)', () => {
    const service = createService();
    const filter = {
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
    };
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'rollup',
        options: {
          expression: 'countall({values})',
        },
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
        },
      },
      {
        type: 'rollup',
        options: {
          expression: 'countall({values})',
        },
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          lookupFieldId: 'fldLookup000000001',
          foreignTableId: 'tblForeign00000001',
          filter,
        },
      }
    );

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'countall({values})',
        showAs: null,
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        filter: null,
      },
    });
  });

  it('maps conditionalRollup convert options with showAs', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'conditionalRollup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        expression: 'array_compact({values})',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
        sort: { fieldId: 'fldScore0000000001', order: 'asc' },
        limit: 1,
        showAs: { type: 'email' },
      },
      cellValueType: 'string',
      isMultipleCellValue: true,
    });

    expect(mapped).toEqual({
      type: 'conditionalRollup',
      cellValueType: 'string',
      isMultipleCellValue: true,
      options: {
        expression: 'array_compact({values})',
        showAs: { type: 'email' },
      },
      config: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
          sort: { fieldId: 'fldScore0000000001', order: 'asc' },
          limit: 1,
        },
      },
    });
  });

  it('preserves cross-base id on conditionalRollup convert (T7064)', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'conditionalRollup',
      options: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        expression: 'sum({values})',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
    });

    expect(mapped).toMatchObject({
      type: 'conditionalRollup',
      config: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
      },
    });
  });

  it('preserves cross-base id on conditional lookup convert (T7064)', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'number',
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
    });

    expect(mapped).toMatchObject({
      type: 'conditionalLookup',
      options: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
      },
    });
  });

  it('omits incomplete conditionalRollup result type in convert payload', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'conditionalRollup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        expression: 'sum({values})',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
      cellValueType: 'number',
    });

    expect(mapped).toEqual({
      type: 'conditionalRollup',
      options: {
        expression: 'sum({values})',
      },
      config: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
      },
    });
  });

  it('maps conditional lookup convert with carried result type from current field', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'formula',
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldLookup000000001',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
        options: {
          expression: 'NOW()',
        },
      },
      {
        type: 'formula',
        cellValueType: 'dateTime',
        isMultipleCellValue: true,
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldLookup000000001',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
          sort: { fieldId: 'fldScore0000000001', order: 'desc' },
          limit: 1,
        },
      }
    );

    expect(mapped).toEqual({
      type: 'conditionalLookup',
      cellValueType: 'dateTime',
      isMultipleCellValue: true,
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
        innerType: 'formula',
        innerOptions: {
          expression: 'NOW()',
        },
      },
    });
  });

  it('does not carry string result type fallback for formula conditional lookup with formatting', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'formula',
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldLookup000000001',
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
        options: {
          expression: 'NOW()',
          formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'Asia/Shanghai' },
        },
      },
      {
        type: 'formula',
        cellValueType: 'string',
        isMultipleCellValue: true,
      }
    );

    expect(mapped).toEqual({
      type: 'conditionalLookup',
      isMultipleCellValue: true,
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
        innerType: 'formula',
        innerOptions: {
          expression: 'NOW()',
          formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'Asia/Shanghai' },
        },
      },
    });
  });

  it('omits rollup config when config keys are incomplete', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'rollup',
      options: {
        expression: 'sum({values})',
        showAs: { type: 'email' },
      },
    });

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'sum({values})',
        showAs: { type: 'email' },
      },
    });
  });

  it('marks rollup showAs for clearing when options are replaced', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'rollup',
        options: {
          expression: 'concatenate({values})',
        },
      },
      {
        type: 'rollup',
        options: {
          showAs: { type: 'email' },
        },
      }
    );

    expect(mapped).toEqual({
      type: 'rollup',
      options: {
        expression: 'concatenate({values})',
        showAs: null,
      },
    });
  });

  it('marks formula showAs for clearing when options are replaced', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'formula',
        options: {
          expression: '"text"',
        },
      },
      {
        type: 'formula',
        options: {
          showAs: { type: 'email' },
        },
      }
    );

    expect(mapped).toEqual({
      type: 'formula',
      options: {
        expression: '"text"',
        showAs: null,
      },
    });
  });

  it('marks singleLineText showAs for clearing on default pass-through mapping', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'singleLineText',
        options: {},
      },
      {
        type: 'singleLineText',
        options: {
          showAs: { type: 'email' },
        },
      }
    );

    expect(mapped).toEqual({
      type: 'singleLineText',
      options: {
        showAs: null,
      },
    });
  });

  it('marks formula showAs for clearing on update mapping', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        type: 'formula',
        options: {
          expression: '"text"',
        },
      },
      {
        type: 'formula',
        options: {
          showAs: { type: 'email' },
        },
      }
    );

    expect(mapped).toEqual({
      type: 'formula',
      options: {
        expression: '"text"',
        showAs: null,
      },
    });
  });

  it('routes lookup display options to innerOptions and link config to options', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        options: {
          formatting: { type: 'decimal', precision: 3 },
          showAs: { type: 'bar', color: 'green', showValue: true, maxValue: 100 },
        },
        lookupOptions: { lookupFieldId: 'fldLookup0000000000' },
      },
      {
        type: 'number',
        isLookup: true,
        options: { formatting: { type: 'decimal', precision: 0 } },
        lookupOptions: {
          linkFieldId: 'fldLink000000000000',
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldPrice00000000000',
        },
      }
    );

    expect(mapped).toEqual({
      options: { lookupFieldId: 'fldLookup0000000000' },
      innerOptions: {
        formatting: { type: 'decimal', precision: 3 },
        showAs: { type: 'bar', color: 'green', showValue: true, maxValue: 100 },
      },
    });
  });

  it('merges rollup lookupOptions into the v2 link config', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        options: { expression: 'max({values})' },
        lookupOptions: { lookupFieldId: 'fldStock00000000000' },
      },
      {
        type: 'rollup',
        lookupOptions: {
          linkFieldId: 'fldLink000000000000',
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldPrice00000000000',
        },
      }
    );

    expect(mapped).toEqual({
      options: { expression: 'max({values})' },
      config: {
        linkFieldId: 'fldLink000000000000',
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldStock00000000000',
      },
    });
  });

  it('marks singleLineText showAs for clearing on update mapping', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        type: 'singleLineText',
        options: {},
      },
      {
        type: 'singleLineText',
        options: {
          showAs: { type: 'email' },
        },
      }
    );

    expect(mapped).toEqual({
      type: 'singleLineText',
      options: {
        showAs: null,
      },
    });
  });

  it('routes conditional lookup display options into options.innerOptions', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        options: { formatting: { type: 'decimal', precision: 3 } },
      },
      {
        type: 'number',
        isLookup: true,
        isConditionalLookup: true,
        options: { formatting: { type: 'decimal', precision: 0 } },
        lookupOptions: {
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldPrice00000000000',
          filter: { conjunction: 'and', filterSet: [] },
        },
      }
    );

    expect(mapped).toEqual({
      options: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldPrice00000000000',
        filter: { conjunction: 'and', filterSet: [] },
        innerOptions: { formatting: { type: 'decimal', precision: 3 } },
      },
    });
  });

  it('maps conditional rollup flat options onto the v2 config', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        options: {
          expression: 'max({values})',
          lookupFieldId: 'fldStock00000000000',
        },
      },
      {
        type: 'conditionalRollup',
        options: {
          expression: 'sum({values})',
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldPrice00000000000',
          filter: { conjunction: 'and', filterSet: [] },
        },
      }
    );

    expect(mapped).toEqual({
      options: { expression: 'max({values})' },
      config: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldStock00000000000',
        condition: { filter: { conjunction: 'and', filterSet: [] } },
      },
    });
  });

  it('merges a conditional rollup lookupOptions patch over the current flat options', () => {
    const service = createService();
    const mapped = service.mapLegacyUpdateFieldToV2(
      {
        lookupOptions: { lookupFieldId: 'fldStock00000000000' },
      },
      {
        type: 'conditionalRollup',
        options: {
          expression: 'sum({values})',
          foreignTableId: 'tblForeign00000000',
          lookupFieldId: 'fldPrice00000000000',
          filter: { conjunction: 'and', filterSet: [] },
        },
      }
    );

    expect(mapped).toEqual({
      config: {
        foreignTableId: 'tblForeign00000000',
        lookupFieldId: 'fldStock00000000000',
        condition: { filter: { conjunction: 'and', filterSet: [] } },
      },
    });
  });
});

describe('FieldOpenApiV2Service mapLegacyCreateFieldToV2', () => {
  it('applies legacy default names when create payload omits name', () => {
    const service = createService();

    expect(
      service.mapLegacyCreateFieldToV2({
        type: 'singleSelect',
      })
    ).toMatchObject({
      type: 'singleSelect',
      name: 'Select',
    });

    expect(
      service.mapLegacyCreateFieldToV2({
        type: 'createdTime',
      })
    ).toMatchObject({
      type: 'createdTime',
      name: 'Created Time',
    });

    expect(
      service.mapLegacyCreateFieldToV2({
        type: 'user',
        options: { isMultiple: true },
      })
    ).toMatchObject({
      type: 'user',
      name: 'Collaborators',
    });
  });

  it('does not prefill legacy default names for semantic lookup fields', () => {
    const service = createService();

    expect(
      service.mapLegacyCreateFieldToV2({
        type: 'singleLineText',
        isLookup: true,
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldLookup000000001',
          linkFieldId: 'fldLink000000000001',
        },
      })
    ).toEqual({
      id: expect.any(String),
      type: 'lookup',
      legacyMultiplicityDerivation: true,
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });
  });

  it('passes dbFieldName through create payload', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'singleLineText',
      name: 'TextField',
      dbFieldName: 'fldCustomCreateField001',
    });

    expect(mapped).toMatchObject({
      type: 'singleLineText',
      name: 'TextField',
      dbFieldName: 'fldCustomCreateField001',
    });
  });

  it('passes aiConfig through create payload', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'singleLineText',
      aiConfig: {
        type: 'summary',
        sourceFieldId: 'fldSource000000001',
      },
    });

    expect(mapped).toMatchObject({
      type: 'singleLineText',
      aiConfig: {
        type: 'summary',
        sourceFieldId: 'fldSource000000001',
      },
    });
  });

  it('does not keep legacy false lookup multiplicity without link relationship context', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'singleLineText',
      isLookup: true,
      isMultipleCellValue: false,
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(mapped).toMatchObject({
      type: 'lookup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });
    expect(mapped).not.toHaveProperty('isMultipleCellValue');
  });

  it('does not derive lookup multiplicity at openapi mapping layer', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'multipleSelect',
      isLookup: true,
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(mapped).toMatchObject({
      type: 'lookup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });
    expect(mapped).not.toHaveProperty('isMultipleCellValue');
  });

  it('marks legacy lookup create payload to derive multiplicity in domain layer', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'singleLineText',
      isLookup: true,
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(mapped).toMatchObject({
      type: 'lookup',
      legacyMultiplicityDerivation: true,
    });
  });

  it('keeps explicit true lookup multiplicity from legacy payload', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'date',
      isLookup: true,
      isMultipleCellValue: true,
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(mapped).toMatchObject({
      type: 'lookup',
      isMultipleCellValue: true,
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });
  });

  it('strips formula expression from lookup create innerOptions', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'formula',
      isLookup: true,
      options: {
        expression: 'CONCATENATE({fldForeignText0001}, " / ", {fldForeignCode0001})',
        timeZone: 'Asia/Shanghai',
        formatting: { type: 'decimal', precision: 0 },
        showAs: { type: 'url' },
      },
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(mapped).toEqual({
      id: expect.any(String),
      type: 'lookup',
      legacyMultiplicityDerivation: true,
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
      innerOptions: {
        formatting: { type: 'decimal', precision: 0 },
        showAs: { type: 'url' },
      },
    });
  });

  it('keeps structural select options out of lookup convert innerOptions', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2({
      type: 'singleSelect',
      isLookup: true,
      options: {
        choices: [],
      },
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(mapped).toEqual({
      type: 'lookup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });
  });

  it('T6901 maps convert of a select lookup onto a number lookup target', () => {
    const service = createService();
    const mapped = service.mapConvertFieldToV2(
      {
        type: 'number',
        isLookup: true,
        options: {
          formatting: { type: 'decimal', precision: 0 },
        },
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldNumber0000000001',
          linkFieldId: 'fldLink000000000001',
        },
      },
      {
        type: 'singleSelect',
        isLookup: true,
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldSelect0000000001',
          linkFieldId: 'fldLink000000000001',
        },
      }
    );

    expect(mapped).toEqual({
      type: 'lookup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldNumber0000000001',
        linkFieldId: 'fldLink000000000001',
      },
      innerOptions: {
        formatting: { type: 'decimal', precision: 0 },
      },
    });
  });

  it('maps conditional lookup create payload to v2 conditionalLookup input', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'number',
      isLookup: true,
      isConditionalLookup: true,
      options: {
        formatting: {
          type: 'currency',
          precision: 1,
          symbol: '¥',
        },
      },
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
    });

    expect(mapped).toMatchObject({
      type: 'conditionalLookup',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
      },
    });
    expect(mapped.id).toEqual(expect.stringMatching(/^fld[\da-zA-Z]{16}$/));
  });

  it('omits incomplete conditionalRollup result type in create payload', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'conditionalRollup',
      cellValueType: 'number',
      options: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        expression: 'sum({values})',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
    });

    expect(mapped).toEqual({
      id: expect.any(String),
      type: 'conditionalRollup',
      options: {
        expression: 'sum({values})',
      },
      config: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
      },
    });
  });

  it('preserves cross-base id on conditional lookup create (T7064)', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'number',
      isLookup: true,
      isConditionalLookup: true,
      lookupOptions: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
    });

    expect(mapped).toMatchObject({
      type: 'conditionalLookup',
      options: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
      },
    });
  });

  it('preserves cross-base id on conditionalRollup create (T7064)', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'conditionalRollup',
      options: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        expression: 'sum({values})',
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
        },
      },
    });

    expect(mapped).toMatchObject({
      type: 'conditionalRollup',
      config: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
      },
    });
  });

  it('maps rollup create payload and splits config from options', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      id: 'fldCreate0000000001',
      type: 'rollup',
      options: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
        expression: 'sum({values})',
      },
    });

    expect(mapped).toEqual({
      id: 'fldCreate0000000001',
      type: 'rollup',
      options: {
        expression: 'sum({values})',
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });
  });

  it('keeps link db config fields in create payload', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'link',
      options: {
        relationship: 'manyMany',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        symmetricFieldId: 'fldSymmetric0000001',
        fkHostTableName: 'bseTestBaseId.junction_custom',
        selfKeyName: '__fk_fldSymmetric0000001',
        foreignKeyName: '__fk_fldCreate0000001',
      },
    });

    expect(mapped).toMatchObject({
      type: 'link',
      options: {
        relationship: 'manyMany',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        symmetricFieldId: 'fldSymmetric0000001',
        fkHostTableName: 'bseTestBaseId.junction_custom',
        selfKeyName: '__fk_fldSymmetric0000001',
        foreignKeyName: '__fk_fldCreate0000001',
      },
    });
  });

  it('normalizes UTC to utc in create payload options', () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      type: 'formula',
      options: {
        expression: 'NOW()',
        timeZone: 'UTC',
        formatting: {
          date: 'YYYY-MM-DD',
          time: 'HH:mm',
          timeZone: 'UTC',
        },
      },
    });

    expect(mapped).toMatchObject({
      type: 'formula',
      options: {
        expression: 'NOW()',
        timeZone: 'utc',
        formatting: {
          date: 'YYYY-MM-DD',
          time: 'HH:mm',
          timeZone: 'utc',
        },
      },
    });
  });

  it('fills link db config for manyOne when legacy payload misses it', async () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      id: 'fldCreate0000000001',
      type: 'link',
      options: {
        relationship: 'manyOne',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
      },
    });

    const currentTable = {
      dbTableName: () => ({
        isErr: () => false,
        value: {
          value: () => ({ isErr: () => false, value: 'bseTestBaseId.tblCurrentTable0001' }),
        },
      }),
    };

    const completed = await service.completeLegacyLinkDbConfigForCreate(
      mapped,
      currentTable,
      {
        getById: async () => ({
          isErr: () => true,
          value: currentTable,
        }),
      },
      {}
    );

    expect(completed).toMatchObject({
      type: 'link',
      options: {
        relationship: 'manyOne',
        fkHostTableName: 'bseTestBaseId.tblCurrentTable0001',
        selfKeyName: '__id',
        foreignKeyName: '__fk_fldCreate0000000001',
      },
    });
  });

  it('fills link db config for two-way oneMany from foreign table db name', async () => {
    const service = createService();
    const mapped = service.mapLegacyCreateFieldToV2({
      id: 'fldCreate0000000002',
      type: 'link',
      options: {
        relationship: 'oneMany',
        isOneWay: false,
        foreignTableId: 'tblAbCdEfGhIjKlMn01',
        lookupFieldId: 'fldLookup000000002',
      },
    });

    const currentTable = {
      dbTableName: () => ({
        isErr: () => false,
        value: {
          value: () => ({ isErr: () => false, value: 'bseTestBaseId.tblCurrentTable0002' }),
        },
      }),
    };

    const completed = await service.completeLegacyLinkDbConfigForCreate(
      mapped,
      currentTable,
      {
        getById: async () => ({
          isErr: () => false,
          value: {
            dbTableName: () => ({
              isErr: () => false,
              value: {
                value: () => ({
                  isErr: () => false,
                  value: 'bseTestBaseId.tblForeignPhysical0002',
                }),
              },
            }),
          },
        }),
      },
      {}
    );

    expect(completed).toMatchObject({
      type: 'link',
      options: {
        relationship: 'oneMany',
        isOneWay: false,
        fkHostTableName: 'bseTestBaseId.tblForeignPhysical0002',
      },
    });
    expect((completed.options as { selfKeyName: string }).selfKeyName).toMatch(/^__fk_/);
    expect((completed.options as { foreignKeyName: string }).foreignKeyName).toBe('__id');
    expect((completed.options as { symmetricFieldId?: string }).symmetricFieldId).toMatch(/^fld/);
  });
});

describe('FieldOpenApiV2Service normalizeFieldVo', () => {
  const createNormalizeService = () =>
    new FieldOpenApiV2Service(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      createFieldReferenceAdmissionService() as never,
      {} as never
    ) as unknown as ITestFieldOpenApiV2Service;

  it('derives cellValueType, dbFieldType for singleLineText field', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000001',
      name: 'Text Field',
      type: 'singleLineText',
      dbFieldName: 'text_field',
      options: {},
    });

    expect(vo.cellValueType).toBe(CellValueType.String);
    expect(vo.dbFieldType).toBe(DbFieldType.Text);
    expect(vo.dbFieldName).toBe('text_field');
  });

  it('derives cellValueType, dbFieldType for number field', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000002',
      name: 'Number Field',
      type: 'number',
      dbFieldName: 'number_field',
      options: { formatting: { type: 'decimal', precision: 2 } },
    });

    expect(vo.cellValueType).toBe(CellValueType.Number);
    expect(vo.dbFieldType).toBe(DbFieldType.Real);
    expect(vo.dbFieldName).toBe('number_field');
  });

  it('derives cellValueType, dbFieldType for checkbox field', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000003',
      name: 'Checkbox',
      type: 'checkbox',
      dbFieldName: 'checkbox_field',
      options: {},
    });

    expect(vo.cellValueType).toBe(CellValueType.Boolean);
    expect(vo.dbFieldType).toBe(DbFieldType.Boolean);
  });

  it('derives cellValueType, dbFieldType for date field', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000004',
      name: 'Date',
      type: 'date',
      dbFieldName: 'date_field',
      options: {},
    });

    expect(vo.cellValueType).toBe(CellValueType.DateTime);
    expect(vo.dbFieldType).toBe(DbFieldType.DateTime);
  });

  it('derives isMultipleCellValue and JSON dbFieldType for multipleSelect', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000005',
      name: 'Multi Select',
      type: 'multipleSelect',
      dbFieldName: 'multi_select',
      options: { choices: [] },
    });

    expect(vo.cellValueType).toBe(CellValueType.String);
    expect(vo.isMultipleCellValue).toBe(true);
    expect(vo.dbFieldType).toBe(DbFieldType.Json);
  });

  it('derives JSON dbFieldType for link field', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000006',
      name: 'Link',
      type: 'link',
      dbFieldName: 'link_field',
      options: { foreignTableId: 'tblForeign00000001', relationship: 'manyMany' },
    });

    expect(vo.cellValueType).toBe(CellValueType.String);
    expect(vo.dbFieldType).toBe(DbFieldType.Json);
  });

  it('preserves cellValueType when already present (formula/rollup)', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000007',
      name: 'Rollup',
      type: 'rollup',
      dbFieldName: 'rollup_field',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: 'sum({values})' },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });

    expect(vo.cellValueType).toBe(CellValueType.Number);
    expect(vo.dbFieldType).toBe(DbFieldType.Real);
  });

  it('applies legacy number formatting fallback for numeric rollup expressions', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldRollupNormalize0002',
      name: 'Rollup Numeric Fallback',
      type: 'rollup',
      dbFieldName: 'rollup_numeric_fallback',
      cellValueType: 'string',
      options: { expression: 'sum({values})' },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });

    expect((vo.options as Record<string, unknown>).formatting).toEqual(
      getDefaultFormatting(CellValueType.Number)
    );
  });

  it('does not override existing rollup formatting when expression is numeric', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldRollupNormalize0003',
      name: 'Rollup Keep Formatting',
      type: 'rollup',
      dbFieldName: 'rollup_keep_formatting',
      options: {
        expression: 'sum({values})',
        formatting: { type: 'decimal', precision: 5 },
      },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });

    expect((vo.options as Record<string, unknown>).formatting).toEqual({
      type: 'decimal',
      precision: 5,
    });
  });

  it('derives rating field as number type', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000008',
      name: 'Rating',
      type: 'rating',
      dbFieldName: 'rating_field',
      options: { icon: 'star', color: 'yellowBright', max: 5 },
    });

    expect(vo.cellValueType).toBe(CellValueType.Number);
    expect(vo.dbFieldType).toBe(DbFieldType.Real);
  });

  it('derives autoNumber field as number/integer type', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000009',
      name: 'AutoNumber',
      type: 'autoNumber',
      dbFieldName: 'auto_number',
      options: { expression: 'ROW()' },
    });

    expect(vo.cellValueType).toBe(CellValueType.Number);
    expect(vo.dbFieldType).toBe(DbFieldType.Integer);
  });

  it('strips symmetricFieldId from OneWay link fields', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000011',
      name: 'OneWay Link',
      type: 'link',
      dbFieldName: 'oneway_link',
      options: {
        foreignTableId: 'tblForeign00000001',
        relationship: 'oneMany',
        isOneWay: true,
        symmetricFieldId: 'fldooa6hL67OXgi4cHj',
      },
    });

    expect(vo.type).toBe('link');
    expect((vo.options as Record<string, unknown>).isOneWay).toBe(true);
    expect((vo.options as Record<string, unknown>).symmetricFieldId).toBeUndefined();
    expect((vo.options as Record<string, unknown>).foreignTableId).toBe('tblForeign00000001');
  });

  it('preserves symmetricFieldId for TwoWay link fields', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000012',
      name: 'TwoWay Link',
      type: 'link',
      dbFieldName: 'twoway_link',
      options: {
        foreignTableId: 'tblForeign00000001',
        relationship: 'manyMany',
        symmetricFieldId: 'fldSymmetric000001',
      },
    });

    expect(vo.type).toBe('link');
    expect((vo.options as Record<string, unknown>).symmetricFieldId).toBe('fldSymmetric000001');
  });

  it('keeps unique undefined when missing', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldTest0000000010',
      name: 'Text',
      type: 'singleLineText',
      options: {},
    });

    expect(vo.unique).toBeUndefined();
  });

  it('omits false isMultipleCellValue for v1 compatibility', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldButtonNormalize0001',
      name: 'Button',
      type: 'button',
      dbFieldName: 'button_field',
      isMultipleCellValue: false,
      options: {
        label: 'Run',
        color: 'red',
      },
    });

    expect(vo.isMultipleCellValue).toBeUndefined();
  });

  it('omits false isPrimary for v1 compatibility', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldPrimaryNormalize0001',
      name: 'Secondary Text',
      type: 'singleLineText',
      dbFieldName: 'secondary_text',
      isPrimary: false,
      options: {},
    });

    expect(vo.isPrimary).toBeUndefined();
  });

  it('strips undefined keys from options payload', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldButtonNormalize0002',
      name: 'Button',
      type: 'button',
      dbFieldName: 'button_field_2',
      options: {
        label: 'Run',
        workflow: undefined,
      },
    });

    expect(vo.options).toEqual({
      label: 'Run',
    });
  });

  it('omits false isMultipleCellValue for rollup field output compatibility', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldRollupNormalize0001',
      name: 'Rollup',
      type: 'rollup',
      dbFieldName: 'rollup_field',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: 'sum({values})' },
      config: {
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldLookup000000001',
        foreignTableId: 'tblForeign00000001',
      },
    });

    expect(vo.isMultipleCellValue).toBeUndefined();
    expect(vo.cellValueType).toBe(CellValueType.Number);
  });

  it('flattens cross-base id onto conditionalRollup options (T7064)', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldCondRollup0000001',
      name: 'Cross Base Rollup',
      type: 'conditionalRollup',
      options: { expression: 'sum({values})' },
      config: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
      },
    });

    expect(vo.options).toMatchObject({
      baseId: 'bseForeign000000001',
      foreignTableId: 'tblForeign00000001',
      lookupFieldId: 'fldLookup000000001',
      expression: 'sum({values})',
    });
  });

  it('flattens cross-base id onto conditional lookup options (T7064)', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldCondLookup0000001',
      name: 'Cross Base Lookup',
      type: 'conditionalLookup',
      innerType: 'number',
      options: {
        baseId: 'bseForeign000000001',
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldLookup000000001',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
          },
        },
      },
    });

    expect(vo.isConditionalLookup).toBe(true);
    expect(vo.lookupOptions).toMatchObject({
      baseId: 'bseForeign000000001',
      foreignTableId: 'tblForeign00000001',
      lookupFieldId: 'fldLookup000000001',
    });
  });

  it('normalizes lookup options to empty object when source options are null', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldLookupNormalize0001',
      name: 'Lookup Field',
      type: 'singleLineText',
      isLookup: true,
      options: null,
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldSource000000001',
        linkFieldId: 'fldLink0000000001',
      },
    });

    expect(vo.options).toEqual({});
  });

  it('reads a field through the v2 field list and preserves lookup link metadata', async () => {
    const fieldDtos = [
      {
        id: 'fldLink000000000001',
        name: 'Link',
        type: 'link',
        options: {
          relationship: 'manyMany',
          foreignTableId: 'tblForeign00000001',
          fkHostTableName: 'bseBase.tblJunction',
          selfKeyName: '__fk_self',
          foreignKeyName: '__fk_foreign',
        },
      },
      {
        id: 'fldLookup000000001',
        name: 'Lookup',
        type: 'singleLineText',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldLink000000000001',
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldSource000000001',
        },
        options: null,
      },
    ];
    const queryBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          fields: fieldDtos.map((dto) => ({
            id: () => ({ toString: () => dto.id }),
            __testDto: dto,
          })),
          primaryFieldId: undefined,
          view: undefined,
        },
      }),
    };
    const container = { resolve: vi.fn(() => queryBus) };
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn().mockResolvedValue(container) } as never,
      { createContext: vi.fn().mockResolvedValue({}) } as never,
      {} as never,
      {} as never,
      createFieldReferenceAdmissionService() as never,
      {} as never
    ) as unknown as ITestFieldOpenApiV2Service;
    const vo = await (
      service as unknown as {
        getFieldFromV2: (tableId: string, fieldId: string) => Promise<IFieldVo>;
      }
    ).getFieldFromV2('tbl3sYKYH4tDz0IEg91', 'fldLookup000000001');

    expect(vo.lookupOptions).toMatchObject({
      linkFieldId: 'fldLink000000000001',
      relationship: 'manyMany',
      foreignTableId: 'tblForeign00000001',
      fkHostTableName: 'bseBase.tblJunction',
      selfKeyName: '__fk_self',
      foreignKeyName: '__fk_foreign',
    });
  });

  it('preserves oneMany lookup-of-user multiplicity from the DTO', () => {
    const service = createNormalizeService();
    const vo = service.normalizeFieldVo({
      id: 'fldLookupUser000001',
      name: 'Owners',
      type: 'user',
      isLookup: true,
      isComputed: true,
      isMultipleCellValue: true,
      dbFieldType: 'JSON',
      options: { isMultiple: false, shouldNotify: false },
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        linkFieldId: 'fldLink000000000001',
        lookupFieldId: 'fldOwner0000000001',
        relationship: 'oneMany',
      },
    });

    expect(vo.isMultipleCellValue).toBe(true);
    expect(vo.dbFieldType).toBe(DbFieldType.Json);
  });
});

describe('FieldOpenApiV2Service createField', () => {
  it('reuses the created domain table instead of remapping the full table dto', async () => {
    const commandBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          table: { kind: 'domainTable' },
        },
      }),
    };
    const tableQueryService = {
      getById: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          baseId: () => ({
            toString: () => 'bseTestBaseId',
          }),
        },
      }),
    };
    const service = new FieldOpenApiV2Service(
      createV2ContainerService(commandBus, tableQueryService) as never,
      { createContext: async () => ({ requestId: 'reqTestId' }) } as never,
      { invalidateTables: vi.fn() } as never,
      {} as never,
      createFieldReferenceAdmissionService() as never,
      {} as never
    ) as unknown as ITestFieldOpenApiV2Service;

    vi.spyOn(service as object, 'hasDuplicatedDbFieldName' as never).mockReturnValue(false);
    vi.spyOn(service as object, 'completeLegacyLinkDbConfigForCreate' as never).mockImplementation(
      async (field) => field as Record<string, unknown>
    );

    const extractFieldVoFromDomainTable = vi
      .spyOn(service as object, 'extractFieldVoFromDomainTable' as never)
      .mockResolvedValue({
        id: 'fldCreated000000001',
        name: 'Created Field',
        type: 'singleLineText',
      } as IFieldVo);
    const createdField = await service.createField('tbl3sYKYH4tDz0IEg91', {
      type: 'singleLineText',
      name: 'Created Field',
    });

    expect(createdField).toMatchObject({
      id: 'fldCreated000000001',
      name: 'Created Field',
      type: 'singleLineText',
    });
    expect(commandBus.execute).toHaveBeenCalledTimes(1);
    expect(extractFieldVoFromDomainTable).toHaveBeenCalledWith(
      { kind: 'domainTable' },
      expect.stringMatching(/^fld/),
      { requestId: 'reqTestId' }
    );
  });

  it('falls back to v2 field read for lookup fields to preserve legacy response shape', async () => {
    const commandBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          table: { kind: 'domainTable' },
        },
      }),
    };
    const tableQueryService = {
      getById: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          baseId: () => ({
            toString: () => 'bseTestBaseId',
          }),
        },
      }),
    };
    const service = new FieldOpenApiV2Service(
      createV2ContainerService(commandBus, tableQueryService) as never,
      { createContext: async () => ({ requestId: 'reqTestId' }) } as never,
      { invalidateTables: vi.fn() } as never,
      {} as never,
      createFieldReferenceAdmissionService() as never,
      {} as never
    ) as unknown as ITestFieldOpenApiV2Service;

    vi.spyOn(service as object, 'hasDuplicatedDbFieldName' as never).mockReturnValue(false);
    vi.spyOn(service as object, 'completeLegacyLinkDbConfigForCreate' as never).mockImplementation(
      async () =>
        ({
          id: 'fldLookup000000001',
          type: 'lookup',
          options: {
            foreignTableId: 'tblForeign00000001',
            lookupFieldId: 'fldSource000000001',
            linkFieldId: 'fldLink000000000001',
          },
        }) as Record<string, unknown>
    );

    vi.spyOn(service as object, 'extractFieldVoFromDomainTable' as never).mockResolvedValue({
      id: 'fldLookup000000001',
      name: 'Lookup Field',
      type: 'singleLineText',
    } as IFieldVo);
    const getFieldFromV2 = vi
      .spyOn(service as object, 'getFieldFromV2' as never)
      .mockResolvedValue({
        id: 'fldLookup000000001',
        name: 'Lookup Field',
        type: 'singleLineText',
        isLookup: true,
        dbFieldType: DbFieldType.Json,
        isMultipleCellValue: true,
      } as IFieldVo);

    const createdField = await service.createField('tbl3sYKYH4tDz0IEg91', {
      type: 'singleLineText',
      isLookup: true,
      lookupOptions: {
        foreignTableId: 'tblForeign00000001',
        lookupFieldId: 'fldSource000000001',
        linkFieldId: 'fldLink000000000001',
      },
    });

    expect(getFieldFromV2).toHaveBeenCalledWith('tbl3sYKYH4tDz0IEg91', 'fldLookup000000001', {
      requestId: 'reqTestId',
    });
    expect(createdField).toMatchObject({
      id: 'fldLookup000000001',
      isLookup: true,
      dbFieldType: DbFieldType.Json,
      isMultipleCellValue: true,
    });
  });
});

describe('FieldOpenApiV2Service createFields', () => {
  it('reuses the created domain table for non-lookup fields and falls back to v2 reads for lookup fields', async () => {
    const commandBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          table: { kind: 'domainTable' },
        },
      }),
    };
    const tableQueryService = {
      getById: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: {
          baseId: () => ({
            toString: () => 'bseTestBaseId',
          }),
        },
      }),
    };
    const service = new FieldOpenApiV2Service(
      createV2ContainerService(commandBus, tableQueryService) as never,
      { createContext: async () => ({ requestId: 'reqTestId' }) } as never,
      { invalidateTables: vi.fn() } as never,
      {} as never,
      createFieldReferenceAdmissionService() as never,
      {} as never
    ) as unknown as ITestFieldOpenApiV2Service;

    vi.spyOn(service as object, 'hasDuplicatedDbFieldName' as never).mockReturnValue(false);
    vi.spyOn(service as object, 'completeLegacyLinkDbConfigForCreate' as never).mockImplementation(
      async (field) => field as Record<string, unknown>
    );

    vi.spyOn(service as object, 'extractFieldVoFromDomainTable' as never)
      .mockResolvedValueOnce({
        id: 'fldText000000000001',
        name: 'Text Field',
        type: 'singleLineText',
      } as IFieldVo)
      .mockResolvedValueOnce({
        id: 'fldLookup000000001',
        name: 'Lookup Field',
        type: 'singleLineText',
      } as IFieldVo);
    const getFieldFromV2 = vi
      .spyOn(service as object, 'getFieldFromV2' as never)
      .mockResolvedValue({
        id: 'fldLookup000000001',
        name: 'Lookup Field',
        type: 'singleLineText',
        isLookup: true,
        dbFieldType: DbFieldType.Json,
        isMultipleCellValue: true,
      } as IFieldVo);

    const createdFields = await service.createFields('tbl3sYKYH4tDz0IEg91', [
      {
        id: 'fldText000000000001',
        type: 'singleLineText',
        name: 'Text Field',
      },
      {
        id: 'fldLookup000000001',
        type: 'number',
        isLookup: true,
        lookupOptions: {
          foreignTableId: 'tblForeign00000001',
          lookupFieldId: 'fldSource000000001',
          linkFieldId: 'fldLink000000000001',
        },
      },
    ]);

    expect(createdFields).toEqual([
      {
        id: 'fldText000000000001',
        name: 'Text Field',
        type: 'singleLineText',
      },
      {
        id: 'fldLookup000000001',
        name: 'Lookup Field',
        type: 'singleLineText',
        isLookup: true,
        dbFieldType: DbFieldType.Json,
        isMultipleCellValue: true,
      },
    ]);
    expect(commandBus.execute).toHaveBeenCalledTimes(1);
    expect(getFieldFromV2).toHaveBeenCalledWith('tbl3sYKYH4tDz0IEg91', 'fldLookup000000001', {
      requestId: 'reqTestId',
    });
  });
});

describe('FieldOpenApiV2Service hasDuplicatedDbFieldName', () => {
  it('returns true when dbFieldName already exists in table', () => {
    const service = createService();
    const table = {
      getFields: () => [
        {
          dbFieldName: () => ({
            andThen: (
              fn: (name: { value: () => { isOk: () => boolean; value: string } }) => unknown
            ) => fn({ value: () => ({ isOk: () => true, value: 'fld_existing_db_name' }) }),
          }),
        },
      ],
    };

    expect(service.hasDuplicatedDbFieldName(table, 'fld_existing_db_name')).toBe(true);
  });

  it('returns false when dbFieldName does not exist in table', () => {
    const service = createService();
    const table = {
      getFields: () => [
        {
          dbFieldName: () => ({
            andThen: (
              fn: (name: { value: () => { isOk: () => boolean; value: string } }) => unknown
            ) => fn({ value: () => ({ isOk: () => true, value: 'fld_other_db_name' }) }),
          }),
        },
      ],
    };

    expect(service.hasDuplicatedDbFieldName(table, 'fld_missing_db_name')).toBe(false);
  });
});

describe('overlayStoredPendingState (T6581)', () => {
  type IOverlayTestService = {
    overlayStoredPendingState: (vos: Array<Record<string, unknown>>) => Promise<void>;
  };

  const createServiceWithFieldRows = (rows: Array<{ id: string; isPending: boolean | null }>) => {
    const findMany = vi.fn(async () => rows);
    const prismaService = { txClient: () => ({ field: { findMany } }) };
    const service = new FieldOpenApiV2Service(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      prismaService as never
    ) as unknown as IOverlayTestService;
    return { service, findMany };
  };

  it('replaces the forced pending default with the stored state', async () => {
    const { service, findMany } = createServiceWithFieldRows([
      { id: 'fldFormula00000000', isPending: null },
      { id: 'fldRollup000000000', isPending: true },
    ]);
    const formulaVo = { id: 'fldFormula00000000', isComputed: true, isPending: true };
    const rollupVo = { id: 'fldRollup000000000', isComputed: true, isPending: true };
    const textVo = { id: 'fldText0000000000', type: 'singleLineText' };

    await service.overlayStoredPendingState([formulaVo, rollupVo, textVo]);

    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['fldFormula00000000', 'fldRollup000000000'] } },
      select: { id: true, isPending: true },
    });
    expect(formulaVo).not.toHaveProperty('isPending');
    expect(rollupVo.isPending).toBe(true);
    expect(textVo).not.toHaveProperty('isPending');
  });

  it('skips the query when no computed fields are present', async () => {
    const { service, findMany } = createServiceWithFieldRows([]);
    const textVo = { id: 'fldText0000000000', type: 'singleLineText' };

    await service.overlayStoredPendingState([textVo]);

    expect(findMany).not.toHaveBeenCalled();
  });

  it('clears pending for computed fields missing a stored row', async () => {
    const { service } = createServiceWithFieldRows([]);
    const formulaVo = { id: 'fldFormula00000000', isComputed: true, isPending: true };

    await service.overlayStoredPendingState([formulaVo]);

    expect(formulaVo).not.toHaveProperty('isPending');
  });
});

describe('T7141 lookup unique legacy boundary', () => {
  const references = {
    foreignTableId: 'tblForeign00000001',
    lookupFieldId: 'fldLookup000000001',
  };
  const filter = {
    conjunction: 'and',
    filterSet: [{ fieldId: 'fldStatus000000001', operator: 'is', value: 'Active' }],
  };

  it.each([true, false])(
    'preserves regular lookup isUnique=%s on create and convert',
    (isUnique) => {
      const service = createService();
      const ro = {
        type: 'user',
        isLookup: true,
        lookupOptions: { ...references, linkFieldId: 'fldLink000000000001', isUnique },
      };
      expect(service.mapLegacyCreateFieldToV2(ro)).toMatchObject({
        type: 'lookup',
        options: { ...ro.lookupOptions },
      });
      expect(
        service.mapConvertFieldToV2(ro, {
          ...ro,
          lookupOptions: { ...ro.lookupOptions, isUnique: !isUnique },
        })
      ).toMatchObject({ type: 'lookup', options: { ...ro.lookupOptions } });
    }
  );

  it.each([true, false])(
    'preserves conditional lookup isUnique=%s on create and convert',
    (isUnique) => {
      const service = createService();
      const ro = {
        type: 'user',
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: { ...references, filter, isUnique },
      };
      const expected = {
        type: 'conditionalLookup',
        options: { ...references, isUnique, condition: { filter } },
      };
      expect(service.mapLegacyCreateFieldToV2(ro)).toMatchObject(expected);
      expect(
        service.mapConvertFieldToV2(ro, {
          ...ro,
          lookupOptions: { ...ro.lookupOptions, isUnique: !isUnique },
        })
      ).toMatchObject(expected);
    }
  );

  it.each([true, false])(
    'preserves regular and both conditional DTO shapes on read: %s',
    (isUnique) => {
      const service = new FieldOpenApiV2Service(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        createFieldReferenceAdmissionService() as never,
        {} as never
      ) as unknown as ITestFieldOpenApiV2Service;
      const common = {
        id: 'fldLookup000000001',
        name: 'Lookup',
        isLookup: true,
        isMultipleCellValue: true,
      };
      const regular = service.normalizeFieldVo({
        ...common,
        type: 'user',
        options: { isMultiple: true },
        lookupOptions: { ...references, linkFieldId: 'fldLink000000000001', isUnique },
      });
      expect(regular.lookupOptions).toMatchObject({ ...references, isUnique });
      for (const dto of [
        {
          ...common,
          type: 'conditionalLookup',
          innerType: 'user',
          innerOptions: { isMultiple: true },
          options: { ...references, isUnique, condition: { filter } },
        },
        {
          ...common,
          type: 'user',
          options: { isMultiple: true },
          conditionalLookupOptions: { ...references, isUnique, condition: { filter } },
        },
      ]) {
        const conditional = service.normalizeFieldVo(dto);
        expect(conditional.isConditionalLookup).toBe(true);
        expect(conditional.lookupOptions).toMatchObject({ ...references, isUnique, filter });
      }
    }
  );
});

describe('FieldOpenApiV2Service pending propagation', () => {
  it('returns 503 when bulk deletion becomes pending after the initial table load', async () => {
    const commandBus = { execute: vi.fn().mockResolvedValue(err(tableProvisionPendingError())) };
    const tableQueryService = {
      getById: vi
        .fn()
        .mockResolvedValue(ok({ baseId: () => ({ toString: () => 'bse3sYKYH4tDz0IEg91' }) })),
    };
    const container = {
      resolve: vi.fn((token) =>
        token === v2CoreTokens.commandBus ? commandBus : tableQueryService
      ),
    };
    const service = new FieldOpenApiV2Service(
      { getContainerForTable: vi.fn().mockResolvedValue(container) } as never,
      { createContext: vi.fn().mockResolvedValue({}) } as never,
      {} as never,
      {} as never,
      createFieldReferenceAdmissionService() as never,
      {} as never
    );
    await expect(
      service.deleteFields('tbl3sYKYH4tDz0IEg91', ['fld3sYKYH4tDz0IEg91'])
    ).rejects.toMatchObject({
      status: 503,
      data: { domainCode: 'table.provision_pending' },
    });
    expect(tableQueryService.getById).toHaveBeenCalledOnce();
    expect(commandBus.execute).toHaveBeenCalledOnce();
  });
});

describe('FieldOpenApiV2Service create plan without a current read-only route', () => {
  const tableId = `tbl${'a'.repeat(16)}`;
  const foreignTableId = `tbl${'b'.repeat(16)}`;
  const fieldId = `fld${'c'.repeat(16)}`;
  const fieldRo: IFieldRo = {
    type: FieldType.SingleLineText as const,
    isLookup: true,
    isConditionalLookup: true,
    lookupOptions: {
      foreignTableId,
      lookupFieldId: fieldId,
      filter: {
        conjunction: 'and' as const,
        filterSet: [{ fieldId, operator: 'isNotEmpty' as const, value: null }],
      },
    },
  };

  const fixture = () => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const admission = createFieldReferenceAdmissionService();
    const containers = {
      getPreviewContainerForTable: vi.fn().mockResolvedValue(null),
      getContainerForTable: vi.fn().mockRejectedValue(new Error('Write route is unavailable')),
    };
    const service = new FieldOpenApiV2Service(
      containers as never,
      {} as never,
      {} as never,
      cls,
      admission as never,
      {} as never,
      {} as never
    );
    return { cls, admission, service };
  };

  it('returns the dry header without provisioning a write route', async () => {
    const { cls, service } = fixture();
    await cls.run(async () => {
      await expect(service.planFieldCreate(tableId, fieldRo)).resolves.toEqual({
        estimateTime: 0,
        updateCellCount: 0,
      });
    });
  });

  it('keeps a foreign reference admission refusal when advisory evidence is unavailable', async () => {
    const { cls, admission, service } = fixture();
    const forbidden = new HttpException('Foreign table is not readable', HttpStatus.FORBIDDEN);
    admission.assertNewForeignTableAllowed.mockRejectedValue(forbidden);
    await cls.run(async () => {
      await expect(service.planFieldCreate(tableId, fieldRo)).rejects.toBe(forbidden);
    });
  });
});

describe('FieldOpenApiV2Service computation impact scope', () => {
  const tableId = `tbl${'a'.repeat(16)}`;
  const remoteTableId = `tbl${'b'.repeat(16)}`;
  const nestedTableId = `tbl${'c'.repeat(16)}`;
  const root = `fld${'r'.repeat(16)}`;
  const sibling = `fld${'s'.repeat(16)}`;
  const remote = `fld${'t'.repeat(16)}`;
  const nested = `fld${'u'.repeat(16)}`;
  const deleted = `fld${'v'.repeat(16)}`;
  const parallel = `fld${'w'.repeat(16)}`;
  const formatting = { type: 'decimal' as const, precision: 2 };
  const context = {
    actorId: ActorId.create('system')._unsafeUnwrap(),
    operationAttribution: startOperationAttribution(),
    transaction: {} as never,
  };
  const risk = {
    reasons: ['largeBackfill'],
    rowCount: 10_000,
    strategy: 'bounded',
    impact: { level: 'medium', execution: 'background', recalculationRows: 10_000 },
  };
  const scopedRisk = {
    ...risk,
    impact: { ...risk.impact, affectedTables: 3, downstreamFields: 3 },
  };
  const downstreamRisk = {
    reasons: ['largeBackfill'],
    rowCount: 120_000,
    strategy: 'standard',
    impact: { level: 'critical', execution: 'blocked', recalculationRows: 120_000 },
  };

  const fixture = (failure?: string) => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const mapper = new DefaultTableMapper();
    const conditionalStageIds =
      failure === 'stage cutoff' || failure === 'restricted cutoff'
        ? Array.from({ length: 17 }, (_, index) => `fld${String(index).padStart(16, '0')}`)
        : [];
    const makeTable = (suffix: string, fields: string[]) => {
      const titleId = `fld${suffix.repeat(16)}`;
      return mapper
        .toDomain({
          id: `tbl${suffix.repeat(16)}`,
          baseId: `bse${suffix.repeat(16)}`,
          name: `Table ${suffix}`,
          dbTableName: `base.${suffix}`,
          primaryFieldId: titleId,
          fields: [
            { id: titleId, name: 'Title', type: 'singleLineText', dbFieldName: 'title' },
            ...fields.map((id) => ({
              id,
              name: id,
              type: 'formula' as const,
              dbFieldName: id,
              cellValueType: 'number' as const,
              isMultipleCellValue: false,
              options: { expression: '1', formatting },
            })),
            ...(suffix === 'c'
              ? conditionalStageIds.map((id) => ({
                  id,
                  name: id,
                  type: 'conditionalRollup' as const,
                  dbFieldName: id,
                  cellValueType: 'number' as const,
                  isMultipleCellValue: false,
                  options: { expression: 'countall({values})' },
                  config: {
                    foreignTableId: nestedTableId,
                    lookupFieldId: titleId,
                    condition: {
                      filter: {
                        conjunction: 'and' as const,
                        filterSet: [
                          { fieldId: titleId, operator: 'isNotEmpty' as const, value: null },
                        ],
                      },
                    },
                  },
                }))
              : []),
          ],
          views: [{ id: `viw${suffix.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
        } satisfies ITablePersistenceDTO)
        ._unsafeUnwrap();
    };
    const host = makeTable('a', [root, sibling]);
    const wideStage =
      failure === 'wide stage' || failure === 'wide blocked stage' || failure === 'width only';
    const checkStageDepth = wideStage || failure === 'separate levels';
    const tables = new Map([
      [tableId, host],
      [remoteTableId, makeTable('b', [remote])],
      [nestedTableId, makeTable('c', checkStageDepth ? [nested, parallel] : [nested])],
    ]);
    const edges = [
      { fromFieldId: root, toFieldId: sibling },
      { fromFieldId: root, toFieldId: remote },
      { fromFieldId: root, toFieldId: deleted },
      { fromFieldId: sibling, toFieldId: remote },
      ...(failure === 'deleted path' ? [] : [{ fromFieldId: remote, toFieldId: nested }]),
      ...(!checkStageDepth ? [{ fromFieldId: nested, toFieldId: root }] : []),
      ...conditionalStageIds.map((id) => ({ fromFieldId: nested, toFieldId: id })),
    ];
    if (checkStageDepth) {
      edges.push({ fromFieldId: remote, toFieldId: parallel });
      if (!wideStage) edges.push({ fromFieldId: nested, toFieldId: parallel });
    }
    const fieldRows = [
      { id: sibling, tableId, deletedTime: null, base: 'a' },
      { id: remote, tableId: remoteTableId, deletedTime: null, base: 'b' },
      { id: nested, tableId: nestedTableId, deletedTime: null, base: 'c' },
      { id: deleted, tableId, deletedTime: new Date(0), base: 'a' },
      ...(checkStageDepth
        ? [{ id: parallel, tableId: nestedTableId, deletedTime: null, base: 'c' }]
        : []),
      ...conditionalStageIds.map((id) => ({
        id,
        tableId: nestedTableId,
        deletedTime: null,
        base: 'c',
      })),
    ].map(({ base, ...field }) => ({
      ...field,
      table: { baseId: `bse${base.repeat(16)}`, deletedTime: null },
    }));
    const splitRoute = failure === 'split route';
    const smallHost =
      splitRoute ||
      [
        'small host',
        'hidden downstream',
        'hidden sibling',
        'hidden path',
        'deleted path',
        'restricted cutoff',
        'restricted read failure',
        'legacy budget',
      ].includes(failure ?? '');
    const criticalDownstream =
      smallHost ||
      ['critical downstream', 'partial stage evidence', 'wide blocked stage'].includes(
        failure ?? ''
      );
    if (failure === 'hidden sibling') edges.push({ fromFieldId: root, toFieldId: nested });
    if (failure === 'missing metadata') fieldRows.pop();
    if (failure === 'fanout cutoff') {
      for (let i = 0; i < 513; i++) {
        const id = `fld${String(i).padStart(16, '0')}`;
        edges.push({ fromFieldId: root, toFieldId: id });
        fieldRows.push({
          id,
          tableId,
          deletedTime: new Date(0),
          table: { baseId: host.baseId().toString(), deletedTime: null },
        });
      }
    }
    const prisma = {
      reference: {
        findMany: async ({
          where,
          take,
        }: {
          where: { fromFieldId: { in: string[] } };
          take: number;
        }) =>
          edges.filter((edge) => where.fromFieldId.in.includes(edge.fromFieldId)).slice(0, take),
      },
      field: {
        findMany: async ({ where, take }: { where: { id?: { in: string[] } }; take?: number }) => {
          const ids = where.id?.in;
          if (ids) return fieldRows.filter((field) => ids.includes(field.id));
          if (failure === 'deleted path') {
            return [
              { id: nested, type: 'link', options: JSON.stringify({ lookupFieldId: deleted }) },
            ];
          }
          if (failure !== 'legacy budget') return [];
          return Array.from({ length: Math.min(take ?? 513, 513) }, (_, index) => ({
            id: `fld${String(index).padStart(16, '0')}`,
            type: 'link',
            options: JSON.stringify({ lookupFieldId: `fld${'z'.repeat(16)}` }),
          }));
        },
      },
    };
    const conversion = new FieldConversionPreparationService(
      { findOne: async () => ok(host) } as never,
      mapper,
      { load: async () => ok([]) } as never
    );
    const recordQuery = {
      prepare: async ({ table }: { table: Table }) =>
        ok({
          guard: async () => ok(undefined),
          getScope: () =>
            ok(
              table.id().toString() === nestedTableId && failure === 'field masking'
                ? { fieldMasks: [{}] }
                : undefined
            ),
        }),
    };
    const makeContainer = (isSeparateRoute = false) => ({
      resolve(token: symbol): unknown {
        switch (token) {
          case v2CoreTokens.tableQueryService:
            return {
              getById: async (readContext: IExecutionContext, id: { toString(): string }) => {
                if (id.toString() === nestedTableId && splitRoute) {
                  if (!isSeparateRoute || readContext.transaction) {
                    throw new Error('Dependent table read must use its own preview route');
                  }
                }
                return ok(tables.get(id.toString())!);
              },
            };
          case v2CoreTokens.queryBus:
            return {
              execute: async () =>
                ok(ListFieldsResult.create(host.getFields(), host.primaryFieldId())),
            };
          case v2CoreTokens.recordQueryPluginRunner:
            return recordQuery;
          case v2CoreTokens.fieldConversionPreparationService:
            return conversion;
          case v2RecordRepositoryPostgresTokens.computedFieldBackfillService:
            return {
              isCriticalBackfillBlocked: async (_context: IExecutionContext, table: Table) => {
                if (failure === 'restricted read failure') throw new Error('Catalog unavailable');
                return (
                  table.id().toString() === nestedTableId &&
                  (failure === 'hidden path' || failure === 'deleted path')
                );
              },
              assessComputationRisk: async (
                readContext: IExecutionContext,
                table: Table,
                _field: unknown,
                _source?: unknown,
                options?: { estimateDuration?: boolean }
              ) => {
                const id = table.id().toString();
                if (id === nestedTableId && splitRoute) {
                  if (!isSeparateRoute || readContext.transaction || options?.estimateDuration) {
                    throw new Error('Dependent assessment must use its own route without timing');
                  }
                }
                if (id === remoteTableId && failure === 'partial stage evidence') {
                  throw new Error('Dependent catalog read failed');
                }
                if (id !== tableId) {
                  return id === nestedTableId && criticalDownstream ? downstreamRisk : undefined;
                }
                if (smallHost || failure === 'width only') return undefined;
                if (failure === 'stage cutoff' || checkStageDepth) {
                  return { ...risk, impact: { ...risk.impact, execution: 'sync' } };
                }
                return options?.estimateDuration
                  ? { ...risk, impact: { ...risk.impact, durationMs: { min: 5, max: 15 } } }
                  : risk;
              },
            };
          default:
            throw new Error(`Unexpected token ${String(token)}`);
        }
      },
    });
    const container = makeContainer();
    const separateRoute = makeContainer(true);
    const service = new FieldOpenApiV2Service(
      {
        getPreviewContainerForTable: async (id: string) => {
          if (id !== nestedTableId) return container;
          if (failure === 'missing route') return null;
          return splitRoute ? separateRoute : container;
        },
      } as never,
      { createContext: async () => context } as never,
      {} as never,
      cls,
      createFieldReferenceAdmissionService() as never,
      { txClient: () => prisma } as never,
      {} as never,
      undefined,
      undefined,
      {
        validPermissions: async (id: string) => {
          if (
            (id === nestedTableId &&
              (failure === 'record access denied' ||
                failure === 'hidden downstream' ||
                failure === 'restricted cutoff' ||
                failure === 'restricted read failure')) ||
            (id === remoteTableId && (failure === 'hidden sibling' || failure === 'hidden path'))
          ) {
            throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
          }
        },
      } as never
    );
    const convert = async (options: Record<string, unknown> = { expression: '2' }) =>
      cls.run(async () => {
        const result = await conversion.prepare(context, {
          tableId,
          fieldId: root,
          field: { type: 'formula', options },
        });
        return service.conversionRiskChecks(container as never, context, result._unsafeUnwrap());
      });
    return { cls, service, convert };
  };

  it('counts only the host for a new field, even if its proposed ID has persisted edges', async () => {
    const { cls, service } = fixture();
    const plan = await cls.run(() =>
      service.planFieldCreate(tableId, {
        id: root,
        name: 'New formula',
        type: FieldType.Formula,
        options: { expression: '1' },
      })
    );
    expect(plan.computationRisk?.impact).toEqual({
      ...risk.impact,
      affectedTables: 1,
      downstreamFields: 0,
    });
  });

  it('counts live downstream references transitively across tables and excludes the draft and deleted fields', async () => {
    const { convert } = fixture();
    await expect(convert()).resolves.toEqual({ computationRisk: scopedRisk });
  });

  it.each([
    'missing metadata',
    'missing route',
    'record access denied',
    'field masking',
    'fanout cutoff',
  ])('withholds aggregate scope when there is %s', async (failure) => {
    await expect(fixture(failure).convert()).resolves.toEqual({
      computationRisk: risk,
      riskAssessmentFailed: true,
    });
  });

  it.each(['small host', 'split route'])(
    'reports critical downstream work without presenting its rows as the host estimate (%s)',
    async (scenario) => {
      const result = await fixture(scenario).convert();
      expect(result).toMatchObject({
        computationRisk: {
          reasons: ['downstreamBackfill'],
          impact: {
            level: 'critical',
            execution: 'blocked',
            affectedTables: 3,
            downstreamFields: 3,
          },
        },
      });
      expect(result.computationRisk).not.toHaveProperty('rowCount');
      expect(result.computationRisk?.impact).not.toHaveProperty('recalculationRows');
      expect(result.computationRisk?.impact).not.toHaveProperty('durationMs');
    }
  );

  it.each(['hidden sibling', 'legacy budget'])(
    'preserves blocking evidence from an accessible persisted dependency despite %s',
    async (scenario) => {
      await expect(fixture(scenario).convert()).resolves.toEqual({
        riskAssessmentFailed: true,
        computationRisk: {
          reasons: ['downstreamBackfill'],
          strategy: 'standard',
          impact: { level: 'critical', execution: 'blocked' },
        },
      });
    }
  );

  it.each([
    ['wide stage', 'background'],
    ['wide blocked stage', 'blocked'],
    ['separate levels', 'sync'],
  ])('shows the planned transaction execution for %s', async (scenario, execution) => {
    const result = await fixture(scenario).convert();
    expect(result.computationRisk?.impact).toMatchObject({ execution, downstreamFields: 4 });
    expect(result.computationRisk?.impact?.recalculationRows).toEqual(risk.rowCount);
  });

  it('warns when batch width alone will queue the downstream stage', async () => {
    await expect(fixture('width only').convert()).resolves.toEqual({
      computationRisk: {
        reasons: ['downstreamBackfill'],
        strategy: 'bounded',
        impact: {
          level: 'medium',
          execution: 'background',
          affectedTables: 3,
          downstreamFields: 4,
        },
      },
    });
  });

  it('does not disclose a hidden high-risk dependent when host evidence is low', async () => {
    await expect(fixture('hidden downstream').convert()).resolves.toEqual({});
  });

  it('ignores legacy edges reached only through a deleted field', async () => {
    await expect(fixture('deleted path').convert()).resolves.toEqual({});
  });

  it('keeps only the block decision for a critical stage reached through a hidden table', async () => {
    await expect(fixture('hidden path').convert()).resolves.toEqual({
      riskAssessmentFailed: true,
      computationRisk: {
        reasons: ['downstreamBackfill'],
        strategy: 'standard',
        impact: { level: 'critical', execution: 'blocked' },
      },
    });
  });

  it.each(['restricted cutoff', 'restricted read failure'])(
    'requests confirmation without claiming a critical block on %s',
    async (failure) => {
      await expect(fixture(failure).convert()).resolves.toEqual({ riskAssessmentFailed: true });
    }
  );

  it('preserves host row estimates when a downstream stage determines execution', async () => {
    await expect(fixture('critical downstream').convert()).resolves.toEqual({
      computationRisk: {
        ...scopedRisk,
        reasons: [...scopedRisk.reasons, 'downstreamBackfill'],
        impact: { ...scopedRisk.impact, level: 'critical', execution: 'blocked' },
      },
    });
  });

  it('marks scope incomplete when conditional assessment reaches its budget', async () => {
    await expect(fixture('stage cutoff').convert()).resolves.toEqual({
      riskAssessmentFailed: true,
      computationRisk: { ...risk, impact: { ...risk.impact, execution: 'sync' } },
    });
  });

  it('keeps confirmed blocking evidence after another authorized stage cannot be assessed', async () => {
    await expect(fixture('partial stage evidence').convert()).resolves.toEqual({
      riskAssessmentFailed: true,
      computationRisk: {
        ...risk,
        reasons: [...risk.reasons, 'downstreamBackfill'],
        impact: { ...risk.impact, level: 'critical', execution: 'blocked' },
      },
    });
  });

  it('skips a size-only warning for a formula formatting change', async () => {
    const { convert } = fixture();
    await expect(convert({ formatting: { ...formatting, precision: 3 } })).resolves.toEqual({});
  });

  it('reports the same scope for the legacy plan and leaves unmeasured cell counts absent', async () => {
    const { cls, service } = fixture();
    await expect(
      cls.run(() =>
        service.planFieldConvert(tableId, root, {
          type: FieldType.Formula,
          options: { expression: '2' },
        })
      )
    ).resolves.toEqual({ computationRisk: scopedRisk, linkFieldCount: 0 });
  });
});

describe('FieldOpenApiV2Service plan computation risk evidence', () => {
  const tableId = `tbl${'a'.repeat(16)}`;
  const titleId = `fld${'a'.repeat(16)}`;
  const fieldId = `fld${'b'.repeat(16)}`;
  const expression = 'countall({values})';
  const filter = {
    conjunction: 'and' as const,
    filterSet: [{ fieldId: titleId, operator: 'is' as const, isSymbol: true, value: titleId }],
  };
  const fieldRo: IFieldRo = {
    type: FieldType.ConditionalRollup,
    name: 'Result',
    options: { expression, foreignTableId: tableId, lookupFieldId: titleId, filter },
  };
  const tableDto: ITablePersistenceDTO = {
    id: tableId,
    baseId: `bse${'a'.repeat(16)}`,
    name: 'Preview',
    dbTableName: 'base.preview',
    primaryFieldId: titleId,
    fields: [
      { id: titleId, name: 'Title', type: 'singleLineText', dbFieldName: 'title' },
      { id: fieldId, name: 'Result', type: 'number', dbFieldName: 'result' },
    ],
    views: [{ id: `viw${'a'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
  };

  const fixture = ({ displayOnly = false, readable = true, linkSideEffectCount = 0 } = {}) => {
    const mapper = new DefaultTableMapper();
    const rollup = {
      id: fieldId,
      name: 'Result',
      type: 'conditionalRollup' as const,
      dbFieldName: 'result',
      options: { expression },
      config: { foreignTableId: tableId, lookupFieldId: titleId, condition: { filter } },
      cellValueType: 'number',
      isMultipleCellValue: false,
    };
    const table = mapper
      .toDomain(displayOnly ? { ...tableDto, fields: [tableDto.fields[0]!, rollup] } : tableDto)
      ._unsafeUnwrap();
    const projectedTable = mapper
      .toDomain({
        ...tableDto,
        fields: [tableDto.fields[0]!, { ...rollup, name: 'New Result' }],
      })
      ._unsafeUnwrap();
    const command = UpdateFieldCommand.create({
      tableId,
      fieldId,
      field: { name: 'New Result' },
    })._unsafeUnwrap();
    const facts: FieldConversionPreparation = {
      command,
      table,
      projectedTable,
      previousField: table.getField((field) => field.id().equals(command.fieldId))._unsafeUnwrap(),
      foreignTables: [],
      updateSpecs: [],
      plannedSideEffects: [],
      isNoop: false,
      isTypeConversion: !displayOnly,
      requiresDataRewrite: true,
      affectedCellCount: null,
      linkSideEffectCount,
    };
    const assessComputationRisk = vi.fn().mockRejectedValue(new Error('Catalog read failed'));
    const aggregate = vi
      .fn()
      .mockResolvedValue(ok([{ fieldId: command.fieldId, statisticFunc: 'filled', value: 1 }]));
    const dependencies = new Map<symbol, unknown>([
      [v2CoreTokens.tableQueryService, { getById: vi.fn().mockResolvedValue(ok(table)) }],
      [
        v2CoreTokens.fieldConversionPreparationService,
        { prepare: vi.fn().mockResolvedValue(ok(facts)) },
      ],
      [v2CoreTokens.tableRecordQueryRepository, { aggregate }],
      [
        v2CoreTokens.recordQueryPluginRunner,
        {
          prepare: vi.fn().mockResolvedValue(
            ok({
              guard: vi.fn().mockResolvedValue(ok(undefined)),
              getScope: vi.fn(() => ok(undefined)),
            })
          ),
        },
      ],
      [v2RecordRepositoryPostgresTokens.computedFieldBackfillService, { assessComputationRisk }],
    ]);
    const container = { resolve: (token: symbol) => dependencies.get(token) } as never;
    const validPermissions = vi.fn().mockResolvedValue(undefined);
    if (!readable) {
      validPermissions.mockRejectedValue(new HttpException('Forbidden', HttpStatus.FORBIDDEN));
    }
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const context = {} as IExecutionContext;
    const service = new FieldOpenApiV2Service(
      {
        getPreviewContainerForTable: vi.fn().mockResolvedValue(container),
        getContainerForTable: vi.fn().mockResolvedValue(container),
      } as never,
      { createContext: vi.fn().mockResolvedValue(context) } as never,
      {} as never,
      cls,
      createFieldReferenceAdmissionService() as never,
      {
        txClient: () => ({
          reference: { findMany: async () => [] },
          field: { findMany: async () => [] },
        }),
      } as never,
      { estimateCalcCelPerMs: 1 } as never,
      undefined,
      undefined,
      { validPermissions } as never
    );
    vi.spyOn(
      service as unknown as { getFieldFromV2: FieldOpenApiV2Service['getFieldFromV2'] },
      'getFieldFromV2'
    ).mockResolvedValue(
      (displayOnly
        ? { id: fieldId, ...fieldRo }
        : { id: fieldId, type: FieldType.Number }) as IFieldVo
    );
    return { aggregate, assessComputationRisk, cls, container, context, facts, service };
  };

  it('keeps timing for the unchanged host calculation through both conversion previews', async () => {
    const { assessComputationRisk, cls, container, context, facts, service } = fixture({
      displayOnly: true,
    });
    const durationMs = { min: 5, max: 15 };
    assessComputationRisk.mockImplementation(
      async (_context, _table, _field, _source, options) => ({
        reasons: ['largeBackfill'],
        rowCount: 10_000,
        strategy: 'standard',
        impact: {
          level: 'medium',
          execution: 'sync',
          recalculationRows: 10_000,
          ...(options?.estimateDuration ? { durationMs } : {}),
        },
      })
    );
    await cls.run(async () => {
      const create = await service.planFieldCreate(tableId, fieldRo);
      const legacy = await service.planFieldConvert(tableId, fieldId, {
        ...fieldRo,
        name: 'New Result',
      });
      const unified = await service.conversionRiskChecks(container, context, facts);
      expect(create.computationRisk?.impact).not.toHaveProperty('durationMs');
      expect(legacy.computationRisk?.impact?.durationMs).toEqual(durationMs);
      expect(unified.computationRisk?.impact?.durationMs).toEqual(durationMs);
    });
  });

  it('returns the unavailable advisory for create after a failed catalog read', async () => {
    const { cls, service } = fixture();
    await cls.run(async () => {
      await expect(service.planFieldCreate(tableId, fieldRo)).resolves.toEqual({
        estimateTime: 0,
        updateCellCount: 0,
        riskAssessmentFailed: true,
      });
    });
  });

  it.each([
    {
      displayOnly: false,
      linkSideEffectCount: 0,
      expected: { riskAssessmentFailed: true },
    },
    {
      displayOnly: true,
      linkSideEffectCount: 0,
      expected: { skip: true, riskAssessmentFailed: true },
    },
    {
      displayOnly: false,
      linkSideEffectCount: 2,
      expected: { linkFieldCount: 2, riskAssessmentFailed: true },
    },
  ])(
    'preserves conversion review without a fallback count (display-only: $displayOnly, link side effects: $linkSideEffectCount)',
    async ({ displayOnly, linkSideEffectCount, expected }) => {
      const { aggregate, cls, container, context, facts, service } = fixture({
        displayOnly,
        linkSideEffectCount,
      });
      await cls.run(async () => {
        await expect(
          service.planFieldConvert(tableId, fieldId, { ...fieldRo, name: 'New Result' })
        ).resolves.toEqual(expected);
        await expect(service.conversionRiskChecks(container, context, facts)).resolves.toEqual({
          riskAssessmentFailed: true,
        });
      });
      expect(aggregate).not.toHaveBeenCalled();
    }
  );

  it.each(['missing stats', 'permission denied'] as const)(
    'does not return an unavailable advisory for %s',
    async (reason) => {
      const readable = reason !== 'permission denied';
      const { assessComputationRisk, cls, container, context, facts, service } = fixture({
        displayOnly: true,
        readable,
      });
      if (readable) assessComputationRisk.mockResolvedValue(undefined);
      await cls.run(async () => {
        await expect(service.planFieldCreate(tableId, fieldRo)).resolves.toEqual({
          estimateTime: 0,
          updateCellCount: 0,
        });
        await expect(
          service.planFieldConvert(tableId, fieldId, { ...fieldRo, name: 'New Result' })
        ).resolves.toEqual({ skip: true });
        await expect(service.conversionRiskChecks(container, context, facts)).resolves.toEqual({});
      });
      if (!readable) expect(assessComputationRisk).not.toHaveBeenCalled();
    }
  );
});

/** Every acquisition collaborator throws; only the supplied loaded table may be read. */
const createReadOnlyService = (): {
  service: ITestFieldOpenApiV2Service;
  acquisitions: Record<string, ReturnType<typeof vi.fn>>;
} => {
  const acquisitions = {
    getFieldFromV2: vi.fn(() => {
      throw new Error('Unexpected acquisition through getFieldFromV2');
    }),
    listDomainFields: vi.fn(() => {
      throw new Error('Unexpected acquisition through listDomainFields');
    }),
    hydrateLookupFieldVo: vi.fn(() => {
      throw new Error('Unexpected acquisition through hydrateLookupFieldVo');
    }),
    getContainerForTable: vi.fn(() => {
      throw new Error('Migration-capable container acquisition is forbidden');
    }),
  };
  const service = new FieldOpenApiV2Service(
    { getContainerForTable: acquisitions.getContainerForTable } as never,
    { createContext: vi.fn() } as never,
    {} as never,
    {} as never,
    createFieldReferenceAdmissionService() as never,
    {} as never
  ) as unknown as ITestFieldOpenApiV2Service;
  Object.defineProperties(service, {
    getFieldFromV2: { value: acquisitions.getFieldFromV2 },
    listDomainFields: { value: acquisitions.listDomainFields },
    hydrateLookupFieldVo: { value: acquisitions.hydrateLookupFieldVo },
  });
  return { service, acquisitions };
};

describe('FieldOpenApiV2Service prepareConvertFieldInput', () => {
  const tableId = `tbl${'a'.repeat(16)}`;
  const titleId = `fld${'a'.repeat(16)}`;
  const amountId = `fld${'b'.repeat(16)}`;
  const table = (): Table =>
    new DefaultTableMapper()
      .toDomain({
        id: tableId,
        baseId: `bse${'a'.repeat(16)}`,
        name: 'Preview',
        dbTableName: 'base.preview',
        primaryFieldId: titleId,
        fields: [
          { id: titleId, name: 'Title', type: 'singleLineText', dbFieldName: 'title' },
          { id: amountId, name: 'Amount', type: 'number', dbFieldName: 'amount' },
        ],
        views: [{ id: `viw${'a'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
      } satisfies ITablePersistenceDTO)
      ._unsafeUnwrap();

  it('projects canonical convert input from the loaded table only', () => {
    const { service, acquisitions } = createReadOnlyService();

    const result = service.prepareConvertFieldInput(table(), amountId, {
      type: FieldType.SingleLineText,
      name: 'Amount',
    });

    expect(result.isOk()).toBe(true);
    const prepared = result._unsafeUnwrap();
    expect(prepared).toMatchObject({
      tableId,
      fieldId: amountId,
      field: { type: 'singleLineText', name: 'Amount', updateMode: 'full' },
    });
    for (const [name, acquisition] of Object.entries(acquisitions)) {
      expect(acquisition, name).not.toHaveBeenCalled();
    }
  });

  it('returns a domain error for an unknown field without acquiring metadata elsewhere', () => {
    const { service, acquisitions } = createReadOnlyService();
    const result = service.prepareConvertFieldInput(table(), `fld${'z'.repeat(16)}`, {
      type: FieldType.SingleLineText,
    });
    expect(result.isErr()).toBe(true);
    for (const [name, acquisition] of Object.entries(acquisitions)) {
      expect(acquisition, name).not.toHaveBeenCalled();
    }
  });
});

describe('FieldOpenApiV2Service trusted legacy member replay', () => {
  it.each(['undo', 'redo'] as const)(
    'creates server-only %s context for stored modified ops',
    async (mode) => {
      const commandBus = { execute: vi.fn() };
      const container = { resolve: vi.fn(() => commandBus) };
      const service = new FieldOpenApiV2Service(
        { getContainerForTable: vi.fn().mockResolvedValue(container) } as never,
        { createContext: vi.fn().mockResolvedValue({ windowId: 'original-window' }) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );
      executeUpdateRecordEndpoint.mockReset();
      executeUpdateRecordEndpoint.mockResolvedValue({ status: 200, body: { ok: true } });
      const oldValue = { id: 'usrHistoricalMember', title: 'Historical Member' };
      const newValue = null;

      await service.replayModifiedOps(
        {
          tblHistorical: {
            recHistorical: [{ p: ['fields', 'fldHistorical'], od: oldValue, oi: newValue }],
          },
        },
        mode === 'undo' ? 'old' : 'new',
        mode
      );

      expect(executeUpdateRecordEndpoint).toHaveBeenCalledWith(
        { undoRedo: { mode } },
        {
          tableId: 'tblHistorical',
          recordId: 'recHistorical',
          fields: { fldHistorical: mode === 'undo' ? oldValue : newValue },
          fieldKeyType: 'id',
          typecast: false,
        },
        commandBus
      );
    }
  );
});
