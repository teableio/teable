import { ActorId } from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import {
  PostgresTransactionalProjectionMessageJournal,
  MAX_PROJECTION_PAYLOAD_BYTES,
  projectionPayloadTooLargeError,
  serializeProjectionPayload,
} from './PostgresTransactionalProjectionMessageJournal';

describe('projectionPayloadTooLargeError', () => {
  it('accepts batch payloads larger than 64 KiB', () => {
    expect(projectionPayloadTooLargeError(965_097)).toBeUndefined();
  });

  it('rejects runaway payloads above the hard cap', () => {
    const error = projectionPayloadTooLargeError(MAX_PROJECTION_PAYLOAD_BYTES + 1);
    expect(error?.code).toBe('projection_message.payload_too_large');
  });
});

describe('serializeProjectionPayload', () => {
  it('replaces lone surrogates so the payload is valid jsonb input', () => {
    const json = serializeProjectionPayload({ value: 'cheese \ud83e', nested: ['\udc00x'] });
    expect(json).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(json)).toEqual({ value: 'cheese \ufffd', nested: ['\ufffdx'] });
  });

  it('keeps well-formed strings unchanged', () => {
    const payload = { value: 'Parmigiano ✨🧀', id: 'rec123' };
    expect(serializeProjectionPayload(payload)).toBe(JSON.stringify(payload));
  });
});

describe('PostgresTransactionalProjectionMessageJournal', () => {
  it('fails a write whose message carries no operation instead of inventing one', async () => {
    const journal = new PostgresTransactionalProjectionMessageJournal(
      { warn: () => undefined } as never,
      { publish: async () => undefined } as never
    );
    const result = await journal.append(
      { actorId: ActorId.create('system')._unsafeUnwrap() } as never,
      [
        {
          eventId: 'evt1',
          messageName: 'table.records.batch-created.v1',
          schemaVersion: 1,
          payload: {},
          route: { transactionScope: 'data', baseId: 'bse1', tableId: 'tbl1' },
          context: { actorId: 'system' },
          occurredAt: new Date('2026-12-09T00:00:00.000Z'),
          batchId: 'batch1',
          batchOrdinal: 0,
          catalogGeneration: 1,
          requiredConsumers: [],
          mode: 'active',
        } as never,
      ]
    );
    expect(result._unsafeUnwrapErr().code).toBe('projection_message.attribution_missing');
  });
});
