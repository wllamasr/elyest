#!/usr/bin/env bun
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generate, validateProjectName, writeProject, type DatabaseChoice } from './index';

const USAGE = `Usage: bun create elyest <directory> [options]

Options:
  --database <none|postgres>  Wire TypeORM with PostgreSQL and add an example resource (default: none)
  --name <name>               Package name (default: the directory name)
  --no-install                Do not run "bun install"
  --force                     Write into a directory that is not empty
  -h, --help                  Show this help`;

/** Runs the generator with command-line arguments. Returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        database: { type: 'string', default: 'none' },
        name: { type: 'string' },
        install: { type: 'boolean', default: true },
        'no-install': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const directory = positionals[0];
  if (!directory) {
    console.error(`Missing the project directory.\n\n${USAGE}`);
    return 1;
  }
  const target = resolve(directory);
  const name = values.name ?? target.split(/[\\/]/).pop()!.toLowerCase();
  const problem = validateProjectName(name);
  if (problem) {
    console.error(`${problem}. Pass --name to choose another one.`);
    return 1;
  }

  try {
    writeProject(target, generate({ name, database: values.database as DatabaseChoice }), { force: values.force });
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
  console.log(`Created ${name} in ${target}`);

  if (values.install && !values['no-install']) {
    const install = Bun.spawnSync(['bun', 'install'], { cwd: target, stdout: 'inherit', stderr: 'inherit' });
    if (install.exitCode !== 0) {
      console.error('"bun install" failed; run it yourself in the project directory.');
      return 1;
    }
  }

  console.log(`\nNext steps:\n  cd ${directory}\n  cp .env.example .env\n  bun run dev`);
  return 0;
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
