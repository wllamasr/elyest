# Microservices

`@elyest/microservices` lets elyest services talk to each other with request/response messages and fire-and-forget events. A handler is a method with `@MessagePattern` or `@EventPattern`; a client is a `ClientProxy` you inject. Messages travel over pluggable transports (in-process memory, TCP and Redis) and every message is signed, so a listener is as safe by default as the [HTTP pipeline](Request-Pipeline): a service never processes a message it cannot authenticate. Use it when one app is split into several services that need to call each other. For work that must survive a crash and be retried, use a queue instead.

```sh
bun add @elyest/microservices
```

Two apps over TCP. Both need the same signing key (at least 32 bytes of random data; see [Security model](#security-model)).

```ts
// billing-service.ts
import { Injectable, Module, createApp } from '@elyest/core';
import { EventPattern, MessagePattern, MicroserviceModule, tcpServer, type MessageContext } from '@elyest/microservices';
import { z } from 'zod';

@Injectable()
class Invoices {
  @MessagePattern('invoice.total', { schema: z.object({ items: z.array(z.number()) }) })
  total(data: { items: number[] }, context: MessageContext) {
    return data.items.reduce((sum, price) => sum + price, 0);
  }

  @EventPattern('order.shipped')
  onShipped(data: { orderId: string }) {
    console.log(`order ${data.orderId} shipped`);
  }
}

@Module({ providers: [Invoices] })
class BillingModule {}

const signingKey = process.env.SERVICE_SIGNING_KEY!;
await createApp({
  modules: [BillingModule, MicroserviceModule.forRoot({ transport: tcpServer({ port: 4001, signingKey }) })],
});
```

```ts
// shop.ts
import { Injectable, Module, createApp } from '@elyest/core';
import { ClientProxy, ClientsModule, InjectClient, tcpClient } from '@elyest/microservices';

@Injectable()
class Checkout {
  constructor(@InjectClient('billing') private readonly billing: ClientProxy) {}

  async total(items: number[]) {
    return this.billing.send<number>('invoice.total', { items });
  }

  async shipped(orderId: string) {
    await this.billing.emit('order.shipped', { orderId });
  }
}

const signingKey = process.env.SERVICE_SIGNING_KEY!;

@Module({
  imports: [ClientsModule.register({ name: 'billing', transport: tcpClient({ port: 4001, signingKey }) })],
  providers: [Checkout],
})
class ShopModule {}

await createApp({ modules: [ShopModule] });
```

## Handlers and patterns

`@MessagePattern(pattern, { schema? })` handles requests: the return value is the response. `@EventPattern(pattern, { schema? })` handles events: nothing is sent back. Both go on methods of providers and of controllers, and one method can carry several of them.

A handler is called as `(data, context)`. `context` is a `MessageContext`: `pattern`, `transport` (`'tcp'`, `'redis'`, `'memory'`), `kind` (`'request'` or `'event'`), `id` and `timestamp` (when the sender created the message).

- A pattern is a string. It cannot be empty, longer than 256 characters, contain `*` or contain control characters: `@MessagePattern('a.*')` throws a `TypeError`. There are no wildcards.
- A request has exactly one handler. Two `@MessagePattern` handlers for one pattern stop the app at boot with a `BootError` that names both. Use an event when several services or handlers should react.
- An event can have several handlers, in one app or in several. Each runs; one that throws is logged and does not stop the others.
- A message pattern and an event pattern may share a name: they are separate.
- With `schema` (anything with a zod-style `safeParse`), the payload is validated before the handler, and the handler receives the parsed value. An invalid request is answered with `VALIDATION_FAILED` and `details.issues`, a list of `{ path, message }`. The values you sent never appear in it. An invalid event is dropped and logged.

```ts
@Controller('/billing')
class BillingController {
  @MessagePattern('invoice.get')
  get(data: { id: string }) {
    return { id: data.id, paid: false };
  }
}
```

Handlers cannot be cancelled: when a caller times out, its handler still runs to the end.

## Clients

`ClientsModule.register(...clients)` registers one `ClientProxy` per `{ name, transport }` entry (plus optional `logger` and `timeout`) and exports it to the importing module. Inject it with `@InjectClient(name)`. `ClientsModule.registerAsync(...)` builds the options with a factory, for example from [`ConfigService`](Config). `getClientToken(name)` is the injection token behind `@InjectClient`.

A `ClientProxy` has:

- `send<T>(pattern, data, { timeout? })` sends a request and resolves with the handler's result. The default timeout is 5 seconds.
- `emit(pattern, data)` sends an event and resolves when the transport has taken it. It does not wait for handlers and gives no delivery receipt.
- `close()` rejects the requests still waiting with `CLOSED` and releases the connection. The app calls it at shutdown.

Clients connect lazily, on the first message. The app boots even when the other service is down, and the first call fails fast with `DISCONNECTED` if it cannot connect. Boot checks (the signing key, the options) still run when the app starts.

```ts
try {
  await billing.send('invoice.total', { items: [1, 2] }, { timeout: 1000 });
} catch (error) {
  if (error instanceof RpcError && error.code === 'TIMEOUT') {
    // the service is slow or down
  }
}
```

`send` rejects with an `RpcError`. The code is one of the codes in [Errors and boot checks](#errors-and-boot-checks) or whatever the handler threw.

## Transports

You pass a transport to `MicroserviceModule.forRoot` (a server transport) or to `ClientsModule.register` (a client transport). Every transport only moves opaque frames. The library signs, verifies, validates and maps errors, so a transport cannot skip a check.

| Transport | Requests | Events | Delivery |
| --- | --- | --- | --- |
| `memoryTransport()` | In-process call to the one server | In-process call to the one server | Exactly once while the server runs. Still serialized and signed. |
| `tcpServer` / `tcpClient` | One connection per client, answered on it | Sent on the connection | At most once. A lost connection loses what was in flight. |
| `redisServer` / `redisClient` | A list per pattern; each request is taken by exactly one instance, however many replicas run | Published on a channel per pattern; every instance receives it | At most once. A request taken by an instance that then crashes is lost. |

### Memory

`memoryTransport(options?)` returns `{ server(), client() }`. Use it in tests and when several services share a process. Messages still go through serialization and signing. The key is random per pair unless you pass `signingKey`. `replayWindowMs` and `maxNonces` are accepted too.

```ts
const memory = memoryTransport();
MicroserviceModule.forRoot({ transport: memory.server() });
ClientsModule.register({ name: 'billing', transport: memory.client() });
```

### TCP

`tcpServer({ host, port, signingKey, maxFrameBytes, tls, maxConnections, handshakeTimeoutMs, idleTimeoutMs })` and `tcpClient({ host, port, signingKey, tls, ... })`. A frame is a 4-byte big-endian length followed by the message. Use `port: 0` to pick a free port; read it from `server.port` or `server.address()` once the app is up.

- A declared length above `maxFrameBytes` (default 1 MiB) closes the connection before any of the body is read, and logs a warning.
- The server listens on `127.0.0.1` by default. Another `host` without `tls` works but logs a warning at boot, because the messages are signed, not encrypted: anyone on the network could read them.
- A connection that does not send one valid signed frame within `handshakeTimeoutMs` (10 s) is terminated, and so is one that neither sends nor receives anything for `idleTimeoutMs` (5 min). Connections beyond `maxConnections` are terminated at once. A silent peer can therefore not hold a slot for ever. A request that runs longer than `idleTimeoutMs` on an otherwise silent connection loses it: raise the option for slow handlers. Clients reconnect on their next message.
- If a peer does not read its answers and the output buffer overflows, the connection is terminated, so waiting requests on the client fail with `DISCONNECTED`.
- The client reconnects after a lost connection, waiting `reconnectDelayMs` (doubling up to `maxReconnectDelayMs`) between attempts. Requests waiting when the connection drops are rejected with `DISCONNECTED`.

### Redis

`redisServer({ client, prefix, signingKey, maxMessageBytes })` and `redisClient({ ... })` use Bun's `RedisClient`. `client` is a URL, a `RedisClient`, or a function that returns either.

- Requests are pushed on a list per pattern and taken with a blocking pop on a dedicated connection, so exactly one instance handles each. Responses come back on a channel owned by the requesting client. Events use pub/sub, so every instance gets them.
- A subscribed or blocked connection cannot run other commands, so the transport opens its own with `duplicate()` and closes every one of them. A URL you pass is opened and closed by the transport. A `RedisClient` you pass stays open: it is yours. Pass a plain connection.
- Every key and channel starts with `prefix` (`<prefix>:req:`, `<prefix>:evt:`, `<prefix>:reply:`, `<prefix>:nonce:`). Nothing else is touched.
- Redis traffic is not encrypted unless the connection is (`rediss://` or the TLS options of `RedisClient`). The signature proves who sent a message, not that nobody can read it.
- The server connects before it subscribes or waits for requests: when Redis does not answer within `connectTimeoutMs` the boot fails with a `BootError`, whatever kinds of handlers you have. A client that cannot connect rejects with `DISCONNECTED`; both release what they opened, so the process can exit.
- A pub/sub connection that is killed or lost is detected and logged, and the subscription is restored on a fresh connection, retrying with a wait that doubles from 100 ms up to 5 s until the transport closes. Events published while it is down are lost. A client whose reply subscription is lost rejects its waiting requests with `DISCONNECTED`.
- Requests are claimed with `SET NX` on the nonce, shared by all replicas, so a replayed request is refused even by an instance that never saw the original. A queued request nobody takes expires after `requestTtlMs`.
- `maxMessageBytes` is checked before anything is parsed.

## Security model

A message listener is a second way into your service that skips the HTTP access checks. So authenticity is mandatory and nothing is optional.

- **Signing key.** `signingKey` is required on every transport. It must be a strong random secret of at least 32 bytes, shared by the services. A weak, blank or placeholder key stops the app at boot with a `BootError` (see `signingKeyProblem` in [Security Helpers](Security-Helpers)); the error never contains the key. To rotate, pass `{ current, previous: [...] }`: messages are signed with `current` and verified with any. Deploy the new key as `previous` first on every service, then promote it.
- **Signed envelopes.** Every message is `{ v: 1, kind, id, pattern, data | error, ts, nonce }` signed with HMAC-SHA256 over the exact bytes that are sent. The signature is checked in constant time before the JSON is parsed. The wire format is `<signature>.<json>`.
- **Replay protection.** A message is refused when its `ts` is more than `replayWindowMs` (30 s) from the receiver's clock, or when its nonce was already seen in that window. Each nonce is kept in memory until the clock passes the message's own `ts` plus `replayWindowMs` (the same edge the time check uses), and only expired nonces are ever dropped. The cache holds at most `maxNonces` (default 10 000, an option of every transport) per process. When the cache is full of nonces that are still inside the window, new messages are refused (logged as `replay-cache-full`) instead of letting a replay through. Under extreme load you lose messages, never replay protection, so size `maxNonces` for your message rate times the window. The cache lives in one process and is empty after a restart: right after a restart, a message sniffed less than `replayWindowMs` earlier can be replayed once. Replicas do not share it either. Requests on Redis are covered across replicas and restarts by a nonce claim in Redis (`SET NX`); events on Redis and everything on TCP are not. Keep the clocks of your services in sync.
- **What happens to a bad message.** An unsigned, tampered, stale or replayed message is dropped: the handler never runs, nothing is answered, and the connection stays open. The sender sees a `TIMEOUT`. The drop is logged as a warning (at most one line per second, never with the payload).
- **Why loopback by default.** TCP signing proves who sent a message but does not hide it. `127.0.0.1` keeps the service off the network until you decide otherwise. For other hosts, use `tls` (and `requestCert` in the TLS options for mutual TLS). TLS adds privacy; it does not replace the signature.
- **Limits.** `maxFrameBytes` (TCP), `maxMessageBytes` (Redis), `maxConnections`, `handshakeTimeoutMs` and `idleTimeoutMs` (TCP) and `maxConcurrentHandlers` (answers `BUSY`) bound what a peer can make the service do.
- **What errors cross the wire.** Only `RpcError`. `new RpcError(message, { code?, details? })` sends its message, code and details to the caller. Any other error becomes `{ code: 'INTERNAL', message: 'Internal error' }` and its details are logged on the server only. The same fixed answer replaces a response that cannot be serialized (a `BigInt` result, an `RpcError` whose `details` has a cycle); that failure is logged too.

The signing key lets a service speak for every other service that shares it. The signature does not name a destination service: services that share a key can each accept a frame that was meant for another one, once, within the replay window. Use one key per pair of services (or per trust domain) and keep it in your secret store, not in source control.

The signature gives authenticity, not confidentiality. TCP without `tls` and Redis without `rediss://` (or TLS options) send messages in clear text: anyone who can sniff the network can read them.

## Timeouts, failures and shutdown

- `send` rejects with `TIMEOUT` when no response arrives in time. A late response is ignored.
- A lost connection rejects waiting requests with `DISCONNECTED`. A closed client rejects them with `CLOSED`. Nothing waits forever.
- When the server is shutting down, requests that still reach it are answered with `UNAVAILABLE`.

The server shuts down in this order: `onModuleDestroy` stops accepting (the TCP listener closes, the Redis connections that receive close); `beforeApplicationShutdown` waits for running handlers, up to `shutdownTimeoutMs` (default 10 s), so their responses are delivered; `onApplicationShutdown` closes the sockets and connections. After a failed boot the same hooks run, so the port is free again.

## Writing a transport

A transport is an object that implements `ServerTransport` or `ClientTransport`. It moves frames (strings) and leaves verification to the library.

```ts
import type { ClientTransport, ServerHost, ServerTransport } from '@elyest/microservices';

export function myServer(signingKey: string): ServerTransport {
  return {
    name: 'mine',
    signingKey,
    async listen(host: ServerHost) {
      // host.patterns lists what this service handles.
      // For every frame you receive: host.onFrame(frame, async (response) => { /* send the response frame back */ })
      // Events have no reply: host.onFrame(frame)
    },
    async stop() {}, // stop accepting; keep the means to answer running requests
    async close() {}, // release everything; must be safe to call twice, and when listen never ran
  };
}

export function myClient(signingKey: string): ClientTransport {
  return {
    name: 'mine',
    signingKey,
    start(host) {
      // keep host; call host.onFrame(responseFrame) and host.onDisconnect() when they happen. Do not connect here.
    },
    async send(frame, meta) {
      // deliver the frame; reject with an RpcError whose code is DISCONNECTED when you cannot
    },
    async close() {},
  };
}
```

`createEnvelopeCodec({ signingKey, replayWindowMs?, maxNonces?, now? })` is the codec the library uses: `encode` signs, `decode` verifies and throws an `EnvelopeError` whose `reason` is `'malformed'`, `'signature'`, `'expired'`, `'replayed'` or `'replay-cache-full'`. Use it in tests to craft frames, for example to prove that a tampered message is dropped. A server transport may also define `claimRequest(request)` to refuse a verified request before it runs (Redis uses it).

## Options

`MicroserviceModule.forRoot(options)` (global) and `forRootAsync({ imports, inject, useFactory })`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `transport` | `ServerTransport` | required | `tcpServer`, `redisServer`, `memoryTransport().server()` or your own. |
| `logger` | `{ error, warn }` | console | Where failures and dropped messages are logged. |
| `maxConcurrentHandlers` | `number` | `100` | Requests beyond it are answered `BUSY`; events beyond it are dropped. |
| `shutdownTimeoutMs` | `number` | `10000` | How long shutdown waits for running handlers. |

`ClientsModule.register(...clients)` entries and `registerAsync({ name, imports, inject, useFactory })`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | The name for `@InjectClient(name)`. Unique per `register` call. |
| `transport` | `ClientTransport` | required | `tcpClient`, `redisClient`, `memoryTransport().client()` or your own. |
| `logger` | `{ error, warn }` | console | Where dropped messages are logged. |
| `timeout` | `number` | `5000` | Default timeout of `send`, in milliseconds. |

`tcpServer(options)`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `host` | `string` | `'127.0.0.1'` | Address to listen on. Non-loopback without `tls` logs a warning. |
| `port` | `number` | required | Port; `0` picks a free one. |
| `signingKey` | `SigningKey` | required | Shared key, or `{ current, previous }`. |
| `maxFrameBytes` | `number` | `1048576` | Larger declared frames close the connection. |
| `tls` | `Bun.TLSOptions` | none | Encrypts the connection. |
| `replayWindowMs` | `number` | `30000` | Accepted clock skew; a nonce is kept until its `ts` plus this window. |
| `maxNonces` | `number` | `10000` | Nonces remembered; when full, new messages are refused until old nonces expire. |
| `maxConnections` | `number` | `256` | More simultaneous connections are terminated at once. |
| `handshakeTimeoutMs` | `number` | `10000` | A connection with no valid signed frame by then is terminated. |
| `idleTimeoutMs` | `number` | `300000` | A connection with no traffic for this long is terminated. |

`tcpClient(options)`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `host` | `string` | `'127.0.0.1'` | Host of the service. |
| `port` | `number` | required | Port of the service. |
| `signingKey` | `SigningKey` | required | Shared key, or `{ current, previous }`. |
| `tls` | `boolean \| Bun.TLSOptions` | none | Encrypts the connection and verifies the certificate. |
| `maxFrameBytes` | `number` | `1048576` | Largest frame accepted from the server. |
| `connectTimeoutMs` | `number` | `5000` | How long a connection attempt may take. |
| `reconnectDelayMs` | `number` | `100` | First wait before reconnecting; doubles on each failure. |
| `maxReconnectDelayMs` | `number` | `5000` | Longest wait between attempts. |
| `replayWindowMs` | `number` | `30000` | Accepted clock skew; a nonce is kept until its `ts` plus this window. |
| `maxNonces` | `number` | `10000` | Nonces remembered; when full, new messages are refused until old nonces expire. |

`redisServer(options)` and `redisClient(options)`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `client` | `RedisClient \| string \| () => RedisClient \| string` | required | The connection or its URL. |
| `prefix` | `string` | required | Start of every key and channel. |
| `signingKey` | `SigningKey` | required | Shared key, or `{ current, previous }`. |
| `maxMessageBytes` | `number` | `1048576` | Larger messages are dropped before parsing. |
| `replayWindowMs` | `number` | `30000` | Accepted clock skew; a nonce is kept until its `ts` plus this window. |
| `maxNonces` | `number` | `10000` | Nonces remembered; when full, new messages are refused until old nonces expire. |
| `connectTimeoutMs` | `number` | `5000` | Server only: how long starting may take before the boot fails with a `BootError`. |
| `requestTtlMs` | `number` | `60000` | Client only: how long an untaken request stays queued. |
| `commandTimeoutMs` | `number` | `5000` | Client only: how long a Redis command may take before `DISCONNECTED`. |

## Errors and boot checks

`createApp` rejects with a `BootError` when:

- a `signingKey` is missing, weak, blank or a known placeholder (also inside `previous`);
- two handlers use the same `@MessagePattern`;
- a transport cannot start (the TCP port is in use, Redis does not answer within `connectTimeoutMs`).

A `TypeError` is thrown when a module is declared with impossible options (no transport, `maxConcurrentHandlers: 0`, an empty client name, two clients with one name) and when a pattern is invalid.

Error codes a caller can see in `RpcError.code`:

| Code | Meaning |
| --- | --- |
| `VALIDATION_FAILED` | The payload did not match the handler's schema. `details.issues` has paths and messages. |
| `NOT_FOUND` | No handler for the pattern. |
| `INTERNAL` | The handler failed with an error that is not an `RpcError`. |
| `BUSY` | The service reached `maxConcurrentHandlers`. |
| `UNAVAILABLE` | The service is shutting down. |
| `TIMEOUT` | No response in time (also what the sender sees for a message that was dropped). |
| `DISCONNECTED` | The connection was lost or could not be made. |
| `CLOSED` | The client was closed. |
| `MESSAGE_TOO_LARGE` | The Redis client refused to send a message larger than `maxMessageBytes`. |
| `RPC_ERROR` | Default code of an `RpcError` created without a code. |
