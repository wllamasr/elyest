# elyest

elyest is a TypeScript framework for HTTP APIs on [Bun](https://bun.sh) and [Elysia](https://elysiajs.com). You write decorated controllers and injectable services, group them in modules, and elyest builds an Elysia app with a request pipeline that is secure by default: every route must declare who may call it, bodies are size-limited and validated, answers can be filtered to a schema, and security headers and a CSRF check are on unless you turn them off. Wiring mistakes stop the app at boot, never on the first request.

```ts
import { Controller, Get, Public, createApp } from '@elyest/core';

@Controller('/hello')
class HelloController {
  @Public()
  @Get()
  hello() {
    return { message: 'Hello, world' };
  }
}

const app = await createApp({ controllers: [HelloController] });
app.listen(3000);
```

## Install

```sh
bun add @elyest/core elysia
```

Turn on `experimentalDecorators` and `emitDecoratorMetadata` in `tsconfig.json`. [Getting Started](Getting-Started) walks through a first app.

## Packages and entry points

| Import | Contents |
| --- | --- |
| `@elyest/core` | Controllers, routing, access control, validation, DI, modules, lifecycle, discovery, HTTP errors, `createApp` |
| `@elyest/core/security` | Rate limiting, client IP, CSRF, body limits, secrets, sealed secrets, encryption, redaction |
| `@elyest/core/net` | `safeFetch`, an SSRF-safe HTTP client |
| `@elyest/core/webhooks` | Webhook signing and verification |
| `@elyest/core/errors` | The `HttpError` classes alone |
| `@elyest/config` | Typed, validated configuration: [Config](Config) |
| `@elyest/typeorm` | TypeORM data sources and repositories: [TypeORM](TypeORM) |
| `@elyest/auth` | JWT and API key authentication, permission checks, passwords: [Auth](Auth) |
| `@elyest/cache` | Cache service, memory and Redis stores, HTTP response cache: [Cache](Cache) |
| `@elyest/schedule` | Cron, interval and timeout jobs: [Scheduling](Scheduling) |
| `@elyest/events` | In-process events with typed definitions: [Events](Events) |
| `@elyest/openapi` | OpenAPI 3.1 documents from your controllers: [OpenAPI](OpenAPI) |
| `@elyest/bullmq` | Durable background jobs on Redis with BullMQ: [Queues](Queues) |
| `@elyest/microservices` | Signed messages and events between services over TCP, Redis or memory: [Microservices](Microservices) |
| `@elyest/testing` | Test helpers: [Testing](Testing) |
| `create-elyest` | `bun create elyest my-api`: [Project Generator](Project-Generator) |

[Roadmap](Roadmap) lists every package and what may come next.

## Topics

**Building an API:** [Controllers and Routes](Controllers-and-Routes) · [Request Pipeline](Request-Pipeline) · [Access Control](Access-Control) · [Validation and Serialization](Validation-and-Serialization) · [Guards and Interceptors](Guards-and-Interceptors) · [Error Handling](Error-Handling)

**Application structure:** [Dependency Injection](Dependency-Injection) · [Modules](Modules) · [Lifecycle Hooks](Lifecycle-Hooks) · [Discovery](Discovery)

**Packages:** [Config](Config) · [TypeORM](TypeORM) · [Auth](Auth) · [Cache](Cache) · [Scheduling](Scheduling) · [Events](Events) · [OpenAPI](OpenAPI) · [Queues](Queues) · [Microservices](Microservices) · [Testing](Testing) · [Project Generator](Project-Generator)

**Security:** [HTTP Security](HTTP-Security) · [Security Helpers](Security-Helpers) · [Safe Fetch](Safe-Fetch) · [Webhook Signatures](Webhook-Signatures)

**Utilities and reference:** [Request Memo](Request-Memo) · [Configuration Reference](Configuration-Reference)

**Project:** [Roadmap](Roadmap) · [Contributing](Contributing)
