import { BootError } from '@elyest/core';
import type { SigningKey } from './envelope';
import { RpcError } from './errors';
import { FrameError, FrameReader, FrameWriter } from './frames';
import { isLoopback, safeLog, type ClientHost, type ClientTransport, type ServerHost, type ServerTransport } from './transport';

/** Options of `tcpServer`. */
export interface TcpServerOptions {
  /** The address to listen on. Default `'127.0.0.1'` (this machine only). */
  host?: string;
  /** The port to listen on; `0` picks a free one (read it from `port` once listening). */
  port: number;
  /** The shared signing key of the services. Required. */
  signingKey: SigningKey;
  /** The largest frame accepted, in bytes. A larger declared length closes the connection before any of the body is read. Default 1 MiB. */
  maxFrameBytes?: number;
  /** TLS options (`key`, `cert`, `ca`, `requestCert`...). Without them the traffic is signed but not encrypted. */
  tls?: Bun.TLSOptions;
  /** The replay window in milliseconds. Default 30 000. */
  replayWindowMs?: number;
  /** The most nonces remembered within one window; a full cache refuses new messages. Default 10 000. */
  maxNonces?: number;
  /** The most simultaneous connections; further ones are closed at once. Default 256. */
  maxConnections?: number;
  /** A connection that has not sent one valid signed frame within this time is terminated. Default 10 000 ms. */
  handshakeTimeoutMs?: number;
  /**
   * A connection that neither sent nor received anything for this long is terminated; clients reconnect on their next message.
   * A request that runs longer than this on an otherwise silent connection loses it, so raise it for slow handlers. Default 300 000 ms.
   */
  idleTimeoutMs?: number;
}

/** What `tcpServer` returns: a `ServerTransport` that tells where it listens. */
export interface TcpServerTransport extends ServerTransport {
  /** The bound port, or `undefined` while not listening. */
  readonly port: number | undefined;
  /** The bound host and port, or `undefined` while not listening. */
  address(): { host: string; port: number } | undefined;
}

/** Options of `tcpClient`. */
export interface TcpClientOptions {
  /** The host of the service. Default `'127.0.0.1'`. */
  host?: string;
  port: number;
  /** The shared signing key of the services. Required. */
  signingKey: SigningKey;
  /** TLS: `true` for the system trust store, or options (`ca`, `serverName`...). The certificate is verified. */
  tls?: boolean | Bun.TLSOptions;
  /** The largest frame accepted from the server, in bytes. Default 1 MiB. */
  maxFrameBytes?: number;
  /** How long a connection attempt may take. Default 5000 ms. */
  connectTimeoutMs?: number;
  /** The first wait before reconnecting after a lost connection; it doubles on each failure. Default 100 ms. */
  reconnectDelayMs?: number;
  /** The longest wait between reconnection attempts. Default 5000 ms. */
  maxReconnectDelayMs?: number;
  /** The replay window in milliseconds. Default 30 000. */
  replayWindowMs?: number;
  /** The most nonces remembered within one window; a full cache refuses new messages. Default 10 000. */
  maxNonces?: number;
}

const MIB = 1024 * 1024;

function checkInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

interface Connection {
  reader: FrameReader;
  writer: FrameWriter;
  open: boolean;
  /** When the connection opened and when it last moved bytes, in ms. */
  openedAt: number;
  lastActivity: number;
  /** Whether a valid signed frame arrived. */
  verified: boolean;
}

/**
 * Receives messages over TCP. Frames are length-prefixed. It listens on loopback unless you pass another `host`; listening on
 * another address without `tls` works but logs a warning at boot.
 */
export function tcpServer(options: TcpServerOptions): TcpServerTransport {
  if (options === null || typeof options !== 'object') throw new TypeError('tcpServer needs an options object');
  const host = options.host ?? '127.0.0.1';
  if (typeof host !== 'string' || host === '') throw new TypeError('tcpServer option "host" must be a non-empty string');
  const port = checkInt(options.port, 'tcpServer option "port"', 0, 65535);
  const maxFrameBytes = checkInt(options.maxFrameBytes ?? MIB, 'tcpServer option "maxFrameBytes"', 1, 2 ** 31 - 1);
  const maxConnections = checkInt(options.maxConnections ?? 256, 'tcpServer option "maxConnections"', 1, 1_000_000);

  let listener: Bun.TCPSocketListener<Connection> | undefined;
  const connections = new Set<Bun.Socket<Connection>>();
  const handshakeTimeout = checkInt(options.handshakeTimeoutMs ?? 10_000, 'tcpServer option "handshakeTimeoutMs"', 1, 3_600_000);
  const idleTimeout = checkInt(options.idleTimeoutMs ?? 300_000, 'tcpServer option "idleTimeoutMs"', 1, 86_400_000);
  let sweeper: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const transport: TcpServerTransport = {
    name: 'tcp',
    signingKey: options.signingKey,
    replayWindowMs: options.replayWindowMs,
    maxNonces: options.maxNonces,
    get port() {
      return listener?.port;
    },
    address() {
      return listener ? { host, port: listener.port } : undefined;
    },
    async listen(serverHost: ServerHost) {
      if (listener) throw new BootError('tcpServer is already listening');
      if (!isLoopback(host) && !options.tls) {
        safeLog(
          serverHost.logger,
          'warn',
          `tcpServer listens on ${host} without TLS: messages are signed but not encrypted, so anyone on the network can read them. Use "tls" or a private network.`,
        );
      }
      try {
        listener = Bun.listen<Connection>({
          hostname: host,
          port,
          tls: options.tls,
          socket: {
            open(socket) {
              if (connections.size >= maxConnections) {
                socket.terminate();
                return;
              }
              const now = Date.now();
              socket.data = {
                reader: new FrameReader(maxFrameBytes),
                writer: new FrameWriter(socket, maxFrameBytes * 4, () => socket.terminate()),
                open: true,
                openedAt: now,
                lastActivity: now,
                verified: false,
              };
              connections.add(socket);
            },
            data(socket, chunk) {
              const connection = socket.data;
              if (!connection?.open) return;
              connection.lastActivity = Date.now();
              let frames: Buffer[];
              try {
                frames = connection.reader.push(chunk);
              } catch (error) {
                if (!(error instanceof FrameError)) throw error;
                safeLog(serverHost.logger, 'warn', `Closed a TCP connection: ${error.message}`);
                connection.open = false;
                socket.terminate();
                return;
              }
              for (const frame of frames) {
                // A frame that fails verification is dropped: no answer, and the connection stays open
                const verdict = serverHost.onFrame(frame.toString('utf8'), async (response) => {
                  if (!connection.open) return;
                  connection.lastActivity = Date.now();
                  await connection.writer.send(response);
                });
                if (verdict === 'accepted') connection.verified = true;
              }
            },
            drain(socket) {
              socket.data?.writer.drain();
            },
            close(socket) {
              const connection = socket.data;
              if (connection) {
                connection.open = false;
                connection.writer.fail();
              }
              connections.delete(socket);
            },
            error(_socket, error) {
              safeLog(serverHost.logger, 'warn', `A TCP connection failed: ${error.message}`);
            },
          },
        });
        // Terminate connections that never prove themselves or go silent: they would hold a slot forever
        sweeper = setInterval(
          () => {
            const now = Date.now();
            for (const socket of connections) {
              const connection = socket.data;
              if (!connection) continue;
              const silent = !connection.verified && now - connection.openedAt > handshakeTimeout;
              const idle = now - connection.lastActivity > idleTimeout;
              if (silent || idle) {
                connection.open = false;
                safeLog(serverHost.logger, 'warn', `Closed a TCP connection: ${silent ? 'no valid message' : 'idle'}`);
                socket.terminate();
              }
            }
          },
          Math.max(5, Math.min(1000, Math.floor(Math.min(handshakeTimeout, idleTimeout) / 4))),
        );
        sweeper.unref?.();
      } catch (error) {
        listener = undefined;
        throw new BootError(`tcpServer could not listen on ${host}:${port}: ${(error as Error).message}`);
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      // Stop accepting connections; open ones stay so that running requests can still be answered
      listener?.stop(false);
    },
    async close() {
      await transport.stop();
      if (sweeper) clearInterval(sweeper);
      sweeper = undefined;
      for (const socket of connections) {
        if (socket.data) socket.data.open = false;
        socket.end();
      }
      connections.clear();
      listener?.stop(true);
    },
  };
  return transport;
}

/**
 * Sends messages over TCP. The connection opens on the first message and is reopened after a loss, waiting longer after each failed
 * attempt (up to `maxReconnectDelayMs`). Requests waiting when the connection drops are rejected with `DISCONNECTED`.
 */
export function tcpClient(options: TcpClientOptions): ClientTransport {
  if (options === null || typeof options !== 'object') throw new TypeError('tcpClient needs an options object');
  const host = options.host ?? '127.0.0.1';
  if (typeof host !== 'string' || host === '') throw new TypeError('tcpClient option "host" must be a non-empty string');
  const port = checkInt(options.port, 'tcpClient option "port"', 1, 65535);
  const maxFrameBytes = checkInt(options.maxFrameBytes ?? MIB, 'tcpClient option "maxFrameBytes"', 1, 2 ** 31 - 1);
  const connectTimeout = checkInt(options.connectTimeoutMs ?? 5000, 'tcpClient option "connectTimeoutMs"', 1, 3_600_000);
  const baseDelay = checkInt(options.reconnectDelayMs ?? 100, 'tcpClient option "reconnectDelayMs"', 1, 3_600_000);
  const maxDelay = checkInt(options.maxReconnectDelayMs ?? 5000, 'tcpClient option "maxReconnectDelayMs"', baseDelay, 3_600_000);

  let clientHost: ClientHost | undefined;
  let socket: Bun.Socket<Connection> | undefined;
  let connecting: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = baseDelay;
  let closed = false;
  let everConnected = false;

  const disconnected = () => new RpcError('Could not reach the service', { code: 'DISCONNECTED' });

  const scheduleReconnect = () => {
    if (closed || !everConnected || timer) return;
    const wait = delay;
    delay = Math.min(delay * 2, maxDelay);
    timer = setTimeout(() => {
      timer = undefined;
      ensureConnected().catch(() => {});
    }, wait);
    timer.unref?.();
  };

  /** The socket of an attempt that has not opened yet (a TLS handshake that never completes, a silent peer). It must be terminated, or it keeps the process alive. */
  let dialing: Bun.Socket<Connection> | undefined;
  /** Gives up the attempt in flight (clears its timer and rejects it); `close()` uses it so a pending TLS dial cannot keep the process alive. */
  let cancelDial: (() => void) | undefined;

  const connectOnce = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(attempt);
        dialing?.terminate();
        dialing = undefined;
        reject(disconnected());
      };
      const attempt = setTimeout(fail, connectTimeout);
      cancelDial = fail;
      Bun.connect<Connection>({
        hostname: host,
        port,
        tls: options.tls,
        socket: {
          open(opened) {
            if (settled || closed) {
              opened.end();
              return;
            }
            settled = true;
            clearTimeout(attempt);
            dialing = undefined;
            opened.data = { reader: new FrameReader(maxFrameBytes), writer: new FrameWriter(opened, maxFrameBytes * 4, () => opened.terminate()), open: true, openedAt: 0, lastActivity: 0, verified: true };
            socket = opened;
            everConnected = true;
            delay = baseDelay;
            resolve();
          },
          data(current, chunk) {
            const connection = current.data;
            if (!connection?.open) return;
            let frames: Buffer[];
            try {
              frames = connection.reader.push(chunk);
            } catch (error) {
              if (!(error instanceof FrameError)) throw error;
              if (clientHost) safeLog(clientHost.logger, 'warn', `Closed a TCP connection: ${error.message}`);
              current.terminate();
              return;
            }
            for (const frame of frames) clientHost?.onFrame(frame.toString('utf8'));
          },
          drain(current) {
            current.data?.writer.drain();
          },
          close(current) {
            if (current.data) {
              current.data.open = false;
              current.data.writer.fail();
            }
            if (current !== socket) return;
            socket = undefined;
            clientHost?.onDisconnect();
            scheduleReconnect();
          },
          error() {
            // `close` follows and does the work
          },
          connectError() {
            fail();
          },
        },
      }).then(
        (pending) => {
          if (settled && pending !== socket) pending.terminate(); // the attempt was given up before Bun handed the socket over
          else if (!settled) dialing = pending;
        },
        fail,
      );
    });

  const ensureConnected = (): Promise<void> => {
    if (socket) return Promise.resolve();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    connecting ??= connectOnce()
      .catch((error: unknown) => {
        scheduleReconnect();
        throw error;
      })
      .finally(() => {
        connecting = undefined;
      });
    return connecting;
  };

  return {
    name: 'tcp',
    signingKey: options.signingKey,
    replayWindowMs: options.replayWindowMs,
    maxNonces: options.maxNonces,
    start(host) {
      clientHost = host;
    },
    async send(frame) {
      if (closed) throw new RpcError('The client is closed', { code: 'CLOSED' });
      await ensureConnected();
      const current = socket;
      if (!current?.data?.open) throw disconnected();
      try {
        await current.data.writer.send(frame);
      } catch {
        throw disconnected();
      }
      // The writer also settles when the connection is lost before the bytes were taken
      if (!current.data.open) throw disconnected();
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      cancelDial?.();
      cancelDial = undefined;
      dialing?.terminate();
      dialing = undefined;
      const current = socket;
      socket = undefined;
      if (current) {
        if (current.data) current.data.open = false;
        current.end();
      }
    },
  };
}
