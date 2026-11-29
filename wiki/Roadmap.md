# Roadmap

elyest grows as a set of `@elyest/*` packages around `@elyest/core`. Each package is optional, has its own version and documents itself on this wiki. This page lists what exists, so you know what to build yourself.

## Available

| Package | What it gives you |
| --- | --- |
| `@elyest/core` | Controllers and routes, dependency injection, modules (dynamic and global), lifecycle hooks, discovery, the secure-by-default request pipeline, and the security, safe-fetch and webhook helpers. |
| `@elyest/config` | Typed configuration validated at boot, with namespaces. See [Config](Config). |
| `@elyest/typeorm` | TypeORM data sources and repositories as providers, closed on shutdown. See [TypeORM](TypeORM). |
| `@elyest/auth` | JWT and API key strategies, a permission authorizer and password hashing, plugged in through DI. See [Auth](Auth). |
| `@elyest/cache` | A cache service with memory and Redis stores, and an HTTP response cache. See [Cache](Cache). |
| `@elyest/schedule` | Cron, interval and timeout jobs declared with decorators. See [Scheduling](Scheduling). |
| `@elyest/events` | In-process events with typed definitions and `@OnEvent` listeners. See [Events](Events). |
| `@elyest/openapi` | OpenAPI 3.1 documents generated from your controllers. See [OpenAPI](OpenAPI). |
| `@elyest/bullmq` | Durable background jobs on Redis: queues, typed jobs and processors. See [Queues](Queues). |
| `@elyest/microservices` | Signed request/response messages and events between services, over memory, TCP or Redis. See [Microservices](Microservices). |
| `@elyest/testing` | Test apps with a request client, fluent overrides and recorded logs. See [Testing](Testing). |
| `create-elyest` | `bun create elyest`: a new project with config, health check, tests and an optional database. See [Project Generator](Project-Generator). |

## What may come next

Every planned phase has shipped. New packages will be listed here before they are built.

You do not have to wait for one. Packages are built on the public API of `@elyest/core`: dynamic modules for their options ([Modules](Modules#dynamic-modules)), async providers for their connections ([Dependency Injection](Dependency-Injection#async-providers)), lifecycle hooks to open and close them ([Lifecycle Hooks](Lifecycle-Hooks)) and discovery for their decorators ([Discovery](Discovery)). Anything they can do, your own modules can do too.
