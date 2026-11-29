# Request Pipeline

Every request goes through the same steps in the same order. Knowing the order tells you where to put a check, which error you get first, and what each hook can see. This page lists the steps and then shows the order with a small app.

```ts
import { createApp, Controller, Get, Authenticated, UseGuards, UseInterceptors, Serialize } from '@elyest/core';
import type { CanActivate, Interceptor } from '@elyest/core';
import { z } from 'zod';

const log: string[] = [];

const guard: CanActivate = {
  canActivate() {
    log.push('guard');
    return true;
  },
};

const interceptor: Interceptor = {
  async intercept(_context, next) {
    log.push('interceptor in');
    const result = await next();
    log.push('interceptor out');
    return result;
  },
};

@Controller('/demo')
@Authenticated()
class DemoController {
  @Get()
  @UseGuards(guard)
  @UseInterceptors(interceptor)
  @Serialize(z.object({ ok: z.boolean() }))
  run() {
    log.push('handler');
    return { ok: true, secret: 'dropped' };
  }
}

const app = await createApp({
  controllers: [DemoController],
  beforeHandle: [() => void log.push('beforeHandle')],
  authenticate: () => {
    log.push('authenticate');
    return { id: 'u1' };
  },
});
app.listen(3000);
// After one request, log is:
// beforeHandle, authenticate, guard, interceptor in, handler, interceptor out
```

## The steps

1. **`onRequest`.** Runs before routing and before the body is read. In this order:
   1. Security headers, and CORS headers when `cors` is set, are put on the response.
   2. A CORS preflight is answered with a 204 and the request stops.
   3. The CSRF origin check. A failure is a 403.
   4. The body-limit check from the declared `Content-Length`. A failure is a 411 or 413.

   See [HTTP Security](HTTP-Security).
2. **Routing.** No match is a 404.
3. **`beforeHandle` hooks.** Your `beforeHandle` option, in array order. Each can throw an `HttpError` to refuse. Nothing is authenticated yet.
4. **`authenticate`.** Your `authenticate` option resolves the principal, which becomes `user` on the context.
5. **Access check.** An anonymous request on a route that is not `@Public()` is a 401 `Authentication required`. On an `@Authorize` route the `authorizer` runs next, and `false` is a 403 `Insufficient privileges`. See [Access Control](Access-Control).
6. **Guards.** Global guards first, then class guards, then method guards. The first one that returns `false` is a 403 `Forbidden`. See [Guards and Interceptors](Guards-and-Interceptors).
7. **Parameter resolution and validation.** Each decorated parameter is read from the request. A schema that fails is a 422. See [Validation and Serialization](Validation-and-Serialization).
8. **Interceptors.** Global interceptors are the outermost, then class interceptors, then method interceptors. The first one in that list sees the request first and the result last.
9. **Handler.** Your method runs.
10. **`@Serialize`.** If the method has it, the result is parsed with the schema. A mismatch is a 500 and the raw value is never sent. Without `@Serialize`, a class instance becomes a plain object. This step is inside the interceptors, so they receive the serialized result.
11. **Error answer.** Anything thrown at any step goes to one error handler that builds the JSON answer. See [Error Handling](Error-Handling).

Steps 7 to 10 run inside a [request memo](Request-Memo) scope, so values you memoize live for that request only.

## What follows from the order

- A refusal in `onRequest` (CSRF, body limit, preflight) never reaches `authenticate` or guards.
- `beforeHandle` runs before `authenticate`. A rate limiter there counts anonymous traffic too, and it cannot read the user. Use a guard when you need the user.
- A guard that returns `false` stops the request before any parameter is validated. The client sees a 403, not a 422.
- Invalid parameters fail before interceptors run. Interceptors never see those requests.
- Interceptors see handler errors. If the handler throws, `next()` rejects inside the interceptor and you can catch it there.
- Every answer, including errors and 404s, carries the security and CORS headers, because they are set in step 1.

## Errors and boot checks

The pipeline is built in `createApp`. Anything wrong with the wiring (a route without access, a guard class with a missing provider) makes the promise reject at boot, not on the first request. The checks are listed on the page of each feature: [Controllers and Routes](Controllers-and-Routes#errors-and-boot-checks), [Access Control](Access-Control#errors-and-boot-checks) and [Guards and Interceptors](Guards-and-Interceptors#errors-and-boot-checks).

A body that cannot be parsed, such as malformed JSON, is answered 400. Elysia parses the body before it calls the route function, so this 400 can come before your `beforeHandle` hooks and `authenticate`. Do not count on those running for a malformed body.
