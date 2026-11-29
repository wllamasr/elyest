import {
  APP_ROUTES,
  BootError,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  Reflector,
  optional,
  SetMetadata,
  UseInterceptors,
  type DynamicModule,
  type ExecutionContext,
  type Interceptor,
  type Logger,
  type ModuleImport,
  type Provider,
  type RouteRecord,
  type Token,
} from '@elyest/core';
import { MemoryStore, assertPositiveInteger, type CacheStore } from './stores';

/** The default TTL of entries (milliseconds) when none is given. */
const DEFAULT_TTL = 60_000;

/** Options of `CacheModule.forRoot`. */
export interface CacheModuleOptions {
  /** Where values live. Default: a new bounded `MemoryStore`. */
  store?: CacheStore;
  /** Default TTL in milliseconds, a positive integer. Default `60_000`. */
  ttl?: number;
  /** Receives a message when a freshly loaded value could not be stored (the value is still returned). Default: no logging. */
  logger?: Logger;
  /** Make `CacheService` and `CacheInterceptor` injectable in every module. Default `true`. */
  global?: boolean;
}

/** What the factory of `CacheModule.forRootAsync` returns. */
export interface CacheModuleSettings {
  store?: CacheStore;
  ttl?: number;
  logger?: Logger;
}

/** Options of `CacheModule.forRootAsync`. */
export interface CacheModuleAsyncOptions {
  /** Modules whose exports the factory needs. */
  imports?: ModuleImport[];
  /** Tokens passed to the factory. */
  inject?: Token[];
  /** Builds the store and the default TTL, typically from `ConfigService`. */
  useFactory: (...args: any[]) => CacheModuleSettings | Promise<CacheModuleSettings>;
  /** Make `CacheService` and `CacheInterceptor` injectable in every module. Default `true`. */
  global?: boolean;
}

/** The store behind `CacheService`. */
export const CACHE_STORE = new InjectionToken<CacheStore>('elyest:cache:store');
/** The default TTL (milliseconds) of `CacheService`. */
export const CACHE_TTL = new InjectionToken<number>('elyest:cache:ttl');
/** The optional logger of `CacheService`. */
export const CACHE_LOGGER = new InjectionToken<Logger | undefined>('elyest:cache:logger');
const CACHE_SETTINGS = new InjectionToken<CacheModuleSettings>('elyest:cache:settings');

/** Reads, writes and memoises values in the configured store. Keys are plain strings; `undefined` is never stored. */
@Injectable()
export class CacheService {
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(CACHE_STORE) private readonly store: CacheStore,
    @Inject(CACHE_TTL) private readonly defaultTtl: number,
    private readonly logger?: Logger,
  ) {}

  /** The value stored under `key`, or `undefined` when it is missing or expired. */
  get<T = unknown>(key: string): Promise<T | undefined> {
    return this.store.get(key) as Promise<T | undefined>;
  }

  /** Stores `value` for `ttl` milliseconds (default: the module's `ttl`). Storing `undefined` does nothing. */
  async set(key: string, value: unknown, ttl?: number): Promise<void> {
    const effective = ttl ?? this.defaultTtl;
    assertPositiveInteger(effective, 'The cache ttl');
    if (value === undefined) return;
    await this.store.set(key, value, effective);
  }

  /** Removes `key`. */
  delete(key: string): Promise<void> {
    return this.store.delete(key);
  }

  /** Removes every entry of the store. */
  clear(): Promise<void> {
    return this.store.clear();
  }

  /**
   * The cached value of `key`, or the result of `load()`, stored for next time. Concurrent calls for the same key share
   * one `load()`. A rejected `load()` is not cached, and a result of `undefined` is returned but not stored.
   */
  wrap<T>(key: string, load: () => Promise<T>, ttl?: number): Promise<T> {
    const effective = ttl ?? this.defaultTtl;
    assertPositiveInteger(effective, 'The cache ttl');
    const running = this.inflight.get(key);
    if (running) return running as Promise<T>;
    const task = (async () => {
      const cached = await this.store.get(key);
      if (cached !== undefined) return cached as T;
      const value = await load();
      if (value !== undefined) {
        try {
          await this.store.set(key, value, effective);
        } catch (error) {
          // The value is good; only caching it failed
          this.logger?.warn(`[elyest] cache: could not store "${key}"`, { message: (error as Error)?.message });
        }
      }
      return value;
    })();
    this.inflight.set(key, task);
    const release = () => {
      if (this.inflight.get(key) === task) this.inflight.delete(key);
    };
    task.then(release, release);
    return task;
  }
}

/* --------------------------------------------------------- HTTP caching */

/** Options of `@CacheResponse`. */
export interface CacheResponseOptions {
  /** TTL in milliseconds for this route. Default: the module's `ttl`. */
  ttl?: number;
  /**
   * The cache key of a request. Required unless the route is `@Public()`: include the principal (e.g. `context.user`)
   * so one user's answer is never served to another.
   */
  key?: (context: ExecutionContext) => string;
}

const CACHE_RESPONSE_KEY = Symbol('elyest:cache:response');
const KEY_PREFIX = 'elyest:http:';

/** Caches the (serialised) answer of a GET route. Public routes are keyed by URL; any other route must pass `key`. */
export function CacheResponse(options: CacheResponseOptions = {}): MethodDecorator {
  if (options.ttl !== undefined) assertPositiveInteger(options.ttl, '@CacheResponse ttl');
  if (options.key !== undefined && typeof options.key !== 'function') throw new TypeError('@CacheResponse key must be a function');
  const settings = SetMetadata(CACHE_RESPONSE_KEY, Object.freeze({ ...options }));
  const intercept = UseInterceptors(CacheInterceptor);
  return ((target: object, propertyKey: string | symbol, descriptor: PropertyDescriptor) => {
    (settings as MethodDecorator)(target, propertyKey, descriptor);
    (intercept as MethodDecorator)(target, propertyKey, descriptor);
  }) as MethodDecorator;
}

/** Default key of a public route: method, path and the query string with its parameters sorted. */
function defaultKey(context: ExecutionContext): string {
  const url = new URL(context.request.url);
  url.searchParams.sort();
  return `${KEY_PREFIX}${context.route.method} ${url.pathname}?${url.searchParams.toString()}`;
}

/** Answers that must never be cached: raw responses, streams, binary bodies and empty results. */
function isCacheable(result: unknown): boolean {
  if (result === null || result === undefined) return false;
  if (typeof result !== 'object') return typeof result !== 'function' && typeof result !== 'symbol' && typeof result !== 'bigint';
  return !(
    result instanceof Response ||
    result instanceof ReadableStream ||
    result instanceof Blob ||
    result instanceof ArrayBuffer ||
    ArrayBuffer.isView(result)
  );
}

const snapshotHeaders = (http: any): string => JSON.stringify(Object.entries(http?.set?.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * Whether the handler left the answer as plain data: a cached copy would lose a non-200 status, a header the handler added
 * or changed (compared with `before`), and any cookie written through the cookie jar (`set.cookie`).
 */
function answerIsPlain(http: any, before: string): boolean {
  const set = http?.set;
  if (!set) return true;
  if (set.status !== undefined && set.status !== 200 && set.status !== 'OK') return false;
  if (set.cookie && Object.keys(set.cookie).length > 0) return false;
  return snapshotHeaders(http) === before;
}

/** The interceptor behind `@CacheResponse`. Checks every cached route at boot and serves repeated GETs from the store. */
@Injectable()
export class CacheInterceptor implements Interceptor {
  private readonly reflector = new Reflector();

  constructor(
    private readonly cache: CacheService,
    @Inject(APP_ROUTES) private readonly routes: readonly RouteRecord[],
  ) {}

  /** Refuses wiring that could leak answers between users: non-GET routes, and non-public routes without a `key`. */
  onModuleInit(): void {
    for (const route of this.routes) {
      const options = this.reflector.get<CacheResponseOptions>(CACHE_RESPONSE_KEY, route.handler);
      if (!options) continue;
      const at = `${route.controller.name}.${String(route.handlerName)}`;
      if (route.method !== 'get') {
        throw new BootError(`@CacheResponse on ${at} (${route.method.toUpperCase()} ${route.fullPath}): only GET routes can be cached.`);
      }
      if (route.access.kind !== 'public' && !options.key) {
        throw new BootError(
          `@CacheResponse on ${at} (${route.fullPath}) needs a "key" function because the route is not @Public(): ` +
            `without a key that includes the principal, the cache would serve one user's answer to another.`,
        );
      }
    }
  }

  async intercept(context: ExecutionContext, next: () => Promise<unknown>): Promise<unknown> {
    const options = this.reflector.get<CacheResponseOptions>(CACHE_RESPONSE_KEY, context.getHandler());
    if (!options) return next();
    // Public routes still see the principal; the default key does not include it, so a signed-in request skips the cache.
    if (!options.key && context.user !== undefined && context.user !== null) return next();
    const key = options.key ? options.key(context) : defaultKey(context);
    try {
      const hit = await this.cache.get(key);
      if (hit !== undefined) return hit;
    } catch {
      // A failing store must not take the route down: answer from the handler
    }
    const before = snapshotHeaders(context.http);
    const result = await next();
    if (isCacheable(result) && answerIsPlain(context.http, before)) {
      try {
        await this.cache.set(key, result, options.ttl);
      } catch {
        // Not JSON-clonable, or the store is down: the answer is still correct, just not cached
      }
    }
    return result;
  }
}

/* --------------------------------------------------------------- module */

function moduleOf(providers: Provider[], imports: ModuleImport[] | undefined, global: boolean | undefined): DynamicModule {
  return {
    module: CacheModule,
    global: global ?? true,
    imports,
    providers: [
      ...providers,
      {
        provide: CacheService,
        useFactory: (store: CacheStore, ttl: number, logger?: Logger) => new CacheService(store, ttl, logger),
        inject: [CACHE_STORE, CACHE_TTL, optional(CACHE_LOGGER)],
      },
      CacheInterceptor,
    ],
    exports: [CacheService, CacheInterceptor],
  };
}

/** Caching as a module: `CacheService` for your own code and `@CacheResponse` for GET routes. Memory store by default. */
@Module({})
export class CacheModule {
  /** Registers the cache with static options. A `ttl` that is not a positive integer throws a `TypeError`. */
  static forRoot(options: CacheModuleOptions = {}): DynamicModule {
    const ttl = options.ttl ?? DEFAULT_TTL;
    assertPositiveInteger(ttl, 'CacheModule ttl');
    return moduleOf(
      [
        { provide: CACHE_STORE, useValue: options.store ?? new MemoryStore() },
        { provide: CACHE_TTL, useValue: ttl },
        { provide: CACHE_LOGGER, useFactory: () => options.logger },
      ],
      undefined,
      options.global,
    );
  }

  /** Registers the cache with settings built by a factory. Invalid settings make `createApp` reject. */
  static forRootAsync(options: CacheModuleAsyncOptions): DynamicModule {
    if (!options || typeof options.useFactory !== 'function') {
      throw new TypeError('CacheModule.forRootAsync({ useFactory }) needs a useFactory that returns { store?, ttl? }');
    }
    return moduleOf(
      [
        { provide: CACHE_SETTINGS, useFactory: options.useFactory, inject: options.inject ?? [] },
        { provide: CACHE_STORE, useFactory: (settings: CacheModuleSettings) => settings?.store ?? new MemoryStore(), inject: [CACHE_SETTINGS] },
        { provide: CACHE_LOGGER, useFactory: (settings: CacheModuleSettings) => settings?.logger, inject: [CACHE_SETTINGS] },
        {
          provide: CACHE_TTL,
          useFactory: (settings: CacheModuleSettings) => {
            const ttl = settings?.ttl ?? DEFAULT_TTL;
            assertPositiveInteger(ttl, 'CacheModule ttl');
            return ttl;
          },
          inject: [CACHE_SETTINGS],
        },
      ],
      options.imports,
      options.global,
    );
  }
}
