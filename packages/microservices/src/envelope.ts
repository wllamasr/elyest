import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BootError } from '@elyest/core';
import { signingKeyProblem } from '@elyest/core/security';

/** A shared signing key: a string or bytes, or `{ current, previous }` to rotate keys (sign with `current`, verify with any). */
export type SigningKey = string | Uint8Array | { current: string | Uint8Array; previous?: Array<string | Uint8Array> };

/** The error part of a response as it travels on the wire. */
export interface WireError {
  code: string;
  message: string;
  details?: unknown;
}

interface EnvelopeBase {
  v: 1;
  id: string;
  pattern: string;
  /** Milliseconds since the epoch, set by the sender. */
  ts: number;
  nonce: string;
}

/** A request that expects one response. */
export interface RequestEnvelope extends EnvelopeBase {
  kind: 'request';
  data: unknown;
}

/** A fire-and-forget event. */
export interface EventEnvelope extends EnvelopeBase {
  kind: 'event';
  data: unknown;
}

/** The answer to a request, with the same `id` and `pattern`: `data` on success, `error` on failure. */
export interface ResponseEnvelope extends EnvelopeBase {
  kind: 'response';
  data?: unknown;
  error?: WireError;
}

/** Every message that travels between services. */
export type Envelope = RequestEnvelope | EventEnvelope | ResponseEnvelope;

/** What a sender gives `EnvelopeCodec.encode`: the codec adds `v`, `ts` and `nonce`. */
export type OutgoingEnvelope =
  | { kind: 'request' | 'event'; id: string; pattern: string; data?: unknown }
  | { kind: 'response'; id: string; pattern: string; data?: unknown; error?: WireError };

/** Options of `createEnvelopeCodec`. */
export interface EnvelopeCodecOptions {
  signingKey: SigningKey;
  /** How far `ts` may be from the local clock, and how long nonces are remembered. Default 30 000 ms. */
  replayWindowMs?: number;
  /** The most nonces remembered within one window. When it is full, new frames are refused until old nonces expire. Default 10 000. */
  maxNonces?: number;
  /** The clock, in milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
}

/** Signs outgoing envelopes and verifies incoming ones (signature, time window, replay). */
export interface EnvelopeCodec {
  /** Serializes and signs `envelope`. Throws when the payload is not JSON-serializable. */
  encode(envelope: OutgoingEnvelope): string;
  /** Verifies and parses a frame. Throws `EnvelopeError` for anything that is not an authentic, fresh, first-time envelope. */
  decode(frame: string): Envelope;
  readonly replayWindowMs: number;
}

/** Why `EnvelopeCodec.decode` refused a frame. */
export type EnvelopeFailure = 'malformed' | 'signature' | 'expired' | 'replayed' | 'replay-cache-full';

/** Thrown by `EnvelopeCodec.decode`. `reason` says what failed; the message never contains payload data. */
export class EnvelopeError extends Error {
  constructor(readonly reason: EnvelopeFailure) {
    super(`Envelope refused: ${reason}`);
    this.name = 'EnvelopeError';
  }
}

const SIGNATURE_LENGTH = 43; // base64url of 32 bytes
const DOMAIN = 'elyest-envelope-v1\n';
const NONCE = /^[A-Za-z0-9_-]{8,64}$/;

/** Why `value` cannot be a message pattern, or `undefined` when it can: a non-empty string without `*` or control characters. */
export function patternProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return 'a pattern must be a non-empty string';
  if (value.length > 256) return 'a pattern can have at most 256 characters';
  if (value.includes('*')) return 'a pattern cannot contain "*": wildcards are not supported';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'a pattern cannot contain control characters';
  return undefined;
}

const toBytes = (key: string | Uint8Array): Buffer => (typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key));

/** Checks a signing key (every key of a rotation) and returns the keys, the signing key first. Throws `BootError` for a weak or missing key. */
export function resolveSigningKeys(signingKey: SigningKey | undefined, owner = 'signingKey'): Buffer[] {
  if (signingKey === undefined || signingKey === null) throw new BootError(`${owner} is required: services must authenticate every message`);
  const entries: Array<[string, string | Uint8Array]> = [];
  if (typeof signingKey === 'string' || signingKey instanceof Uint8Array) {
    entries.push([owner, signingKey]);
  } else if (typeof signingKey === 'object' && signingKey.current !== undefined) {
    entries.push([`${owner}.current`, signingKey.current]);
    if (signingKey.previous !== undefined && !Array.isArray(signingKey.previous)) throw new BootError(`${owner}.previous must be an array of keys`);
    (signingKey.previous ?? []).forEach((key, index) => entries.push([`${owner}.previous[${index}]`, key]));
  } else {
    throw new BootError(`${owner} must be a string, bytes or { current, previous }`);
  }
  return entries.map(([label, key]) => {
    const problem = signingKeyProblem(key);
    if (problem) throw new BootError(`${label} is not usable: ${problem}`);
    return toBytes(key);
  });
}

/**
 * Builds the codec the framework uses for every transport. A frame is `<signature>.<json>`: the HMAC-SHA256 (base64url) covers the exact
 * JSON text that is sent and is checked, in constant time, before the JSON is parsed. Then the codec checks the shape, that `ts` is within
 * `replayWindowMs` of the clock, and that the nonce was not seen in that window. Throws `BootError` for a weak or missing key.
 */
export function createEnvelopeCodec(options: EnvelopeCodecOptions): EnvelopeCodec {
  const keys = resolveSigningKeys(options?.signingKey);
  const window = options.replayWindowMs ?? 30_000;
  const maxNonces = options.maxNonces ?? 10_000;
  const now = options.now ?? Date.now;
  if (!Number.isInteger(window) || window < 1 || window > 3_600_000) throw new TypeError('replayWindowMs must be an integer between 1 and 3600000');
  if (!Number.isInteger(maxNonces) || maxNonces < 1) throw new TypeError('maxNonces must be a positive integer');
  const seen = new Map<string, number>(); // nonce -> the first clock value at which the frame is too old to be accepted anyway

  const mac = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(DOMAIN).update(text).digest();

  return {
    replayWindowMs: window,
    encode(envelope) {
      const body: Record<string, unknown> = {
        v: 1,
        kind: envelope.kind,
        id: envelope.id,
        pattern: envelope.pattern,
        ts: now(),
        nonce: randomBytes(16).toString('base64url'),
      };
      if (envelope.kind === 'response' && envelope.error !== undefined) body.error = envelope.error;
      else body.data = envelope.data === undefined ? null : envelope.data;
      const json = JSON.stringify(body);
      if (typeof json !== 'string') throw new TypeError('The message is not JSON-serializable');
      return `${mac(keys[0]!, json).toString('base64url')}.${json}`;
    },
    decode(frame) {
      if (typeof frame !== 'string') throw new EnvelopeError('malformed');
      const dot = frame.indexOf('.');
      if (dot !== SIGNATURE_LENGTH) throw new EnvelopeError('malformed');
      const given = Buffer.from(frame.slice(0, dot), 'base64url');
      const json = frame.slice(dot + 1);
      if (given.length !== 32) throw new EnvelopeError('malformed');
      // Compare against every key without stopping early
      let authentic = false;
      for (const key of keys) authentic = timingSafeEqual(mac(key, json), given) || authentic;
      if (!authentic) throw new EnvelopeError('signature');

      let parsed: any;
      try {
        parsed = JSON.parse(json);
      } catch {
        throw new EnvelopeError('malformed');
      }
      const valid =
        parsed !== null &&
        typeof parsed === 'object' &&
        parsed.v === 1 &&
        (parsed.kind === 'request' || parsed.kind === 'event' || parsed.kind === 'response') &&
        typeof parsed.id === 'string' &&
        parsed.id.length > 0 &&
        parsed.id.length <= 128 &&
        patternProblem(parsed.pattern) === undefined &&
        Number.isFinite(parsed.ts) &&
        typeof parsed.nonce === 'string' &&
        NONCE.test(parsed.nonce) &&
        (parsed.error === undefined ||
          (parsed.kind === 'response' &&
            parsed.error !== null &&
            typeof parsed.error === 'object' &&
            typeof parsed.error.code === 'string' &&
            typeof parsed.error.message === 'string'));
      if (!valid) throw new EnvelopeError('malformed');

      const clock = now();
      if (Math.abs(clock - parsed.ts) > window) throw new EnvelopeError('expired');
      // Forget nonces that can no longer be replayed. A frame is accepted while |clock - ts| <= window, so its nonce is kept until the clock passes ts + window (the same inclusive edge)
      for (const [nonce, expiry] of seen) {
        if (expiry > clock) break;
        seen.delete(nonce);
      }
      if (seen.has(parsed.nonce)) throw new EnvelopeError('replayed');
      if (seen.size >= maxNonces) {
        // Expiry order is not insertion order (ts varies by up to the window), so look at every entry before refusing
        for (const [nonce, expiry] of seen) if (expiry <= clock) seen.delete(nonce);
        if (seen.size >= maxNonces) throw new EnvelopeError('replay-cache-full');
      }
      seen.set(parsed.nonce, parsed.ts + window + 1);
      return parsed as Envelope;
    },
  };
}
