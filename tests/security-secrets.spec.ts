import { describe, it, expect, spyOn } from 'bun:test';
import { assertStrongSecrets, findSecretProblems, isWeakSecret } from '../src/security';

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
