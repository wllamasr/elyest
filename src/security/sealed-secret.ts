import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { isWeakSecret } from './secrets';

/**
 * Sealed secrets: the envelope for credentials an application keeps on someone's behalf. `v1:<keyId>:<nonce>:<ciphertext+tag>`,
 * AES-256-GCM, per-id HKDF key, associated data binding version, key id and owner context.
 * Every failure THROWS `SealedSecretError`, whose message never carries the value or the key.
 */

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,16}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const DEFAULT_CONTEXT = 'elyest-sealed-secret';

export class SealedSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealedSecretError';
  }
}

export interface SealerOptions {
  /** Every key that may open an envelope, by id: the current one and any previous ones kept for rotation. */
  keys: Record<string, string>;
  /** The id new seals are written under; must be present in `keys`. */
  currentKeyId: string;
  /** HKDF salt separating this use of the keys from any other (default `elyest-sealed-secret`). */
  context?: string;
  /** When true, weak or placeholder keys are refused. */
  production?: boolean;
}

export interface SecretSealer {
  seal(plaintext: string, aad: string): string;
  open(sealed: string, aad: string): string;
  /** The id new seals are written under. */
  keyId: string;
}

const associated = (keyId: string, aad: string) => Buffer.from(`${VERSION}:${keyId}:${aad}`, 'utf8');

function assertAad(aad: string): void {
  if (typeof aad !== 'string' || !aad.trim()) throw new SealedSecretError('A sealed secret needs associated data that names its owner');
}

export function createSecretSealer(options: SealerOptions): SecretSealer {
  const keyId = (options.currentKeyId ?? '').trim();
  if (!KEY_ID_PATTERN.test(keyId)) throw new SealedSecretError('The current key id must be 1-16 letters, digits, "_" or "-"');

  const ring = new Map<string, string>();
  for (const [id, secret] of Object.entries(options.keys ?? {})) {
    if (!KEY_ID_PATTERN.test(id) || typeof secret !== 'string' || !secret) {
      throw new SealedSecretError('Sealing keys must be a map of <id> (1-16 letters, digits, "_" or "-") to a non-empty key');
    }
    if (options.production && isWeakSecret(secret)) throw new SealedSecretError(`Sealing key "${id}" is too weak to seal secrets`);
    ring.set(id, secret);
  }
  if (!ring.has(keyId)) throw new SealedSecretError('The current sealing key is missing');

  const salt = Buffer.from(options.context || DEFAULT_CONTEXT, 'utf8');
  const derived = new Map<string, Buffer>();
  const derive = (id: string, secret: string): Buffer => {
    let key = derived.get(id);
    if (!key) {
      key = Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), salt, Buffer.from(`${VERSION}:${id}`, 'utf8'), 32));
      derived.set(id, key);
    }
    return key;
  };

  return {
    keyId,

    /** Seals `plaintext` for the owner `aad` names. Throws `SealedSecretError`. */
    seal(plaintext: string, aad: string): string {
      assertAad(aad);
      if (typeof plaintext !== 'string' || !plaintext) throw new SealedSecretError('Nothing to seal');
      const key = derive(keyId, ring.get(keyId)!);
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(associated(keyId, aad));
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
      return `${VERSION}:${keyId}:${nonce.toString('base64url')}:${body.toString('base64url')}`;
    },

    /** Opens an envelope sealed for `aad`. Throws `SealedSecretError` on anything but an intact envelope of this owner. */
    open(sealed: string, aad: string): string {
      assertAad(aad);
      const parts = typeof sealed === 'string' ? sealed.split(':') : [];
      if (parts.length !== 4) throw new SealedSecretError('Malformed sealed secret');
      const [version, id, nonceText, bodyText] = parts as [string, string, string, string];
      if (version !== VERSION) throw new SealedSecretError(`Sealed secret version ${/^v\d{1,3}$/.test(version) ? version : '?'} is unsupported`);
      if (!KEY_ID_PATTERN.test(id) || !BASE64URL.test(nonceText) || !BASE64URL.test(bodyText)) throw new SealedSecretError('Malformed sealed secret');
      const secret = ring.get(id);
      if (!secret) throw new SealedSecretError('Sealed secret uses an unknown key id');
      const nonce = Buffer.from(nonceText, 'base64url');
      const body = Buffer.from(bodyText, 'base64url');
      if (nonce.length !== NONCE_BYTES || body.length <= TAG_BYTES) throw new SealedSecretError('Malformed sealed secret');
      try {
        const decipher = createDecipheriv(ALGORITHM, derive(id, secret), nonce, { authTagLength: TAG_BYTES });
        decipher.setAAD(associated(id, aad));
        decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
        return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
      } catch {
        throw new SealedSecretError('Sealed secret could not be opened: wrong key, wrong owner or tampered');
      }
    },
  };
}
