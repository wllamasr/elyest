/** Startup checks for secrets; in production the process must not start with missing or placeholder values. */

const DEFAULT_MIN_SECRET_LENGTH = 32;

/** Values shipped in examples/docs that must never be used for real. */
const KNOWN_PLACEHOLDERS = new Set([
  'secret',
  'your-secret-key-change-in-production',
  'default-development-secret-key-min-32-chars',
  'change-me',
  'changeme',
]);

export interface SecretsSpec {
  /** Names that must be set to a strong value. */
  required?: string[];
  /** Names that may be absent but, when set, must be strong. */
  optional?: string[];
  /** Minimum length of a strong secret (default 32). */
  minLength?: number;
}

export function isWeakSecret(value: string | undefined | null, minLength: number = DEFAULT_MIN_SECRET_LENGTH): boolean {
  return !value || value.length < minLength || KNOWN_PLACEHOLDERS.has(value.trim().toLowerCase());
}

/** Returns the problems found with the given secrets (empty when valid). */
export function findSecretProblems(values: Record<string, string | undefined>, spec: SecretsSpec = {}): string[] {
  const minLength = spec.minLength ?? DEFAULT_MIN_SECRET_LENGTH;
  const problems: string[] = [];
  for (const name of spec.required ?? []) {
    if (isWeakSecret(values[name], minLength)) {
      problems.push(`${name} must be set to a random value of at least ${minLength} characters`);
    }
  }
  for (const name of spec.optional ?? []) {
    if (values[name] !== undefined && isWeakSecret(values[name], minLength)) {
      problems.push(`${name} is set but too weak (min ${minLength} random characters)`);
    }
  }
  return problems;
}

/** Throws in production when a secret is missing, too short or a placeholder; only warns elsewhere. */
export function assertStrongSecrets(
  values: Record<string, string | undefined>,
  spec: SecretsSpec & { production: boolean; warn?: (message: string) => void },
): void {
  const problems = findSecretProblems(values, spec);
  if (!problems.length) return;

  const message = `Insecure secrets configuration:\n  - ${problems.join('\n  - ')}\nGenerate values with: openssl rand -base64 48`;
  if (spec.production) throw new Error(message);
  (spec.warn ?? ((text: string) => console.warn(`[SECURITY] ${text}`)))(message);
}

/** Distinct byte values below which a key is a pattern (repeated characters, blanks, zeros), not random bytes. */
const MIN_DISTINCT_KEY_BYTES = 8;

/**
 * Why `key` cannot key a signature (HMAC, JWT `HS*`, signed messages), or `undefined` when it can. A signing key needs at
 * least `minBytes` bytes (default 32) with at least 8 distinct byte values, must not be blank and must not be a known
 * placeholder. The answer never contains the key.
 */
export function signingKeyProblem(key: string | Uint8Array, minBytes: number = DEFAULT_MIN_SECRET_LENGTH): string | undefined {
  let bytes: Uint8Array;
  let text: string;
  if (key instanceof Uint8Array) {
    bytes = key;
    text = new TextDecoder().decode(key);
  } else if (typeof key === 'string') {
    bytes = new TextEncoder().encode(key);
    text = key;
  } else {
    return 'the key must be a string or a Uint8Array';
  }
  if (bytes.byteLength < minBytes) return `the key must have at least ${minBytes} bytes`;
  if (text.trim() === '' || new Set(bytes).size < MIN_DISTINCT_KEY_BYTES) return 'the key is a pattern, not random bytes';
  if (KNOWN_PLACEHOLDERS.has(text.trim().toLowerCase())) return 'the key is a placeholder value';
  return undefined;
}
