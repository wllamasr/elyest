import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { RedisClient } from 'bun';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { FrameReader, FrameWriter } from '../src/frames';
import { BootError, Controller, Injectable, Module, createApp, getApplicationContext } from '@elyest/core';
import {
  ClientProxy,
  ClientsModule,
  EnvelopeError,
  EventPattern,
  MessagePattern,
  MicroserviceModule,
  RpcError,
  createEnvelopeCodec,
  getClientToken,
  memoryTransport,
  redisClient,
  redisServer,
  tcpClient,
  tcpServer,
  type ClientTransport,
  type SendOptions,
  type MessageContext,
  type ServerTransport,
} from '../src';

const KEY = 'correct-horse-battery-staple-0123456789';
const OTHER_KEY = 'a-completely-different-signing-key-98765';
const logger = () => ({ error: mock((..._args: unknown[]) => {}), warn: mock((..._args: unknown[]) => {}) });

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

/** Shared state of the handlers of the services under test. */
const state = {
  calls: new Map<string, number>(),
  events: [] as unknown[],
  contexts: [] as MessageContext[],
  gate: deferred(),
  started: deferred(),
};
const bump = (name: string) => state.calls.set(name, (state.calls.get(name) ?? 0) + 1);
const calls = (name: string) => state.calls.get(name) ?? 0;

@Injectable()
class Service {
  @MessagePattern('math.add', { schema: z.object({ a: z.number(), b: z.number() }) })
  add(data: { a: number; b: number }, context: MessageContext) {
    bump('add');
    state.contexts.push(context);
    return data.a + data.b;
  }

  @MessagePattern('echo')
  echo(data: unknown) {
    bump('echo');
    return data;
  }

  @MessagePattern('rpc.fail')
  rpcFail() {
    throw new RpcError('Out of stock', { code: 'OUT_OF_STOCK', details: { sku: 'A1' } });
  }

  @MessagePattern('rpc.bad.details')
  badDetails() {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    throw new RpcError('Bad details', { code: 'BAD', details: cyclic });
  }

  @MessagePattern('rpc.bigint.details')
  bigintDetails() {
    throw new RpcError('Bad details', { code: 'BAD', details: { n: 1n } });
  }

  @MessagePattern('boom')
  boom() {
    throw new Error('connection string postgres://user:hunter2@db');
  }

  @MessagePattern('big.int')
  bigInt() {
    return { n: 10n };
  }

  @MessagePattern('slow')
  async slow() {
    bump('slow');
    state.started.resolve();
    await state.gate.promise;
    return 'done';
  }

  @MessagePattern('validated', { schema: z.object({ secret: z.string().max(3) }) })
  validated() {
    bump('validated');
    return 'ok';
  }

  @EventPattern('thing.happened')
  onThing(data: unknown) {
    bump('thing');
    state.events.push(data);
  }

  @EventPattern('thing.happened')
  onThingAgain() {
    bump('thing-again');
  }

  @EventPattern('thing.fails')
  onFailingEvent() {
    throw new Error('listener broke');
  }
}

@Module({ providers: [Service] })
class ServiceModule {}

const apps: Array<{ close(): Promise<void> }> = [];
const closeApp = (app: unknown) => getApplicationContext(app as any).close();

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  state.calls.clear();
  state.events.length = 0;
  state.contexts.length = 0;
  state.gate = deferred();
  state.started = deferred();
});

/** Boots a service app and returns a handle that closes it. */
async function startServer(transport: ServerTransport, log = logger(), extra: { modules?: any[]; maxConcurrentHandlers?: number; shutdownTimeoutMs?: number } = {}) {
  const app = await createApp({
    logger: log,
    modules: [
      ServiceModule,
      MicroserviceModule.forRoot({ transport, logger: log, maxConcurrentHandlers: extra.maxConcurrentHandlers, shutdownTimeoutMs: extra.shutdownTimeoutMs }),
      ...(extra.modules ?? []),
    ],
  });
  const handle = { app, log, close: () => closeApp(app) };
  apps.push(handle);
  return handle;
}

/** The proxy with an untyped `send`, so tests can inspect rejections without casts. */
type Loose = Omit<ClientProxy, 'send'> & { send(pattern: string, data?: unknown, options?: SendOptions): Promise<any> };

/** Boots an app with one client called `svc` and returns its proxy. */
async function startClient(transport: ClientTransport, timeout?: number, log = logger()) {
  const app = await createApp({ logger: log, modules: [ClientsModule.register({ name: 'svc', transport, logger: log, timeout })] });
  const proxy = getApplicationContext(app).get(getClientToken('svc'));
  const handle = { app, log, close: () => closeApp(app), client: proxy as Loose };
  apps.push(handle);
  return handle;
}

type Kind = 'memory' | 'tcp';
async function pair(kind: Kind, options: { timeout?: number; maxConcurrentHandlers?: number; shutdownTimeoutMs?: number } = {}) {
  if (kind === 'memory') {
    const memory = memoryTransport();
    const server = await startServer(memory.server(), logger(), options);
    const client = await startClient(memory.client(), options.timeout);
    return { server, client, port: 0 };
  }
  const transport = tcpServer({ port: 0, signingKey: KEY });
  const server = await startServer(transport, logger(), options);
  const client = await startClient(tcpClient({ port: transport.port!, signingKey: KEY }), options.timeout);
  return { server, client, port: transport.port! };
}

const eventually = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(5);
  expect(check()).toBe(true);
};

/** Opens a raw TCP connection, writes the frames and returns what the server sent back after `settleMs`. */
async function rawExchange(port: number, frames: string[], settleMs = 40): Promise<{ frames: string[]; closed: boolean }> {
  const received: Buffer[] = [];
  let closed = false;
  const socket = await Bun.connect({
    hostname: '127.0.0.1',
    port,
    socket: {
      data(_s, chunk) {
        received.push(Buffer.from(chunk));
      },
      close() {
        closed = true;
      },
      error() {},
    },
  });
  for (const frame of frames) {
    const body = Buffer.from(frame);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    socket.write(Buffer.concat([header, body]));
  }
  await Bun.sleep(settleMs);
  const closedByServer = closed;
  socket.end();
  const all = Buffer.concat(received);
  const out: string[] = [];
  for (let at = 0; at + 4 <= all.length; ) {
    const length = all.readUInt32BE(at);
    out.push(all.subarray(at + 4, at + 4 + length).toString());
    at += 4 + length;
  }
  return { frames: out, closed: closedByServer };
}

describe.each(['memory', 'tcp'] as Kind[])('request/response and events over %s', (kind) => {
  it('answers requests with the handler result and passes a context', async () => {
    const { client } = await pair(kind);
    expect(await client.client.send('math.add', { a: 2, b: 3 })).toBe(5);
    expect(state.contexts[0]).toMatchObject({ pattern: 'math.add', transport: kind, kind: 'request' });
    expect(typeof state.contexts[0]!.id).toBe('string');
  });

  it('delivers events to every handler of the pattern and survives a failing one', async () => {
    const { client, server } = await pair(kind);
    await client.client.emit('thing.happened', { n: 1 });
    await client.client.emit('thing.fails', {});
    await eventually(() => calls('thing') === 1 && calls('thing-again') === 1);
    expect(state.events).toEqual([{ n: 1 }]);
    await eventually(() => server.log.error.mock.calls.length > 0);
  });

  it('replies VALIDATION_FAILED with paths and messages but never the values', async () => {
    const { client } = await pair(kind);
    const sentinel = 'SENTINEL-VALUE-1234567890';
    const error = await client.client.send('validated', { secret: sentinel }).catch((e: any) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details.issues[0].path).toEqual(['secret']);
    expect(JSON.stringify([error.message, error.details])).not.toContain(sentinel);
    expect(calls('validated')).toBe(0);
    const bad = await client.client.send('math.add', { a: 'x' }).catch((e: any) => e);
    expect(bad.code).toBe('VALIDATION_FAILED');
  });

  it('passes RpcError code, message and details', async () => {
    const { client } = await pair(kind);
    const error = await client.client.send('rpc.fail', null).catch((e: any) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect({ code: error.code, message: error.message, details: error.details }).toEqual({
      code: 'OUT_OF_STOCK',
      message: 'Out of stock',
      details: { sku: 'A1' },
    });
  });

  it('turns any other error into INTERNAL and logs it on the server only', async () => {
    const { client, server } = await pair(kind);
    const error = await client.client.send('boom', null).catch((e: any) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.code).toBe('INTERNAL');
    expect(error.message).toBe('Internal error');
    expect(JSON.stringify(error)).not.toContain('hunter2');
    expect(server.log.error).toHaveBeenCalled();
    const unserializable = await client.client.send('big.int', null).catch((e: any) => e);
    expect(unserializable.code).toBe('INTERNAL');
  });

  it('answers INTERNAL, and logs, when an RpcError carries details that cannot be serialized', async () => {
    const { client, server } = await pair(kind);
    for (const pattern of ['rpc.bad.details', 'rpc.bigint.details']) {
      const error = await client.client.send(pattern, null, { timeout: 1000 }).catch((e: any) => e);
      expect(error).toBeInstanceOf(RpcError);
      expect({ code: error.code, message: error.message }).toEqual({ code: 'INTERNAL', message: 'Internal error' });
    }
    expect(server.log.error).toHaveBeenCalled();
  });

  it('answers NOT_FOUND for an unknown pattern', async () => {
    const { client } = await pair(kind);
    expect((await client.client.send('nobody.home', 1).catch((e: any) => e)).code).toBe('NOT_FOUND');
  });

  it('rejects with TIMEOUT when the handler is too slow', async () => {
    const { client } = await pair(kind);
    const started = Date.now();
    const error = await client.client.send('slow', null, { timeout: 30 }).catch((e: any) => e);
    expect(error.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(1000);
    state.gate.resolve();
  });

  it('answers BUSY beyond maxConcurrentHandlers', async () => {
    const { client } = await pair(kind, { maxConcurrentHandlers: 1 });
    const first = client.client.send('slow', null);
    await state.started.promise;
    const second = await client.client.send('echo', 1).catch((e: any) => e);
    expect(second.code).toBe('BUSY');
    state.gate.resolve();
    expect(await first).toBe('done');
  });

  it('rejects CLOSED for requests still waiting when the client app closes, and for later calls', async () => {
    const { client } = await pair(kind);
    const waiting = client.client.send('slow', null, { timeout: 5000 }).catch((e: any) => e);
    await state.started.promise;
    await client.close();
    expect((await waiting).code).toBe('CLOSED');
    expect((await client.client.send('echo', 1).catch((e: any) => e)).code).toBe('CLOSED');
    state.gate.resolve();
  });

  it('waits for running handlers before closing the server, and still delivers their answer', async () => {
    const { client, server } = await pair(kind);
    const waiting = client.client.send('slow', null, { timeout: 5000 });
    await state.started.promise;
    let closed = false;
    const closing = server.close().then(() => (closed = true));
    await Bun.sleep(30);
    expect(closed).toBe(false);
    // The service no longer accepts work: on a connection that is still open it answers UNAVAILABLE
    expect((await client.client.send('echo', 1, { timeout: 500 }).catch((e: any) => e)).code).toBe(kind === 'tcp' ? 'UNAVAILABLE' : 'DISCONNECTED');
    expect(calls('echo')).toBe(0);
    state.gate.resolve();
    expect(await waiting).toBe('done');
    await closing;
    expect(closed).toBe(true);
  });

  it('gives up waiting for a stuck handler after shutdownTimeoutMs', async () => {
    const { client, server } = await pair(kind, { shutdownTimeoutMs: 30 });
    const waiting = client.client.send('slow', null, { timeout: 5000 }).catch((e: any) => e);
    await state.started.promise;
    await server.close();
    expect(server.log.warn).toHaveBeenCalled();
    expect(['DISCONNECTED', 'TIMEOUT']).toContain((await waiting).code);
    state.gate.resolve();
  });

  it('rejects invalid patterns before sending', async () => {
    const { client } = await pair(kind);
    await expect(client.client.send('', 1)).rejects.toThrow(TypeError);
    await expect(client.client.send('a.*', 1)).rejects.toThrow(TypeError);
    await expect(client.client.emit('', 1)).rejects.toThrow(TypeError);
    await expect(client.client.send('echo', 1, { timeout: 0 })).rejects.toThrow(TypeError);
  });
});

describe('handlers', () => {
  it('finds handlers on controllers too', async () => {
    @Controller('/h')
    class Ctl {
      @MessagePattern('ctl.ping')
      ping() {
        return 'pong';
      }
    }
    @Module({ controllers: [Ctl] })
    class WithController {}
    const memory = memoryTransport();
    await startServer(memory.server(), logger(), { modules: [WithController] });
    const client = await startClient(memory.client());
    expect(await client.client.send('ctl.ping', null)).toBe('pong');
  });

  it('refuses two handlers for the same message pattern at boot', async () => {
    @Injectable()
    class First {
      @MessagePattern('dup.pattern')
      a() {}
    }
    @Injectable()
    class Second {
      @MessagePattern('dup.pattern')
      b() {}
    }
    @Module({ providers: [First, Second] })
    class Dup {}
    await expect(
      createApp({ logger: logger(), modules: [Dup, MicroserviceModule.forRoot({ transport: memoryTransport().server(), logger: logger() })] }),
    ).rejects.toBeInstanceOf(BootError);
  });

  it('validates patterns when the decorator is applied', () => {
    for (const bad of ['', '   ', 'a.*', '*', 'a\nb', 'x'.repeat(300)]) {
      expect(() => MessagePattern(bad)).toThrow(TypeError);
      expect(() => EventPattern(bad)).toThrow(TypeError);
    }
    expect(() => MessagePattern('ok', { schema: {} as any })).toThrow(TypeError);
  });
});

describe('boot checks', () => {
  it('rejects a weak or missing signing key', async () => {
    for (const signingKey of ['short', 'password'.repeat(8), 'a'.repeat(40), '', undefined as unknown as string]) {
      const transport = tcpServer({ port: 0, signingKey });
      await expect(createApp({ logger: logger(), modules: [ServiceModule, MicroserviceModule.forRoot({ transport, logger: logger() })] })).rejects.toBeInstanceOf(
        BootError,
      );
      expect(transport.port).toBeUndefined();
    }
    await expect(
      createApp({ logger: logger(), modules: [ClientsModule.register({ name: 'svc', transport: tcpClient({ port: 9, signingKey: 'weak' }) })] }),
    ).rejects.toBeInstanceOf(BootError);
    await expect(
      createApp({
        logger: logger(),
        modules: [ServiceModule, MicroserviceModule.forRoot({ transport: tcpServer({ port: 0, signingKey: { current: KEY, previous: ['weak'] } }), logger: logger() })],
      }),
    ).rejects.toThrow(/previous\[0\]/);
  });

  it('never echoes the key in the error', async () => {
    const error = await createApp({
      logger: logger(),
      modules: [MicroserviceModule.forRoot({ transport: tcpServer({ port: 0, signingKey: 'weak-key-value' }), logger: logger() })],
    }).catch((e: any) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(String(error.message)).not.toContain('weak-key-value');
  });

  it('throws TypeError for impossible options when the module is declared', () => {
    expect(() => MicroserviceModule.forRoot({} as any)).toThrow(TypeError);
    expect(() => MicroserviceModule.forRoot({ transport: memoryTransport().server(), maxConcurrentHandlers: 0 })).toThrow(TypeError);
    expect(() => MicroserviceModule.forRoot({ transport: memoryTransport().server(), logger: {} as any })).toThrow(TypeError);
    expect(() => MicroserviceModule.forRootAsync({} as any)).toThrow(TypeError);
    expect(() => ClientsModule.register({ name: '', transport: memoryTransport().client() })).toThrow(TypeError);
    expect(() => ClientsModule.register({ name: 'a', transport: {} as any })).toThrow(TypeError);
    const client = memoryTransport().client();
    expect(() => ClientsModule.register({ name: 'a', transport: client }, { name: 'a', transport: client })).toThrow(TypeError);
    expect(() => tcpServer({ port: -1, signingKey: KEY })).toThrow(TypeError);
    expect(() => tcpServer({ port: 0, signingKey: KEY, maxFrameBytes: 0 })).toThrow(TypeError);
    expect(() => tcpClient({ port: 0, signingKey: KEY })).toThrow(TypeError);
    expect(() => redisServer({ client: 'redis://127.0.0.1:1', prefix: '', signingKey: KEY })).toThrow(TypeError);
    expect(() => redisClient({ client: undefined as any, prefix: 'p', signingKey: KEY })).toThrow(TypeError);
  });

  it('supports forRootAsync and ClientsModule.registerAsync', async () => {
    const memory = memoryTransport();
    const log = logger();
    const app = await createApp({
      logger: log,
      modules: [ServiceModule, MicroserviceModule.forRootAsync({ useFactory: async () => ({ transport: memory.server(), logger: log }) })],
    });
    apps.push({ close: () => closeApp(app) });
    const clientApp = await createApp({
      logger: log,
      modules: [ClientsModule.registerAsync({ name: 'svc', useFactory: async () => ({ transport: memory.client(), logger: log }) })],
    });
    apps.push({ close: () => closeApp(clientApp) });
    const proxy = getApplicationContext(clientApp).get(getClientToken('svc'));
    expect(await proxy.send('math.add', { a: 1, b: 1 })).toBe(2);
  });

  it('frees the TCP port after a failed boot', async () => {
    let port: number | undefined;
    let controlBindFailed = false;
    const transport = tcpServer({ port: 0, signingKey: KEY });
    @Injectable()
    class Failing {
      onApplicationBootstrap() {
        port = transport.port;
        try {
          Bun.listen({ hostname: '127.0.0.1', port: port!, socket: { data() {} } }).stop(true);
        } catch {
          controlBindFailed = true; // while the service is up the port is taken
        }
        throw new Error('boot failed on purpose');
      }
    }
    @Module({ providers: [Failing] })
    class FailingModule {}
    await expect(
      createApp({ logger: logger(), modules: [MicroserviceModule.forRoot({ transport, logger: logger() }), FailingModule] }),
    ).rejects.toThrow('boot failed on purpose');
    expect(typeof port).toBe('number');
    expect(controlBindFailed).toBe(true);
    const again = Bun.listen({ hostname: '127.0.0.1', port: port!, socket: { data() {} } });
    expect(again.port).toBe(port!);
    again.stop(true);
  });

  it('warns when listening on a non-loopback address without TLS, and not on loopback', async () => {
    // 192.0.2.1 (TEST-NET-1) is not an address of this machine: binding fails, but the warning comes first and nothing is exposed
    const log = logger();
    const open = tcpServer({ host: '192.0.2.1', port: 0, signingKey: KEY });
    await expect(
      createApp({ logger: log, modules: [ServiceModule, MicroserviceModule.forRoot({ transport: open, logger: log })] }),
    ).rejects.toBeInstanceOf(BootError);
    expect(log.warn.mock.calls.some((call) => String(call[0]).includes('without TLS'))).toBe(true);
    expect(open.port).toBeUndefined();
    const quiet = logger();
    await startServer(tcpServer({ port: 0, signingKey: KEY }), quiet);
    expect(quiet.warn).not.toHaveBeenCalled();
  });
});

describe('message authenticity over TCP', () => {
  const request = (codec = createEnvelopeCodec({ signingKey: KEY }), data: unknown = { a: 1, b: 2 }, id = 'req-1') =>
    codec.encode({ kind: 'request', id, pattern: 'math.add', data });

  async function listening() {
    const transport = tcpServer({ port: 0, signingKey: KEY });
    const server = await startServer(transport);
    return { port: transport.port!, server };
  }

  it('processes a valid frame and answers with a signed response', async () => {
    const { port } = await listening();
    const reply = await rawExchange(port, [request()]);
    expect(calls('add')).toBe(1);
    expect(reply.frames).toHaveLength(1);
    const response = createEnvelopeCodec({ signingKey: KEY }).decode(reply.frames[0]!);
    expect(response).toMatchObject({ kind: 'response', id: 'req-1', data: 3 });
  });

  it('drops tampered signatures, tampered data, wrong keys and stale timestamps: never handled, never answered', async () => {
    const { port, server } = await listening();
    const good = request();
    const flipSignature = (good[0] === 'A' ? 'B' : 'A') + good.slice(1);
    const tamperedData = good.replace('"a":1', '"a":9');
    expect(tamperedData).not.toBe(good);
    const wrongKey = request(createEnvelopeCodec({ signingKey: OTHER_KEY }));
    const stale = request(createEnvelopeCodec({ signingKey: KEY, now: () => Date.now() - 60_000 }));
    const future = request(createEnvelopeCodec({ signingKey: KEY, now: () => Date.now() + 60_000 }));
    const unsigned = JSON.stringify({ v: 1, kind: 'request', id: 'x', pattern: 'math.add', data: { a: 1, b: 1 }, ts: Date.now(), nonce: 'abcdefgh12345678' });
    const garbage = 'not an envelope at all';
    const reply = await rawExchange(port, [flipSignature, tamperedData, wrongKey, stale, future, unsigned, garbage]);
    expect(calls('add')).toBe(0);
    expect(reply.frames).toEqual([]);
    expect(reply.closed).toBe(false);
    expect(server.log.warn).toHaveBeenCalled();
  });

  it('drops a replayed envelope: the handler runs once', async () => {
    const { port } = await listening();
    const frame = request();
    const reply = await rawExchange(port, [frame, frame]);
    expect(calls('add')).toBe(1);
    expect(reply.frames).toHaveLength(1);
    // The replay is also refused on a new connection
    expect((await rawExchange(port, [frame])).frames).toEqual([]);
    expect(calls('add')).toBe(1);
  });

  it('does not process a response or a garbled frame as a request', async () => {
    const { port } = await listening();
    const codec = createEnvelopeCodec({ signingKey: KEY });
    const asResponse = codec.encode({ kind: 'response', id: 'r', pattern: 'math.add', data: 1 });
    const reply = await rawExchange(port, [asResponse]);
    expect(reply.frames).toEqual([]);
    expect(calls('add')).toBe(0);
  });

  it('times out on the client when the signing keys differ, and the handler never runs', async () => {
    const { port } = await listening();
    const client = await startClient(tcpClient({ port, signingKey: OTHER_KEY }));
    const error = await client.client.send('math.add', { a: 1, b: 1 }, { timeout: 50 }).catch((e: any) => e);
    expect(error.code).toBe('TIMEOUT');
    expect(calls('add')).toBe(0);
  });

  it('accepts messages signed with a previous key during rotation, and signs with the current one', async () => {
    const NEW_KEY = 'rotated-key-2-with-enough-entropy-4567';
    const transport = tcpServer({ port: 0, signingKey: { current: NEW_KEY, previous: [KEY] } });
    await startServer(transport);
    const oldClient = await startClient(tcpClient({ port: transport.port!, signingKey: KEY }));
    // The response is signed with the new key, which an old client cannot verify: it times out, but the request ran
    await oldClient.client.send('math.add', { a: 1, b: 2 }, { timeout: 50 }).catch(() => {});
    expect(calls('add')).toBe(1);
    const newClient = await startClient(tcpClient({ port: transport.port!, signingKey: { current: NEW_KEY, previous: [KEY] } }));
    expect(await newClient.client.send('math.add', { a: 2, b: 2 })).toBe(4);
    const rotatedOld = await startClient(tcpClient({ port: transport.port!, signingKey: { current: KEY, previous: [NEW_KEY] } }));
    expect(await rotatedOld.client.send('math.add', { a: 3, b: 2 })).toBe(5);
  });

  it('closes the connection on an oversized frame header, before reading a body', async () => {
    const { port, server } = await listening();
    let closed = false;
    const done = deferred();
    const socket = await Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: {
        data() {},
        close() {
          closed = true;
          done.resolve();
        },
        error() {},
      },
    });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(0x7fffffff);
    socket.write(header);
    await Promise.race([done.promise, Bun.sleep(1000)]);
    expect(closed).toBe(true);
    expect(server.log.warn).toHaveBeenCalled();
    expect(calls('add')).toBe(0);
    // The service keeps working for others
    const client = await startClient(tcpClient({ port, signingKey: KEY }));
    expect(await client.client.send('math.add', { a: 1, b: 1 })).toBe(2);
  });

  it('honours a custom maxFrameBytes and still round-trips a large payload', async () => {
    const small = tcpServer({ port: 0, signingKey: KEY, maxFrameBytes: 256 });
    await startServer(small);
    const client = await startClient(tcpClient({ port: small.port!, signingKey: KEY }), 200);
    const rejected = await client.client.send('echo', 'x'.repeat(1000)).catch((e: any) => e);
    expect(['TIMEOUT', 'DISCONNECTED']).toContain(rejected.code);
    expect(calls('echo')).toBe(0);

    const { port } = await listening();
    const big = await startClient(tcpClient({ port, signingKey: KEY }));
    const payload = 'y'.repeat(512 * 1024);
    expect(await big.client.send('echo', payload)).toBe(payload);
  });

  it('refuses connections beyond maxConnections', async () => {
    const transport = tcpServer({ port: 0, signingKey: KEY, maxConnections: 1 });
    await startServer(transport);
    const firstClosed = deferred();
    const first = await Bun.connect({ hostname: '127.0.0.1', port: transport.port!, socket: { data() {}, close: () => firstClosed.resolve(), error() {} } });
    await Bun.sleep(20);
    const secondClosed = deferred();
    // A terminated connection may be reset before the connect even completes
    await Bun.connect({ hostname: '127.0.0.1', port: transport.port!, socket: { data() {}, close: () => secondClosed.resolve(), error() {} } }).catch(() => secondClosed.resolve());
    expect(await Promise.race([secondClosed.promise.then(() => 'closed'), Bun.sleep(1000).then(() => 'open')])).toBe('closed');
    expect(await Promise.race([firstClosed.promise.then(() => 'closed'), Bun.sleep(30).then(() => 'open')])).toBe('open');
    first.end();
  });
});

describe('TCP connection loss', () => {
  it('rejects pending requests with DISCONNECTED when the server drops and nothing hangs', async () => {
    const opened = deferred();
    const stub = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open: () => opened.resolve(), data() {}, close() {}, error() {} } });
    try {
      const client = await startClient(tcpClient({ port: stub.port, signingKey: KEY }), 5000);
      const waiting = client.client.send('echo', 1).catch((e: any) => e);
      await opened.promise;
      stub.stop(true);
      const error = await Promise.race([waiting, Bun.sleep(2000).then(() => 'HANG')]);
      expect(error.code).toBe('DISCONNECTED');
    } finally {
      stub.stop(true);
    }
  });

  it('rejects with DISCONNECTED when nobody listens, then reconnects once the service is up', async () => {
    const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const client = await startClient(tcpClient({ port, signingKey: KEY, reconnectDelayMs: 10, maxReconnectDelayMs: 20, connectTimeoutMs: 500 }), 1000);
    expect((await client.client.send('echo', 1).catch((e: any) => e)).code).toBe('DISCONNECTED');
    await startServer(tcpServer({ port, signingKey: KEY }));
    expect(await client.client.send('echo', 'back')).toBe('back');
  });

  it('reconnects in the background after the service restarts', async () => {
    const transport = tcpServer({ port: 0, signingKey: KEY });
    const first = await startServer(transport);
    const port = transport.port!;
    const client = await startClient(tcpClient({ port, signingKey: KEY, reconnectDelayMs: 10, maxReconnectDelayMs: 20 }), 1000);
    expect(await client.client.send('echo', 1)).toBe(1);
    await first.close();
    await startServer(tcpServer({ port, signingKey: KEY }));
    let result: unknown;
    await eventually(() => {
      client.client.send('echo', 2, { timeout: 200 }).then((value) => (result = value), () => {});
      return result === 2;
    }, 2000);
  });
});

describe('maxNonces option', () => {
  it('is passed to the codec by the transports: a full cache refuses new messages', async () => {
    const transport = tcpServer({ port: 0, signingKey: KEY, maxNonces: 1 });
    const server = await startServer(transport);
    const codec = createEnvelopeCodec({ signingKey: KEY });
    const first = codec.encode({ kind: 'request', id: 'a', pattern: 'math.add', data: { a: 1, b: 1 } });
    const second = codec.encode({ kind: 'request', id: 'b', pattern: 'math.add', data: { a: 1, b: 1 } });
    const reply = await rawExchange(transport.port!, [first, second]);
    expect(calls('add')).toBe(1);
    expect(reply.frames).toHaveLength(1);
    expect(server.log.warn.mock.calls.some((call) => String(call[0]).includes('replay-cache-full'))).toBe(true);
  });

  it('is accepted by every transport factory', () => {
    expect(memoryTransport({ maxNonces: 5 }).server().maxNonces).toBe(5);
    expect(tcpServer({ port: 0, signingKey: KEY, maxNonces: 5 }).maxNonces).toBe(5);
    expect(tcpClient({ port: 1, signingKey: KEY, maxNonces: 5 }).maxNonces).toBe(5);
    expect(redisServer({ client: 'redis://127.0.0.1:1', prefix: 'p', signingKey: KEY, maxNonces: 5 }).maxNonces).toBe(5);
    expect(redisClient({ client: 'redis://127.0.0.1:1', prefix: 'p', signingKey: KEY, maxNonces: 5 }).maxNonces).toBe(5);
  });
});

describe('frames', () => {
  const frame = (text: string) => {
    const body = Buffer.from(text);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    return Buffer.concat([header, body]);
  };

  it('reassembles frames from tiny segments, split headers and several frames in one chunk', () => {
    const reader = new FrameReader(1024);
    const stream = Buffer.concat([frame('hello'), frame('x'.repeat(300)), frame('last')]);
    const out: string[] = [];
    for (const byte of stream) out.push(...reader.push(Uint8Array.of(byte)).map((f) => f.toString()));
    expect(out).toEqual(['hello', 'x'.repeat(300), 'last']);
    const reader2 = new FrameReader(1024);
    expect(reader2.push(stream).map((f) => f.length)).toEqual([5, 300, 4]);
    const reader3 = new FrameReader(1024);
    expect(reader3.push(stream.subarray(0, 2))).toEqual([]);
    expect(reader3.push(stream.subarray(2, 8)).map(String)).toEqual([]);
    expect(reader3.push(stream.subarray(8)).map((f) => f.length)).toEqual([5, 300, 4]);
  });

  it('rejects oversized and empty frames', () => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(2000);
    expect(() => new FrameReader(1024).push(header)).toThrow();
    expect(() => new FrameReader(1024).push(Buffer.alloc(4))).toThrow();
  });

  it('terminates the connection when its output buffer overflows, instead of staying silently dead', async () => {
    const overflow = mock(() => {});
    const socket = { write: () => 0 }; // the peer never reads
    const writer = new FrameWriter(socket, 64, overflow);
    void writer.send('a'.repeat(40)); // parked: nothing was accepted
    await expect(writer.send('b'.repeat(60))).rejects.toThrow();
    expect(overflow).toHaveBeenCalledTimes(1);
  });
});

describe('TCP abuse limits', () => {
  const closedWithin = async (port: number, ms: number, behave: (socket: Bun.Socket<undefined>) => void = () => {}) => {
    const closed = deferred();
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {}, close: () => closed.resolve(), error() {} } }).catch(() => undefined);
    if (!socket) return 'closed'; // reset during connect
    behave(socket);
    const result = await Promise.race([closed.promise.then(() => 'closed'), Bun.sleep(ms).then(() => 'open')]);
    if (result === 'open') socket.end();
    return result;
  };

  it('terminates a connection that never sends a valid signed frame (handshake timeout)', async () => {
    const transport = tcpServer({ port: 0, signingKey: KEY, handshakeTimeoutMs: 40, idleTimeoutMs: 60_000 });
    await startServer(transport);
    expect(await closedWithin(transport.port!, 1500)).toBe('closed');
    // Garbage frames do not count as proof either
    const frameOf = (text: string) => {
      const body = Buffer.from(text);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length);
      return Buffer.concat([header, body]);
    };
    expect(await closedWithin(transport.port!, 1500, (socket) => socket.write(frameOf('garbage')))).toBe('closed');
  });

  it('keeps a verified connection until it is idle for idleTimeoutMs, and the client reconnects', async () => {
    const transport = tcpServer({ port: 0, signingKey: KEY, handshakeTimeoutMs: 5000, idleTimeoutMs: 80 });
    await startServer(transport);
    const client = await startClient(tcpClient({ port: transport.port!, signingKey: KEY, reconnectDelayMs: 10, maxReconnectDelayMs: 20 }), 1000);
    expect(await client.client.send('echo', 1)).toBe(1);
    await Bun.sleep(300); // idle: the server terminates the connection
    let result: unknown;
    await eventually(() => {
      client.client.send('echo', 2, { timeout: 300 }).then((value) => (result = value), () => {});
      return result === 2;
    }, 2000);
  });

  it('terminates (does not just end) connections beyond maxConnections', async () => {
    const transport = tcpServer({ port: 0, signingKey: KEY, maxConnections: 1 });
    await startServer(transport);
    const first = await Bun.connect({ hostname: '127.0.0.1', port: transport.port!, socket: { data() {}, close() {}, error() {} } });
    await Bun.sleep(20);
    expect(await closedWithin(transport.port!, 1000)).toBe('closed');
    first.end();
  });
});

describe('client transport failures', () => {
  it('rejects at once, and leaves nothing pending, when a transport throws synchronously', async () => {
    const transport: ClientTransport = {
      name: 'broken',
      signingKey: KEY,
      start() {},
      send() {
        throw new Error('sync failure');
      },
      async close() {},
    };
    const client = await startClient(transport, 5000);
    const started = Date.now();
    await expect(client.client.send('echo', 1)).rejects.toThrow('sync failure');
    expect(Date.now() - started).toBeLessThan(500);
    expect(((client.client as any).pending as Map<string, unknown>).size).toBe(0);
  });
});

describe('memory transport', () => {
  it('rejects DISCONNECTED when the server is not running', async () => {
    const memory = memoryTransport();
    const client = await startClient(memory.client());
    expect((await client.client.send('echo', 1).catch((e: any) => e)).code).toBe('DISCONNECTED');
  });

  it('rejects requests waiting when the server closes', async () => {
    const memory = memoryTransport();
    const server = await startServer(memory.server(), logger(), { shutdownTimeoutMs: 20 });
    const client = await startClient(memory.client());
    const waiting = client.client.send('slow', null).catch((e: any) => e);
    await state.started.promise;
    await server.close();
    expect((await waiting).code).toBe('DISCONNECTED');
    state.gate.resolve();
  });

  it('uses a random key per pair by default, and an explicit one when given', () => {
    expect(() => createEnvelopeCodec({ signingKey: memoryTransport().server().signingKey })).not.toThrow();
    expect(memoryTransport({ signingKey: KEY }).server().signingKey).toBe(KEY);
  });
});

describe('Redis transport without a reachable Redis', () => {
  // Port 6399 on loopback is closed; the tests need no Redis server
  const dead = 'redis://127.0.0.1:6399';

  it('fails the boot in bounded time and leaves nothing open', async () => {
    const started = Date.now();
    const error = await createApp({
      logger: logger(),
      modules: [
        ServiceModule,
        MicroserviceModule.forRoot({
          transport: redisServer({ client: dead, prefix: 'elyest-test-dead', signingKey: KEY, connectTimeoutMs: 200 }),
          logger: logger(),
        }),
      ],
    }).catch((e: any) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('rejects send and emit with DISCONNECTED in bounded time', async () => {
    const client = await startClient(redisClient({ client: dead, prefix: 'elyest-test-dead', signingKey: KEY, commandTimeoutMs: 100 }), 2000);
    const started = Date.now();
    expect((await client.client.send('echo', 1).catch((e: any) => e)).code).toBe('DISCONNECTED');
    expect((await client.client.emit('thing.happened', 1).catch((e: any) => e)).code).toBe('DISCONNECTED');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('processes exit by themselves after a clean close (child processes, dead peers)', () => {
  const fixture = new URL('./exit-dead.fixture.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const freePort = () => {
    const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    return port;
  };
  const run = async (mode: string) => {
    const child = Bun.spawn([process.execPath, fixture, mode, String(freePort())], { stdout: 'pipe', stderr: 'pipe' });
    const outcome = await Promise.race([child.exited.then((code) => `exit ${code}`), Bun.sleep(8000).then(() => 'HANG')]);
    if (outcome === 'HANG') child.kill();
    return { outcome, out: await new Response(child.stdout).text() };
  };

  for (const mode of ['redis-client', 'redis-server-events', 'redis-server-messages', 'tls-client', 'tls-close-while-dialing']) {
    it(mode, async () => {
      const result = await run(mode);
      expect(result.outcome).toBe('exit 0');
      expect(result.out).toContain('CLEAN');
    }, 15_000);
  }
});

describe('Redis server with only message handlers and no Redis', () => {
  it('fails the boot with a BootError within connectTimeoutMs', async () => {
    @Injectable()
    class OnlyMessages {
      @MessagePattern('only.message')
      handle() {}
    }
    @Module({ providers: [OnlyMessages] })
    class OnlyMessagesModule {}
    const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const started = Date.now();
    const error = await createApp({
      logger: logger(),
      modules: [
        OnlyMessagesModule,
        MicroserviceModule.forRoot({
          transport: redisServer({ client: `redis://127.0.0.1:${port}`, prefix: 'elyest-test-dead', signingKey: KEY, connectTimeoutMs: 200 }),
          logger: logger(),
        }),
      ],
    }).catch((e: any) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('TLS', () => {
  const openssl = Bun.which('openssl');

  it.skipIf(!openssl)('round-trips over TCP with a throwaway self-signed certificate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'elyest-ms-tls-'));
    try {
      const generated = Bun.spawnSync(
        [
          openssl!,
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          join(dir, 'key.pem'),
          '-out',
          join(dir, 'cert.pem'),
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:localhost,IP:127.0.0.1',
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      );
      expect(generated.exitCode).toBe(0);
      const key = await Bun.file(join(dir, 'key.pem')).text();
      const cert = await Bun.file(join(dir, 'cert.pem')).text();
      const transport = tcpServer({ port: 0, signingKey: KEY, tls: { key, cert } });
      const server = await startServer(transport);
      expect(server.log.warn).not.toHaveBeenCalled();
      const client = await startClient(tcpClient({ port: transport.port!, signingKey: KEY, tls: { ca: cert, serverName: 'localhost' } }), 2000);
      expect(await client.client.send('math.add', { a: 20, b: 22 })).toBe(42);
      // A client that does not trust the certificate cannot talk to it
      const untrusting = await startClient(tcpClient({ port: transport.port!, signingKey: KEY, tls: true, connectTimeoutMs: 500 }), 1000);
      expect((await untrusting.client.send('math.add', { a: 1, b: 1 }).catch((e: any) => e)).code).toBe('DISCONNECTED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('envelope codec', () => {
  it('round-trips and reports why a frame was refused', () => {
    let now = 1_000_000;
    const codec = createEnvelopeCodec({ signingKey: KEY, now: () => now, replayWindowMs: 1000 });
    const frame = codec.encode({ kind: 'event', id: 'e1', pattern: 'p', data: { when: new Date(0), skipped: undefined } });
    const decoded = codec.decode(frame);
    expect(decoded).toMatchObject({ v: 1, kind: 'event', id: 'e1', pattern: 'p', data: { when: '1970-01-01T00:00:00.000Z' } });
    const reason = (f: string) => {
      try {
        codec.decode(f);
      } catch (error) {
        return (error as EnvelopeError).reason;
      }
    };
    expect(reason(frame)).toBe('replayed');
    expect(reason(frame.slice(0, 10))).toBe('malformed');
    expect(reason('x'.repeat(43) + '.{}')).toBe('signature');
    const old = codec.encode({ kind: 'event', id: 'e2', pattern: 'p' });
    now += 5000;
    expect(reason(old)).toBe('expired');
  });

  it('fails closed when the nonce cache is full: no replay is ever allowed, new frames wait for expiry', () => {
    let now = 5_000_000;
    const codec = createEnvelopeCodec({ signingKey: KEY, now: () => now, replayWindowMs: 100, maxNonces: 2 });
    const frames = [1, 2, 3].map((n) => codec.encode({ kind: 'event', id: `e${n}`, pattern: 'p' }));
    codec.decode(frames[0]!);
    codec.decode(frames[1]!);
    const reason = (frame: string) => {
      try {
        codec.decode(frame);
      } catch (error) {
        return (error as EnvelopeError).reason;
      }
    };
    // The cache is full of nonces still inside the window: the new frame is refused, the old ones are still refused as replays
    expect(reason(frames[2]!)).toBe('replay-cache-full');
    expect(reason(frames[0]!)).toBe('replayed');
    expect(reason(frames[1]!)).toBe('replayed');
    // Once they expire there is room again (the refused frame is still within its own window)
    now += 250; // nonces are remembered for twice the window
    expect(reason(frames[2]!)).toBe('expired'); // its ts is now too old as well: never accepted late
    const fresh = codec.encode({ kind: 'event', id: 'e4', pattern: 'p' });
    expect(reason(fresh)).toBeUndefined();
  });

  it('remembers a nonce until its own ts + window: a frame at the far edge of the window cannot be replayed', () => {
    const W = 1000;
    const T = 9_000_000;
    let now = T;
    const receiver = createEnvelopeCodec({ signingKey: KEY, now: () => now, replayWindowMs: W });
    // A frame stamped W ahead of the receiver's clock is still acceptable until the clock reaches ts + W
    const frame = createEnvelopeCodec({ signingKey: KEY, now: () => T + W, replayWindowMs: W }).encode({ kind: 'event', id: 'edge', pattern: 'p' });
    const reason = () => {
      try {
        receiver.decode(frame);
      } catch (error) {
        return (error as EnvelopeError).reason;
      }
    };
    expect(reason()).toBeUndefined();
    now = T + 2 * W; // |clock - ts| == W: still inside the window, so it must still be a replay
    expect(reason()).toBe('replayed');
    now = T + 2 * W + 1; // one millisecond later the frame is too old, never accepted
    expect(reason()).toBe('expired');
  });

  it('refuses a sniffed frame replayed after maxNonces other messages within the window', () => {
    const codec = createEnvelopeCodec({ signingKey: KEY, replayWindowMs: 10_000, maxNonces: 100 });
    const sniffed = codec.encode({ kind: 'request', id: 'victim', pattern: 'p', data: 1 });
    codec.decode(sniffed);
    let refused = 0;
    for (let n = 0; n < 150; n++) {
      try {
        codec.decode(codec.encode({ kind: 'event', id: `n${n}`, pattern: 'p' }));
      } catch {
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(0);
    expect(() => codec.decode(sniffed)).toThrow(EnvelopeError);
  });

  it('raises BootError for a non-array previous key list', () => {
    expect(() => createEnvelopeCodec({ signingKey: { current: KEY, previous: KEY as any } })).toThrow(BootError);
    expect(() => createEnvelopeCodec({ signingKey: { current: KEY, previous: {} as any } })).toThrow(BootError);
  });

  it('refuses an unserializable payload when encoding', () => {
    const codec = createEnvelopeCodec({ signingKey: KEY });
    expect(() => codec.encode({ kind: 'request', id: 'a', pattern: 'p', data: 1n })).toThrow();
  });
});

/* ------------------------------------------------------------------ Redis */

const redisUrl = process.env.ELYEST_TEST_REDIS_URL;
if (!redisUrl) {
  console.warn('microservices: Redis tests skipped. Run them with ELYEST_TEST_REDIS_URL=redis://127.0.0.1:6391 bun test ./packages/microservices');
}

describe.skipIf(!redisUrl)('Redis transport', () => {
  const prefix = `elyest-test-ms-${crypto.randomUUID()}`;
  const opened: RedisClient[] = [];
  const bases: RedisClient[] = [];
  let admin: RedisClient;

  const ids = new Map<RedisClient, string>();
  const dups = new Map<RedisClient, RedisClient[]>();

  const trackedClient = async () => {
    const base = new RedisClient(redisUrl!);
    const original = base.duplicate.bind(base);
    dups.set(base, []);
    base.duplicate = async () => {
      const copy = await original();
      // The id is read before the connection can be subscribed, so a test can kill exactly this connection
      ids.set(copy, String(await copy.send('CLIENT', ['ID'])));
      opened.push(copy);
      dups.get(base)!.push(copy);
      return copy;
    };
    bases.push(base);
    return base;
  };

  beforeAll(() => {
    admin = new RedisClient(redisUrl!);
  });

  afterAll(async () => {
    await cleanup();
    admin.close();
  });

  const cleanup = async () => {
    let cursor = '0';
    do {
      const [next, keys] = (await admin.send('SCAN', [cursor, 'MATCH', `${prefix}*`, 'COUNT', '200'])) as [string, string[]];
      cursor = String(next);
      for (const key of keys) await admin.send('DEL', [key]);
    } while (cursor !== '0');
  };

  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close().catch(() => {});
    await cleanup();
    for (const base of bases.splice(0)) base.close();
  });

  it('handles each request exactly once across two server instances, fans events out, and closes every connection', async () => {
    const baseA = await trackedClient();
    const baseB = await trackedClient();
    const baseC = await trackedClient();
    const serverA = await startServer(redisServer({ client: () => baseA, prefix, signingKey: KEY }));
    const serverB = await startServer(redisServer({ client: () => baseB, prefix, signingKey: KEY }));
    const client = await startClient(redisClient({ client: () => baseC, prefix, signingKey: KEY }), 3000);

    const total = 20;
    const answers = await Promise.all(Array.from({ length: total }, (_, n) => client.client.send('math.add', { a: n, b: 1 })));
    expect(answers).toEqual(Array.from({ length: total }, (_, n) => n + 1));
    expect(calls('add')).toBe(total);

    await client.client.emit('thing.happened', { n: 1 });
    // Both instances run both listeners of the event
    await eventually(() => calls('thing') === 2 && calls('thing-again') === 2, 2000);

    // RpcError and validation errors cross Redis too
    expect((await client.client.send('rpc.fail', null).catch((e: any) => e)).code).toBe('OUT_OF_STOCK');
    expect((await client.client.send('math.add', { a: 'x' }).catch((e: any) => e)).code).toBe('VALIDATION_FAILED');

    await client.close();
    await serverA.close();
    await serverB.close();
    // Every connection the transports opened (duplicates) is closed; the clients you pass in stay yours
    expect(opened.length).toBeGreaterThanOrEqual(4);
    for (const connection of opened) expect(connection.connected).toBe(false);
    for (const base of bases) {
      expect(base.connected).toBe(true);
      base.close();
    }
  });

  it('closes the connections it opens from a URL and leaves a passed client open', async () => {
    const own = await startServer(redisServer({ client: redisUrl!, prefix, signingKey: KEY }));
    await own.close();
    const mine = new RedisClient(redisUrl!);
    await mine.send('PING', []);
    const server = await startServer(redisServer({ client: mine, prefix, signingKey: KEY }));
    await server.close();
    expect(mine.connected).toBe(true);
    mine.close();
  });

  it('refuses a replayed request even across instances (shared nonce claim), and ignores bad reply addresses and oversized messages', async () => {
    const base = await trackedClient();
    const log = logger();
    await startServer(redisServer({ client: () => base, prefix, signingKey: KEY, maxMessageBytes: 4096 }), log);
    const frame = createEnvelopeCodec({ signingKey: KEY }).encode({ kind: 'request', id: 'r1', pattern: 'math.add', data: { a: 1, b: 1 } });
    const key = `${prefix}:req:math.add`;
    await admin.send('LPUSH', [key, `replyaddress0001\n${frame}`]);
    await admin.send('LPUSH', [key, `replyaddress0002\n${frame}`]);
    await eventually(() => calls('add') >= 1);
    await Bun.sleep(50);
    expect(calls('add')).toBe(1);
    await admin.send('LPUSH', [key, `../../other\n${frame}`]);
    await admin.send('LPUSH', [key, 'x'.repeat(10_000)]);
    await eventually(() => log.warn.mock.calls.length >= 2);
    expect(calls('add')).toBe(1);
  });

  it('exits by itself after a clean close (no subscription keeps the event loop alive)', async () => {
    const child = Bun.spawn([process.execPath, new URL('./redis-exit.fixture.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), redisUrl!, prefix], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const outcome = await Promise.race([child.exited.then((code) => `exit ${code}`), Bun.sleep(4000).then(() => 'HANG')]);
    if (outcome === 'HANG') child.kill();
    expect(outcome).toBe('exit 0');
    expect(await new Response(child.stdout).text()).toContain('CLEAN');
  });

  it('resubscribes events after the subscriber connection is killed, and logs it', async () => {
    const base = await trackedClient();
    const log = logger();
    await startServer(redisServer({ client: () => base, prefix, signingKey: KEY }), log);
    const client = await startClient(redisClient({ client: () => base, prefix, signingKey: KEY }));
    const subscriber = dups.get(base)![0]!; // the first connection the server opens carries the events
    await admin.send('CLIENT', ['KILL', 'ID', ids.get(subscriber)!]);
    // Events published while the subscription is down are lost; once it is back they flow again
    await eventually(() => {
      void client.client.emit('thing.happened', { n: 1 }).catch(() => {});
      return calls('thing') >= 1;
    }, 5000);
    expect(log.warn.mock.calls.some((call) => String(call[0]).includes('subscription was lost'))).toBe(true);
  });

  it('restores the reply subscription of a client after its connection is killed', async () => {
    const serverBase = await trackedClient();
    const clientBase = await trackedClient();
    await startServer(redisServer({ client: () => serverBase, prefix, signingKey: KEY }));
    const log = logger();
    const client = await startClient(redisClient({ client: () => clientBase, prefix, signingKey: KEY }), 1000, log);
    expect(await client.client.send('echo', 'first')).toBe('first');
    await admin.send('CLIENT', ['KILL', 'ID', ids.get(dups.get(clientBase)![0]!)!]);
    let answer: unknown;
    await eventually(() => {
      client.client.send('echo', 'again', { timeout: 400 }).then((value) => (answer = value), () => {});
      return answer === 'again';
    }, 5000);
  });

  it('keeps every key under the prefix', async () => {
    const base = await trackedClient();
    await startServer(redisServer({ client: () => base, prefix, signingKey: KEY }));
    const client = await startClient(redisClient({ client: () => base, prefix, signingKey: KEY }));
    await client.client.send('echo', 1);
    const [, keys] = (await admin.send('SCAN', ['0', 'MATCH', `${prefix}*`, 'COUNT', '1000'])) as [string, string[]];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => key.startsWith(`${prefix}:`))).toBe(true);
  });
});
