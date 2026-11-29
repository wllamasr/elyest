import 'reflect-metadata';
import { Injectable, type Constructor, type Provider, type Scope, type Token } from './container';
import type { CanActivate, Interceptor, SchemaLike } from './types';

/* ------------------------------------------------------------------ keys */

export const CONTROLLER_KEY = Symbol('elyest:controller');
export const MODULE_KEY = Symbol('elyest:module');
export const ROUTES_KEY = Symbol('elyest:routes');
export const PARAMS_KEY = Symbol('elyest:params');
export const ACCESS_KEY = Symbol('elyest:access');
export const SERIALIZE_KEY = Symbol('elyest:serialize');
export const GUARDS_KEY = Symbol('elyest:guards');
export const INTERCEPTORS_KEY = Symbol('elyest:interceptors');
export const UPLOAD_LIMIT_KEY = Symbol('elyest:upload-limit');

/* ------------------------------------------------------------ controllers */

export interface ControllerMetadata {
  prefix: string;
}

/** A class whose methods answer HTTP routes under `prefix`. Controllers are injectable: their constructor receives services. */
export function Controller(prefix = '', options: { scope?: Scope } = {}): ClassDecorator {
  return (target) => {
    Injectable(options)(target);
    Reflect.defineMetadata(CONTROLLER_KEY, { prefix: normalizePrefix(prefix) } satisfies ControllerMetadata, target);
  };
}

const normalizePrefix = (prefix: string): string => {
  const trimmed = prefix.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
};

/* --------------------------------------------------------------- modules */

/** A module configured at import time, e.g. `DatabaseModule.forRoot(options)`. Its fields are merged with the class's own `@Module` metadata. */
export interface DynamicModule extends ModuleMetadata {
  module: Constructor;
}

/** What a module can import: a module class or a dynamic module. */
export type ModuleImport = Constructor | DynamicModule;

export interface ModuleMetadata {
  imports?: ModuleImport[];
  controllers?: Constructor[];
  providers?: Provider[];
  /** Provider tokens (or imported modules, to re-export them) that modules importing this one may inject. */
  exports?: Array<Token | ModuleImport>;
  /** A global module's exports can be injected everywhere without importing it. */
  global?: boolean;
}

export const GLOBAL_KEY = Symbol('elyest:global');

/**
 * Declares a module. Each module has its own container: its providers can inject each other, the exports of the modules
 * it imports, and the exports of global modules. Nothing else.
 */
export function Module(metadata: ModuleMetadata): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(MODULE_KEY, metadata, target);
  };
}

/** Makes a module global: its exports are visible to every module without importing it. Same as `global: true`. */
export function Global(): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(GLOBAL_KEY, true, target);
  };
}

/* ---------------------------------------------------------------- routes */

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options';

export interface RouteDefinition {
  method: HttpMethod;
  path: string;
  handlerName: string | symbol;
}

function createRouteDecorator(method: HttpMethod) {
  return (path = ''): MethodDecorator =>
    (target, propertyKey) => {
      const routes: RouteDefinition[] = [...(Reflect.getOwnMetadata(ROUTES_KEY, target.constructor) ?? [])];
      routes.push({ method, path, handlerName: propertyKey });
      Reflect.defineMetadata(ROUTES_KEY, routes, target.constructor);
    };
}

export const Get = createRouteDecorator('get');
export const Post = createRouteDecorator('post');
export const Put = createRouteDecorator('put');
export const Patch = createRouteDecorator('patch');
export const Delete = createRouteDecorator('delete');
export const Head = createRouteDecorator('head');
export const Options = createRouteDecorator('options');

/* ---------------------------------------------------------------- params */

export type ParamSource = 'body' | 'rawBody' | 'query' | 'param' | 'headers' | 'cookie' | 'context' | 'request' | 'user' | 'custom';

export interface ParamDefinition {
  index: number;
  source: ParamSource;
  key?: string;
  schema?: SchemaLike;
  factory?: (data: unknown, context: any) => unknown;
  data?: unknown;
}

function addParam(target: object, propertyKey: string | symbol | undefined, definition: ParamDefinition): void {
  if (propertyKey === undefined) throw new Error('Parameter decorators of elyest belong on route handler parameters, not constructors');
  const params: ParamDefinition[] = [...(Reflect.getOwnMetadata(PARAMS_KEY, target.constructor, propertyKey) ?? [])];
  params.push(definition);
  Reflect.defineMetadata(PARAMS_KEY, params, target.constructor, propertyKey);
}

const isSchema = (value: unknown): value is SchemaLike =>
  typeof value === 'object' && value !== null && typeof (value as SchemaLike).safeParse === 'function';

function sourceDecorator(source: ParamSource) {
  /** With a string, reads that one key; with a schema (anything with `safeParse`), validates the whole value (422 on failure). */
  return (keyOrSchema?: string | SchemaLike, schema?: SchemaLike): ParameterDecorator =>
    (target, propertyKey, index) => {
      const key = typeof keyOrSchema === 'string' ? keyOrSchema : undefined;
      const resolvedSchema = isSchema(keyOrSchema) ? keyOrSchema : schema;
      addParam(target, propertyKey, { index, source, key, schema: resolvedSchema });
    };
}

export const Body = sourceDecorator('body');
export const Query = sourceDecorator('query');
export const Param = sourceDecorator('param');
export const Headers = sourceDecorator('headers');
export const Cookie = sourceDecorator('cookie');

/** The whole Elysia context. */
export const Ctx = (): ParameterDecorator => (target, propertyKey, index) => addParam(target, propertyKey, { index, source: 'context' });
/** The Fetch `Request`. */
export const Req = (): ParameterDecorator => (target, propertyKey, index) => addParam(target, propertyKey, { index, source: 'request' });
/** The authenticated principal (`undefined` on a public route without a session). */
export const CurrentUser = (): ParameterDecorator => (target, propertyKey, index) => addParam(target, propertyKey, { index, source: 'user' });
/** The body exactly as received (a string), for verifying a signature over the raw bytes; the route is registered with the text parser. */
export const RawBody = (): ParameterDecorator => (target, propertyKey, index) => addParam(target, propertyKey, { index, source: 'rawBody' });

/** Builds a custom parameter decorator: `factory(data, context)` runs per request, `context` is the Elysia context with `user` set. */
export function createParamDecorator<D = unknown>(factory: (data: D | undefined, context: any) => unknown) {
  return (data?: D): ParameterDecorator =>
    (target, propertyKey, index) =>
      addParam(target, propertyKey, { index, source: 'custom', factory: factory as ParamDefinition['factory'], data });
}

/* ---------------------------------------------------------------- access */

/** A rule tree: a string the authorizer understands, or an AND / OR of rules. */
export type Rule = string | { op: 'AND' | 'OR'; rules: Rule[] };
export const And = (...rules: Rule[]): Rule => ({ op: 'AND', rules });
export const Or = (...rules: Rule[]): Rule => ({ op: 'OR', rules });

/** Evaluates a rule tree with `check` for each leaf; short-circuits. An empty AND is true, an empty OR is false. */
export async function evaluateRule(rule: Rule, check: (leaf: string) => boolean | Promise<boolean>): Promise<boolean> {
  if (typeof rule === 'string') return check(rule);
  if (rule.op === 'AND') {
    for (const child of rule.rules) if (!(await evaluateRule(child, check))) return false;
    return true;
  }
  for (const child of rule.rules) if (await evaluateRule(child, check)) return true;
  return false;
}

export type AccessDeclaration =
  | { kind: 'public' }
  | { kind: 'authenticated' }
  | { kind: 'authorize'; requirement: unknown };

function declareAccess(declaration: AccessDeclaration): ClassDecorator & MethodDecorator {
  return ((target: object, propertyKey?: string | symbol) => {
    const existing: AccessDeclaration[] =
      (propertyKey === undefined ? Reflect.getOwnMetadata(ACCESS_KEY, target) : Reflect.getOwnMetadata(ACCESS_KEY, target, propertyKey)) ?? [];
    const next = [...existing, declaration];
    if (propertyKey === undefined) Reflect.defineMetadata(ACCESS_KEY, next, target);
    else Reflect.defineMetadata(ACCESS_KEY, next, target, propertyKey);
  }) as ClassDecorator & MethodDecorator;
}

/** The route needs no session. On a class, applies to every route that declares nothing itself. */
export const Public = () => declareAccess({ kind: 'public' });
/** The route needs an authenticated principal, nothing more. Stated explicitly, because every route must declare its access. */
export const Authenticated = () => declareAccess({ kind: 'authenticated' });
/**
 * The route needs an authenticated principal that satisfies `requirement`, judged by the app's `authorizer`.
 * The requirement is yours to shape: a `Rule` tree of permission names, `{ roles: [...] }`, a policy object...
 */
export const Authorize = (requirement: unknown) => declareAccess({ kind: 'authorize', requirement });

/* ------------------------------------------------------------- serialize */

export type SerializeSchema = SchemaLike | ((context: any) => SchemaLike);

/**
 * Response allow-list: the handler's result is parsed with `schema` and only what the schema keeps is sent. A result that does not match is a 500, never sent raw.
 * A `Response`, stream, `Blob` or binary result, and `null`/`undefined`, are sent untouched: the handler took over the answer.
 */
export function Serialize(schema: SerializeSchema): MethodDecorator {
  return (target, propertyKey) => {
    Reflect.defineMetadata(SERIALIZE_KEY, schema, target, propertyKey);
  };
}

/* ------------------------------------------------- guards & interceptors */

export type GuardRef = Constructor<CanActivate> | CanActivate;
export type InterceptorRef = Constructor<Interceptor> | Interceptor;

function appendList(key: symbol, items: unknown[]): ClassDecorator & MethodDecorator {
  return ((target: object, propertyKey?: string | symbol) => {
    if (propertyKey === undefined) {
      Reflect.defineMetadata(key, [...(Reflect.getOwnMetadata(key, target) ?? []), ...items], target);
    } else {
      Reflect.defineMetadata(key, [...(Reflect.getOwnMetadata(key, target, propertyKey) ?? []), ...items], target, propertyKey);
    }
  }) as ClassDecorator & MethodDecorator;
}

/** Guards run after access control and before the body is read; `false` is a 403, a thrown `HttpError` is sent as is. Classes are resolved by DI. */
export const UseGuards = (...guards: GuardRef[]) => appendList(GUARDS_KEY, guards);
/** Interceptors wrap the handler (outermost first: global, class, method). Classes are resolved by DI. */
export const UseInterceptors = (...interceptors: InterceptorRef[]) => appendList(INTERCEPTORS_KEY, interceptors);

/** Attaches custom metadata to a class or handler, read back with `Reflector`. */
export function SetMetadata<V>(key: string | symbol, value: V): ClassDecorator & MethodDecorator {
  return ((target: object, _propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
    Reflect.defineMetadata(key, value, descriptor ? descriptor.value : target);
  }) as ClassDecorator & MethodDecorator;
}

/* ---------------------------------------------------------- upload limit */

/** The largest file (bytes) this route's multipart body may carry when it differs from the app's upload limit; applied before the body is read. */
export function UploadLimit(bytes: number): MethodDecorator {
  if (!Number.isInteger(bytes) || bytes <= 0) throw new Error('@UploadLimit takes a positive whole number of bytes');
  return (target, propertyKey) => {
    Reflect.defineMetadata(UPLOAD_LIMIT_KEY, bytes, target, propertyKey);
  };
}
