# Security Helpers

`@elyest/core/security` is a set of small, dependency-free building blocks: rate limiting, client IP resolution, startup checks for secrets, sealed secrets, encryption, redaction, a CSRF guard and body limits. `createApp` already uses the CSRF guard and the body limits for you (see [HTTP Security](HTTP-Security)); everything else you wire in yourself.

```ts
import { createApp } from '@elyest/core';
import { createRateLimiter, MemoryRateLimitStore } from '@elyest/core/security';

const limiter = createRateLimiter({
  store: new MemoryRateLimitStore(),
  keySalt: process.env.RATE_LIMIT_SALT!,
  clientIp: { trustedProxyHops: 1 },
});

const app = await createApp({
  modules: [],
  beforeHandle: [(context) => limiter.check(context)],
});
```

## Rate limiting

`createRateLimiter(options: RateLimiterOptions): RateLimiter` builds a fixed-window limiter. `limiter.check(context)` counts the request against a global per-IP ceiling and every matching rule. When a limit is exceeded it throws `TooManyRequestsError` (429, see [Error Handling](Error-Handling)). Plug it into `createApp` with `beforeHandle`, as above.

Counters never contain a visitor address: the IP is hashed with `keySalt` first (see [Key helpers](#key-helpers)).

### Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `store` | `RateLimitStore` | required | Where the counters live. |
| `keySalt` | `string` | required | Salt hashed with every IP before it becomes a key. An empty value makes `createRateLimiter` throw. |
| `rules` | `RateLimitRule[]` | `[]` | Extra limits for specific routes. |
| `global` | `{ max: number; windowSeconds: number } \| false` | `{ max: 100, windowSeconds: 10 }` | Coarse per-IP ceiling for every request. `false` turns it off. |
| `clientIp` | `ClientIpOptions` | none | How the client IP is resolved. See [Client IP](#client-ip). |

### Rules

A `RateLimitRule` limits the routes it matches.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Part of the store key (`rl:<name>:...`). |
| `matches` | `(method: string, path: string) => boolean` | required | Which requests the rule applies to. |
| `max` | `number` | required | Requests allowed per window. |
| `windowSeconds` | `number` | required | Window length. |
| `message` | `string` | `Too many requests. Try again later.` | Message of the 429. |
| `scope` | `(path: string) => string \| undefined` | none | Extra key material from the path, so one resource cannot use up another's budget. |
| `keyBy` | `'ip' \| 'scope' \| 'network'` | `'ip'` | What the counter is keyed by (below). |
| `replacesGlobal` | `boolean` | `false` | A matching rule with this flag skips the global ceiling. |

`keyBy` values:

- `ip`: one counter per client IP (plus `scope`, when the rule gives one).
- `scope`: one counter per `scope` value, whoever calls. A ceiling on the resource. When `scope` returns nothing the request is not counted by this rule.
- `network`: one counter per network. IPv4 addresses count as they are; IPv6 addresses are grouped by /64, so one subscriber cannot get a fresh bucket for each address.

```ts
const limiter = createRateLimiter({
  store: new MemoryRateLimitStore(),
  keySalt: process.env.RATE_LIMIT_SALT!,
  global: { max: 200, windowSeconds: 10 },
  rules: [
    {
      name: 'login',
      matches: (method, path) => method === 'POST' && path === '/auth/login',
      max: 5,
      windowSeconds: 60,
      message: 'Too many login attempts.',
      replacesGlobal: true,
    },
    {
      name: 'export',
      matches: (method, path) => method === 'GET' && path.startsWith('/projects/'),
      scope: (path) => path.split('/')[2],
      keyBy: 'scope',
      max: 30,
      windowSeconds: 60,
    },
  ],
});
```

The 429 thrown by `check` carries no `Retry-After` header. If you need one, use `consumeKeyed`, which reports the seconds left.

### `consumeKeyed`

`limiter.consumeKeyed(name, key, max, windowSeconds)` makes one hit on a counter keyed by something the caller proved, such as an API key id. It never throws for a limit; it returns a `KeyedLimitOutcome` you turn into an error or headers.

```ts
import { TooManyRequestsError } from '@elyest/core/errors';

const outcome = await limiter.consumeKeyed('api-key', apiKeyId, 1000, 3600);
if (outcome.limited) {
  throw new TooManyRequestsError('Quota exceeded', {
    headers: { 'Retry-After': String(outcome.resetSeconds) },
  });
}
```

`KeyedLimitOutcome` has `limit`, `remaining`, `resetSeconds` (seconds until the window resets) and `limited`. The store key is `rl:<name>:<key>`.

### Key helpers

| Function | Returns |
| --- | --- |
| `ipKey(ip, salt)` | Salted SHA-256 of the address, cut to 24 hex characters. |
| `networkPrefix(ip)` | The network of an address: IPv4 by /24 (`203.0.113.0/24`), IPv6 by /64, an IPv4-mapped IPv6 address as the IPv4 it carries. Text that is not an address becomes `raw:<text>`. |
| `networkKey(ip, salt)` | `ipKey` of the address's `networkPrefix`. |
| `visitorKey(ip, salt)` | The key used for `keyBy: 'network'`: IPv4 as is (a mapped one as its IPv4), any other IPv6 by its /64. |

### Stores

`MemoryRateLimitStore` keeps counters in the process. It is right for one instance and for tests. Run several instances and each one counts separately, so use a shared store. `new MemoryRateLimitStore(now?)` accepts a clock function (milliseconds) for tests, and `clear()` forgets every counter. Expired entries are swept every 1000 hits.

A store implements one method:

```ts
interface RateLimitStore {
  hit(key: string, windowSeconds: number): Promise<{ count: number; ttlSeconds: number }>;
}
```

`hit` increments the counter for `key` and returns the new count with the seconds left in the window. The first hit starts the window. Here is a store on Bun's built-in Redis client (any client with `incr`, `expire` and `ttl` works the same way):

```ts
import { RedisClient } from 'bun';
import type { RateLimitStore } from '@elyest/core/security';

export class RedisRateLimitStore implements RateLimitStore {
  constructor(private readonly redis = new RedisClient(process.env.REDIS_URL)) {}

  async hit(key: string, windowSeconds: number) {
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, windowSeconds);
    let ttl = await this.redis.ttl(key);
    if (ttl < 0) {
      // The key lost its expiry (a crash between incr and expire): restart the window
      await this.redis.expire(key, windowSeconds);
      ttl = windowSeconds;
    }
    return { count, ttlSeconds: ttl };
  }
}
```

If your store throws, `check` throws too and the request fails with a 500. Decide in the store whether to fail open or closed.

## Client IP

`getClientIp(context, options?: ClientIpOptions): string` resolves the real client address. Forwarding headers can be forged, so none is trusted unless you configure it. With no options it returns the socket address, or `'unknown'` when there is none.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `edgeSecret` | `string` | none | Shared secret of your trusted edge. `X-Edge-Client-IP` is honoured only when `X-Edge-Secret` matches it. |
| `trustCloudflare` | `boolean` | `false` | Trust `CF-Connecting-IP`. Turn on only when the origin is reachable through Cloudflare alone. |
| `trustedProxyHops` | `number` | `0` | Number of trusted proxies in front of the app. The client is that many entries from the end of `X-Forwarded-For`. |

The order is: edge header, then Cloudflare, then `X-Forwarded-For`, then the socket. A wrong `trustedProxyHops` lets clients choose their own IP, so count your proxies exactly.

`isFromEdge(presented, edgeSecret?)` returns true when the presented `X-Edge-Secret` equals your secret (constant-time comparison). Without a configured secret nothing is trusted.

`getRequestHost(request, { edgeSecret? })` returns the host the client asked for. It uses `X-Forwarded-Host` only when `X-Edge-Secret` matches, otherwise the `Host` header, otherwise the host of `request.url`, otherwise `null`.

```ts
import { getClientIp, getRequestHost, isFromEdge } from '@elyest/core/security';

const ip = getClientIp(context, { edgeSecret: process.env.EDGE_SECRET });
const host = getRequestHost(request, { edgeSecret: process.env.EDGE_SECRET });
const trusted = isFromEdge(request.headers.get('x-edge-secret'), process.env.EDGE_SECRET);
```

## Secrets

Check secrets at startup so a placeholder never reaches production.

| Function | Description |
| --- | --- |
| `isWeakSecret(value, minLength = 32)` | True when the value is missing, shorter than `minLength`, or a known placeholder such as `secret` or `changeme`. |
| `findSecretProblems(values, spec?)` | Returns a list of problem messages (empty when valid). |
| `assertStrongSecrets(values, spec)` | Throws in production when there is a problem. Elsewhere it only warns. |

`SecretsSpec` options:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `required` | `string[]` | `[]` | Names that must be set to a strong value. |
| `optional` | `string[]` | `[]` | Names that may be absent but must be strong when set. |
| `minLength` | `number` | `32` | Minimum length of a strong secret. |

`assertStrongSecrets` also takes `production: boolean` (required) and `warn?: (message: string) => void` (default: `console.warn` with a `[SECURITY]` prefix).

```ts
import { assertStrongSecrets } from '@elyest/core/security';

assertStrongSecrets(process.env, {
  required: ['SESSION_SECRET', 'RATE_LIMIT_SALT'],
  optional: ['WEBHOOK_SECRET'],
  production: process.env.NODE_ENV === 'production',
});
```

The error message lists the names of the offending variables, never their values.

### Signing keys

A key that signs or verifies (an HMAC, a JWT `HS*` secret, a message signature) must be random bytes, not just long. `signingKeyProblem(key, minBytes = 32)` takes a string or a `Uint8Array` and returns why the key is unfit, or `undefined` when it is fine:

| Answer | When |
| --- | --- |
| `the key must have at least 32 bytes` | Fewer than `minBytes` bytes. |
| `the key is a pattern, not random bytes` | Blank, or fewer than 8 distinct byte values (repeated characters, zeros). |
| `the key is a placeholder value` | A known placeholder such as `your-secret-key-change-in-production`. |

```ts
import { BootError } from '@elyest/core';
import { signingKeyProblem } from '@elyest/core/security';

const problem = signingKeyProblem(settings.signingKey);
if (problem) throw new BootError(`signingKey: ${problem}`);
```

The answer never contains the key. [Auth](Auth) and [Microservices](Microservices) refuse weak keys with it at boot.

## Sealed secrets

`createSecretSealer(options: SealerOptions): SecretSealer` protects credentials your app keeps on someone's behalf, such as a customer's API token. The envelope is `v1:<keyId>:<nonce>:<ciphertext+tag>` (AES-256-GCM, with a key derived per key id). It supports key rotation and binds each secret to its owner.

```ts
import { createSecretSealer } from '@elyest/core/security';

const sealer = createSecretSealer({
  keys: { k2: process.env.SEAL_KEY_2!, k1: process.env.SEAL_KEY_1! },
  currentKeyId: 'k2',
  production: process.env.NODE_ENV === 'production',
});

const sealed = sealer.seal('sk_live_abc', `user:${userId}`);
const plain = sealer.open(sealed, `user:${userId}`);
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `keys` | `Record<string, string>` | required | Every key that may open an envelope, by id. Ids are 1 to 16 letters, digits, `_` or `-`. |
| `currentKeyId` | `string` | required | The id new seals are written under. It must exist in `keys`. |
| `context` | `string` | `elyest-sealed-secret` | Salt that separates this use of your keys from any other. Changing it makes old envelopes unreadable. |
| `production` | `boolean` | `false` | When true, weak or placeholder keys are refused. |

`sealer.keyId` is the id new seals use.

### Associated data

The second argument of `seal` and `open` is the associated data: a string that names the owner (`user:42`, `tenant:acme:smtp`). It is authenticated but not stored. An envelope opens only with the same value it was sealed with, so one customer's secret cannot be moved onto another record. Empty or blank associated data is refused.

### Key rotation

1. Add the new key to `keys` and set `currentKeyId` to its id. Keep the old key in the map.
2. New seals use the new key. Old envelopes still open, because the key id is written in the envelope.
3. Re-seal stored values when convenient (`open` then `seal`), and remove the old key once nothing uses it.

An envelope with a key id that is not in `keys` fails with an unknown key id error.

### Errors

Every failure throws `SealedSecretError` (`name: 'SealedSecretError'`): a bad key id, a missing current key, empty plaintext, blank associated data, a malformed or unsupported envelope, an unknown key id, and a wrong key, wrong owner or tampered envelope. The message never contains the secret or a key.

## Encryption

`createEncryptor({ key })` encrypts strings with AES-256-GCM. The key is derived from the passphrase with scrypt and a fresh random salt for each payload. The payload looks like `v1:<salt>:<iv>:<tag>:<ciphertext>` in hex. Use it for data you own. For credentials kept on someone's behalf, prefer [sealed secrets](#sealed-secrets).

```ts
import { createEncryptor } from '@elyest/core/security';

const encryptor = createEncryptor({ key: process.env.ENCRYPTION_KEY! });
const payload = encryptor.encrypt('hello');
encryptor.isEncrypted(payload); // true
encryptor.decrypt(payload); // 'hello'
```

| Method | Description |
| --- | --- |
| `encrypt(text)` | Always encrypts; a fresh salt and IV each call. Throws `EncryptionError` for a non-string. |
| `decrypt(payload)` | Throws `EncryptionError` for a malformed payload, a wrong key or a tampered payload. |
| `isEncrypted(value)` | True when the value has the shape of a payload. It does not prove the payload can be decrypted. |

`createEncryptor` throws `EncryptionError` when the key is missing or empty. It does not check key strength; run `assertStrongSecrets` on the passphrase.

`maskKey(key, visibleEndChars = 4)` shortens a key for display. It keeps a `prefix_` and the last characters: `maskKey('sk_live_abcd1234')` gives `sk_live_***1234`. A key whose last part is no longer than `visibleEndChars` is fully starred.

## Redaction

`redactSensitive(value)` returns a copy of `value` with sensitive fields replaced by `REDACTED` (`'[redacted]'`), safe for logs and stored responses. Use it before you log a request body.

```ts
import { redactSensitive, isSensitiveKey, REDACTED } from '@elyest/core/security';

redactSensitive({ user: 'ana', email: 'ana@example.com', nested: { password: 'x' } });
// { user: 'ana', email: REDACTED, nested: { password: REDACTED } }

isSensitiveKey('x_customer_email'); // true
isSensitiveKey('ip_address'); // false
```

`isSensitiveKey(key)` ignores case and the separators `_`, `-`, `.` and spaces, then matches the whole key: a list of exact names (`email`, `phone`, `password`, `apiKey`, `authorization`, `cookie`, `cardNumber`, `cvv`...), a few prefixes (`address...`), and suffixes such as `...email`, `...password`, `...secret`, `...accessToken`. The plain key `name` is not sensitive on purpose.

The walk is bounded so a hostile payload cannot make it expensive: depth over 6, more than 500 nodes, or arrays over 50 items are cut and replaced with `'[truncated]'`. Primitives and `Date` values pass through unchanged.

## CSRF guard

`createCsrfGuard(options?: CsrfOptions): (request: Request) => Response | undefined` is the origin check `createApp` runs for you. Use it directly outside `createApp`, for example in a plain Elysia app. It returns a 403 `Response`, or `undefined` to let the request pass.

```ts
import { createCsrfGuard } from '@elyest/core/security';

const csrf = createCsrfGuard({ allowedOrigins: ['https://admin.example.com'] });
const refusal = csrf(request);
if (refusal) return refusal;
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedOrigins` | `string[]` | `[]` | Extra origins (exact match, such as `https://admin.example.com`) allowed to make state-changing requests. |
| `exemptPathPrefixes` | `string[]` | `[]` | Path prefixes that skip the check, for server-to-server callbacks that use no cookie. |
| `edgeSecret` | `string` | none | Lets a forwarded host be trusted when comparing with the Origin. |

The rules are described in [HTTP Security](HTTP-Security#csrf-origin-check).

## Body limits

`createBodyLimits(options?: BodyLimitOptions): BodyLimits` is the size check behind `bodyLimit`. `createApp` builds one for you and registers every `@UploadLimit`. Build your own only outside `createApp`. Each instance keeps its own state.

```ts
import { createBodyLimits } from '@elyest/core/security';

const limits = createBodyLimits({ jsonBytes: 256 * 1024, uploadBytes: 10 * 1024 * 1024 });
limits.registerRoute('POST', '/avatars/:id', 2 * 1024 * 1024);

const refusal = limits.guard(request); // 411, 413 or undefined
const ceiling = limits.maxRequestBodyBytes(); // for Bun's maxRequestBodySize
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `jsonBytes` | `number` | 1 MB | Limit for non-upload bodies (JSON, urlencoded, text). Never below 64 KB. |
| `uploadBytes` | `number` | 5 MB | Largest file in a multipart upload. The multipart overhead is added. |
| `multipartOverheadBytes` | `number` | 1 MB | Room for boundaries, part headers and extra form fields. |

`BodyLimits` methods:

| Method | Description |
| --- | --- |
| `registerRoute(method, path, uploadBytes)` | Sets the multipart limit of one route (the overhead is added). `:id` segments match any one segment. Throws when `uploadBytes` is not a positive whole number. |
| `routeUploadLimit(method, pathname)` | The limit a route declared, overhead included, or `null`. |
| `uploadLimitBytes()` | Default multipart limit: `uploadBytes` plus overhead. |
| `jsonLimitBytes()` | Non-upload limit. |
| `maxRequestBodyBytes(explicit?)` | Hard ceiling for the server: never below the upload limit, the JSON limit or the largest route limit. Call it after routes are registered. |
| `limitForContentType(contentType)` | The limit that applies to a content type. |
| `guard(request)` | Answers 413 when the declared `Content-Length` is over the limit, 411 for a multipart request with no `Content-Length` to a route without its own limit, or returns `undefined`. |

See [HTTP Security](HTTP-Security#body-limits) for how this behaves inside `createApp`.

## Errors and boot checks

| Where | What happens |
| --- | --- |
| `createRateLimiter` without `keySalt` | Throws `A rate limiter needs a keySalt`. |
| `limiter.check` over a limit | Throws `TooManyRequestsError` (429). |
| `assertStrongSecrets` in production | Throws one `Error` listing every problem. |
| `createSecretSealer`, `seal`, `open` | Throw `SealedSecretError`. |
| `createEncryptor`, `encrypt`, `decrypt` | Throw `EncryptionError`. |
| `registerRoute` with a bad size | Throws an `Error`. |
