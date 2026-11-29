import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/**
 * Symmetric encryption of strings (AES-256-GCM) with a key derived by scrypt from a passphrase and a per-payload random salt.
 * Payload: `v1:<salt hex>:<iv hex>:<tag hex>:<ciphertext hex>`. For credentials kept on someone's behalf prefer `createSecretSealer`
 * (key rotation, owner binding).
 */

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_CACHE_LIMIT = 256;
const PAYLOAD_PATTERN = /^v1:[0-9a-f]{32}:[0-9a-f]{24}:[0-9a-f]{32}:(?:[0-9a-f]{2})*$/;

export class EncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EncryptionError';
  }
}

export interface Encryptor {
  /** Always encrypts (a fresh salt and IV each call). */
  encrypt(text: string): string;
  /** Throws `EncryptionError` on malformed, tampered or wrong-key input. */
  decrypt(payload: string): string;
  /** Whether a value has the shape of a payload produced by `encrypt` (not proof it can be decrypted). */
  isEncrypted(value: unknown): boolean;
}

export function createEncryptor(options: { key: string }): Encryptor {
  const passphrase = options?.key;
  if (typeof passphrase !== 'string' || !passphrase) throw new EncryptionError('An encryption key is required');

  const cache = new Map<string, Buffer>();
  const keyFor = (salt: Buffer): Buffer => {
    const id = salt.toString('hex');
    let key = cache.get(id);
    if (!key) {
      key = scryptSync(passphrase, salt, 32);
      if (cache.size >= KEY_CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
      cache.set(id, key);
    }
    return key;
  };

  return {
    encrypt(text: string): string {
      if (typeof text !== 'string') throw new EncryptionError('Only strings can be encrypted');
      const salt = randomBytes(SALT_BYTES);
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, keyFor(salt), iv, { authTagLength: TAG_BYTES });
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return [VERSION, salt.toString('hex'), iv.toString('hex'), cipher.getAuthTag().toString('hex'), body.toString('hex')].join(':');
    },

    decrypt(payload: string): string {
      if (typeof payload !== 'string' || !PAYLOAD_PATTERN.test(payload)) throw new EncryptionError('Malformed encrypted payload');
      const [, saltHex, ivHex, tagHex, bodyHex] = payload.split(':') as [string, string, string, string, string];
      try {
        const decipher = createDecipheriv(ALGORITHM, keyFor(Buffer.from(saltHex, 'hex')), Buffer.from(ivHex, 'hex'), { authTagLength: TAG_BYTES });
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        return Buffer.concat([decipher.update(Buffer.from(bodyHex, 'hex')), decipher.final()]).toString('utf8');
      } catch {
        throw new EncryptionError('Decryption failed: wrong key or tampered payload');
      }
    },

    isEncrypted(value: unknown): boolean {
      return typeof value === 'string' && PAYLOAD_PATTERN.test(value);
    },
  };
}

/** Masks a key for safe display: keeps a `prefix_` and the last `visibleEndChars` characters. */
export function maskKey(key: string, visibleEndChars = 4): string {
  if (!key) return key;

  const parts = key.split('_');
  let prefix = '';
  let mainPart = key;

  if (parts.length > 1) {
    prefix = parts.slice(0, -1).join('_') + '_';
    mainPart = parts[parts.length - 1];
  }

  if (mainPart.length <= visibleEndChars) {
    return `${prefix}${'*'.repeat(mainPart.length)}`;
  }

  return `${prefix}***${mainPart.slice(-visibleEndChars)}`;
}
