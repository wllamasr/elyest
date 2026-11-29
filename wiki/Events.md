# Events

`@elyest/events` is an in-process event bus. A provider emits an event, and the listeners that subscribed to it, anywhere in the app, run. Use it to decouple features (an order is created, the mailer and the audit log react) without the emitter knowing who listens. Events live in memory and are lost if the process stops: they are not a queue. For durable, retried or cross-process work, see the [Roadmap](Roadmap).

```sh
bun add @elyest/events
```

```ts
import { Injectable, Module, createApp } from '@elyest/core';
import { EventBus, EventsModule, OnEvent, defineEvent } from '@elyest/events';

export const orderCreated = defineEvent<{ id: string }>('order.created');

@Injectable()
export class Mailer {
  @OnEvent(orderCreated)
  async sendReceipt(order: { id: string }) {
    console.log(`receipt for ${order.id}`);
  }
}

@Injectable()
export class Orders {
  constructor(private readonly bus: EventBus) {}

  async create() {
    await this.bus.emit(orderCreated, { id: 'o-1' });
  }
}

@Module({ providers: [Mailer, Orders] })
class OrdersModule {}

const app = await createApp({ modules: [EventsModule.forRoot(), OrdersModule] });
```

`EventsModule.forRoot()` is global: `EventBus` can be injected in every module without importing it.

## Typed events

`defineEvent<T>(name)` returns a frozen `{ name }` that carries the payload type. `emit`, `emitStrict`, `on` and `@OnEvent` check the payload against it.

```ts
const userDeleted = defineEvent<{ userId: number }>('user.deleted');

await bus.emit(userDeleted, { userId: 7 }); // ok
await bus.emit(userDeleted, { userId: 'seven' }); // type error
```

Names are dot-separated segments (`order.created`). Empty segments and `*` are rejected with a `TypeError`. You can also emit a plain string, which is not type-checked.

## Patterns

`@OnEvent` and `EventBus.on` accept an `EventDefinition` or a string pattern.

| Pattern | Matches | Does not match |
| --- | --- | --- |
| `order.created` | `order.created` | `order.paid`, `order.created.late` |
| `order.*` | `order.created`, `order.paid` | `order`, `order.created.late` |
| `*.created` | `order.created` | `a.b.created` |
| `order.**` | `order.created`, `order.created.late` | `order` |
| `**` | every event | nothing |

`*` stands for exactly one segment. `**` stands for one or more segments and can only end a pattern. Anything else (`or*er`, `a.**.b`, empty segments) throws a `TypeError` when the decorator is applied or `on` is called.

## Listeners with `@OnEvent`

`@OnEvent(eventOrPattern, { priority? })` marks a method of a provider. Listeners are found with [`DiscoveryService`](Discovery) in the providers of every module. Controllers are not scanned: put the listener in a provider.

You can apply `@OnEvent` several times to one method. A listener receives the payload and the concrete event name that was emitted:

```ts
@Injectable()
export class Audit {
  @OnEvent('order.**')
  @OnEvent('user.*', { priority: 10 })
  record(payload: unknown, eventName: string) {
    console.log(eventName, payload);
  }
}
```

The bus looks for `@OnEvent` methods in `onModuleInit`, and also on every emit until its own `onModuleInit` has run. Each method is registered once, however many times the search runs. So the position of `EventsModule` in `modules` does not matter: an event emitted from another provider's `onModuleInit` reaches the listeners whether `EventsModule` is listed first or last. An event emitted earlier (from a constructor or an async factory) only reaches the listener providers that already exist at that moment.

A subclass that overrides an `@OnEvent` method must decorate the override again: the decorator belongs to the method it is written on, and the override has none.

For listeners that are not methods of a provider, call `bus.on`. It returns a function that unsubscribes:

```ts
const off = bus.on('order.*', (payload, name) => console.log(name, payload), { priority: 5 });
off();
```

## Ordering and priorities

Listeners with a higher `priority` run first (default `0`; negative values run last). Listeners with the same priority run concurrently, started in registration order. The next priority group starts when every listener of the previous group has finished. `emit` resolves after the last group.

Every listener of an event receives the same payload object. Treat it as read-only: the bus does not freeze or copy it.

## Errors: `emit` and `emitStrict`

`emit` runs every matching listener and never rejects because of a listener. A listener that throws, or returns a rejected promise, is logged with the event name and the `Class.method` of the listener, and the other listeners still run. A failing logger or an error value that cannot be printed does not make `emit` reject either. You can call `emit` without `await` and no unhandled rejection happens.

```ts
void bus.emit(orderCreated, { id: 'o-1' }); // fire and forget
```

`emitStrict` runs every listener too, but when any failed it rejects with an `AggregateError` whose `errors` hold the listener errors in the order they were collected. Nothing is logged for them. Use it when the caller must know that a listener failed.

```ts
try {
  await bus.emitStrict(orderCreated, { id: 'o-1' });
} catch (error) {
  if (error instanceof AggregateError) console.error(error.errors);
}
```

## Shutdown

When the app stops, `EventBus` first stops accepting events (`onModuleDestroy`): an emit after that logs a warning and resolves without running any listener. Then it waits for the listener runs already in flight (`beforeApplicationShutdown`), so `close()` returns after a slow listener finishes. Events that a draining listener emits are dropped, as any emit after shutdown began. See [Lifecycle Hooks](Lifecycle-Hooks).

## `EventBus`

| Member | Description |
| --- | --- |
| `on(eventOrPattern, listener, { priority? })` | Subscribes `listener(payload, eventName)`. Returns the unsubscribe function. |
| `emit(event, payload)` | Runs the matching listeners and waits. Never rejects because of a listener. |
| `emitStrict(event, payload)` | Same, but rejects with an `AggregateError` when a listener failed. |
| `listenerCount(event?)` | Listeners that would run for the concrete event, or all listeners without an argument. |

## Options

Pass them to `EventsModule.forRoot(options)`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `global` | `boolean` | `true` | Make `EventBus` injectable in every module. When `false`, import `EventsModule.forRoot({ global: false })` once and re-export it (see below). |
| `logger` | `{ error, warn }` | `console` | Receives listener failures (`error`) and dropped emits (`warn`). |

With `global: false`, each import of `EventsModule.forRoot(...)` creates its own `EventBus`. Two modules that import it separately get two separate buses, and an event emitted on one never reaches the listeners of the other. Import it in one module and share it through `exports`, or keep the default `global: true`.

## Errors and boot checks

- `EventsModule.forRoot` throws a `TypeError` when `options` is not an object, `global` is not a boolean, or `logger` lacks `error` or `warn` functions.
- `defineEvent` throws a `TypeError` for an empty name, an empty segment or a `*`.
- `@OnEvent` and `bus.on` throw a `TypeError` for an invalid pattern, a priority that is not a finite number, or (for `bus.on`) a listener that is not a function. `@OnEvent` also throws on anything that is not a method.
- `emit`, `emitStrict` and `listenerCount` throw a `TypeError` synchronously for an invalid or wildcard event name.
