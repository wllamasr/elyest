# Validation and Serialization

Input is validated by schemas you put on parameter decorators. Output is filtered by a schema you put on the method with `@Serialize`. Together they make sure only checked data comes in and only allowed fields go out. You need this page when a route reads user input or returns records that hold fields you must not leak.

```ts
import { Controller, Post, Body, Authenticated, Serialize, createApp } from '@elyest/core';
import { z } from 'zod';

const NewUser = z.object({ email: z.string().email(), name: z.string().min(1) });
const PublicUser = z.object({ id: z.number(), email: z.string(), name: z.string() });

@Controller('/users')
@Authenticated()
export class UserController {
  @Post()
  @Serialize(PublicUser)
  create(@Body(NewUser) input: z.infer<typeof NewUser>) {
    return { id: 1, ...input, passwordHash: 'never sent' };
  }
}

const app = await createApp({ controllers: [UserController], authenticate: () => ({ id: 'u1' }) });
app.listen(3000);
```

The answer has `id`, `email` and `name`. `passwordHash` is dropped. A body without a valid `email` answers 422.

## Schemas on parameters

`Body`, `Query`, `Param`, `Headers` and `Cookie` take a schema. Use `@Body(schema)` to validate the whole value, or `@Body('key', schema)` to read one key and validate only that.

```ts
@Get()
list(
  @Query(z.object({ page: z.coerce.number().int().min(1).default(1) })) query: { page: number },
  @Param('id', z.string().uuid()) id: string,
) {}
```

The handler receives what the schema returns (`parsed.data`), so defaults, coercions and stripped keys apply. Without a schema, the handler gets the raw value.

A schema is any object with a `safeParse` method. That fits zod 3 and zod 4, and an adapter or your own object works too. This is the `SchemaLike` type:

```ts
interface SchemaLike<T = unknown> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues?: SchemaIssue[]; message?: string } };
}

interface SchemaIssue {
  path?: PropertyKey[];
  message: string;
  code?: string;
}
```

`@Cookie('name', schema)` validates the cookie's value, not Elysia's cookie wrapper.

Query strings and path parameters are strings. Use `z.coerce` or a transform to get numbers.

## The 422 answer

When a schema fails, the framework throws a `ValidationError` and the client gets a 422 with one entry per issue:

```json
{
  "status": 422,
  "message": "Validation failed",
  "error": "ValidationError",
  "errors": [
    { "field": "email", "message": "Invalid email", "code": "invalid_format" },
    { "field": "address.city", "message": "Required", "code": "invalid_type" }
  ]
}
```

- `field` is the issue path joined with `.`. For `@Body('key', schema)` the path starts inside that key's value. If the path is empty, `field` is `unknown`.
- `message` and `code` come from the schema's issue. `code` is present only if the issue has one.
- If the schema fails without a list of issues, you get one entry: `field: 'unknown'` with the error's `message` (or `Validation failed`).
- The first parameter that fails ends the request. Later parameters are not checked.

See [Error Handling](Error-Handling#validationerror) for the class. Validation runs after access and guards and before interceptors (see [Request Pipeline](Request-Pipeline)).

## `@Serialize`

`Serialize(schema)` is an allow-list for the response. The handler's result is parsed with the schema, and only what the schema keeps is sent. Anything the schema does not list is dropped.

`schema` is a `SchemaLike` or a function `(context) => SchemaLike`. The function is called for each request with the Elysia context, so the fields can depend on the caller:

```ts
@Get('/:id')
@Serialize((ctx) => (ctx.user?.role === 'admin' ? AdminView : PublicView))
find(@Param('id') id: string) {
  return this.users.find(id);
}
```

### Lists

If the result is an array, each item is parsed on its own. `@Serialize(Item)` and `@Serialize(z.array(Item))` both work. For an array schema, elyest reads the element schema from the array type.

### What is not serialized

A result that is `null` or `undefined`, a `Response`, a `ReadableStream`, a `Blob`, an `ArrayBuffer` or a typed array is sent untouched. The handler took over the answer. Class instances are turned into plain objects before the schema sees them, so a schema never meets methods or prototypes.

### Fails closed

If the result does not match the schema, elyest does not send it. It logs the issues with `logger.error` (`[elyest] Controller.method: the response does not match its @Serialize schema`, with the issue list and the item index for arrays) and answers a 500:

```json
{ "status": 500, "message": "The response could not be prepared", "error": "InternalServerError", "code": "SERIALIZATION_FAILED" }
```

The raw value would hold exactly the fields the schema meant to drop. The same 500 is sent when a schema function returns something that has no `safeParse`.

## Malformed bodies

A body that cannot be parsed, such as invalid JSON, answers 400:

```json
{ "status": 400, "message": "Bad Request", "error": "BadRequestError" }
```

Your handler does not run. This is separate from validation: the body never reached a schema. A validation failure raised by Elysia itself (not by a schema you put on a decorator) answers 422 with `{ "status": 422, "message": "Validation failed", "error": "ValidationError" }` and no `errors` list.

Body size limits are covered in [HTTP Security](HTTP-Security).

## Errors and boot checks

Validation and serialization add no boot checks. `Serialize` does not inspect its schema at boot, so a wrong schema shows up on the first request as a 500.

| Cause | Status | `error` |
| --- | --- | --- |
| A parameter schema fails | 422 | `ValidationError` (with `errors`) |
| The body cannot be parsed | 400 | `BadRequestError` |
| The result does not match `@Serialize` | 500 | `InternalServerError`, `code` `SERIALIZATION_FAILED` |

An error thrown by your schema's `safeParse` (instead of returning a failure) is an unexpected error and answers 500. See [Error Handling](Error-Handling).
