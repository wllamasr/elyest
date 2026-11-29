// Run by microservices.spec.ts in a child process: uses a transport against something that never answers, closes everything, and must exit by itself.
import 'reflect-metadata';
import { BootError, Injectable, Module, createApp, getApplicationContext } from '@elyest/core';
import { ClientsModule, EventPattern, MessagePattern, MicroserviceModule, getClientToken, redisClient, redisServer, tcpClient, type ClientProxy } from '../src';

const [mode, port] = process.argv.slice(2) as [string, string];
const signingKey = 'correct-horse-battery-staple-0123456789';
const silent = { error() {}, warn() {} };
const dead = `redis://127.0.0.1:${port}`;

@Injectable()
class Events {
  @EventPattern('happened')
  happened() {}
}
@Module({ providers: [Events] })
class EventsModule {}

@Injectable()
class Messages {
  @MessagePattern('ping')
  ping() {
    return 'pong';
  }
}
@Module({ providers: [Messages] })
class MessagesModule {}

async function client(transport: Parameters<typeof ClientsModule.register>[0]['transport']) {
  const app = await createApp({ logger: silent, modules: [ClientsModule.register({ name: 'svc', transport, logger: silent })] });
  const proxy = getApplicationContext(app).get(getClientToken('svc')) as ClientProxy;
  const error: any = await proxy.send('ping', null, { timeout: 2000 }).catch((e) => e);
  await getApplicationContext(app).close();
  return error?.code === 'DISCONNECTED';
}

async function server(module: unknown) {
  const error = await createApp({
    logger: silent,
    modules: [module as any, MicroserviceModule.forRoot({ transport: redisServer({ client: dead, prefix: 'elyest-dead', signingKey, connectTimeoutMs: 200 }), logger: silent })],
  }).catch((e) => e);
  return error instanceof BootError;
}

let ok = false;
if (mode === 'redis-client') ok = await client(redisClient({ client: dead, prefix: 'elyest-dead', signingKey, commandTimeoutMs: 200 }));
if (mode === 'redis-server-events') ok = await server(EventsModule);
if (mode === 'redis-server-messages') ok = await server(MessagesModule);
if (mode === 'tls-client') {
  // Accepts TCP and never answers the TLS handshake
  const silentServer = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {}, open() {}, close() {}, error() {} } });
  ok = await client(tcpClient({ port: silentServer.port, signingKey, tls: true, connectTimeoutMs: 200 }));
  silentServer.stop(true);
}
if (mode === 'tls-close-while-dialing') {
  const silentServer = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {}, open() {}, close() {}, error() {} } });
  const app = await createApp({
    logger: silent,
    modules: [ClientsModule.register({ name: 'svc', transport: tcpClient({ port: silentServer.port, signingKey, tls: true, connectTimeoutMs: 30_000 }), logger: silent })],
  });
  const proxy = getApplicationContext(app).get(getClientToken('svc')) as ClientProxy;
  const pending = proxy.send('ping', null, { timeout: 30_000 }).catch((e) => e);
  await Bun.sleep(300);
  await getApplicationContext(app).close();
  ok = ((await pending) as any)?.code === 'CLOSED';
  silentServer.stop(true);
}
console.log(ok ? 'CLEAN' : 'FAILED');
// No process.exit: the event loop must drain by itself
