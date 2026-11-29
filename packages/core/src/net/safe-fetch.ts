import { lookup } from 'node:dns/promises';
import { connect as connectTcp, type Socket } from 'node:net';
import { checkServerIdentity, connect as connectTls, type TLSSocket } from 'node:tls';
import { addressBlockReason, addressFamily, isLoopbackAddress } from './ip-policy';

/**
 * The SSRF-safe fetch: the ONLY way to call a URL a user supplied. https only, no credentials, every resolved
 * address must be public, the socket opens to the validated address (no DNS rebinding) while TLS checks the name,
 * redirects are never followed, and time and size are capped.
 */

export type SafeFetchErrorCode =
  | 'URL_INVALID'
  | 'URL_SCHEME_NOT_ALLOWED'
  | 'URL_CREDENTIALS'
  | 'URL_PORT_NOT_ALLOWED'
  | 'HOST_NOT_ALLOWED'
  | 'ADDRESS_NOT_ALLOWED'
  | 'HEADER_NOT_ALLOWED'
  | 'DNS_FAILED'
  | 'CONNECT_FAILED'
  | 'TLS_FAILED'
  | 'TIMEOUT'
  | 'BAD_RESPONSE';

export class SafeFetchError extends Error {
  constructor(public readonly code: SafeFetchErrorCode, message: string, public readonly reason?: string) {
    super(message);
    this.name = 'SafeFetchError';
  }
}

export const SAFE_FETCH_DEFAULT_TIMEOUT_MS = 10_000;
export const SAFE_FETCH_MAX_TIMEOUT_MS = 30_000;
export const SAFE_FETCH_DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
export const SAFE_FETCH_MAX_RESPONSE_BYTES = 1024 * 1024;
export const SAFE_URL_MAX_LENGTH = 2048;
const MAX_HEADER_BYTES = 16 * 1024;

/** Suffixes of names that only mean something inside a network. */
const INTERNAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp', '.localdomain'];

/** Ports of services nobody exposes a webhook on, and that an SSRF most wants to reach. */
const DENIED_PORTS = new Set([2375, 2376, 2379, 2380, 3306, 5432, 5984, 6379, 6380, 8500, 9200, 9300, 11211, 27017]);

export interface SafeUrlPolicy {
  /** Plain http and loopback (local development and tests). Honoured as given: the caller decides whether this is allowed in production. */
  allowInsecureLocal?: boolean;
}

const insecureLocal = (policy: SafeUrlPolicy): boolean =>
  policy.allowInsecureLocal === true;

const fail = (code: SafeFetchErrorCode, message: string, reason?: string): never => {
  throw new SafeFetchError(code, message, reason);
};

/** The host of a parsed URL without IPv6 brackets. */
const bareHost = (url: URL): string => url.hostname.replace(/^\[(.*)\]$/, '$1');

/** Parses and judges a URL a user wants called; throws `SafeFetchError`, returns the normalised URL. No DNS here. */
export function checkSafeUrl(raw: string, policy: SafeUrlPolicy = {}): URL {
  if (typeof raw !== 'string' || !raw.length || raw.length > SAFE_URL_MAX_LENGTH) fail('URL_INVALID', 'The URL is empty or too long');
  // Before parsing: the parser would trim or rewrite these
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f-\u009f\\]/.test(raw)) fail('URL_INVALID', 'The URL contains whitespace, a control character or a backslash');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('URL_INVALID', 'The URL cannot be parsed');
  }
  const local = insecureLocal(policy);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) fail('URL_SCHEME_NOT_ALLOWED', `The scheme ${url.protocol} is not allowed; use https`);
  // The raw authority, not the parsed one: `https://:@host` parses to empty credentials and drops them
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1] ?? '';
  if (authority.includes('@') || url.username || url.password) fail('URL_CREDENTIALS', 'Credentials in the URL are not allowed; send them in a header');
  const host = bareHost(url);
  if (!host) fail('URL_INVALID', 'The URL has no host');

  if (addressFamily(host)) {
    const reason = addressBlockReason(host);
    if (reason && !(local && isLoopbackAddress(host))) fail('ADDRESS_NOT_ALLOWED', `The address ${host} is not public`, reason);
  } else {
    const name = host.toLowerCase().replace(/\.$/, '');
    const internal = name === 'localhost' || INTERNAL_SUFFIXES.some((suffix) => name.endsWith(suffix)) || !name.includes('.');
    const localName = name === 'localhost' || name.endsWith('.localhost');
    if (internal && !(local && localName)) fail('HOST_NOT_ALLOWED', `The host ${name} is an internal name`);
  }

  if (url.port) {
    const port = Number(url.port);
    const allowed = local || port === 443 || (port >= 1024 && port <= 65535 && !DENIED_PORTS.has(port));
    if (!allowed) fail('URL_PORT_NOT_ALLOWED', `The port ${url.port} is not allowed`);
  }
  return url;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** `getaddrinfo`, every answer, in the order the system gives them. */
export const systemResolver: Resolver = async (hostname) => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

export interface ResolveOptions extends SafeUrlPolicy {
  resolver?: Resolver;
}

/** The one address the connection opens to: the URL's literal, or the first answer when EVERY answer is public. */
export async function resolvePinnedAddress(url: URL, options: ResolveOptions = {}): Promise<ResolvedAddress> {
  const host = bareHost(url);
  const local = insecureLocal(options);
  const judge = (address: string) => {
    const reason = addressBlockReason(address);
    if (reason && !(local && isLoopbackAddress(address))) fail('ADDRESS_NOT_ALLOWED', `${url.hostname} resolves to an address that is not public`, reason);
  };
  const literal = addressFamily(host);
  if (literal) {
    judge(host);
    return { address: host, family: literal };
  }
  let answers: ResolvedAddress[];
  try {
    answers = await (options.resolver ?? systemResolver)(host);
  } catch (error) {
    return fail('DNS_FAILED', `${host} could not be resolved`, (error as { code?: string })?.code);
  }
  if (!answers?.length) fail('DNS_FAILED', `${host} has no address`);
  for (const answer of answers) judge(answer.address);
  return answers[0]!;
}

export interface PinnedRequest {
  url: URL;
  /** The validated address the socket opens; the URL's name is only SNI and Host. */
  address: string;
  family: 4 | 6;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  timeoutMs: number;
  maxResponseBytes: number;
  /** Extra trusted authorities (tests with a local server); the system trust store otherwise. */
  tls?: { ca?: string | Buffer | Array<string | Buffer> };
}

export interface SafeFetchResponse {
  status: number;
  /** Lower-case names; repeated headers joined with `, `. */
  headers: Record<string, string>;
  body: Uint8Array;
  /** The body went over the cap and was cut. */
  truncated: boolean;
  /** The address the socket was opened to. */
  address: string;
  durationMs: number;
}

export type Transport = (request: PinnedRequest) => Promise<SafeFetchResponse>;

const TLS_ERROR = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|HOSTNAME_MISMATCH|ERR_OSSL)/;

const indexOfCrlfCrlf = (buffer: Buffer): number => buffer.indexOf('\r\n\r\n');

/** A chunked body decoded from what was read; an incomplete tail is ignored. */
function dechunk(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(raw.subarray(offset, lineEnd).toString('latin1').split(';')[0]!.trim(), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    out.push(raw.subarray(start, Math.min(start + size, raw.length)));
    offset = start + size + 2;
  }
  return Buffer.concat(out);
}

/** Sends one HTTP/1.1 request to `request.address` (never resolving) and reads the answer under the deadline and cap. */
export const pinnedTransport: Transport = (request) => new Promise<SafeFetchResponse>((resolve, reject) => {
  const started = Date.now();
  const { url } = request;
  const secure = url.protocol === 'https:';
  const port = Number(url.port || (secure ? 443 : 80));
  const host = bareHost(url);
  const hostIsAddress = addressFamily(host) !== 0;
  let settled = false;
  let socket: Socket | TLSSocket;

  const finish = (error: SafeFetchError | null, response?: SafeFetchResponse) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket?.destroy();
    if (error) reject(error);
    else resolve(response!);
  };
  const timer = setTimeout(() => finish(new SafeFetchError('TIMEOUT', `No answer from ${url.host} within ${request.timeoutMs} ms`)), request.timeoutMs);

  let head: { status: number; headers: Record<string, string> } | null = null;
  let buffer = Buffer.alloc(0);
  let bodyBytes = 0;
  const chunks: Buffer[] = [];

  const respond = (truncated: boolean) => {
    const raw = Buffer.concat(chunks);
    const chunked = head!.headers['transfer-encoding']?.toLowerCase().includes('chunked');
    const body = chunked ? dechunk(raw) : raw;
    finish(null, {
      status: head!.status,
      headers: head!.headers,
      body: new Uint8Array(body.subarray(0, request.maxResponseBytes)),
      truncated,
      address: request.address,
      durationMs: Date.now() - started,
    });
  };

  const complete = (): boolean => {
    if (!head) return false;
    if (request.method === 'HEAD' || head.status === 204 || head.status === 304 || (head.status >= 100 && head.status < 200)) return true;
    const length = head.headers['content-length'];
    if (length !== undefined && /^\d+$/.test(length)) return bodyBytes >= Number(length);
    if (head.headers['transfer-encoding']?.toLowerCase().includes('chunked')) {
      return Buffer.concat(chunks).subarray(-5).toString('latin1') === '0\r\n\r\n';
    }
    return false;
  };

  const onData = (data: Buffer) => {
    if (settled) return;
    if (!head) {
      buffer = Buffer.concat([buffer, data]);
      const end = indexOfCrlfCrlf(buffer);
      if (end < 0) {
        if (buffer.length > MAX_HEADER_BYTES) finish(new SafeFetchError('BAD_RESPONSE', 'The response headers are too large'));
        return;
      }
      const lines = buffer.subarray(0, end).toString('latin1').split('\r\n');
      const status = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(lines[0] ?? '');
      if (!status) {
        finish(new SafeFetchError('BAD_RESPONSE', 'The answer is not HTTP/1.1'));
        return;
      }
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
      }
      head = { status: Number(status[1]), headers };
      data = buffer.subarray(end + 4);
      buffer = Buffer.alloc(0);
    }
    if (data.length) {
      const room = request.maxResponseBytes - bodyBytes;
      if (data.length > room) {
        if (room > 0) chunks.push(data.subarray(0, room));
        bodyBytes += Math.max(room, 0);
        respond(true);
        return;
      }
      chunks.push(data);
      bodyBytes += data.length;
    }
    if (complete()) respond(false);
  };

  const onEnd = () => {
    if (settled) return;
    if (!head) finish(new SafeFetchError('BAD_RESPONSE', 'The connection closed before an answer'));
    else respond(false);
  };

  const onError = (error: Error & { code?: string }) => {
    const code = error.code ?? '';
    finish(TLS_ERROR.test(code) || /certificate|altname|ssl|tls/i.test(error.message)
      ? new SafeFetchError('TLS_FAILED', `TLS with ${host} failed`, code)
      : new SafeFetchError('CONNECT_FAILED', `Could not connect to ${url.host}`, code));
  };

  const send = () => {
    const path = `${url.pathname || '/'}${url.search}`;
    const lines = [`${request.method} ${path} HTTP/1.1`, `Host: ${url.host}`];
    for (const [name, value] of Object.entries(request.headers)) lines.push(`${name}: ${value}`);
    const body = request.body ?? new Uint8Array();
    if (body.byteLength || !['GET', 'HEAD'].includes(request.method)) lines.push(`Content-Length: ${body.byteLength}`);
    lines.push('Connection: close');
    socket.write(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), Buffer.from(body)]));
  };

  try {
    if (secure) {
      socket = connectTls({
        host: request.address,
        port,
        // SNI is a name, never an address (RFC 6066)
        servername: hostIsAddress ? undefined : host,
        ALPNProtocols: ['http/1.1'],
        minVersion: 'TLSv1.2' as const,
        rejectUnauthorized: true,
        ca: request.tls?.ca,
        // Against the URL's name, whatever address the socket opened
        checkServerIdentity: (_ignored, cert) => checkServerIdentity(host, cert),
      });
      socket.once('secureConnect', send);
    } else {
      socket = connectTcp({ host: request.address, port, family: request.family });
      socket.once('connect', send);
    }
  } catch (error) {
    onError(error as Error);
    return;
  }
  socket.on('data', onData);
  socket.once('end', onEnd);
  socket.once('close', onEnd);
  socket.once('error', onError);
});

export interface SafeFetchOptions extends SafeUrlPolicy {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Default 10 s, at most 30 s; covers the lookup, the handshake and the answer. */
  timeoutMs?: number;
  /** Default 256 KiB, at most 1 MiB. */
  maxResponseBytes?: number;
  /** Tests: a fake DNS. */
  resolver?: Resolver;
  /** Tests: a fake connection. */
  transport?: Transport;
}

/** Headers the transport writes itself, or that would change how the message is framed. */
const RESERVED_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'keep-alive', 'expect', 'proxy-connection', 'proxy-authorization']);

function checkHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) fail('HEADER_NOT_ALLOWED', `The header name "${name}" is not a token`);
    if (RESERVED_HEADERS.has(name.toLowerCase())) fail('HEADER_NOT_ALLOWED', `The header ${name} is set by the transport`);
    // The request is written as latin-1 (low byte only), so allow visible ASCII to block CR/LF header injection
    if (typeof value !== 'string' || !/^[\t\x20-\x7e]*$/.test(value)) fail('HEADER_NOT_ALLOWED', `The header ${name} has a character outside visible ASCII`);
    out[name] = value;
  }
  return out;
}

const clamp = (value: number | undefined, fallback: number, max: number) =>
  Math.max(1, Math.min(max, Number.isFinite(value) ? Math.floor(value!) : fallback));

/** Calls a URL a user supplied; throws `SafeFetchError` on refusal or failure, any HTTP status (3xx included) is an answer. */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
  const url = checkSafeUrl(rawUrl, options);
  const headers = checkHeaders(options.headers ?? {});
  const timeoutMs = clamp(options.timeoutMs, SAFE_FETCH_DEFAULT_TIMEOUT_MS, SAFE_FETCH_MAX_TIMEOUT_MS);
  const maxResponseBytes = clamp(options.maxResponseBytes, SAFE_FETCH_DEFAULT_MAX_RESPONSE_BYTES, SAFE_FETCH_MAX_RESPONSE_BYTES);
  const started = Date.now();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SafeFetchError('TIMEOUT', `${url.host} did not resolve within ${timeoutMs} ms`)), timeoutMs);
  });
  let pinned: ResolvedAddress;
  try {
    pinned = await Promise.race([resolvePinnedAddress(url, options), deadline]);
  } finally {
    clearTimeout(timer);
  }

  const body = typeof options.body === 'string' ? new TextEncoder().encode(options.body) : options.body;
  return (options.transport ?? pinnedTransport)({
    url,
    address: pinned.address,
    family: pinned.family,
    method: options.method ?? 'GET',
    headers,
    body,
    timeoutMs: Math.max(1, timeoutMs - (Date.now() - started)),
    maxResponseBytes,
  });
}
