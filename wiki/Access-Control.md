# Access Control

Every route must say who may call it. You do that with `@Public`, `@Authenticated` or `@Authorize(requirement)`, on the method or on the class. A route with no declaration stops `createApp` at boot, so you cannot forget one. You need this page to protect routes and to plug in your own login and permission logic.

```ts
import { Controller, Get, Post, Public, Authenticated, Authorize, CurrentUser, createApp } from '@elyest/core';
import { UnauthorizedError } from '@elyest/core/errors';

@Controller('/notes')
@Authenticated()
export class NoteController {
  @Get('/welcome')
  @Public()
  welcome() {
    return { hello: 'anyone' };
  }

  @Get('/mine')
  mine(@CurrentUser() user: { id: string }) {
    return { owner: user.id };
  }

  @Post()
  @Authorize('notes:write')
  create() {
    return { created: true };
  }
}

const app = await createApp({
  controllers: [NoteController],
  authenticate: async ({ request }) => {
    const token = request.headers.get('authorization');
    if (!token) return null; // anonymous
    if (token === 'Bearer expired') throw new UnauthorizedError('Token expired');
    return { id: token.replace('Bearer ', ''), permissions: ['notes:read'] };
  },
  authorizer: (user, requirement) => user.permissions.includes(requirement),
});
app.listen(3000);
```

`GET /notes/welcome` needs nothing. `GET /notes/mine` needs a user. `POST /notes` needs a user for whom `authorizer` returns `true`.

## The three declarations

| Decorator | Meaning | Anonymous request | `authorizer` |
| --- | --- | --- | --- |
| `Public()` | No session needed. | Allowed. | Not called. |
| `Authenticated()` | A principal is needed, nothing more. | 401 `Authentication required`. | Not called. |
| `Authorize(requirement: unknown)` | A principal that satisfies `requirement`. | 401 `Authentication required`. | Called with the user and the requirement. `false` is a 403 `Insufficient privileges`. |

All three work on a class and on a method.

### Class defaults and method overrides

A declaration on a class is the default for every route of that class that declares nothing itself. A declaration on a method replaces the class one. The two are never combined.

```ts
@Controller('/admin')
@Authorize('admin')
export class AdminController {
  @Get('/stats')
  stats() {} // needs 'admin'

  @Get('/ping')
  @Public()
  ping() {} // public: overrides the class default
}
```

## `authenticate`

`authenticate?: (context: any) => unknown | Promise<unknown>` is a `createApp` option. It receives the Elysia context (`request`, `cookie`, `headers`, and so on) and returns the principal: any value you like, such as a user object. Return `null` or `undefined` for an anonymous request.

The value is available as `CurrentUser` in handlers and as `user` on the `ExecutionContext` of guards, interceptors and the `authorizer`. It also becomes `user` on the Elysia context.

Without an `authenticate` option, the user is whatever the context already holds as `user` (`undefined` unless a `beforeHandle` hook or a plugin set it). Routes that need a user then answer 401.

### A thrown `authenticate` on a public route

On a `@Public()` route, an error thrown by `authenticate` is treated as anonymous. A stale cookie or an expired token never locks a public page. If the error is not an `HttpError`, elyest also calls `logger.warn` with `[elyest] authenticate failed on public route Controller.method`, so a broken verifier does not go unnoticed. An `HttpError` (for example `UnauthorizedError('Token expired')`) is dropped without a log.

On any other route, the thrown error is the answer. A 401 from `authenticate` is sent as is, with its headers.

## `authorizer`

`authorizer?: (user: any, requirement: unknown, context: ExecutionContext) => boolean | Promise<boolean>` judges every `@Authorize`. You shape the `requirement`: a permission name, `{ roles: ['admin'] }`, a policy object, a `Rule` tree. Return `true` to allow and `false` to answer 403 `Insufficient privileges`. A thrown `HttpError` is sent as is.

`authorizer` is required as soon as one route uses `@Authorize`. See the boot checks below.

## Authentication from a module

`authenticate` and `authorizer` are plain functions, so they cannot inject services. When the code that resolves a user needs a provider (a repository, `ConfigService`, a token verifier), provide it under the `AUTHENTICATOR` and `AUTHORIZER` tokens instead. `createApp` then uses those providers and needs no option. [Auth](Auth) does this for you.

```ts
import {
  AUTHENTICATOR,
  AUTHORIZER,
  Injectable,
  Module,
  createApp,
  type Authenticator,
  type Authorizer,
} from '@elyest/core';

@Injectable()
class SessionAuth implements Authenticator, Authorizer {
  constructor(private readonly sessions: SessionStore) {}

  authenticate({ cookie }: any) {
    return this.sessions.find(cookie.session?.value);
  }

  authorize(user: { roles: string[] }, requirement: unknown) {
    return user.roles.includes(requirement as string);
  }
}

@Module({
  providers: [SessionStore, SessionAuth, { provide: AUTHENTICATOR, useExisting: SessionAuth }, { provide: AUTHORIZER, useExisting: SessionAuth }],
  exports: [AUTHENTICATOR, AUTHORIZER],
  global: true,
})
class SessionAuthModule {}

const app = await createApp({ modules: [SessionAuthModule], controllers: [NoteController] });
```

- `Authenticator` has `authenticate(context)`, with the contract of the `authenticate` option. `Authorizer` has `authorize(user, requirement, context)`, with the contract of `authorizer`.
- `createApp` looks the tokens up from the root module: provide them from a global module, from a module listed in `modules`, or in the app's `providers`. A module imported only by another module is not seen.
- Give each one once: an option and a provider for the same token stop the app at boot.

## Rule trees

`Rule` is `string | { op: 'AND' | 'OR'; rules: Rule[] }`. A string is a leaf, such as a permission name. `And(...rules)` and `Or(...rules)` build the nodes.

`evaluateRule(rule, check)` walks a tree and calls `check(leaf)` for each string. `check` may be async. It stops as soon as the result is known. An empty `And` is `true` and an empty `Or` is `false`.

```ts
import { And, Or, Authorize, Controller, Delete, evaluateRule, createApp, type Rule } from '@elyest/core';

@Controller('/posts')
export class PostController {
  @Delete('/:id')
  @Authorize(And('posts:write', Or('posts:delete', 'admin')))
  remove() {
    return { removed: true };
  }
}

const app = await createApp({
  controllers: [PostController],
  authenticate: ({ request }) => ({ permissions: request.headers.get('x-perms')?.split(',') ?? [] }),
  authorizer: (user, requirement) => evaluateRule(requirement as Rule, (leaf) => user.permissions.includes(leaf)),
});
```

The `requirement` argument is typed `unknown`, so cast it to `Rule` when you pass it to `evaluateRule`.

## Options

These are `createApp` options (see [Configuration Reference](Configuration-Reference)).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `authenticate` | `(context: any) => unknown \| Promise<unknown>` | none | Resolves the principal. `null` or `undefined` means anonymous. A module can provide `AUTHENTICATOR` instead. |
| `authorizer` | `(user: any, requirement: unknown, context: ExecutionContext) => boolean \| Promise<boolean>` | none | Judges `@Authorize(requirement)`. Required if any route uses `@Authorize`, unless a module provides `AUTHORIZER`. |

## Errors and boot checks

`createApp` rejects with a `BootError` when:

- A route has no access declaration, on the method or on the class. The message says `declares no access control. Add @Public(), @Authenticated() or @Authorize(...)`.
- A method, or a class, carries more than one access declaration. The message says `declares more than one access rule on the method` (or `class`) and lists them. Keep exactly one. Two `@Authorize` on one method count too; combine them with `And`.
- A route uses `@Authorize` and there is neither an `authorizer` option nor an `AUTHORIZER` provider. The message says `uses @Authorize but createApp() has no authorizer (option or AUTHORIZER provider).`
- `createApp` has an `authenticate` option and a module provides `AUTHENTICATOR`: `createApp() has an authenticate option and a module provides AUTHENTICATOR; keep one.` The same holds for `authorizer` and `AUTHORIZER`.
- The provider of `AUTHENTICATOR` has no `authenticate()` method, or the provider of `AUTHORIZER` has no `authorize()` method: `The provider of InjectionToken(elyest:authorizer) has no authorize() method.`

At request time:

| Cause | Status | Message |
| --- | --- | --- |
| No user on a route that is not public | 401 | `Authentication required` |
| `authorizer` returned `false` | 403 | `Insufficient privileges` |
| `authenticate` or `authorizer` threw an `HttpError` | its status | its message |

The answer shapes are in [Error Handling](Error-Handling). The place of these steps in a request is in [Request Pipeline](Request-Pipeline). For the checks that come after (guards), see [Guards and Interceptors](Guards-and-Interceptors).
