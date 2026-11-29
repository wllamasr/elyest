import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { z } from 'zod';
import { Body, Controller, Get, Injectable, Module, Post, Public, createApp, getApplicationContext, type OnModuleInit } from '@elyest/core';
import { ConfigModule, ConfigService } from '@elyest/config';
import { Column, DataSource, Entity, EntityManager, PrimaryGeneratedColumn, Repository } from 'typeorm';
import {
  InjectDataSource,
  InjectEntityManager,
  InjectRepository,
  TypeOrmModule,
  getDataSourceToken,
  getRepositoryToken,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };

@Entity()
class Note {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  text!: string;
}

@Entity()
class Tag {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  label!: string;
}

const memory = { type: 'sqljs' as const, synchronize: true };

@Injectable()
class NotesService {
  constructor(@InjectRepository(Note) private readonly notes: Repository<Note>) {}

  add(text: string) {
    return this.notes.save(this.notes.create({ text }));
  }

  all() {
    return this.notes.find({ order: { id: 'ASC' } });
  }
}

@Controller('/notes')
class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Public()
  @Get()
  list() {
    return this.notes.all();
  }

  @Public()
  @Post()
  create(@Body(z.object({ text: z.string().min(1) })) body: { text: string }) {
    return this.notes.add(body.text);
  }
}

@Module({ imports: [TypeOrmModule.forFeature([Note])], controllers: [NotesController], providers: [NotesService], exports: [NotesService] })
class NotesModule {}

describe('TypeOrmModule.forRoot', () => {
  it('connects before the app starts and serves repositories through forFeature', async () => {
    const app = await createApp({ modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] }), NotesModule], logger: silent });

    const created = await app.handle(
      new Request('http://localhost/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) }),
    );
    expect(created.status).toBe(200);
    const listed = await app.handle(new Request('http://localhost/notes'));
    expect(await listed.json()).toEqual([{ id: 1, text: 'hello' }]);
    await getApplicationContext(app).close();
  });

  it('injects the data source and entity manager by type, and repositories are usable in onModuleInit', async () => {
    let seeded = 0;

    @Injectable()
    class Seeder implements OnModuleInit {
      constructor(
        readonly dataSource: DataSource,
        readonly manager: EntityManager,
        @InjectRepository(Note) private readonly notes: Repository<Note>,
      ) {}

      async onModuleInit() {
        await this.notes.save([{ text: 'a' }, { text: 'b' }]);
        seeded = await this.notes.count();
      }
    }

    @Module({ imports: [TypeOrmModule.forFeature([Note])], providers: [Seeder], exports: [Seeder] })
    class SeedModule {}

    const app = await createApp({ modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] }), SeedModule], logger: silent });
    const seeder = getApplicationContext(app).get(Seeder);
    expect(seeded).toBe(2);
    expect(seeder.dataSource.isInitialized).toBe(true);
    expect(seeder.manager).toBe(seeder.dataSource.manager);
    await getApplicationContext(app).close();
  });

  it('closes the data source when the app stops', async () => {
    const app = await createApp({ modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] })], logger: silent });
    const dataSource = getApplicationContext(app).get(DataSource);
    expect(dataSource.isInitialized).toBe(true);
    await getApplicationContext(app).close('SIGTERM');
    expect(dataSource.isInitialized).toBe(false);
  });

  it('closes the data source when a later step of the boot fails', async () => {
    let opened: DataSource | undefined;

    @Injectable()
    class Broken implements OnModuleInit {
      constructor(dataSource: DataSource) {
        opened = dataSource;
      }
      onModuleInit() {
        throw new Error('migration check failed');
      }
    }

    await expect(createApp({ modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] })], providers: [Broken], logger: silent })).rejects.toThrow(
      'migration check failed',
    );
    expect(opened?.isInitialized).toBe(false);
  });

  it('closes the data source after a failed boot even when the failing module is listed before forRoot', async () => {
    const initialize = DataSource.prototype.initialize;
    const opened: DataSource[] = [];
    DataSource.prototype.initialize = async function (this: DataSource) {
      opened.push(this);
      return initialize.call(this);
    };
    try {
      @Module({ imports: [TypeOrmModule.forFeature([Tag])] })
      class EarlyModule {}

      await expect(createApp({ modules: [EarlyModule, TypeOrmModule.forRoot({ ...memory, entities: [Note] })], logger: silent })).rejects.toThrow(
        'Tag is not an entity',
      );
    } finally {
      DataSource.prototype.initialize = initialize;
    }
    expect(opened).toHaveLength(1);
    expect(opened[0]!.isInitialized).toBe(false);
  });

  it('rejects at boot a forFeature entity unknown to the data source', async () => {
    @Module({ imports: [TypeOrmModule.forFeature([Tag])] })
    class TagsModule {}

    await expect(createApp({ modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] }), TagsModule], logger: silent })).rejects.toThrow(
      'TypeOrmModule.forFeature: Tag is not an entity of the data source "default"',
    );
  });

  it('rejects at boot when the connection fails', async () => {
    await expect(
      createApp({ modules: [TypeOrmModule.forRoot({ type: 'postgres', host: '127.0.0.1', port: 1, connectTimeoutMS: 500, entities: [Note] } as any)], logger: silent }),
    ).rejects.toThrow(/could not initialize the data source "default"/);
  });

  it('refuses a repository injected without forFeature', async () => {
    @Injectable()
    class NoFeature {
      constructor(@InjectRepository(Note) readonly notes: Repository<Note>) {}
    }

    await expect(
      createApp({ modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] })], providers: [NoFeature], logger: silent }),
    ).rejects.toThrow(/No provider for InjectionToken\(Repository<Note>\)/);
  });

  it('returns the same repository token on every call', () => {
    expect(getRepositoryToken(Note)).toBe(getRepositoryToken(Note));
    expect(getRepositoryToken(Note)).not.toBe(getRepositoryToken(Note, 'reports'));
    expect(getDataSourceToken()).toBe(DataSource);
    expect(getDataSourceToken('reports')).toBe(getDataSourceToken('reports'));
  });
});

describe('TypeOrmModule.forRootAsync', () => {
  it('builds the connection options from ConfigService', async () => {
    const app = await createApp({
      modules: [
        ConfigModule.forRoot({ env: { DB_SYNC: 'true' } }),
        TypeOrmModule.forRootAsync({
          inject: [ConfigService],
          useFactory: async (config: ConfigService) => ({ ...memory, synchronize: config.get('DB_SYNC') === 'true', entities: [Note] }),
        }),
        NotesModule,
      ],
      logger: silent,
    });
    const notes = getApplicationContext(app).get(NotesService);
    await notes.add('from async');
    expect((await notes.all()).map((note) => note.text)).toEqual(['from async']);
    await getApplicationContext(app).close();
  });

  it('refuses options without a useFactory', () => {
    expect(() => TypeOrmModule.forRootAsync({} as any)).toThrow('needs a useFactory');
  });
});

describe('several data sources', () => {
  it('registers named data sources with their own repositories and managers', async () => {
    @Injectable()
    class Report {
      constructor(
        @InjectRepository(Note) readonly notes: Repository<Note>,
        @InjectRepository(Tag, 'analytics') readonly tags: Repository<Tag>,
        @InjectDataSource('analytics') readonly analytics: DataSource,
        @InjectEntityManager('analytics') readonly analyticsManager: EntityManager,
      ) {}
    }

    @Module({ imports: [TypeOrmModule.forFeature([Note]), TypeOrmModule.forFeature([Tag], 'analytics')], providers: [Report], exports: [Report] })
    class ReportModule {}

    const app = await createApp({
      modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] }), TypeOrmModule.forRoot({ ...memory, name: 'analytics', entities: [Tag] }), ReportModule],
      logger: silent,
    });
    const context = getApplicationContext(app);
    const report = context.get(Report);
    await report.tags.save({ label: 'urgent' });
    expect(await report.tags.count()).toBe(1);
    expect(await report.notes.count()).toBe(0);
    expect(report.analytics).not.toBe(context.get(DataSource));
    expect(report.analyticsManager).toBe(report.analytics.manager);
    await context.close();
    expect(report.analytics.isInitialized).toBe(false);
    expect(context.get(DataSource).isInitialized).toBe(false);
  });
});

describe('test doubles', () => {
  it('lets overrides replace a repository without a database', async () => {
    const fake = { find: async () => [{ id: 9, text: 'fake' }] } as unknown as Repository<Note>;
    const app = await createApp({
      modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] }), NotesModule],
      overrides: [{ provide: getRepositoryToken(Note), useValue: fake }],
      logger: silent,
    });
    expect(await getApplicationContext(app).get(NotesService).all()).toEqual([{ id: 9, text: 'fake' }]);
    await getApplicationContext(app).close();
  });

  it('lets overrides replace the data source itself', async () => {
    const fakeDataSource = { isInitialized: false, hasMetadata: () => true, getRepository: () => ({ find: async () => [] }), manager: {} };
    const app = await createApp({
      modules: [TypeOrmModule.forRoot({ ...memory, entities: [Note] }), NotesModule],
      overrides: [{ provide: DataSource, useValue: fakeDataSource }],
      logger: silent,
    });
    expect(await getApplicationContext(app).get(NotesService).all()).toEqual([]);
    await getApplicationContext(app).close();
  });
});
