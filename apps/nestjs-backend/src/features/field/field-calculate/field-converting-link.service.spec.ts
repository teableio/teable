import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { CellValueType, FieldType, Relationship } from '@teable/core';
import { GlobalModule } from '../../../global/global.module';
import { FieldOpenApiModule } from '../open-api/field-open-api.module';
import { FieldConvertingLinkService } from './field-converting-link.service';

describe('FieldConvertingLinkService', () => {
  let service: FieldConvertingLinkService;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, FieldOpenApiModule],
    }).compile();

    service = module.get<FieldConvertingLinkService>(FieldConvertingLinkService);
  });

  afterEach(async () => {
    await module.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('links by foreign title only, never by a property every object has', async () => {
    const service = new FieldConvertingLinkService(
      {
        txClient: () => ({
          field: {
            findFirstOrThrow: vi.fn().mockResolvedValue({
              id: 'fldTitle',
              type: FieldType.SingleLineText,
              options: null,
              cellValueType: CellValueType.String,
            }),
          },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    vi.spyOn(service as never, 'getRecords').mockImplementation((async (tableId: string) =>
      tableId === 'tblForeign'
        ? [{ id: 'recForeign', fields: { fldTitle: 'Alpha' } }]
        : [{ id: 'recHost', fields: { fldLink: 'constructor, Alpha' } }]) as never);

    const ops = await service.convertLink(
      'tblHost',
      {
        id: 'fldLink',
        isMultipleCellValue: true,
        options: {
          foreignTableId: 'tblForeign',
          lookupFieldId: 'fldTitle',
          relationship: Relationship.ManyMany,
        },
      } as never,
      { item2String: String } as never
    );

    expect(ops.tblHost.recHost).toEqual([
      expect.objectContaining({ oi: [{ id: 'recForeign', title: 'Alpha' }] }),
    ]);
  });

  it('creates link storage objects in the data database', async () => {
    const metaExecuteRawUnsafe = vi.fn();
    const executeDataPrismaForTable = vi.fn().mockResolvedValue(undefined);
    const prismaService = {
      txClient: () => ({
        $executeRawUnsafe: metaExecuteRawUnsafe,
        tableMeta: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'tblA', dbTableName: 'bseTest.table_a' },
            { id: 'tblB', dbTableName: 'bseTest.table_b' },
          ]),
        },
      }),
    };
    const databaseRouter = {
      executeDataPrismaForTable,
    };
    const dbProvider = {
      createColumnSchema: vi.fn().mockReturnValue(['create link storage']),
    };
    const tableDomainQueryService = {
      getTableDomainById: vi.fn().mockResolvedValue({}),
    };
    const service = new FieldConvertingLinkService(
      prismaService as never,
      databaseRouter as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      dbProvider as never,
      tableDomainQueryService as never
    );

    await (
      service as unknown as {
        createForeignKeyUsingDbProvider: (tableId: string, field: unknown) => Promise<void>;
      }
    ).createForeignKeyUsingDbProvider('tblA', {
      options: { foreignTableId: 'tblB' },
    });

    expect(executeDataPrismaForTable).toHaveBeenCalledWith('tblA', 'create link storage', {
      useTransaction: true,
    });
    expect(metaExecuteRawUnsafe).not.toHaveBeenCalled();
  });
});
