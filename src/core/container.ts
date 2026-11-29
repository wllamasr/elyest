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
  useFactory: (...deps: any[]) => T;
  inject?: Array<Token | OptionalToken>;
  scope?: Scope;
}
export interface ExistingProvider<T = any> {
  provide: Token<T>;
  useExisting: Token<T>;
}

export type Provider<T = any> = Constructor<T> | ClassProvider<T> | ValueProvider<T> | FactoryProvider<T> | ExistingProvider<T>;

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
  provider: Exclude<Provider, Constructor>;
  scope: Scope;
}

const isOptionalToken = (value: unknown): value is OptionalToken =>
  typeof value === 'object' && value !== null && (value as OptionalToken).optional === true && 'token' in value;

/**
 * A dependency injection container. One per application (never a global), so two apps or two tests never share instances.
 * Constructor parameters are read from `design:paramtypes` (TypeScript `emitDecoratorMetadata`) or from `@Inject(token)`.
 * Cycles fail with the whole chain; an unknown token fails with what asked for it.
 */
export class Container {
  private readonly registrations = new Map<Token, Registration>();
  private readonly instances = new Map<Token, unknown>();
  private readonly resolving: Token[] = [];

  constructor(private readonly parent?: Container) {
    this.register({ provide: Container, useValue: this });
  }

  /** Registers providers; a later registration of the same token replaces the earlier one (used for test overrides). */
  register(...providers: Provider[]): this {
    for (const provider of providers) {
      const normalized = typeof provider === 'function' ? { provide: provider, useClass: provider } : provider;
      if (!normalized || normalized.provide === undefined || normalized.provide === null) {
        throw new DependencyResolutionError(`Invalid provider: ${tokenName(provider)}`);
      }
      const kinds = ['useClass', 'useValue', 'useFactory', 'useExisting'].filter((key) => key in normalized);
      if (kinds.length !== 1) {
        throw new DependencyResolutionError(`Provider ${tokenName(normalized.provide)} must have exactly one of useClass, useValue, useFactory or useExisting`);
      }
      let scope: Scope = 'singleton';
      if ('useClass' in normalized) {
        scope = normalized.scope ?? (Reflect.getOwnMetadata(INJECTABLE_KEY, normalized.useClass)?.scope as Scope | undefined) ?? 'singleton';
      } else if ('useFactory' in normalized) {
        scope = normalized.scope ?? 'singleton';
      }
      this.registrations.set(normalized.provide, { provider: normalized, scope });
      this.instances.delete(normalized.provide);
    }
    return this;
  }

  /** Whether `token` can be resolved here or in a parent (an unregistered `@Injectable` class counts). */
  has(token: Token): boolean {
    return this.registrations.has(token) || isInjectable(token) || (this.parent?.has(token) ?? false);
  }

  /** A child container: its own registrations first, then the parent's. */
  createChild(): Container {
    return new Container(this);
  }

  /** Resolves `token`. An `@Injectable` class that was never registered is registered on first use. */
  get<T>(token: Token<T>): T {
    return this.resolve(token, false, []) as T;
  }

  /** Resolves every registered singleton now, so a broken graph fails at boot instead of on the first request. */
  validate(): void {
    for (const [token, registration] of this.registrations) {
      if (registration.scope === 'singleton') this.get(token);
    }
  }

  /** Every resolved singleton instance (for lifecycle hooks). */
  resolvedInstances(): unknown[] {
    return [...this.instances.values()].filter((instance) => instance !== this);
  }

  private resolve(token: Token, isOptional: boolean, requestedBy: string[]): unknown {
    if (this.instances.has(token)) return this.instances.get(token);

    let registration = this.registrations.get(token);
    if (!registration) {
      if (this.parent?.has(token)) return this.parent.get(token);
      if (isInjectable(token)) {
        this.register(token as Constructor);
        registration = this.registrations.get(token)!;
      } else if (isOptional) {
        return undefined;
      } else {
        const chain = requestedBy.length ? ` (required by ${requestedBy.join(' -> ')})` : '';
        const hint = typeof token === 'function' ? ` Register it as a provider or mark it with @Injectable().` : ` Register a provider for it.`;
        throw new DependencyResolutionError(`No provider for ${tokenName(token)}${chain}.${hint}`);
      }
    }

    if (this.resolving.includes(token)) {
      const cycle = [...this.resolving.slice(this.resolving.indexOf(token)), token].map(tokenName).join(' -> ');
      throw new DependencyResolutionError(`Circular dependency: ${cycle}`);
    }

    this.resolving.push(token);
    let instance: unknown;
    try {
      instance = this.instantiate(registration.provider, [...requestedBy, tokenName(token)]);
    } finally {
      this.resolving.pop();
    }
    if (registration.scope === 'singleton') this.instances.set(token, instance);
    return instance;
  }

  private instantiate(provider: Exclude<Provider, Constructor>, chain: string[]): unknown {
    if ('useValue' in provider) return provider.useValue;
    if ('useExisting' in provider) return this.resolve(provider.useExisting, false, chain);
    if ('useFactory' in provider) {
      const deps = (provider.inject ?? []).map((dep) =>
        isOptionalToken(dep) ? this.resolve(dep.token, true, chain) : this.resolve(dep, false, chain),
      );
      return provider.useFactory(...deps);
    }
    const target = provider.useClass;
    const declared: unknown[] = Reflect.getMetadata('design:paramtypes', target) ?? [];
    // Inherited like `design:paramtypes`, so a subclass that keeps its parent's constructor keeps its tokens too
    const explicit: Record<number, Token> = Reflect.getMetadata(INJECT_PARAMS_KEY, target) ?? {};
    const optionals: number[] = Reflect.getMetadata(OPTIONAL_PARAMS_KEY, target) ?? [];
    const arity = Math.max(target.length, declared.length, ...Object.keys(explicit).map((key) => Number(key) + 1));
    const args: unknown[] = [];
    for (let index = 0; index < arity; index++) {
      const dependency = explicit[index] ?? declared[index];
      const isOptional = optionals.includes(index);
      if (dependency === undefined || dependency === Object || dependency === String || dependency === Number || dependency === Boolean) {
        if (isOptional) {
          args.push(undefined);
          continue;
        }
        throw new DependencyResolutionError(
          `Cannot resolve parameter #${index} of ${target.name}${chain.length > 1 ? ` (required by ${chain.slice(0, -1).join(' -> ')})` : ''}: ` +
            'its type is not a class (an interface, a primitive, or a circular import). Use @Inject(token).',
        );
      }
      args.push(this.resolve(dependency as Token, isOptional, chain));
    }
    return new target(...args);
  }
}
