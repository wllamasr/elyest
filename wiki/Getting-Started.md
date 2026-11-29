# Getting Started

This page takes you from an empty folder to a running API with a module, a validated body, an authenticated route and a serialized answer. It takes about ten minutes. You need [Bun](https://bun.sh) 1.2 or later.

In a hurry? `bun create elyest my-api` generates a ready project with configuration, a health check and tests; see [Project Generator](Project-Generator). This page builds one by hand so you see every piece.

## 1. Create the project

```sh
mkdir notes-api && cd notes-api
bun init -y
bun add @elyest/core elysia zod
```

`elysia` is a peer dependency: you choose its version. `zod` is optional; any schema object with a zod-style `safeParse` works for validation.

## 2. Turn on decorators

elyest reads constructor and parameter types from TypeScript's decorator metadata. In `tsconfig.json`:

```json
{
  "compilerOptions": {
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "strict": true
  }
}
```

Bun reads these settings when it runs your TypeScript, so there is no build step.

## 3. Write a service, a controller and a module

`src/notes.ts`:

```ts
import { z } from 'zod';
import { Authenticated, Body, Controller, CurrentUser, Get, Injectable, Module, Post, Public, Serialize } from '@elyest/core';

export interface User {
  id: string;
}

@Injectable()
export class NotesService {
  private readonly notes = [{ id: 1, owner: 'alice', text: 'hello', internal: 'never sent' }];

  all() {
    return this.notes;
  }

  add(owner: string, text: string) {
    const note = { id: this.notes.length + 1, owner, text, internal: 'never sent' };
    this.notes.push(note);
    return note;
  }
}

const Note = z.object({ id: z.number(), owner: z.string(), text: z.string() });
const NewNote = z.object({ text: z.string().min(1).max(500) });

@Controller('/notes')
class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Public()
  @Get()
  @Serialize(Note)
  list() {
    return this.notes.all();
  }

  @Authenticated()
  @Post()
  @Serialize(Note)
  create(@CurrentUser() user: User, @Body(NewNote) body: z.infer<typeof NewNote>) {
    return this.notes.add(user.id, body.text);
  }
}

@Module({ controllers: [NotesController], providers: [NotesService] })
export class NotesModule {}
```

What each piece does:

- `@Injectable()` lets elyest build `NotesService` and inject it into the controller's constructor. See [Dependency Injection](Dependency-Injection).
- Every route must declare who may call it: `@Public()`, `@Authenticated()` or `@Authorize(...)`. A route without one stops the app at boot. See [Access Control](Access-Control).
- `@Body(NewNote)` validates the body and answers `422` when it does not match. See [Validation and Serialization](Validation-and-Serialization).
- `@Serialize(Note)` sends only the fields of `Note`: `internal` never leaves the server.
- `@Module` groups the feature. See [Modules](Modules).

## 4. Create the app

`src/main.ts`:

```ts
import { createApp } from '@elyest/core';
import { NotesModule, type User } from './notes';

const app = await createApp({
  modules: [NotesModule],
  // Resolve the caller from the request; return null for anonymous
  authenticate: ({ request }): User | null => {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    return token ? { id: token } : null;
  },
});

app.listen(3000);
console.log('Listening on http://localhost:3000');
```

`createApp` is async: it builds every provider, awaits async factories and runs `onModuleInit` hooks before it returns. Wiring mistakes (a missing provider, a route without an access declaration, an `@Authorize` without an `authorizer`) make it reject here, not on the first request.

The `authenticate` above trusts any bearer token, which is only good for trying things out. Verify a signed session or token in a real app.

## 5. Run it

```sh
bun src/main.ts
```

```sh
curl localhost:3000/notes
# [{"id":1,"owner":"alice","text":"hello"}]

curl -X POST localhost:3000/notes -H 'content-type: application/json' -d '{"text":"hi"}'
# 401: no caller

curl -X POST localhost:3000/notes -H 'authorization: Bearer bob' -H 'content-type: application/json' -d '{"text":""}'
# 422: text is too short
```

The CSRF check is on by default: a state-changing request that carries an `Origin` (every browser sends one) must come from the app's own origin or from an allowed one. See [HTTP Security](HTTP-Security).

## Next steps

- [Request Pipeline](Request-Pipeline): what runs, in which order, for every request.
- [Guards and Interceptors](Guards-and-Interceptors): reusable checks and wrappers.
- [Config](Config): typed settings validated at boot.
- [TypeORM](TypeORM): store data in a database.
- [Lifecycle Hooks](Lifecycle-Hooks): open and close connections cleanly.
- [Testing](Testing): test the app without opening a port.
- [Configuration Reference](Configuration-Reference): every `createApp` option.
