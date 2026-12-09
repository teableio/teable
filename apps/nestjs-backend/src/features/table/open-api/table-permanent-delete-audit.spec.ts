/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TableOpenApiV2Service } from './table-open-api-v2.service';

describe('permanent table delete audit', () => {
  const audit = {
    emitAtomic: vi.fn(async () => undefined),
    withOperation: vi.fn(async (_input: unknown, fn: () => Promise<unknown>) => fn()),
  };
  const prismaService = {
    tableMeta: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('v2', () => {
    const createService = () => {
      return new TableOpenApiV2Service(
        {} as never,
        {} as never,
        prismaService as never,
        {} as never,
        {} as never,
        {} as never,
        audit as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );
    };

    it('writes table.permanent-delete after a permanent delete', async () => {
      prismaService.tableMeta.findUnique.mockResolvedValueOnce({ name: 'Orders' });
      const service = createService();
      const execute = vi.spyOn(service as any, 'executeDeleteTable').mockResolvedValue(undefined);

      await service.deleteTable('bse1', 'tbl1', 'permanent');

      expect(execute).toHaveBeenCalledWith('bse1', 'tbl1', 'permanent');
      expect(audit.withOperation).toHaveBeenCalledWith(
        { rootAction: 'table.permanent-delete', resourceId: 'bse1' },
        expect.any(Function)
      );
      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'table.permanent-delete',
        resourceId: 'tbl1',
        params: { baseId: 'bse1', tableId: 'tbl1', name: 'Orders' },
      });
    });

    it('leaves a soft delete to its table.delete row', async () => {
      const service = createService();
      vi.spyOn(service as any, 'executeDeleteTable').mockResolvedValue(undefined);

      await service.deleteTable('bse1', 'tbl1');

      expect(audit.withOperation).not.toHaveBeenCalled();
      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });

    it('writes nothing when the permanent delete fails', async () => {
      prismaService.tableMeta.findUnique.mockResolvedValueOnce({ name: 'Orders' });
      const service = createService();
      vi.spyOn(service as any, 'executeDeleteTable').mockRejectedValue(new Error('drop failed'));

      await expect(service.deleteTable('bse1', 'tbl1', 'permanent')).rejects.toThrow('drop failed');
      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });
  });
});
