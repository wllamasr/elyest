import 'reflect-metadata';
import {
  BootError,
  DiscoveryService,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  createDecorator,
  optional,
  type DynamicModule,
  type ModuleImport,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type Logger,
  type Provider,
  type SchemaLike,
  type Token,
} from '@elyest/core';
import { Queue, UnrecoverableError, Worker, type ConnectionOptions, type DefaultJobOptions, type Job, type JobsOptions, type QueueOptions, type WorkerOptions } from 'bullmq';

/* ------------------------------------------------------------- options */

/** The job options every queue gets unless you set them: bounded retention (the newest 1000 completed and 5000 failed jobs) and one attempt. */
export const DEFAULT_JOB_OPTIONS: Readonly<DefaultJobOptions> = Object.freeze({
  attempts: 1,
  removeOnComplete: Object.freeze({ count: 1000 }),
  removeOnFail: Object.freeze({ count: 5000 }),
});

/** The defaults of `DEFAULT_JOB_OPTIONS` with `options` laid over them (shallow, `undefined` values ignored): what a queue uses as `defaultJobOptions`. */
export function withDefaultJobOptions(options: DefaultJobOptions = {}): DefaultJobOptions {
  const merged: Record<string, unknown> = {
    attempts: DEFAULT_JOB_OPTIONS.attempts,
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 },
  };
  for (const [key, value] of Object.entries(options ?? {})) if (value !== undefined) merged[key] = value;
  return merged as DefaultJobOptions;
}

/** Options of `BullModule.forRoot`. */
export interface BullModuleOptions {
  /** How to reach Redis: bullmq connection options (`{ host, port, ... }`) or a client instance (ioredis, node-redis or Bun's `RedisClient`). Required. */
  connection: ConnectionOptions;
  /** Redis key prefix shared by every queue. Default `'bull'`. */
  prefix?: string;
  /** Laid over `DEFAULT_JOB_OPTIONS` for every queue (a queue's own `defaultJobOptions` is laid over these). */
  defaultJobOptions?: DefaultJobOptions;
  /** Start the workers of `@Processor` providers. Set `false` in an app that only produces jobs. Default `true`. */
  workers?: boolean;
  /** Milliseconds to wait for active jobs when the app stops before the worker is cut off. `Infinity` waits for ever. Default `30000`. */
  closeTimeout?: number;
  /** Where worker, queue and job failures go. Default: `console`. */
  logger?: Logger;
}

/** Options of `BullModule.forRootAsync`. */
export interface BullModuleAsyncOptions {
  /** Modules whose exports `useFactory` needs (a global `ConfigModule` needs no import). */
  imports?: ModuleImport[];
  /** Tokens passed to `useFactory`, in order. */
  inject?: Token[];
  /** Builds the module options, e.g. from `ConfigService`. May be async. */
  useFactory: (...deps: any[]) => BullModuleOptions | Promise<BullModuleOptions>;
}

/** A queue to register: its name and any bullmq queue option except the connection and the prefix, which come from `forRoot`. */
export type QueueRegistration = { name: string } & Omit<QueueOptions, 'connection' | 'prefix'>;

/** Options of `@Processor`: any bullmq worker option except the connection, the prefix and `autorun`. */
export type ProcessorOptions = Omit<WorkerOptions, 'connection' | 'prefix' | 'autorun'>;

interface ResolvedOptions {
  connection: ConnectionOptions;
  prefix: string;
  defaultJobOptions: DefaultJobOptions;
  workers: boolean;
  closeTimeout: number;
  logger: Logger;
}

const consoleLogger: Logger = {
  error: (message, meta) => console.error(message, ...(meta === undefined ? [] : [meta])),
  warn: (message, meta) => console.warn(message, ...(meta === undefined ? [] : [meta])),
};

const BULL_OPTIONS = new InjectionToken<ResolvedOptions>('elyest:bullmq:options');

/** Checks and completes the options; `fail` builds the error to throw (a `TypeError` at declaration, a `BootError` from a factory). */
function resolveOptions(options: unknown, fail: (message: string) => Error): ResolvedOptions {
  if (options === null || typeof options !== 'object') throw fail('BullModule needs an options object with a "connection"');
  const raw = options as BullModuleOptions;
  if (raw.connection === null || typeof raw.connection !== 'object') {
    throw fail('BullModule option "connection" is required: pass bullmq connection options ({ host, port }) or a Redis client instance');
  }
  if (raw.prefix !== undefined && (typeof raw.prefix !== 'string' || raw.prefix === '' || raw.prefix.includes(':'))) {
    throw fail('BullModule option "prefix" must be a non-empty string without ":"');
  }
  if (raw.workers !== undefined && typeof raw.workers !== 'boolean') throw fail('BullModule option "workers" must be a boolean');
  if (raw.closeTimeout !== undefined && (typeof raw.closeTimeout !== 'number' || Number.isNaN(raw.closeTimeout) || raw.closeTimeout < 0)) {
    throw fail('BullModule option "closeTimeout" must be a number of milliseconds >= 0 (or Infinity)');
  }
  if (raw.defaultJobOptions !== undefined && (raw.defaultJobOptions === null || typeof raw.defaultJobOptions !== 'object')) {
    throw fail('BullModule option "defaultJobOptions" must be an object');
  }
  if (isClientInstance(raw.connection)) {
    // The same test as bullmq's isRedisInstance (6.7.10, utils/index.js): anything else is read as plain options and would connect to 127.0.0.1:6379
    const api = raw.connection as unknown as Record<string, unknown>;
    if (!['connect', 'disconnect', 'duplicate'].every((name) => typeof api[name] === 'function')) {
      throw fail(
        'BullModule option "connection" is a client bullmq cannot use (it needs connect, disconnect and duplicate; the RedisClient of Bun does not have them): ' +
          'pass connection options ({ host, port, ... }) or an ioredis instance',
      );
    }
  }
  const logger = raw.logger ?? consoleLogger;
  if (typeof logger?.error !== 'function' || typeof logger?.warn !== 'function') {
    throw fail('BullModule option "logger" must have "error" and "warn" functions');
  }
  return {
    connection: raw.connection,
    prefix: raw.prefix ?? 'bull',
    defaultJobOptions: withDefaultJobOptions(raw.defaultJobOptions),
    workers: raw.workers ?? true,
    closeTimeout: raw.closeTimeout ?? 30_000,
    logger,
  };
}

/* -------------------------------------------------------------- tokens */

const queueTokens = new Map<string, InjectionToken<Queue>>();
const recordTokens = new Map<string, InjectionToken<QueueRecord>>();

function checkQueueName(name: unknown, what: string): asserts name is string {
  if (typeof name !== 'string' || name === '') throw new TypeError(`${what} must be a non-empty string`);
  if (name.includes(':')) throw new TypeError(`${what} "${name}" cannot contain ":"`);
}

/** The token a queue is provided under (the same on every call), for `@Inject` or test overrides. */
export function getQueueToken(name: string): InjectionToken<Queue> {
  checkQueueName(name, 'A queue name');
  let token = queueTokens.get(name);
  if (!token) queueTokens.set(name, (token = new InjectionToken<Queue>(`Queue<${name}>`)));
  return token;
}

/** Injects a queue registered with `BullModule.registerQueue`: `constructor(@InjectQueue('emails') emails: Queue)`. */
export function InjectQueue(name: string): ParameterDecorator {
  return Inject(getQueueToken(name));
}

const getRecordToken = (name: string): InjectionToken<QueueRecord> => {
  let token = recordTokens.get(name);
  if (!token) recordTokens.set(name, (token = new InjectionToken<QueueRecord>(`elyest:bullmq:queue-record:${name}`)));
  return token;
};

/* --------------------------------------------------------- typed jobs */

/** A job kind: the queue it belongs to, its name and the type (and optional schema) of its data. Create it with `defineJob`. */
export interface JobDefinition<T = unknown> {
  readonly queue: string;
  readonly name: string;
  readonly schema?: SchemaLike<T>;
  /** Type-level only: it carries the data type and never exists at runtime. */
  readonly __data?: T;
}

/**
 * Declares a job kind: `const sendEmail = defineJob<{ to: string }>('emails', 'send', schema)`. With a schema, `addJob` validates the data
 * before it is queued and `@OnJob(sendEmail)` validates it again before the handler runs.
 */
export function defineJob<T = unknown>(queue: string, name: string, schema?: SchemaLike<T>): JobDefinition<T> {
  checkQueueName(queue, 'A job queue name');
  if (typeof name !== 'string' || name === '') throw new TypeError('A job name must be a non-empty string');
  if (schema !== undefined && typeof schema?.safeParse !== 'function') throw new TypeError(`The schema of job "${name}" needs a safeParse function`);
  return Object.freeze({ queue, name, schema }) as JobDefinition<T>;
}

/** One problem found in job data: where it is (see `path`) and what rule it broke. `message` is the schema's own text and can echo a value. */
export interface JobDataIssue {
  /** Safe to log: a segment is shown only when it is a plain identifier; other keys read `[key]` and array indexes `[n]`. */
  path: string;
  code?: string;
  message: string;
}

/** Thrown by `addJob` (a `TypeError`) when the data does not match the schema of the job definition. Nothing is queued. */
export class JobValidationError extends TypeError {
  readonly issues: JobDataIssue[];

  /** Builds the error for the job `job`. The message lists the (sanitised) paths and rule codes of `issues`, never data values. */
  constructor(job: string, issues: JobDataIssue[]) {
    const where = issues.map((issue) => `${issue.path || '(root)'}${issue.code ? ` [${issue.code}]` : ''}`).join(', ');
    super(`Job "${job}" has invalid data: ${where || 'schema rejected it'}`);
    this.name = 'JobValidationError';
    this.issues = issues;
  }
}

/** What `addJob` needs from a queue: a bullmq `Queue` fits, and so does a test fake. */
export interface QueueLike {
  readonly name?: string;
  add(name: string, data: any, options?: JobsOptions): Promise<any>;
}

const SAFE_SEGMENT = /^[A-Za-z_$][\w$]{0,63}$/;

/**
 * Renders an issue path without data-derived text: a segment is shown as is only when it is a plain identifier, any other key as `[key]`, an array
 * index as `[n]`. A record key that happens to look like an identifier is still shown, so treat paths as low-sensitivity, not secret-free.
 */
function renderPath(path: readonly PropertyKey[] = []): string {
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'number') out += '[n]';
    else if (typeof segment === 'string' && SAFE_SEGMENT.test(segment)) out += out ? `.${segment}` : segment;
    else out += '[key]';
  }
  return out;
}

const describeIssues = (error: { issues?: Array<{ path?: PropertyKey[]; message: string; code?: string }> }): JobDataIssue[] =>
  (error.issues ?? []).map((issue) => ({ path: renderPath(issue.path), code: issue.code, message: String(issue.message) }));

/** Drops `undefined` entries: bullmq merges job options with `Object.assign`, where an `undefined` would erase a default. */
const definedOptions = (options: JobsOptions | undefined): JobsOptions | undefined =>
  options === undefined || options === null
    ? undefined
    : (Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as JobsOptions);

/**
 * Adds a job of a definition to a queue. The data is validated with the schema first (a `JobValidationError`, nothing queued) and the parsed
 * value (with the schema's defaults and transforms) is what is stored. A queue of another name than the definition's is a `TypeError`.
 * `undefined` option values are dropped so they keep the queue's defaults (a raw `queue.add` with `undefined` values erases them: bullmq merges with `Object.assign`).
 */
export function addJob<T>(queue: QueueLike, definition: JobDefinition<T>, data: T, options?: JobsOptions): Promise<Job<T>> {
  try {
    if (!definition || typeof definition.name !== 'string' || typeof definition.queue !== 'string') {
      throw new TypeError('addJob() needs a job definition made by defineJob()');
    }
    if (typeof queue?.name === 'string' && queue.name !== definition.queue) {
      throw new TypeError(`Job "${definition.name}" belongs to the queue "${definition.queue}", not "${queue.name}"`);
    }
    let value: unknown = data;
    if (definition.schema) {
      const result = definition.schema.safeParse(data);
      if (!result.success) throw new JobValidationError(definition.name, describeIssues(result.error));
      value = result.data;
    }
    return queue.add(definition.name, value, definedOptions(options)) as Promise<Job<T>>;
  } catch (error) {
    return Promise.reject(error);
  }
}

/* --------------------------------------------------------- decorators */

/** What a processor class can implement for typing: `process` receives every job that has no `@OnJob` method of its name. */
export abstract class WorkerHost<Data = any, Result = any> {
  abstract process(job: Job<Data, Result>): Promise<Result> | Result;
}

interface ProcessorMetadata {
  queue: string;
  options: ProcessorOptions;
}

interface OnJobEntry {
  name: string;
  queue?: string;
  schema?: SchemaLike<any>;
}

const WORKER_EVENTS = [
  'active',
  'closed',
  'closing',
  'completed',
  'drained',
  'error',
  'failed',
  'paused',
  'progress',
  'ready',
  'resumed',
  'stalled',
] as const;

/** The worker events `@OnWorkerEvent` can listen to. */
export type WorkerEventName = (typeof WORKER_EVENTS)[number];

const processorMetadata = createDecorator<ProcessorMetadata>('bullmq-processor');
const onJobMetadata = createDecorator<OnJobEntry[]>('bullmq-on-job');
const onWorkerEventMetadata = createDecorator<WorkerEventName[]>('bullmq-on-worker-event');

/**
 * Marks a provider class as the worker of a queue (the queue must be registered with `registerQueue`). It handles jobs with `@OnJob` methods and,
 * for every other job name, with its `process(job)` method. One processor per queue. The class is injectable without `@Injectable()`.
 */
export function Processor(queue: string, options: ProcessorOptions = {}): ClassDecorator {
  checkQueueName(queue, 'The queue name of @Processor');
  if (options === null || typeof options !== 'object') throw new TypeError('@Processor options must be an object');
  return (target) => {
    Injectable()(target);
    processorMetadata({ queue, options })(target);
  };
}

/**
 * Marks a processor method as the handler of the jobs with a given name (a string or a `defineJob` definition). It can be applied several times
 * to one method. A definition with a schema makes the job data validated before the handler runs: invalid data fails the job without retries.
 * When both an `@OnJob` method and `process` match, the `@OnJob` method runs.
 */
export function OnJob(job: string | JobDefinition<any>): MethodDecorator {
  const entry: OnJobEntry =
    typeof job === 'string' ? { name: job } : { name: job?.name, queue: job?.queue, schema: job?.schema };
  if (typeof entry.name !== 'string' || entry.name === '') throw new TypeError('@OnJob needs a job name or a definition made by defineJob()');
  return (target, propertyKey, descriptor) => {
    const handler = descriptor?.value as Function | undefined;
    if (typeof handler !== 'function') throw new TypeError('@OnJob belongs on a method');
    const existing: OnJobEntry[] = Reflect.getMetadata(onJobMetadata.key, handler) ?? [];
    onJobMetadata([...existing, entry])(target, propertyKey, descriptor);
  };
}

/** Marks a processor method as a listener of a worker event (`'completed'`, `'failed'`, ...). It receives the arguments bullmq emits. */
export function OnWorkerEvent(event: WorkerEventName): MethodDecorator {
  if (!WORKER_EVENTS.includes(event)) throw new TypeError(`@OnWorkerEvent does not know the event "${String(event)}"`);
  return (target, propertyKey, descriptor) => {
    const handler = descriptor?.value as Function | undefined;
    if (typeof handler !== 'function') throw new TypeError('@OnWorkerEvent belongs on a method');
    const existing: WorkerEventName[] = Reflect.getMetadata(onWorkerEventMetadata.key, handler) ?? [];
    onWorkerEventMetadata([...existing, event])(target, propertyKey, descriptor);
  };
}

/* ------------------------------------------------------------ runtime */

/** What `registerQueue` knows about one queue; workers read their connection and prefix from here. */
class QueueRecord {
  constructor(
    readonly name: string,
    readonly connection: ConnectionOptions,
    readonly prefix: string,
  ) {}
}

const describeError = (error: unknown): string => {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return '[unprintable value]';
  }
};

interface Route {
  handler: Function;
  schema?: SchemaLike<any>;
}

/** Longest wait for the forced close of a worker, which normally takes a few milliseconds. */
const FORCE_CLOSE_LIMIT_MS = 5000;

/** Whether `connection` is a client instance (ioredis, node-redis, Bun's `RedisClient`) rather than plain connection options. */
const isClientInstance = (connection: unknown): boolean => {
  if (connection === null || typeof connection !== 'object') return false;
  const proto = Object.getPrototypeOf(connection);
  return proto !== Object.prototype && proto !== null;
};

/** A copy without `undefined` values: bullmq merges worker options with `Object.assign`, where an `undefined` would replace its own default. */
const withoutUndefined = <T extends object>(options: T | undefined): T =>
  Object.fromEntries(Object.entries(options ?? {}).filter(([, value]) => value !== undefined)) as T;

/**
 * The reasons bullmq's `Worker` constructor would throw, found before it is called: it throws after it has opened connections that nothing can
 * reach and close. Returns a reason, or `undefined` when the worker can be built. `options` must already be free of `undefined` values.
 *
 * The list is every `throw` reachable after `super()` in `Worker`'s constructor in bullmq 6.7.10 (`classes/worker.js`): `maxStalledCount`,
 * `maxStartedAttempts`, `stalledInterval`, `drainDelay` and the `concurrency` setter. The other throws there need a sandboxed processor (a file
 * path or URL), which elyest never passes, or happen before `super()` (no connection yet). `lockDuration` is not checked by bullmq. On top of it,
 * an ioredis instance with a `maxRetriesPerRequest` is refused by the blocking connection. Check this list again when bullmq is upgraded.
 */
function workerProblem(options: ProcessorOptions, connection: unknown): string | undefined {
  const merged = { drainDelay: 5, concurrency: 1, stalledInterval: 30000, maxStalledCount: 1, ...options } as Record<string, unknown>;
  const { drainDelay, concurrency, stalledInterval, maxStalledCount, maxStartedAttempts } = merged;
  if (typeof maxStalledCount !== 'number' || maxStalledCount < 0) return 'maxStalledCount must be a number >= 0';
  if (typeof maxStartedAttempts === 'number' && maxStartedAttempts < 0) return 'maxStartedAttempts must be >= 0';
  if (typeof stalledInterval !== 'number' || stalledInterval <= 0) return 'stalledInterval must be a number > 0';
  if (typeof drainDelay !== 'number' || drainDelay <= 0) return 'drainDelay must be a number > 0';
  if (typeof concurrency !== 'number' || concurrency < 1 || !Number.isFinite(concurrency)) return 'concurrency must be a finite number >= 1';
  const client = connection as { options?: { maxRetriesPerRequest?: unknown }; duplicate?: unknown };
  if (isClientInstance(connection) && typeof client.duplicate === 'function' && client.options?.maxRetriesPerRequest) {
    return 'a Redis client used by workers must be created with maxRetriesPerRequest: null';
  }
  return undefined;
}

/** Whether the worker's own connections are up, so that a graceful `close()` can finish (it hangs on the fetch loop while Redis is unreachable). */
function isConnected(worker: Worker): boolean {
  type Link = { status?: string; _client?: { status?: string } } | undefined;
  const backend = worker.getBackend() as unknown as { connection?: Link; blockingConnection?: Link };
  const up = (link: Link) => link?.status === 'ready' && (link._client?.status === undefined || link._client.status === 'ready');
  return up(backend.connection) && (backend.blockingConnection === undefined || up(backend.blockingConnection));
}

/** The failure of a job whose data does not match its schema: unrecoverable (no retries), and carries the issues for the single log line. */
class InvalidJobData extends UnrecoverableError {
  constructor(
    job: string,
    readonly issues: Array<{ path: string; code?: string }>,
  ) {
    super(`Job "${job}" has invalid data (${issues.length} issue(s))`);
  }
}

interface Plan {
  instance: object;
  name: string;
  metadata: ProcessorMetadata;
  record: QueueRecord;
  routes: Map<string, Route>;
  process?: Function;
}

/** Owns what the module creates: queues, workers, and the rules that tie processors to queues. Never throws from a hook after a failed boot. */
@Injectable()
class BullRuntime implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
  private readonly queues = new Set<Queue>();
  private readonly workers: Worker[] = [];
  private closing = false;

  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(BULL_OPTIONS) readonly options: ResolvedOptions,
  ) {}

  /** Remembers a queue so the shutdown hooks close it, and logs its errors instead of letting bullmq print them. */
  track(queue: Queue): Queue {
    this.queues.add(queue);
    queue.on('error', (error) => this.report('error', `BullMQ queue "${queue.name}" error: ${describeError(error)}`, { queue: queue.name }));
    return queue;
  }

  /** Checks queues and processors, then starts the workers. Every check runs before the first worker exists. */
  onApplicationBootstrap(): void {
    const records = new Map<string, QueueRecord>();
    const providers = this.discovery.getProviders();
    if (providers.filter(({ instance }) => instance instanceof BullRuntime).length > 1) {
      throw new BootError('BullModule.forRoot() or forRootAsync() is used more than once: import it once, in the root module');
    }
    for (const { instance } of providers) {
      if (!(instance instanceof QueueRecord)) continue;
      if (records.has(instance.name)) {
        throw new BootError(`The queue "${instance.name}" is registered twice. Call BullModule.registerQueue({ name: "${instance.name}" }) in one module and export it`);
      }
      records.set(instance.name, instance);
    }

    const plans: Plan[] = [];
    const owners = new Map<string, string>();
    const onJobMethods = this.discovery.getMethodsWithMetadata<OnJobEntry[]>(onJobMetadata);
    for (const found of this.discovery.getClassesWithMetadata<ProcessorMetadata>(processorMetadata)) {
      const name = found.metatype?.name ?? found.instance.constructor.name;
      const { queue } = found.metadata;
      const record = records.get(queue);
      if (!record) {
        throw new BootError(`${name} is a @Processor of the queue "${queue}", which is not registered. Add BullModule.registerQueue({ name: "${queue}" })`);
      }
      const owner = owners.get(queue);
      if (owner) throw new BootError(`${owner} and ${name} are both processors of the queue "${queue}": a queue has one processor`);
      owners.set(queue, name);

      const routes = new Map<string, Route>();
      for (const method of onJobMethods.filter((candidate) => candidate.instance === found.instance)) {
        for (const entry of method.metadata) {
          if (entry.queue !== undefined && entry.queue !== queue) {
            throw new BootError(`${name}.${method.methodName} handles the job "${entry.name}" of the queue "${entry.queue}", but ${name} processes "${queue}"`);
          }
          if (routes.has(entry.name)) throw new BootError(`${name} has two @OnJob handlers for the job "${entry.name}"`);
          routes.set(entry.name, { handler: method.handler, schema: entry.schema });
        }
      }
      const process = (found.instance as { process?: unknown }).process;
      if (typeof process !== 'function' && routes.size === 0) {
        throw new BootError(`${name} is a @Processor of "${queue}" but has neither a process(job) method nor any @OnJob handler`);
      }
      plans.push({ instance: found.instance, name, metadata: { queue, options: withoutUndefined(found.metadata.options) }, record, routes, process: typeof process === 'function' ? process : undefined });
    }

    const processorInstances = new Set(plans.map((plan) => plan.instance));
    const decorated = [
      ...onJobMethods.map((method) => ({ ...method, decorator: '@OnJob' })),
      ...this.discovery.getMethodsWithMetadata(onWorkerEventMetadata).map((method) => ({ ...method, decorator: '@OnWorkerEvent' })),
    ];
    for (const method of decorated) {
      if (processorInstances.has(method.instance)) continue;
      const owner = method.metatype?.name ?? method.instance.constructor.name;
      throw new BootError(`${owner}.${method.methodName} uses ${method.decorator} but ${owner} is not a @Processor provider, so it would never run`);
    }
    for (const plan of plans) {
      const problem = workerProblem(plan.metadata.options, plan.record.connection);
      if (problem) throw new BootError(`The worker of the queue "${plan.metadata.queue}" cannot start: ${problem}`);
    }

    if (!this.options.workers) return;
    const started: Worker[] = [];
    for (const plan of plans) started.push(this.createWorker(plan));
    for (const worker of started) {
      // run() settles when the worker closes; failures are reported through the worker's own events
      worker.run().catch((error: unknown) => this.report('error', `BullMQ worker "${worker.name}" stopped: ${describeError(error)}`, { queue: worker.name }));
    }
  }

  private createWorker(plan: Plan): Worker {
    const queue = plan.metadata.queue;
    const run = async (job: Job): Promise<unknown> => {
      const route = plan.routes.get(job.name);
      if (route) {
        if (route.schema) {
          const result = route.schema.safeParse(job.data);
          if (!result.success) {
            // Logged once, by the worker's 'failed' event, which receives these issues with the error
            throw new InvalidJobData(
              job.name,
              describeIssues(result.error).map(({ path, code }) => ({ path, code })),
            );
          }
          job.data = result.data;
        }
        return route.handler.call(plan.instance, job);
      }
      if (plan.process) return plan.process.call(plan.instance, job);
      throw new UnrecoverableError(`${plan.name} has no handler for the job name "${job.name}" (add an @OnJob handler or a process method)`);
    };

    let worker: Worker;
    try {
      worker = new Worker(queue, run, { ...plan.metadata.options, connection: plan.record.connection, prefix: plan.record.prefix, autorun: false });
    } catch (error) {
      throw new BootError(`The worker of the queue "${queue}" could not start: ${describeError(error)}`);
    }
    this.workers.push(worker);
    worker.on('error', (error) => {
      if (!this.closing) this.report('error', `BullMQ worker error on queue "${queue}": ${describeError(error)}`, { queue });
    });
    worker.on('failed', (job, error) => {
      const invalid = error instanceof InvalidJobData;
      this.report('error', `Job "${job?.name}" (${job?.id}) ${invalid ? 'has invalid data and was not retried' : 'failed'} on queue "${queue}"`, {
        queue,
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        errorName: error instanceof Error ? error.name : typeof error,
        ...(invalid ? { issues: error.issues } : {}),
      });
    });
    this.listen(worker, plan.instance, plan.name);
    return worker;
  }

  /** Connects `@OnWorkerEvent` methods of the processor to the worker; a failing listener is logged, never thrown. */
  private listen(worker: Worker, instance: object, className: string): void {
    for (const method of this.discovery.getMethodsWithMetadata<WorkerEventName[]>(onWorkerEventMetadata)) {
      if (method.instance !== instance) continue;
      for (const event of method.metadata) {
        worker.on(event as 'completed', (...args: unknown[]) => {
          const failed = (error: unknown) =>
            this.report('error', `${className}.${method.methodName} failed while handling the worker event "${event}": ${describeError(error)}`, {
              queue: worker.name,
            });
          try {
            const result: unknown = method.handler.apply(instance, args);
            if (result && typeof (result as Promise<unknown>).catch === 'function') (result as Promise<unknown>).catch(failed);
          } catch (error) {
            failed(error);
          }
        });
      }
    }
  }

  /**
   * Stops the workers. While a worker's connections are up it uses bullmq's own graceful `close()` (the job it has fetched but not started is
   * finished too), waiting at most `closeTimeout`; then its own connections are cut and the wait stops. When they are not up (Redis is
   * unreachable) a graceful close would wait for ever on the fetch loop, so the worker is closed with force, waiting at most `FORCE_CLOSE_LIMIT_MS`.
   * Safe after a partial boot.
   */
  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    await Promise.all(this.workers.map((worker) => this.closeWorker(worker)));
  }

  private async closeWorker(worker: Worker): Promise<void> {
    const { closeTimeout } = this.options;
    const queue = worker.name;
    const what = `BullMQ worker of the queue "${queue}"`;
    try {
      if (!isConnected(worker)) {
        await this.within(worker.close(true), FORCE_CLOSE_LIMIT_MS, what, queue);
        return;
      }
      const closing = worker.close();
      const done = Number.isFinite(closeTimeout) ? await this.within(closing, closeTimeout, what, queue) : (await closing, true);
      if (!done) this.cutOff(worker);
    } catch (error) {
      this.report('error', `${what} did not close cleanly: ${describeError(error)}`, { queue });
    }
  }

  /**
   * Cuts a worker's connections after a timeout, without awaiting (it can stay pending). With connection options both are the worker's own. With a
   * client instance you passed, the worker's main connection IS that client (bullmq only duplicates the blocking one), so `worker.disconnect()`
   * would end your client: only the blocking connection is cut.
   */
  private cutOff(worker: Worker): void {
    // A handler that never returns leaves bullmq's graceful close stuck before it stops its timers, and the lock renewal timer keeps re-arming
    // itself, which would keep the process alive. pause() (public) invalidates and clears the stalled-check timer; the lock manager is a protected
    // member with a public close(): pinned to bullmq 6.7.10 (classes/worker.js, classes/lock-manager.js). The job's lock then expires and the job stalls.
    try {
      (worker as unknown as { lockManager?: { close(): Promise<void> } }).lockManager?.close().catch(() => {});
      worker.pause(true).catch(() => {});
    } catch {
      // already closed
    }
    try {
      if (!isClientInstance(this.options.connection)) {
        worker.disconnect().catch(() => {});
        return;
      }
      const blocking = (worker.getBackend() as unknown as { blockingConnection?: { disconnect(wait?: boolean): Promise<void> | void } }).blockingConnection;
      Promise.resolve(blocking?.disconnect(false)).catch(() => {});
    } catch {
      // the connection is gone already
    }
  }

  /** Waits for `promise` at most `ms`; on timeout logs a warning and stops waiting. Returns whether it finished. */
  private async within(promise: Promise<unknown>, ms: number, what: string, queue: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    promise.catch(() => {});
    const outcome = await Promise.race([
      promise.then(() => 'done' as const),
      new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), ms))),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') this.report('warn', `${what} did not close within ${ms} ms and was cut off`, { queue });
    return outcome === 'done';
  }

  /**
   * Closes the queues, waiting at most `closeTimeout` for each (a queue cannot close while Redis is unreachable). On timeout a queue that owns its
   * connections is disconnected; a queue on a client instance you passed never touches that client, which stays open: it is yours to close.
   */
  async onApplicationShutdown(): Promise<void> {
    this.closing = true;
    await Promise.all(
      [...this.queues].map(async (queue) => {
        try {
          const closing = queue.close();
          const done = Number.isFinite(this.options.closeTimeout)
            ? await this.within(closing, this.options.closeTimeout, `BullMQ queue "${queue.name}"`, queue.name)
            : ((await closing), true);
          // Not awaited: disconnecting a connection that never came up can stay pending
          if (!done && !isClientInstance(this.options.connection)) queue.disconnect().catch(() => {});
        } catch (error) {
          this.report('error', `BullMQ queue "${queue.name}" did not close cleanly: ${describeError(error)}`, { queue: queue.name });
        }
      }),
    );
  }

  /** Logs without ever throwing: a broken logger must not break a worker. */
  private report(level: 'error' | 'warn', message: string, meta: unknown): void {
    try {
      const result: unknown = this.options.logger[level](message, meta);
      if (result && typeof (result as Promise<unknown>).catch === 'function') (result as Promise<unknown>).catch(() => {});
    } catch {
      // nothing else can be done with a logger that fails
    }
  }
}

/* ------------------------------------------------------------- module */

const BULL_RUNTIME = new InjectionToken<BullRuntime>('elyest:bullmq:runtime');

function rootModule(optionsProvider: Provider, imports: ModuleImport[] = []): DynamicModule {
  return {
    module: BullModule,
    global: true,
    imports,
    providers: [optionsProvider, { provide: BULL_RUNTIME, useClass: BullRuntime }],
    exports: [BULL_OPTIONS, BULL_RUNTIME],
  };
}

/**
 * BullMQ as modules. `forRoot`/`forRootAsync` (global) set the connection and defaults; `registerQueue` provides queues; providers marked with
 * `@Processor` get a worker when the app starts, and workers and queues are closed when it stops.
 */
@Module({})
export class BullModule {
  /** Sets the connection and defaults. Missing or invalid options throw a `TypeError` when the module is declared. */
  static forRoot(options: BullModuleOptions): DynamicModule {
    const resolved = resolveOptions(options, (message) => new TypeError(message));
    return rootModule({ provide: BULL_OPTIONS, useValue: resolved });
  }

  /** Sets the connection and defaults from a factory, typically reading `ConfigService`. Bad factory results stop the app at boot. */
  static forRootAsync(options: BullModuleAsyncOptions): DynamicModule {
    if (!options || typeof options.useFactory !== 'function') {
      throw new TypeError('BullModule.forRootAsync({ useFactory }) needs a useFactory that returns the module options');
    }
    return rootModule(
      {
        provide: BULL_OPTIONS,
        useFactory: async (...deps: unknown[]) => resolveOptions(await options.useFactory(...deps), (message) => new BootError(message)),
        inject: options.inject ?? [],
      },
      options.imports ?? [],
    );
  }

  /**
   * Provides one bullmq `Queue` per entry, injectable with `@InjectQueue(name)` (or `getQueueToken(name)`) in the importing module and the
   * modules that import it. A queue name can be registered once in the whole app.
   */
  static registerQueue(...queues: QueueRegistration[]): DynamicModule {
    const providers: Provider[] = [];
    const exports: Token[] = [];
    const seen = new Set<string>();
    for (const registration of queues) {
      if (registration === null || typeof registration !== 'object') throw new TypeError('BullModule.registerQueue() takes objects: { name, ...queueOptions }');
      const { name, ...queueOptions } = registration;
      checkQueueName(name, 'A queue name');
      if (seen.has(name)) {
        providers.push({
          provide: new InjectionToken(`elyest:bullmq:duplicate:${name}`),
          useFactory: () => {
            throw new BootError(`The queue "${name}" is registered twice in one BullModule.registerQueue() call`);
          },
        });
        continue;
      }
      seen.add(name);
      const recordToken = getRecordToken(name);
      providers.push(
        {
          provide: recordToken,
          useFactory: (options?: ResolvedOptions) => {
            if (!options) throw new BootError(`BullModule.registerQueue({ name: "${name}" }) needs BullModule.forRoot() or forRootAsync() in the app`);
            return new QueueRecord(name, options.connection, options.prefix);
          },
          inject: [optional(BULL_OPTIONS)],
        },
        {
          provide: getQueueToken(name),
          useFactory: (record: QueueRecord, runtime: BullRuntime, options: ResolvedOptions) =>
            runtime.track(
              new Queue(name, {
                ...queueOptions,
                connection: record.connection,
                prefix: record.prefix,
                defaultJobOptions: { ...options.defaultJobOptions, ...withDefaultJobOptionsOnly(queueOptions.defaultJobOptions) },
              }),
            ),
          inject: [recordToken, BULL_RUNTIME, BULL_OPTIONS],
        },
      );
      exports.push(getQueueToken(name));
    }
    return { module: BullModule, providers, exports };
  }
}

/** A queue's own `defaultJobOptions` without its `undefined` entries, so they do not erase the defaults beneath. */
function withDefaultJobOptionsOnly(options: DefaultJobOptions | undefined): DefaultJobOptions {
  return Object.fromEntries(Object.entries(options ?? {}).filter(([, value]) => value !== undefined)) as DefaultJobOptions;
}
