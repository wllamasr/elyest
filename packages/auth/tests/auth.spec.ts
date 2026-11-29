import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import {
  And,
  Authenticated,
  Authorize,
  BootError,
  Controller,
  CurrentUser,
  Get,
  Module,
  Or,
  Public,
  createApp,
  getApplicationContext,
} from '@elyest/core';
import { ConfigModule, ConfigService } from '@elyest/config';
import {
  AuthModule,
  AuthService,
  JwtService,
  apiKeyStrategy,
  createJwtService,
  generateApiKey,
  hashApiKey,
  hashPassword,
  jwtStrategy,
  verifyPassword,
  type AuthStrategy,
} from '../src';

const silent = { error: mock(() => {}), warn: mock(() => {}) };
const SECRET = 'k9Qw3xZ7mT2vB8nL5pR1sD4fG6hJ0aXc-test-secret';
const encoder = new TextEncoder();

@Controller('/notes')
class NotesController {
  @Get('/open')
  @Public()
  open() {
    return { open: true };
  }

  @Get('/mine')
  @Authenticated()
  mine(@CurrentUser() user: { sub?: string; id?: string }) {
    return { who: user.sub ?? user.id };
  }

  @Get('/write')
  @Authorize('notes:write')
  write() {
    return { wrote: true };
  }

  @Get('/both')
  @Authorize(And('notes:write', Or('notes:delete', 'admin')))
  both() {
    return { both: true };
  }

  @Get('/odd')
  @Authorize({ roles: ['admin'] })
  odd() {
    return { odd: true };
  }
}

const jwt = new JwtService({ secret: SECRET, issuer: 'elyest-tests', audience: 'notes' });

const appWith = (options: Parameters<typeof AuthModule.forRoot>[0]) =>
  createApp({ modules: [AuthModule.forRoot(options)], controllers: [NotesController], logger: silent });

type Handler = { handle(request: Request): Promise<Response> };
const get = (app: Handler, path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost/notes${path}`, { headers }));
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const bearerStrategy = () => jwtStrategy({ verifier: jwt });

describe('JWT bearer through a real app', () => {
  it('authenticates and authorizes by permission, Rule tree and public access', async () => {
    const app = await appWith({ strategies: [bearerStrategy()] });
    const writer = await jwt.sign({ permissions: ['notes:write', 'admin'] }, { subject: 'ana' });
    const reader = await jwt.sign({ permissions: ['notes:read'] }, { subject: 'bob' });

    expect((await get(app, '/open')).status).toBe(200);
    expect((await get(app, '/open', bearer('garbage'))).status).toBe(200);
    expect((await get(app, '/mine')).status).toBe(401);
    const mine = await get(app, '/mine', bearer(writer));
    expect(await mine.json()).toEqual({ who: 'ana' });
    expect((await get(app, '/write', bearer(writer))).status).toBe(200);
    expect((await get(app, '/write', bearer(reader))).status).toBe(403);
    expect((await get(app, '/both', bearer(writer))).status).toBe(200);
    expect((await get(app, '/both', bearer(reader))).status).toBe(403);
  });

  it('ignores a non-bearer Authorization scheme', async () => {
    const app = await appWith({ strategies: [bearerStrategy()] });
    expect((await get(app, '/mine', { authorization: 'Basic dXNlcjpwYXNz' })).status).toBe(401);
  });

  it('works with a secret given directly to jwtStrategy', async () => {
    const app = await appWith({ strategies: [jwtStrategy({ secret: SECRET, issuer: 'elyest-tests', audience: 'notes' })] });
    expect((await get(app, '/mine', bearer(await jwt.sign({}, { subject: 'ana' })))).status).toBe(200);
  });

  async function expectRejected(token: string) {
    const app = await appWith({ strategies: [bearerStrategy()] });
    const response = await get(app, '/mine', bearer(token));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    const body = await response.text();
    expect(body).not.toContain(token);
    expect(body).not.toContain(token.split('.')[1] ?? 'no-payload');
  }

  it('rejects an expired token', async () => {
    const key = encoder.encode(SECRET);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('elyest-tests')
      .setAudience('notes')
      .setIssuedAt(now - 600)
      .setExpirationTime(now - 300)
      .sign(key);
    await expectRejected(token);
  });

  it('rejects a tampered token', async () => {
    const token = await jwt.sign({ permissions: [] }, { subject: 'ana' });
    const [header, payload, signature] = token.split('.');
    const forged = encoder.encode(JSON.stringify({ sub: 'root', iss: 'elyest-tests', aud: 'notes', exp: 9999999999 }));
    await expectRejected(`${header}.${Buffer.from(forged).toString('base64url')}.${signature}`);
    await expectRejected(`${header}.${payload}.${signature!.slice(0, -2)}xx`);
  });

  it('rejects a wrong issuer and a wrong audience', async () => {
    const other = new JwtService({ secret: SECRET, issuer: 'someone-else', audience: 'notes' });
    await expectRejected(await other.sign({}));
    const wrongAudience = new JwtService({ secret: SECRET, issuer: 'elyest-tests', audience: 'billing' });
    await expectRejected(await wrongAudience.sign({}));
  });

  it('rejects a token without exp', async () => {
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setIssuer('elyest-tests').setAudience('notes').sign(encoder.encode(SECRET));
    await expectRejected(token);
  });

  it('rejects alg none', async () => {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const claims = { sub: 'root', iss: 'elyest-tests', aud: 'notes', exp: 9999999999 };
    await expectRejected(`${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.`);
  });

  it('rejects a token signed with another algorithm than the accepted ones', async () => {
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS512' }).setExpirationTime('5m').sign(encoder.encode(SECRET));
    const app = await appWith({ strategies: [jwtStrategy({ secret: SECRET })] });
    expect((await get(app, '/mine', bearer(token))).status).toBe(401);
  });

  it('refuses a token when validate returns null, and uses the principal validate returns', async () => {
    const token = await jwt.sign({}, { subject: 'ana' });
    const refuse = await appWith({ strategies: [jwtStrategy({ verifier: jwt, validate: () => null })] });
    const refused = await get(refuse, '/mine', bearer(token));
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain('invalid_token');

    const map = await appWith({ strategies: [jwtStrategy({ verifier: jwt, validate: (claims) => ({ id: `user-${claims.sub}` }) })] });
    expect(await (await get(map, '/mine', bearer(token))).json()).toEqual({ who: 'user-ana' });
  });

  it('reads the token from a cookie and from a custom header', async () => {
    const token = await jwt.sign({}, { subject: 'ana' });
    const cookieApp = await appWith({ strategies: [jwtStrategy({ verifier: jwt, from: { cookie: 'session' } })] });
    expect((await get(cookieApp, '/mine', { cookie: `session=${token}` })).status).toBe(200);
    expect((await get(cookieApp, '/mine', bearer(token))).status).toBe(401);
    expect((await get(cookieApp, '/mine', { cookie: 'session=garbage' })).status).toBe(401);

    const headerApp = await appWith({ strategies: [jwtStrategy({ verifier: jwt, from: { header: 'x-token' } })] });
    expect((await get(headerApp, '/mine', { 'x-token': token })).status).toBe(200);
    expect((await get(headerApp, '/mine')).status).toBe(401);
  });

  it('treats an empty bearer token as invalid, not absent', async () => {
    const app = await appWith({ strategies: [bearerStrategy()] });
    expect((await get(app, '/mine', { authorization: 'Bearer ' })).status).toBe(401);
  });
});

describe('asymmetric keys and key sets', () => {
  it('verifies ES256 tokens signed by a private key, given a PEM, a KeyObject or a JWK public key', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
    const service = createJwtService({ privateKey, publicKey, algorithm: 'ES256' });
    const token = await service.sign({}, { subject: 'ana' });
    const { createPublicKey } = await import('node:crypto');
    const jwk = { ...(await exportJWK(publicKey)), alg: 'ES256' };
    const pem = createPublicKey({ key: jwk as any, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) as string;
    for (const key of [publicKey, pem, jwk]) {
      const app = await appWith({ strategies: [jwtStrategy({ publicKey: key, algorithms: ['ES256'] })] });
      expect(await (await get(app, '/mine', bearer(token))).json()).toEqual({ who: 'ana' });
    }
  });

  it('verifies EdDSA tokens with JwtService alone and rejects a token from another key pair', async () => {
    const first = await generateKeyPair('EdDSA');
    const second = await generateKeyPair('EdDSA');
    const signer = createJwtService({ privateKey: first.privateKey, publicKey: first.publicKey, algorithm: 'EdDSA' });
    const stranger = createJwtService({ privateKey: second.privateKey, publicKey: second.publicKey, algorithm: 'EdDSA' });
    expect((await signer.verify(await signer.sign({ a: 1 }))).a).toBe(1);
    await expect(signer.verify(await stranger.sign({}))).rejects.toMatchObject({ status: 401 });
  });

  it('refuses a public key without algorithms, and HMAC algorithms with a public key', async () => {
    const { publicKey } = await generateKeyPair('ES256');
    expect(() => jwtStrategy({ publicKey })).toThrow('needs "algorithms"');
    expect(() => jwtStrategy({ publicKey, algorithms: ['HS256'] })).toThrow('not allowed');
    expect(() => jwtStrategy({ publicKey, algorithms: ['none'] })).toThrow('not allowed');
  });

  it('verifies against a local key set, selecting the key by kid', async () => {
    const one = await generateKeyPair('ES256');
    const two = await generateKeyPair('ES256');
    const jwks = { keys: [{ ...(await exportJWK(one.publicKey)), kid: 'one', alg: 'ES256' }, { ...(await exportJWK(two.publicKey)), kid: 'two', alg: 'ES256' }] };
    const app = await appWith({ strategies: [jwtStrategy({ jwks: createLocalJWKSet(jwks), algorithms: ['ES256'] })] });
    const signed = (key: CryptoKey, kid: string) =>
      new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid }).setSubject('ana').setExpirationTime('5m').sign(key);
    expect((await get(app, '/mine', bearer(await signed(two.privateKey, 'two')))).status).toBe(200);
    expect((await get(app, '/mine', bearer(await signed(two.privateKey, 'one')))).status).toBe(401);
    expect((await get(app, '/mine', bearer(await signed(two.privateKey, 'unknown')))).status).toBe(401);
  });

  it('loads a remote key set through an injected fetch, over https only', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' }] };
    const fetcher = mock(async () => Response.json(jwks));
    const app = await appWith({
      strategies: [jwtStrategy({ jwksUrl: 'https://auth.example.test/jwks.json', fetch: fetcher as any, algorithms: ['ES256'] })],
    });
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject('ana').setExpirationTime('5m').sign(privateKey);
    expect((await get(app, '/mine', bearer(token))).status).toBe(200);
    expect(fetcher).toHaveBeenCalled();
    expect(() => jwtStrategy({ jwksUrl: 'http://auth.example.test/jwks.json', algorithms: ['ES256'] })).toThrow('https');
  });

  it('answers 500, not 401, when the key set cannot be loaded', async () => {
    const fetcher = async () => new Response('down', { status: 503 });
    const app = await appWith({ strategies: [jwtStrategy({ jwksUrl: 'https://auth.example.test/jwks.json', fetch: fetcher as any, algorithms: ['ES256'] })] });
    const { privateKey } = await generateKeyPair('ES256');
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setExpirationTime('5m').sign(privateKey);
    expect((await get(app, '/mine', bearer(token))).status).toBe(500);
  });
});

describe('JwtService', () => {
  it('signs with the default 15 minute lifetime, a custom one, seconds and a subject', async () => {
    const service = createJwtService({ secret: SECRET });
    const now = Math.floor(Date.now() / 1000);
    const claims = await service.verify(await service.sign({ role: 'x' }, { subject: 'ana' }));
    expect(claims.sub).toBe('ana');
    expect(claims.role).toBe('x');
    expect(claims.exp! - now).toBeGreaterThanOrEqual(899);
    expect(claims.exp! - now).toBeLessThanOrEqual(901);
    expect((await service.verify(await service.sign({}, { expiresIn: '2h' }))).exp! - now).toBeGreaterThan(7190);
    expect((await service.verify(await service.sign({}, { expiresIn: 60 }))).exp! - now).toBeLessThanOrEqual(61);
    await expect(service.sign({}, { expiresIn: 'soon' })).rejects.toThrow();
  });

  it('throws an UnauthorizedError that never contains the token', async () => {
    const service = createJwtService({ secret: SECRET, clockTolerance: 0 });
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setExpirationTime(now - 10).sign(encoder.encode(SECRET));
    const error = await service.verify(token).catch((e) => e);
    expect(error.status).toBe(401);
    expect(error.message).not.toContain(token);
    await expect(service.verify('not.a.jwt')).rejects.toMatchObject({ status: 401 });
    await expect(service.verify('')).rejects.toMatchObject({ status: 401 });
  });

  it('is injectable through a provider and usable as the verifier of a strategy', async () => {
    @Controller('/login')
    class LoginController {
      constructor(private readonly tokens: JwtService) {}

      @Get('/')
      @Public()
      login() {
        return this.tokens.sign({}, { subject: 'ana' }).then((token) => ({ token }));
      }
    }
    const app = await createApp({
      modules: [
        AuthModule.forRootAsync({ inject: [JwtService], useFactory: (verifier: JwtService) => ({ strategies: [jwtStrategy({ verifier })] }) }),
      ],
      providers: [{ provide: JwtService, useFactory: () => createJwtService({ secret: SECRET }) }],
      controllers: [LoginController, NotesController],
      logger: silent,
    });
    const { token } = (await (await app.handle(new Request('http://localhost/login'))).json()) as { token: string };
    expect(await (await get(app, '/mine', bearer(token))).json()).toEqual({ who: 'ana' });
  });

  it('refuses weak secrets and impossible options when it is built', () => {
    expect(() => createJwtService({ secret: 'short' })).toThrow(BootError);
    expect(() => createJwtService({ secret: 'change-me' })).toThrow(BootError);
    expect(() => createJwtService({ secret: new Uint8Array(8) })).toThrow(BootError);
    for (const weak of [' '.repeat(40), 'x'.repeat(32), 'ab'.repeat(20), new Uint8Array(32), new TextEncoder().encode('change-me')]) {
      expect(() => createJwtService({ secret: weak })).toThrow(BootError);
      expect(() => jwtStrategy({ secret: weak })).toThrow(BootError);
    }
    expect(() => createJwtService({ secret: 'x'.repeat(32) })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('xxxx') }));
    expect(() => createJwtService({})).toThrow(TypeError);
    expect(() => createJwtService({ secret: SECRET, algorithm: 'none' })).toThrow('not allowed');
    expect(() => createJwtService({ secret: SECRET, expiresIn: 'soon' })).toThrow();
    expect(() => createJwtService({ publicKey: 'not a pem', algorithm: 'ES256' })).toThrow('valid PEM');
  });

  it('cannot sign without a private key', async () => {
    const { publicKey } = await generateKeyPair('ES256');
    await expect(createJwtService({ publicKey, algorithm: 'ES256' }).sign({})).rejects.toThrow('cannot sign');
  });
});

describe('API keys', () => {
  const owner = { id: 'svc-1', permissions: ['notes:write'] };

  it('looks keys up by hash only and answers 401 for an unknown key', async () => {
    const { key, hash } = generateApiKey('ely');
    const seen: string[] = [];
    const app = await appWith({
      strategies: [
        apiKeyStrategy({
          find: (keyHash) => {
            seen.push(keyHash);
            return keyHash === hash ? owner : undefined;
          },
        }),
      ],
    });
    expect(await (await get(app, '/mine', { 'x-api-key': key })).json()).toEqual({ who: 'svc-1' });
    expect((await get(app, '/write', { 'x-api-key': key })).status).toBe(200);
    const unknown = await get(app, '/mine', { 'x-api-key': `${key}x` });
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get('www-authenticate')).toContain('invalid_token');
    expect(await unknown.text()).not.toContain(key);
    expect((await get(app, '/mine')).status).toBe(401);
    expect(seen.every((value) => /^[0-9a-f]{64}$/.test(value))).toBe(true);
    expect(seen).not.toContain(key);
  });

  it('generates prefixed random keys and hashes them with SHA-256', () => {
    const a = generateApiKey('ely');
    const b = generateApiKey();
    expect(a.key.startsWith('ely_')).toBe(true);
    expect(b.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.key).not.toBe(generateApiKey('ely').key);
    expect(hashApiKey(a.key)).toBe(a.hash);
    expect(hashApiKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('reads a custom header and refuses a missing find', async () => {
    const app = await appWith({ strategies: [apiKeyStrategy({ header: 'X-Service-Key', find: () => owner })] });
    expect((await get(app, '/mine', { 'x-service-key': 'anything' })).status).toBe(200);
    expect((await get(app, '/mine', { 'x-api-key': 'anything' })).status).toBe(401);
    expect(() => apiKeyStrategy({} as any)).toThrow(TypeError);
  });
});

describe('strategy order', () => {
  it('falls through when a credential is absent and stops when one is invalid', async () => {
    const calls: string[] = [];
    const key = generateApiKey();
    const api = apiKeyStrategy({ find: (hash) => (hash === key.hash ? { id: 'svc' } : undefined) });
    const spy: AuthStrategy = { name: 'spy', authenticate: () => (calls.push('spy'), { id: 'spy-user' }) };
    const app = await appWith({ strategies: [bearerStrategy(), api, spy] });
    const token = await jwt.sign({}, { subject: 'ana' });

    expect(await (await get(app, '/mine', bearer(token))).json()).toEqual({ who: 'ana' });
    expect(calls).toEqual([]);
    expect(await (await get(app, '/mine', { 'x-api-key': key.key })).json()).toEqual({ who: 'svc' });
    expect(await (await get(app, '/mine')).json()).toEqual({ who: 'spy-user' });
    calls.length = 0;
    // The bearer token is present but invalid: the valid API key and the spy are not consulted
    const response = await get(app, '/mine', { ...bearer('garbage'), 'x-api-key': key.key });
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('returns null when no strategy finds a credential', async () => {
    const service = new AuthService({ strategies: [bearerStrategy()] });
    expect(await service.authenticate({ request: new Request('http://localhost/') })).toBeNull();
  });
});

describe('authorization', () => {
  it('reads Set permissions and honours permissionsOf', async () => {
    const set = await appWith({ strategies: [{ name: 'fixed', authenticate: () => ({ id: 'a', permissions: new Set(['notes:write']) }) }] });
    expect((await get(set, '/write')).status).toBe(200);
    expect((await get(set, '/both')).status).toBe(403);

    const custom = await appWith({
      strategies: [{ name: 'fixed', authenticate: () => ({ id: 'a', scopes: 'notes:write admin' }) }],
      permissionsOf: (user) => user.scopes.split(' '),
    });
    expect((await get(custom, '/both')).status).toBe(200);

    const none = await appWith({ strategies: [{ name: 'fixed', authenticate: () => ({ id: 'a', permissions: 'notes:write' }) }] });
    expect((await get(none, '/write')).status).toBe(403);
  });

  it('delegates to the authorize option, which can judge any requirement shape', async () => {
    const authorize = mock((user: any, requirement: unknown) => (requirement as any).roles?.includes(user.role) ?? requirement === 'notes:write');
    const app = await appWith({ strategies: [{ name: 'fixed', authenticate: () => ({ id: 'a', role: 'admin' }) }], authorize });
    expect((await get(app, '/odd')).status).toBe(200);
    expect((await get(app, '/write')).status).toBe(200);
    expect((await get(app, '/both')).status).toBe(403);
    expect(authorize).toHaveBeenCalled();
  });

  it('surfaces a TypeError (500) for a requirement it cannot judge', async () => {
    const app = await appWith({ strategies: [{ name: 'fixed', authenticate: () => ({ id: 'a', permissions: ['x'] }) }] });
    const response = await get(app, '/odd');
    expect(response.status).toBe(500);
    const service = new AuthService({ strategies: [bearerStrategy()] });
    await expect(service.authorize({}, { roles: ['admin'] }, {} as any)).rejects.toThrow('authorize function');
  });
});

describe('boot checks', () => {
  it('rejects a weak secret at boot', async () => {
    const weak = AuthModule.forRootAsync({ useFactory: () => ({ strategies: [jwtStrategy({ secret: 'change-me' })] }) });
    await expect(createApp({ modules: [weak], controllers: [NotesController], logger: silent })).rejects.toThrow(BootError);
    expect(() => jwtStrategy({ secret: 'short' })).toThrow(BootError);
  });

  it('rejects zero strategies', async () => {
    await expect(appWith({ strategies: [] })).rejects.toThrow(BootError);
    await expect(appWith({} as any)).rejects.toThrow('at least one strategy');
    await expect(
      createApp({ modules: [AuthModule.forRootAsync({ useFactory: () => ({ strategies: [] }) })], controllers: [NotesController], logger: silent }),
    ).rejects.toThrow(BootError);
  });

  it('refuses jwtStrategy options that name no source or several', () => {
    expect(() => jwtStrategy({})).toThrow('exactly one');
    expect(() => jwtStrategy({ secret: SECRET, verifier: jwt })).toThrow('exactly one');
    expect(() => jwtStrategy({ secret: SECRET, from: {} as any })).toThrow('from');
  });

  it('refuses verifier options that the verifier would ignore', () => {
    for (const extra of [{ issuer: 'a' }, { audience: 'b' }, { clockTolerance: 1 }, { algorithms: ['HS256'] }]) {
      expect(() => jwtStrategy({ verifier: jwt, ...extra })).toThrow('JwtService given as verifier');
    }
  });

  it('refuses forRootAsync without a useFactory', () => {
    expect(() => AuthModule.forRootAsync({} as any)).toThrow('needs a useFactory');
  });

  it('builds its options from ConfigService with forRootAsync', async () => {
    @Module({
      imports: [
        ConfigModule.forRoot({ env: { JWT_SECRET: SECRET } }),
        AuthModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (config: ConfigService) => ({ strategies: [jwtStrategy({ secret: config.getOrThrow('JWT_SECRET') })] }),
        }),
      ],
      controllers: [NotesController],
    })
    class AppModule {}

    const app = await createApp({ modules: [AppModule], logger: silent });
    expect(getApplicationContext(app).get(AuthService)).toBeInstanceOf(AuthService);
    const token = await createJwtService({ secret: SECRET }).sign({}, { subject: 'ana' });
    expect((await get(app, '/mine', bearer(token))).status).toBe(200);
    await getApplicationContext(app).close();
  });

  it('rejects createApp when an authenticate option comes with AuthModule', async () => {
    await expect(
      createApp({
        modules: [AuthModule.forRoot({ strategies: [bearerStrategy()] })],
        controllers: [NotesController],
        authenticate: () => null,
        logger: silent,
      }),
    ).rejects.toThrow('AUTHENTICATOR');
  });
});

describe('passwords', () => {
  it('hashes with argon2id, verifies and refuses wrong or empty input', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
    expect(await verifyPassword('x', 'not a hash')).toBe(false);
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
    await expect(hashPassword('')).rejects.toThrow(TypeError);
  });
});
