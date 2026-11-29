import 'reflect-metadata';
import { Injectable } from './container';

type Target = Function | object;

/** Reads metadata set with `SetMetadata` (or any `Reflect.defineMetadata`) from handlers and classes. Injectable. */
@Injectable()
export class Reflector {
  get<T = unknown>(key: string | symbol, target: Target): T | undefined {
    return Reflect.getMetadata(key, target) as T | undefined;
  }

  /** The first defined value, in the order given (usually `[context.getHandler(), context.getClass()]`: the method overrides the class). */
  getAllAndOverride<T = unknown>(key: string | symbol, targets: Target[]): T | undefined {
    for (const target of targets) {
      const value = this.get<T>(key, target);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /** Every defined value, arrays flattened, in the order given. */
  getAllAndMerge<T = unknown>(key: string | symbol, targets: Target[]): T[] {
    const merged: T[] = [];
    for (const target of targets) {
      const value = this.get<T | T[]>(key, target);
      if (value === undefined) continue;
      if (Array.isArray(value)) merged.push(...value);
      else merged.push(value);
    }
    return merged;
  }
}
