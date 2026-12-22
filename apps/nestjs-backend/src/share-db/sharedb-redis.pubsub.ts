/* eslint-disable @typescript-eslint/naming-convention */
import { context as otelContext, ROOT_CONTEXT } from '@opentelemetry/api';
import Redis from 'ioredis';
import type { Error as ShareDBError } from 'sharedb';
import { PubSub } from 'sharedb';

const PUBLISH_SCRIPT = 'for i = 2, #ARGV do ' + 'redis.call("publish", ARGV[i], ARGV[1]) ' + 'end';

type ISubscribeCallback = Parameters<PubSub['subscribe']>[1];
type IStream = NonNullable<Parameters<ISubscribeCallback>[1]>;

// What the PubSub base class has and its typings keep private.
interface IPubSubInternals {
  _createStream(channel: string): IStream;
  _defaultCallback(err: ShareDBError | null): void;
}

// Redis pubsub driver for ShareDB.
//
// The redis driver requires two redis clients (a single redis client can't do
// both pubsub and normal messaging). These clients will be created
// automatically if you don't provide them.
export class RedisPubSub extends PubSub {
  client: Redis;
  observer: Redis;
  _closing?: boolean;
  // Channel -> the callbacks waiting on the _subscribe in flight for it
  private readonly subscribing: Record<string, ISubscribeCallback[]> = Object.create(null);
  // Channel -> true while an _unsubscribe from it is in flight
  private readonly unsubscribing: Record<string, true> = Object.create(null);

  constructor(options: { redisURI: string; prefix?: string }) {
    super(options);

    const isDev = process.env.NODE_ENV === 'development';

    const devRedisOptions = {
      retryStrategy(times: number) {
        if (times > 20) {
          console.error('Redis connection retry limit exceeded');
          return null;
        }
        return Math.min(times * 100, 3000);
      },
      maxRetriesPerRequest: null,
      reconnectOnError(err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return (
          message.includes('Connection is closed') ||
          message.includes('READONLY') ||
          message.includes('ECONNRESET') ||
          message.includes('ETIMEDOUT') ||
          message.includes('ENOTFOUND')
        );
      },
      autoResendUnfulfilledCommands: true,
      autoResubscribe: true,
      connectTimeout: 10000,
      commandTimeout: 5000,
      enableReadyCheck: true,
      enableOfflineQueue: true,
      lazyConnect: false,
    };

    this.client = isDev
      ? new Redis(options.redisURI, devRedisOptions)
      : new Redis(options.redisURI);

    // Redis doesn't allow the same connection to both listen to channels and do
    // operations. Make an extra redis connection for subscribing with the same
    // options if not provided
    this.observer = isDev
      ? new Redis(options.redisURI, devRedisOptions)
      : new Redis(options.redisURI);

    if (isDev) {
      this.setupConnectionListeners(this.client, 'client');
      this.setupConnectionListeners(this.observer, 'observer');
    }

    this.observer.on('message', this.handleMessage.bind(this));
  }

  private setupConnectionListeners(redis: Redis, name: string): void {
    redis.on('connect', () => {
      console.log(`[ShareDB Redis ${name}] Connecting...`);
    });

    redis.on('ready', () => {
      console.log(`[ShareDB Redis ${name}] Ready`);
    });

    redis.on('error', (err) => {
      console.error(`[ShareDB Redis ${name}] Error:`, err.message);
    });

    redis.on('close', () => {
      console.warn(`[ShareDB Redis ${name}] Connection closed`);
    });

    redis.on('reconnecting', (delay: number) => {
      console.log(`[ShareDB Redis ${name}] Reconnecting in ${delay}ms...`);
    });

    redis.on('end', () => {
      console.warn(`[ShareDB Redis ${name}] Connection ended`);
    });
  }

  close(
    callback = function (err: ShareDBError | null) {
      if (err) throw err;
    }
  ): void {
    PubSub.prototype.close.call(this, (err) => {
      if (err) return callback(err);
      this._close().then(function () {
        callback(null);
      }, callback);
    });
  }

  async _close() {
    if (this._closing) {
      return;
    }
    this._closing = true;
    this.observer.removeAllListeners();
    await Promise.all([this.client.quit(), this.observer.quit()]);
  }

  private get internals(): IPubSubInternals {
    return this as unknown as IPubSubInternals;
  }

  // sharedb 5.2.2 loses a channel when subscribes overlap the last unsubscribe from it: the
  // channel stays marked subscribed with no Redis subscription, and every later subscriber on
  // this server hears nothing until all of them have left (GHSA-4j7j-cw4p-wgv2). This is the
  // bookkeeping of sharedb 7.0.1: one _subscribe per channel at a time, none while an
  // _unsubscribe from it is in flight, and a stream on a subscribed channel made at once, so the
  // last stream cannot close before it exists.
  subscribe(channel: string, callback: ISubscribeCallback = this.internals._defaultCallback): void {
    const name = this.prefix ? `${this.prefix} ${channel}` : channel;
    if (this.subscribed[name]) {
      const stream = this.internals._createStream(name);
      process.nextTick(() => callback(null, stream));
      return;
    }
    const waiting = this.subscribing[name];
    if (waiting) {
      waiting.push(callback);
      return;
    }
    this.subscribing[name] = [callback];
    if (!this.unsubscribing[name]) this.startSubscribe(name);
  }

  private startSubscribe(channel: string) {
    // the same array: callbacks that join while this is in flight are answered with it
    const callbacks = this.subscribing[channel];
    this._subscribe(channel, (err) => {
      delete this.subscribing[channel];
      if (err) {
        callbacks.forEach((callback) => callback(err));
        return;
      }
      this.subscribed[channel] = true;
      const streams = callbacks.map(() => this.internals._createStream(channel));
      callbacks.forEach((callback, i) => callback(null, streams[i]));
    });
  }

  _subscribe(channel: string, callback: (err: ShareDBError | null) => void): void {
    this.observer.subscribe(channel).then(function () {
      callback(null);
    }, callback);
  }

  handleMessage(channel: string, message: string) {
    // The message listener was registered during app bootstrap, so without
    // detaching, every pubsub-triggered query poll (and its loopback HTTP
    // call) inherits the bootstrap trace and piles up in one giant trace for
    // the pod's whole lifetime. ROOT_CONTEXT lets each poll start its own.
    otelContext.with(ROOT_CONTEXT, () => {
      this._emit(channel, JSON.parse(message));
    });
  }

  // Called when the last stream on a channel closes. A subscribe to the channel meanwhile waits
  // for it, then subscribes again.
  _unsubscribe(channel: string, callback: (err: ShareDBError | null) => void): void {
    this.unsubscribing[channel] = true;
    const done = (err: ShareDBError | null) => {
      delete this.unsubscribing[channel];
      if (this.subscribing[channel]) this.startSubscribe(channel);
      callback(err);
    };
    this.observer.unsubscribe(channel).then(() => done(null), done);
  }

  _publish(channels: string[], data: unknown, callback: (err: ShareDBError | null) => void) {
    const message = JSON.stringify(data);
    const args = [message].concat(channels);
    this.client.eval(PUBLISH_SCRIPT, 0, ...args).then(function () {
      callback(null);
    }, callback);
  }
}
