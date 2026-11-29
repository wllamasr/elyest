import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as t from './templates';

/** The database a new project is wired for. */
export type DatabaseChoice = 'none' | 'postgres';

export interface GenerateOptions {
  /** The npm package name of the project (lower case, `-`, `_`, `.`, optionally scoped). */
  name: string;
  /** Default `'none'`. `'postgres'` adds `@elyest/typeorm`, a database module and an example `notes` resource. */
  database?: DatabaseChoice;
  /** Dependency versions written to `package.json`; overrides `DEFAULT_VERSIONS` key by key. */
  versions?: Record<string, string>;
}

/** One file of a generated project. */
export interface GeneratedFile {
  /** Relative path, with `/` separators. */
  path: string;
  contents: string;
}

/** The dependency versions a new project starts with. */
export const DEFAULT_VERSIONS: Readonly<Record<string, string>> = Object.freeze({
  '@elyest/config': '^0.1.0',
  '@elyest/core': '^0.1.0',
  '@elyest/testing': '^0.1.0',
  '@elyest/typeorm': '^0.1.0',
  '@types/bun': '^1.4.5',
  elysia: '^1.4.32',
  pg: '^8.13.0',
  'reflect-metadata': '^0.2.2',
  'sql.js': '^1.17.0',
  typeorm: '^1.1.3',
  typescript: '^7.0.2',
  zod: '^4',
});

const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** Why `name` cannot be a package name, or `undefined` when it can. */
export function validateProjectName(name: string): string | undefined {
  if (!name) return 'The project name is empty';
  if (name.length > 214) return 'The project name is longer than 214 characters';
  if (!NAME.test(name)) return `"${name}" is not a valid package name: use lower-case letters, digits, "-", "_" and ".", optionally with an @scope/`;
  return undefined;
}

/** The files of a new project. Pure: it reads and writes nothing. */
export function generate(options: GenerateOptions): GeneratedFile[] {
  const problem = validateProjectName(options.name);
  if (problem) throw new Error(problem);
  const database = options.database ?? 'none';
  if (database !== 'none' && database !== 'postgres') throw new Error(`Unknown database "${database}": use "none" or "postgres"`);
  const ctx: t.TemplateContext = { name: options.name, database, versions: { ...DEFAULT_VERSIONS, ...(options.versions ?? {}) } };

  const files: GeneratedFile[] = [
    { path: 'package.json', contents: t.packageJson(ctx) },
    { path: 'tsconfig.json', contents: t.tsconfig() },
    { path: 'bunfig.toml', contents: t.bunfig() },
    { path: '.gitignore', contents: t.gitignore() },
    { path: '.env.example', contents: t.envExample(ctx) },
    { path: 'README.md', contents: t.readme(ctx) },
    { path: 'src/main.ts', contents: t.mainTs() },
    { path: 'src/app.ts', contents: t.appTs(ctx) },
    { path: 'src/config.ts', contents: t.configTs(ctx) },
    { path: 'src/health/health.module.ts', contents: t.healthModuleTs() },
    { path: 'src/health/health.controller.ts', contents: t.healthControllerTs() },
    { path: 'tests/env.ts', contents: t.testEnvTs(ctx) },
    { path: 'tests/health.test.ts', contents: t.healthTestTs() },
  ];
  if (database === 'postgres') {
    files.push(
      { path: 'src/database/database.module.ts', contents: t.databaseModuleTs() },
      { path: 'src/notes/note.entity.ts', contents: t.noteEntityTs() },
      { path: 'src/notes/notes.service.ts', contents: t.notesServiceTs() },
      { path: 'src/notes/notes.controller.ts', contents: t.notesControllerTs() },
      { path: 'src/notes/notes.module.ts', contents: t.notesModuleTs() },
      { path: 'tests/notes.test.ts', contents: t.notesTestTs() },
    );
  }
  return files;
}

/** Writes `files` under `directory`. Refuses a directory that exists and is not empty, unless `force` is set. */
export function writeProject(directory: string, files: GeneratedFile[], options: { force?: boolean } = {}): void {
  if (existsSync(directory) && readdirSync(directory).length && !options.force) {
    throw new Error(`${directory} already exists and is not empty`);
  }
  for (const file of files) {
    if (file.path.split('/').includes('..') || file.path.startsWith('/')) throw new Error(`Refusing to write outside the project: ${file.path}`);
    const target = join(directory, ...file.path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.contents);
  }
}
