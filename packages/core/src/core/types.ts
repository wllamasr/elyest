/** Anything with zod-style `safeParse` (zod 3/4, valibot adapters, your own). */
export interface SchemaLike<T = unknown> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues?: SchemaIssue[]; message?: string } };
}

export interface SchemaIssue {
  path?: PropertyKey[];
  message: string;
  code?: string;
}

/** What guards, interceptors and the authorizer see about the request being handled. */
export interface ExecutionContext {
  /** The Elysia context (`request`, `set`, `params`, `query`, `body`, `cookie`, `server`...). `user` is set after authentication. */
  readonly http: any;
  readonly request: Request;
  /** The authenticated principal, or `undefined`. */
  readonly user: unknown;
  readonly route: { method: string; path: string };
  getClass<T = any>(): new (...args: any[]) => T;
  /** The handler function itself (what `SetMetadata` on a method attaches to). */
  getHandler(): Function;
}

export interface CanActivate {
  canActivate(context: ExecutionContext): boolean | Promise<boolean>;
}

export interface Interceptor {
  /** Call `next()` to run the rest of the chain and the handler; return its (possibly transformed) result. */
  intercept(context: ExecutionContext, next: () => Promise<unknown>): unknown | Promise<unknown>;
}

/** Called once every provider of every module exists, imported modules first. Open connections and register handlers here. */
export interface OnModuleInit {
  onModuleInit(): void | Promise<void>;
}

/** Called after every `onModuleInit`, before `createApp` returns. */
export interface OnApplicationBootstrap {
  onApplicationBootstrap(): void | Promise<void>;
}

/** First shutdown hook (reverse init order): stop taking new work. */
export interface OnModuleDestroy {
  onModuleDestroy(signal?: string): void | Promise<void>;
}

/** Second shutdown hook, after every `onModuleDestroy`. */
export interface BeforeApplicationShutdown {
  beforeApplicationShutdown(signal?: string): void | Promise<void>;
}

/** Last shutdown hook: close connections. */
export interface OnApplicationShutdown {
  onApplicationShutdown(signal?: string): void | Promise<void>;
}

export interface Logger {
  error(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
}
