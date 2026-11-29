# Contributing

This page is for people changing elyest itself. The repository is a Bun workspace: packages live in `packages/*`, examples in `examples/`, and this documentation in `wiki/`.

## Set up

```sh
git clone https://github.com/wllamasr/elyest.git
cd elyest
bun install
```

## Commands

| Command | What it does |
| --- | --- |
| `bun test` | Runs every package's tests. |
| `bun run typecheck` | `tsc --noEmit` over packages, examples and scripts. |
| `bun run docs:check` | Fails when a runtime export of a package is not mentioned in the wiki, or when a link between wiki pages points to a missing page or heading. |
| `bun run check` | All three. It must pass before every commit, and CI runs it on every pull request. |

### Tests that need Redis

Some tests of `@elyest/bullmq` and `@elyest/microservices` talk to a real Redis. They read its URL from `ELYEST_TEST_REDIS_URL`. When the variable is unset, they are skipped and the run prints a warning that says so; everything else still runs. CI sets it and starts a Redis service, so a pull request runs them all.

To run them locally, start a throwaway Redis and point the tests at it:

```sh
docker run -d --rm --name elyest-test-redis -p 127.0.0.1:6391:6379 redis:7-alpine
ELYEST_TEST_REDIS_URL=redis://127.0.0.1:6391 bun test
docker stop elyest-test-redis
```

Use a Redis that holds nothing you need. The tests only delete keys under their own random prefixes, but they create and remove queues and lists while they run.

## Rules

- **English only.** Code comments, JSDoc, test names, error and log messages, commit messages, pull requests and documentation.
- **Documentation ships with the change.** Anything a user can touch (an export, a decorator, a `createApp` option, a default, an error, a boot check) is documented in `wiki/` in the same commit. A change without its documentation is not done.
- **Never edit the wiki on github.com.** The `wiki/` folder is the source; a workflow publishes it on every push to `main` and overwrites manual edits.
- **No `process.env` inside packages.** Helpers receive their configuration explicitly, from the application. The project templates of `create-elyest` are application code, so the generated `main.ts` reads `process.env` and passes it in.
- **Fail at boot.** A secure default whose wiring is wrong makes `createApp` reject; it never waits for the first request.
- **Tests with behaviour.** New behaviour comes with tests in the package's `tests/` folder.

## Writing documentation

- One page per topic, named `Title-Case-With-Hyphens.md`. A new page also goes in `wiki/_Sidebar.md`.
- Link pages by name without the extension: `[Modules](Modules)` or `[Dynamic modules](Modules#dynamic-modules)`.
- Start a page with what the feature is and when you need it, then a minimal working example, then details, an options table and an "Errors and boot checks" section.
- Samples import from the published names (`@elyest/core`, `@elyest/core/security`) and must work against the current API.
- Describe how things work now; history goes in commit messages and release notes.

## Adding a package

1. Create `packages/<name>` with its `package.json` (`@elyest/<name>`), `src/`, `tests/` and a `tsconfig.json` extending `../../tsconfig.base.json`.
2. List its entry points in `exports`; `docs:check` imports them to find the exports to document, so importing an entry point must have no side effects (a command-line tool keeps its `bin` file out of `exports` and runs only under `import.meta.main`).
3. Add it to the root `package.json` `devDependencies` as `workspace:*` and run `bun install`.
4. Peer-depend on `@elyest/core` (`workspace:^`) rather than depending on it, so an app has one copy of the core.
5. Add its pages to `wiki/`, the sidebar, [Home](Home) and [Roadmap](Roadmap).
