import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import {
  APP_ROUTES,
  AUTHENTICATOR,
  AUTHORIZER,
  Authenticated,
  Authorize,
  Controller,
  CurrentUser,
  Get,
  Inject,
  Injectable,
  Module,
  Public,
  createApp,
  getApplicationContext,
  type Authenticator,
  type Authorizer,
  type RouteRecord,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };

@Controller('/things')
class ThingsController {
  @Get('/open')
  @Public()
  open() {
    return { open: true };
  }

  @Get('/mine')
  @Authenticated()
  mine(@CurrentUser() user: { id: string }) {
    return { id: user.id };
  }

  @Get('/admin')
  @Authorize('admin')
  admin() {
    return { admin: true };
  }
}

@Injectable()
class HeaderAuth implements Authenticator, Authorizer {
  authenticate({ request }: { request: Request }) {
    const id = request.headers.get('x-user');
    return id ? { id, roles: id === 'root' ? ['admin'] : [] } : null;
  }

  authorize(user: { roles: string[] }, requirement: unknown) {
    return user.roles.includes(requirement as string);
  }
}

@Module({
  providers: [HeaderAuth, { provide: AUTHENTICATOR, useExisting: HeaderAuth }, { provide: AUTHORIZER, useExisting: HeaderAuth }],
  exports: [AUTHENTICATOR, AUTHORIZER],
  global: true,
})
class HeaderAuthModule {}

const call = (app: { handle(request: Request): Promise<Response> }, path: string, user?: string) =>
  app.handle(new Request(`http://localhost${path}`, { headers: user ? { 'x-user': user } : {} }));

describe('AUTHENTICATOR and AUTHORIZER', () => {
  it('authenticate and authorize through the providers a global module exports', async () => {
    const app = await createApp({ modules: [HeaderAuthModule], controllers: [ThingsController], logger: silent });
    expect((await call(app, '/things/open')).status).toBe(200);
    expect((await call(app, '/things/mine')).status).toBe(401);
    expect(await (await call(app, '/things/mine', 'ana')).json()).toEqual({ id: 'ana' });
    expect((await call(app, '/things/admin', 'ana')).status).toBe(403);
    expect((await call(app, '/things/admin', 'root')).status).toBe(200);
  });

  it('also come from the app-level providers', async () => {
    const app = await createApp({
      controllers: [ThingsController],
      providers: [HeaderAuth, { provide: AUTHENTICATOR, useExisting: HeaderAuth }, { provide: AUTHORIZER, useExisting: HeaderAuth }],
      logger: silent,
    });
    expect((await call(app, '/things/admin', 'root')).status).toBe(200);
  });

  it('refuse an authenticate option next to an AUTHENTICATOR provider', async () => {
    await expect(
      createApp({ modules: [HeaderAuthModule], controllers: [ThingsController], authenticate: () => null, logger: silent }),
    ).rejects.toThrow('createApp() has an authenticate option and a module provides AUTHENTICATOR; keep one.');
  });

  it('refuse an authorizer option next to an AUTHORIZER provider', async () => {
    await expect(
      createApp({ modules: [HeaderAuthModule], controllers: [ThingsController], authorizer: () => true, logger: silent }),
    ).rejects.toThrow('createApp() has an authorizer option and a module provides AUTHORIZER; keep one.');
  });

  it('still refuse @Authorize when neither the option nor the provider exists', async () => {
    await expect(createApp({ controllers: [ThingsController], authenticate: () => null, logger: silent })).rejects.toThrow(
      'uses @Authorize but createApp() has no authorizer (option or AUTHORIZER provider).',
    );
  });

  it('ignore a provider that only a nested, non-global module exports', async () => {
    @Module({ providers: [HeaderAuth, { provide: AUTHORIZER, useExisting: HeaderAuth }], exports: [AUTHORIZER] })
    class LocalAuthModule {}

    @Module({ imports: [LocalAuthModule] })
    class FeatureModule {}

    await expect(createApp({ modules: [FeatureModule], controllers: [ThingsController], logger: silent })).rejects.toThrow('has no authorizer');
  });

  it('refuse a provider without the expected method', async () => {
    await expect(
      createApp({ controllers: [ThingsController], providers: [{ provide: AUTHORIZER, useValue: {} }], logger: silent }),
    ).rejects.toThrow('The provider of InjectionToken(elyest:authorizer) has no authorize() method.');
  });
});

describe('APP_ROUTES', () => {
  it('lists every route with its full path and resolved access, injectable from any module', async () => {
    @Injectable()
    class RouteLister {
      constructor(@Inject(APP_ROUTES) readonly routes: readonly RouteRecord[]) {}
    }

    @Module({ providers: [RouteLister], exports: [RouteLister] })
    class ListerModule {}

    const app = await createApp({ modules: [HeaderAuthModule, ListerModule], controllers: [ThingsController], logger: silent });
    const { routes } = getApplicationContext(app).get(RouteLister);
    expect(routes.map((route) => [route.method, route.fullPath, route.access.kind])).toEqual([
      ['get', '/things/open', 'public'],
      ['get', '/things/mine', 'authenticated'],
      ['get', '/things/admin', 'authorize'],
    ]);
    expect(Object.isFrozen(routes)).toBe(true);
  });
});
