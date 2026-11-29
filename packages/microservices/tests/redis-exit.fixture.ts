// Run by microservices.spec.ts in a child process: boots a Redis server app and a Redis client app, talks, closes both and must exit by itself.
import 'reflect-metadata';
import { Injectable, Module, createApp, getApplicationContext } from '@elyest/core';
import { ClientsModule, EventPattern, MessagePattern, MicroserviceModule, getClientToken, redisClient, redisServer, type ClientProxy } from '../src';

const [url, prefix] = process.argv.slice(2) as [string, string];
const signingKey = 'correct-horse-battery-staple-0123456789';
const silent = { error() {}, warn() {} };
let eventSeen = false;

@Injectable()
class Handlers {
  @MessagePattern('ping')
  ping() {
    return 'pong';
  }

  @EventPattern('happened')
  happened() {
    eventSeen = true;
  }
}

@Module({ providers: [Handlers] })
class HandlersModule {}

const server = await createApp({
  logger: silent,
  modules: [HandlersModule, MicroserviceModule.forRoot({ transport: redisServer({ client: url, prefix, signingKey }), logger: silent })],
});
const client = await createApp({
  logger: silent,
  modules: [ClientsModule.register({ name: 'svc', transport: redisClient({ client: url, prefix, signingKey }), logger: silent })],
});
const proxy = getApplicationContext(client).get(getClientToken('svc')) as ClientProxy;
const answer = await proxy.send('ping', null);
await proxy.emit('happened', {});
const end = Date.now() + 2000;
while (!eventSeen && Date.now() < end) await Bun.sleep(5);
await getApplicationContext(client).close();
await getApplicationContext(server).close();
console.log(answer === 'pong' && eventSeen ? 'CLEAN' : 'FAILED');
// No process.exit: the event loop must drain by itself
