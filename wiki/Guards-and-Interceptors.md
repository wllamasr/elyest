# Guards and Interceptors

Guards decide whether a request may reach the handler. Interceptors wrap the handler, so they can run code before and after it, change the result or catch its errors. You need them for checks and cross-cutting behaviour that is not access control: ownership checks, feature flags, timing, caching, response envelopes.

```ts
import { Controller, Get, Public, UseGuards, UseInterceptors, createApp } from '@elyest/core';
import type { CanActivate, ExecutionContext, Interceptor } from '@elyest/core';

class WorkingHoursGuard implements CanActivate {
  canActivate(): boolean {
    const hour = new Date().getUTCHours();
    return hour >= 8 && hour < 18;
  }
}

class TimingInterceptor implements Interceptor {
  async intercept(context: ExecutionContext, next: () => Promise<unknown>) {
    const started = performance.now();
    try {
      return await next();
    } finally {
      console.log(`${context.route.method} ${context.route.path} took ${performance.now() - started}ms`);
    }
  }
}

@Controller('/reports')
@Public()
@UseInterceptors(TimingInterceptor)
export class ReportController {
  @Get()
  @UseGuards(WorkingHoursGuard)
  list() {
    return [];
  }
}

const app = await createApp({
  controllers: [ReportController],
  providers: [WorkingHoursGuard, TimingInterceptor],
});
app.listen(3000);
```

Outside working hours, `GET /reports` answers 403 `Forbidden`.

## Guards

A guard implements `CanActivate`:

```ts
interface CanActivate {
  canActivate(context: ExecutionContext): boolean | Promise<boolean>;
}
```

- Return `true` to continue.
- Return `false` to answer 403 `Forbidden`.
- Throw an `HttpError` to answer with that error, for example `new ForbiddenError('Not your project', { code: 'NOT_OWNER' })`.

Guards run after the access check, so `context.user` is set. They run before parameters are read and validated. Order: global guards, then class guards, then method guards, each list in the order you wrote it. The first guard that refuses ends the request.

## Interceptors

An interceptor implements `Interceptor`:

```ts
interface Interceptor {
  intercept(context: ExecutionContext, next: () => Promise<unknown>): unknown | Promise<unknown>;
}
```

Call `next()` to run the rest of the chain and the handler, and return its result, changed or not. If you do not call `next()`, the handler does not run, and what you return is the answer. If the handler throws, `next()` rejects, and you can catch it.

```ts
class EnvelopeInterceptor implements Interceptor {
  async intercept(_context: ExecutionContext, next: () => Promise<unknown>) {
    return { data: await next() };
  }
}
```

The outermost interceptor is the first global one, then the class ones, then the method ones. So with global `[A]`, class `[B]` and method `[C]`, the call order is A in, B in, C in, handler, C out, B out, A out. Interceptors run after parameters are validated and wrap `@Serialize`, so they see the filtered result.

## `ExecutionContext`

Guards, interceptors and the `authorizer` receive an `ExecutionContext`:

| Member | Type | Description |
| --- | --- | --- |
| `http` | `any` | The Elysia context: `request`, `set`, `params`, `query`, `body`, `cookie`, `server` and `user`. |
| `request` | `Request` | The Fetch request. |
| `user` | `unknown` | The principal from `authenticate`, or `undefined`. |
| `route` | `{ method: string; path: string }` | The upper-case method and the full path pattern (prefix plus route path, such as `/reports/:id`). |
| `getClass()` | `new (...args) => T` | The controller class. |
| `getHandler()` | `Function` | The handler function. Use it with `Reflector` to read `SetMetadata`. |

## `@UseGuards` and `@UseInterceptors`

`UseGuards(...guards: GuardRef[])` and `UseInterceptors(...interceptors: InterceptorRef[])` work on a class and on a method. A `GuardRef` is a class that implements `CanActivate`, or an instance. An `InterceptorRef` is the same for `Interceptor`. Using the decorator twice appends to the list.

### Global guards and interceptors

The `guards` and `interceptors` options of `createApp` apply to every route. They come before class and method ones.

```ts
const app = await createApp({
  controllers: [ReportController],
  guards: [new MaintenanceGuard()],
  interceptors: [TimingInterceptor],
  providers: [TimingInterceptor],
});
```

## Resolution through DI

How a reference is turned into an object:

- A class reference is resolved from a container. The class is either a provider there or marked `@Injectable()` (registered on first use), and it may inject other providers in its constructor.
- An instance is used as is. It is not injected, and the same object serves every request.
- On `@UseGuards` and `@UseInterceptors`, the container is the module container of the controller. Register the guard in the `providers` of that module (or import a module that exports it) when it is shared or replaced in tests; an `@Injectable()` guard used in one module needs no registration.
- On the global `guards` and `interceptors` options, the container is the root one: the providers you pass to `createApp({ providers })`, plus the exports of the root modules.

References are resolved once at boot, not per request, so a guard or interceptor class is one object shared by all requests. See [Dependency Injection](Dependency-Injection) and [Modules](Modules).

```ts
@Injectable()
class OwnerGuard implements CanActivate {
  constructor(private readonly projects: ProjectService) {}

  async canActivate(context: ExecutionContext) {
    const project = await this.projects.find(context.http.params.id);
    return project?.ownerId === (context.user as { id: string }).id;
  }
}

@Module({ controllers: [ProjectController], providers: [ProjectService, OwnerGuard] })
export class ProjectModule {}
```

## `SetMetadata` and `Reflector`

`SetMetadata(key, value)` attaches a value to a class or a method. A guard or an interceptor reads it with `Reflector`, which you inject like any provider.

```ts
import { Injectable, SetMetadata, Reflector } from '@elyest/core';
import type { CanActivate, ExecutionContext } from '@elyest/core';

export const Feature = (name: string) => SetMetadata('feature', name);

@Injectable()
export class FeatureGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const feature = this.reflector.getAllAndOverride<string>('feature', [context.getHandler(), context.getClass()]);
    return feature === undefined || enabledFeatures.has(feature);
  }
}
```

Then `@Feature('beta')` on a method or a class switches the guard on for it.

| `Reflector` method | Returns |
| --- | --- |
| `get<T>(key, target)` | The value on `target` (a class or a function), or `undefined`. It also finds values on a parent class. |
| `getAllAndOverride<T>(key, targets)` | The first defined value, in the order of `targets`. Pass `[context.getHandler(), context.getClass()]` so the method overrides the class. |
| `getAllAndMerge<T>(key, targets)` | Every defined value as an array, in order. Arrays are flattened. |

`key` is a `string` or a `symbol`. `Reflector` is always available for injection; you do not register it. For finding classes that carry metadata, see [Discovery](Discovery).

## Metadata keys

elyest keeps its own decorator data as metadata on the controller class, using symbols. These are exported so that extension packages can read it with `Reflect.getMetadata` (the `reflect-metadata` package). Your app code should not need them.

| Symbol | Set on | Holds |
| --- | --- | --- |
| `CONTROLLER_KEY` | the class | `{ prefix: string }`, the normalised prefix, set by `@Controller`. |
| `ROUTES_KEY` | the class | `RouteDefinition[]`: `{ method, path, handlerName }` for each route decorator, in declaration order. |
| `PARAMS_KEY` | the class, with the handler name as property key | `ParamDefinition[]`: `{ index, source, key?, schema?, factory?, data? }` for each parameter decorator. |
| `ACCESS_KEY` | the class, or the prototype with the handler name as property key | `AccessDeclaration[]`: each is `{ kind: 'public' }`, `{ kind: 'authenticated' }` or `{ kind: 'authorize', requirement }`. More than one entry is a boot error. |
| `SERIALIZE_KEY` | the prototype, with the handler name | The schema or schema function given to `@Serialize`. |
| `GUARDS_KEY` | the class, or the prototype with the handler name | `GuardRef[]` from `@UseGuards`. |
| `INTERCEPTORS_KEY` | the class, or the prototype with the handler name | `InterceptorRef[]` from `@UseInterceptors`. |
| `UPLOAD_LIMIT_KEY` | the prototype, with the handler name | The number of bytes given to `@UploadLimit`. |

`PARAMS_KEY` is stored on the constructor, while `SERIALIZE_KEY`, `UPLOAD_LIMIT_KEY` and the method-level `ACCESS_KEY`, `GUARDS_KEY` and `INTERCEPTORS_KEY` are stored on the prototype. Read them with `Reflect.getOwnMetadata`.

```ts
import 'reflect-metadata';
import { CONTROLLER_KEY, ROUTES_KEY } from '@elyest/core';

const meta = Reflect.getOwnMetadata(CONTROLLER_KEY, ProjectController); // { prefix: '/projects' }
const routes = Reflect.getOwnMetadata(ROUTES_KEY, ProjectController); // [{ method: 'get', path: '/:id', handlerName: 'find' }, ...]
```

`SetMetadata` keys are your own: the value is stored on the class, or on the method function itself.

## Errors and boot checks

- A guard or interceptor class that is not a provider in its container makes `createApp` reject, as any missing dependency does (see [Dependency Injection](Dependency-Injection)). Instances need no registration.
- Resolution happens at boot, so a wrong reference fails before the first request.
- A guard that returns `false` answers 403 `Forbidden`. A guard, an interceptor or the code of `next()` that throws an `HttpError` answers with it; anything else is a 500. See [Error Handling](Error-Handling).
- Access control (401 and 403 `Insufficient privileges`) comes before guards. See [Access Control](Access-Control).
