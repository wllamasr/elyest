import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { Authenticated, BootError, Controller, Ctx, Get, Injectable, Module, Post, Public, Query, createApp, getApplicationContext } from '@elyest/core';
import {
  CacheModule,
  CacheResponse,
  CacheService,
  MemoryStore,
  RedisStore,
  type CacheStore,
  type RedisLike,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };
const req = (path: string, init: RequestInit = {}) => new Request(`http://localhost${path}`, init);

/** A fake Redis that implements exactly the commands RedisStore sends, with SCAN paged by `pageSize`. */
class FakeRedis implements RedisLike {
  readonly data = new Map<string, { value: string; px?: number }>();
  private snapshot: string[] = [];
  readonly calls: Array<{ command: string; args: string[] }> = [];
  constructor(private readonly pageSize = 2) {}

  async send(command: string, args: string[]): Promise<unknown> {
    this.calls.push({ command, args });
    switch (command) {
      case 'GET':
        return this.data.get(args[0]!)?.value ?? null;
      case 'SET': {
        expect(args[2]).toBe('PX');
        this.data.set(args[0]!, { value: args[1]!, px: Number(args[3]) });
        return 'OK';
      }
      case 'DEL': {
        let removed = 0;
        for (const key of args) if (this.data.delete(key)) removed++;
        return removed;
      }
      case 'SCAN': {
        const offset = Number(args[0]);
        expect(args[1]).toBe('MATCH');
        const pattern = args[2]!;
        expect(pattern.endsWith('*')).toBe(true);
        const prefix = pattern.slice(0, -1).replace(/\\(.)/g, '$1');
        // Like Redis, iterate a stable view: deleting keys between pages must not skip any
        if (offset === 0) this.snapshot = [...this.data.keys()].sort();
        const keys = this.snapshot;
        const page = keys.slice(offset, offset + this.pageSize);
        const next = offset + this.pageSize >= keys.length ? 0 : offset + this.pageSize;
        return [String(next), page.filter((key) => this.data.has(key) && key.startsWith(prefix))];
      }
      default:
        throw new Error(`unexpected command ${command}`);
    }
  }
}

describe('MemoryStore', () => {
  it('expires entries by TTL using the injected clock', async () => {
    let now = 1_000;
    const store = new MemoryStore({ now: () => now });
    await store.set('a', { n: 1 }, 100);
    now = 1_099;
    expect(await store.get('a')).toEqual({ n: 1 });
    now = 1_100;
    expect(await store.get('a')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('evicts the least recently used entry beyond maxEntries', async () => {
    const store = new MemoryStore({ maxEntries: 2 });
    await store.set('a', 1, 1000);
    await store.set('b', 2, 1000);
    await store.get('a'); // a is now more recent than b
    await store.set('c', 3, 1000);
    expect(await store.get('b')).toBeUndefined();
    expect(await store.get('a')).toBe(1);
    expect(await store.get('c')).toBe(3);
    expect(store.size).toBe(2);
  });

  it('returns copies so callers cannot corrupt the cache', async () => {
    const store = new MemoryStore();
    const original = { list: [1, 2] };
    await store.set('k', original, 1000);
    original.list.push(99);
    const first = (await store.get('k')) as { list: number[] };
    first.list.push(100);
    expect(await store.get('k')).toEqual({ list: [1, 2] });
  });

  it('rejects impossible options', () => {
    expect(() => new MemoryStore({ maxEntries: 0 })).toThrow(TypeError);
    expect(() => new MemoryStore({ maxEntries: 1.5 })).toThrow(TypeError);
  });
});

describe('CacheService', () => {
  const service = (store: CacheStore = new MemoryStore(), ttl = 1000) => new CacheService(store, ttl);

  it('gets, sets, deletes and clears', async () => {
    const cache = service();
    await cache.set('a', 1);
    await cache.set('b', 2);
    expect(await cache.get<number>('a')).toBe(1);
    await cache.delete('a');
    expect(await cache.get('a')).toBeUndefined();
    await cache.clear();
    expect(await cache.get('b')).toBeUndefined();
  });

  it('never stores undefined', async () => {
    const set = mock(async () => {});
    const cache = service({ get: async () => undefined, set, delete: async () => {}, clear: async () => {} });
    await cache.set('a', undefined);
    expect(await cache.wrap('b', async () => undefined)).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });

  it('wrap loads once and then serves the cached value', async () => {
    const cache = service();
    const load = mock(async () => ({ id: 1 }));
    expect(await cache.wrap('k', load)).toEqual({ id: 1 });
    expect(await cache.wrap('k', load)).toEqual({ id: 1 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('wrap shares one in-flight load between concurrent callers', async () => {
    const cache = service();
    let release!: (value: string) => void;
    const load = mock(() => new Promise<string>((resolve) => (release = resolve)));
    const calls = [cache.wrap('k', load), cache.wrap('k', load), cache.wrap('k', load)];
    await Promise.resolve();
    release('done');
    expect(await Promise.all(calls)).toEqual(['done', 'done', 'done']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('wrap does not cache a rejection and clears the in-flight entry', async () => {
    const cache = service();
    let attempts = 0;
    const load = async () => {
      attempts++;
      if (attempts === 1) throw new Error('boom');
      return 'ok';
    };
    await expect(cache.wrap('k', load)).rejects.toThrow('boom');
    expect(await cache.wrap('k', load)).toBe('ok');
    expect(attempts).toBe(2);
  });

  it('wrap still resolves with the loaded value when storing it fails, and logs the problem', async () => {
    const warn = mock(() => {});
    const failing: CacheStore = { get: async () => undefined, set: async () => { throw new Error('store down'); }, delete: async () => {}, clear: async () => {} };
    const cache = new CacheService(failing, 1000, { error: () => {}, warn });
    expect(await cache.wrap('k', async () => 'value')).toBe('value');
    expect(warn).toHaveBeenCalledTimes(1);
    // Without a logger nothing is logged and nothing throws
    expect(await new CacheService(failing, 1000).wrap('k', async () => 'value')).toBe('value');
    // A value the memory store cannot clone
    expect(await service().wrap('fn', async () => ({ f: () => 1 }) as unknown)).toBeDefined();
  });

  it('rejects a ttl that is not a positive integer', async () => {
    const cache = service();
    await expect(cache.set('a', 1, 0)).rejects.toThrow(TypeError);
    expect(() => cache.wrap('a', async () => 1, -5)).toThrow(TypeError);
  });
});

describe('RedisStore', () => {
  it('applies the prefix, JSON-encodes and sends PX with the ttl', async () => {
    const redis = new FakeRedis();
    const store = new RedisStore({ client: redis, prefix: 'app:cache:' });
    await store.set('user:1', { name: 'Ada' }, 2500);
    expect(redis.data.get('app:cache:user:1')).toEqual({ value: '{"name":"Ada"}', px: 2500 });
    expect(await store.get('user:1')).toEqual({ name: 'Ada' });
    expect(await store.get('missing')).toBeUndefined();
    await store.delete('user:1');
    expect(redis.data.size).toBe(0);
  });

  it('clear deletes only prefixed keys, across several SCAN pages', async () => {
    const redis = new FakeRedis(2);
    for (let i = 0; i < 5; i++) redis.data.set(`app:cache:k${i}`, { value: '1' });
    redis.data.set('other:key', { value: 'keep' });
    redis.data.set('app:session:1', { value: 'keep' });
    const store = new RedisStore({ client: redis, prefix: 'app:cache:' });
    await store.clear();
    expect([...redis.data.keys()].sort()).toEqual(['app:session:1', 'other:key']);
    expect(redis.calls.filter((call) => call.command === 'SCAN').length).toBeGreaterThan(1);
    expect(redis.calls.some((call) => call.command === 'FLUSHDB' || call.command === 'FLUSHALL')).toBe(false);
  });

  it('requires a prefix and a client', () => {
    expect(() => new RedisStore({ client: new FakeRedis(), prefix: '' })).toThrow(TypeError);
    expect(() => new RedisStore({ client: {} as RedisLike, prefix: 'x:' })).toThrow(TypeError);
  });

  it('treats a corrupt value as missing', async () => {
    const redis = new FakeRedis();
    redis.data.set('p:k', { value: '{not json' });
    expect(await new RedisStore({ client: redis, prefix: 'p:' }).get('k')).toBeUndefined();
  });
});

describe('CacheModule', () => {
  @Injectable()
  class Consumer {
    constructor(readonly cache: CacheService) {}
  }

  it('forRoot uses a custom store and is global', async () => {
    const store = new MemoryStore();
    @Module({ providers: [Consumer] })
    class Feature {}
    const app = await createApp({ modules: [CacheModule.forRoot({ store, ttl: 5000 }), Feature], logger: silent });
    const consumer = getApplicationContext(app).get(Consumer);
    await consumer.cache.set('a', 1);
    expect(await store.get('a')).toBe(1);
  });

  it('forRootAsync builds the store from a factory', async () => {
    const store = new MemoryStore();
    const app = await createApp({
      modules: [CacheModule.forRootAsync({ useFactory: async () => ({ store, ttl: 100 }) })],
      logger: silent,
    });
    await getApplicationContext(app).get(CacheService).set('b', 2);
    expect(await store.get('b')).toBe(2);
  });

  it('rejects an invalid ttl', async () => {
    expect(() => CacheModule.forRoot({ ttl: 0 })).toThrow(TypeError);
    expect(() => CacheModule.forRoot({ ttl: 1.5 })).toThrow(TypeError);
    await expect(
      createApp({ modules: [CacheModule.forRootAsync({ useFactory: () => ({ ttl: -1 }) })], logger: silent }),
    ).rejects.toThrow(TypeError);
    expect(() => CacheModule.forRootAsync({} as any)).toThrow(TypeError);
  });
});

describe('@CacheResponse', () => {
  const principal = (ctx: any) => {
    const name = ctx.request.headers.get('x-user');
    return name ? { name } : undefined;
  };

  it('serves the second request of a public route from the cache, keyed by sorted query', async () => {
    let calls = 0;
    @Controller('/items')
    class Items {
      @Get()
      @Public()
      @CacheResponse()
      list(@Query('q') q: string) {
        calls++;
        return { q, calls };
      }
    }
    const app = await createApp({ modules: [CacheModule.forRoot()], controllers: [Items], logger: silent });
    const first = await (await app.handle(req('/items?q=a&z=1'))).json();
    const second = await (await app.handle(req('/items?z=1&q=a'))).json();
    expect(first).toEqual({ q: 'a', calls: 1 });
    expect(second).toEqual({ q: 'a', calls: 1 });
    const other = await (await app.handle(req('/items?q=b'))).json();
    expect(other).toEqual({ q: 'b', calls: 2 });
    expect(calls).toBe(2);
  });

  it('refuses an authenticated route without a key', async () => {
    @Controller('/me')
    class Me {
      @Get()
      @Authenticated()
      @CacheResponse()
      me() {
        return {};
      }
    }
    const attempt = createApp({ modules: [CacheModule.forRoot()], controllers: [Me], authenticate: principal, logger: silent });
    await expect(attempt).rejects.toThrow(BootError);
    await expect(attempt).rejects.toThrow('one user\'s answer to another');
  });

  it('gives each user their own answer when the key includes the principal', async () => {
    let calls = 0;
    @Controller('/me')
    class Me {
      @Get()
      @Authenticated()
      @CacheResponse({ key: (ctx) => `me:${(ctx.user as { name: string }).name}` })
      me(@Query('x') _x?: string) {
        calls++;
        return { calls };
      }
    }
    const app = await createApp({ modules: [CacheModule.forRoot()], controllers: [Me], authenticate: principal, logger: silent });
    const as = (name: string) => app.handle(req('/me', { headers: { 'x-user': name } })).then((res) => res.json());
    expect(await as('ada')).toEqual({ calls: 1 });
    expect(await as('bob')).toEqual({ calls: 2 });
    expect(await as('ada')).toEqual({ calls: 1 });
    expect(await as('bob')).toEqual({ calls: 2 });
    expect((await app.handle(req('/me'))).status).toBe(401);
    expect(calls).toBe(2);
  });

  it('refuses a route that is not GET', async () => {
    @Controller('/things')
    class Things {
      @Post()
      @Public()
      @CacheResponse()
      create() {
        return { ok: true };
      }
    }
    await expect(createApp({ modules: [CacheModule.forRoot()], controllers: [Things], logger: silent })).rejects.toThrow(BootError);
  });

  it('never caches a Response, null or a stream', async () => {
    let calls = 0;
    @Controller('/raw')
    class Raw {
      @Get('/response')
      @Public()
      @CacheResponse()
      response() {
        calls++;
        return new Response(`call ${calls}`);
      }
      @Get('/null')
      @Public()
      @CacheResponse()
      nothing() {
        calls++;
        return null;
      }
    }
    const store = new MemoryStore();
    const app = await createApp({ modules: [CacheModule.forRoot({ store })], controllers: [Raw], logger: silent });
    expect(await (await app.handle(req('/raw/response'))).text()).toBe('call 1');
    expect(await (await app.handle(req('/raw/response'))).text()).toBe('call 2');
    await app.handle(req('/raw/null'));
    await app.handle(req('/raw/null'));
    expect(calls).toBe(4);
    expect(store.size).toBe(0);
  });

  it('does not cache an answer that wrote a cookie through the cookie jar', async () => {
    let calls = 0;
    @Controller('/login')
    class Login {
      @Get()
      @Public()
      @CacheResponse()
      start(@Ctx() ctx: any) {
        calls++;
        ctx.cookie.session.set({ value: `s${calls}`, httpOnly: true });
        return { calls };
      }
    }
    const app = await createApp({ modules: [CacheModule.forRoot()], controllers: [Login], logger: silent });
    const first = await app.handle(req('/login'));
    const second = await app.handle(req('/login'));
    expect(first.headers.get('set-cookie')).toContain('session=s1');
    expect(second.headers.get('set-cookie')).toContain('session=s2');
    expect(calls).toBe(2);
  });

  it('does not cache an answer where the handler set response headers', async () => {
    let calls = 0;
    @Controller('/h')
    class Headers_ {
      @Get()
      @Public()
      @CacheResponse()
      get(@Ctx() ctx: any) {
        calls++;
        ctx.set.headers['x-custom'] = `v${calls}`;
        return { calls };
      }
    }
    const app = await createApp({ modules: [CacheModule.forRoot()], controllers: [Headers_], logger: silent });
    expect((await app.handle(req('/h'))).headers.get('x-custom')).toBe('v1');
    expect((await app.handle(req('/h'))).headers.get('x-custom')).toBe('v2');
    expect(calls).toBe(2);
  });

  it('caches only anonymous answers with the default key: a signed-in request bypasses the cache', async () => {
    let calls = 0;
    @Controller('/hello')
    class Hello {
      @Get()
      @Public()
      @CacheResponse()
      hello(@Ctx() ctx: any) {
        calls++;
        return { who: ctx.user?.name ?? 'anonymous', calls };
      }
    }
    const app = await createApp({ modules: [CacheModule.forRoot()], controllers: [Hello], authenticate: principal, logger: silent });
    const as = (name?: string) => app.handle(req('/hello', { headers: name ? { 'x-user': name } : {} })).then((res) => res.json());
    expect(await as()).toEqual({ who: 'anonymous', calls: 1 });
    expect(await as()).toEqual({ who: 'anonymous', calls: 1 });
    // Signed in: not served from the anonymous entry, and does not replace it
    expect(await as('alice')).toEqual({ who: 'alice', calls: 2 });
    expect(await as('alice')).toEqual({ who: 'alice', calls: 3 });
    expect(await as('bob')).toEqual({ who: 'bob', calls: 4 });
    expect(await as()).toEqual({ who: 'anonymous', calls: 1 });
  });

  it('rejects an invalid ttl on the decorator', () => {
    expect(() => CacheResponse({ ttl: 0 })).toThrow(TypeError);
  });
});
