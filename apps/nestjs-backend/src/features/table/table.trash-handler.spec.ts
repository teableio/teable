import { describe, expect, it, vi } from 'vitest';
import { TableTrashHandler } from './table.trash-handler';

describe('TableTrashHandler', () => {
  const createHandler = () => {
    const tableOpenApiV2Service = {
      restoreTable: vi.fn().mockResolvedValue(undefined),
      permanentDeleteTables: vi.fn().mockResolvedValue(undefined),
    };
    const handler = new TableTrashHandler({} as never, tableOpenApiV2Service as never);
    return { handler, tableOpenApiV2Service };
  };

  it('always owns its restore transaction for v2 restores', () => {
    const { handler } = createHandler();

    expect(handler.ownsRestoreTransaction()).toBe(true);
  });

  it('restores a trashed table through TableOpenApiV2Service', async () => {
    const { handler, tableOpenApiV2Service } = createHandler();

    await handler.restore('bse1', 'tbl1');

    expect(tableOpenApiV2Service.restoreTable).toHaveBeenCalledWith('bse1', 'tbl1');
  });

  it('purges trashed tables through TableOpenApiV2Service and skips empty lists', async () => {
    const { handler, tableOpenApiV2Service } = createHandler();

    await handler.purge('bse1', []);
    expect(tableOpenApiV2Service.permanentDeleteTables).not.toHaveBeenCalled();

    await handler.purge('bse1', ['tbl1', 'tbl2']);
    expect(tableOpenApiV2Service.permanentDeleteTables).toHaveBeenCalledWith('bse1', [
      'tbl1',
      'tbl2',
    ]);
  });
});
