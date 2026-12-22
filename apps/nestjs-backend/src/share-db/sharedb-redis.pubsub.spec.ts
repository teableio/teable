import type { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { RedisPubSub } from './sharedb-redis.pubsub';

interface IFakeRedis {
  /** Commands in the order they were sent. */
  sent: string[];
  replyNext(error?: Error): void;
  readonly pendingCount: number;
  publish(channel: string, data: unknown): void;
}

// A Redis connection that answers when told to, in the order commands were sent, as Redis does.
vi.mock('ioredis', async () => {
  const events = await import('node:events');
  class FakeRedis extends events.EventEmitter {
    sent: string[] = [];
    private readonly channels = new Set<string>();
    private readonly pending: ((error?: Error) => void)[] = [];

    get pendingCount() {
      return this.pending.length;
    }

    subscribe(channel: string) {
      return this.command(`subscribe ${channel}`, () => this.channels.add(channel));
    }

    unsubscribe(channel: string) {
      return this.command(`unsubscribe ${channel}`, () => this.channels.delete(channel));
    }

    replyNext(error?: Error) {
      this.pending.shift()?.(error);
    }

    publish(channel: string, data: unknown) {
      if (this.channels.has(channel)) this.emit('message', channel, JSON.stringify(data));
    }

    quit() {
      return Promise.resolve('OK');
    }

    private command(name: string, apply: () => void) {
      this.sent.push(name);
      return new Promise<void>((resolve, reject) => {
        this.pending.push((error) => {
          if (error) return reject(error);
          apply();
          resolve();
        });
      });
    }
  }
  return { default: FakeRedis };
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

const setup = () => {
  const pubsub = new RedisPubSub({ redisURI: 'redis://fake' });
  const redis = pubsub.observer as unknown as IFakeRedis;
  const subscribe = (channel: string) =>
    new Promise<Readable>((resolve, reject) =>
      pubsub.subscribe(channel, (err, stream) =>
        err ? reject(err) : resolve(stream as unknown as Readable)
      )
    );
  const replyAll = async () => {
    await flush();
    while (redis.pendingCount > 0) {
      redis.replyNext();
      await flush();
    }
  };
  const heard = async (stream: Readable) => {
    const data: unknown[] = [];
    stream.on('data', (item) => data.push(item));
    redis.publish('c', { v: 1 });
    await flush();
    return data;
  };
  return { redis, subscribe, replyAll, heard };
};

describe('RedisPubSub', () => {
  it('keeps a channel when the first subscriber leaves while a second is subscribing', async () => {
    const { redis, subscribe, replyAll, heard } = setup();
    const first = subscribe('c');
    const second = subscribe('c');
    redis.replyNext();
    (await first).destroy();
    await replyAll();
    await second;

    const later = subscribe('c');
    await replyAll();

    expect(await heard(await later)).toEqual([{ v: 1 }]);
    expect(redis.sent).toEqual(['subscribe c']);
  });

  it('gives a subscriber on a subscribed channel its stream before the last one can leave', async () => {
    const { redis, subscribe, replyAll, heard } = setup();
    const first = subscribe('c');
    await replyAll();
    const firstStream = await first;

    const second = subscribe('c');
    firstStream.destroy();
    await replyAll();

    expect(await heard(await second)).toEqual([{ v: 1 }]);
    expect(redis.sent).toEqual(['subscribe c']);
  });

  it('does not subscribe to a channel until unsubscribing from it is done', async () => {
    const { redis, subscribe, replyAll, heard } = setup();
    const first = subscribe('c');
    await replyAll();
    (await first).destroy();

    const second = subscribe('c');
    await flush();
    expect(redis.sent).toEqual(['subscribe c', 'unsubscribe c']);

    await replyAll();
    expect(await heard(await second)).toEqual([{ v: 1 }]);
    expect(redis.sent).toEqual(['subscribe c', 'unsubscribe c', 'subscribe c']);
  });

  it('answers everyone waiting on a subscribe that fails', async () => {
    const { redis, subscribe } = setup();
    const first = subscribe('c');
    const second = subscribe('c');
    const failure = new Error('subscribe failed');
    redis.replyNext(failure);

    await expect(first).rejects.toBe(failure);
    expect(redis.sent).toEqual(['subscribe c']);
    await expect(second).rejects.toBe(failure);
  });
});
