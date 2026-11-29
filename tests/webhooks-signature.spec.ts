import { describe, it, expect } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  generateWebhookSecret,
  isWebhookSecret,
  webhookSignatureHeader,
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  WEBHOOK_TIMESTAMP_HEADER,
} from '../src/webhooks';

describe('the signature', () => {
  const secret = 'whsec_k3y-for-the-test-only-aaaaaaaaaaaaaaaaaaaaaaaa';
  const body = '{"id":"01J0","type":"order.paid"}';
  const now = 1_790_000_000;
  const hmac = (key: string, ts: number, payload: string) => createHmac('sha256', key).update(`${ts}.${payload}`, 'utf8').digest('hex');

  it('is t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<raw body>"> in hex', () => {
    expect(webhookSignatureHeader([secret], now, body)).toBe(`t=${now},v1=${hmac(secret, now, body)}`);
  });

  it('during a rotation carries one v1 per live secret, and either verifies', () => {
    const previous = 'whsec_the-old-one-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const header = webhookSignatureHeader([secret, previous], now, body);
    expect(header).toBe(`t=${now},v1=${hmac(secret, now, body)},v1=${hmac(previous, now, body)}`);
    expect(verifyWebhookSignature(header, body, secret, { now })).toBe(true);
    expect(verifyWebhookSignature(header, body, previous, { now })).toBe(true);
    expect(verifyWebhookSignature(header, body, 'whsec_someone-else-cccccccccccccccccccccccccccc', { now })).toBe(false);
  });

  it('refuses a body that changed by one byte', () => {
    const header = webhookSignatureHeader([secret], now, body);
    expect(verifyWebhookSignature(header, `${body} `, secret, { now })).toBe(false);
  });

  it('refuses a replay older than the tolerance, and a timestamp from the future', () => {
    const header = webhookSignatureHeader([secret], now, body);
    expect(WEBHOOK_SIGNATURE_TOLERANCE_SECONDS).toBe(300);
    expect(verifyWebhookSignature(header, body, secret, { now: now + 299 })).toBe(true);
    expect(verifyWebhookSignature(header, body, secret, { now: now + 301 })).toBe(false);
    expect(verifyWebhookSignature(header, body, secret, { now: now - 301 })).toBe(false);
  });

  it('refuses a malformed header and a timestamp moved without re-signing', () => {
    const header = webhookSignatureHeader([secret], now, body);
    for (const bad of ['', 'v1=abc', `t=${now}`, `t=abc,v1=${hmac(secret, now, body)}`, header.replace(`t=${now}`, `t=${now + 1}`), `t=${now},v1=zz`]) {
      expect(verifyWebhookSignature(bad, body, secret, { now })).toBe(false);
    }
  });

  it('a new secret is whsec_ + 43 base64url characters (32 random bytes), and never repeats', () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(isWebhookSecret(a)).toBe(true);
    expect(isWebhookSecret('8f2a:11bc:9d')).toBe(false);
  });
});

describe('the headers', () => {
  it('are generic', () => {
    expect(WEBHOOK_SIGNATURE_HEADER).toBe('Webhook-Signature');
    expect(WEBHOOK_EVENT_ID_HEADER).toBe('Webhook-Event-Id');
    expect(WEBHOOK_DELIVERY_ID_HEADER).toBe('Webhook-Delivery-Id');
    expect(WEBHOOK_TIMESTAMP_HEADER).toBe('Webhook-Timestamp');
  });
});
