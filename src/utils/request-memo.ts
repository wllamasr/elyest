import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * A per-request memo (`AsyncLocalStorage`) for answers that cannot change while one request runs. Outside a request there is no memo.
 * KEYS MUST NAME EVERY INPUT of the computation (user, resource, mode...). A rejected computation is not kept.
 */
const storage = new AsyncLocalStorage<Map<string, unknown>>();

/** Runs `fn` (a route handler) with a fresh memo. */
export function runWithRequestMemo<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run(new Map(), fn);
}

/** The memoized answer for `key` in this request, computing it once; without a request, just computes. */
export function memoizeForRequest<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const memo = storage.getStore();
  if (!memo) return compute();
  const known = memo.get(key);
  if (known) return known as Promise<T>;
  const pending = compute();
  memo.set(key, pending);
  pending.catch(() => {
    if (memo.get(key) === pending) memo.delete(key);
  });
  return pending;
}
