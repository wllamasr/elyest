/** Where cached values live. Values are JSON-serialisable data; `undefined` means "missing" and is never stored. */
export interface CacheStore {
  /** The value stored under `key`, or `undefined` when it is missing or expired. */
  get(key: string): Promise<unknown | undefined>;
  /** Stores `value` under `key` for `ttlMs` milliseconds. */
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  /** Removes `key`. Removing a missing key is not an error. */
  delete(key: string): Promise<void>;
  /** Removes every entry this store owns. */
  clear(): Promise<void>;
}

/** Throws a `TypeError` unless `value` is a positive integer. */
export function assertPositiveInteger(value: unknown, what: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${what} must be a positive integer, got ${String(value)}`);
  }
}

/** Options of `MemoryStore`. */
export interface MemoryStoreOptions {
  /** The most entries kept; the least recently used one is evicted beyond it. Default `10_000`. */
  maxEntries?: number;
  /** Clock in milliseconds, for tests. Default `Date.now`. */
  now?: () => number;
}

interface Entry {
  value: unknown;
  expiresAt: number;
}

/** In-process store: bounded (LRU eviction), with per-entry TTL expired lazily. Values are copied on the way in and out. */
export class MemoryStore implements CacheStore {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
    assertPositiveInteger(this.maxEntries, 'MemoryStore maxEntries');
    this.now = options.now ?? Date.now;
  }

  /** The number of entries held, expired ones included until they are touched or evicted. */
  get size(): number {
    return this.entries.size;
  }

  async get(key: string): Promise<unknown | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Mark as most recently used
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.value);
  }

  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    assertPositiveInteger(ttlMs, 'The cache ttl');
    if (value === undefined) return;
    const copy = structuredClone(value);
    this.entries.delete(key);
    this.entries.set(key, { value: copy, expiresAt: this.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }
}

/** The smallest Redis client `RedisStore` needs. Bun's `RedisClient` has this `send` method. */
export interface RedisLike {
  send(command: string, args: string[]): Promise<unknown>;
}

/** Options of `RedisStore`. */
export interface RedisStoreOptions {
  /** The connected client. The store never closes it: whoever created it owns its connection. */
  client: RedisLike;
  /** Prepended to every key, e.g. `myapp:cache:`. Required: `clear()` removes only the keys under it. */
  prefix: string;
  /** The `COUNT` hint of each `SCAN` page used by `clear()`. Default `500`. */
  scanCount?: number;
}

const escapeGlob = (text: string): string => text.replace(/[\\*?[\]]/g, (char) => `\\${char}`);

/** Redis-backed store. Values are JSON-encoded; every key lives under `prefix`, and `clear()` never touches other keys. */
export class RedisStore implements CacheStore {
  private readonly client: RedisLike;
  private readonly prefix: string;
  private readonly scanCount: number;

  constructor(options: RedisStoreOptions) {
    if (!options || typeof options.client?.send !== 'function') {
      throw new TypeError('RedisStore needs a client with a send(command, args) method, e.g. new RedisClient(url) from Bun');
    }
    if (typeof options.prefix !== 'string' || options.prefix.length === 0) {
      throw new TypeError('RedisStore needs a non-empty prefix such as "myapp:cache:", so clear() can never delete keys it does not own');
    }
    this.client = options.client;
    this.prefix = options.prefix;
    this.scanCount = options.scanCount ?? 500;
    assertPositiveInteger(this.scanCount, 'RedisStore scanCount');
  }

  async get(key: string): Promise<unknown | undefined> {
    const raw = await this.client.send('GET', [this.prefix + key]);
    if (raw === null || raw === undefined) return undefined;
    try {
      return JSON.parse(String(raw));
    } catch {
      // A value this store did not write: treat it as missing
      return undefined;
    }
  }

  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    assertPositiveInteger(ttlMs, 'The cache ttl');
    if (value === undefined) return;
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return;
    await this.client.send('SET', [this.prefix + key, encoded, 'PX', String(ttlMs)]);
  }

  async delete(key: string): Promise<void> {
    await this.client.send('DEL', [this.prefix + key]);
  }

  async clear(): Promise<void> {
    const match = `${escapeGlob(this.prefix)}*`;
    let cursor = '0';
    do {
      const reply = (await this.client.send('SCAN', [cursor, 'MATCH', match, 'COUNT', String(this.scanCount)])) as [unknown, unknown];
      cursor = String(reply[0]);
      const keys = (reply[1] as unknown[]).map(String).filter((key) => key.startsWith(this.prefix));
      if (keys.length) await this.client.send('DEL', keys);
    } while (cursor !== '0');
  }
}
