import { expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { z } from 'zod';
import { Authenticated, Controller, CurrentUser, Get, Headers, Injectable, Public, createApp, getApplicationContext } from '@elyest/core';
import { ConfigModule, ConfigService } from '@elyest/config';
import { AuthModule, createJwtService, jwtStrategy, JwtService } from '@elyest/auth';
import { CacheModule, CacheResponse } from '@elyest/cache';
import { EventBus, EventsModule, OnEvent, defineEvent } from '@elyest/events';
import { Interval, ScheduleModule } from '@elyest/schedule';
import { OpenApiModule } from '@elyest/openapi';

const Tick = defineEvent<{ n: number }>('job.tick');
let calls = 0;
const received: number[] = [];

@Controller('/x')
class XController {
  @Get('/me')
  @Authenticated()
  me(@CurrentUser() user: { sub: string }) {
    return { sub: user.sub };
  }

  @Get('/pub')
  @Public()
  @CacheResponse()
  pub(@CurrentUser() user?: { sub: string }) {
    return { n: ++calls, who: user?.sub ?? null };
  }

  @Get('/hdr')
  @Public()
  hdr(@Headers('x-req', z.string()) value: string) {
    return { value };
  }
}

@Injectable()
class Ticker {
  n = 0;
  constructor(private readonly bus: EventBus) {}

  @Interval(10)
  async tick() {
    await this.bus.emit(Tick, { n: ++this.n });
  }
}

@Injectable()
class Listener {
  @OnEvent(Tick)
  on(payload: { n: number }) {
    received.push(payload.n);
  }
}

const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

it('config, auth, cache, events, schedule and openapi work together in one app', async () => {
  const app = await createApp({
    modules: [
      ConfigModule.forRoot({ env: { JWT_SECRET: secret } }),
      AuthModule.forRootAsync({
        inject: [ConfigService],
        useFactory: (config: ConfigService) => ({ strategies: [jwtStrategy({ secret: config.getOrThrow('JWT_SECRET'), issuer: 'it' })] }),
      }),
      CacheModule.forRoot(),
      EventsModule.forRoot(),
      ScheduleModule.forRoot(),
      OpenApiModule.forRoot({ info: { title: 'it', version: '1' }, serve: { access: 'authenticated' } }),
    ],
    controllers: [XController],
    providers: [Ticker, Listener, { provide: JwtService, useFactory: () => createJwtService({ secret, issuer: 'it' }) }],
    logger: { error: mock(() => {}), warn: mock(() => {}) },
  });
  const context = getApplicationContext(app);
  const token = await context.get(JwtService).sign({ sub: 'ana' });
  const call = (path: string, headers: Record<string, string> = {}) => app.handle(new Request(`http://localhost${path}`, { headers }));
  const auth = { authorization: `Bearer ${token}` };

  expect((await call('/x/me')).status).toBe(401);
  expect(await (await call('/x/me', auth)).json()).toEqual({ sub: 'ana' });
  expect((await call('/x/me', { authorization: 'Bearer nope' })).status).toBe(401);

  const a1 = await (await call('/x/pub')).json();
  const a2 = await (await call('/x/pub')).json();
  expect(a2).toEqual(a1);
  const signed = (await (await call('/x/pub', auth)).json()) as { who: string };
  expect(signed.who).toBe('ana');
  expect(await (await call('/x/pub')).json()).toEqual(a1);

  expect((await call('/openapi.json')).status).toBe(401);
  const doc = (await (await call('/openapi.json', auth)).json()) as any;
  expect(doc.openapi).toBe('3.1.0');
  expect(doc.paths['/x/hdr'].get.parameters).toEqual([expect.objectContaining({ name: 'x-req', in: 'header', required: true })]);
  expect((await call('/x/hdr')).status).toBe(422);
  expect(await (await call('/x/hdr', { 'x-req': 'ok' })).json()).toEqual({ value: 'ok' });

  await Bun.sleep(60);
  expect(received.length).toBeGreaterThanOrEqual(2);
  await context.close();
  const after = received.length;
  await Bun.sleep(40);
  expect(received.length).toBe(after);
});
