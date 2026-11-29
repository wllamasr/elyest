import { describe, expect, it } from 'bun:test';
import 'reflect-metadata';
import { Container, DependencyResolutionError, Inject, Injectable, InjectionToken, Optional, optional } from '../src';

@Injectable()
class Clock {
  now() {
    return 42;
  }
}

@Injectable()
class Greeter {
  constructor(public readonly clock: Clock) {}
}

const CONFIG = new InjectionToken<{ name: string }>('config');

@Injectable()
class UsesToken {
  constructor(@Inject(CONFIG) public readonly config: { name: string }) {}
}

describe('Container', () => {
  it('injects constructor dependencies by type', () => {
    const container = new Container();
    const greeter = container.get(Greeter);
    expect(greeter.clock).toBeInstanceOf(Clock);
    expect(greeter.clock.now()).toBe(42);
  });

  it('keeps singletons per container, never across containers', () => {
    const a = new Container();
    const b = new Container();
    expect(a.get(Clock)).toBe(a.get(Clock));
    expect(a.get(Clock)).not.toBe(b.get(Clock));
  });

  it('creates a new transient instance every time', () => {
    @Injectable({ scope: 'transient' })
    class Fresh {}
    const container = new Container();
    expect(container.get(Fresh)).not.toBe(container.get(Fresh));
  });

  it('resolves tokens with @Inject, values, factories and aliases', () => {
    const container = new Container().register(
      { provide: CONFIG, useValue: { name: 'demo' } },
      { provide: 'answer', useFactory: (clock: Clock) => clock.now() + 1, inject: [Clock] },
      { provide: 'clock-alias', useExisting: Clock },
    );
    expect(container.get(UsesToken).config.name).toBe('demo');
    expect(container.get<number>('answer')).toBe(43);
    expect(container.get('clock-alias')).toBe(container.get(Clock));
  });

  it('lets a later registration override an earlier one (test doubles)', () => {
    const container = new Container().register(Clock, { provide: Clock, useValue: { now: () => 7 } });
    expect(container.get(Greeter).clock.now()).toBe(7);
  });

  it('fails with the requesting chain when a provider is missing', () => {
    class NotInjectable {}
    @Injectable()
    class NeedsIt {
      constructor(@Inject(NotInjectable) public readonly dep: NotInjectable) {}
    }
    expect(() => new Container().get(NeedsIt)).toThrow(/No provider for NotInjectable \(required by NeedsIt\)/);
  });

  it('fails clearly when a parameter type is an interface or primitive', () => {
    @Injectable()
    class Primitive {
      constructor(public readonly name: string) {}
    }
    expect(() => new Container().get(Primitive)).toThrow(/Cannot resolve parameter #0 of Primitive.*@Inject/);
  });

  it('reports a circular dependency with the whole cycle', () => {
    @Injectable()
    class A {
      constructor(@Inject('B') public readonly b: unknown) {}
    }
    @Injectable()
    class B {
      constructor(@Inject(A) public readonly a: unknown) {}
    }
    const container = new Container().register(A, { provide: 'B', useClass: B });
    expect(() => container.get(A)).toThrow(DependencyResolutionError);
    expect(() => container.get(A)).toThrow(/Circular dependency: A -> B -> A/);
  });

  it('resolves @Optional and optional() to undefined when missing', () => {
    @Injectable()
    class MaybeConfig {
      constructor(@Optional() @Inject('missing') public readonly value?: unknown) {}
    }
    const container = new Container().register({ provide: 'f', useFactory: (v: unknown) => v ?? 'none', inject: [optional('missing')] });
    expect(container.get(MaybeConfig).value).toBeUndefined();
    expect(container.get<string>('f')).toBe('none');
  });

  it('child containers see the parent but keep their own registrations', () => {
    const parent = new Container().register({ provide: 'x', useValue: 1 });
    const child = parent.createChild().register({ provide: 'y', useValue: 2 });
    expect(child.get<number>('x')).toBe(1);
    expect(child.get<number>('y')).toBe(2);
    expect(parent.has('y')).toBe(false);
  });

  it('validate() resolves every singleton eagerly', () => {
    @Injectable()
    class Broken {
      constructor(@Inject('nope') public readonly dep: unknown) {}
    }
    const container = new Container().register(Broken);
    expect(() => container.validate()).toThrow(/No provider for nope/);
  });

  it('injects the container itself', () => {
    const container = new Container();
    expect(container.get(Container)).toBe(container);
  });
});
