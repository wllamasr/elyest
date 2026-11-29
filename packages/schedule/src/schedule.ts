import {
  BootError,
  DiscoveryService,
  Module,
  createDecorator,
  type BeforeApplicationShutdown,
  type DynamicModule,
  type Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@elyest/core';
import { CronExpression } from './cron';

/** The longest delay a timer can hold (2^31 - 1 ms, about 24.8 days). Longer cron waits are chained. */
const MAX_DELAY = 2 ** 31 - 1;

/** What kind of schedule a job follows. */
export type JobKind = 'cron' | 'interval' | 'timeout';

/** Options of `@Cron` and `SchedulerRegistry.addCron`. */
export interface CronOptions {
  /** The job's name, unique in the app. Default `ClassName.methodName`. Not used by `addCron`, which takes the name as an argument. */
  name?: string;
  /** An IANA time zone the cron fields are read in. Default `'UTC'`. */
  timeZone?: string;
  /** Also run the job once when the app has started, before the first scheduled run. Default `false`. Decorator only. */
  runOnInit?: boolean;
}

/** Options of `@Interval` and `@Timeout`. */
export interface JobNameOptions {
  /** The job's name, unique in the app. Default `ClassName.methodName`. */
  name?: string;
}

/** A snapshot of a job, returned by `SchedulerRegistry.get` and `list`. */
export interface JobInfo {
  name: string;
  kind: JobKind;
  /** A run is in progress now. */
  running: boolean;
  /** The job has a pending timer (it was not stopped, and a timeout has not fired yet). */
  active: boolean;
  /** When the next run is due, while the job is active. */
  nextRun?: Date;
  /** When the last run started. */
  lastRun?: Date;
}

/** Options of `ScheduleModule.forRoot`. */
export interface ScheduleModuleOptions {
  /** Make `SchedulerRegistry` injectable in every module. Default `true`. */
  global?: boolean;
  /** The clock. Default `() => new Date()`. Meant for tests; it must advance like real time. */
  now?: () => Date;
  /** Where skipped runs and job failures are logged. Default `console`. */
  logger?: Pick<Logger, 'error' | 'warn'>;
}

interface CronMeta {
  cron: CronExpression;
  name?: string;
  runOnInit: boolean;
}

interface DelayMeta {
  ms: number;
  name?: string;
}

const CronMarker = createDecorator<CronMeta>('schedule:cron');
const IntervalMarker = createDecorator<DelayMeta>('schedule:interval');
const TimeoutMarker = createDecorator<DelayMeta>('schedule:timeout');

function mark<T>(marker: ReturnType<typeof createDecorator<T>>, value: T, label: string): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    const handler = (descriptor as PropertyDescriptor).value;
    if (Reflect.hasMetadata(marker.key, handler)) {
      throw new TypeError(`${label} is declared twice on ${(target as object).constructor.name}.${String(propertyKey)}; one per method`);
    }
    marker(value)(target, propertyKey, descriptor);
  };
}

function checkName(name: unknown, label: string): void {
  if (name !== undefined && (typeof name !== 'string' || name === '')) throw new TypeError(`${label} needs a non-empty string name`);
}

function checkDelay(ms: unknown, label: string): number {
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms <= 0 || ms > MAX_DELAY) {
    throw new TypeError(`${label} needs a whole number of milliseconds between 1 and ${MAX_DELAY}, got ${String(ms)}`);
  }
  return ms;
}

/** Runs the method on a cron schedule (UTC unless `timeZone` is set): `@Cron('*\/5 * * * *')`. The class must be a provider. Throws at decoration time on a bad expression. */
export function Cron(expression: string, options: CronOptions = {}): MethodDecorator {
  checkName(options.name, '@Cron');
  const cron = CronExpression.parse(expression, { timeZone: options.timeZone });
  return mark(CronMarker, { cron, name: options.name, runOnInit: options.runOnInit ?? false }, '@Cron');
}

/** Runs the method every `ms` milliseconds, the first time `ms` after the app starts. Throws at decoration time unless `ms` is a positive whole number. */
export function Interval(ms: number, options: JobNameOptions = {}): MethodDecorator {
  checkName(options.name, '@Interval');
  return mark(IntervalMarker, { ms: checkDelay(ms, '@Interval'), name: options.name }, '@Interval');
}

/** Runs the method once, `ms` milliseconds after the app starts. Throws at decoration time unless `ms` is a positive whole number. */
export function Timeout(ms: number, options: JobNameOptions = {}): MethodDecorator {
  checkName(options.name, '@Timeout');
  return mark(TimeoutMarker, { ms: checkDelay(ms, '@Timeout'), name: options.name }, '@Timeout');
}

interface Job {
  name: string;
  kind: JobKind;
  fn: () => unknown;
  cron?: CronExpression;
  ms?: number;
  timer?: ReturnType<typeof setTimeout>;
  nextRun?: Date;
  lastRun?: Date;
  running?: Promise<void>;
}

/**
 * Owns every scheduled job of the app: it starts the ones declared with `@Cron`, `@Interval` and `@Timeout` when the app has
 * started, lets you add, stop, start and delete jobs at runtime, and stops all timers and waits for runs in progress on shutdown.
 */
export class SchedulerRegistry implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown {
  private readonly jobs = new Map<string, Job>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly now: () => Date;
  private readonly logger: Pick<Logger, 'error' | 'warn'>;
  private closing = false;

  constructor(
    private readonly discovery: DiscoveryService,
    options: ScheduleModuleOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? console;
  }

  /** Finds the decorated methods and starts them. Duplicate names fail the boot before any job starts. */
  onApplicationBootstrap(): void {
    const found: Array<{ name: string; kind: JobKind; fn: () => unknown; cron?: CronExpression; ms?: number; runOnInit?: boolean }> = [];
    const where = (m: { metatype?: { name: string }; instance: object; methodName: string }) =>
      `${m.metatype?.name ?? m.instance.constructor.name}.${m.methodName}`;
    for (const m of this.discovery.getMethodsWithMetadata(CronMarker)) {
      found.push({ name: m.metadata.name ?? where(m), kind: 'cron', fn: () => m.handler.call(m.instance), cron: m.metadata.cron, runOnInit: m.metadata.runOnInit });
    }
    for (const m of this.discovery.getMethodsWithMetadata(IntervalMarker)) {
      found.push({ name: m.metadata.name ?? where(m), kind: 'interval', fn: () => m.handler.call(m.instance), ms: m.metadata.ms });
    }
    for (const m of this.discovery.getMethodsWithMetadata(TimeoutMarker)) {
      found.push({ name: m.metadata.name ?? where(m), kind: 'timeout', fn: () => m.handler.call(m.instance), ms: m.metadata.ms });
    }
    const seen = new Set<string>();
    for (const job of found) {
      if (seen.has(job.name) || this.jobs.has(job.name)) throw new BootError(`Scheduled job "${job.name}" is declared more than once; give each job a unique name`);
      seen.add(job.name);
    }
    for (const entry of found) {
      const job = this.register(entry.name, entry.kind, entry.fn, { cron: entry.cron, ms: entry.ms });
      if (entry.runOnInit) this.fire(job);
    }
  }

  /** Stops every timer: no new run starts after this. */
  onModuleDestroy(): void {
    this.closing = true;
    for (const job of this.jobs.values()) this.clear(job);
  }

  /** Waits for the runs in progress to finish. */
  async beforeApplicationShutdown(): Promise<void> {
    this.closing = true;
    for (const job of this.jobs.values()) this.clear(job);
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  /** Adds and starts a cron job. Throws on a bad expression or time zone, a name in use, or after shutdown has started. */
  addCron(name: string, expression: string, fn: () => unknown, options: Pick<CronOptions, 'timeZone'> = {}): void {
    const cron = CronExpression.parse(expression, { timeZone: options.timeZone });
    this.register(name, 'cron', fn, { cron });
  }

  /** Adds and starts a job that runs every `ms` milliseconds. */
  addInterval(name: string, ms: number, fn: () => unknown): void {
    this.register(name, 'interval', fn, { ms: checkDelay(ms, 'addInterval') });
  }

  /** Adds and starts a job that runs once, after `ms` milliseconds. */
  addTimeout(name: string, ms: number, fn: () => unknown): void {
    this.register(name, 'timeout', fn, { ms: checkDelay(ms, 'addTimeout') });
  }

  /** A snapshot of the job `name`. Throws when there is none. */
  get(name: string): JobInfo {
    return this.info(this.find(name));
  }

  /** A snapshot of every job. */
  list(): JobInfo[] {
    return [...this.jobs.values()].map((job) => this.info(job));
  }

  /** Stops the job's timer; a run in progress is not interrupted. Does nothing if it is already stopped. */
  stop(name: string): void {
    this.clear(this.find(name));
  }

  /** Starts a stopped job again: a cron from its next due time, an interval or timeout a full delay from now. Does nothing if it is active. */
  start(name: string): void {
    const job = this.find(name);
    this.assertOpen(name);
    if (job.timer === undefined) this.arm(job);
  }

  /** Stops the job and removes it; its name can be used again. */
  delete(name: string): void {
    const job = this.find(name);
    this.clear(job);
    this.jobs.delete(name);
  }

  private find(name: string): Job {
    const job = this.jobs.get(name);
    if (!job) throw new Error(`There is no scheduled job named "${name}"`);
    return job;
  }

  private assertOpen(name: string): void {
    if (this.closing) throw new Error(`Cannot schedule "${name}": the application is shutting down`);
  }

  private info(job: Job): JobInfo {
    const info: JobInfo = { name: job.name, kind: job.kind, running: job.running !== undefined, active: job.timer !== undefined };
    if (job.timer !== undefined && job.nextRun) info.nextRun = new Date(job.nextRun);
    if (job.lastRun) info.lastRun = new Date(job.lastRun);
    return info;
  }

  private register(name: string, kind: JobKind, fn: () => unknown, schedule: { cron?: CronExpression; ms?: number }): Job {
    if (typeof name !== 'string' || name === '') throw new TypeError('A scheduled job needs a non-empty name');
    if (typeof fn !== 'function') throw new TypeError(`Scheduled job "${name}" needs a function to run`);
    this.assertOpen(name);
    if (this.jobs.has(name)) throw new Error(`A scheduled job named "${name}" already exists`);
    const job: Job = { name, kind, fn, ...schedule };
    this.jobs.set(name, job);
    this.arm(job);
    return job;
  }

  private clear(job: Job): void {
    if (job.timer !== undefined) clearTimeout(job.timer);
    job.timer = undefined;
    job.nextRun = undefined;
  }

  private arm(job: Job): void {
    if (job.kind === 'cron') {
      try {
        job.nextRun = job.cron!.next(this.now());
      } catch (error) {
        this.logger.error(`Job "${job.name}" has no next run and was stopped`, error);
        return;
      }
      this.armCron(job);
    } else if (job.kind === 'interval') {
      this.armInterval(job);
    } else {
      job.nextRun = new Date(this.now().getTime() + job.ms!);
      job.timer = this.unref(
        setTimeout(() => {
          job.timer = undefined;
          job.nextRun = undefined;
          this.fire(job);
        }, job.ms!),
      );
    }
  }

  private armInterval(job: Job): void {
    job.nextRun = new Date(this.now().getTime() + job.ms!);
    job.timer = this.unref(
      setTimeout(() => {
        if (this.closing) return;
        this.armInterval(job);
        this.fire(job);
      }, job.ms!),
    );
  }

  /** Waits for the cron's next due time, in chunks when it is further away than a timer can hold. */
  private armCron(job: Job): void {
    const remaining = job.nextRun!.getTime() - this.now().getTime();
    job.timer = this.unref(
      setTimeout(() => this.onCronTimer(job), Math.min(Math.max(remaining, 0), MAX_DELAY)),
    );
  }

  private onCronTimer(job: Job): void {
    job.timer = undefined;
    if (this.closing) return;
    const due = job.nextRun!.getTime();
    if (this.now().getTime() < due) {
      this.armCron(job);
      return;
    }
    try {
      job.nextRun = job.cron!.next(new Date(Math.max(due, this.now().getTime())));
      this.armCron(job);
    } catch (error) {
      job.nextRun = undefined;
      this.logger.error(`Job "${job.name}" has no next run and was stopped`, error);
    }
    this.fire(job);
  }

  private unref<T extends ReturnType<typeof setTimeout>>(timer: T): T {
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  /** Starts one run unless the previous one is still going. Failures are logged, never thrown. */
  private fire(job: Job): void {
    if (job.running) {
      this.safeLog('warn', `Job "${job.name}" skipped: the previous run is still in progress`);
      return;
    }
    job.lastRun = this.now();
    const run: Promise<void> = Promise.resolve()
      .then(() => job.fn())
      .then(
        () => {},
        (error: unknown) => this.safeLog('error', `Job "${job.name}" failed`, error),
      )
      .then(() => {
        if (job.running === run) job.running = undefined;
        this.inflight.delete(run);
      });
    job.running = run;
    this.inflight.add(run);
  }

  private safeLog(level: 'error' | 'warn', message: string, meta?: unknown): void {
    try {
      const result: unknown = meta === undefined ? this.logger[level](message) : this.logger[level](message, meta);
      // An async logger that rejects must not become an unhandled rejection either
      if (result && typeof (result as Promise<unknown>).catch === 'function') (result as Promise<unknown>).catch(() => {});
    } catch {
      // A failing logger must not break the schedule
    }
  }
}

/** Scheduled jobs for the app: `imports: [ScheduleModule.forRoot()]`, then decorate provider methods with `@Cron`, `@Interval` or `@Timeout`. */
@Module({})
export class ScheduleModule {
  /** Provides `SchedulerRegistry` and starts the decorated jobs once the app has started. Global by default. */
  static forRoot(options: ScheduleModuleOptions = {}): DynamicModule {
    if (options.now !== undefined && typeof options.now !== 'function') throw new TypeError('ScheduleModule.forRoot({ now }) needs a function');
    return {
      module: ScheduleModule,
      global: options.global ?? true,
      providers: [{ provide: SchedulerRegistry, useFactory: (discovery: DiscoveryService) => new SchedulerRegistry(discovery, options), inject: [DiscoveryService] }],
      exports: [SchedulerRegistry],
    };
  }
}
