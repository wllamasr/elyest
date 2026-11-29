import { randomBytes } from 'node:crypto';
import { RedisClient } from 'bun';
import { BootError } from '@elyest/core';
import type { SigningKey } from './envelope';
import { RpcError } from './errors';
import type { Logger } from '@elyest/core';
import { safeLog, type ClientHost, type ClientTransport, type ServerHost, type ServerTransport } from './transport';

/** How a transport gets its Redis connection: a connected `RedisClient`, a URL, or a function that returns either. */
export type RedisClientSource = RedisClient | string | (() => RedisClient | string);

/** Options of `redisServer`. */
export interface RedisServerOptions {
  /**
   * The Redis connection. A URL is opened (and closed) by the transport. A `RedisClient` you pass stays yours: the transport opens its own
   * extra connections with `duplicate()` and closes those, but not yours. Pass a plain connection, not one that is subscribed or blocked.
   */
  client: RedisClientSource;
  /** Every key and channel starts with this prefix; nothing else is ever touched. Required. */
  prefix: string;
  /** The shared signing key of the services. Required. */
  signingKey: SigningKey;
  /** The largest message accepted, in bytes, checked before anything is parsed. Default 1 MiB. */
  maxMessageBytes?: number;
  /** The replay window in milliseconds. Default 30 000. */
  replayWindowMs?: number;
  /** The most nonces remembered within one window; a full cache refuses new messages. Default 10 000. */
  maxNonces?: number;
  /** Server only: how long starting (connecting and subscribing) may take before the app fails to boot. Default 5000 ms. */
  connectTimeoutMs?: number;
}

/** Options of `redisClient`. */
export interface RedisClientOptions extends RedisServerOptions {
  /** How long a queued request survives when no server takes it, in milliseconds. Default 60 000. */
  requestTtlMs?: number;
  /** How long a Redis command or connection attempt may take before the send fails with `DISCONNECTED`. Default 5000 ms. */
  commandTimeoutMs?: number;
}

const MIB = 1024 * 1024;
const REPLY_ID = /^[A-Za-z0-9_-]{8,64}$/;

interface Connections {
  base: RedisClient;
  owned: boolean;
}

function checkCommon(options: RedisServerOptions, who: string): { prefix: string; maxMessageBytes: number } {
  if (options === null || typeof options !== 'object') throw new TypeError(`${who} needs an options object`);
  if (typeof options.prefix !== 'string' || options.prefix === '') throw new TypeError(`${who} needs a non-empty "prefix": it is the only part of Redis it touches`);
  const maxMessageBytes = options.maxMessageBytes ?? MIB;
  if (!Number.isInteger(maxMessageBytes) || maxMessageBytes < 1) throw new TypeError(`${who} option "maxMessageBytes" must be a positive integer`);
  const source = options.client;
  if (source === undefined || source === null || !(typeof source === 'string' || typeof source === 'function' || typeof (source as RedisClient).duplicate === 'function')) {
    throw new TypeError(`${who} needs a "client": a RedisClient, a URL or a function returning one`);
  }
  return { prefix: options.prefix, maxMessageBytes };
}

function open(source: RedisClientSource, who: string): Connections {
  const value = typeof source === 'function' ? source() : source;
  if (typeof value === 'string') return { base: new RedisClient(value, { connectionTimeout: 5000 }), owned: true };
  if (!value || typeof value.duplicate !== 'function' || typeof value.send !== 'function') {
    throw new BootError(`${who}: "client" did not give a RedisClient or a URL`);
  }
  return { base: value, owned: false };
}

/** Closes a connection, ignoring errors. */
const quietClose = (client: RedisClient | undefined): void => {
  try {
    client?.close();
  } catch {
    // already closed
  }
};

/**
 * Waits, at most `ms`, for a connection to be established. Commands (SUBSCRIBE, BRPOP) must never be queued on a connection that
 * never connected: Bun keeps the event loop alive for them even after `close()`.
 */
async function connectWithin(client: RedisClient, ms: number): Promise<void> {
  if (client.connected) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Opens an extra connection of `base` once `base` and the copy are both connected; closes the copy when it cannot connect. */
async function duplicateConnected(base: RedisClient, ms: number): Promise<RedisClient> {
  await connectWithin(base, ms);
  const created = await base.duplicate();
  try {
    await connectWithin(created, ms);
  } catch (error) {
    quietClose(created);
    throw error;
  }
  return created;
}

/**
 * Releases a connection that may be subscribed. Bun keeps the event loop alive for a closed connection that still holds a
 * subscription, so it is unsubscribed first (bounded, in case the connection is dead) and then closed.
 */
async function releaseConnection(client: RedisClient | undefined): Promise<void> {
  if (!client) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.unsubscribe(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 500);
      }),
    ]);
  } catch {
    // not subscribed, or already gone
  } finally {
    clearTimeout(timer);
    quietClose(client);
  }
}

interface Subscription {
  /** Connects and subscribes; rejects when the first attempt fails. Later losses are recovered in the background. */
  start(): Promise<void>;
  /** Whether the subscription is active right now. */
  readonly ready: boolean;
  close(): Promise<void>;
}

/**
 * A pub/sub subscription that survives the loss of its connection. A killed connection is reconnected by Bun without its
 * subscription, so the loss is detected (a reconnect or a final close), logged, and the channels are subscribed again on a fresh
 * connection, retrying with a doubling wait (100 ms up to 5 s) until `close()`.
 */
function createSubscription(options: {
  open(): Promise<RedisClient>;
  channels: string[];
  listener(message: string): void;
  logger(): Logger | undefined;
  onLost?(): void;
}): Subscription {
  let current: RedisClient | undefined;
  let closed = false;
  let delay = 100;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retrying = false;

  const attach = async (): Promise<void> => {
    const created = await options.open();
    if (closed) {
      void releaseConnection(created);
      throw new Error('the subscription was closed while connecting');
    }
    const lost = () => {
      if (current !== created || closed) return;
      current = undefined;
      void releaseConnection(created);
      const logger = options.logger();
      if (logger) safeLog(logger, 'warn', 'A Redis subscription was lost; subscribing again');
      options.onLost?.();
      retry();
    };
    created.onclose = lost;
    created.onconnect = lost; // Bun reconnected on its own, but the server forgot the subscription
    try {
      await created.subscribe(options.channels, options.listener);
    } catch (error) {
      void releaseConnection(created);
      throw error;
    }
    if (closed) {
      void releaseConnection(created);
      throw new Error('the subscription was closed while connecting');
    }
    current = created;
    delay = 100;
  };

  const retry = (): void => {
    if (closed || timer || retrying) return;
    const wait = delay;
    delay = Math.min(delay * 2, 5000);
    timer = setTimeout(() => {
      timer = undefined;
      retrying = true;
      attach().then(
        () => {
          retrying = false;
        },
        () => {
          retrying = false;
          retry();
        },
      );
    }, wait);
    timer.unref?.();
  };

  return {
    start: attach,
    get ready() {
      return current !== undefined;
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      const last = current;
      current = undefined;
      await releaseConnection(last);
    },
  };
}

/**
 * Receives messages through Redis. Requests wait in one list per pattern and each is taken by exactly one server instance (at most
 * once: a message taken by an instance that then crashes is lost). Events are published on a channel per pattern and reach every
 * instance. Responses return on a channel owned by the requesting client.
 */
export function redisServer(options: RedisServerOptions): ServerTransport {
  const { prefix, maxMessageBytes } = checkCommon(options, 'redisServer');
  const windowMs = options.replayWindowMs ?? 30_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 5000;
  if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1) throw new TypeError('redisServer option "connectTimeoutMs" must be a positive integer');
  let connections: Connections | undefined;
  let subscription: Subscription | undefined;
  let blocking: RedisClient | undefined;
  let stopped = false;

  const stop = async (): Promise<void> => {
    stopped = true;
    // A connection that is subscribed or blocked cannot run other commands: closing is the only way to release it
    await subscription?.close();
    quietClose(blocking);
  };

  /** Reads one request taken from a list: `<replyId>\n<frame>`. The reply address can only point inside the prefix. */
  const handle = (host: ServerHost, base: RedisClient, raw: string): void => {
    if (Buffer.byteLength(raw) > maxMessageBytes) {
      safeLog(host.logger, 'warn', 'Dropped an oversized request');
      return;
    }
    const newline = raw.indexOf('\n');
    const replyId = newline === -1 ? '' : raw.slice(0, newline);
    if (!REPLY_ID.test(replyId)) {
      safeLog(host.logger, 'warn', 'Dropped a request without a valid reply address');
      return;
    }
    host.onFrame(raw.slice(newline + 1), async (response) => {
      await base.publish(`${prefix}:reply:${replyId}`, response);
    });
  };

  /** Opens an extra connection; one that arrives after shutdown began (a slow or failed start) is closed at once. */
  const dial = async (base: RedisClient): Promise<RedisClient> => {
    const created = await duplicateConnected(base, connectTimeoutMs);
    if (stopped) {
      quietClose(created);
      throw new Error('the transport was closed while connecting');
    }
    return created;
  };

  const close = async (): Promise<void> => {
    await stop();
    if (connections?.owned) quietClose(connections.base);
  };

  return {
    name: 'redis',
    signingKey: options.signingKey,
    replayWindowMs: options.replayWindowMs,
    maxNonces: options.maxNonces,
    async listen(host: ServerHost) {
      if (connections) throw new BootError('redisServer is already listening');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        connections = open(options.client, 'redisServer');
        const { base } = connections;
        const messageKeys = host.patterns.messages.map((pattern) => `${prefix}:req:${pattern}`);
        const eventChannels = host.patterns.events.map((pattern) => `${prefix}:evt:${pattern}`);

        const setup = async (): Promise<void> => {
          if (eventChannels.length > 0) {
            subscription = createSubscription({
              open: () => dial(base),
              channels: eventChannels,
              listener: (message) => {
                if (Buffer.byteLength(message) > maxMessageBytes) {
                  safeLog(host.logger, 'warn', 'Dropped an oversized event');
                  return;
                }
                host.onFrame(message);
              },
              logger: () => host.logger,
            });
            await subscription.start();
          }
          if (messageKeys.length > 0) {
            const taker = await dial(base);
            blocking = taker;
            void (async () => {
              while (!stopped) {
                try {
                  const taken = (await taker.brpop(...messageKeys, 1)) as [string, string] | null;
                  if (taken) handle(host, base, taken[1]);
                } catch (error) {
                  if (stopped) return;
                  safeLog(host.logger, 'warn', `Redis failed while waiting for requests: ${(error as Error).message}`);
                  await new Promise((resolve) => setTimeout(resolve, 500));
                }
              }
            })();
          }
        };
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Redis did not answer within ${connectTimeoutMs} ms`)), connectTimeoutMs);
        });
        // setup() may still be running after the deadline: `close()` below marks the transport stopped, so late connections close themselves
        await Promise.race([setup(), deadline]);
      } catch (error) {
        await close();
        throw error instanceof BootError ? error : new BootError(`redisServer could not start: ${(error as Error).message}`);
      } finally {
        clearTimeout(timer);
      }
    },
    async claimRequest(request) {
      // Replicas share this check, so a replayed request is refused even by an instance that never saw the original
      const claimed = await connections!.base.send('SET', [`${prefix}:nonce:${request.nonce}`, '1', 'NX', 'PX', String(windowMs * 2)]);
      return claimed === 'OK';
    },
    stop,
    close,
  };
}

/**
 * Sends messages through Redis. A request is pushed on the list of its pattern and the response comes back on a channel only this
 * client listens to; an event is published on the channel of its pattern. Connections open on the first message.
 */
export function redisClient(options: RedisClientOptions): ClientTransport {
  const { prefix, maxMessageBytes } = checkCommon(options, 'redisClient');
  const requestTtlMs = options.requestTtlMs ?? 60_000;
  const commandTimeoutMs = options.commandTimeoutMs ?? 5000;
  if (!Number.isInteger(requestTtlMs) || requestTtlMs < 1) throw new TypeError('redisClient option "requestTtlMs" must be a positive integer');
  if (!Number.isInteger(commandTimeoutMs) || commandTimeoutMs < 1) throw new TypeError('redisClient option "commandTimeoutMs" must be a positive integer');
  const replyId = randomBytes(16).toString('base64url');

  let host: ClientHost | undefined;
  let connections: Connections | undefined;
  let subscription: Subscription | undefined;
  let ready: Promise<void> | undefined;
  let closed = false;

  const lost = (): RpcError => new RpcError('Could not reach Redis', { code: 'DISCONNECTED' });

  const within = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(lost()), commandTimeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } catch (error) {
      throw error instanceof RpcError ? error : lost();
    } finally {
      clearTimeout(timer);
    }
  };

  const ensure = (): Promise<void> => {
    ready ??= within(
      (async () => {
        connections ??= open(options.client, 'redisClient');
        const { base } = connections;
        const created = createSubscription({
          open: () => duplicateConnected(base, commandTimeoutMs),
          channels: [`${prefix}:reply:${replyId}`],
          listener: (message) => {
            if (Buffer.byteLength(message) > maxMessageBytes) {
              if (host) safeLog(host.logger, 'warn', 'Dropped an oversized response');
              return;
            }
            host?.onFrame(message);
          },
          logger: () => host?.logger,
          // Responses sent while the subscription was down are gone: do not leave their requests waiting
          onLost: () => host?.onDisconnect(),
        });
        subscription = created;
        await created.start();
      })(),
    ).catch(async (error: unknown) => {
      const failed = subscription;
      subscription = undefined;
      ready = undefined;
      await failed?.close();
      throw error;
    });
    return ready;
  };

  return {
    name: 'redis',
    signingKey: options.signingKey,
    replayWindowMs: options.replayWindowMs,
    maxNonces: options.maxNonces,
    start(clientHost) {
      host = clientHost;
    },
    async send(frame, meta) {
      if (closed) throw new RpcError('The client is closed', { code: 'CLOSED' });
      if (Buffer.byteLength(frame) > maxMessageBytes) throw new RpcError('The message is larger than maxMessageBytes', { code: 'MESSAGE_TOO_LARGE' });
      await ensure();
      if (meta.kind === 'request' && !subscription?.ready) throw lost(); // the reply channel is being restored
      const { base } = connections!;
      if (meta.kind === 'event') {
        await within(base.publish(`${prefix}:evt:${meta.pattern}`, frame));
        return;
      }
      const key = `${prefix}:req:${meta.pattern}`;
      await within(base.lpush(key, `${replyId}\n${frame}`));
      await within(base.send('PEXPIRE', [key, String(requestTtlMs)]));
    },
    async close() {
      closed = true;
      const last = subscription;
      subscription = undefined;
      ready = undefined;
      await last?.close();
      if (connections?.owned) quietClose(connections.base);
    },
  };
}
