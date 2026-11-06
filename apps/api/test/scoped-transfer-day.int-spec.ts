import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  personHistoryResponseSchema,
  supervisionCreateResponseSchema,
  supervisionListResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { customRole } from './support/scoped-world.js';
import { addDays, workClient } from './support/work.js';

/**
 * Batch 2.8 review L2 (approved 2026-11-06, PR #21): for unit-scope readers, assignment
 * supervision ending ON the assignment's transfer date stays visible on that date (inclusive
 * end) and is hidden from the following America/Toronto day; supervision ending after the
 * transfer date, current and upcoming supervision stay; organization-wide readers see all.
 * Controlled clock (the API's request-local date and the revision timestamps share it), so the
 * transfer day, local midnight and the following days are real API dates. Synthetic data only.
 */
describe('Batch 2.8 review L2: supervision ending on the transfer day (PostgreSQL)', () => {
  // 2027-01-20 10:00 in Toronto (EST, UTC-5): no DST transition in these days.
  const D = '2027-01-20';
  const clock = new ManualClock(Date.UTC(2027, 0, 20, 15, 0, 0));
  const setLocal = (date: string, hh: number, mm: number) => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    clock.advance(Date.UTC(y, m - 1, d, hh + 5, mm) - clock.now().getTime());
  };
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let hr: Actor;
  let programA: string;
  let programB: string;
  let programC: string;
  let position: string;
  let readerRole: string;
  let minorsRole: string;
  let managerRole: string;
  const actors: Record<string, Actor> = {};

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic L2 Owner');
    hr = await actorWithPermissions(
      app,
      [
        'workforce.read',
        'workforce.manage',
        'workforce.read_minors',
        'workforce.read_protected',
        'assignments.manage',
      ],
      'Synthetic L2 HR',
    );
    programA = await w.program(owner, `Synthetic L2 A ${w.letters()}`);
    programB = await w.program(owner, `Synthetic L2 B ${w.letters()}`);
    programC = await w.program(owner, `Synthetic L2 C ${w.letters()}`);
    position = await w.position(owner);
    readerRole = await customRole(app, 'L2 reader', ['workforce.read'], ['PROGRAM']);
    minorsRole = await customRole(
      app,
      'L2 minors reader',
      ['workforce.read', 'workforce.read_minors'],
      ['PROGRAM'],
    );
    managerRole = await customRole(
      app,
      'L2 manager',
      ['workforce.read', 'assignments.manage'],
      ['PROGRAM'],
    );
    const make = async (name: string, grants: [string, string][]) => {
      const user = await createTestUser(app, { displayName: `Synthetic ${name}` });
      for (const [role, program] of grants)
        await grantRole(app, user.id, { id: role }, 'PROGRAM', { scopeId: program });
      actors[name] = { user, session: await signIn(app, user) };
    };
    await make('readerB', [[readerRole, programB]]);
    await make('minorsB', [[minorsRole, programB]]);
    await make('readerBC', [
      [readerRole, programB],
      [readerRole, programC],
    ]);
    await make('readerC', [[readerRole, programC]]);
    await make('managerB', [[managerRole, programB]]);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** Sessions expire across clock jumps: sign every fixture actor in again. */
  async function signInAgain() {
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    hr = { user: hr.user, session: await signIn(app, hr.user) };
    for (const [k, a] of Object.entries(actors))
      actors[k] = { user: a.user, session: await signIn(app, a.user) };
  }

  /** A Person with a current assignment in each of `programs` (supervisors: nameable there). */
  async function person(
    programs: readonly string[],
    age: 'KNOWN_ADULT' | 'UNKNOWN' = 'KNOWN_ADULT',
  ) {
    const id = await w.person(owner, age);
    const e = await w.engagement(hr, id, { kind: 'VOLUNTEER', startDate: addDays(D, -400) });
    const assignments: string[] = [];
    for (const programId of programs) {
      assignments.push(
        (
          await w.assignment(hr, e.id, {
            positionId: position,
            programId,
            startDate: addDays(D, -90),
          })
        ).id,
      );
    }
    return { id, assignments };
  }

  async function supervise(assignmentId: string, supervisor: string, start: string, end?: string) {
    const res = w.ok(
      await w.call(
        hr,
        'post',
        `/assignments/${assignmentId}/supervision`,
        {
          supervisorPersonId: supervisor,
          kind: 'SECONDARY',
          startDate: start,
          ...(end ? { endDate: end } : {}),
          reason: 'Synthetic supervision',
        },
        randomUUID(),
      ),
      201,
    );
    return supervisionCreateResponseSchema.parse(res.body).supervision.id;
  }

  async function transfer(assignmentId: string, programId: string) {
    const row = await prisma.assignment.findUniqueOrThrow({ where: { id: assignmentId } });
    w.ok(
      await w.call(hr, 'patch', `/assignments/${assignmentId}`, {
        version: row.version,
        programId,
        reason: 'Synthetic transfer',
      }),
      200,
    );
  }

  const listed = async (actor: Actor, assignmentId: string) =>
    supervisionListResponseSchema
      .parse(w.ok(await w.call(actor, 'get', `/assignments/${assignmentId}/supervision`), 200).body)
      .items.map((r) => r.id)
      .sort();

  const historyIds = async (actor: Actor, personId: string) =>
    personHistoryResponseSchema
      .parse(w.ok(await w.call(actor, 'get', `/people/${personId}/history?limit=100`), 200).body)
      .items.filter((i) => i.entityType === 'supervision_relationship')
      .map((i) => i.entityId);

  // Fixtures shared by the day-by-day tests (the clock only moves forward).
  const f = {} as {
    holder: string;
    x: string;
    endedBefore: string;
    endsOnTransferDay: string;
    createdAfterTransferEndsToday: string;
    endsAfterTransfer: string;
    current: string;
    protectedHolder: string;
    y: string;
    protectedEndsToday: string;
    otherHolder: string;
    z: string;
    hiddenSupervisorEndsToday: string;
    plainHolder: string;
    neverTransferred: string;
    plainEndsToday: string;
    later: string;
  };

  it('on the transfer day, supervision ending that day is still listed (inclusive end)', async () => {
    // One supervisor per relationship (the same supervisor may not overlap, Batch 2.7).
    const supB = await person([programA, programB, programC]);
    const supB2 = await person([programA, programB, programC]);
    const supB3 = await person([programA, programB, programC]);
    const supB4 = await person([programA, programB, programC]);
    const supB5 = await person([programA, programB, programC]);
    // Main assignment X: in Program A, transferred to B today.
    const holder = await person([programA]);
    f.holder = holder.id;
    f.x = holder.assignments[0]!;
    f.endedBefore = await supervise(f.x, supB.id, addDays(D, -30), addDays(D, -5));
    f.endsOnTransferDay = await supervise(f.x, supB2.id, addDays(D, -4), D);
    f.current = await supervise(f.x, supB3.id, addDays(D, -3));
    await transfer(f.x, programB);
    // Recorded after the transfer (Program B context), dated to end on the transfer day.
    f.createdAfterTransferEndsToday = await supervise(f.x, supB4.id, addDays(D, -2), D);
    // Ends the day after the transfer (strictly after the cutoff): kept once it has ended.
    f.endsAfterTransfer = await supervise(f.x, supB5.id, addDays(D, -1), addDays(D, 1));

    // Protected supervisor (age unknown), ending on the transfer day.
    const young = await person([programA, programB], 'UNKNOWN');
    const ph = await person([programA]);
    f.protectedHolder = ph.id;
    f.y = ph.assignments[0]!;
    f.protectedEndsToday = await supervise(f.y, young.id, addDays(D, -4), D);
    await transfer(f.y, programB);

    // Supervisor working only in Program C (R7), ending on the transfer day.
    const cOnly = await person([programC]);
    const oh = await person([programA]);
    f.otherHolder = oh.id;
    f.z = oh.assignments[0]!;
    f.hiddenSupervisorEndsToday = await supervise(f.z, cOnly.id, addDays(D, -4), D);
    await transfer(f.z, programB);

    // Control: never transferred, supervision ending today.
    const plain = await person([programB]);
    f.plainHolder = plain.id;
    f.neverTransferred = plain.assignments[0]!;
    f.plainEndsToday = await supervise(f.neverTransferred, supB.id, addDays(D, -4), D);

    const readerB = actors.readerB!;
    expect(await listed(readerB, f.x)).toEqual(
      [f.endsOnTransferDay, f.createdAfterTransferEndsToday, f.current, f.endsAfterTransfer].sort(),
    );
    expect(await historyIds(readerB, f.holder)).toContain(f.createdAfterTransferEndsToday);
    // Listed on the transfer day, so a destination manager may act on it: a stale version is
    // a 409 (it is found), never the 404 of a hidden row. Nothing is changed.
    w.problem(
      await w.call(actors.managerB!, 'post', `/supervision/${f.endsOnTransferDay}/cancel`, {
        version: 99,
        reason: 'Synthetic',
      }),
      409,
      'CONFLICT',
    );
    expect(await listed(actors.minorsB!, f.y)).toEqual([f.protectedEndsToday]);
    expect(await listed(readerB, f.y)).toEqual([]); // age protection
    expect(await listed(readerB, f.z)).toEqual([]); // R7: supervisor not covered
    expect(await listed(actors.readerBC!, f.z)).toEqual([f.hiddenSupervisorEndsToday]);
    expect(await listed(readerB, f.neverTransferred)).toEqual([f.plainEndsToday]);

    // 23:59 on the transfer day: unchanged.
    setLocal(D, 23, 59);
    await signInAgain();
    expect(await listed(actors.readerB!, f.x)).toEqual(
      [f.endsOnTransferDay, f.createdAfterTransferEndsToday, f.current, f.endsAfterTransfer].sort(),
    );
    expect(await listed(actors.minorsB!, f.y)).toEqual([f.protectedEndsToday]);
  });

  it('from the following local day, it is hidden from unit scopes; organization-wide readers keep it', async () => {
    setLocal(addDays(D, 1), 0, 1);
    await signInAgain();
    const readerB = actors.readerB!;
    expect(await listed(readerB, f.x)).toEqual([f.current, f.endsAfterTransfer].sort());
    expect(await historyIds(readerB, f.holder)).not.toContain(f.createdAfterTransferEndsToday);
    expect(await listed(actors.minorsB!, f.y)).toEqual([]);
    expect(await listed(actors.readerBC!, f.z)).toEqual([]);
    // Never transferred: an ended relationship stays listed (R1/L2 concern transfers only).
    expect(await listed(readerB, f.neverTransferred)).toEqual([f.plainEndsToday]);
    // A program manager cannot act on it: 404, like an unknown id.
    const hidden = w.problem(
      await w.call(actors.managerB!, 'post', `/supervision/${f.endsOnTransferDay}/cancel`, {
        version: 1,
        reason: 'Synthetic',
      }),
      404,
      'NOT_FOUND',
    );
    const unknown = w.problem(
      await w.call(actors.managerB!, 'post', `/supervision/${randomUUID()}/cancel`, {
        version: 1,
        reason: 'Synthetic',
      }),
      404,
      'NOT_FOUND',
    );
    expect(hidden.detail).toBe(unknown.detail);
    // Organization-wide: complete; nothing altered or deleted.
    expect(await listed(hr, f.x)).toEqual(
      [
        f.endedBefore,
        f.endsOnTransferDay,
        f.createdAfterTransferEndsToday,
        f.current,
        f.endsAfterTransfer,
      ].sort(),
    );
    expect(await historyIds(hr, f.holder)).toContain(f.createdAfterTransferEndsToday);
    const rows = await prisma.supervisionRelationship.findMany({ where: { assignmentId: f.x } });
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.status === 'ACTIVE' && r.version === 1)).toBe(true);
    expect(rows.find((r) => r.id === f.endsOnTransferDay)?.endDate?.toISOString()).toBe(
      `${D}T00:00:00.000Z`,
    );
  });

  it('a subsequent transfer moves the cutoff: the same rule applies to the new transfer date', async () => {
    const D1 = addDays(D, 1);
    const D2 = addDays(D, 2);
    const supAll = await person([programA, programB, programC]);
    const endsOnSecondTransfer = await supervise(f.x, supAll.id, D1, D2);
    f.later = endsOnSecondTransfer;
    setLocal(D2, 10, 0);
    await signInAgain();
    // Before the second transfer: ended yesterday, strictly after the first transfer date, so
    // still listed to Program B (and in its history).
    expect(await listed(actors.readerB!, f.x)).toEqual(
      [f.current, f.endsAfterTransfer, endsOnSecondTransfer].sort(),
    );
    expect(await historyIds(actors.readerB!, f.holder)).toContain(f.endsAfterTransfer);
    await transfer(f.x, programC);
    const readerC = actors.readerC!;
    expect(await listed(readerC, f.x)).toEqual([endsOnSecondTransfer, f.current].sort());
    // The previous program no longer covers it at all.
    w.problem(
      await w.call(actors.readerB!, 'get', `/assignments/${f.x}/supervision`),
      404,
      'NOT_FOUND',
    );
    setLocal(addDays(D, 3), 0, 1);
    await signInAgain();
    expect(await listed(actors.readerC!, f.x)).toEqual([f.current]);
    expect(await listed(hr, f.x)).toEqual(
      [
        f.endedBefore,
        f.endsOnTransferDay,
        f.createdAfterTransferEndsToday,
        f.current,
        f.endsAfterTransfer,
        endsOnSecondTransfer,
      ].sort(),
    );
  });
});
