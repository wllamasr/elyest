# Controllers and Routes

A controller is a class whose methods answer HTTP routes. You mark the class with `@Controller`, mark each method with a route decorator such as `@Get`, and ask for request data with parameter decorators such as `@Body`. You need this page for every route you write.

```ts
import { Controller, Get, Param, Post, Body, Public, createApp } from '@elyest/core';

@Controller('/projects')
@Public()
export class ProjectController {
  @Get('/:id')
  find(@Param('id') id: string) {
    return { id };
  }

  @Post()
  create(@Body() body: { name: string }) {
    return { created: body.name };
  }
}

const app = await createApp({ controllers: [ProjectController] });
app.listen(3000);
```

`GET /projects/7` answers `{ "id": "7" }`. Every route must declare its access; here `@Public()` on the class does it for both routes (see [Access Control](Access-Control)). To put controllers in modules, see [Modules](Modules).

## `@Controller`

`Controller(prefix = '', options: { scope?: Scope } = {})` marks a class as a controller. It also makes the class injectable, so its constructor receives services (see [Dependency Injection](Dependency-Injection)). `options.scope` is `'singleton'` (default) or `'transient'`. Each route gets its controller instance once, at boot, so the scope does not give you a new controller per request.

The prefix is normalised: spaces are trimmed, trailing slashes are removed and a leading `/` is added. `'api/'` becomes `/api`. An empty prefix adds nothing.

```ts
@Controller('items/') // routes live under /items
export class ItemController {}
```

The route path is normalised the same way. `@Get()`, `@Get('')` and `@Get('/')` all mean "the prefix itself". A controller with no prefix and a route with no path answers `/`.

Metadata is read from the class itself. A subclass does not inherit the routes, access rules, guards or interceptors of its parent.

## Route decorators

Each one takes an optional path (default `''`) and returns a method decorator.

| Decorator | HTTP method |
| --- | --- |
| `Get` | GET |
| `Post` | POST |
| `Put` | PUT |
| `Patch` | PATCH |
| `Delete` | DELETE |
| `Head` | HEAD |
| `Options` | OPTIONS |

Paths use Elysia's syntax: `:id` for a segment, `*` for a wildcard.

```ts
import { Controller, Get, Delete, Param, Public } from '@elyest/core';

@Controller('/files')
@Public()
export class FileController {
  @Get('/:folder/:name')
  read(@Param() params: { folder: string; name: string }) {
    return params;
  }

  @Delete('/:id')
  remove(@Param('id') id: string) {
    return { removed: id };
  }
}
```

`@Options` declares an OPTIONS route you write yourself. CORS preflights are answered earlier, before routing, when you set `cors` (see [HTTP Security](HTTP-Security)).

What the handler returns is the answer body. A plain object, array or string is sent as is. A class instance is turned into a plain object through JSON, so it loses its methods. A `Response`, stream, `Blob`, `ArrayBuffer` or typed array is sent untouched. To filter the result, see [`@Serialize`](Validation-and-Serialization#serialize).

## Parameter decorators

Parameter decorators tell elyest what to pass for each handler argument. An argument without a decorator receives `undefined`.

| Decorator | Passes | Notes |
| --- | --- | --- |
| `Body` | The parsed request body | `@Body()` is the whole body; `@Body('name')` is one key. |
| `Query` | The query string as an object | `@Query('page')` is one key. Values are strings. |
| `Param` | The path parameters as an object | `@Param('id')` is one key. |
| `Headers` | The request headers as an object | `@Headers('x-request-id')` is one key. Use lower-case names. |
| `Cookie` | The cookies | `@Cookie()` is the cookie jar; `@Cookie('session')` is the value of one cookie. |
| `Ctx` | The whole Elysia context | Includes `request`, `set`, `params`, `query`, `body`, `cookie` and `user`. |
| `Req` | The Fetch `Request` | |
| `CurrentUser` | The principal that `authenticate` returned | `undefined` on a public route without a session. |
| `RawBody` | The body exactly as received, as a string | For signature checks. See below. |

`Body`, `Query`, `Param`, `Headers` and `Cookie` accept `(key?: string, schema?: SchemaLike)` or `(schema: SchemaLike)`. A key picks one field. A schema validates the value and answers 422 on failure. See [Validation and Serialization](Validation-and-Serialization). `Ctx`, `Req`, `CurrentUser` and `RawBody` take no arguments.

```ts
import { Controller, Post, Body, Query, Cookie, CurrentUser, Req, Authenticated } from '@elyest/core';
import { z } from 'zod';

const NewTask = z.object({ title: z.string().min(1) });

@Controller('/tasks')
@Authenticated()
export class TaskController {
  @Post()
  create(
    @Body(NewTask) body: z.infer<typeof NewTask>,
    @Query('dryRun') dryRun: string | undefined,
    @Cookie('theme') theme: string | undefined,
    @CurrentUser() user: { id: string },
    @Req() request: Request,
  ) {
    return { by: user.id, title: body.title, dryRun: dryRun === 'true' };
  }
}
```

The values are read when the request reaches the handler, after the access check and the guards (see [Request Pipeline](Request-Pipeline)).

### `@RawBody`

`@RawBody()` gives you the body as the client sent it, as a string. Use it when you verify a signature over the exact bytes (see [Webhook Signatures](Webhook-Signatures)). A route with `@RawBody()` is registered with the text parser, so the body is not parsed as JSON. If the body is not text, you get `''`.

```ts
import { Controller, Post, Headers, Public, RawBody } from '@elyest/core';

@Controller('/webhooks')
@Public()
export class WebhookController {
  @Post('/billing')
  receive(@RawBody() raw: string, @Headers('x-signature') signature: string) {
    // verify `signature` over `raw`, then JSON.parse(raw)
    return { ok: true };
  }
}
```

You cannot use `@RawBody()` and `@Body()` on the same method. `createApp` rejects at boot.

## `createParamDecorator`

`createParamDecorator<D>(factory: (data: D | undefined, context: any) => unknown)` builds your own parameter decorator. The factory runs for every request. `context` is the Elysia context, and `context.user` is already set.

```ts
import { Controller, Get, Public, createParamDecorator } from '@elyest/core';

const Locale = createParamDecorator<string>(
  (fallback, ctx) => ctx.request.headers.get('accept-language') ?? fallback,
);

@Controller('/greeting')
@Public()
export class GreetingController {
  @Get()
  hello(@Locale('en') locale: string) {
    return { locale };
  }
}
```

`@Locale('en')` passes `'en'` as `data`. `@Locale()` passes `undefined`. The decorator does no validation. If the factory throws an `HttpError`, that error is the answer.

## `@UploadLimit`

`UploadLimit(bytes: number)` sets the largest file a multipart body may carry on one route. It replaces the app's upload limit for that route, and it is checked from the declared `Content-Length` before the body is read. The limits and their defaults are in [HTTP Security](HTTP-Security).

```ts
import { Controller, Post, Body, Authenticated, UploadLimit } from '@elyest/core';

@Controller('/avatars')
@Authenticated()
export class AvatarController {
  @Post()
  @UploadLimit(5 * 1024 * 1024)
  upload(@Body() form: unknown) {
    return { ok: true };
  }
}
```

`bytes` must be a positive whole number. Anything else throws an `Error` when the class is defined.

## Errors and boot checks

`createApp` checks every route before it returns. Its promise rejects with a `BootError` when one is wrong, so nothing waits for the first request.

| Problem | Message contains |
| --- | --- |
| A class in `controllers` (or in a module) has no `@Controller()` | `is listed as a controller but has no @Controller()` |
| A path has a `..` segment | `uses ".." in its path` |
| Two routes have the same method and path | `is already declared by` |
| A route has no access declaration | `declares no access control` |
| `@RawBody()` and `@Body()` on one method | `reads both @RawBody() and @Body()` |
| `@UploadLimit` with `bodyLimit: false` | `declares @UploadLimit but bodyLimit is off` |
| A route is registered on something that is not a method | `is not a method` |

Details:

- Messages name the route as `Controller.method (GET /full/path)`.
- Two paths that differ only in the name of a parameter count as the same route. `GET /users/:id` and `GET /users/:name` collide.
- The duplicate check covers every controller in the app, across modules.
- A parameter decorator on a constructor parameter throws an `Error` when the class is defined. They belong on handler parameters.
- A request that fails answers with an `HttpError`; see [Error Handling](Error-Handling).
