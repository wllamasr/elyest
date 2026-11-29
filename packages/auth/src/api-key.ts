import { createHash, randomBytes } from 'node:crypto';
import { invalidCredential, readHeader, type AuthStrategy } from './strategy';

/** The SHA-256 hex digest of an API key: what an app stores and what `apiKeyStrategy` hands to `find`. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Makes a new API key (32 random bytes, base64url, optionally `prefix_`-prefixed) and its hash. Show the key once; store the hash. */
export function generateApiKey(prefix?: string): { key: string; hash: string } {
  const key = `${prefix ? `${prefix}_` : ''}${randomBytes(32).toString('base64url')}`;
  return { key, hash: hashApiKey(key) };
}

export interface ApiKeyStrategyOptions {
  /** Header that carries the key. Default `'x-api-key'`. */
  header?: string;
  /** Looks up the principal that owns the key hash. Return `undefined` or `null` for an unknown key (answered 401). */
  find: (keyHash: string, context: any) => unknown | Promise<unknown>;
}

/** Authenticates requests that carry an API key in a header; `find` only ever sees the key's SHA-256 hash. */
export function apiKeyStrategy(options: ApiKeyStrategyOptions): AuthStrategy {
  if (!options || typeof options.find !== 'function') throw new TypeError('apiKeyStrategy({ find }) needs a find function that looks up a key hash');
  const header = (options.header ?? 'x-api-key').toLowerCase();
  return {
    name: 'api-key',
    async authenticate(context) {
      const key = readHeader(context, header);
      if (key === undefined) return undefined;
      const principal = await options.find(hashApiKey(key), context);
      if (principal === undefined || principal === null) throw invalidCredential('ApiKey', 'Invalid API key');
      return principal;
    },
  };
}
