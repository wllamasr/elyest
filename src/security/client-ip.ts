import { isFromEdge } from './request-host';

export interface ClientIpOptions {
  /** Shared secret of the trusted edge; `X-Edge-Client-IP` is only honoured when `X-Edge-Secret` matches. */
  edgeSecret?: string;
  /** Trust `CF-Connecting-IP` (only when the origin is reachable through Cloudflare alone). */
  trustCloudflare?: boolean;
  /** Number of trusted proxies in front of the app: the client is that many entries from the end of `X-Forwarded-For`. */
  trustedProxyHops?: number;
}

/**
 * Resolves the real client IP for rate limiting. Forwarding headers are only trusted when configured,
 * otherwise clients could spoof them.
 */
export function getClientIp(context: any, options: ClientIpOptions = {}): string {
  const header = (name: string): string | undefined =>
    context.headers?.[name] ?? context.request?.headers?.get?.(name) ?? undefined;

  const edgeIp = header('x-edge-client-ip')?.trim();
  if (edgeIp && isFromEdge(header('x-edge-secret'), options.edgeSecret)) return edgeIp;

  if (options.trustCloudflare === true) {
    const cfIp = header('cf-connecting-ip')?.trim();
    if (cfIp) return cfIp;
  }

  const hops = Math.trunc(options.trustedProxyHops ?? 0);
  if (hops > 0) {
    const chain = (header('x-forwarded-for') || '')
      .split(',')
      .map((ip) => ip.trim())
      .filter(Boolean);
    const ip = chain[chain.length - hops];
    if (ip) return ip;
  }

  return context.server?.requestIP?.(context.request)?.address || 'unknown';
}
