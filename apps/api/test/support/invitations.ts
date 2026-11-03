import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { ScopeType, SystemRoleKey } from '@iok/contracts';
import request from 'supertest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { httpServer } from '../helpers.js';
import { type Actor, roleId } from './access.js';

/** A compliant password for activation and reset tests (assembled for secret scanners). */
export const NEW_PASSWORD = ['Granite', 'Meadow', 'Signal', '5093'].join('-');

export const inviteeEmail = (label = 'invitee') => `${label}.${randomUUID()}@example.test`;

export function authed(app: INestApplication, actor: Actor) {
  const server = httpServer(app);
  return {
    get: (path: string) =>
      request(server).get(`/api/v1${path}`).set('cookie', actor.session.cookie),
    post: (path: string, body: object = {}) =>
      request(server)
        .post(`/api/v1${path}`)
        .set('cookie', actor.session.cookie)
        .set('x-csrf-token', actor.session.csrfToken)
        .send(body),
    patch: (path: string, body: object = {}) =>
      request(server)
        .patch(`/api/v1${path}`)
        .set('cookie', actor.session.cookie)
        .set('x-csrf-token', actor.session.csrfToken)
        .send(body),
  };
}

export function publicPost(app: INestApplication, path: string, body: object) {
  return request(httpServer(app)).post(`/api/v1${path}`).send(body);
}

export async function invitationBody(
  app: INestApplication,
  roles: readonly (SystemRoleKey | { roleId: string; scopeType: ScopeType })[],
  email = inviteeEmail(),
) {
  return {
    email,
    displayName: 'Synthetic Invitee',
    roles: await Promise.all(
      roles.map(async (r) =>
        typeof r === 'string'
          ? {
              roleId: await roleId(app, r),
              scopeType: r === 'EMPLOYEE' ? ('SELF' as const) : ('ORGANIZATION' as const),
            }
          : r,
      ),
    ),
  };
}

/** The token from an activation or reset link (`…#token=<token>`). */
export function tokenFromLink(url: unknown): string {
  const match = /#token=([A-Za-z0-9_-]{43})$/.exec(String(url));
  if (!match?.[1]) throw new Error('No token in link');
  return match[1];
}

/** Whether `needle` appears anywhere in the identity, session and audit tables. */
export async function persistedAnywhere(app: INestApplication, needle: string): Promise<boolean> {
  const prisma = app.get(PrismaService);
  const like = `%${needle}%`;
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT (
      (SELECT count(*) FROM audit_events
        WHERE coalesce(details::text, '') LIKE ${like} OR coalesce(reason, '') LIKE ${like}
          OR coalesce(actor_label, '') LIKE ${like} OR coalesce(subject_id, '') LIKE ${like})
      + (SELECT count(*) FROM invitations
          WHERE encode(token_hash, 'escape') LIKE ${like} OR coalesce(revocation_reason, '') LIKE ${like})
      + (SELECT count(*) FROM password_reset_tokens WHERE encode(token_hash, 'escape') LIKE ${like})
      + (SELECT count(*) FROM users WHERE email::text LIKE ${like} OR display_name LIKE ${like})
      + (SELECT count(*) FROM password_credentials WHERE password_hash LIKE ${like})
    ) AS n`;
  return (rows[0]?.n ?? 0n) > 0n;
}

/** Whether `promise` settles within `ms` (shows that a concurrent request is blocked). */
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
}
