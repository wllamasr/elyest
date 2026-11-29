# HTTP Security

`createApp` protects every request before your code runs: it adds security headers, answers CORS preflights, rejects cross-site state-changing requests, and refuses bodies that are too big. Security headers, CSRF and body limits are on by default. CORS is off until you configure it.

```ts
import { createApp } from '@elyest/core';

const app = await createApp({
  modules: [],
  cors: { origins: ['https://app.example.com'] },
  securityHeaders: { hsts: true },
  bodyLimit: { jsonBytes: 512 * 1024 },
});
```

All of this runs in Elysia's `onRequest` hook, before routing, authentication and body parsing (see [Request Pipeline](Request-Pipeline)). That is why the headers are present on every answer, including 404s, errors and early refusals.

## Order of the checks

For each request `createApp` does this, in order:

1. Computes the security headers and, when `cors` is set, the CORS headers, and puts them on the response.
2. When `cors` is set and the request is a CORS preflight, answers it with a 204 and stops.
3. Runs the CSRF origin check. A failure answers 403.
4. Runs the body-limit check. A failure answers 411 or 413.

Refusals from steps 3 and 4 also carry the headers from step 1.

## Security headers

On by default. Pass `securityHeaders: false` to send none, or `SecurityHeadersOptions` to change them.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `frameOptions` | `'DENY' \| 'SAMEORIGIN' \| false` | `'SAMEORIGIN'` | Value of `X-Frame-Options`. `false` omits it. |
| `referrerPolicy` | `string \| false` | `'strict-origin-when-cross-origin'` | Value of `Referrer-Policy`. `false` omits it. |
| `hsts` | `boolean \| string` | off | `Strict-Transport-Security`. `true` sends `max-age=31536000; includeSubDomains`; a string is sent as is. Turn it on only behind HTTPS. |
| `contentSecurityPolicy` | `string` | none | `Content-Security-Policy` value for API answers. |
| `extra` | `Record<string, string>` | `{}` | More headers for every answer. They override the ones above when names match. |

`X-Content-Type-Options: nosniff` is always sent when `securityHeaders` is not `false`.

```ts
await createApp({
  modules: [],
  securityHeaders: {
    frameOptions: 'DENY',
    hsts: 'max-age=63072000; includeSubDomains; preload',
    extra: { 'permissions-policy': 'geolocation=()' },
  },
});
```

## CORS

Off unless you set `cors`. A browser from a different origin is blocked by default, and elyest sends no CORS header at all.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `origins` | `string[] \| ((origin: string) => boolean)` | required | Allowed origins, as an exact list or a predicate. The origin `null` is never allowed. |
| `credentials` | `boolean` | `true` | Send `Access-Control-Allow-Credentials: true` so cookies work. |
| `methods` | `string[]` | `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS` | Value of `Access-Control-Allow-Methods` on a preflight. |
| `allowedHeaders` | `string[]` | echo the request | Value of `Access-Control-Allow-Headers` on a preflight. By default it repeats what the browser asked for in `Access-Control-Request-Headers`. |
| `exposedHeaders` | `string[]` | none | Value of `Access-Control-Expose-Headers`, so the browser lets scripts read them. |
| `maxAge` | `number` | `600` | Preflight cache time in seconds. |

For an allowed origin every answer gets `Access-Control-Allow-Origin` (the exact origin, never `*`), `Vary: Origin`, and the credentials and expose headers when configured. For any other origin, or a request without an `Origin` header, the answer gets only `Vary: Origin`, so a shared cache never serves one origin's answer to another.

### Preflight

A request is a preflight when it is `OPTIONS` and carries `Access-Control-Request-Method`. `createApp` answers it with a 204 with no body and does not run your routes. For an allowed origin the answer adds `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers` (when there is something to send) and `Access-Control-Max-Age`. For a disallowed origin it is still a 204, but without any CORS permission headers, so the browser refuses the real request.

### CORS and CSRF

An origin trusted for CORS is trusted for state-changing requests too. When `origins` is an array, `createApp` adds it to `csrf.allowedOrigins`. When `origins` is a predicate, `createApp` cannot list it, so repeat the allowed origins in `csrf.allowedOrigins`:

```ts
await createApp({
  modules: [],
  cors: { origins: (origin) => origin.endsWith('.example.com') },
  csrf: { allowedOrigins: ['https://app.example.com', 'https://admin.example.com'] },
});
```

## CSRF origin check

On by default. It protects cookie-authenticated apps by checking where a state-changing request comes from. Pass `csrf: false` to switch it off, or `CsrfOptions` to tune it.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedOrigins` | `string[]` | `[]` | Extra origins (exact match, such as `https://admin.partner.com`) that may make state-changing requests. Origins from `cors.origins` (list form) are added to these. |
| `exemptPathPrefixes` | `string[]` | `[]` | Path prefixes that skip the check, for server-to-server callbacks that do not use cookies, such as a webhook receiver. |
| `edgeSecret` | `string` | none | Lets `X-Forwarded-Host` be trusted when the app sits behind your own edge. |

The rules:

- Only `POST`, `PUT`, `PATCH` and `DELETE` are checked. `GET`, `HEAD` and `OPTIONS` pass.
- The source is the `Origin` header, or the `Referer` header when `Origin` is missing or `null`.
- A request with no `Origin` and no `Referer` passes. Browsers always send one of them on cross-site writes; scripts and servers usually send neither.
- An `Origin` of `null` with no `Referer` (a sandboxed frame, a `data:` URL) is refused.
- An `Origin` listed in `allowedOrigins` passes.
- Otherwise the hostname of the source must equal the hostname of the request (`Host` header, or `X-Forwarded-Host` when the `X-Edge-Secret` matches `edgeSecret`). Scheme and port are not compared.
- Anything else is refused with a 403:

```json
{ "status": 403, "message": "Cross-site request rejected", "error": "ForbiddenError" }
```

A webhook receiver called by an external service has no cookies, so exempt it:

```ts
await createApp({
  modules: [],
  csrf: { exemptPathPrefixes: ['/webhooks/'] },
});
```

The same logic is available as `createCsrfGuard` (see [Security Helpers](Security-Helpers#csrf-guard)).

## Body limits

On by default. `createApp` reads the declared `Content-Length` and refuses an oversized body before it is read. Pass `bodyLimit: false` to turn it off.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `jsonBytes` | `number` | 1 MB | Limit for non-multipart bodies (JSON, urlencoded, text). Never below 64 KB. |
| `uploadBytes` | `number` | 5 MB | Largest file in a multipart upload. The multipart overhead is added. |
| `multipartOverheadBytes` | `number` | 1 MB | Room for boundaries, part headers and other form fields. |
| `maxRequestBodyBytes` | `number` | computed | Bun's hard ceiling for the request body. Never below the largest limit that applies. |

`maxRequestBodyBytes` is copied into Elysia's `serve.maxRequestBodySize`, unless you set `elysia.serve.maxRequestBodySize` yourself. This is the ceiling for chunked bodies that declare no length.

### Per-route upload limits

Put `@UploadLimit(bytes)` on a route method to give it its own file limit. The overhead is added on top. `@UploadLimit` needs a positive whole number, or it throws when the decorator runs.

```ts
import { Controller, Post, UploadLimit, Authenticated } from '@elyest/core';

@Controller('/avatars')
export class AvatarController {
  @Post('/:id')
  @Authenticated()
  @UploadLimit(2 * 1024 * 1024)
  upload() {
    return { ok: true };
  }
}
```

See [Controllers and Routes](Controllers-and-Routes) for the other route decorators.

### What gets refused

| Case | Answer |
| --- | --- |
| Declared `Content-Length` over the limit | 413 `PayloadTooLargeError`: `Request body is too large (limit <n> bytes)` |
| Multipart request with no `Content-Length` (chunked) to a route without `@UploadLimit` | 411 `LengthRequiredError`: `A multipart upload must declare its Content-Length` |
| Chunked body of another type | Not checked here. Only Bun's ceiling applies. |

A multipart request uses the route's `@UploadLimit` when it has one, and the default upload limit otherwise. Any other content type uses the JSON limit.

```json
{ "status": 413, "message": "Request body is too large (limit 1048576 bytes)", "error": "PayloadTooLargeError" }
```

## Headers on errors

The security and CORS headers are set at the start of the request, so they stay on the response when a guard throws, when a route is not found, or when something unexpected fails. Refusals made in `onRequest` (preflight aside, the 403, 411 and 413 above) get the same headers copied on. A header the refusal already has is not overwritten.

An `HttpError` can add its own headers (`WWW-Authenticate`, `Retry-After`). They are applied on top of the security headers. See [Error Handling](Error-Handling).

## Helper functions

The same building blocks are exported from `@elyest/core` for use in your own Elysia hooks.

| Function | Description |
| --- | --- |
| `securityHeaders(options?)` | The header map for a `SecurityHeadersOptions`, with lower-case names. |
| `corsHeaders(options, request)` | CORS headers for this request. Always includes `vary: Origin`; adds the allow headers only for an allowed origin. |
| `corsPreflight(options, request, baseHeaders)` | The 204 `Response` for a preflight, or `undefined` when the request is not one. `baseHeaders` are put on it. |
| `withHeaders(response, headers)` | Copies headers onto a `Response`, skipping those it already has. |

```ts
import { corsHeaders, securityHeaders, withHeaders } from '@elyest/core';

const cors = { origins: ['https://app.example.com'] };
const base = securityHeaders({ hsts: true });

export function decorate(request: Request, response: Response): Response {
  return withHeaders(response, { ...base, ...corsHeaders(cors, request) });
}
```

## Errors and boot checks

| Situation | Result |
| --- | --- |
| `@UploadLimit` on a route while `bodyLimit` is `false` | `createApp` throws a `BootError` at boot. |
| `@UploadLimit` with a value that is not a positive whole number | The decorator throws. |
| Cross-site state-changing request | 403 `ForbiddenError`, `Cross-site request rejected`. |
| Declared body over the limit | 413 `PayloadTooLargeError`. |
| Multipart upload with no `Content-Length` and no `@UploadLimit` | 411 `LengthRequiredError`. |

See also [Configuration Reference](Configuration-Reference) for every `createApp` option.
