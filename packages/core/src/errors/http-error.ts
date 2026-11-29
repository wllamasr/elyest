/** Optional machine-readable extras of an HTTP error: a stable `code` clients can switch on and structured `details`; both are sent in the body. */
export interface HttpErrorExtra {
  code?: string;
  details?: unknown;
  /** Response headers the refusal needs (`WWW-Authenticate` on a 401, `Retry-After` and `RateLimit-*` on a 429); never in the body. */
  headers?: Record<string, string>;
}

export class HttpError extends Error {
  public code?: string;
  public details?: unknown;
  public headers?: Record<string, string>;

  constructor(public status: number, message: string, extra?: HttpErrorExtra) {
    super(message);
    this.name = 'HttpError';
    if (extra?.code) this.code = extra.code;
    if (extra?.details !== undefined) this.details = extra.details;
    if (extra?.headers) this.headers = extra.headers;
  }
}

export class BadRequestError extends HttpError {
  constructor(message = 'Bad Request', extra?: HttpErrorExtra) {
    super(400, message, extra);
    this.name = 'BadRequestError';
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = 'Unauthorized', extra?: HttpErrorExtra) {
    super(401, message, extra);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'Forbidden', extra?: HttpErrorExtra) {
    super(403, message, extra);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Not Found', extra?: HttpErrorExtra) {
    super(404, message, extra);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends HttpError {
  constructor(message = 'Conflict', extra?: HttpErrorExtra) {
    super(409, message, extra);
    this.name = 'ConflictError';
  }
}

export class PayloadTooLargeError extends HttpError {
  constructor(message = 'Payload Too Large', extra?: HttpErrorExtra) {
    super(413, message, extra);
    this.name = 'PayloadTooLargeError';
  }
}

export class TooManyRequestsError extends HttpError {
  constructor(message = 'Too Many Requests', extra?: HttpErrorExtra) {
    super(429, message, extra);
    this.name = 'TooManyRequestsError';
  }
}

export class InternalServerError extends HttpError {
  constructor(message = 'Internal Server Error', extra?: HttpErrorExtra) {
    super(500, message, extra);
    this.name = 'InternalServerError';
  }
}

/** The request was fine but a backing service (a database, object storage, a gateway) is not: the caller is told to retry. */
export class ServiceUnavailableError extends HttpError {
  constructor(message = 'Service Unavailable', extra?: HttpErrorExtra) {
    super(503, message, extra);
    this.name = 'ServiceUnavailableError';
  }
}

export interface ValidationErrorDetail {
  field: string;
  message: string;
  code?: string;
}

export class ValidationError extends HttpError {
  public errors: ValidationErrorDetail[];

  constructor(errors: ValidationErrorDetail[], message = 'Validation failed') {
    super(422, message);
    this.name = 'ValidationError';
    this.errors = errors;
  }

  toJSON() {
    return { status: this.status, name: this.name, message: this.message, errors: this.errors };
  }
}
