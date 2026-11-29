import { timingSafeEqual } from 'node:crypto';

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** True when the request comes from the trusted edge: `X-Edge-Secret` matches `edgeSecret` (constant-time). Without a configured secret nothing is trusted. */
export function isFromEdge(presented: string | null | undefined, edgeSecret?: string): boolean {
  return !!edgeSecret && !!presented && safeEqual(presented, edgeSecret);
}

/**
 * Host the client actually requested. `X-Forwarded-Host` is only trusted when `X-Edge-Secret` matches
 * `options.edgeSecret`, otherwise anyone reaching the origin could pick a host or dodge the CSRF check.
 */
export function getRequestHost(request: Request, options: { edgeSecret?: string } = {}): string | null {
  const forwarded = request.headers.get('x-forwarded-host');
  if (forwarded && isFromEdge(request.headers.get('x-edge-secret'), options.edgeSecret)) {
    return forwarded.split(',')[0].trim();
  }
  return request.headers.get('host') ?? (() => {
    try {
      return new URL(request.url).host;
    } catch {
      return null;
    }
  })();
}
