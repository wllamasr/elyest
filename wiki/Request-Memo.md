# Request Memo

A request memo keeps the answer of an expensive lookup for the length of one request. If three services in the same request ask "is this user a member of this team?", the database is asked once. The memo is gone when the request ends, so nothing is shared between requests.

```ts
import { memoizeForRequest } from '@elyest/core';

export class Memberships {
  constructor(private readonly db: Database) {}

  isMember(userId: string, teamId: string): Promise<boolean> {
    return memoizeForRequest(`member:${userId}:${teamId}`, () => this.db.isMember(userId, teamId));
  }
}
```

## `memoizeForRequest(key, compute)`

Returns `Promise<T>`. The first call for a `key` runs `compute()` and stores the promise. Later calls with the same key in the same request get that same promise, even when they start while the first is still running.

- A `compute` that rejects is not kept. The next call runs it again.
- Outside a request (no memo is active) it just calls `compute()` every time.
- Two requests never share an entry, even when they run at the same time.

**Keys must name every input of the computation**: the user, the resource, the mode. If two different questions use the same key, the second one gets the first one's answer.

## `runWithRequestMemo(fn)`

Runs `fn` with a fresh memo and returns its result. You rarely call it: `createApp` wraps each route handler for you. It is useful in jobs and tests, where there is no HTTP request:

```ts
import { memoizeForRequest, runWithRequestMemo } from '@elyest/core';

await runWithRequestMemo(async () => {
  await memoizeForRequest('k', async () => 1);
  await memoizeForRequest('k', async () => 2); // 1, from the memo
});
```

## Where the memo is active

`createApp` starts the memo after authentication, the access check and the guards, and keeps it open through parameter resolution, interceptors, the handler and serialisation. So code in a handler, a provider it calls, or an interceptor can use `memoizeForRequest`. Code in `authenticate`, `authorizer` and guards runs before the memo exists and computes every time (see [Request Pipeline](Request-Pipeline) and [Guards and Interceptors](Guards-and-Interceptors)).

The memo follows async calls (it uses `AsyncLocalStorage`), so it works across `await` and in nested services without passing anything along.

## Errors and boot checks

The memo adds no boot checks and no HTTP errors. A failing `compute` rejects exactly as it would without the memo, and the failure is forgotten.
