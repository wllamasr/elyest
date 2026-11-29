# elyest

Bun + TypeScript monorepo: decorator controllers, modular dependency injection and a secure-by-default HTTP pipeline on top of Elysia. Packages live in `packages/*` (today: `packages/core`, published as `@elyest/core`).

## Commands

- `bun install`: install the workspace.
- `bun test`: every package's tests.
- `bun run typecheck`: `tsc --noEmit` over packages, examples and scripts.
- `bun run docs:check`: documentation coverage and link check (see below).
- `bun run check`: all three. It must pass before any commit.

## Rules

### Language: English only

Every code comment, JSDoc, test name, error message, log message, commit message, PR description and documentation page is written in English. This holds even when the conversation is in another language.

### Documentation lives in the wiki, and is updated in the same change

- The GitHub wiki (https://github.com/wllamasr/elyest/wiki) is the user documentation. Its source of truth is the `wiki/` folder of this repository. `.github/workflows/wiki.yml` publishes it on every push to `main`.
- Never edit the wiki on github.com: the next publish overwrites it.
- Any change that adds, removes, renames or changes the behaviour of something a user can touch updates `wiki/` **in the same commit**. That includes an exported symbol, a decorator, a `createApp` option, a default, an error or a boot check. A change without its documentation is not done.
- Every runtime export of every package must be mentioned in at least one wiki page. `bun run docs:check` enforces this and also checks that links between pages resolve.
- Before writing or editing documentation, load the `wiki-docs` skill (`.claude/skills/wiki-docs/SKILL.md`) and follow it.
- `README.md` stays a short overview that links to the wiki. Do not duplicate wiki content there.

### Code

- No `process.env` reads inside packages: helpers receive their configuration explicitly.
- Secure defaults fail at boot when the wiring is wrong, never on the first request.
- New behaviour comes with tests in the package's `tests/` folder.
