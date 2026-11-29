import 'reflect-metadata';
import {
  DiscoveryService,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  createDecorator,
  type BeforeApplicationShutdown,
  type DynamicModule,
  type Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@elyest/core';

/** A named event that carries a payload of type `T`. Create it with `defineEvent`. */
export interface EventDefinition<T = unknown> {
  readonly name: string;
  /** Type-level only: it carries the payload type and never exists at runtime. */
  readonly __payload?: T;
}

/** Options of `@OnEvent` and `EventBus.on`. */
export interface ListenerOptions {
  /** Higher runs first. Default `0`. */
  priority?: number;
}

/** A function that handles an event: it receives the payload and the concrete event name that was emitted. */
export type EventListener<T = any> = (payload: T, eventName: string) => unknown;

/** Options of `EventsModule.forRoot`. */
export interface EventsModuleOptions {
  /** Make `EventBus` injectable in every module. Default `true`. */
  global?: boolean;
  /** Where listener failures and warnings go. Default: `console`. */
  logger?: Logger;
}

const EVENTS_OPTIONS = new InjectionToken<{ logger: Logger }>('elyest:events:options');

/* ---------------------------------------------------------------- names */

const splitName = (name: unknown, what: string): string[] => {
  if (typeof name !== 'string' || name === '') throw new TypeError(`${what} must be a non-empty string`);
  const segments = name.split('.');
  if (segments.some((segment) => segment === '')) {
    throw new TypeError(`${what} "${name}" has an empty segment: use dot-separated names such as "order.created"`);
  }
  return segments;
};

const eventSegments = (name: unknown): string[] => {
  const segments = splitName(name, 'An event name');
  if ((name as string).includes('*')) throw new TypeError(`The event name "${name as string}" cannot contain "*": wildcards belong to patterns`);
  return segments;
};

const patternSegments = (pattern: unknown): string[] => {
  const segments = splitName(pattern, 'An event pattern');
  segments.forEach((segment, index) => {
    if (segment === '*' || segment === '**') {
      if (segment === '**' && index !== segments.length - 1) {
        throw new TypeError(`The event pattern "${pattern as string}" uses "**" before its last segment: "**" can only end a pattern`);
      }
    } else if (segment.includes('*')) {
      throw new TypeError(`The event pattern "${pattern as string}" mixes "*" with other characters in the segment "${segment}"`);
    }
  });
  return segments;
};

const matches = (pattern: string[], name: string[]): boolean => {
  for (let i = 0; i < pattern.length; i++) {
    const segment = pattern[i]!;
    if (segment === '**') return name.length > i;
    if (i >= name.length) return false;
    if (segment !== '*' && segment !== name[i]) return false;
  }
  return pattern.length === name.length;
};

/** Declares an event with a typed payload: `const orderCreated = defineEvent<{ id: string }>('order.created')`. Names are dot-separated, without `*`. */
export function defineEvent<T = void>(name: string): EventDefinition<T> {
  eventSegments(name);
  return Object.freeze({ name }) as EventDefinition<T>;
}

const nameOf = (event: EventDefinition<any> | string): string => (typeof event === 'string' ? event : event?.name);

const checkPriority = (options: ListenerOptions | undefined): number => {
  const priority = options?.priority ?? 0;
  if (typeof priority !== 'number' || !Number.isFinite(priority)) throw new TypeError('The listener priority must be a finite number');
  return priority;
};

/* ------------------------------------------------------------ decorator */

interface OnEventEntry {
  pattern: string;
  priority: number;
}

const onEventMetadata = createDecorator<OnEventEntry[]>('on-event');

/**
 * Marks a provider method as a listener of an event (an `EventDefinition`) or of a pattern (`'order.created'`, `'order.*'`, `'order.**'`, `'**'`).
 * It can be applied several times to one method. Controllers are not scanned: listeners belong to providers.
 */
export function OnEvent(eventOrPattern: EventDefinition<any> | string, options: ListenerOptions = {}): MethodDecorator {
  const pattern = nameOf(eventOrPattern);
  patternSegments(pattern);
  const priority = checkPriority(options);
  return (target, propertyKey, descriptor) => {
    const handler = descriptor?.value as Function | undefined;
    if (typeof handler !== 'function') throw new TypeError('@OnEvent belongs on a method');
    const existing: OnEventEntry[] = Reflect.getMetadata(onEventMetadata.key, handler) ?? [];
    onEventMetadata([...existing, { pattern, priority }])(target, propertyKey, descriptor);
  };
}

/* ------------------------------------------------------------------ bus */

interface Registration {
  pattern: string;
  segments: string[];
  priority: number;
  seq: number;
  label: string;
  run: EventListener;
}

interface Failure {
  label: string;
  error: unknown;
}

/** Describes any thrown value without ever throwing itself (`Object.create(null)`, throwing getters...). */
const describe = (error: unknown): string => {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    try {
      return Object.prototype.toString.call(error);
    } catch {
      return '[unprintable value]';
    }
  }
};

/**
 * The in-process event bus. `emit` runs every matching listener and never rejects; `emitStrict` rejects when a listener fails.
 * Listeners found by `@OnEvent` are registered lazily (on `onModuleInit` and on the first emit), so the order of `modules` does not matter.
 */
@Injectable()
export class EventBus implements OnModuleInit, OnModuleDestroy, BeforeApplicationShutdown {
  private readonly registrations = new Set<Registration>();
  private readonly discovered = new WeakMap<object, Set<string>>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly logger: Logger;
  private seq = 0;
  private closed = false;
  private initialized = false;

  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(EVENTS_OPTIONS) options: { logger: Logger },
  ) {
    this.logger = options.logger;
  }

  /**
   * Subscribes `listener` to an event or a pattern and returns the function that unsubscribes it.
   * Listeners receive the payload as emitted and must not mutate it: every listener sees the same object.
   */
  on<T>(event: EventDefinition<T>, listener: EventListener<T>, options?: ListenerOptions): () => void;
  on(pattern: string, listener: EventListener, options?: ListenerOptions): () => void;
  on(event: EventDefinition<any> | string, listener: EventListener, options?: ListenerOptions): () => void {
    if (typeof listener !== 'function') throw new TypeError('An event listener must be a function');
    const pattern = nameOf(event);
    const segments = patternSegments(pattern);
    return this.register(pattern, segments, listener, checkPriority(options), listener.name || '<anonymous>');
  }

  /**
   * Runs every listener that matches `event` and waits for them. It never rejects because of a listener: each failure is logged with the event
   * name and the `Class.method` of the listener. Listeners of one priority run concurrently; priority groups run one after another, highest first.
   * After shutdown has begun it logs a warning and resolves without running anything. An invalid event name throws a `TypeError`.
   */
  emit<T>(event: EventDefinition<T>, payload: T): Promise<void>;
  emit(event: string, payload?: unknown): Promise<void>;
  emit(event: EventDefinition<any> | string, payload?: unknown): Promise<void> {
    const name = nameOf(event);
    const segments = eventSegments(name);
    return this.dispatch(name, segments, payload).then((failures) => {
      for (const { label, error } of failures) {
        this.report('error', `Listener ${label} failed for event "${name}": ${describe(error)}`, { event: name, listener: label, error });
      }
    });
  }

  /** Like `emit`, but rejects with an `AggregateError` of the listener errors once every listener has run. Nothing is logged for those errors. */
  emitStrict<T>(event: EventDefinition<T>, payload: T): Promise<void>;
  emitStrict(event: string, payload?: unknown): Promise<void>;
  emitStrict(event: EventDefinition<any> | string, payload?: unknown): Promise<void> {
    const name = nameOf(event);
    const segments = eventSegments(name);
    return this.dispatch(name, segments, payload).then((failures) => {
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((failure) => failure.error),
          `${failures.length} listener(s) failed for event "${name}": ${failures.map((failure) => failure.label).join(', ')}`,
        );
      }
    });
  }

  /** The number of listeners that would run for the concrete event `event`, or every listener when called without arguments. */
  listenerCount(event?: EventDefinition<any> | string): number {
    this.discoverListeners();
    if (event === undefined) return this.registrations.size;
    const segments = eventSegments(nameOf(event));
    let count = 0;
    for (const registration of this.registrations) if (matches(registration.segments, segments)) count++;
    return count;
  }

  /** Registers the listeners of `@OnEvent` methods found in the providers. */
  onModuleInit(): void {
    this.discoverListeners();
    this.initialized = true;
  }

  /** Stops accepting emits. */
  onModuleDestroy(): void {
    this.closed = true;
  }

  /** Waits for the listener runs that are still in flight. */
  async beforeApplicationShutdown(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Logs without ever throwing: a broken logger must not make `emit` reject. */
  private report(level: 'error' | 'warn', message: string, meta: unknown): void {
    try {
      const result: unknown = this.logger[level](message, meta);
      // An async logger that rejects must not become an unhandled rejection either
      if (result && typeof (result as Promise<unknown>).catch === 'function') (result as Promise<unknown>).catch(() => {});
    } catch {
      // nothing else can be done with a logger that fails
    }
  }

  private register(pattern: string, segments: string[], run: EventListener, priority: number, label: string): () => void {
    const registration: Registration = { pattern, segments, priority, seq: this.seq++, label, run };
    this.registrations.add(registration);
    return () => {
      this.registrations.delete(registration);
    };
  }

  /** Idempotent: a method is registered once per decorator entry, however many times this runs. */
  private discoverListeners(): void {
    for (const method of this.discovery.getMethodsWithMetadata<OnEventEntry[]>(onEventMetadata)) {
      let done = this.discovered.get(method.instance);
      if (!done) this.discovered.set(method.instance, (done = new Set()));
      const label = `${method.metatype?.name ?? method.instance.constructor.name}.${method.methodName}`;
      method.metadata.forEach((entry, index) => {
        const key = `${method.methodName}#${index}`;
        if (done.has(key)) return;
        done.add(key);
        const run: EventListener = (payload, name) => method.handler.call(method.instance, payload, name);
        this.register(entry.pattern, patternSegments(entry.pattern), run, entry.priority, label);
      });
    }
  }

  private dispatch(name: string, segments: string[], payload: unknown): Promise<Failure[]> {
    if (this.closed) {
      this.report('warn', `Event "${name}" was emitted after shutdown began and was dropped`, { event: name });
      return Promise.resolve([]);
    }
    if (!this.initialized) this.discoverListeners();
    const selected = [...this.registrations].filter((registration) => matches(registration.segments, segments));
    selected.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    const run = this.runGroups(name, selected, payload);
    this.inFlight.add(run);
    const forget = () => this.inFlight.delete(run);
    run.then(forget, forget);
    return run;
  }

  private async runGroups(name: string, selected: Registration[], payload: unknown): Promise<Failure[]> {
    const failures: Failure[] = [];
    for (let start = 0; start < selected.length; ) {
      let end = start;
      while (end < selected.length && selected[end]!.priority === selected[start]!.priority) end++;
      await Promise.all(
        selected.slice(start, end).map(async (registration) => {
          try {
            await registration.run(payload, name);
          } catch (error) {
            failures.push({ label: registration.label, error });
          }
        }),
      );
      start = end;
    }
    return failures;
  }
}

const consoleLogger: Logger = {
  error: (message, meta) => console.error(message, ...(meta === undefined ? [] : [meta])),
  warn: (message, meta) => console.warn(message, ...(meta === undefined ? [] : [meta])),
};

/** Provides `EventBus` and discovers `@OnEvent` listeners in the providers of every module. */
@Module({})
export class EventsModule {
  /** Registers the bus. Global by default. Invalid options throw a `TypeError` when the module is declared. */
  static forRoot(options: EventsModuleOptions = {}): DynamicModule {
    if (options === null || typeof options !== 'object') throw new TypeError('EventsModule.forRoot() takes an options object');
    if (options.global !== undefined && typeof options.global !== 'boolean') throw new TypeError('EventsModule option "global" must be a boolean');
    const logger = options.logger ?? consoleLogger;
    if (typeof logger?.error !== 'function' || typeof logger?.warn !== 'function') {
      throw new TypeError('EventsModule option "logger" must have "error" and "warn" functions');
    }
    return {
      module: EventsModule,
      global: options.global ?? true,
      providers: [{ provide: EVENTS_OPTIONS, useValue: { logger } }, EventBus],
      exports: [EventBus],
    };
  }
}
