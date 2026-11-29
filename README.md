# elyest

Decorator-based controllers, real dependency injection and a **secure-by-default** HTTP pipeline on top of [Elysia](https://elysiajs.com) and [Bun](https://bun.sh).

```ts
@Controller('/notes')
class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  @Public()
  @Serialize(Note)               // allow-list: only Note's fields leave the server
  list() {
    return this.notes.all();
  }

  @Post()
  @Authorize('notes:write')      // judged by your authorizer
  create(@CurrentUser() user: User, @Body(CreateNote) body: CreateNote) {
    return this.notes.add(user.id, body.text);
  }
}

const app = createApp({ modules: [AppModule], authenticate, authorizer }).listen(3000);
```

elyest is small on purpose: a few hundred lines of core you can read in one sitting, plus a set of security helpers you can use with or without it.

> Status: `0.x`. The API may change between minor versions.

## Install

```sh
bun add elyest elysia reflect-metadata
bun add zod   # or any library whose schemas have `safeParse`
```

`tsconfig.json` needs:

```json
{ "compilerOptions": { "experimentalDecorators": true, "emitDecoratorMetadata": true } }
```

Import `reflect-metadata` once at your entry point (elyest's own entry imports it too).

## What you get

### Secure defaults, enforced at boot

- **Every route declares its access**: `@Public()`, `@Authenticated()` or `@Authorize(requirement)`, on the method or as a class default. A route without one, with two, or using `@Authorize` without an `authorizer` configured **refuses to boot**.
- **`@Serialize(schema)` is an allow-list that fails closed**: a response that does not match its schema is logged and answered with a 500 (`SERIALIZATION_FAILED`). It is never sent raw.
- **Boot fails on wiring mistakes**: missing providers, dependency cycles (with the whole chain), duplicate routes, `..` in paths, `@RawBody` mixed with `@Body`.
- **On every answer, errors and early refusals included**: security headers (`nosniff`, frame options, referrer policy, optional HSTS/CSP) and CORS headers, set in `onRequest`.
- **CSRF origin check** on state-changing requests (on by default), **declared body size limits** checked before the body is read (on by default, per-route `@UploadLimit`), malformed JSON answered 400, unexpected errors answered 500 without their message or stack (unless `exposeErrorDetails`).

### Real dependency injection

- One container **per application**, never a global, so two apps or two tests never share instances.
- Constructor injection by type (`emitDecoratorMetadata`) or by token (`@Inject(token)`, `InjectionToken<T>`), `@Optional()`.
- `useClass`, `useValue`, `useFactory` (with `inject`), `useExisting`; `singleton` and `transient` scopes.
- `overrides` in `createApp` replace any provider (test doubles); `getContainer(app)` reaches the container.
- `onApplicationBootstrap` / `onApplicationShutdown` lifecycle hooks.

### Extension points

- **Guards** (`CanActivate`) and **interceptors** (`intercept(context, next)`, promise-based) at global, class and method level, resolved by DI.
- **`SetMetadata` + `Reflector`** for your own decorators (`@Roles(...)`, `@Feature(...)`).
- **`createParamDecorator`** for custom handler parameters.
- **`authenticate(ctx)`** and **`authorizer(user, requirement, ctx)`**: you decide what a principal and a requirement are. `And`/`Or` and `evaluateRule` help with permission trees.
- **`beforeHandle`** hooks (e.g. a rate limiter) and **`onHttpError`** (e.g. clear session cookies on a 401).

### The request pipeline

```
onRequest: security + CORS headers → CORS preflight → CSRF origin check → body size limit
route:     beforeHandle hooks → authenticate → access (@Public/@Authenticated/@Authorize)
           → guards (global, class, method) → parameters (validated, 422 on failure)
           → interceptors (global, class, method) → handler → @Serialize (fail closed)
```

Parameter resolvers are compiled once at boot; a request runs no metadata lookups.

## Security helpers (`elyest/security`, `elyest/net`, `elyest/webhooks`)

Usable with or without the framework. None of them read `process.env`: you pass configuration in.

| Helper | What it does |
| --- | --- |
| `createRateLimiter({ store, rules, keySalt })` | Fixed-window limits per IP, per network (IPv6 by /64) or per scope; pluggable `RateLimitStore` (`MemoryRateLimitStore` included; implement `hit()` over Redis in a few lines). IPs are salted-hashed before becoming keys. |
| `getClientIp(ctx, { trustedProxyHops, trustCloudflare, edgeSecret })` | The real client IP; forwarding headers are trusted only when you say so. |
| `createCsrfGuard(options)` | Origin/Referer check for cookie-authenticated, state-changing requests. |
| `createBodyLimits(options)` | Declared `Content-Length` limits per content type and per route, before parsing. |
| `createSecretSealer({ keys, currentKeyId })` | AES-256-GCM envelopes with per-key HKDF, key rotation and associated data binding a secret to its owner. |
| `createEncryptor({ key })` | Simple authenticated encryption for values at rest; throws on tampering. |
| `findSecretProblems` / `assertStrongSecrets` | Startup checks for missing, short or placeholder secrets. |
| `redactSensitive(value)` | Bounded, recursive redaction of personal and secret fields for logs. |
| `safeFetch(url, options)` | SSRF-safe fetch for user-supplied URLs: https only, public addresses only, DNS pinned to the validated address, no redirects, time and size caps. |
| `webhookSignatureHeader` / `verifyWebhookSignature` | Timestamped HMAC-SHA256 webhook signatures with secret rotation. |

## Example

See [`examples/basic.ts`](examples/basic.ts) (`bun examples/basic.ts`).

## Design choices

1. **Real DI, per application.** Services are wired by the container, never by hand with `new`, and no instance is shared between apps.
2. **The core knows nothing about your product.** API keys, plans, quotas or tenancy belong in `authenticate`, `authorizer`, guards and interceptors, not in the pipeline.
3. **Allow-lists fail closed.** A response that does not match its `@Serialize` schema is an error, never the raw value.
4. **No application routes in shared code.** Rate-limit rules and their store are configuration.
5. **No silent plaintext.** The encryptor always encrypts, and decrypting anything it cannot authenticate throws.
6. **Config in, not `process.env` everywhere.** Every helper takes its configuration, so it is testable and reusable.
7. **Headers on errors too.** Security and CORS headers are set in `onRequest`, because a hook that runs after the handler does not run when the handler throws.

## Known limitations

- Modules group providers but do **not enforce visibility** between them: every provider lives in one container per app.
- No **request scope** (`singleton` and `transient` only); use `memoizeForRequest` for per-request caching.
- Factories are **synchronous**; resolve async resources before `createApp` and register them with `useValue`.
- No OpenAPI generation, WebSockets or microservice transports. Elysia's own plugins can be added to the returned app.
- Bun only.

## Development

```sh
bun install
bun test
bun run typecheck
```

## License

[MIT](LICENSE)
