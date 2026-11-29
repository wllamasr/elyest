# Roadmap

elyest grows as a set of `@elyest/*` packages around `@elyest/core`. Each package is optional, has its own version and documents itself on this wiki. This page lists what exists and what is planned, so you know what to build yourself today and what is coming.

## Available

| Package | What it gives you |
| --- | --- |
| `@elyest/core` | Controllers and routes, dependency injection, modules (dynamic and global), lifecycle hooks, discovery, the secure-by-default request pipeline, and the security, safe-fetch and webhook helpers. |
| `@elyest/config` | Typed configuration validated at boot, with namespaces. See [Config](Config). |
| `@elyest/typeorm` | TypeORM data sources and repositories as providers, closed on shutdown. See [TypeORM](TypeORM). |
| `@elyest/testing` | Test apps with a request client, fluent overrides and recorded logs. See [Testing](Testing). |
| `create-elyest` | `bun create elyest`: a new project with config, health check, tests and an optional database. See [Project Generator](Project-Generator). |

## Planned

| Phase | Packages | Goal |
| --- | --- | --- |
| 2 | `@elyest/auth`, `@elyest/cache`, `@elyest/schedule`, `@elyest/events`, `@elyest/openapi` | Authentication strategies, caching, scheduled jobs, in-process events and generated OpenAPI documents. |
| 3 | `@elyest/bullmq`, `@elyest/microservices` | Background queues and transports between services. |

Planned packages are built on the public API of `@elyest/core`: dynamic modules for their options ([Modules](Modules#dynamic-modules)), async providers for their connections ([Dependency Injection](Dependency-Injection#async-providers)), lifecycle hooks to open and close them ([Lifecycle Hooks](Lifecycle-Hooks)) and discovery for their decorators ([Discovery](Discovery)). Anything they can do, your own modules can do too.

Names and scope may change until a package is released. Follow the repository for progress.
