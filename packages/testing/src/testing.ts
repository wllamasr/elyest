import { createApp, getApplicationContext, type AppOptions, type ApplicationContext, type Logger, type Provider, type Token } from '@elyest/core';

/** One call to the app's logger, recorded by the testing app instead of printed. */
export interface LogEntry {
  level: 'error' | 'warn';
  message: string;
  meta?: unknown;
}

export interface TestRequestInit {
  /** Sent as JSON, with `content-type: application/json`. */
  json?: unknown;
  /** A raw body (string, `FormData`, `Blob`...). Ignored when `json` is given. */
  body?: RequestInit['body'];
  headers?: Record<string, string>;
  /** Appended to the URL's query string. */
  query?: Record<string, string | number | boolean | undefined>;
}

/** A response with its body already read: `body` is the parsed JSON, or the text when the answer is not JSON. */
export interface TestResponse<T = any> {
  status: number;
  headers: Headers;
  text: string;
  body: T;
  /** The original `Response` (its body is already consumed). */
  raw: Response;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

/** Sends requests to the app without opening a port. */
export class TestClient {
  constructor(
    private readonly app: { handle(request: Request): Promise<Response> },
    private readonly origin: string,
    private readonly defaultHeaders: Record<string, string> = {},
  ) {}

  /** A client that adds `headers` to every request (a session cookie, a bearer token, an `x-test-user`...). */
  withHeaders(headers: Record<string, string>): TestClient {
    return new TestClient(this.app, this.origin, { ...this.defaultHeaders, ...headers });
  }

  async request<T = any>(method: Method, path: string, init: TestRequestInit = {}): Promise<TestResponse<T>> {
    const url = new URL(path, this.origin);
    for (const [key, value] of Object.entries(init.query ?? {})) if (value !== undefined) url.searchParams.append(key, String(value));
    const headers = new Headers({ ...this.defaultHeaders, ...(init.headers ?? {}) });
    let body = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
    const raw = await this.app.handle(new Request(url.toString(), { method, headers, body }));
    const text = await raw.text();
    let parsed: unknown = text;
    if ((raw.headers.get('content-type') ?? '').includes('json') && text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: raw.status, headers: raw.headers, text, body: parsed as T, raw };
  }

  get<T = any>(path: string, init?: TestRequestInit) {
    return this.request<T>('GET', path, init);
  }
  post<T = any>(path: string, init?: TestRequestInit) {
    return this.request<T>('POST', path, init);
  }
  put<T = any>(path: string, init?: TestRequestInit) {
    return this.request<T>('PUT', path, init);
  }
  patch<T = any>(path: string, init?: TestRequestInit) {
    return this.request<T>('PATCH', path, init);
  }
  delete<T = any>(path: string, init?: TestRequestInit) {
    return this.request<T>('DELETE', path, init);
  }
}

export interface TestingAppOptions extends AppOptions {
  /** The origin requests are sent to. Default `http://localhost`. */
  origin?: string;
  /** Print log calls as well as recording them. Default `false`: logs are only recorded in `logs`. */
  printLogs?: boolean;
}

/** An app built for a test: send requests with `http`, reach providers with `get`, and `close()` it (or `await using` it). */
export class TestingApp {
  /** Every call to the app's logger, in order. */
  readonly logs: LogEntry[];
  readonly http: TestClient;

  constructor(
    readonly app: Awaited<ReturnType<typeof createApp>>,
    logs: LogEntry[],
    origin: string,
  ) {
    this.logs = logs;
    this.http = new TestClient(app, origin);
  }

  get context(): ApplicationContext {
    return getApplicationContext(this.app);
  }

  /** An instance from the app, as `getApplicationContext(app).get(token)`. */
  get<T>(token: Token<T>, options?: { strict?: boolean }): T {
    return this.context.get(token, options);
  }

  /** Runs the shutdown hooks (closing connections). Safe to call more than once. */
  close(): Promise<void> {
    return this.context.close('test-teardown');
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Builds the app as `createApp` does, with its logger recorded instead of printed. */
export async function createTestingApp(options: TestingAppOptions = {}): Promise<TestingApp> {
  const { origin = 'http://localhost', printLogs = false, ...appOptions } = options;
  const logs: LogEntry[] = [];
  const record =
    (level: LogEntry['level']) =>
    (message: string, meta?: unknown): void => {
      logs.push({ level, message, meta });
      if (printLogs) (options.logger ?? console)[level](message, meta);
    };
  const logger: Logger = { error: record('error'), warn: record('warn') };
  const app = await createApp({ ...appOptions, logger });
  return new TestingApp(app, logs, origin);
}

/** The second step of `override(token)`: what replaces the token. */
export interface OverrideBy {
  useValue(value: unknown): TestingAppBuilder;
  useClass(type: new (...args: any[]) => unknown): TestingAppBuilder;
  useFactory(factory: (...deps: any[]) => unknown, inject?: Token[]): TestingAppBuilder;
}

/** Collects overrides fluently, then builds the testing app with `compile()`. */
export class TestingAppBuilder {
  private readonly overrides: Provider[] = [];

  constructor(private readonly options: TestingAppOptions) {}

  /** Replaces `token` wherever it is registered (or adds it to the root module). */
  override(token: Token): OverrideBy {
    const add = (provider: Provider) => {
      this.overrides.push(provider);
      return this;
    };
    return {
      useValue: (value) => add({ provide: token, useValue: value }),
      useClass: (type) => add({ provide: token, useClass: type }),
      useFactory: (factory, inject) => add({ provide: token, useFactory: factory, inject }),
    };
  }

  compile(): Promise<TestingApp> {
    return createTestingApp({ ...this.options, overrides: [...(this.options.overrides ?? []), ...this.overrides] });
  }
}

/** Starts a fluent testing app: `await testingApp({ modules: [AppModule] }).override(Mailer).useValue(fake).compile()`. */
export function testingApp(options: TestingAppOptions = {}): TestingAppBuilder {
  return new TestingAppBuilder(options);
}
