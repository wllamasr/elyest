import { UnauthorizedError } from '@elyest/core/errors';

/**
 * One way of finding the principal of a request. `authenticate` returns `undefined` or `null` when the credential it
 * handles is absent (the next strategy is tried), returns the principal when the credential is valid, and throws an
 * `UnauthorizedError` when a credential is present but invalid (no other strategy is tried).
 */
export interface AuthStrategy {
  /** A short name for logs and error reports, e.g. `'jwt'`. */
  name: string;
  /** Resolves the principal from the request context (the Elysia context: `request`, `cookie`, ...). */
  authenticate(context: any): unknown | Promise<unknown>;
}

/** A 401 that tells the client which scheme to use, without echoing anything the client sent. */
export function invalidCredential(scheme: string, message: string): UnauthorizedError {
  return new UnauthorizedError(message, { code: 'invalid_token', headers: { 'WWW-Authenticate': `${scheme} error="invalid_token"` } });
}

/** The value of a request header, or `undefined` when the request carries none. */
export function readHeader(context: any, name: string): string | undefined {
  const value = context?.request?.headers?.get?.(name);
  return typeof value === 'string' && value !== '' ? value : undefined;
}
