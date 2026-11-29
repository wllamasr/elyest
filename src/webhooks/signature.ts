import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The signature of an outgoing webhook: `Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * The timestamp is signed (receivers refuse >5 min skew); during a rotation one `v1` per live secret, newest first.
 */

export const WEBHOOK_SIGNATURE_HEADER = 'Webhook-Signature';
export const WEBHOOK_EVENT_ID_HEADER = 'Webhook-Event-Id';
export const WEBHOOK_DELIVERY_ID_HEADER = 'Webhook-Delivery-Id';
export const WEBHOOK_TIMESTAMP_HEADER = 'Webhook-Timestamp';
/** How old (or how far in the future) a signed timestamp a receiver should accept. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;

const SECRET_PATTERN = /^whsec_[A-Za-z0-9_-]{43}$/;

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

/** Whether a string is a secret this library minted (and not, say, a ciphertext that failed to decrypt). */
export function isWebhookSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET_PATTERN.test(value);
}

const hmacHex = (secret: string, timestamp: number, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');

/** The header value for these secrets (newest first), at `timestamp` (unix seconds), over the exact body sent. */
export function webhookSignatureHeader(secrets: readonly string[], timestamp: number, body: string): string {
  if (!secrets.length) throw new Error('A webhook is signed with at least one secret');
  return [`t=${timestamp}`, ...secrets.map((secret) => `v1=${hmacHex(secret, timestamp, body)}`)].join(',');
}

/** The receiver's check: well-formed header, timestamp within tolerance, and one `v1` equal (constant time) to the HMAC. */
export function verifyWebhookSignature(
  header: string,
  body: string,
  secret: string,
  options: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  if (typeof header !== 'string' || !header) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.split('=', 2);
    if (key === 't' && value && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === null || !signatures.length) return false;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (options.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS)) return false;
  const expected = Buffer.from(hmacHex(secret, timestamp, body), 'utf8');
  return signatures.some((signature) => {
    const given = Buffer.from(signature, 'utf8');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
