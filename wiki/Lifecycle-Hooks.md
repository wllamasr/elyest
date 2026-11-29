# Lifecycle Hooks

Lifecycle hooks are methods elyest calls on your providers and controllers when the app starts and when it stops. Use them to open connections, warm caches and register handlers at start, and to drain work and close connections at stop.

```ts
import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@elyest/core';

@Injectable()
export class Database implements OnModuleInit, OnApplicationShutdown {
  private pool?: Pool;

  async onModuleInit() {
    this.pool = await Pool.connect('postgres://localhost/app');
  }

  async onApplicationShutdown(signal?: string) {
    await this.pool?.end();
  }
}
```

A hook is any method with the right name; implementing the interface only adds type checking. Hooks may be `async`: elyest awaits each one before calling the next.

## The hooks and their order

**At start**, inside `await createApp(...)`, after every provider of every module has been built:

| Order | Hook | Interface | Use it to |
| --- | --- | --- | --- |
| 1 | `onModuleInit()` | `OnModuleInit` | Open connections, register handlers, read other providers. |
| 2 | `onApplicationBootstrap()` | `OnApplicationBootstrap` | Work that needs every module initialised. |

`onModuleInit` runs on every instance first, then `onApplicationBootstrap` on every instance. Within each hook, imported modules come before the modules that import them, and app-level providers come last. `createApp` returns only once every hook has finished.

**At stop**, in reverse order (the modules that import others first, imported modules last):

| Order | Hook | Interface | Use it to |
| --- | --- | --- | --- |
| 1 | `onModuleDestroy(signal?)` | `OnModuleDestroy` | Stop accepting new work. |
| 2 | `beforeApplicationShutdown(signal?)` | `BeforeApplicationShutdown` | Wait for in-flight work. |
| 3 | `onApplicationShutdown(signal?)` | `OnApplicationShutdown` | Close connections. |

Hooks run on singletons that have been built: providers, controllers, and guards or interceptors resolved through the container. An object registered with `useValue` gets the hooks it has, like any other singleton. Transient providers get no hooks.

## When shutdown runs

Shutdown hooks run once:

- when the Elysia server stops (`app.stop()`), through Elysia's `onStop`;
- when you call `getApplicationContext(app).close(signal?)` yourself.

Later calls wait for the first one and do not run the hooks again. elyest does not listen for process signals, so it never decides on its own to stop your process. Wire them yourself:

```ts
const app = await createApp({ modules: [AppModule] });
app.listen(3000);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await getApplicationContext(app).close(signal);
    await app.stop();
    process.exit(0);
  });
}
```

## The application context

`getApplicationContext(app)` returns the `ApplicationContext` behind an app built by `createApp`:

| Member | What it does |
| --- | --- |
| `get(token, { strict? })` | Returns an instance. By default it looks in the root module, then in any module that provides the token. With `strict: true`, only what the root module can see. |
| `getContainer(module?)` | The container of a module class, or of the root module when omitted. |
| `close(signal?)` | Runs the shutdown hooks once. |
| `graph` | The module graph, also injectable as `MODULE_GRAPH`; see [Discovery](Discovery#the-module-graph). |

```ts
const users = getApplicationContext(app).get(UsersService);
```

Use it in scripts and tests. Inside the app, inject what you need instead.

## Errors and boot checks

- An error thrown by `onModuleInit` or `onApplicationBootstrap` makes `createApp` reject with that error. The server never starts half-initialised.
- When `createApp` fails after some providers were built (a later provider's factory rejects, a hook throws, a boot check fails), the shutdown hooks of the providers built so far run with the signal `'boot-failure'` before the promise rejects. An open database connection is closed instead of leaking. Errors from those hooks are logged; the original error is the one you receive.
- A shutdown hook that throws does not stop the others: every `onModuleDestroy`, `beforeApplicationShutdown` and `onApplicationShutdown` still runs, so one failing provider cannot keep timers or connections open. Afterwards `close()` rejects with that error, or with an `AggregateError` when several hooks failed.
- `getApplicationContext(app)` throws `This app was not created by elyest createApp()` for any other Elysia instance.
