import { PassThrough, Readable } from 'stream';
import { DbFieldType, FieldType, HttpErrorCode } from '@teable/core';
import { BaseDuplicateMode, type IBaseJson, type ImportBaseRo } from '@teable/openapi';
import { domainError, RecordId, type RestoreRecordInput } from '@teable/v2-core';
import archiver from 'archiver';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { err, ok, type Result } from 'neverthrow';
import type * as unzipper from 'unzipper';
import { vi, type Mock } from 'vitest';
import { CustomHttpException } from '../../custom.exception';
import { getErrorLocalization } from '../v2/v2-http-error';
import { formatBaseImportError, toBaseImportError } from './base-import-contract';
import { BaseImportV2Service } from './base-import-v2.service';

interface IRestoreRecordInputBuilder {
  toRestoreRecordInput(
    row: Record<string, string>,
    config: {
      dbTableName: string;
      columnNames: Set<string>;
      fieldsByDbFieldName: Map<
        string,
        {
          id: string;
          type: string;
          dbFieldName: string;
          dbFieldType: string;
          isMultipleCellValue: boolean | null;
          isComputed: boolean | null;
          notNull: boolean | null;
        }
      >;
    },
    viewIdMap: Record<string, string>
  ): RestoreRecordInput;
}

interface IPreviewImportBaseService {
  previewImportBase(importBaseRo: Pick<ImportBaseRo, 'spaceId' | 'notify'>): Promise<unknown>;
  storageAdapter: unknown;
}

interface IImportBaseV2Service {
  importBaseV2(
    importBaseRo: Pick<ImportBaseRo, 'spaceId' | 'notify'>,
    onProgress?: (...args: unknown[]) => void
  ): Promise<unknown>;
  storageAdapter: unknown;
  readDotTeaStructure: ReturnType<typeof vi.fn>;
  v2ContainerService: unknown;
  v2ContextFactory: unknown;
  createBaseV2: ReturnType<typeof vi.fn>;
  restoreBaseExtrasV2: ReturnType<typeof vi.fn>;
  importAttachmentsV2: ReturnType<typeof vi.fn>;
  importTableDataV2: ReturnType<typeof vi.fn>;
  importTableLinkFieldsV2: ReturnType<typeof vi.fn>;
  audit: unknown;
  computed: { recomputeForTables: ReturnType<typeof vi.fn> };
  cls: unknown;
}

interface IDotTeaEntryService {
  storageAdapter: { downloadFile: Mock };
  forEachDotTeaEntry(
    path: string,
    match: (entryPath: string, entry: unzipper.Entry) => boolean,
    consume: (entry: unzipper.Entry) => Promise<void>
  ): Promise<void>;
  applyRowBudget(
    source: AsyncGenerator<RestoreRecordInput>,
    rowBudget: { remaining: number; truncatedTables: string[] } | undefined,
    tableName: string
  ): AsyncGenerator<RestoreRecordInput>;
  createTableRestoreRecordStream(
    entry: unzipper.Entry,
    config: {
      dbTableName: string;
      columnNames: Set<string>;
      fieldsByDbFieldName: Map<string, unknown>;
    },
    viewIdMap: Record<string, string>
  ): AsyncGenerator<RestoreRecordInput>;
}

const dbTableName = 'bse_test.tbl_test';
const jsonColumnName = 'json_col';
const textColumnName = 'text_col';
const textCellValue = 'plain text';

const createService = () =>
  Object.create(BaseImportV2Service.prototype) as IRestoreRecordInputBuilder;

const createZipStream = (structure: IBaseJson) => {
  const archive = archiver('zip', { zlib: { level: 0 } });
  archive.append(JSON.stringify(structure), { name: 'structure.json' });
  void archive.finalize();
  return archive;
};

describe('BaseImportV2Service', () => {
  const freezeError = new CustomHttpException(
    'Space data database migration is in progress',
    HttpErrorCode.CONFLICT,
    {
      errorCode: 'SPACE_DATA_DB_MIGRATING',
      migrationJobId: 'sdmjxxx',
    }
  );

  describe('formatBaseImportError', () => {
    it('falls back when an Error has an empty message', () => {
      expect(formatBaseImportError(new Error(''), 'Unknown import error')).toBe(
        'Unknown import error'
      );
    });

    it('uses domain error code and details when message is empty', () => {
      expect(
        formatBaseImportError(
          {
            code: 'dottea.parse_failed',
            message: '',
            details: { file: 'structure.json' },
            tags: ['unexpected'],
          },
          'Failed to import dottea structure'
        )
      ).toBe('Failed to import dottea structure: dottea.parse_failed - {"file":"structure.json"}');
    });

    it('uses network error code with a specific fallback when message is empty', () => {
      expect(
        formatBaseImportError({ code: 'ECONNREFUSED', message: '' }, 'Failed to connect data DB')
      ).toBe('Failed to connect data DB: ECONNREFUSED');
    });
  });

  describe('importBaseV2 migration guard', () => {
    it('rejects import before downloading files or opening a transaction when the space is migrating', async () => {
      const service = Object.create(BaseImportV2Service.prototype) as {
        importBaseV2: BaseImportV2Service['importBaseV2'];
        audit: { withOperation: ReturnType<typeof vi.fn> };
        cls: { get: ReturnType<typeof vi.fn> };
        spaceDataDbMigrationGuard: { assertSpaceWritable: ReturnType<typeof vi.fn> };
        storageAdapter: { downloadFile: ReturnType<typeof vi.fn> };
        prismaService: { $tx: ReturnType<typeof vi.fn> };
      };
      service.audit = {
        withOperation: vi.fn((_, fn: () => Promise<unknown>) => fn()),
      };
      service.cls = { get: vi.fn() };
      service.spaceDataDbMigrationGuard = {
        assertSpaceWritable: vi.fn().mockRejectedValue(freezeError),
      };
      service.storageAdapter = { downloadFile: vi.fn() };
      service.prismaService = { $tx: vi.fn() };
      const importRo = {
        spaceId: 'spcImport',
        notify: { path: 'imports/base.tea' },
      } as ImportBaseRo;
      const onProgress = vi.fn();

      await expect(service.importBaseV2(importRo, onProgress)).rejects.toBe(freezeError);

      expect(service.spaceDataDbMigrationGuard.assertSpaceWritable).toHaveBeenCalledTimes(1);
      expect(service.spaceDataDbMigrationGuard.assertSpaceWritable).toHaveBeenCalledWith(
        'spcImport'
      );
      expect(onProgress).not.toHaveBeenCalled();
      expect(service.storageAdapter.downloadFile).not.toHaveBeenCalled();
      expect(service.prismaService.$tx).not.toHaveBeenCalled();
    });
  });

  describe('previewImportBase', () => {
    const previewRo = {
      spaceId: 'spcImport',
      notify: { path: 'import/preview.tea' },
    } as Pick<ImportBaseRo, 'spaceId' | 'notify'>;

    const createPreviewService = (zipStream: Readable) => {
      const service = Object.create(BaseImportV2Service.prototype) as IPreviewImportBaseService;
      service.storageAdapter = { downloadFile: vi.fn().mockResolvedValue(zipStream) };
      return service;
    };

    const previewStructure = {
      id: 'bseSource',
      name: 'Source base',
      tables: [
        { id: 'tblA', name: 'Orders', dbTableName: 'orders', fields: [], views: [] },
        { id: 'tblB', name: 'Customers', dbTableName: 'customers', fields: [], views: [] },
      ],
      plugins: { dashboard: [{ id: 'dsh1', name: 'Sales board' }], panel: [], view: [] },
      folders: [{ id: 'bnf1', name: 'Archive' }],
      nodes: [
        { id: 'bnoArchive', parentId: null, resourceId: 'bnf1', resourceType: 'folder', order: 2 },
        {
          id: 'bnoOrders',
          parentId: 'bnoArchive',
          resourceId: 'tblA',
          resourceType: 'table',
          order: 1,
        },
        { id: 'bnoBoard', parentId: null, resourceId: 'dsh1', resourceType: 'dashboard', order: 1 },
      ],
    } as unknown as IBaseJson;

    it('counts the nodes by type and lays them out in their folders', async () => {
      const zipStream = createZipStream(previewStructure);
      const service = createPreviewService(zipStream);

      await expect(service.previewImportBase(previewRo)).resolves.toEqual({
        name: 'Source base',
        groups: [
          { type: 'table', count: 2 },
          { type: 'dashboard', count: 1 },
          { type: 'folder', count: 1 },
        ],
        // Siblings follow their node order; Customers has no node and lands at the root.
        nodes: [
          { id: 'bnoOrders', parentId: 'bnoArchive', type: 'table', name: 'Orders' },
          { id: 'bnoBoard', parentId: null, type: 'dashboard', name: 'Sales board' },
          { id: 'bnoArchive', parentId: null, type: 'folder', name: 'Archive' },
          { id: 'table:tblB', parentId: null, type: 'table', name: 'Customers' },
        ],
      });
      expect(zipStream.destroyed).toBe(true);
    });

    it('stops reading once structure.json is parsed instead of draining the archive', async () => {
      // structure.json is followed by table data that never finishes arriving;
      // the preview must settle without waiting for the end of the archive.
      const archive = archiver('zip', { zlib: { level: 0 } });
      archive.append(JSON.stringify(previewStructure), { name: 'structure.json' });
      const endlessTableData = new PassThrough();
      endlessTableData.write('id,name\n');
      archive.append(endlessTableData, { name: 'tables/tblA.csv' });
      const service = createPreviewService(archive);

      await expect(service.previewImportBase(previewRo)).resolves.toMatchObject({
        name: 'Source base',
      });
      expect(archive.destroyed).toBe(true);
      endlessTableData.destroy();
    });

    it('treats a legacy structure without folders or plugins as having none', async () => {
      const structure = {
        id: 'bseSource',
        name: 'Legacy base',
        tables: [{ id: 'tblA', name: 'Orders', fields: [], views: [] }],
      } as unknown as IBaseJson;
      const service = createPreviewService(createZipStream(structure));

      await expect(service.previewImportBase(previewRo)).resolves.toEqual({
        name: 'Legacy base',
        groups: [{ type: 'table', count: 1 }],
        nodes: [{ id: 'table:tblA', parentId: null, type: 'table', name: 'Orders' }],
      });
    });

    it('moves nodes with a missing or cyclic parent to the root and skips unknown resources', async () => {
      const structure = {
        ...previewStructure,
        folders: [
          { id: 'bnf1', name: 'Loop A' },
          { id: 'bnf2', name: 'Loop B' },
        ],
        nodes: [
          { id: 'bnoA', parentId: 'bnoB', resourceId: 'bnf1', resourceType: 'folder', order: 1 },
          { id: 'bnoB', parentId: 'bnoA', resourceId: 'bnf2', resourceType: 'folder', order: 2 },
          {
            id: 'bnoOrders',
            parentId: 'bnoGone',
            resourceId: 'tblA',
            resourceType: 'table',
            order: 3,
          },
          { id: 'bnoFlow', parentId: null, resourceId: 'wflX', resourceType: 'workflow', order: 4 },
        ],
      } as unknown as IBaseJson;
      const service = createPreviewService(createZipStream(structure));

      const preview = (await service.previewImportBase(previewRo)) as {
        nodes: { id: string; parentId: string | null }[];
      };
      const parentOf = Object.fromEntries(preview.nodes.map((node) => [node.id, node.parentId]));

      // The import cannot place a folder inside itself; exactly one link of the loop is cut.
      expect([parentOf.bnoA, parentOf.bnoB].filter((parentId) => parentId === null)).toHaveLength(
        1
      );
      expect(parentOf.bnoOrders).toBeNull();
      expect(parentOf).not.toHaveProperty('bnoFlow');
    });

    it('reports a file that is not a zip archive as a validation error', async () => {
      const service = createPreviewService(Readable.from([Buffer.from('this is not a tea file')]));

      await expect(service.previewImportBase(previewRo)).rejects.toMatchObject({
        code: HttpErrorCode.VALIDATION_ERROR,
      });
    });

    it('reports an archive without structure.json as a validation error', async () => {
      const archive = archiver('zip', { zlib: { level: 0 } });
      archive.append('id,name\n', { name: 'tables/tblA.csv' });
      void archive.finalize();
      const service = createPreviewService(archive);

      await expect(service.previewImportBase(previewRo)).rejects.toMatchObject({
        code: HttpErrorCode.VALIDATION_ERROR,
      });
    });

    const createRawStructureZip = (structureJson: string, trailing?: Readable) => {
      const archive = archiver('zip', { zlib: { level: 0 } });
      archive.append(structureJson, { name: 'structure.json' });
      if (trailing) archive.append(trailing, { name: 'tables/tblA.csv' });
      else void archive.finalize();
      return archive;
    };

    it.each([
      ['malformed JSON', '{ "name": "Broken", tables: oops }'],
      ['JSON cut off mid-way', '{ "name": "Broken", "tables": [{ "id": "tblA"'],
      ['an empty file', ''],
    ])('reports a structure.json holding %s as a validation error', async (_case, json) => {
      const zipStream = createRawStructureZip(json);
      const service = createPreviewService(zipStream);

      const error = await service.previewImportBase(previewRo).then(
        () => undefined,
        (reason: { code?: string; message?: string }) => reason
      );

      expect(error?.code).toBe(HttpErrorCode.VALIDATION_ERROR);
      // The file has a structure.json; blaming a missing one would send the user the wrong way.
      expect(error?.message).not.toContain('not found');
      expect(zipStream.destroyed).toBe(true);
    });

    it('fails a malformed structure.json at once instead of waiting for the rest of the archive', async () => {
      // The broken structure.json is followed by table data that never finishes arriving.
      const endlessTableData = new PassThrough();
      endlessTableData.write('id,name\n');
      const zipStream = createRawStructureZip(
        '{ "name": "Broken", tables: oops }',
        endlessTableData
      );
      const service = createPreviewService(zipStream);

      await expect(service.previewImportBase(previewRo)).rejects.toMatchObject({
        code: HttpErrorCode.VALIDATION_ERROR,
      });
      expect(zipStream.destroyed).toBe(true);
      endlessTableData.destroy();
    }, 5_000);

    it('reports a hand-edited dbTableName the import would reject as a validation error', async () => {
      const structure = {
        ...previewStructure,
        tables: [{ id: 'tblA', name: 'Orders', dbTableName: 'tbl"; DROP TABLE x; --', fields: [] }],
      } as unknown as IBaseJson;
      const service = createPreviewService(createZipStream(structure));

      await expect(service.previewImportBase(previewRo)).rejects.toMatchObject({
        code: HttpErrorCode.VALIDATION_ERROR,
      });
    });

    it('keeps a storage failure distinct from an invalid file', async () => {
      const failingStream = new PassThrough();
      const service = createPreviewService(failingStream);
      const storageError = new Error('storage connection reset');

      const preview = service.previewImportBase(previewRo);
      setImmediate(() => failingStream.destroy(storageError));

      await expect(preview).rejects.toBe(storageError);
    });
  });

  describe('importBaseV2', () => {
    it('restores edition extras during dottea import and returns their id maps', async () => {
      const tableIdMap = { tblSource: 'tblImported' };
      const fieldIdMap = { fldSource: 'fldImported' };
      const viewIdMap = { viwSource: 'viwImported' };
      const appIdMap = { appSource: 'appImported' };
      const workflowIdMap = { wflSource: 'wflImported' };
      const commandBus = {
        execute: vi.fn().mockResolvedValue({
          isErr: () => false,
          value: {
            tableIdMap,
            fieldIdMap,
            viewIdMap,
          },
        }),
      };
      const queryBus = {};
      const tableRecordRepository = {};
      const unitOfWork = {};
      const db = {};
      const context = {};
      const container = {
        resolve: vi.fn((token: unknown) => {
          const tokenText = String(token);
          if (tokenText.includes('commandBus')) return commandBus;
          if (tokenText.includes('queryBus')) return queryBus;
          if (tokenText.includes('tableRecordRepository')) return tableRecordRepository;
          if (tokenText.includes('unitOfWork')) return unitOfWork;
          return db;
        }),
      };
      const structure = {
        id: 'bseSource',
        name: 'Source base',
        icon: 'icon',
        tables: [],
        plugins: {},
        folders: [],
        nodes: [],
      } as unknown as IBaseJson;
      const importedBase = { id: 'bseImported', name: 'Source base', spaceId: 'spcImport' };
      const service = Object.create(BaseImportV2Service.prototype) as IImportBaseV2Service;

      service.storageAdapter = {
        downloadFile: vi.fn().mockReturnValue({}),
      };
      service.readDotTeaStructure = vi.fn().mockResolvedValue(structure);
      service.v2ContainerService = {
        getContainerForSpace: vi.fn().mockResolvedValue(container),
      };
      service.v2ContextFactory = {
        createContext: vi.fn().mockResolvedValue(context),
      };
      service.createBaseV2 = vi.fn().mockResolvedValue(importedBase);
      service.restoreBaseExtrasV2 = vi.fn().mockResolvedValue({ appIdMap, workflowIdMap });
      Object.assign(service, { eventEmitter: { emitAsync: vi.fn().mockResolvedValue([]) } });
      service.importAttachmentsV2 = vi.fn().mockResolvedValue(undefined);
      service.importTableDataV2 = vi.fn().mockResolvedValue(false);
      service.importTableLinkFieldsV2 = vi.fn().mockResolvedValue(undefined);
      service.computed = { recomputeForTables: vi.fn().mockResolvedValue(undefined) };
      service.audit = {
        withOperation: vi.fn((_resolved, run: () => Promise<unknown>) => run()),
        current: () => ({ operationId: 'owned-import-operation' }),
      };
      service.cls = {
        get: vi.fn().mockReturnValue('usrImport'),
      };

      await expect(
        service.importBaseV2({
          spaceId: 'spcImport',
          notify: { path: 'import.tea' } as ImportBaseRo['notify'],
        })
      ).resolves.toMatchObject({
        base: importedBase,
        tableIdMap,
        fieldIdMap,
        viewIdMap,
        appIdMap,
        workflowIdMap,
        baseIdMap: { [structure.id]: importedBase.id },
      });

      expect(service.restoreBaseExtrasV2).toHaveBeenCalledWith(
        db,
        importedBase.id,
        structure,
        { tableIdMap, fieldIdMap, viewIdMap },
        BaseDuplicateMode.Normal,
        undefined,
        false,
        true
      );
      expect(commandBus.execute).toHaveBeenCalledTimes(1);
      expect(service.importTableDataV2).toHaveBeenCalledTimes(1);
      expect(service.importTableLinkFieldsV2).not.toHaveBeenCalled();
      expect(service.computed.recomputeForTables).not.toHaveBeenCalled();
    });

    it('restores legacy structures whose plugins field is omitted', async () => {
      const service = Object.create(BaseImportV2Service.prototype) as BaseImportV2Service & {
        restoreExtraBaseResourcesV2: ReturnType<typeof vi.fn>;
        baseNodeFolderService: { importFoldersV2: ReturnType<typeof vi.fn> };
      };
      service.restoreExtraBaseResourcesV2 = vi.fn().mockResolvedValue({});
      service.baseNodeFolderService = {
        importFoldersV2: vi.fn().mockResolvedValue({ folderIdMap: {} }),
      };

      await expect(
        service.restoreBaseExtrasV2(
          {} as never,
          'bseImported',
          {
            id: 'bseLegacy',
            name: 'Legacy',
            tables: [],
            folders: [],
            nodes: [],
          } as unknown as IBaseJson,
          { tableIdMap: {}, fieldIdMap: {}, viewIdMap: {} }
        )
      ).resolves.toEqual({
        appIdMap: {},
        workflowIdMap: {},
        routineIdMap: {},
        dashboardIdMap: {},
        folderIdMap: {},
        nodeIdMap: {},
      });
    });

    it('keeps the translation of a failed structure import on the thrown error', async () => {
      const localization = {
        i18nKey: 'httpErrors.import.selectChoicesMax',
        context: { tableName: 'Products', fieldName: 'Sku', max: 1000 },
      } as const;
      const commandBus = {
        execute: vi.fn().mockResolvedValue(
          err(
            domainError.validation({
              code: 'validation.field.select_options_limit',
              message: 'Table "Products", field "Sku": too many choices',
              localization,
            })
          )
        ),
      };
      const service = Object.create(BaseImportV2Service.prototype) as IImportBaseV2Service;
      service.storageAdapter = { downloadFile: vi.fn().mockReturnValue({}) };
      service.readDotTeaStructure = vi.fn().mockResolvedValue({
        id: 'bseSource',
        name: 'Source base',
        tables: [],
        plugins: {},
        folders: [],
        nodes: [],
      });
      service.v2ContainerService = {
        getContainerForSpace: vi.fn().mockResolvedValue({
          resolve: (token: unknown) => (String(token).includes('commandBus') ? commandBus : {}),
        }),
      };
      service.v2ContextFactory = { createContext: vi.fn().mockResolvedValue({}) };
      service.createBaseV2 = vi.fn().mockResolvedValue({ id: 'bseImported', name: 'Source base' });
      service.audit = {
        withOperation: vi.fn((_resolved, run: () => Promise<unknown>) => run()),
        current: () => ({ operationId: 'owned-import-operation' }),
      };
      service.cls = { get: vi.fn().mockReturnValue('usrImport') };

      const error = await service
        .importBaseV2({
          spaceId: 'spcImport',
          notify: { path: 'import.tea' } as ImportBaseRo['notify'],
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CustomHttpException);
      expect((error as CustomHttpException).getStatus()).toBe(400);
      expect((error as CustomHttpException).message).toBe(
        'Table "Products", field "Sku": too many choices'
      );
      expect(getErrorLocalization(error)).toEqual(localization);
      expect(formatBaseImportError(error)).toBe(
        'Table "Products", field "Sku": too many choices (validation.field.select_options_limit)'
      );
    });

    it('leaves a failure the caller cannot act on a plain error', () => {
      const error = toBaseImportError(
        domainError.infrastructure({ code: 'infrastructure.db', message: 'connection reset' }),
        'Failed to import dottea structure'
      );

      expect(error).not.toBeInstanceOf(CustomHttpException);
      expect(error.message).toBe('connection reset (infrastructure.db)');
    });

    it('rejects a hand-edited dbFieldName before touching the data database', async () => {
      const structure = {
        id: 'bseSource',
        name: 'Source base',
        tables: [
          {
            id: 'tblSource',
            name: 'Table',
            dbTableName: 'tbl_source',
            fields: [
              {
                id: 'fldSource',
                name: 'Title',
                type: FieldType.SingleLineText,
                dbFieldName: 'title"; DROP TABLE x; --',
              },
            ],
            views: [],
          },
        ],
        plugins: {},
        folders: [],
        nodes: [],
      } as unknown as IBaseJson;
      const getContainerForSpace = vi.fn();
      const service = Object.create(BaseImportV2Service.prototype) as IImportBaseV2Service;

      service.storageAdapter = {
        downloadFile: vi.fn().mockReturnValue({}),
      };
      service.readDotTeaStructure = vi.fn().mockResolvedValue(structure);
      service.v2ContainerService = { getContainerForSpace };
      service.createBaseV2 = vi.fn();
      service.audit = {
        withOperation: vi.fn((_resolved, run: () => Promise<unknown>) => run()),
      };
      service.cls = {
        get: vi.fn().mockReturnValue('usrImport'),
      };

      await expect(
        service.importBaseV2({
          spaceId: 'spcImport',
          notify: { path: 'import.tea' } as ImportBaseRo['notify'],
        })
      ).rejects.toMatchObject({ code: HttpErrorCode.VALIDATION_ERROR });

      expect(getContainerForSpace).not.toHaveBeenCalled();
      expect(service.createBaseV2).not.toHaveBeenCalled();
    });

    it('emits computed_backfill_failed and includes base and table ids when computed backfill fails', async () => {
      const tableIdMap = { tblSource1: 'tblDest1' };
      const fieldIdMap = { fld1: 'fld2' };
      const viewIdMap = { viw1: 'viw2' };
      const commandBus = {
        execute: vi.fn().mockResolvedValue({
          isErr: () => false,
          value: {
            tableIdMap,
            fieldIdMap,
            viewIdMap,
          },
        }),
      };
      const db = {};
      const context = {};
      const container = {
        resolve: vi.fn((token: unknown) => {
          const tokenText = String(token);
          if (tokenText.includes('commandBus')) return commandBus;
          if (tokenText.includes('queryBus')) return {};
          if (tokenText.includes('tableRecordRepository')) return {};
          if (tokenText.includes('unitOfWork')) return {};
          return db;
        }),
      };
      const structure = {
        id: 'bseSource',
        name: 'Source base',
        icon: 'icon',
        tables: [{ id: 'tblSource1', name: 'Orders', fields: [], views: [] }],
        plugins: {},
        folders: [],
        nodes: [],
      } as unknown as IBaseJson;
      const importedBase = { id: 'bseImported', name: 'Source base', spaceId: 'spcImport' };
      const service = Object.create(BaseImportV2Service.prototype) as IImportBaseV2Service;

      service.storageAdapter = {
        downloadFile: vi.fn().mockReturnValue({}),
      };
      service.readDotTeaStructure = vi.fn().mockResolvedValue(structure);
      service.v2ContainerService = {
        getContainerForSpace: vi.fn().mockResolvedValue(container),
      };
      service.v2ContextFactory = {
        createContext: vi.fn().mockResolvedValue(context),
      };
      service.createBaseV2 = vi.fn().mockResolvedValue(importedBase);
      service.restoreBaseExtrasV2 = vi.fn().mockResolvedValue({});
      service.importAttachmentsV2 = vi.fn().mockResolvedValue(undefined);
      service.importTableDataV2 = vi.fn().mockResolvedValue(true);
      service.importTableLinkFieldsV2 = vi.fn().mockResolvedValue(undefined);
      service.computed = {
        recomputeForTables: vi.fn().mockRejectedValue(new Error('statement timeout')),
      };
      service.audit = {
        withOperation: vi.fn((_resolved, run: () => Promise<unknown>) => run()),
      };
      service.cls = {
        get: vi.fn().mockReturnValue('usrImport'),
      };
      const onProgress = vi.fn();

      let thrown: unknown;
      try {
        await service.importBaseV2(
          {
            spaceId: 'spcImport',
            notify: { path: 'import.tea' } as ImportBaseRo['notify'],
          },
          onProgress
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(CustomHttpException);
      expect(thrown).toMatchObject({
        code: HttpErrorCode.INTERNAL_SERVER_ERROR,
        data: {
          baseId: 'bseImported',
          affectedTableIds: ['tblDest1'],
          affectedTables: [{ sourceTableId: 'tblSource1', tableId: 'tblDest1', name: 'Orders' }],
        },
      });
      expect((thrown as Error).message).toContain('bseImported');
      expect((thrown as Error).message).toContain('tblDest1');
      expect((thrown as Error).message).toContain('statement timeout');
      expect(onProgress).toHaveBeenCalledWith({
        phase: 'computed_backfill_failed',
        detail: expect.stringContaining('bseImported'),
      });
    });

    it('preserves webp thumbnail keys and content-type via parseImportAttachmentEntryName', async () => {
      const archive = archiver('zip', { zlib: { level: 0 } });
      archive.append(Buffer.from('webp-bytes'), {
        name: 'attachments/thumbnail__tok123_sm.webp.jpg',
      });
      archive.append(Buffer.from('bad-bytes'), {
        name: 'attachments/thumbnail__../../etc/passwd.png',
      });
      void archive.finalize();

      const uploadFileStream = vi.fn(
        (_bucket: string, _path: string, stream: Readable) =>
          new Promise<void>((resolve, reject) => {
            stream.once('end', resolve);
            stream.once('error', reject);
            stream.resume();
          })
      );
      const warn = vi.fn();
      const service = Object.create(BaseImportV2Service.prototype) as unknown as {
        storageAdapter: {
          downloadFile: ReturnType<typeof vi.fn>;
          uploadFileStream: typeof uploadFileStream;
          fileExists: ReturnType<typeof vi.fn>;
        };
        logger: { warn: typeof warn };
        importAttachmentFilesV2(db: Kysely<unknown>, path: string): Promise<void>;
      };
      service.storageAdapter = {
        downloadFile: vi.fn().mockResolvedValue(archive),
        uploadFileStream,
        fileExists: vi.fn().mockResolvedValue(false),
      };
      service.logger = { warn };

      const db = new Kysely<unknown>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => new DummyDriver(),
          createIntrospector: (instance) => new PostgresIntrospector(instance),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      });

      await service.importAttachmentFilesV2(db, 'import.tea');

      expect(uploadFileStream).toHaveBeenCalledTimes(1);
      expect(uploadFileStream).toHaveBeenCalledWith(
        expect.any(String),
        'table/tok123_sm.webp',
        expect.anything(),
        {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          'Content-Type': 'image/webp',
        }
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('thumbnail__../../etc/passwd.png'));
    });
  });

  it('replays imported links with restored ids and drops only missing targets', async () => {
    const service = Object.create(BaseImportV2Service.prototype) as {
      createTableLinkFieldUpdateBatchStream: (
        ...args: unknown[]
      ) => AsyncIterable<Result<unknown, unknown>>;
    };
    const sourceId = "rec-imported_o'brien";
    const targetId = 'legacy.imported-2';
    const fieldId = 'fldParents';
    const target = { id: 'tblParents', dbTableName: 'base.parents', baseId: 'bseImport' };
    const field = { id: fieldId, options: JSON.stringify({ foreignTableId: target.id }) };
    const updateRecord = vi.fn(() => ok({}));
    Object.assign(service, {
      prismaService: {
        field: { findMany: async () => [field] },
        tableMeta: { findMany: async () => [target] },
      },
      queryImportedLinkTargets: async (
        references: Map<string, { ids: Set<string>; existing: Set<string> }>
      ) => {
        const group = references.get(target.id)!;
        expect(group.ids).toEqual(new Set([targetId, 'legacy.missing']));
        group.existing.add(targetId);
      },
    });

    const config = {
      table: { id: () => 'tblChildren', updateRecord },
      fieldsByDbFieldName: new Map([
        [
          'parents',
          {
            id: fieldId,
            type: FieldType.Link,
            dbFieldType: DbFieldType.Json,
            isMultipleCellValue: true,
          },
        ],
      ]),
    };
    const links = JSON.stringify([{ id: targetId }, { id: 'legacy.missing' }]).replaceAll(
      '"',
      '""'
    );
    const csv = Readable.from([`__id,parents\n${sourceId},"${links}"\n`]);
    const warnings = { skippedLinkCells: 0 };
    for await (const batch of service.createTableLinkFieldUpdateBatchStream(
      csv,
      config,
      warnings
    )) {
      expect(batch.isOk()).toBe(true);
    }
    expect(updateRecord).toHaveBeenCalledExactlyOnceWith(
      RecordId.forLookup(sourceId)._unsafeUnwrap(),
      new Map([[fieldId, [{ id: targetId }]]]),
      { typecast: true }
    );
    expect(warnings.skippedLinkCells).toBe(1);
  });

  describe('toRestoreRecordInput', () => {
    it.each([
      '__created_by_actor_type',
      '__created_by_actor_id',
      '__last_modified_by_actor_type',
      '__last_modified_by_actor_id',
    ])('never restores archive actor column %s, even with a colliding field', (column) => {
      const service = createService();
      const record = service.toRestoreRecordInput(
        { __id: 'recImported', [column]: 'forged' },
        {
          dbTableName,
          columnNames: new Set([column]),
          fieldsByDbFieldName: new Map([
            [
              column,
              {
                id: 'fldSpoof',
                type: FieldType.SingleLineText,
                dbFieldName: column,
                dbFieldType: DbFieldType.Text,
                isMultipleCellValue: false,
                isComputed: false,
                notNull: false,
              },
            ],
          ]),
        },
        {}
      );
      expect(record.fields).toEqual({});
      expect(record.extraColumnValues).toBeUndefined();
      expect(record).not.toHaveProperty('createdByActor');
    });

    it('serializes JSON extra column values for v2 dottea row restore', () => {
      const service = createService();
      const config = {
        dbTableName,
        columnNames: new Set([jsonColumnName, textColumnName]),
        fieldsByDbFieldName: new Map([
          [
            jsonColumnName,
            {
              id: 'fldJsonValue',
              type: FieldType.MultipleSelect,
              dbFieldName: jsonColumnName,
              dbFieldType: DbFieldType.Json,
              isMultipleCellValue: true,
              isComputed: false,
              notNull: false,
            },
          ],
          [
            textColumnName,
            {
              id: 'fldTextValue',
              type: FieldType.SingleLineText,
              dbFieldName: textColumnName,
              dbFieldType: DbFieldType.Text,
              isMultipleCellValue: false,
              isComputed: false,
              notNull: false,
            },
          ],
        ]),
      };

      const record = service.toRestoreRecordInput(
        {
          __id: 'recExistingRecord',
          [jsonColumnName]: '[{"id":"opt1","name":"A"}]',
          [textColumnName]: textCellValue,
        },
        config,
        {}
      );

      expect(record.extraColumnValues).toMatchObject({
        [jsonColumnName]: JSON.stringify([{ id: 'opt1', name: 'A' }]),
        [textColumnName]: textCellValue,
      });
    });

    it('wraps invalid legacy JSON cell strings before writing JSON columns', () => {
      const service = createService();
      const config = {
        dbTableName,
        columnNames: new Set([jsonColumnName]),
        fieldsByDbFieldName: new Map([
          [
            jsonColumnName,
            {
              id: 'fldJsonValue',
              type: FieldType.MultipleSelect,
              dbFieldName: jsonColumnName,
              dbFieldType: DbFieldType.Json,
              isMultipleCellValue: true,
              isComputed: false,
              notNull: false,
            },
          ],
        ]),
      };

      const record = service.toRestoreRecordInput(
        {
          __id: 'recExistingRecord',
          [jsonColumnName]: 'legacy text',
        },
        config,
        {}
      );

      expect(record.extraColumnValues).toMatchObject({
        [jsonColumnName]: JSON.stringify('legacy text'),
      });
    });

    it('serializes lower-case JSON db field types', () => {
      const service = createService();
      const config = {
        dbTableName,
        columnNames: new Set([jsonColumnName]),
        fieldsByDbFieldName: new Map([
          [
            jsonColumnName,
            {
              id: 'fldJsonValue',
              type: FieldType.MultipleSelect,
              dbFieldName: jsonColumnName,
              dbFieldType: 'json',
              isMultipleCellValue: true,
              isComputed: false,
              notNull: false,
            },
          ],
        ]),
      };

      const record = service.toRestoreRecordInput(
        {
          __id: 'recExistingRecord',
          [jsonColumnName]: '[{"id":"opt1","name":"A"}]',
        },
        config,
        {}
      );

      expect(record.extraColumnValues).toMatchObject({
        [jsonColumnName]: JSON.stringify([{ id: 'opt1', name: 'A' }]),
      });
    });

    it('skips computed field types even when legacy dottea lacks isComputed', () => {
      const service = createService();
      const config = {
        dbTableName,
        columnNames: new Set(['formula_col', textColumnName]),
        fieldsByDbFieldName: new Map([
          [
            'formula_col',
            {
              id: 'fldFormulaValue',
              type: FieldType.Formula,
              dbFieldName: 'formula_col',
              dbFieldType: DbFieldType.Json,
              isMultipleCellValue: true,
              isComputed: null,
              notNull: false,
            },
          ],
          [
            textColumnName,
            {
              id: 'fldTextValue',
              type: FieldType.SingleLineText,
              dbFieldName: textColumnName,
              dbFieldType: DbFieldType.Text,
              isMultipleCellValue: false,
              isComputed: false,
              notNull: false,
            },
          ],
        ]),
      };

      const record = service.toRestoreRecordInput(
        {
          __id: 'recExistingRecord',
          formula_col: '[1]',
          [textColumnName]: textCellValue,
        },
        config,
        {}
      );

      expect(record.extraColumnValues).toMatchObject({
        [textColumnName]: textCellValue,
      });
      expect(record.extraColumnValues).not.toHaveProperty('formula_col');
    });

    it('keeps attachment values on the typed field path', () => {
      const service = createService();
      const config = {
        dbTableName,
        columnNames: new Set(['attachment_col']),
        fieldsByDbFieldName: new Map([
          [
            'attachment_col',
            {
              id: 'fldAttachmentValue',
              type: FieldType.Attachment,
              dbFieldName: 'attachment_col',
              dbFieldType: DbFieldType.Json,
              isMultipleCellValue: true,
              isComputed: false,
              notNull: false,
            },
          ],
        ]),
      };

      const record = service.toRestoreRecordInput(
        {
          __id: 'recExistingRecord',
          attachment_col: '[{"id":"att1","name":"a.pdf"}]',
        },
        config,
        {}
      );

      expect(record.fields).toMatchObject({
        fldAttachmentValue: [{ id: 'att1', name: 'a.pdf' }],
      });
      expect(record.extraColumnValues).toBeUndefined();
    });
  });
});

describe('BaseImportV2Service dottea stream actor provenance', () => {
  it('drops non-table attachments and forged actors before restoring CSV rows', async () => {
    const service = Object.create(BaseImportV2Service.prototype) as {
      importTableDataEntryV2: (...args: unknown[]) => Promise<void>;
    };
    const config = {
      dbTableName: 'base.table',
      columnNames: new Set([
        'files',
        '__created_by_actor_type',
        '__created_by_actor_id',
        '__last_modified_by_actor_type',
        '__last_modified_by_actor_id',
      ]),
      fieldsByDbFieldName: new Map([
        ['files', { id: 'fldFiles', type: FieldType.Attachment, dbFieldName: 'files' }],
      ]),
    };
    Object.assign(service, {
      prismaService: {
        attachments: {
          findMany: vi.fn().mockResolvedValue([{ token: 'blocked', path: 'app/blocked' }]),
        },
      },
      recordMutationPolicy: { assertAllowed: async () => undefined },
      buildTableDataImportConfig: async () => config,
      authorizeImportedUserValues: async (records: RestoreRecordInput[]) => ({
        records,
        relaxedRequiredUserFields: 0,
      }),
    });
    const csv = Readable.from([
      '__id,__created_by_actor_type,__created_by_actor_id,__last_modified_by_actor_type,__last_modified_by_actor_id,files\n',
      `rec${'a'.repeat(16)},user,forgedCreator,user,forgedModifier,"[{""id"":""att1"",""token"":""blocked""},{""id"":""att2"",""token"":""ok""}]"\n`,
      `rec${'b'.repeat(16)},appUser,forgedAppCreator,appUser,forgedAppModifier,"[{""id"":""att3"",""token"":""blocked""}]"\n`,
    ]);
    const captured: RestoreRecordInput[] = [];
    const execute = vi.fn(
      async (
        _context,
        command: {
          records: AsyncIterable<RestoreRecordInput>;
          trustedCreatedActorsByRecordId?: unknown;
        }
      ) => {
        expect(command.trustedCreatedActorsByRecordId).toBeUndefined();
        for await (const record of command.records) captured.push(record);
        return {
          isErr: () => false,
          value: (async function* () {
            yield { id: 'done', restoredCount: captured.length };
          })(),
        };
      }
    );
    await service.importTableDataEntryV2(
      csv,
      { name: 'Imported' },
      'bseImport',
      `tbl${'t'.repeat(16)}`,
      {},
      { execute },
      {},
      {},
      {},
      {}
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(captured).toHaveLength(2);
    expect(captured.map((record) => record.fields)).toEqual([
      { fldFiles: [{ id: 'att2', token: 'ok', path: 'table/ok' }] },
      { fldFiles: null },
    ]);
    for (const record of captured) {
      expect(record.extraColumnValues).toBeUndefined();
      expect(record).not.toHaveProperty('createdByActorId');
    }
  });

  it('preserves empty [] on required multi-user fields without relaxing notNull or adding warnings', () => {
    const service = Object.create(BaseImportV2Service.prototype) as {
      parseImportedUserReferences: (
        rawValue: unknown,
        isMultiple: boolean
      ) => ReadonlyArray<{ id: string; email?: string }> | null;
      authorizeImportedUserCell: (
        references: ReadonlyArray<{ id: string; email?: string }> | null,
        field: { id: string; isMultipleCellValue: boolean; notNull: boolean },
        scopedUsersById: ReadonlyMap<string, unknown>,
        pairedUsersById: ReadonlyMap<string, unknown>,
        warnings: { skippedUserCells: number; relaxedRequiredUserFields: number },
        affectedRequiredFields: Set<string>
      ) => string | null;
    };

    const references = service.parseImportedUserReferences('[]', true);
    expect(references).toEqual([]);

    const warnings = { skippedUserCells: 0, relaxedRequiredUserFields: 0 };
    const affectedRequiredFields = new Set<string>();
    const authorized = service.authorizeImportedUserCell(
      references,
      { id: `fld${'u'.repeat(16)}`, isMultipleCellValue: true, notNull: true },
      new Map(),
      new Map(),
      warnings,
      affectedRequiredFields
    );

    expect(authorized).toBe('[]');
    expect(warnings.skippedUserCells).toBe(0);
    expect(affectedRequiredFields.size).toBe(0);
  });
});

describe('dottea entry cleanup', () => {
  const buildZip = async (entries: Array<[string, string]>): Promise<Buffer> => {
    const archive = archiver('zip', { zlib: { level: 0 } });
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    const { promise: finished, resolve, reject } = Promise.withResolvers<void>();
    archive.on('end', resolve);
    archive.on('error', reject);
    for (const [name, content] of entries) {
      archive.append(content, { name });
    }
    await archive.finalize();
    await finished;
    return Buffer.concat(chunks);
  };

  // Each row carries ~50 bytes so a CSV passes the 64 KB stream buffer well
  // before EOF; a consumer that stops early then leaves real back-pressure.
  const buildCsv = (prefix: string, rows: number): string => {
    const lines = ['__id,payload'];
    for (let index = 0; index < rows; index += 1) {
      lines.push(`${prefix}${index},${'x'.repeat(48)}`);
    }
    return lines.join('\n');
  };

  const withDeadline = async <T>(work: Promise<T>, ms: number): Promise<T> => {
    const { promise: timedOut, reject: rejectTimeout } = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => rejectTimeout(new Error(`dottea stream did not settle in ${ms}ms`)),
      ms
    );
    try {
      return await Promise.race([work, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };

  const createEntryService = (zip: Buffer): IDotTeaEntryService => {
    const service = Object.create(BaseImportV2Service.prototype) as IDotTeaEntryService;
    service.storageAdapter = {
      downloadFile: vi.fn().mockImplementation(async () => Readable.from([zip])),
    };
    return service;
  };

  const recordConfig = {
    dbTableName: 'tbl_fixture',
    columnNames: new Set(['__id']),
    fieldsByDbFieldName: new Map<string, unknown>(),
  };

  it('settles and visits later entries when a consumer abandons one before EOF', async () => {
    const zip = await buildZip([
      ['tables/first.csv', buildCsv('recFirst', 1500)],
      ['tables/second.csv', buildCsv('recSecond', 1500)],
    ]);
    const service = createEntryService(zip);
    const visited: string[] = [];

    await withDeadline(
      service.forEachDotTeaEntry(
        'fixture.tea',
        (entryPath) => entryPath.startsWith('tables/'),
        (entry) => {
          visited.push(entry.path);
          return Promise.resolve();
        }
      ),
      4000
    );

    expect(visited).toEqual(['tables/first.csv', 'tables/second.csv']);
  });

  it('truncates at the shared row budget and still reads later entries', async () => {
    const zip = await buildZip([
      ['tables/first.csv', buildCsv('recFirst', 1500)],
      ['tables/second.csv', buildCsv('recSecond', 1500)],
    ]);
    const service = createEntryService(zip);
    const rowBudget = { remaining: 3, truncatedTables: [] as string[] };
    const visited: string[] = [];
    const yielded: string[] = [];

    await withDeadline(
      service.forEachDotTeaEntry(
        'fixture.tea',
        (entryPath) => entryPath.startsWith('tables/'),
        async (entry) => {
          visited.push(entry.path);
          const source = service.applyRowBudget(
            service.createTableRestoreRecordStream(entry, recordConfig, {}),
            rowBudget,
            entry.path
          );
          for await (const record of source) {
            yielded.push(record.recordId);
          }
        }
      ),
      4000
    );

    expect(visited).toEqual(['tables/first.csv', 'tables/second.csv']);
    expect(yielded).toHaveLength(3);
    expect(rowBudget.truncatedTables).toEqual(['tables/first.csv', 'tables/second.csv']);
  });

  it('reads every row and reports no truncation without a row budget', async () => {
    const zip = await buildZip([
      ['tables/first.csv', buildCsv('recFirst', 3)],
      ['tables/second.csv', buildCsv('recSecond', 4)],
    ]);
    const service = createEntryService(zip);
    const yielded: string[] = [];

    await withDeadline(
      service.forEachDotTeaEntry(
        'fixture.tea',
        (entryPath) => entryPath.startsWith('tables/'),
        async (entry) => {
          const source = service.applyRowBudget(
            service.createTableRestoreRecordStream(entry, recordConfig, {}),
            undefined,
            entry.path
          );
          for await (const record of source) {
            yielded.push(record.recordId);
          }
        }
      ),
      4000
    );

    expect(yielded).toHaveLength(7);
  });
});
