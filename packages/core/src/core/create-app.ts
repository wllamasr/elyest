import { Elysia, type ElysiaConfig } from 'elysia';
import 'reflect-metadata';
import { ForbiddenError, HttpError, UnauthorizedError, ValidationError } from '../errors';
import { createBodyLimits, type BodyLimitOptions } from '../security/body-limit';
import { createCsrfGuard, type CsrfOptions } from '../security/csrf';
import { runWithRequestMemo } from '../utils/request-memo';
import { ApplicationContext } from './app-context';
import { tokenName, type Constructor, type Container, type Provider, type Token } from './container';
import type { GuardRef, InterceptorRef, ModuleImport } from './decorators';
import { DiscoveryService } from './discovery';
import { corsHeaders, corsPreflight, securityHeaders, withHeaders, type CorsOptions, type SecurityHeadersOptions } from './http-security';
import { MODULE_GRAPH, applyOverrides, buildModuleGraph } from './modules';
import { Reflector } from './reflector';
import { BootError, collectRoutes, type RouteRecord } from './routes';
import { applySerializer, compileParam, toPlainResponse } from './serialize';
import { APP_ROUTES, AUTHENTICATOR, AUTHORIZER } from './tokens';
import type { Authenticator, Authorizer, CanActivate, ExecutionContext, Interceptor, Logger } from './types';

export interface AppOptions {
  /** Root modules (classes or dynamic modules); their imports are walked once each. */
  modules?: ModuleImport[];
  /** App-level controllers, outside any module. They can inject app-level providers and the root modules' exports. */
  controllers?: Constructor[];
  /** App-level providers, held by a global root module: every module can inject them. */
  providers?: Provider[];
  /** Replace a provider wherever it is registered (or add it to the root module): test doubles. */
  overrides?: Provider[];

  /**
   * Resolves the principal of a request (from a cookie, a bearer token...). Return `null`/`undefined` for anonymous.
   * On a `@Public()` route a thrown error is treated as anonymous, so a stale credential never locks a public page.
   * A module can provide `AUTHENTICATOR` instead; giving both is a boot error.
   */
  authenticate?: (context: any) => unknown | Promise<unknown>;
  /** Judges `@Authorize(requirement)`. Required as soon as one route uses `@Authorize` (checked at boot), unless a module provides `AUTHORIZER`. `false` is a 403. */
  authorizer?: (user: any, requirement: unknown, context: ExecutionContext) => boolean | Promise<boolean>;

  /** Run on every route, before class and method guards. */
  guards?: GuardRef[];
  /** Wrap every route, outside class and method interceptors. */
  interceptors?: InterceptorRef[];
  /** Called before the route's access check, e.g. a rate limiter's `check`. Throw an `HttpError` to refuse. */
  beforeHandle?: Array<(context: any) => unknown | Promise<unknown>>;

  /** CORS; off unless configured. */
  cors?: CorsOptions | false;
  /** Security headers on every answer; on by default. */
  securityHeaders?: SecurityHeadersOptions | false;
  /** Origin check on state-changing requests (cookie-session CSRF defence); on by default. */
  csrf?: CsrfOptions | false;
  /** Declared body size limits checked before the body is read; on by default. `maxRequestBodyBytes` sets Bun's hard ceiling. */
  bodyLimit?: (BodyLimitOptions & { maxRequestBodyBytes?: number }) | false;

  /** Include error messages of unexpected errors and stack traces in answers. Never in production. Default false. */
  exposeErrorDetails?: boolean;
  /** Called for every `HttpError` before it is answered (e.g. clear session cookies on a 401). */
  onHttpError?: (error: HttpError, context: any) => void;
  logger?: Logger;
  /** Passed to `new Elysia(...)`. `serve.maxRequestBodySize` is set from `bodyLimit` unless given here. */
  elysia?: ElysiaConfig<any>;
}

const appContexts = new WeakMap<object, ApplicationContext>();

/** The application context (providers, module containers, shutdown) behind an app built by `createApp`. */
export function getApplicationContext(app: object): ApplicationContext {
  const context = appContexts.get(app);
  if (!context) throw new Error('This app was not created by elyest createApp()');
  return context;
}

const resolveRef = async <T>(container: Container, ref: Constructor<T> | T): Promise<T> =>
  typeof ref === 'function' ? container.getAsync(ref as Constructor<T>) : (ref as T);

const defaultLogger: Logger = {
  error: (message, meta) => console.error(message, meta ?? ''),
  warn: (message, meta) => console.warn(message, meta ?? ''),
};

/**
 * Builds an Elysia app from decorated controllers. The pipeline of every route, in order:
 * `beforeHandle` hooks → authenticate → access (`@Public`/`@Authenticated`/`@Authorize`) → guards (global, class, method) →
 * parameters (validated) → interceptors (global, class, method) → handler → `@Serialize` (fails closed).
 * Everything that can be wrong with the wiring fails here, at boot, not on the first request: the promise rejects.
 * Async providers are awaited, then `onModuleInit` and `onApplicationBootstrap` run, before the app is returned.
 */
export async function createApp(options: AppOptions = {}) {
  const booting: { context?: ApplicationContext } = {};
  try {
    return await buildApp(options, booting);
  } catch (error) {
    // Close what was already built (an open database connection...) so a failed boot leaks nothing
    await booting.context?.close('boot-failure').catch((cleanupError: unknown) => {
      (options.logger ?? defaultLogger).error('Shutdown hooks failed after a failed boot', cleanupError);
    });
    throw error;
  }
}

async function buildApp(options: AppOptions, booting: { context?: ApplicationContext }) {
  const logger = options.logger ?? defaultLogger;
  const graph = buildModuleGraph({
    modules: options.modules ?? [],
    providers: [Reflector, DiscoveryService, ...(options.providers ?? [])],
    controllers: options.controllers ?? [],
  });
  const context = new ApplicationContext(graph);
  booting.context = context;
  graph.root.container.register({ provide: MODULE_GRAPH, useValue: graph });
  graph.root.exportTokens.add(MODULE_GRAPH);
  applyOverrides(graph, options.overrides ?? []);

  const routes = collectRoutes(graph.nodes.flatMap((node) => node.controllers));
  graph.root.container.register({ provide: APP_ROUTES, useValue: Object.freeze([...routes]) });
  graph.root.exportTokens.add(APP_ROUTES);

  const rootContainer = graph.root.container;
  // The authenticator and the authorizer come from the createApp options or from a module (AUTHENTICATOR / AUTHORIZER), never both
  const authenticatorFromDi = rootContainer.isVisible(AUTHENTICATOR);
  const authorizerFromDi = rootContainer.isVisible(AUTHORIZER);
  if (options.authenticate && authenticatorFromDi) {
    throw new BootError('createApp() has an authenticate option and a module provides AUTHENTICATOR; keep one.');
  }
  if (options.authorizer && authorizerFromDi) {
    throw new BootError('createApp() has an authorizer option and a module provides AUTHORIZER; keep one.');
  }
  if (!options.authorizer && !authorizerFromDi) {
    const needing = routes.find((route) => route.access.kind === 'authorize');
    if (needing) {
      throw new BootError(
        `${needing.controller.name}.${String(needing.handlerName)} uses @Authorize but createApp() has no authorizer (option or AUTHORIZER provider).`,
      );
    }
  }

  // Resolve every module's providers now, imported modules first: a missing provider or a cycle is a boot failure
  for (const node of graph.nodes) await node.container.init();
  const authenticate = options.authenticate ?? (authenticatorFromDi ? await diHook<Authenticator>(AUTHENTICATOR, 'authenticate') : undefined);
  const authorizer = options.authorizer ?? (authorizerFromDi ? await diHook<Authorizer>(AUTHORIZER, 'authorize') : undefined);
  const globalGuards = await Promise.all((options.guards ?? []).map((ref) => resolveRef<CanActivate>(rootContainer, ref)));
  const globalInterceptors = await Promise.all((options.interceptors ?? []).map((ref) => resolveRef<Interceptor>(rootContainer, ref)));
  const routeDeps = new Map<RouteRecord, { guards: CanActivate[]; interceptors: Interceptor[] }>();
  for (const route of routes) {
    const moduleContainer = graph.moduleOf(route.controller).container;
    routeDeps.set(route, {
      guards: await Promise.all(route.guards.map((ref) => resolveRef<CanActivate>(moduleContainer, ref))),
      interceptors: await Promise.all(route.interceptors.map((ref) => resolveRef<Interceptor>(moduleContainer, ref))),
    });
  }

  const bodyLimits = options.bodyLimit === false ? undefined : createBodyLimits(options.bodyLimit ?? {});
  for (const route of routes) {
    if (route.uploadLimit) {
      if (!bodyLimits) throw new BootError(`${route.controller.name}.${String(route.handlerName)} declares @UploadLimit but bodyLimit is off`);
      bodyLimits.registerRoute(route.method, route.fullPath, route.uploadLimit);
    }
  }
  const cors = options.cors || undefined;
  // An origin trusted for CORS (an exact list) is trusted for state-changing requests too; a predicate must be repeated in `csrf.allowedOrigins`
  const corsOrigins = cors && Array.isArray(cors.origins) ? cors.origins : [];
  const csrfGuard =
    options.csrf === false
      ? undefined
      : createCsrfGuard({ ...(options.csrf ?? {}), allowedOrigins: [...(options.csrf?.allowedOrigins ?? []), ...corsOrigins] });
  const baseHeaders = options.securityHeaders === false ? {} : securityHeaders(options.securityHeaders ?? {});

  const elysiaConfig: ElysiaConfig<any> = { ...(options.elysia ?? {}) };
  if (bodyLimits && elysiaConfig.serve?.maxRequestBodySize === undefined) {
    const explicit = options.bodyLimit ? options.bodyLimit.maxRequestBodyBytes : undefined;
    elysiaConfig.serve = { ...(elysiaConfig.serve ?? {}), maxRequestBodySize: bodyLimits.maxRequestBodyBytes(explicit) };
  }

  const app = new Elysia(elysiaConfig)
    // Headers first, on `set`, so errors thrown later still carry them; refusals here are cheap and happen before the body is read
    .onRequest(({ request, set }) => {
      const headers = cors ? { ...baseHeaders, ...corsHeaders(cors, request) } : baseHeaders;
      Object.assign(set.headers, headers);
      if (cors) {
        const preflight = corsPreflight(cors, request, baseHeaders);
        if (preflight) return preflight;
      }
      const refused = csrfGuard?.(request) ?? bodyLimits?.guard(request);
      if (refused) return withHeaders(refused, headers);
    })
    .onError(({ code, error, set, request, ...context }) => {
      if (error instanceof HttpError) {
        options.onHttpError?.(error, { request, set, ...context });
        set.status = error.status;
        if (error.headers) Object.assign(set.headers, error.headers);
        if (error instanceof ValidationError) {
          return { status: error.status, message: error.message, error: error.name, errors: error.errors };
        }
        return {
          status: error.status,
          message: error.message,
          error: error.name,
          ...(error.code ? { code: error.code } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
          ...(options.exposeErrorDetails ? { stack: error.stack } : {}),
        };
      }
      if (code === 'NOT_FOUND') {
        set.status = 404;
        return { status: 404, message: 'Not Found', error: 'NotFoundError' };
      }
      // An unreadable body is the client's error, not ours
      if (code === 'PARSE') {
        set.status = 400;
        return { status: 400, message: 'Bad Request', error: 'BadRequestError' };
      }
      if (code === 'VALIDATION') {
        set.status = 422;
        return { status: 422, message: 'Validation failed', error: 'ValidationError' };
      }
      const unexpected = error as Error;
      logger.error('[elyest] Unhandled error', { message: unexpected?.message, stack: unexpected?.stack, code });
      set.status = 500;
      return {
        status: 500,
        message: options.exposeErrorDetails ? unexpected?.message || 'Internal Server Error' : 'Internal Server Error',
        error: 'InternalServerError',
        ...(options.exposeErrorDetails ? { stack: unexpected?.stack } : {}),
      };
    });

  for (const route of routes) registerRoute(app, route);

  app.onStop(() => context.close());
  appContexts.set(app, context);
  await context.init();
  return app;

  /** The method `method` of the instance provided under `token`, bound to it; a provider without that method is a boot error. */
  async function diHook<T extends object>(token: Token<T>, method: string): Promise<(...args: any[]) => any> {
    const instance = (await rootContainer.getAsync(token)) as Record<string, unknown>;
    const fn = instance?.[method];
    if (typeof fn !== 'function') throw new BootError(`The provider of ${tokenName(token)} has no ${method}() method.`);
    return fn.bind(instance);
  }

  function registerRoute(target: Elysia<any, any, any, any, any, any, any>, route: RouteRecord) {
    const instance: any = graph.moduleOf(route.controller).container.get(route.controller);
    const deps = routeDeps.get(route)!;
    const guards = [...globalGuards, ...deps.guards];
    const interceptors = [...globalInterceptors, ...deps.interceptors];
    const resolvers = route.params.map((param) => ({ index: param.index, resolve: compileParam(param) }));
    const arity = resolvers.reduce((max, r) => Math.max(max, r.index + 1), 0);
    const at = `${route.controller.name}.${String(route.handlerName)}`;
    const { access, handler: handlerFn } = route;
    const routeInfo = { method: route.method.toUpperCase(), path: route.fullPath };
    const beforeHandle = options.beforeHandle ?? [];

    const handler = async (http: any) => {
      for (const hook of beforeHandle) await hook(http);

      let user = http.user;
      if (authenticate) {
        try {
          user = (await authenticate(http)) ?? undefined;
        } catch (error) {
          if (access.kind !== 'public') throw error;
          // Anonymous on a public route, but say so: a broken credential verifier must not go unnoticed
          if (!(error instanceof HttpError)) logger.warn(`[elyest] authenticate failed on public route ${at}`, { message: (error as Error)?.message });
          user = undefined;
        }
      }
      http.user = user;

      const context: ExecutionContext = {
        http,
        request: http.request,
        user,
        route: routeInfo,
        getClass: () => route.controller as any,
        getHandler: () => handlerFn,
      };

      if (access.kind !== 'public' && (user === undefined || user === null)) throw new UnauthorizedError('Authentication required');
      if (access.kind === 'authorize' && !(await authorizer!(user, access.requirement, context))) {
        throw new ForbiddenError('Insufficient privileges');
      }
      for (const guard of guards) {
        if (!(await guard.canActivate(context))) throw new ForbiddenError('Forbidden');
      }

      return runWithRequestMemo(async () => {
        const args = new Array(arity);
        for (const { index, resolve } of resolvers) args[index] = await resolve(http);

        const call = async () => {
          const result = await instance[route.handlerName](...args);
          return route.serialize ? applySerializer(route.serialize, result, http, logger, at) : toPlainResponse(result);
        };
        const chain = interceptors.reduceRight<() => Promise<unknown>>(
          (next, interceptor) => async () => interceptor.intercept(context, next),
          call,
        );
        return chain();
      });
    };

    const hook = route.wantsRawBody ? { parse: 'text' as const } : undefined;
    (target as any)[route.method](route.fullPath, handler, hook);
  }
}
