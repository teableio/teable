import type { IComputedOutboxWakeupPublisher } from '@teable/v2-adapter-table-repository-postgres';
import { createComputedOutboxWakeup } from '@teable/v2-adapter-table-repository-postgres';
import { describe, expect, it, vi } from 'vitest';

import { createRoleAwareWakeupPublisher } from './computed-outbox-wakeup-producer.module';

describe('createRoleAwareWakeupPublisher', () => {
  const wakeup = () =>
    createComputedOutboxWakeup({
      taskId: 'cuo1234567890123456',
      baseId: 'bse1234567890123456',
      cause: 'created',
    });

  it('inherits a cutoff only for same-base successors without their own cutoff', async () => {
    const publish = vi.fn().mockResolvedValue({ status: 'accepted' });
    const publisher = createRoleAwareWakeupPublisher(
      { publish },
      { producerEnabled: true, consumerEnabled: true }
    );
    const event = wakeup();
    const relay = { baseId: event.baseId, relayDueBeforeMs: 100 };
    await publisher.runAsConsumer(async () => {
      await publisher.publish({ ...event, cause: 'merged' });
      await publisher.publish({ ...event, cause: 'retry' });
      await publisher.publish({ ...event, cause: 'replay' });
      await publisher.publish({ ...event, baseId: 'bse-other' });
      await publisher.publish({ ...event, relayDueBeforeMs: 50 });
    }, relay);
    await publisher.publish(event);

    expect(publish.mock.calls.map(([delivery]) => delivery.relayDueBeforeMs)).toEqual([
      100,
      100,
      undefined,
      undefined,
      50,
      undefined,
    ]);
  });

  it('allows consumer-generated wakeups without enabling ordinary request producers', async () => {
    const publish = vi.fn().mockResolvedValue({ status: 'accepted' });
    const publisher = createRoleAwareWakeupPublisher(
      { publish } as IComputedOutboxWakeupPublisher,
      { producerEnabled: false, consumerEnabled: true }
    );

    await expect(publisher.publish(wakeup())).resolves.toEqual({ status: 'disabled' });
    await publisher.runAsConsumer(async () => {
      await expect(publisher.publish(wakeup())).resolves.toEqual({ status: 'accepted' });
    });

    expect(publish).toHaveBeenCalledTimes(1);
  });
});
