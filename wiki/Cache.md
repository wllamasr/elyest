# Cache

`@elyest/cache` stores computed values for a while so you do not compute them twice. You use it from your own code through `CacheService` (including `wrap`, which also protects you from stampedes), and you cache whole answers of GET routes with `@CacheResponse`. Values live in memory by default; a Redis store shares them between processes. Use it when a result is expensive and may be a little stale.

```sh
bun add @elyest/cache
```

```ts
import { Controller, Get, Injectable, Public, createApp } from '@elyest/core';
import { CacheModule, CacheResponse, CacheService } from '@elyest/cache';

@Injectable()
class Prices {
  constructor(private readonly cache: CacheService) {}

  current(symbol: string) {
    return this.cache.wrap(`price:${symbol}`, async () => ({ symbol, value: await fetchPrice(symbol) }), 5_000);
  }
}

@Controller('/catalog')
class Catalog {
  @Get()
  @Public()
  @CacheResponse({ ttl: 30_000 })
  list() {
    return [{ id: 1, name: 'Keyboard' }];
  }
}

const app = await createApp({
  modules: [CacheModule.forRoot({ ttl: 60_000 })],
  controllers: [Catalog],
  providers: [Prices],
});
```

## CacheService

`CacheModule` is global by default, so you inject `CacheService` anywhere.

| Method | Description |
| --- | --- |
| `get<T>(key)` | The value, or `undefined` when it is missing or expired. |
| `set(key, value, ttl?)` | Stores `value` for `ttl` milliseconds (default: the module's `ttl`). |
| `delete(key)` | Removes one key. |
| `clear()` | Removes every entry of the store. |
| `wrap<T>(key, load, ttl?)` | Returns the cached value, or calls `load()` once and stores its result. |

`undefined` means "missing", so it is never stored: `set(key, undefined)` does nothing and a `load` that returns `undefined` is returned but not cached. Values must be JSON-serialisable data.

### wrap

```ts
const user = await cache.wrap(`user:${id}`, () => users.find(id), 10_000);
```

- Concurrent calls for the same key share one `load()`. A hundred requests that miss at the same moment cause one query, not a hundred.
- A `load()` that rejects is not cached, and the next call tries again.
- If `load()` succeeds but storing the value fails (a value the store cannot hold, or a store error), `wrap` still returns the loaded value and logs a warning when you gave the module a `logger`.
- The store holds a copy: changing the object you got back does not change the cache.

## Stores

Pass `store` to `CacheModule.forRoot`. Without it you get a `MemoryStore`.

### MemoryStore

```ts
import { CacheModule, MemoryStore } from '@elyest/cache';

CacheModule.forRoot({ store: new MemoryStore({ maxEntries: 5_000 }) });
```

It is bounded: beyond `maxEntries` (default `10_000`) the least recently used entry is evicted. Entries expire by TTL, checked when they are read. Values are copied on the way in and out. It lives in one process, so each instance of your app has its own cache.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxEntries` | `number` | `10_000` | Most entries kept (positive integer). |
| `now` | `() => number` | `Date.now` | Clock in milliseconds, for tests. |

### RedisStore

`RedisStore` talks to any client that has `send(command, args)`. Bun's built-in `RedisClient` does, so there is no extra dependency.

```ts
import { RedisClient } from 'bun';
import { CacheModule, RedisStore } from '@elyest/cache';

const redis = new RedisClient(Bun.env.REDIS_URL!);

CacheModule.forRoot({ store: new RedisStore({ client: redis, prefix: 'myapp:cache:' }) });
```

Values are JSON-encoded and written with `SET key value PX ttl`. Every key lives under `prefix`, and `clear()` removes only keys under it, using `SCAN` and `DEL` in batches. It never runs `FLUSHDB`. The store does not own the client: you create it, and you close it.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `client` | `RedisLike` | required | Anything with `send(command: string, args: string[]): Promise<unknown>`. |
| `prefix` | `string` | required | Prepended to every key, for example `myapp:cache:`. Must not be empty. |
| `scanCount` | `number` | `500` | The `COUNT` hint of each `SCAN` page used by `clear()`. |

### Your own store

Implement `CacheStore`: four async methods over JSON-serialisable values.

```ts
import type { CacheStore } from '@elyest/cache';

class DiskStore implements CacheStore {
  async get(key: string): Promise<unknown | undefined> { /* ... */ }
  async set(key: string, value: unknown, ttlMs: number): Promise<void> { /* ... */ }
  async delete(key: string): Promise<void> { /* ... */ }
  async clear(): Promise<void> { /* ... */ }
}
```

`get` returns `undefined` for a missing or expired key.

## Module options

```ts
CacheModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService<AppConfig>) => ({
    store: new RedisStore({ client: redis, prefix: `${config.get('APP_NAME')}:cache:` }),
    ttl: 30_000,
  }),
});
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `store` | `CacheStore` | new `MemoryStore` | Where values live. |
| `ttl` | `number` | `60_000` | Default TTL in milliseconds (positive integer). |
| `logger` | `Logger` | none | Gets a warning when a value loaded by `wrap` could not be stored. |
| `global` | `boolean` | `true` | Make `CacheService` and `CacheInterceptor` injectable everywhere. |

`forRootAsync` takes `imports`, `inject`, `global` and a `useFactory` that returns `{ store?, ttl?, logger? }` (it may be async). The module provides and exports `CacheService` and `CacheInterceptor`. The tokens `CACHE_STORE`, `CACHE_TTL` and `CACHE_LOGGER` give access to the store, the default TTL and the logger.

## HTTP response caching

`@CacheResponse` on a controller method caches the answer of that route. It adds `CacheInterceptor` to the route, which runs after access checks and guards and wraps the handler and `@Serialize`, so what is cached is the answer already serialised. See [Guards and Interceptors](Guards-and-Interceptors) and [Request Pipeline](Request-Pipeline).

```ts
@Get('/:id')
@Authenticated()
@CacheResponse({ ttl: 10_000, key: (context) => `profile:${(context.user as { id: string }).id}:${context.request.url}` })
profile() { /* ... */ }
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `ttl` | `number` | module `ttl` | TTL in milliseconds for this route. |
| `key` | `(context: ExecutionContext) => string` | URL-based key | The cache key of a request. Required unless the route is `@Public()`. |

The rules exist so that a cache never leaks one user's answer to another:

- **Only GET routes.** A `@CacheResponse` on any other method stops the app at boot.
- **Not public means you write the key.** On a route that is not `@Public()` (see [Access Control](Access-Control)), you must pass `key`, and it must include the principal. Without it the app stops at boot. A key that ignores the user is your decision to make; the framework cannot check it.
- **Signed-in requests skip the cache.** `authenticate` also runs on `@Public()` routes, so a public handler can answer differently for each user. With the default key, a request that has a principal (`context.user` is set) is neither served from the cache nor stored in it: only anonymous answers are cached. If you pass your own `key`, you take over this responsibility, and the key must include whatever the answer depends on.
- **Default key for public routes.** The method, the URL path and the query string with its parameters sorted, prefixed with `elyest:http:`. `?a=1&b=2` and `?b=2&a=1` share an entry; a different query is a different entry. Headers are not part of the key, so do not use it on a public route whose answer depends on a header.
- **Never cached:** a `Response`, a `ReadableStream`, a `Blob`, an `ArrayBuffer` or typed array, `null` and `undefined`. An answer is also not cached when the handler set a non-200 status, added or changed a response header (a cache hit would lose it), or wrote a cookie, whether through `set.headers['set-cookie']` or the cookie jar (`ctx.cookie.name.set(...)`).
- If the store fails or the answer cannot be stored, the request is still answered from the handler.

## Errors and boot checks

| Problem | Result |
| --- | --- |
| `ttl` is not a positive integer in `forRoot` or `@CacheResponse` | `TypeError` when the module or route is declared. |
| `ttl` from `forRootAsync` is not a positive integer | `createApp` rejects with a `TypeError`. |
| `forRootAsync` without `useFactory` | `TypeError`. |
| `ttl` passed to `set` or `wrap` is not a positive integer | `TypeError`. |
| `MemoryStore` with `maxEntries` that is not a positive integer | `TypeError`. |
| `RedisStore` without a client or with an empty `prefix` | `TypeError`. |
| `@CacheResponse` on a route that is not GET | `createApp` rejects with `BootError`. |
| `@CacheResponse` on a route that is not `@Public()` and has no `key` | `createApp` rejects with `BootError`. |
