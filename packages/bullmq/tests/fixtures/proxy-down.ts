// Child process of bullmq.spec.ts: Redis goes away after the workers were connected and had processed a job; stopping the app must still
// let the process exit by itself. A TCP proxy in front of Redis stands in for the network failing.
import 'reflect-metadata';
import { createApp, getApplicationContext } from '@elyest/core';
import { BullModule, Processor, WorkerHost, getQueueToken } from '../../src';

const [host, port, scenario] = [process.argv[2]!, Number(process.argv[3]), process.argv[4] ?? 'idle'];
const logger = { error: () => {}, warn: () => {} };
const prefix = `elyest-test-proxy-${crypto.randomUUID().slice(0, 6)}`;
// The test deletes this prefix's keys afterwards (a running job can leave some behind)
console.log(`PREFIX ${prefix}`);

type Link = { upstream?: any; pending: Uint8Array[] };
const sockets = new Set<any>();
const proxy = Bun.listen<Link>({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    open(client) {
      client.data = { pending: [] };
      sockets.add(client);
      Bun.connect({
        hostname: host,
        port,
        socket: {
          open(upstream) {
            sockets.add(upstream);
            client.data.upstream = upstream;
            for (const chunk of client.data.pending.splice(0)) upstream.write(chunk);
          },
          data: (_upstream, chunk) => void client.write(chunk),
          close: () => void client.end(),
          error() {},
        },
      }).catch(() => client.end());
    },
    data(client, chunk) {
      if (client.data.upstream) client.data.upstream.write(chunk);
      else client.data.pending.push(chunk);
    },
    close(client) {
      client.data.upstream?.end();
    },
    error() {},
  },
});

let processed!: () => void;
const firstJob = new Promise<void>((resolve) => (processed = resolve));

@Processor('proxied')
class Proxied extends WorkerHost {
  process() {
    processed();
    // 'busy': the handler is still running when Redis goes away
    if (scenario === 'busy') return new Promise(() => {});
  }
}

const app = await createApp({
  modules: [
    BullModule.forRoot({ connection: { host: '127.0.0.1', port: proxy.port }, prefix, logger, closeTimeout: 200 }),
    BullModule.registerQueue({ name: 'proxied' }),
  ],
  providers: [Proxied],
  logger,
});
const queue = getApplicationContext(app).get(getQueueToken('proxied'));
await queue.add('x', {});
await firstJob;
if (scenario === 'idle') await new Promise((resolve) => setTimeout(resolve, 50));
// Remove this run's keys while Redis is still reachable
await queue.obliterate({ force: true });

proxy.stop(true);
for (const socket of sockets) socket.terminate?.();
await new Promise((resolve) => setTimeout(resolve, 150));
await getApplicationContext(app).close();
console.log('CLOSED');
