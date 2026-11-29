import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { z } from 'zod';
import {
  And,
  Authenticated,
  Authorize,
  Body,
  BootError,
  Controller,
  CurrentUser,
  Get,
  Injectable,
  Module,
  Or,
  Param,
  Post,
  Public,
  Query,
  RawBody,
  Reflector,
  Serialize,
  SetMetadata,
  UnauthorizedError,
  UploadLimit,
  UseGuards,
  UseInterceptors,
  createApp,
  createParamDecorator,
  evaluateRule,
  getApplicationContext,
  type CanActivate,
  type ExecutionContext,
  type Interceptor,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };
const req = (path: string, init: RequestInit = {}) => new Request(`http://localhost${path}`, init);
const json = (path: string, body: unknown, init: RequestInit = {}) =>
  req(path, { ...init, method: 'POST', headers: { 'content-type': 'application/json', ...((init.headers as Record<string, string>) ?? {}) }, body: JSON.stringify(body) });

/** A bearer token is the user id; `admin` gets every permission. */
const authenticate = (ctx: any) => {
  const header = ctx.request.headers.get('authorization');
  if (!header) return null;
  if (header === 'Bearer expired') throw new UnauthorizedError('Token expired');
  const id = header.replace('Bearer ', '');
  return { id, permissions: id === 'admin' ? ['read', 'write'] : ['read'] };
};
const authorizer = (user: any, requirement: any) => evaluateRule(requirement, (perm) => user.permissions.includes(perm));

@Injectable()
class ItemsService {
  list() {
    return [{ id: 1, name: 'one', secret: 's1' }];
  }
}

const Item = z.object({ id: z.number(), name: z.string() });

@Controller('/items')
class ItemsController {
  constructor(private readonly items: ItemsService) {}

  @Get()
  @Public()
  @Serialize(Item)
  list() {
    return this.items.list();
  }

  @Get('/broken')
  @Public()
  @Serialize(Item)
  broken() {
    return { id: 'not-a-number', name: 'x', secret: 'leak' };
  }

  @Get('/me')
  @Authenticated()
  me(@CurrentUser() user: any) {
    return { id: user.id };
  }

  @Get('/greeting')
  @Public()
  greeting(@CurrentUser() user: any) {
    return { hello: user?.id ?? 'anonymous' };
  }

  @Post()
  @Authorize(And('read', 'write'))
  create(@Body(z.object({ name: z.string().min(2) })) body: { name: string }) {
    return { created: body.name };
  }

  @Get('/either')
  @Authorize(Or('write', 'read'))
  either() {
    return { ok: true };
  }

  @Get('/:id')
  @Public()
  one(@Param('id') id: string, @Query('expand') expand?: string) {
    return { id, expand: expand ?? null };
  }
}

const baseApp = () => createApp({ controllers: [ItemsController], authenticate, authorizer, logger: silent });

describe('createApp: access control', () => {
  it('serves a public route', async () => {
    const res = await (await baseApp()).handle(req('/items/7?expand=yes'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: '7', expand: 'yes' });
  });

  it('answers 401 on an authenticated route without a principal', async () => {
    const res = await (await baseApp()).handle(req('/items/me'));
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error).toBe('UnauthorizedError');
  });

  it('injects the principal', async () => {
    const res = await (await baseApp()).handle(req('/items/me', { headers: { authorization: 'Bearer u1' } }));
    expect(await res.json()).toEqual({ id: 'u1' });
  });

  it('treats a failing credential on a public route as anonymous', async () => {
    const res = await (await baseApp()).handle(req('/items/greeting', { headers: { authorization: 'Bearer expired' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hello: 'anonymous' });
  });

  it('propagates a failing credential on a protected route', async () => {
    const res = await (await baseApp()).handle(req('/items/me', { headers: { authorization: 'Bearer expired' } }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).message).toBe('Token expired');
  });

  it('evaluates @Authorize with the authorizer: 403 when it says no', async () => {
    const forbidden = await (await baseApp()).handle(json('/items', { name: 'abc' }, { headers: { authorization: 'Bearer u1' } }));
    expect(forbidden.status).toBe(403);
    const allowed = await (await baseApp()).handle(json('/items', { name: 'abc' }, { headers: { authorization: 'Bearer admin' } }));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ created: 'abc' });
    const either = await (await baseApp()).handle(req('/items/either', { headers: { authorization: 'Bearer u1' } }));
    expect(either.status).toBe(200);
  });

  it('validates the body after access control (422 with issues)', async () => {
    const anonymous = await (await baseApp()).handle(json('/items', { name: 'a' }));
    expect(anonymous.status).toBe(401);
    const res = await (await baseApp()).handle(json('/items', { name: 'a' }, { headers: { authorization: 'Bearer admin' } }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as any;
    expect(body.error).toBe('ValidationError');
    expect(body.errors[0].field).toBe('name');
  });
});

describe('createApp: @Serialize', () => {
  it('sends only what the schema keeps', async () => {
    const res = await (await baseApp()).handle(req('/items'));
    expect(await res.json()).toEqual([{ id: 1, name: 'one' }]);
  });

  it('fails closed: a non-matching value is a 500, never sent raw', async () => {
    const logger = { error: mock(() => {}), warn: mock(() => {}) };
    const app = await createApp({ controllers: [ItemsController], authenticate, authorizer, logger });
    const res = await app.handle(req('/items/broken'));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('leak');
    expect(JSON.parse(text).code).toBe('SERIALIZATION_FAILED');
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('createApp: boot invariants', () => {
  it('refuses a route without an access declaration', async () => {
    @Controller('/x')
    class Undeclared {
      @Get()
      open() {
        return 1;
      }
    }
    await expect(createApp({ controllers: [Undeclared] })).rejects.toThrow(/declares no access control/);
  });

  it('accepts a class-level default and lets the method override it', async () => {
    @Controller('/c')
    @Authenticated()
    class ClassDefault {
      @Get('/private')
      hidden() {
        return 1;
      }
      @Get('/open')
      @Public()
      open() {
        return 2;
      }
    }
    const app = await createApp({ controllers: [ClassDefault], logger: silent });
    expect((await app.handle(req('/c/private'))).status).toBe(401);
    expect((await app.handle(req('/c/open'))).status).toBe(200);
  });

  it('refuses two access declarations on one method', async () => {
    @Controller('/x')
    class Mixed {
      @Get()
      @Public()
      @Authenticated()
      both() {
        return 1;
      }
    }
    await expect(createApp({ controllers: [Mixed] })).rejects.toThrow(/more than one access rule/);
  });

  it('refuses @Authorize without an authorizer', async () => {
    @Controller('/x')
    class NeedsAuthorizer {
      @Get()
      @Authorize('anything')
      guarded() {
        return 1;
      }
    }
    await expect(createApp({ controllers: [NeedsAuthorizer] })).rejects.toThrow(BootError);
  });

  it('refuses a duplicate route and a ".." path', async () => {
    @Controller('/d')
    class Duplicate {
      @Get('/:id')
      @Public()
      a() {
        return 1;
      }
      @Get('/:other')
      @Public()
      b() {
        return 2;
      }
    }
    await expect(createApp({ controllers: [Duplicate] })).rejects.toThrow(/already declared/);

    @Controller('/d')
    class DotDot {
      @Get('/../up')
      @Public()
      up() {
        return 1;
      }
    }
    await expect(createApp({ controllers: [DotDot] })).rejects.toThrow(/"\.\."/);
  });

  it('refuses a missing provider at boot, not on the first request', async () => {
    class Missing {}
    @Controller('/m')
    class NeedsMissing {
      constructor(public readonly dep: Missing) {}
      @Get()
      @Public()
      get() {
        return 1;
      }
    }
    await expect(createApp({ controllers: [NeedsMissing] })).rejects.toThrow(/No provider for Missing/);
  });
});

describe('createApp: guards, interceptors and metadata', () => {
  const ROLES = 'roles';
  const Roles = (...roles: string[]) => SetMetadata(ROLES, roles);

  @Injectable()
  class RolesGuard implements CanActivate {
    constructor(private readonly reflector: Reflector) {}
    canActivate(context: ExecutionContext) {
      const roles = this.reflector.getAllAndOverride<string[]>(ROLES, [context.getHandler(), context.getClass()]);
      return !roles || roles.includes((context.user as any)?.id);
    }
  }

  @Injectable()
  class WrapInterceptor implements Interceptor {
    async intercept(_context: ExecutionContext, next: () => Promise<unknown>) {
      return { data: await next() };
    }
  }

  const order: string[] = [];
  const tag = (name: string): Interceptor => ({
    async intercept(_c, next) {
      order.push(`${name}:in`);
      const out = await next();
      order.push(`${name}:out`);
      return out;
    },
  });

  @Controller('/g')
  @UseGuards(RolesGuard)
  @Roles('admin')
  class Guarded {
    @Get('/admin')
    @Authenticated()
    admin() {
      return 'ok';
    }

    @Get('/anyone')
    @Authenticated()
    @Roles('u1', 'admin')
    anyone() {
      return 'ok';
    }

  }

  @Controller('/w')
  @UseInterceptors(tag('class'))
  class Wrapped {
    @Get()
    @Public()
    @UseInterceptors(WrapInterceptor, tag('method'))
    wrapped() {
      order.push('handler');
      return 5;
    }
  }

  const app = () => createApp({ controllers: [Guarded, Wrapped], authenticate, interceptors: [tag('global')], logger: silent });

  it('runs DI-resolved guards with Reflector metadata (method overrides class)', async () => {
    expect((await (await app()).handle(req('/g/admin', { headers: { authorization: 'Bearer u1' } }))).status).toBe(403);
    expect((await (await app()).handle(req('/g/admin', { headers: { authorization: 'Bearer admin' } }))).status).toBe(200);
    expect((await (await app()).handle(req('/g/anyone', { headers: { authorization: 'Bearer u1' } }))).status).toBe(200);
  });

  it('chains interceptors outermost first: global, class, method', async () => {
    order.length = 0;
    const res = await (await app()).handle(req('/w'));
    expect(await res.json()).toEqual({ data: 5 });
    expect(order).toEqual(['global:in', 'class:in', 'method:in', 'handler', 'method:out', 'class:out', 'global:out']);
  });
});

describe('createApp: modules, custom params and lifecycle', () => {
  it('collects controllers and providers from imported modules and supports overrides', async () => {
    @Controller('/svc')
    class SvcController {
      constructor(private readonly items: ItemsService) {}
      @Get()
      @Public()
      list() {
        return this.items.list().length;
      }
    }
    @Module({ providers: [ItemsService], exports: [ItemsService] })
    class ItemsModule {}
    @Module({ imports: [ItemsModule], controllers: [SvcController] })
    class AppModule {}

    const app = await createApp({ modules: [AppModule], overrides: [{ provide: ItemsService, useValue: { list: () => [1, 2, 3] } as any }], logger: silent });
    expect(await (await app.handle(req('/svc'))).text()).toBe('3');
    expect(getApplicationContext(app).get<any>(ItemsService).list()).toEqual([1, 2, 3]);
  });

  it('runs custom param decorators per request', async () => {
    const Locale = createParamDecorator<string>((fallback, ctx) => ctx.request.headers.get('accept-language') ?? fallback);
    @Controller('/l')
    class LocaleController {
      @Get()
      @Public()
      get(@Locale('en') locale: string) {
        return { locale };
      }
    }
    const app = await createApp({ controllers: [LocaleController], logger: silent });
    expect(await (await app.handle(req('/l'))).json()).toEqual({ locale: 'en' });
    expect(await (await app.handle(req('/l', { headers: { 'accept-language': 'es' } }))).json()).toEqual({ locale: 'es' });
  });

  it('calls onApplicationBootstrap and onApplicationShutdown', async () => {
    const events: string[] = [];
    @Injectable()
    class Lifecycle {
      onApplicationBootstrap() {
        events.push('start');
      }
      onApplicationShutdown() {
        events.push('stop');
      }
    }
    @Controller('/life')
    class LifeController {
      constructor(public readonly lifecycle: Lifecycle) {}
      @Get()
      @Public()
      get() {
        return 1;
      }
    }
    const app = (await createApp({ controllers: [LifeController], logger: silent })).listen(0);
    await Bun.sleep(10);
    await app.stop();
    expect(events).toEqual(['start', 'stop']);
  });
});

describe('createApp: HTTP hardening', () => {
  @Controller('/h')
  class HardenedController {
    @Post('/boom')
    @Public()
    boom() {
      throw new Error('database password is hunter2');
    }

    @Post('/echo')
    @Public()
    echo(@Body() body: unknown) {
      return body;
    }

    @Post('/upload')
    @Public()
    @UploadLimit(10 * 1024 * 1024)
    upload() {
      return 'ok';
    }

    @Post('/hook')
    @Public()
    hook(@RawBody() raw: string) {
      return { raw };
    }
  }

  const app = (extra: Parameters<typeof createApp>[0] = {}) =>
    createApp({ controllers: [HardenedController], logger: silent, cors: { origins: ['https://app.example.com'] }, ...extra });

  it('hides unexpected error details and still sends security and CORS headers on errors', async () => {
    const res = await (await app()).handle(req('/h/boom', { method: 'POST', headers: { origin: 'https://app.example.com' } }));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('hunter2');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it('answers a CORS preflight only for allowed origins', async () => {
    const preflight = async (origin: string) =>
      (await app()).handle(req('/h/echo', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } }));
    const allowed = await preflight('https://app.example.com');
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-methods')).toContain('POST');
    const denied = await preflight('https://evil.example');
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects a cross-site state-changing request (CSRF) with headers on the refusal', async () => {
    const res = await (await app()).handle(json('/h/echo', { a: 1 }, { headers: { origin: 'https://evil.example' } }));
    expect(res.status).toBe(403);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const same = await (await app()).handle(json('/h/echo', { a: 1 }, { headers: { origin: 'http://localhost' } }));
    expect(same.status).toBe(200);
  });

  it('rejects an over-sized declared body before reading it, honouring @UploadLimit', async () => {
    const big = await (await app()).handle(req('/h/echo', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(5 * 1024 * 1024) } }));
    expect(big.status).toBe(413);
    const upload = await (await app()).handle(
      req('/h/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(8 * 1024 * 1024) } }),
    );
    expect(upload.status).not.toBe(413);
  });

  it('answers 400 to a malformed JSON body', async () => {
    const res = await (await app()).handle(req('/h/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":' }));
    expect(res.status).toBe(400);
  });

  it('hands @RawBody the exact text', async () => {
    const body = '{"b":2,  "a":1}';
    const res = await (await app()).handle(req('/h/hook', { method: 'POST', headers: { 'content-type': 'application/json' }, body }));
    expect(await res.json()).toEqual({ raw: body });
  });

  it('answers 404 in the same JSON shape', async () => {
    const res = await (await app()).handle(req('/nowhere'));
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toBe('NotFoundError');
  });
});
