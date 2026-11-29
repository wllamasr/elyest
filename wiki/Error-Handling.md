# Error Handling

Throw an `HttpError` (or one of its subclasses) anywhere in a request, and elyest answers with that status and a JSON body. Every other failure is turned into a safe JSON answer too, so a client never sees a stack trace unless you ask for one. The classes live in `@elyest/core/errors` and are also exported from `@elyest/core`.

```ts
import { Controller, Get, Param, Public } from '@elyest/core';
import { NotFoundError } from '@elyest/core/errors';

@Controller('/projects')
export class ProjectController {
  @Get('/:id')
  @Public()
  find(@Param('id') id: string) {
    throw new NotFoundError(`Project ${id} does not exist`, { code: 'PROJECT_NOT_FOUND' });
  }
}
```

The client receives a 404 with:

```json
{ "status": 404, "message": "Project 7 does not exist", "error": "NotFoundError", "code": "PROJECT_NOT_FOUND" }
```

## `HttpError` and its subclasses

`new HttpError(status, message, extra?)` is the base class. It has `status`, `message` and, when given, `code`, `details` and `headers`. The subclasses fix the status and give the message a default:

| Class | Status | Default message |
| --- | --- | --- |
| `BadRequestError` | 400 | `Bad Request` |
| `UnauthorizedError` | 401 | `Unauthorized` |
| `ForbiddenError` | 403 | `Forbidden` |
| `NotFoundError` | 404 | `Not Found` |
| `ConflictError` | 409 | `Conflict` |
| `PayloadTooLargeError` | 413 | `Payload Too Large` |
| `ValidationError` | 422 | `Validation failed` |
| `TooManyRequestsError` | 429 | `Too Many Requests` |
| `InternalServerError` | 500 | `Internal Server Error` |
| `ServiceUnavailableError` | 503 | `Service Unavailable` |

Use `ServiceUnavailableError` when the request was fine but a backing service (database, storage, gateway) is not, so callers know to retry. For a status without a class, use `HttpError` directly: `new HttpError(402, 'Payment required')`.

Each subclass sets `name` to its class name (`NotFoundError`), and that name is the `error` field of the answer.

### `HttpErrorExtra`

The last argument of every class except `ValidationError` is an optional `HttpErrorExtra`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `code` | `string` | none | A stable, machine-readable code clients can switch on. Sent in the body. |
| `details` | `unknown` | none | Structured data for the client. Sent in the body. |
| `headers` | `Record<string, string>` | none | Response headers the refusal needs, such as `WWW-Authenticate` or `Retry-After`. Never in the body. |

```ts
throw new UnauthorizedError('Token expired', {
  code: 'TOKEN_EXPIRED',
  headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
});

throw new TooManyRequestsError('Slow down', {
  headers: { 'Retry-After': '30' },
  details: { retryAfterSeconds: 30 },
});
```

### `ValidationError`

`new ValidationError(errors, message = 'Validation failed')` takes a list of `ValidationErrorDetail` (`{ field, message, code? }`). The framework throws one when a parameter schema fails, and you can throw your own. It has no `extra` argument. Its answer uses `errors` instead of `code` and `details`:

```ts
throw new ValidationError([{ field: 'email', message: 'Must be an email', code: 'invalid_email' }]);
```

```json
{
  "status": 422,
  "message": "Validation failed",
  "error": "ValidationError",
  "errors": [{ "field": "email", "message": "Must be an email", "code": "invalid_email" }]
}
```

## The answer shape

Every error answer is JSON with `status`, `message` and `error`. The rest depends on the cause:

| Cause | Status | Body |
| --- | --- | --- |
| An `HttpError` | its `status` | `status`, `message`, `error` (the class name), plus `code` and `details` when set. |
| A `ValidationError` | 422 | `status`, `message`, `error`, `errors`. |
| No route matches | 404 | `{ "status": 404, "message": "Not Found", "error": "NotFoundError" }` |
| A body that cannot be parsed (for example malformed JSON) | 400 | `{ "status": 400, "message": "Bad Request", "error": "BadRequestError" }` |
| A validation failure raised by Elysia itself | 422 | `{ "status": 422, "message": "Validation failed", "error": "ValidationError" }` |
| Anything else | 500 | `{ "status": 500, "message": "Internal Server Error", "error": "InternalServerError" }` |

An unexpected error is logged with `logger.error` (message, stack and code) and the client sees only the generic message. Refusals made before routing (CSRF 403, body limit 411 and 413) use the same three fields; see [HTTP Security](HTTP-Security). A rate limit refusal is a `TooManyRequestsError` (see [Security Helpers](Security-Helpers#rate-limiting)).

Security headers, CORS headers and any `headers` from the error are all on these answers.

## Options

These are `createApp` options (see [Configuration Reference](Configuration-Reference)).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `exposeErrorDetails` | `boolean` | `false` | Add `stack` to `HttpError` answers (except `ValidationError`), and make a 500 show the real error message and `stack`. Never turn it on in production. |
| `onHttpError` | `(error: HttpError, context: any) => void` | none | Called for every `HttpError` before it is answered. |
| `logger` | `Logger` | `console` | Receives unexpected errors (`error`) and a warning when `authenticate` fails on a public route (`warn`). |

`Logger` is `{ error(message: string, meta?: unknown): void; warn(message: string, meta?: unknown): void }`. A `pino` or `console`-like object fits.

### `onHttpError`

The hook receives the error and an object with `request`, `set` (Elysia's response settings: status, headers, cookies) and the rest of the context. It runs before the answer is built, and its return value is ignored. Use it to change headers or cookies, for example to clear the session cookie when a request is unauthorized:

```ts
import { createApp } from '@elyest/core';
import { UnauthorizedError } from '@elyest/core/errors';

const app = await createApp({
  modules: [],
  onHttpError(error, { set }) {
    if (error instanceof UnauthorizedError) {
      set.headers['set-cookie'] = 'session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax';
    }
  },
});
```

It is not called for unexpected errors, 404s, parse errors or the refusals made by the security checks.

### `logger`

```ts
await createApp({
  modules: [],
  logger: {
    error: (message, meta) => myLogger.error({ meta }, message),
    warn: (message, meta) => myLogger.warn({ meta }, message),
  },
});
```

Pass the `meta` through `redactSensitive` first if it could hold personal data (see [Security Helpers](Security-Helpers#redaction)).

## Catching errors in your own code

All the classes extend `Error` and `HttpError`, so `instanceof` works:

```ts
try {
  await billing.charge(orderId);
} catch (error) {
  if (error instanceof ConflictError) return retryLater();
  throw error;
}
```

An error thrown inside a guard, interceptor, `authenticate`, `authorizer` or `beforeHandle` hook is handled the same way. See [Guards and Interceptors](Guards-and-Interceptors) and [Access Control](Access-Control) for the errors those steps throw (401 `Authentication required`, 403 `Insufficient privileges` and 403 `Forbidden`).

## Errors and boot checks

Error handling adds no boot checks. The classes themselves never throw on construction, and `HttpError` does not validate that `status` is a real HTTP status: you get exactly the status you pass.
