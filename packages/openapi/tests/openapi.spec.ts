import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { z } from 'zod';
import {
  Authenticated,
  Authorize,
  Body,
  BootError,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Public,
  Query,
  RawBody,
  Serialize,
  UseGuards,
  createApp,
  getApplicationContext,
} from '@elyest/core';
import { ApiExclude, ApiOperation, ApiResponse, ApiSecurity, ApiTags, OpenApiModule, OpenApiService, type OpenApiModuleOptions } from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };
const info = { title: 'Notes', version: '1.0.0' };

const NoteView = z.object({ id: z.string(), title: z.string(), createdAt: z.coerce.date() });

@Controller('/notes')
class NotesController {
  @Get('/')
  @Public()
  @Serialize(z.array(NoteView))
  list(@Query(z.object({ page: z.coerce.number().int().default(1), q: z.string() })) _query: unknown) {
    return [];
  }

  @Get('/:id')
  @Authenticated()
  @Serialize(NoteView)
  find(@Param('id', z.string().uuid()) _id: string, @Headers('x-trace', z.string()) _trace: string) {
    return {};
  }

  @Post('/')
  @Authorize('notes:write')
  create(@Body(z.object({ title: z.string(), due: z.coerce.date().optional() })) _body: unknown) {
    return {};
  }

  @Post('/raw')
  @Public()
  raw(@RawBody() _body: string) {
    return {};
  }

  @Post('/:id/tag')
  @Authenticated()
  tag(@Body('label', z.string()) _label: string) {
    return {};
  }

  @Get('/dynamic')
  @Public()
  @Serialize(() => NoteView)
  dynamic() {
    return {};
  }
}

const boot = async (options: Partial<OpenApiModuleOptions> = {}, controllers: any[] = [NotesController]) => {
  const app = await createApp({
    modules: [OpenApiModule.forRoot({ info, ...options })],
    controllers,
    authenticate: ({ request }: { request: Request }) => (request.headers.get('x-user') ? { id: 'u' } : null),
    authorizer: () => true,
    logger: silent,
  });
  return { app, document: getApplicationContext(app).get(OpenApiService).document() as any };
};

describe('document content', () => {
  it('is an OpenAPI 3.1 document with {param} paths', async () => {
    const { document } = await boot();
    expect(document.openapi).toBe('3.1.0');
    expect(document.info).toEqual(info);
    expect(Object.keys(document.paths).sort()).toEqual(['/notes', '/notes/dynamic', '/notes/raw', '/notes/{id}', '/notes/{id}/tag'].sort());
    expect(Object.isFrozen(document)).toBe(true);
    expect(Object.isFrozen(document.paths['/notes'].get)).toBe(true);
  });

  it('lists query, path and header parameters', async () => {
    const { document } = await boot();
    const list = document.paths['/notes'].get;
    expect(list.operationId).toBe('NotesController_list');
    expect(list.tags).toEqual(['Notes']);
    expect(list.parameters).toEqual([
      { name: 'page', in: 'query', required: false, schema: expect.objectContaining({ type: 'integer' }) },
      { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
    ]);
    const find = document.paths['/notes/{id}'].get;
    expect(find.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: expect.objectContaining({ type: 'string', format: 'uuid' }) },
      { name: 'x-trace', in: 'header', required: true, schema: { type: 'string' } },
    ]);
  });

  it('marks a keyed parameter required when its schema refuses a missing value', async () => {
    @Controller('/feed')
    class FeedController {
      @Get()
      @Public()
      list(@Query('limit', z.coerce.number().int()) _limit: number, @Query('cursor', z.string().optional()) _cursor?: string) {
        return [];
      }
    }

    const { document } = await boot({}, [FeedController]);
    const parameters = document.paths['/feed'].get.parameters.map((parameter: any) => [parameter.name, parameter.required]);
    expect(parameters).toEqual([
      ['limit', true],
      ['cursor', false],
    ]);
  });

  it('takes path parameters from the path when no schema is given', async () => {
    const { document } = await boot();
    expect(document.paths['/notes/{id}/tag'].post.parameters).toEqual([{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]);
  });

  it('describes request bodies', async () => {
    const { document } = await boot();
    const create = document.paths['/notes'].post;
    expect(create.requestBody.content['application/json'].schema.required).toEqual(['title']);
    expect(create.requestBody.content['application/json'].schema.properties.title).toEqual({ type: 'string' });
    expect(document.paths['/notes/raw'].post.requestBody.content['text/plain'].schema).toEqual({ type: 'string' });
    expect(document.paths['/notes/{id}/tag'].post.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      properties: { label: { type: 'string' } },
    });
  });

  it('converts dates to date-time strings without crashing', async () => {
    const { document } = await boot();
    const view = document.paths['/notes'].get.responses['200'].content['application/json'].schema;
    expect(view.items.properties.createdAt).toEqual({ type: 'string', format: 'date-time' });
    const due = document.paths['/notes'].post.requestBody.content['application/json'].schema.properties.due;
    expect(due).toEqual({ type: 'string', format: 'date-time' });
    expect(JSON.stringify(document)).not.toContain('$schema');
  });

  it('documents a static @Serialize schema and leaves a factory without one', async () => {
    const { document } = await boot();
    expect(document.paths['/notes/{id}'].get.responses['200'].content['application/json'].schema.properties.title).toEqual({ type: 'string' });
    expect(document.paths['/notes/dynamic'].get.responses['200']).toEqual({ description: 'Successful response' });
  });

  it('infers 422, 401 and 403 and the security of each route', async () => {
    const { document } = await boot({
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      security: [{ bearer: [] }],
    });
    const list = document.paths['/notes'].get;
    expect(list.security).toEqual([]);
    expect(Object.keys(list.responses).sort()).toEqual(['200', '422']);
    const find = document.paths['/notes/{id}'].get;
    expect(find.security).toEqual([{ bearer: [] }]);
    expect(Object.keys(find.responses).sort()).toEqual(['200', '401', '422']);
    const create = document.paths['/notes'].post;
    expect(Object.keys(create.responses).sort()).toEqual(['200', '401', '403', '422']);
    expect(create.responses['422'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/ValidationError' });
    expect(Object.keys(document.components.schemas)).toEqual(expect.arrayContaining(['HttpError', 'ValidationError']));
    expect(document.components.securitySchemes).toEqual({ bearer: { type: 'http', scheme: 'bearer' } });
    expect(document.paths['/notes/raw'].post.responses['422']).toBeUndefined();
  });

  it('omits security on authenticated routes when none is configured', async () => {
    const { document } = await boot();
    expect(document.paths['/notes/{id}'].get.security).toBeUndefined();
  });

  it('adds 403 to routes with guards', async () => {
    @Controller('/g')
    class GuardedController {
      @Get('/')
      @Authenticated()
      @UseGuards({ canActivate: () => true })
      one() {
        return {};
      }
    }
    const { document } = await boot({}, [GuardedController]);
    expect(Object.keys(document.paths['/g'].get.responses).sort()).toEqual(['200', '401', '403']);
  });

  it('applies ApiTags, ApiOperation, ApiResponse, ApiExclude and ApiSecurity', async () => {
    @ApiTags('Everything')
    @Controller('/x')
    class DecoratedController {
      @Get('/a')
      @Authenticated()
      @ApiTags('Special', 'More')
      @ApiOperation({ summary: 'Do A', description: 'Longer', operationId: 'doA', deprecated: true })
      @ApiResponse(200, { description: 'The A', schema: z.object({ a: z.number() }) })
      @ApiResponse(404, { description: 'Missing' })
      @ApiSecurity('apiKey')
      a() {
        return {};
      }

      @Get('/b')
      @Public()
      b() {
        return {};
      }

      @Get('/hidden')
      @Public()
      @ApiExclude()
      hidden() {
        return {};
      }
    }
    @ApiExclude()
    @Controller('/y')
    class HiddenController {
      @Get('/')
      @Public()
      get() {
        return {};
      }
    }
    const { document } = await boot({ security: [{ bearer: [] }] }, [DecoratedController, HiddenController]);
    expect(Object.keys(document.paths).sort()).toEqual(['/x/a', '/x/b']);
    const a = document.paths['/x/a'].get;
    expect(a).toMatchObject({ operationId: 'doA', summary: 'Do A', description: 'Longer', deprecated: true, tags: ['Special', 'More'] });
    expect(a.security).toEqual([{ apiKey: [] }]);
    expect(a.responses['200'].description).toBe('The A');
    expect(a.responses['200'].content['application/json'].schema.properties.a).toEqual({ type: 'number' });
    expect(a.responses['404']).toEqual({ description: 'Missing' });
    expect(document.paths['/x/b'].get.tags).toEqual(['Everything']);
  });
});

describe('schema conversion', () => {
  it('uses a custom toJsonSchema first', async () => {
    const seen: string[] = [];
    const { document } = await boot({
      toJsonSchema: (_schema, io) => {
        seen.push(io);
        return { type: 'object', description: `custom-${io}` };
      },
    });
    expect(seen).toContain('input');
    expect(seen).toContain('output');
    expect(document.paths['/notes/{id}'].get.responses['200'].content['application/json'].schema).toEqual({ type: 'object', description: 'custom-output' });
  });

  it('converts schemas the custom converter declines with the built-in one', async () => {
    const { document } = await boot({ toJsonSchema: () => undefined });
    expect(document.paths['/notes/{id}'].get.responses['200'].content['application/json'].schema.type).toBe('object');
  });

  it('uses the input shape for bodies and the output shape for answers', async () => {
    @Controller('/io')
    class IoController {
      @Post('/')
      @Public()
      @Serialize(z.object({ n: z.string().transform((value) => value.length) }))
      go(@Body(z.object({ n: z.string().transform((value) => value.length) })) _body: unknown) {
        return {};
      }
    }
    const { document } = await boot({}, [IoController]);
    const post = document.paths['/io'].post;
    expect(post.requestBody.content['application/json'].schema.properties.n).toEqual({ type: 'string' });
    expect(post.responses['200'].content['application/json'].schema.properties.n).toEqual({});
  });

  it('hoists shared definitions into components.schemas', async () => {
    const Address = z.object({ city: z.string() }).meta({ id: 'Address' });
    @Controller('/a')
    class AddressController {
      @Post('/')
      @Public()
      @Serialize(z.object({ home: Address, work: Address }))
      go(@Body(z.object({ home: Address })) _body: unknown) {
        return {};
      }
    }
    const { document } = await boot({}, [AddressController]);
    expect(document.components.schemas.Address).toMatchObject({ type: 'object' });
    expect(JSON.stringify(document)).toContain('#/components/schemas/Address');
    expect(JSON.stringify(document)).not.toContain('$defs');
  });

  it('rejects createApp, naming the route, when no converter can convert a schema', async () => {
    @Controller('/plain')
    class PlainController {
      @Post('/')
      @Public()
      go(@Body({ safeParse: (value: unknown) => ({ success: true as const, data: value }) }) _body: unknown) {
        return {};
      }
    }
    const attempt = boot({}, [PlainController]);
    await expect(attempt).rejects.toThrow(BootError);
    await expect(attempt).rejects.toThrow('PlainController.go (POST /plain)');
  });

  it('accepts such a schema when the custom converter handles it', async () => {
    @Controller('/plain')
    class PlainController {
      @Post('/')
      @Public()
      go(@Body({ safeParse: (value: unknown) => ({ success: true as const, data: value }) }) _body: unknown) {
        return {};
      }
    }
    const { document } = await boot({ toJsonSchema: () => ({ type: 'string' }) }, [PlainController]);
    expect(document.paths['/plain'].post.requestBody.content['application/json'].schema).toEqual({ type: 'string' });
  });
});

describe('operation ids', () => {
  it('rejects duplicates from two controllers with the same class name', async () => {
    const make = (prefix: string) => {
      @Controller(prefix)
      class Twin {
        @Get('/')
        @Public()
        go() {
          return {};
        }
      }
      return Twin;
    };
    await expect(boot({}, [make('/one'), make('/two')])).rejects.toThrow('operationId "Twin_go"');
  });

  it('rejects an explicit operationId clash', async () => {
    @Controller('/c')
    class ClashController {
      @Get('/a')
      @Public()
      @ApiOperation({ operationId: 'same' })
      a() {
        return {};
      }

      @Get('/b')
      @Public()
      @ApiOperation({ operationId: 'same' })
      b() {
        return {};
      }
    }
    await expect(boot({}, [ClashController])).rejects.toThrow(BootError);
  });
});

describe('several routes on one handler and recursive schemas', () => {
  it('gives each route of a multi-route handler its own operationId', async () => {
    @Controller('/m')
    class MultiController {
      @Get('/a')
      @Get('/b')
      @Public()
      go() {
        return {};
      }
    }
    const { document } = await boot({}, [MultiController]);
    const ids = [document.paths['/m/a'].get.operationId, document.paths['/m/b'].get.operationId].sort();
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id: string) => id.startsWith('MultiController_go'))).toBe(true);
  });

  it('moves a recursive schema to components.schemas', async () => {
    const Node: z.ZodType = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    @Controller('/tree')
    class TreeController {
      @Post('/')
      @Public()
      @Serialize(Node)
      go(@Body(Node) _body: unknown) {
        return {};
      }
    }
    const { document } = await boot({}, [TreeController]);
    const text = JSON.stringify(document);
    expect(text).not.toContain('"$ref":"#"');
    const post = document.paths['/tree'].post;
    const ref = post.requestBody.content['application/json'].schema.$ref as string;
    expect(ref.startsWith('#/components/schemas/')).toBe(true);
    expect(document.components.schemas[ref.split('/').pop()!].properties.name).toEqual({ type: 'string' });
    expect(post.responses['200'].content['application/json'].schema.$ref).toStartWith('#/components/schemas/');
  });
});

describe('serving the document', () => {
  const get = (app: any, path: string, user?: string) => app.handle(new Request(`http://localhost${path}`, { headers: user ? { 'x-user': user } : {} }));

  it('answers a public document without a session, and leaves itself out of it', async () => {
    const { app } = await boot({ serve: { access: 'public' } });
    const response = await get(app, '/openapi.json');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.openapi).toBe('3.1.0');
    expect(body.paths['/openapi.json']).toBeUndefined();
  });

  it('answers 401 to anonymous callers when authenticated, 200 with a session', async () => {
    const { app } = await boot({ serve: { access: 'authenticated', path: '/docs/api.json' } });
    expect((await get(app, '/docs/api.json')).status).toBe(401);
    expect((await get(app, '/docs/api.json', 'someone')).status).toBe(200);
  });

  it('judges an authorize access with the app authorizer', async () => {
    const authorizer = mock(() => false);
    const app = await createApp({
      modules: [OpenApiModule.forRoot({ info, serve: { access: { authorize: 'docs:read' } } })],
      controllers: [NotesController],
      authenticate: () => ({ id: 'u' }),
      authorizer,
      logger: silent,
    });
    expect((await get(app, '/openapi.json')).status).toBe(403);
    expect(authorizer).toHaveBeenCalledWith({ id: 'u' }, 'docs:read', expect.anything());
  });

  it('does not serve anything without the serve option', async () => {
    const { app } = await boot();
    expect((await get(app, '/openapi.json')).status).toBe(404);
  });
});

describe('forRoot checks', () => {
  it('requires info', () => {
    expect(() => OpenApiModule.forRoot({} as any)).toThrow(TypeError);
    expect(() => OpenApiModule.forRoot({ info: { title: 'x' } } as any)).toThrow(TypeError);
  });

  it('requires an explicit access with serve', () => {
    expect(() => OpenApiModule.forRoot({ info, serve: {} } as any)).toThrow(TypeError);
    expect(() => OpenApiModule.forRoot({ info, serve: { access: 'everyone' } } as any)).toThrow('explicit access');
  });

  it('requires a serve path that starts with a slash', () => {
    expect(() => OpenApiModule.forRoot({ info, serve: { access: 'public', path: 'openapi.json' } })).toThrow(TypeError);
  });

  it('fails the boot, not the first read, when the document cannot be built', async () => {
    @Controller('/bad')
    class BadController {
      @Get('/')
      @Public()
      @Serialize({ safeParse: (value: unknown) => ({ success: true as const, data: value }) })
      go() {
        return {};
      }
    }
    await expect(boot({ serve: { access: 'public' } }, [BadController])).rejects.toThrow('BadController.go (GET /bad)');
  });
});
