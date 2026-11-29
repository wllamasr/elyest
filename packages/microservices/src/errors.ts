/** Options of `RpcError`. */
export interface RpcErrorOptions {
  /** A short machine-readable code. Default `'RPC_ERROR'`. */
  code?: string;
  /** JSON-safe extra information that is sent to the caller along with the message. */
  details?: unknown;
}

/**
 * The only error that crosses the wire with its message, code and details: throw it from a handler to answer a request with a
 * deliberate error. Any other error becomes `{ code: 'INTERNAL', message: 'Internal error' }`. Clients reject `send()` with it.
 */
export class RpcError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, options: RpcErrorOptions = {}) {
    super(message);
    this.name = 'RpcError';
    this.code = typeof options.code === 'string' && options.code !== '' ? options.code : 'RPC_ERROR';
    if (options.details !== undefined) this.details = options.details;
  }
}

/** The codes the framework itself uses: `VALIDATION_FAILED`, `INTERNAL`, `NOT_FOUND`, `BUSY`, `UNAVAILABLE`, `TIMEOUT`, `DISCONNECTED`, `CLOSED`. */
export type RpcErrorCode = 'VALIDATION_FAILED' | 'INTERNAL' | 'NOT_FOUND' | 'BUSY' | 'UNAVAILABLE' | 'TIMEOUT' | 'DISCONNECTED' | 'CLOSED' | (string & {});
