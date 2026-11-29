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
