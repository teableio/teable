import { describe, expect, it, vi } from 'vitest';
import { findUntransferableTableIds } from './base-transfer-tables';

const table = (id: string, provisionState: string, dbTableName: string | null = `bse1.${id}`) => ({
  id,
  provisionState,
  dbTableName,
});

const noLiveOwner = () => vi.fn(async (_tableIds: string[]) => new Set<string>());
const noStorage = () => vi.fn(async (_quotedNames: string[]) => new Set<string>());

describe('findUntransferableTableIds', () => {
  it('carries ready tables without any lookup', async () => {
    const findLiveOwnedTables = noLiveOwner();
    const findExistingTables = noStorage();

    const result = await findUntransferableTableIds(
      [table('tblReady', 'ready')],
      findLiveOwnedTables,
      findExistingTables
    );

    expect(result.size).toBe(0);
    expect(findLiveOwnedTables).not.toHaveBeenCalled();
    expect(findExistingTables).not.toHaveBeenCalled();
  });

  it('leaves out pending, error and deleting tables that nothing owns and that have no storage', async () => {
    const findLiveOwnedTables = noLiveOwner();
    const findExistingTables = noStorage();

    const result = await findUntransferableTableIds(
      [
        table('tblPending', 'pending'),
        table('tblError', 'error'),
        table('tblDeleting', 'deleting'),
      ],
      findLiveOwnedTables,
      findExistingTables
    );

    expect([...result]).toEqual(['tblPending', 'tblError', 'tblDeleting']);
    expect(findLiveOwnedTables).toHaveBeenCalledWith(['tblPending', 'tblError', 'tblDeleting']);
    expect(findExistingTables).toHaveBeenCalledWith([
      '"bse1"."tblPending"',
      '"bse1"."tblError"',
      '"bse1"."tblDeleting"',
    ]);
  });

  it('keeps a table an operation still owns without probing its storage', async () => {
    const findLiveOwnedTables = vi.fn(async () => new Set(['tblImporting', 'tblDeleting']));
    const findExistingTables = noStorage();

    const result = await findUntransferableTableIds(
      [
        table('tblImporting', 'pending'),
        table('tblDeleting', 'deleting'),
        table('tblAbandoned', 'pending'),
      ],
      findLiveOwnedTables,
      findExistingTables
    );

    expect([...result]).toEqual(['tblAbandoned']);
    expect(findExistingTables).toHaveBeenCalledWith(['"bse1"."tblAbandoned"']);
  });

  it('keeps pending, error and deleting tables that still have storage', async () => {
    const findExistingTables = vi.fn(
      async () =>
        new Set(['"bse1"."tblPendingRows"', '"bse1"."tblErrorRows"', '"bse1"."tblDeletingRows"'])
    );

    const result = await findUntransferableTableIds(
      [
        table('tblPendingRows', 'pending'),
        table('tblErrorRows', 'error'),
        table('tblDeletingRows', 'deleting'),
      ],
      noLiveOwner(),
      findExistingTables
    );

    expect(result.size).toBe(0);
  });

  it('quotes both name parts so mixed case and quotes resolve exactly', async () => {
    const findExistingTables = noStorage();

    await findUntransferableTableIds(
      [table('tblQuoted', 'pending', 'bseMixed.Weird"Name')],
      noLiveOwner(),
      findExistingTables
    );

    expect(findExistingTables).toHaveBeenCalledWith(['"bseMixed"."Weird""Name"']);
  });

  it('keeps a table whose storage name cannot be probed', async () => {
    const findLiveOwnedTables = noLiveOwner();
    const findExistingTables = noStorage();

    const result = await findUntransferableTableIds(
      [table('tblNoName', 'pending', null), table('tblBadName', 'error', 'a.b.c')],
      findLiveOwnedTables,
      findExistingTables
    );

    expect(result.size).toBe(0);
    expect(findLiveOwnedTables).not.toHaveBeenCalled();
    expect(findExistingTables).not.toHaveBeenCalled();
  });

  it('fails instead of guessing when a lookup fails', async () => {
    await expect(
      findUntransferableTableIds(
        [table('tblPending', 'pending')],
        vi.fn(async () => {
          throw new Error('meta database unavailable');
        }),
        noStorage()
      )
    ).rejects.toThrow('meta database unavailable');

    await expect(
      findUntransferableTableIds([table('tblPending', 'pending')], noLiveOwner(), async () => {
        throw new Error('data database unavailable');
      })
    ).rejects.toThrow('data database unavailable');
  });
});
