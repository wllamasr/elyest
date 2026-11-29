---
name: wiki-docs
description: How to write and update elyest's user documentation, which lives in the repository's wiki/ folder and is published to the GitHub wiki. Use whenever a change adds, removes, renames or changes anything a user can touch (exports, decorators, createApp options, defaults, errors, boot checks, packages), and whenever asked to write, fix, review or reorganise documentation.
---

# Writing elyest documentation

The user documentation is the GitHub wiki of `wllamasr/elyest`. Its source is the `wiki/` folder of the repository. `.github/workflows/wiki.yml` publishes `wiki/` on every push to `main`, so editing on github.com is pointless: the next publish overwrites it.

## When this applies

Update `wiki/` in the same commit as the code whenever a change touches something a user can see:
- an export of any package (added, removed, renamed, new parameter or option, changed type);
- a decorator, a `createApp` option or one of its defaults;
- an HTTP status, error code, error message shape, or header the framework sends;
- a boot check (what makes `createApp` throw);
- a new package, or a new subpath export.

Internal refactors with no visible effect need no documentation change.

## Steps

1. **Find the pages.** Run `grep -rn "<SymbolName>" wiki/` to see where the thing is documented, then read `wiki/_Sidebar.md` to see the page structure.
2. **Edit or create pages** following the conventions below. A new page also gets an entry in `wiki/_Sidebar.md` and, if it is a main topic, in `wiki/Home.md`.
3. **Update examples.** Every code sample must compile against the current API. Copy the signature from the source, not from memory.
4. **Run `bun run docs:check`.** It fails when a runtime export of a package is not mentioned in any wiki page, or when a link between wiki pages points to a page or a heading (`#anchor`) that does not exist. Fix every failure; never add exclusions to silence one.
5. **Re-read the diff** of `wiki/` as a newcomer would: does each page say what the thing is, when to use it, and show it working?

## Conventions

- **English only**, plain and direct. Second person ("you register…"). Short sentences.
- **File names are page titles**: `Dependency-Injection.md` becomes the "Dependency Injection" page. Use `Title-Case-With-Hyphens.md`. Special files: `Home.md` (landing page), `_Sidebar.md` (navigation), `_Footer.md`.
- **Links between pages** use the page name without the extension: `[Modules](Modules)` or `[dynamic modules](Modules#dynamic-modules)`. Anchors are the heading in lower case with spaces replaced by hyphens.
- **Page shape**:
  1. One paragraph: what it is and when you need it.
  2. A minimal working example.
  3. Details by subsection (`##`), each with a short example when behaviour is not obvious.
  4. A reference table for options, with columns *Option*, *Type*, *Default* and *Description*.
  5. "Errors and boot checks", when the feature can make `createApp` throw or answer an error.
- **Code fences** are tagged (`ts`, `sh`, `json`). Imports in samples use the published names (`@elyest/core`, `@elyest/core/security`), never relative paths.
- **Name things exactly** as they are exported (`createApp`, `@Authorize`, `DiscoveryService`). Write symbols in backticks.
- **State defaults and failure modes.** Readers need to know what happens when they do nothing, and what happens when they get it wrong.
- **No history.** Document how things work now. Do not mention earlier versions of the code, other projects it came from or migrations; changes go in commit messages and release notes.

## Page map

| Page | Covers |
| --- | --- |
| `Home.md` | What elyest is, install, links to every topic |
| `Getting-Started.md` | First app end to end |
| `Project-Generator.md` | `create-elyest`: options, generated layout, programmatic API |
| `Controllers-and-Routes.md` | `@Controller`, route and parameter decorators, `createParamDecorator` |
| `Request-Pipeline.md` | The order of every step of a request |
| `Access-Control.md` | `@Public`, `@Authenticated`, `@Authorize`, `authenticate`, `authorizer`, `AUTHENTICATOR`/`AUTHORIZER`, rule trees |
| `Validation-and-Serialization.md` | Schemas on parameters, `@Serialize`, validation errors |
| `Dependency-Injection.md` | Container, providers, tokens, scopes, async providers |
| `Modules.md` | `@Module`, imports and exports, global and dynamic modules |
| `Lifecycle-Hooks.md` | Init and shutdown hooks and their order |
| `Discovery.md` | `DiscoveryService`, `MODULE_GRAPH`, `APP_ROUTES` and building decorator-driven modules |
| `Guards-and-Interceptors.md` | Guards, interceptors, `SetMetadata`, `Reflector` |
| `Error-Handling.md` | `HttpError` classes and the error answer shape |
| `HTTP-Security.md` | CORS, security headers, CSRF, body limits |
| `Security-Helpers.md` | Rate limiting, client IP, secrets, sealed secrets, encryption, redaction |
| `Safe-Fetch.md` | SSRF-safe HTTP client |
| `Webhook-Signatures.md` | Signing and verifying webhooks |
| `Request-Memo.md` | Per-request memoisation |
| `Configuration-Reference.md` | Every `createApp` option |
| `Config.md` | `@elyest/config`: `ConfigModule`, `ConfigService`, namespaces |
| `TypeORM.md` | `@elyest/typeorm`: data sources, repositories, transactions |
| `Auth.md` | `@elyest/auth`: `AuthModule`, strategies, `JwtService`, API keys, passwords |
| `Cache.md` | `@elyest/cache`: `CacheModule`, `CacheService`, stores, HTTP response cache |
| `Scheduling.md` | `@elyest/schedule`: cron syntax, `@Cron`/`@Interval`/`@Timeout`, `SchedulerRegistry` |
| `Events.md` | `@elyest/events`: `defineEvent`, `@OnEvent`, `EventBus` |
| `OpenAPI.md` | `@elyest/openapi`: generated documents, decorators, serving |
| `Queues.md` | `@elyest/bullmq`: `BullModule`, queues, typed jobs, processors |
| `Microservices.md` | `@elyest/microservices`: message and event handlers, clients, transports, signing |
| `Testing.md` | `@elyest/testing` and testing apps and providers by hand |
| `Roadmap.md` | Available packages and what may come next |
| `Contributing.md` | Development workflow and these documentation rules |

Keep this map in sync when pages are added or renamed.
