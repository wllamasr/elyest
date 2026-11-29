import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_VERSIONS, generate, validateProjectName, writeProject } from '../src';
import { main } from '../src/cli';

const repoRoot = resolve(import.meta.dir, '../../..');
const tempDirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-elyest-'));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const paths = (files: { path: string }[]) => files.map((file) => file.path).sort();

describe('generate', () => {
  it('creates a minimal project without a database', () => {
    const files = generate({ name: 'my-api' });
    expect(paths(files)).toEqual(
      [
        '.env.example',
        '.gitignore',
        'README.md',
        'bunfig.toml',
        'package.json',
        'src/app.ts',
        'src/config.ts',
        'src/health/health.controller.ts',
        'src/health/health.module.ts',
        'src/main.ts',
        'tests/env.ts',
        'tests/health.test.ts',
        'tsconfig.json',
      ].sort(),
    );
    const manifest = JSON.parse(files.find((file) => file.path === 'package.json')!.contents);
    expect(manifest.name).toBe('my-api');
    expect(Object.keys(manifest.dependencies)).toEqual(['@elyest/config', '@elyest/core', 'elysia', 'reflect-metadata', 'zod']);
    expect(manifest.devDependencies['@elyest/testing']).toBe(DEFAULT_VERSIONS['@elyest/testing']);
    expect(files.some((file) => file.contents.includes('typeorm'))).toBe(false);
  });

  it('adds TypeORM, a database module and an example resource with --database postgres', () => {
    const files = generate({ name: '@acme/notes', database: 'postgres', versions: { typeorm: '1.2.0' } });
    expect(paths(files)).toEqual(
      expect.arrayContaining(['src/database/database.module.ts', 'src/notes/note.entity.ts', 'src/notes/notes.controller.ts', 'tests/notes.test.ts']),
    );
    const manifest = JSON.parse(files.find((file) => file.path === 'package.json')!.contents);
    expect(manifest.dependencies).toMatchObject({ '@elyest/typeorm': '^0.1.0', pg: DEFAULT_VERSIONS.pg, typeorm: '1.2.0' });
    expect(manifest.devDependencies['sql.js']).toBe(DEFAULT_VERSIONS['sql.js']);
    expect(files.find((file) => file.path === '.env.example')!.contents).toContain('DATABASE_URL=postgres://');
  });

  it('refuses invalid names and unknown databases', () => {
    expect(validateProjectName('my-api')).toBeUndefined();
    expect(validateProjectName('@scope/api')).toBeUndefined();
    expect(validateProjectName('My API')).toMatch(/not a valid package name/);
    expect(validateProjectName('')).toBe('The project name is empty');
    expect(() => generate({ name: '../escape' })).toThrow(/not a valid package name/);
    expect(() => generate({ name: 'api', database: 'mysql' as any })).toThrow('Unknown database "mysql"');
  });
});

describe('writeProject', () => {
  it('writes the files and refuses a non-empty directory unless forced', () => {
    const dir = tempDir();
    writeProject(dir, generate({ name: 'api' }));
    expect(existsSync(join(dir, 'src', 'health', 'health.controller.ts'))).toBe(true);
    expect(() => writeProject(dir, generate({ name: 'api' }))).toThrow('already exists and is not empty');
    writeProject(dir, generate({ name: 'api' }), { force: true });
  });

  it('refuses paths outside the project', () => {
    expect(() => writeProject(tempDir(), [{ path: '../evil.ts', contents: '' }])).toThrow('Refusing to write outside the project');
  });
});

describe('cli', () => {
  it('creates a project without installing, and fails on a bad name', async () => {
    const dir = join(tempDir(), 'cli-app');
    const log = console.log;
    const error = console.error;
    const errors: string[] = [];
    console.log = () => {};
    console.error = (message: string) => errors.push(message);
    try {
      expect(await main([dir, '--no-install', '--database', 'postgres'])).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name).toBe('cli-app');
      expect(await main([dir, '--no-install'])).toBe(1);
      expect(await main([join(tempDir(), 'Bad Name'), '--no-install'])).toBe(1);
      expect(await main([])).toBe(1);
    } finally {
      console.log = log;
      console.error = error;
    }
    expect(errors.join('\n')).toMatch(/already exists and is not empty/);
    expect(errors.join('\n')).toMatch(/not a valid package name/);
  });
});

/**
 * Generates each variant into a temporary directory that borrows this repository's node_modules (where the workspace
 * packages are linked), then typechecks it and runs its own tests.
 */
describe('generated projects', () => {
  const run = (cmd: string[], cwd: string) => {
    const result = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NODE_ENV: 'test' } });
    return { code: result.exitCode, output: `${result.stdout.toString()}\n${result.stderr.toString()}` };
  };

  for (const database of ['none', 'postgres'] as const) {
    it(`typechecks and passes its own tests (database: ${database})`, () => {
      const dir = join(tempDir(), `app-${database}`);
      writeProject(dir, generate({ name: `app-${database}`, database }));
      symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'junction');
      writeFileSync(join(dir, '.env'), '');

      const typecheck = run(['bun', join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '-p', 'tsconfig.json'], dir);
      expect(typecheck.output.trim()).toBe('');
      expect(typecheck.code).toBe(0);

      const tests = run(['bun', 'test'], dir);
      expect(tests.output).toContain(' 0 fail');
      expect(tests.code).toBe(0);
    }, 60_000);
  }
});
