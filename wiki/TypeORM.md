# TypeORM

`@elyest/typeorm` connects [TypeORM](https://typeorm.io) to an elyest app. It opens the data source while the app starts, makes repositories injectable in the modules that need them, and closes the connection when the app stops. Use it when your app stores data in a SQL database through TypeORM entities.

```sh
bun add @elyest/typeorm typeorm pg
```

Install the driver of your database next to `typeorm` (`pg` for PostgreSQL, `mysql2` for MySQL, `sql.js` for an in-memory database in tests).

```ts
import { Controller, Get, Injectable, Module, Public, createApp } from '@elyest/core';
import { InjectRepository, TypeOrmModule } from '@elyest/typeorm';
import { Column, Entity, PrimaryGeneratedColumn, type Repository } from 'typeorm';

@Entity()
export class Note {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  text: string;
}

@Injectable()
class NotesService {
  constructor(@InjectRepository(Note) private readonly notes: Repository<Note>) {}

  list() {
    return this.notes.find();
  }
}

@Controller('/notes')
class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Public()
  @Get()
  list() {
    return this.notes.list();
  }
}

@Module({ imports: [TypeOrmModule.forFeature([Note])], controllers: [NotesController], providers: [NotesService] })
class NotesModule {}

const app = await createApp({
  modules: [TypeOrmModule.forRoot({ type: 'postgres', url: 'postgres://localhost/app', entities: [Note] }), NotesModule],
});
app.listen(3000);
```

Entities use TypeORM's decorators, so `experimentalDecorators` and `emitDecoratorMetadata` must be on (they already are for elyest) and `reflect-metadata` must be loaded before your entity classes are defined (import it first in your entry file).

## Connecting

### `TypeOrmModule.forRoot(options)`

Takes TypeORM's `DataSourceOptions`, plus an optional `name`. The module is global: every module can inject the data source.

`createApp` waits for `dataSource.initialize()`. Your providers receive a connected data source, and repositories already work in `onModuleInit`, for example to seed data or check migrations.

### `TypeOrmModule.forRootAsync(options)`

Builds the options with a factory, usually from [Config](Config):

```ts
import { ConfigModule, ConfigService } from '@elyest/config';
import { TypeOrmModule } from '@elyest/typeorm';

const modules = [
  ConfigModule.forRoot({ env: process.env, schema: AppConfig }),
  TypeOrmModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (config: ConfigService<AppConfig>) => ({
      type: 'postgres',
      url: config.get('DATABASE_URL'),
      entities: [Note],
      synchronize: config.get('NODE_ENV') !== 'production',
    }),
  }),
];
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `useFactory` | `(...deps) => DataSourceOptions \| Promise<DataSourceOptions>` | required | Returns the connection options. |
| `inject` | `Token[]` | `[]` | Tokens passed to `useFactory`, in order. |
| `imports` | `ModuleImport[]` | `[]` | Modules whose exports `useFactory` needs. A global module such as `ConfigModule` needs no import. |
| `name` | `string` | `'default'` | The data source's name; see [Several data sources](#several-data-sources). |

`synchronize: true` changes tables to match your entities on every start. It is convenient in development and tests; use migrations in production.

## Repositories

`TypeOrmModule.forFeature(entities, dataSourceName?)` registers the repository of each entity in the module that imports it. Inject one with `@InjectRepository(Entity)`:

```ts
@Injectable()
class NotesService {
  constructor(@InjectRepository(Note) private readonly notes: Repository<Note>) {}
}
```

- Each feature module imports `forFeature` with the entities it uses, so the module's imports document its tables.
- Every entity given to `forFeature` must also be in the data source's `entities`; otherwise the app stops at boot.
- To share a repository, export its token from the module: `exports: [getRepositoryToken(Note)]`.

## The data source and the entity manager

The default data source is injectable by type, and so is its `EntityManager`:

```ts
import { Injectable } from '@elyest/core';
import { DataSource, EntityManager } from 'typeorm';

@Injectable()
class Transfers {
  constructor(private readonly dataSource: DataSource) {}

  move(from: number, to: number, amount: number) {
    return this.dataSource.transaction(async (manager: EntityManager) => {
      await manager.decrement(Account, { id: from }, 'balance', amount);
      await manager.increment(Account, { id: to }, 'balance', amount);
    });
  }
}
```

`@InjectDataSource(name?)` and `@InjectEntityManager(name?)` do the same for any data source, including named ones.

Use `dataSource.transaction(...)` for work that must succeed or fail as a whole: every query inside the callback must use the `manager` it receives.

## Several data sources

Give each `forRoot` a `name`, and pass the same name to `forFeature` and the decorators:

```ts
const modules = [
  TypeOrmModule.forRoot({ type: 'postgres', url: mainUrl, entities: [User] }),
  TypeOrmModule.forRoot({ name: 'analytics', type: 'postgres', url: analyticsUrl, entities: [Event] }),
];

@Injectable()
class EventsService {
  constructor(
    @InjectRepository(Event, 'analytics') private readonly events: Repository<Event>,
    @InjectDataSource('analytics') private readonly analytics: DataSource,
  ) {}
}

@Module({ imports: [TypeOrmModule.forFeature([Event], 'analytics')], providers: [EventsService] })
class EventsModule {}
```

The data source without a name is `'default'` (exported as `DEFAULT_DATA_SOURCE`). Call `forRoot` once per name.

## Tokens

The helpers return the tokens providers are registered under, for `@Inject`, `exports` and test overrides. Each returns the same token on every call.

| Function | Returns |
| --- | --- |
| `getRepositoryToken(Entity, dataSourceName?)` | The token of the entity's repository. |
| `getDataSourceToken(name?)` | `DataSource` for the default data source, a named token otherwise. |
| `getEntityManagerToken(name?)` | `EntityManager` for the default data source, a named token otherwise. |

## Shutdown

Each data source is closed (`dataSource.destroy()`) in `onApplicationShutdown`, when the app stops or when you call `getApplicationContext(app).close()`. If `createApp` fails after the connection opened, the connection is closed before the promise rejects. See [Lifecycle Hooks](Lifecycle-Hooks).

## Testing

Point the connection at an in-memory database, or replace repositories with doubles:

```ts
import { createTestingApp } from '@elyest/testing';
import { TypeOrmModule, getRepositoryToken } from '@elyest/typeorm';

// A real database in memory: bun add -d sql.js
await using t = await createTestingApp({
  modules: [TypeOrmModule.forRoot({ type: 'sqljs', entities: [Note], synchronize: true }), NotesModule],
});

// No database at all: replace the repository
await using u = await createTestingApp({
  modules: [TypeOrmModule.forRoot({ type: 'sqljs', entities: [Note], synchronize: true }), NotesModule],
  overrides: [{ provide: getRepositoryToken(Note), useValue: { find: async () => [] } }],
});
```

See [Testing](Testing).

## Errors and boot checks

`createApp` rejects, before the server listens, when:

| Problem | Error |
| --- | --- |
| The connection fails, or the driver package is not installed | `BootError`: `TypeOrmModule could not initialize the data source "default": <reason>` |
| The options have no `type` | `BootError`: `TypeOrmModule (data source "default") needs connection options with a "type"` |
| An entity given to `forFeature` is not in the data source's `entities` | `BootError`: `TypeOrmModule.forFeature: Tag is not an entity of the data source "default". Add it to the "entities" of TypeOrmModule.forRoot` |
| A repository is injected without `forFeature` in the module | `DependencyResolutionError`: `No provider for InjectionToken(Repository<Note>) in ...` |

`forRootAsync` without a `useFactory` throws a `TypeError` when the module is declared.
