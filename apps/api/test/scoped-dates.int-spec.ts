import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { customRole } from './support/scoped-world.js';
import { workClient } from './support/work.js';

/**
 * Batch 2.8, decision P22: scoped coverage follows America/Toronto calendar dates with an
 * inclusive end, computed per request from the API clock (never cached). Checked across local
 * midnight on both 2026–2027 DST transitions with a controlled clock:
 * - an assignment ending "today" is covered until local midnight, and not a minute after;
 * - supervision starting "tomorrow" grants nothing until local midnight, then does.
 */
describe('scoped coverage across local midnight and DST (PostgreSQL)', () => {
  // 2026-11-01 is the fall-back day in Toronto (UTC-4 → UTC-5 at 02:00 local). 23:50 EST on
  // 2026-11-01 is 04:50 UTC on 2026-11-02.
  const clock = new ManualClock(Date.UTC(2026, 10, 2, 4, 50, 0));
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let safeguarding: Actor;
  let program: string;
  let position: string;
  let readerRole: string;
  let supervisorRole: string;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    safeguarding = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_minors', 'assignments.manage'],
      'Synthetic Safeguarding Officer',
    );
    program = await w.program(owner);
    position = await w.position(owner);
    readerRole = await customRole(app, 'Date reader', ['workforce.read'], ['PROGRAM']);
    supervisorRole = await customRole(
      app,
      'Date supervisor',
      ['workforce.read'],
      ['ASSIGNED_PEOPLE'],
    );
  });

  afterAll(async () => {
    await app.close();
  });

  async function reader(): Promise<Actor> {
    const user = await createTestUser(app, { displayName: 'Synthetic Date Reader' });
    await grantRole(app, user.id, { id: readerRole }, 'PROGRAM', { scopeId: program });
    return { user, session: await signIn(app, user) };
  }

  /** A Person with one assignment in the program ending on `end`. */
  async function workerEnding(end: string) {
    const person = await w.person(owner);
    const e = await w.engagement(safeguarding, person, {
      kind: 'VOLUNTEER',
      startDate: '2026-01-05',
    });
    const a = await w.assignment(safeguarding, e.id, {
      positionId: position,
      programId: program,
      startDate: '2026-01-05',
      endDate: end,
    });
    return { person, assignment: a.id, engagement: e.id };
  }

  async function supervisorOf(supervisee: string, start: string): Promise<Actor> {
    const sup = await w.person(owner);
    const e = await w.engagement(safeguarding, sup, { kind: 'VOLUNTEER', startDate: '2026-01-05' });
    await w.assignment(safeguarding, e.id, {
      positionId: position,
      programId: program,
      startDate: '2026-01-05',
    });
    w.ok(
      await w.call(
        owner,
        'post',
        `/people/${supervisee}/supervision`,
        { supervisorPersonId: sup, kind: 'SECONDARY', startDate: start, reason: 'Date test' },
        randomUUID(),
      ),
      201,
    );
    const user = await createTestUser(app, { displayName: 'Synthetic Date Supervisor' });
    await prisma.user.update({ where: { id: user.id }, data: { personId: sup } });
    await grantRole(app, user.id, { id: supervisorRole }, 'ASSIGNED_PEOPLE', { scopeId: sup });
    return { user, session: await signIn(app, user) };
  }

  it('fall-back day (2026-11-01): coverage ends and supervision starts exactly at local midnight', async () => {
    const r = await reader();
    const ending = await workerEnding('2026-11-01');
    const supervisee = await workerEnding('2026-12-31');
    const s = await supervisorOf(supervisee.person, '2026-11-02');
    // 23:50 local on 2026-11-01: the assignment (ending today) is covered; supervision has
    // not started.
    w.ok(await w.call(r, 'get', `/assignments/${ending.assignment}`), 200);
    w.ok(await w.call(r, 'get', `/people/${ending.person}`), 200);
    w.problem(await w.call(s, 'get', `/people/${supervisee.person}`), 404, 'NOT_FOUND');
    // 20 minutes later it is 00:10 on 2026-11-02 in Toronto.
    clock.advance(20 * 60_000);
    w.problem(await w.call(r, 'get', `/assignments/${ending.assignment}`), 404, 'NOT_FOUND');
    w.problem(await w.call(r, 'get', `/people/${ending.person}`), 404, 'NOT_FOUND');
    w.ok(await w.call(s, 'get', `/people/${supervisee.person}`), 200);
    // Nothing was rewritten to revoke the coverage (P22: derived, not stored).
    const row = await prisma.assignment.findUniqueOrThrow({ where: { id: ending.assignment } });
    expect(row.status).toBe('ACTIVE');
    expect(row.version).toBe(1);
  });

  it('spring-forward weekend (2027-03-14): the same boundary at local midnight', async () => {
    // Move to 23:55 EST on 2027-03-13 (04:55 UTC on 2027-03-14); DST starts at 02:00 local.
    clock.advance(Date.UTC(2027, 2, 14, 4, 55, 0) - clock.now().getTime());
    // Sessions expired over the jump: sign the fixture actors in again.
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    safeguarding = { user: safeguarding.user, session: await signIn(app, safeguarding.user) };
    const r = await reader();
    const ending = await workerEnding('2027-03-13');
    w.ok(await w.call(r, 'get', `/assignments/${ending.assignment}`), 200);
    clock.advance(10 * 60_000); // 00:05 on 2027-03-14
    w.problem(await w.call(r, 'get', `/assignments/${ending.assignment}`), 404, 'NOT_FOUND');
    // Across the 02:00 jump the date stays 2027-03-14: an assignment ending 2027-03-14 is
    // still covered at 03:30 EDT (07:30 UTC).
    const today = await workerEnding('2027-03-14');
    clock.advance(Date.UTC(2027, 2, 14, 7, 30, 0) - clock.now().getTime());
    const again = { user: r.user, session: await signIn(app, r.user) };
    w.ok(await w.call(again, 'get', `/assignments/${today.assignment}`), 200);
  });
});
