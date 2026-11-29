# Queues

`@elyest/bullmq` runs durable background jobs on [BullMQ](https://docs.bullmq.io): a provider adds a job to a queue, Redis stores it, and a worker (in this process or another) runs it, with retries and backoff. Use it for work that must survive a restart or should not block a request: emails, exports, webhooks, imports. It needs Redis. For in-memory reactions inside one process, see [Events](Events); for jobs on a clock, see [Scheduling](Scheduling).

```sh
bun add @elyest/bullmq bullmq ioredis
```

`bullmq` is a peer dependency. When you give it connection options (`{ host, port }`), BullMQ loads `ioredis`, so install it. You can also pass an ioredis client instance as the connection.

```ts
import { Injectable, Module, createApp } from '@elyest/core';
import { BullModule, InjectQueue, OnJob, Processor, addJob, defineJob } from '@elyest/bullmq';
import type { Job, Queue } from 'bullmq';
import { z } from 'zod';

export const sendEmail = defineJob<{ to: string }>('emails', 'send', z.object({ to: z.string().email() }));

@Processor('emails')
export class EmailProcessor {
  @OnJob(sendEmail)
  async send(job: Job<{ to: string }>) {
    console.log(`sending to ${job.data.to}`);
  }
}

@Injectable()
export class Signup {
  constructor(@InjectQueue('emails') private readonly emails: Queue) {}

  welcome(to: string) {
    return addJob(this.emails, sendEmail, { to });
  }
}

@Module({ imports: [BullModule.registerQueue({ name: 'emails' })], providers: [EmailProcessor, Signup] })
class MailModule {}

const app = await createApp({
  modules: [BullModule.forRoot({ connection: { host: '127.0.0.1', port: 6379 } }), MailModule],
});
```

`BullModule.forRoot` is global. `registerQueue` provides the queue in `MailModule` (and in modules that import it). The `@Processor` class is an ordinary provider: list it in a module's `providers`. When the app starts, a worker is created for it. When the app stops, the worker finishes its active jobs and the queues close.

## Connections

`connection` is required and is passed to BullMQ as is. elyest never reads environment variables: build it from your configuration.

```ts
BullModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({ connection: { host: config.get('REDIS_HOST'), port: 6379 } }),
});
```

| You pass | What BullMQ does | Who closes it |
| --- | --- | --- |
| Options (`{ host, port, ... }`) | Each queue and each worker opens its own ioredis connections, and forces `maxRetriesPerRequest: null` on the blocking ones. | BullMQ, when the queue or worker closes. |
| A client instance | A queue uses your client as is. A worker duplicates it for its blocking connection. | BullMQ closes only the duplicates. elyest never closes or disconnects your client, not even when a close times out. You close it, after the app has closed. |

An ioredis instance used by workers needs `maxRetriesPerRequest: null`. With the default, creating the worker fails and the app stops at boot with a `BootError`. BullMQ treats an object as a client instance only when it has `connect`, `disconnect` and `duplicate` methods (ioredis does); anything else is read as connection options. Bun's built-in `RedisClient` has no `disconnect` and no synchronous `duplicate`, so BullMQ would silently connect to the default Redis on `127.0.0.1:6379`. `BullModule` therefore refuses it (and any other client BullMQ would not detect): a `TypeError` from `forRoot`, a `BootError` from `forRootAsync`. node-redis clients are not tested with this module.

The module never opens a connection of its own: what BullMQ opens for a queue or worker is closed by the shutdown hooks, also after a failed boot. A prefix (`prefix`, default `bull`) keeps the keys of several apps apart on one Redis.

## Registering queues and producing jobs

`BullModule.registerQueue({ name, ...queueOptions })` accepts several queues at once and takes any BullMQ queue option except `connection` and `prefix`. Inject a queue with `@InjectQueue(name)` or `@Inject(getQueueToken(name))`, and use it as any BullMQ `Queue`:

```ts
await this.emails.add('send', { to: 'a@example.com' }, { delay: 60_000, attempts: 5 });
```

A queue name can be registered once in the whole app. To use a queue in several modules, export it from the module that registers it. Names cannot be empty or contain `:`.

## Typed jobs and validation

`defineJob<T>(queue, name, schema?)` returns a frozen definition that carries the data type. `addJob(queue, definition, data, options?)` checks `data` against the type, and against the schema when there is one, before it is queued. The schema is anything with a zod-style `safeParse`. What is stored is the parsed value, so defaults and transforms apply.

Invalid data makes `addJob` reject with a `JobValidationError`, a `TypeError` that lists the `issues` (`path`, `code`, `message`). Its message names paths and codes, never values. A path shows a segment only when it is a plain identifier (letters, digits, `_`, `$`, at most 64 characters, not starting with a digit); any other key is written `[key]` and an array index `[n]`, so `emails['alice@example.com']` reads `emails[key]`. A record key that looks like an identifier is still shown. `message` in each issue is the schema's own text and can echo a value: do not log it. Nothing is queued. Passing a queue whose name differs from the definition's is a `TypeError` too.

On the worker side, `@OnJob(definition)` validates `job.data` again before the handler runs, because a job in Redis may have been written by another version or another app. Invalid data fails the job with BullMQ's `UnrecoverableError`, so it is not retried even when `attempts` is higher than 1. The log has the queue, the job id and name, and the path and code of each issue, never the values.

## Processors and job names

`@Processor(queue, workerOptions?)` marks a provider class as the worker of a queue. `workerOptions` is any BullMQ worker option except `connection`, `prefix` and `autorun` (for example `concurrency`, `limiter`, `lockDuration`). A class has two ways to receive jobs, which can be combined:

- `@OnJob(nameOrDefinition)` on a method handles the jobs with that name. It can be applied several times to one method.
- `process(job)` handles every other job. Extend `WorkerHost` to have it typed.

When both match, `@OnJob` wins. A job whose name has no `@OnJob` handler and no `process` method fails as unrecoverable, with a message naming the job.

```ts
@Processor('reports', { concurrency: 4 })
export class ReportProcessor extends WorkerHost {
  @OnJob('daily')
  daily(job: Job) {}

  process(job: Job) {
    // every other job name
  }
}
```

The processor is a normal provider: inject services in its constructor. It does not need `@Injectable()`.

## Retries, backoff and retention

Each queue gets these job options, with your `defaultJobOptions` (in `forRoot`, then in the queue's own options, then in `add`) laid over them one level deep (a later level replaces a whole option, it does not merge inside it):

| Option | Default | Why |
| --- | --- | --- |
| `attempts` | `1` | A job is not retried unless you say so. |
| `removeOnComplete` | `{ count: 1000 }` | BullMQ alone keeps every completed job for ever. |
| `removeOnFail` | `{ count: 5000 }` | Same for failed jobs, kept longer so you can inspect them. |

`DEFAULT_JOB_OPTIONS` is the frozen constant, and `withDefaultJobOptions(options)` returns the merge, so you can see what a queue will use. Retries use BullMQ's `attempts` and `backoff`:

```ts
await emails.add('send', data, { attempts: 5, backoff: { type: 'exponential', delay: 1000 } });
```

`addJob` drops options whose value is `undefined`, so they keep the defaults. A raw `queue.add(name, data, { attempts: undefined })` does not: BullMQ merges with `Object.assign`, so the `undefined` erases the default (here `attempts` would become 0 and the job would never be retried or removed). Leave such keys out.

A handler that throws is retried until `attempts` is used up, then the job moves to the failed set. Throw BullMQ's `UnrecoverableError` to skip the remaining attempts.

## Worker events and logging

Worker `error` events and failed jobs go to the module's `logger` (default `console`) and never crash the process. A failed job is logged with the queue, the job id and name, the attempt number and the error class, not the error message or the data (they can hold secrets). Each failed attempt logs once, and a job that failed because its data is invalid logs one line too (with the paths and codes of the issues).

`@OnWorkerEvent(event)` on a processor method listens to a worker event: `'active'`, `'completed'`, `'failed'`, `'progress'`, `'stalled'`, `'drained'`, `'error'`, `'paused'`, `'resumed'`, `'ready'`, `'closing'` or `'closed'`. The method receives what BullMQ emits (`completed(job, result)`, `failed(job, error)`). A listener that throws or rejects is logged.

```ts
@OnWorkerEvent('completed')
done(job: Job) {
  this.metrics.increment(`jobs.${job.name}`);
}
```

## Shutdown

When the app stops (`onModuleDestroy`), each worker uses BullMQ's own graceful close while its connections are up: it stops taking jobs and finishes the jobs it is running, including one it has already fetched but not started, so no job is left stranded in the active list. If that takes longer than `closeTimeout` (default 30 s), a warning is logged, the worker's own connections are cut and the shutdown goes on. The handler that was still running is not interrupted. Once its lock expires BullMQ sees the job as stalled and runs it again (or fails it, after `maxStalledCount` stalls), so handlers should be safe to run twice. Set `closeTimeout: Infinity` to wait for ever.

When Redis is unreachable at that moment a graceful close would wait for ever, so the worker is closed with force instead, waiting at most 5 seconds (not configurable), and nothing waits for running handlers.

When Redis goes away after the workers connected, the graceful close cannot finish: it waits `closeTimeout`, logs a warning, cuts the worker's connections and the shutdown goes on. Once the app has stopped, the process can exit by itself, also when a handler was still running. It is tested with a connection that is cut while a job runs, and with a handler that never returns while Redis is up. After the cut-off the worker's lock renewal and stalled-check timers are stopped too, so the job's lock expires and BullMQ treats it as stalled.

Queues close in `onApplicationShutdown`, each waiting at most `closeTimeout`, which bounds a shutdown while Redis is unreachable; on timeout a queue that owns its connections is disconnected. A client instance you passed stays open in every case, including after a timeout: it is the main connection of your queues and workers, so elyest cuts only the blocking connection BullMQ duplicated for a worker. Close your client yourself afterwards. If the boot fails, the same hooks run, so no worker keeps processing and no connection stays open.

BullMQ's `Worker` constructor can throw after it has opened connections that nothing can reach. elyest checks what makes it throw before it calls the constructor, so these fail with a `BootError` and open nothing: the worker options `concurrency` (a finite number >= 1), `drainDelay` (> 0), `stalledInterval` (> 0), `maxStalledCount` (>= 0) and `maxStartedAttempts` (>= 0), and `maxRetriesPerRequest` of an ioredis instance. Options whose value is `undefined` are ignored, so an option read from a missing setting keeps BullMQ's default. A throw for any other reason inside BullMQ cannot be cleaned up by elyest.

Workers start in `onApplicationBootstrap`, after the boot checks of every queue and processor have passed.

## Testing

Queues are normal providers, so replace them with a fake and no Redis is needed:

```ts
const emails = { name: 'emails', add: async () => ({ id: '1' }) };
const app = await createTestingApp({
  modules: [BullModule.forRoot({ connection: { host: '127.0.0.1', port: 6379 }, workers: false }), MailModule],
  overrides: [{ provide: getQueueToken('emails'), useValue: emails }],
});
```

`workers: false` starts no worker, so processors are discovered and checked but run nothing. Test a processor's handler by calling its method with a fake job. See [Testing](Testing). To test the whole path, run a Redis used only for tests, give each test run its own `prefix` and queue names, and clean up with `queue.obliterate({ force: true })`.

## Options

`BullModule.forRoot(options)` and the object `forRootAsync`'s `useFactory` returns:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `connection` | `ConnectionOptions` | required | BullMQ connection options or a Redis client instance. |
| `prefix` | `string` | `'bull'` | Redis key prefix for every queue. No `:`. |
| `defaultJobOptions` | `DefaultJobOptions` | see [Retries, backoff and retention](#retries-backoff-and-retention) | Laid over the defaults for every queue. |
| `workers` | `boolean` | `true` | Start the workers of `@Processor` classes. Use `false` in a producer-only app. |
| `closeTimeout` | `number` | `30000` | Milliseconds to wait for active jobs, and for each queue to close, at shutdown. |
| `logger` | `Logger` | `console` | Receives `error` and `warn` calls. |

`forRootAsync` also takes `imports` (modules the factory needs) and `inject` (tokens passed to `useFactory`).

## Errors and boot checks

A `TypeError` is thrown when the module is declared with options that cannot work: no `connection` or a client BullMQ cannot use, a `prefix` with `:`, a negative `closeTimeout`, a `logger` without `error` and `warn`, an empty queue name or job name, or an unknown `@OnWorkerEvent` event.

`createApp` rejects with a `BootError` when:

- `forRootAsync`'s factory returns invalid options (including a `connection` that BullMQ cannot use);
- `registerQueue` is used without `forRoot` or `forRootAsync`;
- a queue name is registered twice, in one call or in two modules;
- a `@Processor` names a queue that no `registerQueue` registered;
- two processors serve the same queue;
- a processor has neither a `process` method nor any `@OnJob` handler;
- a processor has two `@OnJob` handlers for one job name, or one for a definition of another queue;
- `forRoot` or `forRootAsync` is imported more than once;
- a method has `@OnJob` or `@OnWorkerEvent` but its class is not a `@Processor` provider (it would never run);
- a worker cannot be created: invalid worker options, or an ioredis instance without `maxRetriesPerRequest: null`.

Everything that can be checked is checked before the first worker starts. `addJob` rejects with `JobValidationError` or `TypeError` as described in [Typed jobs and validation](#typed-jobs-and-validation).
