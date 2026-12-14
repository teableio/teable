import { AsyncLocalStorage } from 'node:async_hooks';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { DynamicModule, FactoryProvider } from '@nestjs/common';
import { Module } from '@nestjs/common';
import type { IComputedOutboxWakeupPublisher } from '@teable/v2-adapter-table-repository-postgres';
import type { Queue } from 'bullmq';

import {
  computedOutboxTriggerConfig,
  type IComputedOutboxTriggerConfig,
} from '../../../configs/computed-outbox-trigger.config';
import { ConfigModule } from '../../../configs/config.module';
import { BullMqComputedOutboxWakeupPublisher } from './bullmq-computed-outbox-wakeup.publisher';
import { ComputedOutboxTriggerMetrics } from './computed-outbox-trigger.metrics';
import type {
  ComputedOutboxWakeupRelay,
  IComputedOutboxWakeupAppPublisher,
} from './computed-outbox-wakeup.publisher';
import { COMPUTED_OUTBOX_WAKEUP_PUBLISHER, COMPUTED_OUTBOX_WAKEUP_QUEUE } from './constants';

export const createRoleAwareWakeupPublisher = (
  publisher: IComputedOutboxWakeupPublisher,
  roles: Pick<IComputedOutboxTriggerConfig, 'producerEnabled' | 'consumerEnabled'>
): IComputedOutboxWakeupAppPublisher => {
  // A null store authorizes ordinary consumers. Outside a consumer the store is undefined.
  const consumerScope = new AsyncLocalStorage<ComputedOutboxWakeupRelay | null>();

  return {
    publish: async (wakeup) => {
      const relay = consumerScope.getStore();
      const consumerCanPublish = roles.consumerEnabled && relay !== undefined;
      if (!roles.producerEnabled && !consumerCanPublish) {
        return { status: 'disabled' as const };
      }
      // A cursor successor can still block a sibling when the current delivery scans.
      // Keep the original batch cutoff across enqueue, without extending it on retry.
      if (
        relay?.baseId === wakeup.baseId &&
        wakeup.relayDueBeforeMs == null &&
        (wakeup.cause === 'created' || wakeup.cause === 'merged' || wakeup.cause === 'retry')
      ) {
        return publisher.publish({ ...wakeup, relayDueBeforeMs: relay.relayDueBeforeMs });
      }
      return publisher.publish(wakeup);
    },
    runAsConsumer: (operation, relay) => consumerScope.run(relay ?? null, operation),
    recordSkip: (reason) => publisher.recordSkip?.(reason),
    onDeliveryRecovered: (listener) =>
      publisher.onDeliveryRecovered?.(listener) ?? (() => undefined),
  };
};

const publisherProvider: FactoryProvider<IComputedOutboxWakeupAppPublisher> = {
  provide: COMPUTED_OUTBOX_WAKEUP_PUBLISHER,
  inject: [
    computedOutboxTriggerConfig.KEY,
    getQueueToken(COMPUTED_OUTBOX_WAKEUP_QUEUE),
    ComputedOutboxTriggerMetrics,
  ],
  useFactory: (
    config: IComputedOutboxTriggerConfig,
    queue: Queue,
    metrics: ComputedOutboxTriggerMetrics
  ) => {
    const bullPublisher = new BullMqComputedOutboxWakeupPublisher(
      queue,
      metrics,
      config.publishTimeoutMs
    );
    return createRoleAwareWakeupPublisher(bullPublisher, config);
  },
};

@Module({})
export class ComputedOutboxWakeupProducerModule {
  static async register(): Promise<DynamicModule> {
    const bullQueue = BullModule.registerQueue({ name: COMPUTED_OUTBOX_WAKEUP_QUEUE });

    return {
      module: ComputedOutboxWakeupProducerModule,
      imports: [ConfigModule, bullQueue],
      providers: [ComputedOutboxTriggerMetrics, publisherProvider],
      exports: [ComputedOutboxTriggerMetrics, COMPUTED_OUTBOX_WAKEUP_PUBLISHER, bullQueue],
    };
  }
}
