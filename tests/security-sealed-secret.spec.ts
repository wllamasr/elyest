import { describe, it, expect } from 'bun:test';
import { SealedSecretError, createSecretSealer } from '../src/security';

const KEY = 'a-test-encryption-key-of-at-least-thirty-two-characters';
const OTHER_KEY = 'another-test-encryption-key-with-more-than-thirty-two-chars';
const AAD = 'calendar:01OWNER000000000000000001:01CONN00000000000000000001:refresh';
const TOKEN = '1//0g-refresh-token-from-the-provider';

const sealer = (extra: Partial<Parameters<typeof createSecretSealer>[0]> = {}) =>
  createSecretSealer({ keys: { k1: KEY }, currentKeyId: 'k1', ...extra });

describe('createSecretSealer', () => {
  it('round-trips, and the envelope says its version and key id and nothing else in clear', () => {
    const s = sealer();
    const sealed = s.seal(TOKEN, AAD);
    expect(sealed.startsWith('v1:k1:')).toBe(true);
    expect(sealed).not.toContain(TOKEN);
    expect(sealed.split(':')).toHaveLength(4);
    expect(s.open(sealed, AAD)).toBe(TOKEN);
    expect(s.keyId).toBe('k1');
  });

  it('uses a fresh nonce for every seal: the same value sealed twice never repeats', () => {
    const s = sealer();
    const one = s.seal(TOKEN, AAD);
    const two = s.seal(TOKEN, AAD);
    expect(one).not.toBe(two);
    expect(one.split(':')[2]).not.toBe(two.split(':')[2]);
  });

  it('throws on a tampered ciphertext, nonce or tag - it never answers the ciphertext', () => {
    const s = sealer();
    const sealed = s.seal(TOKEN, AAD);
    const [version, keyId, nonce, body] = sealed.split(':') as [string, string, string, string];
    const flip = (text: string, at: number) => {
      const bytes = Buffer.from(text, 'base64url');
      bytes[at] = bytes[at]! ^ 0x01;
      return bytes.toString('base64url');
    };
    for (const tampered of [
      [version, keyId, nonce, flip(body, 0)].join(':'),
      [version, keyId, nonce, flip(body, Buffer.from(body, 'base64url').length - 1)].join(':'),
      [version, keyId, flip(nonce, 3), body].join(':'),
    ]) {
      expect(() => s.open(tampered, AAD)).toThrow(SealedSecretError);
    }
  });

  it('throws with the associated data of another row: a value copied into another owner or connection does not open', () => {
    const s = sealer();
    const sealed = s.seal(TOKEN, AAD);
    expect(() => s.open(sealed, AAD.replace('01OWNER000000000000000001', '01OWNER000000000000000002'))).toThrow(SealedSecretError);
    expect(() => s.open(sealed, AAD.replace(':refresh', ':access'))).toThrow(SealedSecretError);
  });

  it('throws with the wrong key', () => {
    const sealed = sealer().seal(TOKEN, AAD);
    expect(() => sealer({ keys: { k1: OTHER_KEY } }).open(sealed, AAD)).toThrow(SealedSecretError);
  });

  it('separates uses of the same key by context', () => {
    const sealed = sealer({ context: 'app-one' }).seal(TOKEN, AAD);
    expect(sealer({ context: 'app-one' }).open(sealed, AAD)).toBe(TOKEN);
    expect(() => sealer({ context: 'app-two' }).open(sealed, AAD)).toThrow(SealedSecretError);
    expect(() => sealer().open(sealed, AAD)).toThrow(SealedSecretError);
  });

  it('binds the version and the key id: an envelope relabelled to another id or version does not open', () => {
    const s = sealer();
    const sealed = s.seal(TOKEN, AAD);
    const rest = sealed.split(':').slice(2).join(':');
    const both = createSecretSealer({ keys: { k1: KEY, k2: KEY }, currentKeyId: 'k2' });
    expect(() => both.open(`v1:k1:${rest}`, AAD)).not.toThrow();
    expect(() => both.open(`v1:k2:${rest}`, AAD)).toThrow(SealedSecretError);
    expect(() => s.open(`v2:k1:${rest}`, AAD)).toThrow(SealedSecretError);
    expect(() => s.open(`v0:k1:${rest}`, AAD)).toThrow('unsupported');
  });

  it('rotates: a new key id seals with the new key, and a row sealed with the previous one opens while it is listed', () => {
    const old = sealer().seal(TOKEN, AAD);
    const rotated = createSecretSealer({ keys: { k2: OTHER_KEY, k1: KEY }, currentKeyId: 'k2' });
    expect(rotated.keyId).toBe('k2');
    const fresh = rotated.seal(TOKEN, AAD);
    expect(fresh.startsWith('v1:k2:')).toBe(true);
    expect(rotated.open(fresh, AAD)).toBe(TOKEN);
    expect(rotated.open(old, AAD)).toBe(TOKEN);
    const withoutPrevious = createSecretSealer({ keys: { k2: OTHER_KEY }, currentKeyId: 'k2' });
    expect(() => withoutPrevious.open(old, AAD)).toThrow('unknown key id');
  });

  it('refuses what it cannot do safely: no associated data, an empty value, a malformed envelope, a bad key id', () => {
    const s = sealer();
    expect(() => s.seal(TOKEN, '')).toThrow(SealedSecretError);
    expect(() => s.seal('', AAD)).toThrow(SealedSecretError);
    for (const malformed of ['', 'plain-text', 'aa:bb:cc', 'v1:k1:only-three', 'v1:k1:!!:??', `v1:k1::${'A'.repeat(40)}`]) {
      expect(() => s.open(malformed, AAD)).toThrow(SealedSecretError);
    }
    expect(() => sealer({ keys: { 'k:1': KEY }, currentKeyId: 'k:1' })).toThrow(SealedSecretError);
    expect(() => sealer({ keys: { k1: KEY, 'bad id': KEY } })).toThrow(SealedSecretError);
    expect(() => sealer({ keys: { k1: KEY, k0: '' } })).toThrow(SealedSecretError);
  });

  it('has no development fallback: a missing current key throws', () => {
    expect(() => createSecretSealer({ keys: {}, currentKeyId: 'k1' })).toThrow(SealedSecretError);
    expect(() => createSecretSealer({ keys: { k0: KEY }, currentKeyId: 'k1' })).toThrow(SealedSecretError);
    expect(() => createSecretSealer({ keys: undefined as any, currentKeyId: 'k1' })).toThrow(SealedSecretError);
  });

  it('refuses a missing or weak key in production instead of falling back to a placeholder', () => {
    expect(() => sealer({ keys: { k1: 'change-me' }, production: true })).toThrow(SealedSecretError);
    expect(() => sealer({ keys: { k1: 'too-short' }, production: true })).toThrow(SealedSecretError);
    expect(() => sealer({ keys: { k1: KEY, k0: 'change-me' }, production: true })).toThrow(SealedSecretError);
    const s = sealer({ production: true });
    expect(s.open(s.seal(TOKEN, AAD), AAD)).toBe(TOKEN);
  });

  it('never puts the value or the key in an error message', () => {
    const s = sealer();
    const sealed = s.seal(TOKEN, AAD);
    try {
      s.open(sealed, `${AAD}-other`);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(SealedSecretError);
      expect(String((error as Error).message)).not.toContain(TOKEN);
      expect(String((error as Error).message)).not.toContain(KEY);
    }
    try {
      sealer({ keys: { k1: 'change-me' }, production: true });
      throw new Error('should have thrown');
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('change-me');
    }
  });
});
