import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { createRemoteJWKSet, customFetch, errors, jwtVerify, SignJWT, type JWK, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { BootError } from '@elyest/core';
import { HttpError } from '@elyest/core/errors';
import { findSecretProblems } from '@elyest/core/security';
import { invalidCredential, readHeader, type AuthStrategy } from './strategy';

/** A key as the options accept it: a PEM string, a Node `KeyObject`, a `CryptoKey`, a JWK, or raw bytes. */
export type JwtKey = string | KeyObject | CryptoKey | JWK | Uint8Array;

/** The claims of a verified token. */
export type JwtClaims = JWTPayload;

const HMAC_ALGORITHMS = ['HS256', 'HS384', 'HS512'];
const ASYMMETRIC_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
const encoder = new TextEncoder();

function checkAlgorithms(where: string, algorithms: string[], family: 'hmac' | 'asymmetric'): void {
  if (!Array.isArray(algorithms) || algorithms.length === 0) throw new TypeError(`${where} needs at least one algorithm`);
  const allowed = family === 'hmac' ? HMAC_ALGORITHMS : ASYMMETRIC_ALGORITHMS;
  for (const algorithm of algorithms) {
    if (!allowed.includes(algorithm)) {
      throw new TypeError(
        `${where}: algorithm "${String(algorithm)}" is not allowed with ${family === 'hmac' ? 'a shared secret' : 'a public key'} (use one of ${allowed.join(', ')})`,
      );
    }
  }
}

/** Turns a secret into key bytes after refusing a weak one (shorter than 32 bytes, or a known placeholder). */
function secretBytes(where: string, secret: string | Uint8Array): Uint8Array {
  const weak = () =>
    new BootError(`${where}: secret is too weak (use at least 32 random bytes with varied values; generate one with: openssl rand -base64 48)`);
  let bytes: Uint8Array;
  let text: string;
  if (secret instanceof Uint8Array) {
    bytes = secret;
    text = new TextDecoder().decode(secret);
  } else if (typeof secret === 'string') {
    bytes = encoder.encode(secret);
    text = secret;
  } else {
    throw new TypeError(`${where}: secret must be a string or a Uint8Array`);
  }
  if (bytes.byteLength < 32 || text.trim() === '' || new Set(bytes).size < 8) throw weak();
  if (findSecretProblems({ secret: text }, { required: ['secret'], minLength: 1 }).length > 0) throw weak();
  return bytes;
}

function toKey(where: string, key: JwtKey, kind: 'public' | 'private'): Exclude<JwtKey, string> {
  if (typeof key !== 'string') return key;
  try {
    return kind === 'public' ? createPublicKey(key) : createPrivateKey(key);
  } catch {
    throw new TypeError(`${where}: the ${kind} key is not a valid PEM`);
  }
}

/** Turns a failed `jwtVerify` into a 401, and lets infrastructure failures (key set unreachable) surface as errors. */
function rejectToken(error: unknown, scheme: string): never {
  const infrastructure = error instanceof errors.JWKSTimeout || (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC');
  if (infrastructure || !(error instanceof errors.JOSEError)) throw error;
  throw invalidCredential(scheme, 'Invalid or expired token');
}

interface VerifySettings {
  key: Exclude<JwtKey, string> | JWTVerifyGetKey;
  algorithms: string[];
  issuer?: string | string[];
  audience?: string | string[];
  clockTolerance: number;
}

async function verifyToken(token: string, settings: VerifySettings, scheme: string): Promise<JwtClaims> {
  try {
    const { payload } = await jwtVerify(token, settings.key as any, {
      algorithms: settings.algorithms,
      issuer: settings.issuer,
      audience: settings.audience,
      clockTolerance: settings.clockTolerance,
      requiredClaims: ['exp'],
    });
    return payload;
  } catch (error) {
    return rejectToken(error, scheme);
  }
}

export interface JwtServiceOptions {
  /** Shared secret for HS256/384/512: at least 32 bytes and not a placeholder. Give this, or `publicKey`. */
  secret?: string | Uint8Array;
  /** Key that signs tokens (asymmetric algorithms). Without it the service can only verify. */
  privateKey?: JwtKey;
  /** Key that verifies tokens (asymmetric algorithms). */
  publicKey?: JwtKey;
  /** Signing and verifying algorithm. Default `'HS256'` with a secret; required with a public key. */
  algorithm?: string;
  /** Written to `iss` and required on verify. */
  issuer?: string;
  /** Written to `aud` and required on verify. */
  audience?: string;
  /** Default lifetime of a signed token: a jose time string (`'15m'`, `'2h'`, `'7d'`) or seconds. Default `'15m'`. */
  expiresIn?: string | number;
  /** Seconds of clock difference tolerated on verify. Default 5. */
  clockTolerance?: number;
}

export interface SignOptions {
  /** Lifetime of this token; overrides the service default. */
  expiresIn?: string | number;
  /** The `sub` claim. */
  subject?: string;
}

function expirationOf(expiresIn: string | number): string | number {
  if (typeof expiresIn === 'number') {
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new TypeError('expiresIn must be a positive number of seconds');
    return Math.floor(Date.now() / 1000) + Math.floor(expiresIn);
  }
  return expiresIn;
}

/** Signs and verifies JWTs with `jose`. Provide it with `{ provide: JwtService, useFactory: () => createJwtService({ ... }) }`. */
export class JwtService {
  private readonly signKey?: Exclude<JwtKey, string>;
  private readonly settings: VerifySettings;
  private readonly algorithm: string;
  private readonly expiresIn: string | number;

  constructor(private readonly options: JwtServiceOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('JwtService needs options: { secret } or { privateKey, publicKey, algorithm }');
    const where = 'JwtService';
    this.expiresIn = options.expiresIn ?? '15m';
    this.assertExpiresIn(this.expiresIn);
    const clockTolerance = options.clockTolerance ?? 5;
    if (options.secret !== undefined) {
      if (options.privateKey !== undefined || options.publicKey !== undefined) {
        throw new TypeError(`${where}: give either a secret or a key pair, not both`);
      }
      this.algorithm = options.algorithm ?? 'HS256';
      checkAlgorithms(where, [this.algorithm], 'hmac');
      const key = secretBytes(where, options.secret);
      this.signKey = key;
      this.settings = { key, algorithms: [this.algorithm], issuer: options.issuer, audience: options.audience, clockTolerance };
    } else {
      if (options.publicKey === undefined) throw new TypeError(`${where} needs a secret, or a publicKey (and a privateKey to sign)`);
      if (!options.algorithm) throw new TypeError(`${where} needs the algorithm of its key pair, e.g. 'ES256'`);
      this.algorithm = options.algorithm;
      checkAlgorithms(where, [this.algorithm], 'asymmetric');
      if (options.privateKey !== undefined) this.signKey = toKey(where, options.privateKey, 'private');
      this.settings = {
        key: toKey(where, options.publicKey, 'public'),
        algorithms: [this.algorithm],
        issuer: options.issuer,
        audience: options.audience,
        clockTolerance,
      };
    }
  }

  private assertExpiresIn(expiresIn: string | number): void {
    // Fails now, at declaration, for a string jose cannot read
    new SignJWT({}).setExpirationTime(expirationOf(expiresIn));
  }

  /** Signs `payload` into a compact JWT with `exp`, `iat`, and the configured `iss` and `aud`. */
  async sign(payload: Record<string, unknown>, options: SignOptions = {}): Promise<string> {
    if (this.signKey === undefined) throw new TypeError('JwtService has no privateKey, so it cannot sign');
    const expiresIn = options.expiresIn ?? this.expiresIn;
    if (options.expiresIn !== undefined) this.assertExpiresIn(expiresIn);
    const jwt = new SignJWT(payload).setProtectedHeader({ alg: this.algorithm }).setIssuedAt().setExpirationTime(expirationOf(expiresIn));
    if (this.options.issuer) jwt.setIssuer(this.options.issuer);
    if (this.options.audience) jwt.setAudience(this.options.audience);
    if (options.subject) jwt.setSubject(options.subject);
    return jwt.sign(this.signKey as any);
  }

  /** Verifies a token and returns its claims. Throws an `UnauthorizedError` (never containing the token) when it is not valid. */
  async verify(token: string): Promise<JwtClaims> {
    if (typeof token !== 'string' || token === '') throw invalidCredential('Bearer', 'Invalid or expired token');
    return verifyToken(token, this.settings, 'Bearer');
  }
}

/** Builds a `JwtService`. Throws a `BootError` for a weak secret and a `TypeError` for options that cannot work. */
export function createJwtService(options: JwtServiceOptions): JwtService {
  return new JwtService(options);
}

/** Where `jwtStrategy` reads the token from. */
export type JwtSource = { header: string } | { cookie: string };

export interface JwtStrategyOptions {
  /** Where the token travels. Default: `Authorization: Bearer <token>`. `{ cookie: 'name' }` or `{ header: 'x-token' }` read the raw value. */
  from?: JwtSource;
  /** Verifies with a `JwtService`, or anything with a `verify(token)` method that throws on a bad token. */
  verifier?: { verify(token: string): Promise<JwtClaims> | JwtClaims };
  /** Shared secret for HS256/384/512 (at least 32 bytes, not a placeholder). */
  secret?: string | Uint8Array;
  /** Public key for RS/PS/ES/EdDSA tokens. Requires `algorithms`. */
  publicKey?: JwtKey;
  /** URL of a remote JWKS (https only). Requires `algorithms`. */
  jwksUrl?: string | URL;
  /** Fetch used to load `jwksUrl`. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** A ready key resolver, e.g. jose's `createLocalJWKSet(jwks)`. Requires `algorithms`. */
  jwks?: JWTVerifyGetKey;
  /** Accepted algorithms. Default `['HS256']` with `secret`; required with `publicKey`, `jwksUrl` and `jwks`. */
  algorithms?: string[];
  /** Required `iss` claim. */
  issuer?: string | string[];
  /** Required `aud` claim. */
  audience?: string | string[];
  /** Seconds of clock difference tolerated. Default 5. */
  clockTolerance?: number;
  /** Maps the verified claims to the principal. Return `null` to refuse the token (401). Default: the claims themselves. */
  validate?: (payload: JwtClaims, context: any) => unknown | Promise<unknown>;
}

function tokenReader(from: JwtStrategyOptions['from']): (context: any) => string | undefined {
  if (from === undefined) {
    return (context) => {
      const header = readHeader(context, 'authorization');
      if (header === undefined) return undefined;
      const match = /^Bearer(?:\s+(.*))?$/i.exec(header);
      // Another scheme (Basic, ApiKey) is somebody else's credential
      return match ? (match[1] ?? '').trim() : undefined;
    };
  }
  if ('cookie' in from && typeof from.cookie === 'string') {
    const name = from.cookie;
    return (context) => {
      const value = context?.cookie?.[name]?.value;
      return typeof value === 'string' && value !== '' ? value : undefined;
    };
  }
  if ('header' in from && typeof from.header === 'string') {
    const name = from.header.toLowerCase();
    return (context) => readHeader(context, name);
  }
  throw new TypeError("jwtStrategy: `from` must be { cookie: 'name' } or { header: 'name' }");
}

/** Authenticates requests that carry a JWT (bearer header by default), verified with `jose`. Never accepts `alg: none`. */
export function jwtStrategy(options: JwtStrategyOptions): AuthStrategy {
  const where = 'jwtStrategy';
  if (!options || typeof options !== 'object') throw new TypeError('jwtStrategy needs options: a verifier, secret, publicKey, jwksUrl or jwks');
  const sources = (['verifier', 'secret', 'publicKey', 'jwksUrl', 'jwks'] as const).filter((name) => options[name] !== undefined);
  if (sources.length !== 1) {
    throw new TypeError(`jwtStrategy needs exactly one of verifier, secret, publicKey, jwksUrl or jwks (got ${sources.length === 0 ? 'none' : sources.join(', ')})`);
  }
  const read = tokenReader(options.from);
  const clockTolerance = options.clockTolerance ?? 5;
  let verify: (token: string) => Promise<JwtClaims> | JwtClaims;

  if (options.verifier) {
    if (typeof options.verifier.verify !== 'function') throw new TypeError('jwtStrategy: verifier needs a verify(token) method');
    const ignored = (['algorithms', 'issuer', 'audience', 'clockTolerance'] as const).filter((name) => options[name] !== undefined);
    if (ignored.length > 0) {
      throw new TypeError(`jwtStrategy: ${ignored.join(', ')} cannot be combined with verifier; set them on the JwtService given as verifier`);
    }
    const verifier = options.verifier;
    verify = async (token) => {
      try {
        return await verifier.verify(token);
      } catch (error) {
        // Whatever a verifier of your own throws, the token was not accepted
        if (error instanceof HttpError) throw error;
        throw invalidCredential('Bearer', 'Invalid or expired token');
      }
    };
  } else {
    let key: VerifySettings['key'];
    let algorithms = options.algorithms;
    if (options.secret !== undefined) {
      algorithms ??= ['HS256'];
      checkAlgorithms(where, algorithms, 'hmac');
      key = secretBytes(where, options.secret);
    } else {
      if (!algorithms) throw new TypeError(`jwtStrategy needs "algorithms" (e.g. ['ES256']) with a public key or a key set`);
      checkAlgorithms(where, algorithms, 'asymmetric');
      if (options.publicKey !== undefined) key = toKey(where, options.publicKey, 'public');
      else if (options.jwks !== undefined) key = options.jwks;
      else {
        const url = new URL(String(options.jwksUrl));
        if (url.protocol !== 'https:') throw new TypeError('jwtStrategy: jwksUrl must be an https URL');
        key = createRemoteJWKSet(url, options.fetch ? { [customFetch]: options.fetch } : {});
      }
    }
    const settings: VerifySettings = { key, algorithms, issuer: options.issuer, audience: options.audience, clockTolerance };
    verify = (token) => verifyToken(token, settings, 'Bearer');
  }

  return {
    name: 'jwt',
    async authenticate(context) {
      const token = read(context);
      if (token === undefined) return undefined;
      if (token === '') throw invalidCredential('Bearer', 'Invalid or expired token');
      const payload = await verify(token);
      const principal = options.validate ? await options.validate(payload, context) : payload;
      if (principal === undefined || principal === null) throw invalidCredential('Bearer', 'Invalid or expired token');
      return principal;
    },
  };
}
