import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { z } from 'zod';
import { BootError, Injectable, Module, createApp, getApplicationContext } from '@elyest/core';
import {
  CONFIG_ENV,
  ConfigModule,
  ConfigService,
  ConfigValidationError,
  InjectConfig,
  registerConfig,
  type ConfigOf,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };

const AppConfig = z.object({
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
});
type AppConfig = z.infer<typeof AppConfig>;

const boot = (options: Parameters<typeof ConfigModule.forRoot>[0], extra: { modules?: any[]; providers?: any[] } = {}) =>
  createApp({ modules: [ConfigModule.forRoot(options), ...(extra.modules ?? [])], providers: extra.providers, logger: silent });

describe('ConfigModule.forRoot', () => {
  it('validates and transforms the environment, and serves typed values', async () => {
    const app = await boot({ env: { DATABASE_URL: 'postgres://localhost/app', PORT: '8080' }, schema: AppConfig });
    const config = getApplicationContext(app).get(ConfigService) as ConfigService<AppConfig>;
    const port: number = config.get('PORT');
    expect(port).toBe(8080);
    expect(config.get('NODE_ENV')).toBe('development');
    expect(config.getOrThrow('DATABASE_URL')).toBe('postgres://localhost/app');
    expect(Object.isFrozen(config.all())).toBe(true);
    // @ts-expect-error keys are checked against the schema's type
    config.get('NOPE');
  });

  it('serves the raw strings without a schema', async () => {
    const app = await boot({ env: { NAME: 'elyest' } });
    const config = getApplicationContext(app).get(ConfigService);
    expect(config.get('NAME')).toBe('elyest');
    expect(config.get('MISSING')).toBeUndefined();
    expect(() => config.getOrThrow('MISSING')).toThrow('Configuration value "MISSING" is not set');
  });

  it('rejects createApp with every problem, and never with the values', async () => {
    const attempt = boot({ env: { DATABASE_URL: 'not a url with secret-value-123', PORT: 'abc' }, schema: AppConfig });
    await expect(attempt).rejects.toThrow(ConfigValidationError);
    const error = (await attempt.catch((caught) => caught)) as ConfigValidationError;
    expect(error).toBeInstanceOf(BootError);
    expect(error.problems.map((problem) => problem.split(':')[0])).toEqual(['PORT', 'DATABASE_URL']);
    expect(error.message).not.toContain('secret-value-123');
    expect(error.message).not.toContain('abc');
  });

  it('copies the environment once: later changes are not seen', async () => {
    const env: Record<string, string | undefined> = { NAME: 'before' };
    const app = await boot({ env });
    env.NAME = 'after';
    expect(getApplicationContext(app).get(ConfigService).get('NAME')).toBe('before');
    expect(getApplicationContext(app).get(CONFIG_ENV).NAME).toBe('before');
  });

  it('checks secrets at boot', async () => {
    await expect(boot({ env: { JWT_SECRET: 'changeme' }, secrets: { required: ['JWT_SECRET', 'SESSION_SECRET'] } })).rejects.toThrow(
      /JWT_SECRET must be set.*\n.*SESSION_SECRET must be set/s,
    );
    const strong = 'x'.repeat(16) + crypto.randomUUID() + crypto.randomUUID();
    await expect(boot({ env: { JWT_SECRET: strong }, secrets: { required: ['JWT_SECRET'] } })).resolves.toBeDefined();
  });

  it('refuses a missing environment when the module is declared', () => {
    expect(() => ConfigModule.forRoot({} as any)).toThrow('ConfigModule.forRoot({ env }) needs the environment to read');
  });

  it('is global by default: any module can inject ConfigService', async () => {
    @Injectable()
    class UsesConfig {
      constructor(readonly config: ConfigService<AppConfig>) {}
    }

    @Module({ providers: [UsesConfig], exports: [UsesConfig] })
    class FeatureModule {}

    const app = await boot({ env: { DATABASE_URL: 'postgres://db/app' }, schema: AppConfig }, { modules: [FeatureModule] });
    expect(getApplicationContext(app).get(UsesConfig).config.get('PORT')).toBe(3000);
  });

  it('is only visible to importers with global: false', async () => {
    @Injectable()
    class UsesConfig {
      constructor(readonly config: ConfigService) {}
    }

    @Module({ providers: [UsesConfig], exports: [UsesConfig] })
    class FeatureModule {}

    await expect(boot({ env: {}, global: false }, { modules: [FeatureModule] })).rejects.toThrow(/No provider for ConfigService in FeatureModule/);
  });
});

describe('namespaces', () => {
  const database = registerConfig(
    'database',
    (env) => ({ url: env.DATABASE_URL, poolSize: Number(env.DB_POOL ?? 10) }),
    z.object({ url: z.string().url(), poolSize: z.number().int().positive() }),
  );
  const mail = registerConfig('mail', (env) => ({ from: env.MAIL_FROM ?? 'noreply@example.com' }));

  it('loads namespaces with forRoot, injectable with @InjectConfig and through ConfigService', async () => {
    @Injectable()
    class Repo {
      constructor(@InjectConfig(database) readonly db: ConfigOf<typeof database>) {}
    }

    const app = await boot({ env: { DATABASE_URL: 'postgres://db/app' }, load: [database, mail] }, { providers: [Repo] });
    const context = getApplicationContext(app);
    const poolSize: number = context.get(Repo).db.poolSize;
    expect(poolSize).toBe(10);
    expect(context.get(ConfigService).namespace(mail).from).toBe('noreply@example.com');
    expect(Object.isFrozen(context.get(Repo).db)).toBe(true);
  });

  it('reports namespace problems with the namespace name, together with root problems', async () => {
    const attempt = boot({ env: { DATABASE_URL: 'nope', DB_POOL: '-1' }, schema: z.object({ NAME: z.string() }), load: [database] });
    const error = (await attempt.catch((caught) => caught)) as ConfigValidationError;
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect(error.problems.map((problem) => problem.split(':')[0])).toEqual(['NAME', 'database.url', 'database.poolSize']);
  });

  it('reports a load function that throws', async () => {
    const broken = registerConfig('broken', () => {
      throw new Error('MISSING_KEY is required');
    });
    await expect(boot({ env: {}, load: [broken] })).rejects.toThrow('broken: MISSING_KEY is required');
  });

  it('builds forFeature namespaces from the root environment, visible to the importing module only', async () => {
    @Injectable()
    class Mailer {
      constructor(@InjectConfig(mail) readonly options: ConfigOf<typeof mail>) {}
    }

    @Module({ imports: [ConfigModule.forFeature(mail)], providers: [Mailer], exports: [Mailer] })
    class MailModule {}

    const app = await boot({ env: { MAIL_FROM: 'team@example.com' } }, { modules: [MailModule] });
    expect(getApplicationContext(app).get(Mailer).options.from).toBe('team@example.com');
    expect(() => getApplicationContext(app).get(ConfigService).namespace(mail)).toThrow(/namespace "mail" is not loaded/);
  });

  it('fails forFeature without a global forRoot', async () => {
    @Module({ imports: [ConfigModule.forFeature(mail)] })
    class MailModule {}

    await expect(createApp({ modules: [MailModule], logger: silent })).rejects.toThrow(/ConfigModule.forFeature\(mail\) needs a global ConfigModule.forRoot/);
  });

  it('refuses the same namespace twice', () => {
    expect(() => ConfigModule.forRoot({ env: {}, load: [mail, mail] })).toThrow('loads the configuration namespace "mail" twice');
  });
});
