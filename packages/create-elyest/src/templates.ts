/** File templates of a new project. Each returns the file's contents; the generated code is application code, not library code. */

export interface TemplateContext {
  name: string;
  database: 'none' | 'postgres';
  versions: Record<string, string>;
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function packageJson(ctx: TemplateContext): string {
  const v = ctx.versions;
  const dependencies: Record<string, string> = {
    '@elyest/config': v['@elyest/config']!,
    '@elyest/core': v['@elyest/core']!,
    elysia: v.elysia!,
    'reflect-metadata': v['reflect-metadata']!,
    zod: v.zod!,
  };
  const devDependencies: Record<string, string> = {
    '@elyest/testing': v['@elyest/testing']!,
    '@types/bun': v['@types/bun']!,
    typescript: v.typescript!,
  };
  if (ctx.database === 'postgres') {
    dependencies['@elyest/typeorm'] = v['@elyest/typeorm']!;
    dependencies.pg = v.pg!;
    dependencies.typeorm = v.typeorm!;
    devDependencies['sql.js'] = v['sql.js']!;
  }
  const sort = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
  return json({
    name: ctx.name,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: {
      dev: 'bun --watch src/main.ts',
      start: 'bun src/main.ts',
      test: 'bun test',
      typecheck: 'tsc --noEmit',
    },
    dependencies: sort(dependencies),
    devDependencies: sort(devDependencies),
  });
}

export const tsconfig = () =>
  json({
    compilerOptions: {
      target: 'ESNext',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ESNext'],
      types: ['bun'],
      strict: true,
      skipLibCheck: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      strictPropertyInitialization: false,
      noEmit: true,
    },
    include: ['src', 'tests'],
  });

export const bunfig = () => `[test]
preload = ["reflect-metadata"]
`;

export const gitignore = () => `node_modules/
.env
.env.*
!.env.example
*.log
`;

export function envExample(ctx: TemplateContext): string {
  const lines = ['# Copy to .env and adjust. Bun loads .env automatically.', 'PORT=3000', 'NODE_ENV=development'];
  if (ctx.database === 'postgres') lines.push('DATABASE_URL=postgres://postgres:postgres@localhost:5432/' + ctx.name.replace(/[^a-z0-9_]/g, '_'));
  return `${lines.join('\n')}\n`;
}

export function configTs(ctx: TemplateContext): string {
  const database =
    ctx.database === 'postgres'
      ? `
  DATABASE_URL: z.string().url(),
  /** \`sqljs\` runs an in-memory database: the tests use it. */
  DATABASE_TYPE: z.enum(['postgres', 'sqljs']).default('postgres'),`
      : '';
  return `import { z } from 'zod';

/** Every setting the app reads, validated at boot: an invalid environment stops the app before it listens. */
export const AppConfig = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),${database}
});

export type AppConfig = z.infer<typeof AppConfig>;
`;
}

export function appTs(ctx: TemplateContext): string {
  const db = ctx.database === 'postgres';
  return `import { type AppOptions } from '@elyest/core';
import { ConfigModule } from '@elyest/config';
import { AppConfig } from './config';
${db ? "import { DatabaseModule } from './database/database.module';\n" : ''}import { HealthModule } from './health/health.module';
${db ? "import { NotesModule } from './notes/notes.module';\n" : ''}
/** The app's modules and options, built from an environment so tests can pass their own. */
export function appOptions(env: Record<string, string | undefined>): AppOptions {
  return {
    modules: [ConfigModule.forRoot({ env, schema: AppConfig }), ${db ? 'DatabaseModule, ' : ''}HealthModule${db ? ', NotesModule' : ''}],
  };
}
`;
}

export const mainTs = () => `import 'reflect-metadata';
import { createApp, getApplicationContext } from '@elyest/core';
import { ConfigService } from '@elyest/config';
import { appOptions } from './app';
import type { AppConfig } from './config';

const app = await createApp(appOptions(process.env));
const config = getApplicationContext(app).get(ConfigService) as ConfigService<AppConfig>;

app.listen(config.get('PORT'));
console.log(\`Listening on http://localhost:\${config.get('PORT')}\`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.stop();
    process.exit(0);
  });
}
`;

export const healthModuleTs = () => `import { Module } from '@elyest/core';
import { HealthController } from './health.controller';

@Module({ controllers: [HealthController] })
export class HealthModule {}
`;

export const healthControllerTs = () => `import { Controller, Get, Public } from '@elyest/core';

@Controller('/health')
export class HealthController {
  @Public()
  @Get()
  check() {
    return { status: 'ok' };
  }
}
`;

export const healthTestTs = () => `import { describe, expect, it } from 'bun:test';
import { createTestingApp } from '@elyest/testing';
import { appOptions } from '../src/app';
import { testEnv } from './env';

describe('GET /health', () => {
  it('answers ok', async () => {
    await using t = await createTestingApp(appOptions(testEnv));
    const res = await t.http.get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});
`;

export function testEnvTs(ctx: TemplateContext): string {
  const db = ctx.database === 'postgres' ? "\n  DATABASE_URL: 'postgres://unused/test',\n  DATABASE_TYPE: 'sqljs'," : '';
  return `/** The environment the tests run with. */
export const testEnv: Record<string, string> = {
  NODE_ENV: 'test',${db}
};
`;
}

export const databaseModuleTs = () => `import { Module } from '@elyest/core';
import { ConfigService } from '@elyest/config';
import { TypeOrmModule } from '@elyest/typeorm';
import type { AppConfig } from '../config';
import { Note } from '../notes/note.entity';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig>) =>
        config.get('DATABASE_TYPE') === 'sqljs'
          ? { type: 'sqljs', entities: [Note], synchronize: true }
          : {
              type: 'postgres',
              url: config.get('DATABASE_URL'),
              entities: [Note],
              // Use migrations in production: synchronize alters tables to match the entities
              synchronize: config.get('NODE_ENV') !== 'production',
            },
    }),
  ],
})
export class DatabaseModule {}
`;

export const noteEntityTs = () => `import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity()
export class Note {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  text: string;

  @CreateDateColumn()
  createdAt: Date;
}
`;

export const notesServiceTs = () => `import { Injectable, NotFoundError } from '@elyest/core';
import { InjectRepository } from '@elyest/typeorm';
import type { Repository } from 'typeorm';
import { Note } from './note.entity';

@Injectable()
export class NotesService {
  constructor(@InjectRepository(Note) private readonly notes: Repository<Note>) {}

  list() {
    return this.notes.find({ order: { id: 'ASC' } });
  }

  async get(id: number) {
    const note = await this.notes.findOneBy({ id });
    if (!note) throw new NotFoundError('Note not found');
    return note;
  }

  create(text: string) {
    return this.notes.save(this.notes.create({ text }));
  }

  async remove(id: number) {
    await this.notes.remove(await this.get(id));
  }
}
`;

export const notesControllerTs = () => `import { Body, Controller, Delete, Get, Param, Post, Public, Serialize } from '@elyest/core';
import { z } from 'zod';
import { NotesService } from './notes.service';

// Drivers return dates as Date or string: coerce so the answer is the same with every database
const NoteView = z.object({ id: z.number(), text: z.string(), createdAt: z.coerce.date() });
const NewNote = z.object({ text: z.string().min(1).max(500) });
const Id = z.object({ id: z.coerce.number().int().positive() });

// Public for the example: protect these routes with @Authenticated() once createApp has an authenticate function
@Controller('/notes')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Public()
  @Get()
  @Serialize(z.array(NoteView))
  list() {
    return this.notes.list();
  }

  @Public()
  @Get('/:id')
  @Serialize(NoteView)
  get(@Param(Id) params: z.infer<typeof Id>) {
    return this.notes.get(params.id);
  }

  @Public()
  @Post()
  @Serialize(NoteView)
  create(@Body(NewNote) body: z.infer<typeof NewNote>) {
    return this.notes.create(body.text);
  }

  @Public()
  @Delete('/:id')
  async remove(@Param(Id) params: z.infer<typeof Id>) {
    await this.notes.remove(params.id);
    return { deleted: true };
  }
}
`;

export const notesModuleTs = () => `import { Module } from '@elyest/core';
import { TypeOrmModule } from '@elyest/typeorm';
import { Note } from './note.entity';
import { NotesController } from './notes.controller';
import { NotesService } from './notes.service';

@Module({
  imports: [TypeOrmModule.forFeature([Note])],
  controllers: [NotesController],
  providers: [NotesService],
})
export class NotesModule {}
`;

export const notesTestTs = () => `import { describe, expect, it } from 'bun:test';
import { createTestingApp } from '@elyest/testing';
import { appOptions } from '../src/app';
import { testEnv } from './env';

describe('/notes', () => {
  it('creates, lists, reads and deletes notes', async () => {
    await using t = await createTestingApp(appOptions(testEnv));

    const created = await t.http.post('/notes', { json: { text: 'first note' } });
    expect(created.status).toBe(200);
    expect(created.body.text).toBe('first note');

    const listed = await t.http.get('/notes');
    expect(listed.body).toHaveLength(1);

    expect((await t.http.get(\`/notes/\${created.body.id}\`)).body.text).toBe('first note');
    expect((await t.http.delete(\`/notes/\${created.body.id}\`)).body).toEqual({ deleted: true });
    expect((await t.http.get(\`/notes/\${created.body.id}\`)).status).toBe(404);
  });

  it('refuses an empty note', async () => {
    await using t = await createTestingApp(appOptions(testEnv));
    expect((await t.http.post('/notes', { json: { text: '' } })).status).toBe(422);
  });
});
`;

export function readme(ctx: TemplateContext): string {
  const db = ctx.database === 'postgres';
  return `# ${ctx.name}

An API built with [elyest](https://github.com/wllamasr/elyest/wiki).

## Run

\`\`\`sh
cp .env.example .env
bun install
bun run dev
\`\`\`

${db ? 'The app needs the PostgreSQL database of `DATABASE_URL`. ' : ''}Then open http://localhost:3000/health.

## Test

\`\`\`sh
bun test
bun run typecheck
\`\`\`

${db ? 'Tests run against an in-memory database (`DATABASE_TYPE=sqljs`), so they need no PostgreSQL.\n\n' : ''}## Layout

| Path | Contents |
| --- | --- |
| \`src/main.ts\` | Starts the server |
| \`src/app.ts\` | The modules of the app, built from an environment |
| \`src/config.ts\` | The settings schema, validated at boot |
| \`src/health/\` | \`GET /health\` |
${db ? '| `src/database/` | The TypeORM connection |\n| `src/notes/` | An example resource: entity, service, controller |\n' : ''}| \`tests/\` | Tests with \`@elyest/testing\` |
`;
}
