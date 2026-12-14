import type { IComputedOutboxWakeupPublisher } from '@teable/v2-adapter-table-repository-postgres';

export type ComputedOutboxWakeupRelay = Readonly<{ baseId: string; relayDueBeforeMs: number }>;

/** App-level publisher contract used by BullMQ consumers to authorize follow-up wake-ups. */
export interface IComputedOutboxWakeupAppPublisher extends IComputedOutboxWakeupPublisher {
  runAsConsumer<T>(operation: () => Promise<T>, relay?: ComputedOutboxWakeupRelay): Promise<T>;
  onDeliveryRecovered(listener: () => void): () => void;
}
