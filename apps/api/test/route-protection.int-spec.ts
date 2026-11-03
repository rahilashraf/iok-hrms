import type { INestApplication } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IS_PUBLIC_ROUTE } from '../src/auth/auth-context.js';
import { httpServer, startApp } from './helpers.js';

interface DiscoveredRoute {
  readonly method: string;
  readonly path: string;
  readonly isPublic: boolean;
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
        });
      }
    }
  }
  return routes;
}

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
    expect(routes.length).toBeGreaterThanOrEqual(9);
  });

  it('has exactly the intended public routes (adding one must update this list)', () => {
    expect(
      routes
        .filter((r) => r.isPublic)
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    ).toEqual(['GET /api/v1/health/live', 'GET /api/v1/health/ready', 'POST /api/v1/auth/login']);
  });

  it('rejects every other route without a session', async () => {
    const protectedRoutes = routes.filter((r) => !r.isPublic);
    expect(protectedRoutes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'DELETE /api/v1/auth/sessions/:id',
      'GET /api/v1/auth/me',
      'GET /api/v1/auth/sessions',
      'POST /api/v1/auth/logout',
      'POST /api/v1/auth/password/change',
      'POST /api/v1/auth/sessions/revoke-others',
    ]);

    for (const route of protectedRoutes) {
      const url = route.path.replace(/:[A-Za-z]+/g, '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d');
      const verb = route.method.toLowerCase() as 'get' | 'post' | 'delete';
      const res = await request(httpServer(app))[verb](url);
      expect({ route: `${route.method} ${route.path}`, status: res.status }).toEqual({
        route: `${route.method} ${route.path}`,
        status: 401,
      });
      expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('UNAUTHENTICATED');
    }
  });

  it('keeps health endpoints reachable without a session', async () => {
    await request(httpServer(app)).get('/api/v1/health/live').expect(200);
    await request(httpServer(app)).get('/api/v1/health/ready').expect(200);
  });
});
