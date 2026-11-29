# Testing

An elyest app can be tested without opening a port: build it, send it requests, read the answers, and close it. `@elyest/testing` wraps that in a few helpers: a request client that parses answers, a fluent way to replace providers, a recorded logger, and automatic shutdown with `await using`. Every app built for a test has its own containers, so tests never share instances.

```sh
bun add -d @elyest/testing
```

```ts
import { describe, expect, it } from 'bun:test';
import { createTestingApp } from '@elyest/testing';
import { NotesModule, NotesService } from '../src/notes';

describe('GET /notes', () => {
  it('lists notes without internal fields', async () => {
    await using t = await createTestingApp({
      modules: [NotesModule],
      overrides: [{ provide: NotesService, useValue: { all: () => [{ id: 1, owner: 'a', text: 't', internal: 'x' }] } }],
    });

    const res = await t.http.get('/notes');

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 1, owner: 'a', text: 't' }]);
  });
});
```

Run tests with `bun test`. When test files define decorated classes, preload `reflect-metadata` in `bunfig.toml`:

```toml
[test]
preload = ["reflect-metadata"]
```

## `createTestingApp(options)`

Builds the app exactly as `createApp` does, with the same options (see [Configuration Reference](Configuration-Reference)), and returns a `TestingApp`. Wiring mistakes reject the same way, so a test can assert them.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| every `createApp` option | | | Passed to `createApp`. `logger` is replaced by a recording logger. |
| `origin` | `string` | `'http://localhost'` | The origin requests are sent to. |
| `printLogs` | `boolean` | `false` | Also print log calls (to the `logger` you pass, or `console`). |

A `TestingApp` has:

| Member | What it is |
| --- | --- |
| `http` | A `TestClient` that sends requests to the app. |
| `get(token)` | An instance from the app, like `getApplicationContext(app).get(token)`. |
| `logs` | Every call to the app's logger, as `{ level, message, meta }`. |
| `close()` | Runs the shutdown hooks; safe to call twice. |
| `app` / `context` | The Elysia app and its [application context](Lifecycle-Hooks#the-application-context). |

`await using t = ...` closes the app when the block ends, even when the test fails. Without `await using`, call `await t.close()` yourself (in `afterEach`, for example) whenever your providers open connections.

## Sending requests

`t.http.get(path, init?)`, `post`, `put`, `patch` and `delete` (or `request(method, path, init?)`) send a request and read the whole answer:

```ts
const res = await t.http.post<{ id: number }>('/notes', {
  json: { text: 'hello' },
  query: { draft: true },
  headers: { 'x-request-id': 'test-1' },
});

res.status; // 200
res.body.id; // parsed JSON, or the text when the answer is not JSON
res.text; // the raw text
res.headers.get('content-type');
```

| Request option | Type | Description |
| --- | --- | --- |
| `json` | `unknown` | Sent as JSON, with `content-type: application/json`. |
| `body` | string, `FormData`, `Blob`... | A raw body, when `json` is not given. |
| `headers` | `Record<string, string>` | Request headers. |
| `query` | `Record<string, string \| number \| boolean \| undefined>` | Appended to the query string; `undefined` values are skipped. |

`t.http.withHeaders(headers)` returns a client that adds headers to every request, handy for a signed-in user:

```ts
const alice = t.http.withHeaders({ authorization: `Bearer ${aliceToken}` });
await alice.post('/notes', { json: { text: 'mine' } });
```

## Replacing providers

Pass `overrides` (see [Dependency Injection](Dependency-Injection#providers)), or use the fluent builder: `testingApp(options)` returns a `TestingAppBuilder`; each `override(token)` is followed by `useValue`, `useClass` or `useFactory(factory, inject?)`, and `compile()` builds the `TestingApp`. Overrides given in `options.overrides` are kept.

```ts
import { testingApp } from '@elyest/testing';

await using t = await testingApp({ modules: [AppModule] })
  .override(Mailer)
  .useValue({ send: async () => {} })
  .override(Clock)
  .useClass(FrozenClock)
  .override(PAYMENTS)
  .useFactory((config: ConfigService) => new FakePayments(config), [ConfigService])
  .compile();
```

Each override replaces the token in every module that registers it, so the module under test keeps its real wiring and only the double changes. A token that no module registers is added to the root module.

## Authentication in tests

Pass a test `authenticate` that reads a header you control, and the access rules run unchanged:

```ts
await using t = await createTestingApp({
  modules: [NotesModule],
  authenticate: ({ request }) => {
    const id = request.headers.get('x-test-user');
    return id ? { id } : null;
  },
});

const anonymous = await t.http.post('/notes', { json: { text: 'x' } }); // 401
const alice = await t.http.withHeaders({ 'x-test-user': 'alice' }).post('/notes', { json: { text: 'x' } });
```

Never ship such an `authenticate` in the app itself: keep it in test files.

## Configuration and databases in tests

- Give [Config](Config) a plain object instead of `process.env`: `ConfigModule.forRoot({ env: { DATABASE_URL: '...' }, schema })`.
- Point [TypeORM](TypeORM#testing) at an in-memory `sqljs` database, or replace repositories with `getRepositoryToken(Entity)` overrides.

A project created by the [Project Generator](Project-Generator) builds its modules from an environment (`appOptions(env)`), so its tests pass their own.

## Logs

The app's logger records instead of printing, so expected errors do not clutter the output and a test can check them:

```ts
const res = await t.http.get('/reports/broken');
expect(res.status).toBe(500);
expect(t.logs.some((entry) => entry.level === 'error')).toBe(true);
```

## Without the testing package

Everything above is built on `@elyest/core`. You can do the same by hand:

```ts
import { createApp, getApplicationContext } from '@elyest/core';

const app = await createApp({ modules: [AppModule], overrides: [{ provide: Mailer, useValue: fakeMailer }] });
const res = await app.handle(new Request('http://localhost/notes'));
const notes = getApplicationContext(app).get(NotesService);
await getApplicationContext(app).close();
```

## Testing a provider alone

To unit-test a provider without HTTP, register it in a `Container` with its doubles:

```ts
import { Container } from '@elyest/core';

const container = new Container().register(BillingService, { provide: PaymentsGateway, useValue: fakeGateway });
await container.init();
const billing = container.get(BillingService);
```

See [Containers](Dependency-Injection#containers).

## Boot checks in tests

Wiring mistakes make app creation reject, so assert them with `rejects`:

```ts
import { BootError } from '@elyest/core';
import { createTestingApp } from '@elyest/testing';

await expect(createTestingApp({ modules: [BrokenModule] })).rejects.toThrow(BootError);
```

Missing providers reject with a `DependencyResolutionError`; see [Dependency Injection](Dependency-Injection#errors-and-boot-checks).
