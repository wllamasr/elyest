import { describe, it, expect } from 'bun:test';
import { createBodyLimits } from '../src/security';

const MB = 1024 * 1024;
const OVERHEAD = 1 * MB;
const DEFAULT_UPLOAD = 5 * MB;

const post = (headers: Record<string, string>) =>
  new Request('http://app.test/media', { method: 'POST', headers });

describe('request body limits', () => {
  it('defaults the upload limit to 5 MB plus multipart overhead', () => {
    expect(createBodyLimits().uploadLimitBytes()).toBe(DEFAULT_UPLOAD + OVERHEAD);
  });

  it('follows the configured upload and overhead sizes', () => {
    expect(createBodyLimits({ uploadBytes: 20 * MB }).uploadLimitBytes()).toBe(20 * MB + OVERHEAD);
    expect(createBodyLimits({ uploadBytes: 20 * MB, multipartOverheadBytes: 2 * MB }).uploadLimitBytes()).toBe(22 * MB);
  });

  it('never lets the hard ceiling fall below the upload limit', () => {
    const bytes = createBodyLimits({ uploadBytes: 20 * MB }).maxRequestBodyBytes(1000);
    expect(bytes).toBe(20 * MB + OVERHEAD);
  });

  it('lets an explicit ceiling raise the hard ceiling', () => {
    expect(createBodyLimits().maxRequestBodyBytes(100 * MB)).toBe(100 * MB);
  });

  it('defaults non-upload bodies to 1 MB and refuses a sub-64 KB limit', () => {
    expect(createBodyLimits().jsonLimitBytes()).toBe(1 * MB);
    expect(createBodyLimits({ jsonBytes: 10 }).jsonLimitBytes()).toBe(64 * 1024);
  });

  it('applies the upload limit only to multipart requests', () => {
    const limits = createBodyLimits();
    expect(limits.limitForContentType('multipart/form-data; boundary=x')).toBe(limits.uploadLimitBytes());
    expect(limits.limitForContentType('application/json')).toBe(1 * MB);
    expect(limits.limitForContentType(null)).toBe(1 * MB);
  });

  it('rejects an over-sized JSON body before it is parsed', () => {
    const res = createBodyLimits().guard(
      post({ 'content-type': 'application/json', 'content-length': String(100 * MB) }),
    );
    expect(res?.status).toBe(413);
  });

  it('lets a legitimate upload through', () => {
    const res = createBodyLimits().guard(
      post({ 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(4 * MB) }),
    );
    expect(res).toBeUndefined();
  });

  it('rejects an upload over the upload limit', () => {
    const res = createBodyLimits().guard(
      post({ 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(50 * MB) }),
    );
    expect(res?.status).toBe(413);
  });

  it('leaves a JSON body with no declared length to the server', () => {
    expect(createBodyLimits().guard(post({ 'content-type': 'application/json' }))).toBeUndefined();
  });

  it('refuses a multipart upload that declares no length on a route with no upload limit of its own', () => {
    const limits = createBodyLimits();
    const chunked = post({ 'content-type': 'multipart/form-data; boundary=x', 'transfer-encoding': 'chunked' });
    expect(limits.guard(chunked)?.status).toBe(411);
    expect(limits.guard(post({ 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(1 * MB) }))).toBeUndefined();
  });
});

describe('per-route upload limits', () => {
  const upload = (method: string, path: string, bytes: number, contentType = 'multipart/form-data; boundary=x') =>
    new Request(`http://app.test${path}`, { method, headers: { 'content-type': contentType, 'content-length': String(bytes) } });

  it('lets a declared route take its own limit, and nothing else', () => {
    const limits = createBodyLimits();
    limits.registerRoute('POST', '/admin/things/imports', 20 * MB);
    expect(limits.routeUploadLimit('POST', '/admin/things/imports')).toBe(20 * MB + OVERHEAD);
    expect(limits.routeUploadLimit('POST', '/admin/things/imports/')).toBe(20 * MB + OVERHEAD);
    expect(limits.routeUploadLimit('PUT', '/admin/things/imports')).toBeNull();
    expect(limits.routeUploadLimit('POST', '/media')).toBeNull();

    expect(limits.guard(upload('POST', '/admin/things/imports', 15 * MB))).toBeUndefined();
    expect(limits.guard(upload('POST', '/admin/things/imports', 22 * MB))?.status).toBe(413);
    expect(limits.guard(upload('POST', '/media', 7 * MB))?.status).toBe(413);
    expect(limits.guard(upload('POST', '/admin/things/imports', 2 * MB, 'application/json'))?.status).toBe(413);
  });

  it('matches path parameters segment by segment', () => {
    const limits = createBodyLimits();
    limits.registerRoute('POST', '/admin/things/:id/files', 10 * MB);
    expect(limits.routeUploadLimit('POST', '/admin/things/01ABC/files')).toBe(10 * MB + OVERHEAD);
    expect(limits.routeUploadLimit('POST', '/admin/things/01ABC/other')).toBeNull();
    expect(limits.routeUploadLimit('POST', '/admin/things/a/b/files')).toBeNull();
  });

  it('raises the hard ceiling handed to the server to the largest declared route', () => {
    const limits = createBodyLimits();
    expect(limits.maxRequestBodyBytes()).toBe(limits.uploadLimitBytes());
    limits.registerRoute('POST', '/admin/things/imports', 20 * MB);
    expect(limits.maxRequestBodyBytes()).toBe(20 * MB + OVERHEAD);
  });

  it('keeps no state between limiters', () => {
    const one = createBodyLimits();
    const two = createBodyLimits();
    one.registerRoute('POST', '/files', 20 * MB);
    expect(two.routeUploadLimit('POST', '/files')).toBeNull();
    expect(two.guard(post({ 'content-type': 'multipart/form-data; boundary=x', 'transfer-encoding': 'chunked' }))?.status).toBe(411);
  });

  it('refuses a route limit that is not a positive whole number of bytes', () => {
    const limits = createBodyLimits();
    expect(() => limits.registerRoute('POST', '/files', 0)).toThrow();
    expect(() => limits.registerRoute('POST', '/files', 1.5)).toThrow();
  });
});
