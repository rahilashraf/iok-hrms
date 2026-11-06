import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import type { Prisma } from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { buildScopedWorld, customRole, type ScopedWorld } from './support/scoped-world.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Batch 2.8 races (ARCHITECTURE §8.6), with controlled interleavings of real PostgreSQL
 * transactions: a transaction is held open at a precise point (no sleeps as the mechanism)
 * while an API request runs, then committed. Access changes (grants, roles, links) take the
 * access-control advisory lock EXCLUSIVELY; workforce mutations take it SHARED and re-read the
 * actor's grants, coverage and the records under their row locks, so they either see the
 * change or wait for it.
 */
describe('scoped authorization races (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let world: ScopedWorld;
  const today = torontoToday();

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    world = await buildScopedWorld(app, today);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

  /** Run `work` in a transaction holding the access-control lock EXCLUSIVELY until released. */
  async function holdAccessChange(work: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
        await work(tx);
        ready();
        await gate;
      },
      { timeout: 20_000 },
    );
    await started;
    return { release, done };
  }

  async function programManager(programs: string[], name: string): Promise<Actor> {
    const role = await customRole(app, name, ['workforce.read', 'assignments.manage'], ['PROGRAM']);
    const user = await createTestUser(app, { displayName: `Synthetic ${name}` });
    for (const p of programs)
      await grantRole(app, user.id, { id: role }, 'PROGRAM', { scopeId: p });
    return { user, session: await signIn(app, user) };
  }

  const createSchoolAssignment = (actor: Actor) =>
    w.call(
      actor,
      'post',
      `/engagements/${world.engagements.tEmployment}/assignments`,
      { positionId: world.positions.helper, programId: world.programs.school, startDate: today },
      randomUUID(),
    );

  it('grant revocation vs assignment creation: the creation waits, then is refused', async () => {
    const m = await programManager([world.programs.school], 'Race School Manager');
    const before = await prisma.assignment.count({
      where: { engagementId: world.engagements.tEmployment },
    });
    const held = await holdAccessChange((tx) =>
      tx.userRoleGrant.updateMany({
        where: { userId: m.user.id, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      }),
    );
    const racing = createSchoolAssignment(m);
    expect(await settlesWithin(racing, 1_000)).toBe(false);
    held.release();
    await held.done;
    expect(codeOf(await racing)).toBe('FORBIDDEN');
    expect(
      await prisma.assignment.count({ where: { engagementId: world.engagements.tEmployment } }),
    ).toBe(before);
  });

  it('grant revocation vs transfer: losing the destination program mid-request refuses the transfer', async () => {
    const dual = await programManager(
      [world.programs.school, world.programs.masjid],
      'Race Dual Manager',
    );
    const a = await w.assignment(world.actors.safeguarding, world.engagements.tEmployment, {
      positionId: world.positions.imam,
      programId: world.programs.school,
      startDate: today,
    });
    const held = await holdAccessChange((tx) =>
      tx.userRoleGrant.updateMany({
        where: { userId: dual.user.id, scopeId: world.programs.masjid, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      }),
    );
    const racing = w.call(dual, 'patch', `/assignments/${a.id}`, {
      version: a.version,
      programId: world.programs.masjid,
      reason: 'Transfer (synthetic)',
    });
    expect(await settlesWithin(racing, 1_000)).toBe(false);
    held.release();
    await held.done;
    expect(codeOf(await racing)).toBe('FORBIDDEN');
    expect((await prisma.assignment.findUniqueOrThrow({ where: { id: a.id } })).programId).toBe(
      world.programs.school,
    );
    const blocked = await prisma.auditEvent.findFirst({
      where: { actorUserId: dual.user.id, action: 'access.escalation_blocked' },
    });
    expect(blocked?.details).toMatchObject({ reason: 'cross_program_transfer' });
  });

  it('role-scope edit vs an in-flight request: removing a permission from the role refuses it', async () => {
    const role = await customRole(
      app,
      'Race editable role',
      ['workforce.read', 'assignments.manage'],
      ['PROGRAM'],
    );
    const user = await createTestUser(app, { displayName: 'Synthetic Race Role Holder' });
    await grantRole(app, user.id, { id: role }, 'PROGRAM', { scopeId: world.programs.school });
    const holder = { user, session: await signIn(app, user) };
    const held = await holdAccessChange((tx) =>
      tx.rolePermission.deleteMany({
        where: { roleId: role, permissionKey: 'assignments.manage' },
      }),
    );
    const racing = createSchoolAssignment(holder);
    expect(await settlesWithin(racing, 1_000)).toBe(false);
    held.release();
    await held.done;
    expect(codeOf(await racing)).toBe('FORBIDDEN');
  });

  it('program deactivation vs grant creation: the grant waits for the program row, then is refused', async () => {
    const program = await w.program(world.actors.owner);
    const grantee = await createTestUser(app, { displayName: 'Synthetic Race Grantee' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const deactivating = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`UPDATE programs SET status = 'INACTIVE', version = version + 1 WHERE id = ${program}::uuid`;
        ready();
        await gate;
      },
      { timeout: 20_000 },
    );
    await started;
    const granting = w.call(world.actors.owner, 'post', '/access/grants', {
      userId: grantee.id,
      roleId: world.roles.programManager,
      scopeType: 'PROGRAM',
      scopeId: program,
    });
    expect(await settlesWithin(granting, 1_000)).toBe(false);
    release();
    await deactivating;
    expect(codeOf(await granting)).toBe('CONFLICT');
    expect(await prisma.userRoleGrant.count({ where: { scopeId: program } })).toBe(0);
  });

  it('a grant created first blocks a later program deactivation (database guard)', async () => {
    const program = await w.program(world.actors.owner);
    const grantee = await createTestUser(app, { displayName: 'Synthetic Race Grantee 2' });
    await grantRole(app, grantee.id, { id: world.roles.programManager }, 'PROGRAM', {
      scopeId: program,
    });
    await expect(
      prisma.$executeRaw`UPDATE programs SET status = 'INACTIVE' WHERE id = ${program}::uuid`,
    ).rejects.toThrow(/program-scoped grants/);
  });

  it('account unlink vs ASSIGNED_PEOPLE access: the next request after the unlink sees nothing', async () => {
    const sup = await w.person(world.actors.owner);
    const e = await w.engagement(world.actors.safeguarding, sup, {
      kind: 'VOLUNTEER',
      startDate: addDays(today, -10),
    });
    await w.assignment(world.actors.safeguarding, e.id, {
      positionId: world.positions.helper,
      programId: world.programs.masjid,
      startDate: addDays(today, -10),
    });
    w.ok(
      await w.call(
        world.actors.admin,
        'post',
        `/people/${world.people.I}/supervision`,
        { supervisorPersonId: sup, kind: 'SECONDARY', startDate: addDays(today, -1), reason: 'x' },
        randomUUID(),
      ),
      201,
    );
    const user = await createTestUser(app, { displayName: 'Synthetic Race Supervisor' });
    await prisma.user.update({ where: { id: user.id }, data: { personId: sup } });
    await grantRole(app, user.id, { id: world.roles.supervisor }, 'ASSIGNED_PEOPLE', {
      scopeId: sup,
    });
    const actor = { user, session: await signIn(app, user) };
    w.ok(await w.call(actor, 'get', `/people/${world.people.I}`), 200);
    // The unlink (as the API performs it: revoke, then clear the link) held uncommitted.
    const held = await holdAccessChange(async (tx) => {
      await tx.userRoleGrant.updateMany({
        where: { userId: user.id, scopeType: 'ASSIGNED_PEOPLE', revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'ACCOUNT_UNLINKED' },
      });
      await tx.user.update({ where: { id: user.id }, data: { personId: null } });
    });
    // A read during the uncommitted unlink sees the committed state (before it): consistent.
    w.ok(await w.call(actor, 'get', `/people/${world.people.I}`), 200);
    held.release();
    await held.done;
    w.problem(await w.call(actor, 'get', `/people/${world.people.I}`), 403, 'FORBIDDEN');
  });

  it('an anchor that is no longer the account’s live link covers nothing (fail closed)', async () => {
    // Bypass the API and the link guard's grant check by revoking first, relinking to another
    // Person, then planting a stale-anchored grant is impossible (trigger); so check the
    // resolver path directly: a grant row whose anchor differs from the live link.
    const person = await w.person(world.actors.owner);
    const user = await createTestUser(app, { displayName: 'Synthetic Stale Anchor' });
    await prisma.user.update({ where: { id: user.id }, data: { personId: person } });
    await expect(
      grantRole(app, user.id, { id: world.roles.supervisor }, 'ASSIGNED_PEOPLE', {
        scopeId: world.people.S,
      }),
    ).rejects.toThrow(/own linked person/);
  });

  it('supervision ending vs supervisor access: access ends with the relationship', async () => {
    const s = world.actors.supervisorS;
    w.ok(await w.call(s, 'get', `/people/${world.people.V}`), 200);
    const general = await prisma.supervisionRelationship.findUniqueOrThrow({
      where: { id: world.supervision.sOfV },
    });
    w.ok(
      await w.call(world.actors.admin, 'post', `/supervision/${general.id}/end`, {
        version: general.version,
        endDate:
          addDays(today, -1) >= general.startDate.toISOString().slice(0, 10)
            ? addDays(today, -1)
            : today,
        reason: 'Ended (synthetic)',
      }),
      200,
    );
    w.problem(await w.call(s, 'get', `/people/${world.people.V}`), 404, 'NOT_FOUND');
  });

  it('assignment ending vs PROGRAM access: ended yesterday is outside the scope today', async () => {
    const m = await programManager([world.programs.weekend], 'Race Weekend Reader');
    const a = await w.assignment(world.actors.safeguarding, world.engagements.tVolunteer, {
      positionId: world.positions.helper,
      programId: world.programs.weekend,
      startDate: addDays(today, -20),
    });
    w.ok(await w.call(m, 'get', `/assignments/${a.id}`), 200);
    w.ok(
      await w.call(world.actors.safeguarding, 'post', `/assignments/${a.id}/end`, {
        version: a.version,
        endDate: today,
        endReasonCategory: 'COMPLETED',
        reason: 'Ends today',
      }),
      200,
    );
    // Inclusive end: still covered today.
    w.ok(await w.call(m, 'get', `/assignments/${a.id}`), 200);
    const b = await w.assignment(world.actors.safeguarding, world.engagements.tVolunteer, {
      positionId: world.positions.imam,
      programId: world.programs.weekend,
      startDate: addDays(today, -20),
      endDate: addDays(today, -1),
    });
    w.problem(await w.call(m, 'get', `/assignments/${b.id}`), 404, 'NOT_FOUND');
  });

  it('authorized reassignment between two programs, twice at once: exactly one wins', async () => {
    const dual = await programManager(
      [world.programs.school, world.programs.masjid],
      'Race Dual Two',
    );
    const dual2 = await programManager(
      [world.programs.school, world.programs.weekend],
      'Race Dual Three',
    );
    // A position T holds nowhere else, so neither transfer is a duplicate of T's existing
    // work (with Weekend Teacher, the Weekend transfer duplicated `tWeekend` whenever it ran
    // first: a fixture defect, not a race outcome).
    const position = await w.position(world.actors.owner);
    const a = await w.assignment(world.actors.safeguarding, world.engagements.tEmployment, {
      positionId: position,
      programId: world.programs.school,
      startDate: today,
    });
    const results = await Promise.all([
      w.call(dual, 'patch', `/assignments/${a.id}`, {
        version: a.version,
        programId: world.programs.masjid,
        reason: 'To Masjid',
      }),
      w.call(dual2, 'patch', `/assignments/${a.id}`, {
        version: a.version,
        programId: world.programs.weekend,
        reason: 'To Weekend',
      }),
    ]);
    const codes = results.map(codeOf).sort();
    // One transfer wins; the other is stale (409) or, if it lost sight of the assignment
    // because it left its programs, 404.
    expect(codes[0]).toBe('200');
    expect(['CONFLICT', 'NOT_FOUND']).toContain(codes[1]);
  });

  it('assignment supervision by a scoped manager waits for a concurrent grant revocation (Batch 2.7 locks compatible)', async () => {
    const m = await programManager([world.programs.school], 'Race Supervision Manager');
    const colleague = await w.person(world.actors.owner);
    const ce = await w.engagement(world.actors.safeguarding, colleague, {
      kind: 'EMPLOYMENT',
      startDate: addDays(today, -5),
    });
    await w.assignment(world.actors.safeguarding, ce.id, {
      positionId: world.positions.teacher,
      programId: world.programs.school,
      startDate: addDays(today, -5),
    });
    const held = await holdAccessChange((tx) =>
      tx.userRoleGrant.updateMany({
        where: { userId: m.user.id, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      }),
    );
    const racing = w.call(
      m,
      'post',
      `/assignments/${world.assignments.tSupply}/supervision`,
      { supervisorPersonId: colleague, kind: 'SECONDARY', startDate: today },
      randomUUID(),
    );
    expect(await settlesWithin(racing, 1_000)).toBe(false);
    held.release();
    await held.done;
    expect(codeOf(await racing)).toBe('FORBIDDEN');
  });
});
