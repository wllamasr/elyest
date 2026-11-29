# Discovery

`DiscoveryService` lists the providers and controllers of the running app and finds the classes or methods that carry a given decorator. It is the building block of decorator-driven features: a scheduler that runs every `@Cron()` method, an event bus that subscribes every `@OnEvent()` handler, a queue worker that registers every `@Processor()`. You need it when you write such a feature, as a package or inside your app.

```ts
import { DiscoveryService, Injectable, createDecorator, type OnModuleInit } from '@elyest/core';

// 1. A decorator that discovery can find
export const Every = createDecorator<{ ms: number }>('every');

// 2. Something that uses it
@Injectable()
class ReportJobs {
  @Every({ ms: 60_000 })
  refresh() {
    // ...
  }
}

// 3. A provider that finds every marked method when the app starts
@Injectable()
class Scheduler implements OnModuleInit {
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit() {
    for (const job of this.discovery.getMethodsWithMetadata(Every)) {
      this.timers.push(setInterval(() => job.handler.call(job.instance), job.metadata.ms));
    }
  }

  onApplicationShutdown() {
    this.timers.forEach(clearInterval);
  }
}

// providers: [ReportJobs, Scheduler]
```

`DiscoveryService` is registered in every app; inject it anywhere.

## `createDecorator<T>(name?)`

Creates a decorator that stores a value of type `T` and can be looked up later. It works on classes and on methods. On a method the value is attached to the method function itself, so it survives subclassing.

```ts
const Tagged = createDecorator<string>('tagged');

@Tagged('reports')
@Injectable()
class ReportService {}
```

The returned decorator has a `key` symbol. Pass the decorator itself (or its `key`, or any metadata key of your own) to the lookup methods.

## Lookups

Call them from `onModuleInit` or later: before that, instances do not exist yet.

| Method | Returns |
| --- | --- |
| `getProviders()` | Every built provider instance (objects only, each once), controllers excluded. |
| `getControllers()` | Every controller instance. |
| `getClassesWithMetadata<T>(key, { includeControllers? })` | Providers (and controllers, when asked) whose class carries `key`, with `metadata: T`. |
| `getMethodsWithMetadata<T>(key, { includeControllers? })` | Methods of providers (and controllers, when asked) carrying `key`, with `metadata: T`. Methods inherited from a base class are included. |

A discovered class (`DiscoveredClass`) has `instance`, `token`, `metatype` (the class it was built from, when there is one), `module` (the name of the declaring module) and `isController`. A discovered method (`DiscoveredMethod`) has `instance`, `metatype`, `methodName`, `handler`, `metadata`, `module` and `isController`. Call a handler on its instance: `method.handler.call(method.instance, ...args)`.

Discovery sees singletons that have been built. Values registered with `useValue` are included when they are objects; transient providers are not.

## The module graph

The module graph of the running app is injectable under the `MODULE_GRAPH` token, and available as `getApplicationContext(app).graph`. Each entry of `graph.nodes` is a `ModuleNode` with the module's `name`, `imports`, `controllers`, `providers` and `container`. Nodes are ordered so that a module comes after the modules it imports; the root module, `AppRoot`, is last.

```ts
import { Inject, Injectable, MODULE_GRAPH, type ModuleGraph } from '@elyest/core';

@Injectable()
class ModuleReport {
  constructor(@Inject(MODULE_GRAPH) private readonly graph: ModuleGraph) {}

  names() {
    return this.graph.nodes.map((node) => node.name);
  }
}
```

Use it for introspection and tooling. To find things to act on, prefer the `DiscoveryService` lookups.

## The routes of the app

Every route `createApp` registered is injectable under the `APP_ROUTES` token, in every module. Each entry is a `RouteRecord`: the `controller` class, `handlerName`, `method`, `fullPath` (prefix included), the resolved `access` declaration (the method's, or the class default), the `params` with their schemas, `serialize`, `guards` and `interceptors`. The list is frozen and follows the order the routes were registered in.

```ts
import { APP_ROUTES, Inject, Injectable, type RouteRecord } from '@elyest/core';

@Injectable()
class RouteReport {
  constructor(@Inject(APP_ROUTES) private readonly routes: readonly RouteRecord[]) {}

  publicPaths() {
    return this.routes.filter((route) => route.access.kind === 'public').map((route) => `${route.method.toUpperCase()} ${route.fullPath}`);
  }
}
```

Use it for tooling that describes the HTTP surface, such as an OpenAPI document or a route listing. It is what [OpenAPI](OpenAPI) reads.

## Reading route metadata

To read the metadata elyest's own decorators store (routes, access declarations, guards), use `Reflector` and the exported metadata keys; see [Guards and Interceptors](Guards-and-Interceptors#metadata-keys).
