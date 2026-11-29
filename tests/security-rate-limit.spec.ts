import { describe, it, expect, beforeEach } from 'bun:test';
import { TooManyRequestsError } from '../src/errors';
import {
  MemoryRateLimitStore,
  createRateLimiter,
  ipKey,
  networkKey,
  networkPrefix,
  visitorKey,
  type RateLimitRule,
  type RateLimitStore,
} from '../src/security';

const SALT = 'test-salt';
const ip = (address: string) => ipKey(address, SALT);

const ctx = (extra: { method?: string; path?: string; address?: string; headers?: Record<string, string> } = {}) => ({
  headers: extra.headers ?? {},
  server: { requestIP: () => ({ address: extra.address ?? '10.0.0.1' }) },
  request: new Request('http://x/', { method: extra.method || 'GET', headers: extra.headers }),
  path: extra.path || '/',
});

/** A store that records every counter so tests can look at keys. */
class SpyStore implements RateLimitStore {
  readonly counters = new Map<string, number>();
  readonly windows = new Map<string, number>();
  async hit(key: string, windowSeconds: number) {
    this.counters.set(key, (this.counters.get(key) || 0) + 1);
    this.windows.set(key, windowSeconds);
    return { count: this.counters.get(key)!, ttlSeconds: 10 };
  }
}

const rules: RateLimitRule[] = [
  {
    name: 'auth',
    matches: (method, path) => (method === 'POST' && path.startsWith('/auth/login'))
      || (method === 'PUT' && path.startsWith('/auth/password')),
    max: 10,
    windowSeconds: 60,
    message: 'Too many authentication attempts. Try again in a minute.',
  },
  {
    name: 'signup',
    matches: (method, path) => method === 'POST' && (path === '/signup' || path.startsWith('/signup/')),
    max: 5,
    windowSeconds: 60 * 60,
    message: 'Too many sign-ups from this address. Try again later.',
  },
  {
    // Keyed per (IP, source), never per IP alone: a sender delivering for many sources shares egress IPs
    name: 'hook-delivery',
    matches: (method, path) => method === 'POST' && path.startsWith('/hooks/') && !path.startsWith('/hooks/shared'),
    scope: (path) => path.split('/')[2] || 'unknown',
    max: 300,
    windowSeconds: 60,
    replacesGlobal: true,
    message: 'Too many webhook deliveries. Try again shortly.',
  },
  {
    name: 'hook-delivery-ip',
    matches: (method, path) => method === 'POST' && path.startsWith('/hooks/'),
    max: 3000,
    windowSeconds: 60,
    replacesGlobal: true,
    message: 'Too many webhook deliveries. Try again shortly.',
  },
  {
    name: 'report',
    matches: (method, path) => method === 'POST' && /^\/items\/[^/]+\/report\/?$/.test(path),
    scope: (path) => path.split('/')[2] || 'unknown',
    max: 10,
    windowSeconds: 10 * 60,
    message: 'Too many reports for this item. Try again in a few minutes.',
  },
  {
    name: 'search',
    matches: (method, path) => method === 'GET' && (path === '/search' || path === '/search/'),
    max: 60,
    windowSeconds: 60,
    message: 'Too many searches from this address. Try again in a minute.',
  },
  {
    name: 'contact',
    keyBy: 'network',
    matches: (method, path) => method === 'POST' && path === '/public/contact',
    max: 10,
    windowSeconds: 60 * 60,
    message: 'Too many messages from this address. Try again later.',
  },
  {
    name: 'ceiling',
    keyBy: 'scope',
    matches: (method, path) => method === 'POST' && path.startsWith('/t/'),
    scope: (path) => path.split('/')[2] || undefined,
    max: 2,
    windowSeconds: 60,
    message: 'ceiling reached',
  },
];

describe('createRateLimiter', () => {
  let store: SpyStore;
  let limiter: ReturnType<typeof createRateLimiter>;

  beforeEach(() => {
    store = new SpyStore();
    limiter = createRateLimiter({ store, rules, keySalt: SALT });
  });

  const run = async (count: number, extra: Parameters<typeof ctx>[0]) => {
    for (let i = 0; i < count; i++) await limiter.check(ctx(extra));
  };

  it('requires a key salt', () => {
    expect(() => createRateLimiter({ store, keySalt: '' })).toThrow();
  });

  it('throws TooManyRequestsError (429) with the rule message', async () => {
    await run(10, { method: 'POST', path: '/auth/login' });
    const error = await limiter.check(ctx({ method: 'POST', path: '/auth/login' })).catch((e) => e);
    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect(error.status).toBe(429);
    expect(error.message).toContain('authentication attempts');
  });

  it('uses a default message when the rule has none', async () => {
    const plain = createRateLimiter({
      store: new SpyStore(), keySalt: SALT, global: false,
      rules: [{ name: 'x', matches: () => true, max: 1, windowSeconds: 5 }],
    });
    await plain.check(ctx());
    await expect(plain.check(ctx())).rejects.toThrow('Too many requests');
  });

  it('puts several routes in one bucket when the rule matches them', async () => {
    await run(5, { method: 'POST', path: '/auth/login' });
    await run(5, { method: 'PUT', path: '/auth/password' });
    await expect(limiter.check(ctx({ method: 'POST', path: '/auth/login' }))).rejects.toThrow('authentication attempts');
  });

  it('limits sign-ups to 5 per hour per IP, across the paths the rule matches', async () => {
    await run(3, { method: 'POST', path: '/signup' });
    await run(2, { method: 'POST', path: '/signup/admin' });
    await expect(limiter.check(ctx({ method: 'POST', path: '/signup/admin' }))).rejects.toThrow('sign-ups');
    expect(store.windows.get(`rl:signup:${ip('10.0.0.1')}`)).toBe(3600);
  });

  it('does not apply a rule to other methods', async () => {
    await run(10, { method: 'GET', path: '/signup' });
    expect(store.counters.has(`rl:signup:${ip('10.0.0.1')}`)).toBe(false);
  });

  it('counts different addresses in different buckets', async () => {
    await run(10, { method: 'POST', path: '/auth/login' });
    await limiter.check(ctx({ method: 'POST', path: '/auth/login', address: '10.0.0.2' }));
    expect(store.counters.get(`rl:auth:${ip('10.0.0.2')}`)).toBe(1);
  });

  it('applies the global ceiling of 100 per 10 seconds by default', async () => {
    await run(100, { path: '/anything' });
    await expect(limiter.check(ctx({ path: '/anything' }))).rejects.toThrow('Global rate limit exceeded');
    expect(store.windows.get(`rl:global:${ip('10.0.0.1')}`)).toBe(10);
  });

  it('takes a custom global ceiling, or none', async () => {
    const tight = createRateLimiter({ store: new SpyStore(), keySalt: SALT, global: { max: 2, windowSeconds: 5 } });
    await tight.check(ctx());
    await tight.check(ctx());
    await expect(tight.check(ctx())).rejects.toThrow('Global rate limit');

    const spy = new SpyStore();
    const none = createRateLimiter({ store: spy, keySalt: SALT, global: false });
    for (let i = 0; i < 500; i++) await none.check(ctx());
    expect(spy.counters.size).toBe(0);
  });

  it('limits a scoped rule per scope, and one scope cannot spend the budget of another', async () => {
    const busy = '/hooks/src1/events';
    await run(300, { method: 'POST', path: busy });
    await expect(limiter.check(ctx({ method: 'POST', path: busy }))).rejects.toThrow('webhook');
    expect(store.counters.get(`rl:hook-delivery:${ip('10.0.0.1')}:src1`)).toBe(301);

    await limiter.check(ctx({ method: 'POST', path: '/hooks/src2/events' }));
    expect(store.counters.get(`rl:hook-delivery:${ip('10.0.0.1')}:src2`)).toBe(1);
  });

  it('keeps a sender with no scope of its own under the per-IP ceiling only', async () => {
    await run(400, { method: 'POST', path: '/hooks/shared' });
    expect([...store.counters.keys()].some((key) => key.startsWith('rl:hook-delivery:'))).toBe(false);
    expect(store.counters.has(`rl:global:${ip('10.0.0.1')}`)).toBe(false);
    expect(store.counters.get(`rl:hook-delivery-ip:${ip('10.0.0.1')}`)).toBe(400);
  });

  it('replaces the global per-IP ceiling on a route that carries its own', async () => {
    for (let i = 0; i < 200; i++) await limiter.check(ctx({ method: 'POST', path: `/hooks/s${i}/events` }));
    expect(store.counters.has(`rl:global:${ip('10.0.0.1')}`)).toBe(false);
    expect(store.counters.get(`rl:hook-delivery-ip:${ip('10.0.0.1')}`)).toBe(200);
  });

  it('limits an action per item, and per address across items for rules that also count by address', async () => {
    const path = '/items/01ITEM00000000000000000001/report';
    await run(10, { method: 'POST', path });
    await expect(limiter.check(ctx({ method: 'POST', path }))).rejects.toThrow('reports');
    await limiter.check(ctx({ method: 'POST', path: '/items/01ITEM00000000000000000002/report' }));
    await limiter.check(ctx({ method: 'GET', path: '/items/01ITEM00000000000000000001' }));
    expect(store.counters.get(`rl:report:${ip('10.0.0.1')}:01ITEM00000000000000000002`)).toBe(1);
  });

  it('matches only the paths a rule names, and nothing else', async () => {
    await run(60, { method: 'GET', path: '/search' });
    await expect(limiter.check(ctx({ method: 'GET', path: '/search/' }))).rejects.toThrow('searches');
    await limiter.check(ctx({ method: 'GET', path: '/search-settings' }));
    await limiter.check(ctx({ method: 'GET', path: '/other' }));
    expect(store.counters.get(`rl:search:${ip('10.0.0.1')}`)).toBe(61);
  });

  it('counts a `keyBy: scope` bucket by the scope alone, and nothing without a scope', async () => {
    const from = (address: string, path: string) => ctx({ method: 'POST', path, address });
    await limiter.check(from('10.0.0.1', '/t/a'));
    await limiter.check(from('10.0.0.2', '/t/a'));
    await expect(limiter.check(from('10.0.0.3', '/t/a'))).rejects.toThrow('ceiling reached');
    await limiter.check(from('10.0.0.1', '/t/b'));
    await limiter.check(from('10.0.0.1', '/t/'));
    expect([...store.counters.keys()].filter((key) => key.startsWith('rl:ceiling')).sort()).toEqual(['rl:ceiling:a', 'rl:ceiling:b']);
  });

  it('counts a `keyBy: network` bucket by the /64 of an IPv6 address, and IPv4 by the address', async () => {
    const from = (address: string) => ctx({ method: 'POST', path: '/public/contact', address });
    for (let i = 0; i < 10; i++) await limiter.check(from(`2001:db8:1:2:${i}:aaaa:bbbb:cccc`));
    await expect(limiter.check(from('2001:db8:1:2:ffff:ffff:ffff:ffff'))).rejects.toThrow('messages');
    await limiter.check(from('2001:db8:1:3::1'));
    expect(store.counters.get(`rl:contact:${networkKey('2001:db8:1:3::1', SALT)}`)).toBe(1);
    await limiter.check(from('10.0.0.5'));
    await limiter.check(from('10.0.0.6'));
    expect(store.counters.get(`rl:contact:${ip('10.0.0.5')}`)).toBe(1);
    expect(store.counters.get(`rl:contact:${ip('10.0.0.6')}`)).toBe(1);
    await limiter.check(from('::ffff:10.0.0.7'));
    expect(store.counters.get(`rl:contact:${ip('10.0.0.7')}`)).toBe(1);
  });

  it('never puts a raw client IP in a store key', async () => {
    await limiter.check(ctx({ method: 'POST', path: '/auth/login' }));
    expect(store.counters.size).toBeGreaterThan(0);
    for (const key of store.counters.keys()) expect(key).not.toContain('10.0.0.1');
    expect(store.counters.has(`rl:auth:${ip('10.0.0.1')}`)).toBe(true);
  });

  it('keys by the salt it is given', async () => {
    const other = new SpyStore();
    await createRateLimiter({ store: other, rules, keySalt: 'another-salt' }).check(ctx({ method: 'POST', path: '/auth/login' }));
    expect(other.counters.has(`rl:auth:${ipKey('10.0.0.1', 'another-salt')}`)).toBe(true);
    expect(ipKey('10.0.0.1', 'another-salt')).not.toBe(ip('10.0.0.1'));
  });

  it('resolves the client IP with the given options', async () => {
    const trusting = createRateLimiter({ store, rules, keySalt: SALT, clientIp: { trustedProxyHops: 1 } });
    await trusting.check(ctx({ method: 'POST', path: '/auth/login', headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } }));
    expect(store.counters.has(`rl:auth:${ip('203.0.113.9')}`)).toBe(true);
    await limiter.check(ctx({ method: 'POST', path: '/auth/login', headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } }));
    expect(store.counters.has(`rl:auth:${ip('10.0.0.1')}`)).toBe(true);
  });
});

describe('consumeKeyed', () => {
  it('counts a key the caller proved, and reports what the RateLimit headers say', async () => {
    const limiter = createRateLimiter({ store: new SpyStore(), keySalt: SALT });
    const first = await limiter.consumeKeyed('api-key', 'key-1', 2, 1);
    expect(first).toEqual({ limit: 2, remaining: 1, resetSeconds: 10, limited: false });
    const second = await limiter.consumeKeyed('api-key', 'key-1', 2, 1);
    expect(second.remaining).toBe(0);
    expect(second.limited).toBe(false);
    const third = await limiter.consumeKeyed('api-key', 'key-1', 2, 1);
    expect(third.limited).toBe(true);
    expect(third.remaining).toBe(0);
    expect((await limiter.consumeKeyed('api-key', 'key-2', 2, 1)).limited).toBe(false);
  });

  it('uses the key `rl:<name>:<key>`', async () => {
    const store = new SpyStore();
    await createRateLimiter({ store, keySalt: SALT }).consumeKeyed('api-key', 'abc', 10, 1);
    expect([...store.counters.keys()]).toEqual(['rl:api-key:abc']);
  });
});

describe('MemoryRateLimitStore', () => {
  it('counts within a fixed window and starts over when it ends', async () => {
    let now = 1_000_000;
    const store = new MemoryRateLimitStore(() => now);
    expect(await store.hit('k', 10)).toEqual({ count: 1, ttlSeconds: 10 });
    now += 4_000;
    expect(await store.hit('k', 10)).toEqual({ count: 2, ttlSeconds: 6 });
    now += 5_999;
    expect((await store.hit('k', 10)).count).toBe(3);
    now += 1;
    expect(await store.hit('k', 10)).toEqual({ count: 1, ttlSeconds: 10 });
  });

  it('keeps keys apart, and clear() forgets them', async () => {
    const store = new MemoryRateLimitStore();
    await store.hit('a', 60);
    await store.hit('a', 60);
    expect((await store.hit('b', 60)).count).toBe(1);
    store.clear();
    expect((await store.hit('a', 60)).count).toBe(1);
  });

  it('drives a limiter end to end with a fake clock', async () => {
    let now = 0;
    const limiter = createRateLimiter({
      store: new MemoryRateLimitStore(() => now), keySalt: SALT, global: { max: 2, windowSeconds: 10 },
    });
    await limiter.check(ctx());
    await limiter.check(ctx());
    await expect(limiter.check(ctx())).rejects.toBeInstanceOf(TooManyRequestsError);
    now += 10_000;
    await limiter.check(ctx());
  });
});

describe('keys and prefixes', () => {
  it('gives the same IP the same key and different IPs different keys', () => {
    expect(ipKey('10.0.0.1', SALT)).toBe(ipKey('10.0.0.1', SALT));
    expect(ipKey('10.0.0.1', SALT)).not.toBe(ipKey('10.0.0.2', SALT));
    expect(ipKey('10.0.0.1', SALT)).toMatch(/^[a-f0-9]{24}$/);
  });

  it('groups an address by its network: IPv4 by /24, IPv6 by /64, an IPv4-mapped IPv6 as IPv4', () => {
    const n = (address: string) => networkKey(address, SALT);
    expect(n('203.0.113.1')).toBe(n('203.0.113.250'));
    expect(n('203.0.113.1')).not.toBe(n('203.0.114.1'));
    expect(n('2001:db8:aaaa:bbbb:1:2:3:4')).toBe(n('2001:db8:aaaa:bbbb:ffff::1'));
    expect(n('2001:DB8:AAAA:BBBB::1')).toBe(n('2001:db8:aaaa:bbbb:0:0:0:2'));
    expect(n('2001:db8:aaaa:bbbb::1')).not.toBe(n('2001:db8:aaaa:bbbc::1'));
    expect(n('::ffff:203.0.113.9')).toBe(n('203.0.113.77'));
    expect(n('fe80::1%eth0')).toBe(n('fe80::2'));
    expect(n('203.0.113.1')).toMatch(/^[a-f0-9]{24}$/);
    expect(n('203.0.113.1')).not.toBe(ipKey('203.0.113.1', SALT));
    expect(n('unknown')).toBe(n('unknown'));
    expect(n('unknown')).not.toBe(n('203.0.113.1'));
  });

  it('exposes the network prefix', () => {
    expect(networkPrefix('203.0.113.9')).toBe('203.0.113.0/24');
    expect(networkPrefix('2001:db8:1:2:3:4:5:6')).toBe('2001:0db8:0001:0002::/64');
    expect(networkPrefix('::ffff:203.0.113.9')).toBe('203.0.113.0/24');
    expect(networkPrefix('unknown')).toBe('raw:unknown');
  });

  it('keys a visitor by IPv4 as is (mapped included) and any other IPv6 by its /64', () => {
    expect(visitorKey('10.0.0.5', SALT)).toBe(ipKey('10.0.0.5', SALT));
    expect(visitorKey('10.0.0.6', SALT)).not.toBe(visitorKey('10.0.0.5', SALT));
    expect(visitorKey('::ffff:10.0.0.7', SALT)).toBe(ipKey('10.0.0.7', SALT));
    expect(visitorKey('::ffff:a00:7', SALT)).toBe(ipKey('10.0.0.7', SALT));
    expect(visitorKey('2001:db8:1:2:3::1', SALT)).toBe(visitorKey('2001:db8:1:2:9::2', SALT));
    expect(visitorKey('2001:db8:1:2::1', SALT)).toBe(networkKey('2001:db8:1:2::1', SALT));
    expect(visitorKey('unknown', SALT)).toBe(ipKey('unknown', SALT));
  });
});
