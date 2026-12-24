import { AsyncLocalStorage } from 'node:async_hooks';
import { ClsService } from 'nestjs-cls';
import { describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../../../types/cls';
import type { IV2ImportWorkflowJob } from './v2-import-workflow.types';
import { V2WorkflowService } from './v2-workflow.service';

describe('V2WorkflowService queued import', () => {
  it("keeps the mark that a base-scoped token is a script's, not a robot's", async () => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const user = {
      id: 'usrScript',
      name: 'Script user',
      email: 'script@example.com',
      isAdmin: false,
    };
    let queued: IV2ImportWorkflowJob | undefined;
    const seen: Array<Pick<IClsStore, 'tempAuthBaseId' | 'baseScopedUserToken'>> = [];
    const procedures = {
      current: vi.fn(),
      invoke: vi.fn(async () => {
        seen.push({
          tempAuthBaseId: cls.get('tempAuthBaseId'),
          baseScopedUserToken: cls.get('baseScopedUserToken'),
        });
        return { output: { ok: true, data: { successCount: 0 } }, context: {} };
      }),
    };
    const queue = {
      add: vi.fn(async (_name: string, data: IV2ImportWorkflowJob) => {
        queued = data;
        return { id: 'job1' };
      }),
    };
    const service = new V2WorkflowService(
      {} as never,
      {} as never,
      procedures as never,
      cls,
      {} as never,
      { setDetail: vi.fn() } as never,
      { user: { findFirst: vi.fn().mockResolvedValue(user) } } as never,
      {} as never,
      {} as never,
      queue as never
    );

    await cls.run(async () => {
      cls.set('user', user);
      cls.set('tempAuthBaseId', 'bseScript');
      cls.set('baseScopedUserToken', true);
      await (
        service as unknown as { enqueueImport: (input: unknown) => Promise<unknown> }
      ).enqueueImport({ baseId: 'bseScript', tableId: 'tblImport', options: {} });
    });
    expect(queued?.principal).toMatchObject({
      tempAuthBaseId: 'bseScript',
      baseScopedUserToken: true,
    });

    await service.executeImport({ data: queued, updateProgress: vi.fn() } as never);
    expect(seen).toEqual([{ tempAuthBaseId: 'bseScript', baseScopedUserToken: true }]);
  });
});
