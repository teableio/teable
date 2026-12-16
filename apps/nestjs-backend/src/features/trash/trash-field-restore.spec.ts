import { HttpErrorCode } from '@teable/core';
import { TableTrashType } from '@teable/openapi';
import { RestoreFieldStreamCommand } from '@teable/v2-core';
import { ok } from 'neverthrow';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomHttpException } from '../../custom.exception';
import { CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN } from '../record/cross-base-link-access.service';
import { SYMMETRIC_FIELD_PERMISSION_FORBIDDEN } from '../record/symmetric-field-permission.field-operation.plugin';
import { TrashService } from './trash.service';

describe('TrashService field trash restoration (v2)', () => {
  const tableId = `tbl${'a'.repeat(16)}`;
  const trashId = `opr${'b'.repeat(16)}`;
  const snapshotJson = JSON.stringify({
    fields: [
      {
        id: `fld${'c'.repeat(16)}`,
        name: 'Amount',
        type: 'number',
        columnMeta: { [`viw${'d'.repeat(16)}`]: { order: 1, hidden: true, width: 200 } },
      },
    ],
    records: [{ id: `rec${'e'.repeat(16)}`, fields: { [`fld${'c'.repeat(16)}`]: 123 } }],
  });

  const audit = {
    emitAtomic: vi.fn(async () => undefined),
  };
  const execute = vi.fn();
  const permissionService = {
    validPermissions: vi.fn(async () => undefined),
  };
  const migrationGuard = {
    assertTableWritable: vi.fn(async () => undefined),
  };
  const tableTrashRow = {
    tableId,
    resourceType: TableTrashType.Field,
    snapshot: snapshotJson,
    createdTime: new Date('2026-01-01T00:00:00Z'),
  };
  const dataPrisma = {
    tableTrash: {
      findUniqueOrThrow: vi.fn(async () => tableTrashRow),
      findUnique: vi.fn(async () => ({ snapshot: snapshotJson })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const prismaService = {
    trash: {
      findUnique: vi.fn(async () => null),
    },
    txClient: vi.fn(() => ({
      tableMeta: {
        findFirst: vi.fn(async () => ({ base: { spaceId: 'spc1', v2Enabled: false } })),
      },
    })),
  };
  const canaryService = {
    shouldUseV2ForBaseWithReason: vi.fn(async () => ({ useV2: false, reason: 'disabled' })),
  };

  const createService = () => {
    const service = Object.create(TrashService.prototype) as TrashService & {
      audit: typeof audit;
    };
    Object.assign(service, {
      audit,
      cls: { get: vi.fn(() => undefined) },
      prismaService,
      permissionService,
      canaryService,
      spaceDataDbMigrationGuard: migrationGuard,
      dataDbClientManager: {
        dataPrismaForTable: vi.fn(async () => dataPrisma),
      },
      v2ContainerService: {
        getContainerForTable: vi.fn(async () => ({
          resolve: () => ({ execute }),
        })),
      },
      v2ExecutionContextFactory: {
        createContext: vi.fn(async () => ({ actorId: 'usr1' })),
      },
    });
    return service;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dataPrisma.tableTrash.findUniqueOrThrow.mockResolvedValue(tableTrashRow);
    dataPrisma.tableTrash.findUnique.mockResolvedValue({ snapshot: snapshotJson });
    canaryService.shouldUseV2ForBaseWithReason.mockResolvedValue({
      useV2: false,
      reason: 'disabled',
    });
  });

  it('restores field trash through RestoreFieldStreamCommand on non-canary bases and emits audit', async () => {
    execute.mockResolvedValue(
      ok(
        (async function* () {
          yield {
            id: 'progress',
            phase: 'restoring',
            batchIndex: 0,
            totalCount: 1,
            processedCount: 1,
            updatedCount: 1,
          };
          yield { id: 'done', totalCount: 1, updatedCount: 1 };
        })()
      )
    );

    await createService().restoreTableResource(trashId, tableId);

    expect(execute).toHaveBeenCalledOnce();
    const [, command] = execute.mock.calls[0]!;
    expect(command).toBeInstanceOf(RestoreFieldStreamCommand);
    expect(command.tableId.toString()).toBe(tableId);
    expect(command.trashId).toBe(trashId);
    expect(dataPrisma.tableTrash.deleteMany).not.toHaveBeenCalled();
    expect(audit.emitAtomic).toHaveBeenCalledWith({
      action: 'table.field.restore',
      resourceId: tableId,
      params: { tableId, trashId },
    });
  });

  it.each([
    ['restore_field_stream.trash_not_found', HttpErrorCode.NOT_FOUND],
    ['conflict', HttpErrorCode.CONFLICT],
    ['schema_coordination.busy', HttpErrorCode.CONFLICT],
    ['conflict.restore_field_stream.trash_generation_changed', HttpErrorCode.CONFLICT],
    ['restore_field_stream.invalid_field_create_input', HttpErrorCode.VALIDATION_ERROR],
    ['validation.field.required_existing_values', HttpErrorCode.VALIDATION_ERROR],
    ['validation.field.unique_existing_values', HttpErrorCode.VALIDATION_ERROR],
    ['cross_base_link.cross_space_target_forbidden', HttpErrorCode.VALIDATION_ERROR],
    [CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN, HttpErrorCode.RESTRICTED_RESOURCE],
    [SYMMETRIC_FIELD_PERMISSION_FORBIDDEN, HttpErrorCode.RESTRICTED_RESOURCE],
    ['authority_matrix.field_operation_forbidden', HttpErrorCode.RESTRICTED_RESOURCE],
    ['unknown.error', HttpErrorCode.INTERNAL_SERVER_ERROR],
  ])('maps stream error code %s to %s without emitting audit', async (code, expectedCode) => {
    execute.mockResolvedValue(
      ok(
        (async function* () {
          yield {
            id: 'error',
            phase: 'preparing',
            batchIndex: -1,
            totalCount: 0,
            processedCount: 0,
            updatedCount: 0,
            message: `failed: ${code}`,
            code,
          };
        })()
      )
    );

    const err = await createService()
      .restoreTableResource(trashId, tableId)
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(CustomHttpException);
    expect((err as CustomHttpException).code).toBe(expectedCode);
    expect(audit.emitAtomic).not.toHaveBeenCalled();
  });
});
