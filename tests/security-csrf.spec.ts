import { describe, it, expect } from 'bun:test';
import { createCsrfGuard } from '../src/security';

const req = (method: string, url: string, headers: Record<string, string> = {}) =>
  new Request(url, { method, headers });

describe('createCsrfGuard', () => {
  const guard = createCsrfGuard();

  it('allows same-host requests regardless of port', () => {
    const r = req('POST', 'https://app.example.com:3000/cart', {
      host: 'app.example.com:3000',
      origin: 'https://app.example.com:5173',
    });
    expect(guard(r)).toBeUndefined();
  });

  it('rejects a request from another subdomain (same site, different host)', () => {
    const r = req('POST', 'https://victim.example.com/admin/users', {
      host: 'victim.example.com',
      origin: 'https://attacker.example.com',
    });
    expect(guard(r)?.status).toBe(403);
  });

  it('rejects cross-site requests using the Referer when Origin is missing', () => {
    const r = req('PUT', 'https://victim.example.com/admin/users/1', {
      host: 'victim.example.com',
      referer: 'https://evil.example/page',
    });
    expect(guard(r)?.status).toBe(403);
  });

  it('allows a same-host Referer when Origin is missing', () => {
    const r = req('PUT', 'https://victim.example.com/admin/users/1', {
      host: 'victim.example.com',
      referer: 'https://victim.example.com/page',
    });
    expect(guard(r)).toBeUndefined();
  });

  it('rejects opaque null origins', () => {
    const r = req('POST', 'https://victim.example.com/x', { host: 'victim.example.com', origin: 'null' });
    expect(guard(r)?.status).toBe(403);
  });

  it('lets through safe methods and non-browser clients', () => {
    expect(guard(req('GET', 'https://a.example.com/x', { host: 'a.example.com', origin: 'https://evil.example' }))).toBeUndefined();
    expect(guard(req('POST', 'https://a.example.com/x', { host: 'a.example.com' }))).toBeUndefined();
  });

  it('checks only POST, PUT, PATCH and DELETE', () => {
    const headers = { host: 'a.example.com', origin: 'https://evil.example' };
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(guard(req(method, 'https://a.example.com/x', headers))?.status).toBe(403);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(guard(req(method, 'https://a.example.com/x', headers))).toBeUndefined();
    }
  });

  it('has no exempt paths by default', () => {
    const r = req('POST', 'https://a.example.com/webhooks/events', { host: 'a.example.com', origin: 'https://sender.example' });
    expect(guard(r)?.status).toBe(403);
  });

  it('skips the paths it is told to exempt', () => {
    const exempting = createCsrfGuard({ exemptPathPrefixes: ['/webhooks/', '/oauth/token'] });
    const from = (path: string) => req('POST', `https://a.example.com${path}`, { host: 'a.example.com', origin: 'https://sender.example' });
    expect(exempting(from('/webhooks/events'))).toBeUndefined();
    expect(exempting(from('/oauth/token'))).toBeUndefined();
    expect(exempting(from('/oauth/authorize'))?.status).toBe(403);
  });

  it('honours allowedOrigins', () => {
    const allowing = createCsrfGuard({ allowedOrigins: ['https://admin.partner.com'] });
    const r = req('POST', 'https://a.example.com/x', { host: 'a.example.com', origin: 'https://admin.partner.com' });
    expect(allowing(r)).toBeUndefined();
    expect(guard(r)?.status).toBe(403);
  });
});
