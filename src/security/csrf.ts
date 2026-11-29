import { getRequestHost } from './request-host';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface CsrfOptions {
  /** Extra origins (exact match, e.g. `https://admin.partner.com`) allowed to make state-changing requests. */
  allowedOrigins?: string[];
  /** Paths (prefixes) that skip the check, e.g. server-to-server callbacks authenticated without a cookie. Empty by default. */
  exemptPathPrefixes?: string[];
  /** Edge secret, so a forwarded host can be trusted when comparing with the Origin. */
  edgeSecret?: string;
}

const hostnameOf = (value: string | null): string | null => {
  if (!value) return null;
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
};

const forbidden = () =>
  new Response(JSON.stringify({ status: 403, message: 'Cross-site request rejected', error: 'ForbiddenError' }), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  });

/** CSRF defence for cookie-authenticated requests: state-changing ones need an allowed Origin. The guard returns a 403 Response, or undefined to pass. */
export function createCsrfGuard(options: CsrfOptions = {}): (request: Request) => Response | undefined {
  const allowedOrigins = (options.allowedOrigins ?? []).map((origin) => origin.trim());
  const exempt = options.exemptPathPrefixes ?? [];

  return (request) => {
    if (!UNSAFE_METHODS.has(request.method)) return undefined;

    const path = new URL(request.url).pathname;
    if (exempt.some((prefix) => path.startsWith(prefix))) return undefined;

    const origin = request.headers.get('origin');
    const source = origin && origin !== 'null' ? origin : request.headers.get('referer');
    if (!source) {
      // An opaque "null" origin (sandboxed iframe, data: URL) is never trusted.
      return origin === 'null' ? forbidden() : undefined;
    }

    if (origin && allowedOrigins.includes(origin)) return undefined;

    const sourceHost = hostnameOf(source);
    const targetHost = hostnameOf(getRequestHost(request, { edgeSecret: options.edgeSecret })) ?? hostnameOf(request.url);
    if (sourceHost && targetHost && sourceHost === targetHost) return undefined;

    return forbidden();
  };
}
