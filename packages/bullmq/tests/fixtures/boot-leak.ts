// Child process of bullmq.spec.ts: a boot that fails while connections could be open must let the process exit by itself.
import 'reflect-metadata';
import IORedis from 'ioredis';
import { BootError, createApp, getApplicationContext } from '@elyest/core';
import { BullModule, Processor, WorkerHost } from '../../src';

const [host, port, scenario] = [process.argv[2]!, Number(process.argv[3]), process.argv[4]!];
const prefix = `elyest-test-leak-${crypto.randomUUID().slice(0, 6)}`;
const logger = { error: () => {}, warn: () => {} };

@Processor('leak-a')
class First extends WorkerHost {
  process() {}
}
@Processor('leak-b', { drainDelay: 0 })
class BadOption extends WorkerHost {
  process() {}
}
@Processor('leak-d', { concurrency: 0 })
class ZeroConcurrency extends WorkerHost {
  process() {}
}
@Processor('leak-e', { concurrency: undefined })
class UndefinedConcurrency extends WorkerHost {
  process() {}
}
@Processor('leak-f', { drainDelay: undefined })
class UndefinedDrain extends WorkerHost {
  process() {}
}
@Processor('leak-c')
class OnInstance extends WorkerHost {
  process() {}
}

const client = scenario === 'instance' ? new IORedis({ host, port }) : undefined;
const connection = client ?? { host, port };
const single: Record<string, [string, any]> = {
  instance: ['leak-c', OnInstance],
  concurrency0: ['leak-d', ZeroConcurrency],
  concurrencyUndefined: ['leak-e', UndefinedConcurrency],
  drainDelayUndefined: ['leak-f', UndefinedDrain],
};
const queues = scenario === 'option' ? ['leak-a', 'leak-b'] : [single[scenario]![0]];
const processors = scenario === 'option' ? [First, BadOption] : [single[scenario]![1]];

try {
  const app = await createApp({
    modules: [BullModule.forRoot({ connection, prefix, logger }), BullModule.registerQueue(...queues.map((name) => ({ name })))],
    providers: processors,
    logger,
  });
  await getApplicationContext(app).close();
  console.log('BOOTED');
} catch (error) {
  console.log(error instanceof BootError ? `BOOT_ERROR ${(error as Error).message}` : `OTHER ${(error as Error).message}`);
}
client?.disconnect();
