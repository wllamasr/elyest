# Dependency Injection

elyest builds your services, repositories and controllers for you and hands each one what its constructor asks for. You declare *providers* (how to build a value) and *tokens* (the name a value is registered under), and every class receives its dependencies through its constructor. You need this page as soon as a controller depends on anything.

```ts
import { Controller, Get, Injectable, Public, createApp } from '@elyest/core';

@Injectable()
class GreetingService {
  greet(name: string) {
    return `Hello, ${name}`;
  }
}

@Controller('/hello')
class HelloController {
  constructor(private readonly greetings: GreetingService) {}

  @Public()
  @Get()
  hello() {
    return { message: this.greetings.greet('world') };
  }
}

const app = await createApp({ controllers: [HelloController], providers: [GreetingService] });
app.listen(3000);
```

Constructor parameters are read from the types TypeScript emits. Your `tsconfig.json` needs `"experimentalDecorators": true` and `"emitDecoratorMetadata": true`, and `reflect-metadata` must be loaded once before your classes are defined (`@elyest/core` imports it for you).

## Tokens

A token is what a provider is registered under and what a constructor asks for.

| Token kind | Example | When to use it |
| --- | --- | --- |
| A class | `GreetingService` | The default. The parameter's type is the token. |
| `InjectionToken<T>` | `new InjectionToken<Config>('Config')` | Values that are not classes: configuration, interfaces, primitives. Typed. |
| A string or a symbol | `'DATABASE_URL'` | Allowed, but an `InjectionToken` gives you type checking. |

Interfaces and primitives do not exist at runtime, so a parameter typed with one needs `@Inject(token)`:

```ts
import { Inject, Injectable, InjectionToken } from '@elyest/core';

interface Config {
  databaseUrl: string;
}
export const CONFIG = new InjectionToken<Config>('Config');

@Injectable()
class Database {
  constructor(@Inject(CONFIG) private readonly config: Config) {}
}

// providers: [{ provide: CONFIG, useValue: { databaseUrl: 'postgres://localhost/app' } }, Database]
```

`tokenName(token)` gives the readable name elyest uses in its error messages (`GreetingService`, `InjectionToken(Config)`).

## Providers

| Form | Example | Builds |
| --- | --- | --- |
| A class | `GreetingService` | `new GreetingService(...deps)`, same as `{ provide: GreetingService, useClass: GreetingService }` |
| `useClass` | `{ provide: Mailer, useClass: SmtpMailer }` | An instance of another class under this token |
| `useValue` | `{ provide: CONFIG, useValue: config }` | The value as is |
| `useFactory` | `{ provide: DB, useFactory: (config) => connect(config), inject: [CONFIG] }` | The factory's return value (may be a promise) |
| `useExisting` | `{ provide: 'mailer', useExisting: Mailer }` | An alias: the same instance as another token |

A later registration of the same token replaces the earlier one.

### `@Injectable()`

`@Injectable()` marks a class as something the container may build. `@Controller()` implies it. A class marked `@Injectable()` that nobody registered is registered on first use in the module that asked for it, so small apps can skip the `providers` list. In a multi-module app, register providers in their module so that [module visibility](Modules#imports-and-exports) applies: a class that another module provides but does not export is refused, never silently built a second time.

`isInjectable(SomeClass)` tells you whether a class carries `@Injectable()`.

### Scopes

| Scope | Meaning |
| --- | --- |
| `singleton` (default) | One instance per module container, built once. |
| `transient` | A new instance every time it is injected. |

```ts
@Injectable({ scope: 'transient' })
class RequestIdGenerator {}

// or on a provider object
// { provide: Clock, useClass: Clock, scope: 'transient' }
```

Lifecycle hooks run on singletons only; see [Lifecycle Hooks](Lifecycle-Hooks).

### Async providers

A factory may return a promise. `createApp` awaits every singleton before it returns, so a database connection or a remote configuration is ready before the first request, and anything that depends on it receives the resolved value, not a promise.

```ts
import { InjectionToken, createApp } from '@elyest/core';

const DB = new InjectionToken<Database>('DB');

const app = await createApp({
  modules: [AppModule],
  providers: [
    { provide: CONFIG, useValue: { databaseUrl: 'postgres://localhost/app' } },
    { provide: DB, useFactory: async (config: Config) => Database.connect(config.databaseUrl), inject: [CONFIG] },
  ],
});
```

If the factory rejects, `createApp` rejects with the same error: the app never starts half-wired.

### Optional dependencies

A missing dependency is an error at boot. To accept its absence:

- on a constructor parameter, add `@Optional()`; the parameter is `undefined` when nothing provides the token;
- in a factory's `inject` list, wrap the token with `optional(token)`.

```ts
import { Inject, Injectable, Optional, optional } from '@elyest/core';

@Injectable()
class Notifier {
  constructor(@Optional() @Inject(SLACK_WEBHOOK) private readonly webhook?: string) {}
}

// { provide: CACHE, useFactory: (redis?: Redis) => redis ?? new MemoryCache(), inject: [optional(REDIS)] }
```

## Containers

Every module of every application has its own `Container`. There is no global container: two apps, or two tests, never share an instance. You rarely build one yourself, but you can, for scripts and unit tests:

```ts
import { Container } from '@elyest/core';

const container = new Container({ name: 'Script' }).register(GreetingService, { provide: CONFIG, useValue: config });
await container.init(); // builds every singleton, awaiting async factories
const greetings = container.get(GreetingService);
```

| Method | What it does |
| --- | --- |
| `register(...providers)` | Adds providers. Returns the container. |
| `get(token)` | Resolves synchronously. Fails if the token, or one of its dependencies, is an async factory not yet resolved. |
| `getAsync(token)` | Resolves, awaiting async factories along the way. |
| `init()` | Builds every registered singleton, awaiting async factories, so a broken graph fails now. |
| `validate()` | Synchronous `init()`; fails on async factories. |
| `has(token)` / `hasOwn(token)` | Whether the token resolves from here / is registered in this very container. |
| `isVisible(token)` | Whether the token is registered here or reachable through module exports or a parent, without auto-registering. |
| `createChild(name?)` | A child container: its own registrations first, then the parent's. |
| `tokens()` | The tokens registered here. |
| `resolved()` | Every singleton built so far, as `{ token, instance, metatype }`. |

The container registers itself under the `Container` token, so a provider can inject the `Container` of its own module.

In a running app, get instances through the [application context](Lifecycle-Hooks#the-application-context) rather than a container.

## Errors and boot checks

Every problem is a `DependencyResolutionError` thrown by `createApp`, before the server listens:

| Problem | Message |
| --- | --- |
| Nothing provides a token | `No provider for X in SomeModule (required by A -> B).` followed by a hint |
| The provider exists in another module that does not export it | `... It is provided by OtherModule, which does not export it. Add it to OtherModule's exports and import OtherModule in SomeModule.` |
| The provider is exported by a module you did not import | `... It is exported by OtherModule, which SomeModule does not import. Add OtherModule to SomeModule's imports.` |
| A dependency cycle | `Circular dependency: A -> B -> A` |
| A parameter typed with an interface, a primitive, `Object` or a union, without `@Inject` | `Cannot resolve parameter #i of X ... Use @Inject(token)` |
| `get()` on an async factory that has not been resolved | `X has an async factory; it is available after the app has started (or through getAsync()).` |
| An invalid provider (no `provide`) | `Invalid provider: ...` |
| A provider object with none, or several, of `useClass`, `useValue`, `useFactory`, `useExisting` | `Provider X must have exactly one of useClass, useValue, useFactory or useExisting` |

See also [Modules](Modules) for how visibility between modules works and [Testing](Testing) for replacing providers with test doubles.
