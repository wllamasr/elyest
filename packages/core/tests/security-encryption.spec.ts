import { describe, it, expect } from 'bun:test';
import { EncryptionError, createEncryptor, maskKey } from '../src/security';

describe('createEncryptor', () => {
  const encryptor = createEncryptor({ key: 'a-test-encryption-key-of-at-least-thirty-two-characters' });
  const testKey = 'sk_test_1234567890abcdefghijklmnopqrstuvwxyz';

  it('encrypts and decrypts a string correctly', () => {
    const encrypted = encryptor.encrypt(testKey);
    expect(encrypted).not.toBe(testKey);
    expect(encrypted).not.toContain(testKey);
    expect(encrypted.split(':')).toHaveLength(5);
    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(encryptor.decrypt(encrypted)).toBe(testKey);
  });

  it('uses a fresh salt and IV every time', () => {
    const one = encryptor.encrypt(testKey);
    const two = encryptor.encrypt(testKey);
    expect(one).not.toBe(two);
    expect(one.split(':')[1]).not.toBe(two.split(':')[1]);
  });

  it('round-trips the empty string and unicode', () => {
    expect(encryptor.decrypt(encryptor.encrypt(''))).toBe('');
    expect(encryptor.decrypt(encryptor.encrypt('Ana Gómez 你好 🔐'))).toBe('Ana Gómez 你好 🔐');
  });

  it('ALWAYS encrypts: text with two colons is not passed through, and round-trips', () => {
    const looksEncrypted = 'a:b:c';
    const encrypted = encryptor.encrypt(looksEncrypted);
    expect(encrypted).not.toBe(looksEncrypted);
    expect(encryptor.decrypt(encrypted)).toBe(looksEncrypted);
    const hexish = 'aa:bb:cc';
    expect(encryptor.encrypt(hexish)).not.toBe(hexish);
    expect(encryptor.decrypt(encryptor.encrypt(hexish))).toBe(hexish);
  });

  it('throws EncryptionError on malformed input instead of answering it', () => {
    for (const bad of ['', 'normal-text-no-iv', 'aa:bb:cc', '00:00:00', 'v1:zz:zz:zz:zz', null as any, undefined as any]) {
      expect(() => encryptor.decrypt(bad)).toThrow(EncryptionError);
    }
  });

  it('throws EncryptionError on a tampered payload', () => {
    const [version, salt, iv, tag, body] = encryptor.encrypt(testKey).split(':') as [string, string, string, string, string];
    const flip = (hex: string) => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
    for (const tampered of [
      [version, salt, iv, tag, flip(body)],
      [version, salt, iv, flip(tag), body],
      [version, salt, flip(iv), tag, body],
      [version, flip(salt), iv, tag, body],
    ]) {
      expect(() => encryptor.decrypt(tampered.join(':'))).toThrow(EncryptionError);
    }
  });

  it('throws EncryptionError with the wrong key', () => {
    const other = createEncryptor({ key: 'another-test-encryption-key-with-more-than-thirty-two-chars' });
    expect(() => other.decrypt(encryptor.encrypt(testKey))).toThrow(EncryptionError);
  });

  it('recognises what it produced', () => {
    expect(encryptor.isEncrypted(encryptor.encrypt('x'))).toBe(true);
    expect(encryptor.isEncrypted('plain')).toBe(false);
    expect(encryptor.isEncrypted('a:b:c')).toBe(false);
    expect(encryptor.isEncrypted(null)).toBe(false);
  });

  it('requires a key', () => {
    expect(() => createEncryptor({ key: '' })).toThrow(EncryptionError);
    expect(() => createEncryptor({} as any)).toThrow(EncryptionError);
  });
});

describe('maskKey', () => {
  const testKey = 'sk_test_1234567890abcdefghijklmnopqrstuvwxyz';

  it('masks a key correctly', () => {
    const masked = maskKey(testKey);
    expect(masked).toContain('***');
    expect(masked.length).toBeLessThan(testKey.length);
    expect(masked.startsWith('sk_test_')).toBe(true);
    expect(masked.endsWith('wxyz')).toBe(true);
  });

  it('masks the whole value if the key is too short to show a tail', () => {
    expect(maskKey('123')).toBe('***');
  });

  it('keeps the requested number of end characters', () => {
    expect(maskKey('abcdefghij', 2)).toBe('***ij');
    expect(maskKey('')).toBe('');
  });
});
