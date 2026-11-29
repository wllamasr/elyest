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

## Rules

- **English only.** Code comments, JSDoc, test names, error and log messages, commit messages, pull requests and documentation.
- **Documentation ships with the change.** Anything a user can touch (an export, a decorator, a `createApp` option, a default, an error, a boot check) is documented in `wiki/` in the same commit. A change without its documentation is not done.
- **Never edit the wiki on github.com.** The `wiki/` folder is the source; a workflow publishes it on every push to `main` and overwrites manual edits.
- **No `process.env` inside packages.** Helpers receive their configuration explicitly, from the application.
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
2. List its entry points in `exports`; `docs:check` reads them to find the exports to document.
3. Add its pages to `wiki/`, the sidebar and [Roadmap](Roadmap).
