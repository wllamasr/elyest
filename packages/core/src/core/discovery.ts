import 'reflect-metadata';
import { Container, Inject, Injectable, type Constructor, type Token } from './container';
import { MODULE_GRAPH, type ModuleGraph, type ModuleNode } from './modules';

/** A decorator made by `createDecorator`, usable on classes and methods; discovery finds what it marked. */
export interface DiscoverableDecorator<T> {
  (value: T): ClassDecorator & MethodDecorator;
  readonly key: symbol;
}

/**
 * Creates a metadata decorator that `DiscoveryService` can look up, the building block of decorator-driven modules
 * (`@Cron()`, `@OnEvent()`, `@Processor()`...). On a method the value is attached to the method function itself.
 */
export function createDecorator<T = true>(name = 'custom'): DiscoverableDecorator<T> {
  const key = Symbol(`elyest:decorator:${name}`);
  const decorator = ((value: T) =>
    ((target: object, _propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
      Reflect.defineMetadata(key, value, descriptor ? descriptor.value : target);
    }) as ClassDecorator & MethodDecorator) as DiscoverableDecorator<T>;
  Object.defineProperty(decorator, 'key', { value: key });
  return decorator;
}

/** A provider or controller instance found by discovery. */
export interface DiscoveredClass {
  instance: object;
  token: Token;
  /** The class it was built from, when it was built from a class. */
  metatype?: Constructor;
  /** The name of the module that declares it. */
  module: string;
  isController: boolean;
}

export interface DiscoveredClassWithMetadata<T> extends DiscoveredClass {
  metadata: T;
}

/** A method carrying metadata, with the instance it belongs to (call it as `method.handler.call(method.instance, ...)`). */
export interface DiscoveredMethod<T> {
  instance: object;
  metatype?: Constructor;
  methodName: string;
  handler: Function;
  metadata: T;
  module: string;
  isController: boolean;
}

type MetadataKey = string | symbol | DiscoverableDecorator<any>;
const keyOf = (key: MetadataKey): string | symbol => (typeof key === 'function' ? key.key : key);

/** Every method name along the prototype chain (closest definition wins), the constructor excluded. */
function methodNames(instance: object): string[] {
  const names = new Set<string>();
  let proto = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || names.has(name)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (descriptor && typeof descriptor.value === 'function') names.add(name);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return [...names];
}

/**
 * Lists the providers and controllers of the running application and finds the ones (or the methods) carrying a given
 * metadata key. Instances exist once the app has been created, so call it from `onModuleInit` or later.
 */
@Injectable()
export class DiscoveryService {
  constructor(@Inject(MODULE_GRAPH) private readonly graph: ModuleGraph) {}

  /** Every resolved provider instance (objects only, each once), controllers excluded. */
  getProviders(): DiscoveredClass[] {
    return this.collect().filter((entry) => !entry.isController);
  }

  /** Every controller instance. */
  getControllers(): DiscoveredClass[] {
    return this.collect().filter((entry) => entry.isController);
  }

  /** Providers (and controllers, if asked) whose class carries `key`. */
  getClassesWithMetadata<T = unknown>(key: DiscoverableDecorator<T> | string | symbol, options: { includeControllers?: boolean } = {}): DiscoveredClassWithMetadata<T>[] {
    const metadataKey = keyOf(key);
    return this.collect()
      .filter((entry) => options.includeControllers || !entry.isController)
      .flatMap((entry) => {
        const target = entry.metatype ?? entry.instance.constructor;
        const metadata = Reflect.getMetadata(metadataKey, target) as T | undefined;
        return metadata === undefined ? [] : [{ ...entry, metadata }];
      });
  }

  /** Methods of providers (and controllers, if asked) carrying `key`. */
  getMethodsWithMetadata<T = unknown>(key: DiscoverableDecorator<T> | string | symbol, options: { includeControllers?: boolean } = {}): DiscoveredMethod<T>[] {
    const metadataKey = keyOf(key);
    const found: DiscoveredMethod<T>[] = [];
    for (const entry of this.collect()) {
      if (entry.isController && !options.includeControllers) continue;
      for (const methodName of methodNames(entry.instance)) {
        const handler = (entry.instance as Record<string, Function>)[methodName]!;
        const proto = Object.getPrototypeOf(entry.instance);
        const metadata = (Reflect.getMetadata(metadataKey, handler) ?? Reflect.getMetadata(metadataKey, proto, methodName)) as T | undefined;
        if (metadata === undefined) continue;
        found.push({ instance: entry.instance, metatype: entry.metatype, methodName, handler, metadata, module: entry.module, isController: entry.isController });
      }
    }
    return found;
  }

  private collect(): DiscoveredClass[] {
    const seen = new Set<object>();
    const out: DiscoveredClass[] = [];
    for (const node of this.graph.nodes) {
      const controllers = new Set<unknown>(node.controllers);
      for (const { token, instance, metatype } of node.container.resolved()) {
        if (typeof instance !== 'object' || instance === null || seen.has(instance) || instance instanceof Container) continue;
        if (instance === this || token === MODULE_GRAPH) continue;
        seen.add(instance);
        out.push({ instance, token, metatype, module: node.name, isController: controllers.has(token) });
      }
    }
    return out;
  }
}

/** Every distinct resolved instance of the graph, module by module in graph order (dependencies of a module first). */
export function instancesInOrder(nodes: ModuleNode[]): object[] {
  const seen = new Set<object>();
  const out: object[] = [];
  for (const node of nodes) {
    for (const instance of node.container.resolvedInstances()) {
      if ((typeof instance !== 'object' && typeof instance !== 'function') || instance === null || seen.has(instance)) continue;
      seen.add(instance);
      out.push(instance);
    }
  }
  return out;
}
