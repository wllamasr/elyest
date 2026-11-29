# Auth

`@elyest/auth` answers two questions for every request: who is calling, and may they do this. It gives you JWT and API key strategies, a permission authorizer for `@Authorize`, a `JwtService` to issue tokens, and password hashing. `AuthModule` plugs into the app through DI, so `createApp` needs no `authenticate` or `authorizer` option. Use it when you want sound defaults instead of writing token checks yourself.

```sh
bun add @elyest/auth
```

```ts
import { Authorize, Authenticated, Controller, Get, Public, CurrentUser, createApp } from '@elyest/core';
import { AuthModule, JwtService, createJwtService, jwtStrategy } from '@elyest/auth';

@Controller('/notes')
class NoteController {
  @Get('/')
  @Authenticated()
  list(@CurrentUser() user: { sub: string }) {
    return { owner: user.sub };
  }

  @Get('/write')
  @Authorize('notes:write')
  write() {
    return { ok: true };
  }

  @Get('/health')
  @Public()
  health() {
    return { up: true };
  }
}

const app = await createApp({
  modules: [
    AuthModule.forRootAsync({
      inject: [JwtService],
      useFactory: (verifier: JwtService) => ({ strategies: [jwtStrategy({ verifier })] }),
    }),
  ],
  providers: [{ provide: JwtService, useFactory: () => createJwtService({ secret: process.env.JWT_SECRET!, issuer: 'my-app' }) }],
  controllers: [NoteController],
});
```

A request with `Authorization: Bearer <token>` becomes the user (the token's claims). `@Authorize('notes:write')` passes when the claims hold `permissions: ['notes:write']`. A missing token is a 401 on `@Authenticated` and `@Authorize` routes, and anonymous on `@Public` ones.

## How it plugs into core

`AuthModule` is global. It provides `AuthService` and registers it under the `AUTHENTICATOR` and `AUTHORIZER` tokens, as described in [Access Control](Access-Control#authentication-from-a-module). Giving `createApp` an `authenticate` or `authorizer` option next to `AuthModule` is a boot error.

`AuthModule.forRoot(options)` takes the options directly. `AuthModule.forRootAsync({ imports, inject, useFactory })` builds them from other providers, for example `ConfigService` from [Config](Config):

```ts
AuthModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    strategies: [jwtStrategy({ secret: config.getOrThrow('JWT_SECRET'), issuer: 'my-app' })],
  }),
});
```

`AuthService` implements `Authenticator` and `Authorizer`. You can inject it, and `getApplicationContext(app).get(AuthService)` returns it.

### `AuthModule` options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `strategies` | `AuthStrategy[]` | required | Tried in order. At least one. |
| `authorize` | `(user, requirement, context) => boolean \| Promise<boolean>` | none | Replaces the permission check. You choose the shape of the requirement. |
| `permissionsOf` | `(user) => Iterable<string> \| undefined` | reads `user.permissions` | Where the default authorizer finds the permissions of a user. |

## Strategy order

`AuthService.authenticate` tries the strategies in the order you list them:

- A strategy that finds no credential returns `undefined` or `null`. The next one is tried.
- A strategy that finds a valid credential returns the principal. That is the user.
- A strategy that finds an invalid credential (expired, bad signature, unknown key) throws a 401. No other strategy is tried, so a bad bearer token is never rescued by a valid API key.
- When no strategy finds a credential, the result is `null` and core answers 401 on protected routes.

A 401 from a strategy carries a `WWW-Authenticate` header such as `Bearer error="invalid_token"`. Its message never contains the token or the key.

## JWT strategy

`jwtStrategy(options)` reads a token, verifies it with `jose`, and returns the claims (or what `validate` returns) as the user. It always requires the `exp` claim and never accepts `alg: none`.

Choose exactly one way to verify:

```ts
// A JwtService (or anything with verify(token))
jwtStrategy({ verifier: jwtService });

// A shared secret: HS256 by default
jwtStrategy({ secret: process.env.JWT_SECRET!, issuer: 'my-app', audience: 'my-api' });

// A public key (PEM, KeyObject, CryptoKey or JWK): algorithms are required
jwtStrategy({ publicKey: pem, algorithms: ['ES256'] });

// A remote key set (https only): algorithms are required
jwtStrategy({ jwksUrl: 'https://login.example.com/.well-known/jwks.json', algorithms: ['RS256'] });

// A key resolver you built, such as jose's createLocalJWKSet
jwtStrategy({ jwks: createLocalJWKSet(keys), algorithms: ['ES256'] });
```

`algorithms` is an allow-list. A token signed with another algorithm is a 401. HMAC algorithms are refused with a public key, and public-key algorithms with a secret.

### Where the token comes from

| `from` | Reads |
| --- | --- |
| not set | `Authorization: Bearer <token>`. Another scheme (`Basic`, ...) counts as no credential. |
| `{ cookie: 'session' }` | The raw value of that cookie. |
| `{ header: 'x-token' }` | The raw value of that header. |

An empty value (`Bearer ` with nothing after it) is an invalid credential, not an absent one.

### Choosing the user

By default the user is the token's claims. `validate` maps them to your own principal, for example by loading it from the database. Returning `null` or `undefined` refuses the token with a 401:

```ts
jwtStrategy({
  verifier: jwtService,
  validate: async (claims) => (await users.findById(claims.sub as string)) ?? null,
});
```

If the key set cannot be loaded (a network failure or a 5xx from the JWKS endpoint), the error is not a 401: it surfaces as a 500 and is logged, because the token itself may be fine.

### `jwtStrategy` options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `from` | `{ cookie: string } \| { header: string }` | bearer header | Where the token travels. |
| `verifier` | `{ verify(token) }` | none | A `JwtService` or compatible object. Any error it throws is a 401. Cannot be combined with `algorithms`, `issuer`, `audience` or `clockTolerance`: set those on the `JwtService`. |
| `secret` | `string \| Uint8Array` | none | Shared secret. See [the secret rule](#secret-rule). |
| `publicKey` | `JwtKey` | none | Public key for RS, PS, ES or EdDSA tokens. |
| `jwksUrl` | `string \| URL` | none | Remote key set. Must be `https:`. |
| `fetch` | `typeof fetch` | global `fetch` | Fetch used for `jwksUrl`, useful in tests. |
| `jwks` | `JWTVerifyGetKey` | none | A ready key resolver. |
| `algorithms` | `string[]` | `['HS256']` with `secret` | Accepted algorithms. Required with a public key or a key set. |
| `issuer` | `string \| string[]` | none | Required `iss`. |
| `audience` | `string \| string[]` | none | Required `aud`. |
| `clockTolerance` | `number` | `5` | Seconds of clock difference tolerated. |
| `validate` | `(claims, context) => principal \| null` | the claims | Maps the claims to the user. |

`JwtKey` is `string | KeyObject | CryptoKey | JWK | Uint8Array`; a string is read as a PEM. `JwtClaims` is the claims type, and `JwtSource` the type of `from`.

## `JwtService`

`JwtService` signs and verifies tokens, with or without the rest of the module. It is a plain class: you build it with `createJwtService(options)` and provide it yourself, which keeps the options in your hands:

```ts
const providers = [
  {
    provide: JwtService,
    inject: [ConfigService],
    useFactory: (config: ConfigService) => createJwtService({ secret: config.getOrThrow('JWT_SECRET'), issuer: 'my-app', expiresIn: '1h' }),
  },
];
```

```ts
const token = await jwtService.sign({ permissions: ['notes:write'] }, { subject: user.id, expiresIn: '7d' });
const claims = await jwtService.verify(token); // throws a 401 UnauthorizedError when it is not valid
```

| Method | Returns |
| --- | --- |
| `sign(payload, { expiresIn?, subject? })` | The compact JWT, with `exp`, `iat`, and the configured `iss` and `aud`. `expiresIn` is a jose time string (`'15m'`, `'7d'`) or seconds. |
| `verify(token)` | The claims. Any failure is an `UnauthorizedError` whose message does not contain the token. |

For an asymmetric pair, give `privateKey`, `publicKey` and `algorithm`. Without a `privateKey` the service can only verify, and `sign` throws a `TypeError`.

### `createJwtService` options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `secret` | `string \| Uint8Array` | none | HS secret. See [the secret rule](#secret-rule). Give this or `publicKey`. |
| `privateKey` | `JwtKey` | none | Signs tokens (asymmetric algorithms). |
| `publicKey` | `JwtKey` | none | Verifies tokens (asymmetric algorithms). |
| `algorithm` | `string` | `'HS256'` with a secret | Required with a key pair. |
| `issuer` | `string` | none | Written to `iss` and required on verify. |
| `audience` | `string` | none | Written to `aud` and required on verify. |
| `expiresIn` | `string \| number` | `'15m'` | Default token lifetime. |
| `clockTolerance` | `number` | `5` | Seconds of clock difference tolerated on verify. |

`verify` also requires `exp`. `SignOptions` is the type of the second argument of `sign`.

## Secret rule

A shared secret is refused with a `BootError` unless it has at least 32 bytes, at least 8 distinct byte values, is not only whitespace, and is not a known placeholder (checked on the UTF-8 text of a `Uint8Array` too). Repeated characters, all spaces and all zeros fail. The message never contains the secret. Generate one with `openssl rand -base64 48`.

## API keys

`apiKeyStrategy({ find, header? })` reads a key from a header (`x-api-key` by default). Your app stores only hashes: `find` receives the SHA-256 hex hash of the key, never the key. `undefined` or `null` from `find` is an unknown key and a 401.

```ts
import { generateApiKey, hashApiKey, apiKeyStrategy } from '@elyest/auth';

// When you create a key: show `key` to its owner once, store `hash`
const { key, hash } = generateApiKey('svc');
await apiKeys.insert({ hash, ownerId: 'svc-1' });

AuthModule.forRoot({
  strategies: [apiKeyStrategy({ find: async (keyHash) => (await apiKeys.findByHash(keyHash))?.owner })],
});
```

`generateApiKey(prefix?)` returns 32 random bytes as base64url, with an optional `prefix_`, plus its hash. `hashApiKey(key)` hashes a key you already hold. A database lookup by hash leaks nothing useful through timing, because an attacker cannot choose a key that has a given hash.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `find` | `(keyHash, context) => principal \| undefined \| Promise<...>` | required | Looks up the owner of a key hash. |
| `header` | `string` | `'x-api-key'` | Header that carries the key. |

## Authorization

`AuthService.authorize` judges `@Authorize(requirement)`. The requirement must be a permission name or a `Rule` tree built with `And` and `Or`. Permissions come from `permissionsOf(user)`, which by default reads `user.permissions` when it is an array or a `Set`, and finds none otherwise.

```ts
@Authorize(And('notes:write', Or('notes:delete', 'admin')))
```

Any other requirement, such as `{ roles: ['admin'] }`, throws a `TypeError` that tells you to pass a permission name or a `Rule`, or to give `AuthModule` an `authorize` function. The app answers 500 for it, so you find the mistake in the first test. With an `authorize` function, you judge every requirement yourself:

```ts
AuthModule.forRoot({
  strategies,
  authorize: (user, requirement) => (requirement as { roles: string[] }).roles.some((role) => user.roles.includes(role)),
});
```

## Passwords

`hashPassword(password, options?)` hashes with argon2id through `Bun.password`. `verifyPassword(password, hash)` checks a password against a stored hash.

```ts
const hash = await hashPassword(input.password); // store this
const ok = await verifyPassword(input.password, user.passwordHash);
```

`hashPassword` throws a `TypeError` for an empty password. `verifyPassword` returns `false` for an empty password, a wrong one, or a hash it cannot read; it never throws. `HashPasswordOptions` has `memoryCost` (KiB) and `timeCost` (iterations); both default to Bun's argon2id defaults.

## Writing your own strategy

An `AuthStrategy` is `{ name, authenticate(context) }`. The context is the Elysia context: `context.request`, `context.cookie`, `context.headers`.

```ts
import { UnauthorizedError } from '@elyest/core/errors';
import type { AuthStrategy } from '@elyest/auth';

export const sessionStrategy = (sessions: SessionStore): AuthStrategy => ({
  name: 'session',
  async authenticate(context) {
    const id = context.cookie?.sid?.value;
    if (!id) return undefined; // no credential: try the next strategy
    const session = await sessions.find(id);
    if (!session) {
      throw new UnauthorizedError('Invalid session', { headers: { 'WWW-Authenticate': 'Cookie' } }); // invalid: stop here
    }
    return session.user;
  },
});
```

Follow the contract: `undefined` or `null` for an absent credential, the principal for a valid one, a thrown `UnauthorizedError` for an invalid one. Never put the credential in the message.

## Errors and boot checks

| Problem | Result |
| --- | --- |
| `AuthModule` has no strategy (or a strategy without `authenticate`) | `createApp` rejects with a `BootError`: `AuthModule needs at least one strategy ...` |
| A weak HS secret (see [the secret rule](#secret-rule)) in `jwtStrategy` or `createJwtService` | `BootError` when the strategy or service is built; with `forRootAsync` that is during `createApp`, which rejects. |
| `jwtStrategy` without exactly one of `verifier`, `secret`, `publicKey`, `jwksUrl`, `jwks` | `TypeError` when declared |
| `jwtStrategy` with `verifier` plus `algorithms`, `issuer`, `audience` or `clockTolerance` | `TypeError` when declared |
| A public key or key set without `algorithms`, or `none`, or HMAC algorithms with a public key | `TypeError` when declared |
| A `jwksUrl` that is not `https:` | `TypeError` when declared |
| `createJwtService` with an invalid key, algorithm or `expiresIn` | `TypeError` when built |
| `apiKeyStrategy` without `find` | `TypeError` when declared |
| `forRootAsync` without `useFactory` | `TypeError` when declared |
| `createApp` given `authenticate` or `authorizer` next to `AuthModule` | `BootError`: `createApp() has an authenticate option and a module provides AUTHENTICATOR; keep one.` |
| An invalid credential at request time | 401 with `WWW-Authenticate`, a short message, no token in the body |
| A requirement that is not a permission name or a `Rule`, without an `authorize` option | `TypeError`, answered as 500 |
| The remote key set cannot be loaded | Error surfaced as 500 and logged |
