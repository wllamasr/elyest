import { describe, it, expect, afterAll, beforeAll } from 'bun:test';
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from 'node:tls';
import { selfSignedCertificate } from './fixtures/self-signed-cert';
import {
  addressBlockReason,
  checkSafeUrl,
  pinnedTransport,
  resolvePinnedAddress,
  safeFetch,
  SafeFetchError,
  type PinnedRequest,
  type Resolver,
  type SafeFetchResponse,
} from '../src/net';

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof SafeFetchError ? error.code : `not a SafeFetchError: ${String(error)}`;
  }
};

const asyncCodeOf = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof SafeFetchError ? error.code : `not a SafeFetchError: ${String(error)}`;
  }
};

describe('addresses: every range that is not the public internet is refused', () => {
  const blocked: Array<[string, string]> = [
    ['0.0.0.0', 'IPv4 "this network"'],
    ['0.1.2.3', 'IPv4 "this network"'],
    ['10.0.0.1', 'RFC 1918'],
    ['10.255.255.255', 'RFC 1918'],
    ['172.16.0.1', 'RFC 1918'],
    ['172.31.255.254', 'RFC 1918'],
    ['192.168.1.1', 'RFC 1918'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['169.254.169.254', 'cloud metadata (link-local)'],
    ['169.254.0.1', 'link-local'],
    ['100.64.0.1', 'CGNAT'],
    ['100.100.100.200', 'CGNAT (Alibaba metadata)'],
    ['100.127.255.255', 'CGNAT'],
    ['192.0.0.1', 'IETF protocol assignments'],
    ['192.0.2.10', 'documentation'],
    ['198.51.100.7', 'documentation'],
    ['203.0.113.9', 'documentation'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['192.88.99.1', '6to4 relay'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.250', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    ['::', 'IPv6 unspecified'],
    ['::1', 'IPv6 loopback'],
    ['0:0:0:0:0:0:0:1', 'IPv6 loopback, long form'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback, hex'],
    ['::ffff:169.254.169.254', 'IPv4-mapped metadata'],
    ['::ffff:8.8.8.8', 'IPv4-mapped (always refused: the v4 policy applies to v4 sockets)'],
    ['::127.0.0.1', 'IPv4-compatible (deprecated)'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 of the metadata address'],
    ['64:ff9b:1::1', 'local-use NAT64'],
    ['2002:7f00:1::1', '6to4 of loopback'],
    ['2001:0:4136:e378::1', 'Teredo'],
    ['2001:db8::1', 'documentation'],
    ['fc00::1', 'unique local'],
    ['fd00:ec2::254', 'unique local (AWS IPv6 metadata)'],
    ['fe80::1', 'link-local'],
    ['fec0::1', 'site-local (deprecated)'],
    ['ff02::1', 'multicast'],
    ['100::1', 'discard prefix'],
    ['fe80::1%eth0', 'a zone id'],
    ['not-an-ip', 'not an address'],
    ['1.2.3', 'short IPv4'],
    ['01.2.3.4', 'IPv4 with a leading zero (octal to some parsers)'],
    ['256.1.1.1', 'IPv4 out of range'],
    ['1:2:3:4:5:6:7:8:9', 'IPv6 too long'],
    ['1::2::3', 'IPv6 with two ::'],
  ];

  it.each(blocked)('%s is refused (%s)', (ip) => {
    expect(addressBlockReason(ip)).not.toBeNull();
  });

  const allowed = ['8.8.8.8', '1.1.1.1', '93.184.215.14', '104.20.23.154', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '169.253.255.255', '2606:4700::6810:84e5', '2a00:1450:4001:82a::200e'];
  it.each(allowed)('%s is public', (ip) => {
    expect(addressBlockReason(ip)).toBeNull();
  });
});

describe('the URL a user supplies', () => {
  const refused: Array<[string, string, string]> = [
    ['http://hooks.example.com/x', 'URL_SCHEME_NOT_ALLOWED', 'plain http in production'],
    ['ftp://hooks.example.com/x', 'URL_SCHEME_NOT_ALLOWED', 'another scheme'],
    ['file:///etc/passwd', 'URL_SCHEME_NOT_ALLOWED', 'a file'],
    ['gopher://127.0.0.1:6379/_FLUSHALL', 'URL_SCHEME_NOT_ALLOWED', 'gopher to Redis'],
    ['javascript:alert(1)', 'URL_SCHEME_NOT_ALLOWED', 'javascript'],
    ['//hooks.example.com/x', 'URL_INVALID', 'scheme-relative'],
    ['hooks.example.com/x', 'URL_INVALID', 'no scheme'],
    ['', 'URL_INVALID', 'empty'],
    ['https://', 'URL_INVALID', 'no host'],
    ['https://user:pass@hooks.example.com/x', 'URL_CREDENTIALS', 'userinfo'],
    ['https://user@hooks.example.com/x', 'URL_CREDENTIALS', 'a user alone'],
    ['https://hooks.example.com@127.0.0.1/x', 'URL_CREDENTIALS', 'the host a reader sees is the userinfo'],
    ['https://:@hooks.example.com/x', 'URL_CREDENTIALS', 'an empty userinfo'],
    ['https://hooks.example.com\\@127.0.0.1/x', 'URL_INVALID', 'a backslash (read as a slash by browsers)'],
    ['https://hooks.example.com/\tx', 'URL_INVALID', 'a tab'],
    ['https://hooks.example.com/x\r\nHost: evil', 'URL_INVALID', 'CRLF injection'],
    ['https://hooks.exam\u0000ple.com/', 'URL_INVALID', 'a NUL'],
    [' https://hooks.example.com/x', 'URL_INVALID', 'leading space'],
    ['https://127.0.0.1/x', 'ADDRESS_NOT_ALLOWED', 'loopback literal'],
    ['https://2130706433/x', 'ADDRESS_NOT_ALLOWED', 'loopback in decimal'],
    ['https://0x7f000001/x', 'ADDRESS_NOT_ALLOWED', 'loopback in hex'],
    ['https://0x7f.0x0.0x0.0x1/x', 'ADDRESS_NOT_ALLOWED', 'loopback in dotted hex'],
    ['https://0177.0.0.1/x', 'ADDRESS_NOT_ALLOWED', 'loopback in octal'],
    ['https://017700000001/x', 'ADDRESS_NOT_ALLOWED', 'loopback in long octal'],
    ['https://127.1/x', 'ADDRESS_NOT_ALLOWED', 'loopback, short form'],
    ['https://0/x', 'ADDRESS_NOT_ALLOWED', '0 is 0.0.0.0'],
    ['https://169.254.169.254/latest/meta-data/', 'ADDRESS_NOT_ALLOWED', 'cloud metadata'],
    ['https://0xa9fea9fe/latest/meta-data/', 'ADDRESS_NOT_ALLOWED', 'metadata in hex'],
    ['https://2852039166/latest/meta-data/', 'ADDRESS_NOT_ALLOWED', 'metadata in decimal'],
    ['https://10.0.0.5/x', 'ADDRESS_NOT_ALLOWED', 'RFC 1918'],
    ['https://100.64.1.1/x', 'ADDRESS_NOT_ALLOWED', 'CGNAT'],
    ['https://[::1]/x', 'ADDRESS_NOT_ALLOWED', 'IPv6 loopback'],
    ['https://[::ffff:127.0.0.1]/x', 'ADDRESS_NOT_ALLOWED', 'IPv4-mapped loopback'],
    ['https://[::ffff:a9fe:a9fe]/x', 'ADDRESS_NOT_ALLOWED', 'IPv4-mapped metadata'],
    ['https://[fd00:ec2::254]/x', 'ADDRESS_NOT_ALLOWED', 'AWS IPv6 metadata'],
    ['https://[fe80::1]/x', 'ADDRESS_NOT_ALLOWED', 'link-local'],
    ['https://localhost/x', 'HOST_NOT_ALLOWED', 'localhost'],
    ['https://LOCALHOST./x', 'HOST_NOT_ALLOWED', 'localhost, upper case with a trailing dot'],
    ['https://api.localhost/x', 'HOST_NOT_ALLOWED', 'a .localhost name'],
    ['https://metadata.google.internal/x', 'HOST_NOT_ALLOWED', 'GCP metadata name'],
    ['https://db.internal/x', 'HOST_NOT_ALLOWED', '.internal'],
    ['https://printer.local/x', 'HOST_NOT_ALLOWED', 'mDNS'],
    ['https://router.lan/x', 'HOST_NOT_ALLOWED', '.lan'],
    ['https://nas.home.arpa/x', 'HOST_NOT_ALLOWED', '.home.arpa'],
    ['https://redis/x', 'HOST_NOT_ALLOWED', 'a single label (a container or search-domain name)'],
    ['https://hooks.example.com:22/x', 'URL_PORT_NOT_ALLOWED', 'ssh port'],
    ['https://hooks.example.com:6379/x', 'URL_PORT_NOT_ALLOWED', 'Redis port'],
    ['https://hooks.example.com:0/x', 'URL_PORT_NOT_ALLOWED', 'port 0'],
    [`https://${'a'.repeat(2100)}.example.com/x`, 'URL_INVALID', 'too long'],
  ];

  it.each(refused)('%s → %s (%s)', (url, code) => {
    expect(codeOf(() => checkSafeUrl(url))).toBe(code);
  });

  const accepted = [
    'https://hooks.example.com/hook',
    'https://hooks.example.com:443/x?token=abc',
    'https://hooks.example.com:8443/x',
    'https://Hooks.Example.COM/x',
    'https://8.8.8.8/x',
    'https://[2606:4700::6810:84e5]/x',
    'https://xn--bcher-kva.example/x',
  ];
  it.each(accepted)('%s is accepted', (url) => {
    expect(codeOf(() => checkSafeUrl(url))).toBeNull();
  });

  it('keeps the URL as the parser normalised it (lower-case host, numeric hosts in dotted form)', () => {
    expect(checkSafeUrl('https://Hooks.Example.COM/A?b=C').href).toBe('https://hooks.example.com/A?b=C');
  });

  it('allows http and loopback only when allowInsecureLocal is given, and honours it as given', () => {
    const local = { allowInsecureLocal: true };
    expect(codeOf(() => checkSafeUrl('http://localhost:4000/hook', local))).toBeNull();
    expect(codeOf(() => checkSafeUrl('http://127.0.0.1:4000/hook', local))).toBeNull();
    expect(codeOf(() => checkSafeUrl('http://169.254.169.254/latest', local))).toBe('ADDRESS_NOT_ALLOWED');
    expect(codeOf(() => checkSafeUrl('http://10.0.0.5/x', local))).toBe('ADDRESS_NOT_ALLOWED');
    for (const strict of [{}, { allowInsecureLocal: false }]) {
      expect(codeOf(() => checkSafeUrl('http://localhost:4000/hook', strict))).toBe('URL_SCHEME_NOT_ALLOWED');
      expect(codeOf(() => checkSafeUrl('https://localhost:4000/hook', strict))).toBe('HOST_NOT_ALLOWED');
    }
  });
});

describe('resolution: every answer must be public, and the one validated is the one used', () => {
  const resolverOf = (answers: Record<string, string[]>): Resolver => async (hostname) =>
    (answers[hostname] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

  it('pins the first public address', async () => {
    const pinned = await resolvePinnedAddress(checkSafeUrl('https://hooks.example.com/x'), { resolver: resolverOf({ 'hooks.example.com': ['93.184.215.14', '93.184.215.15'] }) });
    expect(pinned).toEqual({ address: '93.184.215.14', family: 4 });
  });

  it('refuses a name that resolves to a private address', async () => {
    expect(await asyncCodeOf(resolvePinnedAddress(checkSafeUrl('https://evil.example.com/x'), { resolver: resolverOf({ 'evil.example.com': ['169.254.169.254'] }) }))).toBe('ADDRESS_NOT_ALLOWED');
  });

  it('refuses a mixed answer (one public, one private) instead of picking the public one', async () => {
    expect(await asyncCodeOf(resolvePinnedAddress(checkSafeUrl('https://mixed.example.com/x'), { resolver: resolverOf({ 'mixed.example.com': ['93.184.215.14', '10.0.0.7'] }) }))).toBe('ADDRESS_NOT_ALLOWED');
    expect(await asyncCodeOf(resolvePinnedAddress(checkSafeUrl('https://mixed6.example.com/x'), { resolver: resolverOf({ 'mixed6.example.com': ['2606:4700::1', '::ffff:127.0.0.1'] }) }))).toBe('ADDRESS_NOT_ALLOWED');
  });

  it('refuses a name with no answer, and a resolver that fails', async () => {
    expect(await asyncCodeOf(resolvePinnedAddress(checkSafeUrl('https://nothing.example.com/x'), { resolver: resolverOf({}) }))).toBe('DNS_FAILED');
    const failing: Resolver = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    };
    expect(await asyncCodeOf(resolvePinnedAddress(checkSafeUrl('https://down.example.com/x'), { resolver: failing }))).toBe('DNS_FAILED');
  });

  it('does not ask DNS for an address literal', async () => {
    let asked = 0;
    const counting: Resolver = async () => {
      asked++;
      return [];
    };
    expect(await resolvePinnedAddress(checkSafeUrl('https://8.8.8.8/x'), { resolver: counting })).toEqual({ address: '8.8.8.8', family: 4 });
    expect(await resolvePinnedAddress(checkSafeUrl('https://[2606:4700::6810:84e5]/x'), { resolver: counting })).toEqual({ address: '2606:4700::6810:84e5', family: 6 });
    expect(asked).toBe(0);
  });
});

describe('safeFetch: validate, resolve once, connect to the pinned address', () => {
  const ok = (request: PinnedRequest): SafeFetchResponse => ({ status: 204, headers: {}, body: new Uint8Array(), truncated: false, address: request.address, durationMs: 1 });

  it('DNS rebinding: the second answer (private) is never asked for, the transport gets the first (public) one', async () => {
    let lookups = 0;
    const rebinding: Resolver = async () => {
      lookups++;
      return lookups === 1 ? [{ address: '93.184.215.14', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
    };
    const seen: PinnedRequest[] = [];
    const res = await safeFetch('https://rebind.example.com/hook', {
      method: 'POST',
      body: '{}',
      resolver: rebinding,
      transport: async (request) => {
        seen.push(request);
        return ok(request);
      },
    });
    expect(res.status).toBe(204);
    expect(lookups).toBe(1);
    expect(seen.map((request) => ({ address: request.address, host: request.url.hostname }))).toEqual([{ address: '93.184.215.14', host: 'rebind.example.com' }]);
  });

  it('a rebinding that answers private first is refused before any connection', async () => {
    let connected = false;
    const code = await asyncCodeOf(safeFetch('https://rebind.example.com/hook', {
      resolver: async () => [{ address: '10.1.2.3', family: 4 }],
      transport: async (request) => {
        connected = true;
        return ok(request);
      },
    }));
    expect(code).toBe('ADDRESS_NOT_ALLOWED');
    expect(connected).toBe(false);
  });

  it('never connects for a URL it refuses', async () => {
    let connected = false;
    const transport = async (request: PinnedRequest) => {
      connected = true;
      return ok(request);
    };
    for (const url of ['http://hooks.example.com/', 'https://u:p@hooks.example.com/', 'https://0x7f000001/', 'https://[::ffff:127.0.0.1]/']) {
      expect(await asyncCodeOf(safeFetch(url, { transport, resolver: async () => [{ address: '93.184.215.14', family: 4 }] }))).not.toBeNull();
    }
    expect(connected).toBe(false);
  });

  it('refuses headers that would split the request or override what the transport owns', async () => {
    const transport = async (request: PinnedRequest) => ok(request);
    const resolver: Resolver = async () => [{ address: '93.184.215.14', family: 4 }];
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { 'X-A': 'b\r\nX-Injected: 1' } }))).toBe('HEADER_NOT_ALLOWED');
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { Host: 'internal.example' } }))).toBe('HEADER_NOT_ALLOWED');
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { 'Transfer-Encoding': 'chunked' } }))).toBe('HEADER_NOT_ALLOWED');
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { 'Bad Name': 'x' } }))).toBe('HEADER_NOT_ALLOWED');
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { 'X-A': 'a\u010d\u010aInjected: yes' } }))).toBe('HEADER_NOT_ALLOWED');
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { 'X-A': 'caf\u00e9' } }))).toBe('HEADER_NOT_ALLOWED');
    expect(await asyncCodeOf(safeFetch('https://hooks.example.com/', { transport, resolver, headers: { 'X-A': 'a\u007fb' } }))).toBe('HEADER_NOT_ALLOWED');
  });

  it('caps the deadline and the response size it accepts from a caller', async () => {
    const seen: PinnedRequest[] = [];
    await safeFetch('https://hooks.example.com/', {
      timeoutMs: 120_000,
      maxResponseBytes: 50 * 1024 * 1024,
      resolver: async () => [{ address: '93.184.215.14', family: 4 }],
      transport: async (request) => {
        seen.push(request);
        return ok(request);
      },
    });
    expect(seen[0]!.timeoutMs).toBeLessThanOrEqual(30_000);
    expect(seen[0]!.maxResponseBytes).toBeLessThanOrEqual(1024 * 1024);
  });

  it('a resolver that never answers fails at the deadline, not later', async () => {
    const started = Date.now();
    const code = await asyncCodeOf(safeFetch('https://slow-dns.example.com/', {
      timeoutMs: 200,
      resolver: () => new Promise(() => {}),
      transport: async (request) => ok(request),
    }));
    expect(code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('pinnedTransport: TLS to the pinned address, certificate checked against the name', () => {
  const { cert, key } = selfSignedCertificate('good.test');
  let server: TlsServer;
  let port = 0;
  let requests: string[] = [];
  let reply: (socket: TLSSocket, raw: string) => void = (socket) => socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');

  beforeAll(async () => {
    server = createTlsServer({ key, cert }, (socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('utf8');
        if (!raw.includes('\r\n\r\n')) return;
        const [head] = raw.split('\r\n\r\n');
        const length = Number(/content-length: (\d+)/i.exec(head!)?.[1] ?? 0);
        if (Buffer.byteLength(raw.slice(head!.length + 4)) < length) return;
        requests.push(raw);
        reply(socket, raw);
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server?.close();
  });

  const request = (host: string, overrides: Partial<PinnedRequest> = {}): PinnedRequest => ({
    url: new URL(`https://${host}:${port}/hooks/hook?x=1`),
    address: '127.0.0.1',
    family: 4,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': 't=1,v1=abc' },
    body: new TextEncoder().encode('{"ok":true}'),
    timeoutMs: 3_000,
    maxResponseBytes: 1024,
    tls: { ca: cert },
    ...overrides,
  });

  it('connects to the pinned address with the name as SNI and Host, and sends exactly the request', async () => {
    requests = [];
    reply = (socket) => socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
    const res = await pinnedTransport(request('good.test'));
    expect(res.status).toBe(204);
    expect(res.address).toBe('127.0.0.1');
    expect(requests).toHaveLength(1);
    const [head, body] = requests[0]!.split('\r\n\r\n');
    const lines = head!.split('\r\n');
    expect(lines[0]).toBe('POST /hooks/hook?x=1 HTTP/1.1');
    expect(lines).toContain(`Host: good.test:${port}`);
    expect(lines).toContain('Content-Length: 11');
    expect(lines).toContain('Connection: close');
    expect(lines).toContain('X-Signature: t=1,v1=abc');
    expect(body).toBe('{"ok":true}');
  });

  it('refuses a certificate that does not name the host (a rebinding to another TLS server fails here)', async () => {
    requests = [];
    expect(await asyncCodeOf(pinnedTransport(request('evil.test')))).toBe('TLS_FAILED');
    expect(requests).toEqual([]);
  });

  it('refuses a certificate no trusted authority signed', async () => {
    expect(await asyncCodeOf(pinnedTransport(request('good.test', { tls: undefined })))).toBe('TLS_FAILED');
  });

  it('returns a redirect as a status, without following it', async () => {
    requests = [];
    reply = (socket) => socket.end('HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    const res = await pinnedTransport(request('good.test'));
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://169.254.169.254/latest/meta-data/');
    expect(requests).toHaveLength(1);
  });

  it('stops reading at the cap and says it truncated', async () => {
    reply = (socket) => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n');
      socket.end('x'.repeat(64 * 1024));
    };
    const res = await pinnedTransport(request('good.test', { maxResponseBytes: 1024 }));
    expect(res.status).toBe(200);
    expect(res.truncated).toBe(true);
    expect(res.body.byteLength).toBeLessThanOrEqual(1024);
  });

  it('decodes a chunked body', async () => {
    reply = (socket) => socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n');
    const res = await pinnedTransport(request('good.test'));
    expect(new TextDecoder().decode(res.body)).toBe('hello world');
    expect(res.truncated).toBe(false);
  });

  it('a server that never answers is cut at the deadline', async () => {
    reply = () => {};
    const started = Date.now();
    expect(await asyncCodeOf(pinnedTransport(request('good.test', { timeoutMs: 300 })))).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('an answer that is not HTTP is a bad response', async () => {
    reply = (socket) => socket.end('SSH-2.0-OpenSSH_9.6\r\n\r\n');
    expect(await asyncCodeOf(pinnedTransport(request('good.test')))).toBe('BAD_RESPONSE');
  });
});
