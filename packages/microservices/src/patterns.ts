import 'reflect-metadata';
import { createDecorator, type SchemaLike } from '@elyest/core';
import { patternProblem } from './envelope';

/** What a handler gets besides the payload. */
export interface MessageContext {
  /** The pattern that was matched. */
  readonly pattern: string;
  /** The name of the transport that delivered the message (`'tcp'`, `'redis'`, `'memory'`...). */
  readonly transport: string;
  readonly kind: 'request' | 'event';
  /** The id the sender gave the message. */
  readonly id: string;
  /** When the sender created the message, in milliseconds since the epoch. */
  readonly timestamp: number;
}

/** Options of `@MessagePattern` and `@EventPattern`. */
export interface PatternOptions {
  /** Validates the payload before the handler runs; the handler receives the parsed value. */
  schema?: SchemaLike;
}

/** Metadata stored on a handler method. */
export interface PatternEntry {
  pattern: string;
  schema?: SchemaLike;
}

/** Handler signature of `@MessagePattern` and `@EventPattern` methods. */
export type PatternHandler<T = any, R = unknown> = (data: T, context: MessageContext) => R | Promise<R>;

/** The metadata key of `@MessagePattern`, for tools that scan handlers with `DiscoveryService`. */
export const messagePatternMetadata = createDecorator<PatternEntry[]>('message-pattern');
/** The metadata key of `@EventPattern`, for tools that scan handlers with `DiscoveryService`. */
export const eventPatternMetadata = createDecorator<PatternEntry[]>('event-pattern');

function build(
  decorator: typeof messagePatternMetadata,
  name: string,
  pattern: string,
  options: PatternOptions | undefined,
): MethodDecorator {
  const problem = patternProblem(pattern);
  if (problem) throw new TypeError(`@${name}: ${problem}`);
  if (options?.schema !== undefined && typeof options.schema.safeParse !== 'function') {
    throw new TypeError(`@${name}: "schema" must have a safeParse method`);
  }
  return (target, propertyKey, descriptor) => {
    const handler = descriptor?.value as Function | undefined;
    if (typeof handler !== 'function') throw new TypeError(`@${name} belongs on a method`);
    const existing: PatternEntry[] = Reflect.getMetadata(decorator.key, handler) ?? [];
    decorator([...existing, { pattern, schema: options?.schema }])(target, propertyKey, descriptor);
  };
}

/**
 * Marks a method of a provider or controller as the handler of requests sent to `pattern`; its return value is the response.
 * One pattern has one handler: two handlers for the same pattern stop the app at boot.
 */
export function MessagePattern(pattern: string, options?: PatternOptions): MethodDecorator {
  return build(messagePatternMetadata, 'MessagePattern', pattern, options);
}

/** Marks a method of a provider or controller as a handler of events sent to `pattern`. Several handlers may share a pattern; there is no reply. */
export function EventPattern(pattern: string, options?: PatternOptions): MethodDecorator {
  return build(eventPatternMetadata, 'EventPattern', pattern, options);
}
