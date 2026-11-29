# Project Generator

`create-elyest` creates a new elyest project: a configured app, a health check, tests and, if you ask for it, a PostgreSQL connection with an example resource. Use it to start a project instead of wiring the first files by hand.

```sh
bun create elyest my-api
cd my-api
cp .env.example .env
bun run dev
```

`bun create elyest` downloads and runs the `create-elyest` package. It writes the project into `my-api/`, runs `bun install` there, and prints the next steps. Open http://localhost:3000/health to check the app answers.

## Options

```sh
bun create elyest my-api --database postgres
```

| Option | Default | Description |
| --- | --- | --- |
| `<directory>` | required | Where to create the project. It must not exist or be empty. |
| `--database <none\|postgres>` | `none` | `postgres` adds [TypeORM](TypeORM), the `pg` driver, a database module and an example `notes` resource with its tests. |
| `--name <name>` | the directory name, in lower case | The `name` in `package.json`. Lower-case letters, digits, `-`, `_`, `.`, optionally `@scope/`. |
| `--no-install` | off | Skip `bun install`. |
| `--force` | off | Write into a directory that is not empty (existing files with the same paths are overwritten). |
| `-h`, `--help` | | Show the help. |

## What you get

| Path | Contents |
| --- | --- |
| `src/main.ts` | Builds the app from `process.env`, listens on `PORT`, and stops cleanly on `SIGINT`/`SIGTERM`. |
| `src/app.ts` | `appOptions(env)`: the app's modules and options, built from an environment. |
| `src/config.ts` | The settings schema, validated at boot with [Config](Config). |
| `src/health/` | `GET /health`, public. |
| `src/database/` | With `--database postgres`: `TypeOrmModule.forRootAsync` configured from `DATABASE_URL`. |
| `src/notes/` | With `--database postgres`: entity, service, controller and module of an example resource. |
| `tests/` | Tests with [`@elyest/testing`](Testing); with a database they run on an in-memory `sqljs` database. |
| `.env.example` | The variables the app reads. Copy it to `.env`. |

Scripts in `package.json`:

| Script | What it does |
| --- | --- |
| `bun run dev` | Runs the app and restarts it when a file changes. |
| `bun run start` | Runs the app. |
| `bun test` | Runs the tests. |
| `bun run typecheck` | Type-checks with `tsc --noEmit`. |

### Why `appOptions(env)`

`main.ts` passes `process.env` and the tests pass a plain object, so a test never depends on the machine's environment. With `--database postgres`, the tests set `DATABASE_TYPE=sqljs` and run against an in-memory database, so they need no PostgreSQL server.

The example `notes` routes are `@Public()` so you can try them at once. Add an `authenticate` function to `appOptions` and switch them to `@Authenticated()` or `@Authorize(...)` before you deploy; see [Access Control](Access-Control).

## Using it from code

The package also exports the generator:

```ts
import { DEFAULT_VERSIONS, generate, validateProjectName, writeProject } from 'create-elyest';

const files = generate({ name: 'my-api', database: 'postgres', versions: { typeorm: '^1.1.3' } });
writeProject('./my-api', files);
```

| Export | What it does |
| --- | --- |
| `generate({ name, database?, versions? })` | Returns the project's files as `{ path, contents }`. It reads and writes nothing. |
| `writeProject(directory, files, { force? })` | Writes the files. Refuses a directory that is not empty unless `force`, and any path outside the directory. |
| `validateProjectName(name)` | Why a name cannot be a package name, or `undefined`. |
| `DEFAULT_VERSIONS` | The dependency versions written to `package.json`; `versions` overrides them key by key. |

## Errors

The command exits with code 1 and a message, writing nothing, when the directory is not empty, the name is not a valid package name, or `--database` is not `none` or `postgres`. If `bun install` fails, the files stay written and you can run it yourself.
