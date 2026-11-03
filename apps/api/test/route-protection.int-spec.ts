import type { INestApplication } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_REQUIREMENT, type AccessRequirement } from '../src/access/access-decorators.js';
import { IS_PUBLIC_ROUTE } from '../src/auth/auth-context.js';
import { httpServer, startApp } from './helpers.js';

interface DiscoveredRoute {
  readonly method: string;
  readonly path: string;
  readonly isPublic: boolean;
  /** `public`, `self-service`, `perm:a+b` (organisation-wide) or `resource:a+b`, or `NONE`. */
  readonly access: string;
}

function describeAccess(isPublic: boolean, requirement: AccessRequirement | undefined): string {
  if (isPublic) return 'public';
  if (!requirement) return 'NONE';
  if (requirement.kind === 'self-service') return 'self-service';
  const keys = requirement.permissions.join('+');
  return requirement.mode === 'organization' ? `perm:${keys}` : `resource:${keys}`;
}

/** Every controller route registered in the real application, read from Nest metadata. */
function discoverRoutes(app: INestApplication): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
      if (!controller) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
      const classPublic = Reflect.getMetadata(IS_PUBLIC_ROUTE, controller) === true;
      const classAccess = Reflect.getMetadata(ACCESS_REQUIREMENT, controller) as
        AccessRequirement | undefined;
      const proto = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const path: unknown = Reflect.getMetadata(PATH_METADATA, handler);
        const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
        if (typeof path !== 'string' || method === undefined) continue;
        routes.push({
          method: RequestMethod[method as RequestMethod],
          path: `/api/v1/${[base, path].filter((p) => p && p !== '/').join('/')}`,
          isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC_ROUTE, handler) === true,
          access: describeAccess(
            classPublic || Reflect.getMetadata(IS_PUBLIC_ROUTE, handler) === true,
            (Reflect.getMetadata(ACCESS_REQUIREMENT, handler) as AccessRequirement | undefined) ??
              classAccess,
          ),
        });
      }
    }
  }
  return routes;
}

/** Every protected route and the access it requires. */
const EXPECTED_PROTECTED: Record<string, string> = {
  'DELETE /api/v1/auth/sessions/:id': 'self-service',
  'GET /api/v1/auth/me': 'self-service',
  'GET /api/v1/auth/sessions': 'self-service',
  'POST /api/v1/auth/logout': 'self-service',
  'POST /api/v1/auth/password/change': 'self-service',
  'POST /api/v1/auth/sessions/revoke-others': 'self-service',
  'GET /api/v1/access/me': 'self-service',
  'GET /api/v1/access/permissions': 'perm:roles.read',
  'GET /api/v1/access/roles': 'perm:roles.read',
  'GET /api/v1/access/roles/:id': 'perm:roles.read',
  'POST /api/v1/access/roles': 'perm:roles.manage',
  'PATCH /api/v1/access/roles/:id': 'perm:roles.manage',
  'POST /api/v1/access/roles/:id/deactivate': 'perm:roles.manage',
  'POST /api/v1/access/roles/:id/activate': 'perm:roles.manage',
  'GET /api/v1/access/users/:userId/grants': 'resource:grants.read',
  'POST /api/v1/access/grants': 'perm:roles.assign',
  'POST /api/v1/access/grants/:id/revoke': 'perm:roles.assign',
  'GET /api/v1/invitations': 'perm:users.manage',
  'POST /api/v1/invitations': 'perm:users.manage+roles.assign',
  'POST /api/v1/invitations/:id/reissue': 'perm:users.manage+roles.assign',
  'POST /api/v1/invitations/:id/revoke': 'perm:users.manage',
  'POST /api/v1/password-resets': 'perm:users.manage',
  'GET /api/v1/users': 'perm:users.read',
  'GET /api/v1/users/:id': 'resource:users.read',
  'PATCH /api/v1/users/:id': 'perm:users.manage',
  'POST /api/v1/users/:id/deactivate': 'perm:users.manage+roles.assign',
  'POST /api/v1/users/:id/reactivate': 'perm:users.manage',
  'GET /api/v1/users/:id/sessions': 'perm:users.manage',
  'POST /api/v1/users/:id/sessions/revoke-all': 'perm:users.manage',
  'POST /api/v1/users/:id/sessions/:sessionId/revoke': 'perm:users.manage',
};

describe('route protection', () => {
  let app: INestApplication;
  let routes: DiscoveredRoute[];

  beforeAll(async () => {
    app = await startApp();
    routes = discoverRoutes(app);
  });

  afterAll(async () => {
    await app.close();
  });

  it('discovers the application routes', () => {
    expect(routes.length).toBeGreaterThanOrEqual(20);
  });

  it('has exactly the intended public routes (adding one must update this list)', () => {
    expect(
      routes
        .filter((r) => r.isPublic)
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    ).toEqual([
      'GET /api/v1/health/live',
      'GET /api/v1/health/ready',
      'POST /api/v1/activation/complete',
      'POST /api/v1/activation/verify',
      'POST /api/v1/auth/login',
      'POST /api/v1/password-reset/complete',
      'POST /api/v1/password-reset/verify',
    ]);
  });

  it('rejects every other route without a session', async () => {
    const protectedRoutes = routes.filter((r) => !r.isPublic);
    expect(protectedRoutes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      Object.keys(EXPECTED_PROTECTED).sort(),
    );

    for (const route of protectedRoutes) {
      const url = route.path.replace(/:[A-Za-z]+/g, '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d');
      const verb = route.method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete';
      const res = await request(httpServer(app))[verb](url);
      expect({ route: `${route.method} ${route.path}`, status: res.status }).toEqual({
        route: `${route.method} ${route.path}`,
        status: 401,
      });
      expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('UNAUTHENTICATED');
    }
  });

  it('declares an explicit access requirement on every protected route (default deny)', () => {
    const actual = Object.fromEntries(
      routes.filter((r) => !r.isPublic).map((r) => [`${r.method} ${r.path}`, r.access]),
    );
    // Changing a route's requirement must be a deliberate edit of this table.
    expect(actual).toEqual(EXPECTED_PROTECTED);
    expect(Object.values(actual)).not.toContain('NONE');
  });

  it('keeps health endpoints reachable without a session', async () => {
    await request(httpServer(app)).get('/api/v1/health/live').expect(200);
    await request(httpServer(app)).get('/api/v1/health/ready').expect(200);
  });
});
