import { InternalServerError, ValidationError } from '../errors';
import type { ParamDefinition, SerializeSchema } from './decorators';
import type { Logger, SchemaIssue, SchemaLike } from './types';

/** A value Elysia must receive untouched (streams, files, binary, a ready Response). */
export function isPassthrough(value: unknown): boolean {
  return (
    value instanceof Response ||
    value instanceof ReadableStream ||
    value instanceof Blob ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  );
}

/** Converts a handler result to a plain JSON-serialisable value (class instances lose their prototype and methods). */
export function toPlainResponse(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object' || isPassthrough(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null || Array.isArray(value)) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { ...(value as object) };
  }
}

const describeIssues = (issues: SchemaIssue[] | undefined) =>
  (issues ?? []).map((issue) => ({ path: (issue.path ?? []).map(String).join('.'), message: issue.message, code: issue.code }));

/** The schema to apply: a factory `(context) => schema` is called per request. */
function resolveSchema(schema: SerializeSchema, context: unknown): SchemaLike {
  if (typeof (schema as SchemaLike).safeParse === 'function') return schema as SchemaLike;
  const resolved = (schema as (context: unknown) => SchemaLike)(context);
  if (!resolved || typeof resolved.safeParse !== 'function') {
    throw new InternalServerError('The response could not be prepared', { code: 'SERIALIZATION_FAILED' });
  }
  return resolved;
}

/** An array schema's element, read by shape (`def.type`/`element`) so a different copy of zod still matches. */
function elementSchema(schema: any): SchemaLike | undefined {
  const isArray = schema?.def?.type === 'array' || schema?._def?.typeName === 'ZodArray';
  const element = schema?.element ?? schema?._def?.type;
  return isArray && typeof element?.safeParse === 'function' ? element : undefined;
}

/**
 * Applies a `@Serialize` allow-list. Fails CLOSED: a value that does not match is logged and answered with a 500
 * (`SERIALIZATION_FAILED`), never sent raw — the raw value would carry exactly the fields the schema meant to drop.
 * `@Serialize(Item)` and `@Serialize(z.array(Item))` both accept a list of `Item`, checked item by item.
 */
export function applySerializer(schemaRef: SerializeSchema, result: unknown, context: unknown, logger: Logger, at: string): unknown {
  if (result === null || result === undefined || isPassthrough(result)) return result;
  let schema = resolveSchema(schemaRef, context);
  const fail = (issues: SchemaIssue[] | undefined, index?: number): never => {
    logger.error(`[elyest] ${at}: the response does not match its @Serialize schema`, {
      ...(index !== undefined ? { index } : {}),
      issues: describeIssues(issues),
    });
    throw new InternalServerError('The response could not be prepared', { code: 'SERIALIZATION_FAILED' });
  };

  if (Array.isArray(result)) {
    schema = elementSchema(schema) ?? schema;
    return result.map((item, index) => {
      const parsed = schema.safeParse(toPlainResponse(item));
      return parsed.success ? parsed.data : fail(parsed.error.issues, index);
    });
  }
  const parsed = schema.safeParse(toPlainResponse(result));
  return parsed.success ? parsed.data : fail(parsed.error.issues);
}

/** Validates an input with its schema; 422 with one entry per issue. */
export function validateInput(schema: SchemaLike, value: unknown): unknown {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues;
  if (Array.isArray(issues) && issues.length) {
    throw new ValidationError(
      issues.map((issue) => ({ field: (issue.path ?? []).map(String).join('.') || 'unknown', message: issue.message, code: issue.code })),
    );
  }
  throw new ValidationError([{ field: 'unknown', message: parsed.error.message || 'Validation failed' }]);
}

type Resolver = (context: any) => unknown;

/** Compiles one handler parameter into a resolver once, at boot, so a request runs no metadata lookups or switches. */
export function compileParam(param: ParamDefinition): Resolver {
  const pick = (read: (context: any) => any): Resolver => {
    const key = param.key;
    const base: Resolver = key === undefined ? read : (context) => read(context)?.[key];
    if (!param.schema) return base;
    const schema = param.schema;
    return (context) => validateInput(schema, base(context));
  };
  switch (param.source) {
    case 'body':
      return pick((context) => context.body);
    case 'query':
      return pick((context) => context.query);
    case 'param':
      return pick((context) => context.params);
    case 'headers':
      return pick((context) => context.headers);
    case 'cookie': {
      const key = param.key;
      // Elysia wraps each cookie: hand the handler its value, not the wrapper
      const read: Resolver = key === undefined ? (context) => context.cookie : (context) => context.cookie?.[key]?.value;
      if (!param.schema) return read;
      const schema = param.schema;
      return (context) => validateInput(schema, read(context));
    }
    case 'rawBody':
      return (context) => (typeof context.body === 'string' ? context.body : '');
    case 'context':
      return (context) => context;
    case 'request':
      return (context) => context.request;
    case 'user':
      return (context) => context.user;
    case 'custom': {
      const { factory, data } = param;
      return (context) => factory!(data, context);
    }
  }
}
