import { EventEmitter } from 'node:events';
import { Events } from '../../event-emitter/events';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import {
  ALWAYS_USE_V2_KEY,
  USE_V2_FEATURE_KEY,
} from '../canary/decorators/use-v2-feature.decorator';
import { BaseController } from './base.controller';

describe('BaseController', () => {
  it('routes duplicateBase and duplicateBaseStream unconditionally through v2', async () => {
    for (const method of ['duplicateBase', 'duplicateBaseStream'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(BaseController.prototype, method);
      expect(Reflect.getMetadata(USE_V2_FEATURE_KEY, descriptor?.value)).toBe('duplicateBase');
      expect(Reflect.getMetadata(ALWAYS_USE_V2_KEY, descriptor?.value)).toBe(true);
    }

    const duplicated = { id: 'bseCopy', name: 'Copy', spaceId: 'spc1' };
    const baseService = {
      duplicateBaseV2: vi.fn().mockResolvedValue(duplicated),
      duplicateBaseV2WithProgress: vi.fn().mockResolvedValue({ base: duplicated }),
    };
    const cls = { get: vi.fn().mockReturnValue(false) };
    const controller = new BaseController(
      baseService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      cls as never,
      {} as never
    );
    const ro = { fromBaseId: 'bseSrc', spaceId: 'spc1', withRecords: true };

    await expect(controller.duplicateBase(ro)).resolves.toEqual(duplicated);
    expect(baseService.duplicateBaseV2).toHaveBeenCalledWith(ro);

    const res = Object.assign(new EventEmitter(), {
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      writableEnded: false,
      destroyed: false,
    });
    await controller.duplicateBaseStream(ro, res as never);
    expect(baseService.duplicateBaseV2WithProgress).toHaveBeenCalledWith(ro, expect.any(Function));
    expect(res.write).toHaveBeenCalledWith(
      `data: ${JSON.stringify({ type: 'done', data: duplicated })}\n\n`
    );
    expect(res.end).toHaveBeenCalledOnce();
  });

  // The file holds every table and the settings of the project, share settings included.
  it.each(['exportBase', 'exportBaseStream'] as const)(
    'lets only a project manager %s',
    (method) => {
      expect(Reflect.getMetadata(PERMISSIONS_KEY, BaseController.prototype[method])).toEqual([
        'base|update',
      ]);
    }
  );

  it('requires full project scope before starting an export', async () => {
    const baseService = { getBaseById: vi.fn() };
    const cls = { get: vi.fn().mockReturnValue({ baseId: 'bseFixture', nodeId: 'bnoFixture' }) };
    const controller = new BaseController(
      baseService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      cls as never,
      {} as never
    );
    const response = { setHeader: vi.fn() };

    await expect(controller.exportBase('bseFixture', undefined, response as never)).rejects.toThrow(
      'Project export requires access to the entire project'
    );
    await expect(
      controller.exportBaseStream('bseFixture', undefined, response as never)
    ).rejects.toThrow('Project export requires access to the entire project');
    expect(baseService.getBaseById).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  });

  describe('permanentDeleteBase', () => {
    const setup = () => {
      const baseService = {
        mustTrashBeforePermanentDelete: vi.fn().mockResolvedValue(true),
        permanentDeleteBase: vi.fn(),
      };
      const eventEmitterService = { emitAsync: vi.fn() };
      const cls = { get: vi.fn().mockReturnValue({ id: 'usr1' }) };
      const controller = Object.assign(Object.create(BaseController.prototype), {
        baseService,
        eventEmitterService,
        cls,
      }) as BaseController;
      const deleteBase = vi.spyOn(controller, 'deleteBase').mockResolvedValue(undefined as never);
      return { controller, baseService, eventEmitterService, deleteBase };
    };

    it('purges a project that another delete moved to the trash first', async () => {
      const { controller, baseService, deleteBase } = setup();
      deleteBase.mockRejectedValue(new Error('Base not found'));
      baseService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(controller.permanentDeleteBase('bse1')).resolves.toEqual({
        baseId: 'bse1',
        permanent: true,
      });
      expect(baseService.permanentDeleteBase).toHaveBeenCalledWith('bse1', false, {
        requireTrashed: true,
      });
    });

    it.each([
      ['the project is still in use', async () => true],
      [
        'the re-check fails too',
        async () => {
          throw new Error('Connection lost');
        },
      ],
    ])('stops with the error of its own delete when %s', async (_case, recheck) => {
      const { controller, baseService, deleteBase } = setup();
      const failure = new Error('Base not found');
      deleteBase.mockRejectedValue(failure);
      baseService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(recheck);

      await expect(controller.permanentDeleteBase('bse1')).rejects.toBe(failure);
      expect(baseService.permanentDeleteBase).not.toHaveBeenCalled();
    });

    it('leaves the project in the trash with the delete route event when the purge fails', async () => {
      const { controller, baseService, eventEmitterService } = setup();
      const failure = new Error('busy');
      baseService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      baseService.permanentDeleteBase.mockRejectedValue(failure);

      await expect(controller.permanentDeleteBase('bse1')).rejects.toBe(failure);
      expect(eventEmitterService.emitAsync).toHaveBeenCalledOnce();
      const [name, event] = eventEmitterService.emitAsync.mock.calls[0];
      expect(name).toBe(Events.BASE_DELETE);
      expect(event.payload).toEqual({ baseId: 'bse1', permanent: undefined });
    });

    it('sends no event when the project was restored before the purge failed', async () => {
      const { controller, baseService, eventEmitterService } = setup();
      baseService.permanentDeleteBase.mockRejectedValue(new Error('busy'));

      await expect(controller.permanentDeleteBase('bse1')).rejects.toThrow('busy');
      expect(eventEmitterService.emitAsync).not.toHaveBeenCalled();
    });

    it('sends no event when it cannot tell whether the project was restored', async () => {
      const { controller, baseService, eventEmitterService } = setup();
      const failure = new Error('not in the trash');
      baseService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('Connection lost'));
      baseService.permanentDeleteBase.mockRejectedValue(failure);

      await expect(controller.permanentDeleteBase('bse1')).rejects.toBe(failure);
      expect(eventEmitterService.emitAsync).not.toHaveBeenCalled();
    });

    it('sends no event of its own when another delete trashed the project and the purge fails', async () => {
      const { controller, baseService, deleteBase, eventEmitterService } = setup();
      deleteBase.mockRejectedValue(new Error('Base not found'));
      baseService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      baseService.permanentDeleteBase.mockRejectedValue(new Error('busy'));

      await expect(controller.permanentDeleteBase('bse1')).rejects.toThrow('busy');
      expect(eventEmitterService.emitAsync).not.toHaveBeenCalled();
    });
  });

  // T8066: MCP/CLI page this list instead of pulling every accessible base.
  describe('getAllBase', () => {
    const bases = ['bse1', 'bse2', 'bse3', 'bse4', 'bse5'].map((id) => ({ id, spaceId: 'spc1' }));

    const createListController = () => {
      const baseService = { getAllBaseList: vi.fn().mockResolvedValue(bases) };
      const basePersonalOrderService = {
        sortForUser: vi.fn().mockImplementation(async (rows: typeof bases) => [...rows].reverse()),
      };
      const controller = new BaseController(
        baseService as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        basePersonalOrderService as never
      );
      return { controller, baseService };
    };

    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

    it('hands the filters and the page to the query for the shared order', async () => {
      const { controller, baseService } = createListController();
      baseService.getAllBaseList.mockResolvedValue(bases.slice(1, 3));

      const page = await controller.getAllBase({ spaceId: 'spc1', search: 'x', skip: 1, take: 2 });

      expect(baseService.getAllBaseList).toHaveBeenCalledWith({
        spaceId: 'spc1',
        search: 'x',
        skip: 1,
        take: 2,
      });
      expect(ids(page)).toEqual(['bse2', 'bse3']);
    });

    it('returns every base when no page is asked for', async () => {
      const { controller } = createListController();
      expect(ids(await controller.getAllBase({}))).toEqual(ids(bases));
    });

    it('pages after the personal order is applied', async () => {
      const { controller, baseService } = createListController();
      const page = await controller.getAllBase({ orderBy: 'personal', skip: 0, take: 2 });
      expect(baseService.getAllBaseList).toHaveBeenCalledWith({
        spaceId: undefined,
        search: undefined,
      });
      expect(ids(page)).toEqual(['bse5', 'bse4']);
    });
  });

  describe('importBase and importBaseStream', () => {
    it('marks importBase and importBaseStream as always-v2 features', () => {
      for (const method of ['importBase', 'importBaseStream'] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(BaseController.prototype, method);
        expect(Reflect.getMetadata(USE_V2_FEATURE_KEY, descriptor?.value)).toBe('importBase');
        expect(Reflect.getMetadata(ALWAYS_USE_V2_KEY, descriptor?.value)).toBe(true);
      }
    });

    it('routes importBase unconditionally to BaseImportV2Service even when useV2 is false', async () => {
      const importResult = { base: { id: 'bseImported' } };
      const baseImportV2Service = { importBaseV2: vi.fn().mockResolvedValue(importResult) };
      const cls = { get: vi.fn().mockReturnValue(false) };
      const controller = new BaseController(
        {} as never,
        {} as never,
        baseImportV2Service as never,
        {} as never,
        {} as never,
        {} as never,
        cls as never,
        {} as never
      );
      const importBaseRo = { spaceId: 'spc1', notify: { path: 'import.tea' } } as never;

      await expect(controller.importBase(importBaseRo)).resolves.toEqual(importResult);
      expect(baseImportV2Service.importBaseV2).toHaveBeenCalledWith(importBaseRo);
    });

    it('routes importBaseStream unconditionally to BaseImportV2Service even when useV2 is false', async () => {
      const importResult = { base: { id: 'bseStreamImported' } };
      const baseImportV2Service = {
        importBaseV2: vi.fn().mockImplementation(async (_ro, onProgress) => {
          onProgress?.('importing_v2');
          return importResult;
        }),
      };
      const cls = { get: vi.fn().mockReturnValue(false) };
      const controller = new BaseController(
        {} as never,
        {} as never,
        baseImportV2Service as never,
        {} as never,
        {} as never,
        {} as never,
        cls as never,
        {} as never
      );
      const res = {
        setHeader: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn(),
        end: vi.fn(),
        on: vi.fn(),
        writableEnded: false,
        destroyed: false,
      };
      const importBaseRo = { spaceId: 'spc1', notify: { path: 'import.tea' } } as never;

      await controller.importBaseStream(importBaseRo, res as never);

      expect(baseImportV2Service.importBaseV2).toHaveBeenCalledWith(
        importBaseRo,
        expect.any(Function)
      );
      const payloads = res.write.mock.calls.map(([chunk]) =>
        JSON.parse(
          String(chunk)
            .replace(/^data:\s*/, '')
            .trim()
        )
      );
      expect(payloads).toEqual([
        { type: 'progress', phase: 'importing_v2' },
        { type: 'done', data: importResult },
      ]);
      expect(res.end).toHaveBeenCalledTimes(1);
    });
  });
});
