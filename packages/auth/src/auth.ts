import {
  AUTHENTICATOR,
  AUTHORIZER,
  BootError,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  evaluateRule,
  type Authenticator,
  type Authorizer,
  type DynamicModule,
  type ExecutionContext,
  type ModuleImport,
  type Rule,
  type Token,
} from '@elyest/core';
import type { AuthStrategy } from './strategy';

export interface AuthModuleOptions {
  /** Tried in order; at least one. A strategy that finds no credential passes the request to the next one. */
  strategies: AuthStrategy[];
  /** Replaces the permission check: judges every `@Authorize(requirement)` with the shape of requirement you choose. */
  authorize?: (user: any, requirement: unknown, context: ExecutionContext) => boolean | Promise<boolean>;
  /** The permissions of a user. Default: `user.permissions` when it is an array or a `Set`, none otherwise. */
  permissionsOf?: (user: any) => Iterable<string> | undefined;
}

export interface AuthModuleAsyncOptions {
  /** Modules whose exports `useFactory` needs (a global `ConfigModule` needs no import). */
  imports?: ModuleImport[];
  /** Tokens passed to `useFactory`, in order. */
  inject?: Token[];
  /** Builds the options, e.g. a `jwtStrategy` from `ConfigService`. May be async. */
  useFactory: (...deps: any[]) => AuthModuleOptions | Promise<AuthModuleOptions>;
}

const AUTH_OPTIONS = new InjectionToken<AuthModuleOptions>('elyest:auth:options');

const defaultPermissionsOf = (user: any): Iterable<string> | undefined => {
  const permissions = user?.permissions;
  return Array.isArray(permissions) || permissions instanceof Set ? permissions : undefined;
};

function isRule(value: unknown): value is Rule {
  if (typeof value === 'string') return true;
  if (typeof value !== 'object' || value === null) return false;
  const rule = value as { op?: unknown; rules?: unknown };
  return (rule.op === 'AND' || rule.op === 'OR') && Array.isArray(rule.rules) && rule.rules.every(isRule);
}

/** Authenticates requests with the configured strategies and judges `@Authorize` against the user's permissions. */
@Injectable()
export class AuthService implements Authenticator, Authorizer {
  private readonly strategies: readonly AuthStrategy[];

  constructor(@Inject(AUTH_OPTIONS) private readonly options: AuthModuleOptions) {
    const strategies = options?.strategies;
    if (!Array.isArray(strategies) || strategies.length === 0) {
      throw new BootError('AuthModule needs at least one strategy, e.g. { strategies: [jwtStrategy({ ... })] }');
    }
    for (const strategy of strategies) {
      if (!strategy || typeof strategy.authenticate !== 'function') {
        throw new BootError('AuthModule: every strategy needs a name and an authenticate(context) function');
      }
    }
    this.strategies = [...strategies];
  }

  /** The principal of the request, or `null` when no strategy found a credential. An invalid credential throws a 401. */
  async authenticate(context: any): Promise<unknown> {
    for (const strategy of this.strategies) {
      const principal = await strategy.authenticate(context);
      if (principal !== undefined && principal !== null) return principal;
    }
    return null;
  }

  /** Judges `@Authorize(requirement)`: the `authorize` option when given, otherwise a permission name or a `Rule` tree. */
  async authorize(user: any, requirement: unknown, context: ExecutionContext): Promise<boolean> {
    if (this.options.authorize) return this.options.authorize(user, requirement, context);
    if (!isRule(requirement)) {
      throw new TypeError(
        'AuthService can only judge a permission name or a Rule (And/Or) in @Authorize(...); pass one of those, or give AuthModule an authorize function for other requirements',
      );
    }
    const granted = new Set<string>((this.options.permissionsOf ?? defaultPermissionsOf)(user) ?? []);
    return evaluateRule(requirement, (permission) => granted.has(permission));
  }
}

function authModule(optionsProvider: DynamicModule['providers'] & object, imports: ModuleImport[] = []): DynamicModule {
  return {
    module: AuthModule,
    global: true,
    imports,
    providers: [
      ...optionsProvider,
      AuthService,
      { provide: AUTHENTICATOR, useExisting: AuthService },
      { provide: AUTHORIZER, useExisting: AuthService },
    ],
    exports: [AuthService, AUTHENTICATOR, AUTHORIZER],
  };
}

/** Authentication and authorization as a global module: `createApp` uses it through `AUTHENTICATOR` and `AUTHORIZER`. */
@Module({})
export class AuthModule {
  /** Registers the strategies and the authorizer with static options. */
  static forRoot(options: AuthModuleOptions): DynamicModule {
    return authModule([{ provide: AUTH_OPTIONS, useValue: options }]);
  }

  /** Registers them with options built by a factory, typically from `ConfigService`. */
  static forRootAsync(options: AuthModuleAsyncOptions): DynamicModule {
    if (!options || typeof options.useFactory !== 'function') {
      throw new TypeError('AuthModule.forRootAsync({ useFactory }) needs a useFactory that returns the options');
    }
    return authModule([{ provide: AUTH_OPTIONS, useFactory: options.useFactory, inject: options.inject ?? [] }], options.imports ?? []);
  }
}
