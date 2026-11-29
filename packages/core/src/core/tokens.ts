import { InjectionToken } from './container';
import type { RouteRecord } from './routes';
import type { Authenticator, Authorizer } from './types';

/**
 * Provide this token (from a global module, or the app's `providers`) to resolve the principal of each request through DI
 * instead of the `authenticate` option of `createApp`. Giving both is a boot error.
 */
export const AUTHENTICATOR = new InjectionToken<Authenticator>('elyest:authenticator');

/**
 * Provide this token (from a global module, or the app's `providers`) to judge `@Authorize` through DI instead of the
 * `authorizer` option of `createApp`. Giving both is a boot error.
 */
export const AUTHORIZER = new InjectionToken<Authorizer>('elyest:authorizer');

/** Every route of the application, as `createApp` registered them (prefix applied, access resolved). Injectable everywhere. */
export const APP_ROUTES = new InjectionToken<readonly RouteRecord[]>('elyest:app-routes');
