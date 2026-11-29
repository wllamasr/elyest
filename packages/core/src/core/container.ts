import 'reflect-metadata';

/** A class that can be constructed with `new`. */
export type Constructor<T = any> = new (...args: any[]) => T;

/** A typed token for values that are not classes (configuration objects, interfaces, primitives). */
export class InjectionToken<T = unknown> {
  /** Phantom field so `InjectionToken<A>` and `InjectionToken<B>` do not unify. */
  declare readonly __type?: T;
  constructor(public readonly description: string) {}
  toString(): string {
    return `InjectionToken(${this.description})`;
  }
}

export type Token<T = any> = Constructor<T> | InjectionToken<T> | string | symbol;

/** `singleton`: one instance per container. `transient`: a new instance every time it is injected. */
export type Scope = 'singleton' | 'transient';

export interface ClassProvider<T = any> {
  provide: Token<T>;
  useClass: Constructor<T>;
  scope?: Scope;
}
export interface ValueProvider<T = any> {
  provide: Token<T>;
  useValue: T;
}
export interface FactoryProvider<T = any> {
  provide: Token<T>;
  /** May return a promise: the value is awaited while the app starts, before anything that depends on it is built. */
  useFactory: (...deps: any[]) => T | Promise<T>;
  inject?: Array<Token | OptionalToken>;
  scope?: Scope;
}
export interface ExistingProvider<T = any> {
  provide: Token<T>;
  useExisting: Token<T>;
}

export type Provider<T = any> = Constructor<T> | ClassProvider<T> | ValueProvider<T> | FactoryProvider<T> | ExistingProvider<T>;
type NormalizedProvider = Exclude<Provider, Constructor>;

/** Wraps a token in a factory's `inject` list so a missing provider resolves to `undefined` instead of failing. */
export interface OptionalToken {
  optional: true;
  token: Token;
}
export const optional = (token: Token): OptionalToken => ({ optional: true, token });

const INJECTABLE_KEY = Symbol('elyest:injectable');
const INJECT_PARAMS_KEY = Symbol('elyest:inject-params');
const OPTIONAL_PARAMS_KEY = Symbol('elyest:optional-params');

export interface InjectableOptions {
  scope?: Scope;
}

/** Marks a class as constructible by the container; its constructor parameters are injected by type (or by `@Inject`). */
export function Injectable(options: InjectableOptions = {}): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(INJECTABLE_KEY, { scope: options.scope ?? 'singleton' }, target);
  };
}

/** Whether a class carries `@Injectable()` (or a decorator built on it, such as `@Controller()`). */
export function isInjectable(target: unknown): boolean {
  return typeof target === 'function' && Reflect.hasOwnMetadata(INJECTABLE_KEY, target);
}

/** Injects the provider registered under `token` instead of the parameter's declared type (needed for interfaces, tokens and primitives). */
export function Inject(token: Token): ParameterDecorator {
  return (target, _propertyKey, index) => {
    const tokens: Record<number, Token> = { ...(Reflect.getOwnMetadata(INJECT_PARAMS_KEY, target) ?? {}) };
    tokens[index] = token;
    Reflect.defineMetadata(INJECT_PARAMS_KEY, tokens, target);
  };
}

/** The parameter resolves to `undefined` when nothing is registered for it. */
export function Optional(): ParameterDecorator {
  return (target, _propertyKey, index) => {
    const indexes: number[] = [...(Reflect.getOwnMetadata(OPTIONAL_PARAMS_KEY, target) ?? [])];
    indexes.push(index);
    Reflect.defineMetadata(OPTIONAL_PARAMS_KEY, indexes, target);
  };
}

export class DependencyResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DependencyResolutionError';
  }
}

export function tokenName(token: unknown): string {
  if (typeof token === 'function') return token.name || '<anonymous class>';
  if (typeof token === 'symbol') return token.toString();
  if (token instanceof InjectionToken) return token.toString();
  return String(token);
}

interface Registration {
  provider: NormalizedProvider;
  scope: Scope;
}

interface Dependency {
  token: Token;
  optional: boolean;
}

/** One resolved singleton: what it was registered under and the instance. */
export interface ResolvedInstance {
  token: Token;
  instance: unknown;
  /** The class it was built from (`useClass` or a class provider); `undefined` for values, factories and aliases. */
  metatype?: Constructor;
}

export interface ContainerOptions {
  /** Shown in error messages (a module's name). */
  name?: string;
  parent?: Container;
  /**
   * Looks a token up outside this container (another module's exports) when it is not registered here.
   * Return the container that can resolve it, or `undefined`.
   */
  resolveExternal?: (token: Token) => Container | undefined;
  /** Explains why a token is missing (e.g. "provided by X, which does not export it"); appended to the error. */
  explainMissing?: (token: Token) => string | undefined;
}

const isOptionalToken = (value: unknown): value is OptionalToken =>
  typeof value === 'object' && value !== null && (value as OptionalToken).optional === true && 'token' in value;

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';

const PRIMITIVE_TYPES: unknown[] = [undefined, Object, String, Number, Boolean, Array, Function, Promise];

/**
 * A dependency injection container. Never a global: each module of each application has its own, so two apps or two
 * tests never share instances. Constructor parameters are read from `design:paramtypes` (TypeScript
 * `emitDecoratorMetadata`) or from `@Inject(token)`. Cycles fail with the whole chain; an unknown token fails with what
 * asked for it. Async factories are awaited by `init()` / `getAsync()`.
 */
export class Container {
  readonly name: string;
  private readonly registrations = new Map<Token, Registration>();
  private readonly instances = new Map<Token, unknown>();
  private readonly pending = new Map<Token, Promise<unknown>>();
  private readonly parent?: Container;
  private readonly resolveExternal?: (token: Token) => Container | undefined;
  private readonly explainMissing?: (token: Token) => string | undefined;

  constructor(options: ContainerOptions | Container = {}) {
    // `new Container(parent)` is kept as a shorthand
    const opts: ContainerOptions = options instanceof Container ? { parent: options } : options;
    this.name = opts.name ?? 'Container';
    this.parent = opts.parent;
    this.resolveExternal = opts.resolveExternal;
    this.explainMissing = opts.explainMissing;
    this.register({ provide: Container, useValue: this });
  }

  /** Registers providers; a later registration of the same token replaces the earlier one (used for test overrides). */
  register(...providers: Provider[]): this {
    for (const provider of providers) {
      const normalized = normalizeProvider(provider);
      let scope: Scope = 'singleton';
      if ('useClass' in normalized) {
        scope = normalized.scope ?? (Reflect.getOwnMetadata(INJECTABLE_KEY, normalized.useClass)?.scope as Scope | undefined) ?? 'singleton';
      } else if ('useFactory' in normalized) {
        scope = normalized.scope ?? 'singleton';
      }
      this.registrations.set(normalized.provide, { provider: normalized, scope });
      this.instances.delete(normalized.provide);
      this.pending.delete(normalized.provide);
    }
    return this;
  }

  /** Whether `token` is registered in this very container. */
  hasOwn(token: Token): boolean {
    return this.registrations.has(token);
  }

  /** Whether `token` can be resolved from here: registered, visible through `resolveExternal`, in a parent, or an `@Injectable` class. */
  has(token: Token): boolean {
    return this.registrations.has(token) || !!this.resolveExternal?.(token) || isInjectable(token) || (this.parent?.has(token) ?? false);
  }

  /** Whether `token` is registered here, visible through `resolveExternal`, or visible in a parent (no `@Injectable` auto-registration). */
  isVisible(token: Token): boolean {
    return this.registrations.has(token) || !!this.resolveExternal?.(token) || (this.parent?.isVisible(token) ?? false);
  }

  /** The tokens registered in this container. */
  tokens(): Token[] {
    return [...this.registrations.keys()];
  }

  /** A child container: its own registrations first, then the parent's. */
  createChild(name?: string): Container {
    return new Container({ parent: this, name });
  }

  /** Resolves `token` synchronously. Fails if it (or a dependency) is an async factory that `init()`/`getAsync()` has not resolved yet. */
  get<T>(token: Token<T>): T {
    return this.resolveSync(token, false, []) as T;
  }

  /** Resolves `token`, awaiting async factories along the way. */
  getAsync<T>(token: Token<T>): Promise<T> {
    return this.resolveAsync(token, false, []) as Promise<T>;
  }

  /** Resolves every singleton registered here, awaiting async factories, so a broken graph fails at boot. */
  async init(): Promise<void> {
    for (const [token, registration] of this.registrations) {
      if (registration.scope === 'singleton') await this.getAsync(token);
    }
  }

  /** Synchronous `init()`: fails on async factories. */
  validate(): void {
    for (const [token, registration] of this.registrations) {
      if (registration.scope === 'singleton') this.get(token);
    }
  }

  /** Every resolved singleton of this container, in creation order (the container itself excluded). */
  resolved(): ResolvedInstance[] {
    const out: ResolvedInstance[] = [];
    for (const [token, instance] of this.instances) {
      if (instance === this) continue;
      const provider = this.registrations.get(token)?.provider;
      out.push({ token, instance, metatype: provider && 'useClass' in provider ? provider.useClass : undefined });
    }
    return out;
  }

  /** Every resolved singleton instance (for lifecycle hooks). */
  resolvedInstances(): unknown[] {
    return this.resolved().map((entry) => entry.instance);
  }

  /* ----------------------------------------------------------- internals */

  /** Where `token` comes from when it is not registered here, or the registration to build here. */
  private locate(token: Token, isOptional: boolean, chain: Token[]): { external: Container } | { registration: Registration } | { missing: true } {
    const own = this.registrations.get(token);
    if (own) return { registration: own };
    const external = this.resolveExternal?.(token);
    if (external) return { external };
    if (this.parent?.has(token)) return { external: this.parent };
    // A class another module provides but does not export is an error, never a silent second instance
    const explanation = this.explainMissing?.(token);
    if (isInjectable(token) && !explanation) {
      this.register(token as Constructor);
      return { registration: this.registrations.get(token)! };
    }
    if (isOptional) return { missing: true };
    const requiredBy = chain.length ? ` (required by ${chain.map(tokenName).join(' -> ')})` : '';
    const where = this.name !== 'Container' ? ` in ${this.name}` : '';
    const hint = explanation ?? (typeof token === 'function' ? 'Register it as a provider or mark it with @Injectable().' : 'Register a provider for it.');
    throw new DependencyResolutionError(`No provider for ${tokenName(token)}${where}${requiredBy}. ${hint}`);
  }

  private assertNoCycle(token: Token, chain: Token[]): void {
    const at = chain.indexOf(token);
    if (at >= 0) {
      throw new DependencyResolutionError(`Circular dependency: ${[...chain.slice(at), token].map(tokenName).join(' -> ')}`);
    }
  }

  private resolveSync(token: Token, isOptional: boolean, chain: Token[]): unknown {
    if (this.instances.has(token)) return this.instances.get(token);
    const found = this.locate(token, isOptional, chain);
    if ('missing' in found) return undefined;
    if ('external' in found) return found.external.resolveSync(token, isOptional, chain);
    this.assertNoCycle(token, chain);
    if (this.pending.has(token)) {
      throw new DependencyResolutionError(`${tokenName(token)} is still being created asynchronously; resolve it with getAsync().`);
    }
    const next = [...chain, token];
    const { provider, scope } = found.registration;
    const deps = this.dependenciesOf(provider, next).map((dep) => this.resolveSync(dep.token, dep.optional, next));
    const value = this.construct(provider, deps, next);
    if (isPromiseLike(value)) {
      throw new DependencyResolutionError(
        `${tokenName(token)} has an async factory; it is available after the app has started (or through getAsync()).`,
      );
    }
    if (scope === 'singleton') this.instances.set(token, value);
    return value;
  }

  private resolveAsync(token: Token, isOptional: boolean, chain: Token[]): Promise<unknown> {
    if (this.instances.has(token)) return Promise.resolve(this.instances.get(token));
    let found: ReturnType<Container['locate']>;
    try {
      found = this.locate(token, isOptional, chain);
    } catch (error) {
      return Promise.reject(error);
    }
    if ('missing' in found) return Promise.resolve(undefined);
    if ('external' in found) return found.external.resolveAsync(token, isOptional, chain);
    try {
      this.assertNoCycle(token, chain);
    } catch (error) {
      return Promise.reject(error);
    }
    const { provider, scope } = found.registration;
    if (scope === 'singleton') {
      const inFlight = this.pending.get(token);
      if (inFlight) return inFlight;
    }
    const next = [...chain, token];
    const build = (async () => {
      const deps: unknown[] = [];
      for (const dep of this.dependenciesOf(provider, next)) deps.push(await this.resolveAsync(dep.token, dep.optional, next));
      return await this.construct(provider, deps, next);
    })();
    if (scope !== 'singleton') return build;
    this.pending.set(token, build);
    return build.then(
      (value) => {
        this.instances.set(token, value);
        this.pending.delete(token);
        return value;
      },
      (error) => {
        this.pending.delete(token);
        throw error;
      },
    );
  }

  private dependenciesOf(provider: NormalizedProvider, chain: Token[]): Dependency[] {
    if ('useValue' in provider) return [];
    if ('useExisting' in provider) return [{ token: provider.useExisting, optional: false }];
    if ('useFactory' in provider) {
      return (provider.inject ?? []).map((dep) => (isOptionalToken(dep) ? { token: dep.token, optional: true } : { token: dep, optional: false }));
    }
    const target = provider.useClass;
    const declared: unknown[] = Reflect.getMetadata('design:paramtypes', target) ?? [];
    // Inherited like `design:paramtypes`, so a subclass that keeps its parent's constructor keeps its tokens too
    const explicit: Record<number, Token> = Reflect.getMetadata(INJECT_PARAMS_KEY, target) ?? {};
    const optionals: number[] = Reflect.getMetadata(OPTIONAL_PARAMS_KEY, target) ?? [];
    const arity = Math.max(target.length, declared.length, ...Object.keys(explicit).map((key) => Number(key) + 1));
    const deps: Dependency[] = [];
    for (let index = 0; index < arity; index++) {
      const dependency = explicit[index] ?? declared[index];
      const isOptional = optionals.includes(index);
      if (explicit[index] === undefined && PRIMITIVE_TYPES.includes(dependency)) {
        if (isOptional) {
          deps.push({ token: Symbol('elyest:unresolvable'), optional: true });
          continue;
        }
        const requiredBy = chain.length > 1 ? ` (required by ${chain.slice(0, -1).map(tokenName).join(' -> ')})` : '';
        throw new DependencyResolutionError(
          `Cannot resolve parameter #${index} of ${target.name}${requiredBy}: ` +
            'its type is not a class (an interface, a primitive, or a circular import). Use @Inject(token).',
        );
      }
      deps.push({ token: dependency as Token, optional: isOptional });
    }
    return deps;
  }

  private construct(provider: NormalizedProvider, deps: unknown[], _chain: Token[]): unknown {
    if ('useValue' in provider) return provider.useValue;
    if ('useExisting' in provider) return deps[0];
    if ('useFactory' in provider) return provider.useFactory(...deps);
    return new provider.useClass(...deps);
  }
}

/** A provider in its object form. */
export function normalizeProvider(provider: Provider): NormalizedProvider {
  const normalized = typeof provider === 'function' ? { provide: provider, useClass: provider } : provider;
  if (!normalized || normalized.provide === undefined || normalized.provide === null) {
    throw new DependencyResolutionError(`Invalid provider: ${tokenName(provider)}`);
  }
  const kinds = ['useClass', 'useValue', 'useFactory', 'useExisting'].filter((key) => key in normalized);
  if (kinds.length !== 1) {
    throw new DependencyResolutionError(`Provider ${tokenName(normalized.provide)} must have exactly one of useClass, useValue, useFactory or useExisting`);
  }
  return normalized;
}

/** The token a provider is registered under. */
export const providerToken = (provider: Provider): Token => normalizeProvider(provider).provide;
