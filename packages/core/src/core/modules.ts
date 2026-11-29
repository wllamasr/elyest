import 'reflect-metadata';
import { Container, InjectionToken, providerToken, tokenName, type Constructor, type Provider, type Token } from './container';
import { GLOBAL_KEY, MODULE_KEY, type DynamicModule, type ModuleImport, type ModuleMetadata } from './decorators';
import { BootError } from './routes';

/** One module instance of an application, with its own container. */
export class ModuleNode {
  readonly imports: ModuleNode[] = [];
  readonly providers: Provider[] = [];
  readonly controllers: Constructor[] = [];
  readonly exportTokens = new Set<Token>();
  readonly exportModules: ModuleNode[] = [];
  global = false;
  container!: Container;
  /** Raw `exports` entries, checked once every module is known. */
  rawExports: Array<Token | ModuleImport> = [];

  constructor(
    readonly name: string,
    readonly metatype: Constructor | undefined,
    readonly key: object,
  ) {}
}

/** The modules of one application. `nodes` is ordered so that a module comes after the modules it imports. */
export interface ModuleGraph {
  root: ModuleNode;
  nodes: ModuleNode[];
  globals: ModuleNode[];
  /** The module that declares a controller. */
  moduleOf(controller: Constructor): ModuleNode;
}

/** The module graph of the running application (injectable, for discovery and introspection). */
export const MODULE_GRAPH = new InjectionToken<ModuleGraph>('elyest:module-graph');

const isDynamicModule = (value: unknown): value is DynamicModule =>
  typeof value === 'object' && value !== null && typeof (value as DynamicModule).module === 'function';

const isModuleImport = (value: unknown): value is ModuleImport =>
  isDynamicModule(value) || (typeof value === 'function' && Reflect.hasOwnMetadata(MODULE_KEY, value));

function metadataOf(entry: ModuleImport, trail: string[]): { metatype: Constructor; metadata: ModuleMetadata; global: boolean } {
  const metatype = isDynamicModule(entry) ? entry.module : entry;
  const own: ModuleMetadata | undefined = Reflect.getOwnMetadata(MODULE_KEY, metatype);
  if (!own && !isDynamicModule(entry)) {
    throw new BootError(`${[...trail, metatype?.name ?? String(metatype)].join(' -> ')} is imported as a module but has no @Module()`);
  }
  const base = own ?? {};
  const dynamic: Partial<DynamicModule> = isDynamicModule(entry) ? entry : {};
  const metadata: ModuleMetadata = {
    imports: [...(base.imports ?? []), ...(dynamic.imports ?? [])],
    controllers: [...(base.controllers ?? []), ...(dynamic.controllers ?? [])],
    providers: [...(base.providers ?? []), ...(dynamic.providers ?? [])],
    exports: [...(base.exports ?? []), ...(dynamic.exports ?? [])],
  };
  const global = !!(dynamic.global ?? base.global ?? Reflect.getOwnMetadata(GLOBAL_KEY, metatype));
  return { metatype, metadata, global };
}

export interface BuildGraphOptions {
  /** Root modules of the app. */
  modules: ModuleImport[];
  /** App-level providers and controllers, held by a global root module. */
  providers: Provider[];
  controllers: Constructor[];
}

/**
 * Walks the module tree and builds one container per module. A static module class is one instance however often it is
 * imported; each dynamic module object is its own instance. Exports are checked here: a module may export only what it
 * provides, what its imports export, or a module it imports.
 */
export function buildModuleGraph(options: BuildGraphOptions): ModuleGraph {
  const byKey = new Map<object, ModuleNode>();
  const ordered: ModuleNode[] = [];

  const visit = (entry: ModuleImport, trail: string[]): ModuleNode => {
    if (!entry) throw new BootError(`${trail.join(' -> ') || 'createApp'} imports an undefined module (a circular import between files?)`);
    const known = byKey.get(entry);
    if (known) return known;
    const { metatype, metadata, global } = metadataOf(entry, trail);
    const node = new ModuleNode(metatype.name, metatype, entry);
    node.global = global;
    byKey.set(entry, node);
    for (const imported of metadata.imports ?? []) node.imports.push(visit(imported, [...trail, metatype.name]));
    node.providers.push(...(metadata.providers ?? []));
    node.controllers.push(...(metadata.controllers ?? []));
    node.rawExports = metadata.exports ?? [];
    ordered.push(node);
    return node;
  };

  const root = new ModuleNode('AppRoot', undefined, {});
  root.global = true;
  for (const entry of options.modules) root.imports.push(visit(entry, []));
  root.providers.push(...options.providers);
  root.controllers.push(...options.controllers);
  ordered.push(root);

  const globals = ordered.filter((node) => node.global);
  const controllerModules = new Map<Constructor, ModuleNode>();

  for (const node of ordered) {
    node.container = new Container({
      name: node.name,
      resolveExternal: (token) => visibleExporter(node, token, globals)?.container,
      explainMissing: (token) => explainMissing(node, token, ordered),
    });
    node.container.register(...node.providers);
    for (const controller of node.controllers) {
      const previous = controllerModules.get(controller);
      if (previous && previous !== node) {
        throw new BootError(`${controller.name} is declared as a controller by both ${previous.name} and ${node.name}`);
      }
      controllerModules.set(controller, node);
      node.container.register(controller);
    }
  }

  // The root exports everything it provides: app-level providers are visible to every module
  for (const token of root.container.tokens()) if (token !== Container) root.exportTokens.add(token);

  for (const node of ordered) {
    for (const entry of node.rawExports) {
      if (isModuleImport(entry)) {
        const target = byKey.get(entry) ?? node.imports.find((imported) => imported.metatype === entry);
        if (!target || !node.imports.includes(target)) {
          throw new BootError(`${node.name} exports the module ${tokenName(isDynamicModule(entry) ? entry.module : entry)}, which it does not import`);
        }
        node.exportModules.push(target);
        continue;
      }
      const token = entry as Token;
      const providedHere = node.container.hasOwn(token);
      const fromImports = node.imports.some((imported) => exporterOf(imported, token, new Set()));
      if (!providedHere && !fromImports) {
        throw new BootError(`${node.name} exports ${tokenName(token)}, which it neither provides nor receives from an imported module`);
      }
      node.exportTokens.add(token);
    }
  }

  return {
    root,
    nodes: ordered,
    globals,
    moduleOf(controller) {
      const node = controllerModules.get(controller);
      if (!node) throw new BootError(`${controller.name} is not declared by any module`);
      return node;
    },
  };
}

/** The module that actually provides `token` when `node` exports it (directly, by re-exporting a module, or by passing on an import's export). */
function exporterOf(node: ModuleNode, token: Token, seen: Set<ModuleNode>): ModuleNode | undefined {
  if (seen.has(node)) return undefined;
  seen.add(node);
  if (node.exportTokens.has(token)) {
    if (node.container.hasOwn(token)) return node;
    for (const imported of node.imports) {
      const found = exporterOf(imported, token, seen);
      if (found) return found;
    }
  }
  for (const reexported of node.exportModules) {
    const found = exporterOf(reexported, token, seen);
    if (found) return found;
  }
  return undefined;
}

/** Where `node` may get `token` from: an imported module's exports, then global modules' exports. */
function visibleExporter(node: ModuleNode, token: Token, globals: ModuleNode[]): ModuleNode | undefined {
  for (const imported of node.imports) {
    const found = exporterOf(imported, token, new Set());
    if (found) return found;
  }
  for (const global of globals) {
    if (global === node) continue;
    const found = exporterOf(global, token, new Set());
    if (found) return found;
  }
  return undefined;
}

function explainMissing(node: ModuleNode, token: Token, all: ModuleNode[]): string | undefined {
  const providers = all.filter((other) => other !== node && other.container?.hasOwn(token));
  if (!providers.length) return undefined;
  const provider = providers[0]!;
  if (!provider.exportTokens.has(token)) {
    return `It is provided by ${provider.name}, which does not export it. Add it to ${provider.name}'s exports and import ${provider.name} in ${node.name}.`;
  }
  return `It is exported by ${provider.name}, which ${node.name} does not import. Add ${provider.name} to ${node.name}'s imports.`;
}

/** Applies test overrides: each replaces the token in every module that registers it, or is added to the root module. */
export function applyOverrides(graph: ModuleGraph, overrides: Provider[]): void {
  for (const override of overrides) {
    const token = providerToken(override);
    const holders = graph.nodes.filter((node) => node.container.hasOwn(token));
    if (!holders.length) {
      graph.root.container.register(override);
      graph.root.exportTokens.add(token);
    }
    for (const node of holders) node.container.register(override);
  }
}
