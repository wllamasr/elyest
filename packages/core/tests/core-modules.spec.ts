import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import {
  Controller,
  DiscoveryService,
  Get,
  Global,
  Inject,
  Injectable,
  InjectionToken,
  MODULE_GRAPH,
  Module,
  Optional,
  Public,
  createApp,
  createDecorator,
  getApplicationContext,
  optional,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
  type BeforeApplicationShutdown,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };
const req = (path: string) => new Request(`http://localhost${path}`);

describe('async providers', () => {
  it('awaits an async factory before boot ends and injects its value synchronously', async () => {
    const DB = new InjectionToken<{ url: string }>('DB');
    const URL = new InjectionToken<string>('URL');

    @Injectable()
    class Repo {
      constructor(@Inject(DB) readonly db: { url: string }) {}
    }

    @Module({
      providers: [
        { provide: URL, useValue: 'postgres://local' },
        { provide: DB, useFactory: async (url: string) => ({ url: await Promise.resolve(url) }), inject: [URL] },
        Repo,
      ],
      exports: [Repo],
    })
    class DbModule {}

    const app = await createApp({ modules: [DbModule], logger: silent });
    expect(getApplicationContext(app).get(Repo).db.url).toBe('postgres://local');
  });

  it('passes undefined for an optional factory dependency and for an @Optional parameter', async () => {
    const MISSING = new InjectionToken<string>('MISSING');
    const VALUE = new InjectionToken<string>('VALUE');

    @Injectable()
    class UsesOptional {
      constructor(@Optional() @Inject(MISSING) readonly missing?: string) {}
    }

    const app = await createApp({
      providers: [{ provide: VALUE, useFactory: (missing?: string) => missing ?? 'fallback', inject: [optional(MISSING)] }, UsesOptional],
      logger: silent,
    });
    const context = getApplicationContext(app);
    expect(context.get(VALUE)).toBe('fallback');
    expect(context.get(UsesOptional).missing).toBeUndefined();
  });

  it('fails createApp when an async factory rejects', async () => {
    const BROKEN = new InjectionToken<string>('BROKEN');
    await expect(
      createApp({ providers: [{ provide: BROKEN, useFactory: async () => Promise.reject(new Error('cannot connect')) }], logger: silent }),
    ).rejects.toThrow(/cannot connect/);
  });
});

describe('module visibility', () => {
  it('refuses at boot a provider that another module provides but does not export', async () => {
    @Injectable()
    class Hidden {}

    @Module({ providers: [Hidden] })
    class OwnerModule {}

    @Injectable()
    class Consumer {
      constructor(readonly hidden: Hidden) {}
    }

    @Module({ imports: [OwnerModule], providers: [Consumer] })
    class ConsumerModule {}

    await expect(createApp({ modules: [ConsumerModule], logger: silent })).rejects.toThrow(
      /No provider for Hidden in ConsumerModule.*provided by OwnerModule, which does not export it/s,
    );
  });

  it('refuses at boot an exported provider whose module is not imported', async () => {
    @Injectable()
    class Mailer {}

    @Module({ providers: [Mailer], exports: [Mailer] })
    class MailModule {}

    @Injectable()
    class Signup {
      constructor(readonly mailer: Mailer) {}
    }

    @Module({ providers: [Signup] })
    class UsersModule {}

    await expect(createApp({ modules: [MailModule, UsersModule], logger: silent })).rejects.toThrow(
      /exported by MailModule, which UsersModule does not import/,
    );
  });

  it('refuses to export a token the module neither provides nor imports', async () => {
    const NOPE = new InjectionToken('NOPE');

    @Module({ exports: [NOPE] })
    class Liar {}

    await expect(createApp({ modules: [Liar], logger: silent })).rejects.toThrow(/Liar exports InjectionToken\(NOPE\), which it neither provides/);
  });

  it('shares one instance of a static module imported twice', async () => {
    @Injectable()
    class Counter {
      value = 0;
    }

    @Module({ providers: [Counter], exports: [Counter] })
    class CounterModule {}

    @Injectable()
    class A {
      constructor(readonly counter: Counter) {}
    }

    @Injectable()
    class B {
      constructor(readonly counter: Counter) {}
    }

    @Module({ imports: [CounterModule], providers: [A], exports: [A] })
    class AModule {}

    @Module({ imports: [CounterModule], providers: [B], exports: [B] })
    class BModule {}

    const app = await createApp({ modules: [AModule, BModule], logger: silent });
    const context = getApplicationContext(app);
    expect(context.get(A).counter).toBe(context.get(B).counter);
  });

  it('passes on what a re-exported module exports', async () => {
    @Injectable()
    class Clock {
      now = () => 42;
    }

    @Module({ providers: [Clock], exports: [Clock] })
    class ClockModule {}

    @Module({ imports: [ClockModule], exports: [ClockModule] })
    class CommonModule {}

    @Injectable()
    class Report {
      constructor(readonly clock: Clock) {}
    }

    @Module({ imports: [CommonModule], providers: [Report], exports: [Report] })
    class ReportModule {}

    const app = await createApp({ modules: [ReportModule], logger: silent });
    expect(getApplicationContext(app).get(Report).clock.now()).toBe(42);
  });

  it('refuses to export a module it does not import', async () => {
    @Module({})
    class Other {}

    @Module({ exports: [Other] })
    class Wrong {}

    await expect(createApp({ modules: [Wrong], logger: silent })).rejects.toThrow(/Wrong exports the module Other, which it does not import/);
  });

  it('makes app-level providers visible to every module', async () => {
    const CONFIG = new InjectionToken<{ name: string }>('CONFIG');

    @Injectable()
    class Greeter {
      constructor(@Inject(CONFIG) readonly config: { name: string }) {}
    }

    @Module({ providers: [Greeter], exports: [Greeter] })
    class GreeterModule {}

    const app = await createApp({ modules: [GreeterModule], providers: [{ provide: CONFIG, useValue: { name: 'elyest' } }], logger: silent });
    expect(getApplicationContext(app).get(Greeter).config.name).toBe('elyest');
  });
});

describe('global and dynamic modules', () => {
  it('exposes a @Global module to modules that do not import it', async () => {
    @Injectable()
    class Cache {
      store = new Map<string, string>();
    }

    @Global()
    @Module({ providers: [Cache], exports: [Cache] })
    class CacheModule {}

    @Injectable()
    class Profiles {
      constructor(readonly cache: Cache) {}
    }

    @Module({ providers: [Profiles], exports: [Profiles] })
    class ProfilesModule {}

    const app = await createApp({ modules: [CacheModule, ProfilesModule], logger: silent });
    const context = getApplicationContext(app);
    expect(context.get(Profiles).cache).toBe(context.get(Cache));
  });

  it('builds one instance per dynamic module object, merged with the static metadata', async () => {
    const OPTIONS = new InjectionToken<{ prefix: string }>('OPTIONS');

    @Injectable()
    class Prefixer {
      constructor(@Inject(OPTIONS) readonly options: { prefix: string }) {}
      apply = (value: string) => `${this.options.prefix}${value}`;
    }

    @Module({ providers: [Prefixer], exports: [Prefixer] })
    class PrefixModule {
      static forRoot(prefix: string): DynamicModule {
        return { module: PrefixModule, providers: [{ provide: OPTIONS, useValue: { prefix } }] };
      }
    }

    @Injectable()
    class UsesPrefix {
      constructor(readonly prefixer: Prefixer) {}
    }

    @Module({ imports: [PrefixModule.forRoot('v1:')], providers: [UsesPrefix], exports: [UsesPrefix] })
    class FeatureModule {}

    const app = await createApp({ modules: [FeatureModule], logger: silent });
    expect(getApplicationContext(app).get(UsesPrefix).prefixer.apply('x')).toBe('v1:x');
  });

  it('makes a dynamic module global with `global: true`', async () => {
    const SETTINGS = new InjectionToken<string>('SETTINGS');

    @Module({})
    class ConfigModule {
      static forRoot(value: string): DynamicModule {
        return { module: ConfigModule, global: true, providers: [{ provide: SETTINGS, useValue: value }], exports: [SETTINGS] };
      }
    }

    @Injectable()
    class Reader {
      constructor(@Inject(SETTINGS) readonly value: string) {}
    }

    @Module({ providers: [Reader], exports: [Reader] })
    class ReaderModule {}

    const app = await createApp({ modules: [ConfigModule.forRoot('on'), ReaderModule], logger: silent });
    expect(getApplicationContext(app).get(Reader).value).toBe('on');
  });

  it('refuses an import that is not a module', async () => {
    class NotAModule {}

    @Module({ imports: [NotAModule] })
    class Parent {}

    await expect(createApp({ modules: [Parent], logger: silent })).rejects.toThrow(/Parent -> NotAModule is imported as a module but has no @Module/);
  });

  it('refuses a controller declared by two modules', async () => {
    @Controller('/twice')
    class Twice {
      @Public()
      @Get()
      get() {
        return 1;
      }
    }

    @Module({ controllers: [Twice] })
    class One {}

    @Module({ controllers: [Twice] })
    class Two {}

    await expect(createApp({ modules: [One, Two], logger: silent })).rejects.toThrow(/Twice is declared as a controller by both One and Two/);
  });

  it('resolves a controller from its own module container', async () => {
    @Injectable()
    class Inventory {
      count = () => 7;
    }

    @Controller('/inventory')
    class InventoryController {
      constructor(private readonly inventory: Inventory) {}

      @Public()
      @Get()
      get() {
        return { count: this.inventory.count() };
      }
    }

    @Module({ controllers: [InventoryController], providers: [Inventory] })
    class InventoryModule {}

    const app = await createApp({ modules: [InventoryModule], logger: silent });
    const res = await app.handle(req('/inventory'));
    expect(await res.json()).toEqual({ count: 7 });
  });
});

describe('overrides across modules', () => {
  it('replaces a provider inside the module that registers it', async () => {
    @Injectable()
    class Payments {
      charge = () => 'real';
    }

    @Injectable()
    class Checkout {
      constructor(readonly payments: Payments) {}
    }

    @Module({ providers: [Payments, Checkout], exports: [Checkout] })
    class ShopModule {}

    const app = await createApp({ modules: [ShopModule], overrides: [{ provide: Payments, useValue: { charge: () => 'fake' } }], logger: silent });
    expect(getApplicationContext(app).get(Checkout).payments.charge()).toBe('fake');
  });
});

describe('lifecycle hooks', () => {
  it('runs init hooks imported modules first and shutdown hooks in reverse, once', async () => {
    const calls: string[] = [];
    const hooks = (name: string) =>
      class implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown, OnApplicationShutdown {
        onModuleInit() {
          calls.push(`${name}:init`);
        }
        onApplicationBootstrap() {
          calls.push(`${name}:bootstrap`);
        }
        onModuleDestroy(signal?: string) {
          calls.push(`${name}:destroy:${signal}`);
        }
        beforeApplicationShutdown() {
          calls.push(`${name}:before`);
        }
        async onApplicationShutdown() {
          await Promise.resolve();
          calls.push(`${name}:shutdown`);
        }
      };

    const Low = hooks('low');
    const High = hooks('high');
    Injectable()(Low);
    Injectable()(High);

    @Module({ providers: [Low], exports: [Low] })
    class LowModule {}

    @Module({ imports: [LowModule], providers: [High], exports: [High] })
    class HighModule {}

    const app = await createApp({ modules: [HighModule], logger: silent });
    expect(calls).toEqual(['low:init', 'high:init', 'low:bootstrap', 'high:bootstrap']);

    calls.length = 0;
    const context = getApplicationContext(app);
    await Promise.all([context.close('SIGTERM'), context.close('SIGTERM')]);
    await context.close();
    expect(calls).toEqual(['high:destroy:SIGTERM', 'low:destroy:SIGTERM', 'high:before', 'low:before', 'high:shutdown', 'low:shutdown']);
  });

  it('runs the shutdown hooks of what was built when createApp fails midway', async () => {
    const closed: string[] = [];

    @Injectable()
    class Connection implements OnApplicationShutdown {
      onApplicationShutdown(signal?: string) {
        closed.push(`connection:${signal}`);
      }
    }

    @Module({ providers: [Connection], exports: [Connection] })
    class DatabaseModule {}

    const BROKEN = new InjectionToken('BROKEN');

    @Module({ imports: [DatabaseModule], providers: [{ provide: BROKEN, useFactory: async () => Promise.reject(new Error('second step failed')) }] })
    class FeatureModule {}

    await expect(createApp({ modules: [FeatureModule], logger: silent })).rejects.toThrow('second step failed');
    expect(closed).toEqual(['connection:boot-failure']);
  });

  it('runs every shutdown hook when one throws, then rejects close() with the error', async () => {
    const ran: string[] = [];

    @Injectable()
    class First implements OnModuleDestroy {
      onModuleDestroy() {
        ran.push('first');
      }
    }

    @Injectable()
    class Broken implements OnModuleDestroy {
      constructor(readonly first: First) {}
      onModuleDestroy() {
        throw new Error('destroy failed');
      }
    }

    @Injectable()
    class Pool implements OnApplicationShutdown {
      onApplicationShutdown() {
        ran.push('pool');
      }
    }

    const app = await createApp({ providers: [First, Broken, Pool], logger: silent });
    await expect(getApplicationContext(app).close()).rejects.toThrow('destroy failed');
    expect(ran).toEqual(['first', 'pool']);
  });

  it('rejects close() with an AggregateError when several shutdown hooks throw', async () => {
    @Injectable()
    class A implements OnApplicationShutdown {
      onApplicationShutdown() {
        throw new Error('a failed');
      }
    }

    @Injectable()
    class B implements OnApplicationShutdown {
      onApplicationShutdown() {
        throw new Error('b failed');
      }
    }

    const app = await createApp({ providers: [A, B], logger: silent });
    const error = await getApplicationContext(app).close().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message).sort()).toEqual(['a failed', 'b failed']);
  });

  it('fails createApp when onModuleInit throws', async () => {
    @Injectable()
    class Fails implements OnModuleInit {
      onModuleInit() {
        throw new Error('init failed');
      }
    }

    await expect(createApp({ providers: [Fails], logger: silent })).rejects.toThrow(/init failed/);
  });
});

describe('DiscoveryService', () => {
  const Job = createDecorator<{ every: string }>('job');
  const Tagged = createDecorator<string>('tagged');

  it('finds classes and methods marked with a custom decorator, controllers only when asked', async () => {
    @Injectable()
    @Tagged('reports')
    class ReportJobs {
      ran: string[] = [];

      @Job({ every: '1h' })
      hourly() {
        this.ran.push('hourly');
      }

      helper() {}
    }

    @Controller('/jobs')
    class JobsController {
      @Public()
      @Get()
      @Job({ every: 'never' })
      list() {
        return [];
      }
    }

    @Module({ providers: [ReportJobs], controllers: [JobsController] })
    class JobsModule {}

    let found: ReturnType<DiscoveryService['getMethodsWithMetadata']> = [];
    @Injectable()
    class Scheduler implements OnModuleInit {
      constructor(private readonly discovery: DiscoveryService) {}
      onModuleInit() {
        found = this.discovery.getMethodsWithMetadata(Job);
      }
    }

    const app = await createApp({ modules: [JobsModule], providers: [Scheduler], logger: silent });
    expect(found.map((method) => [method.methodName, method.metadata, method.module])).toEqual([['hourly', { every: '1h' }, 'JobsModule']]);
    (found[0]!.handler as Function).call(found[0]!.instance);
    expect((found[0]!.instance as InstanceType<typeof ReportJobs>).ran).toEqual(['hourly']);

    const discovery = getApplicationContext(app).get(DiscoveryService);
    // The metadata type is inferred from the decorator (checked by the typecheck)
    const every: string = discovery.getMethodsWithMetadata(Job)[0]!.metadata.every;
    expect(every).toBe('1h');
    expect(discovery.getMethodsWithMetadata(Job, { includeControllers: true }).map((method) => method.methodName).sort()).toEqual(['hourly', 'list']);
    expect(discovery.getClassesWithMetadata<string>(Tagged).map((entry) => [entry.metatype, entry.metadata])).toEqual([[ReportJobs, 'reports']]);
    expect(discovery.getControllers().map((entry) => entry.metatype)).toEqual([JobsController]);
    const providers = discovery.getProviders().map((entry) => entry.metatype);
    expect(providers).toContain(ReportJobs);
    expect(providers).toContain(Scheduler);
    expect(providers).not.toContain(DiscoveryService);
  });

  it('injects the module graph', async () => {
    @Injectable()
    class Inspector {
      constructor(@Inject(MODULE_GRAPH) readonly graph: { nodes: Array<{ name: string }> }) {}
    }

    @Module({})
    class Empty {}

    const app = await createApp({ modules: [Empty], providers: [Inspector], logger: silent });
    expect(getApplicationContext(app).get(Inspector).graph.nodes.map((node) => node.name)).toEqual(['Empty', 'AppRoot']);
  });
});
