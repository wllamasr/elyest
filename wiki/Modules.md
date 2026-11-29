# Modules

A module groups the controllers and providers of one feature (users, billing, mail) and decides which of its providers other modules may use. Modules keep a large app readable and stop features from reaching into each other's internals. A small app can skip them and pass `controllers` and `providers` straight to `createApp`; see [Dependency Injection](Dependency-Injection).

```ts
import { Controller, Get, Injectable, Module, Public, createApp } from '@elyest/core';

@Injectable()
export class UsersService {
  list() {
    return [{ id: 1, name: 'Ada' }];
  }
}

@Controller('/users')
class UsersController {
  constructor(private readonly users: UsersService) {}

  @Public()
  @Get()
  list() {
    return this.users.list();
  }
}

@Module({
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}

@Module({ imports: [UsersModule] })
class AppModule {}

const app = await createApp({ modules: [AppModule] });
app.listen(3000);
```

## `@Module(metadata)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `imports` | `Array<Constructor \| DynamicModule>` | `[]` | Modules whose exports this module may inject. |
| `controllers` | `Constructor[]` | `[]` | Controllers declared by this module. They are built from this module's container. |
| `providers` | `Provider[]` | `[]` | Providers owned by this module. See [providers](Dependency-Injection#providers). |
| `exports` | `Array<Token \| Constructor \| DynamicModule>` | `[]` | Tokens other modules may inject when they import this one, or imported modules to re-export. |
| `global` | `boolean` | `false` | Makes the exports visible to every module without importing it. Same as `@Global()`. |

The metadata is stored under the exported `MODULE_KEY` symbol, and `@Global()` under `GLOBAL_KEY`, for tools that read module metadata.

## Imports and exports

Each module has its own container. A provider of a module can inject:

1. the other providers of the same module;
2. what the modules it imports export;
3. what global modules export;
4. the app-level `providers` given to `createApp`.

Nothing else. If `BillingModule` needs `UsersService`, `UsersModule` must list `UsersService` in `exports`, and `BillingModule` must list `UsersModule` in `imports`. Both mistakes are caught when the app starts, with an error that says which of the two is missing.

A module class is one instance however many modules import it: `UsersService` above is built once even if ten modules import `UsersModule`.

### Re-exporting a module

A module may export a module it imports. Everything that module exports is then passed on, which is how you build a shared "common" module:

```ts
@Module({ imports: [ClockModule, LoggerModule], exports: [ClockModule, LoggerModule] })
export class CommonModule {}

// Any module importing CommonModule can inject what ClockModule and LoggerModule export
```

A module may also export a token it receives from an import, without re-exporting the whole module.

## Global modules

Configuration, logging and database connections are needed almost everywhere. Mark their module global and every module can inject its exports without importing it:

```ts
import { Global, Module } from '@elyest/core';

@Global()
@Module({ providers: [ConfigService], exports: [ConfigService] })
export class ConfigModule {}
```

A global module still only shares what it exports, and it must be imported once somewhere (usually by the root module) to be part of the app. Keep global modules few: an explicit import documents a dependency.

The app-level `providers` and `controllers` given to `createApp` live in a global root module, `AppRoot`, so every module can inject the app-level providers.

## Dynamic modules

A module that needs options at import time returns a *dynamic module*: an object with `module` set to the module class, plus any `@Module` fields. They are merged with the class's own `@Module` metadata.

```ts
import { type DynamicModule, Inject, Injectable, InjectionToken, Module } from '@elyest/core';

interface MailOptions {
  from: string;
}
const MAIL_OPTIONS = new InjectionToken<MailOptions>('MailOptions');

@Injectable()
export class Mailer {
  constructor(@Inject(MAIL_OPTIONS) private readonly options: MailOptions) {}
}

@Module({ providers: [Mailer], exports: [Mailer] })
export class MailModule {
  static forRoot(options: MailOptions): DynamicModule {
    return { module: MailModule, providers: [{ provide: MAIL_OPTIONS, useValue: options }] };
  }
}

@Module({ imports: [MailModule.forRoot({ from: 'noreply@example.com' })] })
class AppModule {}
```

- Each dynamic module object is its own module instance. Calling `forRoot` twice gives two independent modules.
- `global: true` in the returned object makes that instance global.
- Options that need other providers (read from configuration, for example) belong in a `useFactory` with `inject`, which may be async; see [async providers](Dependency-Injection#async-providers).

## Controllers in modules

A controller is built from the container of the module that declares it, so it can inject what that module can see. Guards and interceptors given as classes to `@UseGuards` and `@UseInterceptors` resolve the same way; see [Guards and Interceptors](Guards-and-Interceptors).

## Errors and boot checks

`createApp` rejects, before the server listens, when:

| Problem | Error |
| --- | --- |
| An import is not a `@Module` class | `BootError`: `Parent -> NotAModule is imported as a module but has no @Module()` |
| An import is `undefined` (usually a circular import between files) | `BootError`: `X imports an undefined module (a circular import between files?)` |
| A module exports a token it neither provides nor imports | `BootError`: `X exports T, which it neither provides nor receives from an imported module` |
| A module exports a module it does not import | `BootError`: `X exports the module Y, which it does not import` |
| A controller is declared by two modules | `BootError`: `C is declared as a controller by both A and B` |
| A provider injects something its module cannot see | `DependencyResolutionError`, explaining whether the export or the import is missing; see [Dependency Injection](Dependency-Injection#errors-and-boot-checks) |

`BootError` is exported, so a test can assert on it with `rejects.toThrow(BootError)`.
