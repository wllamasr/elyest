import { BootError, Inject, InjectionToken, Module, optional, tokenName, type DynamicModule, type Provider, type SchemaLike, type SchemaIssue } from '@elyest/core';
import { findSecretProblems, type SecretsSpec } from '@elyest/core/security';

/** The raw source of configuration: usually `process.env` or `Bun.env`, passed in by the application. */
export type Env = Readonly<Record<string, string | undefined>>;

/** A named group of settings, built from the environment by `registerConfig`. */
export interface ConfigNamespace<T> {
  readonly name: string;
  /** The token to inject the namespace with (`@InjectConfig(namespace)` is the same). */
  readonly token: InjectionToken<T>;
  readonly load: (env: Env) => T;
  readonly schema?: SchemaLike<T>;
}

/** The type of the settings of a namespace: `ConfigOf<typeof databaseConfig>`. */
export type ConfigOf<N> = N extends ConfigNamespace<infer T> ? T : never;

export interface ConfigModuleOptions<T> {
  /** The environment to read. Required: pass `process.env` (or `Bun.env`, or a plain object in tests). It is copied once. */
  env: Record<string, string | undefined>;
  /** Validates (and may transform, e.g. coerce numbers) the whole environment into `T`. Without it, values are the raw strings. */
  schema?: SchemaLike<T>;
  /** Namespaces to build and validate at boot, injectable everywhere the module is visible. */
  load?: ConfigNamespace<any>[];
  /** Names that must hold strong secrets (long, not a placeholder). Checked at boot. */
  secrets?: SecretsSpec;
  /** Make `ConfigService`, the environment and the namespaces injectable in every module. Default `true`. */
  global?: boolean;
}

/** The environment copy held by `ConfigModule.forRoot`, injectable for namespaces registered with `forFeature`. */
export const CONFIG_ENV = new InjectionToken<Env>('elyest:config:env');

/** Thrown at boot when the configuration is invalid. The message lists every problem, never the values. */
export class ConfigValidationError extends BootError {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigValidationError';
  }
}

/** Declares a namespace of settings: `registerConfig('database', (env) => ({ url: env.DATABASE_URL }), schema)`. */
export function registerConfig<T>(name: string, load: (env: Env) => T, schema?: SchemaLike<T>): ConfigNamespace<T> {
  if (!name || typeof load !== 'function') throw new TypeError('registerConfig(name, load) needs a name and a load function');
  return Object.freeze({ name, token: new InjectionToken<T>(`elyest:config:${name}`), load, schema });
}

/** Injects the settings of a namespace: `constructor(@InjectConfig(databaseConfig) db: ConfigOf<typeof databaseConfig>)`. */
export function InjectConfig(namespace: ConfigNamespace<any>): ParameterDecorator {
  return Inject(namespace.token);
}

const issueKey = (prefix: string, issue: SchemaIssue): string => {
  const path = (issue.path ?? []).map(String).join('.');
  return [prefix, path].filter(Boolean).join('.') || '(root)';
};

/** Runs a schema; returns the parsed value, or the problems (keys and messages only, never values). */
function validate<T>(schema: SchemaLike<T> | undefined, value: unknown, prefix: string): { value?: T; problems: string[] } {
  if (!schema) return { value: value as T, problems: [] };
  const result = schema.safeParse(value);
  if (result.success) return { value: result.data, problems: [] };
  const issues = result.error.issues ?? [];
  if (!issues.length) return { problems: [`${prefix || '(root)'}: ${result.error.message ?? 'invalid'}`] };
  return { problems: issues.map((issue) => `${issueKey(prefix, issue)}: ${issue.message}`) };
}

function loadNamespace<T>(namespace: ConfigNamespace<T>, env: Env): { value?: T; problems: string[] } {
  let raw: T;
  try {
    raw = namespace.load(env);
  } catch (error) {
    return { problems: [`${namespace.name}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  return validate(namespace.schema, raw, namespace.name);
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    const proto = Object.getPrototypeOf(value);
    // Only plain data is frozen; class instances (URL, Date...) are left as they are
    if (proto === Object.prototype || proto === null || Array.isArray(value)) {
      Object.freeze(value);
      for (const child of Object.values(value as object)) deepFreeze(child);
    }
  }
  return value;
};

/** Keys of `T`; any string when `T` is unknown (e.g. `ConfigService` resolved without a type argument). */
type KeyOf<T> = unknown extends T ? string : keyof T;
type ValueOf<T, K> = unknown extends T ? string | undefined : K extends keyof T ? T[K] : never;

/** Typed, read-only access to the validated configuration. Injected by class: `constructor(config: ConfigService<AppConfig>)`. */
export class ConfigService<T = Record<string, string | undefined>> {
  constructor(
    private readonly values: Readonly<T>,
    private readonly namespaces: ReadonlyMap<string, unknown> = new Map(),
  ) {}

  /** The value of `key` (after the schema's transformations), or `undefined`. */
  get<K extends KeyOf<T>>(key: K): ValueOf<T, K> {
    return (this.values as Record<PropertyKey, unknown>)[key as PropertyKey] as ValueOf<T, K>;
  }

  /** The value of `key`; throws when it is `undefined` or `null`. */
  getOrThrow<K extends KeyOf<T>>(key: K): NonNullable<ValueOf<T, K>> {
    const value = this.get(key);
    if (value === undefined || value === null) throw new Error(`Configuration value "${String(key)}" is not set`);
    return value as NonNullable<ValueOf<T, K>>;
  }

  /** Every value, frozen. */
  all(): Readonly<T> {
    return this.values;
  }

  /** The settings of a namespace loaded by `ConfigModule.forRoot({ load })`. */
  namespace<N>(namespace: ConfigNamespace<N>): N {
    if (!this.namespaces.has(namespace.name)) {
      throw new Error(`Configuration namespace "${namespace.name}" is not loaded; add it to ConfigModule.forRoot({ load }) or inject it from ConfigModule.forFeature()`);
    }
    return this.namespaces.get(namespace.name) as N;
  }
}

const ROOT_VALUES = new InjectionToken<{ values: unknown; namespaces: Map<string, unknown> }>('elyest:config:root');

function assertUniqueNames(namespaces: ConfigNamespace<any>[], where: string): void {
  const seen = new Set<string>();
  for (const namespace of namespaces) {
    if (seen.has(namespace.name)) throw new BootError(`${where} loads the configuration namespace "${namespace.name}" twice`);
    seen.add(namespace.name);
  }
}

/**
 * Configuration as a module: validated once at boot, then injected as `ConfigService` and namespaces. It never reads
 * `process.env` itself: the application passes the environment in.
 */
@Module({})
export class ConfigModule {
  /** The application's configuration. Global by default. Validation problems make `createApp` reject with a `ConfigValidationError`. */
  static forRoot<T = Record<string, string | undefined>>(options: ConfigModuleOptions<T>): DynamicModule {
    if (!options || typeof options.env !== 'object' || options.env === null) {
      throw new TypeError('ConfigModule.forRoot({ env }) needs the environment to read, e.g. { env: process.env }');
    }
    const env: Env = Object.freeze({ ...options.env });
    const load = options.load ?? [];
    assertUniqueNames(load, 'ConfigModule.forRoot');

    const providers: Provider[] = [
      { provide: CONFIG_ENV, useValue: env },
      {
        provide: ROOT_VALUES,
        useFactory: () => {
          const problems: string[] = [];
          if (options.secrets) problems.push(...findSecretProblems(env, options.secrets));
          const root = validate(options.schema, env, '');
          problems.push(...root.problems);
          const namespaces = new Map<string, unknown>();
          for (const namespace of load) {
            const result = loadNamespace(namespace, env);
            problems.push(...result.problems);
            namespaces.set(namespace.name, deepFreeze(result.value));
          }
          if (problems.length) throw new ConfigValidationError(problems);
          return { values: deepFreeze(root.value), namespaces };
        },
      },
      {
        provide: ConfigService,
        useFactory: (root: { values: T; namespaces: Map<string, unknown> }) => new ConfigService<T>(root.values, root.namespaces),
        inject: [ROOT_VALUES],
      },
      ...load.map((namespace) => ({
        provide: namespace.token,
        useFactory: (root: { namespaces: Map<string, unknown> }) => root.namespaces.get(namespace.name),
        inject: [ROOT_VALUES],
      })),
    ];
    return {
      module: ConfigModule,
      global: options.global ?? true,
      providers,
      exports: [ConfigService, CONFIG_ENV, ...load.map((namespace) => namespace.token)],
    };
  }

  /** Namespaces owned by a feature module, built from the environment given to `forRoot` (which must be global). */
  static forFeature(...namespaces: ConfigNamespace<any>[]): DynamicModule {
    assertUniqueNames(namespaces, 'ConfigModule.forFeature');
    return {
      module: ConfigModule,
      providers: namespaces.map((namespace) => ({
        provide: namespace.token,
        useFactory: (env?: Env) => {
          if (!env) {
            throw new BootError(
              `ConfigModule.forFeature(${namespace.name}) needs a global ConfigModule.forRoot({ env }) in the application (${tokenName(CONFIG_ENV)} is not visible)`,
            );
          }
          const result = loadNamespace(namespace, env);
          if (result.problems.length) throw new ConfigValidationError(result.problems);
          return deepFreeze(result.value);
        },
        inject: [optional(CONFIG_ENV)],
      })),
      exports: namespaces.map((namespace) => namespace.token),
    };
  }
}
