import { DependencyResolutionError, tokenName, type Constructor, type Container, type Token } from './container';
import { instancesInOrder } from './discovery';
import type { ModuleGraph } from './modules';

type Hook = 'onModuleInit' | 'onApplicationBootstrap' | 'onModuleDestroy' | 'beforeApplicationShutdown' | 'onApplicationShutdown';

/**
 * The running application's providers: look instances up, and run lifecycle hooks.
 * Init order: `onModuleInit` on every instance (imported modules first), then `onApplicationBootstrap`.
 * Shutdown order (reverse): `onModuleDestroy`, `beforeApplicationShutdown`, `onApplicationShutdown`.
 */
export class ApplicationContext {
  private initialized = false;
  private closing?: Promise<void>;

  constructor(readonly graph: ModuleGraph) {}

  /**
   * Resolves `token` from the root module, or from any module that provides it (`strict: false`, the default).
   * With `strict: true`, only what the root module can see.
   */
  get<T>(token: Token<T>, options: { strict?: boolean } = {}): T {
    const root = this.graph.root.container;
    if (options.strict || root.isVisible(token)) return root.get(token);
    const holder = this.graph.nodes.find((node) => node.container.hasOwn(token));
    if (!holder) throw new DependencyResolutionError(`No module of this application provides ${tokenName(token)}`);
    return holder.container.get(token);
  }

  /** The container of a module (by class), or of the root module. */
  getContainer(module?: Constructor): Container {
    if (!module) return this.graph.root.container;
    const node = this.graph.nodes.find((candidate) => candidate.metatype === module);
    if (!node) throw new DependencyResolutionError(`${module.name} is not a module of this application`);
    return node.container;
  }

  /** Runs `onModuleInit` then `onApplicationBootstrap`. Called by `createApp`; runs once. */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.run('onModuleInit', false);
    await this.run('onApplicationBootstrap', false);
  }

  /** Runs the shutdown hooks once (later calls wait for the first). Called when the app stops; call it yourself in tests that never listen. */
  close(signal?: string): Promise<void> {
    this.closing ??= (async () => {
      // Every shutdown hook runs even when an earlier one throws, so one failing provider cannot keep timers or connections open
      const errors: unknown[] = [];
      await this.run('onModuleDestroy', true, signal, errors);
      await this.run('beforeApplicationShutdown', true, signal, errors);
      await this.run('onApplicationShutdown', true, signal, errors);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, `${errors.length} shutdown hooks failed`);
    })();
    return this.closing;
  }

  /** Runs `hook` on every instance; with `errors`, a failing hook is recorded there and the others still run. */
  private async run(hook: Hook, reverse: boolean, signal?: string, errors?: unknown[]): Promise<void> {
    const instances = instancesInOrder(this.graph.nodes);
    if (reverse) instances.reverse();
    for (const instance of instances) {
      const fn = (instance as Record<string, unknown>)[hook];
      if (typeof fn !== 'function') continue;
      if (!errors) {
        await fn.call(instance, signal);
        continue;
      }
      try {
        await fn.call(instance, signal);
      } catch (error) {
        errors.push(error);
      }
    }
  }
}
