import * as Sentry from '@sentry/nestjs';
import type { NextFunction, Request, Response } from 'express';

const requestIsolationScopes = new WeakSet<Sentry.Scope>();

/**
 * Gives each HTTP request its own Sentry isolation scope. Sentry's http integration, which
 * would do this, is not installed, so without it every request writes to the process scope
 * and its tags show up on the events of other requests.
 */
export const sentryRequestScopeMiddleware = (_req: Request, _res: Response, next: NextFunction) => {
  const processScope = Sentry.getIsolationScope();
  Sentry.withIsolationScope((scope) => {
    // Before Sentry.init the SDK runs the callback on the process scope itself.
    if (scope !== processScope) requestIsolationScopes.add(scope);
    next();
  });
};

/**
 * The scopes of the HTTP request being handled, for request-specific tags. Empty outside a
 * request, so work that belongs to no request leaves nothing for later events to inherit.
 */
export const getRequestSentryScopes = (): Sentry.Scope[] => {
  const isolationScope = Sentry.getIsolationScope();
  if (!requestIsolationScopes.has(isolationScope)) return [];
  return [...new Set([Sentry.getCurrentScope(), isolationScope])];
};
