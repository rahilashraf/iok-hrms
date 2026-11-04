import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  authSessionResponseSchema,
  invitationIssuedResponseSchema,
  mfaChallengeResponseSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/iok-cli.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, roleId } from './support/access.js';
import { authenticators, signIn } from './support/identity.js';
import { authed, NEW_PASSWORD, publicPost, tokenFromLink } from './support/invitations.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

/**
 * Rehearsal of the documented first-run procedure (docs/DEPLOYMENT.md, "First run") on a
 * brand-new database: migrate → bootstrap the first Owner with the operator CLI → activate →
 * sign in with Google Authenticator enrollment → second Owner by invitation → last-Owner
 * protection → first Employee and their restrictions. Synthetic accounts only.
 */
const TOKEN_IN_LINK = /#token=([A-Za-z0-9_-]{43})/;

class Capture {
  text = '';
  constructor(readonly isTTY: boolean) {}
  write(chunk: string) {
    this.text += chunk;
    return true;
  }
}

describe('first run on a fresh database (PostgreSQL)', () => {
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  const tag = randomUUID().slice(0, 8);
  const founderEmail = `founder.${tag}@example.test`;
  const secondEmail = `second.owner.${tag}@example.test`;
  const employeeEmail = `first.employee.${tag}@example.test`;
  let founder: Actor;
  let second: Actor;

  beforeAll(async () => {
    // Steps 1-2: an empty database with every migration applied by `migrate deploy`.
    db = await createScratchDatabase('firstrun');
    app = await startApp(
      testConfig({
        DATABASE_URL: db.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
    prisma = app.get(PrismaService);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  async function activate(url: string) {
    const token = tokenFromLink(url);
    const res = await publicPost(app, '/activation/complete', { token, password: NEW_PASSWORD });
    expect(res.status, res.text).toBe(200);
  }

  async function actor(email: string): Promise<Actor> {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    const session = await signIn(app, { email, password: NEW_PASSWORD });
    return { user: { id: user.id, email, password: NEW_PASSWORD }, session };
  }

  it('starts empty: schema, catalogue and built-in roles, no accounts', async () => {
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.role.count({ where: { kind: 'SYSTEM' } })).toBe(4);
    expect(await prisma.permission.count({ where: { key: 'audit.read', status: 'ACTIVE' } })).toBe(
      1,
    );
  });

  it('steps 3-7: bootstrap, activate, sign in, enrol Google Authenticator, receive recovery codes', async () => {
    const stdout = new Capture(true);
    const stderr = new Capture(false);
    const code = await runCli(
      [
        'bootstrap-owner',
        '--email',
        founderEmail,
        '--name',
        'Synthetic Founder',
        '--operator',
        'Synthetic Operator',
      ],
      { env: { ...db.env, NODE_ENV: 'test', LOG_LEVEL: 'error' }, stdout, stderr },
    );
    expect(code).toBe(0);
    const link = TOKEN_IN_LINK.exec(stdout.text);
    expect(link).not.toBeNull();
    // The link never reaches logs.
    expect(stderr.text).not.toContain(link?.[1] ?? 'unreachable');

    await activate(`http://localhost:3000/activate${link?.[0] ?? ''}`);

    // An Owner must enrol before any session exists.
    const login = await request(httpServer(app))
      .post('/api/v1/auth/login')
      .send({ email: founderEmail, password: NEW_PASSWORD });
    expect(login.status).toBe(202);
    expect(mfaChallengeResponseSchema.parse(login.body).mfaChallenge.purpose).toBe('ENROLL');
    expect(login.headers['set-cookie']).toBeUndefined();

    founder = await actor(founderEmail);
    const me = authSessionResponseSchema.parse((await authed(app, founder).get('/auth/me')).body);
    expect(me.mfa).toMatchObject({ required: true, enrolled: true, verified: true });
    expect(authenticators.get(founderEmail)?.recoveryCodes).toHaveLength(10);
  });

  it('steps 8-9: a second Owner is invited, activates and signs in independently', async () => {
    const res = await authed(app, founder).post('/invitations', {
      email: secondEmail,
      displayName: 'Synthetic Second Owner',
      roles: [{ roleId: await roleId(app, 'OWNER'), scopeType: 'ORGANIZATION' }],
      reason: 'Second Owner, per the first-run procedure',
    });
    expect(res.status, res.text).toBe(201);
    const issued = invitationIssuedResponseSchema.parse(res.body);
    expect(issued.delivery).toEqual({ channel: 'MANUAL', delivered: false });
    await activate(issued.activationUrl ?? '');
    second = await actor(secondEmail);
    expect((await authed(app, second).get('/users')).status).toBe(200);
    expect((await authed(app, second).get('/audit/events?pageSize=5')).status).toBe(200);
  });

  it('step 10: the last active Owner is protected', async () => {
    // Nobody removes themselves.
    expect(
      (await authed(app, founder).post(`/users/${founder.user.id}/deactivate`, { reason: 'try' }))
        .status,
    ).toBe(403);
    // One Owner may deactivate the other while two exist...
    expect(
      (
        await authed(app, founder).post(`/users/${second.user.id}/deactivate`, {
          reason: 'Rehearsal',
        })
      ).status,
    ).toBe(200);
    // ...after which the database itself refuses to remove the last one, whatever the path.
    await expect(
      prisma.$executeRaw`UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED'
        WHERE user_id = ${founder.user.id}::uuid AND revoked_at IS NULL`,
    ).rejects.toThrow();
    expect(
      await prisma.userRoleGrant.count({ where: { userId: founder.user.id, revokedAt: null } }),
    ).toBe(1);
    // Restore the second Owner for the rest of the procedure (no roles come back by themselves).
    const reactivated = await authed(app, founder).post(`/users/${second.user.id}/reactivate`, {
      reason: 'Rehearsal complete',
    });
    expect(reactivated.status).toBe(200);
  });

  it('steps 11-12: the first Employee is invited and is confined to their own account', async () => {
    const res = await authed(app, founder).post('/invitations', {
      email: employeeEmail,
      displayName: 'Synthetic First Employee',
      roles: [{ roleId: await roleId(app, 'EMPLOYEE'), scopeType: 'SELF' }],
    });
    expect(res.status, res.text).toBe(201);
    await activate(invitationIssuedResponseSchema.parse(res.body).activationUrl ?? '');
    const employee = await actor(employeeEmail);
    // Password-only (no privileged role): a session at once.
    expect(employee.session.body.mfa.required).toBe(false);
    const client = authed(app, employee);
    expect((await client.get(`/users/${employee.user.id}`)).status).toBe(200);
    for (const path of [
      '/users',
      '/invitations',
      '/access/roles',
      '/audit/events',
      `/users/${founder.user.id}`,
    ]) {
      expect((await client.get(path)).status, path).toBe(403);
    }
    expect(
      (
        await client.post('/access/grants', {
          userId: employee.user.id,
          roleId: await roleId(app, 'ADMIN'),
          scopeType: 'ORGANIZATION',
        })
      ).status,
    ).toBe(403);
  });

  it('recorded the whole procedure in the audit log', async () => {
    const actions = new Set(
      (await prisma.auditEvent.findMany({ select: { action: true } })).map((e) => e.action),
    );
    for (const action of [
      'identity.bootstrap.owner_invited',
      'identity.account.activated',
      'auth.mfa.enrollment_confirmed',
      'identity.invitation.created',
      'identity.user.deactivated',
      'identity.user.reactivated',
      'access.escalation_blocked',
    ]) {
      expect(actions.has(action), action).toBe(true);
    }
  });
});
