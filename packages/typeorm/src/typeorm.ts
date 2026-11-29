import {
  BootError,
  Inject,
  InjectionToken,
  Module,
  type DynamicModule,
  type ModuleImport,
  type OnApplicationShutdown,
  type Provider,
  type Token,
} from '@elyest/core';
import { DataSource, EntityManager, type DataSourceOptions, type EntityTarget, type ObjectLiteral, type Repository } from 'typeorm';

/** The name of the default data source. */
export const DEFAULT_DATA_SOURCE = 'default';

/** Connection options: TypeORM's `DataSourceOptions`, plus the name elyest registers the data source under. */
export type TypeOrmModuleOptions = DataSourceOptions & {
  /** Register several data sources by giving each a name. Default `'default'`. */
  name?: string;
};

export interface TypeOrmModuleAsyncOptions {
  /** Default `'default'`. */
  name?: string;
  /** Modules whose exports `useFactory` needs (a global `ConfigModule` needs no import). */
  imports?: ModuleImport[];
  /** Tokens passed to `useFactory`, in order. */
  inject?: Token[];
  /** Builds the connection options, e.g. from `ConfigService`. May be async. */
  useFactory: (...deps: any[]) => DataSourceOptions | Promise<DataSourceOptions>;
}

const dataSourceTokens = new Map<string, Token<DataSource>>([[DEFAULT_DATA_SOURCE, DataSource]]);
const entityManagerTokens = new Map<string, Token<EntityManager>>([[DEFAULT_DATA_SOURCE, EntityManager]]);
const repositoryTokens = new Map<string, WeakMap<object, InjectionToken<Repository<any>>>>();

const nameOf = (name?: string): string => name ?? DEFAULT_DATA_SOURCE;

/** The token a data source is registered under: the `DataSource` class for the default one, a named token otherwise. */
export function getDataSourceToken(name?: string): Token<DataSource> {
  const key = nameOf(name);
  let token = dataSourceTokens.get(key);
  if (!token) {
    token = new InjectionToken<DataSource>(`elyest:typeorm:data-source:${key}`);
    dataSourceTokens.set(key, token);
  }
  return token;
}

/** The token of a data source's `EntityManager`: the `EntityManager` class for the default one. */
export function getEntityManagerToken(name?: string): Token<EntityManager> {
  const key = nameOf(name);
  let token = entityManagerTokens.get(key);
  if (!token) {
    token = new InjectionToken<EntityManager>(`elyest:typeorm:entity-manager:${key}`);
    entityManagerTokens.set(key, token);
  }
  return token;
}

const entityName = (entity: EntityTarget<any>): string =>
  typeof entity === 'function' ? entity.name : typeof entity === 'string' ? entity : ((entity as { name?: string }).name ?? String(entity));

/** The token of the repository of `entity` (the same token on every call), for `@Inject` or test overrides. */
export function getRepositoryToken<T extends ObjectLiteral>(entity: EntityTarget<T>, dataSourceName?: string): InjectionToken<Repository<T>> {
  const key = nameOf(dataSourceName);
  let byEntity = repositoryTokens.get(key);
  if (!byEntity) {
    byEntity = new WeakMap();
    repositoryTokens.set(key, byEntity);
  }
  if (typeof entity !== 'object' && typeof entity !== 'function') {
    throw new TypeError(`getRepositoryToken() needs an entity class or schema, got ${typeof entity}`);
  }
  let token = byEntity.get(entity as object);
  if (!token) {
    const suffix = key === DEFAULT_DATA_SOURCE ? '' : `@${key}`;
    token = new InjectionToken<Repository<T>>(`Repository<${entityName(entity)}>${suffix}`);
    byEntity.set(entity as object, token);
  }
  return token as InjectionToken<Repository<T>>;
}

/** Injects the repository of `entity`: `constructor(@InjectRepository(User) users: Repository<User>)`. */
export function InjectRepository(entity: EntityTarget<any>, dataSourceName?: string): ParameterDecorator {
  return Inject(getRepositoryToken(entity, dataSourceName));
}

/** Injects a data source. The default one can also be injected by type: `constructor(dataSource: DataSource)`. */
export function InjectDataSource(name?: string): ParameterDecorator {
  return Inject(getDataSourceToken(name));
}

/** Injects a data source's `EntityManager`. The default one can also be injected by type. */
export function InjectEntityManager(name?: string): ParameterDecorator {
  return Inject(getEntityManagerToken(name));
}

async function connect(name: string, options: DataSourceOptions): Promise<DataSource> {
  if (!options || typeof options !== 'object' || !('type' in options)) {
    throw new BootError(`TypeOrmModule (data source "${name}") needs connection options with a "type"`);
  }
  let dataSource: DataSource;
  try {
    // The constructor loads the driver package, so a missing driver fails here too
    dataSource = new DataSource(options);
    await dataSource.initialize();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BootError(`TypeOrmModule could not initialize the data source "${name}": ${reason}`);
  }
  // The hook lives on the data source itself, so whatever built it (even a module listed before forRoot, in a boot that
  // fails later) leaves it closed by the shutdown hooks
  const hook: OnApplicationShutdown['onApplicationShutdown'] = async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  };
  Object.defineProperty(dataSource, 'onApplicationShutdown', { value: hook, enumerable: false, configurable: true });
  return dataSource;
}

/** Providers shared by `forRoot` and `forRootAsync`: the data source and its entity manager. */
function rootProviders(name: string, optionsProvider: Provider, optionsToken: Token<DataSourceOptions>): Provider[] {
  const dataSourceToken = getDataSourceToken(name);
  return [
    optionsProvider,
    { provide: dataSourceToken, useFactory: (options: DataSourceOptions) => connect(name, options), inject: [optionsToken] },
    { provide: getEntityManagerToken(name), useFactory: (dataSource: DataSource) => dataSource.manager, inject: [dataSourceToken] },
  ];
}

function rootModule(name: string, providers: Provider[], imports: ModuleImport[] = []): DynamicModule {
  return {
    module: TypeOrmModule,
    global: true,
    imports,
    providers,
    exports: [getDataSourceToken(name), getEntityManagerToken(name)],
  };
}

/**
 * TypeORM as modules. `forRoot`/`forRootAsync` (global) open a data source while the app starts and close it when the
 * app stops; `forFeature` registers repositories for the entities a feature module uses.
 */
@Module({})
export class TypeOrmModule {
  /** Opens a data source with static options. The app does not start until it is connected. */
  static forRoot(options: TypeOrmModuleOptions): DynamicModule {
    const { name: rawName, ...dataSourceOptions } = options ?? ({} as TypeOrmModuleOptions);
    const name = nameOf(rawName);
    const optionsToken = new InjectionToken<DataSourceOptions>(`elyest:typeorm:options:${name}`);
    return rootModule(name, rootProviders(name, { provide: optionsToken, useValue: dataSourceOptions as DataSourceOptions }, optionsToken));
  }

  /** Opens a data source with options built by a factory, typically from `ConfigService`. */
  static forRootAsync(options: TypeOrmModuleAsyncOptions): DynamicModule {
    if (!options || typeof options.useFactory !== 'function') {
      throw new TypeError('TypeOrmModule.forRootAsync({ useFactory }) needs a useFactory that returns the connection options');
    }
    const name = nameOf(options.name);
    const optionsToken = new InjectionToken<DataSourceOptions>(`elyest:typeorm:options:${name}`);
    return rootModule(
      name,
      rootProviders(name, { provide: optionsToken, useFactory: options.useFactory, inject: options.inject ?? [] }, optionsToken),
      options.imports ?? [],
    );
  }

  /**
   * Registers the repositories of `entities` in the importing module, injectable with `@InjectRepository(Entity)`.
   * Every entity must be one of the data source's `entities`: an unknown one stops the app at boot.
   */
  static forFeature(entities: EntityTarget<any>[], dataSourceName?: string): DynamicModule {
    const name = nameOf(dataSourceName);
    const dataSourceToken = getDataSourceToken(name);
    const providers: Provider[] = entities.map((entity) => ({
      provide: getRepositoryToken(entity, name),
      useFactory: (dataSource: DataSource) => {
        if (typeof dataSource?.hasMetadata === 'function' && !dataSource.hasMetadata(entity)) {
          throw new BootError(
            `TypeOrmModule.forFeature: ${entityName(entity)} is not an entity of the data source "${name}". Add it to the "entities" of TypeOrmModule.forRoot`,
          );
        }
        return dataSource.getRepository(entity);
      },
      inject: [dataSourceToken],
    }));
    return { module: TypeOrmModule, providers, exports: providers.map((provider) => (provider as { provide: Token }).provide) };
  }
}

