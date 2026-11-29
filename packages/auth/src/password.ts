/** Cost settings of `hashPassword`; the defaults are Bun's argon2id defaults. */
export interface HashPasswordOptions {
  /** Memory cost in KiB. */
  memoryCost?: number;
  /** Number of iterations. */
  timeCost?: number;
}

/** Hashes a password with argon2id (salted, self-describing hash string to store as is). Throws a `TypeError` for an empty password. */
export async function hashPassword(password: string, options: HashPasswordOptions = {}): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) throw new TypeError('hashPassword() needs a non-empty password');
  return Bun.password.hash(password, { algorithm: 'argon2id', ...options });
}

/** Checks a password against a stored hash. Returns `false` for an empty password, a wrong one or a hash it cannot read; never throws. */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || typeof hash !== 'string' || hash.length === 0) return false;
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}
