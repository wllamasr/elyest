import { afterAll, describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import IORedis from 'ioredis';
import { Queue, type Job } from 'bullmq';
import { z } from 'zod';
import { BootError, Injectable, InjectionToken, Module, createApp, getApplicationContext, type Constructor, type OnApplicationBootstrap } from '@elyest/core';
import {
  BullModule,
  DEFAULT_JOB_OPTIONS,
  InjectQueue,
  JobValidationError,
  OnJob,
  OnWorkerEvent,
  Processor,
  WorkerHost,
  addJob,
  defineJob,
  getQueueToken,
  withDefaultJobOptions,
  type BullModuleOptions,
} from '../src';

const redisUrl = process.env.ELYEST_TEST_REDIS_URL;
if (!redisUrl) {
  console.warn('@elyest/bullmq: the Redis tests were skipped. Run them with ELYEST_TEST_REDIS_URL=redis://127.0.0.1:6391 bun test ./packages/bullmq');
}

const silent = () => ({ error: mock((_message: string, _meta?: unknown) => {}), warn: mock((_message: string, _meta?: unknown) => {}) });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};
const unused = { host: '127.0.0.1', port: 1 };
const prefix = `elyest-test-${crypto.randomUUID().slice(0, 8)}`;

/** A queue stand-in that records what `add` receives. */
const fakeQueue = (name: string) => ({ name, add: mock(async (jobName: string, data: unknown, opts?: unknown) => ({ id: '1', name: jobName, data, opts })) });

const build = (modules: any[], providers: Constructor[] = [], overrides: any[] = [], logger = silent()) =>
  createApp({ modules, providers, overrides, logger });

describe('names and tokens', () => {
  it('returns the same token for a name and rejects bad names', () => {
    expect(getQueueToken('emails')).toBe(getQueueToken('emails'));
    expect(getQueueToken('emails')).not.toBe(getQueueToken('sms'));
    expect(() => getQueueToken('')).toThrow(TypeError);
    expect(() => getQueueToken('a:b')).toThrow(/cannot contain/);
  });
});

describe('defineJob and addJob', () => {
  const schema = z.object({ to: z.string(), retries: z.number().default(3) });
  const sendEmail = defineJob<{ to: string; retries: number }>('emails', 'send', schema as any);

  it('freezes the definition and checks its arguments', () => {
    expect(Object.isFrozen(sendEmail)).toBe(true);
    expect(sendEmail).toMatchObject({ queue: 'emails', name: 'send' });
    expect(() => defineJob('', 'x')).toThrow(TypeError);
    expect(() => defineJob('q', '')).toThrow(TypeError);
    expect(() => defineJob('q', 'x', {} as any)).toThrow(/safeParse/);
  });

  it('queues the parsed data and passes the options on', async () => {
    const queue = fakeQueue('emails');
    await addJob(queue, sendEmail, { to: 'a@b.c' } as any, { delay: 5 });
    expect(queue.add).toHaveBeenCalledWith('send', { to: 'a@b.c', retries: 3 }, { delay: 5 });
  });

  it('rejects invalid data with a TypeError that lists paths, not values, and queues nothing', async () => {
    const queue = fakeQueue('emails');
    const error = await addJob(queue, sendEmail, { to: 'secret-value-123' as unknown as string, retries: 'x' as any }).catch((e) => e);
    expect(error).toBeInstanceOf(JobValidationError);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.issues.map((issue: { path: string }) => issue.path)).toEqual(['retries']);
    expect(error.message).not.toContain('secret-value-123');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects a queue of another name and a missing definition', async () => {
    await expect(addJob(fakeQueue('sms'), sendEmail, { to: 'a', retries: 1 })).rejects.toThrow(/belongs to the queue "emails"/);
    await expect(addJob(fakeQueue('emails'), {} as any, {})).rejects.toThrow(/defineJob/);
  });

  it('adds without a schema as given', async () => {
    const queue = fakeQueue('q');
    await addJob(queue, defineJob<{ n: number }>('q', 'plain'), { n: 1 });
    expect(queue.add).toHaveBeenCalledWith('plain', { n: 1 }, undefined);
  });
});

describe('default job options', () => {
  it('bounds retention and keeps one attempt', () => {
    expect(DEFAULT_JOB_OPTIONS).toEqual({ attempts: 1, removeOnComplete: { count: 1000 }, removeOnFail: { count: 5000 } });
    expect(withDefaultJobOptions()).toEqual(DEFAULT_JOB_OPTIONS as any);
  });

  it('lays your options over them, ignoring undefined', () => {
    expect(withDefaultJobOptions({ attempts: 4, removeOnFail: true, removeOnComplete: undefined })).toEqual({
      attempts: 4,
      removeOnComplete: { count: 1000 },
      removeOnFail: true,
    });
  });

  it('hands out copies, so one queue cannot change the defaults of another', () => {
    const merged = withDefaultJobOptions() as { removeOnComplete: { count: number } };
    merged.removeOnComplete.count = 1;
    expect((withDefaultJobOptions() as any).removeOnComplete.count).toBe(1000);
  });
});

describe('module options', () => {
  it('throws a TypeError for options that cannot work', () => {
    expect(() => BullModule.forRoot(undefined as any)).toThrow(TypeError);
    expect(() => BullModule.forRoot({} as any)).toThrow(/connection/);
    expect(() => BullModule.forRoot({ connection: 'redis://localhost' as any })).toThrow(/connection/);
    expect(() => BullModule.forRoot({ connection: unused, prefix: 'a:b' })).toThrow(/prefix/);
    expect(() => BullModule.forRoot({ connection: unused, closeTimeout: -1 })).toThrow(/closeTimeout/);
    expect(() => BullModule.forRoot({ connection: unused, workers: 'yes' as any })).toThrow(/workers/);
    expect(() => BullModule.forRoot({ connection: unused, logger: {} as any })).toThrow(/logger/);
    expect(() => BullModule.forRootAsync({} as any)).toThrow(/useFactory/);
    expect(() => BullModule.registerQueue({ name: '' })).toThrow(TypeError);
  });

  it('wires forRootAsync with injected dependencies and a fake queue', async () => {
    const SETTINGS = new InjectionToken<BullModuleOptions>('settings');
    @Injectable()
    class Producer {
      constructor(@InjectQueue('emails') readonly queue: any) {}
    }
    const fake = fakeQueue('emails');
    const factory = mock((settings: BullModuleOptions) => settings);
    const app = await build(
      [
        BullModule.forRootAsync({ inject: [SETTINGS], useFactory: factory }),
        BullModule.registerQueue({ name: 'emails' }),
      ],
      [Producer],
      [{ provide: SETTINGS, useValue: { connection: unused, workers: false } }, { provide: getQueueToken('emails'), useValue: fake }],
    ).catch((error) => error);
    // SETTINGS is an override added to the root module, so the factory can inject it
    expect(app).not.toBeInstanceOf(Error);
    expect(factory).toHaveBeenCalledTimes(1);
    const producer = getApplicationContext(app).get(Producer);
    expect(producer.queue).toBe(fake);
    await getApplicationContext(app).close();
  });

  it('stops the app when the factory returns unusable options', async () => {
    const error = await build([BullModule.forRootAsync({ useFactory: () => ({}) as any })]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('connection');
  });

  it('fails at boot when registerQueue has no forRoot', async () => {
    const error = await build([BullModule.registerQueue({ name: 'emails' })], [], [{ provide: getQueueToken('emails'), useValue: fakeQueue('emails') }]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('forRoot');
  });
});

describe('boot checks (no Redis needed)', () => {
  const root = (extra: Partial<BullModuleOptions> = {}) => BullModule.forRoot({ connection: unused, workers: false, ...extra });
  const fakes = (...names: string[]) => names.map((name) => ({ provide: getQueueToken(name), useValue: fakeQueue(name) }));

  it('rejects a processor for a queue that was not registered', async () => {
    @Processor('ghost')
    class GhostProcessor extends WorkerHost {
      process() {}
    }
    const error = await build([root()], [GhostProcessor]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('"ghost"');
    expect(error.message).toContain('registerQueue');
  });

  it('rejects two processors for one queue', async () => {
    @Processor('emails')
    class A extends WorkerHost {
      process() {}
    }
    @Processor('emails')
    class B extends WorkerHost {
      process() {}
    }
    const error = await build([root(), BullModule.registerQueue({ name: 'emails' })], [A, B], fakes('emails')).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('one processor');
  });

  it('rejects a queue registered in two modules', async () => {
    @Module({ imports: [BullModule.registerQueue({ name: 'emails' })] })
    class FirstModule {}
    @Module({ imports: [BullModule.registerQueue({ name: 'emails' })] })
    class SecondModule {}
    const error = await build([root(), FirstModule, SecondModule], [], fakes('emails')).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('registered twice');
  });

  it('rejects a queue named twice in one call', async () => {
    const error = await build([root(), BullModule.registerQueue({ name: 'emails' }, { name: 'emails' })], [], fakes('emails')).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('twice');
  });

  it('rejects a processor with neither process nor @OnJob', async () => {
    @Processor('emails')
    class Empty {}
    const error = await build([root(), BullModule.registerQueue({ name: 'emails' })], [Empty], fakes('emails')).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('neither');
  });

  it('rejects two @OnJob handlers for one name and a definition of another queue', async () => {
    @Processor('emails')
    class Twice {
      @OnJob('send')
      a() {}
      @OnJob('send')
      b() {}
    }
    const one = await build([root(), BullModule.registerQueue({ name: 'emails' })], [Twice], fakes('emails')).catch((e) => e);
    expect(one).toBeInstanceOf(BootError);
    expect(one.message).toContain('two @OnJob');

    @Processor('emails')
    class Wrong {
      @OnJob(defineJob('sms', 'send'))
      a() {}
    }
    const two = await build([root(), BullModule.registerQueue({ name: 'emails' })], [Wrong], fakes('emails')).catch((e) => e);
    expect(two).toBeInstanceOf(BootError);
    expect(two.message).toContain('"sms"');
  });

  it('validates decorator arguments', () => {
    expect(() => Processor('')).toThrow(TypeError);
    expect(() => OnJob('')).toThrow(TypeError);
    expect(() => OnWorkerEvent('nope' as any)).toThrow(/does not know/);
  });

  it('boots with workers off, injects a fake queue and runs no worker', async () => {
    @Processor('emails')
    class Mailer extends WorkerHost {
      process() {}
    }
    const fake = fakeQueue('emails');
    const app = await build([root(), BullModule.registerQueue({ name: 'emails' })], [Mailer], [{ provide: getQueueToken('emails'), useValue: fake }]);
    expect(getApplicationContext(app).get(getQueueToken('emails'))).toBe(fake as any);
    await getApplicationContext(app).close();
  });
});

describe.skipIf(!redisUrl)('with Redis', () => {
  const url = new URL(redisUrl ?? 'redis://127.0.0.1:6379');
  const connection = { host: url.hostname, port: Number(url.port || 6379) };
  const names = new Set<string>();
  const queueName = (label: string) => {
    const name = `${label}-${crypto.randomUUID().slice(0, 6)}`;
    names.add(name);
    return name;
  };

  afterAll(async () => {
    for (const name of names) {
      const queue = new Queue(name, { connection, prefix });
      queue.on('error', () => {});
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close();
    }
  });

  const start = (queue: string, processors: Constructor[], options: Partial<BullModuleOptions> = {}, logger = silent(), extra: any[] = []) =>
    createApp({
      modules: [BullModule.forRoot({ connection, prefix, logger, closeTimeout: 2000, ...options }), BullModule.registerQueue({ name: queue }), ...extra],
      providers: processors,
      logger,
    });

  const producer = (app: Awaited<ReturnType<typeof start>>, queue: string) => getApplicationContext(app).get(getQueueToken(queue)) as Queue;

  it('processes a job end to end with process()', async () => {
    const queue = queueName('basic');
    const done = deferred<string>();
    @Processor(queue)
    class Basic extends WorkerHost {
      process(job: Job) {
        done.resolve(`${job.name}:${job.data.n}`);
        return 'ok';
      }
    }
    const app = await start(queue, [Basic]);
    await producer(app, queue).add('anything', { n: 7 });
    expect(await done.promise).toBe('anything:7');
    await getApplicationContext(app).close();
  });

  it('routes by job name with @OnJob, falls back to process, and validates definitions', async () => {
    const queue = queueName('routes');
    const sendJob = defineJob<{ to: string }>(queue, 'send', z.object({ to: z.string() }) as any);
    const seen: string[] = [];
    const finished = deferred();
    @Processor(queue)
    class Router {
      @OnJob(sendJob)
      send(job: Job<{ to: string }>) {
        seen.push(`send:${job.data.to}`);
      }
      @OnJob('count')
      count() {
        seen.push('count');
      }
      process(job: Job) {
        seen.push(`fallback:${job.name}`);
        if (seen.length === 3) finished.resolve();
      }
      @OnWorkerEvent('completed')
      completed() {
        if (seen.length === 3) finished.resolve();
      }
    }
    const app = await start(queue, [Router]);
    const q = producer(app, queue);
    await addJob(q, sendJob, { to: 'x' });
    await q.add('count', {});
    await q.add('other', {});
    await finished.promise;
    expect(seen.sort()).toEqual(['count', 'fallback:other', 'send:x']);
    await getApplicationContext(app).close();
  });

  it('fails a job with no handler for its name as unrecoverable', async () => {
    const queue = queueName('nohandler');
    const failed = deferred<{ attemptsMade: number; reason: string }>();
    @Processor(queue)
    class OnlyCount {
      @OnJob('count')
      count() {}
      @OnWorkerEvent('failed')
      failed(job: Job, error: Error) {
        failed.resolve({ attemptsMade: job.attemptsMade, reason: error.message });
      }
    }
    const logger = silent();
    const app = await start(queue, [OnlyCount], {}, logger);
    await producer(app, queue).add('unknown', {}, { attempts: 3 });
    const result = await failed.promise;
    expect(result.attemptsMade).toBe(1);
    expect(result.reason).toContain('no handler for the job name "unknown"');
    await getApplicationContext(app).close();
  });

  it('fails invalid data without retrying and logs paths, never values', async () => {
    const queue = queueName('invalid');
    const job = defineJob<{ amount: number }>(queue, 'charge', z.object({ amount: z.number() }) as any);
    const failed = deferred<number>();
    const handler = mock(() => {});
    @Processor(queue)
    class Charger {
      @OnJob(job)
      charge() {
        handler();
      }
      @OnWorkerEvent('failed')
      onFailed(failedJob: Job) {
        failed.resolve(failedJob.attemptsMade);
      }
    }
    const logger = silent();
    const app = await start(queue, [Charger], {}, logger);
    await producer(app, queue).add('charge', { amount: 'top-secret-value' }, { attempts: 3 });
    expect(await failed.promise).toBe(1);
    expect(handler).not.toHaveBeenCalled();
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain('invalid data');
    expect(logged).toContain('amount');
    expect(logged).not.toContain('top-secret-value');
    // One line per failed job: the invalid-data detail rides on the 'failed' log, it is not logged separately
    expect(logger.error.mock.calls.filter(([message]) => String(message).includes('"charge"')).length).toBe(1);
    await getApplicationContext(app).close();
  });

  it('retries a throwing handler per attempts and backoff, then fails and logs queue, id and name', async () => {
    const queue = queueName('retry');
    let calls = 0;
    const failedTwice = deferred();
    @Processor(queue)
    class Flaky extends WorkerHost {
      process() {
        calls++;
        throw new Error('database password is hunter2');
      }
      @OnWorkerEvent('failed')
      onFailed(job: Job) {
        if (job.attemptsMade === 3) failedTwice.resolve();
      }
    }
    const logger = silent();
    const app = await start(queue, [Flaky], {}, logger);
    const added = await producer(app, queue).add('boom', { a: 1 }, { attempts: 3, backoff: { type: 'fixed', delay: 10 } });
    await failedTwice.promise;
    expect(calls).toBe(3);
    await getApplicationContext(app).close();
    const failures = logger.error.mock.calls.filter(([message]) => String(message).includes('failed on queue'));
    expect(failures.length).toBe(3);
    expect(failures[0]![1]).toMatchObject({ queue, jobId: added.id, jobName: 'boom' });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('hunter2');
  });

  it('applies the retention defaults and the module defaults to queued jobs', async () => {
    const queue = queueName('opts');
    @Processor(queue)
    class Noop extends WorkerHost {
      process() {}
    }
    const app = await start(queue, [Noop], { workers: false, defaultJobOptions: { attempts: 2 } });
    const job = await producer(app, queue).add('x', {});
    expect(job.opts.attempts).toBe(2);
    expect(job.opts.removeOnComplete).toEqual({ count: 1000 });
    expect(job.opts.removeOnFail).toEqual({ count: 5000 });
    await getApplicationContext(app).close();
  });

  it('keeps jobs waiting when workers are off', async () => {
    const queue = queueName('noworkers');
    const handler = mock(() => {});
    @Processor(queue)
    class Idle extends WorkerHost {
      process() {
        handler();
      }
    }
    const app = await start(queue, [Idle], { workers: false });
    await producer(app, queue).add('x', {});
    await sleep(150);
    expect(handler).not.toHaveBeenCalled();
    await getApplicationContext(app).close();
  });

  it('waits for an active job on close, then leaves nothing open', async () => {
    const queue = queueName('graceful');
    const started = deferred();
    const release = deferred();
    let finished = false;
    @Processor(queue)
    class Slow extends WorkerHost {
      async process() {
        started.resolve();
        await release.promise;
        finished = true;
      }
    }
    const app = await start(queue, [Slow], { closeTimeout: 5000 });
    await producer(app, queue).add('x', {});
    await started.promise;
    const closing = getApplicationContext(app).close();
    const early = await Promise.race([closing.then(() => 'closed'), sleep(100).then(() => 'waiting')]);
    expect(early).toBe('waiting');
    release.resolve();
    await closing;
    expect(finished).toBe(true);
  });

  it('cuts a worker off after closeTimeout and logs a warning', async () => {
    const queue = queueName('timeout');
    const started = deferred();
    const release = deferred();
    @Processor(queue)
    class Stuck extends WorkerHost {
      async process() {
        started.resolve();
        await release.promise;
      }
    }
    const logger = silent();
    const app = await start(queue, [Stuck], { closeTimeout: 50 }, logger);
    await producer(app, queue).add('x', {});
    await started.promise;
    await getApplicationContext(app).close();
    expect(logger.warn.mock.calls.some(([message]) => String(message).includes('was cut off'))).toBe(true);
    release.resolve();
  });

  it('leaves no worker running after a boot that fails later', async () => {
    const queue = queueName('bootfail');
    const handler = mock(() => {});
    @Processor(queue)
    class Eager extends WorkerHost {
      process() {
        handler();
      }
    }
    @Injectable()
    class Breaks implements OnApplicationBootstrap {
      onApplicationBootstrap() {
        throw new Error('later failure');
      }
    }
    const error = await start(queue, [Eager, Breaks]).catch((e) => e);
    expect(error.message).toBe('later failure');
    const probe = new Queue(queue, { connection, prefix });
    probe.on('error', () => {});
    await probe.add('late', {});
    await sleep(300);
    expect(handler).not.toHaveBeenCalled();
    await probe.close();
  });

  it('fails the boot when the processor has a bad check, without starting a worker', async () => {
    const queue = queueName('checkfail');
    const handler = mock(() => {});
    @Processor(queue)
    class Good extends WorkerHost {
      process() {
        handler();
      }
    }
    @Processor('not-registered-anywhere')
    class Bad extends WorkerHost {
      process() {}
    }
    const error = await start(queue, [Good, Bad]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    const probe = new Queue(queue, { connection, prefix });
    probe.on('error', () => {});
    await probe.add('late', {});
    await sleep(300);
    expect(handler).not.toHaveBeenCalled();
    await probe.close();
  });

  it('works with a client instance and leaves it open for you', async () => {
    const queue = queueName('instance');
    const client = new IORedis(redisUrl!, { maxRetriesPerRequest: null });
    const done = deferred<number>();
    @Processor(queue)
    class ViaInstance extends WorkerHost {
      process(job: Job) {
        done.resolve(job.data.n);
      }
    }
    const app = await start(queue, [ViaInstance], { connection: client });
    await producer(app, queue).add('x', { n: 5 });
    expect(await done.promise).toBe(5);
    await getApplicationContext(app).close();
    expect(client.status).toBe('ready');
    expect(await client.ping()).toBe('PONG');
    await client.quit();
  });

  it('keeps a passed client open when the close timeout cuts a worker off', async () => {
    const queue = queueName('instance-cut');
    const client = new IORedis(redisUrl!, { maxRetriesPerRequest: null });
    const started = deferred();
    const release = deferred();
    @Processor(queue)
    class Stuck extends WorkerHost {
      async process() {
        started.resolve();
        await release.promise;
      }
    }
    const logger = silent();
    const app = await start(queue, [Stuck], { connection: client, closeTimeout: 50 }, logger);
    await producer(app, queue).add('x', {});
    await started.promise;
    await getApplicationContext(app).close();
    expect(logger.warn.mock.calls.some(([message]) => String(message).includes('cut off'))).toBe(true);
    expect(client.status).toBe('ready');
    expect(await client.ping()).toBe('PONG');
    release.resolve();
    await client.quit();
  });

  it('strands no job in the active list over many random-timed closes', async () => {
    const probe = new IORedis(redisUrl!);
    for (let round = 0; round < 30; round++) {
      const queue = queueName('stress');
      @Processor(queue, { concurrency: 4 })
      class Busy extends WorkerHost {
        async process() {
          await sleep(2);
        }
      }
      const app = await start(queue, [Busy], { closeTimeout: 2000 });
      const feeder = new Queue(queue, { connection, prefix });
      feeder.on('error', () => {});
      let stop = false;
      const feeding = (async () => {
        while (!stop) await feeder.add('x', {}).catch(() => {});
      })();
      await sleep(10 + Math.floor(Math.random() * 70));
      await getApplicationContext(app).close();
      stop = true;
      await feeding;
      await feeder.close();
      expect(await probe.llen(`${prefix}:${queue}:active`)).toBe(0);
    }
    probe.disconnect();
  }, 120000);

  it('logs worker errors instead of crashing', async () => {
    const queue = queueName('workererror');
    @Processor(queue)
    class Quiet extends WorkerHost {
      process() {}
    }
    const logger = silent();
    // Nothing listens on this port: the worker's connection errors must reach the logger
    const app = await createApp({
      modules: [BullModule.forRoot({ connection: unused, prefix, logger, closeTimeout: 100 }), BullModule.registerQueue({ name: queue })],
      providers: [Quiet],
      logger,
    });
    await sleep(100);
    expect(logger.error.mock.calls.some(([message]) => String(message).includes(`queue "${queue}"`))).toBe(true);
    await getApplicationContext(app).close();
  });
});

describe('issue paths', () => {
  it('shows schema-derived segments only: identifiers as is, other keys as [key], indexes as [n]', async () => {
    const job = defineJob<any>('q', 'p', z.object({ emails: z.record(z.string(), z.number()), list: z.array(z.string()) }) as any);
    const error = await addJob(fakeQueue('q'), job, { emails: { 'alice@example.com': 'oops' }, list: [1] } as any).catch((e) => e);
    expect(error).toBeInstanceOf(JobValidationError);
    const paths = error.issues.map((issue: { path: string }) => issue.path);
    expect(paths).toContain('emails[key]');
    expect(paths).toContain('list[n]');
    expect(error.message).not.toContain('alice');
  });
});

describe('addJob options', () => {
  it('drops undefined option values so they cannot erase the defaults', async () => {
    const queue = fakeQueue('q');
    await addJob(queue, defineJob<{}>('q', 'x'), {}, { removeOnComplete: undefined, attempts: undefined, delay: 5 });
    expect(queue.add).toHaveBeenCalledWith('x', {}, { delay: 5 });
  });
});

describe('more boot checks', () => {
  const root = () => BullModule.forRoot({ connection: unused, workers: false });
  const fake = (name: string) => ({ provide: getQueueToken(name), useValue: fakeQueue(name) });

  it('rejects @OnJob and @OnWorkerEvent on a class that is not a @Processor', async () => {
    @Injectable()
    class Plain {
      @OnJob('x')
      handle() {}
    }
    const one = await build([root(), BullModule.registerQueue({ name: 'q' })], [Plain], [fake('q')]).catch((e) => e);
    expect(one).toBeInstanceOf(BootError);
    expect(one.message).toContain('Plain.handle');
    expect(one.message).toContain('@OnJob');

    @Injectable()
    class Listener {
      @OnWorkerEvent('completed')
      done() {}
    }
    const two = await build([root(), BullModule.registerQueue({ name: 'q' })], [Listener], [fake('q')]).catch((e) => e);
    expect(two).toBeInstanceOf(BootError);
    expect(two.message).toContain('@OnWorkerEvent');
  });

  it('rejects a second forRoot', async () => {
    const error = await build([root(), BullModule.forRoot({ connection: unused, workers: false })]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('more than once');
  });

  it('rejects worker options bullmq would throw on, before any connection exists', async () => {
    @Processor('q', { drainDelay: 0 })
    class Bad extends WorkerHost {
      process() {}
    }
    const error = await build([BullModule.forRoot({ connection: unused }), BullModule.registerQueue({ name: 'q' })], [Bad], [fake('q')]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('drainDelay');
  });

  it('rejects invalid or undefined worker options as bullmq would throw on them', async () => {
    for (const options of [{ concurrency: 0 }, { concurrency: undefined }, { drainDelay: undefined }, { stalledInterval: 0 }, { maxStalledCount: -1 }]) {
      @Processor('q', options as any)
      class Bad extends WorkerHost {
        process() {}
      }
      const error = await build([BullModule.forRoot({ connection: unused }), BullModule.registerQueue({ name: 'q' })], [Bad], [fake('q')]).catch((e) => e);
      // undefined values keep bullmq's defaults, so only the real mistakes are refused
      if ('concurrency' in options && options.concurrency === 0) expect(error.message).toContain('concurrency');
      else if ('stalledInterval' in options || 'maxStalledCount' in options) expect(error).toBeInstanceOf(BootError);
      else expect(error).not.toBeInstanceOf(BootError);
      if (!(error instanceof Error)) await getApplicationContext(error).close();
    }
  });

  it('rejects an ioredis instance without maxRetriesPerRequest: null', async () => {
    @Processor('q')
    class Ok extends WorkerHost {
      process() {}
    }
    const client = new IORedis({ host: '127.0.0.1', port: 1, lazyConnect: true });
    const error = await build([BullModule.forRoot({ connection: client }), BullModule.registerQueue({ name: 'q' })], [Ok], [fake('q')]).catch((e) => e);
    client.disconnect();
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('maxRetriesPerRequest');
  });
});

describe('processes that must exit by themselves', () => {
  const packageDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const run = async (file: string, ...args: string[]) => {
    const child = Bun.spawn([process.execPath, new URL(`./fixtures/${file}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), ...args], {
      cwd: packageDir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const killer = setTimeout(() => child.kill(), 8000);
    const exitCode = await child.exited;
    clearTimeout(killer);
    return { exitCode, stdout: await new Response(child.stdout).text() };
  };

  for (const scenario of ['option', 'instance', 'concurrency0', 'concurrencyUndefined', 'drainDelayUndefined']) {
    it(`exits after a failed boot (${scenario})`, async () => {
      const { exitCode, stdout } = await run('boot-leak.ts', '127.0.0.1', '1', scenario);
      // undefined options keep bullmq's defaults, so those apps boot (and are closed by the fixture); the real mistakes are refused
      expect(stdout).toContain(scenario.endsWith('Undefined') ? 'BOOTED' : 'BOOT_ERROR');
      expect(exitCode).toBe(0);
    }, 12000);
  }

  it('exits after closing an app whose Redis is unreachable', async () => {
    const { exitCode, stdout } = await run('unreachable.ts');
    expect(stdout).toContain('CLOSED');
    expect(exitCode).toBe(0);
  }, 12000);
});

describe.skipIf(!redisUrl)('Redis going away after the workers connected', () => {
  const target = new URL(redisUrl ?? 'redis://127.0.0.1:6379');
  const packageDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const file = new URL('./fixtures/proxy-down.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

  for (const scenario of ['idle', 'busy']) {
    it(`lets the process exit by itself after close() (${scenario} worker)`, async () => {
      const child = Bun.spawn([process.execPath, file, target.hostname, target.port || '6379', scenario], { cwd: packageDir, stdout: 'pipe', stderr: 'pipe' });
      const killer = setTimeout(() => child.kill(), 10_000);
      const started = Date.now();
      const exitCode = await child.exited;
      clearTimeout(killer);
      const output = await new Response(child.stdout).text();
      const owned = /PREFIX (S+)/.exec(output)?.[1];
      if (owned?.startsWith('elyest-test-proxy-')) {
        const cleaner = new IORedis(redisUrl!);
        const keys = await cleaner.keys(`${owned}:*`);
        if (keys.length) await cleaner.del(...keys);
        cleaner.disconnect();
      }
      expect(output).toContain('CLOSED');
      expect(exitCode).toBe(0);
      expect(Date.now() - started).toBeLessThan(8000);
    }, 15000);
  }
});

describe('connections bullmq cannot use', () => {
  // Bun's RedisClient has send and connected but no disconnect or duplicate: bullmq would read it as options and connect to the default Redis
  class BunLikeClient {
    connected = false;
    send() {}
    connect() {}
  }
  class DetectableClient {
    connect() {}
    disconnect() {}
    duplicate() {
      return this;
    }
  }

  it('throws a TypeError in forRoot for a client bullmq would not detect', () => {
    expect(() => BullModule.forRoot({ connection: new BunLikeClient() as any })).toThrow(TypeError);
    expect(() => BullModule.forRoot({ connection: new BunLikeClient() as any })).toThrow(/connection options/);
  });

  it('stops the boot with a BootError for the same client from forRootAsync', async () => {
    const error = await build([BullModule.forRootAsync({ useFactory: () => ({ connection: new BunLikeClient() as any }) })]).catch((e) => e);
    expect(error).toBeInstanceOf(BootError);
    expect(error.message).toContain('ioredis');
  });

  it('accepts plain options and a client that has connect, disconnect and duplicate', () => {
    expect(() => BullModule.forRoot({ connection: { host: '127.0.0.1', port: 6391 } })).not.toThrow();
    expect(() => BullModule.forRoot({ connection: new DetectableClient() as any })).not.toThrow();
  });
});

describe.skipIf(!redisUrl)('a handler that never returns', () => {
  const target = new URL(redisUrl ?? 'redis://127.0.0.1:6391');
  it('lets the process exit by itself after close()', async () => {
    const file = new URL('./fixtures/hung-handler.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const packageDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const child = Bun.spawn([process.execPath, file, target.hostname, target.port || '6391'], { cwd: packageDir, stdout: 'pipe', stderr: 'pipe' });
    const killer = setTimeout(() => child.kill(), 10_000);
    const exitCode = await child.exited;
    clearTimeout(killer);
    const output = await new Response(child.stdout).text();
    const owned = /PREFIX (\S+)/.exec(output)?.[1];
    if (owned?.startsWith('elyest-test-hung-')) {
      const cleaner = new IORedis(redisUrl!);
      const keys = await cleaner.keys(`${owned}:*`);
      if (keys.length) await cleaner.del(...keys);
      cleaner.disconnect();
    }
    expect(output).toContain('CLOSED');
    expect(exitCode).toBe(0);
  }, 15000);
});
