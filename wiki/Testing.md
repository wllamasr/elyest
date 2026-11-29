# Testing

An elyest app is an Elysia instance, so you can test it without opening a port: build it with `createApp`, send it a `Request` with `app.handle`, and read the `Response`. Replace real providers with test doubles through `overrides`. Every `createApp` call builds fresh containers, so tests never share instances.

```ts
import { describe, expect, it } from 'bun:test';
import { createApp } from '@elyest/core';
import { NotesModule, NotesService } from '../src/notes';

describe('GET /notes', () => {
  it('lists notes without internal fields', async () => {
    const app = await createApp({
      modules: [NotesModule],
      overrides: [{ provide: NotesService, useValue: { all: () => [{ id: 1, owner: 'a', text: 't', internal: 'x' }] } }],
    });

    const res = await app.handle(new Request('http://localhost/notes'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: 1, owner: 'a', text: 't' }]);
  });
});
```

Run tests with `bun test`. Add `reflect-metadata` to the test preload when your test files define decorated classes before importing `@elyest/core`, in `bunfig.toml`:

```toml
[test]
preload = ["reflect-metadata"]
```

## Overrides

`overrides` takes [providers](Dependency-Injection#providers). Each one replaces the token in every module that registers it, so the module under test keeps its real wiring and only the double changes. A token that no module registers is added to the root module, where every module can see it.

```ts
const sent: string[] = [];

const app = await createApp({
  modules: [AppModule],
  overrides: [
    { provide: Mailer, useValue: { send: (to: string) => sent.push(to) } },
    { provide: CONFIG, useValue: { databaseUrl: 'postgres://localhost/test' } },
  ],
});
```

## Reaching providers

`getApplicationContext(app).get(Token)` returns an instance from the running app, so a test can arrange state or check side effects:

```ts
import { getApplicationContext } from '@elyest/core';

const notes = getApplicationContext(app).get(NotesService);
notes.add('alice', 'seeded');
```

See [the application context](Lifecycle-Hooks#the-application-context).

## Shutdown in tests

`app.handle` never starts a server, so shutdown hooks do not run by themselves. Call `close()` when a test opens connections in `onModuleInit`:

```ts
import { afterEach } from 'bun:test';

afterEach(async () => {
  await getApplicationContext(app).close();
});
```

## Authentication in tests

Pass a test `authenticate` that reads a header you control, and the access rules run unchanged:

```ts
const app = await createApp({
  modules: [NotesModule],
  authenticate: ({ request }) => (request.headers.get('x-test-user') ? { id: request.headers.get('x-test-user') } : null),
});

const res = await app.handle(new Request('http://localhost/notes', { method: 'POST', headers: { 'x-test-user': 'alice' } }));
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

Wiring mistakes make `createApp` reject, so assert them with `rejects`:

```ts
import { BootError } from '@elyest/core';

await expect(createApp({ modules: [BrokenModule] })).rejects.toThrow(BootError);
```

Missing providers reject with a `DependencyResolutionError`; see [Dependency Injection](Dependency-Injection#errors-and-boot-checks).
