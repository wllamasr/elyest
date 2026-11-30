import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  Inject,
  InjectionToken,
  Module,
  type DynamicModule,
  type Logger,
  type ModuleImport,
  type OnApplicationShutdown,
  type OnModuleInit,
  type Provider,
  type Token,
} from '@elyest/core';
import { createEnvelopeCodec, patternProblem, type EnvelopeCodec, type ResponseEnvelope } from './envelope';
import { RpcError } from './errors';
import { checkLogger, safeLog, type ClientHost, type ClientTransport, type FrameVerdict } from './transport';

/** Options of `ClientProxy.send`. */
export interface SendOptions {
  /** How long to wait for the response, in milliseconds. Default: the client's `timeout` (5000). */
  timeout?: number;
}

/** One client of `ClientsModule.register`. */
export interface ClientOptions {
  /** The name to inject it with: `@InjectClient(name)`. */
  name: string;
  /** How to reach the other service: `tcpClient(...)`, `redisClient(...)`, `memoryTransport().client()` or your own `ClientTransport`. */
  transport: ClientTransport;
  /** Where dropped messages are logged. Default: `console`. */
  logger?: Logger;
  /** The default timeout of `send`, in milliseconds. Default 5000. */
  timeout?: number;
}

/** One client of `ClientsModule.registerAsync`: the options come from a factory. */
export interface ClientAsyncOptions {
  name: string;
  imports?: ModuleImport[];
  inject?: Token[];
  useFactory: (...deps: any[]) => Omit<ClientOptions, 'name'> | Promise<Omit<ClientOptions, 'name'>>;
}

interface Pending {
  pattern: string;
  resolve(value: any): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

const tokens = new Map<string, InjectionToken<ClientProxy>>();

/** The injection token of the client called `name`. `@InjectClient(name)` uses it. */
export function getClientToken(name: string): InjectionToken<ClientProxy> {
  let token = tokens.get(name);
  if (!token) tokens.set(name, (token = new InjectionToken<ClientProxy>(`elyest:microservices:client:${name}`)));
  return token;
}

/** Injects the client registered under `name` by `ClientsModule`. */
export function InjectClient(name: string): ParameterDecorator & PropertyDecorator {
  return Inject(getClientToken(name)) as ParameterDecorator & PropertyDecorator;
}

/**
 * Sends requests and events to another service. The connection opens on the first message (the app boots even when the other
 * service is down); every request has a timeout, and a lost connection or a shutdown rejects the requests still waiting.
 */
export class ClientProxy implements OnModuleInit, OnApplicationShutdown {
  private readonly pending = new Map<string, Pending>();
  private codec!: EnvelopeCodec;
  private closed = false;
  private started = false;

  constructor(
    readonly name: string,
    private readonly transport: ClientTransport,
    private readonly logger: Logger,
    private readonly defaultTimeout: number,
  ) {}

  /** Checks the signing key and gives the transport its host. Opens no connection. */
  onModuleInit(): void {
    if (this.started) return;
    this.started = true;
    this.codec = createEnvelopeCodec({ signingKey: this.transport.signingKey, replayWindowMs: this.transport.replayWindowMs, maxNonces: this.transport.maxNonces });
    const host: ClientHost = {
      logger: this.logger,
      onFrame: (frame) => this.receive(frame),
      onDisconnect: () => this.rejectAll(() => new RpcError('The connection to the service was lost', { code: 'DISCONNECTED' })),
    };
    this.transport.start(host);
  }

  /** Sends a request and waits for its response. Rejects with an `RpcError` (`TIMEOUT`, `DISCONNECTED`, `CLOSED` or what the handler threw). */
  async send<T = unknown>(pattern: string, data?: unknown, options: SendOptions = {}): Promise<T> {
    this.assertUsable(pattern);
    const timeout = options.timeout ?? this.defaultTimeout;
    if (!Number.isFinite(timeout) || timeout <= 0) throw new TypeError('The timeout must be a positive number of milliseconds');
    const id = randomUUID();
    const frame = this.codec.encode({ kind: 'request', id, pattern, data });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(`No response to "${pattern}" within ${timeout} ms`, { code: 'TIMEOUT' }));
      }, timeout);
      this.pending.set(id, { pattern, resolve, reject, timer });
      let sent: Promise<void>;
      try {
        sent = this.transport.send(frame, { kind: 'request', pattern });
      } catch (error) {
        // A transport that throws synchronously must not leave the entry and its timer behind
        sent = Promise.reject(error);
      }
      sent.catch((error: unknown) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(error);
      });
    });
  }

  /** Sends an event and resolves when the transport has taken it. There is no reply and no delivery receipt. */
  async emit(pattern: string, data?: unknown): Promise<void> {
    this.assertUsable(pattern);
    await this.transport.send(this.codec.encode({ kind: 'event', id: randomUUID(), pattern, data }), { kind: 'event', pattern });
  }

  /** Rejects the requests still waiting (`CLOSED`), then releases the connection. Idempotent. */
  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(() => new RpcError('The client was closed', { code: 'CLOSED' }));
    await this.transport.close();
  }

  /** Closes the client when the app shuts down. */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  private assertUsable(pattern: string): void {
    if (this.closed) throw new RpcError('The client is closed', { code: 'CLOSED' });
    if (!this.started) throw new Error(`The client "${this.name}" is not started: it is created by ClientsModule when the app boots`);
    const problem = patternProblem(pattern);
    if (problem) throw new TypeError(problem);
  }

  private rejectAll(error: () => RpcError): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error());
    }
  }

  private receive(frame: string): FrameVerdict {
    let envelope;
    try {
      envelope = this.codec.decode(frame);
    } catch (error) {
      safeLog(this.logger, 'warn', `Dropped a message from "${this.name}" that failed verification: ${(error as { reason?: string }).reason ?? 'malformed'}`);
      return 'rejected';
    }
    if (envelope.kind !== 'response') return 'rejected';
    const entry = this.pending.get(envelope.id);
    // A late answer (after the timeout) or one for another pattern is ignored
    if (!entry || entry.pattern !== envelope.pattern) return 'accepted';
    this.pending.delete(envelope.id);
    clearTimeout(entry.timer);
    const response: ResponseEnvelope = envelope;
    if (response.error) {
      const { code, message, details } = response.error;
      entry.reject(new RpcError(String(message).slice(0, 1000), { code: String(code).slice(0, 100), details }));
    } else {
      entry.resolve(response.data ?? null);
    }
    return 'accepted';
  }
}

function checkName(name: unknown): string {
  if (typeof name !== 'string' || name === '') throw new TypeError('A client needs a non-empty "name"');
  return name;
}

function build(name: string, options: Omit<ClientOptions, 'name'>): ClientProxy {
  const transport = options?.transport;
  if (!transport || typeof transport.send !== 'function' || typeof transport.start !== 'function' || typeof transport.close !== 'function') {
    throw new TypeError(`The client "${name}" needs a transport, e.g. tcpClient({ host, port, signingKey })`);
  }
  const timeout = options.timeout ?? 5000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new TypeError(`The client "${name}" option "timeout" must be a positive number of milliseconds`);
  return new ClientProxy(name, transport, checkLogger(options.logger, `The client "${name}"`), timeout);
}

/** Registers the clients a module uses to call other services. Inject one with `@InjectClient(name)`. */
@Module({})
export class ClientsModule {
  /** Registers one client per entry, exported to the importing module. Invalid options throw a `TypeError` here. */
  static register(...clients: ClientOptions[]): DynamicModule {
    const names = new Set<string>();
    const providers: Provider[] = clients.map((client) => {
      const name = checkName(client?.name);
      if (names.has(name)) throw new TypeError(`ClientsModule.register: the client "${name}" is registered twice`);
      names.add(name);
      build(name, client); // fail now, not at the first message
      return { provide: getClientToken(name), useFactory: () => build(name, client) };
    });
    return { module: ClientsModule, providers, exports: providers.map((provider) => (provider as { provide: Token }).provide) };
  }

  /** Registers clients whose options come from factories, typically built from `ConfigService`. */
  static registerAsync(...clients: ClientAsyncOptions[]): DynamicModule {
    const names = new Set<string>();
    const providers: Provider[] = clients.map((client) => {
      const name = checkName(client?.name);
      if (names.has(name)) throw new TypeError(`ClientsModule.registerAsync: the client "${name}" is registered twice`);
      names.add(name);
      if (typeof client.useFactory !== 'function') throw new TypeError(`ClientsModule.registerAsync: the client "${name}" needs a useFactory`);
      return {
        provide: getClientToken(name),
        useFactory: async (...deps: any[]) => build(name, await client.useFactory(...deps)),
        inject: client.inject ?? [],
      };
    });
    return {
      module: ClientsModule,
      imports: clients.flatMap((client) => client.imports ?? []),
      providers,
      exports: providers.map((provider) => (provider as { provide: Token }).provide),
    };
  }
}
