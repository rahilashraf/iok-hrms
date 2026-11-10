import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.1B: timetable authorization and information isolation (PERMISSIONS-AND-
 * SCOPES R13: slots confer no access; holders are shown only where the assignment predicate
 * covers them, counted but never named for organization scope only). Synthetic world of
 * TEST-AND-ACCEPTANCE-PLAN §2.
 */
describe('timetable authorization (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let w: ScopedWorld;
  const today = torontoToday();
  const date = addDays(today, 6);
  let masjidScheduler: Actor;
  let schoolScheduler: Actor;
  let orgReader: Actor;
  let orgScheduler: Actor;
  let employee: Actor;
  let selfScheduler: Actor;

  const body = (cells: object[]) => ({
    programId: w.programs.masjid,
    from: today,
    to: addDays(today, 30),
    cells,
  });
  const dhuhr = (holders: string[], extra = {}) => ({
    localDate: date,
    seriesKey: 'salah:dhuhr',
    localStartTime: '13:15',
    localEndTime: '13:45',
    holders: holders.map((assignmentId) => ({ assignmentId })),
    ...extra,
  });
  const query = () => `programId=${w.programs.masjid}&from=${date}&to=${date}`;

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    t = timetableClient(app);
    w = await buildScopedWorld(app, today);
    const scheduler = await customRole(
      app,
      'Program Scheduler',
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    masjidScheduler = await scopedActor(
      app,
      'Synthetic Masjid Scheduler',
      scheduler,
      'PROGRAM',
      w.programs.masjid,
    );
    schoolScheduler = await scopedActor(
      app,
      'Synthetic School Scheduler',
      scheduler,
      'PROGRAM',
      w.programs.school,
    );
    selfScheduler = await scopedActor(
      app,
      'Synthetic Imam Scheduler',
      scheduler,
      'PROGRAM',
      w.programs.masjid,
      w.people.I,
    );
    orgReader = await actorWithPermissions(app, ['schedules.read'], 'Synthetic Org Reader');
    orgScheduler = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      'Synthetic Org Scheduler',
    );
    employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
  });

  afterAll(async () => {
    expect(await t.violations()).toEqual([]);
    await app.close();
  });

  it('isolates programs: only managers of the program may save or see working slots', async () => {
    const saved = await t.save(masjidScheduler, body([dhuhr([w.assignments.iMasjid])]));
    const slotId = saved.cells[0]?.slotId as string;
    // Another program's manager: refused for both reading and writing (audited denial).
    t.problem(
      await t.put(schoolScheduler, body([dhuhr([w.assignments.iMasjid])])),
      403,
      'FORBIDDEN',
    );
    t.problem(
      await t.call(schoolScheduler, 'get', `/schedules/series/timetable?${query()}`),
      403,
      'FORBIDDEN',
    );
    expect(
      await prisma.auditEvent.count({
        where: { actorUserId: schoolScheduler.user.id, action: 'access.denied' },
      }),
    ).toBeGreaterThanOrEqual(1);
    // Readers without working access see published slots only (none before Batch 3.2).
    const published = await t.read(orgReader, query());
    expect(published.slots.find((s) => s.slotId === slotId)).toBeUndefined();
    // SELF grants never reach the program grid; Payroll and readers cannot write.
    t.problem(
      await t.call(employee, 'get', `/schedules/series/timetable?${query()}`),
      403,
      'FORBIDDEN',
    );
    t.problem(
      await t.call(w.actors.payroll, 'get', `/schedules/series/timetable?${query()}`),
      403,
      'FORBIDDEN',
    );
    for (const actor of [orgReader, w.actors.payroll, employee]) {
      t.problem(await t.put(actor, body([dhuhr([])])), 403, 'FORBIDDEN');
    }
    // The managers see the working copy.
    const working = await t.read(masjidScheduler, query());
    expect(working.slots.find((s) => s.slotId === slotId)).toMatchObject({
      view: 'working',
      holders: [expect.objectContaining({ assignmentId: w.assignments.iMasjid })],
    });
  });

  it('never names or changes holders the caller cannot see (age protection)', async () => {
    const isha = (holders: string[]) =>
      dhuhr(holders, { seriesKey: 'salah:isha', localStartTime: '19:30', localEndTime: '20:00' });
    // The Owner places U (unknown age: protected) as the Isha holder.
    const saved = await t.save(w.actors.owner, body([isha([w.assignments.uMasjid])]));
    const slotId = saved.cells[0]?.slotId as string;
    // A program manager without read_minors: the holder is neither named nor counted.
    const program = (await t.read(masjidScheduler, query())).slots.find((s) => s.slotId === slotId);
    expect(program).toMatchObject({ holders: [], hiddenHolders: null, unstaffed: true });
    // An organization-wide manager without read_minors: counted, never named.
    const org = (await t.read(orgScheduler, query())).slots.find((s) => s.slotId === slotId);
    expect(org).toMatchObject({ holders: [], hiddenHolders: 1, unstaffed: false });
    // Neither may change that slot; naming the protected holder is "not found".
    t.problem(
      await t.put(masjidScheduler, body([isha([w.assignments.iMasjid])])),
      403,
      'FORBIDDEN',
    );
    t.problem(await t.put(orgScheduler, body([isha([])])), 403, 'FORBIDDEN');
    t.problem(
      await t.put(
        masjidScheduler,
        body([dhuhr([w.assignments.uMasjid], { seriesKey: 'salah:asr' })]),
      ),
      404,
      'NOT_FOUND',
    );
    // Unchanged resubmission by the Owner is still a no-op; the protected duty is intact.
    const again = await t.save(w.actors.owner, body([isha([w.assignments.uMasjid])]));
    expect(again.summary.unchanged).toBe(1);
  });

  it('refuses holders the caller cannot reach and assignments of other programs', async () => {
    // School's assignment is invisible to the Masjid manager: 404 (never "wrong program").
    t.problem(
      await t.put(
        masjidScheduler,
        body([dhuhr([w.assignments.tSchool], { seriesKey: 'salah:fajr' })]),
      ),
      404,
      'NOT_FOUND',
    );
    // Visible to the Owner, but of another program: 400.
    t.problem(
      await t.put(
        w.actors.owner,
        body([dhuhr([w.assignments.tSchool], { seriesKey: 'salah:fajr' })]),
      ),
      400,
      'VALIDATION_FAILED',
    );
  });

  it('marks drafts prepared by the holder as self-prepared (R6, S39)', async () => {
    const saved = await t.save(
      selfScheduler,
      body([
        dhuhr([w.assignments.iMasjid], {
          seriesKey: 'salah:maghrib',
          localStartTime: '17:00',
          localEndTime: '17:20',
        }),
      ]),
    );
    const [holder] =
      (await t.read(masjidScheduler, query())).slots.find(
        (s) => s.slotId === saved.cells[0]?.slotId,
      )?.holders ?? [];
    expect(holder).toMatchObject({ assignmentId: w.assignments.iMasjid, selfPrepared: true });
    // Another manager's save of a different holder marks the cancellation and successor normally.
    await t.save(
      masjidScheduler,
      body([
        dhuhr([w.assignments.vMasjid], {
          seriesKey: 'salah:maghrib',
          localStartTime: '17:00',
          localEndTime: '17:20',
        }),
      ]),
    );
    const [next] =
      (await t.read(masjidScheduler, query())).slots.find(
        (s) => s.slotId === saved.cells[0]?.slotId,
      )?.holders ?? [];
    expect(next).toMatchObject({ assignmentId: w.assignments.vMasjid, selfPrepared: false });
  });
});
