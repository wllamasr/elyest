import type { Logger } from '@elyest/core';
import type { RequestEnvelope, SigningKey } from './envelope';

/** Whether the library accepted a frame (`accepted`) or dropped it because it was not authentic, fresh or well formed (`rejected`). */
export type FrameVerdict = 'accepted' | 'rejected';

/** What a server transport receives when it starts: where to log, which patterns are handled, and where to hand every frame. */
export interface ServerHost {
  readonly logger: Logger;
  /** The patterns this service handles. Transports that route by pattern (Redis) subscribe to these. */
  readonly patterns: { readonly messages: readonly string[]; readonly events: readonly string[] };
  /**
   * Hands one raw frame to the library, which verifies it (signature, time window, replay) and runs the handler. Never throws.
   * `reply` carries the signed response frame back to the sender; leave it out for channels that cannot carry requests (a request
   * frame received without `reply` is rejected).
   */
  onFrame(frame: string, reply?: (frame: string) => void | Promise<void>): FrameVerdict;
}

/**
 * A way to receive messages. The transport only moves opaque frames: signing, verification, replay protection, validation and error
 * mapping are done by the library, so a custom transport cannot skip them. Expose the shared `signingKey` so the library can check it at boot.
 */
export interface ServerTransport {
  /** A short name for logs and `MessageContext.transport`. */
  readonly name: string;
  readonly signingKey: SigningKey;
  /** Overrides the replay window (ms) of the envelope codec. */
  readonly replayWindowMs?: number;
  /** Overrides the size of the codec's nonce cache. */
  readonly maxNonces?: number;
  /** Starts receiving. Called after the handlers are known. Must leave nothing open when it rejects. */
  listen(host: ServerHost): Promise<void>;
  /** Stops accepting new work but keeps the means to answer requests already running. Idempotent; safe when `listen` never ran. */
  stop(): Promise<void>;
  /** Releases every socket and connection. Idempotent; safe when `listen` never ran. */
  close(): Promise<void>;
  /**
   * Optional extra check for a verified request, before it runs: return `false` to drop it. Redis uses it to refuse a replay
   * that another replica already handled.
   */
  claimRequest?(request: RequestEnvelope): boolean | Promise<boolean>;
}

/** What a client transport receives when it starts. */
export interface ClientHost {
  readonly logger: Logger;
  /** Hands one raw frame received from the server (a response) to the library. Never throws. */
  onFrame(frame: string): FrameVerdict;
  /** Tells the library that the connection was lost, so requests still waiting are rejected with `DISCONNECTED`. */
  onDisconnect(error?: Error): void;
}

/** A way to send messages. Like `ServerTransport`, it only moves opaque frames. */
export interface ClientTransport {
  readonly name: string;
  readonly signingKey: SigningKey;
  readonly replayWindowMs?: number;
  readonly maxNonces?: number;
  /** Receives the host once, when the client module starts. Do no network work here: connect on the first `send`. */
  start(host: ClientHost): void;
  /** Delivers a signed frame. Reject with an `RpcError` whose code is `DISCONNECTED` when it cannot be delivered. */
  send(frame: string, meta: { kind: 'request' | 'event'; pattern: string }): Promise<void>;
  /** Releases every socket and connection. Idempotent. */
  close(): Promise<void>;
}

const consoleLogger: Logger = {
  error: (message, meta) => console.error(message, ...(meta === undefined ? [] : [meta])),
  warn: (message, meta) => console.warn(message, ...(meta === undefined ? [] : [meta])),
};

/** The logger used when none is given: the console. */
export const defaultLogger: Logger = consoleLogger;

/** Logs without ever throwing: a broken logger must not break message handling. */
export function safeLog(logger: Logger, level: 'error' | 'warn', message: string, meta?: unknown): void {
  try {
    const result: unknown = logger[level](message, meta);
    if (result && typeof (result as Promise<unknown>).catch === 'function') (result as Promise<unknown>).catch(() => {});
  } catch {
    // nothing else can be done with a logger that fails
  }
}

/** Checks that `logger` has `error` and `warn`. */
export function checkLogger(logger: Logger | undefined, owner: string): Logger {
  const value = logger ?? consoleLogger;
  if (typeof value?.error !== 'function' || typeof value?.warn !== 'function') throw new TypeError(`${owner} option "logger" must have "error" and "warn" functions`);
  return value;
}

/** Whether `host` only accepts connections from this machine. */
export function isLoopback(host: string): boolean {
  const name = host.toLowerCase();
  return name === 'localhost' || name === '::1' || name === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(name);
}
