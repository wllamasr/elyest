import { describe, it, expect, spyOn } from 'bun:test';
import { assertStrongSecrets, findSecretProblems, isWeakSecret, signingKeyProblem } from '../src/security';

const strong = 'x'.repeat(48);
const spec = { required: ['JWT_SECRET', 'ENCRYPTION_KEY'], optional: ['JWT_REFRESH_SECRET'] };

describe('assertStrongSecrets', () => {
  it('throws in production when secrets are missing', () => {
    expect(() => assertStrongSecrets({}, { ...spec, production: true })).toThrow('JWT_SECRET');
  });

  it('throws in production for a placeholder', () => {
    expect(() => assertStrongSecrets({
      JWT_SECRET: 'your-secret-key-change-in-production',
      ENCRYPTION_KEY: strong,
    }, { ...spec, production: true })).toThrow('JWT_SECRET');
  });

  it('throws in production for short secrets', () => {
    expect(() => assertStrongSecrets({ JWT_SECRET: strong, ENCRYPTION_KEY: 'short' }, { ...spec, production: true }))
      .toThrow('ENCRYPTION_KEY');
  });

  it('flags a weak optional refresh secret', () => {
    expect(findSecretProblems({ JWT_SECRET: strong, ENCRYPTION_KEY: strong, JWT_REFRESH_SECRET: 'abc' }, spec)).toHaveLength(1);
    expect(findSecretProblems({ JWT_SECRET: strong, ENCRYPTION_KEY: strong }, spec)).toHaveLength(0);
  });

  it('passes with strong secrets', () => {
    expect(() => assertStrongSecrets({ JWT_SECRET: strong, ENCRYPTION_KEY: strong }, { ...spec, production: true })).not.toThrow();
  });

  it('only warns outside production, through console.warn by default', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => assertStrongSecrets({}, { ...spec, production: false })).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('warns through a custom sink', () => {
    const messages: string[] = [];
    assertStrongSecrets({}, { ...spec, production: false, warn: (message) => messages.push(message) });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('JWT_SECRET');
  });

  it('honours a custom minimum length', () => {
    expect(findSecretProblems({ A: 'a'.repeat(16) }, { required: ['A'], minLength: 16 })).toHaveLength(0);
    expect(findSecretProblems({ A: 'a'.repeat(16) }, { required: ['A'] })).toHaveLength(1);
  });
});

describe('isWeakSecret', () => {
  it('rejects empty, short and placeholder values', () => {
    expect(isWeakSecret(undefined)).toBe(true);
    expect(isWeakSecret('')).toBe(true);
    expect(isWeakSecret('short')).toBe(true);
    expect(isWeakSecret('default-development-secret-key-min-32-chars')).toBe(true);
    expect(isWeakSecret(strong)).toBe(false);
  });
});

describe('signingKeyProblem', () => {
  const random = crypto.getRandomValues(new Uint8Array(32));

  it('accepts 32 random bytes, as bytes or as text', () => {
    expect(signingKeyProblem(random)).toBeUndefined();
    expect(signingKeyProblem(Buffer.from(random).toString('base64url'))).toBeUndefined();
  });

  it('refuses short keys', () => {
    expect(signingKeyProblem(random.subarray(0, 31))).toBe('the key must have at least 32 bytes');
    expect(signingKeyProblem(Buffer.from(random).toString('base64url'), 64)).toBe('the key must have at least 64 bytes');
  });

  it('refuses patterns: repeated characters, blanks and zeros', () => {
    for (const key of ['x'.repeat(40), 'ab'.repeat(20), ' '.repeat(40), new Uint8Array(32)]) {
      expect(signingKeyProblem(key)).toBe('the key is a pattern, not random bytes');
    }
  });

  it('refuses placeholders long enough to pass the length check', () => {
    expect(signingKeyProblem('your-secret-key-change-in-production')).toBe('the key is a placeholder value');
  });

  it('never repeats the key', () => {
    const key = 'abcdefgh'.repeat(2);
    expect(signingKeyProblem(key)).not.toContain(key);
  });
});
