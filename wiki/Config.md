# Config

`@elyest/config` turns the environment into typed, validated settings that you inject like any other provider. You declare a schema once, the app refuses to start when a variable is missing or malformed, and your code reads `config.get('PORT')` as a number, not a string. Use it as soon as your app reads more than one or two environment variables.

```sh
bun add @elyest/config
```

```ts
import { z } from 'zod';
import { Injectable, createApp, getApplicationContext } from '@elyest/core';
import { ConfigModule, ConfigService } from '@elyest/config';

const AppConfig = z.object({
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
});
type AppConfig = z.infer<typeof AppConfig>;

@Injectable()
class Greeter {
  constructor(private readonly config: ConfigService<AppConfig>) {}

  where() {
    return `running in ${this.config.get('NODE_ENV')}`;
  }
}

const app = await createApp({
  modules: [ConfigModule.forRoot({ env: process.env, schema: AppConfig })],
  providers: [Greeter],
});
const config = getApplicationContext(app).get(ConfigService) as ConfigService<AppConfig>;
app.listen(config.get('PORT'));
```

## Where values come from

`ConfigModule.forRoot` never reads `process.env` by itself: you pass the environment in with `env`. In the app that is `process.env` (Bun loads `.env`, `.env.local` and `.env.<NODE_ENV>` into it before your code runs). In tests it is a plain object, so a test never depends on the machine it runs on:

```ts
ConfigModule.forRoot({ env: { DATABASE_URL: 'postgres://localhost/test' }, schema: AppConfig });
```

The environment is copied once, when `forRoot` is called. Changing `process.env` afterwards changes nothing.

## `ConfigModule.forRoot(options)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `env` | `Record<string, string \| undefined>` | required | The environment to read. |
| `schema` | `SchemaLike<T>` | none | Validates and transforms the whole environment into `T` (any object with a zod-style `safeParse`). Without it, values are the raw strings. |
| `load` | `ConfigNamespace[]` | `[]` | [Namespaces](#namespaces) to build and validate at boot. |
| `secrets` | `SecretsSpec` | none | Names that must hold strong secrets: `{ required?, optional?, minLength? }`, checked like [`findSecretProblems`](Security-Helpers). |
| `global` | `boolean` | `true` | Make `ConfigService`, `CONFIG_ENV` and the namespaces injectable in every module. With `false`, only modules that import this dynamic module see them. |

Validation runs while `createApp` builds providers, so an invalid environment makes `createApp` reject before the server listens.

## `ConfigService`

`ConfigService<T>` is injected by class. Give it your settings type for typed keys and values:

```ts
constructor(private readonly config: ConfigService<AppConfig>) {}
```

| Method | Returns |
| --- | --- |
| `get(key)` | The value after the schema's transformations (`PORT` is a `number` above), or `undefined`. With a type argument, unknown keys are a type error. |
| `getOrThrow(key)` | The value; throws `Configuration value "KEY" is not set` when it is `undefined` or `null`. |
| `all()` | Every value, frozen. |
| `namespace(ns)` | The settings of a namespace given to `forRoot({ load })`. |

Values are frozen: plain objects and arrays inside them cannot be changed at run time.

Without a type argument (`ConfigService`), keys are any string and values are `string | undefined`.

## Namespaces

A namespace groups the settings of one concern (the database, the mailer) and builds them from the environment with its own schema. `registerConfig(name, load, schema?)` declares one:

```ts
import { z } from 'zod';
import { Injectable } from '@elyest/core';
import { ConfigModule, InjectConfig, registerConfig, type ConfigOf } from '@elyest/config';

export const databaseConfig = registerConfig(
  'database',
  (env) => ({ url: env.DATABASE_URL, poolSize: Number(env.DB_POOL ?? 10) }),
  z.object({ url: z.string().url(), poolSize: z.number().int().positive() }),
);

@Injectable()
class Database {
  constructor(@InjectConfig(databaseConfig) private readonly settings: ConfigOf<typeof databaseConfig>) {}
}

// Built at boot, injectable everywhere:
ConfigModule.forRoot({ env: process.env, load: [databaseConfig] });
```

- `@InjectConfig(namespace)` is `@Inject(namespace.token)`.
- `ConfigOf<typeof namespace>` is the type of its settings.
- `config.namespace(databaseConfig)` reads a namespace loaded by `forRoot` through `ConfigService`.

### Namespaces owned by a feature module

`ConfigModule.forFeature(...namespaces)` builds namespaces inside the module that imports it, from the environment given to `forRoot`. Only that module (and the modules it exports them to) can inject them:

```ts
import { Module } from '@elyest/core';
import { ConfigModule } from '@elyest/config';

@Module({ imports: [ConfigModule.forFeature(mailConfig)], providers: [Mailer] })
export class MailModule {}
```

`forFeature` needs a global `forRoot` somewhere in the app; it reads the environment from the `CONFIG_ENV` token that `forRoot` provides. You can inject `CONFIG_ENV` yourself to read the frozen copy of the raw environment.

## Using settings in other modules' options

Modules configured from settings use their async form with `inject: [ConfigService]`. For example the [TypeORM](TypeORM) connection:

```ts
TypeOrmModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService<AppConfig>) => ({ type: 'postgres', url: config.get('DATABASE_URL') }),
});
```

## Errors and boot checks

| Problem | Result |
| --- | --- |
| `forRoot` called without `env` | `TypeError` when the module is declared: `ConfigModule.forRoot({ env }) needs the environment to read, e.g. { env: process.env }` |
| The schema, a namespace's schema or `secrets` finds problems | `createApp` rejects with a `ConfigValidationError` |
| A namespace's `load` function throws | Reported as `name: <its message>` in the `ConfigValidationError` |
| The same namespace given twice to `forRoot` or `forFeature` | `BootError` when the module is declared: `... loads the configuration namespace "name" twice` |
| `forFeature` without a global `forRoot` | `BootError`: `ConfigModule.forFeature(name) needs a global ConfigModule.forRoot({ env }) in the application ...` |
| `ConfigService` injected where no `forRoot` is visible | `DependencyResolutionError`: `No provider for ConfigService in ...` |

`ConfigValidationError` extends `BootError`. Its `problems` property lists every problem at once, as `KEY: message` (or `namespace.key: message`; a weak secret reads `KEY must be set to a random value of at least 32 characters`), so one failed boot shows everything to fix. **Values never appear in the message**, so a secret in a malformed variable is not written to your logs:

```text
Invalid configuration:
  - PORT: Invalid input: expected number, received NaN
  - DATABASE_URL: Invalid URL
```
