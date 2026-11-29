# Configuration Reference

`createApp(options?: AppOptions)` builds your application. It is `async` and returns `Promise<Elysia>`, so you always `await` it. Every option is optional. This page lists all of them in one table and links to the page that explains each.

```ts
import { createApp } from '@elyest/core';

const app = await createApp({
  modules: [ProjectModule],
  authenticate: async ({ request }) => lookupSession(request),
  cors: { origins: ['https://app.example.com'] },
  logger: console,
});
app.listen(3000);
```

When wiring is wrong (a route with no access declaration, a missing provider, a duplicate route), the promise rejects before any request is served. Providers are created and `onModuleInit` and `onApplicationBootstrap` have run by the time `await createApp(...)` returns.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `modules` | `ModuleImport[]` | `[]` | Root modules, as classes or dynamic modules. Their imports are walked once each. See [Modules](Modules). |
| `controllers` | `Constructor[]` | `[]` | Controllers outside any module. They can inject app-level providers and what the root modules export. See [Controllers and Routes](Controllers-and-Routes) and [Modules](Modules). |
| `providers` | `Provider[]` | `[]` | App-level providers, held by a global root module. Every module can inject them. `Reflector` and `DiscoveryService` are always there. See [Dependency Injection](Dependency-Injection). |
| `overrides` | `Provider[]` | `[]` | Replace a provider wherever it is registered, or add it to the root module. For test doubles. See [Testing](Testing). |
| `authenticate` | `(context: any) => unknown \| Promise<unknown>` | none | Resolves the principal of a request. `null` or `undefined` is anonymous. A throw on a `@Public()` route is treated as anonymous. A module can provide `AUTHENTICATOR` instead. See [Access Control](Access-Control#authenticate). |
| `authorizer` | `(user: any, requirement: unknown, context: ExecutionContext) => boolean \| Promise<boolean>` | none | Judges `@Authorize(requirement)`. Required if any route uses `@Authorize`, unless a module provides `AUTHORIZER`. `false` is a 403. See [Access Control](Access-Control#authorizer). |
| `guards` | `GuardRef[]` | `[]` | Run on every route, before class and method guards. See [Guards and Interceptors](Guards-and-Interceptors#global-guards-and-interceptors). |
| `interceptors` | `InterceptorRef[]` | `[]` | Wrap every route, outside class and method interceptors. See [Guards and Interceptors](Guards-and-Interceptors#global-guards-and-interceptors). |
| `beforeHandle` | `Array<(context: any) => unknown \| Promise<unknown>>` | `[]` | Run on every route before `authenticate` and the access check. Throw an `HttpError` to refuse, as a rate limiter does. See [Request Pipeline](Request-Pipeline) and [Security Helpers](Security-Helpers#rate-limiting). |
| `cors` | `CorsOptions \| false` | off | CORS headers and preflight answers. Off unless you configure it. See [HTTP Security](HTTP-Security#cors). |
| `securityHeaders` | `SecurityHeadersOptions \| false` | on | Security headers on every answer. `false` sends none. See [HTTP Security](HTTP-Security#security-headers). |
| `csrf` | `CsrfOptions \| false` | on | Origin check on state-changing requests. `false` turns it off. See [HTTP Security](HTTP-Security#csrf-origin-check). |
| `bodyLimit` | `(BodyLimitOptions & { maxRequestBodyBytes?: number }) \| false` | on | Declared body size limits, checked before the body is read. `maxRequestBodyBytes` sets the server's hard ceiling. `false` turns the checks off, and then `@UploadLimit` is a boot error. See [HTTP Security](HTTP-Security#body-limits). |
| `exposeErrorDetails` | `boolean` | `false` | Adds `stack` to `HttpError` answers and shows the real message and `stack` on a 500. Never in production. See [Error Handling](Error-Handling#options). |
| `onHttpError` | `(error: HttpError, context: any) => void` | none | Called for every `HttpError` before it is answered. See [Error Handling](Error-Handling#onhttperror). |
| `logger` | `Logger` | `console` | Receives `error` and `warn` calls. See [Error Handling](Error-Handling#logger). |
| `elysia` | `ElysiaConfig<any>` | `{}` | Passed to `new Elysia(...)`. See below. |

`ModuleImport`, `Constructor`, `Provider`, `GuardRef`, `InterceptorRef`, `ExecutionContext` and `Logger` are types exported from `@elyest/core`.

### `elysia`

The object goes to Elysia's constructor as is. One thing is set for you: unless you give `elysia.serve.maxRequestBodySize`, elyest sets it from `bodyLimit` (the largest of the upload limit, the JSON limit, every per-route limit and `bodyLimit.maxRequestBodyBytes`). If `bodyLimit` is `false`, nothing is set.

```ts
const app = await createApp({
  controllers: [HealthController],
  elysia: { name: 'my-api' },
});
```

## `getApplicationContext`

`getApplicationContext(app)` returns the `ApplicationContext` behind an app made by `createApp`. Use it to look up providers from outside a request, in scripts and tests, or to shut the app down so the lifecycle hooks run.

```ts
import { createApp, getApplicationContext } from '@elyest/core';

const app = await createApp({ modules: [ProjectModule] });
const context = getApplicationContext(app);

const projects = context.get(ProjectService);
await context.close('SIGTERM');
```

- `get(token, { strict?: boolean })` finds a provider. By default it also looks in modules the root cannot see. With `strict: true` it returns only what the root module can see.
- `close(signal?)` runs the shutdown hooks. Stopping the Elysia app (`app.stop()`) closes the context too.

It throws `Error('This app was not created by elyest createApp()')` for any other object. See [Lifecycle Hooks](Lifecycle-Hooks) for the hooks and [Testing](Testing) for use in tests.

## Errors and boot checks

`await createApp(...)` rejects when:

| Cause | Where it is explained |
| --- | --- |
| A route has no access declaration, or has two | [Access Control](Access-Control#errors-and-boot-checks) |
| `@Authorize` is used and there is no `authorizer` option or `AUTHORIZER` provider, or an option and a provider are both given | [Access Control](Access-Control#errors-and-boot-checks) |
| Duplicate route, `..` in a path, `@RawBody` with `@Body`, `@UploadLimit` with `bodyLimit: false`, a controller without `@Controller()` | [Controllers and Routes](Controllers-and-Routes#errors-and-boot-checks) |
| A provider, guard or interceptor cannot be resolved, or there is a dependency cycle | [Dependency Injection](Dependency-Injection#errors-and-boot-checks) |
| A hook in `onModuleInit` or `onApplicationBootstrap` throws | [Lifecycle Hooks](Lifecycle-Hooks) |

Wiring problems in routes are a `BootError`. A rejected `createApp` never leaves a half-started server: catch it, log it and exit.
