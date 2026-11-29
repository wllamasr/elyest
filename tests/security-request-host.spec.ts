import { describe, it, expect } from 'bun:test';
import { createCsrfGuard, getClientIp, getRequestHost, isFromEdge } from '../src/security';

const req = (headers: Record<string, string>, method = 'GET') =>
  new Request('https://api-origin.internal/auth/login', { method, headers });
const options = { edgeSecret: 's3cret-edge-value' };

describe('isFromEdge', () => {
  it('matches only the configured secret, and nothing without one', () => {
    expect(isFromEdge('s3cret-edge-value', 's3cret-edge-value')).toBe(true);
    expect(isFromEdge('wrong', 's3cret-edge-value')).toBe(false);
    expect(isFromEdge(null, 's3cret-edge-value')).toBe(false);
    expect(isFromEdge('anything', undefined)).toBe(false);
    expect(isFromEdge('', '')).toBe(false);
  });
});

describe('getRequestHost', () => {
  it('uses the Host header by default', () => {
    expect(getRequestHost(req({ host: 'app.example.com' }), options)).toBe('app.example.com');
  });

  it('trusts X-Forwarded-Host only with the edge secret', () => {
    const forwarded = { host: 'api-origin.internal', 'x-forwarded-host': 'app.example.com' };
    expect(getRequestHost(req({ ...forwarded, 'x-edge-secret': 's3cret-edge-value' }), options)).toBe('app.example.com');
    expect(getRequestHost(req({ ...forwarded, 'x-edge-secret': 'wrong' }), options)).toBe('api-origin.internal');
    expect(getRequestHost(req(forwarded), options)).toBe('api-origin.internal');
    expect(getRequestHost(req({ ...forwarded, 'x-edge-secret': 's3cret-edge-value' }), {})).toBe('api-origin.internal');
    expect(getRequestHost(req({ ...forwarded, 'x-edge-secret': 's3cret-edge-value' }))).toBe('api-origin.internal');
  });

  it('lets the CSRF guard compare the Origin with the forwarded host', () => {
    const headers = {
      host: 'api-origin.internal', 'x-forwarded-host': 'app.example.com',
      'x-edge-secret': 's3cret-edge-value', origin: 'https://app.example.com',
    };
    const guard = createCsrfGuard(options);
    expect(guard(req(headers, 'POST'))).toBeUndefined();
    expect(guard(req({ ...headers, origin: 'https://evil.example' }, 'POST'))?.status).toBe(403);
    // Without the edge secret configured the forwarded host is not trusted
    expect(createCsrfGuard()(req(headers, 'POST'))?.status).toBe(403);
  });
});

describe('getClientIp', () => {
  const ctx = (headers: Record<string, string>) => ({
    headers,
    server: { requestIP: () => ({ address: '10.0.0.1' }) },
    request: new Request('http://x/', { headers }),
  });

  it('ignores forwarding headers unless a proxy is trusted', () => {
    expect(getClientIp(ctx({ 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': '7.7.7.7' }), {})).toBe('10.0.0.1');
    expect(getClientIp(ctx({ 'x-forwarded-for': '6.6.6.6' }))).toBe('10.0.0.1');
  });

  it('uses the N-th address from the right with trustedProxyHops', () => {
    const c = ctx({ 'x-forwarded-for': '6.6.6.6, 1.2.3.4, 172.16.0.2' });
    expect(getClientIp(c, { trustedProxyHops: 1 })).toBe('172.16.0.2');
    expect(getClientIp(c, { trustedProxyHops: 2 })).toBe('1.2.3.4');
    expect(getClientIp(c, { trustedProxyHops: 9 })).toBe('10.0.0.1');
  });

  it('uses X-Edge-Client-IP only with the matching edge secret', () => {
    const edge = { edgeSecret: 's3cret' };
    expect(getClientIp(ctx({ 'x-edge-client-ip': '8.8.8.8', 'x-edge-secret': 's3cret' }), edge)).toBe('8.8.8.8');
    expect(getClientIp(ctx({ 'x-edge-client-ip': '8.8.8.8', 'x-edge-secret': 'wrong' }), edge)).toBe('10.0.0.1');
    expect(getClientIp(ctx({ 'x-edge-client-ip': '8.8.8.8', 'x-edge-secret': 's3cret' }), {})).toBe('10.0.0.1');
  });

  it('uses CF-Connecting-IP only when trustCloudflare is true', () => {
    const c = ctx({ 'cf-connecting-ip': '7.7.7.7' });
    expect(getClientIp(c, { trustCloudflare: true })).toBe('7.7.7.7');
    expect(getClientIp(c, { trustCloudflare: false })).toBe('10.0.0.1');
  });

  it('falls back to "unknown" with no socket address', () => {
    expect(getClientIp({ headers: {} })).toBe('unknown');
  });
});
