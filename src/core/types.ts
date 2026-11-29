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

/** Called once the app starts listening. */
export interface OnApplicationBootstrap {
  onApplicationBootstrap(): void | Promise<void>;
}

/** Called when the app stops. */
export interface OnApplicationShutdown {
  onApplicationShutdown(): void | Promise<void>;
}

export interface Logger {
  error(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
}
