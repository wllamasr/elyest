import 'reflect-metadata';
import {
  BootError,
  DiscoveryService,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  type BeforeApplicationShutdown,
  type DynamicModule,
  type Logger,
  type ModuleImport,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
  type SchemaLike,
  type Token,
} from '@elyest/core';
import { createEnvelopeCodec, type EnvelopeCodec, type EventEnvelope, type RequestEnvelope, type WireError } from './envelope';
import { RpcError } from './errors';
import { eventPatternMetadata, messagePatternMetadata, type MessageContext, type PatternEntry } from './patterns';
import { checkLogger, safeLog, type FrameVerdict, type ServerHost, type ServerTransport } from './transport';

/** Options of `MicroserviceModule.forRoot`. */
export interface MicroserviceModuleOptions {
  /** Where messages come from: `tcpServer(...)`, `redisServer(...)`, `memoryTransport().server()` or your own `ServerTransport`. */
  transport: ServerTransport;
  /** Where failures and dropped messages are logged. Default: `console`. */
  logger?: Logger;
  /** The most handlers that may run at once; further requests are answered with `BUSY` and further events are dropped. Default 100. */
  maxConcurrentHandlers?: number;
  /** How long shutdown waits for running handlers before it gives up and closes anyway. Default 10 000 ms. */
  shutdownTimeoutMs?: number;
}

/** Options of `MicroserviceModule.forRootAsync`: the same as `forRoot`, built by a factory. */
export interface MicroserviceModuleAsyncOptions {
  /** Modules whose exports `useFactory` needs (a global `ConfigModule` needs no import). */
  imports?: ModuleImport[];
  /** Tokens passed to `useFactory`, in order. */
  inject?: Token[];
  useFactory: (...deps: any[]) => MicroserviceModuleOptions | Promise<MicroserviceModuleOptions>;
}

interface Resolved {
  transport: ServerTransport;
  logger: Logger;
  maxConcurrentHandlers: number;
  shutdownTimeoutMs: number;
}

const MICROSERVICE_OPTIONS = new InjectionToken<Resolved>('elyest:microservices:options');

function resolveOptions(options: MicroserviceModuleOptions): Resolved {
  if (options === null || typeof options !== 'object') throw new TypeError('MicroserviceModule needs an options object with a transport');
  const transport = options.transport;
  if (!transport || typeof transport.listen !== 'function' || typeof transport.stop !== 'function' || typeof transport.close !== 'function') {
    throw new TypeError('MicroserviceModule option "transport" must be a ServerTransport, e.g. tcpServer({ port, signingKey })');
  }
  const maxConcurrentHandlers = options.maxConcurrentHandlers ?? 100;
  if (!Number.isInteger(maxConcurrentHandlers) || maxConcurrentHandlers < 1) {
    throw new TypeError('MicroserviceModule option "maxConcurrentHandlers" must be a positive integer');
  }
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  if (!Number.isFinite(shutdownTimeoutMs) || shutdownTimeoutMs < 0) throw new TypeError('MicroserviceModule option "shutdownTimeoutMs" must be zero or more');
  return { transport, logger: checkLogger(options.logger, 'MicroserviceModule'), maxConcurrentHandlers, shutdownTimeoutMs };
}

interface Handler {
  label: string;
  schema?: SchemaLike;
  call(data: unknown, context: MessageContext): unknown;
}

const INTERNAL: WireError = { code: 'INTERNAL', message: 'Internal error' };

const failure = (code: string, message: string): { error: WireError } => ({ error: { code, message } });

/** Checks a payload against a schema. Failures carry paths and messages, never the offending values. */
function validate(schema: SchemaLike | undefined, data: unknown): { ok: true; data: unknown } | { ok: false; issues: Array<{ path: string[]; message: string }> } {
  if (!schema) return { ok: true, data };
  const result = schema.safeParse(data);
  if (result.success) return { ok: true, data: result.data };
  const issues = (result.error?.issues ?? []).slice(0, 20).map((issue) => ({
    path: (issue.path ?? []).map((segment) => (typeof segment === 'symbol' ? segment.toString() : String(segment))),
    message: String(issue.message),
  }));
  return { ok: false, issues };
}

/**
 * Receives messages from the transport and runs the handlers. It is the only way in: every frame is verified (signature, time window, replay)
 * before anything else happens, and nothing is processed or answered for a frame that fails.
 */
@Injectable()
export class MicroserviceServer implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly messages = new Map<string, Handler>();
  private readonly events = new Map<string, Handler[]>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private codec!: EnvelopeCodec;
  private closing = false;
  private lastRejectLog = 0;
  private suppressed = 0;

  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(MICROSERVICE_OPTIONS) private readonly options: Resolved,
  ) {}

  /** Finds the handlers, checks the signing key and refuses two handlers for one message pattern. */
  onModuleInit(): void {
    const { transport } = this.options;
    this.codec = createEnvelopeCodec({ signingKey: transport.signingKey, replayWindowMs: transport.replayWindowMs, maxNonces: transport.maxNonces });

    for (const method of this.discovery.getMethodsWithMetadata<PatternEntry[]>(messagePatternMetadata, { includeControllers: true })) {
      const label = `${method.metatype?.name ?? method.instance.constructor.name}.${method.methodName}`;
      for (const entry of method.metadata) {
        const existing = this.messages.get(entry.pattern);
        if (existing) {
          throw new BootError(
            `The message pattern "${entry.pattern}" is handled by both ${existing.label} and ${label}. A request has one handler: rename one pattern (use @EventPattern for fan-out).`,
          );
        }
        this.messages.set(entry.pattern, { label, schema: entry.schema, call: (data, context) => method.handler.call(method.instance, data, context) });
      }
    }
    for (const method of this.discovery.getMethodsWithMetadata<PatternEntry[]>(eventPatternMetadata, { includeControllers: true })) {
      const label = `${method.metatype?.name ?? method.instance.constructor.name}.${method.methodName}`;
      for (const entry of method.metadata) {
        const list = this.events.get(entry.pattern) ?? [];
        list.push({ label, schema: entry.schema, call: (data, context) => method.handler.call(method.instance, data, context) });
        this.events.set(entry.pattern, list);
      }
    }
  }

  /** Starts the transport. */
  async onApplicationBootstrap(): Promise<void> {
    const host: ServerHost = {
      logger: this.options.logger,
      patterns: { messages: [...this.messages.keys()], events: [...this.events.keys()] },
      onFrame: (frame, reply) => this.receive(frame, reply),
    };
    await this.options.transport.listen(host);
  }

  /** Stops accepting new work. Requests that still arrive on open connections are answered with `UNAVAILABLE`. */
  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    await this.options.transport.stop();
  }

  /** Waits for the handlers that are running, up to `shutdownTimeoutMs`. */
  async beforeApplicationShutdown(): Promise<void> {
    this.closing = true;
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.options.shutdownTimeoutMs);
    });
    const drained = (async () => {
      while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
      return 'drained' as const;
    })();
    const outcome = await Promise.race([drained, timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') safeLog(this.options.logger, 'warn', `Shutdown gave up on ${this.inFlight.size} handler(s) that did not finish`);
  }

  /** Closes the transport. */
  async onApplicationShutdown(): Promise<void> {
    this.closing = true;
    await this.options.transport.close();
  }

  /* ------------------------------------------------------------- receiving */

  private receive(frame: string, reply?: (frame: string) => void | Promise<void>): FrameVerdict {
    let envelope;
    try {
      envelope = this.codec.decode(frame);
    } catch (error) {
      this.reject((error as { reason?: string }).reason ?? 'malformed');
      return 'rejected';
    }
    if (envelope.kind === 'event') {
      this.track(this.processEvent(envelope, this.inFlight.size >= this.options.maxConcurrentHandlers));
      return 'accepted';
    }
    if (envelope.kind === 'request' && reply) {
      this.track(this.processRequest(envelope, reply, this.inFlight.size >= this.options.maxConcurrentHandlers));
      return 'accepted';
    }
    this.reject('unexpected');
    return 'rejected';
  }

  /** Logs a dropped frame at most once a second, never with its content. */
  private reject(reason: string): void {
    const now = Date.now();
    if (now - this.lastRejectLog < 1000) {
      this.suppressed++;
      return;
    }
    const more = this.suppressed > 0 ? ` (${this.suppressed} more in the last second)` : '';
    this.suppressed = 0;
    this.lastRejectLog = now;
    safeLog(this.options.logger, 'warn', `Dropped a message that failed verification: ${reason}${more}`, { transport: this.options.transport.name, reason });
  }

  private track(run: Promise<unknown>): void {
    this.inFlight.add(run);
    const forget = () => this.inFlight.delete(run);
    run.then(forget, forget);
  }

  private context(envelope: RequestEnvelope | EventEnvelope): MessageContext {
    return Object.freeze({
      pattern: envelope.pattern,
      transport: this.options.transport.name,
      kind: envelope.kind,
      id: envelope.id,
      timestamp: envelope.ts,
    });
  }

  private async processRequest(request: RequestEnvelope, reply: (frame: string) => void | Promise<void>, busy: boolean): Promise<void> {
    const answer = async (body: { data?: unknown; error?: WireError }): Promise<void> => {
      let frame: string;
      try {
        frame = this.codec.encode({ kind: 'response', id: request.id, pattern: request.pattern, ...body });
      } catch (error) {
        // Whatever cannot be encoded (a BigInt result, a cyclic detail...) is answered with the fixed INTERNAL reply instead of leaving the caller to time out
        safeLog(this.options.logger, 'error', `Could not encode the response to "${request.pattern}"`, { error });
        frame = this.codec.encode({ kind: 'response', id: request.id, pattern: request.pattern, error: INTERNAL });
      }
      try {
        await reply(frame);
      } catch (error) {
        safeLog(this.options.logger, 'error', `Could not send the response to "${request.pattern}"`, { error });
      }
    };

    try {
      if (this.options.transport.claimRequest && !(await this.options.transport.claimRequest(request))) {
        this.reject('replayed');
        return;
      }
      if (this.closing) return await answer(failure('UNAVAILABLE', 'The service is shutting down'));
      if (busy) return await answer(failure('BUSY', 'The service is busy'));
      const handler = this.messages.get(request.pattern);
      if (!handler) return await answer(failure('NOT_FOUND', 'No handler for this pattern'));

      const checked = validate(handler.schema, request.data);
      if (!checked.ok) return await answer({ error: { code: 'VALIDATION_FAILED', message: 'The payload is not valid', details: { issues: checked.issues } } });

      let result: unknown;
      try {
        result = await handler.call(checked.data, this.context(request));
      } catch (error) {
        if (error instanceof RpcError) {
          const wire: WireError = { code: error.code, message: error.message };
          if (error.details !== undefined) wire.details = error.details;
          return await answer({ error: wire });
        }
        safeLog(this.options.logger, 'error', `Handler ${handler.label} failed for "${request.pattern}"`, { error });
        return await answer({ error: INTERNAL });
      }
      await answer({ data: result });
    } catch (error) {
      safeLog(this.options.logger, 'error', `Could not process a request for "${request.pattern}"`, { error });
      await answer({ error: INTERNAL });
    }
  }

  private async processEvent(event: EventEnvelope, busy: boolean): Promise<void> {
    if (this.closing) return;
    if (busy) {
      safeLog(this.options.logger, 'warn', `Dropped an event for "${event.pattern}": too many handlers are running`);
      return;
    }
    const handlers = this.events.get(event.pattern);
    if (!handlers) return;
    const context = this.context(event);
    await Promise.all(
      handlers.map(async (handler) => {
        try {
          const checked = validate(handler.schema, event.data);
          if (!checked.ok) {
            safeLog(this.options.logger, 'warn', `Dropped an event for "${event.pattern}" that does not match the schema of ${handler.label}`, {
              issues: checked.issues,
            });
            return;
          }
          await handler.call(checked.data, context);
        } catch (error) {
          safeLog(this.options.logger, 'error', `Handler ${handler.label} failed for the event "${event.pattern}"`, { error });
        }
      }),
    );
  }
}

/** Starts a message server: it discovers `@MessagePattern` and `@EventPattern` handlers and receives their messages from a transport. */
@Module({})
export class MicroserviceModule {
  /** Registers the server (global). Invalid options throw a `TypeError` here; a weak signing key or a duplicate pattern stops the app at boot. */
  static forRoot(options: MicroserviceModuleOptions): DynamicModule {
    const resolved = resolveOptions(options);
    return { module: MicroserviceModule, global: true, providers: [{ provide: MICROSERVICE_OPTIONS, useValue: resolved }, MicroserviceServer] };
  }

  /** Registers the server with options built by a factory, typically from `ConfigService`. */
  static forRootAsync(options: MicroserviceModuleAsyncOptions): DynamicModule {
    if (!options || typeof options.useFactory !== 'function') {
      throw new TypeError('MicroserviceModule.forRootAsync({ useFactory }) needs a useFactory that returns the options');
    }
    return {
      module: MicroserviceModule,
      global: true,
      imports: options.imports ?? [],
      providers: [
        { provide: MICROSERVICE_OPTIONS, useFactory: async (...deps: any[]) => resolveOptions(await options.useFactory(...deps)), inject: options.inject ?? [] },
        MicroserviceServer,
      ],
    };
  }
}
