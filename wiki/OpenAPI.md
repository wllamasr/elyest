# OpenAPI

`@elyest/openapi` builds an OpenAPI 3.1 document from the routes of your app. It reads the controllers, the parameter schemas and the `@Serialize` schemas, so the document follows the code. Use it when clients, a gateway or a documentation tool need a machine-readable description of your HTTP surface.

```sh
bun add @elyest/openapi
```

```ts
import { Body, Controller, Get, Param, Post, Public, Serialize, createApp } from '@elyest/core';
import { OpenApiModule } from '@elyest/openapi';
import { z } from 'zod';

const Note = z.object({ id: z.string(), text: z.string() });

@Controller('/notes')
class NotesController {
  @Get('/:id')
  @Public()
  @Serialize(Note)
  find(@Param('id', z.string().uuid()) id: string) {
    return { id, text: 'hello' };
  }

  @Post()
  @Public()
  create(@Body(z.object({ text: z.string().min(1) })) body: { text: string }) {
    return { id: crypto.randomUUID(), ...body };
  }
}

const app = await createApp({
  controllers: [NotesController],
  modules: [
    OpenApiModule.forRoot({
      info: { title: 'Notes API', version: '1.0.0' },
      serve: { access: 'public' },
    }),
  ],
});
app.listen(3000);
```

`GET /openapi.json` now answers the document. Without `serve`, read it from code with `OpenApiService.document()`.

`OpenApiModule` is global: inject `OpenApiService` anywhere. It builds the document once, when the app finishes booting, and returns the same deeply frozen object on every call.

## What is inferred

| Part of the document | Source |
| --- | --- |
| Path | The full route path, with `:id` written as `{id}`. |
| `operationId` | `Controller_method`, or `@ApiOperation({ operationId })`. A handler with several route decorators gives one operation per route: the first keeps the id, the others get `_<method>_<path>` appended. |
| Tags | The controller name without a `Controller` suffix, or `@ApiTags`. |
| Path parameters | Every `:segment` of the path (a string, required), refined by `@Param('id', schema)`. `@Param(schema)` with an object schema gives one parameter per property. |
| Query, header and cookie parameters | `@Query`, `@Headers` and `@Cookie`. A whole-object schema gives one parameter per property, `required` taken from the schema. A keyed decorator gives one parameter, required when its schema refuses a missing value (optional without a schema). |
| Request body | `@Body(schema)` as `application/json`. `@Body('field', schema)` adds a property to an object body. `@RawBody()` is `text/plain`. |
| `200` | The `@Serialize` schema when it is a schema. A `@Serialize` function, or no `@Serialize`, gives a description only. elyest answers 200 unless the handler sets another status, so no other success status is guessed. |
| `422` | Routes with a validated `@Body`, `@Query`, `@Param`, `@Headers` or `@Cookie`. It refers to the `ValidationError` schema in `components.schemas`. |
| `401` | Every route that is not `@Public()`. It refers to the `HttpError` schema. |
| `403` | `@Authorize` routes and routes with guards (`@UseGuards`). Global guards from `createApp({ guards })` are not visible to the module and add no 403: document it with `@ApiResponse(403, ...)`. |
| `security` | `[]` on public routes. On the other routes, the module's `security` option, if you set one. |

The `HttpError` and `ValidationError` schemas match the bodies described in [Error Handling](Error-Handling) and [Validation and Serialization](Validation-and-Serialization#the-422-answer).

## Decorators

The decorators only store metadata. Import them from `@elyest/openapi`. Their options are typed `ApiOperationOptions` and `ApiResponseOptions`.

| Decorator | Where | Effect |
| --- | --- | --- |
| `@ApiTags(...tags)` | Class or method | Sets the tags. A method's tags replace the class's. |
| `@ApiOperation({ summary?, description?, operationId?, deprecated? })` | Method | Describes the operation. |
| `@ApiResponse(status, { description?, schema?, contentType? })` | Method, repeatable | Documents an answer. It replaces the inferred answer of the same status. `status` is a number or `'default'`. |
| `@ApiExclude()` | Class or method | Leaves the route or the whole controller out of the document. |
| `@ApiSecurity(name, scopes?)` | Class or method, repeatable | Names a security scheme the route accepts. Several are alternatives. It replaces the module's `security` for that route. |

```ts
@ApiTags('Notes')
@Controller('/notes')
class NotesController {
  @Get('/:id')
  @Authenticated()
  @ApiOperation({ summary: 'Read a note' })
  @ApiResponse(404, { description: 'The note does not exist' })
  @Serialize(Note)
  find(@Param('id') id: string) {}
}
```

## Schema conversion

Core schemas only need a `safeParse` method, so the conversion to JSON Schema is separate from validation.

The built-in converter reads the `~standard.jsonSchema` interface that zod 4.6 and other Standard JSON Schema libraries put on the schema object. The package never imports zod, so you can use any library with that interface. It asks for draft 2020-12 with `unrepresentable: 'any'`.

- Parameters and bodies use the schema's input shape. `@Serialize` and `@ApiResponse` schemas use the output shape.
- Dates (`z.date()`, `z.coerce.date()`) become `{ "type": "string", "format": "date-time" }`.
- Anything else JSON Schema cannot describe becomes `{}` (any value). A `transform` is `{}` in output mode.
- Schemas with a shared `id` (`.meta({ id })`) move to `components.schemas` and are referenced with `$ref`.
- A schema that refers to itself (a tree, for example) moves to `components.schemas` as `RecursiveSchema` and is referenced with `$ref`.
- `$schema` is removed from every schema.

For any other validator, pass `toJsonSchema` (a `SchemaConverter` that returns a `JsonSchema`). It is tried first. If it throws or returns `undefined` or `null`, the built-in converter runs.

```ts
OpenApiModule.forRoot({
  info: { title: 'Notes API', version: '1.0.0' },
  toJsonSchema: (schema, io) => (isMySchema(schema) ? mySchemaToJson(schema, io) : undefined),
});
```

## Security

Declare your schemes and a default requirement:

```ts
OpenApiModule.forRoot({
  info: { title: 'Notes API', version: '1.0.0' },
  securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
  security: [{ bearer: [] }],
});
```

Routes that are not public get `security: [{ bearer: [] }]`. Public routes get `security: []`, which tells clients that no credentials are needed. Without `security`, non-public routes carry no `security` field. `@ApiSecurity` overrides the default for a class or a method. On a public route, `@ApiSecurity` gives `security: [{}, ...requirements]`: authentication is optional, and the listed schemes are accepted.

## Serving the document

With `serve`, the module adds a route that answers the document as JSON. The route is not part of the document.

```ts
OpenApiModule.forRoot({
  info: { title: 'Notes API', version: '1.0.0' },
  serve: { path: '/internal/openapi.json', access: { authorize: 'docs:read' } },
});
```

`access` is required, because every elyest route declares who may call it. Use `'public'`, `'authenticated'` or `{ authorize: requirement }`. The last one goes through the app's authorizer like [`@Authorize`](Access-Control). An API description helps attackers, so prefer `'authenticated'` or `authorize` for apps that are not public by design.

The package ships no documentation page: the security headers of elyest block inline scripts and CDN scripts. Serve the JSON, then point a viewer at it:

- Run [Scalar](https://scalar.com) or Swagger UI from your own static host or a separate app, and give it the URL `https://your-api.example.com/openapi.json`.
- Or export the document in a build step with `OpenApiService.document()` and publish the file.

If the viewer runs on another origin, allow that origin in your [CORS](HTTP-Security) settings, and send the credentials the route needs.

## Options

`OpenApiModule.forRoot(options)` takes an `OpenApiModuleOptions`, made of the `OpenApiInfo` and `OpenApiServeOptions` types below:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `info` | `{ title: string; version: string; description?: string }` | required | The `info` object. |
| `servers` | `Array<{ url: string; description?: string }>` | none | The `servers` list. |
| `securitySchemes` | `Record<string, unknown>` | none | `components.securitySchemes`. |
| `security` | `Array<Record<string, string[]>>` | none | Security requirement of every non-public route. |
| `toJsonSchema` | `(schema, io: 'input' \| 'output') => JsonSchema \| undefined \| null` | none | Custom converter, tried before the built-in one. |
| `serve` | `{ path?: string; access: 'public' \| 'authenticated' \| { authorize: unknown } }` | none | Serve the JSON document. `path` defaults to `/openapi.json`. |

`OpenApiService` has one method, `document(): OpenAPIObject`.

## Errors and boot checks

| Cause | Result |
| --- | --- |
| `info` without `title` and `version` | `TypeError` when the module is declared. |
| `serve` without a valid `access` | `TypeError` when the module is declared. |
| `serve.path` that does not start with `/` | `TypeError` when the module is declared. |
| A schema that no converter can convert | `BootError` naming the route, as in `NotesController.create (POST /notes)`. |
| A `@Param`, `@Query`, `@Headers` or `@Cookie` schema that is not an object | `BootError` naming the route. |
| Two routes with the same `operationId` | `BootError` naming both routes. |
| `OpenApiService.document()` before the app booted | `Error`. |

The document is built in `onApplicationBootstrap`, so every one of these fails `createApp`, never the first request.
