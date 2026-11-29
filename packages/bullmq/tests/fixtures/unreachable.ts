// Child process of bullmq.spec.ts: an app whose Redis cannot be reached must still stop, and the process must exit by itself.
import 'reflect-metadata';
import { createApp, getApplicationContext } from '@elyest/core';
import { BullModule, Processor, WorkerHost } from '../../src';

@Processor('down')
class Down extends WorkerHost {
  process() {}
}

const logger = { error: () => {}, warn: () => {} };
const app = await createApp({
  modules: [BullModule.forRoot({ connection: { host: '127.0.0.1', port: 1 }, prefix: 'elyest-test-down', logger, closeTimeout: 200 }), BullModule.registerQueue({ name: 'down' })],
  providers: [Down],
  logger,
});
await new Promise((resolve) => setTimeout(resolve, 100));
await getApplicationContext(app).close();
console.log('CLOSED');
