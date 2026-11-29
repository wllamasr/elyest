import { randomBytes } from 'node:crypto';
import { RpcError } from './errors';
import type { SigningKey } from './envelope';
import type { ClientHost, ClientTransport, ServerHost, ServerTransport } from './transport';

/** Options of `memoryTransport`. */
export interface MemoryTransportOptions {
  /** The shared key. Default: a random key made for this pair, so frames are still signed and verified. */
  signingKey?: SigningKey;
  /** The replay window of the envelope codec, in milliseconds. Default 30 000. */
  replayWindowMs?: number;
  /** The most nonces each side remembers within one window; a full cache refuses new messages. Default 10 000. */
  maxNonces?: number;
}

/** A connected pair of in-process transports. */
export interface MemoryTransport {
  /** The server side: pass it to `MicroserviceModule.forRoot`. */
  server(): ServerTransport;
  /** A client side: pass it to `ClientsModule.register`. Every call makes a new client of the same server. */
  client(): ClientTransport;
}

/**
 * Connects a server and its clients inside one process, for tests and for apps that run several services in one process.
 * Messages are still serialized, signed and verified, so tests exercise the real envelope path.
 */
export function memoryTransport(options: MemoryTransportOptions = {}): MemoryTransport {
  const signingKey: SigningKey = options.signingKey ?? randomBytes(32);
  const replayWindowMs = options.replayWindowMs;
  const maxNonces = options.maxNonces;
  const clients = new Set<ClientHost>();
  let serverHost: ServerHost | undefined;
  let accepting = false;

  const server: ServerTransport = {
    name: 'memory',
    signingKey,
    replayWindowMs,
    maxNonces,
    async listen(host) {
      serverHost = host;
      accepting = true;
    },
    async stop() {
      accepting = false;
    },
    async close() {
      accepting = false;
      serverHost = undefined;
      for (const host of [...clients]) host.onDisconnect();
    },
  };

  return {
    server: () => server,
    client() {
      let host: ClientHost | undefined;
      let closed = false;
      const transport: ClientTransport = {
        name: 'memory',
        signingKey,
        replayWindowMs,
        maxNonces,
        start(clientHost) {
          host = clientHost;
          clients.add(clientHost);
        },
        async send(frame, meta) {
          if (closed) throw new RpcError('The client is closed', { code: 'CLOSED' });
          const target = serverHost;
          if (!target || !accepting) throw new RpcError('The service is not running', { code: 'DISCONNECTED' });
          // Delivery is asynchronous, as on a real network
          await Promise.resolve();
          if (meta.kind === 'event') {
            target.onFrame(frame);
          } else {
            target.onFrame(frame, async (response) => {
              await Promise.resolve();
              if (!closed) host?.onFrame(response);
            });
          }
        },
        async close() {
          closed = true;
          if (host) clients.delete(host);
        },
      };
      return transport;
    },
  };
}
