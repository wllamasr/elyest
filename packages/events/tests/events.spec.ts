import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { Controller, Get, Injectable, Module, Public, createApp, getApplicationContext, type OnModuleInit } from '@elyest/core';
import { EventBus, EventsModule, OnEvent, defineEvent } from '../src';

const logger = () => ({ error: mock((..._args: unknown[]) => {}), warn: mock((..._args: unknown[]) => {}) });

const orderCreated = defineEvent<{ id: string }>('order.created');

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

async function boot(modules: any[], log = logger()) {
  const app = await createApp({ modules, logger: log });
  const bus = getApplicationContext(app).get(EventBus);
  return { app, bus, log, close: () => getApplicationContext(app).close() };
}

describe('defineEvent', () => {
  it('returns a frozen definition that carries the payload type', async () => {
    const event = defineEvent<{ id: number }>('order.paid');
    expect(event.name).toBe('order.paid');
    expect(Object.isFrozen(event)).toBe(true);
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
    const seen: number[] = [];
    bus.on(event, (payload) => void seen.push(payload.id));
    await bus.emit(event, { id: 1 });
    // @ts-expect-error the payload must match the event definition
    await bus.emit(event, { id: 'one' });
    expect(seen).toEqual([1, 'one' as unknown as number]);
    await close();
  });

  it('rejects invalid names with a TypeError', () => {
    for (const name of ['', 'a..b', '.a', 'a.', 'order.*', '*', 'a.**']) expect(() => defineEvent(name)).toThrow(TypeError);
    expect(() => defineEvent(5 as unknown as string)).toThrow(TypeError);
  });
});

describe('pattern matching', () => {
  const table: Array<[string, string, boolean]> = [
    ['order.created', 'order.created', true],
    ['order.created', 'order.paid', false],
    ['order.created', 'order.created.late', false],
    ['order.*', 'order.created', true],
    ['order.*', 'order', false],
    ['order.*', 'order.created.late', false],
    ['*.created', 'order.created', true],
    ['*.created', 'a.b.created', false],
    ['order.**', 'order.created', true],
    ['order.**', 'order.created.late', true],
    ['order.**', 'order', false],
    ['order.**', 'user.created', false],
    ['**', 'order', true],
    ['**', 'order.created.late', true],
    ['*', 'order', true],
    ['*', 'order.created', false],
  ];

  for (const [pattern, name, expected] of table) {
    it(`"${pattern}" ${expected ? 'matches' : 'does not match'} "${name}"`, async () => {
      const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
      const listener = mock(() => {});
      bus.on(pattern, listener);
      await bus.emit(name, 1);
      expect(listener).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) expect(listener).toHaveBeenCalledWith(1, name);
      await close();
    });
  }

  it('rejects invalid patterns with a TypeError', async () => {
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
    for (const pattern of ['', 'a..b', '**.a', 'a.**.b', 'or*er.created', 'a.b*']) {
      expect(() => bus.on(pattern, () => {})).toThrow(TypeError);
      expect(() => OnEvent(pattern)).toThrow(TypeError);
    }
    await close();
  });

  it('rejects wildcards and bad names when emitting', async () => {
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
    expect(() => bus.emit('order.*', 1)).toThrow(TypeError);
    expect(() => bus.emitStrict('', 1)).toThrow(TypeError);
    expect(() => bus.listenerCount('a.*')).toThrow(TypeError);
    await close();
  });
});

describe('priority', () => {
  it('runs higher priorities first and keeps registration order inside a priority', async () => {
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
    const order: string[] = [];
    bus.on('a', () => void order.push('low'), { priority: -5 });
    bus.on('a', () => void order.push('default-1'));
    bus.on('a', () => void order.push('high'), { priority: 10 });
    bus.on('a', () => void order.push('default-2'));
    await bus.emit('a');
    expect(order).toEqual(['high', 'default-1', 'default-2', 'low']);
    await close();
  });

  it('waits for a priority group before starting the next one', async () => {
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
    const order: string[] = [];
    bus.on('a', async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push('slow-high');
    }, { priority: 1 });
    bus.on('a', () => void order.push('low'));
    await bus.emit('a');
    expect(order).toEqual(['slow-high', 'low']);
    await close();
  });

  it('applies the priority of @OnEvent and rejects a bad one', async () => {
    const order: string[] = [];
    @Injectable()
    class Listeners {
      @OnEvent('a')
      first() {
        order.push('first');
      }
      @OnEvent('a', { priority: 5 })
      second() {
        order.push('second');
      }
    }
    @Module({ providers: [Listeners] })
    class Feature {}
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() }), Feature]);
    await bus.emit('a');
    expect(order).toEqual(['second', 'first']);
    expect(() => OnEvent('a', { priority: Number.NaN })).toThrow(TypeError);
    await close();
  });
});

describe('@OnEvent discovery', () => {
  it('finds listeners in providers of several modules, with definitions and patterns, several decorators per method', async () => {
    const calls: string[] = [];
    @Injectable()
    class Mailer {
      @OnEvent(orderCreated)
      @OnEvent('user.*')
      handle(_payload: unknown, name: string) {
        calls.push(`mailer:${name}`);
      }
    }
    @Injectable()
    class Audit {
      @OnEvent('**')
      all(_payload: unknown, name: string) {
        calls.push(`audit:${name}`);
      }
    }
    @Module({ providers: [Mailer] })
    class MailModule {}
    @Module({ providers: [Audit] })
    class AuditModule {}
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() }), MailModule, AuditModule]);
    expect(bus.listenerCount()).toBe(3);
    expect(bus.listenerCount('order.created')).toBe(2);
    await bus.emit(orderCreated, { id: 'x' });
    await bus.emit('user.signed-up');
    await bus.emit('invoice.sent');
    expect(calls.sort()).toEqual(
      ['audit:invoice.sent', 'audit:order.created', 'audit:user.signed-up', 'mailer:order.created', 'mailer:user.signed-up'].sort(),
    );
    await close();
  });

  it('does not register a listener twice when discovery runs again', async () => {
    @Injectable()
    class Once {
      calls = 0;
      @OnEvent('a')
      handle() {
        this.calls++;
      }
    }
    @Module({ providers: [Once] })
    class Feature {}
    const { app, bus, close } = await boot([EventsModule.forRoot({ logger: logger() }), Feature]);
    bus.onModuleInit();
    bus.listenerCount();
    await bus.emit('a');
    expect(bus.listenerCount()).toBe(1);
    expect(getApplicationContext(app).get(Once).calls).toBe(1);
    await close();
  });

  it('ignores listeners declared on controllers', async () => {
    const seen = mock(() => {});
    @Controller('/c')
    class Ctl {
      @OnEvent('a')
      handle() {
        seen();
      }
    }
    @Module({ controllers: [Ctl] })
    class Feature {}
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() }), Feature]);
    await bus.emit('a');
    expect(seen).not.toHaveBeenCalled();
    expect(bus.listenerCount()).toBe(0);
    await close();
  });

  for (const position of ['first', 'last'] as const) {
    it(`an event emitted from another provider's onModuleInit reaches listeners with EventsModule listed ${position}`, async () => {
      const received: string[] = [];
      @Injectable()
      class Listener {
        @OnEvent(orderCreated)
        handle(payload: { id: string }) {
          received.push(payload.id);
        }
      }
      @Injectable()
      class Starter implements OnModuleInit {
        constructor(private readonly bus: EventBus) {}
        async onModuleInit() {
          await this.bus.emit(orderCreated, { id: 'boot' });
        }
      }
      @Module({ providers: [Listener, Starter] })
      class Feature {}
      const events = EventsModule.forRoot({ logger: logger() });
      const { close } = await boot(position === 'first' ? [events, Feature] : [Feature, events]);
      expect(received).toEqual(['boot']);
      await close();
    });
  }
});

describe('errors', () => {
  it('logs sync and async listener errors, resolves, and leaves no unhandled rejection', async () => {
    @Injectable()
    class Flaky {
      @OnEvent('a')
      boom() {
        throw new Error('sync failure');
      }
      @OnEvent('a')
      async later() {
        await Promise.resolve();
        throw new Error('async failure');
      }
    }
    @Module({ providers: [Flaky] })
    class Feature {}
    const log = logger();
    const { bus, close } = await boot([EventsModule.forRoot({ logger: log }), Feature], log);
    const ok = mock(() => {});
    bus.on('a', ok);
    await expect(bus.emit('a')).resolves.toBeUndefined();
    void bus.emit('a'); // fire and forget
    await new Promise((r) => setTimeout(r, 10));
    expect(ok).toHaveBeenCalledTimes(2);
    const messages = log.error.mock.calls.map((call) => String(call[0]));
    expect(messages).toContain('Listener Flaky.boom failed for event "a": sync failure');
    expect(messages).toContain('Listener Flaky.later failed for event "a": async failure');
    expect(unhandled).toEqual([]);
    await close();
  });

  it('emitStrict runs every listener and rejects with an AggregateError', async () => {
    const log = logger();
    const { bus, close } = await boot([EventsModule.forRoot({ logger: log })], log);
    const after = mock(() => {});
    bus.on('a', () => {
      throw new Error('one');
    }, { priority: 2 });
    bus.on('a', async () => {
      throw new Error('two');
    });
    bus.on('a', after, { priority: -1 });
    const error = await bus.emitStrict('a', 1).catch((e) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual(['one', 'two']);
    expect(after).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
    await expect(bus.emitStrict('nobody.listens')).resolves.toBeUndefined();
    await close();
  });
});

describe('emit never rejects', () => {
  it('survives a listener that throws a value String() cannot convert', async () => {
    const log = logger();
    const { bus, close } = await boot([EventsModule.forRoot({ logger: log })], log);
    bus.on('a', () => {
      throw Object.create(null);
    });
    await expect(bus.emit('a')).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(String(log.error.mock.calls[0]![0])).toContain('[object Object]');
    await close();
  });

  it('survives a logger whose methods throw', async () => {
    const broken = {
      error: mock(() => {
        throw new Error('logger down');
      }),
      warn: mock(() => {
        throw new Error('logger down');
      }),
    };
    const { bus, close } = await boot([EventsModule.forRoot({ logger: broken })], logger());
    bus.on('a', () => {
      throw new Error('x');
    });
    await expect(bus.emit('a')).resolves.toBeUndefined();
    expect(broken.error).toHaveBeenCalledTimes(1);
    await close();
    await expect(bus.emit('a')).resolves.toBeUndefined();
    expect(broken.warn).toHaveBeenCalledTimes(1);
  });

  it('survives an async logger that rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const rejecting = { error: mock(async () => Promise.reject(new Error('logger down'))), warn: mock(async () => Promise.reject(new Error('logger down'))) };
      const { bus, close } = await boot([EventsModule.forRoot({ logger: rejecting as any })], logger());
      bus.on('a', () => {
        throw new Error('x');
      });
      await expect(bus.emit('a')).resolves.toBeUndefined();
      await close();
      await Bun.sleep(10);
      expect(rejecting.error).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('early emits', () => {
  it('keeps discovering on every emit until the bus has initialised', async () => {
    const received: string[] = [];
    @Injectable()
    class First {
      constructor(bus: EventBus) {
        void bus.emit('early', 'first');
      }
    }
    @Injectable()
    class Listener {
      @OnEvent('early')
      handle(payload: string) {
        received.push(payload);
      }
    }
    @Injectable()
    class Last {
      constructor(bus: EventBus, _listener: Listener) {
        void bus.emit('early', 'last');
      }
    }
    @Module({ providers: [First, Listener, Last] })
    class Feature {}
    const { close } = await boot([EventsModule.forRoot({ logger: logger() }), Feature]);
    expect(received).toEqual(['last']);
    await close();
  });
});

describe('unsubscribe', () => {
  it('stops delivering after the returned function is called', async () => {
    const { bus, close } = await boot([EventsModule.forRoot({ logger: logger() })]);
    const listener = mock(() => {});
    const off = bus.on('a', listener);
    await bus.emit('a');
    off();
    off();
    await bus.emit('a');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount('a')).toBe(0);
    await close();
  });
});

describe('module options', () => {
  it('rejects impossible options with a TypeError', () => {
    expect(() => EventsModule.forRoot({ logger: {} as any })).toThrow(TypeError);
    expect(() => EventsModule.forRoot({ global: 'yes' as any })).toThrow(TypeError);
    expect(() => EventsModule.forRoot(null as any)).toThrow(TypeError);
  });

  it('is global by default and can be local', () => {
    expect(EventsModule.forRoot().global).toBe(true);
    expect(EventsModule.forRoot({ global: false }).global).toBe(false);
  });
});

describe('shutdown', () => {
  it('waits for an in-flight slow listener and drops emits made after shutdown began', async () => {
    const gate = deferred();
    let finished = false;
    const log = logger();
    const { bus, close } = await boot([EventsModule.forRoot({ logger: log })], log);
    const late = mock(() => {});
    bus.on('slow', async () => {
      await gate.promise;
      finished = true;
    });
    bus.on('after', late);
    const emitted = bus.emit('slow');
    const closing = close();
    let closed = false;
    void closing.then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(closed).toBe(false);
    await expect(bus.emit('after')).resolves.toBeUndefined();
    expect(late).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    gate.resolve();
    await closing;
    await emitted;
    expect(finished).toBe(true);
    expect(closed).toBe(true);
  });
});

describe('emitting from a route', () => {
  it('works through a real app', async () => {
    const received: string[] = [];
    @Injectable()
    class Listener {
      @OnEvent(orderCreated)
      handle(payload: { id: string }) {
        received.push(payload.id);
      }
    }
    @Controller('/orders')
    class Orders {
      constructor(private readonly bus: EventBus) {}
      @Get('/create')
      @Public()
      async create() {
        await this.bus.emit(orderCreated, { id: 'o-1' });
        return { ok: true };
      }
    }
    @Module({ providers: [Listener], controllers: [Orders] })
    class Feature {}
    const app = await createApp({ modules: [Feature, EventsModule.forRoot({ logger: logger() })], logger: logger() });
    const response = await app.handle(new Request('http://localhost/orders/create'));
    expect(response.status).toBe(200);
    expect(received).toEqual(['o-1']);
    await getApplicationContext(app).close();
  });
});
