# Safe Fetch

`safeFetch` is the HTTP client to use when the URL comes from a user: a webhook endpoint, an avatar URL, an import link. A plain `fetch` can be pointed at your internal network (SSRF). `safeFetch` only talks to the public internet, and it refuses anything else with a `SafeFetchError`. It lives in `@elyest/core/net`.

```ts
import { safeFetch, SafeFetchError } from '@elyest/core/net';

try {
  const response = await safeFetch('https://hooks.example.com/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  console.log(response.status, new TextDecoder().decode(response.body));
} catch (error) {
  if (error instanceof SafeFetchError) console.warn(error.code, error.reason);
  else throw error;
}
```

## What it enforces

- Only `https:` URLs. No credentials in the URL (send them in a header).
- No whitespace, control characters or backslashes in the URL, and a length of at most 2048 characters.
- Internal host names are refused: `localhost`, names ending in `.local`, `.internal`, `.lan`, `.home.arpa`, `.intranet`, `.corp`, `.localdomain`, and names without a dot.
- Ports are limited to 443 or 1024 to 65535, minus a deny list of database and infrastructure ports (Docker, etcd, MySQL, PostgreSQL, CouchDB, Redis, Consul, Elasticsearch, Memcached, MongoDB).
- The name is resolved first and every answer must be a public address. The connection then opens to that exact address, so a second DNS lookup cannot redirect it (no DNS rebinding). TLS still checks the certificate against the URL's name.
- Redirects are never followed. A 3xx is returned as an answer.
- The request has a time limit and the response a size limit.
- Request headers must be plain tokens with visible ASCII values, and headers that change message framing (`Host`, `Content-Length`, `Connection`, `Transfer-Encoding`, `Upgrade`, `Expect`, and a few more) are refused.

## `safeFetch(rawUrl, options?)`

Returns `Promise<SafeFetchResponse>`. Any HTTP status, errors included, is a normal answer. It throws `SafeFetchError` only when the request was refused or could not complete.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `method` | `'GET' \| 'HEAD' \| 'POST' \| 'PUT' \| 'PATCH' \| 'DELETE'` | `'GET'` | HTTP method. |
| `headers` | `Record<string, string>` | `{}` | Request headers. |
| `body` | `string \| Uint8Array` | none | Request body. A string is sent as UTF-8. |
| `timeoutMs` | `number` | `10000` | Covers lookup, handshake and answer. Values are clamped to 1 to 30000. |
| `maxResponseBytes` | `number` | `262144` (256 KiB) | Response body cap. Values are clamped to 1 to 1048576 (1 MiB). |
| `allowInsecureLocal` | `boolean` | `false` | Allow plain `http:` and loopback addresses (see below). |
| `resolver` | `Resolver` | `systemResolver` | Replaces DNS. For tests. |
| `transport` | `Transport` | `pinnedTransport` | Replaces the connection. For tests. |

`SafeFetchResponse`:

| Field | Type | Description |
| --- | --- | --- |
| `status` | `number` | HTTP status. |
| `headers` | `Record<string, string>` | Lower-case names. Repeated headers are joined with `, `. |
| `body` | `Uint8Array` | The body, at most `maxResponseBytes` long. |
| `truncated` | `boolean` | True when the body was longer than the cap and was cut. |
| `address` | `string` | The IP address the socket opened to. |
| `durationMs` | `number` | Time spent in the transport. |

The transport speaks HTTP/1.1 and sends `Connection: close`.

## Limit constants

| Constant | Value |
| --- | --- |
| `SAFE_FETCH_DEFAULT_TIMEOUT_MS` | `10_000` |
| `SAFE_FETCH_MAX_TIMEOUT_MS` | `30_000` |
| `SAFE_FETCH_DEFAULT_MAX_RESPONSE_BYTES` | `256 * 1024` |
| `SAFE_FETCH_MAX_RESPONSE_BYTES` | `1024 * 1024` |
| `SAFE_URL_MAX_LENGTH` | `2048` |

## Local development

`allowInsecureLocal: true` lets `safeFetch` call `http://localhost:3000` or `https://127.0.0.1` while you develop or test. It allows plain `http:`, `localhost` and `*.localhost` names, loopback addresses (`127.0.0.0/8`, `::1`) and any port. Private ranges such as `10.0.0.0/8` stay refused.

The option is honoured exactly as given. Do not derive it from user input, and do not turn it on in production:

```ts
await safeFetch(url, { allowInsecureLocal: process.env.NODE_ENV !== 'production' });
```

## Checking a URL without calling it

`checkSafeUrl(raw, policy?)` parses and judges a URL, with no network access. It returns the normalised `URL` or throws `SafeFetchError`. Use it to reject a bad URL when the user saves it, then call `safeFetch` when you use it (DNS can change between the two, so `safeFetch` always checks again).

```ts
import { checkSafeUrl } from '@elyest/core/net';

const url = checkSafeUrl(input.endpoint); // throws SafeFetchError on a bad URL
```

`policy` is `SafeUrlPolicy`: `{ allowInsecureLocal?: boolean }`.

## Lower-level pieces

| Export | Description |
| --- | --- |
| `resolvePinnedAddress(url, options?)` | Returns the one `ResolvedAddress` (`{ address, family }`) the connection should open to: the URL's literal address, or the first DNS answer, after checking that every answer is public. Throws `ADDRESS_NOT_ALLOWED` or `DNS_FAILED`. Options: `allowInsecureLocal`, `resolver`. |
| `systemResolver` | The default `Resolver`: `getaddrinfo`, all answers, in the system's order. |
| `pinnedTransport` | The default `Transport`: one HTTP/1.1 request to the given address over TCP or TLS, under the deadline and size cap. |

A `Resolver` is `(hostname: string) => Promise<ResolvedAddress[]>`. A `Transport` is `(request: PinnedRequest) => Promise<SafeFetchResponse>`. Replace them in tests so no network is used:

```ts
import { safeFetch, type Resolver, type Transport } from '@elyest/core/net';

const resolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];
const transport: Transport = async () => ({
  status: 200,
  headers: {},
  body: new TextEncoder().encode('ok'),
  truncated: false,
  address: '93.184.216.34',
  durationMs: 1,
});

const response = await safeFetch('https://example.com/hook', { resolver, transport });
```

The `resolver` still goes through the address check, so a fake resolver that answers `10.0.0.5` is refused with `ADDRESS_NOT_ALLOWED`.

## Address helpers

These strict helpers are the same ones `safeFetch` uses. They accept only canonical text: no leading zeros, no octal or hex IPv4 forms, no IPv6 zone ids.

| Function | Description |
| --- | --- |
| `parseIPv4(text)` | The four bytes of a dotted-decimal address, or `null`. |
| `parseIPv6(text)` | The sixteen bytes of an IPv6 address (an embedded IPv4 tail is allowed), or `null`. A zone id such as `%eth0` is refused. |
| `addressFamily(ip)` | `4`, `6`, or `0` for text that is not an address. |
| `addressBlockReason(ip)` | Why the address may not be called, or `null` for a public unicast address. |
| `isLoopbackAddress(ip)` | True for `127.0.0.0/8`, `::1` and `::ffff:127.x.y.z`. |

```ts
import { addressBlockReason, addressFamily, isLoopbackAddress, parseIPv4, parseIPv6 } from '@elyest/core/net';

parseIPv4('192.168.1.10'); // [192, 168, 1, 10]
parseIPv4('010.0.0.1'); // null
parseIPv6('::1'); // 16 bytes
addressFamily('2001:db8::1'); // 6
addressBlockReason('10.0.0.5'); // 'private'
addressBlockReason('8.8.8.8'); // null
addressBlockReason('not-an-ip'); // 'invalid'
isLoopbackAddress('127.0.0.1'); // true
```

`addressBlockReason` returns one of these strings.

- IPv4: `this_network`, `private`, `carrier_grade_nat`, `loopback`, `link_local`, `protocol_assignments`, `documentation`, `relay`, `benchmarking`, `multicast`, `reserved`.
- IPv6: `unspecified`, `loopback`, `ipv4_compatible`, `ipv4_mapped`, `nat64`, `discard`, `teredo`, `documentation`, `6to4`, `unique_local`, `link_local`, `site_local`, `multicast`, `reserved`.
- Anything that is not an address: `invalid`.

IPv6 addresses that carry an IPv4 address inside (mapped, compatible, NAT64, 6to4, Teredo) are always refused, so they cannot be used to reach a private IPv4 address.

## Errors and boot checks

`SafeFetchError` extends `Error`. It has `code` (a `SafeFetchErrorCode`), `message`, and an optional `reason` (the block reason, or a system error code).
| Code | Meaning |
| --- | --- |
| `URL_INVALID` | Empty, too long, unparsable, has control characters, whitespace or a backslash, or has no host. |
| `URL_SCHEME_NOT_ALLOWED` | The scheme is not `https:`. |
| `URL_CREDENTIALS` | The URL contains a user name or password. |
| `URL_PORT_NOT_ALLOWED` | The port is on the deny list or below 1024 (other than 443). |
| `HOST_NOT_ALLOWED` | The host is an internal name. |
| `ADDRESS_NOT_ALLOWED` | The address, or something the name resolves to, is not public. `reason` has the `addressBlockReason`. |
| `HEADER_NOT_ALLOWED` | A request header name or value is not allowed, or is set by the transport. |
| `DNS_FAILED` | The name did not resolve, or has no address. |
| `CONNECT_FAILED` | The TCP connection failed. |
| `TLS_FAILED` | The handshake or certificate check failed. |
| `TIMEOUT` | No answer within `timeoutMs`. |
| `BAD_RESPONSE` | The answer is not HTTP/1.1, the headers are too large, or the connection closed before an answer. |

Show the user a generic message ("that URL cannot be used") and keep `code` and `reason` for your logs. Pass the error through `HttpError` classes if you want an answer to the caller (see [Error Handling](Error-Handling)).

`safeFetch` never throws at boot. A URL refusal is always a `SafeFetchError` at call time.
