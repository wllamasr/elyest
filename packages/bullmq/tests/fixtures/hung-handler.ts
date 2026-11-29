// Child process of bullmq.spec.ts: Redis is up but a handler never returns; stopping the app must still let the process exit by itself.
import 'reflect-metadata';
import { createApp, getApplicationContext } from '@elyest/core';
import { BullModule, Processor, WorkerHost, getQueueToken } from '../../src';

const [host, port] = [process.argv[2]!, Number(process.argv[3])];
const logger = { error: () => {}, warn: () => {} };
const prefix = `elyest-test-hung-${crypto.randomUUID().slice(0, 6)}`;
// The test deletes this prefix's keys afterwards (a running job leaves some behind)
console.log(`PREFIX ${prefix}`);

let started!: () => void;
const running = new Promise<void>((resolve) => (started = resolve));

@Processor('hung')
class Hung extends WorkerHost {
  process() {
    started();
    return new Promise(() => {});
  }
}

const app = await createApp({
  modules: [BullModule.forRoot({ connection: { host, port }, prefix, logger, closeTimeout: 200 }), BullModule.registerQueue({ name: 'hung' })],
  providers: [Hung],
  logger,
});
await getApplicationContext(app).get(getQueueToken('hung')).add('x', {});
await running;
await getApplicationContext(app).close();
console.log('CLOSED');
