# elyest

Decorator controllers, modular dependency injection and a **secure-by-default** HTTP pipeline on top of [Elysia](https://elysiajs.com) and [Bun](https://bun.sh).

```ts
import { Authorize, Body, Controller, CurrentUser, Get, Module, Post, Public, Serialize, createApp } from '@elyest/core';

@Controller('/notes')
class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Public()
  @Get()
  @Serialize(Note) // only Note's fields leave the server
  list() {
    return this.notes.all();
  }

  @Authorize('notes:write') // judged by your authorizer
  @Post()
  create(@CurrentUser() user: User, @Body(CreateNote) body: CreateNote) {
    return this.notes.add(user.id, body.text);
  }
}

@Module({ controllers: [NotesController], providers: [NotesService] })
class NotesModule {}

const app = await createApp({ modules: [NotesModule], authenticate, authorizer });
app.listen(3000);
```

- **Secure defaults, enforced at boot.** Every route declares who may call it, `@Serialize` fails closed, and security headers, a CSRF origin check and body limits are on by default. Wiring mistakes make `createApp` reject before the server listens.
- **Modules and dependency injection.** One container per module, with exports, global and dynamic modules, async providers, lifecycle hooks and a discovery service.
- **Security helpers.** Rate limiting, client IP, sealed secrets, encryption, redaction, an SSRF-safe fetch and webhook signatures, usable with or without the framework.

> Status: `0.x`. The API may change between minor versions.

## Install

```sh
bun create elyest my-api        # a new project
bun add @elyest/core elysia     # or add elyest to an existing one
```

Enable `experimentalDecorators` and `emitDecoratorMetadata` in `tsconfig.json`.

## Documentation

Everything is in the **[wiki](https://github.com/wllamasr/elyest/wiki)**: [Getting Started](https://github.com/wllamasr/elyest/wiki/Getting-Started), [Configuration Reference](https://github.com/wllamasr/elyest/wiki/Configuration-Reference) and one page per feature. Planned packages are on the [Roadmap](https://github.com/wllamasr/elyest/wiki/Roadmap).

A runnable example is in [`examples/basic.ts`](examples/basic.ts) (`bun examples/basic.ts`).

## Packages

| Package | Description |
| --- | --- |
| [`@elyest/core`](packages/core) | The framework and its security helpers |
| [`@elyest/config`](packages/config) | Typed configuration, validated at boot |
| [`@elyest/typeorm`](packages/typeorm) | TypeORM data sources and repositories as providers |
| [`@elyest/auth`](packages/auth) | JWT and API key authentication, permission checks |
| [`@elyest/cache`](packages/cache) | Cache service with memory and Redis stores |
| [`@elyest/schedule`](packages/schedule) | Cron, interval and timeout jobs |
| [`@elyest/events`](packages/events) | In-process events and listeners |
| [`@elyest/openapi`](packages/openapi) | OpenAPI documents from your controllers |
| [`@elyest/bullmq`](packages/bullmq) | Background job queues on BullMQ |
| [`@elyest/microservices`](packages/microservices) | Signed messages and events between services |
| [`@elyest/testing`](packages/testing) | Test apps, request client and overrides |
| [`create-elyest`](packages/create-elyest) | `bun create elyest my-api` |

## Development

```sh
bun install
bun run check   # typecheck, tests and documentation check
```

See [Contributing](https://github.com/wllamasr/elyest/wiki/Contributing).

## License

[MIT](LICENSE)
