import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request values available anywhere in the call chain (services, filters, audit)
 * without threading them through every function signature.
 */
export interface RequestContext {
  readonly correlationId: string;
  readonly method: string;
  /** Path without query string: query strings can carry tokens and are never recorded. */
  readonly path: string;
  readonly ipAddress: string | undefined;
  readonly userAgent: string | undefined;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current request's context, or `undefined` outside a request (CLI, startup, jobs). */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
