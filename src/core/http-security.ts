/** CORS and security response headers, applied in `onRequest` so they are present on every answer, errors and early refusals included. */

export interface CorsOptions {
  /** Allowed origins: an exact list, or a predicate. A request from any other origin gets no CORS headers (the browser then blocks it). */
  origins: string[] | ((origin: string) => boolean);
  /** Send `Access-Control-Allow-Credentials: true` (cookies). Default true. */
  credentials?: boolean;
  methods?: string[];
  /** Headers a preflight may ask for; default: echo what the browser asked for. */
  allowedHeaders?: string[];
  exposedHeaders?: string[];
  /** Preflight cache, seconds. Default 600. */
  maxAge?: number;
}

export interface SecurityHeadersOptions {
  /** `X-Frame-Options`; default `SAMEORIGIN`, `false` to omit. */
  frameOptions?: 'DENY' | 'SAMEORIGIN' | false;
  /** `Referrer-Policy`; default `strict-origin-when-cross-origin`. */
  referrerPolicy?: string | false;
  /** `Strict-Transport-Security` value, or `true` for one year with subdomains. Default off: turn it on behind HTTPS. */
  hsts?: boolean | string;
  /** `Content-Security-Policy`, if you want one on API answers. */
  contentSecurityPolicy?: string;
  /** Extra headers to set on every answer. */
  extra?: Record<string, string>;
}

const DEFAULT_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

export function securityHeaders(options: SecurityHeadersOptions = {}): Record<string, string> {
  const headers: Record<string, string> = { 'x-content-type-options': 'nosniff' };
  const frame = options.frameOptions ?? 'SAMEORIGIN';
  if (frame) headers['x-frame-options'] = frame;
  const referrer = options.referrerPolicy ?? 'strict-origin-when-cross-origin';
  if (referrer) headers['referrer-policy'] = referrer;
  if (options.hsts) headers['strict-transport-security'] = options.hsts === true ? 'max-age=31536000; includeSubDomains' : options.hsts;
  if (options.contentSecurityPolicy) headers['content-security-policy'] = options.contentSecurityPolicy;
  return { ...headers, ...(options.extra ?? {}) };
}

function originAllowed(options: CorsOptions, origin: string): boolean {
  if (origin === 'null') return false;
  return typeof options.origins === 'function' ? options.origins(origin) : options.origins.includes(origin);
}

/** CORS headers for this request, or `{}` when it is not cross-origin or the origin is not allowed. */
export function corsHeaders(options: CorsOptions, request: Request): Record<string, string> {
  // `Vary: Origin` on every answer, so a shared cache never hands one origin's answer to another
  const origin = request.headers.get('origin');
  if (!origin || !originAllowed(options, origin)) return { vary: 'Origin' };
  const headers: Record<string, string> = { 'access-control-allow-origin': origin, vary: 'Origin' };
  if (options.credentials ?? true) headers['access-control-allow-credentials'] = 'true';
  if (options.exposedHeaders?.length) headers['access-control-expose-headers'] = options.exposedHeaders.join(', ');
  return headers;
}

/** The answer to a CORS preflight (`OPTIONS` with `Access-Control-Request-Method`), or `undefined` when the request is not one. */
export function corsPreflight(options: CorsOptions, request: Request, baseHeaders: Record<string, string>): Response | undefined {
  if (request.method !== 'OPTIONS' || !request.headers.get('access-control-request-method')) return undefined;
  const headers: Record<string, string> = { ...baseHeaders, ...corsHeaders(options, request) };
  if (headers['access-control-allow-origin']) {
    headers['access-control-allow-methods'] = (options.methods ?? DEFAULT_METHODS).join(', ');
    const asked = request.headers.get('access-control-request-headers');
    const allowed = options.allowedHeaders?.join(', ') ?? asked;
    if (allowed) headers['access-control-allow-headers'] = allowed;
    headers['access-control-max-age'] = String(options.maxAge ?? 600);
  }
  return new Response(null, { status: 204, headers });
}

/** Copies headers onto a Response created before the framework could (an early refusal). */
export function withHeaders(response: Response, headers: Record<string, string>): Response {
  for (const [name, value] of Object.entries(headers)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}
