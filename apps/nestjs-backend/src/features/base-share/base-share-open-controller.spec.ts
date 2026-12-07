import { BaseDuplicateMode } from '@teable/openapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Events } from '../../event-emitter/events';
import {
  ALWAYS_USE_V2_KEY,
  USE_V2_FEATURE_KEY,
} from '../canary/decorators/use-v2-feature.decorator';
import { BaseShareOpenController } from './base-share-open.controller';

describe('BaseShareOpenController', () => {
  const prismaService = {
    base: { findFirst: vi.fn() },
    baseNode: { findMany: vi.fn() },
  };
  const baseDuplicateV2Service = { duplicateBase: vi.fn() };
  const permissionService = { validPermissions: vi.fn() };
  const cls = {
    get: vi.fn((key: string) => (key === 'useV2' ? false : undefined)),
    set: vi.fn(),
    isActive: vi.fn().mockReturnValue(true),
    run: vi.fn((fn: () => unknown) => fn()),
  };
  const audit = {
    emitAtomic: vi.fn().mockResolvedValue(undefined),
    withOperation: vi.fn(async (_input: unknown, fn: () => Promise<unknown>) => fn()),
  };
  const eventEmitterService = { emit: vi.fn() };

  const createController = () =>
    new BaseShareOpenController(
      {} as never,
      prismaService as never,
      baseDuplicateV2Service as never,
      permissionService as never,
      cls as never,
      audit as never,
      eventEmitterService as never
    );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('marks copyBaseShare as v2-only for V2FeatureGuard', () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      BaseShareOpenController.prototype,
      'copyBaseShare'
    );
    expect(Reflect.getMetadata(USE_V2_FEATURE_KEY, descriptor?.value)).toBe('duplicateBase');
    expect(Reflect.getMetadata(ALWAYS_USE_V2_KEY, descriptor?.value)).toBe(true);
  });

  it('routes whole-base share copy through BaseDuplicateV2Service with allowCrossBase=false', async () => {
    prismaService.baseNode.findMany.mockResolvedValue([{ id: 'nodRoot1' }, { id: 'nodRoot2' }]);
    baseDuplicateV2Service.duplicateBase.mockResolvedValue({
      base: { id: 'bseCopy', name: 'Copied Base', spaceId: 'spcDest' },
    });

    const result = await createController().copyBaseShare(
      {
        baseShareInfo: {
          shareId: 'shr1',
          baseId: 'bseSrc',
          nodeId: null,
          allowSave: true,
          allowCopy: true,
          allowEdit: false,
        },
      } as never,
      { spaceId: 'spcDest', name: 'Copied Base', withRecords: true }
    );

    expect(baseDuplicateV2Service.duplicateBase).toHaveBeenCalledWith(
      {
        fromBaseId: 'bseSrc',
        spaceId: 'spcDest',
        name: 'Copied Base',
        withRecords: true,
        nodes: ['nodRoot1', 'nodRoot2'],
        baseId: undefined,
      },
      false,
      BaseDuplicateMode.CopyShareBase
    );
    expect(audit.emitAtomic).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'base.create', resourceId: 'bseCopy' })
    );
    expect(eventEmitterService.emit).toHaveBeenCalledWith(Events.BASE_SHARE_COPY_COMPLETE, {
      baseId: 'bseCopy',
      fromBaseId: 'bseSrc',
      shareId: 'shr1',
    });
    expect(result).toEqual({ id: 'bseCopy', name: 'Copied Base', spaceId: 'spcDest' });
  });

  it('rejects copyBaseShare before calling BaseDuplicateV2Service when allowSave is false', async () => {
    await expect(
      createController().copyBaseShare(
        {
          baseShareInfo: {
            shareId: 'shr1',
            baseId: 'bseSrc',
            nodeId: 'nodTable',
            allowSave: false,
            allowCopy: false,
            allowEdit: false,
          },
        } as never,
        { spaceId: 'spcDest', withRecords: true }
      )
    ).rejects.toThrow('This share does not allow copying');

    expect(baseDuplicateV2Service.duplicateBase).not.toHaveBeenCalled();
  });

  it('validates target base permissions and skips base.create audit when copying into an existing base', async () => {
    prismaService.base.findFirst.mockResolvedValue({ spaceId: 'spcDest' });
    baseDuplicateV2Service.duplicateBase.mockResolvedValue({
      base: { id: 'bseTarget', name: 'Existing Base', spaceId: 'spcDest' },
    });

    await createController().copyBaseShare(
      {
        baseShareInfo: {
          shareId: 'shr1',
          baseId: 'bseSrc',
          nodeId: 'nodTable',
          allowSave: true,
          allowCopy: true,
          allowEdit: false,
        },
      } as never,
      { spaceId: 'spcDest', baseId: 'bseTarget', withRecords: false }
    );

    expect(permissionService.validPermissions).toHaveBeenCalledWith('bseTarget', ['base|update']);
    expect(baseDuplicateV2Service.duplicateBase).toHaveBeenCalledWith(
      {
        fromBaseId: 'bseSrc',
        spaceId: 'spcDest',
        name: undefined,
        withRecords: false,
        nodes: ['nodTable'],
        baseId: 'bseTarget',
      },
      false,
      BaseDuplicateMode.CopyShareBase
    );
    expect(audit.emitAtomic).not.toHaveBeenCalled();
  });
});
