import { describe, expect, it } from 'bun:test';
import 'reflect-metadata';
import { z } from 'zod';
import {
  Authenticated,
  Body,
  Controller,
  CurrentUser,
  Get,
  Injectable,
  Module,
  Post,
  Public,
  Query,
  type OnApplicationShutdown,
} from '@elyest/core';
import { TestingApp, createTestingApp, testingApp } from '../src';

@Injectable()
class Clock {
  now() {
    return 'real time';
  }
}

@Injectable()
class Connection implements OnApplicationShutdown {
  static closed = 0;
  onApplicationShutdown() {
    Connection.closed++;
  }
}

@Controller('/items')
class ItemsController {
  constructor(private readonly clock: Clock) {}

  @Public()
  @Get()
  list(@Query(z.object({ page: z.coerce.number().default(1) })) query: { page: number }) {
    return { page: query.page, at: this.clock.now() };
  }

  @Authenticated()
  @Post()
  create(@CurrentUser() user: { id: string }, @Body(z.object({ name: z.string().min(1) })) body: { name: string }) {
    return { owner: user.id, name: body.name };
  }

  @Public()
  @Get('/text')
  text() {
    return new Response('plain', { headers: { 'content-type': 'text/plain' } });
  }

  @Public()
  @Get('/boom')
  boom() {
    throw new Error('database is down');
  }
}

@Module({ controllers: [ItemsController], providers: [Clock, Connection] })
class ItemsModule {}

const authenticate = ({ request }: { request: Request }) => {
  const id = request.headers.get('x-test-user');
  return id ? { id } : null;
};

describe('createTestingApp', () => {
  it('sends requests without a port, with query, JSON bodies and parsed answers', async () => {
    await using t = await createTestingApp({ modules: [ItemsModule], authenticate });

    const listed = await t.http.get('/items', { query: { page: 2 } });
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ page: 2, at: 'real time' });

    const anonymous = await t.http.post('/items', { json: { name: 'x' } });
    expect(anonymous.status).toBe(401);

    const alice = t.http.withHeaders({ 'x-test-user': 'alice' });
    const created = await alice.post<{ owner: string; name: string }>('/items', { json: { name: 'lamp' } });
    expect(created.body.owner).toBe('alice');

    const invalid = await alice.post('/items', { json: { name: '' } });
    expect(invalid.status).toBe(422);
  });

  it('returns text bodies as text', async () => {
    await using t = await createTestingApp({ modules: [ItemsModule] });
    const res = await t.http.get('/items/text');
    expect(res.body).toBe('plain');
    expect(res.text).toBe('plain');
  });

  it('records the logger instead of printing it', async () => {
    await using t = await createTestingApp({ modules: [ItemsModule] });
    const res = await t.http.get('/items/boom');
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Internal Server Error');
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]!.level).toBe('error');
  });

  it('reaches providers and runs shutdown hooks on close, once', async () => {
    const before = Connection.closed;
    const t = await createTestingApp({ modules: [ItemsModule] });
    expect(t.get(Clock).now()).toBe('real time');
    await t.close();
    await t.close();
    expect(Connection.closed).toBe(before + 1);
  });

  it('closes on `await using`', async () => {
    const before = Connection.closed;
    {
      await using t = await createTestingApp({ modules: [ItemsModule] });
      expect(t).toBeInstanceOf(TestingApp);
    }
    expect(Connection.closed).toBe(before + 1);
  });

  it('rejects like createApp when the wiring is wrong', async () => {
    @Controller('/undeclared')
    class Undeclared {
      @Get()
      open() {
        return 1;
      }
    }
    await expect(createTestingApp({ controllers: [Undeclared] })).rejects.toThrow(/declares no access control/);
  });
});

describe('testingApp builder', () => {
  it('replaces providers fluently with values, classes and factories', async () => {
    class FrozenClock {
      now() {
        return 'frozen';
      }
    }

    const byValue = await testingApp({ modules: [ItemsModule] }).override(Clock).useValue({ now: () => 'value' }).compile();
    const byClass = await testingApp({ modules: [ItemsModule] }).override(Clock).useClass(FrozenClock).compile();
    const byFactory = await testingApp({ modules: [ItemsModule] }).override(Clock).useFactory(() => ({ now: () => 'factory' })).compile();

    expect((await byValue.http.get('/items')).body.at).toBe('value');
    expect((await byClass.http.get('/items')).body.at).toBe('frozen');
    expect((await byFactory.http.get('/items')).body.at).toBe('factory');
    await Promise.all([byValue.close(), byClass.close(), byFactory.close()]);
  });

  it('keeps overrides given in the options', async () => {
    const MESSAGE = 'elyest:test:message';
    await using t = await testingApp({ modules: [ItemsModule], overrides: [{ provide: MESSAGE, useValue: 'from options' }] })
      .override(Clock)
      .useValue({ now: () => 'builder' })
      .compile();
    expect(t.get<string>(MESSAGE)).toBe('from options');
    expect(t.get(Clock).now()).toBe('builder');
  });
});
