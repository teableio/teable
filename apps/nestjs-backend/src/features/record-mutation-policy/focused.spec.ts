import { SUPPORTEDTYPE } from '@teable/openapi';
import { describe, expect, it, vi } from 'vitest';
import { BaseImportCsvQueueProcessor } from '../base/base-import-processor/base-import-csv.processor';
import { ImportTableCsvQueueProcessor } from '../import/open-api/import-csv.processor';
import { ImportOpenApiService } from '../import/open-api/import-open-api.service';
import { RecordMutationPolicyService } from './record-mutation-policy.service';

const denied = new Error('Table rows are managed by a host policy');
const protectedTableId = 'tblProtected';

const protectedPolicy = () => {
  const policy = new RecordMutationPolicyService();
  policy.register('managed-rows', async ({ tableId, operation }) => {
    if (tableId === protectedTableId && operation !== 'update') throw denied;
  });
  return policy;
};

const table = { id: protectedTableId, dbTableName: 'base.records' };
const records = [{ fields: { fldName: 'Name-only row' } }];

describe('Record mutation policies through legacy consumers', () => {
  it('isolates registry instances and rejects conflicting registration without replacing a policy', async () => {
    const policy = new RecordMutationPolicyService();
    const deny = async () => {
      throw denied;
    };
    policy.register('owned', deny);
    policy.register('owned', deny);
    expect(() => policy.register('owned', async () => undefined)).toThrow('already registered');
    const context = {
      tableId: protectedTableId,
      operation: 'create' as const,
      payload: { records },
    };
    await expect(policy.assertAllowed(context)).rejects.toBe(denied);
    await expect(new RecordMutationPolicyService().assertAllowed(context)).resolves.toBeUndefined();
  });

  it('denies CSV append before queue admission and denies an already queued worker job', async () => {
    const service = Object.create(ImportOpenApiService.prototype) as ImportOpenApiService;
    const queue = { getJobCountByTypes: vi.fn(), add: vi.fn() };
    Object.assign(service, {
      recordMutationPolicy: protectedPolicy(),
      importTableCsvChunkQueueProcessor: { queue },
    });
    const ro = {
      attachmentUrl: 'https://example.test/rows.csv',
      fileType: SUPPORTEDTYPE.CSV,
      insertConfig: { sourceColumnMap: {}, sourceWorkSheetKey: 'sheet', excludeFirstRow: false },
    };
    await expect(service.inplaceImportTable('bse', table.id, ro)).rejects.toBe(denied);
    expect(queue.getJobCountByTypes).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    const worker = Object.create(
      ImportTableCsvQueueProcessor.prototype
    ) as ImportTableCsvQueueProcessor;
    const createImportPresence = vi.fn();
    Object.assign(worker, {
      cls: { run: (work: () => Promise<unknown>) => work(), set: vi.fn() },
      recordMutationPolicy: protectedPolicy(),
      createImportPresence,
    });
    await expect(worker.process({ data: { table, ro } } as never)).rejects.toBe(denied);
    expect(createImportPresence).not.toHaveBeenCalled();
  });

  it('denies raw base-import chunks before FK/schema alterations or inserts', async () => {
    const withTableWrite = vi.fn();
    const processor = Object.create(BaseImportCsvQueueProcessor.prototype) as {
      handleChunk: (records: object[], config: object, excluded: string[]) => Promise<unknown>;
    };
    Object.assign(processor, {
      recordMutationPolicy: protectedPolicy(),
      recordActorStorageService: { withTableWrite },
    });
    await expect(
      processor.handleChunk(
        [{ __id: 'recImported', Name: 'Name-only row' }],
        {
          tableId: table.id,
          baseId: 'bse',
          fieldIdMap: {},
          attachmentsFields: [],
          fkMap: {},
        },
        []
      )
    ).rejects.toBe(denied);
    expect(withTableWrite).not.toHaveBeenCalled();
  });
});
