import 'reflect-metadata';
import {
  APP_ROUTES,
  Authenticated,
  Authorize,
  BootError,
  Controller,
  Get,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  Public,
  type DynamicModule,
  type ParamDefinition,
  type RouteRecord,
  type SchemaLike,
} from '@elyest/core';

/** A JSON Schema (draft 2020-12, which OpenAPI 3.1 uses) as plain data. */
export type JsonSchema = Record<string, any>;

/** The OpenAPI 3.1 document, as plain JSON data. */
export interface OpenAPIObject {
  openapi: '3.1.0';
  info: OpenApiInfo;
  servers?: Array<{ url: string; description?: string }>;
  paths: Record<string, Record<string, any>>;
  components: { schemas: Record<string, JsonSchema>; securitySchemes?: Record<string, unknown> };
  security?: Array<Record<string, string[]>>;
}

/** The `info` object of the document. */
export interface OpenApiInfo {
  title: string;
  version: string;
  description?: string;
}

/** Turns a route schema into a JSON Schema. `io` is `'input'` for parameters and bodies and `'output'` for `@Serialize` answers. */
export type SchemaConverter = (schema: SchemaLike, io: 'input' | 'output') => JsonSchema | undefined | null;

/** Where and for whom the module serves the document. */
export interface OpenApiServeOptions {
  /** The URL of the JSON document. Default `'/openapi.json'`. */
  path?: string;
  /** Who may read the document. Required: elyest routes always declare their access. */
  access: 'public' | 'authenticated' | { authorize: unknown };
}

/** Options of `OpenApiModule.forRoot`. */
export interface OpenApiModuleOptions {
  info: OpenApiInfo;
  servers?: Array<{ url: string; description?: string }>;
  /** `components.securitySchemes` of the document. */
  securitySchemes?: Record<string, unknown>;
  /** The security requirement of every non-public route (public routes get `security: []`). */
  security?: Array<Record<string, string[]>>;
  /** Converts a route schema to JSON Schema. Tried first; the built-in converter (zod 4 and other Standard JSON Schema libraries) is the fallback. */
  toJsonSchema?: SchemaConverter;
  /** Serve the document as JSON. Without it, read it from `OpenApiService.document()`. */
  serve?: OpenApiServeOptions;
}

/* ------------------------------------------------------------ decorators */

const TAGS_KEY = Symbol('elyest:openapi:tags');
const OPERATION_KEY = Symbol('elyest:openapi:operation');
const RESPONSES_KEY = Symbol('elyest:openapi:responses');
const EXCLUDE_KEY = Symbol('elyest:openapi:exclude');
const SECURITY_KEY = Symbol('elyest:openapi:security');

/** Describes the operation of a route in the document. */
export interface ApiOperationOptions {
  summary?: string;
  description?: string;
  /** Default `Controller_method`. Must be unique in the document. */
  operationId?: string;
  deprecated?: boolean;
}

/** One documented answer of a route. */
export interface ApiResponseOptions {
  description?: string;
  /** The body schema, converted as an output schema. Without it the answer has a description only. */
  schema?: SchemaLike;
  /** Default `'application/json'`. */
  contentType?: string;
}

function defineOn(key: symbol, target: object, propertyKey: string | symbol | undefined, value: unknown): void {
  if (propertyKey === undefined) Reflect.defineMetadata(key, value, target);
  else Reflect.defineMetadata(key, value, target, propertyKey);
}

function readOwn<T>(key: symbol, target: object, propertyKey?: string | symbol): T | undefined {
  return (propertyKey === undefined ? Reflect.getOwnMetadata(key, target) : Reflect.getOwnMetadata(key, target, propertyKey)) as T | undefined;
}

/** Sets the tags of a controller or a route. Without it the tag is the controller name without its `Controller` suffix. */
export function ApiTags(...tags: string[]): ClassDecorator & MethodDecorator {
  return ((target: object, propertyKey?: string | symbol) => defineOn(TAGS_KEY, target, propertyKey, tags)) as ClassDecorator & MethodDecorator;
}

/** Sets the summary, description, operation id and deprecation flag of a route. */
export function ApiOperation(options: ApiOperationOptions): MethodDecorator {
  return (target, propertyKey) => defineOn(OPERATION_KEY, target, propertyKey, { ...options });
}

/** Documents an answer of a route; repeat it for several statuses. It replaces the inferred answer of the same status. */
export function ApiResponse(status: number | 'default', options: ApiResponseOptions = {}): MethodDecorator {
  return (target, propertyKey) => {
    const existing = readOwn<Array<[number | 'default', ApiResponseOptions]>>(RESPONSES_KEY, target, propertyKey) ?? [];
    defineOn(RESPONSES_KEY, target, propertyKey, [...existing, [status, { ...options }]]);
  };
}

/** Keeps a controller or a route out of the document. */
export function ApiExclude(): ClassDecorator & MethodDecorator {
  return ((target: object, propertyKey?: string | symbol) => defineOn(EXCLUDE_KEY, target, propertyKey, true)) as ClassDecorator & MethodDecorator;
}

/** Names a security scheme (from `securitySchemes`) a route accepts; repeat it for alternatives. It replaces the module's default `security`. */
export function ApiSecurity(name: string, scopes: string[] = []): ClassDecorator & MethodDecorator {
  return ((target: object, propertyKey?: string | symbol) => {
    const existing = readOwn<Array<Record<string, string[]>>>(SECURITY_KEY, target, propertyKey) ?? [];
    defineOn(SECURITY_KEY, target, propertyKey, [...existing, { [name]: [...scopes] }]);
  }) as ClassDecorator & MethodDecorator;
}

/* ------------------------------------------------------------ conversion */

const OPTIONS = new InjectionToken<OpenApiModuleOptions>('elyest:openapi:options');

const describeRoute = (route: RouteRecord): string =>
  `${route.controller.name}.${String(route.handlerName)} (${route.method.toUpperCase()} ${route.fullPath})`;

/** The built-in converter: any schema exposing `~standard.jsonSchema` (zod 4.6+). Dates become `date-time` strings. */
function standardConverter(schema: SchemaLike, io: 'input' | 'output'): JsonSchema {
  const jsonSchema = (schema as any)?.['~standard']?.jsonSchema;
  if (typeof jsonSchema?.[io] !== 'function') {
    throw new Error('the schema does not expose `~standard.jsonSchema`; pass `toJsonSchema` to OpenApiModule.forRoot');
  }
  return jsonSchema[io]({
    target: 'draft-2020-12',
    libraryOptions: {
      unrepresentable: 'any',
      override: (context: { zodSchema?: any; jsonSchema: JsonSchema }) => {
        if (context.zodSchema?._zod?.def?.type === 'date') Object.assign(context.jsonSchema, { type: 'string', format: 'date-time' });
      },
    },
  });
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const sanitizeName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '_') || 'Schema';

function rewriteRefs(node: unknown, names: Map<string, string>): void {
  if (Array.isArray(node)) {
    for (const item of node) rewriteRefs(item, names);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  if (typeof record.$ref === 'string' && record.$ref.startsWith('#/$defs/')) {
    const original = decodeURIComponent(record.$ref.slice('#/$defs/'.length).replace(/~1/g, '/').replace(/~0/g, '~'));
    record.$ref = `#/components/schemas/${names.get(original) ?? sanitizeName(original)}`;
  }
  for (const value of Object.values(record)) rewriteRefs(value, names);
}

class Converter {
  constructor(
    private readonly custom: SchemaConverter | undefined,
    readonly components: Record<string, JsonSchema>,
  ) {}

  /** Converts one schema; shared definitions move to `components.schemas`. Throws a `BootError` naming the route when nothing converts it. */
  convert(schema: SchemaLike, io: 'input' | 'output', at: string, what: string): JsonSchema {
    let converted: JsonSchema | undefined | null;
    if (this.custom) {
      try {
        converted = this.custom(schema, io);
      } catch {
        converted = undefined;
      }
    }
    if (!converted) {
      try {
        converted = standardConverter(schema, io);
      } catch (error) {
        throw new BootError(`OpenAPI: cannot convert the ${what} schema of ${at} to JSON Schema: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!converted || typeof converted !== 'object') {
      throw new BootError(`OpenAPI: the converter returned no JSON Schema for the ${what} schema of ${at}`);
    }
    const result: JsonSchema = clone(converted);
    delete result.$schema;
    return this.hoistRoot(this.hoist(result));
  }

  /** A schema that refers to itself with `$ref: '#'` cannot stay inline (`#` is the document root): it moves to `components.schemas`. */
  private hoistRoot(result: JsonSchema): JsonSchema {
    let recursive = false;
    const scan = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(scan);
      else if (node && typeof node === 'object') {
        if ((node as JsonSchema).$ref === '#') recursive = true;
        Object.values(node).forEach(scan);
      }
    };
    scan(result);
    if (!recursive) return result;
    let name = 'RecursiveSchema';
    for (let n = 2; name in this.components; n += 1) name = `RecursiveSchema_${n}`;
    const ref = `#/components/schemas/${name}`;
    const point = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(point);
      else if (node && typeof node === 'object') {
        if ((node as JsonSchema).$ref === '#') (node as JsonSchema).$ref = ref;
        Object.values(node).forEach(point);
      }
    };
    point(result);
    this.components[name] = result;
    return { $ref: ref };
  }

  private hoist(result: JsonSchema): JsonSchema {
    const defs = result.$defs as Record<string, JsonSchema> | undefined;
    delete result.$defs;
    if (!defs) {
      rewriteRefs(result, new Map());
      return result;
    }
    const names = new Map<string, string>();
    const pending: Array<[string, JsonSchema]> = [];
    for (const [original, def] of Object.entries(defs)) {
      const base = sanitizeName(original);
      let name = base;
      for (let n = 2; name in this.components && JSON.stringify(this.components[name]) !== JSON.stringify(def); n += 1) name = `${base}_${n}`;
      names.set(original, name);
      if (!(name in this.components)) pending.push([name, def]);
    }
    rewriteRefs(result, names);
    for (const [name, def] of pending) {
      delete def.$schema;
      rewriteRefs(def, names);
      this.components[name] = def;
    }
    return result;
  }
}

/** The properties and required keys of an object schema, following `$ref` into components and merging `allOf`. */
function objectShape(
  schema: JsonSchema,
  components: Record<string, JsonSchema>,
  depth = 0,
): { properties: Record<string, JsonSchema>; required: string[] } | undefined {
  if (depth > 8) return undefined;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/components/schemas/')) {
    const target = components[schema.$ref.slice('#/components/schemas/'.length)];
    return target ? objectShape(target, components, depth + 1) : undefined;
  }
  const properties: Record<string, JsonSchema> = { ...(schema.properties ?? {}) };
  const required: string[] = [...(schema.required ?? [])];
  let found = schema.type === 'object' || schema.properties !== undefined;
  for (const part of schema.allOf ?? []) {
    const shape = objectShape(part, components, depth + 1);
    if (!shape) return undefined;
    found = true;
    Object.assign(properties, shape.properties);
    required.push(...shape.required);
  }
  return found ? { properties, required } : undefined;
}

/* ---------------------------------------------------------------- build */

const STATUS_TEXT: Record<number, string> = {
  200: 'Successful response',
  400: 'Bad request',
  401: 'Authentication is required',
  403: 'The caller is not allowed to do this',
  404: 'Not found',
  409: 'Conflict',
  422: 'The request failed validation',
};

const ERROR_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    status: { type: 'integer' },
    message: { type: 'string' },
    error: { type: 'string' },
    code: { type: 'string' },
    details: {},
  },
  required: ['status', 'message', 'error'],
};

const VALIDATION_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    status: { type: 'integer', const: 422 },
    message: { type: 'string' },
    error: { type: 'string', const: 'ValidationError' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        properties: { field: { type: 'string' }, message: { type: 'string' }, code: { type: 'string' } },
        required: ['field', 'message'],
      },
    },
  },
  required: ['status', 'message', 'error'],
};

const errorResponse = (description: string, name: string) => ({
  description,
  content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
});

const isExcluded = (route: RouteRecord): boolean =>
  readOwn<boolean>(EXCLUDE_KEY, route.controller) === true || readOwn<boolean>(EXCLUDE_KEY, route.controller.prototype, route.handlerName) === true;

const toOpenApiPath = (path: string): string => path.replace(/:([^/]+)/g, (_match, name: string) => `{${name.replace(/\?$/, '')}}`);

const pathParamNames = (path: string): string[] => [...path.matchAll(/:([^/]+)/g)].map((match) => match[1]!.replace(/\?$/, ''));

const acceptsMissing = (schema: { safeParse(value: unknown): { success: boolean } }): boolean => {
  try {
    return schema.safeParse(undefined).success;
  } catch {
    return true;
  }
};

function buildParameters(route: RouteRecord, converter: Converter, at: string): any[] {
  const parameters = new Map<string, any>();
  const inPath = pathParamNames(route.fullPath);
  const put = (location: string, name: string, schema: JsonSchema, required: boolean) => {
    parameters.set(`${location}:${name}`, { name, in: location, required: location === 'path' ? true : required, schema });
  };
  for (const name of inPath) put('path', name, { type: 'string' }, true);

  const locations: Array<[ParamDefinition['source'], string]> = [
    ['param', 'path'],
    ['query', 'query'],
    ['headers', 'header'],
    ['cookie', 'cookie'],
  ];
  for (const [source, location] of locations) {
    for (const param of route.params.filter((candidate) => candidate.source === source)) {
      if (param.key !== undefined) {
        const schema = param.schema ? converter.convert(param.schema, 'input', at, `@${source}('${param.key}')`) : { type: 'string' };
        // A keyed schema is required when it refuses a missing value
        const required = param.schema ? !acceptsMissing(param.schema) : false;
        if (location !== 'path' || inPath.includes(param.key)) put(location, param.key, schema, required);
      } else if (param.schema) {
        const whole = converter.convert(param.schema, 'input', at, `@${source}()`);
        const shape = objectShape(whole, converter.components);
        if (!shape) throw new BootError(`OpenAPI: the ${source} schema of ${at} must describe an object to be listed as parameters`);
        for (const [name, schema] of Object.entries(shape.properties)) {
          if (location !== 'path' || inPath.includes(name)) put(location, name, schema, shape.required.includes(name));
        }
      }
    }
  }
  return [...parameters.values()];
}

function buildRequestBody(route: RouteRecord, converter: Converter, at: string): any | undefined {
  if (route.wantsRawBody) return { required: true, content: { 'text/plain': { schema: { type: 'string' } } } };
  const bodies = route.params.filter((param) => param.source === 'body');
  if (!bodies.length) return undefined;
  const whole = bodies.filter((param) => param.key === undefined);
  const keyed = bodies.filter((param) => param.key !== undefined);
  const parts: JsonSchema[] = whole.map((param) => (param.schema ? converter.convert(param.schema, 'input', at, '@Body()') : {}));
  if (keyed.length) {
    const properties: Record<string, JsonSchema> = {};
    for (const param of keyed) {
      properties[param.key!] = param.schema ? converter.convert(param.schema, 'input', at, `@Body('${param.key}')`) : {};
    }
    parts.push({ type: 'object', properties });
  }
  const schema = parts.length === 1 ? parts[0]! : { allOf: parts };
  return { required: true, content: { 'application/json': { schema } } };
}

function buildResponses(route: RouteRecord, converter: Converter, at: string): Record<string, any> {
  const responses: Record<string, any> = {};
  if (route.serialize && typeof (route.serialize as SchemaLike).safeParse === 'function') {
    responses['200'] = {
      description: STATUS_TEXT[200],
      content: { 'application/json': { schema: converter.convert(route.serialize as SchemaLike, 'output', at, '@Serialize') } },
    };
  } else {
    responses['200'] = { description: STATUS_TEXT[200] };
  }
  const validated = route.params.some((param) => param.schema && ['body', 'query', 'param', 'headers', 'cookie'].includes(param.source));
  if (validated) responses['422'] = errorResponse(STATUS_TEXT[422]!, 'ValidationError');
  if (route.access.kind !== 'public') responses['401'] = errorResponse(STATUS_TEXT[401]!, 'HttpError');
  if (route.access.kind === 'authorize' || route.guards.length > 0) responses['403'] = errorResponse(STATUS_TEXT[403]!, 'HttpError');

  const declared = readOwn<Array<[number | 'default', ApiResponseOptions]>>(RESPONSES_KEY, route.controller.prototype, route.handlerName) ?? [];
  for (const [status, options] of declared) {
    const entry: Record<string, any> = {
      description: options.description ?? (typeof status === 'number' ? (STATUS_TEXT[status] ?? `Response ${status}`) : 'Default response'),
    };
    if (options.schema) {
      entry.content = {
        [options.contentType ?? 'application/json']: { schema: converter.convert(options.schema, 'output', at, `@ApiResponse(${status})`) },
      };
    }
    responses[String(status)] = entry;
  }
  return responses;
}

function buildDocument(routes: readonly RouteRecord[], options: OpenApiModuleOptions): OpenAPIObject {
  const components: Record<string, JsonSchema> = { HttpError: clone(ERROR_SCHEMA), ValidationError: clone(VALIDATION_SCHEMA) };
  const converter = new Converter(options.toJsonSchema, components);
  const paths: OpenAPIObject['paths'] = {};
  const operationIds = new Map<string, string>();
  const handlerRoutes = new Map<Function, Map<string | symbol, number>>();

  for (const route of routes) {
    if (isExcluded(route)) continue;
    const at = describeRoute(route);
    const proto = route.controller.prototype;
    const operation = readOwn<ApiOperationOptions>(OPERATION_KEY, proto, route.handlerName) ?? {};
    // A handler with several route decorators yields several operations: the first keeps the id, the others get a method and path suffix
    const perHandler = handlerRoutes.get(route.controller) ?? new Map<string | symbol, number>();
    handlerRoutes.set(route.controller, perHandler);
    const seenForHandler = perHandler.get(route.handlerName) ?? 0;
    perHandler.set(route.handlerName, seenForHandler + 1);
    const baseId = operation.operationId ?? `${route.controller.name}_${String(route.handlerName)}`;
    const operationId =
      seenForHandler === 0 ? baseId : `${baseId}_${route.method}${route.fullPath.replace(/[^A-Za-z0-9]+/g, '_').replace(/_$/, '')}`;
    const previous = operationIds.get(operationId);
    if (previous) {
      throw new BootError(`OpenAPI: operationId "${operationId}" is used by ${previous} and by ${at}; set a unique one with @ApiOperation({ operationId }).`);
    }
    operationIds.set(operationId, at);

    const tags = readOwn<string[]>(TAGS_KEY, proto, route.handlerName) ??
      readOwn<string[]>(TAGS_KEY, route.controller) ?? [route.controller.name.replace(/Controller$/, '') || route.controller.name];
    const declaredSecurity =
      readOwn<Array<Record<string, string[]>>>(SECURITY_KEY, proto, route.handlerName) ??
      readOwn<Array<Record<string, string[]>>>(SECURITY_KEY, route.controller);

    const item: Record<string, any> = { operationId, tags: [...tags] };
    if (operation.summary !== undefined) item.summary = operation.summary;
    if (operation.description !== undefined) item.description = operation.description;
    if (operation.deprecated) item.deprecated = true;
    const parameters = buildParameters(route, converter, at);
    if (parameters.length) item.parameters = parameters;
    const body = buildRequestBody(route, converter, at);
    if (body) item.requestBody = body;
    item.responses = buildResponses(route, converter, at);
    if (route.access.kind === 'public') item.security = declaredSecurity ? [{}, ...clone(declaredSecurity)] : [];
    else if (declaredSecurity ?? options.security) item.security = clone(declaredSecurity ?? options.security);

    const path = toOpenApiPath(route.fullPath);
    (paths[path] ??= {})[route.method] = item;
  }

  const document: OpenAPIObject = { openapi: '3.1.0', info: clone(options.info), paths, components: { schemas: components } };
  if (options.servers) document.servers = clone(options.servers);
  if (options.securitySchemes) document.components.securitySchemes = clone(options.securitySchemes);
  return document;
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

/* --------------------------------------------------------------- service */

/** Builds the OpenAPI document once, at boot, and hands it out. A schema that cannot be converted fails the boot. */
@Injectable()
export class OpenApiService {
  private built?: OpenAPIObject;

  constructor(
    @Inject(APP_ROUTES) private readonly routes: readonly RouteRecord[],
    @Inject(OPTIONS) private readonly options: OpenApiModuleOptions,
  ) {}

  /** Builds the document at boot so conversion problems stop the app instead of the first reader. */
  onApplicationBootstrap(): void {
    this.built = deepFreeze(buildDocument(this.routes, this.options));
  }

  /** The OpenAPI 3.1 document of the app, deeply frozen. */
  document(): OpenAPIObject {
    if (!this.built) throw new Error('OpenApiService.document() was called before the application finished booting');
    return this.built;
  }
}

/* ---------------------------------------------------------------- module */

function createServeController(serve: OpenApiServeOptions) {
  const path = serve.path ?? '/openapi.json';
  class OpenApiController {
    constructor(private readonly service: OpenApiService) {}
    document(): OpenAPIObject {
      return this.service.document();
    }
  }
  Controller(path)(OpenApiController);
  Inject(OpenApiService)(OpenApiController, undefined, 0);
  const descriptor = Object.getOwnPropertyDescriptor(OpenApiController.prototype, 'document')!;
  Get('')(OpenApiController.prototype, 'document', descriptor);
  const access = serve.access;
  const decorate = access === 'public' ? Public() : access === 'authenticated' ? Authenticated() : Authorize(access.authorize);
  decorate(OpenApiController.prototype, 'document', descriptor);
  ApiExclude()(OpenApiController);
  return OpenApiController;
}

/** Generates an OpenAPI 3.1 document from the routes of the app. Global: inject `OpenApiService` anywhere. */
@Module({})
export class OpenApiModule {
  /** Registers the generator and, with `serve`, a route answering the document. Impossible options throw a `TypeError`. */
  static forRoot(options: OpenApiModuleOptions): DynamicModule {
    if (!options || !options.info || typeof options.info.title !== 'string' || typeof options.info.version !== 'string') {
      throw new TypeError('OpenApiModule.forRoot({ info }) needs info.title and info.version');
    }
    let controllers: DynamicModule['controllers'];
    if (options.serve !== undefined) {
      const access = options.serve.access as unknown;
      const valid = access === 'public' || access === 'authenticated' || (typeof access === 'object' && access !== null && 'authorize' in access);
      if (!valid) {
        throw new TypeError("OpenApiModule.forRoot({ serve }) needs an explicit access: 'public', 'authenticated' or { authorize: requirement }");
      }
      const path = options.serve.path ?? '/openapi.json';
      if (typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('OpenApiModule.forRoot({ serve.path }) must start with "/"');
      controllers = [createServeController(options.serve)];
    }
    return {
      module: OpenApiModule,
      global: true,
      providers: [{ provide: OPTIONS, useValue: options }, OpenApiService],
      controllers,
      exports: [OpenApiService],
    };
  }
}
