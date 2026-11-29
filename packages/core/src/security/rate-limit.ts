import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { TooManyRequestsError } from '../errors';
import { getClientIp, type ClientIpOptions } from './client-ip';

/** Fixed-window counter storage (in-memory, Redis, ...). `hit` increments the counter and returns it with the seconds left in its window. */
export interface RateLimitStore {
  hit(key: string, windowSeconds: number): Promise<{ count: number; ttlSeconds: number }>;
}

/** In-process fixed-window store. Fine for a single instance and for tests; use a shared store when running several instances. */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly entries = new Map<string, { count: number; expiresAt: number }>();
  private hits = 0;

  /** `now` returns the current time in milliseconds (a fake clock in tests). */
  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowSeconds: number): Promise<{ count: number; ttlSeconds: number }> {
    const now = this.now();
    if (++this.hits % 1000 === 0) this.sweep(now);
    let entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= now) {
      entry = { count: 0, expiresAt: now + windowSeconds * 1000 };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    return { count: entry.count, ttlSeconds: Math.max(1, Math.ceil((entry.expiresAt - now) / 1000)) };
  }

  /** Forgets every counter. */
  clear(): void {
    this.entries.clear();
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
  }
}

export interface RateLimitRule {
  name: string;
  matches(method: string, path: string): boolean;
  max: number;
  windowSeconds: number;
  message?: string;
  /** Extra key material from the path, appended to the client key, so one resource cannot exhaust another's budget. */
  scope?(path: string): string | undefined;
  /**
   * What the counter is keyed by: `ip` (default, plus `scope` when given), `scope` alone (a ceiling on the resource;
   * no scope value means not counted), or `network` (IPv4 as is, IPv6 by /64, so one subscriber cannot spend a fresh bucket per address).
   */
  keyBy?: 'ip' | 'scope' | 'network';
  /** Replaces the coarse global per-IP ceiling for routes that carry their own limit. */
  replacesGlobal?: boolean;
}

export interface RateLimiterOptions {
  store: RateLimitStore;
  rules?: RateLimitRule[];
  /** The coarse per-IP ceiling (default 100 requests per 10 seconds); `false` disables it. */
  global?: { max: number; windowSeconds: number } | false;
  /** Salt hashed with every IP before it becomes a key, so listing keys never exposes visitor addresses. */
  keySalt: string;
  /** How the client IP is resolved (trusted proxies, edge secret). */
  clientIp?: ClientIpOptions;
}

export interface KeyedLimitOutcome {
  limit: number;
  remaining: number;
  /** Seconds until the window resets (`RateLimit-Reset`, and `Retry-After` when limited). */
  resetSeconds: number;
  limited: boolean;
}

export interface RateLimiter {
  /** Counts the request against the global ceiling and every matching rule; throws `TooManyRequestsError` when one is exceeded. */
  check(context: any): Promise<void>;
  /** One hit on a counter keyed by something the caller proved (an API key id): `rl:<name>:<key>`, fixed window. */
  consumeKeyed(name: string, key: string, max: number, windowSeconds: number): Promise<KeyedLimitOutcome>;
}

/** Pseudonymizes the client IP (salted hash) before it becomes a store key. */
export function ipKey(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 24);
}

/** The network an address belongs to: IPv4 by /24, IPv6 by /64, IPv4-mapped as the IPv4 it carries; a non-address is a group of its own. */
export function networkPrefix(ip: string): string {
  const clean = ip.trim().split('%')[0]!;
  const v4Prefix = (address: string) => `${address.split('.').slice(0, 3).join('.')}.0/24`;
  const family = isIP(clean);
  if (family === 4) return v4Prefix(clean);
  if (family !== 6) return `raw:${clean}`;
  // Expand `::` and an embedded IPv4 tail into eight 16-bit groups
  const halves = clean.toLowerCase().split('::');
  const toGroups = (part: string): number[] => {
    if (!part) return [];
    const groups = part.split(':');
    const tail = groups[groups.length - 1]!;
    if (tail.includes('.')) {
      const octets = tail.split('.').map(Number);
      groups.splice(groups.length - 1, 1, ((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16));
    }
    return groups.map((group) => Number.parseInt(group, 16));
  };
  const head = toGroups(halves[0]!);
  const rest = halves.length > 1 ? toGroups(halves[1]!) : [];
  const groups = [...head, ...Array<number>(Math.max(0, 8 - head.length - rest.length)).fill(0), ...rest];
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return v4Prefix(`${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`);
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16).padStart(4, '0')).join(':')}::/64`;
}

/** `ipKey` of the address's network (`networkPrefix`): the salted hash a count "per network" is keyed by. */
export function networkKey(ip: string, salt: string): string {
  return ipKey(`net:${networkPrefix(ip)}`, salt);
}

/** The key an anonymous visitor's counter uses: IPv4 as is (a mapped one as its IPv4), any other IPv6 by its /64 (a /24 would put a whole carrier in one bucket). */
export function visitorKey(ip: string, salt: string): string {
  const clean = ip.trim().split('%')[0]!;
  const family = isIP(clean);
  if (family === 4) return ipKey(clean, salt);
  if (family === 6) {
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(clean);
    if (mapped) return ipKey(mapped[1]!, salt);
    // Hex form of a mapped address (::ffff:a00:7): networkPrefix reads it as the IPv4 /24; keep the address
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
    if (hex) {
      const high = Number.parseInt(hex[1]!, 16);
      const low = Number.parseInt(hex[2]!, 16);
      return ipKey(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, salt);
    }
    return networkKey(clean, salt);
  }
  return ipKey(ip, salt);
}

const DEFAULT_GLOBAL = { max: 100, windowSeconds: 10 };

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  if (!options.keySalt) throw new Error('A rate limiter needs a keySalt');
  const { store, keySalt: salt } = options;
  const rules = options.rules ?? [];
  const global = options.global === undefined ? DEFAULT_GLOBAL : options.global;

  return {
    async check(context: any): Promise<void> {
      const clientIp = getClientIp(context, options.clientIp);
      const ip = ipKey(clientIp, salt);
      const path: string = context.path || '';
      const method: string = context.request?.method || 'GET';

      const matched = rules.filter((rule) => rule.matches(method, path));

      // Global ceiling per IP; a rule with its own ceiling opts out
      if (global && !matched.some((rule) => rule.replacesGlobal)) {
        if ((await store.hit(`rl:global:${ip}`, global.windowSeconds)).count > global.max) {
          throw new TooManyRequestsError('Global rate limit exceeded. Slow down.');
        }
      }

      for (const rule of matched) {
        const scope = rule.scope?.(path);
        let key: string;
        if (rule.keyBy === 'scope') {
          // A ceiling on the resource, not on the caller: no scope, nothing to count
          if (!scope) continue;
          key = `rl:${rule.name}:${scope}`;
        } else {
          const holder = rule.keyBy === 'network' ? visitorKey(clientIp, salt) : ip;
          key = scope ? `rl:${rule.name}:${holder}:${scope}` : `rl:${rule.name}:${holder}`;
        }
        if ((await store.hit(key, rule.windowSeconds)).count > rule.max) {
          throw new TooManyRequestsError(rule.message ?? 'Too many requests. Try again later.');
        }
      }
    },

    async consumeKeyed(name, key, max, windowSeconds): Promise<KeyedLimitOutcome> {
      const { count, ttlSeconds } = await store.hit(`rl:${name}:${key}`, windowSeconds);
      return {
        limit: max,
        remaining: Math.max(0, max - count),
        resetSeconds: ttlSeconds > 0 ? ttlSeconds : windowSeconds,
        limited: count > max,
      };
    },
  };
}
