/**
 * Request body size limits. The server's `maxRequestBodySize` is the hard ceiling (`maxRequestBodyBytes()`) and `guard()`
 * rejects an oversize declared `Content-Length` before parsing. Each limiter holds its own state: there is no module-global registry.
 */

const MB = 1024 * 1024;
const MIN_JSON_BYTES = 64 * 1024;

export interface BodyLimitOptions {
  /** Non-upload bodies (JSON, urlencoded, text). Default 1 MB, never below 64 KB. */
  jsonBytes?: number;
  /** Largest file in a multipart upload. Default 5 MB; the multipart overhead is added. */
  uploadBytes?: number;
  /** Multipart envelope (boundaries, part headers, extra form fields). Default 1 MB. */
  multipartOverheadBytes?: number;
}

export interface BodyLimits {
  /** Registers the multipart limit of one route (`uploadBytes` is the file; the envelope is added). `:id` segments match any one segment. */
  registerRoute(method: string, path: string, uploadBytes: number): void;
  /** The multipart limit a route declared, envelope included, or null. */
  routeUploadLimit(method: string, pathname: string): number | null;
  /** Largest multipart upload accepted by default: upload limit plus envelope. */
  uploadLimitBytes(): number;
  /** Non-upload body limit. */
  jsonLimitBytes(): number;
  /** Hard ceiling for the server: never below the upload limit, the JSON limit or the largest registered route limit (compute after routes register). */
  maxRequestBodyBytes(explicit?: number): number;
  /** The limit that applies to a request, by content type. */
  limitForContentType(contentType: string | null): number;
  /**
   * Rejects an over-sized body from its declared `Content-Length` (413). Chunked multipart to a route with no own
   * limit gets 411; other chunked bodies are bounded by the ceiling only.
   */
  guard(request: Request): Response | undefined;
}

interface RouteBodyLimit {
  method: string;
  segments: string[];
  bytes: number;
}

const positive = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

const pathSegments = (path: string) => path.split('?')[0].split('/').filter(Boolean);

const isMultipart = (contentType: string | null): boolean =>
  !!contentType && contentType.toLowerCase().includes('multipart/form-data');

const pathnameOf = (request: Request): string => {
  try {
    return new URL(request.url).pathname;
  } catch {
    // An unparsable URL has no route of its own
    return '/';
  }
};

const json = (status: number, message: string, error: string) =>
  new Response(JSON.stringify({ status, message, error }), { status, headers: { 'Content-Type': 'application/json' } });

export function createBodyLimits(options: BodyLimitOptions = {}): BodyLimits {
  const overhead = positive(options.multipartOverheadBytes) ?? 1 * MB;
  const uploadBytes = positive(options.uploadBytes) ?? 5 * MB;
  const jsonBytes = Math.max(positive(options.jsonBytes) ?? 1 * MB, MIN_JSON_BYTES);
  const routeLimits: RouteBodyLimit[] = [];

  const uploadLimitBytes = () => uploadBytes + overhead;
  const jsonLimitBytes = () => jsonBytes;

  const routeUploadLimit = (method: string, pathname: string): number | null => {
    const segments = pathSegments(pathname);
    const upper = method.toUpperCase();
    const match = routeLimits.find((limit) => limit.method === upper && limit.segments.length === segments.length
      && limit.segments.every((segment, i) => segment.startsWith(':') || segment === segments[i]));
    return match ? match.bytes : null;
  };

  const limitForContentType = (contentType: string | null): number =>
    isMultipart(contentType) ? uploadLimitBytes() : jsonLimitBytes();

  return {
    registerRoute(method, path, bytes) {
      if (!Number.isInteger(bytes) || bytes <= 0) {
        throw new Error(`Upload limit of ${method.toUpperCase()} ${path} must be a positive whole number of bytes`);
      }
      const entry = { method: method.toUpperCase(), segments: pathSegments(path), bytes: bytes + overhead };
      const existing = routeLimits.findIndex((limit) => limit.method === entry.method && limit.segments.join('/') === entry.segments.join('/'));
      if (existing >= 0) routeLimits[existing] = entry;
      else routeLimits.push(entry);
    },

    routeUploadLimit,
    uploadLimitBytes,
    jsonLimitBytes,

    maxRequestBodyBytes(explicit) {
      const floor = Math.max(uploadLimitBytes(), jsonLimitBytes(), ...routeLimits.map((limit) => limit.bytes));
      return Math.max(positive(explicit) ?? floor, floor);
    },

    limitForContentType,

    guard(request) {
      const contentType = request.headers.get('content-type');
      const rawLength = request.headers.get('content-length');
      const declared = Number(rawLength);
      if (rawLength === null && isMultipart(contentType) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) {
        if (routeUploadLimit(request.method, pathnameOf(request)) === null) {
          return json(411, 'A multipart upload must declare its Content-Length', 'LengthRequiredError');
        }
      }
      if (!Number.isFinite(declared) || declared <= 0) return undefined;

      let limit = limitForContentType(contentType);
      if (isMultipart(contentType) && routeLimits.length) {
        const own = routeUploadLimit(request.method, pathnameOf(request));
        if (own !== null) limit = own;
      }
      if (declared <= limit) return undefined;

      return json(413, `Request body is too large (limit ${limit} bytes)`, 'PayloadTooLargeError');
    },
  };
}
