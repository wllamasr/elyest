import 'reflect-metadata';
import type { Constructor, Provider } from './container';
import {
  ACCESS_KEY,
  CONTROLLER_KEY,
  GUARDS_KEY,
  INTERCEPTORS_KEY,
  MODULE_KEY,
  PARAMS_KEY,
  ROUTES_KEY,
  SERIALIZE_KEY,
  UPLOAD_LIMIT_KEY,
  type AccessDeclaration,
  type ControllerMetadata,
  type GuardRef,
  type HttpMethod,
  type InterceptorRef,
  type ModuleMetadata,
  type ParamDefinition,
  type RouteDefinition,
  type SerializeSchema,
} from './decorators';

export interface RouteRecord {
  controller: Constructor;
  handlerName: string | symbol;
  handler: Function;
  method: HttpMethod;
  /** Path inside the controller (what Elysia registers under the prefix). */
  localPath: string;
  /** Prefix + path, for messages and the body-limit registry. */
  fullPath: string;
  prefix: string;
  access: AccessDeclaration;
  params: ParamDefinition[];
  wantsRawBody: boolean;
  serialize?: SerializeSchema;
  guards: GuardRef[];
  interceptors: InterceptorRef[];
  uploadLimit?: number;
}

export class BootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootError';
  }
}

const normalizePath = (path: string): string => {
  const trimmed = path.trim();
  if (!trimmed || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
};

/** Walks a module tree (each module once) and collects its controllers and providers in import order. */
export function collectModules(roots: Constructor[]): { controllers: Constructor[]; providers: Provider[] } {
  const controllers: Constructor[] = [];
  const providers: Provider[] = [];
  const visited = new Set<Constructor>();
  const visit = (module: Constructor, trail: string[]) => {
    if (visited.has(module)) return;
    visited.add(module);
    const metadata: ModuleMetadata | undefined = Reflect.getOwnMetadata(MODULE_KEY, module);
    if (!metadata) throw new BootError(`${[...trail, module.name].join(' -> ')} is imported as a module but has no @Module()`);
    for (const imported of metadata.imports ?? []) {
      if (!imported) throw new BootError(`${module.name} imports an undefined module (a circular import between files?)`);
      visit(imported, [...trail, module.name]);
    }
    providers.push(...(metadata.providers ?? []));
    for (const controller of metadata.controllers ?? []) if (!controllers.includes(controller)) controllers.push(controller);
  };
  for (const root of roots) visit(root, []);
  return { controllers, providers };
}

function resolveAccess(declarations: AccessDeclaration[] | undefined, where: string, at: string): AccessDeclaration | undefined {
  if (!declarations?.length) return undefined;
  if (declarations.length > 1) {
    throw new BootError(`${at} declares more than one access rule on the ${where} (${declarations.map((d) => d.kind).join(', ')}); keep exactly one.`);
  }
  return declarations[0];
}

/**
 * Reads every route of the controllers and enforces the boot invariants: each route declares its access (on the method, or on
 * the class as a default), no route is declared twice, no path uses `..`, and `@RawBody` is not mixed with `@Body`.
 */
export function collectRoutes(controllers: Constructor[]): RouteRecord[] {
  const records: RouteRecord[] = [];
  const seen = new Map<string, string>();

  for (const controller of controllers) {
    const meta: ControllerMetadata | undefined = Reflect.getOwnMetadata(CONTROLLER_KEY, controller);
    if (!meta) throw new BootError(`${controller?.name ?? String(controller)} is listed as a controller but has no @Controller()`);
    const definitions: RouteDefinition[] = Reflect.getOwnMetadata(ROUTES_KEY, controller) ?? [];
    const classAccess: AccessDeclaration[] | undefined = Reflect.getOwnMetadata(ACCESS_KEY, controller);
    const classGuards: GuardRef[] = Reflect.getOwnMetadata(GUARDS_KEY, controller) ?? [];
    const classInterceptors: InterceptorRef[] = Reflect.getOwnMetadata(INTERCEPTORS_KEY, controller) ?? [];

    for (const definition of definitions) {
      const { handlerName, method } = definition;
      const localPath = normalizePath(definition.path);
      const fullPath = `${meta.prefix}${localPath}` || '/';
      const at = `${controller.name}.${String(handlerName)} (${method.toUpperCase()} ${fullPath})`;
      const proto = controller.prototype;

      if (fullPath.split('/').includes('..')) {
        throw new BootError(`${at} uses ".." in its path, which no normalised URL can reach.`);
      }

      const access =
        resolveAccess(Reflect.getOwnMetadata(ACCESS_KEY, proto, handlerName), 'method', at) ?? resolveAccess(classAccess, 'class', at);
      if (!access) {
        throw new BootError(`${at} declares no access control. Add @Public(), @Authenticated() or @Authorize(...) to the method or the class.`);
      }

      const key = `${method.toUpperCase()} ${fullPath.replace(/:[^/]+/g, ':')}`;
      const previous = seen.get(key);
      if (previous) throw new BootError(`${at} is already declared by ${previous}.`);
      seen.set(key, `${controller.name}.${String(handlerName)}`);

      const params: ParamDefinition[] = [...(Reflect.getOwnMetadata(PARAMS_KEY, controller, handlerName) ?? [])].sort(
        (a: ParamDefinition, b: ParamDefinition) => a.index - b.index,
      );
      const wantsRawBody = params.some((param) => param.source === 'rawBody');
      if (wantsRawBody && params.some((param) => param.source === 'body')) {
        throw new BootError(`${at} reads both @RawBody() and @Body(); a raw-body route receives the text only.`);
      }

      const handler = proto[handlerName];
      if (typeof handler !== 'function') throw new BootError(`${at} is not a method`);

      records.push({
        controller,
        handlerName,
        handler,
        method,
        localPath,
        fullPath,
        prefix: meta.prefix,
        access,
        params,
        wantsRawBody,
        serialize: Reflect.getOwnMetadata(SERIALIZE_KEY, proto, handlerName),
        guards: [...classGuards, ...(Reflect.getOwnMetadata(GUARDS_KEY, proto, handlerName) ?? [])],
        interceptors: [...classInterceptors, ...(Reflect.getOwnMetadata(INTERCEPTORS_KEY, proto, handlerName) ?? [])],
        uploadLimit: Reflect.getOwnMetadata(UPLOAD_LIMIT_KEY, proto, handlerName),
      });
    }
  }
  return records;
}
